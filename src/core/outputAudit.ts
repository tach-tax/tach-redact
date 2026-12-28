import { inspectPdfStructure } from './pdfStructure.ts';
import { classifyPageTokens } from './tokenClass.ts';
import type {
  AuditVerdict,
  PageToken,
  PdfExtractorAdapter,
  RedactionSpan,
  SelfAuditResult,
} from './types.ts';

/**
 * Independent post-burn output document & preservation audit.
 * STRICT BOUNDARY: Imports ONLY `pdfStructure.ts`, `tokenClass.ts`, and `types.ts` —
 * zero detector, zoning, protection-policy, or exemption dependencies.
 */

const BARE_ZIP_OR_SHORT_NUM_RE = /^\d{4,5}(?:-\d{4})?$/;

function digitsOnly(s: string): string {
  return s.replace(/\D/g, '');
}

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

export interface OutputAuditOptions {
  readonly redactedText?: string;
  readonly visualBarsVerified?: boolean;
  readonly barStraddleClean?: boolean;
  readonly unscannedPageCount?: number;
  readonly residualPixelFindings?: number;
  readonly ambiguousOutputTokenCount?: number;
  readonly outputNerFindings?: number;
  readonly pixelVerificationRun?: boolean;
  readonly pixelReburnCount?: number;
  readonly pixelIssues?: readonly string[];
  readonly unverifiedPixelPages?: readonly number[];
  readonly ambiguousOcrPages?: readonly number[];
  readonly inspectedPixelPages?: readonly number[];
  readonly expectedPreservedProtectedTokens?: readonly PageToken[];
  readonly visuallyOccludedProtectedCount?: number;
  readonly visuallyOccludedProtectedTokens?: ReadonlySet<PageToken>;
}

/**
 * Independent post-burn output audit:
 *  - Re-extracts text from the rebuilt PDF via pdfjs
 *  - Verifies zero redacted values survive in text layer, plain text, or Flate-decoded PDF streams
 *  - Runs pure same-row `classifyPageTokens` on rebuilt text layer (zero detector/exemption imports!)
 *  - Verifies immutable frozen preservation obligations per page
 *  - Inspects PDF structure and metadata via `pdfStructure.ts`
 */
export async function runOutputAudit(
  outputPdfBytes: Uint8Array,
  approvedSpans: readonly RedactionSpan[],
  visibleInputProtectedTokens: readonly PageToken[],
  redactEin: boolean,
  pdfAdapter: PdfExtractorAdapter,
  opts: OutputAuditOptions = {},
): Promise<SelfAuditResult> {
  const visualBarsVerified = opts.visualBarsVerified ?? false;
  const barStraddleClean = opts.barStraddleClean ?? false;
  const unscannedPageCount = opts.unscannedPageCount ?? 0;
  const residualPixelFindings = opts.residualPixelFindings ?? 0;
  const outputNerFindings = opts.outputNerFindings ?? 0;
  const pixelVerificationRun = opts.pixelVerificationRun ?? false;
  const pixelReburnCount = opts.pixelReburnCount ?? 0;
  const unverifiedPixelPages = opts.unverifiedPixelPages ?? [];
  const ambiguousOcrPages = opts.ambiguousOcrPages ?? [];

  const outPages = await pdfAdapter.extractPages(outputPdfBytes);
  const fullOutText = outPages.map((p) => p.tokens.map((t) => t.str).join(' ')).join('\n');
  const fullOutLower = fullOutText.toLowerCase();
  const fullOutDigits = digitsOnly(fullOutText);
  const txtLower = opts.redactedText?.toLowerCase() ?? '';
  const txtDigits = digitsOnly(txtLower);

  const struct = await inspectPdfStructure(outputPdfBytes);
  const decodedStreamLower = struct.decodedStreamText.toLowerCase();

  const issues: string[] = [...struct.issues, ...(opts.pixelIssues ?? [])];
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

    if (containsRedactedValue(fullOutLower, rawLower) || containsRedactedValue(txtLower, rawLower)) {
      leakedValueCount += 1;
      issues.push(`Redacted ${span.category} value still present in rebuilt text layer or plain text.`);
    }
    if (rawLower.length >= 4 && containsRedactedValue(decodedStreamLower, rawLower)) {
      leakedBytesCount += 1;
      issues.push(`Redacted ${span.category} value still present in decoded output PDF content streams.`);
    }

    if (span.category === 'SSN' || span.category === 'ITIN') {
      const digits = digitsOnly(raw);
      if (digits.length === 9 && (fullOutDigits.includes(digits) || txtDigits.includes(digits))) {
        leakedValueCount += 1;
        issues.push(`Redacted ${span.category} digit sequence still present in rebuilt text layer or plain text.`);
      }
    }
  }

  let residualPatternCount = 0;
  let textAmbiguousCount = 0;
  for (const page of outPages) {
    for (const c of classifyPageTokens(page, { redactEin, includeInvisibleText: true })) {
      if (c.tokenClass === 'identifier') {
        residualPatternCount += 1;
        issues.push(`Residual ${c.identifierKind ?? 'identifier'} (${c.reason}) detected in rebuilt text layer on page ${page.pageIndex + 1}.`);
      } else if (c.tokenClass === 'ambiguous') {
        textAmbiguousCount += 1;
        issues.push(`Ambiguous token (${c.reason}) remained visible in rebuilt text layer on page ${page.pageIndex + 1}.`);
      }
    }
  }

  const ambiguousOutputTokenCount = Math.max(opts.ambiguousOutputTokenCount ?? 0, textAmbiguousCount);

  if (!visualBarsVerified) {
    issues.push('One or more burned redaction bars failed canvas pixel opacity verification.');
  }
  if (!barStraddleClean) {
    issues.push('One or more glyph ink components straddled the edge of a burned redaction bar.');
  }
  if (unscannedPageCount > 0) {
    issues.push(`${unscannedPageCount} page(s) requiring OCR were not scanned; manual review required.`);
  }

  const outTokenCounts = new Map<string, number>();
  for (const page of outPages) {
    for (const tok of page.tokens) {
      const key = `${page.pageIndex}\0${tok.str.trim()}`;
      outTokenCounts.set(key, (outTokenCounts.get(key) ?? 0) + 1);
    }
  }
  const targetProtectedTokens = opts.expectedPreservedProtectedTokens ?? visibleInputProtectedTokens;
  let protectedTokensPreserved = 0;
  let occluded = 0;
  for (const tok of targetProtectedTokens) {
    if (opts.visuallyOccludedProtectedTokens?.has(tok)) {
      occluded += 1;
      continue;
    }
    const key = `${tok.page}\0${tok.str.trim()}`;
    const count = outTokenCounts.get(key) ?? 0;
    if (count > 0) {
      protectedTokensPreserved += 1;
      outTokenCounts.set(key, count - 1);
    }
  }
  const protectedTokensExpected = targetProtectedTokens.length;
  const textLayerDropped = Math.max(0, protectedTokensExpected - protectedTokensPreserved - occluded);
  const visuallyOccluded = Math.max(occluded, opts.visuallyOccludedProtectedCount ?? 0);
  if (visuallyOccluded > 0) {
    protectedTokensPreserved = Math.max(0, protectedTokensPreserved - (visuallyOccluded - occluded));
    issues.push(`${visuallyOccluded} protected tax token(s) were visually occluded by a burned redaction bar.`);
  }
  if (textLayerDropped > 0) {
    issues.push(`${textLayerDropped} protected tax token(s) were not preserved in the rebuilt output text layer.`);
  }

  const checksClean =
    leakedValueCount === 0 &&
    leakedBytesCount === 0 &&
    residualPatternCount === 0 &&
    residualPixelFindings === 0 &&
    ambiguousOcrPages.length === 0 &&
    struct.structuralClean &&
    struct.metadataClean &&
    visualBarsVerified &&
    barStraddleClean &&
    unscannedPageCount === 0;

  const hasUnresolvedReviewCondition =
    !pixelVerificationRun ||
    unverifiedPixelPages.length > 0 ||
    ambiguousOutputTokenCount > 0 ||
    outputNerFindings > 0 ||
    protectedTokensPreserved < protectedTokensExpected;

  const verdict: AuditVerdict = !checksClean
    ? 'fail'
    : hasUnresolvedReviewCondition
      ? 'unverified'
      : 'pass';

  return {
    passed: verdict === 'pass',
    verdict,
    leakedValueCount,
    leakedBytesCount,
    residualPatternCount,
    residualSuspiciousCount: ambiguousOutputTokenCount,
    residualPixelFindings,
    ambiguousOutputTokenCount,
    outputNerFindings,
    ...(unverifiedPixelPages.length > 0 ? { unverifiedPixelPages } : {}),
    ...(ambiguousOcrPages.length > 0 ? { ambiguousOcrPages } : {}),
    ...(opts.inspectedPixelPages !== undefined ? { inspectedPixelPages: opts.inspectedPixelPages } : {}),
    pixelVerificationRun,
    pixelReburnCount,
    barStraddleClean,
    metadataClean: struct.metadataClean,
    structuralClean: struct.structuralClean,
    protectedTokensInput: visibleInputProtectedTokens.length,
    protectedTokensPreserved,
    protectedTokensExpected,
    visualBarsVerified,
    issues,
  };
}
