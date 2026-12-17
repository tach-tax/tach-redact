import { describe, expect, it } from 'vitest';
import { NodeCanvasAdapter } from '../src/cli/canvasAdapter.ts';
import {
  enrichPagesWithOcr,
  fromLegacyOcrAdapter,
  orchestrateRegionOcr,
  type OcrAdapter,
  type OcrEngine,
  type OcrScope,
  type PageData,
  type PixelImage,
  verifyOutputPixels,
} from '../src/core/index.ts';

const canvas = await NodeCanvasAdapter.create();
const word = { text: 'Example', confidence: 96, x0: 5, y0: 10, x1: 25, y1: 20 };

describe('OCR coordinates', () => {
  it('undoes a legacy crop rotation before applying the crop origin exactly once', async () => {
    const surface = canvas.createSurface(200, 100);
    const legacy: OcrAdapter = {
      recognizePage: async () => ({ words: [word], rotationDeg: 90, uprightWidth: 40, uprightHeight: 80 }),
    };
    try {
      const results = await orchestrateRegionOcr(legacy, surface, 2, 2, [
        { x: 20, y: 10, w: 40, h: 20 },
      ], new Map());
      expect(results[0]!.words[0]).toMatchObject({ x0: 50, y0: 35, x1: 60, y1: 55 });
    } finally {
      surface.dispose();
    }
  });
});

const image: PixelImage = { width: 80, height: 40, data: new Uint8ClampedArray(324 * 40), stride: 324 };

describe('Semantic OCR engine', () => {
  it.each([
    [0, 5, 10, 25, 20],
    [90, 10, 15, 20, 35],
    [180, 55, 20, 75, 30],
    [270, 60, 5, 70, 25],
  ] as const)('returns input pixels after %i degrees of internal rotation', async (rotationDeg, x0, y0, x1, y1) => {
    const swapped = rotationDeg === 90 || rotationDeg === 270;
    const engine = fromLegacyOcrAdapter({
      async recognizePage(bytes, width, height) {
        expect([width, height]).toEqual([80, 40]);
        expect([...bytes.slice(0, 4)]).toEqual([137, 80, 78, 71]);
        return { words: [word], rotationDeg, uprightWidth: swapped ? 40 : 80, uprightHeight: swapped ? 80 : 40 };
      },
    });
    for (const scope of ['fullPage', 'region', 'sparse'] as const) {
      const { runs, orientation } = await engine.recognize(image, 200, scope);
      expect(orientation).toBe(rotationDeg);
      expect(runs).toEqual([{ ...word, x0, y0, x1, y1 }]);
    }
    await engine.dispose();
  });

  it('supports array-only adapters, uses semantic passes and releases the adapter once', async () => {
    const calls: number[] = [];
    let disposed = 0;
    const engine: OcrEngine = fromLegacyOcrAdapter({
      async recognizePage() { calls.push(0); return [word]; },
      async recognizePng(_bytes, mode, dpi) {
        expect(dpi).toBe(240);
        calls.push(mode);
        return [word];
      },
      async dispose() { disposed++; },
    });
    for (const scope of ['fullPage', 'sparse', 'region'] as const) {
      expect((await engine.recognize(image, 240, scope)).runs).toEqual([word]);
    }
    expect(calls).toEqual([0, 11, 6, 11]);
    await engine.dispose();
    await engine.dispose();
    expect(disposed).toBe(1);
    await expect(engine.recognize(image, 240, 'region')).rejects.toThrow(/disposed/);
  });

  it('reads every crop and verifies output from RGBA without invoking PNG encoding', async () => {
    const scopes: OcrScope[] = [];
    const engine: OcrEngine = {
      async recognize(input, dpi, scope) {
        expect(input.data.length).toBe(input.stride * input.height);
        expect(input.data[0]).toBe(255);
        expect(dpi).toBe(200);
        scopes.push(scope);
        return { orientation: 0, runs: [word] };
      },
      async dispose() {},
    };
    const surface = canvas.createSurface(180, 60);
    surface.toPngBytes = async () => { throw new Error('Unexpected PNG'); };
    try {
      const results = await orchestrateRegionOcr(engine, surface, 1, 1, [
        { x: 0, y: 0, w: 80, h: 40 }, { x: 90, y: 0, w: 80, h: 40 },
      ], new Map(), 200);
      expect(results.map(r => r.words[0]?.x0)).toEqual([5, 95]);
      await verifyOutputPixels([{ pageIndex: 0, surface, pageWidth: 180, pageHeight: 60,
        scaleX: 1, scaleY: 1, dpi: 200 }], [], false, engine);
      expect(scopes).toEqual(['region', 'region', 'sparse']);
    } finally {
      surface.dispose();
    }
  });
});

it('transforms input-frame runs exactly once for upright page detection', async () => {
  const source: PageData = {
    pageIndex: 0, width: 80, height: 40, tokens: [], isImageOnly: true, rawCharCount: 0, ocrUsed: false,
  };
  const engine: OcrEngine = {
    async recognize(input, dpi, scope) {
      expect(scope).toBe('fullPage');
      expect(dpi).toBe(300);
      expect(input.width).toBe(160);
      return { orientation: 90, runs: [{ ...word, x0: 20, y0: 30, x1: 40, y1: 70 }] };
    },
    async dispose() {},
  };
  const outcome = await enrichPagesWithOcr(new Uint8Array(), [source], 'always', {
    async extractPages() { return [source]; },
    async renderPageToSurface() {
      return { surface: canvas.createSurface(160, 80), scale: 2, pageWidth: 80, pageHeight: 40 };
    },
  }, canvas, engine);
  expect(outcome.pages[0]).toMatchObject({
    width: 40, height: 80, ocrRotationDeg: 90,
    tokens: [{ str: 'Example', x: 5, y: 10, w: 20, h: 10, recognitionConfidence: 96 }],
  });
});
