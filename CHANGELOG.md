# Changelog

All notable changes to `@tach-tax/redact` are documented in this file.

## [Unreleased]

## [0.5.0] - 2026-12-31

### Breaking Changes (Redaction-First Contract)
- **Removed structured tax interpretation from `@tach-tax/redact`:** Deleted `prepareAuditedDocument`, `extractFormBoxReads`, `formatAuditedFiguresText`, `FORM_MANIFESTS`, `resolveDocumentCalendarYear`, `extractPageYearTokens`, `PreparedDocument`, `PreparedField`, `BoxRead`, and the `tach-redact prepare` CLI subcommand (`--approve`, `--out-json`). `@tach-tax/redact` focuses strictly on trustworthy local PII redaction and faithful preservation of rendered pixels and audited text, leaving tax interpretation to downstream reasoning agents and tax engines.
- **Redact ALL EINs by default (`redactEin: true`):** Core (`redactPdf`), CLI (`tach-redact`), Node helpers (`redactPdfBufferNode`, `redactPdfFile`), and the browser Web Worker (`@tach-tax/redact/worker`) now redact all EINs by default (pass `--keep-ein` or `{ redactEin: false }` to explicitly keep labelled employer/payer/lender EINs; bare `EIN` labels can never authorize disclosure).
- **Strict CLI `--out` isolation:** `tach-redact <in> --out <out>` now writes `--out` **only** when the verdict is `verified`. Fidelity-only `review` runs never write to `--out` (pass a separate `--preview-out <path>` for local non-verified inspection).

### Added & Hardened (M10 Privacy, Fidelity & Export Isolation)
- **Explicit allowlisted agent export (`buildAgentExport`):** Returns a frozen, allowlisted `AgentHandoffArtifact` (`verdict`, neutral `filename`, `pdf`, `pageCount`, optional `auditedText`) strictly bound to `verified` sealed bytes — excluding local original previews, source filenames/paths, raw OCR, and internal reports.

### Security, Correctness & Architecture (M10 Hardening — included in 0.5.0)

- **REDACT-S1 (Positive disclosure & independent witness):** Enforced AST-verified witness independence (`outputWitness.ts`, `outputAudit.ts`, `witnessChecks.ts`, `pdfStructure.ts`), evidence-outranks-exemptions for non-employer ID labels (including signed/decimal/EIN/offset-column shapes), spelled-out and anchored property addresses, tax-vocabulary role names, and case-insensitive compound surname reconciliation.
- **REDACT-S2 (Canonical monetary syntax & sign ownership):** Modularized `displayedAmount.ts` (`moneySyntax.ts`, `amountOwnership.ts`, `signInk.ts`, `amountReconciliation.ts`), adding `USD`/`US$` currency prefix handling, unified raster/textual sign-uncertainty envelopes, trailing accounting markers (`CR`/`DR`/`(loss)`), split-token accounting and fractional-cent handling, exact emitted-run reconciliation across 0°/90°/180°/270° rotations, and deep-frozen preservation obligations.
- **REDACT-S3/S4 (Manifest ownership & multi-form isolation):** Extracted `manifestAnchors.ts`, `formCells.ts`, `formFooters.ts`, and `prepare.ts` with 2D manifest partitioning, pre-region atomic amount extraction, 1099-INT/1099-DIV/1099-NEC Box 4 extraction, value-column header & pre-printed `$` handling, segment-level/wrapped reference filtering, and upright reading-frame projection for rotated pages.
- **REDACT-S5 (Sealed release boundary):** Enforced canonical `sealRelease` validation across `buildRedactWorkerResponse` and `workerEntry.ts` before staging previews, retaining job bytes, or serializing verified/fidelity-review payloads.
- **REDACT-S6 (Calendar-year ownership):** Extracted `yearRoles.ts` with compile-time branded `CalendarYear` vs `RevisionDate`, monetary-token reservation, and stacked/separated metadata-year exclusion.

### Added
- `tach-redact prepare` reviews verified W-2 and 1099 figures locally and releases JSON only after batch approval.
- `--layout-json` and `--text-stdout` use only verified surviving text. Optional local layout commands supply boxes only.
- Browser worker `result` messages carry `auditedText` (`formatAuditedText` of the audited handle) only for `verified` runs without `allowUnverified`.
- Experimental PP-OCRv6 OCR for Node and browser workers with ink-aligned character boxes, shared local ONNX sessions for OCR and NER, and SHA-256 verification. Tesseract remains the default.
- `tach-redact setup` provisions Small or Tiny models. `setup --check` verifies the cache offline. Use `--ocr-engine paddle` to opt in independently of `--ocr auto|always|never`.

### Security, Correctness & Architecture
- `locateRange` keeps UTF-16 offsets through detection and burn. Aligned glyph boxes isolate sub-token identifiers and ZIP+4 suffixes while preserving adjacent amounts in the PDF, text output, and audited document; estimated geometry pads interior cut boundaries safely (clamped to the token's outer edges), covers colliding shared tokens, and reports protected-fragment loss.
- `OcrEngine` accepts page, region and sparse requests and returns boxes in the original input pixels. Tesseract remains the default offline backend. Legacy `OcrAdapter` callers remain supported, and each crop is recognized independently.
- **Unified post-burn surviving-token finalization & `AuditedDocument` capability boundary:** Computes surviving tokens strictly after final bar extension, merging, pixel rounding, and deskew so the rebuilt PDF text layer, `--text-out`, and `survivingPages` always share one post-burn projection. Issues a nominal, deeply frozen, brand-checked `AuditedDocument` handle exclusively from finalization for `verified` runs (never for `review`, `blocked`, or `allowUnverified`).
- **Solid opaque black masks:** Paints solid opaque black bars without white raster text labels (preserving `[REDACTED:<CATEGORY>]` placeholders in the rebuilt text layer and preview UI), strengthening raw and re-encoded mask opacity checks and narrowing post-burn OCR noise suppression to opacity-verified bars only.
- **Per-page streaming raster memory:** Streams burn rendering and post-burn pixel verification one page at a time, releasing each rendered page surface immediately in `finally` blocks instead of retaining all 300-DPI page rasters in memory across multi-page documents.

### Breaking / Internal API Notes
- `RedactPdfResponse` no longer carries `redactedText` or `pageTexts`. Unaudited text never leaves the browser worker; read `auditedText`, or the output PDF's text layer.
- Removed `BurnOutput.burnedSurfaces` (output pixel verification now streams pages on demand from encoded output PDF bytes).
- `verifyOutputPixels` now accepts `Iterable<BurnedPageSurface> | AsyncIterable<BurnedPageSurface>` and relies exclusively on per-page opacity-verified `BurnedPageSurface.verifiedBars` rather than a separate unverified bar map parameter.

## [0.3.0] - 2026-12-16

### Security & Correctness Fixes
- **Zero-network ONNX Runtime telemetry opt-out:** Forces `ORT_DISABLE_TELEMETRY=1` (and disables `ort.env.telemetry` when exposed) before `onnxruntime-node` loads on the Node main thread, and refuses to initialize `onnxruntime-node` inside Node `worker_threads` unless `ORT_DISABLE_TELEMETRY=1` was inherited from the parent process environment.
- **Per-token invisible & occluded text elimination:** Walks PDF operator lists in paint order to drop render-mode-3/7 (`Tr=3`, including gapped `TJ` arrays and character-spaced `Tc` runs), zero-opacity (`ca=0`), and later opaque image or white-out rectangle occluded tokens per word token so hidden text is dropped from the rebuilt PDF text layer and `--text-out`.
- **Form 1040 multi-column layout, spouse/dependent names, anchored bare 9-digit SSNs, and common personal IDs:** Supports multi-anchor IRS headers (taxpayer, spouse, dependent, and preparer names), label-anchored bare 9-digit SSNs (never misclassifying unformatted wage/amount numbers), written `DD Month YYYY` dates of birth (`Birth:` / `DOB`), `Phone no.` labels, checking/savings/customer numbers, and single-value driver's license, passport, and state ID anchors without row spillover.
- **Rotated `/Rotate 180` reading-order normalization:** Groups 180°-rotated lines right-to-left along reading order and positions rebuilt text runs within exact run bounds so labels and values (e.g., ABA routing numbers and phones) match accurately regardless of page rotation.
- **Zero false-positive SSN on IRS form titles + tax years:** Prevents `Form 1099-B 2025` (and all other IRS form identifiers followed by a tax year) from triggering OCR `B→8` / `S→5` confusable SSN redactions or overriding protected form/year tokens.
- **Per-page, per-region, and per-role form-floor verification:** Evaluates expected identifier floors independently on every standard non-continuation form region (including stacked distinct and repeated forms >= 72pt apart on one page while ignoring trailing page footers, and tight-spaced Form 1040 taxpayer/spouse/dependent rows with center-based role matching and non-dependent TIN counting), preventing generic `"Page 2 of 2"` or stray `"continued"` text from bypassing floors.
- **Hardened self-audit & assurance closure:** Enforces `selfAudit.passed === (verdict === 'pass')`, fails `verdict` to `unverified` whenever unexpected per-page `protectedTokensPreserved` drops, threshold-based painted-bar visual occlusion (`>= 20%` of protected token area), or `residualSuspiciousCount > 0` occur, runs post-burn pixel verification (ignoring non-identifier OCR noise substantially contained inside opacity-verified bars via exact 2D geometric union — `>= 80%` union area, or `>= 75%` horizontal union width centered inside a bar with `>= 50%` vertical token-height coverage — while retaining any token with two or more digits or `:@/-`) and rotation-aware bar opacity checks (overall `>= 0.50` + top/bottom border bands `>= 0.80` + interior white-stripe rejection) against re-encoded output PDF bytes while preventing bar merges from covering protected amounts, applies box-overlap protected-token conflict resolution (`enforceZeroCorruption`) to output-pixel re-burn findings, excludes protected trade dates and W-2 employer state IDs from suspicious digit-run checks, and flags grouped 10–19 digit sequences and unresolved birth-era dates.
- **`/UserUnit` coordinate scaling:** Scales PDF.js text advance width and height by the viewport linear scale factor so `/UserUnit` pages (`2`, `0.5`, etc.) compute accurate text boxes.
- **CCITT G4 / JBIG2 / JPEG2000 decoder support & SHA-256 verification:** Configures local `wasmUrl`, `standardFontDataUrl`, and `cMapUrl` in `NodePdfJsAdapter` and SHA-256-verified in-memory `BinaryDataFactory` WASM assets in `BrowserPdfJsAdapter` / `workerEntry.ts` (including inherited page `/Resources` inspection), failing closed with `IMAGE_DECODE_FAILED` whenever a JPX/JBIG2 scan lacks required decoders or fails to decode.
- **1D, USPS IMb, & 2D barcode detection (digital & scanned pages):** Covers full 1D vertical and 90°/270°-rotated horizontal barcode extents (including wide 4-module bars), 4-state USPS Intelligent Mail Barcode (IMb) / POSTNET (horizontal and rotated), compact 24pt through large 90pt+ QR codes, and structural ISO/IEC 15438 start/stop pattern detection (`8:1:1:1:1:1:1:3` / `7:1:1:3:1:1:1:2:1`) across complementary 144, 288, and 300 DPI scans with union-expanded box merging for horizontal (`0°/180°`) and vertical (`90°/270°`) PDF417 symbols (including compact/truncated symbols, lightly skewed scans, and symbols placed directly adjacent to printed text) while avoiding bold-heading false positives; prevents scanned-page OCR hallucinations from silently dropping detected barcodes (any high-confidence text override emits a `review` reason).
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
