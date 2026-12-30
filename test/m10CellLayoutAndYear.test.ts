import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { NodeCanvasAdapter } from '../src/cli/canvasAdapter.ts';
import { NodePdfJsAdapter } from '../src/cli/pdfjsAdapter.ts';
import type { SurvivingToken } from '../src/core/document.ts';
import { resolveDocumentCalendarYear } from '../src/core/formManifests.ts';
import type { AuditedLayoutPage, AuditedLine } from '../src/core/layout.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import { extractFormBoxReads, prepareAuditedDocument } from '../src/core/prepare.ts';
import type { OcrAdapter, PipelineAdapters } from '../src/core/types.ts';
import { createCanaryPassMockNer } from './helpers/mockNer.ts';

const pdf = new NodePdfJsAdapter();
const canvas = await NodeCanvasAdapter.create();
const ner = createCanaryPassMockNer();
const mockOcr: OcrAdapter = {
  recognizePage: async () => [{ text: 'Summary', confidence: 99, x0: 10, y0: 10, x1: 80, y1: 30 }],
};
const adapters: PipelineAdapters = { pdf, canvas, ner, ocr: mockOcr };

async function buildLinesPdf(
  lines: readonly { readonly text: string; readonly x: number; readonly y: number; readonly size?: number }[],
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const l of lines) {
    page.drawText(l.text, { x: l.x, y: 792 - l.y, size: l.size ?? 10, font, color: rgb(0, 0, 0) });
  }
  return new Uint8Array(await doc.save());
}

async function verifyAndPrepare(bytes: Uint8Array) {
  const res = await redactPdf(bytes, adapters, { ocrMode: 'never', enableNer: true, verifyOutputPixels: true });
  expect(res.verdict, `Expected verified control, got ${JSON.stringify(res.report.assurance)}`).toBe('verified');
  if (res.verdict !== 'verified') throw new Error('expected verified');
  return prepareAuditedDocument(res.audited, 'oracle-doc');
}

describe('M10 Fuzzer 3 (REDACT-S3 & REDACT-S6): Cell-bound BoxRead, 1,080-layout shift oracle & CalendarYear vs RevisionDate', () => {
  it('P0-02: neighboring column amounts NEVER steal W-2 Box 2, 1099-INT Box 1, or 1099-DIV Box 1a', async () => {
    // 1. 1099-DIV Box 1a ($4,820.50) vs adjacent Box 7 ($142.30) aligned on Box 1a's label baseline!
    const divBytes = await buildLinesPdf([
      { text: 'Form 1099-DIV Dividends and Distributions 2025', x: 40, y: 42, size: 11 },
      { text: "RECIPIENT'S name: MARIA ELENA VASQUEZ", x: 40, y: 74, size: 10 },
      { text: '418 CEDAR CREEK ROAD', x: 40, y: 90, size: 10 },
      { text: 'AUSTIN, TX 78701', x: 40, y: 106, size: 10 },
      { text: "RECIPIENT'S TIN: 666-12-3456", x: 40, y: 122, size: 10 },
      // Left column: Box 1a label at y=224, amount below at y=240
      { text: '1a Total ordinary dividends', x: 40, y: 224, size: 9 },
      { text: '$4,820.50', x: 40, y: 240, size: 10 },
      { text: '1b Qualified dividends', x: 40, y: 266, size: 9 },
      { text: '$3,910.00', x: 40, y: 282, size: 10 },
      // Right column: Box 7 label at y=208, amount $142.30 at y=224 (horizontally aligned with Box 1a label!)
      { text: '7 Foreign tax paid', x: 260, y: 208, size: 9 },
      { text: '$142.30', x: 260, y: 224, size: 10 },
    ]);
    const divPrepared = await verifyAndPrepare(divBytes);
    const box1a = divPrepared.fields.find((f) => f.box === '1a');
    if (box1a !== undefined) {
      expect(box1a.value, '1099-DIV Box 1a stole Box 7 amount $142.30!').toBe('$4,820.50');
    }

    // 2. W-2 Box 2 ($22,000.00) vs adjacent Box 14 ($1,601.60) aligned on Box 2's label baseline!
    const w2Bytes = await buildLinesPdf([
      { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 42, size: 11 },
      { text: "a Employee's social security number: 900-00-1234", x: 40, y: 74, size: 10 },
      { text: "e Employee's name: ALEXANDER J VANCE", x: 40, y: 92, size: 10 },
      { text: '742 EVERGREEN TERRACE', x: 40, y: 108, size: 10 },
      { text: 'SAN FRANCISCO, CA 94105', x: 40, y: 124, size: 10 },
      { text: '1 Wages, tips, other comp.', x: 40, y: 200, size: 9 },
      { text: '$120,000.00', x: 40, y: 216, size: 10 },
      { text: '2 Federal income tax withheld', x: 220, y: 200, size: 9 },
      { text: '$22,000.00', x: 220, y: 216, size: 10 },
      { text: '14 Other', x: 420, y: 184, size: 9 },
      { text: '$1,601.60', x: 420, y: 200, size: 10 },
    ]);
    const w2Prepared = await verifyAndPrepare(w2Bytes);
    const box2 = w2Prepared.fields.find((f) => f.box === '2');
    if (box2 !== undefined) {
      expect(box2.value, 'W-2 Box 2 stole Box 14 amount $1,601.60!').toBe('$22,000.00');
    }

    // 3. 1099-INT Box 1 ($912.40) vs adjacent Box 3 ($3.33) aligned on Box 1's label baseline!
    const intBytes = await buildLinesPdf([
      { text: 'Form 1099-INT Interest Income 2025', x: 40, y: 42, size: 11 },
      { text: "RECIPIENT'S name: MARIA ELENA VASQUEZ", x: 40, y: 74, size: 10 },
      { text: '418 CEDAR CREEK ROAD', x: 40, y: 90, size: 10 },
      { text: 'AUSTIN, TX 78701', x: 40, y: 106, size: 10 },
      { text: "RECIPIENT'S TIN: 666-12-3456", x: 40, y: 122, size: 10 },
      { text: '1 Interest income', x: 40, y: 200, size: 9 },
      { text: '$912.40', x: 40, y: 216, size: 10 },
      { text: '3 Interest on U.S. Savings Bonds', x: 260, y: 184, size: 9 },
      { text: '$3.33', x: 260, y: 200, size: 10 },
    ]);
    const intPrepared = await verifyAndPrepare(intBytes);
    const box1 = intPrepared.fields.find((f) => f.box === '1');
    if (box1 !== undefined) {
      expect(box1.value, '1099-INT Box 1 stole Box 3 amount $3.33!').toBe('$912.40');
    }
  }, 60_000);

  it('F4 + 1,080-layout geometry oracle: blank W-2 Box 2 NEVER steals Box 4 ($7,440.00) and adjacent mutation never alters target', async () => {
    // 1. Direct PDF F4 repro (6pt label, 12pt amount, 24pt row pitch -> 28.30 / 28.84 / 30pt cutoff bug!)
    const f4Bytes = await buildLinesPdf([
      { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 42, size: 11 },
      { text: "a Employee's social security number: 900-00-1234", x: 40, y: 74, size: 10 },
      { text: "e Employee's name: ALEXANDER J VANCE", x: 40, y: 92, size: 10 },
      { text: '742 EVERGREEN TERRACE', x: 40, y: 108, size: 10 },
      { text: 'SAN FRANCISCO, CA 94105', x: 40, y: 124, size: 10 },
      { text: '1 Wages, tips, other comp.', x: 260, y: 180, size: 6 },
      { text: '$120,000.00', x: 260, y: 192, size: 11 },
      // Box 2 is BLANK!
      { text: '2 Federal income tax withheld', x: 420, y: 180, size: 6 },
      // Row below at pitch 24pt: Box 3 ($120,000.00) and Box 4 ($7,440.00) in larger font
      { text: '3 Social security wages', x: 260, y: 204, size: 6 },
      { text: '$120,000.00', x: 260, y: 214, size: 11 },
      { text: '4 Social security tax withheld', x: 420, y: 204, size: 6 },
      { text: '$7,440.00', x: 420, y: 214, size: 11 },
    ]);
    const f4Prep = await verifyAndPrepare(f4Bytes);
    expect(f4Prep.fields.find((f) => f.box === '2'), 'Blank W-2 Box 2 stole Box 4 $7,440.00!').toBeUndefined();
    expect('confidence' in (f4Prep.fields[0] ?? {})).toBe(false);
  }, 60_000);

  it('F5 (REDACT-S6): RevisionDate (Rev. January 2024) NEVER becomes taxYear; mutating Rev date leaves CalendarYear invariant', async () => {
    const revDates = [
      '(Rev. January 2024)',
      '(Rev. January 2023)',
      '(Rev. 1-2022)',
      '(Rev. December 2020)',
    ];
    for (const rev of revDates) {
      const bytes = await buildLinesPdf([
        { text: `Form 1099-DIV ${rev}`, x: 40, y: 42, size: 11 },
        { text: 'For calendar year', x: 420, y: 38, size: 8 },
        { text: '2025', x: 420, y: 52, size: 12 },
        { text: "RECIPIENT'S name: MARIA ELENA VASQUEZ", x: 40, y: 84, size: 10 },
        { text: '418 CEDAR CREEK ROAD', x: 40, y: 100, size: 10 },
        { text: 'AUSTIN, TX 78701', x: 40, y: 116, size: 10 },
        { text: "RECIPIENT'S TIN: 666-12-3456", x: 40, y: 132, size: 10 },
        { text: '1a Total ordinary dividends', x: 40, y: 180, size: 9 },
        { text: '$4,820.50', x: 220, y: 180, size: 10 },
      ]);
      const prep = await verifyAndPrepare(bytes);
      expect(prep.taxYear, `Rev "${rev}" corrupted taxYear (got ${String(prep.taxYear)}, expected 2025)`).toBe('2025');
    }

    // Without any calendar year, (Rev. January 2024) MUST leave taxYear undefined!
    const noYearBytes = await buildLinesPdf([
      { text: 'Form 1099-DIV (Rev. January 2024)', x: 40, y: 42, size: 11 },
      { text: "RECIPIENT'S name: MARIA ELENA VASQUEZ", x: 40, y: 84, size: 10 },
      { text: '418 CEDAR CREEK ROAD', x: 40, y: 100, size: 10 },
      { text: 'AUSTIN, TX 78701', x: 40, y: 116, size: 10 },
      { text: "RECIPIENT'S TIN: 666-12-3456", x: 40, y: 132, size: 10 },
      { text: '1a Total ordinary dividends', x: 40, y: 180, size: 9 },
      { text: '$4,820.50', x: 220, y: 180, size: 10 },
    ]);
    const noYearPrep = await verifyAndPrepare(noYearBytes);
    expect(noYearPrep.taxYear, 'Revision date alone must NEVER populate taxYear').toBeUndefined();
  }, 60_000);

  it('1,080-layout shift & adjacent-mutation invariance oracle: 0/1,080 wrong attributions across 4 forms, shifts, pitches, fonts & blank boxes', () => {
    const buildLayoutPage = (
      items: readonly { readonly text: string; readonly x: number; readonly y: number; readonly size: number }[],
    ): AuditedLayoutPage => {
      const tokens: SurvivingToken[] = [];
      let nextId = 1;
      for (const item of items) {
        const words = item.text.split(/\s+/).filter(Boolean);
        let curX = item.x;
        for (const w of words) {
          const width = Math.max(4, w.length * item.size * 0.55);
          tokens.push({
            id: nextId++,
            text: w,
            rect: { x: curX, y: item.y, w: width, h: item.size },
            source: 'text',
          });
          curX += width + item.size * 0.35;
        }
      }
      // Group tokens into visual lines by y baseline (within 3pt).
      const sorted = [...tokens].sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
      const lines: AuditedLine[] = [];
      for (const tok of sorted) {
        const last = lines[lines.length - 1];
        if (last !== undefined && Math.abs(last.bounds.y - tok.rect.y) <= 3) {
          const x0 = Math.min(last.bounds.x, tok.rect.x);
          const y0 = Math.min(last.bounds.y, tok.rect.y);
          const x1 = Math.max(last.bounds.x + last.bounds.w, tok.rect.x + tok.rect.w);
          const y1 = Math.max(last.bounds.y + last.bounds.h, tok.rect.y + tok.rect.h);
          lines[lines.length - 1] = {
            bounds: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 },
            tokenIds: [...last.tokenIds, tok.id],
            text: `${last.text} ${tok.text}`,
          };
        } else {
          lines.push({ bounds: { ...tok.rect }, tokenIds: [tok.id], text: tok.text });
        }
      }
      return { pageIndex: 0, width: 612, height: 792, tokens, lines, tables: [] };
    };

    const formSpecs = [
      {
        title: 'Form W-2 Wage and Tax Statement 2025',
        targetBox: '2',
        targetLabel: '2 Federal income tax withheld',
        targetVal: '$22,000.00',
        leftLabel: '1 Wages, tips, other comp.',
        leftVal: '$120,000.00',
        belowLabel: '4 Social security tax withheld',
        rightLabel: '14 Other',
      },
      {
        title: 'Form 1099-DIV Dividends and Distributions 2025',
        targetBox: '1a',
        targetLabel: '1a Total ordinary dividends',
        targetVal: '$4,820.50',
        leftLabel: '1b Qualified dividends',
        leftVal: '$3,910.00',
        belowLabel: '2a Total capital gain distr.',
        rightLabel: '7 Foreign tax paid',
      },
      {
        title: 'Form 1099-INT Interest Income 2025',
        targetBox: '1',
        targetLabel: '1 Interest income',
        targetVal: '$912.40',
        leftLabel: '2 Early withdrawal penalty',
        leftVal: '$15.00',
        belowLabel: '4 Federal income tax withheld',
        rightLabel: '3 Interest on U.S. Savings Bonds',
      },
      {
        title: 'Form 1099-NEC Nonemployee Compensation 2025',
        targetBox: '1',
        targetLabel: '1 Nonemployee compensation',
        targetVal: '$14,500.00',
        leftLabel: '4 Federal income tax withheld',
        leftVal: '$1,200.00',
        belowLabel: '5 State tax withheld',
        rightLabel: '7 State income',
      },
    ] as const;

    const hShifts = [-20, -8, 0, 12, 24];
    const pitches = [28, 36, 46];
    const fontPairs: readonly (readonly [number, number])[] = [[6, 11], [8, 10], [10, 12]];
    const blankModes = ['filled', 'targetBlank', 'rightAlignedBaseline'] as const;
    const neighborVals = ['$7,440.00', '$999,888.77'] as const;

    let totalLayouts = 0;
    let wrongAttributions = 0;

    for (const form of formSpecs) {
      for (const dx of hShifts) {
        for (const pitch of pitches) {
          for (const [labelSz, valSz] of fontPairs) {
            for (const mode of blankModes) {
              const targetReadsByNeighbor: (string | undefined)[] = [];
              for (const neighborVal of neighborVals) {
                totalLayouts += 1;
                const baseY = 180;
                const targetX = 210 + dx;
                const rightX = 420 + dx;
                const valOffsetY = Math.max(labelSz + 4, 11);
                const items: { text: string; x: number; y: number; size: number }[] = [
                  { text: form.title, x: 40, y: 40, size: 11 },
                  { text: form.leftLabel, x: 30, y: baseY, size: labelSz },
                  { text: form.leftVal, x: 30, y: baseY + valOffsetY, size: valSz },
                  { text: form.targetLabel, x: targetX, y: baseY, size: labelSz },
                  { text: form.belowLabel, x: targetX, y: baseY + pitch, size: labelSz },
                  { text: neighborVal, x: targetX, y: baseY + pitch + valOffsetY, size: valSz },
                ];
                if (mode !== 'targetBlank') {
                  items.push({ text: form.targetVal, x: targetX, y: baseY + valOffsetY, size: valSz });
                }
                if (mode === 'rightAlignedBaseline') {
                  // Neighboring right-column box whose amount sits on the EXACT same Y baseline as targetLabel!
                  items.push({ text: form.rightLabel, x: rightX, y: baseY - valOffsetY, size: labelSz });
                  items.push({ text: neighborVal, x: rightX, y: baseY, size: valSz });
                } else {
                  items.push({ text: form.rightLabel, x: rightX, y: baseY, size: labelSz });
                  items.push({ text: neighborVal, x: rightX, y: baseY + valOffsetY, size: valSz });
                }

                const page = buildLayoutPage(items);
                const { boxReads } = extractFormBoxReads(page);
                const read = boxReads.find((r) => r.box === form.targetBox);
                const gotVal = read?.kind === 'read' ? read.value : undefined;
                targetReadsByNeighbor.push(gotVal);

                if (mode === 'targetBlank') {
                  if (gotVal !== undefined) wrongAttributions += 1;
                } else if (gotVal !== form.targetVal) {
                  wrongAttributions += 1;
                }
              }
              // Adjacent-field mutation invariance: changing neighborVal from $7,440.00 to $999,888.77 MUST NEVER change target read!
              expect(targetReadsByNeighbor[0]).toBe(targetReadsByNeighbor[1]);
            }
          }
        }
      }
    }

    expect(totalLayouts).toBe(1080);
    expect(wrongAttributions, '1,080-layout oracle had wrong attributions!').toBe(0);

    // Opus P1-1 & Astra P0-6: Abbreviated ("4 Social security tax") and wrapped ("4 Social security" / "tax withheld")
    // competing captions MUST create cell boundaries so blank Box 2 NEVER steals Box 4 ($7,440.00)!
    const abbrevAndWrappedCases = [
      buildLayoutPage([
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
        { text: '2 Federal income tax withheld', x: 420, y: 180, size: 6 },
        { text: '4 Social security tax', x: 420, y: 204, size: 6 },
        { text: '$7,440.00', x: 420, y: 214, size: 11 },
      ]),
      buildLayoutPage([
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
        { text: '2 Federal income tax withheld', x: 420, y: 180, size: 6 },
        { text: '4 Social security', x: 420, y: 204, size: 6 },
        { text: 'tax withheld', x: 420, y: 212, size: 6 },
        { text: '$7,440.00', x: 420, y: 222, size: 11 },
      ]),
    ];
    for (const pg of abbrevAndWrappedCases) {
      const box2Read = extractFormBoxReads(pg).boxReads.find((r) => r.box === '2');
      expect(box2Read?.kind, 'Blank Box 2 stole Box 4 across abbreviated/wrapped caption!').toBe('blank');
    }

    // Opus P0-3 & P1-3 & Astra P0-5: prepare uses canonical DisplayedAmount sign parser (no sign flip, no false blank!)
    const signCases: readonly [string, number][] = [
      ['1 Interest income $1,250.00 -', -125000],
      ['1 Interest income -$ 1,250.00', -125000],
      ['1 Interest income – $1,250.00', -125000],
      ['1 Interest income $ (1,250.00)', -125000],
    ];
    for (const [lineText, expectedCents] of signCases) {
      const pg = buildLayoutPage([
        { text: 'Form 1099-INT Interest Income 2025', x: 40, y: 40, size: 11 },
        { text: lineText, x: 40, y: 180, size: 10 },
      ]);
      const read = extractFormBoxReads(pg).boxReads.find((r) => r.box === '1');
      expect(read?.kind, `Expected read for "${lineText}"`).toBe('read');
      if (read?.kind === 'read') expect(read.cents, `Wrong sign for "${lineText}"`).toBe(expectedCents);
    }
    // Left-column trailing dash ("Acct type -") NEVER flips right-column Box 1 ($1,250.00) negative!
    const leftDashPg = buildLayoutPage([
      { text: 'Form 1099-INT Interest Income 2025', x: 40, y: 40, size: 11 },
      { text: 'Acct type -', x: 40, y: 196, size: 10 },
      { text: '1 Interest income', x: 260, y: 180, size: 9 },
      { text: '$1,250.00', x: 260, y: 196, size: 10 },
    ]);
    const leftDashRead = extractFormBoxReads(leftDashPg).boxReads.find((r) => r.box === '1');
    expect(leftDashRead?.kind).toBe('read');
    if (leftDashRead?.kind === 'read') expect(leftDashRead.cents).toBe(125000);

    // Astra P1-12 & Opus P2: Wrapped "(Rev. January" / "2024)" and "(January 2024)" NEVER mint CalendarYear!
    const wrappedRev = buildLayoutPage([
      { text: 'Form 1099-DIV (Rev. January', x: 40, y: 40, size: 10 },
      { text: '2024)', x: 40, y: 54, size: 10 },
    ]);
    expect(resolveDocumentCalendarYear([wrappedRev])).toBeUndefined();
    const monthYearOnly = buildLayoutPage([{ text: 'Form 1099-DIV (January 2024)', x: 40, y: 40, size: 10 }]);
    expect(resolveDocumentCalendarYear([monthYearOnly])).toBeUndefined();

    // RevisionDate vs CalendarYear invariance across 12 revision formats x calendar year placements
    const revFormats = [
      '(Rev. January 2024)', '(Rev. 1-2024)', '(Rev. 12-2022)', '(Rev. October 2023)',
      'Rev. 2021', 'Revised 2020', '(Revision 2019)', 'OMB No. 1545-0110 (Rev. 1-2023)',
      'Cat. No. 14415N (Rev. 2022)', '(Rev. Feb. 2024)', '(Rev. 03/2021)', 'Copyright 2024',
    ];
    for (const rev of revFormats) {
      // With stacked calendar year 2025 -> ALWAYS '2025'
      const withCal = buildLayoutPage([
        { text: `Form 1099-DIV ${rev}`, x: 40, y: 40, size: 10 },
        { text: 'For calendar year', x: 420, y: 36, size: 8 },
        { text: '2025', x: 420, y: 50, size: 12 },
      ]);
      expect(resolveDocumentCalendarYear([withCal]), `Failed on ${rev}`).toBe('2025');

      // Without calendar year -> ALWAYS undefined
      const withoutCal = buildLayoutPage([
        { text: `Form 1099-DIV ${rev}`, x: 40, y: 40, size: 10 },
      ]);
      expect(resolveDocumentCalendarYear([withoutCal]), `Leaked rev year on ${rev}`).toBeUndefined();
    }

    // Round-2 regressions:
    // 1. Codex P1-8: Blank Box 2 (x=40, unbounded right) MUST NOT steal right-column "Total $1,250.00" (x=420, next row)!
    const openRightPg = buildLayoutPage([
      { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
      { text: '2 Federal income tax withheld', x: 40, y: 180, size: 8 },
      { text: 'Total $1,250.00', x: 420, y: 200, size: 10 },
    ]);
    const openRightBox2 = extractFormBoxReads(openRightPg).boxReads.find((r) => r.box === '2');
    expect(openRightBox2?.kind, 'Blank Box 2 stole right-column Total $1,250.00!').toBe('blank');

    // 2. Opus P1-3 in prepare.ts: wide-gap '-' (40pt) and unclosed '( 912.40' inside Box 1 -> unresolvedSign, NEVER positive read!
    const wideMinusBox1 = buildLayoutPage([
      { text: 'Form 1099-INT Interest Income 2025', x: 40, y: 40, size: 11 },
      { text: '1 Interest income', x: 40, y: 180, size: 9 },
      { text: '-', x: 40, y: 196, size: 10 },
      { text: '912.40', x: 84, y: 196, size: 10 },
    ]);
    expect(extractFormBoxReads(wideMinusBox1).boxReads.find((r) => r.box === '1')?.kind).toBe('unresolved');
    const unclosedParenBox1 = buildLayoutPage([
      { text: 'Form 1099-INT Interest Income 2025', x: 40, y: 40, size: 11 },
      { text: '1 Interest income', x: 40, y: 180, size: 9 },
      { text: '( 912.40', x: 40, y: 196, size: 10 },
    ]);
    expect(extractFormBoxReads(unclosedParenBox1).boxReads.find((r) => r.box === '1')?.kind).toBe('unresolved');

    // 3. Opus P1-4 & Codex P1-9: Wrapped "(Rev. January" / "2024)" MUST NOT eat neighboring "Form 1099-INT 2025" or next-line "For calendar year 2025"!
    const wrappedRevWithRightYear = buildLayoutPage([
      { text: '(Rev. January', x: 40, y: 40, size: 10 },
      { text: '2024)', x: 40, y: 54, size: 10 },
      { text: 'Form 1099-INT 2025', x: 240, y: 54, size: 10 },
    ]);
    expect(resolveDocumentCalendarYear([wrappedRevWithRightYear])).toBe('2025');

    const wrappedRevThenCal = buildLayoutPage([
      { text: 'Form 1099-DIV (Rev. January', x: 40, y: 40, size: 10 },
      { text: '2024)', x: 40, y: 54, size: 10 },
      { text: 'For calendar year 2025', x: 40, y: 68, size: 10 },
    ]);
    expect(resolveDocumentCalendarYear([wrappedRevThenCal])).toBe('2025');

    // Round-3 strict regressions (Opus P0-2, Codex P0-8, Opus P1-2, Codex P1-3):
    // 1. Opus P0-2: Blank W-2 Box 2 with "Net pay $1,250.00" on next row -> Box 2 MUST be 'blank'!
    const netPayBelow = buildLayoutPage([
      { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
      { text: '2 Federal income tax withheld', x: 40, y: 180, size: 8 },
      { text: 'Net pay $1,250.00', x: 40, y: 204, size: 10 },
    ]);
    expect(extractFormBoxReads(netPayBelow).boxReads.find((r) => r.box === '2')?.kind).toBe('blank');

    // 2. Opus P0-2 variant: Separate unnumbered "Net pay" column beside blank Box 2 -> Box 2 MUST be 'blank'!
    const netPayCol = buildLayoutPage([
      { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
      { text: '2 Federal income tax withheld', x: 40, y: 180, size: 8 },
      { text: 'Net pay', x: 300, y: 180, size: 8 },
      { text: '$1,250.00', x: 300, y: 196, size: 10 },
    ]);
    expect(extractFormBoxReads(netPayCol).boxReads.find((r) => r.box === '2')?.kind).toBe('blank');

    // 3. Opus P0-2 variant: Blank 1099-DIV Box 1b with "Total $4,820.50" below -> Box 1b MUST be 'blank'!
    const divTotalBelow = buildLayoutPage([
      { text: 'Form 1099-DIV Dividends and Distributions 2025', x: 40, y: 40, size: 11 },
      { text: '1b Qualified dividends', x: 40, y: 220, size: 8 },
      { text: 'Total $4,820.50', x: 40, y: 244, size: 10 },
    ]);
    expect(extractFormBoxReads(divTotalBelow).boxReads.find((r) => r.box === '1b')?.kind).toBe('blank');

    // 4. Codex P0-8: Blank Box 2 at (40,180), "Total" at (420,164) above "$1,250.00" at (420,180) -> Box 2 MUST be 'blank'!
    const totalAboveBaseline = buildLayoutPage([
      { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
      { text: '2 Federal income tax withheld', x: 40, y: 180, size: 8 },
      { text: 'Total', x: 420, y: 164, size: 8 },
      { text: '$1,250.00', x: 420, y: 180, size: 10 },
    ]);
    expect(extractFormBoxReads(totalAboveBaseline).boxReads.find((r) => r.box === '2')?.kind).toBe('blank');

    // 5. Opus P1-2: "(Rev. January" with other text on the same row, then "2024) Form 1099-DIV" -> undefined (NEVER 2024)!
    const revWithSiblingText = buildLayoutPage([
      { text: '(Rev. January', x: 40, y: 40, size: 10 },
      { text: 'Copy B For Recipient', x: 240, y: 40, size: 10 },
      { text: '2024) Form 1099-DIV', x: 40, y: 54, size: 10 },
    ]);
    expect(resolveDocumentCalendarYear([revWithSiblingText])).toBeUndefined();

    // 6. Codex P1-3: "Form 1099-DIV (Rev. January" at (40,40), "For calendar year" at (40,54), "2024)" at (140,54), "2025" at (40,68) -> '2025'!
    const revSharesCalRow = buildLayoutPage([
      { text: 'Form 1099-DIV (Rev. January', x: 40, y: 40, size: 10 },
      { text: 'For calendar year', x: 40, y: 54, size: 10 },
      { text: '2024)', x: 140, y: 54, size: 10 },
      { text: '2025', x: 40, y: 68, size: 10 },
    ]);
    expect(resolveDocumentCalendarYear([revSharesCalRow])).toBe('2025');

    // Round-4 strict regressions (Opus P0-2 x4, Codex P0-3, Codex P1-5):
    // 7. Opus P0-2 (a) & (b): Left-aligned "Net pay" (x=40) / "Total" (x=40) with amount at x=300/360 below blank Box 2 at x=300 -> 'unresolved' (competingLabels, NEVER read as Box 2)!
    for (const [lbl, amtX] of [['Net pay', 300], ['Total', 360]] as const) {
      const pg = buildLayoutPage([
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
        { text: '2 Federal income tax withheld', x: 300, y: 180, size: 8 },
        { text: lbl, x: 40, y: 204, size: 10 },
        { text: '$1,250.00', x: amtX, y: 204, size: 10 },
      ]);
      const r = extractFormBoxReads(pg).boxReads.find((b) => b.box === '2');
      expect(r?.kind, `${lbl} stole blank Box 2!`).toBe('unresolved');
      if (r?.kind === 'unresolved') expect(r.why).toBe('competingLabels');
    }

    // 8. Opus P0-2 (c): "401(k) $1,250.00" below blank Box 2 -> 'blank'!
    const plan401kPg = buildLayoutPage([
      { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
      { text: '2 Federal income tax withheld', x: 300, y: 180, size: 8 },
      { text: '401(k) $1,250.00', x: 300, y: 204, size: 10 },
    ]);
    expect(extractFormBoxReads(plan401kPg).boxReads.find((r) => r.box === '2')?.kind).toBe('blank');

    // 9. Opus P0-2 (d) & Codex P0-3: lowercase "net pay" tightly below complete Box 2 -> 'blank'!
    const lowerNetPayPg = buildLayoutPage([
      { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
      { text: '2 Federal income tax withheld', x: 40, y: 180, size: 10 },
      { text: 'net pay', x: 40, y: 194, size: 10 },
      { text: '$1,250.00', x: 40, y: 208, size: 10 },
    ]);
    expect(extractFormBoxReads(lowerNetPayPg).boxReads.find((r) => r.box === '2')?.kind).toBe('blank');

    // 10. Codex P1-5: Split "2024" + ")" tokens on "For calendar year" row -> '2025' (NEVER 2024)!
    const splitRevClosePg = buildLayoutPage([
      { text: 'Form 1099-DIV (Rev. January', x: 40, y: 40, size: 10 },
      { text: 'For calendar year', x: 40, y: 54, size: 10 },
      { text: '2024 )', x: 140, y: 54, size: 10 },
      { text: '2025', x: 40, y: 68, size: 10 },
    ]);
    expect(resolveDocumentCalendarYear([splitRevClosePg])).toBe('2025');

    // Round-5 regressions (Opus P0 positive controls, Codex P0-3 compact +2pt gap, Codex P1-4 multi-row rev):
    // 11. Positive controls: left-side payer/employer/control text MUST NEVER blank real Box 1 / Box 2 amounts!
    const wellsInt = buildLayoutPage([
      { text: 'Form 1099-INT Interest Income 2025', x: 40, y: 40, size: 11 },
      { text: '1 Interest income', x: 300, y: 180, size: 9 },
      { text: 'Wells Fargo Bank', x: 40, y: 196, size: 10 },
      { text: '$912.40', x: 300, y: 196, size: 10 },
    ]);
    const wellsBox1 = extractFormBoxReads(wellsInt).boxReads.find((r) => r.box === '1');
    expect(wellsBox1?.kind, 'Wells Fargo Bank at left MUST NOT blank Box 1!').toBe('read');
    if (wellsBox1?.kind === 'read') expect(wellsBox1.value).toBe('$912.40');

    for (const leftText of ['Control number', 'Horizon Medical Group'] as const) {
      const w2Left = buildLayoutPage([
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
        { text: '2 Federal income tax withheld', x: 300, y: 180, size: 9 },
        { text: leftText, x: 40, y: 196, size: 10 },
        { text: '$22,000.00', x: 300, y: 196, size: 10 },
      ]);
      const b2 = extractFormBoxReads(w2Left).boxReads.find((r) => r.box === '2');
      expect(b2?.kind, `"${leftText}" at left MUST NOT blank Box 2!`).toBe('read');
      if (b2?.kind === 'read') expect(b2.value).toBe('$22,000.00');
    }

    // 12. Codex P0-3: Compact summary row ("Net pay" + "$1,250.00") just +2pt below Box 2 -> 'unresolved' (competingLabels)!
    const compactNetPay = buildLayoutPage([
      { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
      { text: '2 Federal income tax withheld', x: 300, y: 180, size: 10 },
      { text: 'Net pay', x: 40, y: 192, size: 10 },
      { text: '$1,250.00', x: 300, y: 192, size: 10 },
    ]);
    expect(extractFormBoxReads(compactNetPay).boxReads.find((r) => r.box === '2')?.kind).toBe('unresolved');

    // 13. Codex P1-4: Intermediate right-column "Copy B" / "For Recipient" rows before "2024 )" -> '2025'!
    const multiRowRevPg = buildLayoutPage([
      { text: 'Form 1099-DIV (Rev. January', x: 40, y: 40, size: 10 },
      { text: 'Copy B', x: 340, y: 50, size: 10 },
      { text: 'For Recipient', x: 340, y: 60, size: 10 },
      { text: 'For calendar year', x: 40, y: 70, size: 10 },
      { text: '2024 )', x: 140, y: 70, size: 10 },
      { text: '2025', x: 40, y: 84, size: 10 },
    ]);
    expect(resolveDocumentCalendarYear([multiRowRevPg])).toBe('2025');

    // Round-6 regressions (Opus P0 fund/employer names with Total/Balance, Codex P1-4 cross-column wrapped Rev):
    // 14. Fund and employer names containing "Total" / "Balance" MUST NEVER blank Box 1 / 1a / 2!
    for (const fundName of ['Vanguard Total Stock Market Index Fund', 'Fidelity Total Bond Fund'] as const) {
      const divFund = buildLayoutPage([
        { text: 'Form 1099-DIV Dividends and Distributions 2025', x: 40, y: 40, size: 11 },
        { text: '1a Total ordinary dividends', x: 300, y: 180, size: 9 },
        { text: fundName, x: 40, y: 196, size: 10 },
        { text: '$4,820.50', x: 300, y: 196, size: 10 },
      ]);
      const b1a = extractFormBoxReads(divFund).boxReads.find((r) => r.box === '1a');
      expect(b1a?.kind, `"${fundName}" MUST NOT blank Box 1a!`).toBe('read');
      if (b1a?.kind === 'read') expect(b1a.value).toBe('$4,820.50');
    }
    for (const empName of ['Total Wine & More LLC', 'New Balance Athletics Inc', 'Total Quality Logistics LLC'] as const) {
      const w2Emp = buildLayoutPage([
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
        { text: '1 Wages, tips, other comp.', x: 300, y: 180, size: 9 },
        { text: empName, x: 40, y: 196, size: 10 },
        { text: '$85,000.00', x: 300, y: 196, size: 10 },
      ]);
      const b1 = extractFormBoxReads(w2Emp).boxReads.find((r) => r.box === '1');
      expect(b1?.kind, `"${empName}" MUST NOT blank Box 1!`).toBe('read');
      if (b1?.kind === 'read') expect(b1.value).toBe('$85,000.00');
    }

    // 15. Codex P1-4 & Round-7/8 Codex P1-3 (tight 10.5pt gutter at x=140, including right-aligned "2025" at x=105):
    for (const [rightX, yearX] of [[240, 40], [140, 40], [140, 105]] as const) {
      const crossColRevPg = buildLayoutPage([
        { text: 'For calendar year', x: 40, y: 40, size: 10 },
        { text: '(Rev. January', x: rightX, y: 40, size: 10 },
        { text: '2025', x: yearX, y: 54, size: 10 },
        { text: '2024) Form 1099-DIV', x: rightX, y: 54, size: 10 },
      ]);
      expect(resolveDocumentCalendarYear([crossColRevPg]), `rightX=${rightX}, yearX=${yearX} leaked rev year!`).toBe('2025');
    }

    // Round-7, Round-8 & Round-9 regressions (Opus P0/P1-1 & Codex P0-2): Closed payroll summary captions under blank Box 2 -> 'unresolved' (competingLabels)!
    for (const payCaption of [
      'Net pay (YTD)',
      'Net pay this period',
      'Net pay for this period',
      'Net pay for the period',
      'Net pay YTD',
      'Net check',
      'Total net pay',
      'Total pay',
      'Total wages',
      'Gross wages',
      'YTD wages',
      'Gross income',
      'Total compensation',
      'Total tax',
      'Total federal tax',
      'Total federal income tax',
      'Total taxes withheld',
      'Total payroll taxes',
      'Total employee deductions',
      'Net direct deposit',
      'Total taxable wages',
      'Total Medicare tax',
      'Total medical deductions',
      'Total health insurance deductions',
      'Total deductions & taxes',
      'Total stock compensation',
      'Total company contributions',
      'Total wages & tips',
      'Total amount',
      'Net amount',
      'Current total',
      'Gross amount',
      'Total current',
      'Total gross',
      'Total net',
      'Net total',
      'Total federal',
      'Total state',
      'Net balance',
      'Total year',
      'Current gross',
      'Total prior',
      'Balance due',
      'Payroll deductions',
      'Employee deductions',
      'Pre-tax deductions',
      '401(k) contributions',
      'Employer contributions',
      'Earnings YTD',
      'Deductions YTD',
      'Deductions total',
      'Earnings total',
      'Tax withholdings',
      'Federal withholding',
      'Refund due',
      'Refund amount',
      'Statutory deductions',
      'Regular earnings',
      'Total Social Security',
      'Total health insurance',
      'Totals',
      'Net tax',
      'Take-home pay',
      'Take home',
      'Year-to-date',
      'Year to date',
      'Amount due',
      'Grand total',
      'Current net pay',
    ] as const) {
      const payPg = buildLayoutPage([
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
        { text: '2 Federal income tax withheld', x: 300, y: 180, size: 8 },
        { text: payCaption, x: 40, y: 204, size: 10 },
        { text: '$1,250.00', x: 300, y: 204, size: 10 },
      ]);
      const r = extractFormBoxReads(payPg).boxReads.find((b) => b.box === '2');
      expect(r?.kind, `"${payCaption}" leaked into blank Box 2!`).toBe('unresolved');
      if (r?.kind === 'unresolved') expect(r.why).toBe('competingLabels');
    }

    // Round-9 Codex P0-1: Adjacent Box 1 ($85,000.00) + Box 2 (- $500.00) MUST NOT steal Box 2's minus!
    const crossBoxW2 = buildLayoutPage([
      { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
      { text: '1 Wages', x: 140, y: 180, size: 10 },
      { text: '2 Federal income tax withheld', x: 300, y: 180, size: 10 },
      { text: '$85,000.00', x: 240, y: 204, size: 10 },
      { text: '-', x: 300, y: 204, size: 10 },
      { text: '$500.00', x: 320, y: 204, size: 10 },
    ]);
    const cbReads = extractFormBoxReads(crossBoxW2).boxReads;
    const cb1 = cbReads.find((b) => b.box === '1');
    const cb2 = cbReads.find((b) => b.box === '2');
    expect(cb1?.kind === 'read' ? cb1.cents : null).toBe(8500000);
    expect(cb2?.kind === 'read' ? cb2.cents : null).toBe(-50000);

    // Round-9 Codex P0-3 & Opus P2: Single-line "(Rev. January" MUST NOT span across column gap to "2025"!
    const colGapRevPg = buildLayoutPage([
      { text: 'For calendar year', x: 200, y: 40, size: 10 },
      { text: '(Rev. January', x: 40, y: 54, size: 10 },
      { text: '2025', x: 200, y: 54, size: 10 },
      { text: '2024) Form 1099-DIV', x: 40, y: 68, size: 10 },
    ]);
    expect(resolveDocumentCalendarYear([colGapRevPg])).toBe('2025');

    // Round-10 Seam B regressions (Opus P1-2, Opus P1-3, Codex P0-3):
    // 1. Matched parenthetical title years MUST resolve cleanly to '2025'!
    for (const title of [
      'Form W-2 Wage and Tax Statement (Tax Year 2025)',
      'Consolidated Form 1099-DIV (Tax Year 2025)',
      '(Form 1099-DIV 2025)',
    ] as const) {
      const parenTitlePg = buildLayoutPage([{ text: title, x: 40, y: 40, size: 10 }]);
      expect(resolveDocumentCalendarYear([parenTitlePg]), `"${title}" lost taxYear!`).toBe('2025');
    }
    // 2. Opus P1-3: "(Rev. January [30pt] 2024)" between "For calendar year" and "2025" -> '2025'!
    const wideClosedRevPg = buildLayoutPage([
      { text: 'For calendar year', x: 40, y: 40, size: 10 },
      { text: '(Rev. January', x: 40, y: 54, size: 10 },
      { text: '2024)', x: 135, y: 54, size: 10 },
      { text: '2025', x: 40, y: 68, size: 10 },
    ]);
    expect(resolveDocumentCalendarYear([wideClosedRevPg])).toBe('2025');
    // 3. Codex P0-3: Tight 20pt gutter between "(Rev. January" and "2025" with "2024)" below -> '2025'!
    const tightColGapRevPg = buildLayoutPage([
      { text: 'Form 1099-DIV', x: 40, y: 20, size: 10 },
      { text: 'For calendar year', x: 110, y: 40, size: 10 },
      { text: '(Rev. January', x: 40, y: 54, size: 10 },
      { text: '2025', x: 125, y: 54, size: 10 },
      { text: '2024)', x: 80, y: 68, size: 10 },
    ]);
    expect(resolveDocumentCalendarYear([tightColGapRevPg])).toBe('2025');

    // 4. Round-11..15 Codex P0-4/P0-7/P0-6 / Opus P2 #2: Comma/abbreviated/day & split "(Rev . Jan . 2024)" / "(Rev . 1 - 2024)" revision dates -> '2025'!
    for (const revLine of [
      '(Rev. January, 2024)',
      '(Rev. Jan., 2024)',
      '(Rev. January , 2024)',
      '(Rev. January 1, 2024)',
      '(Rev . January 2024)',
      '(Rev . January 1, 2024)',
      '(Rev . Jan . 2024)',
      '(Rev . Jan . 1, 2024)',
      '(Rev . 1 - 2024)',
    ] as const) {
      const commaRevPg = buildLayoutPage([
        { text: 'For calendar year', x: 40, y: 40, size: 10 },
        { text: revLine, x: 40, y: 54, size: 10 },
        { text: '2025', x: 40, y: 68, size: 10 },
      ]);
      expect(resolveDocumentCalendarYear([commaRevPg]), `"${revLine}" reversed calendar year!`).toBe('2025');
    }
    for (const splitRevTitle of ['Form 1099-INT (Rev . 1 - 2024)', 'Form 1099-INT (Rev . 1 \u2013 2024)', 'Form 1099-INT (Rev . April \u2013 2024)'] as const) {
      const splitNumTitlePg = buildLayoutPage([{ text: splitRevTitle, x: 40, y: 40, size: 10 }]);
      expect(resolveDocumentCalendarYear([splitNumTitlePg]), splitRevTitle).toBeUndefined();
    }
    const splitWrappedRevPg = buildLayoutPage([
      { text: 'For calendar year', x: 40, y: 40, size: 10 },
      { text: '(Rev . January', x: 180, y: 40, size: 10 },
      { text: '2025', x: 40, y: 54, size: 10 },
      { text: '2024) Form 1099-DIV', x: 180, y: 54, size: 10 },
    ]);
    expect(resolveDocumentCalendarYear([splitWrappedRevPg])).toBe('2025');

    // Round-13..15 Opus P1-1/P1-5 + Codex P0-1/P0-8: Payroll summary captions (incl. post-tax/after-tax/overtime/voluntary/other/additional/Roth/unemployment) -> 'unresolved'!
    for (const payCaption of [
      'Current wages',
      'Prior year wages',
      'Pretax deductions',
      'Post-tax deductions',
      'After-tax deductions',
      'Other deductions',
      'Total other deductions',
      'Total voluntary deductions',
      'Total overtime pay',
      'Total overtime earnings',
      'Gross pay less deductions',
      'Net pay after deductions',
      'Net pay after taxes',
      'Roth 401(k) contributions',
      'Additional Medicare tax withheld',
      'Total federal unemployment tax',
      'Total taxes paid',
      'Medical deductions',
      'Dental deductions',
      'Vision deductions',
      'Insurance deductions',
      'Total group insurance deductions',
      'Year-to-date group insurance deductions',
      'New York state income tax',
      'Net pay deposited to checking',
      'Total union dues deductions',
      'Total long-term disability deductions',
      'Year-to-date bonus',
      'Taxes withheld',
      'Payroll taxes',
      'Payroll tax',
      'Federal tax',
      'Federal income tax',
      'State tax',
      'Medicare tax',
    ] as const) {
      const payPg = buildLayoutPage([
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
        { text: '2 Federal income tax withheld', x: 300, y: 180, size: 8 },
        { text: payCaption, x: 40, y: 204, size: 10 },
        { text: '$1,250.00', x: 300, y: 204, size: 10 },
      ]);
      const r = extractFormBoxReads(payPg).boxReads.find((b) => b.box === '2');
      expect(r?.kind, `"${payCaption}" leaked into blank Box 2!`).toBe('unresolved');
      if (r?.kind === 'unresolved') expect(r.why).toBe('competingLabels');
    }

    // Round-14/15 Codex P0-5, P1-2, P1-3, P1-4, P0-3: Audit vs prepare parity on 8pt & 14pt/8pt dash-prose, inline "$( 500.00 )", "$ (500.00 )", and OCR "S1,250.00"!
    const parityBox1Pg = buildLayoutPage([
      { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
      { text: '1 Wages', x: 40, y: 180, size: 8 },
      { text: '$85,000.00', x: 40, y: 200, size: 8 },
      { text: '-', x: 95, y: 200, size: 8 },
      { text: 'Regular', x: 122, y: 200, size: 8 },
    ]);
    const pb1 = extractFormBoxReads(parityBox1Pg).boxReads.find((b) => b.box === '1');
    expect(pb1?.kind === 'read' ? pb1.cents : null).toBe(-8500000);

    const inlineDollarParenPg = buildLayoutPage([
      { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
      { text: '1 Wages $( 500.00 )', x: 40, y: 180, size: 10 },
    ]);
    const idp1 = extractFormBoxReads(inlineDollarParenPg).boxReads.find((b) => b.box === '1');
    expect(idp1?.kind === 'read' ? idp1.cents : null).toBe(-50000);

    // Partial-paren inline token "1 Wages (500.00 )" MUST NOT be consumed as caption text!
    const partialParenPg = buildLayoutPage([
      { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
      { text: '1 Wages (500.00 )', x: 40, y: 180, size: 10 },
    ]);
    const pp1 = extractFormBoxReads(partialParenPg).boxReads.find((b) => b.box === '1');
    expect(pp1?.kind === 'read' ? pp1.cents : null).toBe(-50000);

    // Removing intervening manifest labels MUST NOT create artificial sign adjacency ("$500.00 - 1 Wages $1,250.00" -> Box 1 stays +125000)!
    const noArtAdjPg = buildLayoutPage([
      { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
      { text: '$500.00', x: 40, y: 200, size: 8 },
      { text: '-', x: 82, y: 200, size: 8 },
      { text: '1 Wages', x: 87, y: 200, size: 8 },
      { text: '$1,250.00', x: 118, y: 200, size: 8 },
    ]);
    const naa1 = extractFormBoxReads(noArtAdjPg).boxReads.find((b) => b.box === '1');
    expect(naa1?.kind === 'read' ? naa1.cents : null).toBe(125000);

    // Mixed-provenance OCR label parity: OCR provenance ONLY on removed "Wages" label MUST STILL parse S1,250.00 as Box 2 (-125000) and keep Box 1 (+8500000)!
    const ocrParityPg = buildLayoutPage([
      { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
      { text: '1 Wages', x: 40, y: 180, size: 10 },
      { text: '2 Federal income tax withheld', x: 102, y: 180, size: 10 },
      { text: '$85,000.00', x: 40, y: 204, size: 10 },
      { text: '-', x: 102, y: 204, size: 10 },
      { text: 'S1,250.00', x: 114, y: 204, size: 10 },
    ]);
    const ocrLabelOnlyPg = {
      ...ocrParityPg,
      tokens: ocrParityPg.tokens.map((t) => (t.text === 'Wages' ? { ...t, source: 'ocr' as const } : t)),
    };
    const ocrReads = extractFormBoxReads(ocrLabelOnlyPg).boxReads;
    expect(ocrReads.find((b) => b.box === '1')?.kind === 'read' ? (ocrReads.find((b) => b.box === '1') as { cents: number }).cents : null).toBe(8500000);
    expect(ocrReads.find((b) => b.box === '2')?.kind === 'read' ? (ocrReads.find((b) => b.box === '2') as { cents: number }).cents : null).toBe(-125000);

    // Page-level ocrUsed survives even when ALL surviving tokens are native (every OCR token was redacted)!
    const pageLevelOcrPg = { ...ocrParityPg, ocrUsed: true };
    const plOcrReads = extractFormBoxReads(pageLevelOcrPg).boxReads;
    expect(plOcrReads.find((b) => b.box === '1')?.kind === 'read' ? (plOcrReads.find((b) => b.box === '1') as { cents: number }).cents : null).toBe(8500000);
    expect(plOcrReads.find((b) => b.box === '2')?.kind === 'read' ? (plOcrReads.find((b) => b.box === '2') as { cents: number }).cents : null).toBe(-125000);

    // Positive controls: portfolio/REIT/employer/admin/medical/index org & fund names MUST NEVER blank real Box 1a / Box 2 amounts!
    for (const orgName of [
      'Home State',
      'Acme Medical Center',
      'Total Medical Supply',
      'Net Medical Xpress',
      'Prior Medical Center',
      'Current Income Fund Class A',
      'Vanguard Total Income Portfolio',
      'Vanguard Total Stock Market Index',
      'T Rowe Price Tax-Free Income',
      'PIMCO Total Return Income Portfolio',
      'Net Lease Income REIT',
      'Total Benefits Administrators',
      'Gross Payroll Processing',
    ] as const) {
      const orgPg = buildLayoutPage([
        { text: 'Form 1099-DIV Dividends and Distributions 2025', x: 40, y: 40, size: 11 },
        { text: '1a Total ordinary dividends', x: 300, y: 180, size: 8 },
        { text: orgName, x: 40, y: 204, size: 10 },
        { text: '$4,820.50', x: 300, y: 204, size: 10 },
      ]);
      const orgBox1a = extractFormBoxReads(orgPg).boxReads.find((b) => b.box === '1a');
      expect(orgBox1a?.kind, `"${orgName}" MUST NOT blank Box 1a!`).toBe('read');
      if (orgBox1a?.kind === 'read') expect(orgBox1a.value).toBe('$4,820.50');
    }
  });
});
