import TesseractCore from 'tesseract.js-core/tesseract-core-simd-lstm.js';
import { orchestratePageOcr } from '../core/tesseractEngine.ts';
import {
  parseTesseractTsvWords,
  type TesseractCoreInstance,
} from '../core/tesseractTsv.ts';
import type { OcrAdapter, OcrRecognitionResult, OcrWordBox, RotationDegrees } from '../core/types.ts';

export interface BrowserTesseractOcrOptions {
  /** Preloaded & SHA-256-verified tesseract-core-simd-lstm.wasm bytes. */
  readonly wasmBinary: Uint8Array;
  /** Preloaded & SHA-256-verified decompressed eng.traineddata bytes. */
  readonly langBytes: Uint8Array;
}

function isTesseractCoreInstance(val: unknown): val is TesseractCoreInstance {
  if (typeof val !== 'object' || val === null) return false;
  return 'FS' in val && 'TessBaseAPI' in val && 'destroy' in val;
}

/**
 * In-thread browser/WebWorker Tesseract LSTM OCR adapter using tesseract.js-core WASM directly.
 * Delegates rotation + sparse-pass orchestration to shared `core/tesseractEngine.ts`.
 */
export class BrowserTesseractOcrAdapter implements OcrAdapter {
  private readonly options: BrowserTesseractOcrOptions;
  private mod: TesseractCoreInstance | null = null;
  private api: InstanceType<TesseractCoreInstance['TessBaseAPI']> | null = null;

  public constructor(options: BrowserTesseractOcrOptions) {
    this.options = options;
  }

  private async ensureInitialized(): Promise<{
    readonly mod: TesseractCoreInstance;
    readonly api: InstanceType<TesseractCoreInstance['TessBaseAPI']>;
  }> {
    if (this.mod !== null && this.api !== null) {
      return { mod: this.mod, api: this.api };
    }
    const rawMod = await TesseractCore({ wasmBinary: new Uint8Array(this.options.wasmBinary) });
    if (!isTesseractCoreInstance(rawMod)) {
      throw new Error('Failed to initialize in-thread Tesseract WASM module.');
    }
    rawMod.FS.writeFile('/eng.traineddata', new Uint8Array(this.options.langBytes));
    const api = new rawMod.TessBaseAPI();
    const rc = api.Init('/', 'eng', 1);
    if (rc !== 0) {
      api.End();
      rawMod.destroy(api);
      throw new Error(`Tesseract Init failed with status code ${rc}.`);
    }
    this.mod = rawMod;
    this.api = api;
    return { mod: rawMod, api };
  }

  public async recognizePng(
    pngBytes: Uint8Array,
    psm = 3,
    dpi = 300,
  ): Promise<readonly OcrWordBox[]> {
    const { mod, api } = await this.ensureInitialized();
    mod.FS.writeFile('/input', pngBytes);
    try {
      if (typeof api.SetVariable === 'function') {
        api.SetVariable('user_defined_dpi', String(Math.round(dpi)));
      }
      if (typeof api.SetPageSegMode === 'function') {
        api.SetPageSegMode(psm);
      }
      const setRc = api.SetImageFile();
      if (typeof setRc === 'number' && setRc !== 0) {
        throw new Error(`Tesseract SetImageFile failed with status code ${setRc}.`);
      }
      return parseTesseractTsvWords(api.GetTSVText(0));
    } finally {
      try {
        mod.FS.unlink('/input');
      } catch {
        // Ignore if Emscripten FS already unlinked /input.
      }
    }
  }

  public async rotatePng(
    imageBytes: Uint8Array,
    angleDeg: RotationDegrees,
  ): Promise<{ readonly bytes: Uint8Array; readonly width: number; readonly height: number }> {
    if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined') {
      throw new Error('Browser OCR rotation requires createImageBitmap and OffscreenCanvas.');
    }
    const srcCopy = new ArrayBuffer(imageBytes.byteLength);
    new Uint8Array(srcCopy).set(imageBytes);
    const bitmap = await createImageBitmap(new Blob([srcCopy], { type: 'image/png' }));
    try {
      const srcW = bitmap.width;
      const srcH = bitmap.height;
      const dstW = angleDeg === 90 || angleDeg === 270 ? srcH : srcW;
      const dstH = angleDeg === 90 || angleDeg === 270 ? srcW : srcH;

      const canvas = new OffscreenCanvas(dstW, dstH);
      const ctx = canvas.getContext('2d');
      if (ctx === null) throw new Error('Failed to create OffscreenCanvas 2D context for OCR rotation.');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, dstW, dstH);
      ctx.translate(dstW / 2, dstH / 2);
      ctx.rotate((angleDeg * Math.PI) / 180);
      ctx.drawImage(bitmap, -srcW / 2, -srcH / 2);
      const pngBlob = await canvas.convertToBlob({ type: 'image/png' });
      return { bytes: new Uint8Array(await pngBlob.arrayBuffer()), width: dstW, height: dstH };
    } finally {
      bitmap.close();
    }
  }

  public async recognizePage(
    imageBytes: Uint8Array,
    imageWidth: number,
    imageHeight: number,
    dpi = 300,
  ): Promise<OcrRecognitionResult> {
    return orchestratePageOcr(this, imageBytes, imageWidth, imageHeight, dpi);
  }

  public async dispose(): Promise<void> {
    if (this.api !== null && this.mod !== null) {
      this.api.End();
      this.mod.destroy(this.api);
      this.api = null;
      this.mod = null;
    }
  }
}
