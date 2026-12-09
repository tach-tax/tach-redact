import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import TesseractCore from 'tesseract.js-core/tesseract-core-simd-lstm.js';
import {
  EXPECTED_ENG_TRAINEDDATA_SHA256,
  mergeSparseOcrWords,
  parseTesseractTsvWords,
  scoreOcrWords,
  type TesseractCoreInstance,
} from '../core/tesseractTsv.ts';
import type { OcrAdapter, OcrRecognitionResult, OcrWordBox, RotationDegrees } from '../core/types.ts';
import { loadNodeCanvasModule } from './canvasAdapter.ts';

const require = createRequire(import.meta.url);

function isTesseractCoreInstance(val: unknown): val is TesseractCoreInstance {
  if (typeof val !== 'object' || val === null) return false;
  return 'FS' in val && 'TessBaseAPI' in val && 'destroy' in val;
}

function defaultCacheOcrFile(): string {
  const xdg = process.env['XDG_CACHE_HOME'];
  const base = xdg !== undefined && xdg.trim().length > 0 ? xdg.trim() : join(homedir(), '.cache');
  return join(base, 'tach-redact', 'eng.traineddata');
}

export function resolveOcrDataPath(explicitPath?: string): string | null {
  const candidates: string[] = [];
  if (explicitPath !== undefined && explicitPath.trim().length > 0) {
    candidates.push(explicitPath.trim());
  } else {
    const envPath = process.env['TACH_REDACT_OCR_DATA'];
    if (envPath !== undefined && envPath.trim().length > 0) candidates.push(envPath.trim());
    const cacheFile = defaultCacheOcrFile();
    candidates.push(cacheFile, `${cacheFile}.gz`);
  }
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function loadVerifiedTraineddata(filePath: string): Uint8Array {
  const raw = readFileSync(filePath);
  const bytes = filePath.endsWith('.gz') ? gunzipSync(raw) : raw;
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== EXPECTED_ENG_TRAINEDDATA_SHA256) {
    throw new Error(
      `SHA-256 integrity mismatch for OCR traineddata: expected ${EXPECTED_ENG_TRAINEDDATA_SHA256}, got ${actual}.`,
    );
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

async function rotatePngClockwise(
  imageBytes: Uint8Array,
  angleDeg: RotationDegrees,
): Promise<{ readonly bytes: Uint8Array; readonly width: number; readonly height: number }> {
  const canvasMod = await loadNodeCanvasModule();
  const img = await canvasMod.loadImage(Buffer.from(imageBytes.buffer, imageBytes.byteOffset, imageBytes.byteLength));
  const srcW = img.width;
  const srcH = img.height;
  const dstW = angleDeg === 90 || angleDeg === 270 ? srcH : srcW;
  const dstH = angleDeg === 90 || angleDeg === 270 ? srcW : srcH;

  const canvas = canvasMod.createCanvas(dstW, dstH);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, dstW, dstH);
  ctx.translate(dstW / 2, dstH / 2);
  ctx.rotate((angleDeg * Math.PI) / 180);
  ctx.drawImage(img, -srcW / 2, -srcH / 2);

  const buf = canvas.toBuffer('image/png');
  return {
    bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    width: dstW,
    height: dstH,
  };
}

/**
 * 100% offline Node Tesseract LSTM OCR adapter using tesseract.js-core WASM directly.
 * Zero CDN fetches and zero shared /tmp caches: requires a local SHA-256-verified eng.traineddata file.
 */
export class NodeTesseractOcrAdapter implements OcrAdapter {
  private readonly explicitOcrDataPath: string | undefined;
  private mod: TesseractCoreInstance | null = null;
  private api: InstanceType<TesseractCoreInstance['TessBaseAPI']> | null = null;

  public constructor(ocrDataPath?: string) {
    this.explicitOcrDataPath = ocrDataPath;
  }

  private async ensureInitialized(): Promise<{
    readonly mod: TesseractCoreInstance;
    readonly api: InstanceType<TesseractCoreInstance['TessBaseAPI']>;
  }> {
    if (this.mod !== null && this.api !== null) {
      return { mod: this.mod, api: this.api };
    }
    const langPath = resolveOcrDataPath(this.explicitOcrDataPath);
    if (langPath === null) {
      throw new Error(
        `Local OCR requires SHA-256-verified eng.traineddata (no CDN downloads are performed). Pass "--ocr-data <path>" or set TACH_REDACT_OCR_DATA (or place it at "${defaultCacheOcrFile()}").`,
      );
    }
    const langBytes = loadVerifiedTraineddata(langPath);
    const coreDir = dirname(require.resolve('tesseract.js-core/package.json'));
    const wasmBuf = readFileSync(join(coreDir, 'tesseract-core-simd-lstm.wasm'));
    const wasmBinary = new Uint8Array(wasmBuf.buffer, wasmBuf.byteOffset, wasmBuf.byteLength);

    const rawMod = await TesseractCore({ wasmBinary });
    if (!isTesseractCoreInstance(rawMod)) {
      throw new Error('Failed to initialize local Tesseract WASM module.');
    }
    rawMod.FS.writeFile('/eng.traineddata', langBytes);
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
    if (!looksUpright) {
      const candidateAngles: readonly RotationDegrees[] = [180, 90, 270];
      for (const angle of candidateAngles) {
        const rotated = await rotatePngClockwise(imageBytes, angle);
        const rotWords = this.recognizePngSync(mod, api, rotated.bytes, 3);
        const attempt = scoreOcrWords(rotWords, angle, rotated.width, rotated.height);
        if (attempt.score > best.score) {
          best = attempt;
          bestBytes = rotated.bytes;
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
