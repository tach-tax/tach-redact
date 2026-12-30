import type { DisplayedAmountId } from './displayedAmount.ts';
import type { BBox, RedactionCategory } from './types.ts';

/**
 * Total positive disclosure-policy owner (REDACT-S1).
 * Collects ALL personal-data signals and ALL positive KeepProofs before deciding.
 * Word lists can NEVER construct a KeepProof or override NER/ID/address/burned-name signals.
 */

export type Signal =
  | { readonly kind: 'shape'; readonly category: RedactionCategory; readonly reason: string }
  | { readonly kind: 'label'; readonly role: 'id' | 'person' | 'address'; readonly reason: string }
  | { readonly kind: 'model'; readonly category: 'NAME' | 'STREET_ADDRESS'; readonly p: number }
  | { readonly kind: 'streetRun'; readonly reason: string }
  | { readonly kind: 'burnedNamePart'; readonly spanId: string };

export type KeepProof =
  | { readonly kind: 'templateText'; readonly form: string; readonly phrase: string; readonly at: BBox }
  | { readonly kind: 'issuerBlock'; readonly label: string }
  | { readonly kind: 'employerIdLabel'; readonly label: string }
  | { readonly kind: 'amount'; readonly amount: DisplayedAmountId };

export type TokenDecision =
  | { readonly kind: 'keep'; readonly proof: KeepProof }
  | {
      readonly kind: 'identifier';
      readonly category: RedactionCategory;
      readonly reason: string;
      readonly signals: readonly [Signal, ...Signal[]];
    }
  | { readonly kind: 'unresolved'; readonly signals: readonly Signal[]; readonly reason: string };

export const MODEL_SIGNAL_THRESHOLD = 0.6;

/**
 * Total disclosure decision function.
 * Evidence strictly outranks exemptions:
 *  - `burnedNamePart` is never overridden by word lists or amounts.
 *  - Explicit `id` label overrides EIN shape, decimal shape, and `amount` (kills F3).
 *  - `streetRun`, `address` label, `person` label, and `model` signals can ONLY be answered
 *    by an exact `issuerBlock` or reviewed `templateText` proof (kills F1, F2).
 *  - `EIN` shape can ONLY be kept when `!redactEin`, an `employerIdLabel` proof is present,
 *    and ZERO conflicting `id`/`person`/`address`/`model`/`streetRun` signals exist.
 */
export function decide(
  signals: readonly Signal[],
  proofs: readonly KeepProof[],
  options: { readonly redactEin: boolean } = { redactEin: false },
): TokenDecision {
  const nonEmptySignals = signals.length > 0 ? (signals as readonly [Signal, ...Signal[]]) : null;
  const issuerProof = proofs.find((p) => p.kind === 'issuerBlock');
  const templateProof = proofs.find((p) => p.kind === 'templateText');
  const employerIdProof = proofs.find((p) => p.kind === 'employerIdLabel');

  if (nonEmptySignals !== null) {
    // 1. Burned name part surviving in output -> always identifier.
    const burnedPart = nonEmptySignals.find((s) => s.kind === 'burnedNamePart');
    if (burnedPart !== undefined) {
      return { kind: 'identifier', category: 'NAME', reason: 'burned_name_part', signals: nonEmptySignals };
    }

    // 2. Explicit non-employer ID label -> always identifier (overrides EIN, decimal, year, form shapes!).
    const idLabel = nonEmptySignals.find((s) => s.kind === 'label' && s.role === 'id');
    if (idLabel !== undefined) {
      const shapeHit = nonEmptySignals.find((s) => s.kind === 'shape');
      const cat: RedactionCategory =
        shapeHit !== undefined && shapeHit.kind === 'shape' && (shapeHit.category === 'SSN' || shapeHit.category === 'ITIN')
          ? shapeHit.category
          : 'ACCOUNT_NUMBER';
      return { kind: 'identifier', category: cat, reason: idLabel.kind === 'label' ? idLabel.reason : 'id_label', signals: nonEmptySignals };
    }

    // 3. Hard identifier shapes ALWAYS win over person/address + issuerBlock:
    //    - Non-EIN shapes (SSN, ITIN, EMAIL, PHONE, DOB, ACCOUNT_NUMBER) -> ALWAYS identifier.
    //    - EIN shapes -> identifier whenever redactEin is true OR employerIdLabel proof is absent (Codex P1-7).
    const shapeSignals = nonEmptySignals.filter(
      (s): s is Extract<Signal, { readonly kind: 'shape' }> => s.kind === 'shape',
    );
    const nonEinShapes = shapeSignals.filter((s) => s.category !== 'EIN');
    if (nonEinShapes.length > 0) {
      const primary = nonEinShapes[0]!;
      return { kind: 'identifier', category: primary.category, reason: primary.reason, signals: nonEmptySignals };
    }
    const einShapes = shapeSignals.filter((s) => s.category === 'EIN');
    if (einShapes.length > 0 && (options.redactEin || employerIdProof === undefined)) {
      const primary = einShapes[0]!;
      return { kind: 'identifier', category: primary.category, reason: primary.reason, signals: nonEmptySignals };
    }

    // 4. Explicit person label or strong NER NAME signal -> only issuerBlock or exact templateText can answer.
    const personSignal = nonEmptySignals.find(
      (s) =>
        (s.kind === 'label' && s.role === 'person') ||
        (s.kind === 'model' && s.category === 'NAME' && s.p >= MODEL_SIGNAL_THRESHOLD),
    );
    if (personSignal !== undefined) {
      if (issuerProof !== undefined) return { kind: 'keep', proof: issuerProof };
      if (templateProof !== undefined) return { kind: 'keep', proof: templateProof };
      const reason = personSignal.kind === 'label' ? personSignal.reason : 'ner_person_signal';
      return { kind: 'identifier', category: 'NAME', reason, signals: nonEmptySignals };
    }

    // 5. Street run, address label, or NER STREET_ADDRESS signal -> only issuerBlock or exact templateText can answer.
    const addrSignal = nonEmptySignals.find(
      (s) =>
        s.kind === 'streetRun' ||
        (s.kind === 'label' && s.role === 'address') ||
        (s.kind === 'model' && s.category === 'STREET_ADDRESS' && s.p >= MODEL_SIGNAL_THRESHOLD),
    );
    if (addrSignal !== undefined) {
      if (issuerProof !== undefined) return { kind: 'keep', proof: issuerProof };
      if (templateProof !== undefined) return { kind: 'keep', proof: templateProof };
      const reason =
        addrSignal.kind === 'model'
          ? 'ner_address_signal'
          : addrSignal.kind === 'streetRun' || addrSignal.kind === 'label'
            ? addrSignal.reason
            : 'address_signal';
      return { kind: 'identifier', category: 'STREET_ADDRESS', reason, signals: nonEmptySignals };
    }

    // 6. Authorized EIN shape (!redactEin && employerIdProof present).
    if (einShapes.length > 0 && employerIdProof !== undefined) {
      return { kind: 'keep', proof: employerIdProof };
    }

    // Weak model signal below threshold with no proof -> unresolved.
    if (proofs.length > 0) return { kind: 'keep', proof: proofs[0]! };
    return { kind: 'unresolved', signals, reason: 'weak_unproven_signal' };
  }

  if (proofs.length > 0) {
    return { kind: 'keep', proof: proofs[0]! };
  }
  return { kind: 'unresolved', signals: [], reason: 'no_keep_proof' };
}
