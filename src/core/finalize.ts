import { computeAssurance } from './assurance.ts';
import type { BurnOutput } from './burn.ts';
import type { SurvivingPage } from './document.ts';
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

/** Internal release boundary. Never accept a caller-supplied assurance verdict. */
export function finalizeRedaction(
  burned: BurnOutput,
  evidence: Omit<RedactionReport, 'assurance'>,
  conditions: {
    readonly imageDecodeErrorPages: readonly number[];
    readonly hasXfa: boolean;
    readonly allowUnverified: boolean;
    readonly checkInk: boolean;
  },
): RedactResult {
  const { imageDecodeErrorPages, hasXfa, allowUnverified, checkInk } = conditions;
  const assurance = computeAssurance({ ...evidence, imageDecodeErrorPages, hasXfa });
  const report = { ...evidence, assurance };
  if (assurance.level === 'blocked' && !allowUnverified) {
    return { pdfBytes: new Uint8Array(0), redactedText: '', pageTexts: [], report, withheld: true };
  }

  return {
    pdfBytes: burned.pdfBytes,
    redactedText: burned.redactedText,
    pageTexts: burned.pageTexts,
    report,
    ...(assurance.level === 'verified' && !allowUnverified && checkInk
      ? { audited: new AuditedDocument(issuer, burned.survivingPages) }
      : {}),
  };
}
