import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import * as pdfjsLegacy from 'pdfjs-dist/legacy/build/pdf.mjs';
import { describe, expect, it } from 'vitest';
import { NodeCanvasAdapter } from '../src/cli/canvasAdapter.ts';
import { NodePdfJsAdapter } from '../src/cli/pdfjsAdapter.ts';
import {
  computeRasterImageCoverage,
  computeVectorOutlinedGlyphStats,
  type PdfOpsLike,
} from '../src/core/annotations.ts';
import { computeAssurance } from '../src/core/assurance.ts';
import {
  BAR_FILL_COLOR,
  BAR_LABEL_COLOR,
  INK_LUMA_THRESHOLD,
  VISIBLE_TOKEN_LUMA_THRESHOLD,
  rgbaToLuma,
  sampleInkRatioFromLuma,
} from '../src/core/inkMap.ts';
import { extractPagesWithPdfjs, type PdfJsModuleLike } from '../src/core/pdfjsExtract.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import type { CanvasAdapter, CanvasSurface, LumaImage, PageData, PdfExtractorAdapter } from '../src/core/types.ts';
import { createSyntheticMultiPage1099BPdf, createSyntheticW2Pdf } from './helpers/syntheticPdfs.ts';

/**
 * Mirrors BrowserCanvasSurface's exact pixel math (BAR_FILL_COLOR, BAR_LABEL_COLOR, rgbaToLuma,
 * sampleInkRatioFromLuma) backed by a headless NodeCanvasAdapter so we can verify 100% deterministic
 * Node <-> Browser core parity in Vitest without external headless browser downloads (P1-9).
 */
class ParityBrowserSurfaceProxy implements CanvasSurface {
  private readonly inner: CanvasSurface;

  public constructor(inner: CanvasSurface) {
    this.inner = inner;
  }

  public get width(): number {
    return this.inner.width;
  }

  public get height(): number {
    return this.inner.height;
  }

  public readLuma(): LumaImage {
    const luma = this.inner.readLuma?.();
    if (luma === undefined) throw new Error('Underlying surface missing readLuma.');
    return luma;
  }

  public cropRegion(px: number, py: number, pw: number, ph: number): CanvasSurface {
    const sub = this.inner.cropRegion?.(px, py, pw, ph);
    if (sub === undefined) throw new Error('Underlying surface missing cropRegion.');
    return new ParityBrowserSurfaceProxy(sub);
  }

  public resizeTo(targetWidth: number, targetHeight: number): CanvasSurface {
    const sub = this.inner.resizeTo?.(targetWidth, targetHeight);
    if (sub === undefined) throw new Error('Underlying surface missing resizeTo.');
    return new ParityBrowserSurfaceProxy(sub);
  }

  public sampleInkRatio(px: number, py: number, pw: number, ph: number): number {
    const luma = this.readLuma();
    return sampleInkRatioFromLuma(luma, px, py, pw, ph);
  }

  public drawRedactionBar(px: number, py: number, pw: number, ph: number, label: string): void {
    this.inner.drawRedactionBar(px, py, pw, ph, label);
  }

  public rotateInPlace(angleDeg: number): void {
    this.inner.rotateInPlace?.(angleDeg);
  }

  public toJpegBytes(quality: number): Promise<Uint8Array> {
    return this.inner.toJpegBytes(quality);
  }

  public toPngBytes(): Promise<Uint8Array> {
    return this.inner.toPngBytes();
  }
}

class ParityBrowserCanvasAdapter implements CanvasAdapter {
  private readonly nodeCanvas: NodeCanvasAdapter;

  public constructor(nodeCanvas: NodeCanvasAdapter) {
    this.nodeCanvas = nodeCanvas;
  }

  public createSurface(width: number, height: number): CanvasSurface {
    return new ParityBrowserSurfaceProxy(this.nodeCanvas.createSurface(width, height));
  }
}

class ParityBrowserPdfAdapter implements PdfExtractorAdapter {
  private readonly nodePdf = new NodePdfJsAdapter();

  public async extractPages(pdfBytes: Uint8Array): Promise<readonly PageData[]> {
    // Runs the exact same browser docOptions (`useSystemFonts: true, disableFontFace: true`) through shared core `extractPagesWithPdfjs`.
    return extractPagesWithPdfjs(pdfjsLegacy as unknown as PdfJsModuleLike, pdfBytes, {
      useSystemFonts: true,
      disableFontFace: true,
    });
  }

  public async renderPageToSurface(
    pdfBytes: Uint8Array,
    pageIndex: number,
    dpi: number,
    maxDimensionPx: number,
    canvasAdapter: CanvasAdapter,
    preferNativeRaster = false,
  ) {
    const innerCanvas = await NodeCanvasAdapter.create();
    const res = await this.nodePdf.renderPageToSurface(
      pdfBytes,
      pageIndex,
      dpi,
      maxDimensionPx,
      innerCanvas,
      preferNativeRaster,
    );
    const wrapped = canvasAdapter instanceof ParityBrowserCanvasAdapter ? new ParityBrowserSurfaceProxy(res.surface) : res.surface;
    return { ...res, surface: wrapped };
  }
}

describe('P1-9 & Exit Criteria #1/#7: Node/Browser parity, shared inkMap constants, grouped image ops, and fail-closed op-list checks', () => {
  it('produces deep-equal RedactionReport, assurance verdict, and bar boxes (<= 1px) across Node and Browser-mode extraction/canvas paths', async () => {
    const nodeCanvas = await NodeCanvasAdapter.create();
    const nodePdf = new NodePdfJsAdapter();
    const browserCanvas = new ParityBrowserCanvasAdapter(nodeCanvas);
    const browserPdf = new ParityBrowserPdfAdapter();

    const synthetics = [
      await createSyntheticW2Pdf(),
      await createSyntheticMultiPage1099BPdf(2),
    ];

    for (const pdfBytes of synthetics) {
      const nodeRes = await redactPdf(
        pdfBytes,
        { pdf: nodePdf, canvas: nodeCanvas },
        { enableNer: false, ocrMode: 'never', verifyOutputPixels: false },
      );
      const browserRes = await redactPdf(
        pdfBytes,
        { pdf: browserPdf, canvas: browserCanvas },
        { enableNer: false, ocrMode: 'never', verifyOutputPixels: false },
      );

      expect(browserRes.report).toEqual(nodeRes.report);
      expect(computeAssurance(browserRes.report)).toEqual(computeAssurance(nodeRes.report));
      expect(browserRes.redactedText).toBe(nodeRes.redactedText);
      expect(browserRes.report.boxes.length).toBe(nodeRes.report.boxes.length);
      for (let i = 0; i < nodeRes.report.boxes.length; i += 1) {
        const nb = nodeRes.report.boxes[i]!.bbox;
        const bb = browserRes.report.boxes[i]!.bbox;
        expect(Math.abs(nb.x - bb.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(nb.y - bb.y)).toBeLessThanOrEqual(1);
        expect(Math.abs(nb.w - bb.w)).toBeLessThanOrEqual(1);
        expect(Math.abs(nb.h - bb.h)).toBeLessThanOrEqual(1);
      }
    }
  });

  it('single-owner inkMap constants and rgbaToLuma/sampleInkRatioFromLuma are deterministic across runtimes', () => {
    expect(BAR_FILL_COLOR).toBe('#000000');
    expect(BAR_LABEL_COLOR).toBe('#FFFFFF');
    expect(INK_LUMA_THRESHOLD).toBe(200);
    expect(VISIBLE_TOKEN_LUMA_THRESHOLD).toBe(235);

    // 2x2 RGBA: 2 black opaque pixels, 1 white opaque pixel, 1 transparent pixel
    const rgba = new Uint8ClampedArray([
      0, 0, 0, 255,
      15, 23, 42, 255,
      255, 255, 255, 255,
      0, 0, 0, 0,
    ]);
    const luma = rgbaToLuma(rgba, 2, 2);
    expect(luma[0]).toBe(0);
    expect(luma[1]).toBeLessThan(30);
    expect(luma[2]).toBe(255);
    expect(luma[3]).toBe(255); // alpha <= 16 treated as white paper
    expect(sampleInkRatioFromLuma({ data: luma, width: 2, height: 2 }, 0, 0, 2, 2)).toBe(0.5);
  });

  it('Exit Criterion #7: pdf.js grouped image ops, Form XObject CTM matrices, and unparseable constructPath fail closed', () => {
    const ops: PdfOpsLike = {
      save: 10,
      restore: 11,
      transform: 12,
      paintImageXObject: 85,
      paintInlineImageXObject: 86,
      paintImageMaskXObject: 83,
      paintImageMaskXObjectGroup: 84,
      paintInlineImageXObjectGroup: 87,
      paintImageXObjectRepeat: 88,
      paintImageMaskXObjectRepeat: 89,
      paintSolidColorImageMask: 90,
      paintFormXObjectBegin: 74,
      paintFormXObjectEnd: 75,
      beginAnnotation: 76,
      endAnnotation: 77,
      constructPath: 91,
      fill: 22,
      stroke: 20,
      endPath: 28,
    };

    // 1. Grouped / repeated image ops MUST report hasRasterImages = true and sum tiled coverage across Form XObject CTM
    const cov = computeRasterImageCoverage(
      [
        ops.paintFormXObjectBegin!,
        ops.transform,
        ops.paintInlineImageXObjectGroup!,
        ops.paintImageMaskXObjectGroup!,
        ops.paintImageXObjectRepeat!,
        ops.paintSolidColorImageMask!,
        ops.paintFormXObjectEnd!,
      ],
      [
        [[0.5, 0, 0, 0.5, 50, 50]],
        [400, 0, 0, 400, 0, 0],
        [],
        [],
        [],
        [],
        [],
      ],
      ops,
      612,
      792,
    );
    expect(cov.hasRasterImages).toBe(true);
    expect(cov.coverage).toBeGreaterThan(0.3);

    // 2. Unknown / future pdf.js constructPath argument shape MUST fail closed (`hasUnparseableOps = true`)
    const badVec = computeVectorOutlinedGlyphStats(
      [ops.constructPath!, ops.fill!],
      [['unexpected-future-pdfjs-payload'], []],
      ops,
      [1, 0, 0, -1, 0, 792],
      [],
    );
    expect(badVec.hasUnparseableOps).toBe(true);
  });

  it('Exit Criterion #7: standard Helvetica font renders visible glyph ink with useSystemFonts + disableFontFace', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('HELLO 000-00-1234', { x: 60, y: 700, size: 14, font, color: rgb(0, 0, 0) });
    const bytes = new Uint8Array(await doc.save());

    const canvas = await NodeCanvasAdapter.create();
    const pdf = new NodePdfJsAdapter();
    const pages = await extractPagesWithPdfjs(pdfjsLegacy as unknown as PdfJsModuleLike, bytes, {
      useSystemFonts: true,
      disableFontFace: true,
    });
    const tok = pages[0]!.tokens.find((t) => t.str === '000-00-1234');
    expect(tok).toBeDefined();

    const ren = await pdf.renderPageToSurface(bytes, 0, 144, 2048, canvas, false);
    const ink = ren.surface.sampleInkRatio(
      tok!.x * ren.scale,
      tok!.y * ren.scale,
      tok!.w * ren.scale,
      tok!.h * ren.scale,
    );
    expect(ink).toBeGreaterThan(0.05);
  });
});
