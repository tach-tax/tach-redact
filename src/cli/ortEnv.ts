import { isMainThread } from 'node:worker_threads';

/**
 * Snapshot whether the parent process already established ORT_DISABLE_TELEMETRY=1 before this
 * module ran. In Node.js worker_threads, worker-side `process.env` mutations do NOT propagate
 * to native C++ addons (`getenv("ORT_DISABLE_TELEMETRY")` inside `onnxruntime-node`).
 */
const INHERITED_ORT_DISABLE_TELEMETRY = process.env['ORT_DISABLE_TELEMETRY'] === '1';

export function canSafelyLoadOrtInCurrentThread(): boolean {
  return isMainThread || INHERITED_ORT_DISABLE_TELEMETRY;
}

/**
 * Must run before `onnxruntime-node` is imported so Microsoft ONNX Runtime telemetry is disabled
 * prior to native addon initialization. Fails closed inside worker_threads unless the parent
 * process already exported `ORT_DISABLE_TELEMETRY=1`.
 */
export function enforceOrtTelemetryDisabled(): void {
  if (!isMainThread) {
    if (!INHERITED_ORT_DISABLE_TELEMETRY) {
      throw new Error(
        'Refusing to load onnxruntime-node inside a Node worker_thread without ORT_DISABLE_TELEMETRY=1 inherited from the parent process. Set ORT_DISABLE_TELEMETRY=1 in the parent environment before spawning the worker (or use Tesseract with enableNer: false).',
      );
    }
    return;
  }
  process.env['ORT_DISABLE_TELEMETRY'] = '1';
}

if (isMainThread) {
  process.env['ORT_DISABLE_TELEMETRY'] = '1';
}
