import type * as Ort from 'onnxruntime-web/wasm';
import type { OrtRuntime } from './core/onnx.ts';

/** Both bindings expose the same CPU tensor API. Only platform adapters import the implementation. */
export function sessionRuntime(
  ort: Pick<typeof Ort, 'InferenceSession' | 'Tensor' | 'env'>,
  options: Ort.InferenceSession.SessionOptions,
): OrtRuntime {
  Reflect.set(ort.env, 'telemetry', false);
  return {
    async createSession(model) {
      const session = await ort.InferenceSession.create(model, options);
      let released: Promise<void> | undefined;
      return {
        async run(inputs, output) {
          if (released) throw new Error('ONNX session already released.');
          const feeds: Record<string, Ort.Tensor> = {};
          for (const [key, { data, dims }] of Object.entries(inputs)) {
            feeds[key] =
              data instanceof BigInt64Array
                ? new ort.Tensor('int64', data, dims)
                : new ort.Tensor('float32', data, dims);
          }
          const result = (await session.run(feeds, [output]))[output];
          if (!result || !(result.data instanceof Float32Array)) {
            throw new Error(`Expected float32 ONNX output "${output}".`);
          }
          return { data: result.data, dims: result.dims };
        },
        release: () => (released ??= session.release()),
      };
    },
  };
}
