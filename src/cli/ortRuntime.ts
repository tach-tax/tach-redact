import { enforceOrtTelemetryDisabled } from './ortEnv.ts';
import type { OrtRuntime } from '../core/onnx.ts';
import { sessionRuntime } from '../ortSession.ts';

let runtime: Promise<OrtRuntime> | undefined;

export function nodeOrtRuntime(): Promise<OrtRuntime> {
  enforceOrtTelemetryDisabled();
  return (runtime ??= import('onnxruntime-node').then(
    (ort) => {
      // Reuse the bounded convolution workspace across pages. Variable-length
      // CTC and NER batches should not each retain another peak-sized arena.
      const cpu = { executionProviders: ['cpu'], intraOpNumThreads: 2, enableMemPattern: false };
      const detector = sessionRuntime(ort, cpu);
      const dynamic = sessionRuntime(ort, { ...cpu, enableCpuMemArena: false });
      return {
        createSession: (model, usage) => (usage === 'detector' ? detector : dynamic).createSession(model),
      };
    },
    () => {
      throw new Error('Local ONNX inference requires "npm install onnxruntime-node".');
    },
  ));
}
