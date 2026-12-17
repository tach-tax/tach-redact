import { asOcrEngine } from './tesseractEngine.ts';
import { pixelImage, validOrientation, type OcrEngine } from './ocrEngine.ts';
import type { BBox, CanvasSurface, OcrAdapter, OcrWordBox } from './types.ts';

export { orchestratePageOcr, type LowLevelOcrRunner } from './tesseractEngine.ts';

export interface RegionOcrResult {
  readonly words: readonly OcrWordBox[];
  readonly ambiguousFields?: boolean;
  readonly regionIndex: number;
  /** @deprecated Always false. Crops are recognized independently. */
  readonly cacheHit: boolean;
}

/** Translate input-frame crop runs to page pixels. Never reuse another crop's recognition. */
export async function orchestrateRegionOcr(
  ocrAdapter: OcrAdapter | OcrEngine,
  surface: CanvasSurface,
  scaleX: number,
  scaleY: number,
  regionsPt: readonly BBox[],
  _legacyCache?: Map<string, readonly OcrWordBox[]>,
  dpi = 300,
): Promise<readonly RegionOcrResult[]> {
  if (!surface.cropRegion) return [];
  const engine = asOcrEngine(ocrAdapter);
  const results: RegionOcrResult[] = [];

  for (let idx = 0; idx < regionsPt.length; idx += 1) {
    const region = regionsPt[idx]!;
    const px = Math.max(0, Math.floor(region.x * scaleX));
    const py = Math.max(0, Math.floor(region.y * scaleY));
    const pw = Math.min(surface.width, Math.ceil((region.x + region.w) * scaleX)) - px;
    const ph = Math.min(surface.height, Math.ceil((region.y + region.h) * scaleY)) - py;
    if (pw < 4 || ph < 4) {
      results.push({ words: [], regionIndex: idx, cacheHit: false });
      continue;
    }

    const cropped = surface.cropRegion(px, py, pw, ph);
    try {
      const result = await engine.recognize(pixelImage(cropped), dpi, 'region');
      const orientation = validOrientation(result.orientation);
      const shifted = result.runs.map(w => ({
        ...w,
        ...(w.characters && { characters: w.characters.map(g => ({
          ...g, bbox: { ...g.bbox, x: g.bbox.x + px, y: g.bbox.y + py },
        })) }),
        ...(orientation ? { angleDeg: w.angleDeg ?? -orientation } : {}),
        x0: w.x0 + px, y0: w.y0 + py, x1: w.x1 + px, y1: w.y1 + py,
      }));
      results.push({ ...(result.ambiguousFields && { ambiguousFields: true }), words: shifted, regionIndex: idx, cacheHit: false });
    } finally {
      cropped.dispose?.();
    }
  }
  return results;
}
