# Changelog

All notable changes to `@tach-tax/redact` are documented in this file.

## [0.3.0] - 2026-12-16

### Security & Correctness Fixes
- **Zero-network ONNX Runtime telemetry opt-out:** Forces `ORT_DISABLE_TELEMETRY=1` (and disables `ort.env.telemetry` when exposed) before `onnxruntime-node` loads in the CLI binary and programmatic Node entrypoints.
- **Invisible & image-occluded text elimination:** Walks PDF operator lists in paint order to drop render-mode-3/7 (`Tr=3`), zero-opacity (`ca=0`), and later-image-occluded text tokens so hidden text can never leak into the rebuilt PDF text layer or `--text-out`.
- **Form 1040 spouse/dependent names, bare 9-digit SSNs, and common personal IDs:** Adds recognition for `Spouse Name: LAST, FIRST`, single-word `Dependent Name:`, bare 9-digit spouse/taxpayer SSNs on detected tax forms, written `DD Month YYYY` dates of birth, checking/savings/customer numbers, and label-anchored driver's license, passport, and state ID numbers.
- **Rotated `/Rotate 180` reading-order normalization:** Groups 180°-rotated lines right-to-left along reading order and positions rebuilt text runs within exact run bounds so labels and values (e.g., ABA routing numbers and phones) match accurately regardless of page rotation.
- **Zero false-positive SSN on IRS form titles + tax years:** Prevents `Form 1099-B 2025` (and all other IRS form identifiers followed by a tax year) from triggering OCR `B→8` / `S→5` confusable SSN redactions or overriding protected form/year tokens.
- **Per-page form-floor verification:** Evaluates expected identifier floors independently on every non-continuation page across the entire document (not just the first 5 pages), including joint Form 1040 multi-TIN checks.
- **Hardened self-audit & assurance closure:** Enforces `selfAudit.passed === (verdict === 'pass')`, runs post-burn pixel verification and bar opacity checks against the re-encoded output PDF bytes, fails closed on PDF content-stream decode errors, enforces unexpected `protectedTokensPreserved` drops, and flags unprotected 8–17 digit runs or populated identity labels for review.
- **`/UserUnit` coordinate scaling:** Scales PDF.js text advance width and height by the viewport linear scale factor so `/UserUnit` pages (`2`, `0.5`, etc.) compute accurate text boxes.
- **CCITT G4 / JBIG2 / JPEG2000 decoder support:** Configures local `wasmUrl`, `standardFontDataUrl`, and `cMapUrl` in `NodePdfJsAdapter` and optional in-memory `BinaryDataFactory` wasm assets in `BrowserPdfJsAdapter`, surfacing explicit `IMAGE_DECODE_FAILED` blocking reasons when an image fails to decode.
- **1D & 2D barcode detection:** Detects 1D vertical-bar barcodes before grid-rule removal and expands 2D QR/PDF417 detection while preserving zero false positives on form grids.
- **Fail-closed output withholding & browser SHA-256 verification:** Withholds `pdfBytes` and `redactedText` when `assurance.level === 'blocked'` (unless `allowUnverified: true`) in both `redactPdf` and the browser Web Worker (`type: 'blocked'`), verifies SHA-256 digests of all model, tokenizer, OCR, and WASM assets via `crypto.subtle`, and requires preloaded `ortWasmBytes`.
- **Node/Browser `ocrMode: 'never'` parity:** Separates input OCR policy (`ocrMode`) from post-burn output pixel verification (`verifyOutputPixels`) across Node and Browser adapters.
- **CLI filesystem safety & PII-free reporting:** Blocks symlink/hardlink self-overwrite via realpath + inode (`dev`/`ino`), refuses `--out` / `--text-out` inside input directories, preserves relative subdirectories under `--keep-filenames`, performs atomic temp+rename writes, defaults `--report-json` to neutral file IDs (`file-1`, ...; opt-in `--include-filenames`), sanitizes filesystem/dependency errors, and consistently returns exit code `2` on invalid arguments.
- **Clean TypeScript declarations & metadata:** Removes ambient `Buffer` from public CLI `.d.ts` declarations, re-exports `runCli` from `@tach-tax/redact/cli`, writes `Producer: tach-redact` without `CreationDate`/`ModDate` timestamps, and replaces `LICENSE` with verbatim canonical Apache-2.0 plus `NOTICE` and complete `THIRD_PARTY_NOTICES.md`.

## [0.2.0] - 2026-12-12

### Added & Changed
- Pixel-first unexplained-ink analysis (`inkMap.ts`) for hybrid/partial rasterized and vector-outlined tax forms, with ink-gap bar snapping and glyph-straddle verification.
- Single-owner `computeAssurance` verdict (`verified`, `review`, `blocked`) with explicit reason codes and CLI exit codes (`0`, `1`, `2`, `3`) plus `--accept-review`, `--no-pixel-verify`, and `--keep-filenames`.
- Post-burn output-pixel OCR closure with automatic re-burn and fuzzy edit-distance leak checking, plus Flate-decoded PDF content stream verification.
- Two-tier Zero-Corruption protection (`HARD` vs `CONTEXTUAL`), Unicode/rotated text run geometry, ZIP+4 suffix-only redaction, 2D barcode redaction, and browser Web Worker parity test harness.

## [0.1.0] - 2026-12-08

### Added
- Runtime-neutral browser-safe ESM redaction core (`@tach-tax/redact/core`, `@tach-tax/redact/types`, `@tach-tax/redact/protocol`):
  - Deterministic recognizers for SSN (dashed, dotted, anchored 9-digit, masked), ITIN, EIN (opt-in), DOB (label-anchored), account numbers, emails, and phones.
  - 2D box-anchor spatial engine for U.S. tax forms (W-2, 1099-INT/DIV/B/NEC/MISC/R/SA/G/K/DA, 1098, K-1, 1040, brokerage statements) plus AcroForm widget field & annotation extraction with full-widget bar coverage and document-wide propagation.
  - Zero-Corruption guard protecting dollar amounts, share counts, non-DOB trade dates, U.S. state codes (in context), W-2/8949 codes, CUSIPs/tickers, and empirically verified financial institution names.
  - Optional local ONNX NER runner (`Mozilla/smart-pii-redactor-v1-onnx`, SHA-256 verified) and offline `tesseract.js-core` WASM OCR fallback (`tessdata_fast` v4.1.0, SHA-256 verified) triggered by raster image coverage or sparse/garbled text.
  - Hybrid raster-burn + clean invisible text-layer PDF writer stripping original streams, XMP metadata, annotations, and AcroForm fields, plus fail-closed self-audit.
- Browser Web Worker adapters (`@tach-tax/redact/browser`, `@tach-tax/redact/worker`) supporting `connect-src 'none'` execution with in-thread PDF.js, ONNX Runtime Web, and `tesseract.js-core` OCR plus lazy per-page previews.
- Headless Node CLI (`tach-redact`) supporting single files, directories, `--report-json`, `--text-out`, `--redact-ein`, `--ocr`, `--ocr-data`, `--model-dir`, `--no-ner`, and `--allow-unverified`.
