/**
 * Must be imported before onnxruntime-node is loaded so Microsoft ONNX Runtime telemetry
 * is disabled prior to native addon initialization.
 */
export function enforceOrtTelemetryDisabled(): void {
  process.env['ORT_DISABLE_TELEMETRY'] = '1';
}

enforceOrtTelemetryDisabled();
