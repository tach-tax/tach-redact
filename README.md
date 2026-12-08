# `@tach-tax/redact`

Local PDF PII redaction for U.S. tax documents (W-2, 1099-B/DIV/INT/NEC/MISC/R/SA/G/K/DA, 1098, Schedule K-1, Form 1040, and brokerage statements) — designed to run in the browser at [tach.tax/redact](https://tach.tax/redact) or locally via Node.js (`>= 22.23.4`).

## How It Works

1. **Runs locally on your device:** PDF bytes are processed locally in a `connect-src 'none'` browser Web Worker or via the local Node CLI with no outbound CDN fetches.
2. **Three-layer PII detection (including filled AcroForm fields & annotations):**
   - **Layer 1 (Deterministic patterns):** SSN (dashed, dotted, anchored 9-digit, or IRS 9-digit comb widget), ITIN, masked SSN (`XXX-XX-1234`, `***-**-1234`), anchored DOB, anchored account and ABA routing numbers, email, phone, and opt-in EIN.
   - **Layer 2 (2D box-anchor spatial engine):** Form-aware IRS box anchors, AcroForm widget field & annotation extraction (burning the entire widget rect when any field value is redacted), inline key-value extraction, header/footer repetition, and adjacent multi-token document-wide propagation.
   - **Layer 3 (Optional local ONNX NER):** Plugs into Apache-2.0 `Mozilla/smart-pii-redactor-v1-onnx` (`model_q4.onnx`, SHA-256 verified) on non-tabular blocks for `PERSON` and `STREET_ADDRESS`, paired with an empirically verified financial-institution allowlist and two-tier legal-entity suffix guard.
3. **Tax-figure protection:** Dollar amounts, share counts, percentages, non-DOB trade dates, U.S. state codes (in state/address context), W-2 Box 12/14 codes, Form 8949 codes, CUSIPs, and employer/payer names and EINs (by default) are protected from automated removal.
4. **Raster burn + rebuilt clean text layer:** Each page is rendered to pixels, redacted with opaque labelled bars (`[SSN]`, `[NAME]`, `[ADDR]`, `[ACCT]`), and written into a brand-new `pdf-lib` PDF without original content streams, XMP `/Metadata`, AcroForm fields, or annotations (writing standard `pdf-lib` `/Info` fields with Producer set to `tach-redact`). A fresh invisible text layer is rebuilt from surviving visible tokens plus `[REDACTED:TYPE]` markers.
5. **Offline local OCR fallback:** Image-only, image-covered (`>= 50%` page area), opaque-annotation, or rotated scans (`0°/90°/180°/270°`, plus small-angle tilt deskew) run offline using `tesseract.js-core` WASM with SHA-256-verified `tessdata_fast` v4.1.0 `eng.traineddata` (zero CDN downloads).
6. **Fail-closed self-audit:** Re-reads the rebuilt PDF text layer, checks residual PII patterns (including spatial SSN anchors), inspects PDF catalog/page/`/Info` structure via `pdf-lib`, and verifies painted bar opacity. By default, outputs that fail self-audit, fail OCR, or contain unscanned pages are blocked unless `--allow-unverified` is explicitly passed.

## Honest Limit

Automated detection is a redaction and data-minimization aid and can miss identifiers on unusual layouts, handwritten annotations, or low-resolution scans. **Inspect every redacted page before sharing.**

## CLI Usage

The Node CLI requires optional peer `@napi-rs/canvas` for rendering (and optional `onnxruntime-node` when running with local ONNX NER). Pass `--no-ner` to run deterministic + 2D spatial rules without `onnxruntime-node`.

```bash
# Install CLI + native canvas renderer (add onnxruntime-node to enable local NER)
npm install -g @tach-tax/redact @napi-rs/canvas

# Or run directly via npx
npx -p @napi-rs/canvas -p @tach-tax/redact tach-redact ./W2_2025.pdf --out ./W2_2025.redacted.pdf --no-ner

# Redact a folder of tax PDFs and write clean redacted text copies
tach-redact ~/taxes-raw/ --out ~/taxes-redacted/ --text-out ~/taxes-text/

# Emit a JSON summary (basenames, counts, normalized boxes, OCR & audit status; no raw PII values)
tach-redact ./1099B.pdf --out ./1099B.redacted.pdf --report-json
```

### Downloading Optional Local OCR & NER Assets (SHA-256 Verified)

Neither the CLI nor the browser worker downloads models at runtime. Place verified files in `$XDG_CACHE_HOME/tach-redact` (default `~/.cache/tach-redact`) or pass `--ocr-data` / `--model-dir`:

- **OCR (`tessdata_fast` v4.1.0, Apache-2.0):**
  - URL: `https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/eng.traineddata`
  - Expected SHA-256: `7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2`
  - Default path: `~/.cache/tach-redact/eng.traineddata` (or `TACH_REDACT_OCR_DATA` / `--ocr-data`)
- **ONNX NER (`Mozilla/smart-pii-redactor-v1-onnx`, Apache-2.0):**
  - Model URL: `https://huggingface.co/Mozilla/smart-pii-redactor-v1-onnx/resolve/main/onnx/model_q4.onnx` (SHA-256 `d4d7a4f984bd57032bc9a8d4c642879d5b460b995a317082f22d6e5d964c0357`)
  - Tokenizer URL: `https://huggingface.co/Mozilla/smart-pii-redactor-v1-onnx/resolve/main/tokenizer.json` (SHA-256 `34db0a1703b637fb1be0fd0a16496d73a0ef728fb37f35bbcfa4936a8f331fe1`)
  - Default dir: `~/.cache/tach-redact/models/mozilla-smart-pii-v1/` (or `TACH_REDACT_MODEL_DIR` / `--model-dir`)

### CLI Flags

| Flag | Description |
| --- | --- |
| `--out <path>` | Output PDF file or directory (required; must differ from input) |
| `--report-json` | Emit JSON report to stdout (basenames, counts, normalized boxes, NER, OCR & audit status) |
| `--text-out <path>` | Write line-preserving redacted plain text file or directory |
| `--redact-ein` | Also redact employer/payer EINs (kept visible by default so forms stay distinguishable) |
| `--no-ner` | Disable optional local ONNX NER layer (run deterministic + 2D spatial only) |
| `--model-dir <dir>` | Path to local SHA-256-verified `Mozilla/smart-pii-redactor-v1-onnx` directory (or set `TACH_REDACT_MODEL_DIR`) |
| `--ocr-data <path>` | Path to local SHA-256-verified `eng.traineddata` (or `.gz`) for offline OCR (or set `TACH_REDACT_OCR_DATA`) |
| `--ocr <auto\|always\|never>` | Local OCR fallback policy (default: `auto`) |
| `--allow-unverified` | Write output files even if self-audit or OCR verification flags an issue |

## Programmatic Exports

- `@tach-tax/redact` / `@tach-tax/redact/core`: Runtime-neutral pure-TypeScript core (zero Node built-ins; runs in browsers, Web Workers, and Node).
- `@tach-tax/redact/browser`: Browser `OffscreenCanvas`, `pdfjs-dist`, `onnxruntime-web`, and in-thread `tesseract.js-core` OCR adapters.
- `@tach-tax/redact/worker`: Browser `connect-src 'none'` Web Worker entrypoint.
- `@tach-tax/redact/cli`: Node.js file/buffer helpers and headless CLI runner.

## License

Apache-2.0 — see [LICENSE](./LICENSE) and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md). All runtime dependencies use permissive licenses (Apache-2.0, MIT, BSD, ISC, 0BSD, Zlib).
