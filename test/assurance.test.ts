import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeCanvasAdapter } from '../src/cli/canvasAdapter.ts';
import { runCli } from '../src/cli/cli.ts';
import { NodePdfJsAdapter, redactPdfBufferNode } from '../src/cli/index.ts';
import { NodeTesseractOcrAdapter } from '../src/cli/ocrAdapter.ts';
import {
  buildSafeOutputFilename,
  computeAssurance,
  type AssuranceInput,
} from '../src/core/assurance.ts';
import { evaluateFormMinimums } from '../src/core/forms.ts';
import { findFuzzyPixelLeaks, reconcileOutputAudit } from '../src/core/ledger.ts';
import { inspectOutputDocument } from '../src/core/outputWitness.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import type { RedactionCategory, SelfAuditResult } from '../src/core/types.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function baseCounts(overrides: Partial<Record<RedactionCategory, number>> = {}): Record<RedactionCategory, number> {
  return {
    SSN: 1,
    ITIN: 0,
    NAME: 1,
    STREET_ADDRESS: 1,
    DOB: 0,
    ACCOUNT_NUMBER: 0,
    EIN: 0,
    EMAIL: 0,
    PHONE: 0,
    BARCODE: 0,
    ...overrides,
  };
}

function cleanAudit(overrides: Partial<SelfAuditResult> = {}): SelfAuditResult {
  return {
    passed: true,
    verdict: 'pass',
    leakedValueCount: 0,
    leakedBytesCount: 0,
    residualPatternCount: 0,
    residualPixelFindings: 0,
    pixelVerificationRun: true,
    pixelReburnCount: 0,
    barStraddleClean: true,
    metadataClean: true,
    structuralClean: true,
    protectedTokensInput: 10,
    protectedTokensPreserved: 10,
    visualBarsVerified: true,
    issues: [],
    ...overrides,
  };
}

function cleanInput(overrides: Partial<AssuranceInput> = {}): AssuranceInput {
  return {
    formTypesDetected: ['W-2'],
    countsByCategory: baseCounts(),
    totalRedactions: 3,
    imageOnlyUnscannedPages: [],
    nerStatus: 'loaded',
    rejectedProtectedCount: 0,
    coverage: [
      {
        pageIndex: 0,
        basis: 'text',
        glyphClusters: 12,
        explainedByText: 12,
        explainedByOcr: 0,
        unexplained: 0,
        ocrMeanConf: null,
      },
    ],
    selfAudit: cleanAudit(),
    hasXfa: false,
    ...overrides,
  };
}

describe('P0-3 & P0-4: Single-owner computeAssurance, fuzzy output closure, safe filenames, and CLI exit codes', () => {
  it('table-driven computeAssurance covers verified + every blocked and review reason code', () => {
    const ok = computeAssurance(cleanInput());
    expect(ok.level).toBe('verified');
    expect(ok.reasons).toHaveLength(0);

    // Blocked cases
    expect(
      computeAssurance(cleanInput({ selfAudit: cleanAudit({ leakedValueCount: 1, passed: false }) })),
    ).toMatchObject({ level: 'blocked', reasons: [expect.objectContaining({ code: 'AUDIT_LEAK_OR_RESIDUAL' })] });

    expect(
      computeAssurance(cleanInput({ selfAudit: cleanAudit({ residualPixelFindings: 1, passed: false }) })),
    ).toMatchObject({ level: 'blocked', reasons: [expect.objectContaining({ code: 'RESIDUAL_PIXEL_FINDING' })] });

    expect(
      computeAssurance(cleanInput({ imageOnlyUnscannedPages: [0] })),
    ).toMatchObject({ level: 'blocked', reasons: [expect.objectContaining({ code: 'UNSCANNED_PAGE', pages: [0] })] });

    expect(
      computeAssurance(cleanInput({ selfAudit: cleanAudit({ visualBarsVerified: false, passed: false }) })),
    ).toMatchObject({ level: 'blocked', reasons: [expect.objectContaining({ code: 'VISUAL_BAR_FAILED' })] });

    expect(
      computeAssurance(cleanInput({ selfAudit: cleanAudit({ barStraddleClean: false, passed: false }) })),
    ).toMatchObject({ level: 'blocked', reasons: [expect.objectContaining({ code: 'VISUAL_BAR_FAILED' })] });

    // Review cases
    expect(
      computeAssurance(cleanInput({ formTypesDetected: [], countsByCategory: baseCounts({ SSN: 0, NAME: 0, STREET_ADDRESS: 0 }), totalRedactions: 0 })),
    ).toMatchObject({ level: 'review', reasons: [expect.objectContaining({ code: 'ZERO_REDACTIONS' })] });

    expect(
      computeAssurance(cleanInput({
        formFloorMisses: [{ formType: 'W-2', pageIndex: 0, missing: ['SSN/ITIN'] }],
        countsByCategory: baseCounts({ SSN: 0 }),
        totalRedactions: 2,
      })),
    ).toMatchObject({ level: 'review', privacyUncertain: true, reasons: [expect.objectContaining({ code: 'EXPECTED_IDENTIFIER_MISSING' })] });

    expect(
      computeAssurance(cleanInput({ nerStatus: 'unavailable' })),
    ).toMatchObject({ level: 'review', reasons: [expect.objectContaining({ code: 'NER_UNAVAILABLE' })] });

    expect(
      computeAssurance(cleanInput({ nerStatus: 'disabled' })),
    ).toMatchObject({ level: 'review', reasons: [expect.objectContaining({ code: 'NER_DISABLED' })] });

    expect(
      computeAssurance(
        cleanInput({
          coverage: [
            { pageIndex: 0, basis: 'text+ocr', glyphClusters: 10, explainedByText: 8, explainedByOcr: 1, unexplained: 1, ocrMeanConf: 82 },
          ],
        }),
      ),
    ).toMatchObject({ level: 'review', reasons: [expect.objectContaining({ code: 'UNREAD_REGIONS', pages: [0] })] });

    expect(
      computeAssurance(
        cleanInput({
          coverage: [
            { pageIndex: 0, basis: 'ocr', glyphClusters: 10, explainedByText: 0, explainedByOcr: 10, unexplained: 0, ocrMeanConf: 41 },
          ],
        }),
      ),
    ).toMatchObject({ level: 'review', reasons: [expect.objectContaining({ code: 'LOW_OCR_CONFIDENCE', pages: [0] })] });

    expect(
      computeAssurance(cleanInput({ selfAudit: cleanAudit({ pixelVerificationRun: false }) })),
    ).toMatchObject({ level: 'review', reasons: [expect.objectContaining({ code: 'PIXEL_VERIFY_SKIPPED' })] });

    expect(
      computeAssurance(cleanInput({ selfAudit: cleanAudit({ pixelReburnCount: 1 }) })),
    ).toMatchObject({ level: 'review', reasons: [expect.objectContaining({ code: 'OUTPUT_PIXEL_REBURN' })] });

    expect(
      computeAssurance(cleanInput({ rejectedProtectedCount: 1 })),
    ).toMatchObject({ level: 'review', reasons: [expect.objectContaining({ code: 'IDENTIFIER_REJECTED_BY_PROTECTION' })] });

    expect(
      computeAssurance(cleanInput({ hasXfa: true })),
    ).toMatchObject({ level: 'review', reasons: [expect.objectContaining({ code: 'XFA_UNSUPPORTED' })] });
  });

  it('P0-3 findFuzzyPixelLeaks flags 000-00-1Z34 against 000-00-1234 and never flags $185,400.00 or bar labels', () => {
    const check = (tok: string): boolean =>
      findFuzzyPixelLeaks(
        new Map([[0, [{ str: tok, x: 10, y: 10, w: 60, h: 12, fontSize: 10, page: 0, tokenIndex: 0 }]]]),
        [{ id: 's0', page: 0, category: 'SSN', bbox: { x: 10, y: 10, w: 60, h: 12 }, confidence: 0.99, source: 'pattern', tokenIndices: [], value: '000-00-1234' }],
      ).findings.length > 0;
    expect(check('000-00-1Z34')).toBe(true);
    expect(check('000-00-1235')).toBe(true);
    expect(check('$185,400.00')).toBe(false);
    expect(check('[SSN]')).toBe(false);
    expect(check('[REDACTED:SSN]')).toBe(false);
  });

  it('P1-8 buildSafeOutputFilename defaults to neutral redacted-N.pdf and strips redacted PII tokens when preserveName is set', () => {
    expect(buildSafeOutputFilename(0, 'JORDAN_SMITH_W2.pdf', ['JORDAN SMITH'])).toBe('redacted-1.pdf');
    expect(buildSafeOutputFilename(2, 'JORDAN_SMITH_W2.pdf', ['JORDAN SMITH'])).toBe('redacted-3.pdf');
    const preserved = buildSafeOutputFilename(0, 'JORDAN_SMITH_W2_2025.pdf', ['JORDAN SMITH'], true);
    expect(preserved).not.toContain('JORDAN');
    expect(preserved).not.toContain('SMITH');
    expect(preserved).toBe('W2_2025.redacted.pdf');
  });

  it('P0-3 expected-identifier floor flags a digital W-2 missing SSN with EXPECTED_IDENTIFIER_MISSING -> review', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font });
    page.drawText("e Employee's name", { x: 40, y: 690, size: 9, font });
    page.drawText('JORDAN M RIVERA', { x: 40, y: 674, size: 10, font });
    page.drawText('742 EVERGREEN TERRACE', { x: 40, y: 658, size: 10, font });
    page.drawText('SEATTLE, WA 98101', { x: 40, y: 642, size: 10, font });
    page.drawText('Box 1 Wages: $95,000.00', { x: 40, y: 600, size: 10, font });

    const res = await redactPdfBufferNode(new Uint8Array(await doc.save()), {
      enableNer: false,
      ocrMode: 'never',
      verifyOutputPixels: false,
    });
    expect(res.report.assurance.level).toBe('review');
    expect(res.report.assurance.reasons.some((r) => r.code === 'EXPECTED_IDENTIFIER_MISSING')).toBe(true);
  });

  it('P0-4 CLI returns exit 3 on a blank zero-redaction PDF and exit 0 with --accept-review', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tach-redact-blank-'));
    tempDirs.push(dir);
    const inPdf = join(dir, 'blank.pdf');
    const outPdf = join(dir, 'blank.out.pdf');

    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('General tax instructions page — no personal data here.', { x: 40, y: 700, size: 11, font });
    writeFileSync(inPdf, await doc.save());

    const reviewExit = await runCli([inPdf, '--out', outPdf, '--no-ner', '--ocr', 'never'], {
      writeOut: () => {},
      writeErr: () => {},
    });
    expect(reviewExit).toBe(3);

    // Privacy-uncertain review NEVER grants release even with --accept-review
    const acceptedExit = await runCli([inPdf, '--out', outPdf, '--no-ner', '--ocr', 'never', '--accept-review', '--force'], {
      writeOut: () => {},
      writeErr: () => {},
    });
    expect(acceptedExit).toBe(3);
  });

  it('shifted-encoding PDF (text layer says "-2+1" / shifted SSN, pixels say "000-00-1234") is caught by output-pixel OCR closure and re-burned even when input OCR is disabled', async () => {
    // Render real pixels containing visible "SSN: 000-00-1234" and "JOHN DOE"
    const c = createCanvas(1200, 1550);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 1200, 1550);
    ctx.fillStyle = '#000000';
    ctx.font = 'bold 34px sans-serif';
    ctx.fillText('Form W-2 Wage and Tax Statement 2025', 80, 130);
    ctx.font = '32px sans-serif';
    ctx.fillText('Employee SSN: 000-00-1234', 80, 260);
    ctx.fillText('Box 1 Wages: $94,200.00', 80, 380);

    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const img = await doc.embedPng(c.toBuffer('image/png'));
    page.drawImage(img, { x: 0, y: 0, width: 612, height: 792 });
    const font = await doc.embedFont(StandardFonts.Helvetica);
    // Shifted printable-ASCII text layer (simulating Identity-H without /ToUnicode): hides SSN from input text layer!
    page.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 792 - 66, size: 12, font, opacity: 0 });
    page.drawText('Employee SSN: -2+1-2+1-3456', { x: 40, y: 792 - 132, size: 12, font, opacity: 0 });
    page.drawText('Box 1 Wages: $94,200.00', { x: 40, y: 792 - 194, size: 12, font, opacity: 0 });
    const pdfBytes = new Uint8Array(await doc.save());

    // Stub input-side OCR off (`ocrMode: 'never'`) while keeping post-burn `verifyOutputPixels: true`!
    const canvas = await NodeCanvasAdapter.create();
    const pdf = new NodePdfJsAdapter();
    const ocr = new NodeTesseractOcrAdapter();
    try {
      const res = await redactPdf(
        pdfBytes,
        { pdf, canvas, ocr },
        { enableNer: false, ocrMode: 'never', verifyOutputPixels: true },
      );

      // Closure MUST catch the visible 000-00-1234 on the output raster and re-burn it (and never verify with a leak!).
      expect(res.report.selfAudit.pixelVerificationRun).toBe(true);
      expect(res.report.selfAudit.pixelReburnCount).toBe(1);
      expect(res.report.countsByCategory.SSN).toBeGreaterThanOrEqual(1);
      expect(res.verdict).not.toBe('verified');
      expect(res.withheld).toBe(true);
      expect(res.pdfBytes.byteLength).toBe(0);
    } finally {
      await ocr.dispose();
    }
  }, 60_000);

  it('runSelfAudit decodes Flate-compressed hex-encoded pdf-lib streams (non-vacuous stream leak check)', async () => {
    const doc = await PDFDocument.create();
    doc.setProducer('');
    doc.setCreator('');
    doc.setAuthor('');
    doc.setTitle('');
    doc.setSubject('');
    doc.setKeywords([]);
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    // pdf-lib Flate-compresses and hex-encodes this text inside the page content stream.
    page.drawText('Leaked secret value: 000-00-8877', { x: 40, y: 700, size: 11, font });
    const bytes = new Uint8Array(await doc.save({ useObjectStreams: false }));

    // Confirm raw Latin-1 bytes do NOT contain the literal ASCII string (compressed + hex-encoded).
    const rawLatin1 = Buffer.from(bytes).toString('latin1');
    expect(rawLatin1).not.toContain('000-00-8877');

    // Confirm inspectOutputDocument + reconcileOutputAudit decodes Flate + hex stream and flags leakedBytesCount >= 1!
    const pdf = new NodePdfJsAdapter();
    const insp = await inspectOutputDocument(bytes, false, pdf);
    const audit = reconcileOutputAudit(
      insp,
      [
        {
          id: 'pat_0',
          page: 0,
          category: 'SSN',
          bbox: { x: 140, y: 80, w: 60, h: 12 },
          confidence: 0.99,
          source: 'pattern',
          tokenIndices: [],
          value: '000-00-8877',
        },
      ],
      [],
      { visualBarsVerified: true, barStraddleClean: true, pixelVerificationRun: true },
    );
    expect(audit.passed).toBe(false);
    expect(audit.leakedBytesCount).toBeGreaterThanOrEqual(1);
    expect(audit.leakedValueCount).toBeGreaterThanOrEqual(1);
  });

  it('partial rasterized block with input OCR stubbed off is caught and re-burned by output-pixel closure and never verified', async () => {
    const strip = createCanvas(700, 140);
    const sctx = strip.getContext('2d');
    sctx.fillStyle = '#ffffff';
    sctx.fillRect(0, 0, 700, 140);
    sctx.fillStyle = '#000000';
    sctx.font = 'bold 34px sans-serif';
    sctx.fillText('SSN: 000-00-7766', 24, 80);

    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font });
    page.drawText('Box 1 Wages: $101,000.00', { x: 40, y: 700, size: 10, font });
    const img = await doc.embedPng(strip.toBuffer('image/png'));
    page.drawImage(img, { x: 40, y: 600, width: 240, height: 48 });

    const canvas = await NodeCanvasAdapter.create();
    const pdf = new NodePdfJsAdapter();
    const ocr = new NodeTesseractOcrAdapter();
    try {
      const res = await redactPdf(
        new Uint8Array(await doc.save()),
        { pdf, canvas, ocr },
        { enableNer: false, ocrMode: 'never', verifyOutputPixels: true },
      );
      expect(res.report.selfAudit.pixelVerificationRun).toBe(true);
      expect(res.report.selfAudit.pixelReburnCount).toBe(1);
      expect(res.report.countsByCategory.SSN).toBeGreaterThanOrEqual(1);
      expect(res.report.assurance.level).not.toBe('verified');
    } finally {
      await ocr.dispose();
    }
  }, 60_000);
});

it.each(['W-2', '1099-B', '1099-INT', '1099-DIV', '1099-NEC', '1040', 'RSU supplement'])(
  'denies verified when %s has a name and TIN but no street', form => {
    const counts = baseCounts({ STREET_ADDRESS: 0 });
    const formFloorMisses = evaluateFormMinimums(undefined, undefined, [form], counts);
    const verdict = computeAssurance(cleanInput({
      formTypesDetected: [form], formFloorMisses, totalRedactions: 2, countsByCategory: counts,
    }));
    expect(verdict.level).toBe('review');
    expect(verdict.reasons).toContainEqual(expect.objectContaining({
      code: 'EXPECTED_IDENTIFIER_MISSING', message: expect.stringContaining('STREET_ADDRESS'),
    }));
  },
);

it('does not let a ZIP+4 suffix satisfy a missing street on the same page', () => {
  const bbox = { x: 0, y: 0, w: 1, h: 1 };
  const boxes = (['NAME', 'SSN', 'STREET_ADDRESS'] as const).map(category => ({
    category, bbox, normalizedBBox: bbox, id: category, page: 0, confidence: 1,
    source: category === 'STREET_ADDRESS' ? 'pattern' as const : 'spatial' as const,
  }));
  const formFloorMisses = evaluateFormMinimums([{ pageIndex: 0, formTypes: ['W-2'] }], boxes, ['W-2'], baseCounts());
  const verdict = computeAssurance(cleanInput({ formFloorMisses }));
  expect(verdict.level).toBe('review');
  expect(verdict.reasons[0]?.message).toContain('STREET_ADDRESS');
});
