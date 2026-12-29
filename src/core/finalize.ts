import { computeAssurance } from './assurance.ts';
import type { BurnOutput } from './burn.ts';
import type { SurvivingPage } from './document.ts';
import { formatAuditedText } from './layout.ts';
import type { RedactionReport, RedactResult } from './types.ts';

// Keep the issuer private even at runtime, including via an instance's .constructor.
const issuer = Symbol();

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

/**
 * Single sealed release boundary producing the 3-way discriminated union:
 *  - `verified` (`pdf`, `auditedText`, `audited`)
 *  - `review` (`privacyUncertain: true` -> withhold shareable PDF/text; `privacyUncertain: false` -> local preview only)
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

  // Ink checking is mandatory for `verified`; without it, privacy cannot be verified.
  const effectiveAssurance =
    assurance.level === 'verified' && !checkInk
      ? {
          level: 'review' as const,
          privacyUncertain: true,
          reasons: [
            {
              code: 'UNREAD_REGIONS' as const,
              severity: 'review' as const,
              privacyUncertain: true,
              message: 'Visibility ink check was disabled; document requires manual review.',
            },
          ],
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

  if (effectiveAssurance.level === 'review') {
    if (effectiveAssurance.privacyUncertain !== false) {
      return {
        verdict: 'review',
        privacyUncertain: true,
        reasons: effectiveAssurance.reasons,
        pdfBytes: new Uint8Array(0),
        redactedText: '',
        pageTexts: [],
        report,
        withheld: true,
      };
    }
    return {
      verdict: 'review',
      privacyUncertain: false,
      reasons: effectiveAssurance.reasons,
      previewPdf: burned.pdfBytes,
      pdfBytes: burned.pdfBytes,
      redactedText: burned.redactedText,
      pageTexts: burned.pageTexts,
      report,
      withheld: false,
    };
  }

  const audited = new AuditedDocument(issuer, burned.survivingPages);
  const auditedText = formatAuditedText(audited);
  return {
    verdict: 'verified',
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
