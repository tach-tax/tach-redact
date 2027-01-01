import { intersectRanges, selection, type TextRange } from './textGeometry.ts';
import { groupTokensIntoLines, readingGapBetweenTokens } from './geometry.ts';
import { hasLegalEntitySuffix, isFinancialInstitutionText, isTaxFormBoilerplate } from './protect.ts';
import { STREET_SUFFIX_WORD_RE, isPureCityStateZip } from './captions.ts';
import { isCorporateEntityText, splitLinesIntoSegments, type LineSegment } from './spatial.ts';
import { UnigramTokenizer } from './tokenizer.ts';
import type { OnnxNerAdapter, PageData, PageToken, RedactionCategory, RedactionSpan } from './types.ts';

const LABEL_B_PERSON = 1;
const LABEL_I_PERSON = 2;
const LABEL_B_STREET_ADDRESS = 3;
const LABEL_I_STREET_ADDRESS = 4;

const MIN_NER_CONFIDENCE = 0.55;
const NUMERIC_OR_DOLLAR_TOKEN_RE = /^\(?[-−+]?(?:US)?\$?\d{1,3}(?:,\d{3})*(?:\.\d+)?%?\)?$/i;
const DATE_TOKEN_RE = /^(?:\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}-\d{2}-\d{2})$/;

interface RawEntitySpan {
  readonly category: 'NAME' | 'STREET_ADDRESS';
  readonly start: number;
  readonly end: number;
  readonly confidence: number;
}

interface NonTabularBlock {
  readonly rawText: string;
  readonly nerInputText: string;
  readonly tokenRanges: readonly TextRange[];
}

/**
 * 1:1 character-preserving title-casing for ALL-CAPS lines (incl. Unicode like "JOSÉ GARCÍA" -> "José García").
 * Empirically boosts Mozilla/smart-pii-redactor-v1-onnx ALL-CAPS PERSON recall without shifting offsets.
 */
export function titleCaseAllCapsLinePreserveLength(line: string): string {
  let letters = 0;
  let upperLetters = 0;
  for (const ch of line) {
    if (/\p{Lu}/u.test(ch)) {
      letters += 1;
      upperLetters += 1;
    } else if (/\p{Ll}/u.test(ch)) {
      letters += 1;
    }
  }
  if (letters < 4 || upperLetters / letters < 0.85) return line;

  return line.replace(/\p{L}+/gu, (word) => {
    const chars = Array.from(word);
    if (chars.length <= 2) return word;
    const lowerRest = chars.slice(1).join('').toLowerCase();
    const out = chars[0]!.toUpperCase() + lowerRest;
    // Maintain strict 1:1 UTF-16 code unit length for offset preservation
    return out.length === word.length ? out : word;
  });
}

/**
 * Do NOT skip 1095-A covered-individual or 1040 dependent rows just because they contain
 * 2+ dates (e.g. DOB + coverage start/end dates). Only skip true numeric/financial transaction rows.
 */
function isPureTabularRow(seg: LineSegment): boolean {
  let numCount = 0;
  let dollarCount = 0;
  let dateCount = 0;
  let alphaWordCount = 0;
  for (const tok of seg.tokens) {
    if (/^\(?[-−+]?(?:US)?\$/i.test(tok.str)) dollarCount += 1;
    if (NUMERIC_OR_DOLLAR_TOKEN_RE.test(tok.str)) numCount += 1;
    else if (DATE_TOKEN_RE.test(tok.str)) dateCount += 1;
    else if (/^[\p{L}]{2,}$/u.test(tok.str.replace(/^[,.:;]+|[,.:;]+$/g, ''))) alphaWordCount += 1;
  }
  if (dollarCount >= 1 && numCount >= 2) return true;
  if (numCount >= 2) return true;
  // Pure date-only transaction rows (no leading person-name words) are still skipped
  if (dateCount >= 2 && alphaWordCount < 2) return true;
  return false;
}

function buildNonTabularSegmentBlocks(
  segments: readonly LineSegment[],
  issuerTokenIndices?: ReadonlySet<number>,
): NonTabularBlock[] {
  const blocks: NonTabularBlock[] = [];
  let rawText = '';
  let nerInputText = '';
  let tokenRanges: TextRange[] = [];

  const flush = (): void => {
    if (tokenRanges.length === 0) return;
    blocks.push({ rawText, nerInputText, tokenRanges });
    rawText = '';
    nerInputText = '';
    tokenRanges = [];
  };

  let prevLineIdx = -10;
  for (const seg of segments) {
    if (seg.tokens.length === 0) continue;
    if (issuerTokenIndices !== undefined && seg.tokens.some((t) => issuerTokenIndices.has(t.tokenIndex))) {
      continue;
    }
    if (isPureTabularRow(seg)) continue;
    if (hasLegalEntitySuffix(seg.text, false)) continue;

    const subRuns: PageToken[][] = [];
    let cur: PageToken[] = [];
    for (const tok of seg.tokens) {
      if (tok.str === '|' || /^\(?[-−+]?(?:US)?\$\d/i.test(tok.str)) {
        if (cur.length > 0) subRuns.push(cur);
        cur = [];
      } else {
        cur.push(tok);
      }
    }
    if (cur.length > 0) subRuns.push(cur);

    for (const run of subRuns) {
      if (tokenRanges.length > 0 && (seg.lineIndex - prevLineIdx > 3 || rawText.length > 600)) {
        flush();
      }
      if (rawText.length > 0) {
        rawText += '\n';
        nerInputText += '\n';
      }
      const runBase = rawText.length;
      let runStr = '';
      for (let i = 0; i < run.length; i += 1) {
        const tok = run[i]!;
        if (i > 0) runStr += ' ';
        const start = runBase + runStr.length;
        runStr += tok.str;
        tokenRanges.push({ tokenIndex: tok.tokenIndex, start, end: runBase + runStr.length });
      }
      rawText += runStr;
      nerInputText += titleCaseAllCapsLinePreserveLength(runStr);
      prevLineIdx = seg.lineIndex;
    }
  }
  flush();
  return blocks;
}

function assertFiniteLogits(logits: Float32Array): void {
  for (let i = 0; i < logits.length; i += 1) {
    if (!Number.isFinite(logits[i])) {
      throw new Error('Non-finite ONNX NER logit encountered.');
    }
  }
}

function argmaxSoftmax(logits: Float32Array, rowOffset: number, numLabels: number): { readonly labelId: number; readonly prob: number } {
  let maxVal = -Infinity;
  let maxIdx = 0;
  for (let c = 0; c < numLabels; c += 1) {
    const v = logits[rowOffset + c] ?? -Infinity;
    if (!Number.isFinite(v)) throw new Error('Non-finite ONNX NER logit encountered.');
    if (v > maxVal) {
      maxVal = v;
      maxIdx = c;
    }
  }
  let sumExp = 0;
  for (let c = 0; c < numLabels; c += 1) {
    sumExp += Math.exp((logits[rowOffset + c] ?? -Infinity) - maxVal);
  }
  return { labelId: maxIdx, prob: sumExp > 0 ? 1 / sumExp : 0 };
}

function decodeWindowEntities(
  logits: Float32Array,
  seqLen: number,
  numLabels: number,
  offsets: readonly { readonly start: number; readonly end: number; readonly isSpecial: boolean }[],
): RawEntitySpan[] {
  const spans: RawEntitySpan[] = [];
  let activeCat: 'NAME' | 'STREET_ADDRESS' | null = null;
  let activeStart = -1;
  let activeEnd = -1;
  let probSum = 0;
  let probCount = 0;

  const flush = (): void => {
    if (activeCat !== null && activeEnd > activeStart && probCount > 0) {
      const conf = probSum / probCount;
      if (conf >= MIN_NER_CONFIDENCE) {
        spans.push({ category: activeCat, start: activeStart, end: activeEnd, confidence: conf });
      }
    }
    activeCat = null;
    activeStart = -1;
    activeEnd = -1;
    probSum = 0;
    probCount = 0;
  };

  for (let t = 0; t < seqLen; t += 1) {
    const off = offsets[t];
    if (off === undefined || off.isSpecial) {
      flush();
      continue;
    }
    const { labelId, prob } = argmaxSoftmax(logits, t * numLabels, numLabels);
    const isBPerson = labelId === LABEL_B_PERSON;
    const isIPerson = labelId === LABEL_I_PERSON;
    const isBAddr = labelId === LABEL_B_STREET_ADDRESS;
    const isIAddr = labelId === LABEL_I_STREET_ADDRESS;

    if (isBPerson || isBAddr) {
      const cat: 'NAME' | 'STREET_ADDRESS' = isBPerson ? 'NAME' : 'STREET_ADDRESS';
      if (activeCat === cat && off.start <= activeEnd + 1) {
        activeEnd = Math.max(activeEnd, off.end);
        probSum += prob;
        probCount += 1;
      } else {
        flush();
        activeCat = cat;
        activeStart = off.start;
        activeEnd = off.end;
        probSum = prob;
        probCount = 1;
      }
      continue;
    }

    if ((isIPerson && activeCat === 'NAME') || (isIAddr && activeCat === 'STREET_ADDRESS')) {
      activeEnd = Math.max(activeEnd, off.end);
      probSum += prob;
      probCount += 1;
      continue;
    }

    flush();
  }
  flush();
  return spans;
}

function isValidNerSpan(category: 'NAME' | 'STREET_ADDRESS', rawValue: string, segContext = ''): boolean {
  const trimmed = rawValue.trim();
  if (trimmed.length < 3) return false;
  if (isFinancialInstitutionText(trimmed)) return false;

  const alphaCount = (trimmed.match(/\p{L}/gu) ?? []).length;
  const digitCount = (trimmed.match(/\d/g) ?? []).length;
  if (alphaCount < 3 || digitCount > alphaCount * 1.5) return false;

  if (category === 'STREET_ADDRESS') {
    if (isTaxFormBoilerplate(trimmed)) return false;
    if (/\b(?:city(?:\s+or|,)?\s+town|state\s+or\s+province|foreign\s+postal\s+code|address\s+and\s+zip|number\s+and\s+street|apt\.?\s*no|post\s+office)\b/i.test(trimmed)) return false;
    const hasStreetSuffix = trimmed.split(/\s+/).some((w) => STREET_SUFFIX_WORD_RE.test(w.replace(/[,.;]+$/, '')));
    if (!hasStreetSuffix && /^[A-Za-z][A-Za-z .'-]{1,28},?\s+[A-Z]{2}(?:\s+\d{1,5}(?:-\d{1,4})?)?$/.test(trimmed)) return false;
    const words = trimmed.split(/\s+/).filter((w) => /\p{L}/u.test(w));
    if (digitCount === 0 && !hasStreetSuffix && words.length === 1) {
      if (segContext.length > 0 && isPureCityStateZip(segContext)) return false;
      const segHasAddrCue = segContext.split(/\s+/).some((w) => STREET_SUFFIX_WORD_RE.test(w.replace(/[,.;:]+$/, ''))) || /\b(?:residence|address|street|road|avenue|route|manor|estates?|penthouse)\b/i.test(segContext);
      if (!segHasAddrCue) return false;
    }
  }

  if (category === 'NAME') {
    if (digitCount > 0) return false;
    if (isCorporateEntityText(trimmed)) return false;
    if (isTaxFormBoilerplate(trimmed)) return false;
    const words = trimmed.split(/\s+/).filter((w) => /\p{L}/u.test(w));
    if (words.length < 2) return false;
  }

  return true;
}

/**
 * Layer 3: Pluggable ONNX NER runner for Apache-2.0 Mozilla/smart-pii-redactor-v1-onnx.
 * Runs strictly on non-tabular, non-issuer 2D segments, emits ONLY NAME and STREET_ADDRESS,
 * and enforces the financial-brand allowlist, corporate-entity filter, and IRS boilerplate denylist.
 */
/** Splits NER entity ranges across row changes or wide horizontal gaps so spans stay tight. */
function splitNerRangesAtRowOrGap(
  ranges: readonly TextRange[],
  tokenMap: ReadonlyMap<number, PageToken>,
): TextRange[][] {
  if (ranges.length <= 1) return ranges.length === 1 ? [[ranges[0]!]] : [];
  const groups: TextRange[][] = [];
  let cur: TextRange[] = [ranges[0]!];
  for (let i = 1; i < ranges.length; i += 1) {
    const prev = tokenMap.get(ranges[i - 1]!.tokenIndex);
    const next = tokenMap.get(ranges[i]!.tokenIndex);
    const rowChanged =
      prev !== undefined &&
      next !== undefined &&
      Math.abs(next.y - prev.y) > Math.max(prev.h, next.h) * 0.7;
    const wideGap =
      prev !== undefined &&
      next !== undefined &&
      !rowChanged &&
      readingGapBetweenTokens(prev, next) > Math.max(prev.fontSize * 2.5, 22);
    if (rowChanged || wideGap) {
      groups.push(cur);
      cur = [ranges[i]!];
    } else {
      cur.push(ranges[i]!);
    }
  }
  groups.push(cur);
  return groups;
}

const nerCanaryCache = new WeakMap<OnnxNerAdapter, boolean>();
const NER_CANARY_TEXT = 'Employee Name: Jordan Rivera lives at 742 Evergreen Terrace';

/**
 * Verifies that an ONNX NER adapter actually produces finite logits and detects a planted
 * person name before the pipeline trusts it as `nerStatus: 'loaded'`. Prevents all-zero or
 * all-NaN dead NER adapters from slipping past both detection and the output witness.
 */
export async function verifyNerAdapterCanary(
  adapter: OnnxNerAdapter,
  tokenizer: UnigramTokenizer,
): Promise<boolean> {
  const cached = nerCanaryCache.get(adapter);
  if (cached !== undefined) return cached;
  try {
    const windows = tokenizer.encodeWindows(NER_CANARY_TEXT);
    let foundName = false;
    for (const win of windows) {
      const res = await adapter.run({
        inputIds: win.inputIds,
        attentionMask: win.attentionMask,
        seqLen: win.seqLen,
      });
      assertFiniteLogits(res.logits);
      const entities = decodeWindowEntities(res.logits, res.seqLen, res.numLabels, win.offsets);
      if (entities.some((e) => e.category === 'NAME')) {
        foundName = true;
        break;
      }
    }
    nerCanaryCache.set(adapter, foundName);
    return foundName;
  } catch {
    nerCanaryCache.set(adapter, false);
    return false;
  }
}

export async function detectNerSpans(
  page: PageData,
  adapter: OnnxNerAdapter,
  tokenizer: UnigramTokenizer,
  issuerTokenIndices?: ReadonlySet<number>,
): Promise<RedactionSpan[]> {
  const tokenMap = new Map(page.tokens.map(t => [t.tokenIndex, t]));
  const tokens = new Map(page.tokens.map(t => [t.tokenIndex, t.str]));
  const lines = groupTokensIntoLines(page.tokens);
  const segments = splitLinesIntoSegments(lines, page.width);
  const blocks = buildNonTabularSegmentBlocks(segments, issuerTokenIndices);
  const out: RedactionSpan[] = [];
  let counter = 0;

  for (const block of blocks) {
    const windows = tokenizer.encodeWindows(block.nerInputText);
    const seenSpanKeys = new Set<string>();

    for (const win of windows) {
      const result = await adapter.run({
        inputIds: win.inputIds,
        attentionMask: win.attentionMask,
        seqLen: win.seqLen,
      });
      assertFiniteLogits(result.logits);
      const entities = decodeWindowEntities(result.logits, result.seqLen, result.numLabels, win.offsets);

      for (const ent of entities) {
        const rawRanges = intersectRanges(block.tokenRanges, ent.start, ent.end);
        if (!rawRanges.length) continue;
        for (const ranges of splitNerRangesAtRowOrGap(rawRanges, tokenMap)) {
          const widened = selection(page, ranges.map(r => {
            let { start, end } = r;
            for (const word of tokens.get(r.tokenIndex)!.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
              const limit = word.index + word[0].length;
              if (word.index < r.end && limit > r.start) {
                start = Math.min(start, word.index);
                end = Math.max(end, limit);
              }
            }
            return { ...r, start, end };
          }));
          const ctxLine = block.nerInputText.slice(Math.max(0, ent.start - 40), Math.min(block.nerInputText.length, ent.end + 40)).split('\n').find((l) => l.includes(widened.value.trim()) || l.includes(block.nerInputText.slice(ent.start, ent.end).trim())) ?? '';
          const located = isValidNerSpan(ent.category, widened.value, ctxLine)
            ? widened
            : selection(page, ranges);
          if (!isValidNerSpan(ent.category, located.value, ctxLine)) continue;
          const dedupKey = `${ent.category}:${JSON.stringify(located.textRange)}`;
          if (seenSpanKeys.has(dedupKey)) continue;
          seenSpanKeys.add(dedupKey);

          const category: RedactionCategory = ent.category;
          out.push({
            id: `ner_p${page.pageIndex}_${counter}`,
            page: page.pageIndex,
            category,
            ...located,
            confidence: ent.confidence,
            source: 'ner',
          });
          counter += 1;
        }
      }
    }
  }

  return out;
}
