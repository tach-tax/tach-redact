import {
  bboxFromToken,
  bboxUnion,
  groupTokensIntoLines,
} from './geometry.ts';
import { hasLegalEntitySuffix, isFinancialInstitutionText, isTaxFormBoilerplate } from './protect.ts';
import { isCorporateEntityText, splitLinesIntoSegments, type LineSegment } from './spatial.ts';
import { UnigramTokenizer } from './tokenizer.ts';
import type { OnnxNerAdapter, PageData, PageToken, RedactionCategory, RedactionSpan } from './types.ts';

const LABEL_B_PERSON = 1;
const LABEL_I_PERSON = 2;
const LABEL_B_STREET_ADDRESS = 3;
const LABEL_I_STREET_ADDRESS = 4;

const MIN_NER_CONFIDENCE = 0.55;
const NUMERIC_OR_DOLLAR_TOKEN_RE = /^\(?[-+]?\$?\d{1,3}(?:,\d{3})*(?:\.\d+)?%?\)?$|^(?:\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}-\d{2}-\d{2})$/;

interface RawEntitySpan {
  readonly category: 'NAME' | 'STREET_ADDRESS';
  readonly start: number;
  readonly end: number;
  readonly confidence: number;
}

interface NonTabularBlock {
  readonly rawText: string;
  readonly nerInputText: string;
  readonly tokenRanges: readonly { readonly token: PageToken; readonly start: number; readonly end: number }[];
}

/**
 * 1:1 character-preserving title-casing for ALL-CAPS lines (e.g. "ALEXANDER J VANCE" -> "Alexander J Vance").
 * Empirically boosts Mozilla/smart-pii-redactor-v1-onnx ALL-CAPS PERSON recall from 0.0 to 0.99 without shifting offsets.
 */
export function titleCaseAllCapsLinePreserveLength(line: string): string {
  let letters = 0;
  let upperLetters = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charCodeAt(i);
    if (ch >= 65 && ch <= 90) {
      letters += 1;
      upperLetters += 1;
    } else if (ch >= 97 && ch <= 122) {
      letters += 1;
    }
  }
  if (letters < 4 || upperLetters / letters < 0.85) return line;

  return line.replace(/[A-Za-z]+/g, (word) => {
    if (word.length <= 2) return word;
    return word[0]!.toUpperCase() + word.slice(1).toLowerCase();
  });
}

function isPureTabularRow(seg: LineSegment): boolean {
  let numOrDate = 0;
  for (const tok of seg.tokens) {
    if (NUMERIC_OR_DOLLAR_TOKEN_RE.test(tok.str)) numOrDate += 1;
  }
  return numOrDate >= 2;
}

/**
 * Builds non-tabular text blocks at 2D segment granularity:
 *  - Skips issuer/employer-owned segments (so employer names & addresses stay intact when !redactEin)
 *  - Skips pure multi-numeric tabular rows (1099-B transaction rows)
 *  - Splits noisy OCR segments around isolated "$0.00" / "|" noise so left-column taxpayer names
 *    ("Jordan Blake", "Morgan Ellis", "Riley Patel") still reach ONNX NER cleanly!
 */
function buildNonTabularSegmentBlocks(
  segments: readonly LineSegment[],
  issuerTokenIndices?: ReadonlySet<number>,
): NonTabularBlock[] {
  const blocks: NonTabularBlock[] = [];
  let rawText = '';
  let nerInputText = '';
  let tokenRanges: { readonly token: PageToken; readonly start: number; readonly end: number }[] = [];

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
    // Two-tier 2D segment-level legal-entity suffix guard: protects boutique firms like 'Jonathan Miller LLC'
    // even when model_q4.onnx emits a partial PERSON span ('Jonathan Miller') excluding the suffix!
    if (hasLegalEntitySuffix(seg.text, false)) continue;

    // Split segment into sub-runs around dollar tokens ("$0.00") or pipe delimiters ("|").
    const subRuns: PageToken[][] = [];
    let cur: PageToken[] = [];
    for (const tok of seg.tokens) {
      if (tok.str === '|' || /^\(?[-+]?\$\d/.test(tok.str)) {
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
        tokenRanges.push({ token: tok, start, end: runBase + runStr.length });
      }
      rawText += runStr;
      nerInputText += titleCaseAllCapsLinePreserveLength(runStr);
      prevLineIdx = seg.lineIndex;
    }
  }
  flush();
  return blocks;
}

function argmaxSoftmax(logits: Float32Array, rowOffset: number, numLabels: number): { readonly labelId: number; readonly prob: number } {
  let maxVal = -Infinity;
  let maxIdx = 0;
  for (let c = 0; c < numLabels; c += 1) {
    const v = logits[rowOffset + c] ?? -Infinity;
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

function isValidNerSpan(category: 'NAME' | 'STREET_ADDRESS', rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (trimmed.length < 3) return false;
  if (isFinancialInstitutionText(trimmed)) return false;

  const alphaCount = (trimmed.match(/[A-Za-z]/g) ?? []).length;
  const digitCount = (trimmed.match(/\d/g) ?? []).length;
  if (alphaCount < 3 || digitCount > alphaCount * 1.5) return false;

  if (category === 'NAME') {
    if (digitCount > 0) return false;
    if (isCorporateEntityText(trimmed)) return false;
    if (isTaxFormBoilerplate(trimmed)) return false;
    const words = trimmed.split(/\s+/).filter((w) => /[A-Za-z]/.test(w));
    if (words.length < 2) return false;
  }

  return true;
}

/**
 * Layer 3: Pluggable ONNX NER runner for Apache-2.0 Mozilla/smart-pii-redactor-v1-onnx.
 * Runs strictly on non-tabular, non-issuer 2D segments, emits ONLY NAME and STREET_ADDRESS,
 * and enforces the financial-brand allowlist, corporate-entity filter, and IRS boilerplate denylist.
 */
export async function detectNerSpans(
  page: PageData,
  adapter: OnnxNerAdapter,
  tokenizer: UnigramTokenizer,
  issuerTokenIndices?: ReadonlySet<number>,
): Promise<RedactionSpan[]> {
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
      const entities = decodeWindowEntities(result.logits, result.seqLen, result.numLabels, win.offsets);

      for (const ent of entities) {
        const matchedTokens = block.tokenRanges
          .filter((r) => r.end > ent.start && r.start < ent.end)
          .map((r) => r.token);
        if (matchedTokens.length === 0) continue;

        const value = matchedTokens.map((t) => t.str).join(' ');
        if (!isValidNerSpan(ent.category, value)) continue;

        const tokenIndices = matchedTokens.map((t) => t.tokenIndex);
        const dedupKey = `${ent.category}:${tokenIndices.join(',')}`;
        if (seenSpanKeys.has(dedupKey)) continue;
        seenSpanKeys.add(dedupKey);

        const category: RedactionCategory = ent.category;
        out.push({
          id: `ner_p${page.pageIndex}_${counter}`,
          page: page.pageIndex,
          category,
          bbox: bboxUnion(matchedTokens.map(bboxFromToken)),
          confidence: ent.confidence,
          source: 'ner',
          tokenIndices,
          value,
        });
        counter += 1;
      }
    }
  }

  return out;
}
