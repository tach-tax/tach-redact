import { runSelfAudit } from './audit.ts';
import { burnAndRebuildPdf } from './burn.ts';
import { bboxIou, normalizeBBox } from './geometry.ts';
import { detectNerSpans } from './ner.ts';
import { enrichPagesWithOcr } from './ocr.ts';
import { detectPatternSpans } from './patterns.ts';
import {
  detectRepeatedHeaderFooterSpans,
  expandTiltedOcrNames,
  propagateDocumentWide,
  recoverNamesAboveStreetAddresses,
  recoverStreetAddressesBelowNames,
} from './propagate.ts';
import { detectProtectedSpans, enforceZeroCorruption } from './protect.ts';
import {
  collectIssuerOwnedTokenIndices,
  detectFormTypes,
  detectSpatialSpans,
} from './spatial.ts';
import { UnigramTokenizer } from './tokenizer.ts';
import {
  REDACTION_CATEGORIES,
  type PageData,
  type PageToken,
  type PipelineAdapters,
  type ProtectedSpan,
  type PublicRedactionBox,
  type RedactOptions,
  type RedactResult,
  type RedactionCategory,
  type RedactionReport,
  type RedactionSpan,
} from './types.ts';

const SOURCE_PRIORITY: Readonly<Record<RedactionSpan['source'], number>> = {
  manual: 6,
  spatial: 5,
  pattern: 4,
  propagation: 3,
  header_repeat: 2,
  ner: 1,
};

function deduplicateSpans(spans: readonly RedactionSpan[]): RedactionSpan[] {
  const sorted = [...spans].sort((a, b) => {
    const pDiff = SOURCE_PRIORITY[b.source] - SOURCE_PRIORITY[a.source];
    if (pDiff !== 0) return pDiff;
    return b.confidence - a.confidence;
  });

  const kept: RedactionSpan[] = [];
  for (const cand of sorted) {
    const dup = kept.some((existing) => {
      if (existing.page !== cand.page) return false;
      if (bboxIou(existing.bbox, cand.bbox) >= 0.7) return true;
      if (cand.tokenIndices.length > 0 && existing.tokenIndices.length > 0) {
        const existSet = new Set(existing.tokenIndices);
        const allContained = cand.tokenIndices.every((idx) => existSet.has(idx));
        if (allContained) return true;
      }
      return false;
    });
    if (dup) continue;
    if (cand.tokenIndices.length > 0) {
      const candSet = new Set(cand.tokenIndices);
      for (let i = kept.length - 1; i >= 0; i -= 1) {
        const existing = kept[i];
        if (
          existing !== undefined &&
          existing.page === cand.page &&
          existing.category === cand.category &&
          existing.tokenIndices.length > 0 &&
          existing.tokenIndices.length < cand.tokenIndices.length &&
          existing.tokenIndices.every((idx) => candSet.has(idx))
        ) {
          kept.splice(i, 1);
        }
      }
    }
    kept.push(cand);
  }
  kept.sort((a, b) => (a.page !== b.page ? a.page - b.page : a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x));
  return kept;
}

function emptyCountsByCategory(): Record<RedactionCategory, number> {
  return {
    SSN: 0,
    ITIN: 0,
    NAME: 0,
    STREET_ADDRESS: 0,
    DOB: 0,
    ACCOUNT_NUMBER: 0,
    EIN: 0,
    EMAIL: 0,
    PHONE: 0,
  };
}

function toPublicBoxes(spans: readonly RedactionSpan[], pages: readonly PageData[]): PublicRedactionBox[] {
  const pageDims = new Map<number, { readonly w: number; readonly h: number }>();
  for (const p of pages) pageDims.set(p.pageIndex, { w: p.width, h: p.height });
  return spans.map((s) => {
    const dims = pageDims.get(s.page);
    if (dims === undefined) {
      throw new Error(`Internal error: missing page dimensions for page index ${s.page}.`);
    }
    return {
      id: s.id,
      page: s.page,
      category: s.category,
      bbox: s.bbox,
      normalizedBBox: normalizeBBox(s.bbox, dims.w, dims.h),
      confidence: Math.round(s.confidence * 1000) / 1000,
      source: s.source,
    };
  });
}

/**
 * Full runtime-neutral redaction pipeline:
 *  extract -> OCR fallback -> protect -> Layer 1 patterns + Layer 2 spatial + Layer 3 optional ONNX NER
 *  -> street-anchored name recovery -> header/footer repeat + doc-wide propagation
 *  -> Zero-Corruption filter -> Hybrid Option A+ burn -> self-audit.
 */
export async function redactPdf(
  sourcePdfBytes: Uint8Array,
  adapters: PipelineAdapters,
  options: RedactOptions = {},
): Promise<RedactResult> {
  const redactEin = options.redactEin ?? false;
  const ocrMode = options.ocrMode ?? 'auto';
  const enableNer = options.enableNer ?? true;
  const checkInk = options.checkInk ?? true;

  const rawPages = await adapters.pdf.extractPages(sourcePdfBytes);
  const ocrOutcome = await enrichPagesWithOcr(
    sourcePdfBytes,
    rawPages,
    ocrMode,
    adapters.pdf,
    adapters.canvas,
    adapters.ocr,
  );
  const pages = ocrOutcome.pages;
  const warnings = [...ocrOutcome.warnings];
  const formTypesDetected = detectFormTypes(pages);

  const allProtected: ProtectedSpan[] = [];
  const pageTokensByPage = new Map<number, readonly PageToken[]>();
  const issuerTokensByPage = new Map<number, ReadonlySet<number>>();
  for (const page of pages) {
    pageTokensByPage.set(page.pageIndex, page.tokens);
    issuerTokensByPage.set(page.pageIndex, collectIssuerOwnedTokenIndices(page, redactEin));
    for (const ps of detectProtectedSpans(page)) allProtected.push(ps);
  }

  const rawCandidates: RedactionSpan[] = [];
  for (const page of pages) {
    for (const s of detectPatternSpans(page, { redactEin })) rawCandidates.push(s);
    for (const s of detectSpatialSpans(page, { redactEin })) rawCandidates.push(s);
  }

  let nerUsed = false;
  if (enableNer && adapters.ner !== undefined) {
    const tokenizer = new UnigramTokenizer(adapters.ner.tokenizerJson, 256, 32);
    nerUsed = true;
    for (const page of pages) {
      const issuerTokens = issuerTokensByPage.get(page.pageIndex);
      const nerSpans = await detectNerSpans(page, adapters.ner, tokenizer, issuerTokens);
      for (const s of nerSpans) rawCandidates.push(s);
    }
  } else if (enableNer && adapters.ner === undefined) {
    warnings.push('ONNX NER model not configured; running deterministic + 2D spatial layers only.');
  }

  // Recover tilted/noisy OCR names & street addresses symmetrically around confirmed anchors.
  for (const page of pages) {
    const issuerTokens = issuerTokensByPage.get(page.pageIndex) ?? new Set<number>();
    for (const s of expandTiltedOcrNames(page, rawCandidates, issuerTokens)) rawCandidates.push(s);
    for (const s of recoverNamesAboveStreetAddresses(page, rawCandidates, issuerTokens)) rawCandidates.push(s);
    for (const s of recoverStreetAddressesBelowNames(page, rawCandidates, issuerTokens)) rawCandidates.push(s);
  }

  for (const s of detectRepeatedHeaderFooterSpans(pages)) rawCandidates.push(s);

  const prePropClean = enforceZeroCorruption(rawCandidates, allProtected, pageTokensByPage);
  const propagated = propagateDocumentWide(pages, prePropClean.accepted);

  const combined: RedactionSpan[] = [
    ...prePropClean.accepted,
    ...propagated,
    ...(options.manualBoxes ?? []),
  ];

  const finalFiltered = enforceZeroCorruption(combined, allProtected, pageTokensByPage);
  const finalSpans = deduplicateSpans(finalFiltered.accepted);

  const burned = await burnAndRebuildPdf(
    sourcePdfBytes,
    pages,
    finalSpans,
    allProtected,
    adapters.pdf,
    adapters.canvas,
    checkInk,
  );

  const selfAudit = await runSelfAudit(
    burned.pdfBytes,
    finalSpans,
    burned.visibleInputProtectedTokens,
    redactEin,
    adapters.pdf,
    burned.visualBarsVerified,
    ocrOutcome.imageOnlyUnscannedPages.length,
  );

  const counts = emptyCountsByCategory();
  for (const s of finalSpans) {
    counts[s.category] += 1;
  }
  const totalRedactions = REDACTION_CATEGORIES.reduce((acc, cat) => acc + counts[cat], 0);

  const report: RedactionReport = {
    pageCount: pages.length,
    ocrPages: ocrOutcome.ocrPages,
    imageOnlyUnscannedPages: ocrOutcome.imageOnlyUnscannedPages,
    nerUsed,
    nerStatus: !enableNer ? 'disabled' : nerUsed ? 'loaded' : 'unavailable',
    redactEin,
    formTypesDetected,
    countsByCategory: counts,
    totalRedactions,
    boxes: toPublicBoxes(finalSpans, pages),
    protectedTokenCount: allProtected.length,
    rejectedProtectedCount: finalFiltered.rejectedCount,
    droppedHiddenTokenCount: burned.droppedHiddenTokenCount,
    selfAudit,
    warnings,
  };

  return {
    pdfBytes: burned.pdfBytes,
    redactedText: burned.redactedText,
    pageTexts: burned.pageTexts,
    report,
  };
}
