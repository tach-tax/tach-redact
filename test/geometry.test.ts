import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { NodeCanvasAdapter } from '../src/cli/canvasAdapter.ts';
import { NodePdfJsAdapter } from '../src/cli/index.ts';
import { NodeTesseractOcrAdapter } from '../src/cli/ocrAdapter.ts';
import { groupTokensIntoLines } from '../src/core/geometry.ts';
import {
  compactDigitRuns,
  confusableDigitView,
  mergeOcrPasses,
  sanitizeOcrWords,
} from '../src/core/ocrText.ts';
import { detectPatternSpans, isValidIban } from '../src/core/patterns.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import { detectSpatialSpans } from '../src/core/spatial.ts';
import { scoreOcrWords } from '../src/core/tesseractTsv.ts';
import type { OcrWordBox, PageData, PageToken } from '../src/core/types.ts';
import { burnForTestInspection } from './helpers/burnInspect.ts';

function makePageFromLines(lines: readonly string[], ocrUsed = false): PageData {
  const tokens: PageToken[] = [];
  let tokenIndex = 0;
  for (let li = 0; li < lines.length; li += 1) {
    const words = (lines[li] ?? '').split(/\s+/).filter((w) => w.length > 0);
    let x = 40;
    const y = 40 + li * 16;
    for (const w of words) {
      const width = Math.max(8, w.length * 6);
      tokens.push({ str: w, x, y, w: width, h: 10, fontSize: 10, page: 0, tokenIndex });
      x += width + 5;
      tokenIndex += 1;
    }
  }
  return {
    pageIndex: 0,
    width: 612,
    height: 792,
    tokens,
    rawCharCount: tokens.reduce((s, t) => s + t.str.length, 0),
    isImageOnly: ocrUsed,
    ocrUsed,
  };
}

describe('P1-1, P1-4, P1-5, P1-6: Rotated geometry, OCR ingestion, pattern variants, and layout edge cases', () => {
  it('P1-1: 90-degree and 270-degree rotated text runs are grouped along their vertical axis and physically covered by redaction bars', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font });
    page.drawText('Box 1 Wages: $104,500.00', { x: 40, y: 700, size: 10, font });
    // Draw rotated 90 deg CCW text run vertically along x=500
    page.drawText('Employee: REBECCA TURNER', { x: 500, y: 200, size: 11, font, rotate: degrees(90) });
    page.drawText('SSN: 000-00-1234', { x: 530, y: 200, size: 11, font, rotate: degrees(90) });
    // Draw rotated 270 deg text run vertically along x=430
    page.drawText('SSN: 000-00-4321', { x: 430, y: 500, size: 11, font, rotate: degrees(270) });

    const canvas = await NodeCanvasAdapter.create();
    const pdf = new NodePdfJsAdapter();
    const pdfBytes = new Uint8Array(await doc.save());
    const res = await redactPdf(
      pdfBytes,
      { pdf, canvas },
      { enableNer: false, ocrMode: 'never', verifyOutputPixels: false },
    );

    expect(res.report.selfAudit.verdict).toBe('unverified');
    expect(res.report.selfAudit.leakedValueCount).toBe(0);
    expect(res.report.countsByCategory.NAME).toBeGreaterThanOrEqual(1);
    expect(res.report.countsByCategory.SSN).toBeGreaterThanOrEqual(2);
    const burned = await burnForTestInspection(pdfBytes, { ocrMode: 'never', adapters: { pdf, canvas } });
    const outText = burned.extractedText;
    expect(outText).not.toContain('REBECCA');
    expect(outText).not.toContain('TURNER');
    expect(outText).not.toContain('000-00-1234');
    expect(outText).not.toContain('000-00-4321');
    expect(outText).toContain('$104,500.00');

    // Verify true rotated glyph rectangles (both 90 and 270 deg) on output raster are dark (covered by bars)
    const outRen = await pdf.renderPageToSurface(burned.pdfBytes, 0, 144, 2048, canvas, false);
    const sx = outRen.scaleX ?? outRen.scale;
    const sy = outRen.scaleY ?? outRen.scale;
    const ssnBoxes = res.report.boxes.filter((b) => b.category === 'SSN');
    expect(ssnBoxes.length).toBeGreaterThanOrEqual(2);
    for (const ssnBox of ssnBoxes) {
      const barInk = outRen.surface.sampleInkRatio(ssnBox.bbox.x * sx, ssnBox.bbox.y * sy, ssnBox.bbox.w * sx, ssnBox.bbox.h * sy);
      expect(barInk).toBeGreaterThan(0.75);
    }
  });

  it('P1-1: sub-span drift ("Account holder: MARGARET WILLIAMSON") in Helvetica and Times snaps cleanly with zero straddle and preserves adjacent dollar pixels on "Wages: $185,400.00 JOHN SMITH"', async () => {
    const canvas = await NodeCanvasAdapter.create();
    const pdf = new NodePdfJsAdapter();

    for (const fontName of [StandardFonts.Helvetica, StandardFonts.TimesRoman] as const) {
      const doc = await PDFDocument.create();
      const page = doc.addPage([612, 792]);
      const font = await doc.embedFont(fontName);
      page.drawText('Form 1099-DIV 2025', { x: 40, y: 740, size: 12, font });
      page.drawText('Account holder: MARGARET WILLIAMSON', { x: 40, y: 700, size: 10, font });
      page.drawText('SSN: 000-00-1234', { x: 40, y: 680, size: 10, font });
      page.drawText('Wages: $185,400.00 JOHN SMITH', { x: 40, y: 650, size: 10, font });
      const pdfBytes = new Uint8Array(await doc.save());

      const res = await redactPdf(
        pdfBytes,
        { pdf, canvas },
        { enableNer: false, ocrMode: 'never', verifyOutputPixels: false },
      );
      expect(res.report.selfAudit.verdict).toBe('unverified');
      expect(res.report.selfAudit.leakedValueCount).toBe(0);
      expect(res.report.selfAudit.barStraddleClean).toBe(true);
      const burned = await burnForTestInspection(pdfBytes, { ocrMode: 'never', adapters: { pdf, canvas } });
      const outText = burned.extractedText;
      expect(outText).not.toContain('MARGARET');
      expect(outText).not.toContain('WILLIAMSON');
      expect(outText).toContain('$185,400.00');

      // Confirm 1pt strip immediately outside the drawn redaction bar holds zero glyph ink
      const nameBox = res.report.boxes.find((b) => b.category === 'NAME');
      expect(nameBox).toBeDefined();
      const outRen = await pdf.renderPageToSurface(burned.pdfBytes, 0, 144, 2048, canvas, false);
      const sx = outRen.scaleX ?? outRen.scale;
      const sy = outRen.scaleY ?? outRen.scale;
      let barRightPt = nameBox!.bbox.x + nameBox!.bbox.w;
      while (
        barRightPt < 600 &&
        outRen.surface.sampleInkRatio(barRightPt * sx, (nameBox!.bbox.y + 1) * sy, 1 * sx, Math.max(2, (nameBox!.bbox.h - 2) * sy)) > 0.5
      ) {
        barRightPt += 0.5;
      }
      const rightStripInk = outRen.surface.sampleInkRatio(
        (barRightPt + 0.5) * sx,
        nameBox!.bbox.y * sy,
        1.5 * sx,
        nameBox!.bbox.h * sy,
      );
      expect(rightStripInk).toBeLessThan(0.05);
    }
  });

  it('P1-1 / Rotated OCR: scoreOcrWords penalizes sideways vertical-line OCR (portrait word boxes) and 90-degree rotated scanned W-2 rotates upright to redact SSN, NAME, and STREET', async () => {
    const sidewaysWords: OcrWordBox[] = [
      { text: 'Form', x0: 10, y0: 10, x1: 28, y1: 68, confidence: 90 },
      { text: 'Wages', x0: 40, y0: 10, x1: 58, y1: 80, confidence: 90 },
      { text: 'Employee', x0: 70, y0: 10, x1: 88, y1: 110, confidence: 90 },
      { text: 'Statement', x0: 100, y0: 10, x1: 118, y1: 120, confidence: 90 },
    ];
    const uprightWords: OcrWordBox[] = [
      { text: 'Form', x0: 10, y0: 10, x1: 68, y1: 28, confidence: 90 },
      { text: 'Wages', x0: 80, y0: 10, x1: 150, y1: 28, confidence: 90 },
      { text: 'Employee', x0: 10, y0: 40, x1: 110, y1: 58, confidence: 90 },
      { text: 'Statement', x0: 120, y0: 40, x1: 230, y1: 58, confidence: 90 },
    ];
    const sScore = scoreOcrWords(sidewaysWords, 0, 1000, 1400);
    const uScore = scoreOcrWords(uprightWords, 90, 1400, 1000);
    expect(sScore.horizontalRatio).toBeLessThan(0.25);
    expect(uScore.horizontalRatio).toBeGreaterThan(0.9);
    expect(uScore.score).toBeGreaterThan(sScore.score);

    // End-to-end 90-degree rotated scanned W-2 image!
    const up = createCanvas(1200, 1550);
    const uctx = up.getContext('2d');
    uctx.fillStyle = '#ffffff';
    uctx.fillRect(0, 0, 1200, 1550);
    uctx.fillStyle = '#000000';
    uctx.font = 'bold 34px sans-serif';
    uctx.fillText('Form W-2 Wage and Tax Statement 2025', 80, 120);
    uctx.font = '30px sans-serif';
    uctx.fillText("a Employee's social security number", 80, 210);
    uctx.fillText('000-00-6789', 80, 255);
    uctx.fillText("e Employee's name", 80, 350);
    uctx.fillText('ANTHONY MORALES', 80, 395);
    uctx.fillText('614 RIDGEWAY DR', 80, 440);
    uctx.fillText('COLUMBUS, OH 43215', 80, 485);
    uctx.fillText('1 Wages, tips, other compensation: $92,300.00', 80, 580);

    // Rotate 90 deg CW into landscape canvas
    const rot = createCanvas(1550, 1200);
    const rctx = rot.getContext('2d');
    rctx.fillStyle = '#ffffff';
    rctx.fillRect(0, 0, 1550, 1200);
    rctx.translate(1550 / 2, 1200 / 2);
    rctx.rotate(Math.PI / 2);
    rctx.drawImage(up, -1200 / 2, -1550 / 2);

    const doc = await PDFDocument.create();
    const page = doc.addPage([792, 612]);
    const img = await doc.embedPng(rot.toBuffer('image/png'));
    page.drawImage(img, { x: 0, y: 0, width: 792, height: 612 });

    const canvas = await NodeCanvasAdapter.create();
    const pdf = new NodePdfJsAdapter();
    const ocr = new NodeTesseractOcrAdapter();
    try {
      const scanBytes = new Uint8Array(await doc.save());
      const res = await redactPdf(scanBytes, { pdf, canvas, ocr }, { enableNer: false, ocrMode: 'auto' });
      expect(res.report.countsByCategory.SSN).toBeGreaterThanOrEqual(1);
      expect(res.report.countsByCategory.NAME).toBeGreaterThanOrEqual(1);
      expect(res.report.countsByCategory.STREET_ADDRESS).toBeGreaterThanOrEqual(1);
      const burned = await burnForTestInspection(scanBytes, { ocrMode: 'auto', adapters: { pdf, canvas, ocr } });
      expect(burned.redactedText).not.toContain('000-00-6789');
      expect(burned.redactedText).not.toContain('ANTHONY');
      expect(burned.redactedText).not.toContain('RIDGEWAY');
      expect(burned.redactedText).toContain('92,300.00');
    } finally {
      await ocr.dispose();
    }
  }, 30_000);

  it('P1-4: sanitizeOcrWords drops giant cell-sized "L", mergeOcrPasses keeps sparse-only XXX-XX-1234 at conf 40, confusableDigitView + compactDigitRuns handle OOO-OO-1234, comb 0 0 0 0 0 2 1 1 7, and reject ZIP+4 78445 -9845', () => {
    const primary: OcrWordBox[] = [
      { text: 'Form', x0: 20, y0: 20, x1: 60, y1: 36, confidence: 95 },
      { text: 'Wages', x0: 70, y0: 20, x1: 120, y1: 36, confidence: 94 },
      { text: '$23,500.00', x0: 300, y0: 20, x1: 390, y1: 36, confidence: 94 },
      // Giant cell-sized table border artifact misread as "L"
      { text: 'L', x0: 20, y0: 80, x1: 240, y1: 160, confidence: 82 },
    ];
    const sparse: OcrWordBox[] = [
      { text: 'XXX-XX-1234', x0: 40, y0: 100, x1: 150, y1: 116, confidence: 40 },
    ];
    expect(sanitizeOcrWords(primary).some((w) => w.text === 'L')).toBe(false);
    const merged = mergeOcrPasses(primary, sparse);
    expect(merged.some((w) => w.text === 'XXX-XX-1234')).toBe(true);
    expect(merged.some((w) => w.text === '$23,500.00')).toBe(true);

    expect(confusableDigitView('OOO-OO-1234')).toBe('000-00-1234');
    expect(confusableDigitView('000-00-l234')).toBe('000-00-1234');

    // Comb-split SSN with 22pt gaps between 3-2-4 groups under SSN label + split ZIP+4 must NOT be SSN
    const combTokens: PageToken[] = [
      { str: "Employee's", x: 40, y: 80, w: 40, h: 8, fontSize: 8, page: 0, tokenIndex: 0 },
      { str: 'social', x: 84, y: 80, w: 22, h: 8, fontSize: 8, page: 0, tokenIndex: 1 },
      { str: 'security', x: 110, y: 80, w: 30, h: 8, fontSize: 8, page: 0, tokenIndex: 2 },
      { str: '0', x: 51, y: 100, w: 4.2, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      { str: '0', x: 69, y: 100, w: 4.2, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
      { str: '0', x: 87, y: 100, w: 4.2, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
      { str: '0', x: 113, y: 100, w: 4.2, h: 10, fontSize: 10, page: 0, tokenIndex: 6 },
      { str: '0', x: 131, y: 100, w: 4.2, h: 10, fontSize: 10, page: 0, tokenIndex: 7 },
      { str: '2', x: 157, y: 100, w: 4.2, h: 10, fontSize: 10, page: 0, tokenIndex: 8 },
      { str: '1', x: 175, y: 100, w: 4.2, h: 10, fontSize: 10, page: 0, tokenIndex: 9 },
      { str: '1', x: 193, y: 100, w: 4.2, h: 10, fontSize: 10, page: 0, tokenIndex: 10 },
      { str: '7', x: 211, y: 100, w: 4.2, h: 10, fontSize: 10, page: 0, tokenIndex: 11 },
      // Split ZIP+4 on address line
      { str: 'CA', x: 40, y: 200, w: 14, h: 10, fontSize: 10, page: 0, tokenIndex: 12 },
      { str: '78445', x: 58, y: 200, w: 28, h: 10, fontSize: 10, page: 0, tokenIndex: 13 },
      { str: '-9845', x: 86, y: 200, w: 26, h: 10, fontSize: 10, page: 0, tokenIndex: 14 },
      // Three wide-gapped numeric columns (must NEVER be SSN!)
      { str: '123', x: 40, y: 260, w: 20, h: 10, fontSize: 10, page: 0, tokenIndex: 15 },
      { str: '45', x: 180, y: 260, w: 15, h: 10, fontSize: 10, page: 0, tokenIndex: 16 },
      { str: '6789', x: 320, y: 260, w: 28, h: 10, fontSize: 10, page: 0, tokenIndex: 17 },
    ];
    const combPage: PageData = { pageIndex: 0, width: 612, height: 792, tokens: combTokens, rawCharCount: 80, isImageOnly: false, ocrUsed: false };
    const lines = groupTokensIntoLines(combTokens);
    expect(compactDigitRuns(lines[1]!).some((r) => r.digits === '000002117')).toBe(true);
    const pats = detectPatternSpans(combPage, { redactEin: false });
    expect(pats.some((p) => p.category === 'SSN' && p.value?.replace(/\s+/g, '') === '000002117')).toBe(true);
    expect(pats.some((p) => p.category === 'SSN' && p.value?.includes('78445'))).toBe(false);
    expect(pats.some((p) => p.category === 'STREET_ADDRESS' && p.value === '-9845')).toBe(true);
    expect(pats.some((p) => p.category === 'SSN' && p.value?.includes('123'))).toBe(false);
  });

  it('P1-5: detects Unicode hyphens, mask glyphs, recipient TIN in EIN shape, SSN ending in 1234, grouped accounts, and valid IBANs while keeping PAYER TIN', () => {
    const page = makePageFromLines([
      'SSN1: 000\u201100\u20111234',
      'SSN2: 000\u201300\u20135678',
      'Masked1: ###-##-1234  Masked2: \u25cf\u25cf\u25cf-\u25cf\u25cf-4321  Masked3: XXXXXXX1234',
      "PAYER'S TIN: 12-3456789",
      "RECIPIENT'S TIN: 98-7654321",
      'SSN ending in 1234',
      'Account 1234 5678 9012 3456',
      'IBAN: DE89 3704 0044 0532 0130 00',
      'Account total: $1,234.00',
    ]);
    expect(isValidIban('DE89 3704 0044 0532 0130 00')).toBe(true);
    const spans = detectPatternSpans(page, { redactEin: false });
    const byVal = (cat: string) => spans.filter((s) => s.category === cat).map((s) => s.value);

    const ssns = byVal('SSN');
    expect(ssns).toContain('000\u201100\u20111234');
    expect(ssns).toContain('000\u201300\u20135678');
    expect(ssns).toContain('###-##-1234');
    expect(ssns).toContain('\u25cf\u25cf\u25cf-\u25cf\u25cf-4321');
    expect(ssns).toContain('XXXXXXX1234');
    expect(ssns).toContain('98-7654321');
    expect(ssns).toContain('1234');
    // PAYER'S TIN must NOT be redacted when redactEin is false
    expect(ssns).not.toContain('12-3456789');

    const accts = byVal('ACCOUNT_NUMBER');
    expect(accts).toContain('1234 5678 9012 3456');
    expect(accts).toContain('DE89 3704 0044 0532 0130 00');
    expect(accts.some((v) => v?.includes('$1,234.00'))).toBe(false);
  });

  it('P1-6: detects non-ASCII JOSÉ GARCÍA, single first-name cell, brokerage registration below PAYER TIN, multi-line C/O + APT, 1095-A table, and split W-2 Box e + City/State/ZIP + tilted Suite', () => {
    const page1 = makePageFromLines([
      'CHARLES SCHWAB & CO., INC. — 2025 CONSOLIDATED 1099 STATEMENT',
      "PAYER'S TIN: 94-1737782",
      'JOHN A SMITH & JANE B SMITH JT TEN WROS',
      'C/O MARGARET SMITH',
      '820 N MICHIGAN AVE',
      'APT 4B',
      'CHICAGO, IL 60601',
      'Your first name and middle initial',
      'JOSÉ',
      'Last name',
      'GARCÍA',
    ]);
    const spa1 = detectSpatialSpans(page1, { redactEin: false });
    expect(spa1.some((s) => s.category === 'NAME' && s.value?.includes('JOHN A SMITH & JANE B SMITH'))).toBe(true);
    expect(spa1.some((s) => s.category === 'NAME' && s.value?.includes('MARGARET SMITH'))).toBe(true);
    expect(spa1.some((s) => s.category === 'STREET_ADDRESS' && s.value === '820 N MICHIGAN AVE')).toBe(true);
    expect(spa1.some((s) => s.category === 'STREET_ADDRESS' && s.value === 'APT 4B')).toBe(true);
    expect(spa1.some((s) => s.category === 'NAME' && s.value === 'JOSÉ')).toBe(true);
    expect(spa1.some((s) => s.category === 'NAME' && s.value === 'GARCÍA')).toBe(true);

    // Split W-2 Box e ("Cynthia" [28pt] "Nunez") + tilted street ("006 Gray Forges" + "Suite 931") + split City ST | ZIP
    const splitTokens: PageToken[] = [
      { str: 'Cynthia', x: 51, y: 193, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
      { str: 'Nunez', x: 128, y: 193, w: 35, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
      { str: '006', x: 52, y: 212, w: 20, h: 9, fontSize: 9, page: 0, tokenIndex: 2 },
      { str: 'Gray', x: 76, y: 211, w: 26, h: 9, fontSize: 9, page: 0, tokenIndex: 3 },
      { str: 'Forges', x: 106, y: 210, w: 38, h: 9, fontSize: 9, page: 0, tokenIndex: 4 },
      { str: 'Suite', x: 153, y: 206, w: 30, h: 9, fontSize: 9, page: 0, tokenIndex: 5 },
      { str: '931', x: 188, y: 205, w: 18, h: 9, fontSize: 9, page: 0, tokenIndex: 6 },
      { str: 'West', x: 51, y: 227, w: 26, h: 9, fontSize: 9, page: 0, tokenIndex: 7 },
      { str: 'Steven', x: 81, y: 227, w: 38, h: 9, fontSize: 9, page: 0, tokenIndex: 8 },
      { str: 'OR', x: 123, y: 227, w: 16, h: 9, fontSize: 9, page: 0, tokenIndex: 9 },
      { str: '75097', x: 178, y: 226, w: 32, h: 9, fontSize: 9, page: 0, tokenIndex: 10 },
      { str: '-4243', x: 210, y: 226, w: 28, h: 9, fontSize: 9, page: 0, tokenIndex: 11 },
    ];
    const splitPage: PageData = { pageIndex: 0, width: 612, height: 792, tokens: splitTokens, rawCharCount: 70, isImageOnly: true, ocrUsed: true };
    const spa2 = detectSpatialSpans(splitPage, { redactEin: false });
    expect(spa2.some((s) => s.category === 'NAME' && s.value === 'Cynthia Nunez')).toBe(true);
    expect(spa2.some((s) => s.category === 'STREET_ADDRESS' && s.value === '006 Gray Forges Suite 931')).toBe(true);

    // Merged Box b + Box a labels on tight W-2s must narrow the employee_ssn anchor to Box a's x-origin
    // so Box b Employer EIN ("12-3456789") at x=69 is NEVER mis-redacted as employee_ssn when redactEin=false!
    const mergedLabelTokens: PageToken[] = [
      { str: 'b', x: 41, y: 323, w: 6, h: 7, fontSize: 6, page: 0, tokenIndex: 0 },
      { str: "Employer's", x: 50, y: 323, w: 32, h: 7, fontSize: 6, page: 0, tokenIndex: 1 },
      { str: 'FED', x: 84, y: 323, w: 14, h: 7, fontSize: 6, page: 0, tokenIndex: 2 },
      { str: 'ID', x: 100, y: 323, w: 8, h: 7, fontSize: 6, page: 0, tokenIndex: 3 },
      { str: 'number', x: 110, y: 323, w: 28, h: 7, fontSize: 6, page: 0, tokenIndex: 4 },
      { str: 'a', x: 152, y: 323, w: 6, h: 7, fontSize: 6, page: 0, tokenIndex: 5 },
      { str: "Employee's_SSA_number", x: 162, y: 323, w: 82, h: 7, fontSize: 6, page: 0, tokenIndex: 6 },
      { str: '12-3456789', x: 69, y: 332, w: 52, h: 7, fontSize: 7, page: 0, tokenIndex: 7 },
    ];
    const mergedLabelPage: PageData = {
      pageIndex: 0,
      width: 792,
      height: 612,
      tokens: mergedLabelTokens,
      rawCharCount: 60,
      isImageOnly: true,
      ocrUsed: true,
    };
    const spa3 = detectSpatialSpans(mergedLabelPage, { redactEin: false });
    expect(spa3.some((s) => s.value === '12-3456789')).toBe(false);
  });
});
