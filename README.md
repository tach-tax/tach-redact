# `@tach-tax/redact`

Local PDF PII redaction for U.S. tax documents (W-2, 1099-B/DIV/INT/NEC/MISC/R/SA/G/K/DA, 1098, 1095-A, Schedule K-1, Form 1040, and brokerage statements) — designed to run in a `connect-src 'none'` browser Web Worker at [tach.tax/redact](https://tach.tax/redact) or locally via Node.js (`>= 22.14.0`).

## How It Works

1. **Zero-network local execution:**
   - **Browser Worker (`@tach-tax/redact/worker`):** Runs inside a `connect-src 'none'` Web Worker using preloaded, SHA-256-verified ArrayBuffers for OCR, ONNX Runtime Web WASM, NER weights, and optional PDF.js WASM image decoders (`openjpeg.wasm`, `jbig2.wasm`, `qcms_bg.wasm`) with zero `fetch()` calls.
   - **Node CLI (`tach-redact`) & Node API (`@tach-tax/redact/cli`):** Sets `ORT_DISABLE_TELEMETRY=1` on the main thread prior to loading optional `onnxruntime-node` so ONNX Runtime telemetry stays off, verifies SHA-256 digests of local OCR and NER assets, and performs zero runtime CDN downloads. When running inside Node `worker_threads` with NER or Paddle enabled, set `ORT_DISABLE_TELEMETRY=1` in the parent process environment before spawning the worker (otherwise NER fails closed to unavailable rather than loading `onnxruntime-node`).
2. **Three-layer PII detection (including filled AcroForm fields & annotations):**
   - **Layer 1 (Deterministic patterns):** SSN (dashed, dotted, space/comb-split, label-anchored 9-digit, IRS 9-digit comb widgets), ITIN, masked SSN (`XXX-XX-1234`, `***-**-1234`, `###-##-1234`), label-anchored DOB (`MM/DD/YYYY`, `YYYY-MM-DD`, `Month DD, YYYY`, `DD Month YYYY`), anchored account/checking/savings/customer/ABA routing numbers, valid IBANs, label-anchored driver's license / passport / state ID numbers, email, phone, and opt-in EIN.
   - **Layer 2 (2D box-anchor spatial engine):** Form-aware IRS box anchors (including taxpayer, spouse, and dependent roles), AcroForm widget field & appearance extraction, inline key-value extraction, rotated text normalization (`0°/90°/180°/270°`), header/footer repetition, and document-wide propagation.
   - **Layer 3 (Optional local ONNX NER):** Plugs into Apache-2.0 `Mozilla/smart-pii-redactor-v1-onnx` (`model_q4.onnx`, SHA-256 verified) on non-tabular blocks for `PERSON` and `STREET_ADDRESS`, paired with a verified financial-institution allowlist and legal-entity suffix guard.
3. **Tax-figure protection:** Dollar amounts, share counts, percentages, non-DOB trade dates, U.S. state codes (in state/address context), IRS form titles and tax years, W-2 Box 12/14 codes, Form 8949 codes, valid CUSIPs/ISINs, and employer/payer names and EINs (by default) are protected from automated removal during detection, output-pixel re-burn, and overlapping-bar merging. Rebuilt text-layer preservation is audited per page alongside a threshold-based visual check flagging the union of painted bars covering `>= 20%` of an expected protected token's area; any protected-token conflict, drop, or flagged occlusion downgrades assurance to `review`.
4. **Raster burn + rebuilt clean text layer:** Each page is rendered via `pdfjs-dist` (with local `wasmUrl` in Node and preloaded SHA-256-verified WASM decoders in Browser for CCITT G4 / JBIG2 / JPEG2000 scans; missing decoders on JPX/JBIG2 pages fail closed with `IMAGE_DECODE_FAILED`), redacted with solid black masks (categories remain in the report and synthetic text placeholders), and written into a brand-new `pdf-lib` PDF with no original content streams, XMP `/Metadata`, AcroForm fields, annotations, or `CreationDate`/`ModDate` timestamps (`Producer` is set to `tach-redact`). Render-mode-3/7 (`Tr=3`), zero-opacity (`ca=0`), and later opaque image or white-out rectangle occluded tokens are filtered per word token before rebuilding the text layer or `--text-out`.
5. **Offline local OCR & post-burn pixel verification:** The CLI defaults to PP-OCRv6 Tiny (Paddle) for scanned, hybrid and vector-outlined pages and for checking the pixels of the rebuilt PDF. PP-OCRv6 Small and Tesseract remain available explicitly.
6. **Fail-closed assurance & output withholding:** Re-reads the rebuilt PDF text layer and Flate-decoded content streams via an independent output witness (zero detector/zoning/exemption imports), checks per-page and stacked same-page form identifier floors for standard IRS forms (including Form 1040 taxpayer/spouse/dependent rows), verifies bar opacity on re-encoded pages, and enforces a default-`ambiguous` same-row classifier (`value | identifier | structural | ambiguous`). W-2, 1099-B, 1099-DIV, 1099-INT, 1099-NEC, 1040 and RSU statements require a street address mask in addition to name and TIN masks to qualify as verified. Unlabelled all-digit CUSIPs, bare digits, ambiguous layouts, and degraded OCR reads route honestly to `review`. `blocked` jobs and `privacyUncertain: true` `review` jobs withhold shareable output files/bytes across core, browser worker, and CLI.

## Honest Scope & Limits

- **Supported identifiers:** SSN, ITIN, masked SSN, names (taxpayer, spouse, dependent, recipient, preparer), street addresses & ZIP+4 suffixes, label-anchored DOB, label-anchored account/routing/checking/savings/customer numbers, label-anchored driver's license / passport / state ID numbers, emails, phone numbers, common 1D / USPS IMb / 2D barcodes (QR, and horizontal/vertical ISO/IEC 15438 PDF417 detected via start/stop bar patterns across 144, 288, and 300 DPI scans) on digital and scanned pages, and all EINs by default (pass `--keep-ein` to keep explicitly labelled employer/payer EINs).
- **Not reliably covered automatically:** Unlabeled arbitrary ID numbers, handwritten notes or signatures, low-resolution/heavily degraded scans, very small/low-resolution/heavily degraded or non-standard barcodes (e.g., Aztec/MaxiCode/DataBar, ultra-compact PDF417 below ~0.4–0.5 pt typical minimum module width depending on scan resolution, or damaged PDF417 missing intact start/stop guards), and unusual or densely customized multi-form layouts that diverge from standard IRS form structure.
- **Inspect every redacted page before sharing.** Even when all automated checks pass (`verified` / `CHECKS PASSED`), visual inspection remains essential.

## Quick Start (CLI)

Install the native canvas renderer and ONNX Runtime, then run `tach-redact setup` once to download and verify PP-OCRv6 Tiny (6.30 MB). Redaction runs offline.

```bash
# 1. Install the CLI and its rendering and OCR dependencies
npm install -g @tach-tax/redact @napi-rs/canvas onnxruntime-node

# 2. Download Tiny once and verify the cache offline
tach-redact setup
tach-redact setup --check

# 3. Redact a PDF locally (deterministic + 2D spatial + NER + OCR verification; writes output only when verified)
tach-redact ./W2_2025.pdf --out ./W2_2025.redacted.pdf

# Or run directly via npx
npx -p @napi-rs/canvas -p onnxruntime-node -p @tach-tax/redact tach-redact ./W2_2025.pdf --out ./W2_2025.redacted.pdf

# Redact a folder of tax PDFs (defaults to privacy-safe names: redacted-1.pdf, redacted-2.pdf, ...)
tach-redact ~/taxes-raw/ --out ~/taxes-redacted/ --text-out ~/taxes-text/

# Emit a JSON summary (neutral file IDs like file-1, counts, normalized boxes, assurance; zero raw PII)
tach-redact ./1099B.pdf --out ./1099B.redacted.pdf --report-json
# Note: --no-ner marks privacyUncertain: true and ALWAYS withholds output files even with --accept-review.
```

### Prepare figures locally

```bash
tach-redact form.pdf --out clean.pdf --layout-json layout.json --text-stdout
```

Tach Redact reviews a PDF or folder in order. It prints neutral labels, available tax years, forms, amounts and page numbers to stderr. In a terminal, answer `y` once to release the batch. Without a terminal, JSON is withheld with exit code 3 unless you pass `--approve`. Use `--out-json` for an atomic file outside the input folder. Omit it for stdout. Only `--include-filenames` puts source basenames in the bundle.

Verified documents can contribute W-2 boxes 1 and 2, 1099-INT boxes 1 and 4, 1099-DIV boxes 1a, 1b, and 4, and 1099-NEC boxes 1 and 4. Each value preserves printed digits and points to a one-based page, page-local token IDs and bounds in top-left PDF points. Missing or ambiguous fields are omitted. Unrecognized pages contribute monetary figures only. Review and blocked entries contain only a label and status, even after approval. Approved batches exit 1 if any file was blocked, 3 if any still need review, otherwise 0.

For local inspection, `--layout-json` writes surviving words, lines and tables. `--text-stdout` prints the surviving lines. Both require `verified` and are withheld on `review` and `blocked`. Companion files (`--text-out`, `--layout-json`) are published before the PDF, which is published last as the commit marker. Inspect these sensitive outputs before sharing.

Optionally pass `--layout-provider "/absolute/path/to/program --option"` to `--layout-json`. Use only a trusted, isolated local program. It runs with your system permissions. Each invocation receives one JSON line with `pageIndex`, `width`, `height` and `survivingBoxes` (IDs and rectangles only). Return one JSON array of tables on one line, each with `bounds` and `cells` containing `row`, `column` and `bounds`. Rectangles use `{x,y,w,h}`. Tach Redact rebuilds text from verified words and keeps tables out of approved JSON. Invalid responses, responses over 1 MiB and runs exceeding 30 seconds fail closed.

### Choosing an OCR engine

The CLI uses `--ocr-engine paddle --variant tiny` for local OCR and post-burn pixel verification. Only `setup` downloads files. It verifies each detector, recognizer and configuration against a pinned SHA-256 digest before installing it. Setup and processing accept the same `--cache-dir <dir>` (default `$XDG_CACHE_HOME/tach-redact/ppocrv6`, normally `~/.cache/tach-redact/ppocrv6`).

If a page needs OCR and the selected Paddle files are missing, the CLI stops with exit code 2. Run `tach-redact setup` or explicitly choose Tesseract with local language data. The CLI never switches engines automatically. Native PDFs that need no input OCR still produce output without a model download. Skipping post-burn pixel verification gives `PIXEL_VERIFY_SKIPPED` and requires review (exit 3, or 0 with `--accept-review`). Input OCR policy and post-burn verification remain independent. Both passes use the selected engine and may share recognition errors.

```bash
# Use Small instead of Tiny
tach-redact setup --variant small
tach-redact input.pdf --out output.pdf --variant small

# Use Tesseract with local tessdata_fast v4.1.0
tach-redact input.pdf --out output.pdf --ocr-engine tesseract --ocr-data ./eng.traineddata
```

For the browser worker, preload `ortWasmBytes` and `paddleAssets: { variant: 'tiny', detBytes, recBytes, dictText }` in the init request. Supply both ONNX files as ArrayBuffers and the full, unmodified recognizer `inference.yml` as UTF-8 text. The worker checks each digest before loading a model. Omit `paddleAssets` to use the existing Tesseract assets. A rejected Paddle group leaves OCR unavailable. Terminate the worker when finished.

### Optional NER and Tesseract assets

Redaction never downloads models. Install `onnxruntime-node` and place verified assets in `~/.cache/tach-redact/models/mozilla-smart-pii-v1/` (or set `TACH_REDACT_MODEL_DIR` / `--model-dir`):

- **ONNX NER (`Mozilla/smart-pii-redactor-v1-onnx`, Apache-2.0):**
  - Model URL: `https://huggingface.co/Mozilla/smart-pii-redactor-v1-onnx/resolve/main/onnx/model_q4.onnx`
    - SHA-256: `d4d7a4f984bd57032bc9a8d4c642879d5b460b995a317082f22d6e5d964c0357`
  - Tokenizer URL: `https://huggingface.co/Mozilla/smart-pii-redactor-v1-onnx/resolve/main/tokenizer.json`
    - SHA-256: `34db0a1703b637fb1be0fd0a16496d73a0ef728fb37f35bbcfa4936a8f331fe1`
- **Tesseract OCR (`tessdata_fast` v4.1.0, Apache-2.0):**
  - URL: `https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/eng.traineddata`
  - SHA-256: `7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2`
  - Default path: `~/.cache/tach-redact/eng.traineddata` (or `TACH_REDACT_OCR_DATA` / `--ocr-data`)

### CLI Flags

| Flag | Description |
| --- | --- |
| `-o, --out <path>` | Output PDF file or directory (required; must differ from input and cannot be inside input directory) |
| `--report-json` | Emit JSON summary to stdout (neutral `file-N` / `output-N.pdf` IDs, counts, normalized boxes, OCR & assurance status) |
| `--include-filenames` | Include original input/output filenames in `--report-json` and stdout (omitted by default to avoid echoing PII filenames) |
| `--text-out <path>` | Write line-preserving redacted plain text file or directory |
| `--redact-ein` | Redact all EINs (default in v0.5.0) |
| `--keep-ein` | Keep explicitly labelled employer/payer/lender EINs visible |
| `--preview-out <path>` | Write a separate local-only preview PDF on fidelity-only review (never `--out`) |
| `--no-ner` | Disable optional local ONNX NER layer (adds `NER_DISABLED` review reason) |
| `--model-dir <dir>` | Path to local SHA-256-verified `Mozilla/smart-pii-redactor-v1-onnx` directory (or `TACH_REDACT_MODEL_DIR`) |
| `--ocr-engine <engine>` | `paddle` (default) or `tesseract` |
| `--variant <size>` | PP-OCRv6 `tiny` (default) or `small`, including for `setup` |
| `--cache-dir <dir>` | PP-OCRv6 cache directory for setup and processing |
| `--ocr-data <path>` | Tesseract only. Path to local SHA-256-verified `eng.traineddata` (or `.gz`) (or `TACH_REDACT_OCR_DATA`) |
| `--ocr <auto\|always\|never>` | Local input OCR policy for scanned pages (default: `auto`; does not disable post-burn pixel verification) |
| `--no-pixel-verify` | Skip post-burn output pixel OCR verification (adds `PIXEL_VERIFY_SKIPPED` review reason) |
| `--accept-review` | Exit `0` (instead of `3`) when assurance level is `review` (never grants file release on `privacyUncertain: true` review) |
| `--keep-filenames` | Preserve relative input paths in directory mode instead of privacy-safe `redacted-N.pdf` names |
| `--force` | Allow overwriting a pre-existing PDF, text or JSON file (refused by default) |
| `-h, --help` | Show CLI usage and exit `0` |

### Redaction Exit Codes

| Exit Code | Meaning | Output Written by Default |
| --- | --- | --- |
| `0` | `verified` (all checks including NER and post-burn pixel verification passed), or `review` with `--accept-review` | Yes for `verified` (or fidelity-only `review` preview); withheld on `privacyUncertain: true` review |
| `1` | `blocked` (audit leak, residual pixel finding, unscanned image-only page, image decode failure, or visual bar failure) or fatal runtime error | No |
| `2` | Invalid arguments, setup failure or missing/corrupt required Paddle assets | No output for the affected file |
| `3` | `review` required (missing NER, skipped pixel verification, ambiguous tokens, zero redactions, unmet per-page form floor, unread regions, etc.) | Withheld when `privacyUncertain: true`; local non-verified preview PDF only when `privacyUncertain: false` |

## Programmatic Usage

### Exports

- `@tach-tax/redact` / `@tach-tax/redact/core`: Runtime-neutral pure-TypeScript core (zero Node built-ins; runs in browsers, Web Workers, and Node).
- `@tach-tax/redact/browser`: Browser `OffscreenCanvas`, `pdfjs-dist`, `onnxruntime-web`, and in-thread `tesseract.js-core` OCR adapters.
- `@tach-tax/redact/worker`: Browser `connect-src 'none'` Web Worker entrypoint (verifies SHA-256 asset digests and returns `type: 'blocked'` without bytes on blocked jobs).
- `@tach-tax/redact/cli`: Node.js adapters, `redactPdfBufferNode`, `redactPdfFile`, and `runCli`.

Verified in-process results include an `audited` handle (`result.verdict === 'verified'`). Its read-only `pages` contain surviving text and OCR tokens in output PDF coordinates. The handle is withheld for `review`, `blocked`, or disabled ink checks, and is never sent in worker messages or CLI reports.

### Copy redacted text in the browser

`formatAuditedText` groups surviving lines and figures under one-based page headings. It accepts only the in-process audited handle. For a shorter figures summary, use the existing preparation helper with a neutral label. Inspect the text before pasting it into a chat.

The browser worker sends `auditedText` and `pdfBytes` on `result` (`verdict: 'verified'`) messages only. Fidelity-only `review` (`privacyUncertain: false`) carries `previewPdfBytes` without `auditedText`; `privacyUncertain: true` `review` and `blocked` messages carry reasons and report only (zero PDF bytes, text, or previews).

```ts
import { buildAgentExport, formatAuditedText } from '@tach-tax/redact/browser';

if (result.audited) {
  const text = formatAuditedText(result.audited);
  const handoff = buildAgentExport(result, { includeText: true });
}
```

### Node Example

The direct Node API retains its Tesseract default. Set `ocrEngine: 'paddle'` to use the CLI's Tiny model. The optional `variant` and `cacheDir` select a different Paddle model or cache.

```ts
import { readFileSync, writeFileSync } from 'node:fs';
import { redactPdfBufferNode, runCli } from '@tach-tax/redact/cli';

const inputBytes = new Uint8Array(readFileSync('sample-w2.pdf'));
const result = await redactPdfBufferNode(inputBytes, {
  ocrEngine: 'paddle',
  enableNer: false,
  ocrMode: 'auto',
});

if (result.report.assurance.level !== 'blocked') {
  writeFileSync('sample-w2.redacted.pdf', result.pdfBytes);
}
console.log(result.report.assurance.level, result.report.countsByCategory);

// Or invoke the CLI runner programmatically:
const exitCode = await runCli(['sample-w2.pdf', '--out', 'out.pdf']);
```

### Runtime-Neutral Core Example

```ts
import { redactPdf } from '@tach-tax/redact';

const result = await redactPdf(pdfBytes, { pdf, canvas, ocr, ner }, {
  ocrMode: 'auto',
  verifyOutputPixels: true,
});
```

## License

Apache-2.0 — see [LICENSE](./LICENSE), [NOTICE](./NOTICE), and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md). All runtime dependencies use permissive licenses (Apache-2.0, MIT, BSD-2-Clause, BSD-3-Clause, 0BSD, ISC, Zlib).
