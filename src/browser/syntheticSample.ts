import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

/**
 * Generates a realistic made-up W-2 PDF locally in the browser (synthetic SSN 900-00-1234 using synthetic 900-prefix test SSN)
 * for the "Try a made-up W-2" demo button without any network request.
 */
export async function createSyntheticW2SamplePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setAuthor('ALEXANDER J VANCE');
  doc.setTitle('Form W-2 2025 Sample');
  doc.setCreator('Tach Synthetic Sample Generator');

  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  const draw = (text: string, x: number, yFromTop: number, size = 10, isBold = false): void => {
    page.drawText(text, { x, y: 792 - yFromTop, size, font: isBold ? bold : font, color: rgb(0, 0, 0) });
  };

  draw('Form W-2 Wage and Tax Statement 2025 (MADE-UP SAMPLE)', 40, 42, 12.5, true);

  const drawRule = (x: number, yFromTop: number, w: number, h: number): void => {
    page.drawRectangle({
      x,
      y: 792 - yFromTop - h,
      width: w,
      height: h,
      borderColor: rgb(0.75, 0.77, 0.8),
      borderWidth: 0.75,
    });
  };
  drawRule(32, 64, 548, 340);
  drawRule(32, 64, 218, 48);
  drawRule(250, 64, 160, 48);
  drawRule(410, 64, 170, 48);
  drawRule(32, 112, 218, 48);
  drawRule(250, 112, 330, 48);
  drawRule(32, 160, 218, 84);
  drawRule(250, 160, 330, 84);
  drawRule(32, 244, 218, 92);
  drawRule(250, 244, 330, 92);
  drawRule(32, 336, 98, 68);
  drawRule(130, 336, 160, 68);
  drawRule(290, 336, 290, 68);

  // Row 1: Box a (SSN) | Box 1 (Wages) | Box 2 (Fed Tax)
  draw("a Employee's social security number", 40, 78, 8);
  draw('900-00-1234', 40, 96, 11, true);

  draw('1 Wages, tips, other comp.', 258, 78, 8);
  draw('$185,400.00', 258, 96, 11, true);

  draw('2 Federal income tax withheld', 418, 78, 8);
  draw('$38,210.50', 418, 96, 11, true);

  // Row 2: Box b (EIN) | Box d (Control number)
  draw('b Employer identification number (EIN)', 40, 126, 8);
  draw('12-3456789', 40, 144, 11);

  draw('d Control number', 258, 126, 8);
  draw('CTL-884129', 258, 144, 11);

  // Row 3: Box c (Employer) | Box 12a/12b
  draw("c Employer's name, address, and ZIP code", 40, 174, 8);
  draw('ACME CLOUD SYSTEMS INC', 40, 192, 10);
  draw('100 MARKET STREET', 40, 206, 10);
  draw('SAN FRANCISCO, CA 94105', 40, 220, 10);

  draw('12a Code D', 258, 176, 8);
  draw('$23,000.00', 340, 176, 10);
  draw('12b Code DD', 258, 198, 8);
  draw('$14,200.00', 340, 198, 10);

  // Row 4: Box e (Employee name + address) | Box 14
  draw("e Employee's first name and initial", 40, 258, 8);
  draw('ALEXANDER J VANCE', 40, 276, 11, true);
  draw('742 EVERGREEN TERRACE APT 4B', 40, 294, 10);
  draw('SAN FRANCISCO, CA 94105', 40, 310, 10);

  draw('14 Other', 258, 258, 8);
  draw('RSU $42,500.00', 258, 278, 10);
  draw('CASDI $1,601.60', 258, 296, 10);

  // Row 5: State section (Box 15/16/17)
  draw('15 State', 40, 352, 8);
  draw('CA', 40, 372, 11, true);
  draw('16 State wages, tips, etc.', 138, 352, 8);
  draw('$185,400.00', 138, 372, 11);
  draw('17 State income tax', 298, 352, 8);
  draw('$14,890.00', 298, 372, 11);

  return doc.save();
}
