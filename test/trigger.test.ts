import { createCanvas } from '@napi-rs/canvas';
import { PDFArray, PDFDocument, PDFName, PDFNumber, PDFString, StandardFonts, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { NodeCanvasAdapter } from '../src/cli/canvasAdapter.ts';
import { NodePdfJsAdapter, redactPdfBufferNode } from '../src/cli/index.ts';
import { NodeTesseractOcrAdapter } from '../src/cli/ocrAdapter.ts';
import { extractAnnotationItems } from '../src/core/annotations.ts';
import {
  detectBarcodeRegions,
  findUnexplainedGlyphClusters,
  INK_LUMA_THRESHOLD,
  buildInkMask,
} from '../src/core/inkMap.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import { burnForTestInspection } from './helpers/burnInspect.ts';
import { createPartialOutlinedW2Pdf, createSyntheticGridLinesW2Pdf } from './helpers/syntheticPdfs.ts';

describe('P0-1, P0-2, P1-2, P1-3, P1-7: Pixel-first OCR triggers, hidden/annotation filtering, no-JPEG bypass, and 2D barcodes', () => {
  it('P0-1 unit: findUnexplainedGlyphClusters returns 0 for a 100-line grid with shaded rects and >= 1 for unexplained glyph polygons', () => {
    const scale = 2; // 144 DPI
    const w = Math.round(612 * scale);
    const h = Math.round(792 * scale);
    const gridCanvas = createCanvas(w, h);
    const gctx = gridCanvas.getContext('2d');
    gctx.fillStyle = '#ffffff';
    gctx.fillRect(0, 0, w, h);
    // Shaded boxes (light grey > 200 and solid wide dark header bar)
    gctx.fillStyle = '#dcdcdc';
    for (let i = 0; i < 20; i += 1) gctx.fillRect(40, 40 + i * 60, 400, 24);
    // 100 grid lines (<= 2pt thick, >= 18pt long)
    gctx.strokeStyle = '#000000';
    gctx.lineWidth = 2;
    for (let i = 0; i < 50; i += 1) {
      gctx.beginPath();
      gctx.moveTo(40, 40 + i * 28);
      gctx.lineTo(w - 40, 40 + i * 28);
      gctx.stroke();
    }
    for (let i = 0; i < 50; i += 1) {
      gctx.beginPath();
      gctx.moveTo(40 + i * 22, 40);
      gctx.lineTo(40 + i * 22, h - 40);
      gctx.stroke();
    }
    const gData = gctx.getImageData(0, 0, w, h).data;
    const gLuma = new Uint8Array(w * h);
    for (let i = 0, p = 0; p < gLuma.length; i += 4, p += 1) {
      gLuma[p] = (77 * gData[i]! + 150 * gData[i + 1]! + 29 * gData[i + 2]!) >> 8;
    }
    const gridResult = findUnexplainedGlyphClusters({ data: gLuma, width: w, height: h }, 612, 792, [], scale, scale);
    expect(gridResult.unexplainedClusters).toHaveLength(0);

    // Now draw an unexplained block of rendered text (simulating outlined glyphs with no text layer)
    gctx.fillStyle = '#000000';
    gctx.font = 'bold 24px sans-serif';
    gctx.fillText('XXX-XX-1234', 80, 120);
    const tData = gctx.getImageData(0, 0, w, h).data;
    const tLuma = new Uint8Array(w * h);
    for (let i = 0, p = 0; p < tLuma.length; i += 4, p += 1) {
      tLuma[p] = (77 * tData[i]! + 150 * tData[i + 1]! + 29 * tData[i + 2]!) >> 8;
    }
    const glyphResult = findUnexplainedGlyphClusters({ data: tLuma, width: w, height: h }, 612, 792, [], scale, scale);
    expect(glyphResult.unexplainedClusters.length).toBeGreaterThanOrEqual(1);
  });

  it('P0-1: partial outlined/rasterized W-2 block (only name/SSN/address rendered as pixels on a 1,000+ digital-char page) triggers region OCR and preserves wages & CA', async () => {
    // Render ONLY the employee SSN/name/address block as a small raster strip (~12% page coverage)
    const strip = createCanvas(900, 320);
    const sctx = strip.getContext('2d');
    sctx.fillStyle = '#ffffff';
    sctx.fillRect(0, 0, 900, 320);
    sctx.fillStyle = '#000000';
    sctx.font = 'bold 34px sans-serif';
    sctx.fillText('XXX-XX-1234', 24, 70);
    sctx.fillText('JORDAN M RIVERA', 24, 155);
    sctx.fillText('742 EVERGREEN TERRACE', 24, 235);
    sctx.fillText('SAN FRANCISCO, CA 94105', 24, 295);

    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form W-2 Wage and Tax Statement 2025 — Digital Instructions and Copy B', { x: 40, y: 745, size: 12, font });
    page.drawText("a Employee's social security number", { x: 40, y: 705, size: 9, font });
    page.drawText('1 Wages, tips, other compensation: $94,200.00', { x: 320, y: 705, size: 10, font });
    page.drawText('15 State: CA', { x: 320, y: 685, size: 10, font });

    // Paste the small ~18%-coverage strip right below Box a/e
    const stripImg = await doc.embedPng(strip.toBuffer('image/png'));
    page.drawImage(stripImg, { x: 40, y: 580, width: 250, height: 112 });

    // Add > 1,000 chars of digital instruction boilerplate so page-level char heuristics would fail open!
    const boilerplate =
      'Notice to Employee. Do you have to file? Refer to the Form 1040 instructions to determine if you are required to file a tax return. Keep Copy C for your records and attach Copy B to your federal income tax return. ';
    for (let i = 0; i < 6; i += 1) {
      page.drawText(`${i + 1}. ${boilerplate.slice(0, 105)}`, { x: 40, y: 460 - i * 18, size: 8, font });
      page.drawText(boilerplate.slice(105), { x: 40, y: 451 - i * 18, size: 8, font });
    }

    const partialBytes = new Uint8Array(await doc.save());
    const res = await redactPdfBufferNode(partialBytes, {
      enableNer: false,
      ocrMode: 'auto',
    });

    expect(res.withheld).toBe(true);
    expect(res.report.ocrPages).toEqual([0]);
    expect(res.report.countsByCategory.SSN).toBeGreaterThanOrEqual(1);
    expect(res.report.countsByCategory.NAME).toBeGreaterThanOrEqual(1);
    expect(res.report.countsByCategory.STREET_ADDRESS).toBeGreaterThanOrEqual(1);
    const { extractedText: outText } = await burnForTestInspection(partialBytes, { enableNer: false, ocrMode: 'auto' });
    expect(outText).not.toContain('XXX-XX-1234');
    expect(outText).not.toContain('JORDAN');
    expect(outText).not.toContain('EVERGREEN');
    expect(outText).toContain('$94,200.00');
    expect(outText).toContain('CA');
  }, 90_000);

  it('partial vector-outlined W-2 (ONLY SSN/name/street drawn as fill or stroke paths on a >1,000-char digital page) triggers region OCR and preserves $94,200.00 & CA', async () => {
    for (const mode of ['fill', 'stroke'] as const) {
      const pdfBytes = await createPartialOutlinedW2Pdf(mode);
      const res = await redactPdfBufferNode(pdfBytes, { enableNer: false, ocrMode: 'auto' });
      expect(res.withheld).toBe(true);
      expect(res.report.ocrPages, `OCR did not trigger for partial ${mode}-outlined W-2`).toEqual([0]);
      expect(res.report.countsByCategory.SSN, `SSN missed for ${mode}`).toBeGreaterThanOrEqual(1);
      expect(res.report.countsByCategory.NAME, `NAME missed for ${mode}`).toBeGreaterThanOrEqual(1);
      expect(res.report.countsByCategory.STREET_ADDRESS, `STREET missed for ${mode}`).toBeGreaterThanOrEqual(1);
      const { extractedText: outText } = await burnForTestInspection(pdfBytes, { enableNer: false, ocrMode: 'auto' });
      expect(outText).not.toContain('XXX-XX-1234');
      expect(outText).not.toContain('JORDAN');
      expect(outText).not.toContain('MAPLE');
      expect(outText).toContain('$94,200.00');
      expect(outText).toContain('CA');
    }
  }, 120_000);

  it('P0-1 zero-false-positive: clean digital grid-lines W-2 still has ocrPages = []', async () => {
    const gridPdf = await createSyntheticGridLinesW2Pdf();
    const res = await redactPdfBufferNode(gridPdf, { enableNer: false, ocrMode: 'auto', verifyOutputPixels: false });
    expect(res.report.ocrPages).toEqual([]);
    expect(res.report.selfAudit.verdict).toBe('unverified');
    expect(res.report.selfAudit.leakedValueCount).toBe(0);
  });

  it('P0-2: /AP-only widget (empty /V) and /AP-mismatch widget (/V differs from visible /AP) are redacted via appearance OCR', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font });
    page.drawText("a Employee's social security number", { x: 40, y: 700, size: 9, font });
    page.drawText('Box 1 Wages: $102,400.00', { x: 300, y: 700, size: 10, font });

    const form = doc.getForm();
    const field = form.createTextField('box_a_val');
    field.setText('000-00-5544');
    field.addToPage(page, { x: 40, y: 672, width: 140, height: 20 });
    form.updateFieldAppearances(font);
    // Wipe /V to empty while leaving the rendered /AP appearance stream showing 000-00-5544!
    field.acroField.dict.set(PDFName.of('V'), PDFString.of(''));

    // Also add a second widget whose /V disagrees with its visible /AP ("900111111" vs "000-00-6677")
    const mismatchField = form.createTextField('box_a_mismatch');
    mismatchField.setText('000-00-6677');
    mismatchField.addToPage(page, { x: 40, y: 636, width: 140, height: 20 });
    form.updateFieldAppearances(font);
    mismatchField.acroField.dict.set(PDFName.of('V'), PDFString.of('900111111'));

    const apBytes = new Uint8Array(await doc.save());
    const res = await redactPdfBufferNode(apBytes, {
      enableNer: false,
      ocrMode: 'auto',
    });
    expect(res.withheld).toBe(true);
    expect(res.report.countsByCategory.SSN).toBeGreaterThanOrEqual(2);
    const { extractedText: outText } = await burnForTestInspection(apBytes, { enableNer: false, ocrMode: 'auto' });
    expect(outText).not.toContain('000-00-5544');
    expect(outText).not.toContain('000-00-6677');
    expect(outText).toContain('$102,400.00');
  }, 90_000);

  it('P0-1: tiled pasted scan (6 tiles, ~22% coverage, 700+ digital chars) triggers region OCR and redacts SSN', async () => {
    const strip = createCanvas(600, 120);
    const sctx = strip.getContext('2d');
    sctx.fillStyle = '#ffffff';
    sctx.fillRect(0, 0, 600, 120);
    sctx.fillStyle = '#000000';
    sctx.font = 'bold 34px sans-serif';
    sctx.fillText('SSN: 000-00-3141', 20, 75);

    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font });
    page.drawText('Box 1 Wages: $78,500.00', { x: 340, y: 740, size: 10, font });
    // Slice the strip into 6 vertical tiles drawn side by side (~40pt wide each)
    for (let t = 0; t < 6; t += 1) {
      const tile = createCanvas(100, 120);
      tile.getContext('2d').drawImage(strip, t * 100, 0, 100, 120, 0, 0, 100, 120);
      const tileImg = await doc.embedPng(tile.toBuffer('image/png'));
      page.drawImage(tileImg, { x: 40 + t * 40, y: 630, width: 40, height: 48 });
    }
    const filler =
      'Notice to Employee. Attach Copy B of Form W-2 to your federal income tax return and retain Copy C for your personal records. ';
    for (let i = 0; i < 6; i += 1) {
      page.drawText(`${i + 1}. ${filler}`, { x: 40, y: 540 - i * 16, size: 8, font });
    }

    const tiledBytes = new Uint8Array(await doc.save());
    const res = await redactPdfBufferNode(tiledBytes, {
      enableNer: false,
      ocrMode: 'auto',
    });
    expect(res.withheld).toBe(true);
    expect(res.report.ocrPages).toEqual([0]);
    expect(res.report.countsByCategory.SSN).toBeGreaterThanOrEqual(1);
    const { extractedText: outText } = await burnForTestInspection(tiledBytes, { enableNer: false, ocrMode: 'auto' });
    expect(outText).not.toContain('000-00-3141');
    expect(outText).toContain('$78,500.00');
  }, 90_000);

  it('P0-2: partial garbled tokens (~4% U+FFFD/PUA chars on a digital page) trigger targeted OCR via per-token untrusted flag', async () => {
    const { hasUntrustedChars } = await import('../src/core/pdfjsExtract.ts');
    const { shouldRunOcrOnPage } = await import('../src/core/ocr.ts');
    expect(hasUntrustedChars('000-00-1234')).toBe(false);
    expect(hasUntrustedChars('J\uFFFDHN')).toBe(true);
    expect(hasUntrustedChars('\uE001\uE002\uE003')).toBe(true);
    expect(hasUntrustedChars('A\u0007B')).toBe(true);

    // Even with 1,200 clean digital chars, a SINGLE untrusted token (<< 25%) MUST trigger OCR!
    const cleanTokens = Array.from({ length: 120 }, (_, i) => ({
      str: 'Instructions',
      x: 40 + (i % 6) * 80,
      y: 80 + Math.floor(i / 6) * 14,
      w: 60,
      h: 9,
      fontSize: 9,
      page: 0,
      tokenIndex: i,
      provenance: 'text' as const,
    }));
    cleanTokens.push({
      str: '\uFFFD\uFFFD\uFFFD-\uFFFD\uFFFD-1234',
      x: 40,
      y: 40,
      w: 70,
      h: 10,
      fontSize: 10,
      page: 0,
      tokenIndex: 120,
      provenance: 'text' as const,
    });
    expect(
      shouldRunOcrOnPage(
        {
          pageIndex: 0,
          width: 612,
          height: 792,
          tokens: cleanTokens,
          rawCharCount: 1450,
          isImageOnly: false,
          ocrUsed: false,
        },
        'auto',
      ),
    ).toBe(true);
  });

  it('P1-2: drops hidden/NoView widgets, sticky-note Popup/Text contents, and white-on-white text drawn directly over a horizontal black grid line while keeping visible FreeText', async () => {
    // Unit check: hidden/NoView annotations & sticky notes dropped, visible FreeText preserved
    const annotRes = extractAnnotationItems(
      [
        { subtype: 'Widget', fieldType: 'Tx', fieldValue: 'SECRET_HIDDEN_NOTE', annotationFlags: 2, rect: [40, 400, 200, 420] },
        { subtype: 'Widget', fieldType: 'Tx', fieldValue: 'SECRET_NOVIEW_NOTE', annotationFlags: 32, rect: [40, 430, 200, 450] },
        { subtype: 'Text', contentsObj: { str: 'call JORDAN about 000-00-1234' }, rect: [40, 460, 60, 480] },
        { subtype: 'Popup', contentsObj: { str: 'SECRET_POPUP_COMMENT' }, rect: [40, 460, 180, 520] },
        { subtype: 'FreeText', contentsObj: { str: 'Note: see Box 1' }, rect: [40, 540, 200, 560], hasAppearance: true },
      ],
      { transform: [1, 0, 0, -1, 0, 792] },
    );
    const annotText = annotRes.items.map((i) => i.str).join(' ');
    expect(annotText).not.toContain('SECRET_HIDDEN_NOTE');
    expect(annotText).not.toContain('SECRET_NOVIEW_NOTE');
    expect(annotText).not.toContain('call JORDAN');
    expect(annotText).not.toContain('SECRET_POPUP_COMMENT');
    expect(annotText).toContain('Note: see Box 1');

    // End-to-end PDF: white-on-white text drawn DIRECTLY ON TOP OF a black horizontal grid rule!
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font });
    page.drawText("a Employee's social security number", { x: 40, y: 700, size: 9, font });
    page.drawText('000-00-1234', { x: 40, y: 684, size: 10, font });
    page.drawText("e Employee's name", { x: 40, y: 650, size: 9, font });
    page.drawText('JORDAN M RIVERA', { x: 40, y: 634, size: 10, font });
    page.drawText('742 EVERGREEN TERRACE', { x: 40, y: 618, size: 10, font });
    page.drawText('SEATTLE, WA 98101', { x: 40, y: 602, size: 10, font });
    page.drawText('Box 1 Wages: $115,000.00', { x: 300, y: 684, size: 10, font });

    // Draw a black horizontal grid line at y = 260, then draw white text directly across it!
    page.drawLine({ start: { x: 36, y: 260 }, end: { x: 576, y: 260 }, thickness: 1, color: rgb(0, 0, 0) });
    page.drawText('SECRET_WHITE_LEAK_TOKEN', { x: 50, y: 258, size: 9, font, color: rgb(1, 1, 1) });

    // Attach a sticky-note Text annotation with PII contents
    const stickyDict = doc.context.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('Text'),
      Rect: PDFArray.withContext(doc.context),
      Contents: PDFString.of('call JORDAN about 000-00-9999'),
    });
    const rectArr = stickyDict.get(PDFName.of('Rect')) as PDFArray;
    rectArr.push(PDFNumber.of(400));
    rectArr.push(PDFNumber.of(200));
    rectArr.push(PDFNumber.of(424));
    rectArr.push(PDFNumber.of(224));
    page.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(stickyDict)]));

    const hiddenBytes = new Uint8Array(await doc.save());
    const res = await redactPdfBufferNode(hiddenBytes, {
      enableNer: false,
      ocrMode: 'auto',
      verifyOutputPixels: false,
    });
    expect(res.withheld).toBe(true);
    expect(res.report.droppedHiddenTokenCount).toBeGreaterThanOrEqual(1);
    const { extractedText: outText, redactedText } = await burnForTestInspection(hiddenBytes, { enableNer: false, ocrMode: 'auto' });
    expect(redactedText).not.toContain('SECRET_WHITE_LEAK_TOKEN');
    expect(redactedText).not.toContain('call JORDAN');
    expect(outText).not.toContain('SECRET_WHITE_LEAK_TOKEN');
    expect(outText).not.toContain('000-00-9999');
    expect(outText).toContain('$115,000.00');
  });

  it('R-2 / P1-2: drops text hidden underneath an opaque dark drawRectangle or solid Square annotation while preserving visible reverse-video and shaded-cell text', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font });
    page.drawText("a Employee's social security number", { x: 40, y: 700, size: 9, font });
    page.drawText('000-00-1234', { x: 40, y: 684, size: 10, font });
    page.drawText("e Employee's name", { x: 40, y: 650, size: 9, font });
    page.drawText('JORDAN M RIVERA', { x: 40, y: 634, size: 10, font });
    page.drawText('742 EVERGREEN TERRACE', { x: 40, y: 618, size: 10, font });
    page.drawText('SEATTLE, WA 98101', { x: 40, y: 602, size: 10, font });
    page.drawText('Box 1 Wages: $115,000.00', { x: 300, y: 684, size: 10, font });

    // 1. Overhanging solid black drawRectangle
    page.drawText('SECRET_UNDER_RECT', { x: 40, y: 420, size: 10, font, color: rgb(0, 0, 0) });
    page.drawRectangle({ x: 32, y: 412, width: 170, height: 22, color: rgb(0, 0, 0) });

    // 2. Tight baseline-to-cap-height black drawRectangle (R-2b exact repro!)
    page.drawText('HIDDENWAGES', { x: 260, y: 420, size: 10, font, color: rgb(0, 0, 0) });
    page.drawRectangle({ x: 256, y: 419, width: 110, height: 9, color: rgb(0, 0, 0) });

    // 3. Tight 1pt-margin black drawRectangle
    page.drawText('TIGHT_1PT_RECT', { x: 400, y: 420, size: 10, font, color: rgb(0, 0, 0) });
    page.drawRectangle({ x: 398, y: 418, width: 110, height: 11, color: rgb(0, 0, 0) });

    const makeBlackSquareAnnot = (x1: number, y1: number, x2: number, y2: number) => {
      const sqDict = doc.context.obj({
        Type: PDFName.of('Annot'),
        Subtype: PDFName.of('Square'),
        Rect: PDFArray.withContext(doc.context),
        C: PDFArray.withContext(doc.context),
        IC: PDFArray.withContext(doc.context),
      });
      const r = sqDict.get(PDFName.of('Rect')) as PDFArray;
      r.push(PDFNumber.of(x1));
      r.push(PDFNumber.of(y1));
      r.push(PDFNumber.of(x2));
      r.push(PDFNumber.of(y2));
      const c = sqDict.get(PDFName.of('C')) as PDFArray;
      c.push(PDFNumber.of(0));
      c.push(PDFNumber.of(0));
      c.push(PDFNumber.of(0));
      const ic = sqDict.get(PDFName.of('IC')) as PDFArray;
      ic.push(PDFNumber.of(0));
      ic.push(PDFNumber.of(0));
      ic.push(PDFNumber.of(0));
      return doc.context.register(sqDict);
    };

    // 4. Overhanging, exact baseline-to-cap-height, and 1pt-margin black Square annotations
    page.drawText('SECRET_UNDER_SQUARE', { x: 40, y: 360, size: 10, font, color: rgb(0, 0, 0) });
    page.drawText('TIGHT_CAP_SQUARE', { x: 240, y: 360, size: 10, font, color: rgb(0, 0, 0) });
    page.drawText('TIGHT_1PT_SQUARE', { x: 420, y: 360, size: 10, font, color: rgb(0, 0, 0) });
    page.node.set(
      PDFName.of('Annots'),
      doc.context.obj([
        makeBlackSquareAnnot(32, 352, 202, 374),
        makeBlackSquareAnnot(236, 359, 370, 368),
        makeBlackSquareAnnot(418, 358, 550, 369),
      ]),
    );

    // 5. Visible reverse-video white text on a dark header bar (MUST SURVIVE!)
    page.drawRectangle({ x: 32, y: 292, width: 220, height: 22, color: rgb(0.08, 0.1, 0.14) });
    page.drawText('VISIBLE_REVERSE_BANNER', { x: 40, y: 300, size: 10, font, color: rgb(1, 1, 1) });

    // 6. Visible dark text on a light-grey shaded cell (MUST SURVIVE!)
    page.drawRectangle({ x: 32, y: 242, width: 220, height: 22, color: rgb(0.86, 0.86, 0.86) });
    page.drawText('VISIBLE_SHADED_CELL', { x: 40, y: 250, size: 10, font, color: rgb(0, 0, 0) });

    // 7. Visible underscore-only token on white paper (MUST SURVIVE!)
    page.drawText('___', { x: 300, y: 250, size: 10, font, color: rgb(0, 0, 0) });

    const rectBytes = new Uint8Array(await doc.save());
    const res = await redactPdfBufferNode(rectBytes, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(res.withheld).toBe(true);
    const { extractedText: outText, redactedText } = await burnForTestInspection(rectBytes, { enableNer: false, ocrMode: 'never' });
    for (const secret of [
      'SECRET_UNDER_RECT',
      'HIDDENWAGES',
      'TIGHT_1PT_RECT',
      'SECRET_UNDER_SQUARE',
      'TIGHT_CAP_SQUARE',
      'TIGHT_1PT_SQUARE',
    ]) {
      expect(redactedText, `${secret} leaked in redactedText`).not.toContain(secret);
    }
    for (const secret of [
      'SECRET_UNDER_RECT',
      'HIDDENWAGES',
      'TIGHT_1PT_RECT',
      'SECRET_UNDER_SQUARE',
      'TIGHT_CAP_SQUARE',
      'TIGHT_1PT_SQUARE',
    ]) {
      expect(outText, `${secret} leaked in output text layer`).not.toContain(secret);
    }
    expect(outText).toContain('VISIBLE_REVERSE_BANNER');
    expect(outText).toContain('VISIBLE_SHADED_CELL');
    expect(outText).toContain('___');
    expect(outText).toContain('$115,000.00');
  });

  it('P1-3: full-page JPEG scan with a black filled vector cover rect over PRIVATE NOTE preserves the cover rect (no native-JPEG bypass)', async () => {
    const c = createCanvas(1200, 1550);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 1200, 1550);
    ctx.fillStyle = '#000000';
    ctx.font = 'bold 34px sans-serif';
    ctx.fillText('Form W-2 Wage and Tax Statement 2025', 80, 130);
    ctx.font = '32px sans-serif';
    ctx.fillText('Employee SSN: 000-00-4455', 80, 260);
    ctx.fillText('PRIVATE NOTE DO NOT EXPOSE', 80, 420);
    ctx.fillText('Box 1 Wages: $88,000.00', 80, 540);
    const jpgBytes = c.toBuffer('image/jpeg', 95);

    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const jpg = await doc.embedJpg(jpgBytes);
    page.drawImage(jpg, { x: 0, y: 0, width: 612, height: 792 });
    // User pre-drew a solid black vector rectangle covering PRIVATE NOTE (yFromTop ≈ 195..230 -> pdfY ≈ 562..597)
    page.drawRectangle({ x: 35, y: 558, width: 320, height: 40, color: rgb(0, 0, 0) });

    const canvas = await NodeCanvasAdapter.create();
    const pdf = new NodePdfJsAdapter();
    const ocr = new NodeTesseractOcrAdapter();
    try {
      const jpgPdfBytes = new Uint8Array(await doc.save());
      const res = await redactPdf(jpgPdfBytes, { pdf, canvas, ocr }, { enableNer: false, ocrMode: 'auto' });
      expect(res.withheld).toBe(true);
      expect(res.report.countsByCategory.SSN).toBeGreaterThanOrEqual(1);
      const burned = await burnForTestInspection(jpgPdfBytes, { enableNer: false, ocrMode: 'auto', adapters: { pdf, canvas, ocr } });
      expect(burned.redactedText).not.toContain('PRIVATE NOTE');

      // Verify output raster is STILL solid dark over the vector cover rect region!
      const outRen = await pdf.renderPageToSurface(burned.pdfBytes, 0, 144, 2048, canvas, false);
      const sx = outRen.scaleX ?? outRen.scale;
      const sy = outRen.scaleY ?? outRen.scale;
      const coverInk = outRen.surface.sampleInkRatio(40 * sx, (792 - 596) * sy, 280 * sx, 30 * sy);
      expect(coverInk).toBeGreaterThan(0.85);
    } finally {
      await ocr.dispose();
    }
  }, 90_000);

  it('P1-7: detects synthetic 2D barcode module grid (>= 0.5 x 0.2 in) and rejects a solid shaded box', () => {
    const scale = 2; // 144 DPI
    const w = 400;
    const h = 300;
    const c = createCanvas(w, h);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);

    // Draw a synthetic 2D QR/PDF417-style module grid (120x80 px = 60x40 pt = 0.83 x 0.55 in)
    ctx.fillStyle = '#000000';
    const mod = 4;
    for (let ry = 0; ry < 20; ry += 1) {
      for (let rx = 0; rx < 30; rx += 1) {
        if (((rx * 17 + ry * 31 + ((rx * ry) >> 1) + ((rx + ry) >> 2)) & 1) === 0) {
          ctx.fillRect(40 + rx * mod, 40 + ry * mod, mod, mod);
        }
      }
    }
    // Draw a solid shaded box elsewhere (must NOT be classified as a barcode)
    ctx.fillStyle = '#404040';
    ctx.fillRect(40, 180, 160, 60);

    const rgba = ctx.getImageData(0, 0, w, h).data;
    const luma = new Uint8Array(w * h);
    for (let i = 0, p = 0; p < luma.length; i += 4, p += 1) {
      luma[p] = (77 * rgba[i]! + 150 * rgba[i + 1]! + 29 * rgba[i + 2]!) >> 8;
    }
    const mask = buildInkMask({ data: luma, width: w, height: h }, INK_LUMA_THRESHOLD);
    const barcodes = detectBarcodeRegions(mask, w, h, scale, scale);
    expect(barcodes).toHaveLength(1);
    expect(barcodes[0]!.x).toBeGreaterThanOrEqual(15);
    expect(barcodes[0]!.y).toBeLessThan(80);
  });
});
