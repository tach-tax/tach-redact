import { fromLegacyOcrAdapter } from './tesseractEngine.ts';
import type { CanvasSurface, OcrAdapter, OcrWordBox, RotationDegrees } from './types.ts';

/** Top-left RGBA8. Stride is in bytes. Borrowed for one recognize call. */
export interface PixelImage {
  readonly width: number;
  readonly height: number;
  readonly stride: number;
  readonly data: Uint8ClampedArray;
  /** Optional native encoder avoids a redundant RGBA readback for PNG consumers. */
  toPngBytes?(): Promise<Uint8Array>;
}

export type OcrScope = 'fullPage' | 'sparse' | 'region';
export type OcrRun = OcrWordBox;

export interface OcrResult {
  /** Always in original input pixels, including for internally rotated crops. */
  readonly runs: readonly OcrRun[];
  /** Clockwise correction to make the input upright. */
  readonly orientation: RotationDegrees;
}

export interface OcrEngine {
  recognize(image: PixelImage, dpi: number, scope: OcrScope): Promise<OcrResult>;
  dispose(): Promise<void>;
}

export function pixelImage(surface: CanvasSurface): PixelImage {
  const { width, height } = surface;
  let rgba: Uint8ClampedArray | undefined;
  return {
    width, height, stride: width * 4,
    get data() {
      if (!surface.readRgba) throw new Error('Canvas does not support RGBA readback.');
      return rgba ??= surface.readRgba();
    },
    toPngBytes: () => surface.toPngBytes(),
  };
}

export function asOcrEngine(ocr: OcrEngine | OcrAdapter): OcrEngine {
  return 'recognize' in ocr ? ocr : fromLegacyOcrAdapter(ocr);
}
