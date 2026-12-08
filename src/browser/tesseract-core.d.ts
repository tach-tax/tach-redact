declare module 'tesseract.js-core/tesseract-core-simd-lstm.js' {
  const TesseractCore: (options?: { readonly wasmBinary?: Uint8Array | ArrayBuffer }) => Promise<unknown>;
  export default TesseractCore;
}
