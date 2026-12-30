import type {
  AssuranceLevel,
  AssuranceReason,
  AssuranceReasonCode,
  AssuranceVerdict,
  FormFloorMiss,
  LedgerSummary,
  PageCoverage,
  RedactionCategory,
  SelfAuditResult,
} from './types.ts';

/**
 * Single canonical owner of the redaction assurance verdict (`blocked > review > verified`).
 * STRICT BOUNDARY: Takes ZERO coordinates and ZERO layout geometry!
 * Precedence: blocked > review (privacyUncertain: true | false) > verified.
 */

export const LOW_OCR_CONFIDENCE_THRESHOLD = 55;

export interface AssuranceInput {
  readonly formTypesDetected: readonly string[];
  readonly formFloorMisses?: readonly FormFloorMiss[];
  readonly countsByCategory: Readonly<Record<RedactionCategory, number>>;
  readonly totalRedactions: number;
  readonly imageOnlyUnscannedPages: readonly number[];
  readonly imageDecodeErrorPages?: readonly number[];
  readonly documentInspectFailed?: boolean;
  readonly nerStatus?: 'loaded' | 'disabled' | 'unavailable';
  readonly rejectedProtectedCount?: number;
  readonly ledger?: LedgerSummary;
  readonly coverage?: readonly PageCoverage[];
  readonly selfAudit: SelfAuditResult;
  readonly hasXfa?: boolean;
}

function addReason(
  reasons: AssuranceReason[],
  code: AssuranceReasonCode,
  severity: 'blocked' | 'review',
  message: string,
  opts?: { readonly pages?: readonly number[]; readonly privacyUncertain?: boolean },
): void {
  reasons.push({
    code,
    severity,
    ...(severity === 'review' ? { privacyUncertain: opts?.privacyUncertain ?? true } : {}),
    message,
    ...(opts?.pages !== undefined && opts.pages.length > 0 ? { pages: opts.pages } : {}),
  });
}

/**
 * Pure coordinate-free verdict computation (`blocked > review > verified`).
 * When `level === 'review'`, `privacyUncertain` is `false` ONLY when every review reason is
 * strictly fidelity-only (`AMBIGUOUS_TOKEN_BURNED`, `PROTECTED_TOKEN_DROPPED`) and all privacy checks passed.
 */
export function computeAssurance(report: AssuranceInput): AssuranceVerdict {
  const reasons: AssuranceReason[] = [];
  const audit = report.selfAudit;

  // --- BLOCKED reasons (no bytes released) ---
  if (
    audit.leakedValueCount > 0 ||
    audit.leakedBytesCount > 0 ||
    audit.residualPatternCount > 0 ||
    !audit.structuralClean ||
    !audit.metadataClean ||
    (report.ledger !== undefined && report.ledger.identifierKept > 0)
  ) {
    addReason(
      reasons,
      'AUDIT_LEAK_OR_RESIDUAL',
      'blocked',
      'Audit detected a leaked value, unburned identifier, or unstripped PDF structure/metadata.',
    );
  }

  if ((audit.residualPixelFindings ?? 0) > 0) {
    addReason(
      reasons,
      'RESIDUAL_PIXEL_FINDING',
      'blocked',
      `Output pixel verification found ${audit.residualPixelFindings} readable identifier(s) remaining on the burned page image.`,
    );
  }

  if (report.imageOnlyUnscannedPages.length > 0) {
    addReason(
      reasons,
      'UNSCANNED_PAGE',
      'blocked',
      `${report.imageOnlyUnscannedPages.length} page(s) require OCR but were not scanned.`,
      { pages: report.imageOnlyUnscannedPages },
    );
  }

  if (report.imageDecodeErrorPages !== undefined && report.imageDecodeErrorPages.length > 0) {
    addReason(
      reasons,
      'IMAGE_DECODE_FAILED',
      'blocked',
      `${report.imageDecodeErrorPages.length} page(s) contain image streams that failed to decode.`,
      { pages: report.imageDecodeErrorPages },
    );
  }

  if (report.documentInspectFailed === true) {
    addReason(
      reasons,
      'DOCUMENT_INSPECT_FAILED',
      'blocked',
      'Independent PDF structure completeness inspection failed or disagreed on page count.',
    );
  }

  if (!audit.visualBarsVerified || audit.barStraddleClean === false) {
    addReason(
      reasons,
      'VISUAL_BAR_FAILED',
      'blocked',
      'One or more burned redaction bars failed opacity or glyph-coverage verification.',
    );
  }

  const ambiguousOcrPages = [
    ...new Set([
      ...(report.coverage?.filter((c) => c.ambiguousFields).map((c) => c.pageIndex) ?? []),
      ...(audit.ambiguousOcrPages ?? []),
    ]),
  ].sort((a, b) => a - b);
  if (ambiguousOcrPages.length > 0) {
    addReason(
      reasons,
      'AMBIGUOUS_OCR_FIELD',
      'blocked',
      'OCR could not separate or read an identifier or financial field safely.',
      { pages: ambiguousOcrPages },
    );
  }

  // --- REVIEW reasons: Privacy-Uncertain (withhold shareable PDF/text) ---
  if (report.ledger !== undefined && report.ledger.ambiguousKept > 0) {
    const pages = [...new Set(
      report.ledger.reviewItems
        .filter((i) => i.tokenClass === 'ambiguous' && i.disposition === 'kept')
        .map((i) => i.page),
    )].sort((a, b) => a - b);
    addReason(
      reasons,
      'AMBIGUOUS_TOKEN_KEPT',
      'review',
      `${report.ledger.ambiguousKept} ambiguous token(s) remained unburned and require human confirmation.`,
      { pages, privacyUncertain: true },
    );
  }

  if ((audit.ambiguousOutputTokenCount ?? 0) > 0) {
    addReason(
      reasons,
      'AMBIGUOUS_OUTPUT_TOKEN',
      'review',
      `Output witness observed ${audit.ambiguousOutputTokenCount} ambiguous token(s) remaining visible in the output.`,
      { privacyUncertain: true },
    );
  }

  if ((audit.outputNerFindings ?? 0) > 0) {
    addReason(
      reasons,
      'OUTPUT_NER_FINDING',
      'review',
      `Output pixel NER detected ${audit.outputNerFindings} surviving person-name or address span(s) requiring review.`,
      { privacyUncertain: true },
    );
  }

  if (report.totalRedactions === 0) {
    addReason(
      reasons,
      'ZERO_REDACTIONS',
      'review',
      'Nothing was redacted. No identifiers were found. If this document contains personal data, do not share it.',
      { privacyUncertain: true },
    );
  }

  if (report.formFloorMisses !== undefined && report.formFloorMisses.length > 0) {
    const pages = [...new Set(report.formFloorMisses.filter((m) => m.pageIndex >= 0).map((m) => m.pageIndex))].sort((a, b) => a - b);
    const desc = report.formFloorMisses
      .map((m) =>
        m.pageIndex >= 0
          ? `${m.formType} (page ${m.pageIndex + 1}) missing ${m.missing.join(', ')}`
          : `${m.formType} missing ${m.missing.join(', ')}`,
      )
      .join('; ');
    addReason(
      reasons,
      'EXPECTED_IDENTIFIER_MISSING',
      'review',
      `Detected tax form is missing expected identifier(s): ${desc}.`,
      { pages, privacyUncertain: true },
    );
  }

  if (report.nerStatus === 'unavailable') {
    addReason(
      reasons,
      'NER_UNAVAILABLE',
      'review',
      'Local ONNX NER model was unavailable; unanchored names and addresses outside labeled boxes may be missed.',
      { privacyUncertain: true },
    );
  } else if (report.nerStatus === 'disabled') {
    addReason(
      reasons,
      'NER_DISABLED',
      'review',
      'Local ONNX NER was explicitly disabled; only deterministic patterns and 2D box anchors ran.',
      { privacyUncertain: true },
    );
  }

  const coverage = report.coverage ?? [];
  const unreadPages = coverage.filter((c) => c.unexplained > 0).map((c) => c.pageIndex);
  if (unreadPages.length > 0) {
    addReason(
      reasons,
      'UNREAD_REGIONS',
      'review',
      `${unreadPages.length} page(s) contain unexplained ink or unread handwriting regions.`,
      { pages: unreadPages, privacyUncertain: true },
    );
  }

  const lowConfPages = coverage
    .filter((c) => c.ocrMeanConf !== null && c.ocrMeanConf < LOW_OCR_CONFIDENCE_THRESHOLD)
    .map((c) => c.pageIndex);
  if (lowConfPages.length > 0) {
    addReason(
      reasons,
      'LOW_OCR_CONFIDENCE',
      'review',
      `OCR confidence was below ${LOW_OCR_CONFIDENCE_THRESHOLD}% on ${lowConfPages.length} page(s).`,
      { pages: lowConfPages, privacyUncertain: true },
    );
  }

  if (audit.pixelVerificationRun === false) {
    addReason(
      reasons,
      'PIXEL_VERIFY_SKIPPED',
      'review',
      'Post-burn output pixel OCR verification was skipped.',
      { privacyUncertain: true },
    );
  } else if (audit.unverifiedPixelPages !== undefined && audit.unverifiedPixelPages.length > 0) {
    addReason(
      reasons,
      'UNREAD_REGIONS',
      'review',
      'Post-burn output pixel OCR did not verify every non-blank page; verification is inconclusive.',
      { pages: audit.unverifiedPixelPages, privacyUncertain: true },
    );
  }

  if ((audit.pixelReburnCount ?? 0) > 0) {
    addReason(
      reasons,
      'OUTPUT_PIXEL_REBURN',
      'review',
      'Output pixel verification caught a missed identifier and re-burned it; inspect the page visually for any other missed text.',
      { privacyUncertain: true },
    );
  }

  if ((report.rejectedProtectedCount ?? 0) > 0) {
    addReason(
      reasons,
      'IDENTIFIER_REJECTED_BY_PROTECTION',
      'review',
      `${report.rejectedProtectedCount} candidate span(s) conflicted with protected tax figures and require manual review.`,
      { privacyUncertain: true },
    );
  }

  if ((audit.residualSuspiciousCount ?? 0) > 0 && (audit.ambiguousOutputTokenCount ?? 0) === 0) {
    addReason(
      reasons,
      'UNVERIFIED_RESIDUAL_CONTENT',
      'review',
      `Residual scan found ${audit.residualSuspiciousCount} suspicious item(s) requiring visual review.`,
      { privacyUncertain: true },
    );
  }

  if (report.hasXfa === true) {
    addReason(
      reasons,
      'XFA_UNSUPPORTED',
      'review',
      'PDF contains an XFA form layer that pdf.js renders as a placeholder; verify output visually.',
      { privacyUncertain: true },
    );
  }

  // --- REVIEW reasons: Fidelity-Only (privacy clean; local non-verified preview allowed) ---
  if (report.ledger !== undefined && report.ledger.ambiguousBurned > 0) {
    const pages = [...new Set(
      report.ledger.reviewItems
        .filter((i) => i.tokenClass === 'ambiguous' && i.disposition === 'burned')
        .map((i) => i.page),
    )].sort((a, b) => a - b);
    addReason(
      reasons,
      'AMBIGUOUS_TOKEN_BURNED',
      'review',
      `${report.ledger.ambiguousBurned} ambiguous token(s) were burned; confirm no financial figure was obscured.`,
      { pages, privacyUncertain: false },
    );
  }

  const expectedProt = audit.protectedTokensExpected;
  const ledgerValueDropped = report.ledger !== undefined && report.ledger.valueBurned > 0;
  if (
    (expectedProt !== undefined && audit.protectedTokensPreserved < expectedProt) ||
    ledgerValueDropped
  ) {
    const count = Math.max(
      expectedProt !== undefined ? Math.max(0, expectedProt - audit.protectedTokensPreserved) : 0,
      report.ledger?.valueBurned ?? 0,
    );
    addReason(
      reasons,
      'PROTECTED_TOKEN_DROPPED',
      'review',
      `${count} frozen financial value token(s) were dropped or occluded from the output.`,
      { privacyUncertain: false },
    );
  }

  if ((audit.unresolvedSignCount ?? 0) > 0 || (audit.amountSignMismatches ?? 0) > 0) {
    const signIssues = (audit.unresolvedSignCount ?? 0) + (audit.amountSignMismatches ?? 0);
    addReason(
      reasons,
      'UNRESOLVED_AMOUNT_SIGN',
      'review',
      `${signIssues} monetary amount(s) had unresolved or mismatched sign polarity.`,
      { privacyUncertain: false },
    );
  }

  // Precedence: blocked > review > verified
  let level: AssuranceLevel = 'verified';
  if (reasons.some((r) => r.severity === 'blocked') || audit.verdict === 'fail') {
    level = 'blocked';
  } else if (reasons.length > 0 || audit.verdict !== 'pass' || !audit.passed) {
    level = 'review';
  }

  if (level === 'review') {
    const hasPrivacyUncertainty =
      reasons.length === 0 || reasons.some((r) => r.privacyUncertain !== false);
    return { level, privacyUncertain: hasPrivacyUncertainty, reasons };
  }
  return { level, reasons };
}

/**
 * Generates a privacy-safe default output filename (`redacted-N.pdf`) so taxpayer names
 * in input filenames never leak into downloaded outputs.
 */
export function buildSafeOutputFilename(
  fileIndexZeroBased: number,
  originalFilename?: string,
  redactedValues: readonly string[] = [],
  preserveName = false,
): string {
  const safeDefault = `redacted-${fileIndexZeroBased + 1}.pdf`;
  if (!preserveName || originalFilename === undefined || originalFilename.trim().length === 0) {
    return safeDefault;
  }

  const base = originalFilename.replace(/^.*[/\\]/, '').replace(/\.pdf$/i, '');
  const redactTokens = new Set<string>();
  for (const val of redactedValues) {
    for (const part of val.toLowerCase().split(/[^a-z0-9]+/)) {
      if (part.length >= 2) redactTokens.add(part);
    }
  }

  const keptParts = base
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0 && !redactTokens.has(part.toLowerCase()));
  if (keptParts.length === 0) return safeDefault;
  return `${keptParts.join('_')}.redacted.pdf`;
}
