import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, PDFName, PDFString, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { NodeCanvasAdapter } from '../src/cli/canvasAdapter.ts';
import { NodePdfJsAdapter, redactPdfBufferNode } from '../src/cli/index.ts';
import { NodeTesseractOcrAdapter } from '../src/cli/ocrAdapter.ts';
import { computeAssurance } from '../src/core/assurance.ts';
import { reconcileOutputAudit } from '../src/core/ledger.ts';
import { auditOutputPixels, inspectOutputDocument } from '../src/core/outputWitness.ts';
import { asRasterBBox } from '../src/core/geometry.ts';
import { buildInkMask, componentsStraddling, INK_LUMA_THRESHOLD } from '../src/core/inkMap.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import { detectProtectedSpans, enforceZeroCorruption, isValidIsin } from '../src/core/protect.ts';
import type { OcrAdapter, OcrWordBox, PageData, RedactionSpan } from '../src/core/types.ts';
import { burnForTestInspection } from './helpers/burnInspect.ts';
import { createSyntheticThreeUpW2Pdf } from './helpers/syntheticPdfs.ts';

describe('Coordinate-space safety, audit closure, detection-only AcroForm /V, and 3-up W-2 hairline borders', () => {
  it('180-degree rotated scan with off-center 2D barcode covers the ACTUAL barcode pixels (no double-unrotation)', async () => {
    // Draw upright W-2 content + off-center 2D barcode in the top-left corner, then rotate 180 deg!
    const wPx = 1224;
    const hPx = 1584;
    const up = createCanvas(wPx, hPx);
    const uctx = up.getContext('2d');
    uctx.fillStyle = '#ffffff';
    uctx.fillRect(0, 0, wPx, hPx);
    uctx.fillStyle = '#000000';
    uctx.font = 'bold 34px sans-serif';
    uctx.fillText('Form W-2 Wage and Tax Statement 2025', 80, 120);
    uctx.font = '30px sans-serif';
    uctx.fillText("a Employee's social security number", 80, 220);
    uctx.fillText('000-00-6789', 80, 265);
    uctx.fillText('1 Wages, tips, other compensation: $92,300.00', 80, 360);

    // Draw synthetic 2D barcode module grid in top-right of upright page (x=900..1080, y=80..200 px -> 450..540, 40..100 pt)
    // After 180-deg rotation into the scan raster, this lands in bottom-left (x=72..162, y=692..752 pt).
    const mod = 4;
    for (let ry = 0; ry < 30; ry += 1) {
      for (let rx = 0; rx < 45; rx += 1) {
        if (((rx * 17 + ry * 31 + ((rx * ry) >> 1) + ((rx + ry) >> 2)) & 1) === 0) {
          uctx.fillRect(900 + rx * mod, 80 + ry * mod, mod, mod);
        }
      }
    }

    const rot = createCanvas(wPx, hPx);
    const rctx = rot.getContext('2d');
    rctx.fillStyle = '#ffffff';
    rctx.fillRect(0, 0, wPx, hPx);
    rctx.translate(wPx / 2, hPx / 2);
    rctx.rotate(Math.PI);
    rctx.drawImage(up, -wPx / 2, -hPx / 2);

    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const img = await doc.embedPng(rot.toBuffer('image/png'));
    page.drawImage(img, { x: 0, y: 0, width: 612, height: 792 });

    const canvas = await NodeCanvasAdapter.create();
    const pdf = new NodePdfJsAdapter();
    const ocr = new NodeTesseractOcrAdapter();
    try {
      const scanBytes = new Uint8Array(await doc.save());
      const res = await redactPdf(
        scanBytes,
        { pdf, canvas, ocr },
        { enableNer: false, ocrMode: 'auto', verifyOutputPixels: false },
      );

      expect(res.withheld).toBe(true);
      expect(res.report.countsByCategory.BARCODE).toBeGreaterThanOrEqual(1);
      expect(res.report.countsByCategory.SSN).toBeGreaterThanOrEqual(1);

      // Render serialized output PDF and verify the ACTUAL barcode location (bottom-left in raster coords: x=72..162, y=692..752 pt)
      // is solidly burned black (>0.78 ink), NOT left unredacted while painting the opposite top-right corner!
      const burned = await burnForTestInspection(scanBytes, { enableNer: false, ocrMode: 'auto', adapters: { pdf, canvas, ocr } });
      const outRen = await pdf.renderPageToSurface(burned.pdfBytes, 0, 144, 2048, canvas, false);
      const sx = outRen.scaleX ?? outRen.scale;
      const sy = outRen.scaleY ?? outRen.scale;
      const actualBarcodeInk = outRen.surface.sampleInkRatio(76 * sx, 696 * sy, 80 * sx, 50 * sy);
      const wrongCornerInk = outRen.surface.sampleInkRatio(454 * sx, 44 * sy, 80 * sx, 50 * sy);
      expect(actualBarcodeInk).toBeGreaterThan(0.78);
      expect(wrongCornerInk).toBeLessThan(0.1);
    } finally {
      await ocr.dispose();
    }
  }, 40_000);

  it('invisible AcroForm /V export value and stale /V never leak into rebuilt PDF text layer or redactedText', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form 1040 U.S. Individual Income Tax Return 2025', { x: 40, y: 740, size: 12, font });
    page.drawText("a Employee's social security number", { x: 40, y: 700, size: 9, font });
    page.drawText('000-00-1234', { x: 40, y: 684, size: 10, font });
    page.drawText('Box 1 Wages: $102,400.00', { x: 300, y: 700, size: 10, font });

    const form = doc.getForm();
    // Choice/dropdown-like field: visible /AP displays "Checking", while /V carries a hidden private value!
    const choiceField = form.createTextField('refund_acct_type');
    choiceField.setText('Checking');
    choiceField.addToPage(page, { x: 40, y: 610, width: 160, height: 20 });
    form.updateFieldAppearances(font);
    choiceField.acroField.dict.set(PDFName.of('V'), PDFString.of('HIDDEN_EXPORT_ACCT_998877'));

    // Stale /V text field: visible /AP shows "000-00-6677", while /V holds an unrelated unredacted secret!
    const staleField = form.createTextField('stale_widget');
    staleField.setText('000-00-6677');
    staleField.addToPage(page, { x: 40, y: 560, width: 160, height: 20 });
    form.updateFieldAppearances(font);
    staleField.acroField.dict.set(PDFName.of('V'), PDFString.of('STALE_V_SECRET_554433'));

    const bytes = new Uint8Array(await doc.save());

    for (const ocrMode of ['auto', 'never'] as const) {
      const res = await redactPdfBufferNode(bytes, {
        enableNer: false,
        ocrMode,
        verifyOutputPixels: false,
      });
      expect(res.withheld).toBe(true);
      const { extractedText: outText, redactedText } = await burnForTestInspection(bytes, { enableNer: false, ocrMode });
      expect(redactedText, `ocrMode=${ocrMode} leaked /V export value`).not.toContain('HIDDEN_EXPORT_ACCT_998877');
      expect(outText, `ocrMode=${ocrMode} leaked /V export value into PDF text`).not.toContain('HIDDEN_EXPORT_ACCT_998877');
      expect(redactedText, `ocrMode=${ocrMode} leaked stale /V`).not.toContain('STALE_V_SECRET_554433');
      expect(outText, `ocrMode=${ocrMode} leaked stale /V into PDF text`).not.toContain('STALE_V_SECRET_554433');
      expect(outText).toContain('$102,400.00');
      if (ocrMode === 'auto') {
        expect(outText).toContain('Checking');
      }
    }
  }, 30_000);

  it('ISIN-shaped brokerage account is redacted while valid security ISIN survives, and pass-1 vetoes are preserved in rejectedProtectedCount', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Charles Schwab & Co., Inc. - Consolidated Form 1099-B (2025)', { x: 36, y: 750, size: 11, font });
    page.drawText("RECIPIENT'S TIN: 000-00-1234", { x: 36, y: 720, size: 10, font });
    page.drawText("RECIPIENT'S name: ALEXANDER J VANCE", { x: 36, y: 702, size: 10, font });
    // 12-char ISIN-shaped brokerage account number (not a valid ISIN Luhn, AND under Account Number anchor!)
    page.drawText('Account Number: US1234567890', { x: 36, y: 684, size: 10, font });
    // Real ISO 6166 valid Apple ISIN in a holdings table (must survive!)
    page.drawText('ISIN US0378331005  AAPL  125.5000  01/15/2025  $28,450.25', { x: 36, y: 640, size: 10, font });

    const isinBytes = new Uint8Array(await doc.save());
    const res = await redactPdfBufferNode(isinBytes, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(res.withheld).toBe(true);
    const { extractedText: outText, redactedText } = await burnForTestInspection(isinBytes, { enableNer: false, ocrMode: 'never' });
    expect(outText).not.toContain('US1234567890');
    expect(redactedText).not.toContain('US1234567890');
    expect(outText).toContain('US0378331005');
    expect(outText).toContain('$28,450.25');

    // ISO 6166 Luhn unit check + conservation `found === burned + rejected + unverified`
    expect(isValidIsin('US0378331005')).toBe(true);
    expect(isValidIsin('US1234567890')).toBe(false);
    const protPage: PageData = {
      pageIndex: 0,
      width: 612,
      height: 792,
      rawCharCount: 40,
      isImageOnly: false,
      ocrUsed: false,
      tokens: [
        { str: '$94,200.00', x: 40, y: 100, w: 60, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '000-00-1234', x: 99.5, y: 100, w: 60, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '000-00-5678', x: 240, y: 100, w: 60, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
      ],
    };
    const protSpans = detectProtectedSpans(protPage);
    const cands: RedactionSpan[] = [
      { id: 'c0', page: 0, category: 'NAME', bbox: { x: 40, y: 100, w: 60, h: 10 }, confidence: 0.9, source: 'ner', tokenIndices: [0], value: '$94,200.00' },
      { id: 'c1', page: 0, category: 'SSN', bbox: { x: 99.5, y: 100, w: 60, h: 10 }, confidence: 0.98, source: 'pattern', tokenIndices: [1], value: '000-00-1234' },
      { id: 'c2', page: 0, category: 'SSN', bbox: { x: 240, y: 100, w: 60, h: 10 }, confidence: 0.98, source: 'pattern', tokenIndices: [2], value: '000-00-5678' },
    ];
    const filt = enforceZeroCorruption(cands, protSpans, new Map([[0, protPage.tokens]]));
    expect(filt.accounting).toEqual({ found: 3, burned: 1, rejected: 1, unverified: 1 });
    expect(filt.accounting.found).toBe(filt.accounting.burned + filt.accounting.rejected + filt.accounting.unverified);

    // End-to-end pass-1 veto preservation: SSN whose box overlaps a hard-protected dollar records rejectedProtectedCount >= 1
    const overlapDoc = await PDFDocument.create();
    const op = overlapDoc.addPage([612, 792]);
    const oFont = await overlapDoc.embedFont(StandardFonts.Helvetica);
    op.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font: oFont });
    op.drawText('000-00-1234', { x: 40, y: 684, size: 10, font: oFont });
    op.drawText('$94,200.00', { x: 90, y: 684, size: 10, font: oFont });
    const overlapRes = await redactPdfBufferNode(new Uint8Array(await overlapDoc.save()), {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(overlapRes.report.rejectedProtectedCount).toBeGreaterThanOrEqual(1);
    expect(overlapRes.report.assurance.reasons.some((r) => r.code === 'IDENTIFIER_REJECTED_BY_PROTECTION')).toBe(true);
  });

  it('0 OCR tokens on non-blank burned page produces unverified verdict (blocking green badge) and audit catches residual ACCOUNT_NUMBER', async () => {
    // 1. 0 OCR tokens on non-blank page -> verdict === 'unverified', assurance.level === 'review' (never 'verified')
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font });
    page.drawText("a Employee's social security number", { x: 40, y: 700, size: 9, font });
    page.drawText('000-00-1234', { x: 40, y: 684, size: 10, font });
    page.drawText("e Employee's name", { x: 40, y: 650, size: 9, font });
    page.drawText('ALEXANDER J VANCE', { x: 40, y: 634, size: 10, font });
    page.drawText('742 EVERGREEN TERRACE', { x: 40, y: 618, size: 10, font });
    page.drawText('SEATTLE, WA 98101', { x: 40, y: 602, size: 10, font });
    page.drawText('Box 1 Wages: $104,500.00', { x: 300, y: 684, size: 10, font });

    const blankOcr: OcrAdapter = {
      recognizePage: async () => [],
      recognizePng: async () => [],
    };
    const canvas = await NodeCanvasAdapter.create();
    const pdf = new NodePdfJsAdapter();
    const res = await redactPdf(
      new Uint8Array(await doc.save()),
      { pdf, canvas, ocr: blankOcr },
      { enableNer: false, ocrMode: 'never', verifyOutputPixels: true },
    );
    expect(res.report.selfAudit.verdict).toBe('unverified');
    expect(res.report.assurance.level).toBe('review');
    // Even with NER loaded, verdict === 'unverified' MUST block the green 'verified' badge!
    const assuranceWithNer = computeAssurance({
      ...res.report,
      nerStatus: 'loaded',
    });
    expect(assuranceWithNer.level).toBe('review');
    expect(assuranceWithNer.reasons.some((r) => r.code === 'UNREAD_REGIONS')).toBe(true);

    // 1b. Partial OCR on a non-blank scan (reads top heading, misses separate printed field) flags UNREAD_REGIONS
    const scanCanvas = createCanvas(1224, 1584);
    const sctx = scanCanvas.getContext('2d');
    sctx.fillStyle = '#ffffff';
    sctx.fillRect(0, 0, 1224, 1584);
    sctx.fillStyle = '#000000';
    sctx.font = 'bold 34px sans-serif';
    sctx.fillText('Form W-2 Wage and Tax Statement 2025', 80, 120);
    sctx.font = '30px sans-serif';
    sctx.fillText('742 EVERGREEN TERRACE', 80, 900);
    const scanDoc = await PDFDocument.create();
    const scanPage = scanDoc.addPage([612, 792]);
    scanPage.drawImage(await scanDoc.embedPng(scanCanvas.toBuffer('image/png')), { x: 0, y: 0, width: 612, height: 792 });
    const partialOcr: OcrAdapter = {
      recognizePage: async (): Promise<readonly OcrWordBox[]> => [
        { text: 'Form', x0: 80, y0: 90, x1: 180, y1: 130, confidence: 94 },
        { text: 'W-2', x0: 190, y0: 90, x1: 260, y1: 130, confidence: 94 },
        { text: 'Statement', x0: 270, y0: 90, x1: 450, y1: 130, confidence: 94 },
      ],
    };
    const partialRes = await redactPdf(
      new Uint8Array(await scanDoc.save()),
      { pdf, canvas, ocr: partialOcr },
      { enableNer: false, ocrMode: 'auto', verifyOutputPixels: false },
    );
    expect(partialRes.report.coverage[0]?.unexplained).toBeGreaterThanOrEqual(1);
    expect(partialRes.report.assurance.reasons.some((r) => r.code === 'UNREAD_REGIONS')).toBe(true);

    // 2. runSelfAudit catches residual ACCOUNT_NUMBER in rebuilt text layer
    const acctDoc = await PDFDocument.create();
    acctDoc.setProducer('');
    acctDoc.setCreator('');
    acctDoc.setAuthor('');
    acctDoc.setTitle('');
    acctDoc.setSubject('');
    acctDoc.setKeywords([]);
    const ap = acctDoc.addPage([612, 792]);
    const aFont = await acctDoc.embedFont(StandardFonts.Helvetica);
    ap.drawText('Account Number: 8421-9034-7712', { x: 40, y: 700, size: 11, font: aFont });
    const acctBytes = new Uint8Array(await acctDoc.save({ useObjectStreams: false }));
    const acctInspect = await inspectOutputDocument(acctBytes, false, pdf);
    const audit = reconcileOutputAudit(acctInspect, [], [], {
      visualBarsVerified: true,
      barStraddleClean: true,
      pixelVerificationRun: true,
    });
    expect(audit.passed).toBe(false);
    expect(audit.verdict).toBe('fail');
    expect(audit.residualPatternCount).toBeGreaterThanOrEqual(1);

    // 3. auditOutputPixels catches residual ACCOUNT_NUMBER on burned pixels
    const rendered = await pdf.renderPageToSurface(acctBytes, 0, 200, 4096, canvas, false);
    const mockAcctOcr: OcrAdapter = {
      recognizePage: async (): Promise<readonly OcrWordBox[]> => [
        { text: 'Account', x0: 80, y0: 200, x1: 180, y1: 230, confidence: 95 },
        { text: 'Number:', x0: 190, y0: 200, x1: 290, y1: 230, confidence: 95 },
        { text: '8421-9034-7712', x0: 300, y0: 200, x1: 500, y1: 230, confidence: 95 },
      ],
    };
    const pxVerify = await auditOutputPixels(
      [{ pageIndex: 0, surface: rendered.surface, pageWidth: rendered.pageWidth, pageHeight: rendered.pageHeight, scaleX: rendered.scale, scaleY: rendered.scale, dpi: 200 }],
      mockAcctOcr,
      { redactEin: false },
    );
    expect(pxVerify.findings.some((f) => f.category === 'ACCOUNT_NUMBER')).toBe(true);
  });

  it('componentsStraddling ignores 1-2px box-grid hairlines (incl. L-corners) while catching real straddling glyphs, and 3-up miniature W-2 does not false-block', async () => {
    // Unit test: 1-2px vertical hairline + L-corner border touching a redaction bar must NOT flag as straddling!
    const scale = 4; // ~288 DPI
    const w = 400;
    const h = 200;
    const c = createCanvas(w, h);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#000000';
    // 2px-thick L-corner box hairline border touching the right edge of bar (x=10..40, y=10..22 pt -> px 40..160, 40..88)
    // and extending outward along the horizontal cell wall (real 3-up W-2 cell corner!)
    ctx.fillRect(158, 28, 2, 72); // 2px vertical border inside bar right edge
    ctx.fillRect(158, 70, 26, 2); // 2px horizontal cell divider extending right outside bar!

    const rgba = ctx.getImageData(0, 0, w, h).data;
    const luma = new Uint8Array(w * h);
    for (let i = 0, p = 0; p < luma.length; i += 4, p += 1) {
      luma[p] = (77 * rgba[i]! + 150 * rgba[i + 1]! + 29 * rgba[i + 2]!) >> 8;
    }
    const mask = buildInkMask({ data: luma, width: w, height: h }, INK_LUMA_THRESHOLD);
    const hairlineStraddle = componentsStraddling(mask, w, h, asRasterBBox({ x: 10, y: 10, w: 30, h: 12 }), scale, scale);
    expect(hairlineStraddle).toHaveLength(0);

    // Real glyph straddling the bar edge MUST still be detected!
    ctx.font = 'bold 34px sans-serif';
    ctx.fillText('8', 150, 78);
    const rgba2 = ctx.getImageData(0, 0, w, h).data;
    const luma2 = new Uint8Array(w * h);
    for (let i = 0, p = 0; p < luma2.length; i += 4, p += 1) {
      luma2[p] = (77 * rgba2[i]! + 150 * rgba2[i + 1]! + 29 * rgba2[i + 2]!) >> 8;
    }
    const mask2 = buildInkMask({ data: luma2, width: w, height: h }, INK_LUMA_THRESHOLD);
    const glyphStraddle = componentsStraddling(mask2, w, h, asRasterBBox({ x: 10, y: 10, w: 30, h: 12 }), scale, scale);
    expect(glyphStraddle.length).toBeGreaterThanOrEqual(1);

    // End-to-end dense landscape 3-up miniature W-2 fixture
    const threeUpBytes = await createSyntheticThreeUpW2Pdf();
    const res = await redactPdfBufferNode(threeUpBytes, {
      enableNer: false,
      ocrMode: 'auto',
      verifyOutputPixels: true,
    });
    expect(res.withheld).toBe(true);
    expect(res.report.selfAudit.barStraddleClean).toBe(true);
    expect(res.report.selfAudit.leakedValueCount).toBe(0);
    expect(res.report.selfAudit.residualPatternCount).toBe(0);
    expect(res.report.assurance.level).not.toBe('blocked');
    expect(res.report.countsByCategory.SSN).toBeGreaterThanOrEqual(3);
    expect(res.report.countsByCategory.NAME).toBeGreaterThanOrEqual(3);
    expect(res.report.countsByCategory.STREET_ADDRESS).toBeGreaterThanOrEqual(3);
    const { extractedText: outText } = await burnForTestInspection(threeUpBytes, { enableNer: false, ocrMode: 'auto' });
    expect(outText).not.toContain('000-00-1234');
    expect(outText).not.toContain('ALEXANDER');
    expect(outText).not.toContain('EVERGREEN');
    expect(outText).toContain('$185,400.00');
    expect(outText).toContain('12-3456789');

    // Second-pass re-burn clears block when re-burned output verifies clean on a 3-up W-2
    const reburnDoc = await PDFDocument.load(threeUpBytes);
    const rp = reburnDoc.getPage(0);
    const rFont = await reburnDoc.embedFont(StandardFonts.Helvetica);
    const strip = createCanvas(460, 90);
    const stx = strip.getContext('2d');
    stx.fillStyle = '#ffffff';
    stx.fillRect(0, 0, 460, 90);
    stx.fillStyle = '#000000';
    stx.font = 'bold 28px sans-serif';
    stx.fillText('SSN: 666-00-4321', 12, 56);
    rp.drawImage(await reburnDoc.embedPng(strip.toBuffer('image/png')), { x: 20, y: 120, width: 170, height: 34 });
    // Shifted invisible overlay explains pixels during input scan so pass 1 misses 666-00-4321 and pass-1 pixel verification catches & re-burns it!
    rp.drawText('Box Ref 999999999999', { x: 20, y: 130, size: 14, font: rFont, opacity: 0 });
    const canvas = await NodeCanvasAdapter.create();
    const pdf = new NodePdfJsAdapter();
    const ocr = new NodeTesseractOcrAdapter();
    try {
      const reburnRes = await redactPdf(
        new Uint8Array(await reburnDoc.save()),
        { pdf, canvas, ocr },
        { enableNer: false, ocrMode: 'never', verifyOutputPixels: true },
      );
      expect(reburnRes.report.selfAudit.pixelReburnCount).toBe(1);
      expect(reburnRes.report.selfAudit.residualPixelFindings).toBe(0);
      expect(reburnRes.report.countsByCategory.SSN).toBeGreaterThanOrEqual(4);
      expect(reburnRes.verdict).toBe('blocked');
      expect(reburnRes.withheld).toBe(true);
    } finally {
      await ocr.dispose();
    }
  }, 45_000);
});
