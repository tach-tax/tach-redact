import type { OnnxNerAdapter, OnnxNerInput, OnnxNerOutput } from './types.ts';

export interface TensorData<T = Float32Array> {
  readonly data: T;
  readonly dims: readonly number[];
}

export interface OnnxSession {
  run(feeds: Record<string, TensorData<Float32Array | BigInt64Array>>, output: string): Promise<TensorData>;
  release(): Promise<void>;
}

export interface OrtRuntime {
  createSession(verifiedModel: Uint8Array, usage?: 'detector' | 'smallRecognizer'): Promise<OnnxSession>;
}

export class SessionNerAdapter implements OnnxNerAdapter {
  private readonly session: OnnxSession;
  public readonly tokenizerJson: string;

  protected constructor(session: OnnxSession, tokenizerJson: string) {
    this.session = session;
    this.tokenizerJson = tokenizerJson;
  }

  public async run(input: OnnxNerInput): Promise<OnnxNerOutput> {
    const dims = [1, input.seqLen];
    const output = await this.session.run(
      {
        input_ids: { data: input.inputIds, dims },
        attention_mask: { data: input.attentionMask, dims },
      },
      'logits',
    );
    const [batch, seqLen, numLabels] = output.dims;
    if (batch !== 1 || seqLen !== input.seqLen || !numLabels || output.data.length !== seqLen * numLabels) {
      throw new Error('Invalid ONNX NER logits shape.');
    }
    for (let i = 0; i < output.data.length; i += 1) {
      if (!Number.isFinite(output.data[i])) {
        throw new Error('Non-finite ONNX NER logit encountered.');
      }
    }
    return { logits: output.data, seqLen, numLabels };
  }

  public dispose(): Promise<void> {
    return this.session.release();
  }
}
