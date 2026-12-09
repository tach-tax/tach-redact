import TesseractCore from 'tesseract.js-core/tesseract-core-simd-lstm.js';
import {
  mergeSparseOcrWords,
  parseTesseractTsvWords,
  scoreOcrWords,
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

async function rotatePngClockwiseBrowser(
  imageBytes: Uint8Array,
  angleDeg: RotationDegrees,
): Promise<{ readonly pngBytes: Uint8Array; readonly width: number; readonly height: number }> {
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
    return { pngBytes: new Uint8Array(await pngBlob.arrayBuffer()), width: dstW, height: dstH };
  } finally {
    bitmap.close();
  }
}

/**
 * In-thread browser/WebWorker Tesseract LSTM OCR adapter using tesseract.js-core WASM directly.
 * Runs inside a connect-src 'none' worker with zero fetch() calls and zero nested sub-workers.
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

  private recognizePngSync(
    mod: TesseractCoreInstance,
    api: InstanceType<TesseractCoreInstance['TessBaseAPI']>,
    pngBytes: Uint8Array,
    psm = 3,
  ): OcrWordBox[] {
    mod.FS.writeFile('/input', pngBytes);
    try {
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

  public async recognizePage(
    imageBytes: Uint8Array,
    imageWidth: number,
    imageHeight: number,
  ): Promise<OcrRecognitionResult> {
    const { mod, api } = await this.ensureInitialized();
    const words0 = this.recognizePngSync(mod, api, imageBytes, 3);
    let best = scoreOcrWords(words0, 0, imageWidth, imageHeight);
    let bestBytes: Uint8Array = imageBytes;

    const looksUpright = best.keywordHits >= 2 && best.goodWordCount >= 10 && best.meanConfidence >= 62;
    if (!looksUpright && typeof createImageBitmap === 'function' && typeof OffscreenCanvas !== 'undefined') {
      const candidateAngles: readonly RotationDegrees[] = [180, 90, 270];
      for (const angle of candidateAngles) {
        const rotated = await rotatePngClockwiseBrowser(imageBytes, angle);
        const rotWords = this.recognizePngSync(mod, api, rotated.pngBytes, 3);
        const attempt = scoreOcrWords(rotWords, angle, rotated.width, rotated.height);
        if (attempt.score > best.score) {
          best = attempt;
          bestBytes = rotated.pngBytes;
        }
        if (best.keywordHits >= 4 && best.goodWordCount >= 15 && best.meanConfidence >= 65) {
          break;
        }
      }
    }

    let finalWords = best.words;
    if (typeof api.SetPageSegMode === 'function') {
      const sparseWords = this.recognizePngSync(mod, api, bestBytes, 11);
      finalWords = mergeSparseOcrWords(best.words, sparseWords);
    }

    return {
      words: finalWords,
      rotationDeg: best.rotationDeg,
      uprightWidth: best.uprightWidth,
      uprightHeight: best.uprightHeight,
    };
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
