import { enforceOrtTelemetryDisabled } from './ortEnv.ts';
import type { OrtRuntime } from '../core/onnx.ts';
import { sessionRuntime } from '../ortSession.ts';

let runtime: Promise<OrtRuntime> | undefined;

export function nodeOrtRuntime(): Promise<OrtRuntime> {
  enforceOrtTelemetryDisabled();
  return (runtime ??= import('onnxruntime-node').then(
    (ort) => {
      // Reuse convolution workspace and Small's large CTC buffers across
      // bounded batches. Leave Tiny and variable-length NER unpooled.
      const cpu = { executionProviders: ['cpu'], intraOpNumThreads: 2, enableMemPattern: false };
      const pooled = sessionRuntime(ort, cpu);
      const dynamic = sessionRuntime(ort, { ...cpu, enableCpuMemArena: false });
      return {
        createSession: (model, usage) => (usage ? pooled : dynamic).createSession(model),
      };
    },
    () => {
      throw new Error('Local ONNX inference requires "npm install onnxruntime-node".');
    },
  ));
}
