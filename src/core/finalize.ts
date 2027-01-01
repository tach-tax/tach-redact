import { buildSafeOutputFilename, computeAssurance, LOW_OCR_CONFIDENCE_THRESHOLD } from './assurance.ts';
import type { BurnOutput } from './burn.ts';
import type { SurvivingPage } from './document.ts';
import { formatAuditedText } from './layout.ts';
import type { AssuranceReason, RedactionReport, RedactResult, Release } from './types.ts';

// Keep the issuers private even at runtime, including via an instance's .constructor.
const issuer = Symbol();
const privacyIssuer = Symbol();

export class AuditedDocument {
  readonly #pages: readonly SurvivingPage[];

  constructor(key: typeof issuer, pages: readonly SurvivingPage[]) {
    if (key !== issuer) throw new TypeError('Only finalization can issue an audited document.');
    this.#pages = pages;
    Object.freeze(this);
  }

  get pages(): readonly SurvivingPage[] {
    return this.#pages;
  }

  /** Nominal brand check that rejects prototype-forged objects (`Object.create`). */
  static is(value: unknown): value is AuditedDocument {
    return typeof value === 'object' && value !== null && #pages in value;
  }

  /** Brand-verified accessor for downstream consumers that must not trust `doc.pages` on forged prototypes. */
  static pagesOf(doc: AuditedDocument): readonly SurvivingPage[] {
    if (!AuditedDocument.is(doc)) {
      throw new TypeError('Expected an AuditedDocument issued by finalization.');
    }
    return doc.#pages;
  }
}

Object.freeze(AuditedDocument.prototype);
Object.freeze(AuditedDocument);

export interface PrivacyClearChecks {
  readonly inkChecked: true;
  readonly pixelsVerified: true;
  readonly nerRan: true;
  readonly formsCovered: true;
}

function fingerprintBytes(bytes: Uint8Array): string {
  // Deterministic 128-bit dual FNV-1a fingerprint (zero Node crypto imports; browser-safe).
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x84222325cbf29ce4n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const b = BigInt(bytes[i]!);
    h1 = ((h1 ^ b) * 0x100000001b3n) & mask;
    h2 = ((h2 ^ (b + BigInt(i & 0xff))) * 0x100000001b3n) & mask;
  }
  return `${bytes.byteLength}:${h1.toString(16)}:${h2.toString(16)}`;
}

/**
 * Sealed proof that EVERY compulsory privacy check (ink, output pixels, NER, per-instance form floors)
 * ran and passed for one specific output byte payload. Cannot be minted outside finalization or reused
 * across different PDF bytes.
 */
export class PrivacyClear {
  readonly #checks: PrivacyClearChecks;
  readonly #bytesFingerprint: string;
  readonly #verdict: 'verified' | 'review';
  readonly #audited?: AuditedDocument;

  constructor(
    key: typeof privacyIssuer,
    checks: PrivacyClearChecks,
    pdfBytes: Uint8Array,
    verdict: 'verified' | 'review',
    audited?: AuditedDocument,
  ) {
    if (key !== privacyIssuer) throw new TypeError('Only finalization can mint PrivacyClear.');
    this.#checks = Object.freeze({ ...checks });
    this.#bytesFingerprint = fingerprintBytes(pdfBytes);
    this.#verdict = verdict;
    if (audited !== undefined) this.#audited = audited;
    Object.freeze(this);
  }

  get checks(): PrivacyClearChecks {
    return this.#checks;
  }

  static is(value: unknown): value is PrivacyClear {
    return typeof value === 'object' && value !== null && #checks in value;
  }

  static matchesBytes(value: unknown, pdfBytes: Uint8Array): value is PrivacyClear {
    return PrivacyClear.is(value) && value.#bytesFingerprint === fingerprintBytes(pdfBytes);
  }

  static matchesRelease(
    value: unknown,
    pdfBytes: Uint8Array,
    verdict: 'verified' | 'review',
    audited?: AuditedDocument,
  ): value is PrivacyClear {
    if (!PrivacyClear.matchesBytes(value, pdfBytes)) return false;
    if (value.#verdict !== verdict) return false;
    if (verdict === 'verified') return audited !== undefined && value.#audited === audited;
    return true;
  }
}

Object.freeze(PrivacyClear.prototype);
Object.freeze(PrivacyClear);

function canMintPrivacyClear(
  evidence: Omit<RedactionReport, 'assurance'>,
  conditions: {
    readonly imageDecodeErrorPages: readonly number[];
    readonly documentInspectFailed: boolean;
    readonly hasXfa: boolean;
    readonly checkInk: boolean;
  },
): boolean {
  if (!conditions.checkInk) return false;
  if (conditions.imageDecodeErrorPages.length > 0 || conditions.documentInspectFailed || conditions.hasXfa) return false;
  if (evidence.imageOnlyUnscannedPages.length > 0) return false;
  if (evidence.nerStatus !== 'loaded') return false;
  if (evidence.totalRedactions <= 0) return false;
  if ((evidence.formFloorMisses?.length ?? 0) > 0) return false;
  if ((evidence.rejectedProtectedCount ?? 0) > 0) return false;
  if (evidence.ledger !== undefined && (evidence.ledger.identifierKept > 0 || evidence.ledger.ambiguousKept > 0)) {
    return false;
  }
  const cov = evidence.coverage ?? [];
  if (cov.some((c) => c.unexplained > 0 || c.ambiguousFields === true)) return false;
  if (cov.some((c) => c.ocrMeanConf !== null && c.ocrMeanConf < LOW_OCR_CONFIDENCE_THRESHOLD)) return false;

  const audit = evidence.selfAudit;
  if (audit.pixelVerificationRun !== true) return false;
  if ((audit.unverifiedPixelPages?.length ?? 0) > 0) return false;
  if ((audit.ambiguousOcrPages?.length ?? 0) > 0) return false;
  if ((audit.pixelReburnCount ?? 0) > 0) return false;
  if (audit.leakedValueCount > 0 || audit.leakedBytesCount > 0 || audit.residualPatternCount > 0) return false;
  if ((audit.residualPixelFindings ?? 0) > 0 || (audit.outputNerFindings ?? 0) > 0) return false;
  if ((audit.ambiguousOutputTokenCount ?? 0) > 0 || (audit.residualSuspiciousCount ?? 0) > 0) return false;
  if (!audit.structuralClean || !audit.metadataClean || !audit.visualBarsVerified || audit.barStraddleClean === false) {
    return false;
  }
  return true;
}

/** Projects a sealed `RedactResult` into the strict `Release` union where `withheld` has zero byte/preview fields. */
export function sealRelease(result: RedactResult): Release {
  if (result.verdict === 'verified') {
    if (!PrivacyClear.matchesRelease(result.privacy, result.pdf, 'verified', result.audited)) {
      throw new TypeError('Verified release requires a PrivacyClear bound to these exact verified PDF bytes and audited document.');
    }
    if (result.auditedText !== formatAuditedText(result.audited)) {
      throw new TypeError('Verified release auditedText does not match the sealed AuditedDocument.');
    }
    return {
      verdict: 'verified',
      privacy: result.privacy,
      pdf: result.pdf,
      auditedText: result.auditedText,
      audited: result.audited,
    };
  }
  if (result.verdict === 'review' && !result.privacyUncertain) {
    if (!PrivacyClear.matchesRelease(result.privacy, result.previewPdf, 'review')) {
      throw new TypeError('Fidelity preview release requires a PrivacyClear bound to these exact review preview bytes.');
    }
    return {
      verdict: 'review',
      privacy: result.privacy,
      misses: result.reasons,
      preview: result.previewPdf,
    };
  }
  const reasons = result.reasons.length > 0
    ? (result.reasons as readonly [AssuranceReason, ...AssuranceReason[]])
    : ([{
        code: 'UNVERIFIED_RESIDUAL_CONTENT',
        severity: 'review',
        privacyUncertain: true,
        message: 'Release withheld because privacy clearance was not established.',
      }] as const);
  return { verdict: 'withheld', reasons };
}

/**
 * Single sealed release boundary producing the 3-way discriminated union:
 *  - `verified` (`privacy: PrivacyClear`, `pdf`, `auditedText`, `audited`)
 *  - `review` (`privacyUncertain: true` -> withhold ALL bytes/previews; `privacyUncertain: false` -> local preview ONLY with `PrivacyClear`)
 *  - `blocked` (reasons only; zero bytes)
 */
export function finalizeRedaction(
  burned: BurnOutput,
  evidence: Omit<RedactionReport, 'assurance'>,
  conditions: {
    readonly imageDecodeErrorPages: readonly number[];
    readonly documentInspectFailed: boolean;
    readonly hasXfa: boolean;
    readonly checkInk: boolean;
  },
): RedactResult {
  const { imageDecodeErrorPages, documentInspectFailed, hasXfa, checkInk } = conditions;
  const assurance = computeAssurance({
    formTypesDetected: evidence.formTypesDetected,
    ...(evidence.formFloorMisses !== undefined ? { formFloorMisses: evidence.formFloorMisses } : {}),
    countsByCategory: evidence.countsByCategory,
    totalRedactions: evidence.totalRedactions,
    imageOnlyUnscannedPages: evidence.imageOnlyUnscannedPages,
    imageDecodeErrorPages,
    documentInspectFailed,
    ...(evidence.nerStatus !== undefined ? { nerStatus: evidence.nerStatus } : {}),
    ...(evidence.rejectedProtectedCount !== undefined ? { rejectedProtectedCount: evidence.rejectedProtectedCount } : {}),
    ...(evidence.ledger !== undefined ? { ledger: evidence.ledger } : {}),
    coverage: evidence.coverage,
    selfAudit: evidence.selfAudit,
    hasXfa,
  });

  // Ink checking is ALWAYS compulsory for PrivacyClear — even alongside a fidelity miss (kills P1-06)!
  const inkDisabledReason: AssuranceReason = {
    code: 'UNREAD_REGIONS',
    severity: 'review',
    privacyUncertain: true,
    message: 'Visibility ink check was disabled; privacy cannot be verified and all outputs are withheld.',
  };

  const effectiveAssurance = !checkInk
    ? {
        level: assurance.level === 'blocked' ? ('blocked' as const) : ('review' as const),
        ...(assurance.level !== 'blocked' ? { privacyUncertain: true as const } : {}),
        reasons: [...assurance.reasons, inkDisabledReason],
      }
    : assurance;

  const report: RedactionReport = { ...evidence, assurance: effectiveAssurance };

  if (effectiveAssurance.level === 'blocked') {
    return {
      verdict: 'blocked',
      reasons: effectiveAssurance.reasons,
      pdfBytes: new Uint8Array(0),
      redactedText: '',
      pageTexts: [],
      report,
      withheld: true,
    };
  }

  const privacyEligible = canMintPrivacyClear(evidence, conditions);
  const clearChecks: PrivacyClearChecks = { inkChecked: true, pixelsVerified: true, nerRan: true, formsCovered: true };

  if (effectiveAssurance.level === 'review') {
    if (effectiveAssurance.privacyUncertain !== false || !privacyEligible) {
      return {
        verdict: 'review',
        privacyUncertain: true,
        reasons: effectiveAssurance.reasons,
        pdfBytes: new Uint8Array(0),
        redactedText: '',
        pageTexts: [],
        report:
          effectiveAssurance.privacyUncertain === false
            ? { ...report, assurance: { ...effectiveAssurance, privacyUncertain: true } }
            : report,
        withheld: true,
      };
    }
    const reviewPrivacy = new PrivacyClear(privacyIssuer, clearChecks, burned.pdfBytes, 'review');
    return {
      verdict: 'review',
      privacyUncertain: false,
      privacy: reviewPrivacy,
      reasons: effectiveAssurance.reasons,
      previewPdf: burned.pdfBytes,
      pdfBytes: burned.pdfBytes,
      redactedText: burned.redactedText,
      pageTexts: burned.pageTexts,
      report,
      withheld: false,
    };
  }

  if (!privacyEligible) {
    const fallbackReasons: readonly AssuranceReason[] = effectiveAssurance.reasons.length > 0
      ? effectiveAssurance.reasons
      : [{
          code: 'UNVERIFIED_RESIDUAL_CONTENT',
          severity: 'review',
          privacyUncertain: true,
          message: 'Required privacy checks did not all complete; release withheld.',
        }];
    return {
      verdict: 'review',
      privacyUncertain: true,
      reasons: fallbackReasons,
      pdfBytes: new Uint8Array(0),
      redactedText: '',
      pageTexts: [],
      report: { ...evidence, assurance: { level: 'review', privacyUncertain: true, reasons: fallbackReasons } },
      withheld: true,
    };
  }

  const audited = new AuditedDocument(issuer, burned.survivingPages);
  const auditedText = formatAuditedText(audited);
  const verifiedPrivacy = new PrivacyClear(privacyIssuer, clearChecks, burned.pdfBytes, 'verified', audited);
  return {
    verdict: 'verified',
    privacy: verifiedPrivacy,
    pdf: burned.pdfBytes,
    auditedText,
    audited,
    pdfBytes: burned.pdfBytes,
    redactedText: burned.redactedText,
    pageTexts: burned.pageTexts,
    report,
    withheld: false,
  };
}

export interface AgentHandoffArtifact {
  readonly verdict: 'verified';
  readonly filename: string;
  readonly pdf: Uint8Array;
  readonly pageCount: number;
  readonly auditedText?: string;
}

export interface BuildAgentExportOptions {
  /** Include audited text verified against the same final PDF bytes (default: false). */
  readonly includeText?: boolean;
  /** Optional index for neutral filename generation (`redacted-1.pdf`, `redacted-2.pdf`). */
  readonly documentIndex?: number;
}

/**
 * Builds an explicit allowlisted export for an external AI agent bound strictly to a
 * `verified` sealed artifact. Never carries original previews, source paths/filenames,
 * raw OCR, internal reports, or unverified fidelity previews.
 */
export function buildAgentExport(
  result: RedactResult,
  options: BuildAgentExportOptions = {},
): AgentHandoffArtifact {
  const sealed = sealRelease(result);
  if (sealed.verdict !== 'verified') {
    throw new TypeError(`Refusing agent export for non-verified verdict "${sealed.verdict}".`);
  }
  const idx = options.documentIndex;
  const filename =
    idx !== undefined && Number.isInteger(idx) && idx > 0
      ? `redacted-${idx}.pdf`
      : buildSafeOutputFilename(0);
  const pdfCopy = new Uint8Array(sealed.pdf.byteLength);
  pdfCopy.set(sealed.pdf);
  return Object.freeze({
    verdict: 'verified',
    filename,
    pdf: pdfCopy,
    pageCount: AuditedDocument.pagesOf(sealed.audited).length,
    ...(options.includeText === true ? { auditedText: sealed.auditedText } : {}),
  });
}
