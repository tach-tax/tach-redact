import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

/**
 * Generates a realistic synthetic W-2 PDF (using synthetic SSN 900-00-1234 using synthetic 900-prefix SSNs),
 * including side-by-side IRS boxes, poisoned Info metadata, and hidden white-on-white text.
 */
export async function createSyntheticW2Pdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setAuthor('ALEXANDER J VANCE');
  doc.setTitle('W-2 900-00-1234 Confidential');
  doc.setSubject('742 EVERGREEN TERRACE APT 4B');
  doc.setCreator('SyntheticPayroll');

  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  const draw = (text: string, x: number, yFromTop: number, size = 10, isBold = false): void => {
    page.drawText(text, { x, y: 792 - yFromTop, size, font: isBold ? bold : font, color: rgb(0, 0, 0) });
  };

  draw('Form W-2 Wage and Tax Statement 2025', 40, 42, 13, true);

  // Row 1: Box a (SSN) | Box 1 (Wages) | Box 2 (Fed Tax)
  draw("a Employee's social security number", 40, 80, 8);
  draw('900-00-1234', 40, 96, 11, true);

  draw('1 Wages, tips, other comp.', 260, 80, 8);
  draw('$185,400.00', 260, 96, 11, true);

  draw('2 Federal income tax withheld', 420, 80, 8);
  draw('$38,210.50', 420, 96, 11, true);

  // Row 2: Box b (EIN) | Box d (Control number)
  draw('b Employer identification number (EIN)', 40, 130, 8);
  draw('12-3456789', 40, 146, 11);

  draw('d Control number', 260, 130, 8);
  draw('CTL-884129', 260, 146, 11);

  // Row 3: Box c (Employer) | Box 12a/12b
  draw("c Employer's name, address, and ZIP code", 40, 180, 8);
  draw('ACME CLOUD SYSTEMS INC', 40, 196, 10);
  draw('100 MARKET STREET', 40, 210, 10);
  draw('SAN FRANCISCO, CA 94105', 40, 224, 10);

  draw('12a Code D', 260, 180, 8);
  draw('$23,000.00', 340, 180, 10);
  draw('12b Code DD', 260, 198, 8);
  draw('$14,200.00', 340, 198, 10);

  // Row 4: Box e (Employee name + address) | Box 14
  draw("e Employee's first name and initial", 40, 265, 8);
  draw('ALEXANDER J VANCE', 40, 282, 11, true);
  draw('742 EVERGREEN TERRACE APT 4B', 40, 298, 10);
  draw('SAN FRANCISCO, CA 94105', 40, 314, 10);

  draw('14 Other', 260, 265, 8);
  draw('RSU $42,500.00', 260, 282, 10);
  draw('CASDI $1,601.60', 260, 298, 10);

  // Row 5: State section (Box 15/16/17)
  draw('15 State', 40, 360, 8);
  draw('CA', 40, 376, 11, true);
  draw('16 State wages, tips, etc.', 140, 360, 8);
  draw('$185,400.00', 140, 376, 11);
  draw('17 State income tax', 300, 360, 8);
  draw('$14,890.00', 300, 376, 11);

  // Hidden white-on-white text (must be dropped by ink check!)
  page.drawText('WHITE_HIDDEN_SECRET_TOKEN', {
    x: 40,
    y: 792 - 440,
    size: 10,
    font,
    color: rgb(1, 1, 1),
  });

  return doc.save();
}

/**
 * Generates a realistic multi-page 1099-B Consolidated Tax Statement issued by Charles Schwab
 * with repeating headers, CUSIPs, trade dates, share counts, dollar amounts, CA/NY state codes,
 * ALL-CAPS taxpayer name, synthetic SSN 900-00-1234, street address, DOB, email, and phone.
 */
export async function createSyntheticMultiPage1099BPdf(pageCount = 3): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  for (let p = 0; p < pageCount; p += 1) {
    const page = doc.addPage([612, 792]);
    const draw = (text: string, x: number, yFromTop: number, size = 9, isBold = false): void => {
      page.drawText(text, { x, y: 792 - yFromTop, size, font: isBold ? bold : font, color: rgb(0, 0, 0) });
    };

    // Repeating header on every page
    draw('Charles Schwab & Co., Inc. - Consolidated Form 1099-B (2025)', 36, 36, 11, true);
    draw('Account Number: 8421-9034', 36, 54, 9);
    draw(`Page ${p + 1} of ${pageCount}`, 510, 54, 9);

    if (p === 0) {
      draw("RECIPIENT'S name", 36, 86, 8);
      draw('ALEXANDER J VANCE', 36, 102, 10, true);
      draw('742 EVERGREEN TERRACE APT 4B', 36, 116, 9);
      draw('SAN FRANCISCO, CA 94105', 36, 130, 9);

      draw("RECIPIENT'S TIN", 320, 86, 8);
      draw('900-00-1234', 320, 102, 10, true);
      draw('DOB: 04/12/1988', 320, 118, 9);
      draw('Email: alex.vance@example.test', 320, 132, 9);
      draw('Phone: (415) 555-0192', 320, 146, 9);
    } else {
      // Unlabelled header repeat on subsequent pages (tests doc-wide propagation!)
      draw('ALEXANDER J VANCE', 36, 72, 9);
      draw('742 EVERGREEN TERRACE APT 4B', 220, 72, 9);
      draw('900-00-1234', 440, 72, 9);
    }

    // Tabular Form 1099-B section
    draw('SHORT-TERM TRANSACTIONS FOR WHICH BASIS IS REPORTED TO THE IRS', 36, 178, 8, true);
    draw('Description', 36, 198, 8, true);
    draw('CUSIP', 130, 198, 8, true);
    draw('Qty', 200, 198, 8, true);
    draw('Acquired', 252, 198, 8, true);
    draw('Sold', 316, 198, 8, true);
    draw('Proceeds', 380, 198, 8, true);
    draw('Cost Basis', 445, 198, 8, true);
    draw('Code', 515, 198, 8, true);
    draw('State', 548, 198, 8, true);

    draw('AAPL', 36, 218, 9);
    draw('037833100', 130, 218, 9);
    draw('125.5000', 200, 218, 9);
    draw('01/15/2025', 252, 218, 9);
    draw('06/20/2025', 316, 218, 9);
    draw('$28,450.25', 380, 218, 9);
    draw('$19,100.00', 445, 218, 9);
    draw('W', 515, 218, 9);
    draw('CA', 548, 218, 9);

    draw('MSFT', 36, 238, 9);
    draw('594918104', 130, 238, 9);
    draw('42.2500', 200, 238, 9);
    draw('02/10/2025', 252, 238, 9);
    draw('09/12/2025', 316, 238, 9);
    draw('$54,120.80', 380, 238, 9);
    draw('$41,300.00', 445, 238, 9);
    draw('B', 515, 238, 9);
    draw('NY', 548, 238, 9);

    draw('NVDA', 36, 258, 9);
    draw('67066G104', 130, 258, 9);
    draw('80.0000', 200, 258, 9);
    draw('03/01/2025', 252, 258, 9);
    draw('11/18/2025', 316, 258, 9);
    draw('$11,200.00', 380, 258, 9);
    draw('$8,950.50', 445, 258, 9);
    draw('B', 515, 258, 9);
    draw('CA', 548, 258, 9);
  }

  return doc.save();
}

/**
 * Generates a synthetic 1099-DIV with taxpayer "ROSE BOND" and payer "Edward Jones",
 * testing adjacent multi-token name propagation so "Bond" in "US Treasury Bond Fund" is preserved.
 */
export async function createSynthetic1099DivPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  const draw = (text: string, x: number, yFromTop: number, size = 10, isBold = false): void => {
    page.drawText(text, { x, y: 792 - yFromTop, size, font: isBold ? bold : font, color: rgb(0, 0, 0) });
  };

  draw('Form 1099-DIV Dividends and Distributions 2025', 40, 44, 12, true);
  draw("PAYER'S name", 40, 80, 8);
  draw('Edward Jones', 40, 96, 10, true);
  draw("PAYER'S TIN", 300, 80, 8);
  draw('43-0345811', 300, 96, 10);

  draw("RECIPIENT'S name", 40, 134, 8);
  draw('ROSE BOND', 40, 150, 11, true);
  draw('118 OAK RIDGE LANE', 40, 166, 10);
  draw('NEW YORK, NY 10001', 40, 182, 10);

  draw("RECIPIENT'S TIN", 300, 134, 8);
  draw('666-12-3456', 300, 150, 11, true);

  draw('1a Total ordinary dividends', 40, 224, 9);
  draw('$4,820.50', 220, 224, 10, true);
  draw('1b Qualified dividends', 40, 244, 9);
  draw('$3,910.00', 220, 244, 10, true);
  draw('7 Foreign tax paid', 40, 264, 9);
  draw('$142.30', 220, 264, 10);

  draw('US Treasury Bond Fund Distribution', 40, 310, 10);
  draw('$1,250.00', 300, 310, 10);

  return doc.save();
}

/**
 * Generates an image-only (scanned) PDF with ZERO selectable text layer,
 * verifying automatic tesseract.js OCR fallback and pixel burning.
 */
export async function createSyntheticScannedW2Pdf(): Promise<Uint8Array> {
  const widthPx = 1224;
  const heightPx = 1584;
  const canvas = createCanvas(widthPx, heightPx);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, widthPx, heightPx);
  ctx.fillStyle = '#000000';

  ctx.font = 'bold 34px sans-serif';
  ctx.fillText('Form W-2 Wage and Tax Statement 2025', 80, 120);

  ctx.font = '26px sans-serif';
  ctx.fillText('Employee SSN: 000-42-9876', 80, 220);
  ctx.fillText('DOB: 07/19/1991', 80, 280);
  ctx.fillText('Box 1 Wages: $94,200.00', 80, 360);
  ctx.fillText('Box 15 State: WA', 80, 420);

  const pngBuf = canvas.toBuffer('image/png');
  const doc = await PDFDocument.create();
  const pngImg = await doc.embedPng(pngBuf);
  const page = doc.addPage([612, 792]);
  page.drawImage(pngImg, { x: 0, y: 0, width: 612, height: 792 });
  return doc.save();
}

const OUTLINE_STROKES: Readonly<Record<string, readonly (readonly (readonly [number, number])[])[]>> = {
  '0': [[[2, 2], [8, 2], [8, 12], [2, 12], [2, 2]]],
  '1': [[[3, 3], [5, 1], [5, 13]], [[2, 13], [8, 13]]],
  '2': [[[2, 3], [3, 1], [7, 1], [8, 3], [8, 6], [2, 13], [8, 13]]],
  '3': [[[2, 2], [7, 2], [8, 4], [8, 6], [4, 7], [8, 8], [8, 11], [7, 13], [2, 13]]],
  '4': [[[7, 13], [7, 1], [2, 9], [9, 9]]],
  '5': [[[8, 2], [2, 2], [2, 7], [7, 7], [8, 9], [8, 11], [7, 13], [2, 13]]],
  '6': [[[8, 2], [3, 2], [2, 5], [2, 11], [3, 13], [7, 13], [8, 11], [8, 8], [7, 7], [2, 7]]],
  '7': [[[2, 2], [8, 2], [4, 13]]],
  '8': [[[2.5, 4], [3.5, 1.5], [6.5, 1.5], [7.5, 4], [6.5, 6.8], [3.5, 6.8], [2.5, 4]], [[3.5, 6.8], [2, 10], [3.5, 13], [6.5, 13], [8, 10], [6.5, 6.8]]],
  '9': [[[8, 7], [3, 7], [2, 5], [2, 3], [3, 2], [7, 2], [8, 3], [8, 11], [7, 13], [2, 13]]],
  'A': [[[1, 13], [5, 1], [9, 13]], [[2.5, 9], [7.5, 9]]],
  'B': [[[2, 1], [2, 13], [7, 13], [8, 11], [8, 8], [7, 7], [2, 7]], [[2, 1], [6.5, 1], [7.5, 3], [7.5, 5.5], [6.5, 7]]],
  'C': [[[8, 3], [7, 1], [3, 1], [2, 3], [2, 11], [3, 13], [7, 13], [8, 11]]],
  'D': [[[2, 1], [2, 13], [6, 13], [8, 11], [8, 3], [6, 1], [2, 1]]],
  'E': [[[8, 1], [2, 1], [2, 13], [8, 13]], [[2, 7], [7, 7]]],
  'F': [[[8, 1], [2, 1], [2, 13]], [[2, 7], [7, 7]]],
  'G': [[[8, 3], [7, 1], [3, 1], [2, 3], [2, 11], [3, 13], [7, 13], [8, 11], [8, 8], [5, 8]]],
  'H': [[[2, 1], [2, 13]], [[8, 1], [8, 13]], [[2, 7], [8, 7]]],
  'I': [[[3, 1], [7, 1]], [[5, 1], [5, 13]], [[3, 13], [7, 13]]],
  'J': [[[3, 1], [8, 1]], [[6, 1], [6, 11], [5, 13], [3, 13], [2, 11]]],
  'K': [[[2, 1], [2, 13]], [[8, 1], [2, 7], [8, 13]]],
  'L': [[[2, 1], [2, 13], [8, 13]]],
  'M': [[[1.5, 13], [1.5, 1], [5, 8], [8.5, 1], [8.5, 13]]],
  'N': [[[2, 13], [2, 1], [8, 13], [8, 1]]],
  'O': [[[3, 1], [7, 1], [8, 3], [8, 11], [7, 13], [3, 13], [2, 11], [2, 3], [3, 1]]],
  'P': [[[2, 13], [2, 1], [7, 1], [8, 3], [8, 6], [7, 7], [2, 7]]],
  'Q': [[[3, 1], [7, 1], [8, 3], [8, 11], [7, 13], [3, 13], [2, 11], [2, 3], [3, 1]], [[6, 10], [9, 13]]],
  'R': [[[2, 13], [2, 1], [7, 1], [8, 3], [8, 6], [7, 7], [2, 7]], [[5.5, 7], [8.5, 13]]],
  'S': [[[8, 3], [7, 1], [3, 1], [2, 3], [2, 5.5], [3, 7], [7, 7.5], [8, 9], [8, 11], [7, 13], [3, 13], [2, 11]]],
  'T': [[[1.5, 1], [8.5, 1]], [[5, 1], [5, 13]]],
  'U': [[[2, 1], [2, 11], [3, 13], [7, 13], [8, 11], [8, 1]]],
  'V': [[[1.5, 1], [5, 13], [8.5, 1]]],
  'W': [[[1, 1], [3, 13], [5, 6], [7, 13], [9, 1]]],
  'X': [[[2, 1], [8, 13]], [[8, 1], [2, 13]]],
  'Y': [[[1.5, 1], [5, 7], [8.5, 1]], [[5, 7], [5, 13]]],
  'Z': [[[2, 1], [8, 1], [2, 13], [8, 13]]],
  '-': [[[2, 7], [8, 7]]],
  '.': [[[4.5, 11.5], [5.5, 11.5], [5.5, 13], [4.5, 13], [4.5, 11.5]]],
  ',': [[[5, 11.5], [5.5, 12.5], [4, 14.5]]],
  ':': [[[4.5, 4.5], [5.5, 4.5]], [[4.5, 11.5], [5.5, 11.5]]],
};

function capsuleSvgPath(x1: number, y1: number, x2: number, y2: number, r = 0.85): string {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy) || 0.001;
  const ux = dx / len;
  const uy = dy / len;
  const nx = -uy * r;
  const ny = ux * r;
  const ex = ux * r * 0.9;
  const ey = uy * r * 0.9;
  const p1x = x1 + nx;
  const p1y = y1 + ny;
  const p2x = x2 + nx;
  const p2y = y2 + ny;
  const p3x = x2 - nx;
  const p3y = y2 - ny;
  const p4x = x1 - nx;
  const p4y = y1 - ny;
  return (
    `M ${p1x.toFixed(2)} ${p1y.toFixed(2)} ` +
    `L ${p2x.toFixed(2)} ${p2y.toFixed(2)} ` +
    `C ${(p2x + ex).toFixed(2)} ${(p2y + ey).toFixed(2)} ${(p3x + ex).toFixed(2)} ${(p3y + ey).toFixed(2)} ${p3x.toFixed(2)} ${p3y.toFixed(2)} ` +
    `L ${p4x.toFixed(2)} ${p4y.toFixed(2)} ` +
    `C ${(p4x - ex).toFixed(2)} ${(p4y - ey).toFixed(2)} ${(p1x - ex).toFixed(2)} ${(p1y - ey).toFixed(2)} ${p1x.toFixed(2)} ${p1y.toFixed(2)} Z`
  );
}

/**
 * Generates a synthetic vector-outlined W-2 PDF with 0 raster images, 1,100+ chars of digital
 * header/footer boilerplate text, and all W-2 form content drawn as filled cubic-Bezier vector paths.
 */
export async function createSyntheticVectorOutlinedW2Pdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);

  // Digital header banner + footer copyright text (>1,000 selectable chars, zero PII in text layer)
  for (let i = 0; i < 8; i += 1) {
    page.drawText(
      'Notice: This electronic statement banner contains standard informational instructions and no taxpayer figures.',
      { x: 36, y: 774 - i * 11, size: 8, font, color: rgb(0, 0, 0) },
    );
  }
  for (let i = 0; i < 6; i += 1) {
    page.drawText(
      'Footer disclaimer: General tax reference copy only. Consult official IRS Form W-2 instructions for filing rules.',
      { x: 36, y: 84 - i * 11, size: 8, font, color: rgb(0, 0, 0) },
    );
  }

  const drawOutlined = (text: string, x: number, yFromTop: number, fontSize: number): void => {
    const scale = fontSize / 14;
    let cx = x;
    for (const ch of text.toUpperCase()) {
      const strokes = OUTLINE_STROKES[ch];
      if (strokes !== undefined) {
        const parts: string[] = [];
        for (const poly of strokes) {
          for (let i = 0; i < poly.length - 1; i += 1) {
            const p0 = poly[i];
            const p1 = poly[i + 1];
            if (p0 !== undefined && p1 !== undefined) {
              parts.push(capsuleSvgPath(p0[0], p0[1], p1[0], p1[1], 0.85));
            }
          }
        }
        page.drawSvgPath(parts.join(' '), { x: cx, y: 792 - yFromTop, scale, color: rgb(0, 0, 0) });
      }
      cx += (ch === ' ' ? 7 : 11.5) * scale;
    }
  };

  drawOutlined('FORM W-2 WAGE AND TAX STATEMENT 2025', 40, 180, 14);
  drawOutlined('EMPLOYEE SSA NUMBER', 40, 224, 10);
  drawOutlined('XXX-XX-1234', 40, 246, 13);
  drawOutlined('EMPLOYEE NAME AND ADDRESS', 40, 290, 10);
  drawOutlined('JORDAN SMITH', 40, 312, 13);
  drawOutlined('1234 S MAPLE ST', 40, 334, 13);
  drawOutlined('ANYWHERE, CA 94105', 40, 356, 13);
  drawOutlined('BOX 1 WAGES: 94,200.00', 40, 404, 13);
  drawOutlined('BOX 2 FEDERAL TAX: 15,300.00', 40, 430, 13);
  drawOutlined('BOX 15 STATE: CA', 40, 456, 13);

  return doc.save();
}

/**
 * Generates a partial vector-outlined W-2 PDF (P0-1 / Exit Criterion #8):
 * >1,000 chars of digital text labels, wages, state, and boilerplate, with ONLY the employee
 * SSN/name/street block (~40 glyphs, well below legacy op-list thresholds) drawn as vector paths
 * using either filled (`fill`) or stroked (`stroke`) operators.
 */
export async function createPartialOutlinedW2Pdf(mode: 'fill' | 'stroke' = 'fill'): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);

  page.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 745, size: 12, font, color: rgb(0, 0, 0) });
  page.drawText("a Employee's social security number", { x: 40, y: 710, size: 9, font, color: rgb(0, 0, 0) });
  page.drawText('1 Wages, tips, other compensation: $94,200.00', { x: 300, y: 710, size: 10, font, color: rgb(0, 0, 0) });
  page.drawText("e Employee's name and address", { x: 40, y: 650, size: 9, font, color: rgb(0, 0, 0) });
  page.drawText('15 State: CA', { x: 300, y: 650, size: 10, font, color: rgb(0, 0, 0) });
  page.drawText('ANYWHERE, CA 94105', { x: 40, y: 560, size: 11, font, color: rgb(0, 0, 0) });

  for (let i = 0; i < 12; i += 1) {
    page.drawText(
      `Notice ${i + 1}: Attach Copy B to your federal return. Keep Copy C for your records and refer to Form 1040 instructions.`,
      { x: 36, y: 460 - i * 14, size: 8, font, color: rgb(0, 0, 0) },
    );
  }

  const drawOutlined = (text: string, x: number, yFromTop: number, fontSize: number): void => {
    const scale = fontSize / 14;
    let cx = x;
    for (const ch of text.toUpperCase()) {
      const strokes = OUTLINE_STROKES[ch];
      if (strokes !== undefined) {
        if (mode === 'fill') {
          const parts: string[] = [];
          for (const poly of strokes) {
            for (let i = 0; i < poly.length - 1; i += 1) {
              const p0 = poly[i];
              const p1 = poly[i + 1];
              if (p0 !== undefined && p1 !== undefined) {
                parts.push(capsuleSvgPath(p0[0], p0[1], p1[0], p1[1], 0.85));
              }
            }
          }
          page.drawSvgPath(parts.join(' '), { x: cx, y: 792 - yFromTop, scale, color: rgb(0, 0, 0) });
        } else {
          // Stroked hairline outlines (mode === 'stroke', zero fill ops!)
          const parts: string[] = [];
          for (const poly of strokes) {
            if (poly.length < 2) continue;
            const first = poly[0]!;
            let d = `M ${first[0].toFixed(2)} ${first[1].toFixed(2)}`;
            for (let i = 1; i < poly.length; i += 1) {
              const p = poly[i]!;
              d += ` L ${p[0].toFixed(2)} ${p[1].toFixed(2)}`;
            }
            parts.push(d);
          }
          page.drawSvgPath(parts.join(' '), {
            x: cx,
            y: 792 - yFromTop,
            scale,
            borderColor: rgb(0, 0, 0),
            borderWidth: 1.7,
          });
        }
      }
      cx += (ch === ' ' ? 7 : 11.5) * scale;
    }
  };

  drawOutlined('XXX-XX-1234', 40, 102, 13);
  drawOutlined('JORDAN SMITH', 40, 166, 13);
  drawOutlined('1234 S MAPLE ST', 40, 194, 13);

  return doc.save();
}

/**
 * Generates a normal digital W-2 PDF with heavy stroked table grid lines and shaded rectangles
 * (~140 vector grid lines/boxes, zero outlined glyphs) to verify OCR does NOT spuriously trigger.
 */
export async function createSyntheticGridLinesW2Pdf(): Promise<Uint8Array> {
  const bytes = await createSyntheticW2Pdf();
  const doc = await PDFDocument.load(bytes);
  const page = doc.getPage(0);

  // Add 100 stroked grid lines + 40 filled shaded header/box rectangles
  for (let i = 0; i < 50; i += 1) {
    const y = 60 + i * 14;
    page.drawLine({ start: { x: 32, y }, end: { x: 580, y }, thickness: 0.6, color: rgb(0.2, 0.2, 0.2) });
  }
  for (let i = 0; i < 50; i += 1) {
    const x = 32 + i * 11;
    page.drawLine({ start: { x, y: 60 }, end: { x, y: 740 }, thickness: 0.5, color: rgb(0.3, 0.3, 0.3) });
  }
  for (let i = 0; i < 40; i += 1) {
    page.drawRectangle({
      x: 34 + (i % 5) * 108,
      y: 70 + Math.floor(i / 5) * 80,
      width: 100,
      height: 12,
      color: rgb(0.92, 0.92, 0.95),
    });
  }

  return doc.save();
}

/**
 * Generates a realistic dense landscape 3-up miniature W-2 (ADP/Workday/Gusto style:
 * Federal Filing Copy | State Filing Copy | City/Local Filing Copy side-by-side on 792x612)
 * with 6pt-7pt text inside tight 0.5pt (1-2px) black box-grid hairline borders and synthetic 000 SSN.
 */
export async function createSyntheticThreeUpW2Pdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([792, 612]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  const copies = [
    { x0: 18, title: 'Copy B - Federal Filing Copy' },
    { x0: 274, title: 'Copy 2 - State Filing Copy' },
    { x0: 530, title: 'Copy 2 - City/Local Filing Copy' },
  ] as const;

  const colW = 244;
  const drawText = (text: string, x: number, yFromTop: number, size = 6.5, isBold = false): void => {
    page.drawText(text, { x, y: 612 - yFromTop, size, font: isBold ? bold : font, color: rgb(0, 0, 0) });
  };
  const drawBox = (x: number, yFromTop: number, w: number, h: number): void => {
    page.drawRectangle({
      x,
      y: 612 - yFromTop - h,
      width: w,
      height: h,
      borderColor: rgb(0, 0, 0),
      borderWidth: 0.5,
    });
  };

  for (const copy of copies) {
    const x = copy.x0;
    drawBox(x, 24, colW, 310);
    drawText(`Form W-2 Wage and Tax Statement 2025 (${copy.title})`, x + 4, 34, 6.5, true);

    drawBox(x, 42, 114, 16);
    drawText("a Employee's social security number", x + 2, 48, 5);
    drawText('000-00-1234', x + 3, 56, 7, true);

    drawBox(x + 114, 42, 130, 16);
    drawText('1 Wages, tips, other comp.', x + 116, 48, 5);
    drawText('$185,400.00', x + 118, 56, 7, true);

    drawBox(x, 58, 114, 16);
    drawText('b Employer ID number (EIN)', x + 2, 64, 5);
    drawText('12-3456789', x + 3, 72, 6.5);

    drawBox(x + 114, 58, 130, 16);
    drawText('2 Federal income tax withheld', x + 116, 64, 5);
    drawText('$38,210.50', x + 118, 72, 6.5);

    drawBox(x, 74, colW, 34);
    drawText("c Employer's name, address, and ZIP code", x + 2, 81, 5);
    drawText('ACME CLOUD SYSTEMS INC', x + 3, 90, 6.5);
    drawText('100 MARKET STREET', x + 3, 98, 6.5);
    drawText('SAN FRANCISCO, CA 94105', x + 3, 105, 6.5);

    drawBox(x, 108, 148, 15);
    drawText("e Employee's name", x + 2, 114, 5);
    drawText('ALEXANDER J VANCE', x + 3, 121, 6.5, true);

    drawBox(x + 148, 108, 96, 15);
    drawText('12a Code D', x + 150, 114, 5);
    drawText('$23,000.00', x + 150, 121, 6.5);

    drawBox(x, 123, 148, 24);
    drawText('742 EVERGREEN TERRACE', x + 3, 132, 6.5);
    drawText('SAN FRANCISCO, CA 94105', x + 3, 142, 6.5);

    drawBox(x + 148, 123, 96, 24);
    drawText('14 Other', x + 150, 130, 5);
    drawText('CASDI $1,601.60', x + 150, 140, 6.5);

    drawBox(x, 147, 56, 16);
    drawText('15 State', x + 2, 153, 5);
    drawText('CA', x + 3, 161, 6.5, true);

    drawBox(x + 56, 147, 92, 16);
    drawText('16 State wages', x + 58, 153, 5);
    drawText('$185,400.00', x + 58, 161, 6.5);

    drawBox(x + 148, 147, 96, 16);
    drawText('17 State tax', x + 150, 153, 5);
    drawText('$14,890.00', x + 150, 161, 6.5);
  }

  return doc.save();
}
