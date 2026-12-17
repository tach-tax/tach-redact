import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readdirSync, statSync } from 'node:fs';
import { cpus } from 'node:os';
import { resolveModelPaths } from '../../src/cli/onnxAdapter.ts';
import { resolveOcrDataPath } from '../../src/cli/ocrAdapter.ts';
import { paddleCacheDir, paddleFiles } from '../../src/cli/paddleAssets.ts';
import { EXPECTED_PDFJS_WASM_SHA256S } from '../../src/core/assets.ts';
import { corpusVersion, forms } from './syntheticCorpus.ts';
import type { Engine } from './benchmark.ts';
import type { Score } from './maskGrader.ts';
export { grade } from './maskGrader.ts';

const MiB = 1024 ** 2;
const require = createRequire(import.meta.url);
function browserAssets(engine: Engine) {
  const ner = resolveModelPaths()!;
  const paths: Record<string, string> = {
    ner: ner.modelPath,
    tokenizer: ner.tokenizerPath,
    ort: join(dirname(require.resolve('onnxruntime-web')), 'ort-wasm-simd-threaded.wasm'),
  };
  const ortDir = dirname(paths.ort!);
  for (const name of readdirSync(ortDir)) {
    if (name.endsWith('.wasm') && name !== 'ort-wasm-simd-threaded.wasm') paths[name] = join(ortDir, name);
  }
  for (const name of Object.keys(EXPECTED_PDFJS_WASM_SHA256S)) {
    paths[name] = join(dirname(require.resolve('pdfjs-dist/package.json')), 'wasm', name);
  }
  if (engine === 'tesseract') {
    paths.language = resolveOcrDataPath()!;
    paths.tesseract = require.resolve('tesseract.js-core/tesseract-core-simd-lstm.wasm');
  } else {
    const files = paddleFiles(engine === 'paddle-small' ? 'small' : 'tiny', paddleCacheDir());
    paths.detector = files.det.path;
    paths.recognizer = files.rec.path;
    paths.dictionary = files.recConfig.path;
  }
  return Object.fromEntries(Object.entries(paths).map(([key, path]) => [key, statSync(path).size]));
}

const sum = (rows: Score[], f: (s: Score) => number) => rows.reduce((n, s) => n + f(s), 0);
function transcription(rows: Score[]) {
  const values = sum(rows, (s) => s.financial),
    digits = sum(rows, (s) => s.digits);
  const errors = sum(rows, (s) => s.exactErrors),
    digitErrors = sum(rows, (s) => s.digitErrors);
  return {
    documents: rows.length,
    values,
    errors,
    digits,
    digitErrors,
    exactAccuracy: values ? 1 - errors / values : null,
    digitAccuracy: digits ? 1 - digitErrors / digits : null,
  };
}

export function compare(candidate: Score[], baseline: Score[], degraded: boolean) {
  // Paired releases prevent withholding the hardest pages from manufacturing an improvement.
  const byId = new Map(baseline.map((b) => [b.spec.index, b]));
  const paired = candidate.filter(
    (s) =>
      s.spec.degraded === degraded &&
      s.level !== 'blocked' &&
      byId.get(s.spec.index)?.level !== 'blocked' &&
      byId.get(s.spec.index)?.sha256 === s.sha256,
  );
  const after = transcription(paired),
    before = transcription(paired.map((s) => byId.get(s.spec.index)!));
  const reduction = before.errors ? (before.errors - after.errors) / before.errors : null;
  const pass =
    paired.length > 0 &&
    (degraded
      ? reduction !== null && reduction >= 0.3
      : after.errors <= before.errors && after.digitErrors <= before.digitErrors);
  return { before, after, reduction, pass };
}

function percentile(sorted: number[], quantile: number) {
  return sorted[Math.ceil(quantile * sorted.length) - 1]!;
}
function latency(rows: Score[]) {
  const samples = rows.flatMap((s) => Array<number>(s.spec.pageCount).fill(s.ms / s.spec.pageCount));
  samples.sort((a, b) => a - b);
  return { pages: samples.length, p50: percentile(samples, 0.5), p95: percentile(samples, 0.95) };
}
const verified = (rows: Score[]) => rows.filter((s) => s.level === 'verified').length;
function summarize(engine: Engine, all: Score[], baseline: Score[], docs: number, seed: number) {
  const rows = all.filter((s) => s.engine === engine && !s.spec.memory);
  const statement = all.find((s) => s.engine === engine && s.spec.memory);
  const released = rows.filter((s) => s.level !== 'blocked');
  const memory = statement?.memory ?? null;
  const assets = browserAssets(engine);
  const warmMs = latency(rows);
  const identifiers = sum(rows, (s) => s.identifiers),
    financial = sum(rows, (s) => s.financial);
  const counts = (data: Score[]) => ({
    documents: data.length,
    verified: verified(data),
    blocked: data.filter((s) => s.level === 'blocked').length,
    review: data.filter((s) => s.level === 'review').length,
    leaked: sum(data, (s) => s.leaked),
    altered: sum(data, (s) => s.altered),
    obscured: sum(data, (s) => s.obscured),
  });
  const byForm = forms.map((form) => {
    const group = rows.filter((s) => s.spec.form === form);
    const base = baseline.filter((s) => s.spec.form === form);
    return {
      form,
      ...counts(group),
      yieldDelta: group.length && base.length ? verified(group) / group.length - verified(base) / base.length : null,
    };
  });
  const clean = compare(rows, baseline, false),
    degraded = compare(rows, baseline, true);
  const result = counts(rows);
  const checks = {
    heldOut:
      docs >= 1000 &&
      seed === 0xc0ffee &&
      rows.length === docs &&
      new Set(rows.map((s) => s.sha256)).size === docs &&
      identifiers >= 10000 &&
      financial >= 25000,
    releases: released.length > 0 && verified(rows) > 0,
    privacy: result.leaked === 0 && !statement?.leaked,
    preservation: result.altered === 0 && !statement?.altered,
    memory: !!memory && Math.max(memory.rss, memory.heap) <= 256 * MiB,
    assets: Object.values(assets).every((bytes) => bytes < 25 * MiB),
    ...(engine === 'tesseract'
      ? {}
      : {
          yield:
            baseline.length === docs &&
            verified(rows) >= verified(baseline) &&
            byForm.every((g) => g.yieldDelta !== null && g.yieldDelta >= -0.0200000001),
          clean: clean.pass,
          degraded: degraded.pass,
          latency: baseline.length === docs && warmMs.p95 <= 1.25 * latency(baseline).p95,
        }),
  };
  const byCategory = Object.fromEntries(
    ['SSN', 'NAME', 'STREET_ADDRESS'].map((category) => [
      category,
      sum(rows, (s) => s.failures.filter((f) => f.category === category).length),
    ]),
  );
  return {
    engine,
    ...result,
    identifiers,
    financial,
    byForm,
    byCategory,
    releasedIdentifiers: sum(released, (s) => s.identifiers),
    releasedFinancial: sum(released, (s) => s.financial),
    leakingDocuments: rows.filter((s) => s.leaked).length,
    alteredDocuments: rows.filter((s) => s.altered).length,
    leakingVerified: rows.filter((s) => s.leaked && s.level === 'verified').length,
    channels: {
      rasterLeaks: sum(rows, (s) => s.rasterLeaks),
      pdfLeaks: sum(rows, (s) => s.pdfLeaks),
      txtLeaks: sum(rows, (s) => s.txtLeaks),
      auditedLeaks: sum(rows, (s) => s.auditedLeaks),
      pdfMissing: sum(rows, (s) => s.pdfMissing),
      txtMissing: sum(rows, (s) => s.txtMissing),
      auditedMissing: sum(rows, (s) => s.auditedMissing),
    },
    clean: transcription(released.filter((s) => !s.spec.degraded)),
    degraded: transcription(released.filter((s) => s.spec.degraded)),
    paired: { clean, degraded },
    warmMs,
    assets,
    memory,
    statement: statement ? counts([statement]) : null,
    oversized: Object.keys(assets).filter((k) => assets[k]! >= 25 * MiB),
    checks,
    pass: Object.values(checks).every(Boolean),
  };
}

interface Options {
  docs: number;
  workers: number;
  seed: number;
  selected: Engine[];
}
const fmt = (n: number | null) => (n === null ? 'n/a' : n.toFixed(2));
const pct = (n: number | null) => (n === null ? 'n/a' : fmt(n * 100) + '%');
export function report(rows: Score[], options: Options) {
  const { docs, seed, selected } = options;
  const baseline = rows.filter((s) => s.engine === 'tesseract' && !s.spec.memory);
  const results = selected.map((e) => summarize(e, rows, baseline, docs, seed));
  const digests = new Map(rows.map((s) => [s.spec.index, s.sha256]));
  for (const r of results) {
    const matched = rows.filter((s) => s.engine === r.engine);
    if (
      matched.length !== docs + Number(!!r.memory) ||
      new Set(matched.map((s) => s.spec.index)).size !== matched.length ||
      matched.some((s) => s.sha256 !== digests.get(s.spec.index))
    ) {
      throw new Error('Incomplete or mismatched engine inputs');
    }
  }
  const pass = selected.length > 1 && baseline.length === docs && results.every((s) => s.pass);
  const json = {
    version: corpusVersion,
    ...options,
    pass,
    platform: process.platform,
    node: process.version,
    cpu: cpus()[0]?.model,
    networkAttempts: 0,
    results,
    rows,
  };
  const markdown = [
    '# Synthetic OCR gate — ' + (pass ? 'PASS' : 'FAIL'),
    '',
    'Corpus v' +
      corpusVersion +
      ', seed ' +
      seed +
      ', ' +
      docs +
      ' documents, ' +
      options.workers +
      ' workers. ' +
      'Node ' +
      process.version +
      ' on ' +
      json.cpu +
      '.',
    '',
    '| Engine | Verified | Review | Blocked | Leaked IDs / released | Altered values / released | Obscured | p50 ms | p95 ms | RSS MiB | Heap MiB | Largest asset MiB |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...results.map(
      (r) =>
        '| ' +
        [
          r.engine,
          r.verified,
          r.review,
          r.blocked,
          r.leaked + '/' + r.releasedIdentifiers,
          r.altered + '/' + r.releasedFinancial,
          r.obscured,
          fmt(r.warmMs.p50),
          fmt(r.warmMs.p95),
          fmt(r.memory && r.memory.rss / MiB),
          fmt(r.memory && r.memory.heap / MiB),
          fmt(Math.max(...Object.values(r.assets)) / MiB),
        ].join(' | ') +
        ' |',
    ),
    '',
    '| Engine | SSN | Name | Street | Leaking verified docs | Clean exact | Clean digits | Degraded exact | Degraded digits | Paired degraded error reduction |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...results.map(
      (r) =>
        '| ' +
        [
          r.engine,
          r.byCategory.SSN,
          r.byCategory.NAME,
          r.byCategory.STREET_ADDRESS,
          r.leakingVerified,
          pct(r.clean.exactAccuracy),
          pct(r.clean.digitAccuracy),
          pct(r.degraded.exactAccuracy),
          pct(r.degraded.digitAccuracy),
          r.engine === 'tesseract' ? 'baseline' : pct(r.paired.degraded.reduction),
        ].join(' | ') +
        ' |',
    ),
    '',
    ...results.map(
      (r) =>
        '- ' +
        r.engine +
        ' failed ' +
        (Object.entries(r.checks)
          .filter(([, ok]) => !ok)
          .map(([name]) => name)
          .join(', ') || 'no checks') +
        '.',
    ),
    '',
    'Released counts include review PDFs. Only verified outputs have audited text. Each field counts once across channels. ' +
      'Repeated fields and related schedules are correlated. See JSON for per-document and per-form results.',
    '',
    'Exact accuracy scores TXT amounts, including punctuation and signs. Digit accuracy uses one-to-one digit edit costs. ' +
      'Clean includes high-quality scans with layout stresses. Paired comparisons use common releases only.',
    '',
    'Latency is warm end-to-end document time divided by pages, weighted by page count. The separate 40-page statement ' +
      'uses a fresh warmed process, RSS high-water growth and sampled JS heap growth. Asset sizes include the optional ONNX Runtime Web WASM variants. See oversized in JSON. ' +
      'These CPU measurements do not qualify mobile browsers or downstream tax preparation.',
    '',
  ].join('\n');
  return { json, markdown };
}
