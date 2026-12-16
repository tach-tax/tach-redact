# Changelog

All notable changes to `@tach-tax/redact` are documented in this file.

## [0.3.0] - 2026-12-16

### Security & Correctness Fixes
- **Zero-network ONNX Runtime telemetry opt-out:** Forces `ORT_DISABLE_TELEMETRY=1` (and disables `ort.env.telemetry` when exposed) before `onnxruntime-node` loads on the Node main thread, and refuses to initialize `onnxruntime-node` inside Node `worker_threads` unless `ORT_DISABLE_TELEMETRY=1` was inherited from the parent process environment.
- **Per-token invisible & occluded text elimination:** Walks PDF operator lists in paint order to drop render-mode-3/7 (`Tr=3`, including gapped `TJ` arrays and character-spaced `Tc` runs), zero-opacity (`ca=0`), and later opaque image or white-out rectangle occluded tokens per word token so hidden text is dropped from the rebuilt PDF text layer and `--text-out`.
- **Form 1040 multi-column layout, spouse/dependent names, anchored bare 9-digit SSNs, and common personal IDs:** Supports multi-anchor IRS headers (taxpayer, spouse, dependent, and preparer names), label-anchored bare 9-digit SSNs (never misclassifying unformatted wage/amount numbers), written `DD Month YYYY` dates of birth (`Birth:` / `DOB`), `Phone no.` labels, checking/savings/customer numbers, and single-value driver's license, passport, and state ID anchors without row spillover.
- **Rotated `/Rotate 180` reading-order normalization:** Groups 180°-rotated lines right-to-left along reading order and positions rebuilt text runs within exact run bounds so labels and values (e.g., ABA routing numbers and phones) match accurately regardless of page rotation.
- **Zero false-positive SSN on IRS form titles + tax years:** Prevents `Form 1099-B 2025` (and all other IRS form identifiers followed by a tax year) from triggering OCR `B→8` / `S→5` confusable SSN redactions or overriding protected form/year tokens.
- **Per-page, per-region, and per-role form-floor verification:** Evaluates expected identifier floors independently on every non-continuation form region (including stacked distinct and repeated forms on one page, and Form 1040 taxpayer/spouse/dependent rows with `requireTin: true` on spouse rows and non-dependent TIN counting), preventing generic `"Page 2 of 2"` or stray `"continued"` text from bypassing floors.
- **Hardened self-audit & assurance closure:** Enforces `selfAudit.passed === (verdict === 'pass')`, fails `verdict` to `unverified` whenever unexpected per-page `protectedTokensPreserved` drops or `residualSuspiciousCount > 0` occur, runs post-burn pixel verification and bar opacity checks (overall `>= 0.50` + top/bottom border bands `>= 0.80` + interior white-stripe rejection) against re-encoded output PDF bytes after merging overlapping bars, applies box-overlap protected-token conflict resolution (`enforceZeroCorruption`) to all re-burn findings, excludes protected trade dates and W-2 employer state IDs from suspicious digit-run checks, and flags grouped 10–19 digit sequences and unresolved birth-era dates.
- **`/UserUnit` coordinate scaling:** Scales PDF.js text advance width and height by the viewport linear scale factor so `/UserUnit` pages (`2`, `0.5`, etc.) compute accurate text boxes.
- **CCITT G4 / JBIG2 / JPEG2000 decoder support & SHA-256 verification:** Configures local `wasmUrl`, `standardFontDataUrl`, and `cMapUrl` in `NodePdfJsAdapter` and SHA-256-verified in-memory `BinaryDataFactory` WASM assets in `BrowserPdfJsAdapter` / `workerEntry.ts` (including inherited page `/Resources` inspection), failing closed with `IMAGE_DECODE_FAILED` whenever a JPX/JBIG2 scan lacks required decoders or fails to decode.
- **1D, USPS IMb, & 2D barcode detection:** Covers full 1D vertical and 90°/270°-rotated horizontal barcode extents (including wide 4-module bars), adds 4-state USPS Intelligent Mail Barcode (IMb) / POSTNET detection (horizontal and rotated), supports compact 24pt through large 90pt+ QR codes and stacked PDF417/2D grids, and eliminates 2D false positives on scanned text lines.
- **Fail-closed output withholding & Node/Browser parity:** Withholds `pdfBytes` and `redactedText` when `assurance.level === 'blocked'` (unless `allowUnverified: true`) in both `redactPdf` and the browser Web Worker (`type: 'blocked'`), verifies SHA-256 digests of all model, tokenizer, OCR, ORT WASM, and PDF.js WASM assets via `crypto.subtle`, and aligns Node/Browser structured `blocked` behavior across all `ocrMode` settings (`auto`, `always`, `never`).
- **CLI & API filesystem safety, `--force`, & PII-free reporting:** Blocks symlink/hardlink self-overwrite via realpath + inode (`dev`/`ino`), refuses overwriting existing outputs without `--force` (CLI) / `force: true` (`redactPdfFile`), rejects `--out` / `--text-out` inside input directories or colliding with each other, preserves relative subdirectories under `--keep-filenames`, performs atomic temp+rename writes, warns on stale PDF or text-only outputs after blocked reruns, defaults `--report-json` and stdout to neutral input/output labels (`file-1`, `output-1.pdf`; opt-in `--include-filenames`), sanitizes usage and filesystem errors (never echoing raw filenames in extra-arg, `--ocr`, or unknown-flag errors), and consistently returns exit code `2` on invalid arguments.
- **Clean TypeScript declarations & metadata:** Removes ambient `Buffer` from public CLI `.d.ts` declarations, re-exports `runCli` from `@tach-tax/redact/cli`, writes `Producer: tach-redact` without `CreationDate`/`ModDate` timestamps, and replaces `LICENSE` with verbatim canonical Apache-2.0 plus `NOTICE` and complete `THIRD_PARTY_NOTICES.md`.

### Breaking / Migration Notes (`0.2.x` -> `0.3.0`)
- **`BrowserOnnxLoadOptions.wasmBinary` is now required:** Browser callers initializing `BrowserOnnxNerAdapter` or `@tach-tax/redact/worker` must preload and pass `ortWasmBytes` (the worker verifies its SHA-256 digest and no longer fetches same-origin WASM).
- **`WorkerResponse` adds a `blocked` variant:** Exhaustive switches over `WorkerResponse` must handle `msg.type === 'blocked'` (which omits `pdfBytes` and `redactedText` unless `allowUnverified: true` was requested).
- **CLI existing-file overwrite protection:** Overwriting an already-existing `--out` or `--text-out` file now requires `--force`.
- **Node `worker_threads` telemetry guard:** When calling `NodeOnnxNerAdapter.load()` or `redactPdfFile()` with NER inside a Node `worker_thread`, export `ORT_DISABLE_TELEMETRY=1` in the parent process environment before spawning the worker.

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
