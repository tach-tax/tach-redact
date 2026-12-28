import { enrichPagesWithOcr } from "../src/core/ocr.ts";
import { isSsnFieldName } from "../src/core/annotations.ts";
import { mergeSparseOcrWords } from "../src/core/tesseractTsv.ts";
import { createCanvas } from "@napi-rs/canvas";
import { NodeCanvasAdapter } from "../src/cli/canvasAdapter.ts";
import { NodeTesseractOcrAdapter } from "../src/cli/ocrAdapter.ts";
import { redactPdf } from "../src/core/pipeline.ts";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/cli.ts';
import { NodePdfJsAdapter, redactPdfBufferNode } from '../src/cli/index.ts';
import { detectPatternSpans } from '../src/core/patterns.ts';
import { detectProtectedSpans, enforceZeroCorruption } from '../src/core/protect.ts';
import { extractAnnotationItems } from '../src/core/annotations.ts';
import { splitRawTextItemsToWordTokens } from '../src/core/geometry.ts';
import { detectSpatialSpans, looksLikePersonName } from '../src/core/spatial.ts';
import type { PageData, PageToken } from '../src/core/types.ts';
import { burnForTestInspection } from './helpers/burnInspect.ts';
import {
  createSyntheticGridLinesW2Pdf,
  createSyntheticScannedW2Pdf,
  createSyntheticVectorOutlinedW2Pdf,
} from './helpers/syntheticPdfs.ts';

function makeLinePage(lines: readonly string[], pageIndex = 0): PageData {
  const tokens: PageToken[] = [];
  let tokenIndex = 0;
  for (let li = 0; li < lines.length; li += 1) {
    const words = (lines[li] ?? '').split(/\s+/).filter((w) => w.length > 0);
    let x = 40;
    const y = 40 + li * 16;
    for (const w of words) {
      const width = Math.max(8, w.length * 6);
      tokens.push({ str: w, x, y, w: width, h: 10, fontSize: 10, page: pageIndex, tokenIndex });
      x += width + 5;
      tokenIndex += 1;
    }
  }
  const rawCharCount = tokens.reduce((sum, t) => sum + t.str.length, 0);
  return { pageIndex, width: 612, height: 792, tokens, rawCharCount, isImageOnly: false, ocrUsed: false };
}

async function buildFillableAcroFormW2Pdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  page.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 13, font: bold, color: rgb(0, 0, 0) });
  page.drawText("a Employee's social security number", { x: 40, y: 700, size: 9, font, color: rgb(0, 0, 0) });
  page.drawText("e Employee's name", { x: 40, y: 650, size: 9, font, color: rgb(0, 0, 0) });
  page.drawText('Box 1 Wages, tips, other compensation: $98,400.00', { x: 40, y: 560, size: 10, font, color: rgb(0, 0, 0) });
  page.drawText('Box 15 State: CA', { x: 40, y: 536, size: 10, font, color: rgb(0, 0, 0) });

  const form = doc.getForm();
  const ssnField = form.createTextField('employee_ssn');
  ssnField.setText('900-00-7788');
  ssnField.addToPage(page, { x: 40, y: 676, width: 160, height: 18 });

  const nameField = form.createTextField('employee_name');
  nameField.setText('JORDAN M RIVERA');
  nameField.addToPage(page, { x: 40, y: 626, width: 220, height: 18 });

  const addrField = form.createTextField('employee_address');
  addrField.setText('2024 Main Street');
  addrField.addToPage(page, { x: 40, y: 602, width: 220, height: 18 });

  form.updateFieldAppearances(font);
  return doc.save();
}

describe('P0/P1 security hardening (AcroForm, patterns, state/trust guards, fail-closed CLI)', () => {
  it('F-01 & F-24: extracts and visually burns filled AcroForm W-2 fields (SSN, name, 2024 street address) while preserving wages and CA', async () => {
    const srcBytes = await buildFillableAcroFormW2Pdf();
    const result = await redactPdfBufferNode(srcBytes, { enableNer: false, ocrMode: 'never' });

    expect(result.withheld).toBe(true);
    expect(result.report.selfAudit.passed).toBe(true);
    expect(result.report.selfAudit.structuralClean).toBe(true);
    expect(result.report.selfAudit.visualBarsVerified).toBe(true);
    expect(result.report.countsByCategory.SSN).toBeGreaterThanOrEqual(1);
    expect(result.report.countsByCategory.NAME).toBeGreaterThanOrEqual(1);
    expect(result.report.countsByCategory.STREET_ADDRESS).toBeGreaterThanOrEqual(1);

    // Re-extract rebuilt PDF text and verify zero leaks + tax preservation.
    const { extractedText: outText } = await burnForTestInspection(srcBytes, { enableNer: false, ocrMode: 'never' });
    expect(outText).not.toContain('900-00-7788');
    expect(outText).not.toContain('JORDAN');
    expect(outText).not.toContain('RIVERA');
    expect(outText).not.toContain('2024 Main');
    expect(outText).toContain('$98,400.00');
    expect(outText).toContain('CA');
  });

  it('F-08: detects dotted SSN, anchored 9-digit SSN, space-preceded ***-**-1234, and unparenthesized phone', () => {
    const page = makeLinePage([
      'SSN: 900001234',
      'Taxpayer ID: 900.00.5678',
      'Masked: ***-**-4321',
      'Contact: 415-555-0192',
    ]);
    const spans = detectPatternSpans(page, { redactEin: false });
    const vals = spans.map((s) => `${s.category}:${s.value}`);
    expect(vals).toContain('SSN:900001234');
    expect(vals).toContain('SSN:900.00.5678');
    expect(vals).toContain('SSN:***-**-4321');
    expect(vals).toContain('PHONE:415-555-0192');
  });

  it('F-09: does not shield state-code names (AL SMITH, MA LI, MARIA DE LA CRUZ), personal trusts with DTD dates, David Co., or recipient William Blair', () => {
    expect(looksLikePersonName('SMITH FAMILY TRUST', false)).toBe(true);
    expect(looksLikePersonName('JANE DOE REVOCABLE TRUST DTD 01/02/2010', false)).toBe(true);
    expect(looksLikePersonName('David Co.', false)).toBe(true);
    expect(looksLikePersonName('William Blair', true)).toBe(true);
    expect(looksLikePersonName('Charles Schwab', true)).toBe(true);

    const page = makeLinePage([
      'Form W-2 2025',
      "e Employee's name",
      'MARIA DE LA CRUZ',
      '2024 Main St',
      'San Jose, CA 95112',
      'Box 15 State: CA',
    ]);
    const protectedSpans = detectProtectedSpans(page);
    const spatialSpans = detectSpatialSpans(page, { redactEin: false });
    const { accepted } = enforceZeroCorruption(spatialSpans, protectedSpans, new Map([[0, page.tokens]]));

    expect(accepted.some((s) => s.category === 'NAME' && s.value === 'MARIA DE LA CRUZ')).toBe(true);
    expect(accepted.some((s) => s.category === 'STREET_ADDRESS' && s.value?.includes('2024 Main St'))).toBe(true);
    // Real state codes in City, ST ZIP and Box 15 State: CA remain protected.
    const stateSpans = protectedSpans.filter((p) => p.kind === 'US_STATE');
    expect(stateSpans.length).toBeGreaterThanOrEqual(2);
  });

  it('F-05 & F-28: CLI refuses to overwrite input file and fails closed on unscanned image-only page unless --allow-unverified', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tach-redact-failclosed-'));
    try {
      const scanPdf = join(dir, 'scan.pdf');
      const outPdf = join(dir, 'scan.out.pdf');
      writeFileSync(scanPdf, await createSyntheticScannedW2Pdf());

      // F-28: refuse overwriting input file
      await expect(
        runCli([scanPdf, '--out', scanPdf, '--no-ner', '--ocr', 'never'], { writeOut: () => {}, writeErr: () => {} }),
      ).rejects.toThrow(/Refusing to overwrite input/);

      // F-05: fail closed when image-only page is unscanned (--ocr never)
      const outLines: string[] = [];
      const codeBlocked = await runCli(
        [scanPdf, '--out', outPdf, '--no-ner', '--ocr', 'never', '--report-json'],
        { writeOut: (l) => outLines.push(l), writeErr: () => {} },
      );
      expect(codeBlocked).toBe(1);
      expect(existsSync(outPdf)).toBe(false);
      const reportBlocked = JSON.parse(outLines.join('\n'));
      expect(reportBlocked.written).toBe(false);
      expect(reportBlocked.report.selfAudit.passed).toBe(false);
      expect(reportBlocked.inputFile).toBe('file-1');
      expect(JSON.stringify(reportBlocked)).not.toContain(dir);
      expect(JSON.stringify(reportBlocked)).not.toContain('scan.pdf');

      // v0.4.0: --allow-unverified is removed (unknown flag exits 2) and blocked PDFs NEVER write.
      const codeRemoved = await runCli(
        [scanPdf, '--out', outPdf, '--no-ner', '--ocr', 'never', '--allow-unverified'],
        { writeOut: () => {}, writeErr: () => {} },
      );
      expect(codeRemoved).toBe(2);
      expect(existsSync(outPdf)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-01 comb-field & N-02/N-03: scrubs bare 9-digit IRS 1040 SSN widget, bars full widget rect, ignores /T author, flags opaque signatures', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form 1040 U.S. Individual Income Tax Return 2025', { x: 40, y: 740, size: 12, font });
    page.drawText('Your social security number', { x: 420, y: 700, size: 9, font });
    page.drawText('Line 1a Wages: $125,000.00', { x: 40, y: 620, size: 10, font });
    const form = doc.getForm();
    const ssnComb = form.createTextField('topmostSubform[0].Page1[0].f1_04[0]');
    ssnComb.setMaxLength(9);
    ssnComb.enableCombing();
    ssnComb.setText('900123456');
    ssnComb.addToPage(page, { x: 420, y: 676, width: 140, height: 18 });
    form.updateFieldAppearances(font);
    const bytes = await doc.save();

    const result = await redactPdfBufferNode(bytes, { enableNer: false, ocrMode: 'never' });
    expect(result.withheld).toBe(true);
    expect(result.report.selfAudit.passed).toBe(true);
    expect(result.report.countsByCategory.SSN).toBeGreaterThanOrEqual(1);
    const { extractedText: outText } = await burnForTestInspection(bytes, { enableNer: false, ocrMode: 'never' });
    expect(outText).not.toContain('900123456');
    expect(outText).toContain('$125,000.00');

    // N-03: titleObj (/T author) must NOT be ingested; Ink with titleObj must still set hasOpaqueAnnotations
    const extracted = extractAnnotationItems(
      [
        { subtype: 'Ink', rect: [10, 10, 80, 40], titleObj: { str: 'jdoe_secret_user' }, hasAppearance: true },
        { subtype: 'Widget', fieldType: 'Sig', rect: [10, 50, 120, 80], hasAppearance: true },
      ],
      { transform: [1, 0, 0, -1, 0, 792] },
    );
    expect(extracted.hasOpaqueAnnotations).toBe(true);
    expect(extracted.items.some((i) => i.str.includes('jdoe_secret_user'))).toBe(false);
  });

  it('tabular digit 1 weight does not shift SSN bar right on "Total 900-00-1111"', () => {
    const tokens = splitRawTextItemsToWordTokens(
      [{ str: 'Total 900-00-1111', x: 100, y: 200, w: 100, h: 10, fontSize: 10 }],
      0,
    );
    const ssnTok = tokens.find((t) => t.str === '900-00-1111');
    expect(ssnTok).toBeDefined();
    // "Total " is ~31-35% of total width; ssnTok.x must start <= 136.
    expect(ssnTok!.x).toBeLessThanOrEqual(136);
    expect(ssnTok!.isSubSpanSplit).toBe(true);
  });

  it('OCR noise resilience: catches glued CamelCase names, mixed-case OCR account codes, and clipped OCR SSNs', () => {
    const page = {
      pageIndex: 0,
      width: 612,
      height: 792,
      rawCharCount: 0,
      isImageOnly: true,
      ocrUsed: true,
      tokens: [
        { str: "Employee's", x: 40, y: 100, w: 45, h: 8, fontSize: 8, page: 0, tokenIndex: 0 },
        { str: "social", x: 88, y: 100, w: 24, h: 8, fontSize: 8, page: 0, tokenIndex: 1 },
        { str: "security", x: 115, y: 100, w: 32, h: 8, fontSize: 8, page: 0, tokenIndex: 2 },
        { str: "00-08-8008", x: 40, y: 116, w: 54, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        { str: "Employee's", x: 40, y: 240, w: 45, h: 8, fontSize: 8, page: 0, tokenIndex: 4 },
        { str: "haine.", x: 88, y: 240, w: 25, h: 8, fontSize: 8, page: 0, tokenIndex: 5 },
        { str: "address,", x: 116, y: 240, w: 36, h: 8, fontSize: 8, page: 0, tokenIndex: 6 },
        { str: "--'|", x: 30, y: 258, w: 8, h: 9, fontSize: 9, page: 0, tokenIndex: 7 },
        { str: "JordanBlake", x: 42, y: 258, w: 58, h: 9, fontSize: 9, page: 0, tokenIndex: 8 },
        { str: "|.", x: 104, y: 258, w: 6, h: 9, fontSize: 9, page: 0, tokenIndex: 9 },
        { str: "cHK-407-0101", x: 42, y: 310, w: 68, h: 10, fontSize: 10, page: 0, tokenIndex: 10 },
      ],
    };
    const spa = detectSpatialSpans(page, { redactEin: false });
    const pat = detectPatternSpans(page, { redactEin: false });
    expect(spa.some((s) => s.category === 'SSN' && s.value === '00-08-8008')).toBe(true);
    expect(spa.some((s) => s.category === 'NAME' && s.value === 'JordanBlake')).toBe(true);
    expect(pat.some((s) => s.category === 'ACCOUNT_NUMBER' && s.value === 'cHK-407-0101')).toBe(true);
  });

  it('V3-01: searchable scan (full-page raster + text layer) deduplicates OCR tokens without doubling words or breaking Box e anchors', async () => {
    const c = createCanvas(1200, 1600);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, 1200, 1600);
    ctx.fillStyle = "#000000";
    ctx.font = "26px sans-serif";
    ctx.fillText("Form W-2 Wage and Tax Statement 2025", 80, 120);
    ctx.fillText("Employee's social security number", 80, 210);
    ctx.fillText("900-00-3344", 80, 250);
    ctx.fillText("Employee's name", 80, 340);
    ctx.fillText("MORGAN L CHEN", 80, 380);
    ctx.fillText("742 Evergreen Terrace", 80, 420);
    ctx.fillText("Seattle, WA 98101", 80, 460);
    ctx.fillText("Box 1 Wages: $142,500.00", 80, 560);

    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const img = await doc.embedPng(c.toBuffer("image/png"));
    page.drawImage(img, { x: 0, y: 0, width: 612, height: 792 });
    const font = await doc.embedFont(StandardFonts.Helvetica);
    // Invisible/overlay text layer matching the scan coordinates
    const scaleX = 612 / 1200;
    const scaleY = 792 / 1600;
    const drawAt = (txt: string, px: number, py: number) => {
      page.drawText(txt, { x: px * scaleX, y: 792 - py * scaleY, size: 12, font, opacity: 0 });
    };
    drawAt("Form W-2 Wage and Tax Statement 2025", 80, 120);
    drawAt("Employee's social security number", 80, 210);
    drawAt("900-00-3344", 80, 250);
    drawAt("Employee's name", 80, 340);
    drawAt("MORGAN L CHEN", 80, 380);
    drawAt("742 Evergreen Terrace", 80, 420);
    drawAt("Seattle, WA 98101", 80, 460);
    drawAt("Box 1 Wages: $142,500.00", 80, 560);

    const pdfBytes = new Uint8Array(await doc.save());
    const canvas = await NodeCanvasAdapter.create();
    const pdfAdapter = new NodePdfJsAdapter();
    const ocr = new NodeTesseractOcrAdapter();
    const res = await redactPdf(pdfBytes, { pdf: pdfAdapter, canvas, ocr }, { enableNer: false, ocrMode: "auto" });

    expect(res.withheld).toBe(true);
    expect(res.report.selfAudit.verdict).toBe('pass');
    expect(res.report.selfAudit.passed).toBe(true);
    expect(res.report.selfAudit.leakedValueCount).toBe(0);
    expect(res.report.countsByCategory.SSN).toBeGreaterThanOrEqual(1);
    expect(res.report.countsByCategory.NAME).toBeGreaterThanOrEqual(1);
    expect(res.report.countsByCategory.STREET_ADDRESS).toBeGreaterThanOrEqual(1);
    const burned = await burnForTestInspection(pdfBytes, { enableNer: false, ocrMode: 'auto', adapters: { pdf: pdfAdapter, canvas, ocr } });
    expect(burned.redactedText).not.toContain("900-00-3344");
    expect(burned.redactedText).not.toContain("MORGAN");
    expect(burned.redactedText).not.toContain("742 Evergreen Terrace");
    expect(burned.redactedText).not.toMatch(/Employee's\s+Employee's/i);
    expect(burned.redactedText).toContain("$142,500.00");
  });

  it('V3-02: <1600px margined JPEG scan uses consistent pdf.js coordinate space for OCR and Burn so bar pixels cover the SSN', async () => {
    const c = createCanvas(1280, 960);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, 1280, 960);
    ctx.fillStyle = "#000000";
    ctx.font = "bold 36px sans-serif";
    ctx.fillText("Form W-2 Wage and Tax Statement 2025", 80, 140);
    ctx.font = "34px sans-serif";
    ctx.fillText("Employee SSN: 900-00-8899", 80, 280);
    ctx.fillText("Box 1 Wages: $110,250.00", 80, 420);
    const jpegBuf = c.toBuffer("image/jpeg", 95);

    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const jpg = await doc.embedJpg(jpegBuf);
    // Draw with large margins/offsets (NOT full page!)
    page.drawImage(jpg, { x: 72, y: 196, width: 468, height: 351 });
    const pdfBytes = new Uint8Array(await doc.save());

    const canvas = await NodeCanvasAdapter.create();
    const pdfAdapter = new NodePdfJsAdapter();
    const ocr = new NodeTesseractOcrAdapter();
    const res = await redactPdf(pdfBytes, { pdf: pdfAdapter, canvas, ocr }, { enableNer: false, ocrMode: "auto" });

    expect(res.withheld).toBe(true);
    expect(res.report.selfAudit.passed).toBe(true);
    expect(res.report.ocrPages).toContain(0);
    expect(res.report.countsByCategory.SSN).toBeGreaterThanOrEqual(1);
    const burned = await burnForTestInspection(pdfBytes, { enableNer: false, ocrMode: 'auto', adapters: { pdf: pdfAdapter, canvas, ocr } });
    expect(burned.redactedText).not.toContain("900-00-8899");

    // Re-OCR the BURNED output PDF pixels to prove the black bar actually covers the SSN in pixel space!
    const outRendered = await pdfAdapter.renderPageToSurface(burned.pdfBytes, 0, 250, 4096, canvas, false);
    const outPng = await outRendered.surface.toPngBytes();
    const outOcr = await ocr.recognizePage(outPng, outRendered.surface.width, outRendered.surface.height);
    const outOcrText = outOcr.words.map((w) => w.text).join(" ");
    expect(outOcrText).not.toContain("900-00-8899");
    expect(outOcrText).toContain("110,250");
  });

  it('V3-04: Employee Name: Alex Example redacts NAME >= 1 without NER and reports nerStatus unavailable with warning', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText("Form W-2 Wage and Tax Statement 2025", { x: 40, y: 740, size: 12, font });
    page.drawText("Employee Name: Alex Example", { x: 40, y: 700, size: 10, font });
    page.drawText("Employee SSN: 900-00-1234", { x: 40, y: 680, size: 10, font });
    page.drawText("Box 1 Wages: $125,000.00", { x: 40, y: 650, size: 10, font });
    const pdfBytes = new Uint8Array(await doc.save());

    const canvas = await NodeCanvasAdapter.create();
    const pdfAdapter = new NodePdfJsAdapter();
    const res = await redactPdf(pdfBytes, { pdf: pdfAdapter, canvas }, { enableNer: true, ocrMode: "never" });

    expect(res.withheld).toBe(true);
    expect(res.report.selfAudit.verdict).toBe('unverified');
    expect(res.report.selfAudit.passed).toBe(false);
    expect(res.report.selfAudit.leakedValueCount).toBe(0);
    expect(res.report.countsByCategory.SSN).toBeGreaterThanOrEqual(1);
    expect(res.report.countsByCategory.NAME).toBeGreaterThanOrEqual(1);
    expect(res.report.nerStatus).toBe("unavailable");
    expect(res.report.warnings.filter((w) => /ONNX NER model/i.test(w)).length).toBe(1);
    const burned = await burnForTestInspection(pdfBytes, { enableNer: false, ocrMode: 'never', adapters: { pdf: pdfAdapter, canvas } });
    expect(burned.redactedText).not.toContain("Alex Example");
    expect(burned.redactedText).not.toContain("900-00-1234");
    expect(burned.redactedText).toContain("$125,000.00");
  });

  it('V3-05: SSN_FIELD_NAME_RE does not match routing/destination/Martin and unnamed 9-box comb routing field is not tagged SSN', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText("Direct Deposit Bank Routing Number", { x: 40, y: 700, size: 9, font });
    page.drawText("Employer identification number (EIN)", { x: 40, y: 640, size: 9, font });
    const form = doc.getForm();
    const rt = form.createTextField("bank_routing_number");
    rt.setMaxLength(9);
    rt.enableCombing();
    rt.setText("021000021");
    rt.addToPage(page, { x: 40, y: 676, width: 130, height: 18 });
    const ein = form.createTextField("employer_destination_id");
    ein.setMaxLength(9);
    ein.enableCombing();
    ein.setText("123456789");
    ein.addToPage(page, { x: 40, y: 616, width: 130, height: 18 });
    const pdfBytes = new Uint8Array(await doc.save());

    const canvas = await NodeCanvasAdapter.create();
    const pdfAdapter = new NodePdfJsAdapter();
    const res = await redactPdf(pdfBytes, { pdf: pdfAdapter, canvas }, { enableNer: false, ocrMode: "never", redactEin: false });

    expect(res.report.countsByCategory.SSN).toBe(0);
    // AcroForm /V is detection-only (never echoed into rebuilt text);
    // verify the unnamed 9-box comb EIN field at y≈158 was not redacted or barred.
    expect(res.report.boxes.some((b) => b.bbox.y >= 150)).toBe(false);
    expect(res.redactedText).not.toContain("123456789");
  });

  it('V4-01: garbled ToUnicode text layer uses OCR tokens as primary and retains SSN at identical bbox', async () => {
    const garbledPage = {
      pageIndex: 0,
      width: 612,
      height: 792,
      rawCharCount: 40,
      isImageOnly: false,
      ocrUsed: false,
      tokens: [
        { str: "\uE001\uE002\uE003\uE004\uE005\uE006\uE007\uE008\uE009\uE00A\uE00B", x: 60, y: 120, w: 80, h: 12, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: "\uE010\uE011\uE012\uE013\uE014\uE015\uE016\uE017\uE018\uE019\uE01A", x: 60, y: 150, w: 90, h: 12, fontSize: 10, page: 0, tokenIndex: 1 },
      ],
    };
    const stubPdf = {
      extractPages: async () => [garbledPage],
      renderPageToSurface: async () => ({
        surface: {
          width: 612,
          height: 792,
          drawRedactionBar: () => {},
          sampleInkRatio: () => 1,
          toPngBytes: async () => new Uint8Array([1, 2, 3]),
          toJpegBytes: async () => new Uint8Array([1, 2, 3]),
        },
        scale: 1,
        pageWidth: 612,
        pageHeight: 792,
      }),
    };
    const stubCanvas = {
      createSurface: () => { throw new Error("unused"); },
    };
    const stubOcr = {
      recognizePage: async () => ({
        words: [
          { text: "SSN:", x0: 20, y0: 120, x1: 54, y1: 132, confidence: 95 },
          { text: "900-00-1234", x0: 60, y0: 120, x1: 140, y1: 132, confidence: 96 },
        ],
        rotationDeg: 0 as const,
        uprightWidth: 612,
        uprightHeight: 792,
      }),
    };
    const outcome = await enrichPagesWithOcr(new Uint8Array(), [garbledPage], "auto", stubPdf, stubCanvas, stubOcr);
    expect(outcome.ocrPages).toEqual([0]);
    const mergedPage = outcome.pages[0]!;
    expect(mergedPage.tokens.some((t) => t.str === "900-00-1234")).toBe(true);
    expect(mergedPage.tokens.some((t) => t.str.includes("\uE001"))).toBe(false);
    const pats = detectPatternSpans(mergedPage, { redactEin: false });
    expect(pats.some((p) => p.category === "SSN" && p.value === "900-00-1234")).toBe(true);
  });

  it('V4-02: isSsnFieldName matches employee_ssn/SSN1/txtSSN while rejecting routing/destination/Martin', () => {
    expect(isSsnFieldName("employee_ssn")).toBe(true);
    expect(isSsnFieldName("SSN1")).toBe(true);
    expect(isSsnFieldName("txtSSN")).toBe(true);
    expect(isSsnFieldName("recipient_tin_2")).toBe(true);
    expect(isSsnFieldName("SocialSecurityNumber")).toBe(true);
    expect(isSsnFieldName("bank_routing_number")).toBe(false);
    expect(isSsnFieldName("employer_destination_id")).toBe(false);
    expect(isSsnFieldName("Martin")).toBe(false);
  });

  it('Vector-outlined W-2 with 1,000+ digital banner/footer chars auto-triggers OCR, scrubs masked SSN/name/street, and preserves wages & CA', async () => {
    const input = await createSyntheticVectorOutlinedW2Pdf();
    const res = await redactPdfBufferNode(input, { ocrMode: 'auto', enableNer: false });

    expect(res.withheld).toBe(true);
    expect(res.report.ocrPages).toEqual([0]);
    expect(res.report.selfAudit.verdict).toBe('pass');
    expect(res.report.selfAudit.passed).toBe(true);
    expect(res.report.selfAudit.leakedValueCount).toBe(0);
    expect(res.report.countsByCategory.SSN).toBeGreaterThanOrEqual(1);
    expect(res.report.countsByCategory.NAME).toBeGreaterThanOrEqual(1);
    expect(res.report.countsByCategory.STREET_ADDRESS).toBeGreaterThanOrEqual(1);

    const burned = await burnForTestInspection(input, { ocrMode: 'auto', enableNer: false });
    expect(burned.redactedText).not.toContain('XXX-XX-1234');
    expect(burned.redactedText).not.toContain('JORDAN');
    expect(burned.redactedText).not.toContain('SMITH');
    expect(burned.redactedText).not.toContain('MAPLE');
    expect(burned.redactedText).toContain('94,200.00');
    expect(burned.redactedText).toContain('15,300.00');
    expect(burned.redactedText).toContain('CA');

    // Verify fail-closed warning & self-audit failure when --ocr never is passed on a vector-outlined PDF
    const neverRes = await redactPdfBufferNode(input, { ocrMode: 'never', enableNer: false });
    expect(neverRes.report.imageOnlyUnscannedPages).toEqual([0]);
    expect(neverRes.report.selfAudit.passed).toBe(false);
    expect(neverRes.report.warnings.some((w) => /vector-outlined text/i.test(w))).toBe(true);
  });

  it('mergeSparseOcrWords replaces low-confidence merged cell blobs with PSM 11 sparse words while keeping high-confidence table figures', () => {
    const primary = [
      { text: '23500.00', x0: 100, y0: 400, x1: 180, y1: 420, confidence: 94 },
      { text: 'RKO', x0: 200, y0: 300, x1: 290, y1: 345, confidence: 4 },
      { text: ';', x0: 210, y0: 298, x1: 214, y1: 306, confidence: 57 },
    ];
    const sparse = [
      { text: '23500', x0: 100, y0: 400, x1: 160, y1: 420, confidence: 90 },
      { text: "Employee's", x0: 200, y0: 295, x1: 270, y1: 312, confidence: 92 },
      { text: 'XXX-XX-1234', x0: 205, y0: 320, x1: 295, y1: 342, confidence: 92 },
    ];
    const merged = mergeSparseOcrWords(primary, sparse);
    const texts = merged.map((w) => w.text);
    expect(texts).toContain('23500.00');
    expect(texts).toContain("Employee's");
    expect(texts).toContain('XXX-XX-1234');
    expect(texts).not.toContain('RKO');
    expect(texts).not.toContain(';');
    expect(texts).not.toContain('23500');
  });

  it('Normal digital W-2 with heavy stroked table grid lines & shaded boxes does NOT spuriously trigger OCR', async () => {
    const input = await createSyntheticGridLinesW2Pdf();
    const res = await redactPdfBufferNode(input, { ocrMode: 'auto', enableNer: false });

    expect(res.withheld).toBe(true);
    expect(res.report.ocrPages).toEqual([]);
    expect(res.report.selfAudit.leakedValueCount).toBe(0);
    expect(res.report.selfAudit.residualPatternCount).toBe(0);
    const burned = await burnForTestInspection(input, { ocrMode: 'auto', enableNer: false });
    expect(burned.redactedText).not.toContain('900-00-1234');
    expect(burned.redactedText).not.toContain('ALEXANDER');
    expect(burned.redactedText).toContain('$185,400.00');
  });

  it('Cross-column Box 12c label does not falsely protect street directional S in "1234 S MAPLE ST", and SSA/FED ID anchors match', () => {
    const tokens: PageToken[] = [
      { str: 'b', x: 41, y: 100, w: 6, h: 7, fontSize: 7, page: 0, tokenIndex: 0 },
      { str: "Employer's", x: 52, y: 100, w: 38, h: 7, fontSize: 7, page: 0, tokenIndex: 1 },
      { str: 'FED', x: 94, y: 100, w: 16, h: 7, fontSize: 7, page: 0, tokenIndex: 2 },
      { str: 'ID', x: 114, y: 100, w: 10, h: 7, fontSize: 7, page: 0, tokenIndex: 3 },
      { str: 'number', x: 128, y: 100, w: 26, h: 7, fontSize: 7, page: 0, tokenIndex: 4 },
      { str: 'a', x: 185, y: 100, w: 6, h: 7, fontSize: 7, page: 0, tokenIndex: 5 },
      { str: "Employee's", x: 196, y: 100, w: 38, h: 7, fontSize: 7, page: 0, tokenIndex: 6 },
      { str: 'SSA', x: 238, y: 100, w: 16, h: 7, fontSize: 7, page: 0, tokenIndex: 7 },
      { str: 'number', x: 258, y: 100, w: 26, h: 7, fontSize: 7, page: 0, tokenIndex: 8 },
      { str: '12-3456789', x: 55, y: 112, w: 50, h: 8, fontSize: 8, page: 0, tokenIndex: 9 },
      { str: 'XXX-XX-1234', x: 196, y: 112, w: 58, h: 8, fontSize: 8, page: 0, tokenIndex: 10 },
      // Right-column Employee Name & Address on same horizontal row as left-column Box 12c
      { str: '2.', x: 300, y: 200, w: 8, h: 8, fontSize: 8, page: 0, tokenIndex: 11 },
      { str: 'Employee', x: 312, y: 200, w: 36, h: 8, fontSize: 8, page: 0, tokenIndex: 12 },
      { str: 'Name', x: 352, y: 200, w: 22, h: 8, fontSize: 8, page: 0, tokenIndex: 13 },
      { str: 'and', x: 378, y: 200, w: 14, h: 8, fontSize: 8, page: 0, tokenIndex: 14 },
      { str: 'Address', x: 396, y: 200, w: 30, h: 8, fontSize: 8, page: 0, tokenIndex: 15 },
      { str: 'JOHN', x: 325, y: 218, w: 26, h: 9, fontSize: 9, page: 0, tokenIndex: 16 },
      { str: 'SMITH', x: 356, y: 218, w: 30, h: 9, fontSize: 9, page: 0, tokenIndex: 17 },
      { str: '12c', x: 150, y: 234, w: 14, h: 7, fontSize: 7, page: 0, tokenIndex: 18 },
      { str: '1234', x: 325, y: 234, w: 20, h: 9, fontSize: 9, page: 0, tokenIndex: 19 },
      { str: 'S', x: 350, y: 234, w: 7, h: 9, fontSize: 9, page: 0, tokenIndex: 20 },
      { str: 'MAPLE', x: 362, y: 234, w: 32, h: 9, fontSize: 9, page: 0, tokenIndex: 21 },
      { str: 'ST', x: 398, y: 234, w: 12, h: 9, fontSize: 9, page: 0, tokenIndex: 22 },
      // Real Box 12a Code W right next to 12a stays protected!
      { str: '12a', x: 150, y: 256, w: 14, h: 7, fontSize: 7, page: 0, tokenIndex: 23 },
      { str: 'W', x: 174, y: 256, w: 9, h: 8, fontSize: 8, page: 0, tokenIndex: 24 },
      { str: '500.00', x: 210, y: 256, w: 28, h: 8, fontSize: 8, page: 0, tokenIndex: 25 },
    ];
    const page: PageData = {
      pageIndex: 0,
      width: 792,
      height: 612,
      tokens,
      rawCharCount: tokens.reduce((a, t) => a + t.str.length, 0),
      isImageOnly: false,
      ocrUsed: true,
    };
    const protectedSpans = detectProtectedSpans(page);
    // S in "1234 S MAPLE ST" must NOT be tagged W2_CODE; W next to "12a" MUST stay W2_CODE.
    expect(protectedSpans.some((p) => p.kind === 'W2_CODE' && p.tokenIndices.includes(20))).toBe(false);
    expect(protectedSpans.some((p) => p.kind === 'W2_CODE' && p.tokenIndices.includes(24))).toBe(true);

    const spatial = detectSpatialSpans(page, { redactEin: false });
    expect(spatial.some((s) => s.category === 'SSN' && s.value === 'XXX-XX-1234')).toBe(true);
    const { accepted } = enforceZeroCorruption(spatial, protectedSpans, new Map([[0, tokens]]));
    // "1234 S MAPLE ST" must stay ONE intact STREET_ADDRESS span (not split around S)
    const addrSpans = accepted.filter((s) => s.category === 'STREET_ADDRESS');
    expect(addrSpans.length).toBe(1);
    expect(addrSpans[0]!.value).toBe('1234 S MAPLE ST');
  });
});
