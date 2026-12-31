import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import {
  PDFDocument,
  PDFName,
  PDFNumber,
  StandardFonts,
  TextRenderingMode,
  degrees,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  setTextRenderingMode,
} from 'pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/cli.ts';
import { NodeCanvasAdapter, NodePdfJsAdapter, createNodeAdapters, redactPdfBufferNode, redactPdfFile } from '../src/cli/index.ts';
import { NodeTesseractOcrAdapter } from '../src/cli/ocrAdapter.ts';
import { findFuzzyPixelLeaks, reconcileOutputAudit } from '../src/core/ledger.ts';
import { auditOutputPixels, inspectOutputDocument } from '../src/core/outputWitness.ts';
import { isOpaqueRedactionBar } from '../src/core/burn.ts';
import { asRasterBBox } from '../src/core/geometry.ts';
import { detectBarcodeRegions, findUnexplainedGlyphClusters, buildInkMask, INK_LUMA_THRESHOLD } from '../src/core/inkMap.ts';
import { detectPatternSpans } from '../src/core/patterns.ts';
import { detectWasmCodecPages } from '../src/core/pdfjsExtract.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import { detectProtectedSpans, enforceZeroCorruption } from '../src/core/protect.ts';
import type { PageData, PageToken } from '../src/core/types.ts';
import { burnForTestInspection } from './helpers/burnInspect.ts';
import { createSyntheticW2Pdf } from './helpers/syntheticPdfs.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const tempDirs: string[] = [];

function expectVerifiedOrOnlyNerUnavailable(report: {
  readonly nerUsed: boolean;
  readonly assurance: { readonly level: string; readonly reasons: readonly { readonly code: string }[] };
}): void {
  expect(report.nerUsed).toBe(true);
  expect(report.assurance.level).toBe('verified');
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function makeLinePage(lines: readonly string[], ocrUsed = false): PageData {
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

describe('Release hardening regressions (v0.3.0)', () => {
  it('forces ORT_DISABLE_TELEMETRY=1 before onnxruntime-node can initialize', () => {
    const cleanEnv = { ...process.env };
    delete cleanEnv['ORT_DISABLE_TELEMETRY'];
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'await import("./src/cli/onnxAdapter.ts"); console.log(process.env.ORT_DISABLE_TELEMETRY ?? "UNSET");',
      ],
      { cwd: REPO_ROOT, env: cleanEnv, encoding: 'utf8' },
    ).trim();
    expect(out).toBe('1');
  });

  it('redacts Form 1040 Spouse Name (LAST, FIRST), single-word Dependent Name, bare 9-digit spouse SSN, and common IDs', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form 1040 2025', { x: 40, y: 740, size: 12, font });
    page.drawText('Taxpayer Name: SAMPLE, JOHN', { x: 40, y: 716, size: 11, font });
    page.drawText('SSN: 900-00-1234', { x: 40, y: 696, size: 11, font });
    page.drawText('Spouse Name: SAMPLE, JANE', { x: 40, y: 676, size: 11, font });
    page.drawText("Spouse's social security number", { x: 40, y: 652, size: 9, font });
    page.drawText('900001235', { x: 260, y: 636, size: 10, font });
    page.drawText('Dependent Name: Riley', { x: 40, y: 614, size: 11, font });
    page.drawText('Checking 000123456789', { x: 40, y: 590, size: 11, font });
    page.drawText('Born 17 April 1986', { x: 40, y: 570, size: 11, font });
    page.drawText('Customer no. 4455667788', { x: 40, y: 550, size: 11, font });
    page.drawText('Driver license CO 12-345-6789', { x: 40, y: 530, size: 11, font });
    page.drawText("Driver's License: D1234567", { x: 40, y: 510, size: 11, font });
    page.drawText('Passport: A12345678', { x: 40, y: 490, size: 11, font });
    page.drawText('State ID: Z1234567', { x: 40, y: 470, size: 11, font });
    page.drawText('Wages: $125,000.00', { x: 40, y: 430, size: 11, font });

    const bytes1040Spouse = new Uint8Array(await doc.save());
    const res = await redactPdfBufferNode(bytes1040Spouse, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: true,
    });
    expect(res.withheld).toBe(true);
    const { extractedText: outText, redactedText } = await burnForTestInspection(bytes1040Spouse, {
      enableNer: false,
      ocrMode: 'never',
    });

    for (const leaked of [
      'SAMPLE',
      'JANE',
      'JOHN',
      '900-00-1234',
      '900001235',
      'Riley',
      '000123456789',
      '17 April 1986',
      '4455667788',
      '12-345-6789',
      'D1234567',
      'A12345678',
      'Z1234567',
    ]) {
      expect(outText, `Leaked "${leaked}" into output text layer`).not.toContain(leaked);
      expect(redactedText, `Leaked "${leaked}" into redactedText`).not.toContain(leaked);
    }
    expect(outText).toContain('$125,000.00');
  });

  it('redacts ABA routing number and phone on a /Rotate 180 page instead of reversing reading order', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.setRotation(degrees(180));
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form 1040 2025', { x: 40, y: 740, size: 12, font });
    page.drawText('SSN: 900-00-1234', { x: 40, y: 710, size: 11, font });
    page.drawText('Phone: 303-555-0147  Routing number 021000021', { x: 40, y: 680, size: 11, font });
    page.drawText('Wages: $82,000.00', { x: 40, y: 640, size: 11, font });

    const rot180Bytes = new Uint8Array(await doc.save());
    const res = await redactPdfBufferNode(rot180Bytes, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: true,
    });
    expect(res.withheld).toBe(true);
    const { extractedText: outText, redactedText } = await burnForTestInspection(rot180Bytes, {
      enableNer: false,
      ocrMode: 'never',
    });
    expect(outText).not.toContain('021000021');
    expect(outText).not.toContain('303-555-0147');
    expect(outText).not.toContain('900-00-1234');
    expect(redactedText).not.toContain('021000021');
    expect(outText).toContain('$82,000.00');
  });

  it('never redacts Form 1099-B 2025 or any other IRS form title + tax year as an SSN', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form 1099-B 2025', { x: 40, y: 740, size: 12, font });
    page.drawText('Recipient Name: Alex Example', { x: 40, y: 710, size: 12, font });
    page.drawText('Proceeds: $1,234.56', { x: 40, y: 680, size: 12, font });

    const b1099Bytes = new Uint8Array(await doc.save());
    const res = await redactPdfBufferNode(b1099Bytes, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: true,
    });
    expect(res.withheld).toBe(true);
    const { extractedText: outText } = await burnForTestInspection(b1099Bytes, {
      enableNer: false,
      ocrMode: 'never',
    });
    expect(res.report.countsByCategory.SSN).toBe(0);
    expect(res.report.countsByCategory.NAME).toBe(1);
    expect(outText).toContain('1099-B');
    expect(outText).toContain('2025');
    expect(outText).toContain('$1,234.56');
    expect(outText).not.toContain('Alex');
    expect(outText).not.toContain('Example');
    // Missing expected TIN on 1099-B must produce review, never verified.
    expect(res.report.assurance.level).toBe('review');
    expect(res.report.assurance.reasons.some((r) => r.code === 'EXPECTED_IDENTIFIER_MISSING')).toBe(true);

    // Negative test across every supported IRS form identifier + year (both digital and OCR modes)
    const formHeaders = [
      'Form 1099-B 2025',
      'Form 1099-B 2024',
      'Form 1099-S 2025',
      'Form 1099-Q 2025',
      'Form 1099-G 2025',
      'Form 1099-R 2025',
      'Form 1099-K 2025',
      'Form 1099-DIV 2025',
      'Form 1099-INT 2025',
      'Form 1099-NEC 2025',
      'Form 1099-MISC 2025',
      'Form 1099-SA 2025',
      'Form 1099-DA 2025',
      'Form 1098-T 2025',
      'Form 1098-E 2025',
      'Form 1095-A 2025',
      'Form 1095-B 2025',
      'Form 1042-S 2025',
      'Form W-2 2025',
      'Form W-2G 2025',
      'Form 1040 2025',
    ];
    for (const ocrUsed of [false, true]) {
      const p = makeLinePage(formHeaders, ocrUsed);
      const pats = detectPatternSpans(p, { redactEin: false });
      const prot = detectProtectedSpans(p);
      const { accepted } = enforceZeroCorruption(pats, prot, new Map([[0, p.tokens]]));
      expect(accepted.filter((s) => s.category === 'SSN' || s.category === 'ITIN'), `ocrUsed=${ocrUsed}`).toHaveLength(0);
    }
  });

  it('enforces form identifier floors per page across all pages so page 1 W-2 never masks an unredacted page 2 W-2 or 1099-INT', async () => {
    for (const page2Heading of ['Form W-2 Wage and Tax Statement 2025', 'Form 1099-INT Interest Income 2025']) {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);

      const p1 = doc.addPage([612, 792]);
      p1.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font });
      p1.drawText("a Employee's social security number", { x: 40, y: 700, size: 9, font });
      p1.drawText('900-00-1234', { x: 40, y: 684, size: 10, font });
      p1.drawText("e Employee's name", { x: 40, y: 650, size: 9, font });
      p1.drawText('ALEXANDER J VANCE', { x: 40, y: 634, size: 10, font });
      p1.drawText('742 EVERGREEN TERRACE', { x: 40, y: 618, size: 10, font });
      p1.drawText('SAN FRANCISCO, CA 94105', { x: 40, y: 602, size: 10, font });
      p1.drawText('Box 1 Wages: $125,000.00', { x: 300, y: 684, size: 10, font });

      const p2 = doc.addPage([612, 792]);
      p2.drawText(page2Heading, { x: 40, y: 740, size: 12, font });
      p2.drawText('Box 1 Amount: $4,200.00', { x: 40, y: 700, size: 10, font });

      const res = await redactPdfBufferNode(new Uint8Array(await doc.save()), {
        enableNer: false,
        ocrMode: 'never',
        verifyOutputPixels: false,
      });
      const floorReason = res.report.assurance.reasons.find((r) => r.code === 'EXPECTED_IDENTIFIER_MISSING');
      expect(floorReason, `Expected floor miss for "${page2Heading}"`).toBeDefined();
      expect(floorReason?.pages).toContain(1);
    }
  });

  it('never copies text hidden under an opaque noise image or render-mode-3 invisible text over a scan into output text layer or redactedText', async () => {
    // Repro A: opaque noise image drawn over hidden text
    const noiseCanvas = createCanvas(420, 60);
    const nctx = noiseCanvas.getContext('2d');
    const imgData = nctx.createImageData(420, 60);
    for (let i = 0; i < imgData.data.length; i += 4) {
      const v = ((i * 1103515245 + 12345) >>> 16) & 0xff;
      imgData.data[i] = v;
      imgData.data[i + 1] = (v * 3) & 0xff;
      imgData.data[i + 2] = (v * 7) & 0xff;
      imgData.data[i + 3] = 255;
    }
    nctx.putImageData(imgData, 0, 0);

    const docA = await PDFDocument.create();
    const pA = docA.addPage([612, 792]);
    const fontA = await docA.embedFont(StandardFonts.Helvetica);
    pA.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font: fontA });
    pA.drawText('SSN: 900-00-1234', { x: 40, y: 710, size: 10, font: fontA });
    pA.drawText('Box 1 Wages: $95,000.00', { x: 40, y: 680, size: 10, font: fontA });
    // Hidden text drawn FIRST, then covered by opaque textured noise image
    pA.drawText('Prepared for Marigold Thackeray of 77 Quillfeather Lane', { x: 40, y: 500, size: 11, font: fontA });
    const noiseImg = await docA.embedPng(noiseCanvas.toBuffer('image/png'));
    pA.drawImage(noiseImg, { x: 32, y: 486, width: 340, height: 42 });

    const resA = await redactPdfBufferNode(new Uint8Array(await docA.save()), {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(resA.verdict).toBe('review');
    expect(resA.withheld).toBe(true);
    expect(resA.report.droppedHiddenTokenCount).toBeGreaterThanOrEqual(1);
    expect(resA.redactedText).toBe('');

    // Repro B: Tr=3 invisible text over a scanned image
    const scanCanvas = createCanvas(1200, 1550);
    const sctx = scanCanvas.getContext('2d');
    sctx.fillStyle = '#ffffff';
    sctx.fillRect(0, 0, 1200, 1550);
    sctx.fillStyle = '#000000';
    sctx.font = 'bold 34px sans-serif';
    sctx.fillText('Form W-2 Wage and Tax Statement 2025', 80, 120);
    sctx.font = '30px sans-serif';
    sctx.fillText('Employee SSN: 900-00-5678', 80, 240);
    sctx.fillText('Box 1 Wages: $88,400.00', 80, 360);

    const docB = await PDFDocument.create();
    const pB = docB.addPage([612, 792]);
    const fontB = await docB.embedFont(StandardFonts.Helvetica);
    const scanImg = await docB.embedPng(scanCanvas.toBuffer('image/png'));
    pB.drawImage(scanImg, { x: 0, y: 0, width: 612, height: 792 });
    pB.pushOperators(pushGraphicsState(), setTextRenderingMode(TextRenderingMode.Invisible));
    pB.drawText('Thackeray Marigold Quillfeather household', { x: 40, y: 660, size: 14, font: fontB });
    pB.pushOperators(popGraphicsState());

    const docBBytes = new Uint8Array(await docB.save());
    const resB = await redactPdfBufferNode(docBBytes, {
      enableNer: false,
      ocrMode: 'auto',
      verifyOutputPixels: true,
    });
    expect(resB.withheld).toBe(true);
    const { extractedText: outTextB, redactedText: redTextB } = await burnForTestInspection(docBBytes, {
      enableNer: false,
      ocrMode: 'auto',
    });
    expect(outTextB).not.toContain('Thackeray');
    expect(outTextB).not.toContain('Marigold');
    expect(outTextB).not.toContain('Quillfeather');
    expect(redTextB).not.toContain('Thackeray');
    expect(redTextB).not.toContain('Marigold');
    expect(redTextB).not.toContain('Quillfeather');
    expect(outTextB).toContain('88,400.00');
  });

  it('scales /UserUnit text advance widths consistently with viewport coordinates', async () => {
    const pdf = new NodePdfJsAdapter();
    const measured: Record<string, number> = {};
    for (const userUnit of [1, 2, 0.5]) {
      const doc = await PDFDocument.create();
      const page = doc.addPage([612, 792]);
      if (userUnit !== 1) {
        page.node.set(PDFName.of('UserUnit'), PDFNumber.of(userUnit));
      }
      const font = await doc.embedFont(StandardFonts.Helvetica);
      page.drawText('WWWWWWWW', { x: 100, y: 700, size: 12, font });
      const pages = await pdf.extractPages(new Uint8Array(await doc.save()));
      const tok = pages[0]?.tokens.find((t) => t.str === 'WWWWWWWW');
      expect(tok).toBeDefined();
      measured[String(userUnit)] = tok!.w;
    }
    expect(measured['1']!).toBeCloseTo(90.624, 1);
    expect(measured['2']!).toBeCloseTo(181.248, 1);
    expect(measured['0.5']!).toBeCloseTo(45.312, 1);
  });

  it('enforces selfAudit.passed === (verdict === "pass"), Node ocrMode="never" pixel-verify parity, and output withholding when blocked', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font });
    page.drawText('SSN: 900-00-1234', { x: 40, y: 700, size: 10, font });
    page.drawText('Box 1 Wages: $95,000.00', { x: 40, y: 670, size: 10, font });
    const bytes = new Uint8Array(await doc.save());

    // When pixel verification is skipped, verdict is 'unverified' and passed MUST be false.
    const skipped = await redactPdfBufferNode(bytes, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(skipped.report.selfAudit.verdict).toBe('unverified');
    expect(skipped.report.selfAudit.passed).toBe(false);

    // With ocrMode='never' and default verifyOutputPixels=true (and local eng.traineddata), Node runs pixel verification (matching browser).
    const parity = await redactPdfBufferNode(bytes, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: true,
    });
    expect(parity.report.selfAudit.pixelVerificationRun).toBe(true);
    expect(parity.report.selfAudit.verdict).toBe('pass');
    expect(parity.report.selfAudit.passed).toBe(true);

    // Blocked job withholds pdfBytes and redactedText unless allowUnverified: true
    const scanCanvas = createCanvas(800, 1000);
    const sctx = scanCanvas.getContext('2d');
    sctx.fillStyle = '#ffffff';
    sctx.fillRect(0, 0, 800, 1000);
    sctx.fillStyle = '#000000';
    sctx.font = 'bold 30px sans-serif';
    sctx.fillText('SSN: 900-00-4444', 60, 120);
    const scanDoc = await PDFDocument.create();
    const sp = scanDoc.addPage([612, 792]);
    sp.drawImage(await scanDoc.embedPng(scanCanvas.toBuffer('image/png')), { x: 0, y: 0, width: 612, height: 792 });
    const scanBytes = new Uint8Array(await scanDoc.save());

    const blocked = await redactPdfBufferNode(scanBytes, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(blocked.report.assurance.level).toBe('blocked');
    expect(blocked.withheld).toBe(true);
    expect(blocked.pdfBytes.byteLength).toBe(0);
    expect(blocked.redactedText).toBe('');
  });

  it('detects 1D barcodes before grid-rule removal and detects PDF417/QR 2D barcodes without false-firing on grid lines', () => {
    const scale = 2; // 144 DPI
    const w = 600;
    const h = 400;
    const c = createCanvas(w, h);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#000000';

    // 1D barcode: 26 parallel vertical bars (1-2pt wide, 30pt tall) at (40..150 pt, 40..70 pt)
    let bx = 80;
    for (let i = 0; i < 26; i += 1) {
      const barW = i % 3 === 0 ? 4 : 2;
      ctx.fillRect(bx, 80, barW, 64);
      bx += barW + (i % 2 === 0 ? 4 : 2);
    }

    // Compact QR-like 2D module grid (32x32 pt = 64x64 px) at (220..252 pt, 40..72 pt)
    for (let ry = 0; ry < 16; ry += 1) {
      for (let rx = 0; rx < 16; rx += 1) {
        if (((rx * 17 + ry * 31 + ((rx * ry) >> 1) + ((rx + ry) >> 2)) & 1) === 0) {
          ctx.fillRect(440 + rx * 4, 80 + ry * 4, 4, 4);
        }
      }
    }

    const rgba = ctx.getImageData(0, 0, w, h).data;
    const luma = new Uint8Array(w * h);
    for (let i = 0, p = 0; p < luma.length; i += 4, p += 1) {
      luma[p] = (77 * rgba[i]! + 150 * rgba[i + 1]! + 29 * rgba[i + 2]!) >> 8;
    }
    const analysis = findUnexplainedGlyphClusters({ data: luma, width: w, height: h }, 300, 200, [], scale, scale);
    expect(analysis.barcodeBoxes.length).toBeGreaterThanOrEqual(2);
    const has1D = analysis.barcodeBoxes.some((b) => b.x < 120 && b.w >= 35);
    const has2D = analysis.barcodeBoxes.some((b) => b.x >= 200);
    expect(has1D).toBe(true);
    expect(has2D).toBe(true);
    // Sanity check direct detectBarcodeRegions still works on 2D mask
    const mask = buildInkMask({ data: luma, width: w, height: h }, INK_LUMA_THRESHOLD);
    expect(detectBarcodeRegions(mask, w, h, scale, scale).length).toBeGreaterThanOrEqual(1);
  });

  it('hardens CLI against symlink/hardlink overwrite, --out inside input dir, --keep-filenames collisions, PII filename echo, and exit code 2', async () => {
    const dir = makeTempDir('tach-redact-cli-hardening-');
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font });
    page.drawText('Employee SSN: 900-00-1234', { x: 40, y: 700, size: 10, font });
    page.drawText('Employee Name: Alex Example', { x: 40, y: 680, size: 10, font });
    page.drawText('Employee Address: 123 Main Street', { x: 40, y: 660, size: 10, font });
    page.drawText('Box 1 Wages: $100,000.00', { x: 40, y: 630, size: 10, font });
    const pdfBytes = new Uint8Array(await doc.save());

    // 1. Invalid flags must return exit code 2 consistently
    expect(await runCli(['--invalid-flag'], { writeOut: () => {}, writeErr: () => {} })).toBe(2);
    expect(await runCli(['in.pdf', '--out', 'out.pdf', '--ocr', 'nonsense'], { writeOut: () => {}, writeErr: () => {} })).toBe(2);

    // 2. Symlink and hardlink self-overwrite must be refused without mutating original
    const piiInput = join(dir, 'Alex_Example_900-00-1234.pdf');
    writeFileSync(piiInput, pdfBytes);
    const origSha = createHash('sha256').update(readFileSync(piiInput)).digest('hex');

    const symAlias = join(dir, 'alias.pdf');
    symlinkSync(piiInput, symAlias);
    await expect(
      runCli([piiInput, '--out', symAlias, '--no-ner', '--ocr', 'never', '--no-pixel-verify'], {
        writeOut: () => {},
        writeErr: () => {},
      }),
    ).rejects.toThrow(/overwrite/i);
    expect(createHash('sha256').update(readFileSync(piiInput)).digest('hex')).toBe(origSha);

    const hardAlias = join(dir, 'hardlink.pdf');
    linkSync(piiInput, hardAlias);
    await expect(
      runCli([piiInput, '--out', hardAlias, '--no-ner', '--ocr', 'never', '--no-pixel-verify'], {
        writeOut: () => {},
        writeErr: () => {},
      }),
    ).rejects.toThrow(/overwrite/i);

    // 3. --report-json must NOT echo raw PII-bearing input filename by default;
    // privacy-uncertain (--no-ner --no-pixel-verify) withholds even under --accept-review!
    const safeOut = join(dir, 'public.pdf');
    const jsonLines: string[] = [];
    const withheldCode = await runCli(
      [piiInput, '--out', safeOut, '--no-ner', '--ocr', 'never', '--no-pixel-verify', '--report-json', '--accept-review'],
      { writeOut: (l) => jsonLines.push(l), writeErr: () => {} },
    );
    expect(withheldCode).toBe(3);
    expect(existsSync(safeOut)).toBe(false);
    const jsonText = jsonLines.join('\n');
    expect(jsonText).not.toContain('Alex_Example');
    expect(jsonText).not.toContain('900-00-1234');

    // 4. Directory mode: refuse --out inside input dir, and preserve subdirs for --keep-filenames on verified runs
    const batchIn = join(dir, 'batch-in');
    mkdirSync(join(batchIn, 'A'), { recursive: true });
    mkdirSync(join(batchIn, 'B'), { recursive: true });
    writeFileSync(join(batchIn, 'A', 'w2.pdf'), pdfBytes);
    writeFileSync(join(batchIn, 'B', 'w2.pdf'), pdfBytes);

    await expect(
      runCli([batchIn, '--out', join(batchIn, 'nested-out'), '--no-ner', '--ocr', 'never', '--no-pixel-verify'], {
        writeOut: () => {},
        writeErr: () => {},
      }),
    ).rejects.toThrow(/inside|overwrite/i);

    const batchOut = join(dir, 'batch-out');
    const batchTxt = join(dir, 'batch-txt');
    const batchCode = await runCli(
      [batchIn, '--out', batchOut, '--text-out', batchTxt, '--keep-filenames'],
      { writeOut: () => {}, writeErr: () => {} },
    );
    expect(batchCode).toBe(0);
    expect(existsSync(join(batchOut, 'A', 'w2.pdf'))).toBe(true);
    expect(existsSync(join(batchOut, 'B', 'w2.pdf'))).toBe(true);
    expect(existsSync(join(batchTxt, 'A', 'w2.txt'))).toBe(true);
    expect(existsSync(join(batchTxt, 'B', 'w2.txt'))).toBe(true);
  });

  it('ships canonical Apache-2.0 LICENSE and writes Producer="tach-redact" without CreationDate/ModDate', async () => {
    const licenseSha = createHash('sha256').update(readFileSync(join(REPO_ROOT, 'LICENSE'))).digest('hex');
    expect(licenseSha).toBe('cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30');
    expect(existsSync(join(REPO_ROOT, 'NOTICE'))).toBe(true);

    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form W-2 2025', { x: 40, y: 740, size: 12, font });
    page.drawText('SSN: 900-00-1234', { x: 40, y: 700, size: 10, font });
    page.drawText('Wages: $100,000.00', { x: 40, y: 670, size: 10, font });
    const prodDoc = new Uint8Array(await doc.save());
    const burned = await burnForTestInspection(prodDoc, { enableNer: false, ocrMode: 'never' });
    const outDoc = await PDFDocument.load(burned.pdfBytes, { updateMetadata: false });
    expect(outDoc.getProducer()).toBe('tach-redact');
    expect(outDoc.getCreationDate()).toBeUndefined();
    expect(outDoc.getModificationDate()).toBeUndefined();
  });

  it('surfaces explicit IMAGE_DECODE_FAILED blocking reason when a page image fails to decode in pdf.js', async () => {
    // Build a PDF with a corrupt JPXDecode image stream so pdf.js fails to decode it
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form W-2 2025', { x: 40, y: 740, size: 12, font });
    page.drawText('Wages: $50,000.00', { x: 40, y: 700, size: 10, font });

    const badJpxStream = doc.context.stream(new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04]), {
      Type: 'XObject',
      Subtype: 'Image',
      Width: 100,
      Height: 100,
      ColorSpace: 'DeviceRGB',
      BitsPerComponent: 8,
      Filter: 'JPXDecode',
    });
    const badJpxRef = doc.context.register(badJpxStream);
    page.node.setXObject(PDFName.of('BadImg'), badJpxRef);
    const contentStream = doc.context.stream('q 200 0 0 200 40 400 cm /BadImg Do Q');
    const contentRef = doc.context.register(contentStream);
    const existingContents = page.node.Contents();
    if (existingContents !== undefined) {
      page.node.set(PDFName.of('Contents'), doc.context.obj([existingContents, contentRef]));
    }
    const bytes = new Uint8Array(await doc.save());

    const canvas = await NodeCanvasAdapter.create();
    const pdf = new NodePdfJsAdapter();
    const ocr = new NodeTesseractOcrAdapter();
    try {
      const res = await redactPdf(bytes, { pdf, canvas, ocr }, { enableNer: false, ocrMode: 'auto', verifyOutputPixels: false });
      expect(res.report.assurance.level).toBe('blocked');
      expect(res.report.assurance.reasons.some((r) => r.code === 'IMAGE_DECODE_FAILED')).toBe(true);
    } finally {
      await ocr.dispose();
    }
  });

  it('never misclassifies unformatted 9-digit tax amounts ("1a Wages 123456789") as SSN/ITIN and never spills DL/customer anchors into tax years or dollars', async () => {
    // 1. Bare 9-digit wage amounts on Form 1040 must NOT become SSN/ITIN
    const docWages = await PDFDocument.create();
    const pw = docWages.addPage([612, 792]);
    const fw = await docWages.embedFont(StandardFonts.Helvetica);
    pw.drawText('Form 1040 2025', { x: 40, y: 740, size: 12, font: fw });
    pw.drawText('Taxpayer Name: Alex Example', { x: 40, y: 710, size: 10, font: fw });
    pw.drawText('1a Wages 123456789', { x: 40, y: 680, size: 10, font: fw });
    pw.drawText('1b Other income 987654321', { x: 40, y: 660, size: 10, font: fw });
    const wagesBytes = new Uint8Array(await docWages.save());
    const resWages = await redactPdfBufferNode(wagesBytes, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(resWages.withheld).toBe(true);
    expect(resWages.report.countsByCategory.SSN).toBe(0);
    expect(resWages.report.countsByCategory.ITIN).toBe(0);
    expect(resWages.report.assurance.level).not.toBe('verified');
    const burnedWages = await burnForTestInspection(wagesBytes, { enableNer: false, ocrMode: 'never' });
    expect(burnedWages.redactedText).toContain('123456789');
    expect(burnedWages.redactedText).toContain('987654321');
    expect(burnedWages.redactedText).not.toContain('Alex Example');

    // 2. Single-value DL/customer/savings labels must NOT spill onto "Total interest paid in 2025: $1,250.00" or "Savings bonds 2025"
    const docProbe = await PDFDocument.create();
    const pp = docProbe.addPage([612, 792]);
    const fp = await docProbe.embedFont(StandardFonts.Helvetica);
    pp.drawText('Form 1099-INT Interest Income 2025', { x: 40, y: 740, size: 12, font: fp });
    pp.drawText('Recipient SSN: 900-00-1234', { x: 40, y: 710, size: 10, font: fp });
    pp.drawText('Recipient Name: Alex Example', { x: 40, y: 690, size: 10, font: fp });
    pp.drawText('Customer no. 4455667788', { x: 40, y: 665, size: 10, font: fp });
    pp.drawText('Driver license CO 12-345-6789', { x: 40, y: 645, size: 10, font: fp });
    pp.drawText('Total interest paid in 2025: $1,250.00', { x: 40, y: 625, size: 10, font: fp });
    pp.drawText('Savings bonds 2025', { x: 40, y: 605, size: 10, font: fp });
    const probeBytes = new Uint8Array(await docProbe.save());
    const resProbe = await redactPdfBufferNode(probeBytes, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(resProbe.withheld).toBe(true);
    const burnedProbe = await burnForTestInspection(probeBytes, { enableNer: false, ocrMode: 'never' });
    expect(burnedProbe.redactedText).not.toContain('4455667788');
    expect(burnedProbe.redactedText).not.toContain('12-345-6789');
    expect(burnedProbe.redactedText).toContain('2025');
    expect(burnedProbe.redactedText).toContain('$1,250.00');
    expect(burnedProbe.redactedText).toContain('Savings bonds 2025');
  });

  it('drops partially occluded trailing names, gapped TJ Tr=3, char-spaced Tr=3, gapped TJ under noise, and white-out-and-retype hidden text', async () => {
    const noiseCanvas = createCanvas(300, 80);
    const nctx = noiseCanvas.getContext('2d');
    nctx.fillStyle = '#ffffff';
    nctx.fillRect(0, 0, 300, 80);
    nctx.fillStyle = '#222222';
    for (let y = 0; y < 80; y += 3) {
      for (let x = 0; x < 300; x += 3) {
        if ((x * 7 + y * 13) % 2 === 0) nctx.fillRect(x, y, 2, 2);
      }
    }
    const noisePng = noiseCanvas.toBuffer('image/png');

    // 1. Partial-line occlusion: single text item with ONLY trailing name covered by opaque noise image
    const docPartial = await PDFDocument.create();
    const p1 = docPartial.addPage([612, 792]);
    const f1 = await docPartial.embedFont(StandardFonts.Helvetica);
    p1.drawText('Form W-2 2025  SSN: 900-00-1234', { x: 40, y: 740, size: 11, font: f1 });
    p1.drawText('Annual statement for the current tax filing year prepared for Marigold Thackeray', {
      x: 40,
      y: 680,
      size: 11,
      font: f1,
    });
    const img1 = await docPartial.embedPng(noisePng);
    // Cover ONLY "Marigold Thackeray" at the right end of the line
    p1.drawImage(img1, { x: 335, y: 672, width: 140, height: 22 });
    const partialBytes = new Uint8Array(await docPartial.save());
    const resPartial = await redactPdfBufferNode(partialBytes, {
      enableNer: false,
      ocrMode: 'auto',
      verifyOutputPixels: false,
    });
    expect(resPartial.withheld).toBe(true);
    const burnedPartial = await burnForTestInspection(partialBytes, { enableNer: false, ocrMode: 'auto' });
    expect(burnedPartial.redactedText).not.toContain('Marigold');
    expect(burnedPartial.redactedText).not.toContain('Thackeray');
    expect(burnedPartial.redactedText).toContain('Annual statement');
    expect(burnedPartial.extractedText).not.toContain('Marigold');
    expect(burnedPartial.extractedText).not.toContain('Thackeray');

    // 2. White-out rectangle + retype on top
    const docWhiteout = await PDFDocument.create();
    const p2 = docWhiteout.addPage([612, 792]);
    const f2 = await docWhiteout.embedFont(StandardFonts.Helvetica);
    p2.drawText('Form 1099-INT 2025  SSN: 900-00-1234', { x: 40, y: 740, size: 11, font: f2 });
    p2.drawText('Prepared for Marigold Thackeray', { x: 40, y: 680, size: 11, font: f2 });
    p2.drawRectangle({ x: 36, y: 672, width: 260, height: 22, color: rgb(1, 1, 1) });
    p2.drawText('Summary of interest income reported', { x: 40, y: 680, size: 11, font: f2 });
    const whiteoutBytes = new Uint8Array(await docWhiteout.save());
    const resWhiteout = await redactPdfBufferNode(whiteoutBytes, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(resWhiteout.withheld).toBe(true);
    const burnedWhiteout = await burnForTestInspection(whiteoutBytes, { enableNer: false, ocrMode: 'never' });
    expect(burnedWhiteout.redactedText).not.toContain('Marigold');
    expect(burnedWhiteout.redactedText).not.toContain('Thackeray');
    expect(burnedWhiteout.redactedText).toContain('Summary of interest income reported');
    expect(burnedWhiteout.extractedText).not.toContain('Marigold');
    expect(burnedWhiteout.extractedText).not.toContain('Thackeray');

    // 3. Gapped TJ array with Tr=3 and char-spaced 3 Tr 9 Tc (raw PDF operators)
    const docRawOps = await PDFDocument.create();
    const p3 = docRawOps.addPage([612, 792]);
    const f3 = await docRawOps.embedFont(StandardFonts.Helvetica);
    p3.drawText('Form W-2 Wage and Tax Statement 2025  SSN: 900-00-1234', { x: 40, y: 740, size: 11, font: f3 });
    p3.drawText('Box 1 Wages: $95,000.00', { x: 40, y: 620, size: 11, font: f3 });
    const rawStream = docRawOps.context.stream(
      'BT 3 Tr /F1 12 Tf 40 700 Td [(Thackeray) -5000 (Marigold) -5000 (Quillfeather)] TJ 0 -24 Td 9 Tc (SecretName) Tj ET',
    );
    const rawRef = docRawOps.context.register(rawStream);
    const existing = p3.node.Contents();
    if (existing !== undefined) {
      p3.node.set(PDFName.of('Contents'), docRawOps.context.obj([existing, rawRef]));
    }
    const rawBytes = new Uint8Array(await docRawOps.save());
    const resRawOps = await redactPdfBufferNode(rawBytes, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(resRawOps.withheld).toBe(true);
    const burnedRaw = await burnForTestInspection(rawBytes, { enableNer: false, ocrMode: 'never' });
    expect(burnedRaw.redactedText).not.toContain('Thackeray');
    expect(burnedRaw.redactedText).not.toContain('Marigold');
    expect(burnedRaw.redactedText).not.toContain('Quillfeather');
    expect(burnedRaw.redactedText).not.toContain('SecretName');
    expect(burnedRaw.extractedText).not.toContain('Thackeray');
    expect(burnedRaw.extractedText).not.toContain('Marigold');
    expect(burnedRaw.extractedText).not.toContain('Quillfeather');
    expect(burnedRaw.extractedText).not.toContain('SecretName');
  });

  it('redacts realistic Form 1040 multi-column taxpayer/spouse/dependent/preparer names + Phone no., and enforces per-region & per-role form floors', async () => {
    // 1. Realistic multi-column Form 1040 (single-line column headers + merged Last/SSN + Phone no. + Preparer's name)
    const doc1040 = await PDFDocument.create();
    const p = doc1040.addPage([612, 792]);
    const f = await doc1040.embedFont(StandardFonts.Helvetica);
    const line = (y: number, txt: string) => p.drawText(txt, { x: 40, y, size: 10, font: f });
    line(750, 'Form 1040 U.S. Individual Income Tax Return 2025');
    line(732, 'Your first name and middle initial  Last name    Your social security number');
    line(714, 'Jordan Q                             Quillfeather 900 00 1234');
    line(696, "If joint return, spouse's first name Last name    Spouse's social security number");
    line(678, 'Marigold T                           Thackeray    900001235');
    line(660, 'Home address (number and street)      Apt. no.');
    line(642, '4821 Larkspur Hollow Road             12B');
    line(624, 'City, town, or post office            State ZIP code');
    line(606, 'Bellweather                           CO    80301-4455');
    line(588, 'Dependents: (1) First name Last name (2) SSN (3) Relationship');
    line(570, 'Wren Quillfeather                    900-00-1236 Daughter');
    line(552, '1a Wages, salaries, tips ............ 125,000.');
    line(534, '35a Refund ......................... 2,310.');
    line(516, 'b Routing number 021000021 c Type Checking d Account number 000123456789');
    line(498, 'Phone no. 555-010-4477   Email address jordan.q@example.com');
    line(480, 'Date of birth 04/17/1986  Identity Protection PIN 123456');
    line(462, "Preparer's name Hollis Vandermeer PTIN P01234567 Firm's EIN 12-3456789");

    const bytes1040Multi = new Uint8Array(await doc1040.save());
    const res1040 = await redactPdfBufferNode(bytes1040Multi, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(res1040.withheld).toBe(true);
    const burned1040 = await burnForTestInspection(bytes1040Multi, { enableNer: false, ocrMode: 'never' });
    for (const secret of [
      'Jordan',
      'Quillfeather',
      'Marigold',
      'Thackeray',
      'Wren',
      'Hollis',
      'Vandermeer',
      '900 00 1234',
      '900001235',
      '900-00-1236',
      '4821 Larkspur',
      '021000021',
      '000123456789',
      '555-010-4477',
      'jordan.q@example.com',
      '04/17/1986',
      'P01234567',
    ]) {
      expect(burned1040.redactedText, `leaked ${secret}`).not.toContain(secret);
    }
    expect(burned1040.redactedText).toContain('125,000.');
    expect(burned1040.redactedText).toContain('2,310.');
    expect(burned1040.redactedText).not.toContain('12-3456789');

    // 2. Stacked W-2 + bare 1099-INT on the SAME page MUST trigger EXPECTED_IDENTIFIER_MISSING
    const docStacked = await PDFDocument.create();
    const ps = docStacked.addPage([612, 792]);
    const fs = await docStacked.embedFont(StandardFonts.Helvetica);
    ps.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 11, font: fs });
    ps.drawText('Employee SSN: 900-00-1234', { x: 40, y: 720, size: 10, font: fs });
    ps.drawText('Employee Name: Alex Example', { x: 40, y: 700, size: 10, font: fs });
    ps.drawText('742 Evergreen Terrace', { x: 40, y: 680, size: 10, font: fs });
    ps.drawText('Form 1099-INT Interest Income 2025', { x: 40, y: 340, size: 11, font: fs });
    ps.drawText('Box 1 Interest income: $410.00', { x: 40, y: 320, size: 10, font: fs });
    const resStacked = await redactPdfBufferNode(new Uint8Array(await docStacked.save()), {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(resStacked.report.assurance.reasons.some((r) => r.code === 'EXPECTED_IDENTIFIER_MISSING')).toBe(true);

    // 3. Page 2 bare W-2 with "Page 2 of 2" or "continued" MUST NOT bypass page-2 floor
    const docCont = await PDFDocument.create();
    const fc = await docCont.embedFont(StandardFonts.Helvetica);
    const cp1 = docCont.addPage([612, 792]);
    cp1.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 11, font: fc });
    cp1.drawText('Employee SSN: 900-00-1234  Employee Name: Alex Example', { x: 40, y: 710, size: 10, font: fc });
    cp1.drawText('742 Evergreen Terrace', { x: 40, y: 690, size: 10, font: fc });
    const cp2 = docCont.addPage([612, 792]);
    cp2.drawText('Form W-2 Wage and Tax Statement 2025  Page 2 of 2', { x: 40, y: 740, size: 11, font: fc });
    cp2.drawText('Box 1 Wages (continued): $50,000.00', { x: 40, y: 700, size: 10, font: fc });
    const resCont = await redactPdfBufferNode(new Uint8Array(await docCont.save()), {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(
      resCont.report.assurance.reasons.some((r) => r.code === 'EXPECTED_IDENTIFIER_MISSING' && r.pages?.includes(1)),
    ).toBe(true);

    // 4. Joint 1040 with taxpayer + dependent SSNs (missing spouse SSN) MUST trigger EXPECTED_IDENTIFIER_MISSING
    const docMissingSpouse = await PDFDocument.create();
    const pm = docMissingSpouse.addPage([612, 792]);
    const fm = await docMissingSpouse.embedFont(StandardFonts.Helvetica);
    pm.drawText('Form 1040 U.S. Individual Income Tax Return 2025', { x: 40, y: 750, size: 11, font: fm });
    pm.drawText('Your first name and middle initial  Last name  Your social security number', { x: 40, y: 730, size: 10, font: fm });
    pm.drawText('Jordan Q  Quillfeather  900-00-1234', { x: 40, y: 712, size: 10, font: fm });
    pm.drawText("If joint return, spouse's first name Last name  Spouse's social security number", { x: 40, y: 694, size: 10, font: fm });
    pm.drawText('Marigold T  Thackeray', { x: 40, y: 676, size: 10, font: fm });
    pm.drawText('Dependents: (1) First name Last name (2) SSN', { x: 40, y: 640, size: 10, font: fm });
    pm.drawText('Wren Quillfeather  900-00-1236', { x: 40, y: 622, size: 10, font: fm });
    const resMissingSpouse = await redactPdfBufferNode(new Uint8Array(await docMissingSpouse.save()), {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(
      resMissingSpouse.report.assurance.reasons.some(
        (r) => r.code === 'EXPECTED_IDENTIFIER_MISSING' && /spouse SSN/i.test(r.message),
      ),
    ).toBe(true);
  });

  it('redacts "Birth: 17 April 1986", spares "Date sold: 2025-04-17", and flags grouped digits & unanchored birth-era dates without audit=pass', async () => {
    // 1. Birth: 17 April 1986 redacted; Date sold: 2025-04-17 preserved without suspicious residual
    const docOk = await PDFDocument.create();
    const po = docOk.addPage([612, 792]);
    const fo = await docOk.embedFont(StandardFonts.Helvetica);
    po.drawText('Form 1099-B 2025', { x: 40, y: 740, size: 11, font: fo });
    po.drawText('Recipient SSN: 900-00-1234', { x: 40, y: 715, size: 10, font: fo });
    po.drawText('Recipient Name: Alex Example', { x: 40, y: 695, size: 10, font: fo });
    po.drawText('Birth: 17 April 1986', { x: 40, y: 675, size: 10, font: fo });
    po.drawText('Date sold: 2025-04-17   Proceeds: $1,250.00', { x: 40, y: 655, size: 10, font: fo });
    const okBytes = new Uint8Array(await docOk.save());
    const resOk = await redactPdfBufferNode(okBytes, {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(resOk.withheld).toBe(true);
    const burnedOk = await burnForTestInspection(okBytes, { enableNer: false, ocrMode: 'never' });
    expect(burnedOk.redactedText).not.toContain('17 April 1986');
    expect(burnedOk.redactedText).toContain('2025-04-17');
    // Page contains a birth cue ("Birth:"), so v0.4.0 conservatively keeps the date on that page
    // unburned AND flags review rather than granting verified.
    expect(resOk.report.assurance.level).toBe('review');

    // 2. Standalone grouped digits ("1234 5678 9012") and unanchored birth-era date ("17 April 1986") trigger review & verdict !== pass
    const docSusp = await PDFDocument.create();
    const ps = docSusp.addPage([612, 792]);
    const fs = await docSusp.embedFont(StandardFonts.Helvetica);
    ps.drawText('Statement 2025', { x: 40, y: 740, size: 11, font: fs });
    ps.drawText('SSN: 900-00-1234', { x: 40, y: 715, size: 10, font: fs });
    ps.drawText('1234 5678 9012', { x: 40, y: 685, size: 10, font: fs });
    ps.drawText('17 April 1986', { x: 40, y: 660, size: 10, font: fs });
    const resSusp = await redactPdfBufferNode(new Uint8Array(await docSusp.save()), {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(resSusp.report.selfAudit.residualSuspiciousCount).toBeGreaterThanOrEqual(2);
    expect(resSusp.report.selfAudit.passed).toBe(false);
    expect(resSusp.report.assurance.level).toBe('review');
    expect(
      resSusp.report.assurance.reasons.some(
        (r) => r.code === 'UNVERIFIED_RESIDUAL_CONTENT' || r.code === 'AMBIGUOUS_TOKEN_KEPT',
      ),
    ).toBe(true);
  });

  it('covers full 1D barcode extent, detects 65-bar USPS IMb (heights 3.6/7.0/10.4pt), and detects 90pt QR codes', () => {
    const scale = 2; // 144 DPI
    const w = 900;
    const h = 500;
    const c = createCanvas(w, h);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#000000';

    // 1. Full 1D barcode spanning x=40..256pt (80..512px) including wide bars and 6.5pt gaps
    let bxPt = 40;
    let bi = 0;
    while (bxPt < 252) {
      const barW = bi % 5 === 0 ? 5.0 : bi % 3 === 0 ? 3.2 : 1.5;
      ctx.fillRect(Math.round(bxPt * scale), 60, Math.round(barW * scale), 72);
      bxPt += barW + (bi % 4 === 0 ? 6.5 : 2.5);
      bi += 1;
    }

    // 2. USPS Intelligent Mail Barcode (IMb): 65 vertical bars, 1.4pt wide, 3.3pt pitch, heights 3.6 / 7.0 / 10.4pt
    const imbYCenterPt = 110;
    for (let i = 0; i < 65; i += 1) {
      const state = i % 4; // 0=tracker, 1=ascender, 2=descender, 3=full
      const topPt = state === 1 || state === 3 ? imbYCenterPt - 5.2 : imbYCenterPt - 1.8;
      const hPt = state === 0 ? 3.6 : state === 3 ? 10.4 : 7.0;
      ctx.fillRect(Math.round((40 + i * 3.3) * scale), Math.round(topPt * scale), Math.round(1.4 * scale), Math.round(hPt * scale));
    }

    // 3. Real 90pt Version-1 QR-scale 21x21 symbol (module = 90/21 = 4.29pt = ~8.6px) at x=320..410pt, y=40..130pt
    const modPx = Math.round((90 / 21) * scale);
    const qrX0 = 320 * scale;
    const qrY0 = 40 * scale;
    for (let r = 0; r < 21; r += 1) {
      for (let col = 0; col < 21; col += 1) {
        // Finder patterns at 3 corners + pseudo-random data modules
        const inFinder =
          (r < 7 && col < 7) || (r < 7 && col >= 14) || (r >= 14 && col < 7);
        let dark = false;
        if (inFinder) {
          const lr = r < 7 ? r : r - 14;
          const lc = col < 7 ? col : col - 14;
          dark = lr === 0 || lr === 6 || lc === 0 || lc === 6 || (lr >= 2 && lr <= 4 && lc >= 2 && lc <= 4);
        } else {
          dark = ((r * 7 + col * 11 + ((r * col) >> 1) + (r >> 1)) & 1) === 0;
        }
        if (dark) {
          ctx.fillRect(qrX0 + col * modPx, qrY0 + r * modPx, modPx, modPx);
        }
      }
    }

    const rgba = ctx.getImageData(0, 0, w, h).data;
    const luma = new Uint8Array(w * h);
    for (let i = 0, p = 0; p < luma.length; i += 4, p += 1) {
      luma[p] = (77 * rgba[i]! + 150 * rgba[i + 1]! + 29 * rgba[i + 2]!) >> 8;
    }
    const analysis = findUnexplainedGlyphClusters({ data: luma, width: w, height: h }, w / scale, h / scale, [], scale, scale);

    // Full 1D barcode coverage check (x ~ 40..256pt, NOT truncated at 140pt!)
    const box1D = analysis.barcodeBoxes.find((b) => b.y < 60 && b.x < 60);
    expect(box1D).toBeDefined();
    expect(box1D!.x).toBeLessThanOrEqual(42);
    expect(box1D!.x + box1D!.w).toBeGreaterThanOrEqual(248);

    // USPS IMb detected
    const boxImb = analysis.barcodeBoxes.find((b) => b.y >= 95 && b.y <= 120 && b.w >= 180);
    expect(boxImb).toBeDefined();

    // 90pt QR detected
    const boxQr = analysis.barcodeBoxes.find((b) => b.x >= 310 && b.w >= 80 && b.h >= 80);
    expect(boxQr).toBeDefined();
  });

  it('enforces --force overwrite policy, neutral outputFile JSON, sanitized extra-arg errors, redactPdfFile PDF/text collision guard, and structured blocked on ocrMode=always without OCR data', async () => {
    const dir = makeTempDir('tach-redact-cli-r2-');
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font });
    page.drawText('Employee SSN: 900-00-1234', { x: 40, y: 700, size: 11, font });
    page.drawText('Employee Name: Alex Example', { x: 40, y: 676, size: 11, font });
    page.drawText('Employee Address: 123 Main Street', { x: 40, y: 652, size: 11, font });
    page.drawText('Box 1 Wages: $100,000.00', { x: 40, y: 620, size: 11, font });
    const bytes = new Uint8Array(await doc.save());

    const inPath = join(dir, 'Alex_Example_W2.pdf');
    const piiOutPath = join(dir, 'Alex_Example_Out_900-00-1234.pdf');
    writeFileSync(inPath, bytes);

    // 1. Extra positional argument error must NOT echo raw PII path
    const errLines: string[] = [];
    const extraCode = await runCli([inPath, '--out', piiOutPath, 'EXTRA_SECRET_900-00-9999.pdf'], {
      writeOut: () => {},
      writeErr: (l) => errLines.push(l),
    });
    expect(extraCode).toBe(2);
    expect(errLines.join('\n')).not.toContain('EXTRA_SECRET');

    // 2. First write succeeds on verified run and neutralizes BOTH inputFile AND outputFile in --report-json by default
    const outLines: string[] = [];
    const firstCode = await runCli(
      [inPath, '--out', piiOutPath, '--report-json'],
      { writeOut: (l) => outLines.push(l), writeErr: () => {} },
    );
    expect(firstCode).toBe(0);
    const jsonOut = outLines.join('\n');
    expect(jsonOut).not.toContain('Alex_Example');
    expect(jsonOut).not.toContain('900-00-1234');
    expect(JSON.parse(jsonOut).outputFile).toBe('output-1.pdf');

    // 3. Re-running onto existing output WITHOUT --force MUST refuse; WITH --force succeeds
    await expect(
      runCli([inPath, '--out', piiOutPath], {
        writeOut: () => {},
        writeErr: () => {},
      }),
    ).rejects.toThrow(/--force/i);

    const forceCode = await runCli(
      [inPath, '--out', piiOutPath, '--force'],
      { writeOut: () => {}, writeErr: () => {} },
    );
    expect(forceCode).toBe(0);

    // 4. Direct API redactPdfFile refuses identical outputPath and textOutPath
    await expect(
      redactPdfFile(inPath, join(dir, 'same.pdf'), {
        textOutPath: join(dir, 'same.pdf'),
        enableNer: false,
        ocrMode: 'never',
        verifyOutputPixels: false,
      }),
    ).rejects.toThrow(/collid|differ/i);

    // 5. ocrMode='always' without OCR assets returns structured `blocked` instead of throwing (matching Browser parity)
    const missingOcrRes = await redactPdfBufferNode(bytes, {
      enableNer: false,
      ocrMode: 'always',
      ocrDataPath: join(dir, 'nonexistent-eng.traineddata'),
      verifyOutputPixels: false,
    });
    expect(missingOcrRes.report.assurance.level).toBe('blocked');
    expect(missingOcrRes.withheld).toBe(true);
    expect(missingOcrRes.pdfBytes.byteLength).toBe(0);
  });

  it('detects PDF417 stacked barcodes (start/stop white gaps at X=1.1-1.44pt), 10pt wide-bar 1D full extent, and 90-deg rotated 1D & IMb without false-firing on large text', () => {
    const scale = 2; // 144 DPI
    const w = 1100;
    const h = 900;
    const c = createCanvas(w, h);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#000000';

    // 1. Structurally faithful PDF417 (X=1.2pt, 14 rows, rowH=3.6pt, start=81111113, data codewords, stop=711311121)
    const drawPdf417 = (x0Pt: number, y0Pt: number, xPt: number, rows: number): void => {
      const rowHPt = xPt * 3;
      const start = [8, 1, 1, 1, 1, 1, 1, 3];
      const stop = [7, 1, 1, 3, 1, 1, 1, 2, 1];
      for (let r = 0; r < rows; r += 1) {
        let curX = x0Pt;
        const yPx = Math.round((y0Pt + r * rowHPt) * scale);
        const hPx = Math.max(2, Math.round(rowHPt * scale));
        for (let k = 0; k < start.length; k += 1) {
          if (k % 2 === 0) ctx.fillRect(Math.round(curX * scale), yPx, Math.max(1, Math.round(start[k]! * xPt * scale)), hPx);
          curX += start[k]! * xPt;
        }
        // 5 17-module codewords (4 bars + 4 spaces each)
        for (let cw = 0; cw < 5; cw += 1) {
          const seed = (r * 31 + cw * 17 + 5) % 4;
          const widths = seed === 0 ? [3, 1, 2, 2, 3, 2, 2, 2] : seed === 1 ? [2, 3, 1, 2, 2, 3, 2, 2] : seed === 2 ? [1, 2, 4, 1, 2, 3, 2, 2] : [2, 1, 2, 3, 1, 2, 4, 2];
          for (let k = 0; k < widths.length; k += 1) {
            if (k % 2 === 0) ctx.fillRect(Math.round(curX * scale), yPx, Math.max(1, Math.round(widths[k]! * xPt * scale)), hPx);
            curX += widths[k]! * xPt;
          }
        }
        for (let k = 0; k < stop.length; k += 1) {
          if (k % 2 === 0) ctx.fillRect(Math.round(curX * scale), yPx, Math.max(1, Math.round(stop[k]! * xPt * scale)), hPx);
          curX += stop[k]! * xPt;
        }
      }
    };
    drawPdf417(40, 40, 1.2, 14);
    drawPdf417(40, 130, 1.44, 14);

    // 2. 1D barcode with a 10pt wide bar near x=54.5pt (must cover ENTIRE x=40..256pt!)
    const bars1D: readonly [number, number][] = [
      [41.5, 4.5], [47, 2], [50, 1.5], [54.5, 10], [74.5, 4.5], [83, 3], [87.5, 3], [92, 1.5],
      [97.5, 7.5], [106, 2], [109, 1.5], [112, 3], [116, 2], [119, 6], [126.5, 3], [130.5, 2],
      [133.5, 6], [140.5, 3.5], [146.5, 1.5], [151, 1.5], [153.5, 2], [156.5, 1.5],
    ];
    for (const [xPt, wPt] of bars1D) {
      ctx.fillRect(Math.round(xPt * scale), Math.round(230 * scale), Math.round(wPt * scale), Math.round(43 * scale));
    }

    // 3. 90-degree rotated 1D barcode (horizontal bars stacked vertically at x=350..390pt, y=40..170pt)
    let ryPt = 40;
    for (let i = 0; i < 20; i += 1) {
      const hPt = i % 4 === 0 ? 4.0 : 1.8;
      ctx.fillRect(Math.round(350 * scale), Math.round(ryPt * scale), Math.round(40 * scale), Math.round(hPt * scale));
      ryPt += hPt + (i % 3 === 0 ? 4.5 : 2.2);
    }

    // 4. 90-degree rotated USPS IMb (65 horizontal bars stacked vertically at x=450..462pt, y=40..255pt)
    const imbXCenter = 456;
    for (let i = 0; i < 65; i += 1) {
      const state = i % 4;
      const leftPt = state === 1 || state === 3 ? imbXCenter - 5.2 : imbXCenter - 1.8;
      const wPt = state === 0 ? 3.6 : state === 3 ? 10.4 : 7.0;
      ctx.fillRect(Math.round(leftPt * scale), Math.round((40 + i * 3.3) * scale), Math.round(wPt * scale), Math.round(1.4 * scale));
    }

    const rgba = ctx.getImageData(0, 0, w, h).data;
    const luma = new Uint8Array(w * h);
    for (let i = 0, p = 0; p < luma.length; i += 4, p += 1) {
      luma[p] = (77 * rgba[i]! + 150 * rgba[i + 1]! + 29 * rgba[i + 2]!) >> 8;
    }
    const analysis = findUnexplainedGlyphClusters({ data: luma, width: w, height: h }, w / scale, h / scale, [], scale, scale);

    expect(analysis.barcodeBoxes.some((b) => b.y >= 30 && b.y <= 50 && b.x <= 45 && b.w >= 130)).toBe(true); // PDF417 X=1.2
    expect(analysis.barcodeBoxes.some((b) => b.y >= 120 && b.y <= 140 && b.x <= 45 && b.w >= 150)).toBe(true); // PDF417 X=1.44
    const full1D = analysis.barcodeBoxes.find((b) => b.y >= 220 && b.y <= 240);
    expect(full1D).toBeDefined();
    expect(full1D!.x).toBeLessThanOrEqual(43);
    expect(full1D!.x + full1D!.w).toBeGreaterThanOrEqual(156);
    expect(analysis.barcodeBoxes.some((b) => b.x >= 340 && b.x <= 360 && b.h >= 80)).toBe(true); // Rotated 1D
    expect(analysis.barcodeBoxes.some((b) => b.x >= 445 && b.x <= 465 && b.h >= 180)).toBe(true); // Rotated IMb
  });

  it('rejects box-only re-burn findings over protected amounts, rejects bars with a 25px white center stripe, enforces per-page protected token counts, and spares 1a Wages / 35a Refund under real OCR', async () => {
    // 1. Box-only finding (empty tokenIndices, like output_closure) overlapping a protected dollar amount MUST be rejected
    const protTok: PageToken = { str: '$1,250.00', x: 200, y: 100, w: 50, h: 12, fontSize: 10, page: 0, tokenIndex: 5 };
    const protPage: PageData = { pageIndex: 0, width: 612, height: 792, tokens: [protTok], rawCharCount: 9, isImageOnly: false, ocrUsed: false };
    const protSpans = detectProtectedSpans(protPage);
    expect(protSpans.length).toBe(1);
    const filtered = enforceZeroCorruption(
      [
        {
          id: 'out_p0_0',
          page: 0,
          category: 'SSN',
          bbox: { x: 200, y: 100, w: 50, h: 12 },
          confidence: 0.95,
          source: 'output_closure',
          tokenIndices: [],
          value: '900-00-1234',
        },
      ],
      protSpans,
      new Map([[0, [protTok]]]),
    );
    expect(filtered.accepted).toHaveLength(0);
    expect(filtered.rejectedCount).toBe(1);

    // 2. A 180x55 bar with a 25px solid white horizontal band across its center MUST fail isOpaqueRedactionBar
    const canvasAdapter = await NodeCanvasAdapter.create();
    const surf = canvasAdapter.createSurface(300, 120);
    surf.drawRedactionBar(20, 20, 180, 55, '[NAME]');
    expect(isOpaqueRedactionBar(surf, 20, 20, 180, 55)).toBe(true);
    // Punch a 25px white band across the middle of the bar
    surf.ctx.fillStyle = '#ffffff';
    surf.ctx.fillRect(20, 35, 180, 25);
    expect(isOpaqueRedactionBar(surf, 20, 20, 180, 55)).toBe(false);

    // 3. Per-page protectedTokensPreserved: a token on page 1 must NOT satisfy a dropped token on page 2
    const doc2 = await PDFDocument.create();
    const f2 = await doc2.embedFont(StandardFonts.Helvetica);
    const pg1 = doc2.addPage([612, 792]);
    pg1.drawText('$1,250.00', { x: 40, y: 700, size: 11, font: f2 });
    const pg2 = doc2.addPage([612, 792]);
    pg2.drawText('Page 2 text only', { x: 40, y: 700, size: 11, font: f2 });
    const out2Bytes = new Uint8Array(await doc2.save());
    const insp2 = await inspectOutputDocument(out2Bytes, false, new NodePdfJsAdapter());
    const audit2 = reconcileOutputAudit(
      insp2,
      [],
      [{ str: '$1,250.00', x: 40, y: 80, w: 50, h: 12, fontSize: 11, page: 1, tokenIndex: 0 }],
      { visualBarsVerified: true, barStraddleClean: true, pixelVerificationRun: true },
    );
    expect(audit2.protectedTokensPreserved).toBe(0);
    expect(audit2.protectedTokensExpected).toBe(1);
    expect(audit2.passed).toBe(false);

    // 4. Real output-OCR on realistic 1040 must NOT re-burn "1a Wages, salaries, tips" or "35a Refund" as [REDACTED:NAME]
    const doc1040 = await PDFDocument.create();
    const p = doc1040.addPage([612, 792]);
    const f = await doc1040.embedFont(StandardFonts.Helvetica);
    const draw = (y: number, txt: string) => p.drawText(txt, { x: 40, y, size: 10, font: f });
    draw(750, 'Form 1040 U.S. Individual Income Tax Return 2025');
    draw(732, 'Your first name and middle initial  Last name    Your social security number');
    draw(714, 'Jordan Q                             Quillfeather 900 00 1234');
    draw(696, "If joint return, spouse's first name Last name    Spouse's social security number");
    draw(678, 'Marigold T                           Thackeray    900001235');
    draw(660, 'Dependents: (1) First name Last name (2) SSN (3) Relationship');
    draw(642, 'Wren Quillfeather                    900-00-1236 Daughter');
    draw(624, '1a Wages, salaries, tips ............ 125,000.');
    draw(606, '35a Refund ......................... 2,310.');
    const bytes1040Ocr = new Uint8Array(await doc1040.save());
    const res1040Ocr = await redactPdfBufferNode(bytes1040Ocr, {
      enableNer: false,
      ocrMode: 'auto',
      verifyOutputPixels: true,
    });
    expect(res1040Ocr.withheld).toBe(true);
    const burned1040Ocr = await burnForTestInspection(bytes1040Ocr, { enableNer: false, ocrMode: 'auto' });
    expect(burned1040Ocr.redactedText).toContain('Wages');
    expect(burned1040Ocr.redactedText).toContain('Refund');
    expect(burned1040Ocr.redactedText).toContain('125,000.');
    expect(burned1040Ocr.redactedText).toContain('2,310.');
    expect(burned1040Ocr.redactedText).not.toContain('Jordan');
    expect(burned1040Ocr.redactedText).not.toContain('Wren');
  }, 45_000);

  it('catches inline spouse missing SSN even when dependent SSN is present, and tracks stacked same-page W-2s independently', async () => {
    // 1. Inline spouse row + dependent SSN (missing spouse SSN) MUST trigger EXPECTED_IDENTIFIER_MISSING
    const docJoin = await PDFDocument.create();
    const pj = docJoin.addPage([612, 792]);
    const fj = await docJoin.embedFont(StandardFonts.Helvetica);
    pj.drawText('Form 1040 U.S. Individual Income Tax Return 2025', { x: 40, y: 750, size: 11, font: fj });
    pj.drawText('Filing Status: Married filing jointly', { x: 40, y: 730, size: 10, font: fj });
    pj.drawText('Taxpayer Name: Alex Example   SSN: 900-00-1234', { x: 40, y: 710, size: 10, font: fj });
    pj.drawText('Spouse Name: Sample, Jane', { x: 40, y: 690, size: 10, font: fj });
    pj.drawText('Dependents:', { x: 40, y: 660, size: 10, font: fj });
    pj.drawText('Riley Example   900-00-5678', { x: 40, y: 642, size: 10, font: fj });
    const resJoin = await redactPdfBufferNode(new Uint8Array(await docJoin.save()), {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(resJoin.report.assurance.level).not.toBe('verified');
    expect(resJoin.report.assurance.reasons.some((r) => r.code === 'EXPECTED_IDENTIFIER_MISSING')).toBe(true);

    // 2. Two stacked W-2s on the same page (top complete, bottom bare) MUST record 2 instances and flag bottom W-2
    const docTwoW2 = await PDFDocument.create();
    const p2 = docTwoW2.addPage([612, 792]);
    const f2 = await docTwoW2.embedFont(StandardFonts.Helvetica);
    p2.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 11, font: f2 });
    p2.drawText('Employee SSN: 900-00-1234', { x: 40, y: 720, size: 10, font: f2 });
    p2.drawText('Employee Name: Alex Example', { x: 40, y: 700, size: 10, font: f2 });
    p2.drawText('742 Evergreen Terrace', { x: 40, y: 680, size: 10, font: f2 });
    p2.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 340, size: 11, font: f2 });
    p2.drawText('Box 1 Wages: $60,000.00', { x: 40, y: 320, size: 10, font: f2 });
    const resTwoW2 = await redactPdfBufferNode(new Uint8Array(await docTwoW2.save()), {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(resTwoW2.report.formsByPage?.filter((fi) => fi.formTypes.includes('W-2')).length).toBe(2);
    expect(resTwoW2.report.assurance.reasons.some((r) => r.code === 'EXPECTED_IDENTIFIER_MISSING')).toBe(true);
  });

  it('refuses direct API redactPdfFile overwrite when force is omitted, sanitizes --ocr and unknown-flag errors, warns on stale text-only output, and detects inherited /Parent /Resources JPX', async () => {
    const dir = makeTempDir('tach-redact-r3-fs-');
    const doc = await PDFDocument.create();
    const p = doc.addPage([612, 792]);
    const f = await doc.embedFont(StandardFonts.Helvetica);
    p.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font: f });
    p.drawText('Employee SSN: 900-00-1234', { x: 40, y: 700, size: 11, font: f });
    p.drawText('Employee Name: Alex Example', { x: 40, y: 676, size: 11, font: f });
    p.drawText('Employee Address: 123 Main Street', { x: 40, y: 652, size: 11, font: f });
    p.drawText('Box 1 Wages: $100,000.00', { x: 40, y: 620, size: 11, font: f });
    const bytes = new Uint8Array(await doc.save());

    const inPath = join(dir, 'in.pdf');
    const outPath = join(dir, 'existing.pdf');
    writeFileSync(inPath, bytes);
    writeFileSync(outPath, 'preexisting');

    // 1. Direct API redactPdfFile MUST refuse overwriting existing file when force is omitted
    await expect(
      redactPdfFile(inPath, outPath, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true }),
    ).rejects.toThrow(/--force/i);
    expect(readFileSync(outPath, 'utf8')).toBe('preexisting');

    // With explicit force: true on verified run it succeeds
    const forced = await redactPdfFile(inPath, outPath, {
      enableNer: true,
      ocrMode: 'auto',
      verifyOutputPixels: true,
      force: true,
    });
    expect(forced.written).toBe(true);

    // 2. Invalid --ocr value and unknown flag MUST NOT echo PII filenames
    const errOcr: string[] = [];
    expect(
      await runCli([inPath, '--out', join(dir, 'o1.pdf'), '--ocr', 'SECRET_NAME_900-00-1234.pdf'], {
        writeOut: () => {},
        writeErr: (l) => errOcr.push(l),
      }),
    ).toBe(2);
    expect(errOcr.join('\n')).not.toContain('SECRET_NAME');

    const errFlag: string[] = [];
    expect(
      await runCli([inPath, '--out', join(dir, 'o2.pdf'), '--SECRET_FLAG_900-00-1234'], {
        writeOut: () => {},
        writeErr: (l) => errFlag.push(l),
      }),
    ).toBe(2);
    expect(errFlag.join('\n')).not.toContain('SECRET_FLAG');

    // 3. Blocked forced rerun with stale text-only destination MUST emit stale-output warning
    const staleTxt = join(dir, 'stale.txt');
    writeFileSync(staleTxt, 'old text');
    const staleOut: string[] = [];
    const staleErr: string[] = [];
    const staleCode = await runCli(
      [
        inPath,
        '--out',
        join(dir, 'nonexistent-out.pdf'),
        '--text-out',
        staleTxt,
        '--force',
        '--no-ner',
        '--ocr',
        'always',
        '--ocr-engine',
        'tesseract',
        '--ocr-data',
        join(dir, 'missing-eng.traineddata'),
        '--no-pixel-verify',
        '--report-json',
      ],
      { writeOut: (l) => staleOut.push(l), writeErr: (l) => staleErr.push(l) },
    );
    expect(staleCode).toBe(1);
    expect(JSON.parse(staleOut.join('\n')).staleOutputPresent).toBe(true);
    expect(staleErr.join('\n')).toMatch(/previously written output file/i);

    // 4. Inherited /Parent /Resources JPX XObject MUST be detected by detectWasmCodecPages
    const jpxDoc = await PDFDocument.create();
    const jpxPage = jpxDoc.addPage([200, 200]);
    const jpxStream = jpxDoc.context.stream(new Uint8Array([0x00, 0x00, 0x00, 0x0c]), {
      Type: 'XObject',
      Subtype: 'Image',
      Width: 2,
      Height: 2,
      BitsPerComponent: 8,
      ColorSpace: 'DeviceGray',
      Filter: 'JPXDecode',
    });
    const jpxRef = jpxDoc.context.register(jpxStream);
    const parentRes = jpxDoc.context.obj({ XObject: jpxDoc.context.obj({ Im0: jpxRef }) });
    const pagesNode = jpxDoc.catalog.Pages();
    pagesNode.set(PDFName.of('Resources'), parentRes);
    jpxPage.node.delete(PDFName.of('Resources'));
    const jpxBytes = new Uint8Array(await jpxDoc.save());
    const codecReqs = await detectWasmCodecPages(jpxBytes);
    expect(codecReqs[0]?.jpx).toBe(true);
  });

  it('retains scanned-page barcodes despite OCR hallucinations, downgrades suppressed barcodes to review, and scopes box-only protection veto to output_closure', async () => {
    // 1. Box-only protection veto MUST reject output_closure over protected amounts, NEVER BARCODE
    const protPage: PageData = {
      pageIndex: 0,
      width: 400,
      height: 200,
      tokens: [
        { str: '$1,250.00', x: 50, y: 100, w: 60, h: 12, fontSize: 10, page: 0, tokenIndex: 0 },
      ],
      rawCharCount: 9,
      isImageOnly: false,
      ocrUsed: false,
    };
    const protSpans = detectProtectedSpans(protPage);
    const tokMap = new Map<number, readonly PageToken[]>([[0, protPage.tokens]]);
    const bcClean = enforceZeroCorruption(
      [
        {
          id: 'bc_0',
          page: 0,
          category: 'BARCODE',
          bbox: { x: 45, y: 95, w: 80, h: 25 },
          confidence: 0.92,
          source: 'barcode',
          tokenIndices: [],
        },
        {
          id: 'oc_0',
          page: 0,
          category: 'NAME',
          bbox: { x: 48, y: 98, w: 64, h: 16 },
          confidence: 0.9,
          source: 'output_closure',
          tokenIndices: [],
        },
      ],
      protSpans,
      tokMap,
    );
    expect(bcClean.accepted.map((s) => s.id)).toEqual(['bc_0']);
    expect(bcClean.accounting.rejected).toBe(1);

    // 2. Scanned W-2 with PDF417 where OCR hallucinates 2 gibberish words inside the barcode MUST keep the barcode
    const srcDoc = await PDFDocument.create();
    const sp = srcDoc.addPage([612, 792]);
    const font = await srcDoc.embedFont(StandardFonts.Helvetica);
    sp.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font });
    sp.drawText('Employee SSN: 900-00-1234', { x: 40, y: 700, size: 11, font });
    sp.drawText('Employee Name: Alex Example', { x: 40, y: 676, size: 11, font });
    sp.drawText('Employee Address: 123 Main Street', { x: 40, y: 652, size: 11, font });
    sp.drawText('Box 1 Wages: $125,000.00', { x: 40, y: 620, size: 11, font });
    // Draw a realistic PDF417-shaped stacked 2D barcode at (50, yTop=400, w=110pt, h=24pt)
    const mod = 1.0;
    const bx = 50;
    const byPdf = 792 - 400 - 24;
    const startRuns = [8, 1, 1, 1, 1, 1, 1, 3];
    let curX = bx;
    for (let i = 0; i < startRuns.length; i += 1) {
      if (i % 2 === 0) sp.drawRectangle({ x: curX, y: byPdf, width: startRuns[i]! * mod, height: 24, color: rgb(0, 0, 0) });
      curX += startRuns[i]! * mod;
    }
    for (let r = 0; r < 8; r += 1) {
      let rx = curX;
      for (let c = 0; c < 68; c += 1) {
        if (((r * 13 + c * 7 + (r ^ c)) % 3) !== 0) {
          sp.drawRectangle({ x: rx, y: byPdf + r * 3, width: mod, height: 3, color: rgb(0, 0, 0) });
        }
        rx += mod;
      }
    }
    const stopRuns = [7, 1, 1, 3, 1, 1, 1, 2, 1];
    let sx = curX + 68 * mod;
    for (let i = 0; i < stopRuns.length; i += 1) {
      if (i % 2 === 0) sp.drawRectangle({ x: sx, y: byPdf, width: stopRuns[i]! * mod, height: 24, color: rgb(0, 0, 0) });
      sx += stopRuns[i]! * mod;
    }

    const pdf = new NodePdfJsAdapter();
    const canvas = await NodeCanvasAdapter.create();
    const rendered = await pdf.renderPageToSurface(new Uint8Array(await srcDoc.save()), 0, 200, 4096, canvas, false);
    const scanDoc = await PDFDocument.create();
    const scanPage = scanDoc.addPage([612, 792]);
    scanPage.drawImage(await scanDoc.embedPng(await rendered.surface.toPngBytes()), { x: 0, y: 0, width: 612, height: 792 });
    const scanBytes = new Uint8Array(await scanDoc.save());

    const makeWord = (text: string, xPt: number, yPt: number, wPt: number, hPt: number, conf = 94) => ({
      text,
      confidence: conf,
      x0: (xPt * 300) / 72,
      y0: (yPt * 300) / 72,
      x1: ((xPt + wPt) * 300) / 72,
      y1: ((yPt + hPt) * 300) / 72,
    });
    const baseWords = [
      makeWord('Form', 40, 40, 30, 12),
      makeWord('W-2', 75, 40, 25, 12),
      makeWord('Wage', 105, 40, 35, 12),
      makeWord('900-00-1234', 120, 82, 70, 12),
      makeWord('Employee', 40, 106, 55, 12),
      makeWord('Name:', 100, 106, 35, 12),
      makeWord('Alex', 140, 106, 25, 12),
      makeWord('Example', 170, 106, 45, 12),
      makeWord('123', 130, 130, 20, 12),
      makeWord('Main', 155, 130, 25, 12),
      makeWord('Street', 185, 130, 35, 12),
      makeWord('$125,000.00', 110, 162, 65, 12),
    ];

    // Case 2a: 2 hallucinated OCR words inside the PDF417 MUST NOT drop the barcode and MUST NOT leak into redactedText
    const hallucinatingOcr = {
      async recognizePage() {
        return [...baseWords, makeWord('Pata', 65, 404, 24, 10, 42), makeWord('tah', 96, 404, 20, 10, 38)];
      },
    };
    const resKeep = await redactPdf(scanBytes, { pdf, canvas, ocr: hallucinatingOcr }, {
      ocrMode: 'auto',
      enableNer: false,
      verifyOutputPixels: false,
    });
    expect(resKeep.withheld).toBe(true);
    expect(resKeep.report.countsByCategory.BARCODE).toBeGreaterThanOrEqual(1);
    const burnedKeep = await burnForTestInspection(scanBytes, {
      ocrMode: 'auto',
      enableNer: false,
      adapters: { pdf, canvas, ocr: hallucinatingOcr },
    });
    expect(burnedKeep.redactedText).not.toContain('Pata');
    expect(burnedKeep.redactedText).not.toContain('tah');
    expect(burnedKeep.redactedText).toContain('$125,000.00');

    // Case 2b: If >= 4 high-confidence prose words suppress a barcode candidate, assurance MUST NOT be verified!
    const proseOverrideOcr = {
      async recognizePage() {
        return [
          ...baseWords,
          makeWord('Compensation', 54, 402, 24, 10, 95),
          makeWord('Statement', 80, 402, 22, 10, 95),
          makeWord('Summary', 104, 402, 20, 10, 95),
          makeWord('Report', 126, 402, 20, 10, 95),
        ];
      },
    };
    const resSupp = await redactPdf(scanBytes, { pdf, canvas, ocr: proseOverrideOcr }, {
      ocrMode: 'auto',
      enableNer: false,
      verifyOutputPixels: false,
    });
    expect(resSupp.report.assurance.level).not.toBe('verified');
    expect(resSupp.report.assurance.reasons.some((r) => r.code === 'UNREAD_REGIONS')).toBe(true);
  });

  it('catches joined label/value OCR tokens in verifyOutputPixels without stripping digits, and preserves protected amounts during L-shaped bar merges', async () => {
    const pdf = new NodePdfJsAdapter();
    const canvas = await NodeCanvasAdapter.create();

    // 1. verifyOutputPixels MUST catch SSN:900-00-1234, DOB:04/17/1986, ACCT:000123456789, PHONE:555-010-4477
    const surface = canvas.createSurface(400, 220);
    const barMap = new Map([[0, [{ x: 15, y: 15, w: 200, h: 150 }]]]);
    const joinedOcr = {
      async recognizePage() {
        return [];
      },
      async recognizePng() {
        return [
          { text: 'SSN:900-00-1234', confidence: 95, x0: 20, y0: 20, x1: 180, y1: 38 },
          { text: 'DOB:04/17/1986', confidence: 95, x0: 20, y0: 50, x1: 180, y1: 68 },
          { text: 'ACCT:000123456789', confidence: 95, x0: 20, y0: 80, x1: 180, y1: 98 },
          { text: 'PHONE:555-010-4477', confidence: 95, x0: 20, y0: 110, x1: 180, y1: 128 },
          { text: 'INAME]', confidence: 80, x0: 20, y0: 140, x1: 90, y1: 156 },
        ];
      },
    };
    const verified = await auditOutputPixels(
      [{ pageIndex: 0, surface, pageWidth: 400, pageHeight: 220, scaleX: 1, scaleY: 1, dpi: 200, verifiedBars: (barMap.get(0) ?? []).map(asRasterBBox) }],
      joinedOcr,
      { redactEin: false },
    );
    expect(verified.findings.length).toBe(4);
    expect(verified.findings.map((f) => f.category).sort()).toEqual(['ACCOUNT_NUMBER', 'DOB', 'PHONE', 'SSN']);

    // 2. Two overlapping L-shaped OCR findings around $1,250.00 MUST NOT merge across $1,250.00
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 240]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Tax statement - Income summary', { x: 40, y: 195, font, size: 12 });
    page.drawText('$1,250.00', { x: 105, y: 107, font, size: 10 });
    const srcBytes = new Uint8Array(await doc.save());

    let calls = 0;
    const lShapeOcr = {
      async recognizePage() {
        return [];
      },
      async recognizePng(_b: Uint8Array, _psm: number, dpi: number) {
        const w = (text: string, l: number, t: number, width: number, height: number) => ({
          text,
          confidence: 99,
          x0: (l * dpi) / 72,
          x1: ((l + width) * dpi) / 72,
          y0: (t * dpi) / 72,
          y1: ((t + height) * dpi) / 72,
        });
        return calls++ === 0
          ? [w('900-00-1234', 100, 100, 100, 20), w('900-00-1235', 170, 112, 110, 20)]
          : [w('Summary', 90, 50, 52, 10)];
      },
    };
    const managedNer = await createNodeAdapters({ enableNer: true, ocrMode: 'never', verifyOutputPixels: false });
    try {
      const mergedAdapters = managedNer.adapters.ner !== undefined
        ? { pdf, canvas, ocr: lShapeOcr, ner: managedNer.adapters.ner }
        : { pdf, canvas, ocr: lShapeOcr };
      const mergedRes = await redactPdf(srcBytes, mergedAdapters, {
        ocrMode: 'never',
        enableNer: true,
        verifyOutputPixels: true,
      });
      // Pass-2 output pixel re-burn rightly holds at privacyUncertain review while preserving $1,250.00 unoccluded!
      expect(mergedRes.verdict).toBe('review');
      expect(mergedRes.withheld).toBe(true);
      expect(mergedRes.report.assurance.reasons.some((r) => r.code === 'OUTPUT_PIXEL_REBURN')).toBe(true);
      expect(mergedRes.report.selfAudit.visualBarsVerified).toBe(true);
      expect(mergedRes.report.selfAudit.protectedTokensPreserved).toBe(1);
      expect(mergedRes.report.selfAudit.protectedTokensExpected).toBe(1);
    } finally {
      await managedNer.dispose();
    }

    // 3. Visually occluded protected token count MUST fail reconcileOutputAudit passed verdict
    const srcInsp = await inspectOutputDocument(srcBytes, false, pdf);
    const occludedAudit = reconcileOutputAudit(
      srcInsp,
      [],
      [{ str: '$1,250.00', x: 105, y: 123, w: 45, h: 10, fontSize: 10, page: 0, tokenIndex: 0 }],
      {
        visualBarsVerified: true,
        barStraddleClean: true,
        pixelVerificationRun: true,
        visuallyOccludedProtectedCount: 1,
      },
    );
    expect(occludedAudit.passed).toBe(false);
    expect(occludedAudit.protectedTokensPreserved).toBe(0);
  });

  it('detects compact 15pt PDF417 through its full right-edge stop pattern and 90-degree vertical PDF417 without false positives on 11pt dollar amounts', async () => {
    const dpi = 200;
    const scale = dpi / 72;
    const c = createCanvas(Math.round(400 * scale), Math.round(300 * scale));
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.fillStyle = '#000000';

    // 1. Compact 68.5 x 15pt horizontal PDF417 (including 1-module right-edge stop bars!)
    const drawPdf417 = (oxPt: number, oyPt: number, modPt: number, rows: number, rowHPt: number, dataMods: number) => {
      const totalHPt = rows * rowHPt;
      const startRuns = [8, 1, 1, 1, 1, 1, 1, 3];
      const stopRuns = [7, 1, 1, 3, 1, 1, 1, 2, 1];
      let xPt = oxPt;
      for (let i = 0; i < startRuns.length; i += 1) {
        if (i % 2 === 0) ctx.fillRect(xPt * scale, oyPt * scale, startRuns[i]! * modPt * scale, totalHPt * scale);
        xPt += startRuns[i]! * modPt;
      }
      for (let r = 0; r < rows; r += 1) {
        let rxPt = xPt;
        for (let col = 0; col < dataMods; col += 1) {
          if (((r * 11 + col * 5 + (r ^ col)) % 3) !== 0) {
            ctx.fillRect(rxPt * scale, (oyPt + r * rowHPt) * scale, modPt * scale, rowHPt * scale);
          }
          rxPt += modPt;
        }
      }
      let sxPt = xPt + dataMods * modPt;
      for (let i = 0; i < stopRuns.length; i += 1) {
        if (i % 2 === 0) ctx.fillRect(sxPt * scale, oyPt * scale, stopRuns[i]! * modPt * scale, totalHPt * scale);
        sxPt += stopRuns[i]! * modPt;
      }
      return { x0: oxPt, x1: sxPt, y0: oyPt, y1: oyPt + totalHPt };
    };
    const compact = drawPdf417(40, 40, 0.72, 5, 3.0, 60); // ~68.4 x 15pt

    // 2. Vertical (90-degree rotated) PDF417 at (280, 30, w=20pt, h=82pt)
    const vOx = 280;
    const vOy = 30;
    const vMod = 0.8;
    const vRows = 6;
    const vRowW = 3.2;
    const vTotalW = vRows * vRowW;
    const startRuns = [8, 1, 1, 1, 1, 1, 1, 3];
    const stopRuns = [7, 1, 1, 3, 1, 1, 1, 2, 1];
    let yPt = vOy;
    for (let i = 0; i < startRuns.length; i += 1) {
      if (i % 2 === 0) ctx.fillRect(vOx * scale, yPt * scale, vTotalW * scale, startRuns[i]! * vMod * scale);
      yPt += startRuns[i]! * vMod;
    }
    for (let r = 0; r < vRows; r += 1) {
      let ryPt = yPt;
      for (let col = 0; col < 64; col += 1) {
        if (((r * 11 + col * 5 + (r ^ col)) % 3) !== 0) {
          ctx.fillRect((vOx + r * vRowW) * scale, ryPt * scale, vRowW * scale, vMod * scale);
        }
        ryPt += vMod;
      }
    }
    let syPt = yPt + 64 * vMod;
    for (let i = 0; i < stopRuns.length; i += 1) {
      if (i % 2 === 0) ctx.fillRect(vOx * scale, syPt * scale, vTotalW * scale, stopRuns[i]! * vMod * scale);
      syPt += stopRuns[i]! * vMod;
    }

    // 3. Normal 11pt dollar amount control text (MUST NOT trigger barcode!)
    ctx.font = `${Math.round(11 * scale)}px Helvetica, sans-serif`;
    ctx.fillText('$125,000.00', 40 * scale, 180 * scale);

    const img = ctx.getImageData(0, 0, c.width, c.height);
    const lumaData = new Uint8Array(c.width * c.height);
    for (let i = 0; i < lumaData.length; i += 1) {
      lumaData[i] = Math.round(0.299 * img.data[i * 4]! + 0.587 * img.data[i * 4 + 1]! + 0.114 * img.data[i * 4 + 2]!);
    }
    const analysis = findUnexplainedGlyphClusters(
      { width: c.width, height: c.height, data: lumaData },
      400,
      300,
      [],
      scale,
      scale,
    );
    const compactBox = analysis.barcodeBoxes.find((b) => b.x < 100 && b.y < 80);
    expect(compactBox).toBeDefined();
    // Full right-edge stop pattern must be covered (within 1pt of true x1)
    expect(compactBox!.x + compactBox!.w).toBeGreaterThanOrEqual(compact.x1 - 1.5);
    const verticalBox = analysis.barcodeBoxes.find((b) => b.x > 250);
    expect(verticalBox).toBeDefined();
    expect(verticalBox!.y + verticalBox!.h).toBeGreaterThanOrEqual(syPt - 1.5);
    // Dollar amount at y ~ 168..185 must have ZERO barcode detections
    expect(analysis.barcodeBoxes.filter((b) => b.y > 150 && b.x < 200)).toHaveLength(0);
  });

  it('enforces tight 14-16pt Form 1040 roles, missing taxpayer SSN, 100pt stacked W-2s, and ignores trailing form footers', async () => {
    const makeDoc = async (lines: readonly string[], gap: number): Promise<Uint8Array> => {
      const d = await PDFDocument.create();
      const p = d.addPage([612, 792]);
      const font = await d.embedFont(StandardFonts.Helvetica);
      lines.forEach((line, i) => p.drawText(line, { x: 50, y: 740 - i * gap, font, size: 11 }));
      return new Uint8Array(await d.save());
    };
    const j = [
      'Form 1040 2025',
      'Filing status: Married filing jointly',
      'Taxpayer Name: Alex Example',
      'SSN: 900-00-1234',
      'Spouse Name: SAMPLE, JANE',
      'Dependent SSN: 900-00-1236',
      'Home address: 81 Oak Lane',
    ];
    const w = [
      'Form W-2 Wage and Tax Statement 2025',
      'Employee Name: Alex Example',
      'Employee SSN: 900-00-1234',
      'Employee Address: 123 Main Street',
      'Box 1 Wages: $125,000.00',
    ];

    const run = (bytes: Uint8Array) =>
      redactPdfBufferNode(bytes, { enableNer: false, ocrMode: 'never', verifyOutputPixels: false });

    // Tight 16pt & 14pt MFJ missing spouse SSN -> EXPECTED_IDENTIFIER_MISSING
    for (const gap of [16, 14]) {
      const r = await run(await makeDoc(j, gap));
      expect(r.report.assurance.reasons.some((x) => x.code === 'EXPECTED_IDENTIFIER_MISSING')).toBe(true);
    }
    // Missing taxpayer SSN with spouse + dependent SSNs present -> EXPECTED_IDENTIFIER_MISSING
    const rMissingMain = await run(
      await makeDoc([...j.slice(0, 3), j[4]!, 'Spouse SSN: 900-00-1235', ...j.slice(5)], 24),
    );
    expect(rMissingMain.report.assurance.reasons.some((x) => x.code === 'EXPECTED_IDENTIFIER_MISSING')).toBe(true);
    // 100pt stacked W-2s where second lacks SSN -> EXPECTED_IDENTIFIER_MISSING
    const rCompact = await run(await makeDoc([...w, w[0]!, w[1]!, w[3]!, w[4]!], 20));
    expect(rCompact.report.assurance.reasons.some((x) => x.code === 'EXPECTED_IDENTIFIER_MISSING')).toBe(true);
    // Valid joint 1040 (explicit Spouse SSN + generic SSN) & W-2 with trailing Form W-2 footer -> NO EXPECTED_IDENTIFIER_MISSING
    const rGeneric = await run(await makeDoc([...j.slice(0, 5), 'SSN: 900-00-1235', ...j.slice(5)], 24));
    expect(rGeneric.report.assurance.reasons.some((x) => x.code === 'EXPECTED_IDENTIFIER_MISSING')).toBe(false);
    const rFooter = await run(await makeDoc([...w, 'Box 12 Code DD $5,000.00', 'Form W-2 2025'], 24));
    expect(rFooter.report.assurance.reasons.some((x) => x.code === 'EXPECTED_IDENTIFIER_MISSING')).toBe(false);
  });

  it('passes bar straddle on split ZIP+4 under forced OCR and verifies bar opacity on 3-degree skewed scans', async () => {
    // 1. Split ZIP+4 ("80301" + "-4455") under forced OCR MUST NOT fail barStraddleClean
    const zDoc = await PDFDocument.create();
    const zp = zDoc.addPage([612, 792]);
    const zf = await zDoc.embedFont(StandardFonts.Helvetica);
    zp.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font: zf });
    zp.drawText('Employee SSN: 900-00-1234', { x: 40, y: 710, size: 10, font: zf });
    zp.drawText('Employee Name: Alex Example', { x: 40, y: 690, size: 10, font: zf });
    zp.drawText('Employee Address: 123 Main Street', { x: 40, y: 670, size: 10, font: zf });
    zp.drawText('Bellweather, CO 80301-4455', { x: 40, y: 650, size: 10, font: zf });
    zp.drawText('Box 1 Wages: $125,000.00', { x: 40, y: 620, size: 10, font: zf });
    const zRes = await redactPdfBufferNode(new Uint8Array(await zDoc.save()), {
      enableNer: false,
      ocrMode: 'always',
      verifyOutputPixels: true,
    });
    expect(zRes.report.selfAudit.barStraddleClean).toBe(true);
    expect(zRes.report.selfAudit.visualBarsVerified).toBe(true);
    expect(zRes.report.assurance.level).not.toBe('blocked');

    // 2. 3-degree skewed scanned W-2 MUST verify rotated bar opacity cleanly without VISUAL_BAR_FAILED
    const pdf = new NodePdfJsAdapter();
    const canvas = await NodeCanvasAdapter.create();
    const rendered = await pdf.renderPageToSurface(new Uint8Array(await zDoc.save()), 0, 200, 4096, canvas, false);
    rendered.surface.rotateInPlace?.(3);
    const skewDoc = await PDFDocument.create();
    const sp = skewDoc.addPage([612, 792]);
    sp.drawImage(await skewDoc.embedPng(await rendered.surface.toPngBytes()), { x: 0, y: 0, width: 612, height: 792 });
    const skewRes = await redactPdfBufferNode(new Uint8Array(await skewDoc.save()), {
      enableNer: false,
      ocrMode: 'auto',
      verifyOutputPixels: true,
    });
    expect(skewRes.report.selfAudit.visualBarsVerified).toBe(true);
    expect(skewRes.report.selfAudit.barStraddleClean).toBe(true);
    expect(skewRes.report.assurance.level).not.toBe('blocked');
  }, 60_000);

  it('keeps digital realistic 1040 and clean 300 dpi W-2 scan verified without bar-label or Lastname re-burn misfires, and keeps forced-OCR --no-ner 1040 at review (not blocked)', async () => {
    const doc1040 = await PDFDocument.create();
    const p = doc1040.addPage([612, 792]);
    const font = await doc1040.embedFont(StandardFonts.Helvetica);
    p.drawText('Form 1040 U.S. Individual Income Tax Return 2025', { x: 40, y: 740, size: 12, font });
    p.drawText('Your first name and middle initial   Last name   Your social security number', { x: 40, y: 716, size: 8, font });
    p.drawText('Alex M   Example   900-00-1234', { x: 40, y: 702, size: 10, font });
    p.drawText("If joint return, spouse's first name   Last name   Spouse's social security number", { x: 40, y: 680, size: 8, font });
    p.drawText('Jordan   Sample   900-00-1235', { x: 40, y: 666, size: 10, font });
    p.drawText('Home address (number and street)   Apt. no.', { x: 40, y: 644, size: 8, font });
    p.drawText('742 Evergreen Terrace', { x: 40, y: 630, size: 10, font });
    p.drawText('City, town, or post office, state, and ZIP code', { x: 40, y: 608, size: 8, font });
    p.drawText('Bellweather, CO 80301-4455', { x: 40, y: 594, size: 10, font });
    p.drawText('Dependents:', { x: 40, y: 572, size: 8, font });
    p.drawText('Riley Example   900-00-1236', { x: 40, y: 558, size: 10, font });
    p.drawText('1a Wages, salaries, tips .... $125,000.00', { x: 40, y: 526, size: 10, font });
    p.drawText('35a Refund .... $2,310.00', { x: 40, y: 506, size: 10, font });
    const bytes1040 = new Uint8Array(await doc1040.save());

    // 1. Default automatic + NER on realistic digital 1040 MUST be verified (0 re-burns, 0 residuals)
    const autoRes = await redactPdfBufferNode(bytes1040, {
      enableNer: true,
      ocrMode: 'auto',
      verifyOutputPixels: true,
    });
    expectVerifiedOrOnlyNerUnavailable(autoRes.report);
    expect(autoRes.report.selfAudit.pixelReburnCount).toBe(0);
    expect(autoRes.report.selfAudit.residualPixelFindings).toBe(0);
    expect(autoRes.redactedText).toContain('Last name');
    expect(autoRes.redactedText).toContain('$125,000.00');
    expect(autoRes.redactedText).toContain('$2,310.00');

    // 2. Forced OCR without NER MUST return review (NOT blocked!)
    const forcedNoNer = await redactPdfBufferNode(bytes1040, {
      enableNer: false,
      ocrMode: 'always',
      verifyOutputPixels: true,
    });
    expect(forcedNoNer.report.assurance.level).toBe('review');
    expect(forcedNoNer.report.selfAudit.residualPixelFindings).toBe(0);

    // 3. Clean 300 dpi W-2 scan with NER + pixel verification MUST return verified (0 re-burns)
    const pdf = new NodePdfJsAdapter();
    const canvas = await NodeCanvasAdapter.create();
    const w2 = await createSyntheticW2Pdf();
    const ren = await pdf.renderPageToSurface(w2, 0, 300, 4096, canvas, false);
    const scanDoc = await PDFDocument.create();
    const sp = scanDoc.addPage([ren.pageWidth, ren.pageHeight]);
    sp.drawImage(await scanDoc.embedPng(await ren.surface.toPngBytes()), {
      x: 0,
      y: 0,
      width: ren.pageWidth,
      height: ren.pageHeight,
    });
    const scan300 = await redactPdfBufferNode(new Uint8Array(await scanDoc.save()), {
      enableNer: true,
      ocrMode: 'auto',
      verifyOutputPixels: true,
    });
    expectVerifiedOrOnlyNerUnavailable(scan300.report);
    expect(scan300.report.selfAudit.pixelReburnCount).toBe(0);
  }, 60_000);

  it('detects 3-row and 4-row X=1.0-1.5pt compact PDF417 strips on both digital pages and real-OCR scanned W-2s', async () => {
    const codewords = [
      [3, 1, 1, 1, 1, 1, 2, 7],
      [2, 2, 1, 2, 3, 1, 2, 4],
      [1, 3, 2, 1, 1, 2, 4, 3],
      [4, 1, 2, 1, 1, 3, 2, 3],
      [2, 1, 3, 2, 1, 1, 5, 2],
      [1, 2, 4, 1, 2, 1, 3, 3],
      [3, 2, 1, 3, 1, 2, 1, 4],
      [2, 3, 1, 1, 3, 2, 2, 3],
    ] as const;
    const startRuns = [8, 1, 1, 1, 1, 1, 1, 3] as const;
    const stopRuns = [7, 1, 1, 3, 1, 1, 1, 2, 1] as const;

    const drawPdf417OnPdf = (
      page: import('pdf-lib').PDFPage,
      ox: number,
      yTop: number,
      pageH: number,
      mod: number,
      rows: number,
      rowH: number,
      cwPerRow: number,
    ) => {
      const totalH = rows * rowH;
      const yBottom = pageH - yTop - totalH;
      let x = ox;
      for (let i = 0; i < startRuns.length; i += 1) {
        if (i % 2 === 0) page.drawRectangle({ x, y: yBottom, width: startRuns[i]! * mod, height: totalH, color: rgb(0, 0, 0) });
        x += startRuns[i]! * mod;
      }
      for (let r = 0; r < rows; r += 1) {
        let rx = x;
        for (let cw = 0; cw < cwPerRow; cw += 1) {
          const runs = codewords[(r * 3 + cw * 5) % codewords.length]!;
          for (let i = 0; i < runs.length; i += 1) {
            if (i % 2 === 0) {
              page.drawRectangle({
                x: rx,
                y: yBottom + (rows - 1 - r) * rowH,
                width: runs[i]! * mod,
                height: rowH,
                color: rgb(0, 0, 0),
              });
            }
            rx += runs[i]! * mod;
          }
        }
      }
      let sx = x + cwPerRow * 17 * mod;
      for (let i = 0; i < stopRuns.length; i += 1) {
        if (i % 2 === 0) page.drawRectangle({ x: sx, y: yBottom, width: stopRuns[i]! * mod, height: totalH, color: rgb(0, 0, 0) });
        sx += stopRuns[i]! * mod;
      }
    };

    // 1. Digital W-2 with 3-row (171x15pt, X=1.0), 4-row (137x15pt, X=1.0), AND 3-row X=1.5 (13.5pt) PDF417 strips
    const doc = await PDFDocument.create();
    const p = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    p.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font });
    p.drawText('Employee SSN: 900-00-1234', { x: 40, y: 700, size: 11, font });
    p.drawText('Employee Name: Alex Example', { x: 40, y: 676, size: 11, font });
    p.drawText('Employee Address: 123 Main Street', { x: 40, y: 652, size: 11, font });
    p.drawText('Box 1 Wages: $125,000.00', { x: 40, y: 620, size: 11, font });
    drawPdf417OnPdf(p, 60, 345, 792, 1.0, 3, 5.0, 8); // 3-row ~171 x 15pt
    drawPdf417OnPdf(p, 60, 410, 792, 1.0, 4, 3.75, 6); // 4-row ~137 x 15pt
    drawPdf417OnPdf(p, 60, 475, 792, 1.5, 3, 4.5, 4); // 3-row X=1.5 ~154 x 13.5pt
    const digBytes = new Uint8Array(await doc.save());

    const digRes = await redactPdfBufferNode(digBytes, {
      enableNer: true,
      ocrMode: 'auto',
      verifyOutputPixels: true,
    });
    expect(digRes.report.countsByCategory.BARCODE).toBe(3);
    expectVerifiedOrOnlyNerUnavailable(digRes.report);

    // 2. Full-page rasterized scanned W-2 with 4-row 137x15pt PDF417 under REAL Tesseract OCR
    const scanSrc = await PDFDocument.create();
    const sp0 = scanSrc.addPage([612, 792]);
    const sf = await scanSrc.embedFont(StandardFonts.Helvetica);
    sp0.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font: sf });
    sp0.drawText('Employee SSN: 900-00-1234', { x: 40, y: 700, size: 11, font: sf });
    sp0.drawText('Employee Name: Alex Example', { x: 40, y: 676, size: 11, font: sf });
    sp0.drawText('Employee Address: 123 Main Street', { x: 40, y: 652, size: 11, font: sf });
    sp0.drawText('Box 1 Wages: $125,000.00', { x: 40, y: 620, size: 11, font: sf });
    drawPdf417OnPdf(sp0, 60, 395, 792, 1.0, 4, 3.75, 6); // 4-row ~137 x 15pt
    const pdf = new NodePdfJsAdapter();
    const canvas = await NodeCanvasAdapter.create();
    const ren = await pdf.renderPageToSurface(new Uint8Array(await scanSrc.save()), 0, 200, 4096, canvas, false);
    const scanDoc = await PDFDocument.create();
    const sp = scanDoc.addPage([612, 792]);
    sp.drawImage(await scanDoc.embedPng(await ren.surface.toPngBytes()), { x: 0, y: 0, width: 612, height: 792 });
    const scanRes = await redactPdfBufferNode(new Uint8Array(await scanDoc.save()), {
      enableNer: true,
      ocrMode: 'auto',
      verifyOutputPixels: true,
    });
    expect(scanRes.report.countsByCategory.BARCODE).toBe(1);
    expectVerifiedOrOnlyNerUnavailable(scanRes.report);
    expect(scanRes.redactedText).toContain('$125,000.00');
  }, 60_000);

  it('detects ISO/IEC 15438 PDF417 placed directly adjacent to printed text with zero false positives on 16-20pt bold headings, logos, and large dollar amounts', async () => {
    const codewords = [
      [3, 1, 1, 1, 1, 1, 2, 7],
      [2, 2, 1, 2, 3, 1, 2, 4],
      [1, 3, 2, 1, 1, 2, 4, 3],
      [4, 1, 2, 1, 1, 3, 2, 3],
      [2, 1, 3, 2, 1, 1, 5, 2],
      [1, 2, 4, 1, 2, 1, 3, 3],
    ] as const;
    const startRuns = [8, 1, 1, 1, 1, 1, 1, 3] as const;
    const stopRuns = [7, 1, 1, 3, 1, 1, 1, 2, 1] as const;

    // 1. Scanned W-2 with 4-row 137x15pt PDF417 placed just 6pt below Box 14 text ("nearScan" layout)
    const nearDoc = await PDFDocument.create();
    const np = nearDoc.addPage([612, 792]);
    const nf = await nearDoc.embedFont(StandardFonts.Helvetica);
    np.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font: nf });
    np.drawText('Employee SSN: 900-00-1234', { x: 40, y: 700, size: 11, font: nf });
    np.drawText('Employee Name: Alex Example', { x: 40, y: 676, size: 11, font: nf });
    np.drawText('Employee Address: 123 Main Street', { x: 40, y: 652, size: 11, font: nf });
    np.drawText('Box 1 Wages: $125,000.00', { x: 40, y: 620, size: 11, font: nf });
    np.drawText('Box 14 Other: SDI $1,200.00', { x: 60, y: 454, size: 10, font: nf }); // top-down y ~ 328..338
    // Place 137x15pt 4-row PDF417 directly below Box 14 at top-down y=344..359 (just 6pt gap!)
    const mod = 1.0;
    const rows = 4;
    const rowH = 3.75;
    const totalH = rows * rowH;
    const yBottom = 792 - 344 - totalH;
    let x = 60;
    for (let i = 0; i < startRuns.length; i += 1) {
      if (i % 2 === 0) np.drawRectangle({ x, y: yBottom, width: startRuns[i]! * mod, height: totalH, color: rgb(0, 0, 0) });
      x += startRuns[i]! * mod;
    }
    for (let r = 0; r < rows; r += 1) {
      let rx = x;
      for (let cw = 0; cw < 6; cw += 1) {
        const runs = codewords[(r * 3 + cw * 5) % codewords.length]!;
        for (let i = 0; i < runs.length; i += 1) {
          if (i % 2 === 0) {
            np.drawRectangle({ x: rx, y: yBottom + (rows - 1 - r) * rowH, width: runs[i]! * mod, height: rowH, color: rgb(0, 0, 0) });
          }
          rx += runs[i]! * mod;
        }
      }
    }
    let sx = x + 6 * 17 * mod;
    for (let i = 0; i < stopRuns.length; i += 1) {
      if (i % 2 === 0) np.drawRectangle({ x: sx, y: yBottom, width: stopRuns[i]! * mod, height: totalH, color: rgb(0, 0, 0) });
      sx += stopRuns[i]! * mod;
    }

    const pdf = new NodePdfJsAdapter();
    const canvas = await NodeCanvasAdapter.create();
    const nearRen = await pdf.renderPageToSurface(new Uint8Array(await nearDoc.save()), 0, 200, 4096, canvas, false);
    const nearScan = await PDFDocument.create();
    const nsp = nearScan.addPage([612, 792]);
    nsp.drawImage(await nearScan.embedPng(await nearRen.surface.toPngBytes()), { x: 0, y: 0, width: 612, height: 792 });
    const nearRes = await redactPdfBufferNode(new Uint8Array(await nearScan.save()), {
      enableNer: true,
      ocrMode: 'auto',
      verifyOutputPixels: true,
    });
    expect(nearRes.report.countsByCategory.BARCODE).toBe(1);
    expectVerifiedOrOnlyNerUnavailable(nearRes.report);
    expect(nearRes.redactedText).toContain('$125,000.00');

    // 2. Scanned W-2 with 16-20pt bold headings & large bold dollar amounts MUST produce ZERO barcode false positives
    const headDoc = await PDFDocument.create();
    const hp = headDoc.addPage([612, 792]);
    const hBold = await headDoc.embedFont(StandardFonts.HelveticaBold);
    const tBold = await headDoc.embedFont(StandardFonts.TimesRomanBold);
    const hReg = await headDoc.embedFont(StandardFonts.Helvetica);
    hp.drawText('MINIMUM PAYMENT DUE', { x: 40, y: 740, size: 18, font: hBold });
    hp.drawText('FORM 1099-DIV', { x: 40, y: 705, size: 18, font: tBold });
    hp.drawText('Illinois Department of Revenue', { x: 40, y: 672, size: 16, font: hBold });
    hp.drawText('HILL MILL LIMITED   ILLINOIS', { x: 40, y: 640, size: 18, font: hBold });
    hp.drawText('$185,400.00', { x: 40, y: 604, size: 18, font: tBold });
    hp.drawText('Recipient SSN: 900-00-1234', { x: 40, y: 560, size: 11, font: hReg });
    hp.drawText('Recipient Name: Alex Example', { x: 40, y: 536, size: 11, font: hReg });
    const headRen = await pdf.renderPageToSurface(new Uint8Array(await headDoc.save()), 0, 200, 4096, canvas, false);
    const headScan = await PDFDocument.create();
    const hsp = headScan.addPage([612, 792]);
    hsp.drawImage(await headScan.embedPng(await headRen.surface.toPngBytes()), { x: 0, y: 0, width: 612, height: 792 });
    const headScanBytes = new Uint8Array(await headScan.save());
    const headRes = await redactPdfBufferNode(headScanBytes, {
      enableNer: true,
      ocrMode: 'auto',
      verifyOutputPixels: true,
    });
    expect(headRes.report.countsByCategory.BARCODE).toBe(0);
    const headBurned = await burnForTestInspection(headScanBytes, { enableNer: true, ocrMode: 'auto' });
    expect(headBurned.redactedText).toContain('MINIMUM PAYMENT DUE');
    expect(headBurned.redactedText).toContain('1099-DIV');
    expect(headBurned.redactedText).toContain('$185,400.00');
  }, 60_000);

  const buildSeparate1040 = async (surname: string): Promise<Uint8Array> => {
    const d = await PDFDocument.create();
    const p = d.addPage([612, 792]);
    const f = await d.embedFont(StandardFonts.Helvetica);
    p.drawText('Form 1040 U.S. Individual Income Tax Return 2025', { x: 40, y: 740, size: 12, font: f });
    p.drawText('Your first name and middle initial', { x: 40, y: 710, size: 8, font: f });
    p.drawText('Last name', { x: 220, y: 710, size: 8, font: f });
    p.drawText('Your social security number', { x: 340, y: 710, size: 8, font: f });
    p.drawText('Alex M', { x: 40, y: 696, size: 10, font: f });
    p.drawText(surname, { x: 220, y: 696, size: 10, font: f });
    p.drawText('900-00-1234', { x: 340, y: 696, size: 10, font: f });
    p.drawText('Home address: 48 Maple Lane', { x: 40, y: 620, size: 10, font: f });
    p.drawText('1a Wages, salaries, tips .... $125,000.00', { x: 40, y: 650, size: 10, font: f });
    return new Uint8Array(await d.save());
  };

  it.each(['Street', 'Page', 'State', 'City'])(
    'redacts the surname %s on a separate-field digital 1040',
    async surname => {
      const r = await redactPdfBufferNode(await buildSeparate1040(surname), {
        enableNer: true,
        ocrMode: 'auto',
        verifyOutputPixels: true,
      });
      expect(r.redactedText).not.toContain(surname);
      expect(r.redactedText).not.toContain('Alex');
      expectVerifiedOrOnlyNerUnavailable(r.report);
    }, 60_000,
  );

  it.each(['Street', 'Page'])(
    'redacts the surname %s on a separate-field 200 DPI scanned 1040',
    async surname => {
      const pdf = new NodePdfJsAdapter();
      const canvas = await NodeCanvasAdapter.create();
      const dig = await buildSeparate1040(surname);
      const ren = await pdf.renderPageToSurface(dig, 0, 200, 4096, canvas, false);
      const sd = await PDFDocument.create();
      const sp = sd.addPage([612, 792]);
      sp.drawImage(await sd.embedPng(await ren.surface.toPngBytes()), { x: 0, y: 0, width: 612, height: 792 });
      const r = await redactPdfBufferNode(new Uint8Array(await sd.save()), {
        enableNer: true,
        ocrMode: 'auto',
        verifyOutputPixels: true,
      });
      expect(r.redactedText).not.toContain(surname);
      expectVerifiedOrOnlyNerUnavailable(r.report);
    }, 60_000,
  );

  it('keeps the literal SSN label below a taxpayer name anchor', async () => {
    const ssnLabelDoc = await PDFDocument.create();
    const slp = ssnLabelDoc.addPage([612, 792]);
    const slf = await ssnLabelDoc.embedFont(StandardFonts.Helvetica);
    slp.drawText('Form 1040 2025', { x: 40, y: 740, size: 12, font: slf });
    slp.drawText('Taxpayer Name: Alex Example', { x: 40, y: 710, size: 10, font: slf });
    slp.drawText('SSN: 900-00-1234', { x: 40, y: 690, size: 10, font: slf });
    slp.drawText('Home address: 48 Maple Lane', { x: 40, y: 630, size: 10, font: slf });
    slp.drawText('1a Wages, salaries, tips .... $125,000.00', { x: 40, y: 660, size: 10, font: slf });
    const slRes = await redactPdfBufferNode(new Uint8Array(await ssnLabelDoc.save()), {
      enableNer: true,
      ocrMode: 'auto',
      verifyOutputPixels: true,
    });
    expect(slRes.report.countsByCategory.NAME).toBe(1);
    expect(slRes.report.selfAudit.pixelReburnCount).toBe(0);
    expectVerifiedOrOnlyNerUnavailable(slRes.report);
  }, 60_000);

  it('retains a 60pt OCR token centered on a 10pt bar edge', async () => {
    const canvas = await NodeCanvasAdapter.create();
    const surface = canvas.createSurface(400, 120);
    const barMap = new Map([[0, [{ x: 100, y: 20, w: 10, h: 16 }]]]);
    const protrudingOcr = {
      async recognizePage() {
        return [];
      },
      async recognizePng() {
        return [
          { text: 'ExampleName', confidence: 95, x0: 75, y0: 20, x1: 135, y1: 36 },
          { text: 'Piss)', confidence: 40, x0: 101, y0: 21, x1: 109, y1: 35 },
        ];
      },
    };
    const contRes = await auditOutputPixels(
      [{ pageIndex: 0, surface, pageWidth: 400, pageHeight: 120, scaleX: 1, scaleY: 1, dpi: 200, verifiedBars: (barMap.get(0) ?? []).map(asRasterBBox) }],
      protrudingOcr,
      { redactEin: false },
    );
    const fuzzyRes = findFuzzyPixelLeaks(contRes.outputTokensByPage, [
      { id: 's0', page: 0, category: 'NAME', bbox: { x: 75, y: 20, w: 60, h: 16 }, confidence: 0.9, source: 'spatial', tokenIndices: [], value: 'ExampleName' },
    ]);
    expect(fuzzyRes.findings.some((f) => f.value === 'ExampleName')).toBe(true);
    expect(fuzzyRes.findings.some((f) => f.value === 'Piss)')).toBe(false);
    expect(contRes.findings.some((f) => f.value === 'Piss)')).toBe(false);
  }, 60_000);

  const codewords = [
    [3, 1, 1, 1, 1, 1, 2, 7],
    [2, 2, 1, 2, 3, 1, 2, 4],
    [1, 3, 2, 1, 1, 2, 4, 3],
    [4, 1, 2, 1, 1, 3, 2, 3],
    [2, 1, 3, 2, 1, 1, 5, 2],
    [1, 2, 4, 1, 2, 1, 3, 3],
  ] as const;
  const startRuns = [8, 1, 1, 1, 1, 1, 1, 3] as const;
  const stopRuns = [7, 1, 1, 3, 1, 1, 1, 2, 1] as const;

  const drawPdf417 = (
    page: import('pdf-lib').PDFPage,
    ox: number,
    yTop: number,
    pageH: number,
    mod: number,
    rows: number,
    rowH: number,
    cwPerRow: number,
    orient: 0 | 90 | 180,
  ) => {
    const totalAlong = (17 + cwPerRow * 17 + 18) * mod;
    const totalPerp = rows * rowH;
    const drawRect = (a: number, p: number, da: number, dp: number) => {
      if (orient === 0) {
        page.drawRectangle({ x: ox + a, y: pageH - yTop - p - dp, width: da, height: dp, color: rgb(0, 0, 0) });
      } else if (orient === 180) {
        page.drawRectangle({
          x: ox + (totalAlong - a - da),
          y: pageH - yTop - (totalPerp - p - dp) - dp,
          width: da,
          height: dp,
          color: rgb(0, 0, 0),
        });
      } else {
        page.drawRectangle({ x: ox + p, y: pageH - yTop - a - da, width: dp, height: da, color: rgb(0, 0, 0) });
      }
    };
    let cursor = 0;
    for (let i = 0; i < startRuns.length; i += 1) {
      const w = startRuns[i]! * mod;
      if (i % 2 === 0) drawRect(cursor, 0, w, totalPerp);
      cursor += w;
    }
    for (let r = 0; r < rows; r += 1) {
      let rc = cursor;
      for (let cw = 0; cw < cwPerRow; cw += 1) {
        const runs = codewords[(r * 3 + cw * 5) % codewords.length]!;
        for (let i = 0; i < runs.length; i += 1) {
          const w = runs[i]! * mod;
          if (i % 2 === 0) drawRect(rc, r * rowH, w, rowH);
          rc += w;
        }
      }
    }
    cursor += cwPerRow * 17 * mod;
    for (let i = 0; i < stopRuns.length; i += 1) {
      const w = stopRuns[i]! * mod;
      if (i % 2 === 0) drawRect(cursor, 0, w, totalPerp);
      cursor += w;
    }
  };

  it('detects a 0.50pt PDF417 on a 300 DPI scanned W-2', async () => {
    const pdf = new NodePdfJsAdapter();
    const canvas = await NodeCanvasAdapter.create();
    // 1. 300 DPI scanned W-2 with a single compact 0.50pt-module (~68.5x15pt) PDF417 (lost at 144 DPI, caught at 300 DPI)
    const compactSrc = await PDFDocument.create();
    const cp = compactSrc.addPage([612, 792]);
    const cf = await compactSrc.embedFont(StandardFonts.Helvetica);
    cp.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font: cf });
    cp.drawText('Employee SSN: 900-00-1234', { x: 40, y: 700, size: 11, font: cf });
    cp.drawText('Employee Name: Alex Example', { x: 40, y: 676, size: 11, font: cf });
    cp.drawText('Employee Address: 123 Main Street', { x: 40, y: 652, size: 11, font: cf });
    cp.drawText('Box 1 Wages: $125,000.00', { x: 40, y: 620, size: 11, font: cf });
    drawPdf417(cp, 72, 697, 792, 0.5, 4, 3.75, 6, 0);
    const compactRen = await pdf.renderPageToSurface(new Uint8Array(await compactSrc.save()), 0, 300, 4096, canvas, false);
    const compactScan = await PDFDocument.create();
    const csp = compactScan.addPage([612, 792]);
    csp.drawImage(await compactScan.embedPng(await compactRen.surface.toPngBytes()), { x: 0, y: 0, width: 612, height: 792 });
    const compactRes = await redactPdfBufferNode(new Uint8Array(await compactScan.save()), {
      enableNer: true,
      ocrMode: 'auto',
      verifyOutputPixels: true,
    });
    expect(compactRes.report.countsByCategory.BARCODE).toBe(1);
    expectVerifiedOrOnlyNerUnavailable(compactRes.report);
    expect(compactRes.redactedText).toContain('$125,000.00');
  }, 120_000);

  it('detects all three orientations of compact PDF417 on one scanned W-2', async () => {
    const pdf = new NodePdfJsAdapter();
    const canvas = await NodeCanvasAdapter.create();
    // 2. Compact 0.48pt-module 0/180/90-degree PDF417s on a single scanned W-2 MUST all be detected (3/3)
    const multiSrc = await PDFDocument.create();
    const mp = multiSrc.addPage([612, 792]);
    const mf = await multiSrc.embedFont(StandardFonts.Helvetica);
    mp.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font: mf });
    mp.drawText('Employee SSN: 900-00-1234', { x: 40, y: 700, size: 11, font: mf });
    mp.drawText('Employee Name: Alex Example', { x: 40, y: 676, size: 11, font: mf });
    mp.drawText('Employee Address: 123 Main Street', { x: 40, y: 652, size: 11, font: mf });
    mp.drawText('Box 1 Wages: $125,000.00', { x: 40, y: 620, size: 11, font: mf });
    drawPdf417(mp, 72, 500, 792, 0.48, 4, 3.75, 6, 0);
    drawPdf417(mp, 72, 590, 792, 0.48, 4, 3.75, 6, 180);
    drawPdf417(mp, 420, 500, 792, 0.55, 4, 3.75, 6, 90);
    const multiRen = await pdf.renderPageToSurface(new Uint8Array(await multiSrc.save()), 0, 300, 4096, canvas, false);
    const multiScan = await PDFDocument.create();
    const msp = multiScan.addPage([612, 792]);
    msp.drawImage(await multiScan.embedPng(await multiRen.surface.toPngBytes()), { x: 0, y: 0, width: 612, height: 792 });
    const multiRes = await redactPdfBufferNode(new Uint8Array(await multiScan.save()), {
      enableNer: true,
      ocrMode: 'auto',
      verifyOutputPixels: true,
    });
    expect(multiRes.report.countsByCategory.BARCODE).toBe(3);
    expectVerifiedOrOnlyNerUnavailable(multiRes.report);
  }, 120_000);

  it('uses the complementary 288 DPI pass for a 0.42pt PDF417 on a scanned W-2', async () => {
    const pdf = new NodePdfJsAdapter();
    const canvas = await NodeCanvasAdapter.create();
    // 2b. 288 DPI scanned W-2 with a compact 0.42pt-module (57.54x12.6pt) PDF417 MUST be detected via complementary 288 DPI pass (avoids 288->300 DPI resampling phase aliasing)
    const scan288Src = await PDFDocument.create();
    const s288p = scan288Src.addPage([612, 792]);
    const s288f = await scan288Src.embedFont(StandardFonts.Helvetica);
    s288p.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font: s288f });
    s288p.drawText('Employee SSN: 900-00-1234', { x: 40, y: 700, size: 11, font: s288f });
    s288p.drawText('Employee Name: Alex Example', { x: 40, y: 676, size: 11, font: s288f });
    s288p.drawText('Employee Address: 123 Main Street', { x: 40, y: 652, size: 11, font: s288f });
    s288p.drawText('Box 1 Wages: $125,000.00', { x: 40, y: 620, size: 11, font: s288f });
    drawPdf417(s288p, 72, 697, 792, 0.42, 4, 3.15, 6, 0); // 137 * 0.42 = 57.54pt x 12.6pt
    const ren288 = await pdf.renderPageToSurface(new Uint8Array(await scan288Src.save()), 0, 288, 4096, canvas, false);
    const scan288Doc = await PDFDocument.create();
    const s288out = scan288Doc.addPage([612, 792]);
    s288out.drawImage(await scan288Doc.embedPng(await ren288.surface.toPngBytes()), { x: 0, y: 0, width: 612, height: 792 });
    const res288 = await redactPdfBufferNode(new Uint8Array(await scan288Doc.save()), {
      enableNer: true,
      ocrMode: 'auto',
      verifyOutputPixels: true,
    });
    expect(res288.report.countsByCategory.BARCODE).toBe(1);
    expectVerifiedOrOnlyNerUnavailable(res288.report);
    expect(res288.report.selfAudit.passed).toBe(true);
    expect(res288.redactedText).toContain('$125,000.00');
  }, 120_000);

  it('uses exact geometric union for output OCR bar containment', async () => {
    const canvas = await NodeCanvasAdapter.create();
    // 3. Exact 2D geometric union containment in verifyOutputPixels (no double-counting overlapping bars, no thin-bar bypass)
    const surface = canvas.createSurface(1200, 700);
    const bp = { pageIndex: 0, surface, pageWidth: 432, pageHeight: 252, scaleX: 200 / 72, scaleY: 200 / 72, dpi: 200 };
    const mkWord = (text: string, x: number, y: number, w: number) => ({
      text,
      confidence: 99,
      x0: (x * 200) / 72,
      x1: ((x + w) * 200) / 72,
      y0: (y * 200) / 72,
      y1: ((y + 10) * 200) / 72,
    });
    const unionOcr = {
      async recognizePage() {
        return [];
      },
      async recognizePng() {
        return [
          mkWord('Taxpayer', 20, 30, 40),
          mkWord('Name:', 65, 30, 30),
          mkWord('Example', 100, 30, 60),
          mkWord('Summary', 20, 100, 40),
        ];
      },
    };
    // Two overlapping bars each intersecting 50% of "Example" (summed = 100%, true geometric union = 55% < 80%) MUST retain finding!
    const overlapRes = await auditOutputPixels(
      [{ ...bp, verifiedBars: [asRasterBBox({ x: 100, y: 15, w: 30, h: 25 }), asRasterBBox({ x: 103, y: 30, w: 30, h: 25 })] }],
      unionOcr,
      { redactEin: false },
    );
    expect(overlapRes.findings.some((f) => f.category === 'NAME' && f.value === 'Example')).toBe(true);
    // Thin 2pt-tall horizontal bar spanning 83% width but only 20% height (< 50%) MUST retain finding!
    const thinRes = await auditOutputPixels(
      [{ ...bp, verifiedBars: [asRasterBBox({ x: 105, y: 34, w: 50, h: 2 })] }],
      unionOcr,
      { redactEin: false },
    );
    expect(thinRes.findings.some((f) => f.category === 'NAME' && f.value === 'Example')).toBe(true);
    // Full 100% containment bar MUST suppress the OCR artifact inside the bar!
    const fullRes = await auditOutputPixels(
      [{ ...bp, verifiedBars: [asRasterBBox({ x: 100, y: 29, w: 60, h: 12 })] }],
      unionOcr,
      { redactEin: false },
    );
    expect(fullRes.findings.some((f) => f.value === 'Example')).toBe(false);
  }, 120_000);
});
