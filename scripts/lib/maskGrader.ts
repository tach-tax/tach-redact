import { createHash } from 'node:crypto';
import { NodeCanvasAdapter } from '../../src/cli/canvasAdapter.ts';
import { NodePdfJsAdapter } from '../../src/cli/pdfjsAdapter.ts';
import type { CanvasSurface, LumaImage } from '../../src/core/types.ts';
import type { Engine, Measurement, Paint } from './benchmark.ts';
import type { Field, Fixture, TruthPage } from './syntheticCorpus.ts';

function projector(frame: Paint) {
  const a = (frame.angle * Math.PI) / 180;
  const cos = Math.cos(a),
    sin = Math.sin(a);
  const cx = frame.width / 2,
    cy = frame.height / 2;
  return (x: number, y: number) => ({
    x: cx + cos * (x - cx) - sin * (y - cy),
    y: cy + sin * (x - cx) + cos * (y - cy),
  });
}

/** Compare the independent glyph mask with BOTH actual paint and encoded
 * output. A surviving black character must never count as its own black bar.
 * The scan is already quarter-turned. Only final deskew changes coordinates. */
export function gradeInk(page: TruthPage, frame: Paint, output: LumaImage, original: LumaImage) {
  const { width, height } = frame;
  if ([original, output].some((i) => i.width !== width || i.height !== height || i.data.length !== width * height)) {
    throw new Error('Unregistered raster');
  }
  const paint = new Uint8Array(width * height);
  for (const b of frame.bars) {
    for (let y = Math.max(0, b.y); y < Math.min(height, b.y + b.h); y++) {
      paint.fill(1, y * width + Math.max(0, b.x), y * width + Math.min(width, b.x + b.w));
    }
  }
  const rotate = projector(frame);
  return page.fields.map((field) => {
    if (!field.ink.length) throw new Error('Empty ground truth');
    let failed = 0;
    for (const pos of field.ink) {
      const x = Math.floor((((pos % page.width) + 0.5) * width) / page.width);
      const y = Math.floor(((Math.floor(pos / page.width) + 0.5) * height) / page.height);
      const covered = paint[y * width + x] === 1;
      const dest = rotate(x + 0.5, y + 0.5);
      if (dest.x < 0 || dest.y < 0 || dest.x >= width || dest.y >= height) {
        failed++;
        continue;
      }
      const index = Math.floor(dest.y) * width + Math.floor(dest.x);
      const actual = output.data[index]!;
      if (field.category === 'amount') {
        if (covered || actual !== original.data[index]) failed++;
      } else if (!covered || actual !== 0) {
        failed++;
      }
    }
    return failed;
  });
}

const digits = (s: string) => s.replace(/\D/g, '');
export function containsIdentifier(field: Field, text: string) {
  if (field.category === 'SSN') return digits(text).includes(digits(field.value));
  const compact = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return compact(text).includes(compact(field.value));
}

// Exact multiset matching. Neither a positive suffix inside a negative value
// nor an integer prefix of a decimal counts as a surviving amount.
export function amounts(text: string) {
  const values = text.match(/(?<![+\-($\d.])[-+]?\$\d[\d,]*(?:\.\d+)?(?![\d.,)])/g) ?? [];
  const remaining = new Map<string, number>();
  for (const v of values) remaining.set(v, 1 + (remaining.get(v) ?? 0));
  return (value: string) => {
    const count = remaining.get(value) ?? 0;
    if (!count) return false;
    remaining.set(value, count - 1);
    return true;
  };
}

export function digitErrors(a: string, b: string) {
  const truth = digits(a),
    observed = digits(b);
  const costs = Array.from({ length: truth.length + 1 }, (_, i) => i);
  for (const char of observed) {
    let diagonal = costs[0]!;
    costs[0] = diagonal + 1;
    for (let i = 1; i <= truth.length; i++) {
      const old = costs[i]!;
      costs[i] = Math.min(old + 1, costs[i - 1]! + 1, diagonal + Number(char !== truth[i - 1]));
      diagonal = old;
    }
  }
  return Math.min(truth.length, costs[truth.length]!);
}

// TXT order can change on quarter turns. Reserve exact matches first,
// then assign remaining monetary tokens by least digit edit cost, once each.
// A missing token costs every digit. A sign-only error costs zero digits.
export function pageDigitErrors(expected: string[], text: string) {
  const actual: string[] = text.match(/[-+]?\$[\d,.]+/g) ?? [];
  const missing = expected.filter((value) => {
    const i = actual.indexOf(value);
    if (i < 0) return true;
    actual.splice(i, 1);
    return false;
  });
  const pairs = missing.flatMap((v, i) => actual.map((w, j) => ({ i, j, cost: digitErrors(v, w) })));
  const used = new Set<number>();
  const costs = missing.map((v) => digits(v).length);
  const assigned = new Set<number>();
  for (const { i, j, cost } of pairs.sort((a, b) => a.cost - b.cost)) {
    if (used.has(j) || assigned.has(i) || cost >= costs[i]!) continue;
    assigned.add(i);
    used.add(j);
    costs[i] = cost;
  }
  return costs.reduce((a, b) => a + b, 0);
}

function luma(surface: CanvasSurface) {
  if (!surface.readLuma) throw new Error('Missing luma plane');
  return surface.readLuma();
}

const pdf = new NodePdfJsAdapter();
export async function grade(engine: Engine, fixture: Fixture, result: Measurement) {
  const { pages, spec } = fixture;
  const { level, withheld, reasons, ms, memory, sha256, forms } = result;
  if (createHash('sha256').update(fixture.pdf).digest('hex') !== sha256) throw new Error('Corpus digest mismatch');
  if (
    (level === 'blocked' && !withheld) ||
    (level === 'verified' && withheld) ||
    withheld !== !result.output.length ||
    (level === 'verified') !== !!result.audited ||
    (withheld && result.text)
  ) {
    throw new Error('Inconsistent release evidence');
  }
  const score = {
    engine,
    spec,
    sha256,
    level,
    reasons,
    forms,
    ms,
    memory,
    identifiers: 0,
    financial: 0,
    leaked: 0,
    altered: 0,
    rasterLeaks: 0,
    pdfLeaks: 0,
    txtLeaks: 0,
    auditedLeaks: 0,
    obscured: 0,
    pdfMissing: 0,
    txtMissing: 0,
    auditedMissing: 0,
    digits: 0,
    digitErrors: 0,
    exactErrors: 0,
    failures: [] as { page: number; field: number; category: string; pixels: number; channels: string[] }[],
  };
  const canvas = await NodeCanvasAdapter.create();
  const layer = withheld ? [] : await pdf.extractPages(result.output);
  const txt = result.text.split('\n\n--- PAGE BREAK ---\n\n');
  if (
    !withheld &&
    (layer.length !== pages.length ||
      txt.length !== pages.length ||
      (result.audited && result.audited.length !== pages.length))
  )
    throw new Error('Missing output pages');
  for (const [i, page] of pages.entries()) {
    for (const field of page.fields) {
      if (field.category === 'amount') score.financial++;
      else score.identifiers++;
    }
    if (withheld) continue;
    const frame = result.paint[i]!;
    const dpi = Math.round((frame.width * 300) / page.width);
    const render = async (data: Uint8Array, angle: number) => {
      const { surface } = await pdf.renderPageToSurface(data, i, dpi, 4096, canvas);
      try {
        if (angle) surface.rotateInPlace!(angle);
        return luma(surface);
      } finally {
        surface.dispose?.();
      }
    };
    const failed = gradeInk(page, frame, await render(result.output, 0), await render(fixture.pdf, frame.angle));
    const tokens = layer[i]!.tokens;
    const pdfText = tokens.map((t) => t.str).join(' ');
    const audit = result.audited?.[i];
    const inTxt = amounts(txt[i]!),
      inPdf = amounts(pdfText),
      inAudit = audit === undefined ? null : amounts(audit);
    score.digitErrors += pageDigitErrors(
      page.fields.filter((f) => f.category === 'amount').map((f) => f.value),
      txt[i]!,
    );
    for (const [idx, field] of page.fields.entries()) {
      const pixels = failed[idx]!;
      const channels = pixels ? ['raster'] : [];
      if (field.category !== 'amount') {
        if (pixels) score.rasterLeaks++;
        if (containsIdentifier(field, pdfText)) {
          score.pdfLeaks++;
          channels.push('pdf');
        }
        if (containsIdentifier(field, txt[i]!)) {
          score.txtLeaks++;
          channels.push('txt');
        }
        if (audit && containsIdentifier(field, audit)) {
          score.auditedLeaks++;
          channels.push('audited');
        }
        if (channels.length) score.leaked++;
      } else {
        if (pixels) score.obscured++;
        if (!inPdf(field.value)) {
          score.pdfMissing++;
          channels.push('pdf');
        }
        if (!inTxt(field.value)) {
          score.txtMissing++;
          channels.push('txt');
        }
        if (inAudit && !inAudit(field.value)) {
          score.auditedMissing++;
          channels.push('audited');
        }
        if (channels.length) score.altered++;
        score.digits += digits(field.value).length;
      }
      if (channels.length) score.failures.push({ page: i, field: idx, category: field.category, pixels, channels });
    }
  }
  score.exactErrors = score.txtMissing;
  return score;
}
export type Score = Awaited<ReturnType<typeof grade>>;
