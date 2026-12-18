import { existsSync } from 'node:fs';
import type { PaddleVariant } from '../core/assets.ts';
import { writeFileAtomic } from './fsSafety.ts';
import { DEFAULT_PADDLE_VARIANT, paddleCacheDir, paddleFiles, PaddleAssetError } from './paddleAssets.ts';

/** The only network-capable command. No document paths or content enter setup. */
export async function setup(argv: readonly string[]): Promise<string> {
  let variant: PaddleVariant = DEFAULT_PADDLE_VARIANT;
  let dir = paddleCacheDir();
  let check = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') {
      check = true;
    } else if (arg === '--variant') {
      const value = argv[++i];
      if (value !== 'tiny' && value !== 'small') throw new Error('Expected --variant small or tiny.');
      variant = value;
    } else if (arg === '--cache-dir') {
      const value = argv[++i];
      if (!value?.trim() || value.startsWith('-')) throw new Error('Expected --cache-dir <dir>.');
      dir = value;
    } else {
      throw new Error('Usage: tach-redact setup [--variant small|tiny] [--cache-dir <dir>] [--check]');
    }
  }
  for (const file of Object.values(paddleFiles(variant, dir))) {
    if (check) {
      file.read();
      continue;
    }
    if (existsSync(file.path)) {
      try {
        file.read();
        continue;
      } catch (err) {
        if (!(err instanceof PaddleAssetError)) throw err;
      }
    }
    const response = await fetch(`https://huggingface.co/PaddlePaddle/${file.model}/resolve/main/${file.name}`, {
      credentials: 'omit',
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(`PP-OCRv6 download failed (HTTP ${response.status}).`);
    const MAX_ASSET_BYTES = 64 * 1024 * 1024;
    const contentLength = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(contentLength) && contentLength > MAX_ASSET_BYTES) {
      throw new Error(`PP-OCRv6 download exceeded ${MAX_ASSET_BYTES}-byte safety cap.`);
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (response.body) {
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_ASSET_BYTES) {
            await reader.cancel();
            throw new Error(`PP-OCRv6 download exceeded ${MAX_ASSET_BYTES}-byte safety cap.`);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      const buf = new Uint8Array(await response.arrayBuffer());
      if (buf.byteLength > MAX_ASSET_BYTES) {
        throw new Error(`PP-OCRv6 download exceeded ${MAX_ASSET_BYTES}-byte safety cap.`);
      }
      chunks.push(buf);
      total = buf.byteLength;
    }
    const raw = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      raw.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const bytes = file.verify(raw);
    writeFileAtomic(file.path, bytes);
  }
  return `PP-OCRv6 ${variant} assets verified (SHA-256).`;
}
