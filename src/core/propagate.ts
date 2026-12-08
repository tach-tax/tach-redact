import { bboxFromToken, bboxUnion, groupTokensIntoLines } from './geometry.ts';
import { isPlausibleAccountValue } from './patterns.ts';
import { isFinancialInstitutionText, isTaxFormBoilerplate, normalizePhrase } from './protect.ts';
import { isCorporateEntityText, looksLikePersonName } from './spatial.ts';
import type { PageData, PageToken, RedactionCategory, RedactionSpan } from './types.ts';

function normWord(w: string): string {
  return w.toLowerCase().replace(/^[^a-z0-9*•&]+|[^a-z0-9*•&]+$/g, '');
}

interface PropagationTarget {
  readonly category: RedactionCategory;
  readonly words: readonly string[];
  readonly rawValue: string;
}

function collectPropagationTargets(seedSpans: readonly RedactionSpan[]): PropagationTarget[] {
  const targets: PropagationTarget[] = [];
  const seen = new Set<string>();

  const addTarget = (category: RedactionCategory, words: readonly string[], rawValue: string): void => {
    const key = `${category}::${words.join(' ')}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ category, words, rawValue });
  };

  for (const span of seedSpans) {
    if (span.value === undefined) continue;
    const rawWords = span.value.split(/\s+/).map(normWord).filter((w) => w.length > 0);
    if (rawWords.length === 0) continue;

    if (span.category === 'SSN' || span.category === 'ITIN' || span.category === 'EMAIL' || span.category === 'PHONE') {
      addTarget(span.category, rawWords, span.value);
      continue;
    }

    if (span.category === 'ACCOUNT_NUMBER') {
      const compact = rawWords.join('');
      const digits = (compact.match(/\d/g) ?? []).length;
      if (compact.length >= 5 && digits >= 3) {
        addTarget(span.category, rawWords, span.value);
      }
      continue;
    }

    if (span.category === 'NAME') {
      if (rawWords.length >= 2 && !isFinancialInstitutionText(span.value) && !isCorporateEntityText(span.value) && !isTaxFormBoilerplate(span.value)) {
        addTarget('NAME', rawWords, span.value);
        const alphaOnly = rawWords.filter((w) => /^[a-z]{2,}$/.test(w) && w !== 'and');
        const first = alphaOnly[0];
        const last = alphaOnly[alphaOnly.length - 1];
        if (first !== undefined && last !== undefined && first !== last) {
          addTarget('NAME', [last, first], span.value);
          if (alphaOnly.length === 3) addTarget('NAME', [first, last], span.value);
        }
      }
      continue;
    }

    if (span.category === 'STREET_ADDRESS') {
      if (rawWords.length >= 2 && !isFinancialInstitutionText(span.value)) {
        addTarget('STREET_ADDRESS', rawWords, span.value);
      }
    }
  }

  return targets;
}

/** Document-wide propagation across all pages (adjacent multi-token matches for names/addresses). */
export function propagateDocumentWide(
  pages: readonly PageData[],
  seedSpans: readonly RedactionSpan[],
): RedactionSpan[] {
  const targets = collectPropagationTargets(seedSpans);
  if (targets.length === 0) return [];

  const existingKeys = new Set<string>();
  for (const s of seedSpans) {
    existingKeys.add(`${s.page}:${s.tokenIndices.join(',')}`);
  }

  const out: RedactionSpan[] = [];
  let counter = 0;

  for (const page of pages) {
    const lines = groupTokensIntoLines(page.tokens);
    for (const line of lines) {
      const lineWords = line.tokens.map((t) => normWord(t.str));
      for (const target of targets) {
        const len = target.words.length;
        if (len === 0 || len > lineWords.length) continue;
        for (let i = 0; i <= lineWords.length - len; i += 1) {
          let match = true;
          for (let j = 0; j < len; j += 1) {
            if (lineWords[i + j] !== target.words[j]) {
              match = false;
              break;
            }
          }
          if (!match) continue;
          const matchedTokens = line.tokens.slice(i, i + len);
          const tokenIndices = matchedTokens.map((t) => t.tokenIndex);
          const dedupKey = `${page.pageIndex}:${tokenIndices.join(',')}`;
          if (existingKeys.has(dedupKey)) continue;
          existingKeys.add(dedupKey);
          out.push({
            id: `prop_p${page.pageIndex}_${counter}`,
            page: page.pageIndex,
            category: target.category,
            bbox: bboxUnion(matchedTokens.map(bboxFromToken)),
            confidence: 0.92,
            source: 'propagation',
            tokenIndices,
            value: matchedTokens.map((t) => t.str).join(' '),
          });
          counter += 1;
        }
      }
    }
  }

  return out;
}

/** Header/Footer repetition detector for multi-page statements (>= 3 pages). */
export function detectRepeatedHeaderFooterSpans(pages: readonly PageData[]): RedactionSpan[] {
  if (pages.length < 3) return [];
  const buckets = new Map<string, { readonly page: number; readonly token: PageToken }[]>();

  for (const page of pages) {
    const topBand = page.height * 0.14;
    const bottomBand = page.height * 0.88;
    for (const tok of page.tokens) {
      if (tok.y > topBand && tok.y < bottomBand) continue;
      const rx = Math.round((tok.x / Math.max(page.width, 1)) * 50);
      const ry = Math.round((tok.y / Math.max(page.height, 1)) * 50);
      const key = `${rx}:${ry}:${normalizePhrase(tok.str)}`;
      const arr = buckets.get(key) ?? [];
      arr.push({ page: page.pageIndex, token: tok });
      buckets.set(key, arr);
    }
  }

  const out: RedactionSpan[] = [];
  let counter = 0;
  const minPages = Math.ceil(pages.length * 0.6);

  for (const hits of buckets.values()) {
    const distinctPages = new Set(hits.map((h) => h.page));
    if (distinctPages.size < minPages) continue;
    const sample = hits[0]?.token.str ?? '';
    if (!/^(?:[A-Z0-9*•]{3,6}-[A-Z0-9*•]{3,8}|[X*•]{4,}\d{3,6})$/i.test(sample)) continue;
    if (!isPlausibleAccountValue(sample)) continue;
    for (const h of hits) {
      out.push({
        id: `hdr_p${h.page}_${counter}`,
        page: h.page,
        category: 'ACCOUNT_NUMBER',
        bbox: bboxFromToken(h.token),
        confidence: 0.88,
        source: 'header_repeat',
        tokenIndices: [h.token.tokenIndex],
        value: h.token.str,
      });
      counter += 1;
    }
  }

  return out;
}

const CLEAN_NAME_WORD_RE = /^[A-Z][a-zA-Z'-]{1,24}$|^&$/;

/**
 * Street-address-anchored name recovery:
 * On noisy fax/phone W-2 and 1099 scans where the 6pt box header is unreadable and fax speckles
 * sit next to the employee name, any confirmed non-issuer STREET_ADDRESS has the taxpayer's name
 * directly above it (within 26pt vertically, left-aligned in the same column band).
 */
export function recoverNamesAboveStreetAddresses(
  page: PageData,
  existingSpans: readonly RedactionSpan[],
  issuerTokenIndices: ReadonlySet<number>,
): RedactionSpan[] {
  const streetSpans = existingSpans.filter((s) => s.page === page.pageIndex && s.category === 'STREET_ADDRESS');
  if (streetSpans.length === 0) return [];

  const alreadyNamed = new Set<number>();
  for (const s of existingSpans) {
    if (s.page === page.pageIndex && s.category === 'NAME') {
      for (const idx of s.tokenIndices) alreadyNamed.add(idx);
    }
  }

  const out: RedactionSpan[] = [];
  let counter = 0;

  for (const addr of streetSpans) {
    if (addr.tokenIndices.some((idx) => issuerTokenIndices.has(idx))) continue;
    const minX = addr.bbox.x - 24;
    const maxX = addr.bbox.x + Math.max(addr.bbox.w + 45, 165);
    const minY = addr.bbox.y - Math.max(addr.bbox.h * 2.8, 28);
    const maxY = addr.bbox.y - 1;

    const aboveTokens = page.tokens
      .filter(
        (t) =>
          !issuerTokenIndices.has(t.tokenIndex) &&
          !alreadyNamed.has(t.tokenIndex) &&
          t.y >= minY &&
          t.y + t.h * 0.5 < maxY &&
          t.x >= minX &&
          t.x <= maxX,
      )
      .sort((a, b) => (Math.abs(a.y - b.y) > 4 ? b.y - a.y : a.x - b.x));

    if (aboveTokens.length < 2) continue;
    // Keep only the single visual line closest above the street address.
    const closestY = aboveTokens[0]!.y;
    const rowTokens = aboveTokens
      .filter((t) => Math.abs(t.y - closestY) <= Math.max(t.h * 0.7, 6))
      .sort((a, b) => a.x - b.x);

    const fullRowText = rowTokens.map((t) => t.str).join(' ');
    if (/^(?:employer|payer|filer|lender|issuer|broker|institution|company|trustee)\s*:/i.test(fullRowText.trim())) {
      continue;
    }
    if (!looksLikePersonName(fullRowText) && /\b(?:ein|fein|tin|llc|inc\.?|corp\.?)\b/i.test(fullRowText)) {
      continue;
    }

    // Extract the longest contiguous clean capitalized name run (skipping fax speckles like "|", "+", "oo", "$0.00").
    let bestRun: PageToken[] = [];
    let curRun: PageToken[] = [];
    for (const tok of rowTokens) {
      const cleaned = tok.str.replace(/^[,.:;]+|[,.:;]+$/g, '');
      if (CLEAN_NAME_WORD_RE.test(cleaned)) {
        curRun.push(tok);
        if (curRun.length > bestRun.length) bestRun = [...curRun];
      } else {
        curRun = [];
      }
    }

    if (bestRun.length >= 2 && bestRun.length <= 5) {
      const candidateText = bestRun.map((t) => t.str.replace(/^[,.:;]+|[,.:;]+$/g, '')).join(' ');
      if (looksLikePersonName(candidateText)) {
        for (const t of bestRun) alreadyNamed.add(t.tokenIndex);
        out.push({
          id: `addr_name_p${page.pageIndex}_${counter}`,
          page: page.pageIndex,
          category: 'NAME',
          bbox: bboxUnion(bestRun.map(bboxFromToken)),
          confidence: 0.89,
          source: 'spatial',
          tokenIndices: bestRun.map((t) => t.tokenIndex),
          anchorLabel: 'above_street_address',
          value: candidateText,
        });
        counter += 1;
      }
    }
  }

  return out;
}

const STREET_NUM_RE = /^\d{1,5}$/;
const STREET_WORD_RE = /^[A-Za-z0-9.#,'-]+$/;
const US_STATE_STOP_RE = /^(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)$/;

/**
 * On tilted phone scans (3-5 deg), a single-word NAME match like "Ellis" can be split from its
 * left neighbor "Morgan" by a few points of tilt. Expands 1-word OCR NAME spans to include
 * an adjacent capitalized alphabetic word immediately to the left or right when the combined
 * phrase passes looksLikePersonName().
 */
export function expandTiltedOcrNames(
  page: PageData,
  spans: readonly RedactionSpan[],
  issuerTokenIndices: ReadonlySet<number>,
): RedactionSpan[] {
  if (!page.ocrUsed) return [];
  const out: RedactionSpan[] = [];
  let counter = 0;

  for (const span of spans) {
    if (span.page !== page.pageIndex || span.category !== 'NAME') continue;
    const words = (span.value ?? '').trim().split(/\s+/).filter((w) => w.length > 0);
    if (words.length !== 1) continue;

    // Look for an adjacent capitalized word immediately to the left (e.g. "Morgan" left of "Ellis").
    const leftCands = page.tokens
      .filter(
        (t) =>
          !issuerTokenIndices.has(t.tokenIndex) &&
          !span.tokenIndices.includes(t.tokenIndex) &&
          t.x + t.w <= span.bbox.x + 6 &&
          span.bbox.x - (t.x + t.w) <= 32 &&
          Math.abs(t.y + t.h * 0.5 - (span.bbox.y + span.bbox.h * 0.5)) <= 12 &&
          CLEAN_NAME_WORD_RE.test(t.str.replace(/^[,.:;]+|[,.:;]+$/g, '')),
      )
      .sort((a, b) => b.x - a.x);

    const leftTok = leftCands[0];
    if (leftTok === undefined) continue;
    const combinedVal = `${leftTok.str.replace(/^[,.:;]+|[,.:;]+$/g, '')} ${words[0]!}`;
    if (!looksLikePersonName(combinedVal)) continue;

    const tokByIdx = new Map<number, PageToken>();
    for (const t of page.tokens) tokByIdx.set(t.tokenIndex, t);
    const existingToks = span.tokenIndices.map((idx) => tokByIdx.get(idx)).filter((t): t is PageToken => t !== undefined);
    const mergedToks = [leftTok, ...existingToks];
    out.push({
      id: `tilt_name_p${page.pageIndex}_${counter}`,
      page: page.pageIndex,
      category: 'NAME',
      bbox: bboxUnion(mergedToks.map(bboxFromToken)),
      confidence: 0.9,
      source: 'spatial',
      tokenIndices: mergedToks.map((t) => t.tokenIndex),
      anchorLabel: 'tilt_name_expand',
      value: combinedVal,
    });
    counter += 1;
  }

  return out;
}

/**
 * Twin of recoverNamesAboveStreetAddresses:
 * On tilted W-2/1099 phone scans where a confirmed non-issuer NAME sits directly above a street
 * line (e.g. "820 N Michigan Ave" or "550 Terry" below "Elena Rostova" / "Morgan Ellis"),
 * collects the street-number-led tokens directly beneath the name even when a 5-deg tilt shifts
 * trailing street words ("Ave,") slightly up or down.
 */
export function recoverStreetAddressesBelowNames(
  page: PageData,
  existingSpans: readonly RedactionSpan[],
  issuerTokenIndices: ReadonlySet<number>,
): RedactionSpan[] {
  if (!page.ocrUsed) return [];
  const nameSpans = existingSpans.filter((s) => s.page === page.pageIndex && s.category === 'NAME');
  if (nameSpans.length === 0) return [];

  const alreadyCovered = new Set<number>();
  for (const s of existingSpans) {
    if (s.page === page.pageIndex && s.category === 'STREET_ADDRESS') {
      for (const idx of s.tokenIndices) alreadyCovered.add(idx);
    }
  }

  const out: RedactionSpan[] = [];
  let counter = 0;

  for (const name of nameSpans) {
    if (name.tokenIndices.some((idx) => issuerTokenIndices.has(idx))) continue;
    const minX = name.bbox.x - 24;
    const maxX = name.bbox.x + Math.max(name.bbox.w + 90, 175);
    const minY = name.bbox.y + name.bbox.h * 0.4;
    const maxY = name.bbox.y + Math.max(name.bbox.h * 3.8, 34);

    // Find a house-number token (e.g. "820", "550") directly below the taxpayer name.
    const numCands = page.tokens
      .filter(
        (t) =>
          !issuerTokenIndices.has(t.tokenIndex) &&
          !alreadyCovered.has(t.tokenIndex) &&
          STREET_NUM_RE.test(t.str.trim()) &&
          t.x >= minX &&
          t.x <= name.bbox.x + 40 &&
          t.y >= minY &&
          t.y <= maxY,
      )
      .sort((a, b) => a.y - b.y || a.x - b.x);

    const numTok = numCands[0];
    if (numTok === undefined) continue;

    // Chain contiguous street tokens moving left-to-right from numTok, tolerating +/- 11pt baseline tilt.
    const chain: PageToken[] = [numTok];
    let cur = numTok;
    for (let step = 0; step < 6; step += 1) {
      const curRight = cur.x + cur.w;
      const curMidY = cur.y + cur.h * 0.5;
      const nextCand = page.tokens
        .filter(
          (t) =>
            !issuerTokenIndices.has(t.tokenIndex) &&
            !alreadyCovered.has(t.tokenIndex) &&
            !chain.some((c) => c.tokenIndex === t.tokenIndex) &&
            t.x >= curRight - 2 &&
            t.x - curRight <= 26 &&
            t.x <= maxX &&
            Math.abs(t.y + t.h * 0.5 - curMidY) <= 11 &&
            STREET_WORD_RE.test(t.str) &&
            !US_STATE_STOP_RE.test(t.str.replace(/[,.:;]+$/, '')) &&
            !/^\d{1,2}$/.test(t.str) &&
            !/^\$?\d+\.\d{2}$/.test(t.str),
        )
        .sort((a, b) => a.x - b.x)[0];
      if (nextCand === undefined) break;
      chain.push(nextCand);
      cur = nextCand;
      if (nextCand.str.endsWith(',') && chain.length >= 3) break;
    }

    // Must have house number + at least 1 alphabetic street word (e.g. "550 Terry" or "820 N Michigan Ave,").
    const alphaTokens = chain.slice(1).filter((t) => /[A-Za-z]{2,}/.test(t.str));
    if (alphaTokens.length === 0) continue;

    for (const t of chain) alreadyCovered.add(t.tokenIndex);
    out.push({
      id: `name_addr_p${page.pageIndex}_${counter}`,
      page: page.pageIndex,
      category: 'STREET_ADDRESS',
      bbox: bboxUnion(chain.map(bboxFromToken)),
      confidence: 0.89,
      source: 'spatial',
      tokenIndices: chain.map((t) => t.tokenIndex),
      anchorLabel: 'below_person_name',
      value: chain.map((t) => t.str).join(' '),
    });
    counter += 1;
  }

  return out;
}
