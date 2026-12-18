import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { PADDLE_MODELS, type PaddleVariant } from '../core/assets.ts';

export const DEFAULT_PADDLE_VARIANT: PaddleVariant = 'tiny';

export function paddleCacheDir(): string {
  const xdg = process.env['XDG_CACHE_HOME']?.trim();
  const base = xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.cache');
  return join(base, 'tach-redact', 'ppocrv6');
}

/** Decimal megabytes of the pinned files `setup` downloads, e.g. "6.30 MB". */
export function paddleDownloadSize(variant: PaddleVariant): string {
  return `${(PADDLE_MODELS[variant].downloadBytes / 1_000_000).toFixed(2)} MB`;
}

export class PaddleAssetError extends Error {}
export class MissingPaddleAssetError extends PaddleAssetError {}

export function paddleFiles(variant: PaddleVariant, dir: string) {
  const setup = `tach-redact setup${variant === 'tiny' ? '' : ` --variant ${variant}`}`
    + ` (one-time ${paddleDownloadSize(variant)} download for offline use)`;
  const guidance = `Run ${setup} or pass --ocr-engine tesseract with local eng.traineddata.`;
  const file = (role: 'det' | 'rec', extension: 'onnx' | 'yml') => {
    const model = `PP-OCRv6_${variant}_${role}_onnx`;
    const name = `inference.${extension}`;
    const path = join(dir, model, name);
    const digest = PADDLE_MODELS[variant][role][extension];
    function verify(bytes: Uint8Array) {
      if (createHash('sha256').update(bytes).digest('hex') !== digest) {
        throw new PaddleAssetError(
          `SHA-256 mismatch for ${model}/${name}. ${guidance}`,
        );
      }
      return bytes;
    }
    function read() {
      let bytes: Uint8Array;
      try {
        bytes = readFileSync(path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new MissingPaddleAssetError(`Missing ${model}/${name}. ${guidance}`);
        }
        throw new PaddleAssetError(`Unreadable ${model}/${name}. ${guidance}`);
      }
      return verify(bytes);
    }
    return { model, name, path, verify, read };
  };
  return {
    det: file('det', 'onnx'),
    detConfig: file('det', 'yml'),
    rec: file('rec', 'onnx'),
    recConfig: file('rec', 'yml'),
  };
}

export function readPaddleAssets(variant: PaddleVariant = DEFAULT_PADDLE_VARIANT, dir = paddleCacheDir()) {
  const files = paddleFiles(variant, dir);
  files.detConfig.read();
  const det = files.det.read();
  const rec = files.rec.read();
  const yaml = new TextDecoder().decode(files.recConfig.read());
  return { variant, det, rec, yaml };
}
