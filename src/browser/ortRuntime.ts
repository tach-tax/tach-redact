import * as ort from 'onnxruntime-web/wasm';
import { EXPECTED_ORT_WASM_SHA256S } from '../core/assets.ts';
import type { OrtRuntime } from '../core/onnx.ts';
import { sessionRuntime } from '../ortSession.ts';

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  if (typeof globalThis.crypto?.subtle?.digest !== 'function') {
    throw new Error('Web Crypto SHA-256 verification is unavailable in this worker environment.');
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const out = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < out.length; i += 1) {
    hex += out[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export async function verifyAssetDigest(
  bytes: Uint8Array<ArrayBuffer>,
  expected: string | ReadonlySet<string>,
  label: string,
): Promise<void> {
  const actual = await sha256Hex(bytes);
  const ok = typeof expected === 'string' ? actual === expected : expected.has(actual);
  if (!ok) {
    throw new Error(`SHA-256 integrity mismatch for ${label}: received digest ${actual}.`);
  }
}

let runtime: Promise<OrtRuntime> | undefined;

export async function browserOrtRuntime(wasm: Uint8Array): Promise<OrtRuntime> {
  const binary = new Uint8Array(wasm);
  await verifyAssetDigest(binary, EXPECTED_ORT_WASM_SHA256S, 'ONNX Runtime Web WASM');
  return (runtime ??= Promise.resolve().then(() => {
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    ort.env.wasm.wasmBinary = binary.buffer;
    return sessionRuntime(ort, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  }));
}
