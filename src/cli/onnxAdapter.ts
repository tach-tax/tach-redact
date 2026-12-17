import './ortEnv.ts';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { EXPECTED_NER_MODEL_Q4_SHA256, EXPECTED_NER_TOKENIZER_SHA256 } from '../core/assets.ts';
import { SessionNerAdapter } from '../core/onnx.ts';
import { nodeOrtRuntime } from './ortRuntime.ts';
import { enforceOrtTelemetryDisabled } from './ortEnv.ts';

const MODEL_REL_CANDIDATES: readonly string[] = [
  'onnx/model_q4.onnx',
  'model_q4.onnx',
];

export interface ResolvedModelPaths {
  readonly modelPath: string;
  readonly tokenizerPath: string;
}

function defaultCacheModelDir(): string {
  const xdg = process.env['XDG_CACHE_HOME'];
  const base = xdg !== undefined && xdg.trim().length > 0 ? xdg.trim() : join(homedir(), '.cache');
  return join(base, 'tach-redact', 'models', 'mozilla-smart-pii-v1');
}

export function resolveModelPaths(explicitModelDir?: string): ResolvedModelPaths | null {
  const dirs: string[] = [];
  if (explicitModelDir !== undefined && explicitModelDir.trim().length > 0) {
    dirs.push(explicitModelDir.trim());
  } else {
    const envDir = process.env['TACH_REDACT_MODEL_DIR'];
    if (envDir !== undefined && envDir.trim().length > 0) dirs.push(envDir.trim());
    dirs.push(defaultCacheModelDir());
  }

  for (const dir of dirs) {
    const tokenizerPath = join(dir, 'tokenizer.json');
    if (!existsSync(tokenizerPath)) continue;
    for (const rel of MODEL_REL_CANDIDATES) {
      const modelPath = join(dir, rel);
      if (existsSync(modelPath)) {
        return { modelPath, tokenizerPath };
      }
    }
  }
  return null;
}

function readVerifiedFile(filePath: string, expectedSha256: string, label: string): Uint8Array {
  const bytes = readFileSync(filePath);
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expectedSha256) {
    throw new Error(
      `SHA-256 integrity mismatch for ${label} (${basename(filePath)}): expected ${expectedSha256}, got ${actual}.`,
    );
  }
  return bytes;
}

export class NodeOnnxNerAdapter extends SessionNerAdapter {
  public static async load(modelPath: string, tokenizerPath: string): Promise<NodeOnnxNerAdapter> {
    enforceOrtTelemetryDisabled();
    const model = readVerifiedFile(modelPath, EXPECTED_NER_MODEL_Q4_SHA256, 'ONNX NER model');
    const tokenizer = readVerifiedFile(tokenizerPath, EXPECTED_NER_TOKENIZER_SHA256, 'ONNX NER tokenizer');
    const runtime = await nodeOrtRuntime();
    return new NodeOnnxNerAdapter(await runtime.createSession(model), new TextDecoder().decode(tokenizer));
  }
}
