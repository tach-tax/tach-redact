# Changelog

All notable changes to `@tach-tax/redact` are documented in this file.

## [0.1.0] - 2026-12-08

### Added
- Runtime-neutral browser-safe ESM redaction core (`@tach-tax/redact/core`, `@tach-tax/redact/types`, `@tach-tax/redact/protocol`):
  - Deterministic recognizers for SSN (dashed, dotted, anchored 9-digit, masked), ITIN, EIN (opt-in), DOB (label-anchored), account numbers, emails, and phones.
  - 2D box-anchor spatial engine for U.S. tax forms (W-2, 1099-INT/DIV/B/NEC/MISC/R/SA/G/K/DA, 1098, K-1, 1040, brokerage statements) plus AcroForm widget field & annotation extraction with full-widget bar coverage and document-wide propagation.
  - Zero-Corruption guard protecting dollar amounts, share counts, non-DOB trade dates, U.S. state codes (in context), W-2/8949 codes, CUSIPs/tickers, and empirically verified financial institution names.
  - Optional local ONNX NER runner (`Mozilla/smart-pii-redactor-v1-onnx`, SHA-256 verified) and offline `tesseract.js-core` WASM OCR fallback (`tessdata_fast` v4.1.0, SHA-256 verified) triggered by raster image coverage or sparse/garbled text.
  - Hybrid raster-burn + clean invisible text-layer PDF writer stripping original streams, XMP metadata, annotations, and AcroForm fields, plus fail-closed self-audit.
- Browser Web Worker adapters (`@tach-tax/redact/browser`, `@tach-tax/redact/worker`) supporting `connect-src 'none'` execution with in-thread PDF.js, ONNX Runtime Web, and `tesseract.js-core` OCR plus lazy per-page previews.
- Headless Node CLI (`tach-redact`) supporting single files, directories, `--report-json`, `--text-out`, `--redact-ein`, `--ocr`, `--ocr-data`, `--model-dir`, `--no-ner`, and `--allow-unverified`, emitting basenames, counts, and normalized boxes (no raw PII values).
