import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { NodeCanvasAdapter } from '../src/cli/canvasAdapter.ts';
import { NodePdfJsAdapter } from '../src/cli/pdfjsAdapter.ts';
import { computeAssurance } from '../src/core/assurance.ts';
import { burnAndRebuildPdf, toWinAnsiSafe } from '../src/core/burn.ts';
import {
  buildSignZoneLumaContext,
  extractPageAmountReads,
  parseMoneyToken,
  reconcileDisplayedAmounts,
} from '../src/core/displayedAmount.ts';
import { resolveDocumentCalendarYear } from '../src/core/formManifests.ts';
import { detectPageFormInstances } from '../src/core/forms.ts';
import { rgbaToLuma } from '../src/core/inkMap.ts';
import { freezePreservationObligations, reconcileOutputAudit } from '../src/core/ledger.ts';
import type { AuditedLayoutPage, AuditedLine } from '../src/core/layout.ts';
import { inspectOutputDocument } from '../src/core/outputWitness.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import { extractFormBoxReads } from '../src/core/prepare.ts';
import { classifyPageTokens } from '../src/core/tokenClass.ts';
import type { PageData, PageToken, RotationDegrees } from '../src/core/types.ts';
import { scanOutputPageIndependently } from '../src/core/witnessChecks.ts';
import { createCanaryPassMockNer } from './helpers/mockNer.ts';

const pdf = new NodePdfJsAdapter();
const canvas = await NodeCanvasAdapter.create();
const ner = createCanaryPassMockNer();

function makePage(tokens: readonly Omit<PageToken, 'page' | 'tokenIndex'>[], ocrUsed = false): PageData {
  return {
    pageIndex: 0,
    width: 612,
    height: 792,
    rawCharCount: tokens.reduce((n, t) => n + t.str.length, 0),
    isImageOnly: false,
    ocrUsed,
    tokens: tokens.map((t, idx) => ({ ...t, page: 0, tokenIndex: idx })),
  };
}

function makeLayoutPage(
  items: readonly { readonly text: string; readonly x: number; readonly y: number; readonly w?: number; readonly h?: number; readonly source?: 'text' | 'ocr' }[],
  ocrUsed = false,
): AuditedLayoutPage {
  const tokens = items.map((it, id) => {
    const h = it.h ?? 10;
    const w = it.w ?? Math.max(4, it.text.length * h * 0.55);
    return { id, text: it.text, rect: { x: it.x, y: it.y, w, h }, source: it.source ?? ('text' as const) };
  });
  const byY = new Map<number, typeof tokens>();
  for (const t of tokens) {
    const bucket = Math.round(t.rect.y / 4) * 4;
    const list = byY.get(bucket);
    if (list !== undefined) list.push(t);
    else byY.set(bucket, [t]);
  }
  const lines: AuditedLine[] = [...byY.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, row]) => {
      row.sort((a, b) => a.rect.x - b.rect.x);
      const minX = Math.min(...row.map((r) => r.rect.x));
      const minY = Math.min(...row.map((r) => r.rect.y));
      const maxX = Math.max(...row.map((r) => r.rect.x + r.rect.w));
      const maxY = Math.max(...row.map((r) => r.rect.y + r.rect.h));
      return {
        text: row.map((r) => r.text).join(' '),
        tokenIds: row.map((r) => r.id),
        bounds: { x: minX, y: minY, w: maxX - minX, h: maxY - minY },
      };
    });
  return { pageIndex: 0, width: 612, height: 792, ocrUsed, tokens, lines, tables: [] };
}

async function renderBlankLuma(width: number, height: number, drawRects: readonly { x: number; y: number; w: number; h: number; gray?: number }[]) {
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);
  for (const r of drawRects) {
    const g = r.gray ?? 0;
    for (let y = Math.max(0, Math.floor(r.y)); y < Math.min(height, Math.ceil(r.y + r.h)); y += 1) {
      for (let x = Math.max(0, Math.floor(r.x)); x < Math.min(width, Math.ceil(r.x + r.w)); x += 1) {
        const o = (y * width + x) * 4;
        data[o] = g;
        data[o + 1] = g;
        data[o + 2] = g;
        data[o + 3] = 255;
      }
    }
  }
  return { data: rgbaToLuma(data, width, height), width, height };
}

describe('M10 v0.4.1 Astra structural remediation (P0-01..09, P1-01..17, P2-01..02)', () => {
  it('P0-01: wide accounting currency marker (-$ at x=40, 1,250.00 at x=140) NEVER reads positive', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form 1099-INT 2025', { x: 40, y: 792 - 40, size: 11, font, color: rgb(0, 0, 0) });
    page.drawText('1 Interest income', { x: 40, y: 792 - 180, size: 10, font, color: rgb(0, 0, 0) });
    page.drawText('-$', { x: 40, y: 792 - 200, size: 10, font, color: rgb(0, 0, 0) });
    page.drawText('1,250.00', { x: 140, y: 792 - 200, size: 10, font, color: rgb(0, 0, 0) });
    const bytes = new Uint8Array(await doc.save());
    const extracted = await pdf.extractPages(bytes);
    const reads = extractPageAmountReads(extracted[0]!);
    expect(reads).toHaveLength(1);
    expect(reads[0]!.kind === 'unresolvedSign' || (reads[0]!.kind === 'amount' && reads[0]!.amount.cents === -125000)).toBe(true);

    const lp = makeLayoutPage([
      { text: 'Form', x: 40, y: 40 }, { text: '1099-INT', x: 70, y: 40 },
      { text: '1', x: 40, y: 180 }, { text: 'Interest', x: 52, y: 180 }, { text: 'income', x: 96, y: 180 },
      { text: '-$', x: 40, y: 200, w: 10 }, { text: '1,250.00', x: 140, y: 200, w: 42 },
    ]);
    const b1 = extractFormBoxReads(lp).boxReads.find((b) => b.box === '1');
    expect(b1?.kind).toBe('unresolved');
  });

  it('P0-02: raster sign zone covers full textual sign distance + glyph width (24pt gap, 5x1pt drawn minus)', async () => {
    const scale = 2;
    const luma = await renderBlankLuma(612 * scale, 792 * scale, [
      { x: 71 * scale, y: 35 * scale, w: 5 * scale, h: 1 * scale, gray: 0 },
    ]);
    const ctx = buildSignZoneLumaContext(luma, scale, scale, 612, 792, 0);
    const pg = makePage([{ str: '$1,250.00', x: 100, y: 30, w: 45, h: 10, fontSize: 10 }]);
    const reads = extractPageAmountReads(pg, ctx);
    expect(reads).toHaveLength(1);
    expect(reads[0]!.kind).toBe('unresolvedSign');
    if (reads[0]!.kind === 'unresolvedSign') expect(reads[0]!.reason).toBe('unexplained_sign_ink');
  });

  it('P0-03: split monetary magnitudes ($1, 250.00 | $1 ,250.00 | $1,250 . 50) preserve exact cents', () => {
    const cases: readonly [readonly string[], number][] = [
      [['$1,', '250.00'], 125000],
      [['$1', ',250.00'], 125000],
      [['$1,250', '.', '50'], 125050],
    ];
    for (const [parts, expected] of cases) {
      let x = 100;
      const toks = parts.map((str) => {
        const w = Math.max(3, str.length * 5.5);
        const t = { str, x, y: 200, w, h: 10, fontSize: 10 };
        x += w + 1.5;
        return t;
      });
      const reads = extractPageAmountReads(makePage(toks));
      expect(reads, parts.join(' ')).toHaveLength(1);
      expect(reads[0]!.kind === 'amount' ? reads[0]!.amount.cents : null, parts.join(' ')).toBe(expected);
      if (reads[0]!.kind === 'amount') expect(reads[0]!.amount.glyphs).toHaveLength(parts.length);
    }
  });

  it('P0-04: order-preserving reconciliation rejects swapped values and accepts shifted order-preserving values', () => {
    const inPage = makePage([
      { str: '$100.00', x: 100, y: 200, w: 36, h: 10, fontSize: 10 },
      { str: '$200.00', x: 140, y: 200, w: 36, h: 10, fontSize: 10 },
    ]);
    const swappedOut = makePage([
      { str: '$200.00', x: 122, y: 200, w: 36, h: 10, fontSize: 10 },
      { str: '$100.00', x: 162, y: 200, w: 36, h: 10, fontSize: 10 },
    ]);
    const shiftedSameOrder = makePage([
      { str: '$100.00', x: 122, y: 200, w: 36, h: 10, fontSize: 10 },
      { str: '$200.00', x: 162, y: 200, w: 36, h: 10, fontSize: 10 },
    ]);
    const swapRecon = reconcileDisplayedAmounts(extractPageAmountReads(inPage), extractPageAmountReads(swappedOut), new Set());
    expect(swapRecon.preserved).toBe(0);
    expect(swapRecon.mismatches).toHaveLength(2);

    const sameRecon = reconcileDisplayedAmounts(extractPageAmountReads(inPage), extractPageAmountReads(shiftedSameOrder), new Set());
    expect(sameRecon.preserved).toBe(2);
    expect(sameRecon.mismatches).toHaveLength(0);
  });

  it('P0-05..P0-08: marginal overlap, number-only competing box, glued Total:$amt, and multi-column Net pay never leak into blank Box 2', () => {
    // P0-05: $1,250.00 at y=170 (h=10) above blank Box 2 at y=180 (h=10)
    const p05 = makeLayoutPage([
      { text: 'Form', x: 40, y: 40 }, { text: 'W-2', x: 70, y: 40 },
      { text: '$1,250.00', x: 340, y: 170, w: 46, h: 10 },
      { text: '2', x: 300, y: 180, h: 10 }, { text: 'Federal', x: 310, y: 180, h: 10 },
      { text: 'income', x: 350, y: 180, h: 10 }, { text: 'tax', x: 390, y: 180, h: 10 }, { text: 'withheld', x: 410, y: 180, h: 10 },
    ]);
    expect(extractFormBoxReads(p05).boxReads.find((b) => b.box === '2')?.kind).toBe('blank');

    // P0-06: number-only competing Box 4 ("4 $7,440.00") below blank Box 2
    const p06 = makeLayoutPage([
      { text: 'Form', x: 40, y: 40 }, { text: 'W-2', x: 70, y: 40 },
      { text: '2', x: 300, y: 180 }, { text: 'Federal', x: 310, y: 180 }, { text: 'income', x: 350, y: 180 }, { text: 'tax', x: 390, y: 180 }, { text: 'withheld', x: 410, y: 180 },
      { text: '4', x: 300, y: 210 }, { text: '$7,440.00', x: 315, y: 210 },
    ]);
    expect(extractFormBoxReads(p06).boxReads.find((b) => b.box === '2')?.kind).toBe('blank');

    // P0-07: glued "Total:$7,440.00" below blank Box 2
    const p07 = makeLayoutPage([
      { text: 'Form', x: 40, y: 40 }, { text: 'W-2', x: 70, y: 40 },
      { text: '2', x: 300, y: 180 }, { text: 'Federal', x: 310, y: 180 }, { text: 'income', x: 350, y: 180 }, { text: 'tax', x: 390, y: 180 }, { text: 'withheld', x: 410, y: 180 },
      { text: 'Total:$7,440.00', x: 300, y: 210 },
    ]);
    expect(extractFormBoxReads(p07).boxReads.find((b) => b.box === '2')?.kind).toBe('blank');

    // P0-08: multi-value payroll summary ("Net pay" | "$600.00" | "$4,200.00") + Regular/Bonus/Deferred compensation
    for (const label of ['Net pay', 'Regular pay', 'Bonus pay', 'Deferred compensation'] as const) {
      const parts = label.split(' ');
      const p08 = makeLayoutPage([
        { text: 'Form', x: 40, y: 40 }, { text: 'W-2', x: 70, y: 40 },
        { text: '2', x: 300, y: 180 }, { text: 'Federal', x: 310, y: 180 }, { text: 'income', x: 350, y: 180 }, { text: 'tax', x: 390, y: 180 }, { text: 'withheld', x: 410, y: 180 },
        ...parts.map((w, idx) => ({ text: w, x: 40 + idx * 44, y: 205 })),
        { text: '$600.00', x: 190, y: 205 },
        { text: '$4,200.00', x: 300, y: 205 },
      ]);
      expect(extractFormBoxReads(p08).boxReads.find((b) => b.box === '2')?.kind, label).toBe('unresolved');
    }
  });

  it('P0-09 & P1-17: non-calendar dates never mint taxYear, and closed revision span does not suppress trailing title year', () => {
    const rejectCases: readonly (readonly { text: string; x: number; y: number }[])[] = [
      [{ text: 'For calendar year', x: 40, y: 40 }, { text: '(Rev: January 2024)', x: 40, y: 54 }],
      [{ text: 'For calendar year', x: 40, y: 40 }, { text: '(Rev. Date: January 2024)', x: 40, y: 54 }],
      [{ text: 'For calendar year', x: 40, y: 40 }, { text: 'Copyright 2024', x: 40, y: 54 }],
      [{ text: 'Form W-2 © 2024', x: 40, y: 40 }],
      [{ text: 'Form 1099-INT (Rev. 01 / 15 / 2024)', x: 40, y: 40 }],
    ];
    for (const rows of rejectCases) {
      const toks = rows.flatMap((r) => {
        let cx = r.x;
        return r.text.split(' ').map((w) => {
          const item = { text: w, x: cx, y: r.y, w: Math.max(4, w.length * 5.5), h: 10 };
          cx += item.w + 3;
          return item;
        });
      });
      expect(resolveDocumentCalendarYear([makeLayoutPage(toks)]), rows.map((r) => r.text).join(' | ')).toBeUndefined();
    }

    // P1-17: Form 1099-INT (Rev. January 2024) 2025 -> '2025'
    let cx = 40;
    const p17Toks = 'Form 1099-INT (Rev. January 2024) 2025'.split(' ').map((w) => {
      const item = { text: w, x: cx, y: 40, w: Math.max(4, w.length * 5.5), h: 10 };
      cx += item.w + 3;
      return item;
    });
    expect(resolveDocumentCalendarYear([makeLayoutPage(p17Toks)])).toBe('2025');
  });

  it('P1-01 & P1-02: rotated OCR pages (0/90/180/270) and OCR S1,250.00 reconcile 1/1 after burn & rebuild', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const blankPdf = new Uint8Array(await doc.save());

    for (const rotDeg of [0, 90, 180, 270] as readonly RotationDegrees[]) {
      const swapped = rotDeg === 90 || rotDeg === 270;
      const inPage: PageData = {
        pageIndex: 0,
        width: swapped ? 792 : 612,
        height: swapped ? 612 : 792,
        rawCharCount: 9,
        isImageOnly: true,
        ocrUsed: true,
        ocrRotationDeg: rotDeg,
        tokens: [
          { str: '$1,250.00', x: 100, y: 200, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 0, provenance: 'ocr' },
          { str: '-S1,250.00', x: 240, y: 200, w: 50, h: 10, fontSize: 10, page: 0, tokenIndex: 1, provenance: 'ocr' },
        ],
      };
      const inputReads = extractPageAmountReads(inPage);
      expect(inputReads).toHaveLength(2);
      const burned = await burnAndRebuildPdf(blankPdf, [inPage], [], [], pdf, canvas, false);
      const inspection = await inspectOutputDocument(burned.pdfBytes, false, pdf, 1);
      const outReads = extractPageAmountReads({ ...inspection.outPages[0]!, ocrUsed: true }, undefined, { includeInvisibleText: true });
      const recon = reconcileDisplayedAmounts(inputReads, outReads, new Set(), undefined, { pageTransforms: burned.pageTransforms });
      expect(recon.preserved, `rot=${rotDeg}`).toBe(2);
      expect(recon.mismatches, `rot=${rotDeg}`).toHaveLength(0);
    }
  });

  it('P1-03..P1-09 & P2-01: uncheckedZone, split accounting formats, tokenClass/witness parity, Unicode dashes, round-trip text, deep freeze & mutually exclusive outcomes', () => {
    // P1-03: text-only extract emits uncheckedZone, NOT blankZone
    const textOnly = extractPageAmountReads(makePage([{ str: '$500.00', x: 100, y: 100, w: 36, h: 10, fontSize: 10 }]));
    expect(textOnly[0]!.kind === 'amount' ? textOnly[0]!.amount.sign.kind : null).toBe('uncheckedZone');

    // P1-04: all split accounting tokenizations
    const splitCases: readonly [readonly string[], number, boolean][] = [
      [['($', '500', ')'], -50000, true],
      [['$', '(', '500', ')'], -50000, true],
      [['$', '-', '500'], -50000, true],
      [['$', '-500'], -50000, true],
      [['$', '500-'], -50000, true],
      [['$', '-', '500.00'], -50000, true],
    ];
    for (const [parts, cents, expectDollar] of splitCases) {
      let x = 100;
      const toks = parts.map((str) => {
        const w = Math.max(4, str.length * 5.5);
        const t = { str, x, y: 100, w, h: 10, fontSize: 10 };
        x += w + 4;
        return t;
      });
      const r = extractPageAmountReads(makePage(toks));
      expect(r, parts.join(' ')).toHaveLength(1);
      expect(r[0]!.kind === 'amount' ? r[0]!.amount.cents : null, parts.join(' ')).toBe(cents);
      if (r[0]!.kind === 'amount') {
        expect(r[0]!.amount.glyphs, parts.join(' ')).toHaveLength(parts.length);
        if (expectDollar) expect(r[0]!.amount.text).toContain('$');
      }
    }

    // P1-05: classifier and canonical parser agree
    expect(parseMoneyToken('$+500.00')?.magnitudeCents).toBe(50000);
    expect(parseMoneyToken('$1,250.1234')).toBeNull();
    expect(parseMoneyToken('$1,250.0')?.magnitudeCents).toBe(125000);
    const tcPage = makePage([
      { str: '$+500.00', x: 40, y: 100, w: 40, h: 10, fontSize: 10 },
      { str: '$1,250.0', x: 100, y: 100, w: 40, h: 10, fontSize: 10 },
      { str: '1,234.5678', x: 160, y: 100, w: 50, h: 10, fontSize: 10 },
    ]);
    const cls = classifyPageTokens(tcPage, { redactEin: false });
    expect(cls[0]!.valueKind).toBe('dollar');
    expect(cls[1]!.valueKind).toBe('dollar');
    expect(cls[2]!.valueKind).toBe('share_count');
    expect(scanOutputPageIndependently(tcPage, { redactEin: false }).ambiguousCount).toBe(0);

    // P1-06: U+2012 figure dash in prepare AND toWinAnsiSafe
    expect(toWinAnsiSafe('\u2012$500.00')).toBe('-$500.00');
    const figDashPg = makeLayoutPage([
      { text: 'Form', x: 40, y: 40 }, { text: 'W-2', x: 70, y: 40 },
      { text: '1', x: 40, y: 180 }, { text: 'Wages', x: 52, y: 180 },
      { text: '\u2012', x: 95, y: 180, w: 5 }, { text: '$500.00', x: 104, y: 180, w: 36 },
    ]);
    const fdRead = extractFormBoxReads(figDashPg).boxReads.find((b) => b.box === '1');
    expect(fdRead?.kind === 'read' ? fdRead.cents : null).toBe(-50000);

    // P1-07: canonical signed text always round-trips + preserves -$0.00
    for (const [tokens, expectedText] of [
      [[{ str: 'RSU:-$500.00', x: 40, y: 100, w: 60, h: 10, fontSize: 10 }], 'RSU:-$500.00'],
      [[{ str: 'RSU:($500.00)', x: 40, y: 100, w: 60, h: 10, fontSize: 10 }], 'RSU:($500.00)'],
      [[{ str: '$', x: 40, y: 100, w: 6, h: 10, fontSize: 10 }, { str: '+500.00', x: 48, y: 100, w: 36, h: 10, fontSize: 10 }], '+$500.00'],
      [[{ str: '-', x: 40, y: 100, w: 5, h: 10, fontSize: 10 }, { str: '$0.00', x: 47, y: 100, w: 28, h: 10, fontSize: 10 }], '-$0.00'],
    ] as const) {
      const r = extractPageAmountReads(makePage(tokens))[0]!;
      expect(r.kind).toBe('amount');
      if (r.kind === 'amount') {
        expect(r.amount.text).toBe(expectedText);
        const rt = parseMoneyToken(r.amount.text);
        expect(rt).not.toBeNull();
        expect(rt!.magnitudeCents).toBe(Math.abs(r.amount.cents));
      }
    }

    // P1-08: deep runtime freeze on ALL nested evidence
    const frozenPage = makePage([
      { str: '-$500.00', x: 40, y: 100, w: 40, h: 10, fontSize: 10 },
      { str: '$500.00', x: 140, y: 100, w: 36, h: 10, fontSize: 10 },
      { str: '$500.00', x: 240, y: 100, w: 36, h: 10, fontSize: 10 },
      { str: ')', x: 280, y: 100, w: 4, h: 10, fontSize: 10 },
    ]);
    const obs = freezePreservationObligations([frozenPage], { redactEin: false });
    for (const ar of obs.amountReads) {
      expect(Object.isFrozen(ar)).toBe(true);
      if (ar.kind === 'amount') {
        expect(Object.isFrozen(ar.amount)).toBe(true);
        expect(Object.isFrozen(ar.amount.sign)).toBe(true);
        expect(Object.isFrozen(ar.amount.glyphs)).toBe(true);
        expect(Object.isFrozen(ar.amount.bbox)).toBe(true);
        expect(Object.isFrozen(ar.amount.coreBBox)).toBe(true);
        if (ar.amount.sign.kind === 'negative' || ar.amount.sign.kind === 'positive') {
          expect(Object.isFrozen(ar.amount.sign.marks)).toBe(true);
        } else if (ar.amount.sign.kind === 'blankZone') {
          expect(Object.isFrozen(ar.amount.sign.checkedZone)).toBe(true);
        } else {
          expect(Object.isFrozen(ar.amount.sign.zone)).toBe(true);
        }
      } else {
        expect(Object.isFrozen(ar.zone)).toBe(true);
        expect(Object.isFrozen(ar.bbox)).toBe(true);
        expect(Object.isFrozen(ar.coreBBox)).toBe(true);
        expect(Object.isFrozen(ar.glyphKeys)).toBe(true);
      }
    }

    // P1-09: burned unresolved amount NEVER disappears from expected count
    const unresIn = extractPageAmountReads(makePage([
      { str: '$500.00', x: 40, y: 100, w: 36, h: 10, fontSize: 10 },
      { str: ')', x: 80, y: 100, w: 4, h: 10, fontSize: 10 },
    ]));
    const burnedUnresRecon = reconcileDisplayedAmounts(unresIn, [], new Set(['0:0', '0:1']));
    expect(burnedUnresRecon.expected).toBe(1);
    expect(burnedUnresRecon.preserved).toBe(0);
    expect(burnedUnresRecon.removedUnresolved).toHaveLength(1);

    // P2-01: input $500.00 matched against output $500.00 ) counts as 1 unresolved issue, NOT 2!
    const cleanIn = makePage([{ str: '$500.00', x: 40, y: 100, w: 36, h: 10, fontSize: 10 }]);
    const unresOut = makePage([
      { str: '$500.00', x: 40, y: 100, w: 36, h: 10, fontSize: 10 },
      { str: ')', x: 80, y: 100, w: 4, h: 10, fontSize: 10 },
    ]);
    const audit = reconcileOutputAudit(
      { outPages: [unresOut], fullOutText: '$500.00 )', decodedStreamText: '', residualPatternCount: 0, textAmbiguousCount: 0, metadataClean: true, structuralClean: true, issues: [] },
      [],
      cleanIn.tokens,
      { visualBarsVerified: true, barStraddleClean: true, pixelVerificationRun: true, inputAmountReads: extractPageAmountReads(cleanIn) },
    );
    expect(audit.unresolvedSignCount).toBe(1);
    expect(audit.amountSignMismatches).toBeUndefined();
    const assurance = computeAssurance({
      imageOnlyUnscannedPages: [], nerStatus: 'loaded',
      formTypesDetected: [], formFloorMisses: [],
      countsByCategory: { SSN: 0, ITIN: 0, NAME: 0, STREET_ADDRESS: 0, DOB: 0, ACCOUNT_NUMBER: 0, EIN: 0, EMAIL: 0, PHONE: 0, BARCODE: 0 },
      totalRedactions: 0, rejectedProtectedCount: 0,
      coverage: [], selfAudit: audit,
    });
    const signReason = assurance.reasons.find((r) => r.code === 'UNRESOLVED_AMOUNT_SIGN');
    expect(signReason?.message).toContain('1 monetary amount');
  });

  it('P1-10..P1-16: wrapped captions, right-aligned amounts, malformed money, 2-up preparation, and form detection hygiene', () => {
    // P1-10: wrapped extractable captions become extractable
    const wrappedW2 = makeLayoutPage([
      { text: 'Form', x: 40, y: 40 }, { text: 'W-2', x: 70, y: 40 },
      { text: '1', x: 40, y: 180 }, { text: 'Wages,', x: 52, y: 180 }, { text: 'tips,', x: 90, y: 180 }, { text: 'other', x: 115, y: 180 },
      { text: 'compensation', x: 40, y: 192 },
      { text: '$1,250.00', x: 40, y: 208 },
    ]);
    const wrapRead = extractFormBoxReads(wrappedW2).boxReads.find((b) => b.box === '1');
    expect(wrapRead?.kind === 'read' ? wrapRead.cents : null).toBe(125000);

    const wrappedDiv = makeLayoutPage([
      { text: 'Form', x: 40, y: 40 }, { text: '1099-DIV', x: 70, y: 40 },
      { text: '1a', x: 40, y: 180 }, { text: 'Total', x: 58, y: 180 }, { text: 'ordinary', x: 90, y: 180 },
      { text: 'dividends', x: 40, y: 192 },
      { text: '$1,250.00', x: 40, y: 208 },
    ]);
    const divWrapRead = extractFormBoxReads(wrappedDiv).boxReads.find((b) => b.box === '1a');
    expect(divWrapRead?.kind === 'read' ? divWrapRead.cents : null).toBe(125000);

    // P1-11: legitimate right-aligned amount at x=540 inside Box 2 (x=300)
    const rightAligned = makeLayoutPage([
      { text: 'Form', x: 40, y: 40 }, { text: 'W-2', x: 70, y: 40 },
      { text: '2', x: 300, y: 180 }, { text: 'Federal', x: 310, y: 180 }, { text: 'income', x: 350, y: 180 }, { text: 'tax', x: 390, y: 180 }, { text: 'withheld', x: 410, y: 180 },
      { text: '$12,750.00', x: 540, y: 200 },
      { text: '4', x: 300, y: 215 }, { text: 'Social', x: 310, y: 215 }, { text: 'security', x: 345, y: 215 }, { text: 'tax', x: 390, y: 215 }, { text: 'withheld', x: 410, y: 215 },
    ]);
    const raRead = extractFormBoxReads(rightAligned).boxReads.find((b) => b.box === '2');
    expect(raRead?.kind === 'read' ? raRead.cents : null).toBe(1275000);

    // P1-12: malformed money ($1,2O0.00 alone, OR $500.00 + $1,25.00) -> unresolved, NEVER blank or clean read
    const mal1 = makeLayoutPage([
      { text: 'Form', x: 40, y: 40 }, { text: '1099-INT', x: 70, y: 40 },
      { text: '1', x: 40, y: 180 }, { text: 'Interest', x: 52, y: 180 }, { text: 'income', x: 96, y: 180 },
      { text: '$1,2O0.00', x: 40, y: 200 },
    ]);
    expect(extractFormBoxReads(mal1).boxReads.find((b) => b.box === '1')?.kind).toBe('unresolved');

    const mal2 = makeLayoutPage([
      { text: 'Form', x: 40, y: 40 }, { text: '1099-INT', x: 70, y: 40 },
      { text: '1', x: 40, y: 180 }, { text: 'Interest', x: 52, y: 180 }, { text: 'income', x: 96, y: 180 },
      { text: '$500.00', x: 40, y: 200 }, { text: '$1,25.00', x: 110, y: 200 },
    ]);
    expect(extractFormBoxReads(mal2).boxReads.find((b) => b.box === '1')?.kind).toBe('unresolved');

    // P1-13: side-by-side 2-up W-2 forms get distinct formInstance IDs and separate Box 1 reads
    const twoUpW2 = makeLayoutPage([
      { text: 'Form', x: 40, y: 40 }, { text: 'W-2', x: 70, y: 40 },
      { text: '1', x: 40, y: 180 }, { text: 'Wages', x: 52, y: 180 }, { text: '$80,000.00', x: 40, y: 200 },
      { text: 'Form', x: 330, y: 40 }, { text: 'W-2', x: 360, y: 40 },
      { text: '1', x: 330, y: 180 }, { text: 'Wages', x: 342, y: 180 }, { text: '$95,000.00', x: 330, y: 200 },
    ]);
    const twoUpReads = extractFormBoxReads(twoUpW2).boxReads.filter((b) => b.box === '1');
    expect(twoUpReads).toHaveLength(2);
    expect(twoUpReads[0]?.formInstance).toBe(0);
    expect(twoUpReads[0]?.kind === 'read' ? twoUpReads[0].cents : null).toBe(8000000);
    expect(twoUpReads[1]?.formInstance).toBe(1);
    expect(twoUpReads[1]?.kind === 'read' ? twoUpReads[1].cents : null).toBe(9500000);

    // P1-14: separated descriptive title "Interest Income" at (300,60) with no right-column body -> 1 instance
    const sepTitle = makePage([
      { str: 'Form 1099-INT', x: 40, y: 40, w: 72, h: 10, fontSize: 10 },
      { str: 'Interest Income', x: 300, y: 60, w: 78, h: 10, fontSize: 10 },
      { str: '1 Interest income', x: 40, y: 120, w: 80, h: 10, fontSize: 10 },
      { str: '$1,250.00', x: 40, y: 145, w: 46, h: 10, fontSize: 10 },
    ]);
    expect(detectPageFormInstances([sepTitle])).toHaveLength(1);

    // P1-15: trailing www.irs.gov/Form1099INT after repeated footer -> 1 instance
    const footerUrl = makePage([
      { str: 'Form 1099-INT', x: 40, y: 40, w: 72, h: 10, fontSize: 10 },
      { str: '1 Interest income', x: 40, y: 120, w: 80, h: 10, fontSize: 10 },
      { str: '$1,250.00', x: 40, y: 145, w: 46, h: 10, fontSize: 10 },
      { str: 'Form 1099-INT (Rev. January 2024)', x: 40, y: 725, w: 160, h: 9, fontSize: 9 },
      { str: 'www.irs.gov/Form1099INT', x: 40, y: 742, w: 110, h: 9, fontSize: 9 },
    ]);
    expect(detectPageFormInstances([footerUrl])).toHaveLength(1);

    // P1-16: "See instructions for Form 1040" on a 1099-DIV NEVER spawns a phantom 1040 instance
    const ref1040 = makePage([
      { str: 'Form 1099-DIV', x: 40, y: 40, w: 72, h: 10, fontSize: 10 },
      { str: 'See instructions for Form 1040', x: 40, y: 120, w: 160, h: 10, fontSize: 10 },
    ]);
    const refInsts = detectPageFormInstances([ref1040]);
    expect(refInsts).toHaveLength(1);
    expect(refInsts[0]?.formTypes).toEqual(['1099-DIV']);
  });

  it('P2-02: redactPdf emits real-time onProgress stages in execution order before resolving', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Statement', { x: 40, y: 750, size: 10, font });
    page.drawText('$1,200.00', { x: 40, y: 720, size: 10, font });
    const bytes = new Uint8Array(await doc.save());

    const stages: string[] = [];
    await redactPdf(
      bytes,
      { pdf, canvas, ner, ocr: { recognizePage: async () => [] } },
      { ocrMode: 'never', onProgress: (stage) => stages.push(stage) },
    );
    expect(stages).toEqual(['detect', 'burn', 'audit']);
  });
});
