/**
 * Expected SHA-256 digest of upstream Apache-2.0 tesseract-ocr/tessdata_fast v4.1.0 eng.traineddata (4,113,088 bytes).
 * Source: https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/eng.traineddata
 */
export const EXPECTED_ENG_TRAINEDDATA_SHA256 = '7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2';

/**
 * Expected SHA-256 digests of Mozilla/smart-pii-redactor-v1-onnx q4 assets.
 * Source: https://huggingface.co/Mozilla/smart-pii-redactor-v1-onnx
 */
export const EXPECTED_NER_MODEL_Q4_SHA256 = 'd4d7a4f984bd57032bc9a8d4c642879d5b460b995a317082f22d6e5d964c0357';
export const EXPECTED_NER_TOKENIZER_SHA256 = '34db0a1703b637fb1be0fd0a16496d73a0ef728fb37f35bbcfa4936a8f331fe1';

/** Pinned SHA-256 digests of tesseract.js-core@7.0.0 SIMD LSTM WASM binary. */
export const EXPECTED_TESSERACT_WASM_SHA256 = '34e8d50cac216427d86bf397d610fdd9f49492539bbcdfbfccc4eda20c810bea';

/** Pinned SHA-256 digests of onnxruntime-web@1.31.1 WASM binaries. */
export const EXPECTED_ORT_WASM_SHA256S: ReadonlySet<string> = new Set([
  '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d', // ort-wasm-simd-threaded.wasm
  '5ab8361783822d02a57d1e97cf2514bceb451a628f2b29ae0d7b6e618201ff8f', // ort-wasm-simd-threaded.jsep.wasm
  'b89a3efceeb6df2ba29a66fef59f48fd7b7c22a62af54c3cfe05e63863a07fd5', // ort-wasm-simd-threaded.jspi.wasm
  'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec', // ort-wasm-simd-threaded.asyncify.wasm
]);

/** Pinned SHA-256 digests of pdfjs-dist@5.6.205 / 6.x decoder WASM binaries. */
export const EXPECTED_PDFJS_WASM_SHA256S: Readonly<Record<string, string>> = {
  'jbig2.wasm': 'e6bee67724a7b5436fe8162638e3708cfc8d52b6342db69a49715e30ff27cfdc',
  'openjpeg.wasm': '004a0e62db930ba9ff2a22212f4554d0bb57a0635a8287caf70f98117cee14ba',
  'qcms_bg.wasm': '663d86126d5f5fcb1c61490f94353e2a8375660b8c5498ab3ebab5a34b08800e',
  'quickjs-eval.wasm': '7bcacc9f22cacf7e9b23866d2a6d1639693d40c7f144e41b7c69ed37ba9cbe8f',
};

export type PaddleVariant = 'tiny' | 'small';

export interface PaddleAssets {
  readonly variant: PaddleVariant;
  readonly detBytes: ArrayBuffer;
  readonly recBytes: ArrayBuffer;
  /** Exact UTF-8 recognition inference.yml, including its trailing newline. */
  readonly dictText: string;
}

// DBPostProcess and CTCLabelDecode settings from these exact inference.yml files.
// The worker needs only the recognition YAML. Detection parameters are compiled in.
export const PADDLE_MODELS = {
  tiny: {
    classes: 6906,
    boxThreshold: 0.4,
    /** Total bytes of the four pinned files below (det/rec .onnx + .yml). */
    downloadBytes: 6_299_683,
    det: {
      onnx: '193bab7a04fca699a6c82e6abb5b81bdb28177f0abd4062552b04908dafb19f8',
      yml: '3ac018be6f97499a08faa3bbdeb33640968d9307f6736d152902747a9f259593',
    },
    rec: {
      onnx: '9ef676d6ed3c88256a2d92c640c44f25b0c40947e111b14b8be8f594091563e6',
      yml: '66170210bad538e83fff3c4a3867e547d6bf20b50d64b20347c4b913f3034ea1',
    },
  },
  small: {
    classes: 18710,
    boxThreshold: 0.45,
    downloadBytes: 31_191_354,
    det: {
      onnx: 'd73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e',
      yml: '193f435274bf9f0b5f71a929bbfbcf148282df7e633b34e7c373e8f44741b516',
    },
    rec: {
      onnx: '5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634',
      yml: 'ab078671bb49f06228eadccd34f1bb501e157f7a047095ffb943ba81512c77d1',
    },
  },
} as const satisfies Record<
  PaddleVariant,
  { classes: number; boxThreshold: number; downloadBytes: number }
    & Record<'det' | 'rec', Record<'onnx' | 'yml', string>>
>;
