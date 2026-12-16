import './ortEnv.ts';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { EXPECTED_NER_MODEL_Q4_SHA256, EXPECTED_NER_TOKENIZER_SHA256 } from '../core/tesseractTsv.ts';
import type { OnnxNerAdapter, OnnxNerInput, OnnxNerOutput } from '../core/types.ts';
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

function verifyFileSha256(filePath: string, expectedSha256: string, label: string): void {
  const actual = createHash('sha256').update(readFileSync(filePath)).digest('hex');
  if (actual !== expectedSha256) {
    throw new Error(
      `SHA-256 integrity mismatch for ${label} (${basename(filePath)}): expected ${expectedSha256}, got ${actual}.`,
    );
  }
}

interface OrtTensorLike {
  readonly data: unknown;
  readonly dims: readonly number[];
}

interface OrtSessionLike {
  run(feeds: Record<string, unknown>): Promise<Record<string, OrtTensorLike | undefined>>;
  release(): Promise<void>;
}

interface OrtModuleLike {
  readonly env?: Record<string, unknown>;
  readonly Tensor: new (type: string, data: BigInt64Array, dims: readonly number[]) => unknown;
  readonly InferenceSession: {
    create(path: string, options: { readonly executionProviders: readonly string[] }): Promise<OrtSessionLike>;
  };
}

export class NodeOnnxNerAdapter implements OnnxNerAdapter {
  public readonly tokenizerJson: string;
  private readonly ort: OrtModuleLike;
  private readonly session: OrtSessionLike;

  private constructor(ort: OrtModuleLike, session: OrtSessionLike, tokenizerJson: string) {
    this.ort = ort;
    this.session = session;
    this.tokenizerJson = tokenizerJson;
  }

  public static async load(modelPath: string, tokenizerPath: string): Promise<NodeOnnxNerAdapter> {
    verifyFileSha256(modelPath, EXPECTED_NER_MODEL_Q4_SHA256, 'ONNX NER model');
    verifyFileSha256(tokenizerPath, EXPECTED_NER_TOKENIZER_SHA256, 'ONNX NER tokenizer');
    enforceOrtTelemetryDisabled();

    let ort: OrtModuleLike;
    try {
      const raw: unknown = await import('onnxruntime-node');
      if (typeof raw !== 'object' || raw === null || !('Tensor' in raw) || !('InferenceSession' in raw)) {
        throw new Error('Loaded onnxruntime-node module is missing Tensor/InferenceSession.');
      }
      // Runtime check above guarantees Tensor and InferenceSession exist on the loaded peer module.
      ort = raw as OrtModuleLike;
      if (ort.env !== undefined && typeof ort.env === 'object' && 'telemetry' in ort.env) {
        ort.env['telemetry'] = false;
      }
    } catch {
      throw new Error(
        'Local ONNX NER requires optional peer dependency "onnxruntime-node". Install it with "npm install onnxruntime-node" or pass "--no-ner".',
      );
    }

    const tokenizerJson = readFileSync(tokenizerPath, 'utf8');
    const session = await ort.InferenceSession.create(modelPath, {
      executionProviders: ['cpu'],
    });
    return new NodeOnnxNerAdapter(ort, session, tokenizerJson);
  }

  public async run(input: OnnxNerInput): Promise<OnnxNerOutput> {
    const inputIdsTensor = new this.ort.Tensor('int64', input.inputIds, [1, input.seqLen]);
    const attentionMaskTensor = new this.ort.Tensor('int64', input.attentionMask, [1, input.seqLen]);
    const outputs = await this.session.run({
      input_ids: inputIdsTensor,
      attention_mask: attentionMaskTensor,
    });

    const logitsTensor = outputs['logits'];
    if (logitsTensor === undefined) {
      throw new Error('ONNX NER output missing expected "logits" tensor.');
    }
    const rawData = logitsTensor.data;
    if (!(rawData instanceof Float32Array)) {
      throw new Error('ONNX NER "logits" tensor is not Float32Array.');
    }
    const dims = logitsTensor.dims;
    const seqLen = dims[1];
    const numLabels = dims[2];
    if (typeof seqLen !== 'number' || typeof numLabels !== 'number' || seqLen <= 0 || numLabels <= 0) {
      throw new Error(`ONNX NER "logits" tensor has invalid shape [${dims.join(', ')}].`);
    }
    return {
      logits: rawData,
      seqLen,
      numLabels,
    };
  }

  public async dispose(): Promise<void> {
    await this.session.release();
  }
}
