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

// PDF.js 6.3.289 converts RGB in 16-row strips. Its scalar tail starts
// at a strip-relative offset but stops at an absolute one, repeatedly
// traversing earlier rows. Expand one large, packed RGB scan in a single
// pass before paint. PDF.js still decodes, transforms and draws the image.
function expandRgbScan(page: pdfjs.PDFPageProxy): boolean {
  for (const [, image] of page.objs) {
    if (image?.kind !== pdfjs.ImageKind.RGB_24BPP || image.bitmap) continue;
    const { width, height, data } = image;
    const count = width * height;
    if (
      !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width <= 0 || height < 256 || count > 4096 * 4096 || count % 4 !== 0 ||
      !(data instanceof Uint8Array || data instanceof Uint8ClampedArray) ||
      data.byteOffset !== 0 || data.length !== count * 3
    ) continue;
    const rgba = new Uint8ClampedArray(count * 4);
    for (let i = 0, j = 0; i < data.length; i += 3, j += 4) {
      rgba[j] = data[i]!;
      rgba[j + 1] = data[i + 1]!;
      rgba[j + 2] = data[i + 2]!;
      rgba[j + 3] = 255;
    }
    image.data = rgba;
    image.kind = pdfjs.ImageKind.RGBA_32BPP;
    return true;
  }
  return false;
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
    readonly imageDecodeFailed?: boolean;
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
      let imageDecodeFailed = false;
      // pdfjs-dist legacy Node build accepts @napi-rs/canvas contexts while its .d.ts targets DOM CanvasRenderingContext2D.
      try {
        const task = page.render(renderParams as Parameters<typeof page.render>[0]);
        let expanded = false;
        task.onContinue = (resume: () => void) => {
          if (!expanded) expanded = expandRgbScan(page);
          resume();
        };
        await task.promise;

        // Parity with BrowserPdfJsAdapter: inspect painted image XObjects after render so
        // corrupt/undecodable streams fail closed with `IMAGE_DECODE_FAILED`.
        try {
          const opList = await page.getOperatorList();
          const imgOp = pdfjs.OPS.paintImageXObject;
          const objs = page.objs as { has(n: string): boolean; get(n: string): unknown } | undefined;
          const commonObjs = page.commonObjs as { has(n: string): boolean; get(n: string): unknown } | undefined;
          for (let oi = 0; oi < opList.fnArray.length; oi += 1) {
            if (opList.fnArray[oi] !== imgOp) continue;
            const args = opList.argsArray[oi];
            if (!Array.isArray(args) || typeof args[0] !== 'string') continue;
            const objId = args[0];
            if (
              (objs !== undefined && objs.has(objId) && objs.get(objId) === null) ||
              (commonObjs !== undefined && commonObjs.has(objId) && commonObjs.get(objId) === null)
            ) {
              imageDecodeFailed = true;
              break;
            }
          }
        } catch {
          imageDecodeFailed = true;
        }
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
        ...(imageDecodeFailed ? { imageDecodeFailed: true } : {}),
      };
    } finally {
      await loadingTask.destroy();
    }
  }
}
