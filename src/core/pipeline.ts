import { computeAssurance } from './assurance.ts';
import { runSelfAudit, verifyOutputPixels } from './audit.ts';
import { burnAndRebuildPdf, isOpaqueRedactionBar, type BurnedPageSurface } from './burn.ts';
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
  detectPageFormInstances,
  detectSpatialSpans,
} from './spatial.ts';
import { UnigramTokenizer } from './tokenizer.ts';
import {
  REDACTION_CATEGORIES,
  type PageCoverage,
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
  manual: 7,
  output_closure: 6,
  acroform: 6,
  barcode: 5,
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
    BARCODE: 0,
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
 *  extract -> pixel-first inkMap + OCR -> protect -> Layer 1 patterns + Layer 2 spatial + Layer 3 optional ONNX NER
 *  -> 2D barcode spans -> street-anchored name recovery -> header/footer repeat + doc-wide propagation
 *  -> Two-tier Zero-Corruption filter -> Hybrid Option A+ burn (with ink-gap snap + straddle check)
 *  -> Output-pixel OCR closure (with 1 automatic re-burn) -> self-audit -> single-owner assurance verdict.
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
  const shouldVerifyPixels = options.verifyOutputPixels ?? true;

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
  const formsByPage = detectPageFormInstances(pages);
  const formTypesDetected = detectFormTypes(pages);
  const imageDecodeErrorPages = pages.filter((p) => p.hasImageDecodeError === true).map((p) => p.pageIndex);
  const hasXfa = pages.some((p) => p.hasXfa === true);
  if (hasXfa) {
    warnings.push('PDF contains an XFA form layer; pdf.js renders an XFA placeholder. Verify output visually.');
  }

  const allProtected: ProtectedSpan[] = [];
  const pageTokensByPage = new Map<number, readonly PageToken[]>();
  const issuerTokensByPage = new Map<number, ReadonlySet<number>>();
  for (const page of pages) {
    pageTokensByPage.set(page.pageIndex, page.tokens);
    issuerTokensByPage.set(page.pageIndex, collectIssuerOwnedTokenIndices(page, redactEin));
    for (const ps of detectProtectedSpans(page)) allProtected.push(ps);
  }

  const rawCandidates: RedactionSpan[] = [];
  let barcodeCounter = 0;
  for (const page of pages) {
    for (const s of detectPatternSpans(page, { redactEin })) rawCandidates.push(s);
    for (const s of detectSpatialSpans(page, { redactEin })) rawCandidates.push(s);
    // Redact detected 2D barcodes (QR / PDF417) by default
    for (const bb of page.barcodeBoxes ?? []) {
      rawCandidates.push({
        id: `bc_p${page.pageIndex}_${barcodeCounter}`,
        page: page.pageIndex,
        category: 'BARCODE',
        bbox: bb,
        confidence: 0.92,
        source: 'barcode',
        tokenIndices: [],
      });
      barcodeCounter += 1;
    }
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

  for (const page of pages) {
    const issuerTokens = issuerTokensByPage.get(page.pageIndex) ?? new Set<number>();
    for (const s of expandTiltedOcrNames(page, rawCandidates, issuerTokens)) rawCandidates.push(s);
    for (const s of recoverNamesAboveStreetAddresses(page, rawCandidates, issuerTokens)) rawCandidates.push(s);
    for (const s of recoverStreetAddressesBelowNames(page, rawCandidates, issuerTokens)) rawCandidates.push(s);
  }

  for (const s of detectRepeatedHeaderFooterSpans(pages)) rawCandidates.push(s);

  const prePropClean = enforceZeroCorruption(rawCandidates, allProtected, pageTokensByPage);
  const propagated = propagateDocumentWide(pages, prePropClean.accepted);
  const postPropClean = enforceZeroCorruption([...propagated, ...(options.manualBoxes ?? [])], allProtected, pageTokensByPage);

  // Conservation across both protection passes: found === burned + rejected + unverified
  const acc1 = prePropClean.accounting;
  const acc2 = postPropClean.accounting;
  if (acc1.found + acc2.found !== acc1.burned + acc2.burned + acc1.rejected + acc2.rejected + acc1.unverified + acc2.unverified) {
    throw new Error('Redaction candidate conservation violated across protection passes.');
  }
  let rejectedProtectedCount = prePropClean.rejectedCount + postPropClean.rejectedCount;
  let finalSpans = deduplicateSpans([...prePropClean.accepted, ...postPropClean.accepted]);

  let burned = await burnAndRebuildPdf(
    sourcePdfBytes,
    pages,
    finalSpans,
    allProtected,
    adapters.pdf,
    adapters.canvas,
    checkInk,
  );

  // Post-burn output-pixel OCR closure on the RE-ENCODED output PDF bytes (with 1 automatic re-burn)
  let pixelVerificationRun = false;
  let pixelReburnCount = 0;
  let residualPixelFindings = 0;
  let pixelIssues: readonly string[] = [];
  let unverifiedPixelPages: readonly number[] = [];
  let postEncodeBarsVerified = burned.visualBarsVerified;

  const renderEncodedSurfacesAndVerifyBars = async (
    encodedPdfBytes: Uint8Array,
    barsByPage: ReadonlyMap<number, readonly import('./geometry.ts').RasterBBox[]>,
    skewByPage: ReadonlyMap<number, number>,
    pageCount: number,
  ): Promise<{ readonly surfaces: BurnedPageSurface[]; readonly barsOk: boolean }> => {
    const surfaces: BurnedPageSurface[] = [];
    let barsOk = true;
    const VERIFY_DPI = 200;
    for (let pi = 0; pi < pageCount; pi += 1) {
      const rendered = await adapters.pdf.renderPageToSurface(
        encodedPdfBytes,
        pi,
        VERIFY_DPI,
        4096,
        adapters.canvas,
        false,
      );
      const sx = rendered.scaleX ?? rendered.scale;
      const sy = rendered.scaleY ?? rendered.scale;
      const angleDeg = skewByPage.get(pi) ?? 0;
      for (const bar of barsByPage.get(pi) ?? []) {
        if (!isOpaqueRedactionBar(rendered.surface, bar.x * sx, bar.y * sy, bar.w * sx, bar.h * sy, angleDeg)) {
          barsOk = false;
        }
      }
      surfaces.push({
        pageIndex: pi,
        surface: rendered.surface,
        pageWidth: rendered.pageWidth,
        pageHeight: rendered.pageHeight,
        scaleX: sx,
        scaleY: sy,
        dpi: VERIFY_DPI,
      });
    }
    return { surfaces, barsOk };
  };

  if (shouldVerifyPixels && adapters.ocr !== undefined) {
    pixelVerificationRun = true;
    const firstEncoded = await renderEncodedSurfacesAndVerifyBars(
      burned.pdfBytes,
      burned.burnedBarsByPage,
      burned.burnedSkewByPage,
      pages.length,
    );
    postEncodeBarsVerified = burned.visualBarsVerified && firstEncoded.barsOk;
    const firstClosure = await verifyOutputPixels(
      firstEncoded.surfaces,
      finalSpans,
      redactEin,
      adapters.ocr,
      postEncodeBarsVerified ? burned.burnedBarsByPage : undefined,
    );
    unverifiedPixelPages = firstClosure.unverifiedPages;
    pixelIssues = firstClosure.issues;
    if (firstClosure.findings.length > 0) {
      // Apply protected-token conflict resolution to every re-burn candidate so re-burning never destroys protected tax figures!
      const filteredReburn = enforceZeroCorruption(firstClosure.findings, allProtected, pageTokensByPage);
      rejectedProtectedCount += filteredReburn.rejectedCount;
      if (filteredReburn.accepted.length > 0) {
        // Automatically re-burn ONCE with the newly caught output-pixel spans, then verify re-encoded bytes again.
        pixelReburnCount = 1;
        finalSpans = deduplicateSpans([...finalSpans, ...filteredReburn.accepted]);
        burned = await burnAndRebuildPdf(
          sourcePdfBytes,
          pages,
          finalSpans,
          allProtected,
          adapters.pdf,
          adapters.canvas,
          checkInk,
        );
        const secondEncoded = await renderEncodedSurfacesAndVerifyBars(
          burned.pdfBytes,
          burned.burnedBarsByPage,
          burned.burnedSkewByPage,
          pages.length,
        );
        postEncodeBarsVerified = burned.visualBarsVerified && secondEncoded.barsOk;
        const secondClosure = await verifyOutputPixels(
          secondEncoded.surfaces,
          finalSpans,
          redactEin,
          adapters.ocr,
          postEncodeBarsVerified ? burned.burnedBarsByPage : undefined,
        );
        residualPixelFindings = secondClosure.findings.length;
        pixelIssues = secondClosure.issues;
        unverifiedPixelPages = secondClosure.unverifiedPages;
      }
    }
  }

  const selfAudit = await runSelfAudit(
    burned.pdfBytes,
    finalSpans,
    burned.visibleInputProtectedTokens,
    redactEin,
    adapters.pdf,
    {
      visualBarsVerified: postEncodeBarsVerified,
      barStraddleClean: burned.barStraddleClean,
      unscannedPageCount: ocrOutcome.imageOnlyUnscannedPages.length,
      residualPixelFindings,
      pixelVerificationRun,
      pixelReburnCount,
      pixelIssues,
      unverifiedPixelPages,
      expectedPreservedProtectedTokens: burned.expectedPreservedProtectedTokens,
      visuallyOccludedProtectedCount: burned.visuallyOccludedProtectedCount,
    },
  );

  const counts = emptyCountsByCategory();
  for (const s of finalSpans) {
    counts[s.category] += 1;
  }
  const totalRedactions = REDACTION_CATEGORIES.reduce((acc, cat) => acc + counts[cat], 0);
  const nerStatus: 'loaded' | 'disabled' | 'unavailable' = !enableNer ? 'disabled' : nerUsed ? 'loaded' : 'unavailable';

  const coverage: PageCoverage[] = pages.map(
    (p) =>
      p.coverage ?? {
        pageIndex: p.pageIndex,
        basis: p.ocrUsed ? 'ocr' : 'text',
        glyphClusters: 0,
        explainedByText: 0,
        explainedByOcr: 0,
        unexplained: 0,
        ocrMeanConf: p.ocrMeanConfidence ?? null,
      },
  );

  const publicBoxes = toPublicBoxes(finalSpans, pages);

  const mergedDecodeErrorPages = [...new Set([...imageDecodeErrorPages, ...burned.imageDecodeFailedPages])].sort((a, b) => a - b);

  const assurance = computeAssurance({
    formTypesDetected,
    formsByPage,
    boxes: publicBoxes,
    countsByCategory: counts,
    totalRedactions,
    imageOnlyUnscannedPages: ocrOutcome.imageOnlyUnscannedPages,
    imageDecodeErrorPages: mergedDecodeErrorPages,
    nerStatus,
    rejectedProtectedCount,
    coverage,
    selfAudit,
    hasXfa,
  });

  const report: RedactionReport = {
    pageCount: pages.length,
    ocrPages: ocrOutcome.ocrPages,
    imageOnlyUnscannedPages: ocrOutcome.imageOnlyUnscannedPages,
    nerUsed,
    nerStatus,
    redactEin,
    formTypesDetected,
    formsByPage,
    countsByCategory: counts,
    totalRedactions,
    boxes: publicBoxes,
    protectedTokenCount: allProtected.length,
    rejectedProtectedCount,
    droppedHiddenTokenCount: burned.droppedHiddenTokenCount,
    coverage,
    selfAudit,
    assurance,
    warnings,
  };

  // Fail-closed output withholding: withhold PDF bytes and text when assurance is blocked unless explicitly authorized.
  const withheld = assurance.level === 'blocked' && options.allowUnverified !== true;
  return {
    pdfBytes: withheld ? new Uint8Array(0) : burned.pdfBytes,
    redactedText: withheld ? '' : burned.redactedText,
    pageTexts: withheld ? [] : burned.pageTexts,
    report,
    ...(withheld ? { withheld: true } : {}),
  };
}
