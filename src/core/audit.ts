import { PDFArray, PDFDict, PDFDocument, PDFName } from 'pdf-lib';
import { detectPatternSpans } from './patterns.ts';
import { detectSpatialSpans } from './spatial.ts';
import type {
  PageToken,
  PdfExtractorAdapter,
  RedactionSpan,
  SelfAuditResult,
} from './types.ts';

function digitsOnly(s: string): string {
  return s.replace(/\D/g, '');
}

function bytesToLatin1(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const step = 32_768;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + step));
    let part = '';
    for (let j = 0; j < slice.length; j += 1) {
      part += String.fromCharCode(slice[j] ?? 0);
    }
    chunks.push(part);
  }
  return chunks.join('');
}

const BARE_ZIP_OR_SHORT_NUM_RE = /^\d{4,5}(?:-\d{4})?$/;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
}

function containsRedactedValue(haystackLower: string, rawLower: string): boolean {
  if (rawLower.length >= 4) return haystackLower.includes(rawLower);
  if (rawLower.length === 3) {
    return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(rawLower)}(?:$|[^a-z0-9])`).test(haystackLower);
  }
  return false;
}

async function inspectPdfStructure(
  outputPdfBytes: Uint8Array,
): Promise<{ readonly structuralClean: boolean; readonly metadataClean: boolean; readonly issues: string[] }> {
  const issues: string[] = [];
  let structuralClean = true;
  let metadataClean = true;

  const doc = await PDFDocument.load(outputPdfBytes);
  const catalog = doc.catalog;

  const forbiddenCatalogKeys = ['AcroForm', 'OpenAction', 'AA', 'JavaScript', 'JS'];
  for (const key of forbiddenCatalogKeys) {
    if (catalog.lookup(PDFName.of(key)) !== undefined) {
      structuralClean = false;
      issues.push(`Output PDF catalog contains forbidden key /${key}.`);
    }
  }

  const namesDict = catalog.lookup(PDFName.of('Names'));
  if (namesDict instanceof PDFDict) {
    for (const sub of ['EmbeddedFiles', 'JavaScript']) {
      if (namesDict.lookup(PDFName.of(sub)) !== undefined) {
        structuralClean = false;
        issues.push(`Output PDF Names dictionary contains forbidden /${sub}.`);
      }
    }
  }

  if (catalog.lookup(PDFName.of('Metadata')) !== undefined) {
    metadataClean = false;
    issues.push('Output PDF catalog still carries an XMP /Metadata stream.');
  }

  for (let i = 0; i < doc.getPageCount(); i += 1) {
    const page = doc.getPage(i);
    const annots = page.node.lookup(PDFName.of('Annots'));
    if (annots instanceof PDFArray && annots.size() > 0) {
      structuralClean = false;
      issues.push(`Output PDF page ${i + 1} still contains ${annots.size()} annotation(s).`);
    }
  }

  const infoFields: readonly [string, string | undefined][] = [
    ['Author', doc.getAuthor()],
    ['Title', doc.getTitle()],
    ['Subject', doc.getSubject()],
    ['Creator', doc.getCreator()],
    ['Keywords', doc.getKeywords()],
  ];
  for (const [label, val] of infoFields) {
    if (val !== undefined && val.trim().length > 0) {
      metadataClean = false;
      issues.push(`Output PDF /Info still carries non-empty ${label}.`);
    }
  }

  return { structuralClean, metadataClean, issues };
}

/**
 * Post-burn self-audit:
 *  - Re-extracts text from the rebuilt PDF via pdfjs
 *  - Verifies zero redacted values survive in the rebuilt text layer or raw PDF bytes
 *  - Re-runs deterministic patterns on the rebuilt text layer (fails closed on residual SSN/ITIN/etc.)
 *  - Inspects PDF catalog, page dictionaries, and /Info via pdf-lib (zero JPEG-stream regex false positives)
 *  - Includes visual bar pixel verification and unscanned-page fail-closed gating
 */
export async function runSelfAudit(
  outputPdfBytes: Uint8Array,
  approvedSpans: readonly RedactionSpan[],
  visibleInputProtectedTokens: readonly PageToken[],
  redactEin: boolean,
  pdfAdapter: PdfExtractorAdapter,
  visualBarsVerified = true,
  unscannedPageCount = 0,
): Promise<SelfAuditResult> {
  const outPages = await pdfAdapter.extractPages(outputPdfBytes);
  const fullOutText = outPages.map((p) => p.tokens.map((t) => t.str).join(' ')).join('\n');
  const fullOutLower = fullOutText.toLowerCase();
  const fullOutDigits = digitsOnly(fullOutText);
  const rawPdfLower = bytesToLatin1(outputPdfBytes).toLowerCase();

  const issues: string[] = [];
  let leakedValueCount = 0;
  let leakedBytesCount = 0;

  const checkedValues = new Set<string>();
  for (const span of approvedSpans) {
    const raw = span.value?.trim();
    if (raw === undefined || raw.length < 3) continue;
    if (span.category === 'STREET_ADDRESS' && BARE_ZIP_OR_SHORT_NUM_RE.test(raw)) continue;

    const rawLower = raw.toLowerCase();
    const key = `${span.category}:${rawLower}`;
    if (checkedValues.has(key)) continue;
    checkedValues.add(key);

    if (containsRedactedValue(fullOutLower, rawLower)) {
      leakedValueCount += 1;
      issues.push(`Redacted ${span.category} value still present in rebuilt text layer.`);
    }
    if (rawLower.length >= 4 && rawPdfLower.includes(rawLower)) {
      leakedBytesCount += 1;
      issues.push(`Redacted ${span.category} value still present in raw output PDF bytes.`);
    }

    if (span.category === 'SSN' || span.category === 'ITIN') {
      const digits = digitsOnly(raw);
      if (digits.length === 9 && fullOutDigits.includes(digits)) {
        leakedValueCount += 1;
        issues.push(`Redacted ${span.category} digit sequence still present in rebuilt text layer.`);
      }
    }
  }

  let residualPatternCount = 0;
  for (const page of outPages) {
    const residual = detectPatternSpans(page, { redactEin });
    for (const r of residual) {
      if (r.category === 'SSN' || r.category === 'ITIN' || r.category === 'EMAIL' || r.category === 'DOB') {
        residualPatternCount += 1;
        issues.push(`Residual ${r.category} pattern detected in rebuilt text layer on page ${page.pageIndex + 1}.`);
      }
    }
    const spatialResidual = detectSpatialSpans(page, { redactEin });
    for (const sr of spatialResidual) {
      if (sr.category === 'SSN' || sr.category === 'ITIN') {
        residualPatternCount += 1;
        issues.push(`Residual spatial ${sr.category} detected in rebuilt text layer on page ${page.pageIndex + 1}.`);
      }
    }
  }

  const struct = await inspectPdfStructure(outputPdfBytes);
  issues.push(...struct.issues);

  if (!visualBarsVerified) {
    issues.push('One or more burned redaction bars failed canvas pixel opacity verification.');
  }
  if (unscannedPageCount > 0) {
    issues.push(`${unscannedPageCount} image-only page(s) were not OCR-scanned; manual review required.`);
  }

  const outTokenCounts = new Map<string, number>();
  for (const page of outPages) {
    for (const tok of page.tokens) {
      const key = tok.str.trim();
      outTokenCounts.set(key, (outTokenCounts.get(key) ?? 0) + 1);
    }
  }
  let protectedTokensPreserved = 0;
  for (const tok of visibleInputProtectedTokens) {
    const key = tok.str.trim();
    const count = outTokenCounts.get(key) ?? 0;
    if (count > 0) {
      protectedTokensPreserved += 1;
      outTokenCounts.set(key, count - 1);
    }
  }

  const passed =
    leakedValueCount === 0 &&
    leakedBytesCount === 0 &&
    residualPatternCount === 0 &&
    struct.structuralClean &&
    struct.metadataClean &&
    visualBarsVerified &&
    unscannedPageCount === 0;

  return {
    passed,
    leakedValueCount,
    leakedBytesCount,
    residualPatternCount,
    metadataClean: struct.metadataClean,
    structuralClean: struct.structuralClean,
    protectedTokensInput: visibleInputProtectedTokens.length,
    protectedTokensPreserved,
    visualBarsVerified,
    issues,
  };
}
