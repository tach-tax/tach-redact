import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument } from 'pdf-lib';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createNodeAdapters, parseCliArgs, runCli, type ManagedNodeAdapters } from '../src/cli/index.ts';
import { paddleCacheDir, paddleDownloadSize, paddleFiles } from '../src/cli/paddleAssets.ts';
import { PADDLE_MODELS } from '../src/core/assets.ts';
import { detectorInput, detectLines } from '../src/core/dbNet.ts';
import { orchestrateRegionOcr } from '../src/core/ocrOrchestrate.ts';
import { ocrWordToToken } from '../src/core/ocrText.ts';
import { locateRange } from '../src/core/textGeometry.ts';
import { NodeCanvasAdapter } from '../src/cli/canvasAdapter.ts';
import { matchesCurrencyRetry, PaddleOcrEngine } from '../src/core/paddle.ts';
import { redactPdf } from '../src/core/pipeline.ts';

const io = { writeOut: vi.fn(), writeErr: vi.fn() };
const dirs: string[] = [];
function temporary() {
  const dir = mkdtempSync(join(tmpdir(), 'redact-paddle-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('defaults to Paddle Tiny independently of input OCR policy and accepts explicit alternatives', () => {
  expect(parseCliArgs([])).toMatchObject({ ocrEngine: 'paddle', variant: 'tiny', ocrMode: 'auto' });
  expect(parseCliArgs(['prepare', 'input.pdf'])).toMatchObject({ ocrEngine: 'paddle', variant: 'tiny' });
  expect(parseCliArgs(['--ocr-engine', 'paddle', '--ocr', 'never', '--variant', 'small'])).toMatchObject({
    ocrEngine: 'paddle', variant: 'small', ocrMode: 'never',
  });
  expect(parseCliArgs(['--ocr-engine', 'tesseract']).ocrEngine).toBe('tesseract');
  expect(() => parseCliArgs(['--ocr-engine', 'other'])).toThrow();
  expect(() => parseCliArgs(['--variant', 'other'])).toThrow();
});

it.each(['tiny', 'small'] as const)('checks and downloads %s only during explicit setup', async variant => {
  const dir = temporary();
  const args = ['setup', '--cache-dir', dir, ...(variant === 'small' ? ['--variant', 'small'] : [])];
  const network = vi.fn().mockResolvedValue(new Response('tampered'));
  vi.stubGlobal('fetch', network);
  expect(await runCli([...args, '--check'], io)).toBe(2);
  expect(io.writeErr).toHaveBeenCalledWith(expect.stringContaining(`PP-OCRv6_${variant}_`));
  expect(network).not.toHaveBeenCalled();
  expect(await runCli(args, io)).toBe(2);
  const { det } = paddleFiles(variant, dir);
  expect(network).toHaveBeenCalledWith(expect.stringContaining(det.model), expect.anything());
  expect(io.writeErr).toHaveBeenCalledWith(expect.stringContaining('SHA-256'));
  expect(existsSync(det.path)).toBe(false);
});

async function scannedPdf() {
  const { canvas } = scan(['Summary of earnings', 'SSN: 900-00-1234', 'Wages $85,000.00']);
  const doc = await PDFDocument.create();
  const image = await doc.embedPng(canvas.toBuffer('image/png'));
  doc.addPage([288, 144]).drawImage(image, { width: 288, height: 144 });
  return doc.save();
}

it('fails offline with setup guidance on scans, including prepare and output overrides', async () => {
  const dir = temporary();
  const input = join(dir, 'input.pdf');
  const out = join(dir, 'out.pdf');
  writeFileSync(input, await scannedPdf());
  const network = vi.fn();
  vi.stubGlobal('fetch', network);
  for (const args of [[input, '--out', out], ['prepare', input, '--approve']]) {
    io.writeErr.mockClear();
    expect(await runCli([...args, '--no-ner', '--cache-dir', dir], io)).toBe(2);
    expect(io.writeErr).toHaveBeenCalledWith(expect.stringMatching(/tiny.*tach-redact setup.*6\.30 MB.*--ocr-engine tesseract/));
    expect(existsSync(out)).toBe(false);
  }
  expect(io.writeOut).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
});

it('withholds digital PDFs when OCR/NER verification is skipped and reports skipped pixel verification honestly', async () => {
  const dir = temporary();
  const input = join(dir, 'input.pdf');
  const out = join(dir, 'out.pdf');
  const doc = await PDFDocument.create();
  doc.addPage([288, 144]).drawText('Employee SSN: 900-00-1234', { x: 20, y: 90, size: 11 });
  writeFileSync(input, await doc.save());
  const args = [input, '--out', out, '--cache-dir', dir, '--no-ner', '--report-json'];
  expect(await runCli(args, io)).toBe(3);
  expect(existsSync(out)).toBe(false);
  expect(JSON.parse(io.writeOut.mock.calls[0]![0])).toMatchObject({
    written: false, privacyUncertain: true, assuranceLevel: 'review', assuranceReasons: expect.arrayContaining(['PIXEL_VERIFY_SKIPPED']),
    report: { ocrPages: [], countsByCategory: { SSN: 1 }, selfAudit: { pixelVerificationRun: false } },
  });
  expect(io.writeErr).not.toHaveBeenCalled();
});

it('uses explicit Tesseract on a scan without Paddle assets', async () => {
  const dir = temporary();
  const input = join(dir, 'input.pdf');
  writeFileSync(input, await scannedPdf());
  const args = [input, '--out', join(dir, 'out.pdf'), '--cache-dir', dir, '--no-ner', '--report-json'];
  expect(await runCli([...args, '--ocr-engine', 'tesseract'], io)).toBe(3);
  expect(JSON.parse(io.writeOut.mock.calls[0]![0]).report).toMatchObject({
    ocrPages: [0], countsByCategory: { SSN: 1 }, selfAudit: { pixelVerificationRun: true },
  });
});

it('uses BGR ImageNet normalization, exact stride and independent rounded scales', () => {
  const data = new Uint8ClampedArray(40 * 4 * 65);
  for (let i = 0; i < data.length; i += 4) data.set([255, 128, 0, 255], i);
  const input = detectorInput({ width: 37, height: 65, stride: 160, data }, 'fullPage');
  expect(input).toMatchObject({ width: 32, height: 64, sx: 37 / 32, sy: 65 / 64 });
  expect(input.data[0]).toBeCloseTo(-0.485 / 0.229);
  expect(input.data[32 * 64]).toBeCloseTo((128 / 255 - 0.456) / 0.224);
  expect(input.data[2 * 32 * 64]).toBeCloseTo((1 - 0.406) / 0.225);
});

it('accepts re-read grouping only with the same digits, sign and decimal position', () => {
  expect(matchesCurrencyRetry('$29507.35', '$29,507.35')).toBe(true);
  expect(matchesCurrencyRetry('$29507.35', '$29507.35')).toBe(true);
  expect(matchesCurrencyRetry('$69;522.43', '$69,522.43')).toBe(true);
  expect(matchesCurrencyRetry('$69;522.43', '$6,952.243')).toBe(false);
  expect(matchesCurrencyRetry('$43;50', '$4350')).toBe(false);
  expect(matchesCurrencyRetry('$29507.35', '$29,507.36')).toBe(false);
  expect(matchesCurrencyRetry('$29507.35', '$295,073.5')).toBe(false);
  expect(matchesCurrencyRetry('-$39,070.50', '$39,070.50')).toBe(false);
  expect(matchesCurrencyRetry('-$39,070.50', '-$39070.50')).toBe(false);
  expect(matchesCurrencyRetry('$69;522.43', '$69.522.43')).toBe(false);
});

it('scores and expands a tilted DB contour at the configured variant threshold', async () => {
  const image = { width: 96, height: 64, stride: 384, data: new Uint8ClampedArray(96 * 64 * 4) };
  const data = new Float32Array(96 * 64);
  for (let x = 16; x < 80; x++) {
    for (let y = 15; y < 30; y++) data[(y + Math.floor(x / 4)) * 96 + x] = 0.44;
  }
  const session = { run: async () => ({ data, dims: [1, 1, 64, 96] }), release: async () => {} };
  expect(await detectLines(session, image, 'fullPage', 0.45)).toHaveLength(0);
  const [quad] = await detectLines(session, image, 'fullPage', 0.4);
  expect(quad![0].x).toBeLessThan(16);
  expect(quad![1].y - quad![0].y).toBeGreaterThan(12);
});

it('releases the detector when recognition session creation fails', async () => {
  const release = vi.fn(async () => {});
  const createSession = vi.fn().mockResolvedValueOnce({ release }).mockRejectedValueOnce(new Error('unavailable'));
  const yaml = '  character_dict:\n' + '  - a\n'.repeat(6904);
  await expect(
    PaddleOcrEngine.create({ createSession }, 'tiny', new Uint8Array(), new Uint8Array(), yaml),
  ).rejects.toThrow('unavailable');
  expect(release).toHaveBeenCalledOnce();
});

it('translates regional character boxes once and scales uncertainty into PDF points', async () => {
  const canvas = await NodeCanvasAdapter.create();
  const surface = canvas.createSurface(300, 200);
  try {
    const [region] = await orchestrateRegionOcr(
      {
        async recognize(image, _dpi, scope) {
          expect(scope).toBe('region');
          expect(image.width).toBe(80);
          return {
            orientation: 0,
            runs: [
              {
                text: 'A1',
                confidence: 92,
                x0: 5,
                y0: 4,
                x1: 30,
                y1: 20,
                characters: [
                  { start: 0, end: 1, estimated: true, bbox: { x: 5, y: 4, w: 11, h: 16 }, uncertaintyPx: 5 },
                  { start: 1, end: 2, estimated: false, bbox: { x: 20, y: 5, w: 10, h: 15 }, uncertaintyPx: 1 },
                ],
              },
            ],
          };
        },
        async dispose() {},
      },
      surface,
      2,
      4,
      [{ x: 50, y: 20, w: 40, h: 15 }],
    );
    const token = ocrWordToToken(region!.words[0]!, 0, 0, 0.5, 0.25)!;
    const page = { tokens: [token] };
    expect(locateRange(page, { tokenIndex: 0, start: 1, end: 2 })).toMatchObject({
      quality: 'aligned',
      value: '1',
      uncertaintyPt: 0.5,
      bbox: { x: 60, y: 21.25, w: 5, h: 3.75 },
    });
    expect(locateRange(page, { tokenIndex: 0, start: 0, end: 1 }).quality).toBe('estimated');
  } finally {
    surface.dispose();
  }
});

function scan(lines: string[], angle = 0, degraded = false) {
  const swap = angle === 90 || angle === 270;
  const width = swap ? 600 : 1200,
    height = swap ? 1200 : 600;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, width, height);
  ctx.translate(width / 2, height / 2);
  ctx.rotate((angle * Math.PI) / 180);
  ctx.translate(-600, -300);
  ctx.font = '42px DejaVu Sans';
  ctx.fillStyle = degraded ? '#555' : '#111';
  if (degraded) ctx.filter = 'blur(0.9px)';
  for (const [i, text] of lines.entries()) ctx.fillText(text, 80, 85 + i * 110);
  const data = ctx.getImageData(0, 0, width, height).data;
  if (degraded) {
    let seed = 17;
    for (let i = 0; i < data.length; i += 4) {
      seed = (seed * 16807) % 2147483647;
      data[i] = data[i + 1] = data[i + 2] = data[i]! + (seed % 39) - 19;
    }
  }
  return { image: { width, height, stride: width * 4, data }, canvas };
}

it('states the pinned Tiny download size in setup guidance and the README', () => {
  expect(paddleDownloadSize('tiny')).toBe('6.30 MB');
  const empty = join(tmpdir(), 'tach-redact-no-such-cache');
  expect(() => paddleFiles('tiny', empty).det.read()).toThrow('tach-redact setup (one-time 6.30 MB download');
  expect(() => paddleFiles('small', empty).det.read()).toThrow('setup --variant small (one-time 31.19 MB download');
  expect(readFileSync(join(import.meta.dirname, '../README.md'), 'utf8')).toContain(
    `PP-OCRv6 Tiny (${paddleDownloadSize('tiny')})`,
  );
});

for (const variant of ['tiny', 'small'] as const) {
  const files = paddleFiles(variant, paddleCacheDir());
  // Mandatory Real-Model CI Gate: `tiny` MUST NEVER skip; `small` runs whenever cached locally.
  const suite = variant === 'tiny' ? describe : describe.skipIf(!existsSync(files.det.path));
  suite(`PP-OCRv6 ${variant} live ONNX`, () => {
    it('pins the exact byte total of the four verified files', () => {
      for (const file of Object.values(files)) file.read();
      const total = Object.values(files).reduce((sum, file) => sum + statSync(file.path).size, 0);
      expect(total).toBe(PADDLE_MODELS[variant].downloadBytes);
    });

    let managed: ManagedNodeAdapters;
    beforeAll(async () => {
      managed = await createNodeAdapters({ enableNer: true, ocrEngine: 'paddle', variant, ocrMode: 'always' });
      expect(process.env['ORT_DISABLE_TELEMETRY']).toBe('1');
    }, 60_000);
    afterAll(async () => {
      await managed?.dispose();
    });

    it('processes a scan via the CLI with the selected variant', async () => {
      const dir = temporary();
      const input = join(dir, 'scan.pdf');
      writeFileSync(input, await scannedPdf());
      const args = [input, '--out', join(dir, 'out.pdf'), '--report-json'];
      if (variant === 'small') args.push('--variant', 'small');
      expect(await runCli(args, io)).toBe(0);
      expect(JSON.parse(io.writeOut.mock.calls[0]![0]).report).toMatchObject({
        ocrPages: [0], countsByCategory: { SSN: 1 }, selfAudit: { pixelVerificationRun: true },
      });
    });

    it('recognizes regional crops with all repeated digits intact', async () => {
      const { image } = scan(['11 000 4455']);
      const runs = (await managed.adapters.ocrEngine!.recognize(image, 300, 'region')).runs;
      expect(
        runs
          .map((r) => r.text)
          .join('')
          .replaceAll(' ', ''),
      ).toBe('110004455');
    });

    it('verifies offline, provisions an empty cache from pinned responses and rejects one changed byte', async () => {
      const network = vi.fn(async (url: string) => {
        const file = Object.values(files).find((f) => url.endsWith(`/${f.model}/resolve/main/${f.name}`))!;
        return new Response(new Uint8Array(readFileSync(file.path)));
      });
      vi.stubGlobal('fetch', network);
      expect(await runCli(['setup', '--variant', variant, '--check'], io)).toBe(0);
      expect(network).not.toHaveBeenCalled();
      const dir = temporary();
      const args = ['setup', '--cache-dir', dir];
      if (variant === 'small') args.push('--variant', variant);
      expect(await runCli(args, io)).toBe(0);
      expect(network).toHaveBeenCalledTimes(4);
      const staged = paddleFiles(variant, dir);
      const changed = readFileSync(staged.recConfig.path);
      changed[0] = changed[0]! ^ 1;
      writeFileSync(staged.recConfig.path, changed);
      expect(await runCli([...args, '--check'], io)).toBe(2);
      await expect(
        createNodeAdapters({ enableNer: false, ocrEngine: 'paddle', variant, cacheDir: dir, ocrMode: 'always' }),
      ).rejects.toThrow(/SHA-256/);
      expect(network).toHaveBeenCalledTimes(4);
    });

    it.each([
      ['W-2', false, 0],
      ['1099-B', false, 0],
      ['W-2', true, 0],
      ['1099-B', true, 0],
      ['W-2', false, 3],
      ['1099-B', false, 90],
      ['W-2', false, 180],
      ['1099-B', false, 270],
    ] as const)('locates exact fields on Form %s (degraded %s, rotation %i)', async (form, degraded, angle) => {
      const { image } = scan([`Form ${form}`, 'ALEX EXAMPLE', '900-00-1234', '$125,000.00'], angle, degraded);
      const { runs, orientation } = await managed.adapters.ocrEngine!.recognize(image, 300, 'fullPage');
      expect(orientation).toBe(angle === 3 ? 0 : (360 - angle) % 360);
      for (const [word, left, right, baseline] of [
        ['ALEX', 80, 186, 195],
        ['EXAMPLE', 205, 394, 195],
        ['900-00-1234', 82, 349, 305],
        ['$125,000.00', 83, 344, 415],
      ] as const) {
        const run = runs.find((r) => r.text === word);
        expect(run, runs.map((r) => r.text).join(' ')).toBeDefined();
        expect(run!.characters).toHaveLength(word.length);
        expect(run!.confidence).toBeGreaterThan(85);
        const theta = (angle * Math.PI) / 180;
        const x = (left + right) / 2 - 600,
          y = baseline - 16 - 300;
        expect(
          Math.abs((run!.x0 + run!.x1) / 2 - (image.width / 2 + x * Math.cos(theta) - y * Math.sin(theta))),
        ).toBeLessThan(7);
        expect(
          Math.abs((run!.y0 + run!.y1) / 2 - (image.height / 2 + x * Math.sin(theta) + y * Math.cos(theta))),
        ).toBeLessThan(7);
        expect(Math.abs(Math.max(run!.x1 - run!.x0, run!.y1 - run!.y0) - (right - left))).toBeLessThan(9);
      }
    });

    it('burns SSN ink without touching the adjacent amount on a 300 DPI image-only PDF', async () => {
      const { canvas } = scan(['Summary of earnings', 'SSN:000-00-1234$85,000']);
      const doc = await PDFDocument.create();
      const image = await doc.embedPng(canvas.toBuffer('image/png'));
      doc.addPage([288, 144]).drawImage(image, { width: 288, height: 144 });
      const input = await doc.save();
      const result = await redactPdf(input, managed.adapters, { enableNer: true, ocrMode: 'always' });
      expect(result.verdict, JSON.stringify(result.report.assurance)).toBe('verified');
      expect(result.report.countsByCategory.SSN).toBe(1);
      expect(result.report.selfAudit).toMatchObject({
        pixelVerificationRun: true,
        passed: true,
        protectedTokensPreserved: 1,
      });
      expect(result.redactedText).toContain('$85,000');
      expect(result.redactedText).not.toContain('1234');
      const { pdf, canvas: renderer } = managed.adapters;
      const read = async (bytes: Uint8Array) => {
        const { surface } = await pdf.renderPageToSurface(bytes, 0, 200, 4096, renderer);
        try {
          return surface.readLuma!();
        } finally {
          surface.dispose?.();
        }
      };
      const before = await read(input),
        after = await read(result.pdfBytes);
      // Ground truth from canvas advances, independent of detector or CTC boxes.
      const ctx = canvas.getContext('2d');
      // Render both PDFs at the pipeline's 200 DPI scanned burn resolution.
      // A second resampling back to 300 DPI would move antialiased edges.
      const start = Math.ceil(((80 + ctx.measureText('SSN:').width) * 2) / 3);
      const advance = Math.round(((80 + ctx.measureText('SSN:000-00-1234').width) * 2) / 3);
      // A glyph's left side bearing is blank. Begin at the first source
      // ink column of the dollar sign and include every inter-glyph gap.
      let split = advance;
      while (
        split < 420 &&
        !Array.from({ length: 35 }, (_, y) => before.data[(y + 103) * before.width + split]!).some(
          (pixel) => pixel < 255,
        )
      )
        split++;
      expect(split - advance).toBeLessThan(5);
      let lost = 0,
        leaked = 0,
        ink = 0;
      for (let y = 103; y < 138; y++) {
        for (let x = start; x < 420; x++) {
          const p = y * before.width + x;
          if (x >= split) {
            if (before.data[p] !== after.data[p]) lost++;
          } else if (before.data[p]! < 150) {
            ink++;
            if (after.data[p]! > 60) leaked++;
          }
        }
      }
      expect(ink).toBeGreaterThan(1000);
      expect(leaked).toBe(0);
      expect(lost).toBe(0);
      for (let y = 111; y < 129; y++) {
        expect(after.data.slice(y * after.width + start + 5, y * after.width + split - 5).every((l) => l < 60)).toBe(
          true,
        );
      }
    });
  });
}
