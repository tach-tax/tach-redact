import {
  hasLegalEntitySuffixSimple,
  isRedactedMarker,
  isTaxFormBoilerplate,
  normalizeTextDashesAndMasks,
} from './captions.ts';
import { bboxFromToken, groupTokensIntoLines, maskCoverage, type RasterBBox } from './geometry.ts';
import { pixelImage, validOrientation, type OcrEngine, type OcrResult } from './ocrEngine.ts';
import { ocrWordToToken } from './ocrText.ts';
import { asOcrEngine } from './tesseractEngine.ts';
import { intersectRanges, selection, type TextRange } from './textGeometry.ts';
import { classifyPageTokens } from './tokenClass.ts';
import type { UnigramTokenizer } from './tokenizer.ts';
import type {
  CanvasSurface,
  OcrAdapter,
  OnnxNerAdapter,
  PageData,
  PageToken,
  RedactionCategory,
  RedactionSpan,
} from './types.ts';
export { runOutputAudit, type OutputAuditOptions } from './outputAudit.ts';

/**
 * Independent output-pixel witness.
 * Receives ONLY final output rasterized surfaces / verified bar positions.
 * STRICT BOUNDARY: MUST NOT import detector, zoning, protection-policy, or exemption modules.
 */

export interface WitnessPageSurface {
  readonly pageIndex: number;
  readonly surface: CanvasSurface;
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly dpi: number;
  readonly verifiedBars?: readonly RasterBBox[];
}

export interface OutputPixelAuditOptions {
  readonly redactEin: boolean;
  readonly expectedPageCount?: number;
  readonly redactedValues?: readonly string[];
  readonly ner?: {
    readonly adapter: OnnxNerAdapter;
    readonly tokenizer: UnigramTokenizer;
  };
}

export interface OutputPixelVerificationResult {
  readonly findings: readonly RedactionSpan[];
  readonly nerFindings: readonly RedactionSpan[];
  readonly ambiguousOutputTokenCount: number;
  readonly issues: readonly string[];
  readonly unverifiedPages: readonly number[];
  readonly ambiguousOcrPages: readonly number[];
  readonly inspectedPages: readonly number[];
}

const BARE_ZIP_OR_SHORT_NUM_RE = /^\d{4,5}(?:-\d{4})?$/;
const CURRENCY_OR_NUMERIC_RE = /^\(?[-+]?\$?\d{1,3}(?:,\d{3})*(?:\.\d+)?%?\)?$/;

function digitsOnly(s: string): string {
  return s.replace(/\D/g, '');
}

/** Standard Levenshtein edit distance with early exit when > maxDist. */
export function boundedLevenshtein(a: string, b: string, maxDist = 1): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (la === 0) return lb;
  if (lb === 0) return la;

  let prev = new Int32Array(lb + 1);
  let cur = new Int32Array(lb + 1);
  for (let j = 0; j <= lb; j += 1) prev[j] = j;

  for (let i = 1; i <= la; i += 1) {
    cur[0] = i;
    let rowMin = cur[0]!;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      cur[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[lb]!;
}

/**
 * Fuzzy matcher for output-pixel closure: flags OCR tokens of >= 5 chars within edit distance <= 1
 * of a known redacted value, never flagging currency amounts or redaction placeholders.
 */
export function fuzzyMatchesRedactedValue(
  ocrToken: string,
  redactedValues: readonly string[],
): boolean {
  const cleaned = normalizeTextDashesAndMasks(ocrToken.trim()).replace(/^[,;:()[\]]+|[,;:()[\]]+$/g, '');
  if (cleaned.length < 5) return false;
  if (isRedactedMarker(cleaned)) return false;
  if (CURRENCY_OR_NUMERIC_RE.test(cleaned)) return false;
  if (BARE_ZIP_OR_SHORT_NUM_RE.test(cleaned)) return false;

  const tokLower = cleaned.toLowerCase();
  const tokDigits = digitsOnly(cleaned);

  for (const raw of redactedValues) {
    const normRaw = normalizeTextDashesAndMasks(raw.trim());
    if (normRaw.length < 5) continue;
    const rawLower = normRaw.toLowerCase();

    if (boundedLevenshtein(tokLower, rawLower, 1) <= 1) return true;

    if (tokDigits.length >= 7 && digitsOnly(normRaw).length === 9) {
      const compactTok = tokLower.replace(/[-.\s]/g, '');
      const compactRaw = rawLower.replace(/[-.\s]/g, '');
      if (compactTok.length >= 8 && boundedLevenshtein(compactTok, compactRaw, 1) <= 1) {
        return true;
      }
    }

    if (isTaxFormBoilerplate(cleaned)) continue;
    const words = rawLower.split(/\s+/).filter((w) => w.length >= 5 && !CURRENCY_OR_NUMERIC_RE.test(w));
    for (const w of words) {
      if (/^(?:street|avenue|boulevard|drive|terrace|court|place|circle|parkway|highway|suite|floor|north|south|east|west)$/.test(w)) {
        continue;
      }
      if (boundedLevenshtein(tokLower, w, 1) <= 1) return true;
    }
  }
  return false;
}

function titleCaseLinePreserveLength(line: string): string {
  let letters = 0;
  let upper = 0;
  for (const ch of line) {
    if (/\p{Lu}/u.test(ch)) { letters += 1; upper += 1; }
    else if (/\p{Ll}/u.test(ch)) { letters += 1; }
  }
  if (letters < 4 || upper / letters < 0.85) return line;
  return line.replace(/\p{L}+/gu, (word) => {
    const chars = Array.from(word);
    if (chars.length <= 2) return word;
    const out = chars[0]!.toUpperCase() + chars.slice(1).join('').toLowerCase();
    return out.length === word.length ? out : word;
  });
}

/** Independent ONNX NER runner over output OCR lines — zero imports from `ner.ts`, `spatial.ts`, or `protect.ts`. */
async function runIndependentOutputNer(
  page: PageData,
  adapter: OnnxNerAdapter,
  tokenizer: UnigramTokenizer,
): Promise<RedactionSpan[]> {
  const lines = groupTokensIntoLines(page.tokens);
  const out: RedactionSpan[] = [];
  let counter = 0;

  const chunks: { readonly text: string; readonly ranges: readonly TextRange[] }[] = [];
  let text = '';
  let ranges: TextRange[] = [];
  const flush = (): void => {
    if (ranges.length === 0) return;
    chunks.push({ text, ranges });
    text = '';
    ranges = [];
  };

  for (const line of lines) {
    const visibleToks = line.tokens.filter((t) => !isRedactedMarker(t.str));
    if (visibleToks.length === 0) continue;
    if (text.length > 500) flush();
    if (text.length > 0) text += '\n';
    const base = text.length;
    let rowStr = '';
    for (let i = 0; i < visibleToks.length; i += 1) {
      const tok = visibleToks[i]!;
      if (i > 0) rowStr += ' ';
      const start = base + rowStr.length;
      rowStr += tok.str;
      ranges.push({ tokenIndex: tok.tokenIndex, start, end: base + rowStr.length });
    }
    text += titleCaseLinePreserveLength(rowStr);
  }
  flush();

  const seen = new Set<string>();
  for (const chunk of chunks) {
    for (const win of tokenizer.encodeWindows(chunk.text)) {
      const res = await adapter.run({
        inputIds: win.inputIds,
        attentionMask: win.attentionMask,
        seqLen: win.seqLen,
      });

      let activeCat: 'NAME' | 'STREET_ADDRESS' | null = null;
      let activeStart = -1;
      let activeEnd = -1;
      let probSum = 0;
      let probCount = 0;

      const emit = (): void => {
        if (activeCat !== null && activeEnd > activeStart && probCount > 0 && probSum / probCount >= 0.6) {
          const hitRanges = intersectRanges(chunk.ranges, activeStart, activeEnd);
          if (hitRanges.length > 0) {
            const loc = selection(page, hitRanges);
            const val = loc.value.trim();
            const alphaCount = (val.match(/\p{L}/gu) ?? []).length;
            const digitCount = (val.match(/\d/g) ?? []).length;
            const valid =
              val.length >= 3 &&
              alphaCount >= 3 &&
              digitCount <= alphaCount * 1.5 &&
              !isRedactedMarker(val) &&
              !isTaxFormBoilerplate(val) &&
              (activeCat === 'STREET_ADDRESS' ||
                (digitCount === 0 &&
                  !hasLegalEntitySuffixSimple(val) &&
                  val.split(/\s+/).filter((w) => /\p{L}/u.test(w)).length >= 2));

            if (valid) {
              const key = `${activeCat}:${Math.round(loc.bbox.x / 4)}:${Math.round(loc.bbox.y / 4)}`;
              if (!seen.has(key)) {
                seen.add(key);
                out.push({
                  id: `outner_p${page.pageIndex}_${counter++}`,
                  page: page.pageIndex,
                  category: activeCat,
                  bbox: loc.bbox,
                  confidence: probSum / probCount,
                  source: 'output_closure',
                  tokenIndices: [],
                  value: val,
                });
              }
            }
          }
        }
        activeCat = null;
        activeStart = -1;
        activeEnd = -1;
        probSum = 0;
        probCount = 0;
      };

      for (let t = 0; t < res.seqLen; t += 1) {
        const off = win.offsets[t];
        if (off === undefined || off.isSpecial) { emit(); continue; }
        let maxVal = -Infinity;
        let labelId = 0;
        for (let c = 0; c < res.numLabels; c += 1) {
          const v = res.logits[t * res.numLabels + c] ?? -Infinity;
          if (v > maxVal) { maxVal = v; labelId = c; }
        }
        let sumExp = 0;
        for (let c = 0; c < res.numLabels; c += 1) {
          sumExp += Math.exp((res.logits[t * res.numLabels + c] ?? -Infinity) - maxVal);
        }
        const prob = sumExp > 0 ? 1 / sumExp : 0;

        if (labelId === 1 || labelId === 3) {
          const cat: 'NAME' | 'STREET_ADDRESS' = labelId === 1 ? 'NAME' : 'STREET_ADDRESS';
          if (activeCat === cat && off.start <= activeEnd + 1) {
            activeEnd = Math.max(activeEnd, off.end);
            probSum += prob;
            probCount += 1;
          } else {
            emit();
            activeCat = cat;
            activeStart = off.start;
            activeEnd = off.end;
            probSum = prob;
            probCount = 1;
          }
        } else if ((labelId === 2 && activeCat === 'NAME') || (labelId === 4 && activeCat === 'STREET_ADDRESS')) {
          activeEnd = Math.max(activeEnd, off.end);
          probSum += prob;
          probCount += 1;
        } else {
          emit();
        }
      }
      emit();
    }
  }
  return out;
}

/**
 * Independent output-pixel audit:
 *  - Runs sparse OCR on every burned page surface
 *  - Enforces exact 0..N-1 page coverage and propagates OCR `ambiguousFields`
 *  - Runs the pure same-row classifier (`classifyPageTokens`) with ZERO detector exemptions
 *  - Runs independent ONNX NER on output OCR text when available
 *  - Checks fuzzy edit-distance <= 1 leaks against redacted values
 */
export async function auditOutputPixels(
  pages: Iterable<WitnessPageSurface> | AsyncIterable<WitnessPageSurface>,
  ocrAdapter: OcrAdapter | OcrEngine,
  options: OutputPixelAuditOptions,
): Promise<OutputPixelVerificationResult> {
  const findings: RedactionSpan[] = [];
  const nerFindings: RedactionSpan[] = [];
  const issues: string[] = [];
  const unverifiedPages: number[] = [];
  const ambiguousOcrPages: number[] = [];
  const inspectedPages: number[] = [];
  let ambiguousOutputTokenCount = 0;
  let counter = 0;

  const redactedValues = (options.redactedValues ?? [])
    .map((v) => v.trim())
    .filter((v) => v.length >= 5);

  const engine = asOcrEngine(ocrAdapter);
  const VERIFY_TARGET_DPI = 200;

  for await (const bp of pages) {
    inspectedPages.push(bp.pageIndex);

    const shouldDownsample = bp.dpi > VERIFY_TARGET_DPI && bp.surface.resizeTo !== undefined;
    const verifyDpi = shouldDownsample ? VERIFY_TARGET_DPI : bp.dpi;
    const verifySurface = shouldDownsample
      ? bp.surface.resizeTo!(
          Math.max(1, Math.round((bp.surface.width * VERIFY_TARGET_DPI) / bp.dpi)),
          Math.max(1, Math.round((bp.surface.height * VERIFY_TARGET_DPI) / bp.dpi)),
        )
      : bp.surface;

    const { width: verifyWidth, height: verifyHeight } = verifySurface;
    let recognized: OcrResult;
    try {
      recognized = await engine.recognize(pixelImage(verifySurface), verifyDpi, 'sparse');
    } finally {
      if (verifySurface !== bp.surface) verifySurface.dispose?.();
    }

    if (recognized.ambiguousFields === true) {
      ambiguousOcrPages.push(bp.pageIndex);
      issues.push(`Output pixel OCR reported ambiguous field geometry on page ${bp.pageIndex + 1}.`);
    }

    const scaleToPtX = bp.pageWidth / Math.max(1, verifyWidth);
    const scaleToPtY = bp.pageHeight / Math.max(1, verifyHeight);
    const pageBars = bp.verifiedBars;
    const tokens: PageToken[] = [];
    for (const w of recognized.runs) {
      const angleDeg = w.angleDeg ?? -validOrientation(recognized.orientation);
      const token = ocrWordToToken({ ...w, angleDeg }, bp.pageIndex, tokens.length, scaleToPtX, scaleToPtY);
      if (!token) continue;
      if (pageBars && !/[0-9:@/-]/.test(token.str) && maskCoverage(token, pageBars) >= 1 - 1e-9) continue;
      tokens.push(token);
    }

    if (tokens.length === 0) {
      if (bp.surface.sampleInkRatio(0, 0, bp.surface.width, bp.surface.height) >= 0.001) {
        unverifiedPages.push(bp.pageIndex);
        issues.push(`Output pixel OCR returned 0 readable tokens on non-blank page ${bp.pageIndex + 1}; verification inconclusive.`);
      }
      continue;
    }

    const ocrPage: PageData = {
      pageIndex: bp.pageIndex,
      width: bp.pageWidth,
      height: bp.pageHeight,
      tokens,
      rawCharCount: tokens.reduce((acc, t) => acc + t.str.length, 0),
      isImageOnly: true,
      ocrUsed: true,
    };

    const byIdx = new Map<number, PageToken>();
    for (const t of tokens) byIdx.set(t.tokenIndex, t);
    const seenKeys = new Set<string>();

    const pushFinding = (category: RedactionCategory, tok: PageToken, reason: string, confidence = 0.92): void => {
      const key = `${Math.round(tok.x / 4)}:${Math.round(tok.y / 4)}:${category}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      findings.push({
        id: `outpx_p${bp.pageIndex}_${counter++}`,
        page: bp.pageIndex,
        category,
        bbox: bboxFromToken(tok),
        confidence,
        source: 'output_closure',
        tokenIndices: [],
        value: tok.str,
      });
      issues.push(reason);
    };

    const classified = classifyPageTokens(ocrPage, { redactEin: options.redactEin });
    for (const c of classified) {
      const tok = byIdx.get(c.tokenIndex);
      if (tok === undefined) continue;
      if (c.tokenClass === 'identifier') {
        pushFinding(
          c.identifierKind ?? 'SSN',
          tok,
          `Output pixel witness detected surviving ${c.identifierKind ?? 'identifier'} (${c.reason}) on page ${bp.pageIndex + 1}.`,
        );
      } else if (c.tokenClass === 'ambiguous') {
        ambiguousOutputTokenCount += 1;
        issues.push(`Output pixel witness observed ambiguous token (${c.reason}) on page ${bp.pageIndex + 1}.`);
      }
    }

    if (redactedValues.length > 0) {
      for (const tok of tokens) {
        if (fuzzyMatchesRedactedValue(tok.str, redactedValues)) {
          pushFinding(
            'SSN',
            tok,
            `Output pixel witness detected fuzzy match to a redacted value on page ${bp.pageIndex + 1}.`,
            0.9,
          );
        }
      }
    }

    if (options.ner !== undefined) {
      const spans = await runIndependentOutputNer(ocrPage, options.ner.adapter, options.ner.tokenizer);
      for (const ns of spans) {
        nerFindings.push(ns);
        issues.push(`Output pixel NER detected surviving ${ns.category} on page ${bp.pageIndex + 1}.`);
      }
    }
  }

  if (options.expectedPageCount !== undefined) {
    const seenSet = new Set(inspectedPages);
    const hasDup = seenSet.size !== inspectedPages.length;
    for (let p = 0; p < options.expectedPageCount; p += 1) {
      if (!seenSet.has(p) && !unverifiedPages.includes(p)) {
        unverifiedPages.push(p);
        issues.push(`Output pixel verification did not inspect page ${p + 1}.`);
      }
    }
    if (hasDup || seenSet.size > options.expectedPageCount) {
      issues.push('Output pixel verification page coverage did not match expected page count.');
      for (const p of seenSet) {
        if (p < 0 || p >= options.expectedPageCount) unverifiedPages.push(p);
      }
    }
  }

  return {
    findings,
    nerFindings,
    ambiguousOutputTokenCount,
    issues,
    unverifiedPages: [...new Set(unverifiedPages)].sort((a, b) => a - b),
    ambiguousOcrPages: [...new Set(ambiguousOcrPages)].sort((a, b) => a - b),
    inspectedPages,
  };
}
