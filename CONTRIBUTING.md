# Contributing to tach-redact

Thank you for helping improve `@tach-tax/redact`.

## Never Share Real Tax Documents

- **Never attach real tax PDFs, real W-2s/1099s, real names, real addresses, or real SSNs** to issues, pull requests, fixtures, or tests.
- All fixtures and tests must use synthetic data only, with synthetic SSNs starting with `000`, `666`, or `9xx` (for example `900-00-1234`).

## Dependency & License Policy

- `@tach-tax/redact` is licensed under **Apache-2.0**.
- Only permissive licenses (**Apache-2.0**, **MIT**, **BSD-2-Clause**, **BSD-3-Clause**, **0BSD**, **ISC**, or **Zlib**) are accepted. Copyleft (GPL/AGPL) and non-commercial (CC-BY-NC) dependencies or model weights are not permitted.
- Keep `src/core/` and `src/browser/` strictly runtime-neutral (zero Node built-ins and zero native Node addons such as `onnxruntime-node` or `@napi-rs/canvas`). The boundary test (`test/boundary.test.ts`) enforces this automatically.

## Development Workflow

Requires Node.js `>= 22.14.0`.

```bash
npm ci
npm run typecheck
npm run build
npm test
npm pack --dry-run
```

## Pull Requests

- Keep pull requests focused and small.
- Add or update unit tests (including zero-leak and tax-preservation assertions) for every recognizer, spatial rule, or brand-allowlist change.
- Run `npm run typecheck && npm run build && npm test` before opening a PR.
