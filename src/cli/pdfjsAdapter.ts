import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { extractPagesWithPdfjs, type PdfJsModuleLike } from '../core/pdfjsExtract.ts';
import type { CanvasAdapter, CanvasSurface, PageData, PdfExtractorAdapter } from '../core/types.ts';
import { NodeCanvasSurface } from './canvasAdapter.ts';

const require = createRequire(import.meta.url);
const PDFJS_ROOT = dirname(require.resolve('pdfjs-dist/package.json'));

function localPdfjsResourceOptions(): Record<string, unknown> {
  return {
    useSystemFonts: true,
    wasmUrl: `${join(PDFJS_ROOT, 'wasm')}/`,
    standardFontDataUrl: `${join(PDFJS_ROOT, 'standard_fonts')}/`,
    cMapUrl: `${join(PDFJS_ROOT, 'cmaps')}/`,
    cMapPacked: true,
  };
}

// A fresh PDF.js task transfers its input. For a single page of a large
// statement, copy only the ranges PDF.js actually requests.
class LocalRanges extends pdfjs.PDFDataRangeTransport {
  private readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    super(bytes.length, null, true);
    this.bytes = bytes;
  }

  override requestDataRange(begin: number, end: number): void {
    queueMicrotask(() => this.onDataRange(begin, new Uint8Array(this.bytes.subarray(begin, end))));
  }
}

/**
 * Node pdfjs-dist adapter: delegates extraction to shared core `extractPagesWithPdfjs`
 * and always renders pages through pdf.js onto `NodeCanvasSurface` with local wasm/cmaps/fonts.
 */
export class NodePdfJsAdapter implements PdfExtractorAdapter {
  public async extractPages(pdfBytes: Uint8Array): Promise<readonly PageData[]> {
    // pdfjs-dist legacy module implements getDocument/Util/OPS matching PdfJsModuleLike.
    return extractPagesWithPdfjs(
      pdfjs as unknown as PdfJsModuleLike,
      pdfBytes,
      localPdfjsResourceOptions(),
    );
  }

  public async renderPageToSurface(
    pdfBytes: Uint8Array,
    pageIndex: number,
    dpi: number,
    maxDimensionPx: number,
    canvasAdapter: CanvasAdapter,
    _preferNativeRaster = false,
  ): Promise<{
    readonly surface: CanvasSurface;
    readonly scale: number;
    readonly scaleX?: number;
    readonly scaleY?: number;
    readonly pageWidth: number;
    readonly pageHeight: number;
  }> {
    const loadingTask = pdfjs.getDocument({
      ...(pdfBytes.length > 2 ** 20
        ? { range: new LocalRanges(pdfBytes), disableStream: true, disableAutoFetch: true }
        : { data: new Uint8Array(pdfBytes) }),
      ...localPdfjsResourceOptions(),
      verbosity: 0,
    });

    try {
      const pdf = await loadingTask.promise;
      const page = await pdf.getPage(pageIndex + 1);
      const baseVp = page.getViewport({ scale: 1.0 });
      const rawScale = dpi / 72;
      const maxDim = Math.max(baseVp.width, baseVp.height, 1);
      const clampedScale = Math.min(rawScale, maxDimensionPx / maxDim);
      const viewport = page.getViewport({ scale: clampedScale });

      const surface = canvasAdapter.createSurface(viewport.width, viewport.height);
      if (!(surface instanceof NodeCanvasSurface)) {
        throw new Error('NodePdfJsAdapter requires NodeCanvasAdapter / NodeCanvasSurface.');
      }

      const renderParams: Record<string, unknown> = {
        canvasContext: surface.ctx,
        viewport,
        canvas: surface.canvas,
      };
      // pdfjs-dist legacy Node build accepts @napi-rs/canvas contexts while its .d.ts targets DOM CanvasRenderingContext2D.
      try {
        await page.render(renderParams as Parameters<typeof page.render>[0]).promise;
      } catch (error) {
        surface.dispose();
        throw error;
      } finally {
        page.cleanup();
      }

      return {
        surface,
        scale: clampedScale,
        scaleX: clampedScale,
        scaleY: clampedScale,
        pageWidth: baseVp.width,
        pageHeight: baseVp.height,
      };
    } finally {
      await loadingTask.destroy();
    }
  }
}
