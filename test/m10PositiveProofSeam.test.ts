import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { createNodeAdapters } from '../src/cli/index.ts';
import type { SurvivingToken } from '../src/core/document.ts';
import { resolveDocumentCalendarYear } from '../src/core/formManifests.ts';
import type { AuditedLayoutPage, AuditedLine } from '../src/core/layout.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import { extractFormBoxReads, prepareAuditedDocument } from '../src/core/prepare.ts';

interface PdfItem {
  readonly text: string;
  readonly x?: number;
  readonly y?: number;
  readonly size?: number;
}

interface PdfRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

async function buildPdf(items: readonly PdfItem[], rects: readonly PdfRect[] = []): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const it of items) {
    page.drawText(it.text, {
      x: it.x ?? 40,
      y: 792 - (it.y ?? 200),
      size: it.size ?? 10,
      font,
      color: rgb(0, 0, 0),
    });
  }
  for (const rc of rects) {
    page.drawRectangle({ x: rc.x, y: rc.y, width: rc.w, height: rc.h, color: rgb(0, 0, 0) });
  }
  return new Uint8Array(await doc.save());
}

function makeLayoutPage(items: readonly { readonly text: string; readonly x: number; readonly y: number; readonly size?: number }[]): AuditedLayoutPage {
  const tokens: SurvivingToken[] = [];
  let nextId = 1;
  for (const item of items) {
    const sz = item.size ?? 10;
    let curX = item.x;
    for (const w of item.text.split(/\s+/).filter(Boolean)) {
      const width = Math.max(4, w.length * sz * 0.55);
      tokens.push({ id: nextId++, text: w, rect: { x: curX, y: item.y, w: width, h: sz }, source: 'text' });
      curX += width + sz * 0.35;
    }
  }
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
  return { pageIndex: 0, width: 612, height: 792, tokens, lines, tables: [], ocrUsed: false };
}

const S_BASE: readonly PdfItem[] = [{ text: 'SSN: 900-00-1234', x: 40, y: 80 }];
const W2_BASE: readonly PdfItem[] = [
  { text: 'Form W-2', x: 40, y: 42, size: 12 },
  { text: "Employee's social security number: 900-00-1234", x: 40, y: 80 },
  { text: "Employee's name: JORDAN RIVERA", x: 40, y: 110 },
  { text: '742 EVERGREEN TERRACE', x: 40, y: 126 },
  { text: 'AUSTIN, TX 78701', x: 40, y: 142 },
];
const MORTGAGE_BASE: readonly PdfItem[] = [
  { text: 'Form 1098 Mortgage Interest Statement 2025', x: 40, y: 42, size: 12 },
  { text: "LENDER'S name", x: 40, y: 80, size: 8 },
  { text: 'First Horizon Mortgage Corp', x: 40, y: 96, size: 10 },
  { text: "LENDER'S TIN", x: 300, y: 80, size: 8 },
  { text: '04-3523567', x: 300, y: 96, size: 10 },
  { text: "BORROWER'S name", x: 40, y: 136, size: 8 },
  { text: 'MARIA ELENA VASQUEZ', x: 40, y: 152, size: 11 },
  { text: '418 CEDAR CREEK ROAD', x: 40, y: 168, size: 10 },
  { text: 'AUSTIN, TX 78701', x: 40, y: 184, size: 10 },
  { text: "BORROWER'S TIN", x: 300, y: 136, size: 8 },
  { text: '666-12-3456', x: 300, y: 152, size: 11 },
  { text: '1 Mortgage interest received', x: 40, y: 224, size: 8 },
  { text: '$18,450.00', x: 40, y: 240, size: 10 },
  { text: '8 Address of property securing mortgage', x: 40, y: 278, size: 8 },
];

describe('M10 v0.4.1 positive-proof seam redesign (Opus R2 + Astra R2)', () => {
  it('Seam 1: positive-proof ID/EIN, wide/offset/short IDs, stacked/column/lowercase names, accented surnames, property streets, US$/split cents/preprinted $, and blank ID guard', async () => {
    const node = await createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'paddle', variant: 'tiny' });
    try {
      const run = async (items: readonly PdfItem[], rects: readonly PdfRect[] = []) =>
        redactPdf(await buildPdf(items, rects), node.adapters, { verifyOutputPixels: true });

      // Opus P0-3: ALL non-employer IDs & non-employer EINs never survive visible
      for (const [label, secret] of [
        ['ID 8421.9034', '8421.9034'],
        ['ID No. 8421.9034', '8421.9034'],
        ['ID number 482193.01', '482193.01'],
        ['Patient ID 8421.9034', '8421.9034'],
        ['Emp. No. 482193.01', '482193.01'],
        ['Payroll number 482193.01', '482193.01'],
        ['Personnel No. 48,213', '48,213'],
        ['Subscriber No. 48,213', '48,213'],
        ['Beneficiary ID 1234.56', '1234.56'],
        ["Partner's EIN: 12-3456789", '12-3456789'],
        ["Shareholder's EIN: 12-3456789", '12-3456789'],
        ['Contractor EIN: 12-3456789', '12-3456789'],
        ['Patient EIN: 12-3456789', '12-3456789'],
      ] as const) {
        const res = await run([...S_BASE, { text: label, x: 40, y: 200 }]);
        if (res.verdict === 'verified') expect(res.auditedText, label).not.toContain(secret);
      }

      // Astra P0-01 & Opus P0-4: column-separated, lowercase, and stacked role names
      for (const items of [
        [...S_BASE, { text: "Employee's name", x: 40, y: 200 }, { text: 'Grant Page', x: 160, y: 200 }],
        [...S_BASE, { text: "Employee's name grant page", x: 40, y: 200 }],
        [...S_BASE, { text: 'BORROWER', x: 40, y: 200 }, { text: 'Grant Page', x: 40, y: 214 }],
        [...S_BASE, { text: 'Participant', x: 40, y: 200 }, { text: 'Grant Page', x: 40, y: 214 }],
      ]) {
        const res = await run(items);
        if (res.verdict === 'verified') expect(res.auditedText.toLowerCase()).not.toContain('grant');
      }

      // Opus P0-5: NFD diacritic-normalized burned surname match
      const accented = await run([
        ...S_BASE,
        { text: 'Employee name: MARIA GARC\u00cdA-L\u00d3PEZ', x: 40, y: 110 },
        { text: 'Copy for garcia', x: 40, y: 220 },
      ]);
      if (accented.verdict === 'verified') expect(accented.auditedText.toLowerCase()).not.toContain('garcia');

      // Astra P0-02, P0-03, P0-04: wide-column decimal ID, colon-offset ID, short ID + Other
      const wideId = await run([...S_BASE, { text: 'Employee number', x: 40, y: 200 }, { text: '482193.01', x: 210, y: 200 }]);
      if (wideId.verdict === 'verified') expect(wideId.auditedText).not.toContain('482193.01');
      const offsetId = await run([...S_BASE, { text: 'Participant ID:', x: 40, y: 200 }, { text: '8421.9034', x: 130, y: 215 }]);
      expect(offsetId.verdict).not.toBe('verified');
      for (const items of [
        [...S_BASE, { text: 'Participant ID: 42 Other', x: 40, y: 200 }],
        [...S_BASE, { text: 'Participant ID', x: 40, y: 200 }, { text: '42 Other', x: 40, y: 215 }],
      ]) {
        const shortId = await run(items);
        expect(shortId.verdict).not.toBe('verified');
      }

      // Astra P0-05: 1098 Box 8 bare property street beside & inline
      for (const items of [
        [...MORTGAGE_BASE, { text: 'Lombard Street', x: 240, y: 278 }],
        [...MORTGAGE_BASE.slice(0, -1), { text: '8 Address of property securing mortgage Lombard Street', x: 40, y: 278, size: 8 }],
      ]) {
        const st = await run(items);
        if (st.verdict === 'verified') expect(st.auditedText).not.toContain('Lombard');
      }

      // Opus P1-3 & Astra P1-01..03: US$, split cents, preprinted standalone $ (filled & blank)
      for (const [text, expectedCents] of [
        ['US$1,250.00', 125000],
        ['US$ 1,250.00', 125000],
        ['- US$ 1,250.00', -125000],
        ['$1,250.5 9 Other', 125059],
      ] as const) {
        const res = await run([...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text, x: 40, y: 200 }]);
        expect(res.verdict, text).toBe('verified');
        if (res.verdict === 'verified') {
          const p = await prepareAuditedDocument(res.audited, text);
          const b1 = p.boxReads.find((b) => b.box === '1');
          expect(b1?.kind === 'read' ? b1.cents : null, text).toBe(expectedCents);
        }
      }
      const preFilled = await run([...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '$', x: 40, y: 200 }, { text: '1,250.00', x: 140, y: 200 }]);
      expect(preFilled.verdict).toBe('verified');
      const preBlank = await run([...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '$', x: 40, y: 200 }]);
      expect(preBlank.verdict).toBe('verified');

      // Opus P1-4 & Astra P1-04: blank ID label beside a box-captioned tax value
      const ctrlBlank = await run([
        ...W2_BASE,
        { text: '1 Wages', x: 170, y: 180 },
        { text: 'd Control number', x: 40, y: 200 },
        { text: '80,000.00', x: 170, y: 200 },
      ]);
      expect(ctrlBlank.verdict).toBe('verified');
      const empIdBlank = await run(
        [
          ...W2_BASE,
          { text: '2 Federal income tax withheld', x: 170, y: 180 },
          { text: 'Employee ID:', x: 40, y: 205 },
          { text: '1,250.00', x: 170, y: 205 },
        ],
        [{ x: 140, y: 565, w: 1, h: 62 }],
      );
      expect(empIdBlank.verdict).toBe('verified');
      if (empIdBlank.verdict === 'verified') {
        const p = await prepareAuditedDocument(empIdBlank.audited, 'empIdBlank');
        const b2 = p.boxReads.find((b) => b.box === '2');
        expect(b2?.kind === 'read' ? b2.cents : null).toBe(125000);
      }
    } finally {
      await node.dispose();
    }
  }, 180_000);

  it('Seam 2 & Seam 4: content-gutter panels, stacked mixed forms, phrase-span reference stripping, unclamped sign ink & trailing accounting markers', async () => {
    const node = await createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'paddle', variant: 'tiny' });
    try {
      const run = async (items: readonly PdfItem[], rects: readonly PdfRect[] = []) =>
        redactPdf(await buildPdf(items, rects), node.adapters, { verifyOutputPixels: true });

      // Opus P0-6 & Astra P0-11: reference phrase in same segment as real title MUST keep form floor active
      for (const items of [
        [{ text: 'Form 1099-DIV 2025 Attach Copy B to your tax return', x: 30, y: 42 }, { text: 'SSN: 900-00-1234', x: 30, y: 80 }, { text: 'Hope Banks', x: 30, y: 110 }],
        [{ text: 'Form 1099-DIV 2025', x: 30, y: 42, size: 12 }, { text: 'Attach Copy B to your tax return', x: 160, y: 42, size: 9 }, { text: 'SSN: 900-00-1234', x: 30, y: 80 }, { text: 'Hope Banks', x: 30, y: 110 }],
        [{ text: 'Form W-2 (see instructions for Form 1040)', x: 40, y: 42 }, { text: 'SSN: 900-00-1234', x: 40, y: 80 }, { text: 'Hope Banks', x: 40, y: 110 }],
      ]) {
        const res = await run(items);
        expect(res.verdict).not.toBe('verified');
        expect(res.report.formTypesDetected.length).toBeGreaterThanOrEqual(1);
      }

      // Opus P1-5: common Form 1040 references never mint phantom 1040
      for (const ref of [
        'Attach to Form 1040',
        'Enter this amount on Form 1040, line 1a',
        'Also report this on Form 1040',
        'File this copy with your Form 1040',
      ]) {
        const res = await run([...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '$80,000.00', x: 40, y: 200 }, { text: ref, x: 40, y: 300 }]);
        expect(res.verdict, ref).toBe('verified');
        expect(res.report.formTypesDetected, ref).toEqual(['W-2']);
      }

      // Opus P0-7 & Astra P0-09: side-by-side centered titles never cross-attribute boxes
      const divInt = await run([
        { text: 'Form 1099-DIV 2025', x: 160, y: 42, size: 10 },
        { text: "RECIPIENT'S TIN: 900-00-1234", x: 30, y: 80, size: 8 },
        { text: "RECIPIENT'S name: JORDAN RIVERA", x: 30, y: 96, size: 8 },
        { text: '742 EVERGREEN TERRACE', x: 30, y: 108, size: 8 },
        { text: 'AUSTIN, TX 78701', x: 30, y: 120, size: 8 },
        { text: '1a Total ordinary dividends', x: 30, y: 160, size: 8 },
        { text: '$2,222.22', x: 30, y: 174, size: 8 },
        { text: 'Form 1099-INT 2025', x: 460, y: 42, size: 10 },
        { text: "RECIPIENT'S TIN: 900-00-5678", x: 320, y: 80, size: 8 },
        { text: "RECIPIENT'S name: DAVID GREEN", x: 320, y: 96, size: 8 },
        { text: '842 EVERGREEN TERRACE', x: 320, y: 108, size: 8 },
        { text: 'AUSTIN, TX 78701', x: 320, y: 120, size: 8 },
        { text: '1 Interest income', x: 320, y: 160, size: 8 },
        { text: '$2,400.00', x: 320, y: 174, size: 8 },
        { text: '4 Federal income tax withheld', x: 320, y: 210, size: 8 },
        { text: '$12.50', x: 320, y: 224, size: 8 },
      ]);
      expect(divInt.verdict).toBe('verified');
      if (divInt.verdict === 'verified') {
        const p = await prepareAuditedDocument(divInt.audited, 'divInt');
        expect(p.boxReads.find((b) => b.formType === '1099-DIV' && b.box === '4')?.kind).toBe('unresolved');
        const intB4 = p.boxReads.find((b) => b.formType === '1099-INT' && b.box === '4');
        expect(intB4?.kind === 'read' ? intB4.cents : null).toBe(1250);
      }

      // Astra P0-10: stacked mixed forms (1099-MISC mid-titled at y=110 + 1099-INT at y=420)
      const mixed110 = await run(
        [
          { text: 'SSN: 900-00-1234', x: 40, y: 58 },
          { text: "Recipient's name: JORDAN RIVERA", x: 40, y: 77 },
          { text: 'Form 1099-MISC', x: 40, y: 110, size: 12 },
          { text: '4 Federal income tax withheld', x: 40, y: 200 },
          { text: '$1,250.00', x: 40, y: 220 },
          { text: 'Form 1099-INT 2025', x: 40, y: 420, size: 12 },
          { text: 'SSN: 900-00-5678', x: 40, y: 450 },
          { text: "Recipient's name: DAVID GREEN", x: 40, y: 475 },
          { text: '842 EVERGREEN TERRACE', x: 40, y: 491 },
          { text: '1 Interest income', x: 40, y: 560 },
          { text: '$80,000.00', x: 40, y: 576 },
        ],
        [{ x: 20, y: 440, w: 570, h: 1 }],
      );
      expect(mixed110.verdict).toBe('verified');
      if (mixed110.verdict === 'verified') {
        const p = await prepareAuditedDocument(mixed110.audited, 'mixed110');
        expect(p.boxReads.find((b) => b.formType === '1099-INT' && b.box === '4')?.kind).toBe('unresolved');
      }

      // Opus P0-1 & Astra P0-06: drawn minus at pitch 10/11pt AND wide left raster minus at x=40 beside $1,250.00 at x=115
      for (const pitch of [10, 11]) {
        const leftDrawn = await run([...W2_BASE, { text: '1 Wages', x: 40, y: 200 - pitch }, { text: '$1,250.00', x: 85, y: 200 }], [{ x: 72, y: 595, w: 5, h: 1.2 }]);
        expect(leftDrawn.verdict, `left pitch ${pitch}`).toBe('review');
        const trailDrawn = await run([...W2_BASE, { text: '1 Wages, tips, other compensation', x: 40, y: 200 - pitch }, { text: '$1,250.00', x: 40, y: 200 }], [{ x: 91, y: 595, w: 5, h: 1.2 }]);
        expect(trailDrawn.verdict, `trail pitch ${pitch}`).toBe('review');
      }
      const wideRaster = await run([...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '$1,250.00', x: 115, y: 200 }], [{ x: 40, y: 595, w: 5, h: 1.2 }]);
      expect(wideRaster.verdict).toBe('review');

      // Opus P0-2 & Astra P0-07: trailing accounting markers & wide trailing -
      for (const items of [
        [...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '1,250.00 cr', x: 40, y: 200 }],
        [...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '$1,250.00 Cr', x: 40, y: 200 }],
        [...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '1,250.00 (CR)', x: 40, y: 200 }],
        [...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '$1,250.00 CR.', x: 40, y: 200 }],
        [...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '$1,250.00 credit', x: 40, y: 200 }],
        [...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '$1,250.00 ( loss )', x: 40, y: 200 }],
        [...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '1,250.00', x: 40, y: 200 }, { text: 'CR', x: 109, y: 200 }],
        [...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '$1,250.00', x: 40, y: 200 }, { text: '(loss)', x: 110, y: 200 }],
        [...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '$1,250.00', x: 40, y: 200 }, { text: '-', x: 134, y: 200 }],
      ]) {
        const res = await run(items);
        expect(res.verdict).toBe('review');
      }
    } finally {
      await node.dispose();
    }
  }, 180_000);

  it('Seam 3: structural table-row ownership, geometric value-column headers, (USD 1,250.00), and positive CalendarYear grammar', () => {
    // Opus P0-8: unlisted payroll summary rows never fill blank Box 2
    for (const cap of ['Union dues', 'Garnishment', 'Parking', 'Charitable giving', 'Child support', 'Loan repayment', 'Meals', 'Advance', 'Reimbursed expenses', 'Commuter']) {
      const pg = makeLayoutPage([
        { text: 'Form W-2 2025', x: 40, y: 42 },
        { text: '2 Federal income tax withheld', x: 300, y: 180 },
        { text: cap, x: 40, y: 205 },
        { text: '$4,200.00', x: 300, y: 205 },
      ]);
      const b2 = extractFormBoxReads(pg).boxReads.find((r) => r.box === '2');
      expect(b2?.kind, cap).toBe('unresolved');
      if (b2?.kind === 'unresolved') expect(b2.why).toBe('competingLabels');
    }

    // Astra P0-08: payroll row with intermediate `-` column never fills blank Box 2
    for (const cap of ['Net pay', 'Direct deposit', '401(k)', 'Social security wages']) {
      const pg = makeLayoutPage([
        { text: 'Form W-2 2025', x: 40, y: 42 },
        { text: '2 Federal income tax withheld', x: 300, y: 180 },
        { text: cap, x: 40, y: 205 },
        { text: '-', x: 180, y: 205 },
        { text: '$4,200.00', x: 300, y: 205 },
      ]);
      const b2 = extractFormBoxReads(pg).boxReads.find((r) => r.box === '2');
      expect(b2?.kind, `${cap} with dash`).toBe('unresolved');
      if (b2?.kind === 'unresolved') expect(b2.why).toBe('competingLabels');
    }

    // Opus P1-1: unlisted value-column headers never blank stacked manifest boxes
    for (const hdr of ['Amounts', 'Current year', '2025 Amount', 'Reported to IRS', 'Amount reported', 'Total reported', 'Your amount', 'Value ($)', 'Dollar amount', 'US Dollars']) {
      const pg = makeLayoutPage([
        { text: 'Form 1099-DIV 2025', x: 40, y: 42 },
        { text: hdr, x: 350, y: 164 },
        { text: '1a Total ordinary dividends', x: 40, y: 180 },
        { text: '$2,222.22', x: 350, y: 180 },
        { text: '1b Qualified dividends', x: 40, y: 198 },
        { text: '$1,111.11', x: 350, y: 198 },
      ]);
      const reads = extractFormBoxReads(pg).boxReads;
      const b1a = reads.find((r) => r.box === '1a');
      const b1b = reads.find((r) => r.box === '1b');
      expect(b1a?.kind === 'read' ? b1a.cents : null, hdr).toBe(222222);
      expect(b1b?.kind === 'read' ? b1b.cents : null, hdr).toBe(111111);
    }

    // Opus P1-2: (USD 1,250.00) reads as -125000 cents
    const usdParen = makeLayoutPage([
      { text: 'Form 1099-INT 2025', x: 40, y: 42 },
      { text: '1 Interest income', x: 40, y: 180 },
      { text: '(USD 1,250.00)', x: 40, y: 200 },
    ]);
    const ub1 = extractFormBoxReads(usdParen).boxReads.find((r) => r.box === '1');
    expect(ub1?.kind === 'read' ? ub1.cents : null).toBe(-125000);

    // Opus P0-9 & Astra P0-12..14: positive CalendarYear grammar rejects street numbers, Suite, Dept ... 2034, USD ... 2024, and See Form references
    expect(resolveDocumentCalendarYear([makeLayoutPage([{ text: '2019 MARKET STREET', x: 40, y: 42 }, { text: 'Form 1099-INT', x: 340, y: 42 }])])).toBeUndefined();
    expect(resolveDocumentCalendarYear([makeLayoutPage([{ text: '2019 MARKET STREET', x: 40, y: 42 }, { text: 'Form 1099-INT', x: 340, y: 42 }, { text: 'For calendar year 2025', x: 340, y: 60 }])])).toBe('2025');
    expect(resolveDocumentCalendarYear([makeLayoutPage([{ text: 'Form 1099-INT', x: 40, y: 42 }, { text: 'For calendar year', x: 40, y: 60 }, { text: '2019 MARKET STREET', x: 40, y: 76 }])])).toBeUndefined();
    expect(resolveDocumentCalendarYear([makeLayoutPage([{ text: 'Form W-2 Suite 2034', x: 40, y: 42 }])])).toBeUndefined();
    expect(resolveDocumentCalendarYear([makeLayoutPage([{ text: 'Form W-2', x: 40, y: 42 }, { text: 'Dept', x: 340, y: 42 }, { text: '2034', x: 451, y: 42 }])])).toBeUndefined();
    expect(resolveDocumentCalendarYear([makeLayoutPage([{ text: 'Form W-2', x: 40, y: 42 }, { text: '1 Wages', x: 210, y: 42 }, { text: 'USD', x: 300, y: 42 }, { text: '2024', x: 400, y: 42 }])])).toBeUndefined();
    expect(resolveDocumentCalendarYear([makeLayoutPage([{ text: 'Form W-2', x: 40, y: 42 }, { text: 'See Form W-2 (2024) for prior year details', x: 40, y: 300 }])])).toBeUndefined();

    // Round-1 regressions: intervening Dept in calendar year, explanatory prose years, bare distant year, and valid titles
    expect(resolveDocumentCalendarYear([makeLayoutPage([{ text: 'Form W-2', x: 40, y: 42 }, { text: 'For calendar year', x: 140, y: 42 }, { text: 'Dept', x: 235, y: 42 }, { text: '2034', x: 283, y: 42 }])])).toBeUndefined();
    for (const prose of ['Excess contributions for tax year 2024', 'Refund received for tax year: 2024', 'Estimated tax for tax year 2026', 'Prior year Form W-2 2024']) {
      expect(resolveDocumentCalendarYear([makeLayoutPage([{ text: 'Form W-2', x: 40, y: 42 }, { text: prose, x: 40, y: 300 }])]), prose).toBeUndefined();
    }
    expect(resolveDocumentCalendarYear([makeLayoutPage([{ text: 'Form W-2', x: 40, y: 42 }, { text: '2034', x: 150, y: 42 }])])).toBeUndefined();
    for (const title of ['Form W-2 | 2025', '2025 Wage and Tax Statement', 'Form W-2 for the year 2025']) {
      expect(resolveDocumentCalendarYear([makeLayoutPage([{ text: title, x: 40, y: 42 }])]), title).toBe('2025');
    }

    // Round-1 Seam 3: single-field headers never hijack blank manifest boxes; comparative prior-year columns excluded
    for (const hdr of ['Account value', 'Market value', 'State tax withheld', 'YTD deductions']) {
      const pg = makeLayoutPage([
        { text: 'Form 1099-DIV 2025', x: 40, y: 42 },
        { text: hdr, x: 350, y: 164 },
        { text: '$9,999.99', x: 350, y: 180 },
        { text: '1a Total ordinary dividends', x: 40, y: 180 },
        { text: '1b Qualified dividends', x: 40, y: 198 },
      ]);
      expect(extractFormBoxReads(pg).boxReads.find((r) => r.box === '1a')?.kind, hdr).toBe('blank');
    }
    const compPg = makeLayoutPage([
      { text: 'Form 1099-DIV 2025', x: 40, y: 42 },
      { text: '2025', x: 240, y: 164 },
      { text: '2024', x: 360, y: 164 },
      { text: '1a Total ordinary dividends', x: 40, y: 180 },
      { text: '$1,250.00', x: 360, y: 180 },
    ]);
    expect(extractFormBoxReads(compPg).boxReads.find((r) => r.box === '1a')?.kind).toBe('blank');

    // Round-1 Seam 3: sentence-case deduction rows (Savings bank, Union dues & fees co, Home state, Tax free commuter) never fill blank Box 2
    for (const rowCap of ['Savings bank', 'Union dues & fees co', 'Home state', 'Tax free commuter', 'Child care center', 'Uniform supply']) {
      const pg = makeLayoutPage([
        { text: 'Form W-2 2025', x: 40, y: 42 },
        { text: '2 Federal income tax withheld', x: 300, y: 180 },
        { text: rowCap, x: 40, y: 205 },
        { text: '$4,200.00', x: 300, y: 205 },
      ]);
      const b2 = extractFormBoxReads(pg).boxReads.find((r) => r.box === '2');
      expect(b2?.kind, rowCap).toBe('unresolved');
    }
  });

  it('Round-1 hardening: positive-proof bare numbers, Latin folding, hollow checkbox exclusion, and rule-scoped signs', async () => {
    const { extractPageAmountReads } = await import('../src/core/displayedAmount.ts');
    const { classifyPageTokens } = await import('../src/core/tokenClass.ts');
    const { scanOutputPageIndependently } = await import('../src/core/witnessChecks.ts');
    const { splitBurnedNameParts } = await import('../src/core/ledger.ts');

    // Non-decomposing Latin folding (Opus P0-13)
    expect(splitBurnedNameParts('LARS SØRENSEN')).toContain('sorensen');
    expect(splitBurnedNameParts('HANS STRAUß')).toContain('strauss');
    expect(splitBurnedNameParts('LENE KJÆR')).toContain('kjaer');

    // Positive-proof bare numbers without financial context fail closed (Opus a1)
    for (const [a, b] of [['Policy', '48,213'], ['Employee:', '482193.01'], ['Member', '8421.9034'], ['License', '48,213']] as const) {
      const pg = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: a, x: 40, y: 100, w: 42, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: b, x: 88, y: 100, w: 42, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        ],
      };
      expect(classifyPageTokens(pg, { redactEin: false })[1]?.tokenClass, `${a} ${b}`).toBe('ambiguous');
      expect(scanOutputPageIndependently(pg, { redactEin: false }).ambiguousCount, `${a} ${b} witness`).toBeGreaterThanOrEqual(1);
    }

    // Leading/trailing accounting cues & cell-rule isolation (Opus d1 & Astra P0-02..04)
    for (const cue of [['CR', '$1,250.00'], ['(loss)', '$1,250.00'], ['$1,250.00', '(-)'], ['$1,250.00', '(net', 'loss)'], ['$1,250.00', '[CR]']] as const) {
      const pg = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
        tokens: cue.map((str, i) => ({ str, x: 40 + i * 52, y: 100, w: 44, h: 10, fontSize: 10, page: 0, tokenIndex: i })),
      };
      expect(extractPageAmountReads(pg)[0]?.kind, cue.join(' ')).toBe('unresolvedSign');
    }
    const walledCredit = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      ruleSegments: [{ orientation: 'v' as const, pos: 130, start: 80, end: 140 }],
      tokens: [
        { str: '$1,250.00', x: 40, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: 'CR', x: 145, y: 100, w: 16, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
      ],
    };
    const wc = extractPageAmountReads(walledCredit)[0];
    expect(wc?.kind === 'amount' ? wc.amount.cents : null).toBe(125000);
  });
});
