import { normalizeTextDashesAndMasks } from './captions.ts';
import { bboxFromToken, bboxIntersects, bboxOverlapArea } from './geometry.ts';
import type { OutputDocumentInspection } from './outputAudit.ts';
import { classifyPageTokens } from './tokenClass.ts';
import type {
  AuditVerdict,
  ClassifiedToken,
  LedgerSummary,
  PageData,
  PageToken,
  RedactionSpan,
  ReviewItem,
  SelfAuditResult,
  TokenDisposition,
} from './types.ts';

/**
 * Immutable token ledger & reconciliation layer:
 *  - Deep-freezes `value` preservation obligations BEFORE any detector or burner runs.
 *  - Tracks Token x Class x Disposition (`kept` | `burned`) with strict conservation and real survival evidence.
 *  - Reconciles output witness facts (from `outputWitness.ts` / `outputAudit.ts`) against frozen obligations
 *    and detector spans WITHOUT leaking detector/input data into the output witness.
 */

export interface FrozenPreservationObligations {
  readonly classifiedByPage: ReadonlyMap<number, readonly ClassifiedToken[]>;
  readonly frozenValueKeys: ReadonlySet<string>;
  readonly ambiguousKeys: ReadonlySet<string>;
  readonly valueTokens: readonly PageToken[];
}

export function tokenKey(page: number, tokenIndex: number): string {
  return `${page}:${tokenIndex}`;
}

function freezeReadonlySet(values: Iterable<string>): ReadonlySet<string> {
  const b = new Set(values);
  return Object.freeze({
    get size(): number { return b.size; },
    has: (v: string): boolean => b.has(v),
    forEach: (cb: (v: string, v2: string, s: ReadonlySet<string>) => void, a?: unknown): void => { b.forEach((v) => cb.call(a, v, v, b)); },
    entries: (): IterableIterator<[string, string]> => b.entries(),
    keys: (): IterableIterator<string> => b.keys(),
    values: (): IterableIterator<string> => b.values(),
    [Symbol.iterator]: (): IterableIterator<string> => b[Symbol.iterator](),
  });
}

function freezeReadonlyMap<K, V>(entries: Iterable<readonly [K, V]>): ReadonlyMap<K, V> {
  const b = new Map<K, V>(entries);
  return Object.freeze({
    get size(): number { return b.size; },
    get: (k: K): V | undefined => b.get(k),
    has: (k: K): boolean => b.has(k),
    forEach: (cb: (v: V, k: K, m: ReadonlyMap<K, V>) => void, a?: unknown): void => { b.forEach((v, k) => cb.call(a, v, k, b)); },
    entries: (): IterableIterator<[K, V]> => b.entries(),
    keys: (): IterableIterator<K> => b.keys(),
    values: (): IterableIterator<V> => b.values(),
    [Symbol.iterator]: (): IterableIterator<[K, V]> => b[Symbol.iterator](),
  });
}

function freezeTokenSnapshot(tok: PageToken): PageToken {
  const snap: PageToken = { ...tok };
  return Object.freeze(snap);
}

/**
 * Classifies every visible in-bounds page token via the geometry-free same-row classifier and
 * deep-freezes all `value` preservation obligations immutably BEFORE detection or masking begins.
 */
export function freezePreservationObligations(
  pages: readonly PageData[],
  options: { readonly redactEin: boolean },
): FrozenPreservationObligations {
  const classifiedEntries: [number, readonly ClassifiedToken[]][] = [];
  const frozenValueKeysList: string[] = [];
  const ambiguousKeysList: string[] = [];
  const valueTokens: PageToken[] = [];

  for (const page of pages) {
    const classified = Object.freeze(
      classifyPageTokens(page, options).map((c) => Object.freeze({ ...c })),
    );
    classifiedEntries.push([page.pageIndex, classified]);
    const byIdx = new Map<number, PageToken>();
    for (const tok of page.tokens) byIdx.set(tok.tokenIndex, tok);

    for (const entry of classified) {
      const key = tokenKey(entry.page, entry.tokenIndex);
      const tok = byIdx.get(entry.tokenIndex);
      if (entry.tokenClass === 'value') {
        frozenValueKeysList.push(key);
        if (tok !== undefined) valueTokens.push(freezeTokenSnapshot(tok));
      } else if (entry.tokenClass === 'ambiguous') {
        ambiguousKeysList.push(key);
      } else if (entry.tokenClass === 'identifier' && tok !== undefined) {
        // Glued tokens like "000-00-1234$85,000" carry an embedded dollar value that MUST survive partial-token burn.
        for (const m of tok.str.matchAll(/\(?[-+]?\$\d{1,3}(?:,\d{3})*(?:\.\d{2,4})?\)?/g)) {
          valueTokens.push(freezeTokenSnapshot({ ...tok, str: m[0] }));
        }
      }
    }
  }

  return Object.freeze({
    classifiedByPage: freezeReadonlyMap(classifiedEntries),
    frozenValueKeys: freezeReadonlySet(frozenValueKeysList),
    ambiguousKeys: freezeReadonlySet(ambiguousKeysList),
    valueTokens: Object.freeze(valueTokens),
  });
}

/** Computes which visible tokens were burned by final redaction spans or visually occluded. */
export function collectBurnedTokenKeys(
  pages: readonly PageData[],
  finalSpans: readonly RedactionSpan[],
  visuallyOccludedTokens?: ReadonlySet<PageToken>,
): ReadonlySet<string> {
  const burned = new Set<string>();
  const spansByPage = new Map<number, RedactionSpan[]>();
  for (const s of finalSpans) {
    const list = spansByPage.get(s.page);
    if (list !== undefined) list.push(s);
    else spansByPage.set(s.page, [s]);
    for (const idx of s.tokenIndices) burned.add(tokenKey(s.page, idx));
  }
  if (visuallyOccludedTokens !== undefined) {
    for (const tok of visuallyOccludedTokens) burned.add(tokenKey(tok.page, tok.tokenIndex));
  }
  for (const page of pages) {
    const pageSpans = spansByPage.get(page.pageIndex);
    if (pageSpans === undefined || pageSpans.length === 0) continue;
    for (const tok of page.tokens) {
      const key = tokenKey(page.pageIndex, tok.tokenIndex);
      if (burned.has(key)) continue;
      const tb = bboxFromToken(tok);
      const area = Math.max(1, tb.w * tb.h);
      for (const span of pageSpans) {
        if (span.tokenIndices.length === 0 && bboxIntersects(tb, span.bbox, 0)) {
          if (bboxOverlapArea(tb, span.bbox) / area >= 0.25) {
            burned.add(key);
            break;
          }
        }
      }
    }
  }
  return burned;
}

/**
 * Reconciles every visible classified token against final disposition (`kept` | `burned`).
 * When `outPages` is provided, every frozen `value` token MUST also have positive survival
 * evidence in the final output PDF text layer to count as `valueKept`; missing values count
 * as `valueBurned` (lost) and emit a `ReviewItem`!
 */
export function reconcileLedger(
  obligations: FrozenPreservationObligations,
  burnedKeys: ReadonlySet<string>,
  outPages?: readonly PageData[],
  droppedHiddenKeys?: ReadonlySet<string>,
): LedgerSummary {
  const outTokenCounts = new Map<string, number>();
  if (outPages !== undefined) {
    for (const page of outPages) {
      for (const tok of page.tokens) {
        const key = `${page.pageIndex}\0${tok.str.trim()}`;
        outTokenCounts.set(key, (outTokenCounts.get(key) ?? 0) + 1);
      }
    }
  }

  let totalVisibleTokens = 0, valueCount = 0, valueKept = 0, valueBurned = 0;
  let identifierCount = 0, identifierBurned = 0, identifierKept = 0;
  let structuralCount = 0, ambiguousCount = 0, ambiguousKept = 0, ambiguousBurned = 0;
  const reviewItems: ReviewItem[] = [];

  for (const entries of obligations.classifiedByPage.values()) {
    for (const entry of entries) {
      const key = tokenKey(entry.page, entry.tokenIndex);
      const isHiddenZeroInk = droppedHiddenKeys?.has(key) === true;
      // Zero-ink hidden non-value tokens (e.g. white-on-white secret text stripped by burn) are never visible on the page.
      // Frozen `value` tokens are NEVER excused if dropped (catches faint visible amounts like gray 0.94!).
      if (isHiddenZeroInk && entry.tokenClass !== 'value') continue;

      totalVisibleTokens += 1;
      const wasBurned = burnedKeys.has(key);
      if (entry.tokenClass === 'value') {
        valueCount += 1;
        let survived = !wasBurned;
        if (survived && outPages !== undefined) {
          const outKey = `${entry.page}\0${entry.text.trim()}`;
          const rem = outTokenCounts.get(outKey) ?? 0;
          if (rem > 0) outTokenCounts.set(outKey, rem - 1);
          else survived = false;
        }
        const disposition: TokenDisposition = survived ? 'kept' : 'burned';
        if (survived) valueKept += 1;
        else {
          valueBurned += 1;
          reviewItems.push({ page: entry.page, tokenIndex: entry.tokenIndex, tokenClass: 'value', disposition, reason: wasBurned ? entry.reason : `${entry.reason}_missing_from_output` });
        }
      } else if (entry.tokenClass === 'identifier') {
        identifierCount += 1;
        const disposition: TokenDisposition = wasBurned ? 'burned' : 'kept';
        if (wasBurned) identifierBurned += 1;
        else { identifierKept += 1; reviewItems.push({ page: entry.page, tokenIndex: entry.tokenIndex, tokenClass: 'identifier', disposition, reason: entry.reason }); }
      } else if (entry.tokenClass === 'structural') {
        structuralCount += 1;
      } else {
        ambiguousCount += 1;
        const disposition: TokenDisposition = wasBurned ? 'burned' : 'kept';
        if (wasBurned) ambiguousBurned += 1; else ambiguousKept += 1;
        reviewItems.push({ page: entry.page, tokenIndex: entry.tokenIndex, tokenClass: 'ambiguous', disposition, reason: entry.reason });
      }
    }
  }

  const accounted = valueKept + valueBurned + identifierBurned + identifierKept + structuralCount + ambiguousKept + ambiguousBurned;
  if (accounted !== totalVisibleTokens || valueKept + valueBurned !== valueCount ||
      identifierBurned + identifierKept !== identifierCount || ambiguousKept + ambiguousBurned !== ambiguousCount) {
    throw new Error('Internal ledger conservation invariant violated.');
  }
  return { totalVisibleTokens, valueCount, valueKept, valueBurned, identifierCount, identifierBurned, identifierKept, structuralCount, ambiguousCount, ambiguousKept, ambiguousBurned, reviewItems };
}

const BARE_ZIP_OR_SHORT_NUM_RE = /^\d{4,5}(?:-\d{4})?$/;
const CURRENCY_OR_NUMERIC_RE = /^\(?[-+]?\$?\d{1,3}(?:,\d{3})*(?:\.\d+)?%?\)?$/;

function digitsOnly(s: string): string {
  return s.replace(/\D/g, '');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
}

function containsRedactedValue(haystackLower: string, rawLower: string): boolean {
  if (rawLower.length >= 4) return haystackLower.includes(rawLower);
  if (rawLower.length === 3) {
    return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(rawLower)}(?:$|[^a-z0-9])`).test(haystackLower);
  }
  return false;
}

/** Bounded Levenshtein edit distance (returns maxDist + 1 if distance exceeds maxDist). */
export function boundedLevenshtein(a: string, b: string, maxDist: number): number {
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  let prev = new Array<number>(b.length + 1);
  let cur = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    cur[0] = i;
    let rowMin = cur[0];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[b.length]!;
}

/** Matches an output OCR token against detector-redacted values within edit distance <= 1 (reconciliation layer). */
export function findFuzzyPixelLeaks(
  outputTokensByPage: ReadonlyMap<number, readonly PageToken[]>,
  approvedSpans: readonly RedactionSpan[],
): { readonly findings: readonly RedactionSpan[]; readonly issues: readonly string[] } {
  const redactedValues = approvedSpans.map((s) => s.value?.trim() ?? '').filter((v) => v.length >= 5);
  if (redactedValues.length === 0) return { findings: [], issues: [] };

  const findings: RedactionSpan[] = [];
  const issues: string[] = [];
  let counter = 0;

  for (const [pageIndex, tokens] of outputTokensByPage) {
    const seen = new Set<string>();
    for (const tok of tokens) {
      const cand = normalizeTextDashesAndMasks(tok.str.trim()).toLowerCase();
      if (cand.length < 5 || CURRENCY_OR_NUMERIC_RE.test(cand) || BARE_ZIP_OR_SHORT_NUM_RE.test(cand)) continue;
      const candDigits = digitsOnly(cand);
      let matched = false;
      for (const raw of redactedValues) {
        const rv = normalizeTextDashesAndMasks(raw).toLowerCase();
        if (rv.length < 5) continue;
        const rvDigits = digitsOnly(rv);
        if (rvDigits.length >= 7 && candDigits.length >= 7 && boundedLevenshtein(candDigits, rvDigits, 1) <= 1) {
          matched = true;
          break;
        }
        if (rv.length >= 6 && boundedLevenshtein(cand, rv, 1) <= 1) {
          matched = true;
          break;
        }
        if (rv.includes(' ')) {
          for (const part of rv.split(/\s+/)) {
            if (part.length >= 6 && !/^\d+$/.test(part) && boundedLevenshtein(cand, part, 1) <= 1) {
              matched = true;
              break;
            }
          }
          if (matched) break;
        }
      }
      if (!matched) continue;
      const key = `${Math.round(tok.x / 4)}:${Math.round(tok.y / 4)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        id: `outfuzzy_p${pageIndex}_${counter++}`,
        page: pageIndex,
        category: 'SSN',
        bbox: bboxFromToken(tok),
        confidence: 0.9,
        source: 'output_closure',
        tokenIndices: [],
        value: tok.str,
      });
      issues.push(`Reconciliation detected fuzzy output match to a redacted value on page ${pageIndex + 1}.`);
    }
  }
  return { findings, issues };
}

export interface ReconcileAuditOptions {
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
  readonly visuallyOccludedProtectedCount?: number;
  readonly visuallyOccludedProtectedTokens?: ReadonlySet<PageToken>;
}

/**
 * Reconciles pure output-derived witness inspection against detector spans and IMMUTABLE
 * frozen preservation obligations (`obligations.valueTokens`).
 */
export function reconcileOutputAudit(
  inspection: OutputDocumentInspection,
  approvedSpans: readonly RedactionSpan[],
  frozenValueTokens: readonly PageToken[],
  opts: ReconcileAuditOptions = {},
): SelfAuditResult {
  const visualBarsVerified = opts.visualBarsVerified ?? false;
  const barStraddleClean = opts.barStraddleClean ?? false;
  const unscannedPageCount = opts.unscannedPageCount ?? 0;
  const residualPixelFindings = opts.residualPixelFindings ?? 0;
  const outputNerFindings = opts.outputNerFindings ?? 0;
  const pixelVerificationRun = opts.pixelVerificationRun ?? false;
  const pixelReburnCount = opts.pixelReburnCount ?? 0;
  const unverifiedPixelPages = opts.unverifiedPixelPages ?? [];
  const ambiguousOcrPages = opts.ambiguousOcrPages ?? [];

  const fullOutLower = inspection.fullOutText.toLowerCase();
  const fullOutDigits = digitsOnly(inspection.fullOutText);
  const txtLower = opts.redactedText?.toLowerCase() ?? '';
  const txtDigits = digitsOnly(txtLower);
  const decodedStreamLower = inspection.decodedStreamText.toLowerCase();

  const issues: string[] = [...inspection.issues, ...(opts.pixelIssues ?? [])];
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

  const ambiguousOutputTokenCount = Math.max(opts.ambiguousOutputTokenCount ?? 0, inspection.textAmbiguousCount);
  if (!visualBarsVerified) issues.push('One or more burned redaction bars failed canvas pixel opacity verification.');
  if (!barStraddleClean) issues.push('One or more glyph ink components straddled the edge of a burned redaction bar.');
  if (unscannedPageCount > 0) issues.push(`${unscannedPageCount} page(s) requiring OCR were not scanned; manual review required.`);

  // Reconcile strictly against IMMUTABLE frozen value obligations (NEVER burner-filtered subsets!).
  const outTokenCounts = new Map<string, number>();
  for (const page of inspection.outPages) {
    for (const tok of page.tokens) {
      const key = `${page.pageIndex}\0${tok.str.trim()}`;
      outTokenCounts.set(key, (outTokenCounts.get(key) ?? 0) + 1);
    }
  }
  const occludedKeys = new Set<string>();
  if (opts.visuallyOccludedProtectedTokens !== undefined) {
    for (const t of opts.visuallyOccludedProtectedTokens) occludedKeys.add(tokenKey(t.page, t.tokenIndex));
  }
  let protectedTokensPreserved = 0;
  let occluded = 0;
  for (const tok of frozenValueTokens) {
    if (occludedKeys.has(tokenKey(tok.page, tok.tokenIndex))) {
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
  const protectedTokensExpected = frozenValueTokens.length;
  const visuallyOccluded = Math.max(occluded, opts.visuallyOccludedProtectedCount ?? 0);
  if (visuallyOccluded > 0) {
    protectedTokensPreserved = Math.max(0, protectedTokensPreserved - (visuallyOccluded - occluded));
    issues.push(`${visuallyOccluded} frozen tax value token(s) were visually occluded by a burned redaction bar.`);
  }
  if (protectedTokensPreserved < protectedTokensExpected) {
    issues.push(`${protectedTokensExpected - protectedTokensPreserved} frozen tax value token(s) were not preserved in the rebuilt output.`);
  }

  const checksClean =
    leakedValueCount === 0 &&
    leakedBytesCount === 0 &&
    inspection.residualPatternCount === 0 &&
    residualPixelFindings === 0 &&
    ambiguousOcrPages.length === 0 &&
    inspection.structuralClean &&
    inspection.metadataClean &&
    visualBarsVerified &&
    barStraddleClean &&
    unscannedPageCount === 0;

  const hasUnresolvedReviewCondition =
    !pixelVerificationRun ||
    unverifiedPixelPages.length > 0 ||
    ambiguousOutputTokenCount > 0 ||
    outputNerFindings > 0 ||
    protectedTokensPreserved < protectedTokensExpected;

  const verdict: AuditVerdict = !checksClean ? 'fail' : hasUnresolvedReviewCondition ? 'unverified' : 'pass';

  return {
    passed: verdict === 'pass',
    verdict,
    leakedValueCount,
    leakedBytesCount,
    residualPatternCount: inspection.residualPatternCount,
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
    metadataClean: inspection.metadataClean,
    structuralClean: inspection.structuralClean,
    protectedTokensInput: frozenValueTokens.length,
    protectedTokensPreserved,
    protectedTokensExpected,
    visualBarsVerified,
    issues,
  };
}
