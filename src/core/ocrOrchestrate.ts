import { hashLumaRegion } from './inkMap.ts';
import { mergeOcrPasses, sanitizeOcrWords } from './ocrText.ts';
import { scoreOcrWords } from './tesseractTsv.ts';
import type {
  BBox,
  CanvasSurface,
  OcrAdapter,
  OcrRecognitionResult,
  OcrWordBox,
  RotationDegrees,
} from './types.ts';

export interface LowLevelOcrRunner {
  recognizePng(pngBytes: Uint8Array, psm: number, dpi?: number): Promise<readonly OcrWordBox[]>;
  rotatePng?(
    pngBytes: Uint8Array,
    angleDeg: RotationDegrees,
  ): Promise<{ readonly bytes: Uint8Array; readonly width: number; readonly height: number }>;
}

/**
 * Single shared rotation + sparse-pass OCR orchestration loop for BOTH Node CLI and Browser Web Worker.
 * Eliminates duplicated `recognizePage` implementations across adapters.
 */
export async function orchestratePageOcr(
  runner: LowLevelOcrRunner,
  imageBytes: Uint8Array,
  imageWidth: number,
  imageHeight: number,
  dpi = 300,
): Promise<OcrRecognitionResult> {
  const words0 = await runner.recognizePng(imageBytes, 3, dpi);
  let best = scoreOcrWords(words0, 0, imageWidth, imageHeight);
  let bestBytes: Uint8Array = imageBytes;

  const looksUpright =
    best.horizontalRatio >= 0.8 &&
    best.keywordHits >= 2 &&
    best.goodWordCount >= 10 &&
    best.meanConfidence >= 62;
  if (!looksUpright && runner.rotatePng !== undefined) {
    // If angle 0 returned predominantly portrait (vertical) word boxes, probe 90 & 270 first!
    const candidateAngles: readonly RotationDegrees[] =
      best.horizontalRatio < 0.75 ? [90, 270, 180] : [180, 90, 270];
    for (const angle of candidateAngles) {
      const rotated = await runner.rotatePng(imageBytes, angle);
      const rotWords = await runner.recognizePng(rotated.bytes, 3, dpi);
      const attempt = scoreOcrWords(rotWords, angle, rotated.width, rotated.height);
      if (attempt.score > best.score) {
        best = attempt;
        bestBytes = rotated.bytes;
      }
      if (
        best.horizontalRatio >= 0.85 &&
        best.keywordHits >= 4 &&
        best.goodWordCount >= 15 &&
        best.meanConfidence >= 65
      ) {
        break;
      }
    }
  }

  const sparseWords = await runner.recognizePng(bestBytes, 11, dpi);
  const finalWords = mergeOcrPasses(best.words, sparseWords);

  return {
    words: finalWords,
    rotationDeg: best.rotationDeg,
    uprightWidth: best.uprightWidth,
    uprightHeight: best.uprightHeight,
  };
}

export interface RegionOcrResult {
  readonly words: readonly OcrWordBox[];
  readonly regionIndex: number;
  readonly cacheHit: boolean;
}

/**
 * Runs OCR strictly on the given PDF-point `regionsPt` cropped from `surface`,
 * with pixel-hash caching so repeated logos/stamps across pages are read only once.
 * Returned word boxes are already translated into full-page pixel coordinates of `surface`.
 */
export async function orchestrateRegionOcr(
  ocrAdapter: OcrAdapter,
  surface: CanvasSurface,
  scaleX: number,
  scaleY: number,
  regionsPt: readonly BBox[],
  regionHashCache: Map<string, readonly OcrWordBox[]>,
  dpi = 300,
): Promise<readonly RegionOcrResult[]> {
  if (regionsPt.length === 0) return [];
  const luma = surface.readLuma?.();
  const results: RegionOcrResult[] = [];

  for (let idx = 0; idx < regionsPt.length; idx += 1) {
    const region = regionsPt[idx]!;
    const px = Math.max(0, Math.floor(region.x * scaleX));
    const py = Math.max(0, Math.floor(region.y * scaleY));
    const pw = Math.max(4, Math.min(surface.width - px, Math.ceil(region.w * scaleX)));
    const ph = Math.max(4, Math.min(surface.height - py, Math.ceil(region.h * scaleY)));
    if (pw < 4 || ph < 4) {
      results.push({ words: [], regionIndex: idx, cacheHit: false });
      continue;
    }

    const hashKey = luma !== undefined ? hashLumaRegion(luma, px, py, pw, ph) : undefined;
    if (hashKey !== undefined) {
      const cached = regionHashCache.get(hashKey);
      if (cached !== undefined) {
        const shifted = cached.map((w) => ({
          ...w,
          x0: w.x0 + px,
          y0: w.y0 + py,
          x1: w.x1 + px,
          y1: w.y1 + py,
        }));
        results.push({ words: shifted, regionIndex: idx, cacheHit: true });
        continue;
      }
    }

    if (surface.cropRegion === undefined) {
      // Custom stub surface without cropRegion: cannot crop; caller falls back to full-page OCR
      return [];
    }

    const cropped = surface.cropRegion(px, py, pw, ph);
    const { width: cropWidth, height: cropHeight } = cropped;
    let cropPng: Uint8Array;
    try {
      cropPng = await cropped.toPngBytes();
    } finally {
      cropped.dispose?.();
    }
    let localWords: OcrWordBox[];

    if (ocrAdapter.recognizePng !== undefined) {
      const primary = await ocrAdapter.recognizePng(cropPng, 6, dpi);
      const sparse = await ocrAdapter.recognizePng(cropPng, 11, dpi);
      localWords = mergeOcrPasses(primary, sparse);
    } else {
      const raw = await ocrAdapter.recognizePage(cropPng, cropWidth, cropHeight);
      const list = 'words' in raw ? raw.words : raw;
      localWords = sanitizeOcrWords(list);
    }

    if (hashKey !== undefined) {
      regionHashCache.set(hashKey, localWords);
    }

    const shifted = localWords.map((w) => ({
      ...w,
      x0: w.x0 + px,
      y0: w.y0 + py,
      x1: w.x1 + px,
      y1: w.y1 + py,
    }));
    results.push({ words: shifted, regionIndex: idx, cacheHit: false });
  }

  return results;
}
