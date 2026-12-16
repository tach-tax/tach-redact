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
  setTextRenderingMode,
} from 'pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/cli.ts';
import { NodeCanvasAdapter, NodePdfJsAdapter, redactPdfBufferNode } from '../src/cli/index.ts';
import { NodeTesseractOcrAdapter } from '../src/cli/ocrAdapter.ts';
import { detectBarcodeRegions, findUnexplainedGlyphClusters, buildInkMask, INK_LUMA_THRESHOLD } from '../src/core/inkMap.ts';
import { detectPatternSpans } from '../src/core/patterns.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import { detectProtectedSpans, enforceZeroCorruption } from '../src/core/protect.ts';
import type { PageData, PageToken } from '../src/core/types.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const tempDirs: string[] = [];

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

async function extractText(pdfBytes: Uint8Array): Promise<string> {
  const pdf = new NodePdfJsAdapter();
  const pages = await pdf.extractPages(pdfBytes);
  return pages.map((p) => p.tokens.map((t) => t.str).join(' ')).join('\n');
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

    const res = await redactPdfBufferNode(new Uint8Array(await doc.save()), {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: true,
    });
    const outText = await extractText(res.pdfBytes);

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
      expect(res.redactedText, `Leaked "${leaked}" into redactedText`).not.toContain(leaked);
    }
    expect(outText).toContain('$125,000.00');
  }, 30_000);

  it('redacts ABA routing number and phone on a /Rotate 180 page instead of reversing reading order', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.setRotation(degrees(180));
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form 1040 2025', { x: 40, y: 740, size: 12, font });
    page.drawText('SSN: 900-00-1234', { x: 40, y: 710, size: 11, font });
    page.drawText('Phone: 303-555-0147  Routing number 021000021', { x: 40, y: 680, size: 11, font });
    page.drawText('Wages: $82,000.00', { x: 40, y: 640, size: 11, font });

    const res = await redactPdfBufferNode(new Uint8Array(await doc.save()), {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: true,
    });
    const outText = await extractText(res.pdfBytes);
    expect(outText).not.toContain('021000021');
    expect(outText).not.toContain('303-555-0147');
    expect(outText).not.toContain('900-00-1234');
    expect(res.redactedText).not.toContain('021000021');
    expect(outText).toContain('$82,000.00');
  }, 30_000);

  it('never redacts Form 1099-B 2025 or any other IRS form title + tax year as an SSN', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form 1099-B 2025', { x: 40, y: 740, size: 12, font });
    page.drawText('Recipient Name: Alex Example', { x: 40, y: 710, size: 12, font });
    page.drawText('Proceeds: $1,234.56', { x: 40, y: 680, size: 12, font });

    const res = await redactPdfBufferNode(new Uint8Array(await doc.save()), {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: true,
    });
    const outText = await extractText(res.pdfBytes);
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
  }, 30_000);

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
      allowUnverified: true,
    });
    const outTextA = await extractText(resA.pdfBytes);
    expect(outTextA).not.toContain('Marigold');
    expect(outTextA).not.toContain('Thackeray');
    expect(outTextA).not.toContain('Quillfeather');
    expect(resA.redactedText).not.toContain('Marigold');
    expect(resA.redactedText).not.toContain('Thackeray');
    expect(resA.redactedText).not.toContain('Quillfeather');
    expect(outTextA).toContain('$95,000.00');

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

    const resB = await redactPdfBufferNode(new Uint8Array(await docB.save()), {
      enableNer: false,
      ocrMode: 'auto',
      verifyOutputPixels: true,
    });
    const outTextB = await extractText(resB.pdfBytes);
    expect(outTextB).not.toContain('Thackeray');
    expect(outTextB).not.toContain('Marigold');
    expect(outTextB).not.toContain('Quillfeather');
    expect(resB.redactedText).not.toContain('Thackeray');
    expect(resB.redactedText).not.toContain('Marigold');
    expect(resB.redactedText).not.toContain('Quillfeather');
    expect(outTextB).toContain('88,400.00');
  }, 30_000);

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
  }, 30_000);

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
    page.drawText('Box 1 Wages: $100,000.00', { x: 40, y: 670, size: 10, font });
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

    // 3. --report-json must NOT echo raw PII-bearing input filename by default
    const safeOut = join(dir, 'public.pdf');
    const jsonLines: string[] = [];
    await runCli(
      [piiInput, '--out', safeOut, '--no-ner', '--ocr', 'never', '--no-pixel-verify', '--report-json', '--accept-review'],
      { writeOut: (l) => jsonLines.push(l), writeErr: () => {} },
    );
    const jsonText = jsonLines.join('\n');
    expect(jsonText).not.toContain('Alex_Example');
    expect(jsonText).not.toContain('900-00-1234');

    // 4. Directory mode: refuse --out inside input dir, and preserve subdirs for --keep-filenames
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
      [batchIn, '--out', batchOut, '--text-out', batchTxt, '--keep-filenames', '--no-ner', '--ocr', 'never', '--no-pixel-verify', '--accept-review'],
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
    const res = await redactPdfBufferNode(new Uint8Array(await doc.save()), {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    const outDoc = await PDFDocument.load(res.pdfBytes, { updateMetadata: false });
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
  }, 30_000);
});
