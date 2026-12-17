import type { CanvasSurface, OcrWordBox, RotationDegrees } from './types.ts';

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
  readonly ambiguousFields?: boolean;
  /** Always in original input pixels, including for internally rotated crops. */
  readonly runs: readonly OcrRun[];
  /** Clockwise correction to make the input upright. */
  readonly orientation: RotationDegrees;
}

export interface OcrEngine {
  /** Optional native PNG path avoids full-page RGBA readback and re-encoding. */
  recognizePagePng?(png: Uint8Array, width: number, height: number, dpi: number): Promise<OcrResult>;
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

export function validOrientation(value: unknown): RotationDegrees {
  return value === 90 || value === 180 || value === 270 ? value : 0;
}
