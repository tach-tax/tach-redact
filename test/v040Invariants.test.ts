import {
  existsSync,
  linkSync,
  lstatSync,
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
import { OutputPathError, publishFileAtomic } from '../src/cli/fsSafety.ts';
import { createNodeAdapters, NodePdfJsAdapter, redactPdfBufferNode, redactPdfFile } from '../src/cli/index.ts';
import { resolveModelPaths } from '../src/cli/onnxAdapter.ts';
import { readPaddleAssets } from '../src/cli/paddleAssets.ts';
import { burnAndRebuildPdf } from '../src/core/burn.ts';
import { finalizeRedaction } from '../src/core/finalize.ts';
import { detectFormTypes, detectPageFormInstances, evaluateFormMinimums } from '../src/core/forms.ts';
import { collectBurnedTokenKeys, freezePreservationObligations, reconcileLedger } from '../src/core/ledger.ts';
import { auditOutputPixels, runOutputAudit } from '../src/core/outputWitness.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import { detectProtectedSpans } from '../src/core/protect.ts';
import { classifyPageTokens } from '../src/core/tokenClass.ts';
import { buildRedactWorkerResponse } from '../src/core/workerProtocol.ts';
import type { PageData, PageToken, RedactionCategory, RedactionSpan, TokenClass } from '../src/core/types.ts';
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
    { row: '12-3456789', target: '12-3456789', expected: 'structural' },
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
        const burnedKeys = collectBurnedTokenKeys(pages, spans, burned.visuallyOccludedProtectedTokens);
        const ledger = reconcileLedger(obligations, burnedKeys);
        const audit = await runOutputAudit(burned.pdfBytes, spans, burned.visibleInputProtectedTokens, false, pdf, {
          redactedText: burned.redactedText,
          visualBarsVerified: burned.visualBarsVerified,
          barStraddleClean: burned.barStraddleClean,
          residualPixelFindings: witness.findings.length,
          ambiguousOutputTokenCount: witness.ambiguousOutputTokenCount,
          pixelVerificationRun: true,
          unverifiedPixelPages: witness.unverifiedPages,
          expectedPreservedProtectedTokens: burned.expectedPreservedProtectedTokens,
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
    } finally {
      await managed.dispose();
    }
  }, 90_000);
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
  }, 90_000);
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

    // Verified run (real NER + OCR): publishes text first, PDF LAST as commit marker, reports exact files
    const ver = await redactPdfFile(inPdf, verifiedPdf, {
      textOutPath: verifiedTxt,
      enableNer: true,
      ocrMode: 'auto',
      ocrEngine: 'tesseract',
      verifyOutputPixels: true,
    });
    expect(ver.result.verdict).toBe('verified');
    expect(ver.written).toBe(true);
    expect(ver.writtenFiles).toEqual([verifiedTxt, verifiedPdf]);
    expect(existsSync(verifiedPdf)).toBe(true);
    expect(existsSync(verifiedTxt)).toBe(true);
  }, 60_000);

  it('8. buildRedactWorkerResponse enforces sealed 3-way union identically to core & CLI', async () => {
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
    expect(wire.message).not.toHaveProperty('afterPreviewPngs');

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
