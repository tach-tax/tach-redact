import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { NodeCanvasAdapter, NodePdfJsAdapter, resolveModelPaths, resolveOcrDataPath } from '../src/cli/index.ts';
import { paddleCacheDir, paddleFiles } from '../src/cli/paddleAssets.ts';
import {
  describeFixture,
  forms,
  syntheticDocument,
  type Field,
  type TruthPage,
} from '../scripts/lib/syntheticCorpus.ts';
import {
  amounts,
  containsIdentifier,
  grade,
  gradeInk,
  pageDigitErrors,
  type Score,
} from '../scripts/lib/maskGrader.ts';
import { compare, type report } from '../scripts/lib/gateReport.ts';
import { initialize, measure, type Paint } from '../scripts/lib/benchmark.ts';

describe('Independent synthetic corpus', () => {
  it('repeats byte-for-byte with the same seed and changes across seeds', async () => {
    const first = await syntheticDocument(7, 42);
    const repeat = await syntheticDocument(7, 42);
    const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
    expect(hash(first.pdf)).toBe(hash(repeat.pdf));
    expect(hash(first.pdf)).not.toBe(hash((await syntheticDocument(7, 43)).pdf));
    expect(first.pages[0]!.fields).toEqual(repeat.pages[0]!.fields);
    expect(first.spec).toMatchObject({ degraded: true, skew: -2.5 });
  });

  it('schedules all families and stresses with enough independently drawn fields', () => {
    const specs = Array.from({ length: 1000 }, (_, i) => describeFixture(i));
    expect(new Set(specs.map((s) => s.form))).toEqual(new Set(forms));
    expect(new Set(specs.map((s) => s.rotation))).toEqual(new Set([0, 90, 180, 270]));
    expect(new Set(specs.map((s) => s.skew))).toEqual(new Set([0, 2.5, -2.5]));
    for (const key of ['comb', 'hybrid', 'adjacent', 'degraded'] as const) expect(specs.some((s) => s[key])).toBe(true);
    const rows = specs.reduce((n, s) => n + s.rows * s.pageCount, 0);
    expect(rows).toBeGreaterThanOrEqual(10000);
    expect(rows * 3).toBeGreaterThanOrEqual(25000);
    expect(describeFixture(1099, true)).toMatchObject({ form: '1099-B', pageCount: 40, rows: 18 });
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 8])('registers masks to actual scan pixels for fixture %i', async (index) => {
    const { pages, spec, pdf } = await syntheticDocument(index, 42);
    expect((await PDFDocument.load(pdf)).getPageCount()).toBe(spec.pageCount);
    const adapter = new NodePdfJsAdapter();
    if (spec.hybrid) expect((await adapter.extractPages(pdf))[0]!.tokens.some((t) => t.str === 'Form')).toBe(true);
    const page = pages[0]!;
    const { surface } = await adapter.renderPageToSurface(pdf, 0, 300, 4096, await NodeCanvasAdapter.create());
    try {
      const data = surface.readLuma!().data;
      expect(page.fields).toHaveLength(spec.rows * 4 + 2);
      if (spec.adjacent)
        expect(
          page.fields
            .slice(2, 4)
            .map((f) => f.value)
            .join(''),
        ).toBe('000-00-1234$85,000');
      for (const field of page.fields) {
        if (field.category === 'SSN') expect(field.value).toMatch(/^(000|666|9\d{2})-\d\d-\d{4}$/);
        expect(field.ink.length).toBeGreaterThan(100);
        expect(
          field.ink.filter((k) => data[Math.floor(k / page.width) * surface.width + (k % page.width)]! < 220).length /
            field.ink.length,
        ).toBeGreaterThan(0.9);
        const b = field.pixels;
        expect(Math.max(b.w, b.h)).toBeLessThan(400);
        expect(field.points.x).toBeCloseTo((b.x * 72) / 300);
        expect(
          field.ink.every(
            (k) =>
              k % page.width >= b.x &&
              k % page.width < b.x + b.w &&
              Math.floor(k / page.width) >= b.y &&
              Math.floor(k / page.width) < b.y + b.h,
          ),
        ).toBe(true);
      }
    } finally {
      surface.dispose?.();
    }
  });
});

function field(category: Field['category'], value: string, x: number): Field {
  const box = { x, y: 0, w: 2, h: 1 };
  return { category, value, pixels: box, points: box, ink: Uint32Array.of(x, x + 1) };
}
const ssn = field('SSN', '000-00-1234', 0);
const money = field('amount', '$12,345.67', 2);
const truth: TruthPage = { width: 4, height: 1, fields: [ssn, money] };
const frame: Paint = { width: 4, height: 1, angle: 0, bars: [ssn.pixels] };
const image = (...pixels: number[]) => ({ width: 4, height: 1, data: Uint8Array.from(pixels) });
const source = image(0, 50, 50, 50);

describe('Independent output checks', () => {
  it('fails on one leaked SSN pixel even when a bar was requested', () => {
    expect(gradeInk(truth, frame, image(0, 0, 50, 50), source)).toEqual([0, 0]);
    expect(gradeInk(truth, frame, image(0, 50, 50, 50), source)).toEqual([1, 0]);
    expect(gradeInk(truth, { ...frame, bars: [] }, image(0, 0, 50, 50), source)).toEqual([2, 0]);
  });
  it('fails on one obscured $12,345.67 pixel or an erased stroke', () => {
    expect(gradeInk(truth, frame, image(0, 0, 0, 50), source)).toEqual([0, 1]);
    expect(gradeInk(truth, frame, image(0, 0, 50, 255), source)).toEqual([0, 1]);
    const overlap = { ...frame, bars: [{ ...ssn.pixels, w: 3 }] };
    expect(gradeInk(truth, overlap, image(0, 0, 50, 50), source)).toEqual([0, 1]);
  });
  it('detects split SSNs and checks sign, precision and multiplicity', () => {
    expect(containsIdentifier(ssn, 'SSN:0 0 0 0 0 1 2 3 4$85,000')).toBe(true);
    expect(containsIdentifier(ssn, '000-00-1235')).toBe(false);
    const take = amounts('-$12,345.67 $85,000.00 $50.00');
    expect(take(money.value)).toBe(false);
    expect(take('-' + money.value)).toBe(true);
    expect(take('$85,000')).toBe(false);
    expect(take('$50.00')).toBe(true);
    expect(take('$50.00')).toBe(false);
    expect(pageDigitErrors([money.value], '$12,345.68')).toBe(1);
    expect(pageDigitErrors([money.value], '')).toBe(7);
  });
  it('grades PDF, TXT and audited text independently, even behind an opaque bar', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([72, 72]);
    page.drawRectangle({ x: 0, y: 70, width: 2, height: 2, color: rgb(0, 0, 0) });
    page.drawText(ssn.value, { x: 2, y: 50, size: 6 });
    page.drawText(money.value, { x: 2, y: 35, size: 6 });
    const bytes = await doc.save();
    const fixture = { pdf: bytes, spec: describeFixture(0), pages: [{ ...truth, width: 300, height: 300 }] };
    const measured = {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      ms: 10,
      memory: null,
      paint: [{ ...frame, width: 300, height: 300 }],
      level: 'verified' as const,
      reasons: [],
      forms: [],
      withheld: false,
      output: bytes,
      text: money.value,
      audited: ['000 00 1234 $12,345.68'],
    };
    const result = await grade('tesseract', fixture, measured);
    expect(result).toMatchObject({
      leaked: 1,
      altered: 1,
      pdfLeaks: 1,
      txtLeaks: 0,
      auditedLeaks: 1,
      pdfMissing: 0,
      txtMissing: 0,
      auditedMissing: 1,
      rasterLeaks: 0,
    });
    const review = await grade('tesseract', fixture, {
      ...measured,
      level: 'review',
      audited: undefined,
      text: ssn.value,
    });
    expect(review).toMatchObject({ txtLeaks: 1, txtMissing: 1, auditedLeaks: 0, auditedMissing: 0 });
    await expect(grade('tesseract', fixture, { ...measured, withheld: true })).rejects.toThrow('Inconsistent release');
  });
  it('requires paired evidence and the full 30 percent relative improvement', () => {
    const score = (n: number, level = 'verified') =>
      ({
        spec: describeFixture(1),
        sha256: 'a',
        level,
        financial: 100,
        digits: 600,
        exactErrors: n,
        digitErrors: n,
      }) as Score;
    expect(compare([score(7)], [score(10)], true).pass).toBe(true);
    expect(compare([score(8)], [score(10)], true).pass).toBe(false);
    expect(compare([score(0, 'blocked')], [score(10)], true).pass).toBe(false);
    expect(compare([score(0)], [score(0)], true).pass).toBe(false);
  });
});

const hasSmall =
  !!resolveOcrDataPath() &&
  !!resolveModelPaths() &&
  Object.values(paddleFiles('small', paddleCacheDir())).every((file) => existsSync(file.path));

// Mandatory real-model CI gate: NEVER conditionally skip tesseract + paddle-tiny!
it(
  'runs mandatory offline engines (tesseract + paddle-tiny) on 12 documents and rejects qualification',
  () => {
    expect(resolveOcrDataPath(), 'Tesseract eng.traineddata must be provisioned').not.toBeNull();
    expect(resolveModelPaths(), 'Mozilla NER model must be provisioned').not.toBeNull();
    for (const file of Object.values(paddleFiles('tiny', paddleCacheDir()))) {
      expect(existsSync(file.path), `Missing mandatory Paddle Tiny file ${file.path}`).toBe(true);
    }
    const dir = mkdtempSync(join(tmpdir(), 'gate-smoke-'));
    try {
      const out = join(dir, 'summary.json');
      const run = spawnSync(
        process.execPath,
        [
          '--experimental-transform-types',
          'scripts/ocr-gate.ts',
          '--docs',
          '12',
          '--workers',
          '4',
          '--engines',
          'tesseract,paddle-tiny',
          '--out',
          out,
          '--skip-memory',
          '--enforce-gate',
        ],
        { encoding: 'utf8', timeout: 600000 },
      );
      expect(run.error).toBeUndefined();
      expect(run.status, run.stderr).toBe(1);
      expect(existsSync(out), run.stderr).toBe(true);
      const data: ReturnType<typeof report>['json'] = JSON.parse(readFileSync(out, 'utf8'));
      expect(data.pass).toBe(false);
      expect(data.networkAttempts).toBe(0);
      expect(data.results.map((s) => s.engine)).toEqual(['tesseract', 'paddle-tiny']);
      expect(data.rows).toHaveLength(24);
      expect(new Set(data.rows.map((r) => r.sha256)).size).toBe(12);
      for (const r of data.results) {
        expect(r.verified + r.review + r.blocked).toBe(12);
        expect(r.releasedIdentifiers).toBeGreaterThan(0);
        expect(r.warmMs.p95).toBeGreaterThan(0);
        expect(r.checks.heldOut).toBe(false);
        expect(r.checks.assets).toBe(true);
        expect(r.assets.ort).toBeGreaterThan(0);
        expect(Object.keys(r.assets).some(name => /jsep|jspi|asyncify/.test(name))).toBe(false);
        if (r.engine !== 'tesseract') {
          expect(r.assets.detector).toBeGreaterThan(0);
          expect(r.assets.recognizer).toBeGreaterThan(0);
          expect(r).toMatchObject({ leaked: 0, altered: 0, obscured: 0 });
        }
      }
      expect(readFileSync(join(dir, 'summary.md'), 'utf8')).toContain('FAIL');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  620000,
);

// Mandatory Paddle Tiny release boundaries & degraded OCR regressions: UNCONDITIONAL in CI!
describe('Paddle Tiny mandatory release boundaries', () => {
  it('paddle-tiny releases tight columns intact and withholds overlapping comb ink', async () => {
    const session = await initialize('paddle-tiny');
    try {
      const cleanFixture = await syntheticDocument(22, 42);
      const cleanActual = await measure(cleanFixture, session.adapters);
      expect(cleanActual.level, JSON.stringify(cleanActual.reasons)).toBe('verified');
      expect(cleanActual.withheld, JSON.stringify(cleanActual.reasons)).toBe(false);
      expect(await grade('paddle-tiny', cleanFixture, cleanActual)).toMatchObject({ leaked: 0, altered: 0, obscured: 0 });

      for (const index of [15, 29]) {
        const fixture = await syntheticDocument(index, 42);
        const actual = await measure(fixture, session.adapters);
        expect(actual.level, JSON.stringify(actual.reasons)).not.toBe('blocked');
        if (actual.level === 'verified') {
          expect(actual.withheld).toBe(false);
          expect(await grade('paddle-tiny', fixture, actual)).toMatchObject({ leaked: 0, altered: 0, obscured: 0 });
        } else {
          expect(actual.level).toBe('review');
          expect(actual.withheld).toBe(true);
          expect(actual.reasons.some((r) => r.startsWith('AMBIGUOUS_'))).toBe(true);
        }
      }
      const overlap = await measure(await syntheticDocument(31, 42), session.adapters);
      expect(overlap.reasons).toContain('AMBIGUOUS_OCR_FIELD');
      expect(overlap.withheld).toBe(true);
      expect(overlap.output).toHaveLength(0);
      expect(overlap.text).toBe('');
      expect(overlap.audited).toBeUndefined();
    } finally {
      await session.dispose();
    }
  }, 240_000);

  it('paddle-tiny preserves every field across degraded OCR release regressions', async () => {
    const session = await initialize('paddle-tiny');
    try {
      const indices = [56, 837, 73, 447, 826, 991, 859];
      let verifiedCount = 0;
      for (const index of indices) {
        const fixture = await syntheticDocument(index, 0xc0ffee);
        const result = await measure(fixture, session.adapters);
        expect(result.level, JSON.stringify({ index, reasons: result.reasons })).not.toBe('blocked');
        if (result.level === 'verified') {
          verifiedCount += 1;
          expect(result.withheld).toBe(false);
          expect(await grade('paddle-tiny', fixture, result), String(index)).toMatchObject({
            leaked: 0, altered: 0, obscured: 0, failures: [],
          });
        } else {
          expect(result.level).toBe('review');
          expect(result.withheld).toBe(true);
          expect(result.reasons.some((r) => r.startsWith('AMBIGUOUS_'))).toBe(true);
        }
      }
      expect(verifiedCount).toBeGreaterThanOrEqual(5);
    } finally {
      await session.dispose();
    }
  }, 240_000);
});

describe.runIf(hasSmall)('Optional paddle-small comparisons (non-release)', () => {
  it('paddle-small releases tight columns intact and withholds overlapping comb ink', async () => {
    const session = await initialize('paddle-small');
    try {
      const cleanFixture = await syntheticDocument(22, 42);
      const cleanActual = await measure(cleanFixture, session.adapters);
      expect(cleanActual.level, JSON.stringify(cleanActual.reasons)).toBe('verified');
      expect(cleanActual.withheld, JSON.stringify(cleanActual.reasons)).toBe(false);
      expect(await grade('paddle-small', cleanFixture, cleanActual)).toMatchObject({ leaked: 0, altered: 0, obscured: 0 });

      for (const index of [15, 92]) {
        const fixture = await syntheticDocument(index, 42);
        const actual = await measure(fixture, session.adapters);
        expect(actual.level, JSON.stringify(actual.reasons)).not.toBe('blocked');
        if (actual.level === 'verified') {
          expect(actual.withheld).toBe(false);
          expect(await grade('paddle-small', fixture, actual)).toMatchObject({ leaked: 0, altered: 0, obscured: 0 });
        } else {
          expect(actual.level).toBe('review');
          expect(actual.withheld).toBe(true);
          expect(actual.reasons.some((r) => r.startsWith('AMBIGUOUS_'))).toBe(true);
        }
      }
      const overlap = await measure(await syntheticDocument(31, 42), session.adapters);
      expect(overlap.reasons).toContain('AMBIGUOUS_OCR_FIELD');
      expect(overlap.withheld).toBe(true);
    } finally {
      await session.dispose();
    }
  }, 240_000);

  it('paddle-small preserves every field across degraded OCR regression 953', async () => {
    const session = await initialize('paddle-small');
    try {
      const fixture = await syntheticDocument(953, 0xc0ffee);
      const result = await measure(fixture, session.adapters);
      expect(result.level, JSON.stringify({ index: 953, reasons: result.reasons })).not.toBe('blocked');
      if (result.level === 'verified') {
        expect(result.withheld).toBe(false);
        expect(await grade('paddle-small', fixture, result), '953').toMatchObject({
          leaked: 0, altered: 0, obscured: 0, failures: [],
        });
      } else {
        expect(result.level).toBe('review');
        expect(result.withheld).toBe(true);
        expect(result.reasons.some((r) => r.startsWith('AMBIGUOUS_'))).toBe(true);
      }
    } finally {
      await session.dispose();
    }
  }, 240_000);
});
