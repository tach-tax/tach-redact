import { degrees, drawImage, PDFDocument } from 'pdf-lib';
import { OPS, Util } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { expect, it, vi } from 'vitest';
import { NodeCanvasAdapter, NodePdfJsAdapter } from '../src/cli/index.ts';
import { detectorInput } from '../src/core/dbNet.ts';
import { extractPagesWithPdfjs, type PdfJsModuleLike } from '../src/core/pdfjsExtract.ts';

it('releases PDF.js image objects before opening the next page, and destroys the task on error', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const released: number[] = [];
  const destroy = vi.fn(async () => {});
  const engine: PdfJsModuleLike = {
    OPS, Util,
    getDocument: () => ({
      destroy,
      promise: Promise.resolve({
        numPages: 4,
        async getPage(n) {
          expect(released.length).toBe(n - 1);
          if (n === 4) throw new Error('page unavailable');
          return {
            cleanup: () => { released.push(n); return true; },
            getViewport: () => ({ width: 300, height: 200, transform: [1, 0, 0, -1, 0, 200] }),
            getTextContent: async () => ({ items: [] }),
            getAnnotations: async () => [],
            getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
          };
        },
      }),
    }),
  };
  await expect(extractPagesWithPdfjs(engine, await pdf.save())).rejects.toThrow('page unavailable');
  expect(released).toEqual([1, 2, 3]);
  expect(destroy).toHaveBeenCalledOnce();
});

it('renders a selected page without transferring the full statement or adding a fractional edge pixel', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([432, 360]).drawText('Statement');
  // Unrelated stream, uncompressed and never needed to render the page.
  pdf.context.register(pdf.context.stream(new Uint8Array(2 ** 21)));
  const bytes = await pdf.save();
  const ranges = vi.spyOn(bytes, 'subarray');
  const canvas = await NodeCanvasAdapter.create();
  const { surface } = await new NodePdfJsAdapter().renderPageToSurface(bytes, 0, 300, 4096, canvas);
  try {
    expect(surface.width).toBe(1800);
    expect(surface.height).toBe(1500);
    expect(surface.readLuma!().data.some(v => v < 100)).toBe(true);
    expect(bytes.length).toBeGreaterThan(2 ** 21);
    expect(ranges.mock.calls.length).toBeGreaterThan(0);
    for (const [start, end] of ranges.mock.calls) expect(end! - start!).toBeLessThan(bytes.length);
  } finally {
    surface.dispose?.();
    ranges.mockRestore();
  }
});

it('bounds detector activation size on square scans while preserving independent projection scales', () => {
  const width = 1425, height = 1460;
  const image = { width, height, stride: width * 4, data: new Uint8ClampedArray(width * height * 4) };
  const input = detectorInput(image, 'fullPage');
  expect(input.width).toBe(960);
  expect(input.width * input.sx).toBeCloseTo(width);
  expect(input.height * input.sy).toBeCloseTo(height);
});

it('keeps sparse verification at full detail on elongated scans within the short-side budget', () => {
  const width = 1920, height = 960;
  const image = { width, height, stride: width * 4, data: new Uint8ClampedArray(width * height * 4) };
  expect(detectorInput(image, 'fullPage')).toMatchObject({ width: 1536, height: 768 });
  expect(detectorInput(image, 'sparse')).toMatchObject({ width, height });
});

it('preserves every RGB sample across PDF.js strips including the last partial strip', async () => {
  const width = 192, height = 269;
  const rgb = Uint8Array.from({ length: width * height * 3 }, (_, i) => (i * 37 + Math.floor(i / 256)) % 256);
  const doc = await PDFDocument.create();
  const page = doc.addPage([width, height]);
  const image = doc.context.flateStream(rgb, {
    Type: 'XObject', Subtype: 'Image', Width: width, Height: height, BitsPerComponent: 8, ColorSpace: 'DeviceRGB',
  });
  const name = page.node.newXObject('Scan', doc.context.register(image));
  page.pushOperators(...drawImage(name, {
    x: 0, y: 0, width, height, rotate: degrees(0), xSkew: degrees(0), ySkew: degrees(0),
  }));
  const canvas = await NodeCanvasAdapter.create();
  const { surface } = await new NodePdfJsAdapter().renderPageToSurface(await doc.save(), 0, 72, 4096, canvas);
  try {
    const expected = Buffer.from(Uint8Array.from({ length: width * height * 4 }, (_, i) =>
      i % 4 === 3 ? 255 : rgb[i - Math.floor(i / 4)]!));
    expect(expected.equals(Buffer.from(surface.readRgba!()))).toBe(true);
  } finally {
    surface.dispose?.();
  }
});
