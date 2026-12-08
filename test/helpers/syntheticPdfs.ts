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
