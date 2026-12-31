import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeCanvasAdapter } from '../src/cli/canvasAdapter.ts';
import { runCli } from '../src/cli/cli.ts';
import { OutputPathError, PublishPartialError, publishFileAtomic } from '../src/cli/fsSafety.ts';
import { createNodeAdapters, NodePdfJsAdapter, redactPdfBufferNode, redactPdfFile } from '../src/cli/index.ts';
import { resolveModelPaths } from '../src/cli/onnxAdapter.ts';
import { readPaddleAssets } from '../src/cli/paddleAssets.ts';
import { burnAndRebuildPdf } from '../src/core/burn.ts';
import { finalizeRedaction } from '../src/core/finalize.ts';
import { detectFormTypes, detectPageFormInstances, evaluateFormMinimums } from '../src/core/forms.ts';
import {
  collectBurnedTokenKeys,
  freezePreservationObligations,
  reconcileLedger,
  reconcileOutputAudit,
} from '../src/core/ledger.ts';
import { auditOutputPixels, inspectOutputDocument } from '../src/core/outputWitness.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import { detectProtectedSpans } from '../src/core/protect.ts';
import { classifyPageTokens } from '../src/core/tokenClass.ts';
import { buildRedactWorkerResponse } from '../src/core/workerProtocol.ts';
import type { OnnxNerAdapter, PageData, PageToken, RedactionCategory, RedactionSpan, TokenClass } from '../src/core/types.ts';
import {
  createSyntheticMultiPage1099BPdf,
  createSyntheticThreeUpW2Pdf,
  createSyntheticW2Pdf,
} from './helpers/syntheticPdfs.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRowPage(rows: readonly string[]): PageData {
  const tokens: PageToken[] = [];
  let tokenIndex = 0;
  for (let ri = 0; ri < rows.length; ri += 1) {
    let x = 40;
    const y = 40 + ri * 18;
    for (const str of rows[ri]!.split(/\s+/).filter(Boolean)) {
      const w = Math.max(8, str.length * 6);
      tokens.push({ str, x, y, w, h: 10, fontSize: 10, page: 0, tokenIndex });
      x += w + 5;
      tokenIndex += 1;
    }
  }
  return {
    pageIndex: 0,
    width: 612,
    height: 792,
    tokens,
    rawCharCount: tokens.reduce((a, t) => a + t.str.length, 0),
    isImageOnly: false,
    ocrUsed: false,
  };
}

async function buildLinesPdf(
  lines: readonly { readonly text: string; readonly x: number; readonly y: number; readonly size?: number }[],
  drawInvisibleWhiteDivider = false,
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  if (drawInvisibleWhiteDivider) {
    // Invisible white-on-white vertical rule MUST NEVER change any classification or verdict.
    page.drawLine({
      start: { x: 200, y: 760 },
      end: { x: 200, y: 100 },
      thickness: 1,
      color: rgb(1, 1, 1),
    });
  }
  for (const l of lines) {
    page.drawText(l.text, { x: l.x, y: 792 - l.y, size: l.size ?? 10, font, color: rgb(0, 0, 0) });
  }
  return doc.save();
}

async function buildBenign1099DivPdf(): Promise<Uint8Array> {
  return buildLinesPdf([
    { text: 'Form 1099-DIV Dividends and Distributions 2025', x: 40, y: 44, size: 12 },
    { text: "PAYER'S name", x: 40, y: 80, size: 8 },
    { text: 'Fidelity Brokerage Services LLC', x: 40, y: 96, size: 10 },
    { text: "PAYER'S TIN", x: 300, y: 80, size: 8 },
    { text: '04-3523567', x: 300, y: 96, size: 10 },
    { text: "RECIPIENT'S name", x: 40, y: 134, size: 8 },
    { text: 'MARIA ELENA VASQUEZ', x: 40, y: 150, size: 11 },
    { text: '418 CEDAR CREEK ROAD', x: 40, y: 166, size: 10 },
    { text: 'AUSTIN, TX 78701', x: 40, y: 182, size: 10 },
    { text: "RECIPIENT'S TIN", x: 300, y: 134, size: 8 },
    { text: '666-12-3456', x: 300, y: 150, size: 11 },
    { text: '1a Total ordinary dividends', x: 40, y: 224, size: 9 },
    { text: '$4,820.50', x: 220, y: 224, size: 10 },
    { text: '1b Qualified dividends', x: 40, y: 244, size: 9 },
    { text: '$3,910.00', x: 220, y: 244, size: 10 },
    { text: '7 Foreign tax paid', x: 40, y: 264, size: 9 },
    { text: '$142.30', x: 220, y: 264, size: 10 },
  ]);
}

describe('1. Default-ambiguous same-row token classifier table', () => {
  const cases: readonly { readonly row: string; readonly target: string; readonly expected: TokenClass }[] = [
    { row: 'Box 1 Wages $1,240.00', target: '$1,240.00', expected: 'value' },
    { row: 'Total 24,000', target: '24,000', expected: 'value' },
    { row: 'Rate 3.5%', target: '3.5%', expected: 'value' },
    { row: 'Qty 125.5000', target: '125.5000', expected: 'value' },
    { row: 'ISIN US0378331005 AAPL $10,000.00', target: 'US0378331005', expected: 'value' },
    { row: 'CUSIP 67066G104 $11,200.00', target: '67066G104', expected: 'value' },
    { row: '900-00-1234', target: '900-00-1234', expected: 'identifier' },
    { row: 'AB7654321', target: 'AB7654321', expected: 'identifier' },
    { row: 'Account number: 7654321', target: '7654321', expected: 'identifier' },
    { row: 'user@example.test', target: 'user@example.test', expected: 'identifier' },
    { row: '(415) 555-0192', target: '(415)', expected: 'identifier' },
    { row: 'Phone: 415-555-0192', target: '415-555-0192', expected: 'identifier' },
    { row: '900-00-', target: '900-00-', expected: 'identifier' },
    { row: 'Form W-2 2025', target: 'W-2', expected: 'structural' },
    { row: 'Form W-2 2025', target: '2025', expected: 'structural' },
    { row: 'SAN FRANCISCO, CA 94105', target: '94105', expected: 'structural' },
    { row: 'Employer EIN: 12-3456789', target: '12-3456789', expected: 'structural' },
    { row: '12-3456789', target: '12-3456789', expected: 'identifier' },
    // Ambiguous defaults (force review whether burned or kept)
    { row: '125000', target: '125000', expected: 'ambiguous' },
    { row: '7654321', target: '7654321', expected: 'ambiguous' },
    { row: 'AAPL 037833100 125.5000 $28,450.25', target: '037833100', expected: 'ambiguous' },
    { row: '1234', target: '1234', expected: 'ambiguous' },
    { row: '9 0 0 0 0 1 2 3 4', target: '9', expected: 'ambiguous' },
    { row: '04/12/1988', target: '04/12/1988', expected: 'ambiguous' },
  ];

  it.each(cases)('classifies "$target" in "$row" as $expected', ({ row, target, expected }) => {
    const page = makeRowPage([row]);
    const classified = classifyPageTokens(page, { redactEin: false });
    const hit = classified.find((c) => c.text === target);
    expect(hit?.tokenClass, JSON.stringify(hit)).toBe(expected);
  });

  it('classifies unlabelled dates near a page birth cue as ambiguous (1095-A coverage/DOB safety)', () => {
    const page = makeRowPage([
      'Form 1095-A Health Insurance Marketplace Statement 2025',
      "Covered Individual's Name   Date of Birth   Coverage Start   Coverage End",
      'ALEXANDER VANCE   04/12/1988   01/01/2025   12/31/2025',
    ]);
    const classified = classifyPageTokens(page, { redactEin: false });
    for (const date of ['04/12/1988', '01/01/2025', '12/31/2025']) {
      expect(classified.find((c) => c.text === date)?.tokenClass).toBe('ambiguous');
    }
  });
});

describe('2. Sabotage tests: broken/empty/burn-all/random detector must NEVER produce wrong verified', () => {
  it('empty, burn-everything, and random detectors never yield verified on W-2 or ambiguous layout', async () => {
    const pdf = new NodePdfJsAdapter();
    const canvas = await NodeCanvasAdapter.create();
    const managed = await createNodeAdapters({ enableNer: true, ocrMode: 'never', ocrEngine: 'tesseract' });
    try {
      const w2Bytes = await createSyntheticW2Pdf();
      const pages = await pdf.extractPages(w2Bytes);
      const obligations = freezePreservationObligations(pages, { redactEin: false });
      const allProtected = pages.flatMap((p) => detectProtectedSpans(p));

      const emptySpans: RedactionSpan[] = [];
      const burnAllSpans: RedactionSpan[] = pages.flatMap((p) =>
        p.tokens.map((t, i) => ({
          id: `all_${i}`,
          page: p.pageIndex,
          category: 'SSN' as RedactionCategory,
          bbox: { x: t.x, y: t.y, w: t.w, h: t.h },
          confidence: 1,
          source: 'manual' as const,
          tokenIndices: [t.tokenIndex],
          value: t.str,
        })),
      );
      const randomSpans: RedactionSpan[] = pages.flatMap((p) =>
        p.tokens
          .filter((_, idx) => idx % 3 === 0)
          .map((t, i) => ({
            id: `rnd_${i}`,
            page: p.pageIndex,
            category: 'NAME' as RedactionCategory,
            bbox: { x: t.x, y: t.y, w: t.w, h: t.h },
            confidence: 0.9,
            source: 'spatial' as const,
            tokenIndices: [t.tokenIndex],
            value: t.str,
          })),
      );

      for (const [mode, spans] of [
        ['empty', emptySpans],
        ['burn_all', burnAllSpans],
        ['random', randomSpans],
      ] as const) {
        const burned = await burnAndRebuildPdf(
          w2Bytes,
          pages,
          spans,
          allProtected,
          pdf,
          canvas,
          true,
          obligations.frozenValueKeys,
        );
        const surface = await pdf.renderPageToSurface(burned.pdfBytes, 0, 200, 4096, canvas, false);
        const witness = await auditOutputPixels(
          [{
            pageIndex: 0,
            surface: surface.surface,
            pageWidth: surface.pageWidth,
            pageHeight: surface.pageHeight,
            scaleX: surface.scaleX ?? surface.scale,
            scaleY: surface.scaleY ?? surface.scale,
            dpi: 200,
          }],
          managed.adapters.ocr!,
          { redactEin: false, expectedPageCount: 1 },
        );
        surface.surface.dispose?.();
        const docInsp = await inspectOutputDocument(burned.pdfBytes, false, pdf);
        const burnedKeys = collectBurnedTokenKeys(pages, spans, burned.visuallyOccludedProtectedTokens);
        const ledger = reconcileLedger(obligations, burnedKeys, docInsp.outPages);
        const audit = reconcileOutputAudit(docInsp, spans, obligations.valueTokens, {
          redactedText: burned.redactedText,
          visualBarsVerified: burned.visualBarsVerified,
          barStraddleClean: burned.barStraddleClean,
          residualPixelFindings: witness.findings.length,
          ambiguousOutputTokenCount: witness.ambiguousOutputTokenCount,
          pixelVerificationRun: true,
          unverifiedPixelPages: witness.unverifiedPages,
          visuallyOccludedProtectedTokens: burned.visuallyOccludedProtectedTokens,
        });
        const formsByPage = detectPageFormInstances(pages);
        const counts: Record<RedactionCategory, number> = {
          SSN: 0, ITIN: 0, NAME: 0, STREET_ADDRESS: 0, DOB: 0,
          ACCOUNT_NUMBER: 0, EIN: 0, EMAIL: 0, PHONE: 0, BARCODE: 0,
        };
        for (const s of spans) counts[s.category] += 1;
        const formFloorMisses = evaluateFormMinimums(formsByPage, undefined, detectFormTypes(pages), counts);
        const res = finalizeRedaction(
          burned,
          {
            pageCount: 1,
            ocrPages: [],
            imageOnlyUnscannedPages: [],
            nerUsed: true,
            nerStatus: 'loaded',
            redactEin: false,
            formTypesDetected: detectFormTypes(pages),
            formsByPage,
            formFloorMisses,
            countsByCategory: counts,
            totalRedactions: spans.length,
            boxes: [],
            protectedTokenCount: allProtected.length,
            droppedHiddenTokenCount: burned.droppedHiddenTokenCount,
            ledger,
            coverage: [],
            selfAudit: audit,
            warnings: [],
          },
          { imageDecodeErrorPages: [], documentInspectFailed: false, hasXfa: false, checkInk: true },
        );
        expect(res.verdict, `sabotage mode=${mode} MUST NEVER return verified`).not.toBe('verified');
      }

      // Dead NER sabotage (all-zero logits AND all-NaN logits): MUST fail canary -> nerStatus='unavailable' -> withheld review!
      const realTok = readFileSync(resolveModelPaths()!.tokenizerPath, 'utf8');
      const divWithUnanchoredName = await PDFDocument.load(await buildBenign1099DivPdf());
      const f = await divWithUnanchoredName.embedFont(StandardFonts.Helvetica);
      divWithUnanchoredName.getPage(0).drawText('Jordan Rivera lives here', { x: 40, y: 200, size: 10, font: f });
      const probeBytes = new Uint8Array(await divWithUnanchoredName.save());

      for (const [label, fillVal] of [['all_zero', 0], ['all_nan', Number.NaN]] as const) {
        const deadNer: OnnxNerAdapter = {
          tokenizerJson: realTok,
          async run(input) {
            const logits = new Float32Array(input.seqLen * 5).fill(fillVal);
            return { logits, seqLen: input.seqLen, numLabels: 5 };
          },
        };
        const deadRes = await redactPdf(
          probeBytes,
          { pdf, canvas, ocr: managed.adapters.ocr!, ner: deadNer },
          { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true },
        );
        expect(deadRes.verdict, `dead NER (${label}) MUST NEVER return verified`).not.toBe('verified');
        expect(deadRes.withheld, `dead NER (${label}) MUST withhold output`).toBe(true);
        expect(deadRes.report.nerStatus).toBe('unavailable');
      }
    } finally {
      await managed.dispose();
    }
  }, 90_000);

  it('deep-freezes preservation obligations and catches faint dropped tax values (gray 0.94) + duplicate output witness pages', async () => {
    const managed = await createNodeAdapters({
      enableNer: true,
      ocrMode: 'auto',
      ocrEngine: 'paddle',
      variant: 'tiny',
      verifyOutputPixels: true,
    });
    const canvas = await NodeCanvasAdapter.create();
    try {
      // 1. Deep-frozen obligations resist runtime mutation (incl. forEach 3rd callback arg & nested token snapshots)
      const p = makeRowPage(['Box 1 Wages: $125,000.00', '000-00-1234$85000.00']);
      const origCharBox = { x: 10, y: 20, w: 8, h: 10 };
      const origWidget = { x: 10, y: 20, w: 80, h: 12 };
      const valTokMut: PageToken = {
        ...p.tokens.find((t) => t.str === '$125,000.00')!,
        characters: [{ start: 0, end: 1, bbox: origCharBox }],
        widgetRect: origWidget,
      };
      const pageWithNested: PageData = {
        ...p,
        tokens: p.tokens.map((t) => (t.tokenIndex === valTokMut.tokenIndex ? valTokMut : t)),
      };
      const obs = freezePreservationObligations([pageWithNested], { redactEin: false });
      expect(Object.isFrozen(obs)).toBe(true);
      expect(Object.isFrozen(obs.valueTokens)).toBe(true);
      expect(Object.isFrozen(obs.valueTokens[0])).toBe(true);
      expect(Object.isFrozen(obs.frozenValueKeys)).toBe(true);
      expect(Object.isFrozen(obs.classifiedByPage)).toBe(true);
      expect(() => { (obs.valueTokens as PageToken[]).push(p.tokens[0]!); }).toThrow();
      // Callback 3rd arg MUST be the frozen facade (never the mutable backing Map/Set)!
      obs.classifiedByPage.forEach((_v, _k, mapArg) => {
        expect(mapArg).toBe(obs.classifiedByPage);
        expect(Object.isFrozen(mapArg)).toBe(true);
        expect('set' in mapArg).toBe(false);
      });
      obs.frozenValueKeys.forEach((_v, _v2, setArg) => {
        expect(setArg).toBe(obs.frozenValueKeys);
        expect(Object.isFrozen(setArg)).toBe(true);
        expect('add' in setArg).toBe(false);
      });
      // Nested characters / bbox / widgetRect snapshots MUST be deeply frozen & detached from source token
      const snapVal = obs.valueTokens.find((t) => t.str === '$125,000.00')!;
      expect(Object.isFrozen(snapVal.characters)).toBe(true);
      expect(Object.isFrozen(snapVal.characters![0])).toBe(true);
      expect(Object.isFrozen(snapVal.characters![0]!.bbox)).toBe(true);
      expect(Object.isFrozen(snapVal.widgetRect)).toBe(true);
      origCharBox.x = 999;
      origWidget.x = 888;
      expect(snapVal.characters![0]!.bbox.x).toBe(10);
      expect(snapVal.widgetRect!.x).toBe(10);
      // Ungrouped embedded currency "$85000.00" freezes the full amount (not truncated "$850")
      expect(obs.valueTokens.some((t) => t.str === '$85000.00')).toBe(true);

      // 2. Faint $3,910.00 at gray 0.94 dropped by ink filter MUST NOT verify (Opus P0-4 / Astra P0-2)!
      const faintDoc = await PDFDocument.load(await buildBenign1099DivPdf());
      const fp = faintDoc.getPage(0);
      const fFont = await faintDoc.embedFont(StandardFonts.Helvetica);
      fp.drawText('Box 2a Capital gain: ', { x: 40, y: 240, size: 10, font: fFont, color: rgb(0, 0, 0) });
      fp.drawText('$3,910.00', { x: 150, y: 240, size: 10, font: fFont, color: rgb(0.94, 0.94, 0.94) });
      const faintRes = await redactPdf(new Uint8Array(await faintDoc.save()), managed.adapters, {
        enableNer: true,
        ocrMode: 'auto',
        verifyOutputPixels: true,
      });
      expect(faintRes.verdict, 'Faint dropped $3,910.00 MUST NOT verify').not.toBe('verified');
      expect(faintRes.report.assurance.reasons.some((r) => r.code === 'PROTECTED_TOKEN_DROPPED')).toBe(true);

      // 2b. Paired black vs gray-0.94/0.97 faint ambiguous tokens (Opus P0-2 / Astra P0-1) MUST NEVER verify
      //     across BOTH Paddle Tiny AND Tesseract!
      const tessManaged = await createNodeAdapters({
        enableNer: true,
        ocrMode: 'auto',
        ocrEngine: 'tesseract',
        verifyOutputPixels: true,
      });
      try {
        const makeFaintProbe = async (base: Uint8Array, label: string, val: string, gray: number): Promise<Uint8Array> => {
          const d = await PDFDocument.load(base);
          const pg = d.getPage(0);
          const f = await d.embedFont(StandardFonts.Helvetica);
          pg.drawText(label, { x: 40, y: 250, size: 10, font: f, color: rgb(0, 0, 0) });
          pg.drawText(val, { x: 160, y: 250, size: 10, font: f, color: rgb(gray, gray, gray) });
          return new Uint8Array(await d.save());
        };
        const divBase = await buildBenign1099DivPdf();
        const w2Base = await createSyntheticW2Pdf();
        for (const [label, pdfBytes] of [
          ['1099-DIV black 125000', await makeFaintProbe(divBase, 'Capital gain ', '125000', 0)],
          ['1099-DIV gray-0.94 125000', await makeFaintProbe(divBase, 'Capital gain ', '125000', 0.94)],
          ['1099-DIV gray-0.97 125000', await makeFaintProbe(divBase, 'Capital gain ', '125000', 0.97)],
          ['W-2 gray-0.94 Clock 7654321', await makeFaintProbe(w2Base, 'Clock ', '7654321', 0.94)],
          ['W-2 gray-0.97 Clock 7654321', await makeFaintProbe(w2Base, 'Clock ', '7654321', 0.97)],
        ] as const) {
          for (const [engName, ad] of [
            ['paddle-tiny', managed.adapters],
            ['tesseract', tessManaged.adapters],
          ] as const) {
            const r = await redactPdf(pdfBytes, ad, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
            expect(r.verdict, `${label} (${engName}) MUST NOT verify`).not.toBe('verified');
            expect(r.withheld, `${label} (${engName}) MUST withhold`).toBe(true);
            expect(r.report.ledger?.ambiguousCount ?? 0, `${label} (${engName}) keeps frozen ambiguity`).toBeGreaterThanOrEqual(1);
          }
        }
      } finally {
        await tessManaged.dispose();
      }

      // 3. Duplicate output-witness page indices [0, 0] MUST be flagged unverified (Astra P0-7)!
      const surf = canvas.createSurface(200, 100);
      const stubOcr = { async recognizePage() { return [{ text: 'Summary', x0: 10, y0: 10, x1: 80, y1: 25, confidence: 95 }]; } };
      const dupRes = await auditOutputPixels(
        [
          { pageIndex: 0, surface: surf, pageWidth: 200, pageHeight: 100, scaleX: 1, scaleY: 1, dpi: 200 },
          { pageIndex: 0, surface: surf, pageWidth: 200, pageHeight: 100, scaleX: 1, scaleY: 1, dpi: 200 },
        ],
        stubOcr,
        { redactEin: false, expectedPageCount: 1 },
      );
      expect(dupRes.unverifiedPages).toContain(0);
      surf.dispose?.();
    } finally {
      await managed.dispose();
    }
  }, 60_000);
});

describe('3. Geometry fuzz: moving lines/boxes on ambiguous pages -> ZERO verified', () => {
  it('60 random coordinate/spacing/divider mutations on ambiguous pages produce 0 verified outcomes', () => {
    // Deterministic LCG PRNG
    let seed = 0x51f15e;
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    let verifiedCount = 0;
    for (let iter = 0; iter < 60; iter += 1) {
      const dx1 = Math.round(next() * 240);
      const dx2 = Math.round(next() * 240);
      const dy1 = 12 + Math.round(next() * 60);
      const dy2 = 12 + Math.round(next() * 60);
      const val = iter % 2 === 0 ? '125000' : '7654321';
      const tokens: PageToken[] = [
        { str: 'Account', x: 40 + dx1, y: 60, w: 42, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: 'number', x: 86 + dx1, y: 60, w: 38, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: iter % 2 === 0 ? 'Cash' : 'Checking', x: 40 + dx2, y: 60 + dy1, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: val, x: 40 + dx2, y: 60 + dy1 + dy2, w: 44, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      ];
      const page: PageData = {
        pageIndex: 0, width: 612, height: 792, tokens, rawCharCount: 30, isImageOnly: false, ocrUsed: false,
      };
      const obs = freezePreservationObligations([page], { redactEin: false });
      // Test BOTH dispositions (kept AND burned): neither may verify!
      for (const burnedKeys of [new Set<string>(), new Set<string>(['0:3'])]) {
        const ledger = reconcileLedger(obs, burnedKeys);
        if (ledger.ambiguousCount === 0) verifiedCount += 1;
        expect(ledger.ambiguousKept + ledger.ambiguousBurned).toBeGreaterThanOrEqual(1);
      }
    }
    // Verify non-numeric open-ended exemptions are closed (Astra P0-3) and Opus P0-1/P0-2 shape traps stay non-verified:
    for (const [line, target, expected] of [
      ['Employee ID 48213', '48213', 'ambiguous'],
      ['Student ID 73914', '73914', 'ambiguous'],
      ['Badge # 4821', '4821', 'ambiguous'],
      ['PO Box 4821', '4821', 'ambiguous'],
      ['Birthday 04/12/1988 $500.00', '04/12/1988', 'ambiguous'],
      ['04/12/2015 $2,000.00', '04/12/2015', 'ambiguous'],
      ['12 March 1995', '12', 'ambiguous'],
      ['12 March 1995', '1995', 'ambiguous'],
      ['Masked XXX-XX-XXXX', 'XXX-XX-XXXX', 'identifier'],
      ['Masked ***-**-****', '***-**-****', 'identifier'],
      ['Code AB_CD', 'AB_CD', 'ambiguous'],
      ['Ref ACCT#NONE', 'ACCT#NONE', 'ambiguous'],
    ] as const) {
      const p = makeRowPage([line]);
      const cls = classifyPageTokens(p, { redactEin: false });
      const hit = cls.find((c) => c.text === target);
      expect(hit?.tokenClass, `line="${line}" token="${target}"`).toBe(expected);
    }
    expect(verifiedCount).toBe(0);
  });
});

describe('4. Mandatory Real-Model Gate + Frozen Positive-Control Yield Floor + R1-R14 Counterexamples', () => {
  it('verifies real Mozilla NER + PaddleOCR Tiny assets are provisioned (ZERO conditional skips)', () => {
    expect(resolveModelPaths(), 'Mozilla NER must be provisioned in CI/local cache').not.toBeNull();
    const tiny = readPaddleAssets('tiny');
    expect(tiny.det.byteLength).toBeGreaterThan(100_000);
    expect(tiny.rec.byteLength).toBeGreaterThan(100_000);
  });

  it('frozen positive-control yield floor: benign W-2 (single + 3-up) and benign 1099-DIV verify 100% with real NER + OCR', async () => {
    const managed = await createNodeAdapters({
      enableNer: true,
      ocrMode: 'auto',
      ocrEngine: 'paddle',
      variant: 'tiny',
      verifyOutputPixels: true,
    });
    const pdf = new NodePdfJsAdapter();
    try {
      expect(managed.modelLoaded).toBe(true);
      expect(managed.ocrDataAvailable).toBe(true);

      const positiveControls: readonly {
        readonly name: string;
        readonly bytes: Uint8Array;
        readonly secrets: readonly string[];
        readonly values: readonly string[];
      }[] = [
        {
          name: 'benign_w2',
          bytes: await createSyntheticW2Pdf(),
          secrets: ['900-00-1234', 'ALEXANDER J VANCE', '742 EVERGREEN TERRACE', 'CTL-884129'],
          values: ['$185,400.00', '$38,210.50', '$23,000.00', '$14,890.00'],
        },
        {
          name: 'benign_3up_w2',
          bytes: await createSyntheticThreeUpW2Pdf(),
          secrets: ['000-00-1234', 'ALEXANDER', 'EVERGREEN'],
          values: ['$185,400.00', '$38,210.50'],
        },
        {
          name: 'benign_1099_div',
          bytes: await buildBenign1099DivPdf(),
          secrets: ['666-12-3456', 'MARIA ELENA VASQUEZ', '418 CEDAR CREEK ROAD'],
          values: ['$4,820.50', '$3,910.00', '$142.30'],
        },
      ];

      for (const tc of positiveControls) {
        const res = await redactPdf(tc.bytes, managed.adapters, {
          enableNer: true,
          ocrMode: 'auto',
          verifyOutputPixels: true,
        });
        expect(res.verdict, `${tc.name} failed positive-control yield floor: ${JSON.stringify(res.report.assurance)}`).toBe('verified');
        if (res.verdict !== 'verified') throw new Error(`expected verified on ${tc.name}`);
        const outPages = await pdf.extractPages(res.pdf);
        const outText = outPages.map((p) => p.tokens.map((t) => t.str).join(' ')).join('\n');
        for (const secret of tc.secrets) {
          expect(outText, `${tc.name} leaked ${secret}`).not.toContain(secret);
          expect(res.auditedText, `${tc.name} auditedText leaked ${secret}`).not.toContain(secret);
        }
        for (const val of tc.values) {
          expect(outText, `${tc.name} dropped ${val}`).toContain(val);
          expect(res.auditedText, `${tc.name} auditedText dropped ${val}`).toContain(val);
        }
      }

      // Benign 1099-B with unlabelled all-digit CUSIPs -> honest `review` (privacyUncertain: true, withheld)
      const b1099 = await redactPdf(await createSyntheticMultiPage1099BPdf(2), managed.adapters, {
        enableNer: true,
        ocrMode: 'never',
        verifyOutputPixels: true,
      });
      expect(b1099.verdict).toBe('review');
      if (b1099.verdict !== 'review') throw new Error('expected review');
      expect(b1099.privacyUncertain).toBe(true);
      expect(b1099.withheld).toBe(true);
      expect(b1099.pdfBytes.byteLength).toBe(0);
    } finally {
      await managed.dispose();
    }
  }, 120_000);

  it('R1-R14 counterexamples as compact data rows: never verified and wrong, white-on-white pixel equivalence, AB7654321 burned on shape', async () => {
    const managed = await createNodeAdapters({
      enableNer: true,
      ocrMode: 'never',
      ocrEngine: 'tesseract',
      verifyOutputPixels: true,
    });
    try {
      const counterexamples: readonly {
        readonly name: string;
        readonly lines: readonly { readonly text: string; readonly x: number; readonly y: number }[];
        readonly expectBurnedAccount?: boolean;
        readonly expectNotBurnedAmbiguous?: boolean;
      }[] = [
        {
          name: 'R14_cash_account_balance_125000',
          lines: [
            { text: 'Form 1099-DIV 2025', x: 40, y: 40 },
            { text: 'Account number', x: 40, y: 80 },
            { text: 'Cash account balance', x: 40, y: 100 },
            { text: '125000', x: 40, y: 120 },
          ],
          expectNotBurnedAmbiguous: true,
        },
        {
          name: 'R14_checking_7654321',
          lines: [
            { text: 'Form 1099-INT 2025', x: 40, y: 40 },
            { text: 'Account number', x: 40, y: 80 },
            { text: 'Checking', x: 40, y: 100 },
            { text: '7654321', x: 40, y: 120 },
          ],
        },
        {
          name: 'R14_checking_AB7654321_burned_on_shape',
          lines: [
            { text: 'Form 1099-INT 2025', x: 40, y: 40 },
            { text: 'Account number', x: 40, y: 80 },
            { text: 'Checking', x: 40, y: 100 },
            { text: 'AB7654321', x: 40, y: 120 },
          ],
          expectBurnedAccount: true,
        },
        {
          name: 'R14_1095a_ambiguous_dates',
          lines: [
            { text: 'Form 1095-A Health Insurance Marketplace Statement 2025', x: 40, y: 40 },
            { text: 'Covered Individual   Date of Birth   Coverage Start   Coverage End', x: 40, y: 80 },
            { text: 'JORDAN RIVERA   04/12/1988   01/01/2025   12/31/2025', x: 40, y: 100 },
          ],
        },
        {
          name: 'R14_wrapped_ssn_fragment',
          lines: [
            { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40 },
            { text: '900-00-', x: 40, y: 80 },
            { text: '1234', x: 40, y: 98 },
          ],
        },
        {
          name: 'R14_unlabelled_all_digit_cusip',
          lines: [
            { text: 'Form 1099-B 2025', x: 40, y: 40 },
            { text: 'AAPL   037833100   100.0000   $18,500.00', x: 40, y: 80 },
          ],
        },
      ];

      for (const tc of counterexamples) {
        const bytes = await buildLinesPdf(tc.lines);
        const res = await redactPdf(bytes, managed.adapters, {
          enableNer: true,
          ocrMode: 'never',
          verifyOutputPixels: true,
        });
        expect(res.verdict, `${tc.name} MUST NEVER verify`).not.toBe('verified');
        expect(res.withheld, `${tc.name} must withhold export`).toBe(true);
        if (tc.expectBurnedAccount) {
          expect(res.report.countsByCategory.ACCOUNT_NUMBER).toBeGreaterThanOrEqual(1);
        }
        if (tc.expectNotBurnedAmbiguous) {
          expect(res.report.countsByCategory.ACCOUNT_NUMBER).toBe(0);
          expect(res.report.ledger?.ambiguousKept).toBeGreaterThanOrEqual(1);
        }
      }

      // R14 + R1 adversarial counterexamples appended onto a COMPLETE verified benign W-2 / 1099-DIV
      // positive-control background so each row fails specifically on its target invariant (not EXPECTED_IDENTIFIER_MISSING)!
      const benignDivBase = await buildBenign1099DivPdf();
      const benignW2Base = await createSyntheticW2Pdf();

      const addLinesToBase = async (
        baseBytes: Uint8Array,
        extra: readonly { readonly text: string; readonly x: number; readonly y: number }[],
      ): Promise<Uint8Array> => {
        const doc = await PDFDocument.load(baseBytes);
        const page = doc.getPage(0);
        const font = await doc.embedFont(StandardFonts.Helvetica);
        for (const item of extra) {
          page.drawText(item.text, { x: item.x, y: 792 - item.y, size: 10, font, color: rgb(0, 0, 0) });
        }
        return new Uint8Array(await doc.save());
      };

      const fullBackgroundCases: readonly {
        readonly name: string;
        readonly base: Uint8Array;
        readonly extra: readonly { readonly text: string; readonly x: number; readonly y: number }[];
      }[] = [
        { name: 'Opus_P0_1_employee_id', base: benignW2Base, extra: [{ text: 'Employee ID 48213', x: 40, y: 540 }] },
        { name: 'Opus_P0_1_badge_hash', base: benignDivBase, extra: [{ text: 'Badge # 4821', x: 40, y: 540 }] },
        { name: 'Opus_P0_1_standalone_po_box', base: benignDivBase, extra: [{ text: 'PO Box 4821', x: 40, y: 540 }] },
        {
          name: 'Opus_P0_1_employer_state_id_clock',
          base: benignW2Base,
          extra: [
            { text: "Employer's state ID number CA 1234567", x: 40, y: 540 },
            { text: 'Clock 7654321', x: 420, y: 540 },
          ],
        },
        {
          name: 'Opus_P0_2_dependent_birthday_credit',
          base: benignDivBase,
          extra: [
            { text: 'Dependent Birthday Credit', x: 40, y: 520 },
            { text: '04/12/2015   $2,000.00', x: 40, y: 540 },
          ],
        },
        {
          name: 'Opus_P0_2_birthday_textual_date',
          base: benignDivBase,
          extra: [
            { text: 'Birthday', x: 40, y: 520 },
            { text: '12 March 1995', x: 40, y: 540 },
          ],
        },
        // Opus R2 P0-1: Output NER must NEVER skip lines containing University/Capital/Hospital/Department/Services
        { name: 'Opus_R2_P0_1_university_ave', base: benignW2Base, extra: [{ text: 'Jordan Rivera, 418 University Avenue, Palo Alto, CA 94301', x: 40, y: 540 }] },
        { name: 'Opus_R2_P0_1_capital_ave', base: benignW2Base, extra: [{ text: 'Jordan Rivera, 418 Capital Avenue, Austin, TX 78701', x: 40, y: 540 }] },
        { name: 'Opus_R2_P0_1_hospital_rd', base: benignW2Base, extra: [{ text: 'Mail to: Jordan Rivera, 77 Hospital Road, Austin, TX 78701', x: 40, y: 540 }] },
        { name: 'Opus_R2_P0_1_department_of_sales', base: benignW2Base, extra: [{ text: 'Jordan Rivera, Department of Sales', x: 40, y: 540 }] },
        { name: 'Opus_R2_P0_1_co_acme_services_llc', base: benignW2Base, extra: [{ text: 'JORDAN RIVERA C/O ACME SERVICES LLC', x: 40, y: 540 }] },
        // Opus R2 P0-3: 5-letter redacted name parts & possessive forms must NEVER survive and verify
        { name: 'Opus_R2_P0_3_attn_vance', base: benignW2Base, extra: [{ text: 'Attn: Vance', x: 40, y: 540 }] },
        { name: 'Opus_R2_P0_3_dear_mr_vance', base: benignW2Base, extra: [{ text: 'Dear Mr. Vance', x: 40, y: 540 }] },
        { name: 'Opus_R2_P0_3_vances_copy', base: benignW2Base, extra: [{ text: "Vance's copy", x: 40, y: 540 }] },
        { name: 'Opus_R2_P0_3_hello_maria', base: benignDivBase, extra: [{ text: 'Hello Maria', x: 40, y: 540 }] },
        // Opus R2 P0-4 + R3 P0-3: Year/form exemptions must NOT override explicit identifier or birth cues
        { name: 'Opus_R2_P0_4_ssn_ending_1098', base: benignDivBase, extra: [{ text: 'SSN ending 1098', x: 40, y: 540 }] },
        { name: 'Opus_R2_P0_4_acct_ending_2021', base: benignDivBase, extra: [{ text: 'Account ending in 2021', x: 40, y: 540 }] },
        {
          name: 'Opus_R2_P0_4_dob_12_of_march_1995',
          base: benignDivBase,
          extra: [
            { text: 'Date of birth', x: 40, y: 520 },
            { text: '12 of March 1995', x: 40, y: 540 },
          ],
        },
        { name: 'Opus_R2_P0_4_year_of_birth_1995', base: benignDivBase, extra: [{ text: 'Year of birth 1995', x: 40, y: 540 }] },
        { name: 'Opus_R3_P0_3_employee_number_2021', base: benignDivBase, extra: [{ text: 'Employee number 2021', x: 40, y: 540 }] },
        { name: 'Opus_R3_P0_3_employee_no_1998', base: benignDivBase, extra: [{ text: 'Employee No. 1998', x: 40, y: 540 }] },
        { name: 'Opus_R4_P0_2_employee_hash_2021', base: benignDivBase, extra: [{ text: 'Employee # 2021', x: 40, y: 540 }] },
        { name: 'Opus_R4_P0_2_participant_hash_2021', base: benignDivBase, extra: [{ text: 'Participant # 2021', x: 40, y: 540 }] },
        { name: 'Opus_R4_P0_2_case_hash_1998', base: benignDivBase, extra: [{ text: 'Case # 1998', x: 40, y: 540 }] },
        {
          name: 'Opus_R4_P0_1_possessive_estate',
          base: benignDivBase,
          extra: [
            { text: "Taxpayer name: Jordan Rivera's Estate", x: 40, y: 520 },
            { text: "Rivera's copy", x: 40, y: 540 },
          ],
        },
        {
          name: 'Opus_R4_P0_1_possessive_trust',
          base: benignW2Base,
          extra: [
            { text: "Recipient name: Jordan Rivera's Trust", x: 40, y: 520 },
            { text: "Attn: Rivera's executor", x: 40, y: 540 },
          ],
        },
        {
          name: 'Opus_R4_P0_1_possessive_spouse',
          base: benignDivBase,
          extra: [
            { text: "Spouse's name: Michael Thompson's", x: 40, y: 520 },
            { text: "Thompson's copy", x: 40, y: 540 },
          ],
        },
        {
          name: 'Opus_R3_P0_3_dob_march_1995',
          base: benignDivBase,
          extra: [
            { text: 'Date of birth', x: 40, y: 520 },
            { text: 'March 1995', x: 40, y: 540 },
          ],
        },
        {
          name: 'Opus_R3_P0_3_year_of_birth_below_1995',
          base: benignDivBase,
          extra: [
            { text: 'Year of birth', x: 40, y: 520 },
            { text: '1995', x: 40, y: 540 },
          ],
        },
        // Opus R3 P0-1: Standalone short names caught by per-word summed person probability
        { name: 'Opus_R3_P0_1_wei_zhang', base: benignW2Base, extra: [{ text: 'Wei Zhang', x: 40, y: 540 }] },
        { name: 'Opus_R3_P0_1_john_smith', base: benignW2Base, extra: [{ text: 'John Smith', x: 40, y: 540 }] },
        { name: 'Opus_R3_P0_1_robert_brown', base: benignW2Base, extra: [{ text: 'Robert Brown', x: 40, y: 540 }] },
        { name: 'Opus_R3_P0_1_anil_gupta', base: benignW2Base, extra: [{ text: 'Anil Gupta', x: 40, y: 540 }] },
        // Astra R3 P0-1: Inline name cues ("Dependent: Jordan", "Prepared for Jordan Rivera by Acme Services LLC")
        { name: 'Astra_R3_P0_1_dependent_jordan', base: benignW2Base, extra: [{ text: 'Dependent: Jordan', x: 40, y: 540 }] },
        { name: 'Astra_R3_P0_1_prepared_for_jordan', base: benignW2Base, extra: [{ text: 'Prepared for Jordan Rivera by Acme Services LLC', x: 40, y: 540 }] },
      ];

      for (const tc of fullBackgroundCases) {
        const bytes = await addLinesToBase(tc.base, tc.extra);
        const res = await redactPdf(bytes, managed.adapters, {
          enableNer: true,
          ocrMode: 'never',
          verifyOutputPixels: true,
        });
        if ((tc.name === 'Astra_R3_P0_1_dependent_jordan' || tc.name === 'Astra_R3_P0_1_prepared_for_jordan') && res.verdict === 'verified') {
          // REDACT-S1 directly redacts single-word role-labeled "Dependent: Jordan": verified is valid ONLY if Jordan is fully scrubbed!
          expect(res.redactedText).not.toMatch(/jordan/i);
          expect(res.report.countsByCategory.NAME).toBeGreaterThanOrEqual(2);
          continue;
        }
        expect(res.verdict, `${tc.name} MUST NOT return verified`).not.toBe('verified');
        expect(res.withheld, `${tc.name} MUST withhold export`).toBe(true);
        expect(
          res.report.assurance.reasons.some((r) => r.code !== 'EXPECTED_IDENTIFIER_MISSING'),
          `${tc.name} must downgrade on its own ambiguity/NER/leak reason, not missing floor`,
        ).toBe(true);
      }

      // Opus R2 P0-3 + R3 P0-2: 2-letter, 3-letter, and boilerplate-word redacted surnames must NEVER survive and verify
      const buildNamedW2 = async (empName: string, extraLine: string): Promise<Uint8Array> => {
        const doc = await PDFDocument.create();
        const lp = doc.addPage([612, 792]);
        const lf = await doc.embedFont(StandardFonts.Helvetica);
        const lb = await doc.embedFont(StandardFonts.HelveticaBold);
        const ld = (t: string, x: number, y: number, sz = 10, bold = false): void => {
          lp.drawText(t, { x, y: 792 - y, size: sz, font: bold ? lb : lf, color: rgb(0, 0, 0) });
        };
        ld('Form W-2 Wage and Tax Statement 2025', 40, 42, 13, true);
        ld('OMB No. 1545-0008', 460, 42, 8);
        ld("a Employee's social security number", 40, 74, 8);
        ld('900-00-1234', 40, 90, 11, true);
        ld('1 Wages, tips, other compensation', 260, 74, 8);
        ld('$120,000.00', 260, 90, 11, true);
        ld('b Employer identification number (EIN)', 40, 128, 8);
        ld('12-3456789', 40, 144, 11);
        ld('2 Federal income tax withheld', 260, 128, 8);
        ld('$22,000.00', 260, 144, 11, true);
        ld("c Employer's name, address, and ZIP code", 40, 180, 8);
        ld('ACME TECHNOLOGIES INC.', 40, 196, 10, true);
        ld('100 MARKET STREET', 40, 212, 10);
        ld('SAN FRANCISCO, CA 94105', 40, 228, 10);
        ld("e Employee's first name and initial   Last name", 40, 265, 8);
        ld(empName, 40, 282, 11, true);
        ld('742 EVERGREEN TERRACE', 40, 298, 10);
        ld('SAN FRANCISCO, CA 94105', 40, 314, 10);
        ld(extraLine, 40, 540, 10);
        return new Uint8Array(await doc.save());
      };
      for (const [empName, extraLine] of [
        ['DAVID LEE', 'Attn: Lee'],
        ['WEI LI', 'Attn: Li'],
        ['MIN NG', 'Dear Mr. Ng'],
        ['DAVID GRANT', 'Attn: Grant'],
        ['DAVID PAGE', 'Attn: Page'],
        ['DAVID MAY', 'Attn: May'],
        ['DAVID NET', 'Attn: Net'],
        ['DAVID CO', 'Attn: Co'],
        ['DAVID VANCE JR.', 'Attn: Vance'],
        ['WEI LI JR.', 'Attn: Li'],
        ['WEI LI AND', 'Attn: Li'],
        ['MIN NG AND', 'Dear Mr. Ng'],
        ['DAVID GRANT DR', 'Attn: Grant'],
        ['DAVID PAGE MRS', 'Attn: Page'],
      ] as const) {
        const res = await redactPdf(await buildNamedW2(empName, extraLine), managed.adapters, {
          enableNer: true,
          ocrMode: 'never',
          verifyOutputPixels: true,
        });
        expect(res.verdict, `${empName} / ${extraLine} MUST NOT return verified`).not.toBe('verified');
        expect(res.withheld, `${empName} / ${extraLine} MUST withhold export`).toBe(true);
      }

      // White-on-white invisible divider pixel equivalence: identical pixels -> identical verdict & ledger
      const plainBytes = await buildLinesPdf(counterexamples[0]!.lines, false);
      const whiteRuleBytes = await buildLinesPdf(counterexamples[0]!.lines, true);
      const rPlain = await redactPdf(plainBytes, managed.adapters, { enableNer: true, ocrMode: 'never', verifyOutputPixels: true });
      const rWhite = await redactPdf(whiteRuleBytes, managed.adapters, { enableNer: true, ocrMode: 'never', verifyOutputPixels: true });
      expect(rWhite.verdict).toBe(rPlain.verdict);
      expect(rWhite.report.assurance).toEqual(rPlain.report.assurance);
      expect(rWhite.report.ledger).toEqual(rPlain.report.ledger);
    } finally {
      await managed.dispose();
    }
  }, 360_000);
});

describe('5. Sealed 3-way union & per-file atomic CLI publishing safety (~8 focused tests)', () => {
  it('1. publishFileAtomic creates 0o600 file cleanly with zero leftover temp files', () => {
    const dir = makeTempDir('fs-atomic-1-');
    const dst = join(dir, 'out.pdf');
    publishFileAtomic(dst, new Uint8Array([1, 2, 3, 4]), { force: false });
    expect(readFileSync(dst)).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(readdirSync(dir)).toEqual(['out.pdf']);
  });

  it('2. publishFileAtomic refuses overwrite without --force via atomic hard-link', () => {
    const dir = makeTempDir('fs-atomic-2-');
    const dst = join(dir, 'existing.pdf');
    writeFileSync(dst, 'original');
    expect(() => publishFileAtomic(dst, 'new', { force: false })).toThrow(OutputPathError);
    expect(readFileSync(dst, 'utf8')).toBe('original');
  });

  it('3. publishFileAtomic overwrites atomically under --force', () => {
    const dir = makeTempDir('fs-atomic-3-');
    const dst = join(dir, 'existing.pdf');
    writeFileSync(dst, 'old');
    publishFileAtomic(dst, 'fresh', { force: true });
    expect(readFileSync(dst, 'utf8')).toBe('fresh');
    expect(readdirSync(dir)).toEqual(['existing.pdf']);
  });

  it('4. publishFileAtomic refuses direct and dangling leaf symlinks even under --force', () => {
    const dir = makeTempDir('fs-atomic-4-');
    const target = join(dir, 'victim.pdf');
    writeFileSync(target, 'victim');
    const liveLink = join(dir, 'live.pdf');
    const danglingLink = join(dir, 'dangling.pdf');
    symlinkSync(target, liveLink);
    symlinkSync(join(dir, 'nonexistent.pdf'), danglingLink);

    expect(() => publishFileAtomic(liveLink, 'x', { force: true })).toThrow(OutputPathError);
    expect(() => publishFileAtomic(danglingLink, 'x', { force: true })).toThrow(OutputPathError);
    expect(readFileSync(target, 'utf8')).toBe('victim');
  });

  it('5. publishFileAtomic refuses symlinked parent directory even under --force', () => {
    const dir = makeTempDir('fs-atomic-5-');
    const realSub = join(dir, 'real');
    const linkSub = join(dir, 'link');
    writeFileSync(join(dir, 'keep'), 'ok');
    symlinkSync(realSub, linkSub);
    expect(() => publishFileAtomic(join(linkSub, 'out.pdf'), 'x', { force: true })).toThrow(OutputPathError);
  });

  it('6. publishFileAtomic refuses hardlinked existing destination (nlink > 1) even under --force', () => {
    const dir = makeTempDir('fs-atomic-6-');
    const orig = join(dir, 'orig.pdf');
    const alias = join(dir, 'alias.pdf');
    writeFileSync(orig, 'precious');
    linkSync(orig, alias);
    expect(lstatSync(alias).nlink).toBe(2);
    expect(() => publishFileAtomic(alias, 'overwrite', { force: true })).toThrow(OutputPathError);
    expect(readFileSync(orig, 'utf8')).toBe('precious');
  });

  it('7. CLI redactPdfFile withholds PDF & text on privacyUncertain review and publishes PDF last on verified', async () => {
    const dir = makeTempDir('fs-atomic-7-');
    const inPdf = join(dir, 'w2.pdf');
    const withheldPdf = join(dir, 'withheld.pdf');
    const withheldTxt = join(dir, 'withheld.txt');
    const verifiedPdf = join(dir, 'verified.pdf');
    const verifiedTxt = join(dir, 'verified.txt');
    writeFileSync(inPdf, await createSyntheticW2Pdf());

    // Privacy-uncertain review (--no-ner): writes ZERO files
    const rev = await redactPdfFile(inPdf, withheldPdf, {
      textOutPath: withheldTxt,
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(rev.result.verdict).toBe('review');
    expect(rev.written).toBe(false);
    expect(rev.writtenFiles).toEqual([]);
    expect(existsSync(withheldPdf)).toBe(false);
    expect(existsSync(withheldTxt)).toBe(false);

    // Verified run with --text-out AND --layout-json: layout built BEFORE publish; PDF published LAST as commit marker!
    const verifiedLayout = join(dir, 'verified.layout.json');
    const ver = await redactPdfFile(inPdf, verifiedPdf, {
      textOutPath: verifiedTxt,
      layoutJson: {
        path: verifiedLayout,
        build: async () => ({ ok: true }),
      },
      enableNer: true,
      ocrMode: 'auto',
      ocrEngine: 'tesseract',
      verifyOutputPixels: true,
    });
    expect(ver.result.verdict).toBe('verified');
    expect(ver.written).toBe(true);
    expect(ver.writtenFiles).toEqual([verifiedTxt, verifiedLayout, verifiedPdf]);
    expect(existsSync(verifiedPdf)).toBe(true);
    expect(existsSync(verifiedTxt)).toBe(true);
    expect(existsSync(verifiedLayout)).toBe(true);

    // If layout builder fails/times out, ZERO files (no text, no layout, no PDF!) are committed!
    const failPdf = join(dir, 'fail.pdf');
    const failTxt = join(dir, 'fail.txt');
    const failLayout = join(dir, 'fail.layout.json');
    await expect(
      redactPdfFile(inPdf, failPdf, {
        textOutPath: failTxt,
        layoutJson: {
          path: failLayout,
          build: async () => { throw new Error('Layout provider timed out.'); },
        },
        enableNer: true,
        ocrMode: 'auto',
        ocrEngine: 'tesseract',
        verifyOutputPixels: true,
      }),
    ).rejects.toThrow(/timed out/);
    expect(existsSync(failPdf)).toBe(false);
    expect(existsSync(failTxt)).toBe(false);
    expect(existsSync(failLayout)).toBe(false);

    // PublishPartialError preserves exact committed writtenFiles across ALL 3 CLI reporting modes
    // (default human stdout, --text-stdout stderr, and --report-json) in BOTH single-file AND batch modes!
    const partErr = new PublishPartialError(new Error('disk full'), [verifiedTxt]);
    expect(partErr.writtenFiles).toEqual([verifiedTxt]);

    const runPartialFail = async (
      mode: 'default' | 'text-stdout' | 'report-json',
      batch: boolean,
    ): Promise<{ readonly code: number; readonly out: string; readonly err: string; readonly committedTxt: string }> => {
      const pDir = makeTempDir(`fs-partial-${mode}-${batch ? 'batch' : 'single'}-`);
      const inTarget = batch ? join(pDir, 'in-dir') : join(pDir, 'w2.pdf');
      const txtDir = join(pDir, 'txt-writable');
      const roDir = join(pDir, 'pdf-readonly');
      mkdirSync(txtDir, { recursive: true });
      mkdirSync(roDir, { recursive: true });
      if (batch) {
        mkdirSync(inTarget, { recursive: true });
        writeFileSync(join(inTarget, 'a.pdf'), await createSyntheticW2Pdf());
        writeFileSync(join(inTarget, 'b.pdf'), await createSyntheticW2Pdf());
      } else {
        writeFileSync(inTarget, await createSyntheticW2Pdf());
      }
      const outArg = batch ? roDir : join(roDir, 'out.pdf');
      const txtArg = batch ? txtDir : join(txtDir, 'out.txt');
      chmodSync(roDir, 0o500);
      const outLines: string[] = [];
      const errLines: string[] = [];
      try {
        const extraFlags =
          mode === 'report-json' ? ['--report-json'] : mode === 'text-stdout' ? ['--text-stdout'] : [];
        const code = await runCli(
          [inTarget, '--out', outArg, '--text-out', txtArg, '--ocr-engine', 'tesseract', ...extraFlags],
          {
            writeOut: (l) => outLines.push(l),
            writeErr: (l) => errLines.push(l),
          },
        );
        return {
          code,
          out: outLines.join('\n'),
          err: errLines.join('\n'),
          committedTxt: batch ? join(txtDir, 'redacted-1.txt') : txtArg,
        };
      } finally {
        chmodSync(roDir, 0o700);
      }
    };

    for (const batch of [false, true]) {
      const def = await runPartialFail('default', batch);
      expect(def.code).toBe(1);
      expect(existsSync(def.committedTxt)).toBe(true);
      expect(def.out).toContain('error=PublishPartialError');
      expect(def.out).toContain('written=[output-1.txt]');

      const std = await runPartialFail('text-stdout', batch);
      expect(std.code).toBe(1);
      expect(existsSync(std.committedTxt)).toBe(true);
      expect(std.out).toBe('');
      expect(std.err).toContain('error=PublishPartialError');
      expect(std.err).toContain('written=[output-1.txt]');

      const js = await runPartialFail('report-json', batch);
      expect(js.code).toBe(1);
      expect(existsSync(js.committedTxt)).toBe(true);
      const parsedJs = JSON.parse(js.out) as { writtenFiles?: string[]; files?: { writtenFiles: string[] }[] };
      const wf = batch ? parsedJs.files?.[0]?.writtenFiles : parsedJs.writtenFiles;
      expect(wf).toEqual(['output-1.txt']);
    }

    // Astra R3 P0-2: --text-stdout emits sanitized stderr receipts for successful jobs too (single & mixed-batch)
    const okDir = makeTempDir('fs-text-stdout-ok-');
    const okIn = join(okDir, 'w2.pdf');
    const okOut = join(okDir, 'out.pdf');
    const okTxt = join(okDir, 'out.txt');
    writeFileSync(okIn, await createSyntheticW2Pdf());
    const okStdout: string[] = [];
    const okStderr: string[] = [];
    const okCode = await runCli(
      [okIn, '--out', okOut, '--text-out', okTxt, '--ocr-engine', 'tesseract', '--text-stdout'],
      { writeOut: (l) => okStdout.push(l), writeErr: (l) => okStderr.push(l) },
    );
    expect(okCode).toBe(0);
    expect(okStdout.join('\n')).toContain('$185,400.00');
    expect(okStderr.join('\n')).toContain('VERIFIED output-1.pdf | written=[output-1.txt,output-1.pdf]');

    // Mixed batch in --text-stdout: job 1 succeeds (writes TXT1 + PDF1), job 2 fails on read-only subdir PDF2 (writes TXT2 only)
    const mixDir = makeTempDir('fs-text-stdout-mix-');
    const mixIn = join(mixDir, 'in');
    const mixOut = join(mixDir, 'out');
    const mixTxt = join(mixDir, 'txt');
    mkdirSync(join(mixIn, 'ok'), { recursive: true });
    mkdirSync(join(mixIn, 'ro'), { recursive: true });
    mkdirSync(join(mixOut, 'ok'), { recursive: true });
    mkdirSync(join(mixOut, 'ro'), { recursive: true });
    mkdirSync(join(mixTxt, 'ok'), { recursive: true });
    mkdirSync(join(mixTxt, 'ro'), { recursive: true });
    writeFileSync(join(mixIn, 'ok', 'a.pdf'), await createSyntheticW2Pdf());
    writeFileSync(join(mixIn, 'ro', 'b.pdf'), await createSyntheticW2Pdf());
    chmodSync(join(mixOut, 'ro'), 0o500);
    const mixStdout: string[] = [];
    const mixStderr: string[] = [];
    try {
      const mixCode = await runCli(
        [mixIn, '--out', mixOut, '--text-out', mixTxt, '--keep-filenames', '--ocr-engine', 'tesseract', '--text-stdout'],
        { writeOut: (l) => mixStdout.push(l), writeErr: (l) => mixStderr.push(l) },
      );
      expect(mixCode).toBe(1);
      expect(mixStdout.join('\n')).toContain('$185,400.00');
      const errStr = mixStderr.join('\n');
      expect(errStr).toContain('VERIFIED output-1.pdf | written=[output-1.txt,output-1.pdf]');
      expect(errStr).toContain('BLOCKED output-2.pdf | error=PublishPartialError | written=[output-2.txt]');
    } finally {
      chmodSync(join(mixOut, 'ro'), 0o700);
    }
  }, 150_000);

  it('8. buildRedactWorkerResponse enforces sealed 3-way union identically to core & CLI (zero previews on withheld outcomes)', async () => {
    const bytes = await createSyntheticW2Pdf();
    const revRes = await redactPdfBufferNode(bytes, { enableNer: false, ocrMode: 'never', verifyOutputPixels: false });
    expect(revRes.verdict).toBe('review');
    const wire = buildRedactWorkerResponse('j1', revRes, { beforePreviewPngs: [new ArrayBuffer(8)] });
    expect(wire.message.type).toBe('review');
    expect(wire.message.verdict).toBe('review');
    expect('privacyUncertain' in wire.message && wire.message.privacyUncertain).toBe(true);
    expect(wire.message).not.toHaveProperty('pdfBytes');
    expect(wire.message).not.toHaveProperty('previewPdfBytes');
    expect(wire.message).not.toHaveProperty('auditedText');
    expect(wire.message).not.toHaveProperty('beforePreviewPngs');
    expect(wire.message).not.toHaveProperty('afterPreviewPngs');
    expect(wire.transferables).toEqual([]);

    // CLI JSON report matches: written=false, writtenFiles=[], privacyUncertain=true, exit 3
    const dir = makeTempDir('fs-atomic-8-');
    const inPdf = join(dir, 'in.pdf');
    const outPdf = join(dir, 'out.pdf');
    writeFileSync(inPdf, bytes);
    const outLines: string[] = [];
    const code = await runCli([inPdf, '--out', outPdf, '--no-ner', '--ocr', 'never', '--no-pixel-verify', '--report-json'], {
      writeOut: (l) => outLines.push(l),
      writeErr: () => {},
    });
    expect(code).toBe(3);
    const parsed = JSON.parse(outLines.join('\n')) as { written: boolean; writtenFiles: string[]; privacyUncertain: boolean };
    expect(parsed.written).toBe(false);
    expect(parsed.writtenFiles).toEqual([]);
    expect(parsed.privacyUncertain).toBe(true);
    expect(existsSync(outPdf)).toBe(false);
  });
});
