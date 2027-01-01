import {
  TRAILING_LEGAL_ENTITY_TOKEN_RE,
  hasLegalEntitySuffixSimple,
  isRedactedMarker,
} from './captions.ts';
import { bboxFromToken, groupTokensIntoLines, splitLineIntoSegments, maskCoverage, type RasterBBox } from './geometry.ts';
import type { LumaImage } from './types.ts';
import { pixelImage, validOrientation, type OcrEngine, type OcrResult } from './ocrEngine.ts';
import { hasNoInkOutsideVerifiedBars, isDollarGlyphInPixels, isEmptyOrHalftoneGridArtifactInPixels, ocrWordToToken } from './ocrText.ts';
import { asOcrEngine } from './tesseractEngine.ts';
import { intersectRanges, selection, type TextRange } from './textGeometry.ts';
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
import { findOutputIssuerBlockTokens, scanOutputPageIndependently } from './witnessChecks.ts';
export { inspectOutputDocument, type OutputDocumentInspection } from './outputAudit.ts';

/**
 * Independent output-pixel witness.
 * STRICT DATA & MODULE BOUNDARY:
 *  - Receives ONLY final output rasterized surfaces, verified bar positions, and output-only config.
 *  - NEVER receives detector spans, redacted values, input protected lists, or burner expectations.
 *  - MUST NOT import detector, zoning, protection-policy, `tokenClass.ts`, `disclosurePolicy.ts`, or exemption modules.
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

// Exact reviewed IRS form phrases that can look title-cased to NER (NEVER a bag-of-words list that drops "Grant Page"!).
const EXACT_IRS_CAPTION_PHRASES: ReadonlySet<string> = new Set([
  'wage and tax statement',
  'dividends and distributions',
  'interest income',
  'nonemployee compensation',
  'mortgage interest statement',
  'internal revenue service',
  'department of the treasury',
  'federal income tax withheld',
  'social security tax withheld',
  'medicare tax withheld',
  'total ordinary dividends',
  'qualified dividends',
  'foreign tax paid',
  'sales and other dispositions of capital assets',
  'short-term transactions',
  'long-term transactions',
]);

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
  issuerTokens: ReadonlySet<number>,
): Promise<RedactionSpan[]> {
  const lines = groupTokensIntoLines(page.tokens);
  const chunks: { readonly text: string; readonly ranges: readonly TextRange[] }[] = [];
  for (const line of lines) {
    for (const seg of splitLineIntoSegments(line)) {
      const nonDollar = seg.filter(
        (t) => !issuerTokens.has(t.tokenIndex) && !/^\(?[-−+]?(?:US)?\$\d/i.test(t.str) && !isRedactedMarker(t.str),
      );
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
  }

  // Mozilla smart-pii-redactor-v1-onnx label groups:
  // Person: 1, 2 (B/I-PERSON) + 21, 22; Street/Location address: 3, 4 (B/I-STREET_ADDRESS) + 17, 18.
  const PERSON_LABEL_IDS = [1, 2, 21, 22] as const;
  const ADDRESS_LABEL_IDS = [3, 4, 17, 18] as const;
  const out: RedactionSpan[] = [];
  const seen = new Set<string>();
  let counter = 0;

  const emitSpan = (
    cat: 'NAME' | 'STREET_ADDRESS',
    hitRanges: readonly TextRange[],
    confidence: number,
    chunk?: { readonly text: string; readonly ranges: readonly TextRange[] },
  ): void => {
    if (hitRanges.length === 0) return;
    const loc = selection(page, hitRanges);
    const val = loc.value.trim();
    const normVal = val.toLowerCase().replace(/\s+/g, ' ');
    if (EXACT_IRS_CAPTION_PHRASES.has(normVal)) return;
    const lastHitIdx = hitRanges[hitRanges.length - 1]!.tokenIndex;
    const nextPos = chunk !== undefined ? chunk.ranges.findIndex((r) => r.tokenIndex === lastHitIdx) : -1;
    const nextChunkTok = nextPos >= 0 && nextPos + 1 < chunk!.ranges.length ? chunk!.text.slice(chunk!.ranges[nextPos + 1]!.start, chunk!.ranges[nextPos + 1]!.end).trim().replace(/^,+|,+$/g, '') : '';
    const followedByLegalEntitySuffix = cat === 'NAME' && nextChunkTok.length > 0 && TRAILING_LEGAL_ENTITY_TOKEN_RE.test(nextChunkTok);
    const alphaCount = (val.match(/\p{L}/gu) ?? []).length;
    const digitCount = (val.match(/\d/g) ?? []).length;
    const words = val.split(/\s+/).filter((w) => /\p{L}/u.test(w));

    // REDACT-S1: NEVER discard 1-word NAME hits with strong person score (e.g. "Grant" 0.96, "Garcia" 0.9936)
    // and NEVER discard NAME hits using a word list (so "Grant Page" 98.6% ALWAYS flags!).
    // For STREET_ADDRESS, require street-level evidence (house/box number + letters or street designator) so
    // tax-relevant City/State tokens ("SAN FRANCISCO", Box 15 "CA") are not misread as street addresses.
    const hasStreetDesignator = /\b(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|court|ct|way|place|pl|parkway|pkwy|circle|cir|terrace|ter|trail|trl|highway|hwy|broadway|turnpike|pike|plaza|alley|p\.?\s*o\.?\s*box)\b/i.test(val);
    const fullTokVal = hitRanges.map((r) => page.tokens.find((t) => t.tokenIndex === r.tokenIndex)?.str ?? '').join(' ');
    const isNumberedBoxCaption = !hasStreetDesignator && (/^\d{1,2}[a-g]?\.?\s+(?:wages|tips|federal|social|medicare|state|local|interest|dividends|ordinary|qualified|nonemployee|mortgage|other|total|foreign|rollover|qcd|hfd|pso)\b/i.test(val) || /^\d{1,2}[a-g]?\.?\s+(?:wages|tips|federal|social|medicare|state|local|interest|dividends|ordinary|qualified|nonemployee|mortgage|other|total|foreign|rollover|qcd|hfd|pso)\b/i.test(fullTokVal));
    const isStreetLevel =
      !isNumberedBoxCaption &&
      ((/\d/.test(val) && /\p{L}{2}/u.test(val) && !/^(?:[A-Za-z][A-Za-z.\s-]{1,28},?\s+)?[A-Z]{2}\s+\d{5}(?:-\d{4})?$/.test(val)) ||
        hasStreetDesignator);
    const valid =
      val.length >= 2 &&
      alphaCount >= 2 &&
      digitCount <= alphaCount * 2 &&
      !isRedactedMarker(val) &&
      (cat === 'STREET_ADDRESS'
        ? isStreetLevel
        : digitCount === 0 &&
          !followedByLegalEntitySuffix &&
          !hasLegalEntitySuffixSimple(val) &&
          /\p{Lu}/u.test(val) &&
          (words.length >= 2 || (words.length === 1 && confidence >= 0.7 && /^\p{Lu}/u.test(val))));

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
    const wordAddrProbs = new Float64Array(chunk.ranges.length);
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
      let maxSubProb = 0;

      const emit = (): void => {
        // Use peak subtoken confidence (not diluted subtoken average — kills F1 subtoken averaging bug!).
        if (activeCat !== null && activeEnd > activeStart && maxSubProb >= 0.6) emitSpan(activeCat, intersectRanges(chunk.ranges, activeStart, activeEnd), maxSubProb, chunk);
        activeCat = null; activeStart = -1; activeEnd = -1; maxSubProb = 0;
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
            if (c < res.numLabels) personProb += Math.exp((res.logits[t * res.numLabels + c] ?? -Infinity) - maxVal) / sumExp;
          }
          let addrProb = 0;
          for (const c of ADDRESS_LABEL_IDS) {
            if (c < res.numLabels) addrProb += Math.exp((res.logits[t * res.numLabels + c] ?? -Infinity) - maxVal) / sumExp;
          }
          for (let r = 0; r < chunk.ranges.length; r += 1) {
            const rng = chunk.ranges[r]!;
            if (rng.end > off.start && rng.start < off.end) {
              if (personProb > wordPersonProbs[r]!) wordPersonProbs[r] = personProb;
              if (addrProb > wordAddrProbs[r]!) wordAddrProbs[r] = addrProb;
            }
          }
        }

        const isPersonStart = labelId === 1 || labelId === 21;
        const isPersonCont = labelId === 2 || labelId === 22;
        const isAddrStart = labelId === 3 || labelId === 17;
        const isAddrCont = labelId === 4 || labelId === 18;

        if (isPersonStart || isAddrStart) {
          const cat: 'NAME' | 'STREET_ADDRESS' = isPersonStart ? 'NAME' : 'STREET_ADDRESS';
          if (activeCat === cat && off.start <= activeEnd + 1) {
            activeEnd = Math.max(activeEnd, off.end);
            if (prob > maxSubProb) maxSubProb = prob;
          } else {
            emit();
            activeCat = cat;
            activeStart = off.start;
            activeEnd = off.end;
            maxSubProb = prob;
          }
        } else if ((isPersonCont && activeCat === 'NAME') || (isAddrCont && activeCat === 'STREET_ADDRESS')) {
          activeEnd = Math.max(activeEnd, off.end);
          if (prob > maxSubProb) maxSubProb = prob;
        } else {
          emit();
        }
      }
      emit();
    }

    // Per-word summed person probability pass (catches both 2+ word names AND high-confidence 1-word names!)
    let runRanges: TextRange[] = [];
    let runProbSum = 0;
    const flushWordRun = (): void => {
      if (runRanges.length >= 2) {
        emitSpan('NAME', intersectRanges(chunk.ranges, runRanges[0]!.start, runRanges[runRanges.length - 1]!.end), runProbSum / runRanges.length, chunk);
      } else if (runRanges.length === 1 && runProbSum >= 0.7) {
        emitSpan('NAME', intersectRanges(chunk.ranges, runRanges[0]!.start, runRanges[0]!.end), runProbSum, chunk);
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

    // Per-word address probability pass (catches house-number + street spans where labels 3/4/17/18 split!)
    let addrRun: TextRange[] = [];
    let addrPeak = 0;
    const flushAddrRun = (): void => {
      if (addrRun.length >= 2 && addrPeak >= 0.6) {
        const start = addrRun[0]!.start;
        const end = addrRun[addrRun.length - 1]!.end;
        const txt = chunk.text.slice(start, end);
        if (/\d/.test(txt) && /\p{L}{2}/u.test(txt)) {
          emitSpan('STREET_ADDRESS', intersectRanges(chunk.ranges, start, end), addrPeak);
        }
      }
      addrRun = [];
      addrPeak = 0;
    };
    for (let r = 0; r < chunk.ranges.length; r += 1) {
      const rng = chunk.ranges[r]!;
      const p = wordAddrProbs[r] ?? 0;
      if (p >= 0.45) {
        addrRun.push(rng);
        if (p > addrPeak) addrPeak = p;
      } else {
        flushAddrRun();
      }
    }
    flushAddrRun();
  }
  return out;
}

export async function auditOutputPixels(
  pages: Iterable<WitnessPageSurface> | AsyncIterable<WitnessPageSurface>,
  ocrAdapter: OcrAdapter | OcrEngine,
  options: OutputPixelAuditOptions = {},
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
    const tokens: PageToken[] = [];
    try {
      recognized = await engine.recognize(pixelImage(verifySurface), verifyDpi, 'sparse');

    if (recognized.ambiguousFields === true) {
      ambiguousOcrPages.push(bp.pageIndex);
      issues.push(`Output pixel OCR reported ambiguous field geometry on page ${bp.pageIndex + 1}.`);
    }

    const scaleToPtX = bp.pageWidth / Math.max(1, verifyWidth);
    const scaleToPtY = bp.pageHeight / Math.max(1, verifyHeight);
    const pageBars = bp.verifiedBars;
    let verifyLuma: LumaImage | undefined;
    for (const w of recognized.runs) {
      const angleDeg = w.angleDeg ?? -validOrientation(recognized.orientation);
      const wTrim = w.text.trim();
      const isTinyNoise = wTrim.length >= 1 && wTrim.length <= 3 && !/^[A-Za-z]{2,}$/.test(wTrim);
      if (isTinyNoise && (verifyLuma ??= verifySurface.readLuma?.()) !== undefined && isEmptyOrHalftoneGridArtifactInPixels(verifyLuma, w.x0, w.y0, w.x1, w.y1)) continue;
      const isDollarCand = wTrim.length >= 1 && wTrim.length <= 3 && !/^[A-Za-z]{2,3}$/.test(wTrim) && !/^\d{3}$/.test(wTrim);
      const runText = isDollarCand && (w.x1 - w.x0) <= (w.y1 - w.y0) * 1.45 && ((verifyLuma ??= verifySurface.readLuma?.()) !== undefined && isDollarGlyphInPixels(verifyLuma, w.x0, w.y0, w.x1, w.y1)) ? '$' : w.text;
      const token = ocrWordToToken({ ...w, text: runText, angleDeg }, bp.pageIndex, tokens.length, scaleToPtX, scaleToPtY);
      if (!token) continue;
      if (pageBars && !/[0-9:@/-]/.test(token.str) && (maskCoverage(token, pageBars) >= 1 - 1e-9 || (maskCoverage(token, pageBars) >= 0.5 && (verifyLuma ??= verifySurface.readLuma?.()) !== undefined && hasNoInkOutsideVerifiedBars(verifyLuma, w.x0, w.y0, w.x1, w.y1, pageBars, verifyWidth / bp.pageWidth, verifyHeight / bp.pageHeight)))) continue;
      tokens.push(token);
    }
    } finally {
      if (verifySurface !== bp.surface) verifySurface.dispose?.();
    }
    outputTokensByPage.set(bp.pageIndex, tokens);

    if (tokens.length === 0) {
      if (bp.surface.sampleInkRatio(0, 0, bp.surface.width, bp.surface.height) >= 0.001) {
        unverifiedPages.push(bp.pageIndex);
        issues.push(`Output pixel OCR returned 0 readable tokens on non-blank page ${bp.pageIndex + 1}; verification inconclusive.`);
      }
      continue;
    }

    // P1-05: Zero or low mean OCR confidence on a non-blank output page makes verification inconclusive.
    const meanConf = tokens.reduce((acc, t) => acc + (t.recognitionConfidence ?? 0), 0) / tokens.length;
    if (meanConf < 55) {
      unverifiedPages.push(bp.pageIndex);
      issues.push(`Output pixel OCR mean confidence (${meanConf.toFixed(1)}%) was below 55% on page ${bp.pageIndex + 1}; verification inconclusive.`);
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

    const scan = scanOutputPageIndependently(ocrPage);
    for (const f of scan.findings) {
      pushFinding(f.category, f.token, `Output pixel witness detected surviving ${f.category} (${f.reason}) on page ${bp.pageIndex + 1}.`);
    }
    ambiguousOutputTokenCount += scan.ambiguousCount;
    for (const r of scan.ambiguousReasons) {
      issues.push(`Output pixel witness observed ambiguous token (${r}) on page ${bp.pageIndex + 1}.`);
    }

    if (options.ner !== undefined) {
      const issuerToks = findOutputIssuerBlockTokens(groupTokensIntoLines(ocrPage.tokens));
      const spans = await runIndependentOutputNer(ocrPage, options.ner.adapter, options.ner.tokenizer, issuerToks);
      for (const ns of spans) {
        nerFindings.push(ns);
        issues.push(`Output pixel NER detected surviving ${ns.category} on page ${bp.pageIndex + 1}.`);
      }
    }
  }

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
