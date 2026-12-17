import { existsSync } from 'node:fs';
import type { PaddleVariant } from '../core/assets.ts';
import { writeFileAtomic } from './fsSafety.ts';
import { paddleCacheDir, paddleFiles, PaddleAssetError } from './paddleAssets.ts';

/** The only network-capable command. No document paths or content enter setup. */
export async function setup(argv: readonly string[]): Promise<string> {
  let variant: PaddleVariant = 'small';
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
    const bytes = file.verify(new Uint8Array(await response.arrayBuffer()));
    writeFileAtomic(file.path, bytes);
  }
  return `PP-OCRv6 ${variant} assets verified (SHA-256).`;
}
