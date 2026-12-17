import UPNG from '@pdf-lib/upng';
import { asUprightBBox, unrotateBBoxFromUpright } from './geometry.ts';
import { validOrientation, type OcrEngine, type OcrResult, type OcrScope, type PixelImage } from './ocrEngine.ts';
import { mergeOcrPasses, sanitizeOcrWords } from './ocrText.ts';
import { scoreOcrWords } from './tesseractTsv.ts';
import type {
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

function encodePng(image: PixelImage): Uint8Array {
  const { width, height, stride, data } = image;
  const rowBytes = width * 4;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || !Number.isSafeInteger(stride) ||
      width <= 0 || height <= 0 || stride < rowBytes || data.length < (height - 1) * stride + rowBytes) {
    throw new RangeError('Invalid RGBA image dimensions or stride.');
  }
  const packed = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    packed.set(data.subarray(y * stride, y * stride + rowBytes), y * rowBytes);
  }
  // The Node CJS build wraps the browser default export once more.
  const codec = 'default' in UPNG ? UPNG.default as typeof UPNG : UPNG;
  return new Uint8Array(codec.encode([packed.buffer], width, height, 0));
}

type LegacyAdapter = OcrAdapter & { dispose?(): Promise<void> };

export class TesseractOcrEngine implements OcrEngine {
  private disposed = false;

  constructor(private readonly adapter: LegacyAdapter) {}

  async recognize(image: PixelImage, dpi: number, scope: OcrScope): Promise<OcrResult> {
    if (this.disposed) throw new Error('OCR engine disposed.');
    const png = image.toPngBytes ? await image.toPngBytes() : encodePng(image);
    const { width, height } = image;
    if (this.adapter.recognizePng && scope !== 'fullPage') {
      if (scope === 'sparse') {
        return { runs: sanitizeOcrWords(await this.adapter.recognizePng(png, 11, dpi)), orientation: 0 };
      }
      const primary = await this.adapter.recognizePng(png, 6, dpi);
      const sparse = await this.adapter.recognizePng(png, 11, dpi);
      return { runs: mergeOcrPasses(primary, sparse), orientation: 0 };
    }

    return this.recognizePagePng(png, width, height, dpi);
  }

  async recognizePagePng(png: Uint8Array, width: number, height: number, dpi: number): Promise<OcrResult> {
    if (this.disposed) throw new Error('OCR engine disposed.');
    const result = await this.adapter.recognizePage(png, width, height, dpi);
    if (!('words' in result)) return { runs: sanitizeOcrWords(result), orientation: 0 };
    const { uprightWidth, uprightHeight } = result;
    const orientation = validOrientation(result.rotationDeg);
    const swapped = orientation === 90 || orientation === 270;
    const sx = (swapped ? height : width) / uprightWidth;
    const sy = (swapped ? width : height) / uprightHeight;
    if (!(sx > 0 && sy > 0 && Number.isFinite(sx) && Number.isFinite(sy))) {
      throw new Error('Invalid OCR image dimensions.');
    }
    const runs = sanitizeOcrWords(result.words).map(w => {
      const b = unrotateBBoxFromUpright(asUprightBBox({
        x: w.x0 * sx, y: w.y0 * sy, w: (w.x1 - w.x0) * sx, h: (w.y1 - w.y0) * sy,
      }), width, height, orientation);
      return { ...w, x0: b.x, y0: b.y, x1: b.x + b.w, y1: b.y + b.h };
    });
    return { runs, orientation };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.adapter.dispose?.();
  }
}

export function fromLegacyOcrAdapter(adapter: LegacyAdapter): OcrEngine {
  return new TesseractOcrEngine(adapter);
}

export function asOcrEngine(ocr: OcrEngine | OcrAdapter): OcrEngine {
  return 'recognize' in ocr ? ocr : fromLegacyOcrAdapter(ocr);
}
