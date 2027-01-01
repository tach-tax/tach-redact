import {
  EMPLOYER_STATE_ID_LINE_RE, FUZZY_STREET_WORDS, NAME_GENERATIONAL_SUFFIXES, isTaxFormBoilerplate, normalizeTextDashesAndMasks,
} from './captions.ts';
import { cloneAndFreezeAmountRead, extractPageAmountReads, reconcileDisplayedAmounts, type AmountRead, type OutputPageTransform } from './displayedAmount.ts';
import { bboxFromToken, bboxIntersects, bboxOverlapArea, columnCaptionAbove, groupTokensIntoLines } from './geometry.ts';
import type { OutputDocumentInspection } from './outputAudit.ts';
import { classifyPageTokens } from './tokenClass.ts';
import type {
  AuditVerdict, BBox, ClassifiedToken, LedgerSummary, PageData, PageToken,
  RedactionSpan, ReviewItem, RuleSegment, SelfAuditResult, TokenDisposition,
} from './types.ts';
export interface FrozenPreservationObligations {
  readonly classifiedByPage: ReadonlyMap<number, readonly ClassifiedToken[]>; readonly frozenValueKeys: ReadonlySet<string>;
  readonly ambiguousKeys: ReadonlySet<string>; readonly valueTokens: readonly PageToken[]; readonly amountReads: readonly AmountRead[];
}
export function tokenKey(page: number, tokenIndex: number): string {
  return `${page}:${tokenIndex}`;
}
function freezeReadonlySet(values: Iterable<string>): ReadonlySet<string> {
  const b = new Set(values);
  const facade: ReadonlySet<string> = Object.freeze({
    get size(): number { return b.size; },
    has: (v: string): boolean => b.has(v),
    forEach: (cb: (v: string, v2: string, s: ReadonlySet<string>) => void, a?: unknown): void => { b.forEach((v) => cb.call(a, v, v, facade)); },
    entries: (): IterableIterator<[string, string]> => b.entries(),
    keys: (): IterableIterator<string> => b.keys(),
    values: (): IterableIterator<string> => b.values(),
    [Symbol.iterator]: (): IterableIterator<string> => b[Symbol.iterator](),
  });
  return facade;
}
function freezeReadonlyMap<K, V>(entries: Iterable<readonly [K, V]>): ReadonlyMap<K, V> {
  const b = new Map<K, V>(entries);
  const facade: ReadonlyMap<K, V> = Object.freeze({
    get size(): number { return b.size; },
    get: (k: K): V | undefined => b.get(k),
    has: (k: K): boolean => b.has(k),
    forEach: (cb: (v: V, k: K, m: ReadonlyMap<K, V>) => void, a?: unknown): void => { b.forEach((v, k) => cb.call(a, v, k, facade)); },
    entries: (): IterableIterator<[K, V]> => b.entries(),
    keys: (): IterableIterator<K> => b.keys(),
    values: (): IterableIterator<V> => b.values(),
    [Symbol.iterator]: (): IterableIterator<[K, V]> => b[Symbol.iterator](),
  });
  return facade;
}
function freezeTokenSnapshot(tok: PageToken): PageToken {
  const characters = tok.characters !== undefined
    ? Object.freeze(tok.characters.map((ch) => Object.freeze({ ...ch, bbox: Object.freeze({ ...ch.bbox }) })))
    : undefined;
  const widgetRect = tok.widgetRect !== undefined ? Object.freeze({ ...tok.widgetRect }) : undefined;
  return Object.freeze({ ...tok, ...(characters !== undefined ? { characters } : {}), ...(widgetRect !== undefined ? { widgetRect } : {}) });
}
export function freezePreservationObligations(
  pages: readonly PageData[],
): FrozenPreservationObligations {
  const classifiedEntries: [number, readonly ClassifiedToken[]][] = [];
  const frozenValueKeysList: string[] = [];
  const ambiguousKeysList: string[] = [];
  const valueTokens: PageToken[] = [];
  const amountReads: AmountRead[] = [];
  for (const page of pages) {
    const classified = Object.freeze(classifyPageTokens(page).map((c) => Object.freeze({ ...c })));
    classifiedEntries.push([page.pageIndex, classified]);
    const byIdx = new Map<number, PageToken>();
    for (const tok of page.tokens) byIdx.set(tok.tokenIndex, tok);
    const identifierKeys = new Set<string>();
    for (const entry of classified) {
      if (entry.tokenClass === 'identifier') identifierKeys.add(tokenKey(entry.page, entry.tokenIndex));
    }
    const pageAmounts = page.amountReads ?? extractPageAmountReads(page);
    for (const ar of pageAmounts) {
      const glyphs = ar.kind === 'amount' ? ar.amount.glyphs : ar.glyphKeys;
      const isLabelledNonDollarId =
        glyphs.every((k) => identifierKeys.has(k)) &&
        !(ar.kind === 'amount' && ar.amount.text.includes('$'));
      if (isLabelledNonDollarId) continue;
      amountReads.push(cloneAndFreezeAmountRead(ar));
      for (const k of glyphs) frozenValueKeysList.push(k);
    }
    for (const entry of classified) {
      const key = tokenKey(entry.page, entry.tokenIndex);
      const tok = byIdx.get(entry.tokenIndex);
      if (entry.tokenClass === 'value') {
        frozenValueKeysList.push(key);
        if (tok !== undefined) valueTokens.push(freezeTokenSnapshot(tok));
      } else if (entry.tokenClass === 'ambiguous') {
        ambiguousKeysList.push(key);
      } else if (entry.tokenClass === 'identifier' && tok !== undefined) {
        for (const m of tok.str.matchAll(/\(?[-+]?\$(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,4})?\)?/g)) {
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
    amountReads: Object.freeze(amountReads),
  });
}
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
        if (span.tokenIndices.length === 0 && bboxIntersects(tb, span.bbox, 0) && bboxOverlapArea(tb, span.bbox) / area >= 0.25) {
          burned.add(key);
          break;
        }
      }
    }
  }
  return burned;
}

export function reconcileLedger(
  obligations: FrozenPreservationObligations,
  burnedKeys: ReadonlySet<string>,
  outPages?: readonly PageData[],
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
const HONORIFIC_SKIP = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'jr', 'sr', 'ii', 'iii', 'iv']);

function digitsOnly(s: string): string { return s.replace(/\D/g, ''); }
function escapeRegExp(s: string): string { return s.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'); }

function containsRedactedValue(haystackLower: string, rawLower: string): boolean {
  if (rawLower.length >= 4) return haystackLower.includes(rawLower);
  if (rawLower.length === 3) return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(rawLower)}(?:$|[^a-z0-9])`).test(haystackLower);
  return false;
}

function foldDiacritics(s: string): string {
  return s.replace(/[øØ]/g, 'o').replace(/[æÆ]/g, 'ae').replace(/[œŒ]/g, 'oe').replace(/[ßẞ]/g, 'ss').replace(/[ðÐđĐ]/g, 'd').replace(/[þÞ]/g, 'th').replace(/[łŁ]/g, 'l').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}
/** Splits a burned NAME span on whitespace, hyphens, and apostrophes into diacritic-folded parts >= 2 letters (kills F2/F7/Opus P0-5). */
export function splitBurnedNameParts(rawValue: string): readonly string[] {
  const norm = foldDiacritics(normalizeTextDashesAndMasks(rawValue.trim()));
  const out = new Set<string>();
  for (const chunk of norm.split(/\s+/)) {
    const cleaned = chunk.replace(/^[,;:()[\]"'‘’“”.]+|[,;:()[\]"'‘’“”.]+$/g, '').replace(/['’]s$/, '');
    if (cleaned.length < 2) continue;
    if (!HONORIFIC_SKIP.has(cleaned) && !NAME_GENERATIONAL_SUFFIXES.has(cleaned)) out.add(cleaned);
    for (const sub of cleaned.split(/[-'’]+/)) {
      const s = sub.replace(/^[^a-z\p{L}]+|[^a-z\p{L}]+$/gu, '');
      if (s.length >= 2 && !HONORIFIC_SKIP.has(s) && !NAME_GENERATIONAL_SUFFIXES.has(s)) out.add(s);
    }
  }
  return [...out];
}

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
    const tmp = prev; prev = cur; cur = tmp;
  }
  return prev[b.length]!;
}

/** Matches output tokens against redacted values AND every burned-name part split on space/hyphen/apostrophe (NO word-list skips!). */
export function findFuzzyPixelLeaks(
  outputTokensByPage: ReadonlyMap<number, readonly PageToken[]>,
  approvedSpans: readonly RedactionSpan[],
): { readonly findings: readonly RedactionSpan[]; readonly issues: readonly string[] } {
  const entries = approvedSpans
    .map((s) => {
      const raw = foldDiacritics(normalizeTextDashesAndMasks(s.value?.trim() ?? ''));
      const parts = raw
        .split(/\s+/)
        .map((p) => p.replace(/^[,;:()[\]"'‘’“”.]+|[,;:()[\]"'‘’“”.]+$/g, ''))
        .filter(Boolean)
        .flatMap((p) => (/['’]s$/.test(p) ? [p, p.replace(/['’]s$/, '')] : [p]));
      const nameParts = s.category === 'NAME' ? splitBurnedNameParts(s.value ?? '') : [];
      return { category: s.category, raw, parts, nameParts };
    })
    .filter((e) => e.raw.length >= (e.category === 'NAME' ? 2 : 3));
  if (entries.length === 0) return { findings: [], issues: [] };

  const findings: RedactionSpan[] = [];
  const issues: string[] = [];
  let counter = 0;
  for (const [pageIndex, tokens] of outputTokensByPage) {
    const seen = new Set<string>(), pLines = groupTokensIntoLines(tokens);
    const isStateId = (t: PageToken): boolean => { const li = pLines.findIndex((l) => l.tokens.some((lt) => lt.tokenIndex === t.tokenIndex)); return li >= 0 && (EMPLOYER_STATE_ID_LINE_RE.test(pLines[li]!.text) || EMPLOYER_STATE_ID_LINE_RE.test(columnCaptionAbove(pLines, li, t))); };
    for (const tok of tokens) {
      const rawCand = normalizeTextDashesAndMasks(tok.str.trim())
        .replace(/^[,;:()[\]"'‘’“”.]+|[,;:()[\]"'‘’“”.]+$/g, '')
        .replace(/['’]s$/i, '');
      const cand = foldDiacritics(rawCand);
      if (cand.length < 2 || CURRENCY_OR_NUMERIC_RE.test(cand) || BARE_ZIP_OR_SHORT_NUM_RE.test(cand)) continue;
      const startsCap = /^\p{Lu}/u.test(rawCand);
      const candSubParts = cand.split(/[-'’]+/).filter((p) => p.length >= 2);
      const candDigits = digitsOnly(cand);
      const boilerplate = isTaxFormBoilerplate(cand);
      let matched = false;
      for (const { category, raw: rv, parts, nameParts } of entries) {
        if (category === 'EIN' && !/^\d{2}-\d{7}$/.test(cand) && candDigits !== digitsOnly(rv) && isStateId(tok)) continue;
        // REDACT-S1: No word list may EVER exempt a capitalized burned-name part (kills "Dear May", "Dear Page", "Dear Bo", "Attn: Garcia", "Dear Ms. Kim", "Attn: Connor"!).
        if (nameParts.length > 0 && (startsCap || (cand.length >= 3 && !boilerplate)) && (nameParts.includes(cand) || candSubParts.some((sp) => nameParts.includes(sp) && (startsCap || (sp.length >= 3 && !isTaxFormBoilerplate(sp)))))) {
          matched = true;
          break;
        }
        if (cand.length >= 5 && rv.length >= 5) {
          const rvDigits = digitsOnly(rv);
          if (rvDigits.length >= 7 && candDigits.length >= 7 && boundedLevenshtein(candDigits, rvDigits, 1) <= 1) { matched = true; break; }
          if (boundedLevenshtein(cand, rv, 1) <= 1) { matched = true; break; }
        }
        if (boilerplate) continue;
        for (const part of parts) {
          if (part.length >= 5 && cand.length >= 5 && !CURRENCY_OR_NUMERIC_RE.test(part) && !FUZZY_STREET_WORDS.has(part)) {
            if (boundedLevenshtein(cand, part, 1) <= 1) { matched = true; break; }
          } else if (category === 'NAME' && part.length >= 2 && cand === part && !HONORIFIC_SKIP.has(part)) {
            matched = true; break;
          }
        }
        if (matched) break;
      }
      if (!matched) continue;
      const key = `${Math.round(tok.x / 4)}:${Math.round(tok.y / 4)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({ id: `outfuzzy_p${pageIndex}_${counter++}`, page: pageIndex, category: 'NAME', bbox: bboxFromToken(tok), confidence: 0.9, source: 'output_closure', tokenIndices: [], value: tok.str });
      issues.push(`Reconciliation detected output match to a redacted value or burned name part on page ${pageIndex + 1}.`);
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
  readonly inputAmountReads?: readonly AmountRead[];
  readonly burnedTokenKeys?: ReadonlySet<string>;
  readonly pageTransforms?: ReadonlyMap<number, OutputPageTransform>;
  readonly emittedTokenBoxes?: ReadonlyMap<string, BBox>;
  readonly pageRuleSegmentsByPage?: ReadonlyMap<number, readonly RuleSegment[]>;
  readonly ocrPages?: ReadonlySet<number>;
}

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
  const fullOutLower = foldDiacritics(inspection.fullOutText);
  const fullOutDigits = digitsOnly(inspection.fullOutText);
  const txtLower = foldDiacritics(opts.redactedText ?? '');
  const txtDigits = digitsOnly(txtLower);
  const decodedStreamLower = inspection.decodedStreamText.toLowerCase();
  const issues: string[] = [...inspection.issues, ...(opts.pixelIssues ?? [])];
  let leakedValueCount = 0;
  let leakedBytesCount = 0;
  const checkedValues = new Set<string>();
  const burnedNameParts = new Set<string>();
  for (const span of approvedSpans) {
    const raw = span.value?.trim();
    if (raw === undefined || raw.length < (span.category === 'NAME' ? 2 : 3)) continue;
    if (span.category === 'NAME') {
      for (const np of splitBurnedNameParts(raw)) burnedNameParts.add(np);
    }
    if (raw.length < 3) continue;
    if (span.category === 'STREET_ADDRESS' && BARE_ZIP_OR_SHORT_NUM_RE.test(raw)) continue;
    const rawLower = foldDiacritics(raw);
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

  // Text-layer burned-name-part check (routes capitalized split parts to privacyUncertain review / withheld!).
  let burnedNamePartAmbiguous = 0;
  if (burnedNameParts.size > 0) {
    for (const page of inspection.outPages) {
      for (const tok of page.tokens) {
        const rawCand = normalizeTextDashesAndMasks(tok.str.trim())
          .replace(/^[,;:()[\]"'‘’“”.]+|[,;:()[\]"'‘’“”.]+$/g, '')
          .replace(/['’]s$/i, '');
        const startsCap = /^\p{Lu}/u.test(rawCand);
        const candLower = foldDiacritics(rawCand);
        if (!startsCap && (candLower.length < 3 || isTaxFormBoilerplate(candLower))) continue;
        const subs = candLower.split(/[-'’]+/).filter((p) => p.length >= 2);
        if (burnedNameParts.has(candLower) || subs.some((sp) => burnedNameParts.has(sp) && (startsCap || (sp.length >= 3 && !isTaxFormBoilerplate(sp))))) {
          burnedNamePartAmbiguous += 1;
          issues.push(`Burned NAME part remained capitalized in rebuilt output text on page ${page.pageIndex + 1}.`);
        }
      }
    }
  }
  const ambiguousOutputTokenCount =
    Math.max(opts.ambiguousOutputTokenCount ?? 0, inspection.textAmbiguousCount) + burnedNamePartAmbiguous;
  if (!visualBarsVerified) issues.push('One or more burned redaction bars failed canvas pixel opacity verification.');
  if (!barStraddleClean) issues.push('One or more glyph ink components straddled the edge of a burned redaction bar.');
  if (unscannedPageCount > 0) issues.push(`${unscannedPageCount} page(s) requiring OCR were not scanned; manual review required.`);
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
  let protectedTokensPreserved = 0, occluded = 0;
  for (const tok of frozenValueTokens) {
    if (occludedKeys.has(tokenKey(tok.page, tok.tokenIndex))) { occluded += 1; continue; }
    const key = `${tok.page}\0${tok.str.trim()}`;
    const count = outTokenCounts.get(key) ?? 0;
    if (count > 0) { protectedTokensPreserved += 1; outTokenCounts.set(key, count - 1); }
  }
  let protectedTokensExpected = frozenValueTokens.length;
  const visuallyOccluded = Math.max(occluded, opts.visuallyOccludedProtectedCount ?? 0);
  if (visuallyOccluded > 0) {
    protectedTokensPreserved = Math.max(0, protectedTokensPreserved - (visuallyOccluded - occluded));
    issues.push(`${visuallyOccluded} frozen tax value token(s) were visually occluded by a burned redaction bar.`);
  }
  let unresolvedSignCount = 0, amountSignMismatches = 0, amountMissingCount = 0;
  if (opts.inputAmountReads !== undefined && opts.inputAmountReads.length > 0) {
    const ocrPageSet = new Set<number>(opts.ocrPages ?? []);
    for (const r of opts.inputAmountReads) if (r.kind === 'amount' && r.amount.source === 'ocr') ocrPageSet.add(r.amount.page);
    const outAmountReads = inspection.outPages.flatMap((p) => {
      const rules = opts.pageRuleSegmentsByPage?.get(p.pageIndex);
      return extractPageAmountReads({ ...p, ...(ocrPageSet.has(p.pageIndex) ? { ocrUsed: true } : {}), ...(rules ? { ruleSegments: rules } : {}) }, undefined, { includeInvisibleText: true });
    });
    const recon = reconcileDisplayedAmounts(
      opts.inputAmountReads,
      outAmountReads,
      opts.burnedTokenKeys ?? new Set<string>(),
      occludedKeys,
      opts.pageTransforms !== undefined || opts.emittedTokenBoxes !== undefined ? { ...(opts.pageTransforms !== undefined ? { pageTransforms: opts.pageTransforms } : {}), ...(opts.emittedTokenBoxes !== undefined ? { emittedTokenBoxes: opts.emittedTokenBoxes } : {}) } : undefined,
    );
    unresolvedSignCount = recon.unresolvedSigns.length;
    amountSignMismatches = recon.mismatches.filter((m) => m.reason === 'sign_mismatch').length;
    amountMissingCount = recon.mismatches.length + recon.removedUnresolved.length;
    if (unresolvedSignCount > 0) issues.push(`${unresolvedSignCount} monetary amount(s) had unresolved sign polarity.`);
    if (amountSignMismatches > 0) issues.push(`${amountSignMismatches} monetary amount(s) flipped sign polarity in the rebuilt output.`);
    if (recon.expected > protectedTokensExpected) { protectedTokensExpected = recon.expected; protectedTokensPreserved = Math.max(protectedTokensPreserved, recon.preserved); }
    if (amountMissingCount > 0) protectedTokensPreserved = Math.min(protectedTokensPreserved, Math.max(0, protectedTokensExpected - amountMissingCount));
  }
  if (protectedTokensPreserved < protectedTokensExpected) issues.push(`${protectedTokensExpected - protectedTokensPreserved} frozen tax value token(s) were not preserved in the rebuilt output.`);
  const checksClean =
    leakedValueCount === 0 && leakedBytesCount === 0 && inspection.residualPatternCount === 0 &&
    residualPixelFindings === 0 && ambiguousOcrPages.length === 0 && inspection.structuralClean &&
    inspection.metadataClean && visualBarsVerified && barStraddleClean && unscannedPageCount === 0;
  const hasUnresolvedReviewCondition =
    !pixelVerificationRun || unverifiedPixelPages.length > 0 || ambiguousOutputTokenCount > 0 ||
    outputNerFindings > 0 || unresolvedSignCount > 0 || amountSignMismatches > 0 || amountMissingCount > 0 ||
    protectedTokensPreserved < protectedTokensExpected;
  const verdict: AuditVerdict = !checksClean ? 'fail' : hasUnresolvedReviewCondition ? 'unverified' : 'pass';

  return {
    passed: verdict === 'pass', verdict, leakedValueCount, leakedBytesCount,
    residualPatternCount: inspection.residualPatternCount, residualSuspiciousCount: ambiguousOutputTokenCount,
    residualPixelFindings, ambiguousOutputTokenCount, outputNerFindings,
    ...(unverifiedPixelPages.length > 0 ? { unverifiedPixelPages } : {}),
    ...(ambiguousOcrPages.length > 0 ? { ambiguousOcrPages } : {}),
    ...(opts.inspectedPixelPages !== undefined ? { inspectedPixelPages: opts.inspectedPixelPages } : {}),
    pixelVerificationRun, pixelReburnCount, barStraddleClean,
    metadataClean: inspection.metadataClean, structuralClean: inspection.structuralClean,
    protectedTokensInput: frozenValueTokens.length, protectedTokensPreserved, protectedTokensExpected,
    ...(unresolvedSignCount > 0 ? { unresolvedSignCount } : {}),
    ...(amountSignMismatches > 0 ? { amountSignMismatches } : {}),
    visualBarsVerified, issues,
  };
}
