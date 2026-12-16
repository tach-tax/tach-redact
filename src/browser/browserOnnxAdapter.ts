import * as ort from 'onnxruntime-web/wasm';
import type { OnnxNerAdapter, OnnxNerInput, OnnxNerOutput } from '../core/types.ts';

export interface BrowserOnnxLoadOptions {
  /** Preloaded & SHA-256-verified model_q4.onnx bytes (transferred into the connect-src none worker). */
  readonly modelBytes: Uint8Array;
  /** Preloaded & SHA-256-verified tokenizer.json text. */
  readonly tokenizerJson: string;
  /** Required preloaded & SHA-256-verified ort-wasm-simd-threaded.wasm binary so zero fetch() calls occur. */
  readonly wasmBinary: Uint8Array;
}

/**
 * Browser / WebWorker ONNX Runtime Web WASM adapter for Mozilla/smart-pii-redactor-v1-onnx.
 * Runs single-threaded WASM from preloaded ArrayBuffers so zero network requests are possible
 * inside the connect-src none redaction worker.
 */
export class BrowserOnnxNerAdapter implements OnnxNerAdapter {
  public readonly tokenizerJson: string;
  private readonly session: ort.InferenceSession;

  private constructor(session: ort.InferenceSession, tokenizerJson: string) {
    this.session = session;
    this.tokenizerJson = tokenizerJson;
  }

  public static async loadFromBuffers(options: BrowserOnnxLoadOptions): Promise<BrowserOnnxNerAdapter> {
    if (options.wasmBinary.byteLength === 0) {
      throw new Error('BrowserOnnxNerAdapter requires non-empty preloaded wasmBinary (same-origin WASM fetch is disabled).');
    }
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    const wasmCopy = new ArrayBuffer(options.wasmBinary.byteLength);
    new Uint8Array(wasmCopy).set(options.wasmBinary);
    ort.env.wasm.wasmBinary = wasmCopy;

    const session = await ort.InferenceSession.create(options.modelBytes, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });
    return new BrowserOnnxNerAdapter(session, options.tokenizerJson);
  }

  public async run(input: OnnxNerInput): Promise<OnnxNerOutput> {
    const inputIdsTensor = new ort.Tensor('int64', input.inputIds, [1, input.seqLen]);
    const attentionMaskTensor = new ort.Tensor('int64', input.attentionMask, [1, input.seqLen]);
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
