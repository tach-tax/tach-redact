import { asOcrEngine } from './tesseractEngine.ts';
import type { OcrEngine } from './ocrEngine.ts';
import { burnAndRebuildPdf, isOpaqueRedactionBar, type BurnOutput } from './burn.ts';
import { finalizeRedaction } from './finalize.ts';
import { detectFormTypes, detectPageFormInstances, evaluateFormMinimums } from './forms.ts';
import { asRasterBBox, bboxIou, normalizeBBox, rotateBBoxToUpright, rotateRasterBox } from './geometry.ts';
import {
  collectBurnedTokenKeys,
  findFuzzyPixelLeaks,
  freezePreservationObligations,
  reconcileLedger,
  reconcileOutputAudit,
} from './ledger.ts';
import { detectNerSpans, verifyNerAdapterCanary } from './ner.ts';
import { enrichPagesWithOcr } from './ocr.ts';
import { auditOutputPixels, inspectOutputDocument, type WitnessPageSurface } from './outputWitness.ts';
import { detectPatternSpans } from './patterns.ts';
import {
  detectRepeatedHeaderFooterSpans,
  expandTiltedOcrNames,
  propagateDocumentWide,
  recoverNamesAboveStreetAddresses,
  recoverStreetAddressesBelowNames,
} from './propagate.ts';
import { detectProtectedSpans, enforceZeroCorruption } from './protect.ts';
import { collectIssuerOwnedTokenIndices, inspectSpatialFields } from './spatial.ts';
import { UnigramTokenizer } from './tokenizer.ts';
import {
  REDACTION_CATEGORIES,
  type OnnxNerAdapter,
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

  const contains = (outer: RedactionSpan, inner: RedactionSpan): boolean => {
    if (outer.page !== inner.page) return false;
    const ranges = outer.textRange;
    if (ranges && inner.textRange) {
      return inner.textRange.every((r) =>
        ranges.some((o) => o.tokenIndex === r.tokenIndex && o.start <= r.start && o.end >= r.end),
      );
    }
    if (!outer.tokenIndices.length || !inner.tokenIndices.length) {
      return (
        !outer.tokenIndices.length &&
        !inner.tokenIndices.length &&
        outer.category === inner.category &&
        bboxIou(outer.bbox, inner.bbox) >= 0.7
      );
    }
    return !ranges && inner.tokenIndices.every((idx) => outer.tokenIndices.includes(idx));
  };

  const kept: RedactionSpan[] = [];
  for (const cand of sorted) {
    if (kept.some((existing) => contains(existing, cand))) continue;
    for (let i = kept.length - 1; i >= 0; i -= 1) {
      const existing = kept[i]!;
      if (existing.category === cand.category && contains(cand, existing)) kept.splice(i, 1);
    }
    kept.push(cand);
  }
  kept.sort((a, b) => (a.page !== b.page ? a.page - b.page : a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x));
  return kept;
}

function emptyCountsByCategory(): Record<RedactionCategory, number> {
  return {
    SSN: 0, ITIN: 0, NAME: 0, STREET_ADDRESS: 0, DOB: 0,
    ACCOUNT_NUMBER: 0, EIN: 0, EMAIL: 0, PHONE: 0, BARCODE: 0,
  };
}

function toPublicBoxes(spans: readonly RedactionSpan[], pages: readonly PageData[]): PublicRedactionBox[] {
  const pageDims = new Map<number, { readonly w: number; readonly h: number }>();
  for (const p of pages) pageDims.set(p.pageIndex, { w: p.width, h: p.height });
  return spans.map((s) => {
    const dims = pageDims.get(s.page);
    if (dims === undefined) throw new Error(`Internal error: missing page dimensions for page index ${s.page}.`);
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

async function verifyCandidate(
  candidate: BurnOutput,
  adapters: PipelineAdapters,
  ocr: OcrEngine,
  pages: readonly PageData[],
  spans: readonly RedactionSpan[],
  redactEin: boolean,
  outputNer?: { readonly adapter: OnnxNerAdapter; readonly tokenizer: UnigramTokenizer },
) {
  let barsVerified = candidate.visualBarsVerified;
  async function* encodedPages(): AsyncGenerator<WitnessPageSurface> {
    const dpi = 200;
    for (const { pageIndex } of pages) {
      const rendered = await adapters.pdf.renderPageToSurface(
        candidate.pdfBytes, pageIndex, dpi, 4096, adapters.canvas, false,
      );
      const { surface, pageWidth, pageHeight } = rendered;
      try {
        const scaleX = rendered.scaleX ?? rendered.scale;
        const scaleY = rendered.scaleY ?? rendered.scale;
        const angle = candidate.burnedSkewByPage.get(pageIndex) ?? 0;
        const bars = candidate.burnedBarsByPage.get(pageIndex) ?? [];
        const luma = bars.length ? surface.readLuma?.() : undefined;
        const ok = bars.every((b) =>
          isOpaqueRedactionBar(surface, b.x * scaleX, b.y * scaleY, b.w * scaleX, b.h * scaleY, angle, luma, true),
        );
        if (!ok || rendered.imageDecodeFailed) barsVerified = false;
        const verifiedBars = barsVerified && angle === 0
          ? bars.map((bar) => {
              const sx = surface.width / pageWidth;
              const sy = surface.height / pageHeight;
              const x = Math.round(bar.x * sx);
              const y = Math.round(bar.y * sy);
              const w = Math.round((bar.x + bar.w) * sx) - x;
              const h = Math.round((bar.y + bar.h) * sy) - y;
              return isOpaqueRedactionBar(surface, x, y, w, h, 0, luma, true)
                ? asRasterBBox({ x: x / sx, y: y / sy, w: w / sx, h: h / sy })
                : bar;
            })
          : [];
        yield { pageIndex, surface, pageWidth, pageHeight, scaleX, scaleY, dpi, verifiedBars };
      } finally {
        surface.dispose?.();
      }
    }
  }

  // Output witness receives ONLY final output raster surfaces + verified bar positions (zero detector spans/values!).
  const closure = await auditOutputPixels(encodedPages(), ocr, {
    redactEin,
    expectedPageCount: pages.length,
    ...(outputNer !== undefined ? { ner: outputNer } : {}),
  });

  // Reconciliation compares witness output tokens against detector-redacted values OUTSIDE the witness.
  const fuzzy = findFuzzyPixelLeaks(closure.outputTokensByPage, spans);

  const toUprightFinding = (finding: RedactionSpan): RedactionSpan => {
    const page = candidate.survivingPages[finding.page]!;
    const skew = candidate.burnedSkewByPage.get(finding.page) ?? 0;
    const raster = rotateRasterBox(asRasterBBox(finding.bbox), page.width, page.height, -skew);
    const rotation = pages[finding.page]?.ocrRotationDeg ?? 0;
    return { ...finding, bbox: rotateBBoxToUpright(raster, page.width, page.height, rotation) };
  };

  return {
    ...closure,
    findings: [...closure.findings, ...fuzzy.findings].map(toUprightFinding),
    nerFindings: closure.nerFindings.map(toUprightFinding),
    issues: [...closure.issues, ...fuzzy.issues],
    barsVerified,
  };
}

/**
 * Full runtime-neutral redaction pipeline:
 *  extract -> inkMap + OCR -> immutable token classification & frozen preservation obligations
 *  -> mask proposals (patterns, spatial, optional NER, barcodes, propagation)
 *  -> protection filter -> raster burn -> independent output witness (OCR + NER + shape classifier)
 *  -> ledger reconciliation -> coordinate-free assurance -> sealed 3-way discriminated union.
 */
export async function redactPdf(
  sourcePdfBytes: Uint8Array,
  adapters: PipelineAdapters,
  options: RedactOptions = {},
): Promise<RedactResult> {
  const redactEin = options.redactEin ?? true;
  const ocrMode = options.ocrMode ?? 'auto';
  const enableNer = options.enableNer ?? true;
  // Compulsory ink checking: deleted from public RedactOptions; even an untyped runtime override
  // `{ checkInk: false }` can never disable burn ink checking or mint PrivacyClear (kills P1-06).
  const runtimeCheckInk = (options as { readonly checkInk?: unknown }).checkInk;
  const checkInkPassed = runtimeCheckInk !== false;
  const shouldVerifyPixels = options.verifyOutputPixels ?? true;

  const engine = adapters.ocrEngine ?? (adapters.ocr && asOcrEngine(adapters.ocr));
  const rawPages = await adapters.pdf.extractPages(sourcePdfBytes);
  const ocrOutcome = await enrichPagesWithOcr(
    sourcePdfBytes,
    rawPages,
    ocrMode,
    adapters.pdf,
    adapters.canvas,
    engine,
    adapters.ocrUnavailableError,
  );
  const pages = ocrOutcome.pages;
  const warnings = [...ocrOutcome.warnings];
  const formsByPage = detectPageFormInstances(pages);
  const formTypesDetected = detectFormTypes(pages);
  const imageDecodeErrorPages = pages.filter((p) => p.hasImageDecodeError === true).map((p) => p.pageIndex);
  const documentInspectFailed = pages.some((p) => p.hasDocumentInspectError === true);
  const hasXfa = pages.some((p) => p.hasXfa === true);
  if (hasXfa) {
    warnings.push('PDF contains an XFA form layer; pdf.js renders an XFA placeholder. Verify output visually.');
  }

  // Freeze immutable preservation obligations BEFORE any detector or burner runs.
  const obligations = freezePreservationObligations(pages, { redactEin });

  const allProtected: ProtectedSpan[] = [];
  const pageTokensByPage = new Map<number, readonly PageToken[]>();
  const issuerTokensByPage = new Map<number, ReadonlySet<number>>();
  for (const page of pages) {
    pageTokensByPage.set(page.pageIndex, page.tokens);
    issuerTokensByPage.set(page.pageIndex, collectIssuerOwnedTokenIndices(page, redactEin));
    for (const ps of detectProtectedSpans(page)) allProtected.push(ps);
  }

  options.onProgress?.('detect', 'Scanning identifiers and freezing financial preservation obligations...');
  const rawCandidates: RedactionSpan[] = [];
  const ambiguousPages = new Set<number>();
  let barcodeCounter = 0;
  for (const page of pages) {
    for (const s of detectPatternSpans(page, { redactEin })) rawCandidates.push(s);
    const spatial = inspectSpatialFields(page, { redactEin });
    rawCandidates.push(...spatial.spans);
    if (spatial.ambiguous) ambiguousPages.add(page.pageIndex);
    for (const bb of page.barcodeBoxes ?? []) {
      rawCandidates.push({
        id: `bc_p${page.pageIndex}_${barcodeCounter++}`,
        page: page.pageIndex,
        category: 'BARCODE',
        bbox: bb,
        confidence: 0.92,
        source: 'barcode',
        tokenIndices: [],
      });
    }
  }

  let nerUsed = false;
  let outputNer: { readonly adapter: OnnxNerAdapter; readonly tokenizer: UnigramTokenizer } | undefined;
  if (enableNer && adapters.ner !== undefined) {
    const tokenizer = new UnigramTokenizer(adapters.ner.tokenizerJson, 256, 32);
    const canaryOk = await verifyNerAdapterCanary(adapters.ner, tokenizer);
    if (canaryOk) {
      nerUsed = true;
      outputNer = { adapter: adapters.ner, tokenizer };
      for (const page of pages) {
        const issuerTokens = issuerTokensByPage.get(page.pageIndex);
        const nerSpans = await detectNerSpans(page, adapters.ner, tokenizer, issuerTokens);
        for (const s of nerSpans) rawCandidates.push(s);
      }
    } else {
      warnings.push('ONNX NER adapter failed sanity canary (dead or non-finite logits); treating NER as unavailable.');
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
  const postPropClean = enforceZeroCorruption(
    [...propagated, ...(options.manualBoxes ?? [])],
    allProtected,
    pageTokensByPage,
  );

  const acc1 = prePropClean.accounting;
  const acc2 = postPropClean.accounting;
  if (
    acc1.found + acc2.found !==
    acc1.burned + acc2.burned + acc1.rejected + acc2.rejected + acc1.unverified + acc2.unverified
  ) {
    throw new Error('Redaction candidate conservation violated across protection passes.');
  }

  let rejectedProtectedCount = prePropClean.rejectedCount + postPropClean.rejectedCount;
  let finalSpans = deduplicateSpans([...prePropClean.accepted, ...postPropClean.accepted]);

  const ocr = shouldVerifyPixels ? engine : undefined;
  let burned: BurnOutput | undefined;
  let pixelReburnCount = 0;
  let residualPixelFindings = 0;
  let ambiguousOutputTokenCount = 0;
  let outputNerFindings = 0;
  let pixelIssues: readonly string[] = [];
  let unverifiedPixelPages: readonly number[] = [];
  let ambiguousOcrPages: readonly number[] = [];
  let inspectedPixelPages: readonly number[] | undefined;
  let postEncodeBarsVerified = false;
  let rejectedFindings: RedactionSpan[] = [];

  for (let attempt = 0; attempt <= 1; attempt += 1) {
    if (attempt === 0) options.onProgress?.('burn', 'Rasterizing candidate pages and applying redaction masks...');
    burned = await burnAndRebuildPdf(
      sourcePdfBytes,
      pages,
      finalSpans,
      allProtected,
      adapters.pdf,
      adapters.canvas,
      true,
      obligations.frozenValueKeys,
    );
    postEncodeBarsVerified = burned.visualBarsVerified;
    if (!ocr) break;

    const closure = await verifyCandidate(burned, adapters, ocr, pages, finalSpans, redactEin, outputNer);
    postEncodeBarsVerified = closure.barsVerified;
    pixelIssues = closure.issues;
    unverifiedPixelPages = closure.unverifiedPages;
    ambiguousOcrPages = closure.ambiguousOcrPages;
    inspectedPixelPages = closure.inspectedPages;
    ambiguousOutputTokenCount = closure.ambiguousOutputTokenCount;
    outputNerFindings = closure.nerFindings.length;

    const { findings } = closure;
    const unresolved = rejectedFindings.filter(
      (prior) =>
        !findings.some(
          (f) => prior.page === f.page && prior.category === f.category && bboxIou(prior.bbox, f.bbox) >= 0.7,
        ),
    );
    residualPixelFindings = findings.length + unresolved.length;
    if (unresolved.length > 0) {
      pixelIssues = [
        ...pixelIssues,
        ...unresolved.map((f) => `Protection prevented re-burning a pixel finding on page ${f.page + 1}.`),
      ];
    }
    if (attempt === 1 || findings.length === 0) break;

    const filtered = enforceZeroCorruption(findings, allProtected, pageTokensByPage);
    rejectedProtectedCount += filtered.rejectedCount;
    if (filtered.accepted.length === 0) break;
    if (ambiguousPages.size > 0 || pages.some((p) => p.coverage?.ambiguousFields)) break;

    const acceptedIds = new Set(filtered.accepted.map((s) => s.id));
    rejectedFindings = findings.filter((f) => !acceptedIds.has(f.id));
    finalSpans = deduplicateSpans([...finalSpans, ...filtered.accepted]);
    pixelReburnCount += 1;
    burned = undefined;
  }
  if (!burned) throw new Error('Missing burn result.');

  options.onProgress?.('audit', 'Running independent post-burn output audit...');
  // Pure output-only document witness (zero detector/input/burner inputs).
  const docInspection = await inspectOutputDocument(burned.pdfBytes, redactEin, adapters.pdf, pages.length);
  const burnedKeys = collectBurnedTokenKeys(pages, finalSpans, burned.visuallyOccludedProtectedTokens);
  // Reconcile ledger & preservation strictly against IMMUTABLE frozen obligations + actual final output survival.
  const ledger = reconcileLedger(obligations, burnedKeys, docInspection.outPages);
  const selfAudit = reconcileOutputAudit(docInspection, finalSpans, obligations.valueTokens, {
    redactedText: burned.redactedText,
    visualBarsVerified: postEncodeBarsVerified,
    barStraddleClean: burned.barStraddleClean,
    unscannedPageCount: ocrOutcome.imageOnlyUnscannedPages.length,
    residualPixelFindings,
    ambiguousOutputTokenCount,
    outputNerFindings,
    pixelVerificationRun: ocr !== undefined,
    pixelReburnCount,
    pixelIssues,
    unverifiedPixelPages,
    ambiguousOcrPages,
    ...(inspectedPixelPages !== undefined ? { inspectedPixelPages } : {}),
    visuallyOccludedProtectedTokens: burned.visuallyOccludedProtectedTokens,
    inputAmountReads: obligations.amountReads,
    burnedTokenKeys: burnedKeys,
    pageTransforms: burned.pageTransforms,
    emittedTokenBoxes: burned.emittedTokenBoxes,
    pageRuleSegmentsByPage: new Map(pages.filter((p) => (p.ruleSegments?.length ?? 0) > 0).map((p) => [p.pageIndex, p.ruleSegments!])),
    ocrPages: new Set(ocrOutcome.ocrPages),
  });

  const counts = emptyCountsByCategory();
  for (const s of finalSpans) counts[s.category] += 1;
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
  for (const [index, c] of coverage.entries()) {
    if (ambiguousPages.has(c.pageIndex)) coverage[index] = { ...c, ambiguousFields: true };
  }

  const publicBoxes = toPublicBoxes(finalSpans, pages);
  const formFloorMisses = evaluateFormMinimums(formsByPage, publicBoxes, formTypesDetected, counts);
  const mergedDecodeErrorPages = [...new Set([...imageDecodeErrorPages, ...burned.imageDecodeFailedPages])].sort(
    (a, b) => a - b,
  );

  const report: Omit<RedactionReport, 'assurance'> = {
    pageCount: pages.length,
    ocrPages: ocrOutcome.ocrPages,
    imageOnlyUnscannedPages: ocrOutcome.imageOnlyUnscannedPages,
    nerUsed,
    nerStatus,
    redactEin,
    formTypesDetected,
    formsByPage,
    formFloorMisses,
    countsByCategory: counts,
    totalRedactions,
    boxes: publicBoxes,
    protectedTokenCount: allProtected.length,
    rejectedProtectedCount,
    droppedHiddenTokenCount: burned.droppedHiddenTokenCount,
    ledger,
    coverage,
    selfAudit,
    warnings,
  };

  return finalizeRedaction(burned, report, {
    imageDecodeErrorPages: mergedDecodeErrorPages,
    documentInspectFailed,
    hasXfa,
    checkInk: checkInkPassed,
  });
}
