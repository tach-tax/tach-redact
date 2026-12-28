import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as cli from '../src/cli/index.ts';
import { AuditedDocument } from '../src/core/finalize.ts';
import {
  buildAuditedLayout, formatAuditedFiguresText, formatAuditedText, prepareAuditedDocument, type AuditedPageView,
  type LayoutProvider, type PipelineAdapters, type RedactResult, type WorkerResponse,
} from '../src/core/index.ts';
import * as pipeline from '../src/core/pipeline.ts';
import { createSyntheticW2Pdf } from './helpers/syntheticPdfs.ts';

const adapters: PipelineAdapters = {
  pdf: new cli.NodePdfJsAdapter(),
  canvas: await cli.NodeCanvasAdapter.create(),
  ner: {
    tokenizerJson: JSON.stringify({ model: { vocab: [] } }),
    async run({ seqLen }) { return { seqLen, numLabels: 1, logits: new Float32Array(seqLen) }; },
  },
  ocr: { recognizePage: async () => [{ text: 'Summary', confidence: 99, x0: 10, y0: 10, x1: 80, y1: 30 }] },
};

async function statement(title: string, ...lines: string[]) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([360, 240]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  [title, "Recipient's TIN: 900-00-1234", "Recipient's name: ALEXANDER J VANCE", "Home address: 742 Evergreen Terrace", ...lines].forEach((text, i) =>
    page.drawText(text, { x: 20, y: 215 - i * 30, size: 10, font }));
  return doc.save();
}

async function verified(bytes: Uint8Array) {
  const result = await pipeline.redactPdf(bytes, adapters, { ocrMode: 'never' });
  expect(result.verdict, JSON.stringify(result.report.assurance)).toBe('verified');
  if (result.verdict !== 'verified') throw new Error('expected verified');
  expect(AuditedDocument.is(result.audited)).toBe(true);
  return result;
}

let w2: RedactResult;
let handle: AuditedDocument;
let review: RedactResult;
let blocked: RedactResult;
const privateData = /900-00|VANCE|ALEXANDER|EVERGREEN|WHITE_HIDDEN|PrivateFile|\.pdf|%PDF/i;

beforeAll(async () => {
  const bytes = await createSyntheticW2Pdf();
  const w2Res = await verified(bytes);
  w2 = w2Res;
  handle = w2Res.audited;
  const simple = await statement('Statement', '$1,200.00');
  review = await pipeline.redactPdf(simple, adapters, { ocrMode: 'never', enableNer: false });
  blocked = await pipeline.redactPdf(simple, {
    ...adapters, ocr: { recognizePage: async () => [
      { text: '900-00-9876', confidence: 99, x0: 55, y0: 295, x1: 195, y1: 325 },
    ] },
  }, { ocrMode: 'never' });
}, 90_000);

describe('Audited preparation', () => {
  it('refuses missing, copied and prototype-forged handles before invoking a provider', async () => {
    expect([review, blocked].map(r => r.verdict)).toEqual(['review', 'blocked']);
    const locate = vi.fn(async () => []);
    const options = { layoutProvider: { locate } };
    const forged = Object.create(Object.getPrototypeOf(handle), { pages: { value: handle.pages } }) as AuditedDocument;
    for (const doc of [forged, undefined]) {
      expect(AuditedDocument.is(doc)).toBe(false);
      await expect(buildAuditedLayout(doc!, options)).rejects.toThrow(TypeError);
      await expect(prepareAuditedDocument(doc!, 'doc-1', options)).rejects.toThrow(TypeError);
    }
    // @ts-expect-error A structural copy lacks the private brand.
    await expect(buildAuditedLayout({ pages: handle.pages }, options)).rejects.toThrow(TypeError);
    // @ts-expect-error A result is not an audited document.
    await expect(prepareAuditedDocument(review, 'doc-1', options)).rejects.toThrow(TypeError);
    expect(locate).not.toHaveBeenCalled();
  });

  it('clusters W-2 columns deterministically with exact amount provenance', async () => {
    const prepared = await prepareAuditedDocument(handle, 'doc-1');
    expect(prepared.layout).toEqual(await buildAuditedLayout(handle));
    expect(prepared.taxYear).toBe('2025');
    expect(prepared.fields).toHaveLength(2);
    const cells = prepared.layout.pages[0]!.tables.flatMap(table => table.cells);
    for (const [i, value] of ['$185,400.00', '$38,210.50'].entries()) {
      const token = handle.pages[0]!.tokens.find(t => t.text === value)!;
      expect(prepared.fields[i]).toMatchObject({
        formType: 'W-2', box: String(i + 1), value, page: 1, tokenIds: [token.id],
        bounds: token.rect, sourceLabel: 'doc-1', confidence: 'medium',
      });
      expect(cells.find(c => c.tokenIds.includes(token.id))?.text).toBe(value);
      expect(formatAuditedFiguresText(prepared)).toContain(value);
    }
    expect(JSON.stringify(prepared)).not.toContain('layout');
    expect(JSON.stringify(prepared) + JSON.stringify(prepared.layout) + formatAuditedFiguresText(prepared)).not.toMatch(privateData);
    // @ts-expect-error Serialized fields cannot be used to forge a summary.
    expect(() => formatAuditedFiguresText({ ...prepared })).toThrow(TypeError);
  });

  it.each([
    ['1099-INT', '1', 'Interest income'],
    ['1099-DIV', '1a', 'Total ordinary dividends'],
    ['1099-DIV', '1b', 'Qualified dividends'],
    ['1099-NEC', '1', 'Nonemployee compensation'],
  ])('grounds %s box %s in the surviving amount only', async (formType, box, label) => {
    const result = await verified(await statement(`Form ${formType} 2025`, `Box ${box} ${label}: $2,345.67`));
    const prepared = await prepareAuditedDocument(result.audited!, 'doc-2');
    const token = result.audited!.pages[0]!.tokens.find(t => t.text === '$2,345.67')!;
    expect(prepared.fields).toEqual([{
      formType, box, label, value: token.text, sourceLabel: 'doc-2', page: 1,
      tokenIds: [token.id], bounds: token.rect, confidence: 'high',
    }]);
    expect(JSON.stringify(prepared) + formatAuditedFiguresText(prepared)).not.toMatch(privateData);
  });

  it('omits ambiguous amounts and limits unrecognized statements to figure lines', async () => {
    const ambiguous = await verified(await statement('Form 1099-INT', '1 Interest income $10.00 $20.00'));
    expect((await prepareAuditedDocument(ambiguous.audited!, 'doc-1')).fields).toEqual([]);
    const other = await verified(await statement('Statement', 'Balance - $3,456.78'));
    const prepared = await prepareAuditedDocument(other.audited!, 'doc-1');
    expect(prepared.fields).toEqual([]);
    expect(prepared.figureLines).toMatchObject([{ text: '- $3,456.78', page: 1 }]);
    expect(formatAuditedFiguresText(prepared)).not.toMatch(privateData);
  });

  it('accepts only provider geometry, rebuilds text and assigns overlapping tokens once', async () => {
    const amount = handle.pages[0]!.tokens.find(t => t.text === '$38,210.50')!;
    const layoutProvider: LayoutProvider = {
      async locate(view) {
        expect(Object.keys(view).sort()).toEqual(['height', 'pageIndex', 'survivingBoxes', 'width']);
        expect(JSON.stringify(view)).not.toMatch(/text|38,210|pdf|path/i);
        const bounds = { x: 0, y: 0, w: view.width, h: view.height };
        const box = view.survivingBoxes.find(b => b.id === amount.id)!;
        return [{ bounds, text: '$999,999.99', cells: [
          { row: 0, column: 0, bounds, text: 'fake', tokenIds: [123456] },
          { row: 0, column: 1, bounds: { ...box.rect, hidden: 'fake' }, text: '$999,999.99', tokenIds: [] },
        ] }];
      },
    };
    const prepared = await prepareAuditedDocument(handle, 'doc-1', { layoutProvider });
    const cells = prepared.layout.pages[0]!.tables[0]!.cells;
    expect(cells[1]).toEqual({ row: 0, column: 1, bounds: amount.rect, tokenIds: [amount.id], text: amount.text });
    expect(cells[0]!.tokenIds).not.toContain(amount.id);
    expect(JSON.stringify(prepared.layout) + formatAuditedFiguresText(prepared)).not.toMatch(/999,999|fake/);
    expect(prepared.fields).toEqual((await prepareAuditedDocument(handle, 'doc-1')).fields);
  });
});

const dirs: string[] = [];
function temporary() {
  const dir = mkdtempSync(join(tmpdir(), 'redact-prepare-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Bounded layout protocol', () => {
  const rect = { x: 1, y: 1, w: 3, h: 4 };
  const view: AuditedPageView = { width: 120, height: 240, pageIndex: 0, survivingBoxes: [{ id: 1, rect }] };
  const table = { bounds: rect, cells: [{ row: 0, column: 0, bounds: rect }] };
  const node = (code: string, options?: cli.StdioLayoutOptions) =>
    new cli.StdioLayoutProvider([process.execPath, '-e', code], options);

  it('passes only geometry and literal argv with no shell or inherited secrets', async () => {
    const dir = temporary();
    const script = join(dir, 'local model.cjs');
    const marker = join(dir, 'unexpected');
    const arg = `$(touch ${marker})`;
    vi.stubEnv('PRIVATE_TEST_KEY', 'private');
    writeFileSync(script, `
      const line = require('node:fs').readFileSync(0, 'utf8');
      if (process.env.PRIVATE_TEST_KEY || process.env.HOME || process.argv[2] !== ${JSON.stringify(arg)}) process.exit(1);
      require('node:assert').deepStrictEqual(JSON.parse(line), ${JSON.stringify(view)});
      console.log(JSON.stringify([${JSON.stringify(table)}]));
    `);
    const provider = new cli.StdioLayoutProvider(`"${process.execPath}" "${script}" "${arg}"`);
    const tainted = { ...view, sourcePath: 'PrivateFile.pdf', survivingBoxes: [{ id: 1, rect, text: 'SECRET' }] };
    expect(await provider.locate(tainted)).toEqual([table]);
    expect(existsSync(marker)).toBe(false);
  });

  it('rejects timeouts, oversized output, malformed JSON, extra fields, bad bounds and nonzero exits', async () => {
    await expect(node('setInterval(() => {}, 1000)', { timeoutMs: 150 }).locate(view)).rejects.toThrow(/timed out/);
    await expect(node("console.log('x'.repeat(256))", { maxStdoutBytes: 32 }).locate(view)).rejects.toThrow(/large/);
    for (const response of ['invalid', '[]\n[]', '[{}]', JSON.stringify([{ ...table, text: '$9.99' }]),
      JSON.stringify([{ ...table, cells: [{ ...table.cells[0], row: -1 }] }]),
      JSON.stringify([{ ...table, bounds: { ...rect, x: 500 } }])]) {
      await expect(node(`console.log(${JSON.stringify(response)})`).locate(view)).rejects.toThrow(/layout/i);
    }
    await expect(node('console.log("[]"); process.exit(1)').locate(view)).rejects.toThrow(/failed/);
  });
});

async function run(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await cli.runCli(args, { writeOut: line => out.push(line), writeErr: line => err.push(line) });
  return { code, stdout: out.join('\n'), stderr: err.join('\n') };
}

function batch() {
  const dir = temporary();
  const input = join(dir, 'private');
  mkdirSync(input);
  const file = join(input, 'PrivateFile1.pdf');
  const out = join(dir, 'bundle.json');
  writeFileSync(file, '1');
  writeFileSync(join(input, 'PrivateFile2.pdf'), '2');
  writeFileSync(join(input, 'PrivateFile3.pdf'), '3');
  vi.spyOn(cli, 'createNodeAdapters').mockResolvedValue({
    adapters, modelLoaded: true, ocrDataAvailable: true, dispose: async () => {},
  });
  vi.spyOn(pipeline, 'redactPdf').mockImplementation(async (data) => {
    return [w2, review, blocked][data[0]! - 49]!;
  });
  return { dir, input, file, out };
}

describe('CLI release and path checks', () => {
  it('shows a neutral review and withholds JSON until explicit approval', async () => {
    vi.stubGlobal('process', Object.create(process, { stdin: { value: { isTTY: false } } }));
    const { input, out, file } = batch();
    const result = await run('prepare', input, '--out-json', out);
    expect(result).toMatchObject({ code: 3, stdout: '' });
    expect(result.stderr).toMatch(/doc-1 verified 2025 W-2/);
    expect(result.stderr).toMatch(/p\. 1 W-2 Box 1 .*185,400.00/);
    expect(result.stderr).toContain('doc-2 review');
    expect(result.stderr).toContain('doc-3 blocked');
    expect(result.stderr).not.toMatch(privateData);
    expect(existsSync(out)).toBe(false);
    expect((await run('prepare', input)).stdout).toBe('');
    const approved = await run('prepare', input, '--out-json', out, '--approve');
    expect(approved.code).toBe(1);
    const json = readFileSync(out, 'utf8');
    expect(json).not.toMatch(privateData);
    expect(JSON.parse(json).documents).toEqual([
      expect.objectContaining({ status: 'verified', sourceLabel: 'doc-1', fields: expect.arrayContaining([
        expect.objectContaining({ value: '$185,400.00' }),
      ]) }),
      { status: 'review', sourceLabel: 'doc-2' },
      { status: 'blocked', sourceLabel: 'doc-3' },
    ]);
    expect((await run('prepare', file, '--approve', '--out-json', out)).stderr).toContain('--force');
    expect(readFileSync(out, 'utf8')).toBe(json);
    expect((await run('prepare', file, '--approve', '--out-json', out, '--force')).code).toBe(0);
    const single = await run('prepare', file, '--approve');
    expect(single.code).toBe(0);
    expect(single.stdout).not.toMatch(privateData);
    expect(JSON.parse(single.stdout)).toEqual(JSON.parse(readFileSync(out, 'utf8')));
    expect((await run('prepare', file, '--approve', '--include-filenames')).stdout).toContain('PrivateFile1.pdf');
  });

  it('withholds the batch on invalid provider output without relaying raw diagnostics', async () => {
    const { file, out, dir } = batch();
    const script = join(dir, 'provider.cjs');
    writeFileSync(script, `
      require('node:fs').readFileSync(0);
      console.error('PrivateFile.pdf');
      console.log('[{"text":"900-00-1234"}]');
    `);
    const result = await run('prepare', file, '--approve', '--out-json', out,
      '--layout-provider', `"${process.execPath}" "${script}"`);
    expect(result).toMatchObject({ code: 1, stdout: '' });
    expect(result.stderr).not.toMatch(privateData);
    expect(existsSync(out)).toBe(false);
    expect((await run('prepare', file, '--allow-unverified', '--approve')).code).toBe(2);
  });

  it('guards outputs against aliases, collisions and input directories, even with force', async () => {
    const { dir, file, input, out } = batch();
    const pdf = join(dir, 'redacted.pdf');
    symlinkSync(file, out);
    const hard = join(dir, 'hard');
    linkSync(file, hard);
    for (const dest of [out, file, hard]) {
      expect((await run('prepare', file, '--approve', '--out-json', dest, '--force')).code).toBe(2);
      await expect(run(file, '--out', pdf, '--layout-json', dest, '--force')).rejects.toThrow();
    }
    await expect(run(file, '--out', pdf, '--layout-json', pdf, '--force')).rejects.toThrow(/collides/);
    await expect(run(input, '--out', dir, '--layout-json', input, '--force')).rejects.toThrow();
    expect(existsSync(pdf)).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('1');
  });

  it('writes only audited lines and layout, refusing review, blocked and overrides', async () => {
    const { file, dir, input, out } = batch();
    const args = ['--out', join(dir, 'clean.pdf'), '--layout-json', out, '--text-stdout'];
    const ok = await run(file, ...args);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain('$38,210.50');
    expect(ok.stdout).not.toMatch(privateData);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(await buildAuditedLayout(handle));
    await expect(run(file, '--out', join(dir, 'other.pdf'), '--layout-json', out)).rejects.toThrow(/force/);
    writeFileSync(out, 'unchanged');
    for (const [n, flags] of [[2, ['--accept-review']], [3, []]] as const) {
      const result = await run(join(input, `PrivateFile${n}.pdf`), ...args, '--force', ...flags);
      expect(result.code).not.toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('withheld');
      expect(readFileSync(out, 'utf8')).toBe('unchanged');
    }
    // Removed `--allow-unverified` flag is rejected with exit 2.
    expect((await run(join(input, 'PrivateFile1.pdf'), ...args, '--force', '--allow-unverified')).code).toBe(2);
  });
});

it('sends audited text only on verified worker results and no other document text', async () => {
  const events = new EventTarget();
  vi.stubGlobal('addEventListener', events.addEventListener.bind(events));
  vi.stubGlobal('pdfjsWorker', undefined);
  vi.doMock('pdfjs-dist/build/pdf.worker.min.mjs', () => ({}));
  vi.doMock('../src/browser/browserPdfjsAdapter.ts', () => ({
    BrowserPdfJsAdapter: class {
      async renderPageToSurface() { return { surface: adapters.canvas.createSurface(10, 10) }; }
    },
  }));
  const redact = vi.spyOn(pipeline, 'redactPdf');
  await import('../src/browser/workerEntry.ts');
  for (const result of [w2, review, blocked]) {
    redact.mockResolvedValueOnce(result);
    const response = new Promise<WorkerResponse>(resolve => {
      vi.stubGlobal('postMessage', (msg: WorkerResponse) => {
        if (msg.type !== 'progress') resolve(structuredClone(msg));
      });
    });
    events.dispatchEvent(new MessageEvent('message', { data: {
      type: 'redact', jobId: 'test', pdfBytes: new ArrayBuffer(1),
      enableNer: true, redactEin: false,
    } }));
    const msg = await response;
    expect(msg.type).toBe(result === blocked ? 'blocked' : result === review ? 'review' : 'result');
    if (result === w2) {
      expect(msg).toMatchObject({ auditedText: formatAuditedText(handle) });
      expect(formatAuditedText(handle)).toContain('$185,400.00');
    } else {
      expect(msg).not.toHaveProperty('auditedText');
      expect(msg).not.toHaveProperty('pdfBytes');
    }
    for (const key of ['redactedText', 'pageTexts', 'auditedFiguresText', 'auditedLayout']) {
      expect(msg).not.toHaveProperty(key);
    }
  }
});
