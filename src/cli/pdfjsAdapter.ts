import {
  computeRasterImageCoverage,
  computeVectorOutlinedGlyphStats,
  extractAnnotationItems,
} from '../core/annotations.ts';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { splitRawTextItemsToWordTokens, type RawTextItem } from '../core/geometry.ts';
import type { CanvasAdapter, CanvasSurface, PageData, PdfExtractorAdapter } from '../core/types.ts';
import { loadNodeCanvasModule, NodeCanvasSurface } from './canvasAdapter.ts';

function isTextItem(item: unknown): item is {
  readonly str: string;
  readonly width: number;
  readonly height: number;
  readonly transform: readonly number[];
} {
  if (typeof item !== 'object' || item === null) return false;
  return 'str' in item && typeof item.str === 'string' && 'transform' in item && Array.isArray(item.transform);
}

/** Decodes PDF ASCII85Decode stream bytes (used by ReportLab/Pillow scanned PDFs wrapping DCTDecode JPEGs). */
function decodeAscii85(bytes: Uint8Array): Buffer {
  const out: number[] = [];
  let tuple = 0;
  let count = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const ch = bytes[i] ?? 0;
    if (ch === 126) break; // '~' end marker
    if (ch <= 32) continue;
    if (ch === 122 && count === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    tuple = tuple * 85 + (ch - 33);
    count += 1;
    if (count === 5) {
      out.push((tuple >>> 24) & 255, (tuple >>> 16) & 255, (tuple >>> 8) & 255, tuple & 255);
      tuple = 0;
      count = 0;
    }
  }
  if (count > 1) {
    for (let i = count; i < 5; i += 1) tuple = tuple * 85 + 84;
    for (let i = 0; i < count - 1; i += 1) out.push((tuple >>> (24 - i * 8)) & 255);
  }
  return Buffer.from(out);
}

function getFilterNames(rawStream: PDFRawStream): string[] {
  const filter = rawStream.dict.get(PDFName.of('Filter'));
  if (filter instanceof PDFName) return [filter.asString()];
  if (filter instanceof PDFArray) {
    const names: string[] = [];
    for (let i = 0; i < filter.size(); i += 1) {
      const item = filter.get(i);
      if (item instanceof PDFName) names.push(item.asString());
    }
    return names;
  }
  return [];
}

/**
 * For single-JPEG scanned pages (zero vector text, zero PDF rotation), decodes the embedded JPEG
 * directly with native libjpeg-turbo (@napi-rs/canvas loadImage) at its exact native pixel size.
 * Avoids pdfjs JS-IDCT blur and fractional resampling on 6pt tilted scans while still burning
 * redaction bars onto a brand-new canvas and emitting a fresh zero-metadata PNG page.
 */
async function tryRenderSingleNativeJpegPage(
  pdfBytes: Uint8Array,
  pageIndex: number,
  dpi: number,
  maxDimensionPx: number,
  canvasAdapter: CanvasAdapter,
): Promise<{
  readonly surface: CanvasSurface;
  readonly scale: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly pageWidth: number;
  readonly pageHeight: number;
} | null> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(pdfBytes);
  } catch {
    return null;
  }
  const page = doc.getPage(pageIndex);
  if (page === undefined || page.getRotation().angle !== 0) return null;
  const media = page.getMediaBox();
  const crop = page.getCropBox();
  if (
    Math.abs(crop.x - media.x) > 0.5 ||
    Math.abs(crop.y - media.y) > 0.5 ||
    Math.abs(crop.width - media.width) > 0.5 ||
    Math.abs(crop.height - media.height) > 0.5
  ) {
    return null;
  }
  const resources = page.node.Resources();
  const xobjs = resources?.lookup(PDFName.of('XObject'));
  if (!(xobjs instanceof PDFDict)) return null;
  const keys = xobjs.keys();
  if (keys.length !== 1) return null;
  const firstKey = keys[0];
  if (firstKey === undefined) return null;
  const stream = xobjs.lookup(firstKey);
  if (!(stream instanceof PDFRawStream)) return null;

  const subtype = stream.dict.get(PDFName.of('Subtype'));
  if (!(subtype instanceof PDFName) || subtype.asString() !== '/Image') return null;

  const filters = getFilterNames(stream);
  let jpegBuf: Buffer | null = null;
  if (filters.length === 1 && filters[0] === '/DCTDecode') {
    jpegBuf = Buffer.from(stream.contents.buffer, stream.contents.byteOffset, stream.contents.byteLength);
  } else if (filters.length === 2 && filters[0] === '/ASCII85Decode' && filters[1] === '/DCTDecode') {
    jpegBuf = decodeAscii85(stream.contents);
  }
  if (jpegBuf === null) return null;

  const canvasMod = await loadNodeCanvasModule();
  const img = await canvasMod.loadImage(jpegBuf);
  if (img.width < 100 || img.height < 100 || img.width > maxDimensionPx || img.height > maxDimensionPx) {
    return null;
  }

  const pageWidth = page.getWidth();
  const pageHeight = page.getHeight();
  const targetLongPx = Math.min(maxDimensionPx, Math.round(Math.max(pageWidth, pageHeight) * (dpi / 72)));
  const nativeLongPx = Math.max(img.width, img.height);
  const upscale = dpi >= 280 && nativeLongPx < 1600 && targetLongPx > nativeLongPx ? Math.min(targetLongPx / nativeLongPx, maxDimensionPx / nativeLongPx) : 1;
  const targetW = Math.round(img.width * upscale);
  const targetH = Math.round(img.height * upscale);
  const surface = canvasAdapter.createSurface(targetW, targetH);
  if (!(surface instanceof NodeCanvasSurface)) return null;
  surface.ctx.drawImage(img, 0, 0, targetW, targetH);

  const scaleX = targetW / Math.max(pageWidth, 1);
  const scaleY = targetH / Math.max(pageHeight, 1);
  return {
    surface,
    scale: (scaleX + scaleY) * 0.5,
    scaleX,
    scaleY,
    pageWidth,
    pageHeight,
  };
}

/**
 * Node pdfjs-dist adapter: extracts per-word top-left PDF-point tokens and renders pages onto NodeCanvasSurface.
 */
export class NodePdfJsAdapter implements PdfExtractorAdapter {
  public async extractPages(pdfBytes: Uint8Array): Promise<readonly PageData[]> {
    const dataCopy = new Uint8Array(pdfBytes);
    const loadingTask = pdfjs.getDocument({
      data: dataCopy,
      useSystemFonts: true,
      verbosity: 0,
    });

    try {
      const pdf = await loadingTask.promise;
      const pages: PageData[] = [];

      for (let pageNum = 1; pageNum <= pdf.numPages; pageNum += 1) {
        const page = await pdf.getPage(pageNum);
        const viewport = page.getViewport({ scale: 1.0 });
        const textContent = await page.getTextContent();
        const rawItems: RawTextItem[] = [];
        let rawCharCount = 0;

        for (const item of textContent.items) {
          if (!isTextItem(item)) continue;
          const trimmed = item.str.trim();
          if (trimmed.length === 0) continue;
          rawCharCount += trimmed.replace(/\s+/g, '').length;

          const tx = pdfjs.Util.transform(viewport.transform, [...item.transform]);
          const fontHeight = Math.hypot(tx[2] ?? 0, tx[3] ?? 0) || Math.hypot(tx[0] ?? 0, tx[1] ?? 0) || Math.max(item.height, 8);
          const x = tx[4] ?? 0;
          const baselineY = tx[5] ?? 0;
          const h = Math.max(fontHeight, item.height, 6);
          const y = Math.max(0, baselineY - h * 0.85);
          const w = Math.max(item.width, fontHeight * 0.45 * item.str.length, 2);

          rawItems.push({ str: item.str, x, y, w, h, fontSize: fontHeight });
        }

        const annotations = await page.getAnnotations({ intent: 'display' });
        const annotExtracted = extractAnnotationItems(annotations, viewport);
        for (const ai of annotExtracted.items) {
          rawItems.push(ai);
          rawCharCount += ai.str.replace(/\s+/g, '').length;
        }

        const opList = await page.getOperatorList();
        const rasterInfo = computeRasterImageCoverage(
          opList.fnArray,
          opList.argsArray,
          pdfjs.OPS,
          viewport.width,
          viewport.height,
        );

        const tokens = splitRawTextItemsToWordTokens(rawItems, pageNum - 1);
        const vectorInfo = computeVectorOutlinedGlyphStats(
          opList.fnArray,
          opList.argsArray,
          pdfjs.OPS,
          viewport.transform,
          tokens,
        );
        pages.push({
          pageIndex: pageNum - 1,
          width: viewport.width,
          height: viewport.height,
          tokens,
          rawCharCount,
          isImageOnly: rawCharCount < 10,
          ocrUsed: false,
          hasRasterImages: rasterInfo.hasRasterImages,
          rasterImageCoverage: rasterInfo.coverage,
          hasOpaqueAnnotations: annotExtracted.hasOpaqueAnnotations,
          hasVectorOutlinedText: vectorInfo.hasVectorOutlinedText,
          useNativeRaster:
            tokens.length === 0 &&
            !annotExtracted.hasOpaqueAnnotations &&
            !vectorInfo.hasVectorOutlinedText &&
            page.rotate === 0 &&
            rasterInfo.isSingleFullPageImage,
        });
      }

      return pages;
    } finally {
      await loadingTask.destroy();
    }
  }

  public async renderPageToSurface(
    pdfBytes: Uint8Array,
    pageIndex: number,
    dpi: number,
    maxDimensionPx: number,
    canvasAdapter: CanvasAdapter,
    preferNativeRaster = false,
  ): Promise<{
    readonly surface: CanvasSurface;
    readonly scale: number;
    readonly scaleX?: number;
    readonly scaleY?: number;
    readonly pageWidth: number;
    readonly pageHeight: number;
  }> {
    if (preferNativeRaster) {
      const native = await tryRenderSingleNativeJpegPage(pdfBytes, pageIndex, dpi, maxDimensionPx, canvasAdapter);
      if (native !== null) return native;
    }

    const dataCopy = new Uint8Array(pdfBytes);
    const loadingTask = pdfjs.getDocument({
      data: dataCopy,
      useSystemFonts: true,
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
      // pdfjs-dist legacy Node build accepts @napi-rs/canvas contexts while its .d.ts types target browser DOM CanvasRenderingContext2D.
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
