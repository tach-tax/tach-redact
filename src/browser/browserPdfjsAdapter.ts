import * as pdfjs from 'pdfjs-dist';
import { extractPagesWithPdfjs, type PdfJsModuleLike } from '../core/pdfjsExtract.ts';
import type { CanvasAdapter, CanvasSurface, PageData, PdfExtractorAdapter } from '../core/types.ts';
import { BrowserCanvasSurface } from './browserCanvasAdapter.ts';

class OffscreenCanvasFactory {
  public create(width: number, height: number): { canvas: OffscreenCanvas; context: OffscreenCanvasRenderingContext2D } {
    const w = Math.max(1, Math.ceil(width));
    const h = Math.max(1, Math.ceil(height));
    const canvas = new OffscreenCanvas(w, h);
    const context = canvas.getContext('2d');
    if (context === null) throw new Error('OffscreenCanvasFactory failed to acquire 2D context.');
    return { canvas, context };
  }

  public reset(
    canvasAndContext: { canvas: OffscreenCanvas | null; context: OffscreenCanvasRenderingContext2D | null },
    width: number,
    height: number,
  ): void {
    if (canvasAndContext.canvas === null) return;
    canvasAndContext.canvas.width = Math.max(1, Math.ceil(width));
    canvasAndContext.canvas.height = Math.max(1, Math.ceil(height));
  }

  public destroy(canvasAndContext: { canvas: OffscreenCanvas | null; context: OffscreenCanvasRenderingContext2D | null }): void {
    if (canvasAndContext.canvas !== null) {
      canvasAndContext.canvas.width = 0;
      canvasAndContext.canvas.height = 0;
    }
    canvasAndContext.canvas = null;
    canvasAndContext.context = null;
  }
}

export interface BrowserPdfJsAdapterOptions {
  /** Self-hosted PDF.js worker URL when not running with globalThis.pdfjsWorker pre-bound. */
  readonly workerSrc?: string;
}

/**
 * Browser / WebWorker pdfjs-dist adapter: delegates extraction to shared core `extractPagesWithPdfjs`
 * and always renders pages through pdf.js onto `BrowserCanvasSurface` with zero CDN fetches (P1-3, P1-9).
 */
export class BrowserPdfJsAdapter implements PdfExtractorAdapter {
  public constructor(options: BrowserPdfJsAdapterOptions = {}) {
    if (options.workerSrc !== undefined && options.workerSrc.length > 0) {
      pdfjs.GlobalWorkerOptions.workerSrc = options.workerSrc;
    }
  }

  public async extractPages(pdfBytes: Uint8Array): Promise<readonly PageData[]> {
    // pdfjs-dist browser module implements getDocument/Util/OPS matching PdfJsModuleLike.
    return extractPagesWithPdfjs(pdfjs as unknown as PdfJsModuleLike, pdfBytes, {
      useSystemFonts: true,
      disableFontFace: true,
      ...(typeof OffscreenCanvas !== 'undefined' ? { CanvasFactory: OffscreenCanvasFactory } : {}),
    });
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
    const dataCopy = new Uint8Array(pdfBytes);
    const loadingTask = pdfjs.getDocument({
      data: dataCopy,
      verbosity: 0,
      useSystemFonts: true,
      disableFontFace: true,
      ...(typeof OffscreenCanvas !== 'undefined' ? { CanvasFactory: OffscreenCanvasFactory } : {}),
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
      if (!(surface instanceof BrowserCanvasSurface)) {
        throw new Error('BrowserPdfJsAdapter requires BrowserCanvasAdapter / BrowserCanvasSurface.');
      }

      const renderParams: Record<string, unknown> = {
        canvasContext: surface.ctx,
        viewport,
        canvas: surface.canvas,
      };
      // pdfjs-dist v6 accepts OffscreenCanvas/OffscreenCanvasRenderingContext2D at runtime while its .d.ts targets HTMLCanvasElement.
      await page.render(renderParams as Parameters<typeof page.render>[0]).promise;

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
