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
  /** Optional local URL for pdf.js wasm decoders (jbig2.wasm, openjpeg.wasm, qcms_bg.wasm). */
  readonly wasmUrl?: string;
  /** Optional local URL for pdf.js standard fonts. */
  readonly standardFontDataUrl?: string;
  /** Optional local URL for pdf.js cmaps. */
  readonly cMapUrl?: string;
  /** Preloaded in-memory wasm assets keyed by filename (zero-network BinaryDataFactory for connect-src none workers). */
  readonly preloadedWasmAssets?: ReadonlyMap<string, Uint8Array>;
}

interface InMemoryBinaryDataFactoryInstance {
  readonly ['fetch']: (params: { readonly kind: string; readonly filename: string }) => Promise<Uint8Array>;
}

function createInMemoryBinaryDataFactory(
  assets: ReadonlyMap<string, Uint8Array>,
): new () => InMemoryBinaryDataFactoryInstance {
  return class InMemoryBinaryDataFactory implements InMemoryBinaryDataFactoryInstance {
    public readonly ['fetch'] = async (params: { readonly kind: string; readonly filename: string }): Promise<Uint8Array> => {
      const data = assets.get(params.filename);
      if (data === undefined) {
        throw new Error(`Missing preloaded pdf.js ${params.kind} asset "${params.filename}".`);
      }
      return new Uint8Array(data);
    };
  };
}

/**
 * Browser / WebWorker pdfjs-dist adapter: delegates extraction to shared core `extractPagesWithPdfjs`
 * and always renders pages through pdf.js onto `BrowserCanvasSurface` with zero CDN fetches.
 */
export class BrowserPdfJsAdapter implements PdfExtractorAdapter {
  private readonly wasmUrl: string | undefined;
  private readonly standardFontDataUrl: string | undefined;
  private readonly cMapUrl: string | undefined;
  private preloadedWasmAssets: ReadonlyMap<string, Uint8Array> | undefined;

  public constructor(options: BrowserPdfJsAdapterOptions = {}) {
    if (options.workerSrc !== undefined && options.workerSrc.length > 0) {
      pdfjs.GlobalWorkerOptions.workerSrc = options.workerSrc;
    }
    this.wasmUrl = options.wasmUrl;
    this.standardFontDataUrl = options.standardFontDataUrl;
    this.cMapUrl = options.cMapUrl;
    this.preloadedWasmAssets = options.preloadedWasmAssets;
  }

  public setPreloadedWasmAssets(assets: ReadonlyMap<string, Uint8Array> | undefined): void {
    this.preloadedWasmAssets = assets;
  }

  private buildDocOptions(): Record<string, unknown> {
    const opts: Record<string, unknown> = {
      useSystemFonts: true,
      disableFontFace: true,
      ...(typeof OffscreenCanvas !== 'undefined' ? { CanvasFactory: OffscreenCanvasFactory } : {}),
    };
    if (this.preloadedWasmAssets !== undefined && this.preloadedWasmAssets.size > 0) {
      opts['BinaryDataFactory'] = createInMemoryBinaryDataFactory(this.preloadedWasmAssets);
      opts['wasmUrl'] = 'in-memory://wasm/';
    } else if (this.wasmUrl !== undefined) {
      opts['wasmUrl'] = this.wasmUrl;
    }
    if (this.standardFontDataUrl !== undefined) {
      opts['standardFontDataUrl'] = this.standardFontDataUrl;
    }
    if (this.cMapUrl !== undefined) {
      opts['cMapUrl'] = this.cMapUrl;
      opts['cMapPacked'] = true;
    }
    return opts;
  }

  public async extractPages(pdfBytes: Uint8Array): Promise<readonly PageData[]> {
    const extra =
      this.preloadedWasmAssets !== undefined
        ? { availableWasmDecoders: new Set(this.preloadedWasmAssets.keys()) }
        : this.wasmUrl !== undefined
          ? {}
          : { availableWasmDecoders: null };
    // pdfjs-dist browser module implements getDocument/Util/OPS matching PdfJsModuleLike.
    return extractPagesWithPdfjs(pdfjs as unknown as PdfJsModuleLike, pdfBytes, this.buildDocOptions(), extra);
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
    readonly imageDecodeFailed?: boolean;
  }> {
    const dataCopy = new Uint8Array(pdfBytes);
    const loadingTask = pdfjs.getDocument({
      data: dataCopy,
      verbosity: 0,
      ...this.buildDocOptions(),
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

      // Verify after page.render() whether any painted image XObject resolved to null (decode failure).
      let imageDecodeFailed = false;
      try {
        const opList = await page.getOperatorList();
        const imgOp = pdfjs.OPS.paintImageXObject;
        for (let oi = 0; oi < opList.fnArray.length; oi += 1) {
          if (opList.fnArray[oi] !== imgOp) continue;
          const args = opList.argsArray[oi];
          if (!Array.isArray(args) || typeof args[0] !== 'string') continue;
          const objId = args[0];
          const objs = page.objs as { has(n: string): boolean; get(n: string): unknown } | undefined;
          const commonObjs = page.commonObjs as { has(n: string): boolean; get(n: string): unknown } | undefined;
          if ((objs !== undefined && objs.has(objId) && objs.get(objId) === null) ||
              (commonObjs !== undefined && commonObjs.has(objId) && commonObjs.get(objId) === null)) {
            imageDecodeFailed = true;
            break;
          }
        }
      } catch {
        // Fail closed if post-render image inspection throws, matching NodePdfJsAdapter.
        imageDecodeFailed = true;
      }

      return {
        surface,
        scale: clampedScale,
        scaleX: clampedScale,
        scaleY: clampedScale,
        pageWidth: baseVp.width,
        pageHeight: baseVp.height,
        ...(imageDecodeFailed ? { imageDecodeFailed: true } : {}),
      };
    } finally {
      await loadingTask.destroy();
    }
  }
}
