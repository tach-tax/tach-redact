import { createNodeAdapters, NodePdfJsAdapter } from '../../src/cli/index.ts';
import { burnAndRebuildPdf } from '../../src/core/burn.ts';
import { freezePreservationObligations } from '../../src/core/ledger.ts';
import { detectNerSpans } from '../../src/core/ner.ts';
import { enrichPagesWithOcr } from '../../src/core/ocr.ts';
import { detectPatternSpans } from '../../src/core/patterns.ts';
import {
  detectRepeatedHeaderFooterSpans,
  expandTiltedOcrNames,
  propagateDocumentWide,
  recoverNamesAboveStreetAddresses,
  recoverStreetAddressesBelowNames,
} from '../../src/core/propagate.ts';
import { detectProtectedSpans, enforceZeroCorruption } from '../../src/core/protect.ts';
import { collectIssuerOwnedTokenIndices, inspectSpatialFields } from '../../src/core/spatial.ts';
import { asOcrEngine } from '../../src/core/tesseractEngine.ts';
import { UnigramTokenizer } from '../../src/core/tokenizer.ts';
import type { OcrMode, PipelineAdapters, RedactionSpan } from '../../src/core/types.ts';

/**
 * Test-only inspection helper for legacy detector/protection/burn unit tests that intentionally
 * disable NER or pixel verification (where production `redactPdf` rightly withholds `pdfBytes`
 * on `privacyUncertain: true` review). Calls only real exported core stages with zero production flags.
 */
export async function burnForTestInspection(
  sourcePdfBytes: Uint8Array,
  opts: {
    readonly redactEin?: boolean;
    readonly ocrMode?: OcrMode;
    readonly enableNer?: boolean;
    readonly ocrEngine?: 'tesseract' | 'paddle';
    readonly adapters?: PipelineAdapters;
  } = {},
): Promise<{ readonly pdfBytes: Uint8Array; readonly redactedText: string; readonly extractedText: string }> {
  const redactEin = opts.redactEin ?? false;
  const ocrMode = opts.ocrMode ?? 'auto';
  const enableNer = opts.enableNer ?? false;
  const managed = opts.adapters
    ? null
    : await createNodeAdapters({
        redactEin,
        ocrMode,
        enableNer,
        ocrEngine: opts.ocrEngine ?? 'tesseract',
        verifyOutputPixels: false,
      });
  const adapters = opts.adapters ?? managed!.adapters;
  try {
    const engine = adapters.ocrEngine ?? (adapters.ocr && asOcrEngine(adapters.ocr));
    const rawPages = await adapters.pdf.extractPages(sourcePdfBytes);
    const { pages } = await enrichPagesWithOcr(
      sourcePdfBytes,
      rawPages,
      ocrMode,
      adapters.pdf,
      adapters.canvas,
      engine,
    );
    const obligations = freezePreservationObligations(pages, { redactEin });
    const allProtected = pages.flatMap((p) => detectProtectedSpans(p));
    const pageTokensByPage = new Map(pages.map((p) => [p.pageIndex, p.tokens]));
    const issuerTokensByPage = new Map(pages.map((p) => [p.pageIndex, collectIssuerOwnedTokenIndices(p, redactEin)]));

    const rawCandidates: RedactionSpan[] = [];
    let bc = 0;
    for (const page of pages) {
      rawCandidates.push(...detectPatternSpans(page, { redactEin }));
      rawCandidates.push(...inspectSpatialFields(page, { redactEin }).spans);
      for (const bb of page.barcodeBoxes ?? []) {
        rawCandidates.push({
          id: `bc_p${page.pageIndex}_${bc++}`,
          page: page.pageIndex,
          category: 'BARCODE',
          bbox: bb,
          confidence: 0.92,
          source: 'barcode',
          tokenIndices: [],
        });
      }
    }
    if (enableNer && adapters.ner !== undefined) {
      const tok = new UnigramTokenizer(adapters.ner.tokenizerJson, 256, 32);
      for (const page of pages) {
        rawCandidates.push(...(await detectNerSpans(page, adapters.ner, tok, issuerTokensByPage.get(page.pageIndex))));
      }
    }
    for (const page of pages) {
      const iss = issuerTokensByPage.get(page.pageIndex) ?? new Set<number>();
      rawCandidates.push(...expandTiltedOcrNames(page, rawCandidates, iss));
      rawCandidates.push(...recoverNamesAboveStreetAddresses(page, rawCandidates, iss));
      rawCandidates.push(...recoverStreetAddressesBelowNames(page, rawCandidates, iss));
    }
    rawCandidates.push(...detectRepeatedHeaderFooterSpans(pages));

    const pre = enforceZeroCorruption(rawCandidates, allProtected, pageTokensByPage);
    const prop = propagateDocumentWide(pages, pre.accepted);
    const post = enforceZeroCorruption(prop, allProtected, pageTokensByPage);
    const spans = [...pre.accepted, ...post.accepted];

    const burned = await burnAndRebuildPdf(
      sourcePdfBytes,
      pages,
      spans,
      allProtected,
      adapters.pdf,
      adapters.canvas,
      true,
      obligations.frozenValueKeys,
    );
    const pdf = new NodePdfJsAdapter();
    const outPages = await pdf.extractPages(burned.pdfBytes);
    const extractedText = outPages.map((p) => p.tokens.map((t) => t.str).join(' ')).join('\n');
    return { pdfBytes: burned.pdfBytes, redactedText: burned.redactedText, extractedText };
  } finally {
    await managed?.dispose();
  }
}
