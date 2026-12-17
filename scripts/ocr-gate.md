# Offline synthetic OCR gate

Run from the repository root with Node 22.14 or later and the locked development dependencies. Pre-provision the CLI's verified English trained data, Mozilla NER weights and tokenizer, and both Paddle variants in the normal local caches. The harness never runs setup. A missing or corrupt required asset fails the run. The real-engine integration test runs when those caches are present.

```sh
# Calibration with a locally cached tsx
npm_config_offline=true npx tsx scripts/ocr-gate.ts --docs 100 --workers 4 --out /tmp/redact-ocr-gate-100.json

# Qualification with Node's TypeScript loader
node --experimental-transform-types scripts/ocr-gate.ts --workers 4 --enforce-gate --out /tmp/qualification.json
```

- The default is 1,000 documents. Smaller runs use development seed 42. Qualification requires at least 1,000 documents with the reserved seed 12648430, 10,000 identifiers and 25,000 financial fields. Use `--seed` with an unsigned 32-bit integer to replay a corpus. Bump `corpusVersion` when changing fixtures.
- Select a comma-separated subset with `--engines tesseract,paddle-tiny,paddle-small`. Comparisons require Tesseract. Use `--skip-memory` for smoke runs only. Enforced runs write both JSON and Markdown before exiting with status 1 on failed checks.
- Each worker warms each selected engine on a separate input. Pipeline time includes automatic OCR selection, NER, burn, verification and finalization. Per-page latency amortizes each document's time across its pages. Compare timings at equal concurrency and machine load.
- The extra 40-page brokerage input runs once per engine in a fresh process. RSS uses the process high-water mark less resident memory immediately before redaction. That high-water mark can include warm-up. JS heap growth is sampled every 10 ms and at page renders, so transient synchronous allocations can escape sampling. The report lists the statement separately from the corpus totals.
- The per-asset limit covers the browser worker’s pinned `ort-wasm-simd-threaded.wasm`, NER model and tokenizer, PDF.js decoders and selected OCR assets. Each Paddle variant includes its detector, recognizer and dictionary. Installing other ONNX Runtime Web variants locally does not add them to the browser worker. This Node benchmark does not establish mobile performance, bundled application sizes or downstream return correctness.

## Reading the evidence

The fixtures are compact consolidated schedules with synthetic recipient rows. A separate label raster records each field's glyphs before JPEG compression and scan noise. Pixels with at least 50% glyph coverage form a sparse binary mask. The generator returns its indices and tight bounds in 300-DPI pixels and top-left PDF points. The grader projects those pixels to the final burn resolution, observes the last actual bar fills and deskew, and checks the rebuilt PDF raster. No OCR boxes supply expected masks.

Every review or verified output is checked. A withheld document contributes to yield and corpus size only. A released field fails once if any channel fails. Per-channel totals can therefore overlap. The TXT projection is the exact string written by the CLI. Audited text exists only on verified runs. Signed amount matching consumes each occurrence once per page. For the separate digit score, exact matches are reserved first, then remaining dollar tokens are paired greedily by digit edit distance. A missing token loses all digits.

Inspect `results[].paired` for exact error reduction on common releases and `byForm` for verified yield. A zero degraded baseline error count leaves improvement unproven. The hard checks also require zero leaked or altered fields, no clean regression, at least 30% degraded exact error reduction, no overall verified yield loss or form loss above two percentage points, warm p95 at most 1.25 times baseline, incremental memory at most 256 MiB and each browser asset below 25 MiB.

To reproduce a finding, use `syntheticDocument(row.spec.index, seed)` and look up `pages[failure.page].fields[failure.field]` using zero-based indices. For the separate memory fixture use `syntheticDocument(1099, seed, true)`. Verify the input against the row's SHA-256 digest. Repeated addresses, shared layouts and multi-page rows are correlated observations.
