import { enforceOrtTelemetryDisabled } from './ortEnv.ts';
import type { OrtRuntime } from '../core/onnx.ts';
import { sessionRuntime } from '../ortSession.ts';

let runtime: Promise<OrtRuntime> | undefined;

export function nodeOrtRuntime(): Promise<OrtRuntime> {
  enforceOrtTelemetryDisabled();
  return (runtime ??= import('onnxruntime-node').then(
    (ort) => sessionRuntime(ort, { executionProviders: ['cpu'], intraOpNumThreads: 2 }),
    () => {
      throw new Error('Local ONNX inference requires "npm install onnxruntime-node".');
    },
  ));
}
