import {
  hasLegalEntitySuffixSimple,
  isRedactedMarker,
  isTaxFormBoilerplate,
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
export { inspectOutputDocument, type OutputDocumentInspection } from './outputAudit.ts';

/**
 * Independent output-pixel witness.
 * STRICT DATA & MODULE BOUNDARY:
 *  - Receives ONLY final output rasterized surfaces, verified bar positions, and output-only config.
 *  - NEVER receives detector spans, redacted values, input protected lists, or burner expectations.
 *  - MUST NOT import detector, zoning, protection-policy, or exemption modules.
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
  readonly ner?: {
    readonly adapter: OnnxNerAdapter;
    readonly tokenizer: UnigramTokenizer;
  };
}

export interface OutputPixelVerificationResult {
  readonly findings: readonly RedactionSpan[];
  readonly nerFindings: readonly RedactionSpan[];
  readonly outputTokensByPage: ReadonlyMap<number, readonly PageToken[]>;
  readonly ambiguousOutputTokenCount: number;
  readonly issues: readonly string[];
  readonly unverifiedPages: readonly number[];
  readonly ambiguousOcrPages: readonly number[];
  readonly inspectedPages: readonly number[];
}

function titleCaseAllCapsLinePreserveLength(line: string): string {
  let letters = 0;
  let upper = 0;
  for (const ch of line) {
    if (/\p{Lu}/u.test(ch)) { letters += 1; upper += 1; }
    else if (/\p{Ll}/u.test(ch)) letters += 1;
  }
  if (letters < 4 || upper / letters < 0.85) return line;
  return line.replace(/\p{L}+/gu, (word) => {
    const chars = Array.from(word);
    if (chars.length <= 2) return word;
    const out = chars[0]!.toUpperCase() + chars.slice(1).join('').toLowerCase();
    return out.length === word.length ? out : word;
  });
}

async function runIndependentOutputNer(
  page: PageData,
  adapter: OnnxNerAdapter,
  tokenizer: UnigramTokenizer,
): Promise<RedactionSpan[]> {
  const lines = groupTokensIntoLines(page.tokens);
  const chunks: { readonly text: string; readonly ranges: readonly TextRange[] }[] = [];
  for (const line of lines) {
    const nonDollar = line.tokens.filter((t) => !/^\(?[-+]?\$\d/.test(t.str) && !isRedactedMarker(t.str));
    if (nonDollar.length === 0) continue;
    let built = '';
    const lineRanges: TextRange[] = [];
    for (let i = 0; i < nonDollar.length; i += 1) {
      const tok = nonDollar[i]!;
      if (i > 0) built += ' ';
      const start = built.length;
      built += tok.str;
      lineRanges.push({ tokenIndex: tok.tokenIndex, start, end: built.length });
    }
    if (!/\p{L}{2}/u.test(built)) continue;
    chunks.push({ text: titleCaseAllCapsLinePreserveLength(built), ranges: lineRanges });
  }

  const PERSON_LABEL_IDS = [1, 2, 21, 22] as const;
  const out: RedactionSpan[] = [];
  const seen = new Set<string>();
  let counter = 0;

  const emitSpan = (
    cat: 'NAME' | 'STREET_ADDRESS',
    hitRanges: readonly TextRange[],
    confidence: number,
  ): void => {
    if (hitRanges.length === 0) return;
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
      (cat === 'STREET_ADDRESS' ||
        (digitCount === 0 &&
          !hasLegalEntitySuffixSimple(val) &&
          val.split(/\s+/).filter((w) => /\p{L}/u.test(w)).length >= 2));

    if (!valid) return;
    const key = `${cat}:${Math.round(loc.bbox.x / 4)}:${Math.round(loc.bbox.y / 4)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      id: `outner_p${page.pageIndex}_${counter++}`,
      page: page.pageIndex,
      category: cat,
      bbox: loc.bbox,
      confidence,
      source: 'output_closure',
      tokenIndices: [],
      value: val,
    });
  };

  for (const chunk of chunks) {
    const wordPersonProbs = new Float64Array(chunk.ranges.length);
    for (const win of tokenizer.encodeWindows(chunk.text)) {
      const res = await adapter.run({
        inputIds: win.inputIds,
        attentionMask: win.attentionMask,
        seqLen: win.seqLen,
      });
      for (let i = 0; i < res.logits.length; i += 1) {
        if (!Number.isFinite(res.logits[i])) {
          throw new Error('Non-finite ONNX NER logit encountered in output witness.');
        }
      }

      let activeCat: 'NAME' | 'STREET_ADDRESS' | null = null;
      let activeStart = -1;
      let activeEnd = -1;
      let probSum = 0;
      let probCount = 0;

      const emit = (): void => {
        if (activeCat !== null && activeEnd > activeStart && probCount > 0 && probSum / probCount >= 0.6) {
          emitSpan(activeCat, intersectRanges(chunk.ranges, activeStart, activeEnd), probSum / probCount);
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
        if (sumExp > 0) {
          let personProb = 0;
          for (const c of PERSON_LABEL_IDS) {
            if (c < res.numLabels) {
              personProb += Math.exp((res.logits[t * res.numLabels + c] ?? -Infinity) - maxVal) / sumExp;
            }
          }
          for (let r = 0; r < chunk.ranges.length; r += 1) {
            const rng = chunk.ranges[r]!;
            if (rng.end > off.start && rng.start < off.end && personProb > wordPersonProbs[r]!) {
              wordPersonProbs[r] = personProb;
            }
          }
        }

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

    // Summed per-word person probability pass: catches standalone short names (e.g. "Wei Zhang",
    // "John Smith", "Robert Brown", "Anil Gupta") whose per-label argmax falls below 0.6.
    let runRanges: TextRange[] = [];
    let runProbSum = 0;
    const flushWordRun = (): void => {
      if (runRanges.length >= 2) {
        const start = runRanges[0]!.start;
        const end = runRanges[runRanges.length - 1]!.end;
        emitSpan('NAME', intersectRanges(chunk.ranges, start, end), runProbSum / runRanges.length);
      }
      runRanges = [];
      runProbSum = 0;
    };
    for (let r = 0; r < chunk.ranges.length; r += 1) {
      const rng = chunk.ranges[r]!;
      const wordText = chunk.text.slice(rng.start, rng.end).trim();
      const isAlphaWord = /\p{L}/u.test(wordText) && !/\d/.test(wordText);
      const p = wordPersonProbs[r] ?? 0;
      if (isAlphaWord && p >= 0.3) {
        runRanges.push(rng);
        runProbSum += p;
      } else {
        flushWordRun();
      }
    }
    flushWordRun();
  }
  return out;
}

/**
 * Independent output-pixel witness:
 *  - Runs sparse OCR on every burned page surface
 *  - Enforces exact unique integer `0..N-1` page coverage (rejecting missing, duplicate, or out-of-range indices)
 *  - Propagates OCR `ambiguousFields`
 *  - Runs the pure same-row classifier (`classifyPageTokens`) with ZERO detector exemptions
 *  - Runs independent ONNX NER on output OCR text when available
 */
export async function auditOutputPixels(
  pages: Iterable<WitnessPageSurface> | AsyncIterable<WitnessPageSurface>,
  ocrAdapter: OcrAdapter | OcrEngine,
  options: OutputPixelAuditOptions,
): Promise<OutputPixelVerificationResult> {
  const findings: RedactionSpan[] = [];
  const nerFindings: RedactionSpan[] = [];
  const outputTokensByPage = new Map<number, readonly PageToken[]>();
  const issues: string[] = [];
  const unverifiedPages: number[] = [];
  const ambiguousOcrPages: number[] = [];
  const inspectedPages: number[] = [];
  let ambiguousOutputTokenCount = 0;
  let counter = 0;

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
    outputTokensByPage.set(bp.pageIndex, tokens);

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

    if (options.ner !== undefined) {
      const spans = await runIndependentOutputNer(ocrPage, options.ner.adapter, options.ner.tokenizer);
      for (const ns of spans) {
        nerFindings.push(ns);
        issues.push(`Output pixel NER detected surviving ${ns.category} on page ${bp.pageIndex + 1}.`);
      }
    }
  }

  // Exact unique integer 0..N-1 page coverage enforcement (missing, duplicate, non-integer, or out-of-range -> unverified!)
  const seenCounts = new Map<number, number>();
  for (const p of inspectedPages) {
    if (!Number.isInteger(p) || p < 0 || (options.expectedPageCount !== undefined && p >= options.expectedPageCount)) {
      unverifiedPages.push(Number.isInteger(p) ? p : 0);
      issues.push(`Output pixel verification received invalid/out-of-range page index ${String(p)}.`);
      continue;
    }
    seenCounts.set(p, (seenCounts.get(p) ?? 0) + 1);
  }
  for (const [p, count] of seenCounts) {
    if (count > 1) {
      unverifiedPages.push(p);
      issues.push(`Output pixel verification inspected duplicate page ${p + 1} (${count} times).`);
    }
  }
  if (options.expectedPageCount !== undefined) {
    for (let p = 0; p < options.expectedPageCount; p += 1) {
      if (!seenCounts.has(p)) {
        unverifiedPages.push(p);
        issues.push(`Output pixel verification did not inspect page ${p + 1}.`);
      }
    }
  }

  return {
    findings,
    nerFindings,
    outputTokensByPage,
    ambiguousOutputTokenCount,
    issues,
    unverifiedPages: [...new Set(unverifiedPages)].sort((a, b) => a - b),
    ambiguousOcrPages: [...new Set(ambiguousOcrPages)].sort((a, b) => a - b),
    inspectedPages,
  };
}
