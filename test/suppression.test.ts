import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { redactPdfBufferNode } from '../src/cli/index.ts';
import { detectProtectedSpans, enforceZeroCorruption } from '../src/core/protect.ts';
import type { PageData, PageToken, RedactionSpan } from '../src/core/types.ts';
import { burnForTestInspection } from './helpers/burnInspect.ts';

async function createP05W2Pdf(employeeName: string, streetLine: string, cityStateZip = 'SAN FRANCISCO, CA 94105'): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  const draw = (text: string, x: number, yFromTop: number, size = 10, isBold = false): void => {
    page.drawText(text, { x, y: 792 - yFromTop, size, font: isBold ? bold : font, color: rgb(0, 0, 0) });
  };

  draw('Form W-2 Wage and Tax Statement 2025', 40, 42, 13, true);
  draw("a Employee's social security number", 40, 80, 8);
  draw('000-00-1234', 40, 96, 11, true);
  draw('1 Wages, tips, other comp.', 280, 80, 8);
  draw('$148,500.00', 280, 96, 11, true);

  draw('b Employer identification number (EIN)', 40, 130, 8);
  draw('12-3456789', 40, 146, 11);

  const employerName = employeeName === 'EDWARD JONES' ? 'Charles Schwab & Co., Inc.' : 'Edward Jones';
  draw("c Employer's name, address, and ZIP code", 40, 180, 8);
  draw(employerName, 40, 196, 10);
  draw('12555 MANCHESTER RD', 40, 210, 10);
  draw('ST LOUIS, MO 63131', 40, 224, 10);

  draw('12a Code D', 280, 180, 8);
  draw('$23,000.00', 360, 180, 10);
  draw('14 Other', 280, 204, 8);
  draw('ROTH $500.00', 280, 220, 10);

  draw("e Employee's first name and initial", 40, 265, 8);
  draw(employeeName, 40, 282, 11, true);
  draw(streetLine, 40, 298, 10);
  draw(cityStateZip, 40, 314, 10);

  draw('15 State', 40, 360, 8);
  draw('CA', 40, 376, 11, true);
  draw('16 State wages, tips, etc.', 140, 360, 8);
  draw('$148,500.00', 140, 376, 11);

  return new Uint8Array(await doc.save());
}

describe('P0-5: Protection & allowlist lists never veto anchored or uncorroborated PII', () => {
  const VICTIM_NAMES = [
    'GRANT HILL',
    'HUGH GRANT',
    'LARRY PAGE',
    'BILL GROSS',
    'JOHNNY CASH',
    'VIRGINIA WASHINGTON',
    'TIM ROTH',
    'JOHN SMITH ROTH IRA',
    'JON SNOW',
    'JENNIFER MA',
    'SUSAN OH',
    'KIM NA',
    'ANA SA',
    'ALEX BROWN',
    'EDWARD JONES',
  ] as const;

  it('redacts every P0-5 victim employee name while preserving payer Edward Jones, Box 15 CA, Box 14 ROTH $500.00, Box 12 D, and wages', async () => {
    for (const name of VICTIM_NAMES) {
      const pdfBytes = await createP05W2Pdf(name, '742 EVERGREEN TERRACE');
      const res = await redactPdfBufferNode(pdfBytes, {
        enableNer: false,
        ocrMode: 'never',
        verifyOutputPixels: false,
      });

      expect(res.withheld).toBe(true);
      expect(res.report.selfAudit.verdict, `audit failed for ${name}`).toBe('unverified');
      expect(res.report.selfAudit.leakedValueCount, `leak for ${name}`).toBe(0);
      expect(res.report.countsByCategory.NAME, `NAME not redacted for ${name}`).toBeGreaterThanOrEqual(1);
      expect(res.report.countsByCategory.SSN, `SSN not redacted for ${name}`).toBeGreaterThanOrEqual(1);

      const { extractedText: outText } = await burnForTestInspection(pdfBytes, { enableNer: false, ocrMode: 'never' });
      expect(outText, `full name leaked for ${name}`).not.toContain(name);
      // Every word of the victim name must be gone from the output (except "ROTH" which also appears in Box 14).
      for (const word of name.split(/\s+/)) {
        if (word.length >= 3 && word !== 'ROTH') {
          expect(outText, `name token "${word}" leaked for ${name}`).not.toContain(word);
        }
      }

      // Preserved tax facts must remain intact.
      const expectedEmployer = name === 'EDWARD JONES' ? 'Charles Schwab' : 'Edward Jones';
      expect(outText).toContain(expectedEmployer);
      expect(outText).toContain('$148,500.00');
      expect(outText).toContain('$23,000.00');
      expect(outText).toContain('ROTH');
      expect(outText).toContain('$500.00');
      expect(outText).toContain('CA');
      expect(outText).toContain('2025');
      expect(outText).not.toContain('12-3456789');
    }
  }, 180_000);

  const VICTIM_ADDRESSES = [
    '2024 S MAPLE ST',
    '2015 5TH AVE',
    '2020 BROADWAY',
    '1040 OAK ST',
    '540 MAIN ST',
    '820 N MICHIGAN AVE',
    '45 VIRGINIA AVE',
    '1600 PENNSYLVANIA AVE',
    '12345 SIXTH STREET',
    '88 LAUREL ROAD',
    'PO BOX 2019',
    '094 HARRIS PRAIRIE',
    '951 JOHN RAPID APT. 556',
    '05937 WHITE RIDGES SUITE 346',
  ] as const;

  it('redacts every P0-5 victim street address (tax-year house numbers, IRS form numbers, state streets, street brands, USPS suffixes) with zero surviving house number or street word', async () => {
    for (const addr of VICTIM_ADDRESSES) {
      const pdfBytes = await createP05W2Pdf('JORDAN M RIVERA', addr);
      const res = await redactPdfBufferNode(pdfBytes, {
        enableNer: false,
        ocrMode: 'never',
        verifyOutputPixels: false,
      });

      expect(res.withheld).toBe(true);
      expect(res.report.selfAudit.verdict, `audit failed for ${addr}`).toBe('unverified');
      expect(res.report.selfAudit.leakedValueCount, `leak for ${addr}`).toBe(0);
      expect(res.report.countsByCategory.STREET_ADDRESS, `STREET not redacted for ${addr}`).toBeGreaterThanOrEqual(1);

      const { extractedText: outText } = await burnForTestInspection(pdfBytes, { enableNer: false, ocrMode: 'never' });
      expect(outText, `address leaked for ${addr}`).not.toContain(addr);
      const houseNum = addr.match(/^\d{3,5}\b/)?.[0];
      if (houseNum !== undefined) {
        expect(outText, `house number ${houseNum} survived for ${addr}`).not.toContain(houseNum);
      }
      expect(outText).toContain('$148,500.00');
      expect(outText).toContain('SAN FRANCISCO, CA 94105');
    }
  }, 180_000);

  it('redacts unanchored 1099 mailing block for ALEX BROWN / 12345 SIXTH STREET while keeping Charles Schwab & 1099-B tickers', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const draw = (t: string, x: number, yFromTop: number): void => {
      page.drawText(t, { x, y: 792 - yFromTop, size: 10, font, color: rgb(0, 0, 0) });
    };
    draw('Charles Schwab & Co., Inc. — 2025 Form 1099-B Statement', 40, 40);
    draw("PAYER'S TIN: 94-1737782   RECIPIENT'S TIN: 000-00-1234", 40, 62);
    draw('ALEX BROWN', 40, 96);
    draw('12345 SIXTH STREET', 40, 112);
    draw('ANYWHERE, CA 90000', 40, 128);
    draw('Symbol  CUSIP       Acquired    Sold        Proceeds     Basis', 40, 170);
    draw('SNOW    833445109   01/10/2024  08/15/2025  $14,200.00   $9,800.00', 40, 188);
    draw('META    30303M102   02/12/2024  09/18/2025  $22,500.00   $15,100.00', 40, 206);
    draw('Form 1040 Reference Year 2025', 40, 240);

    const srcBytes = new Uint8Array(await doc.save());
    const res = await redactPdfBufferNode(srcBytes, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(res.withheld).toBe(true);
    expect(res.report.selfAudit.verdict).toBe('unverified');
    expect(res.report.selfAudit.leakedValueCount).toBe(0);
    const { extractedText: outText } = await burnForTestInspection(srcBytes, { enableNer: false, ocrMode: 'never' });

    expect(outText).not.toContain('000-00-1234');
    expect(outText).not.toContain('ALEX BROWN');
    expect(outText).not.toContain('12345 SIXTH STREET');
    expect(outText).not.toContain('12345');

    for (const keep of ['Charles Schwab', 'SNOW', 'META', '833445109', '$14,200.00', '$22,500.00', 'ANYWHERE, CA 90000', 'Form 1040']) {
      expect(outText).toContain(keep);
    }
  });

  it('unit: SSN token whose box overlaps a DOLLAR box by 0.5pt is accepted (not dropped) and increments rejectedCount for review', () => {
    const ssnTok: PageToken = { str: '000-00-1234', x: 40, y: 100, w: 60.5, h: 10, fontSize: 10, page: 0, tokenIndex: 0 };
    const dollarTok: PageToken = { str: '$94,200.00', x: 100, y: 100, w: 55, h: 10, fontSize: 10, page: 0, tokenIndex: 1 };
    const page: PageData = {
      pageIndex: 0,
      width: 612,
      height: 792,
      tokens: [ssnTok, dollarTok],
      rawCharCount: 21,
      isImageOnly: false,
      ocrUsed: false,
    };
    const protectedSpans = detectProtectedSpans(page);
    expect(protectedSpans.some((p) => p.kind === 'DOLLAR' && p.tier === 'HARD')).toBe(true);

    const ssnSpan: RedactionSpan = {
      id: 'pat_0',
      page: 0,
      category: 'SSN',
      bbox: { x: 40, y: 100, w: 60.5, h: 10 },
      confidence: 0.98,
      source: 'pattern',
      tokenIndices: [0],
      value: '000-00-1234',
    };
    const filtered = enforceZeroCorruption([ssnSpan], protectedSpans, new Map([[0, page.tokens]]));
    expect(filtered.accepted).toHaveLength(1);
    expect(filtered.accepted[0]?.value).toBe('000-00-1234');
    // Physical base-box overlap with HARD protected dollar records review flag
    expect(filtered.rejectedCount).toBe(1);
  });

  it('redacts victim house numbers in the right-hand column of a 4-up tabular W-2 layout (2024 S MAPLE ST, 12345 S MAPLE ST)', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const draw = (t: string, x: number, yFromTop: number): void => {
      page.drawText(t, { x, y: 792 - yFromTop, size: 9, font, color: rgb(0, 0, 0) });
    };
    draw('Form W-2 Wage and Tax Statement 2025 (4-Up Copy B / Copy 2)', 40, 40);
    // Left column has tabular wages; right column has employee block on the SAME visual line!
    draw("a Employee's social security number", 40, 80);
    draw('000-00-1234', 40, 96);
    draw('1 Wages: $125,000.00   2 Fed tax: $22,100.00', 40, 140);
    draw("e Employee's name", 330, 124);
    draw('JORDAN M RIVERA', 330, 140);
    draw('3 SS wages: $125,000.00   4 SS tax: $7,750.00', 40, 156);
    draw('2024 S MAPLE ST', 330, 156);
    draw('5 Med wages: $125,000.00   6 Med tax: $1,812.50', 40, 172);
    draw('SEATTLE, WA 98101', 330, 172);

    // Second copy below with 5-digit house number 12345 S MAPLE ST in right-hand tabular column
    draw('1 Wages: $125,000.00   2 Fed tax: $22,100.00', 40, 340);
    draw("e Employee's name", 330, 324);
    draw('JORDAN M RIVERA', 330, 340);
    draw('3 SS wages: $125,000.00   4 SS tax: $7,750.00', 40, 356);
    draw('12345 S MAPLE ST', 330, 356);
    draw('5 Med wages: $125,000.00   6 Med tax: $1,812.50', 40, 372);
    draw('SEATTLE, WA 98101', 330, 372);

    const fourUpBytes = new Uint8Array(await doc.save());
    const res = await redactPdfBufferNode(fourUpBytes, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(res.withheld).toBe(true);
    expect(res.report.selfAudit.verdict).toBe('unverified');
    expect(res.report.selfAudit.leakedValueCount).toBe(0);
    const { extractedText: outText } = await burnForTestInspection(fourUpBytes, { enableNer: false, ocrMode: 'never' });
    expect(outText).not.toContain('2024 S MAPLE ST');
    expect(outText).not.toContain('12345 S MAPLE ST');
    expect(outText).not.toContain('12345');
    expect(outText).not.toContain('JORDAN');
    expect(outText).toContain('$125,000.00');
    expect(outText).toContain('SEATTLE, WA 98101');
  });

  it('R-1: never treats PII values containing "dob" (DOBSON, ROBERT DOBSON, 1234 N DOBSON RD) as DOB anchor labels', async () => {
    // 1. 1040 single-word Last name cell "DOBSON" + First name "ROBERT"
    const doc1040 = await PDFDocument.create();
    const p1040 = doc1040.addPage([612, 792]);
    const font1040 = await doc1040.embedFont(StandardFonts.Helvetica);
    p1040.drawText('Form 1040 U.S. Individual Income Tax Return 2025', { x: 40, y: 745, size: 12, font: font1040 });
    p1040.drawText('Your first name and middle initial', { x: 40, y: 705, size: 8, font: font1040 });
    p1040.drawText('ROBERT', { x: 40, y: 690, size: 10, font: font1040 });
    p1040.drawText('Last name', { x: 240, y: 705, size: 8, font: font1040 });
    p1040.drawText('DOBSON', { x: 240, y: 690, size: 10, font: font1040 });
    p1040.drawText('Your social security number', { x: 420, y: 705, size: 8, font: font1040 });
    p1040.drawText('000-00-1234', { x: 420, y: 690, size: 10, font: font1040 });
    p1040.drawText('1a Total amount from Form(s) W-2, box 1: $110,000.00', { x: 40, y: 640, size: 10, font: font1040 });

    const bytes1040 = new Uint8Array(await doc1040.save());
    const res1040 = await redactPdfBufferNode(bytes1040, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(res1040.withheld).toBe(true);
    expect(res1040.report.selfAudit.verdict).toBe('unverified');
    expect(res1040.report.selfAudit.leakedValueCount).toBe(0);
    const { extractedText: out1040 } = await burnForTestInspection(bytes1040, { enableNer: false, ocrMode: 'never' });
    expect(out1040).not.toContain('ROBERT');
    expect(out1040).not.toContain('DOBSON');
    expect(out1040).not.toContain('000-00-1234');
    expect(out1040).toContain('$110,000.00');

    // 2. W-2 employee "ROBERT DOBSON" at "1234 N DOBSON RD"
    const w2Bytes = await createP05W2Pdf('ROBERT DOBSON', '1234 N DOBSON RD');
    const resW2 = await redactPdfBufferNode(w2Bytes, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(resW2.withheld).toBe(true);
    expect(resW2.report.selfAudit.verdict).toBe('unverified');
    expect(resW2.report.selfAudit.leakedValueCount).toBe(0);
    const { extractedText: outW2 } = await burnForTestInspection(w2Bytes, { enableNer: false, ocrMode: 'never' });
    expect(outW2).not.toContain('ROBERT');
    expect(outW2).not.toContain('DOBSON');
    expect(outW2).not.toContain('1234');
    expect(outW2).toContain('$148,500.00');

    // 3. Digital 1099-DIV recipient at "1234 N DOBSON RD" (unanchored mailing block)
    const doc1099 = await PDFDocument.create();
    const p1099 = doc1099.addPage([612, 792]);
    const font1099 = await doc1099.embedFont(StandardFonts.Helvetica);
    p1099.drawText('Form 1099-DIV Dividends and Distributions 2025', { x: 40, y: 745, size: 12, font: font1099 });
    p1099.drawText("PAYER'S TIN: 94-1737782   RECIPIENT'S TIN: 000-00-1234", { x: 40, y: 715, size: 10, font: font1099 });
    p1099.drawText('SANDRA DOBBS', { x: 40, y: 680, size: 10, font: font1099 });
    p1099.drawText('1234 N DOBSON RD', { x: 40, y: 664, size: 10, font: font1099 });
    p1099.drawText('MESA, AZ 85202', { x: 40, y: 648, size: 10, font: font1099 });
    p1099.drawText('1a Total ordinary dividends: $4,250.00', { x: 40, y: 600, size: 10, font: font1099 });

    const bytes1099 = new Uint8Array(await doc1099.save());
    const res1099 = await redactPdfBufferNode(bytes1099, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(res1099.withheld).toBe(true);
    expect(res1099.report.selfAudit.verdict).toBe('unverified');
    expect(res1099.report.selfAudit.leakedValueCount).toBe(0);
    const { extractedText: out1099 } = await burnForTestInspection(bytes1099, { enableNer: false, ocrMode: 'never' });
    expect(out1099).not.toContain('SANDRA');
    expect(out1099).not.toContain('DOBBS');
    expect(out1099).not.toContain('DOBSON');
    expect(out1099).not.toContain('1234');
    expect(out1099).toContain('$4,250.00');
    expect(out1099).toContain('MESA, AZ 85202');
  });
});
