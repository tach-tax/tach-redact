import { EXPECTED_NER_MODEL_Q4_SHA256, EXPECTED_NER_TOKENIZER_SHA256 } from '../core/assets.ts';
import { SessionNerAdapter } from '../core/onnx.ts';
import { browserOrtRuntime, verifyAssetDigest } from './ortRuntime.ts';

export interface BrowserOnnxLoadOptions {
  /** Preloaded & SHA-256-verified model_q4.onnx bytes (transferred into the connect-src none worker). */
  readonly modelBytes: Uint8Array;
  /** Preloaded & SHA-256-verified tokenizer.json text. */
  readonly tokenizerJson: string;
  /** Required preloaded & SHA-256-verified ort-wasm-simd-threaded.wasm binary so zero fetch() calls occur. */
  readonly wasmBinary: Uint8Array;
}

export class BrowserOnnxNerAdapter extends SessionNerAdapter {
  public static async loadFromBuffers(options: BrowserOnnxLoadOptions): Promise<BrowserOnnxNerAdapter> {
    const model = new Uint8Array(options.modelBytes);
    const tokenizer = options.tokenizerJson;
    await verifyAssetDigest(model, EXPECTED_NER_MODEL_Q4_SHA256, 'ONNX NER model');
    await verifyAssetDigest(new TextEncoder().encode(tokenizer), EXPECTED_NER_TOKENIZER_SHA256, 'ONNX NER tokenizer');
    const runtime = await browserOrtRuntime(options.wasmBinary);
    return new BrowserOnnxNerAdapter(await runtime.createSession(model), tokenizer);
  }
}
