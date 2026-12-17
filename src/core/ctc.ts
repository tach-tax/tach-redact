import { buildInkMask, findConnectedComponents, removeGridRules, rgbaToLuma } from './inkMap.ts';
import type { PixelImage } from './ocrEngine.ts';
import type { BBox } from './types.ts';

/** The pinned exports end with a flat sequence of plain or single-quoted
 * single-code-point scalars. Fail closed if that specific schema changes. */
export function parseDictionary(yaml: string, classes: number): string[] {
  const entries = yaml.split('  character_dict:\n')[1]?.trimEnd().split('\n');
  if (!entries || entries.length + 2 !== classes) throw new Error('Invalid PP-OCRv6 dictionary length.');
  const symbols = entries.map((line) => {
    const value = line.slice(4);
    const symbol = value.startsWith("'") && value.endsWith("'") ? value.slice(1, -1).replaceAll("''", "'") : value;
    if (!line.startsWith('  - ') || [...symbol].length !== 1 || symbol === ' ') {
      throw new Error('Invalid PP-OCRv6 character_dict entry.');
    }
    return symbol;
  });
  return ['', ...symbols, ' '];
}

export interface Emission {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly a: number;
  readonly b: number;
  readonly confidence: number;
}

/** Greedy CTC. Collapse *including* blank runs before dropping blank labels.
 * Both pinned PP-OCRv6 graphs already include the final softmax. */
export function decodeCtc(
  scores: Float32Array,
  dictionary: readonly string[],
  mode: 'probabilities' | 'logits' = 'probabilities',
): Emission[] {
  const classes = dictionary.length;
  if (classes < 2 || scores.length % classes !== 0 || dictionary[0] !== '') throw new Error('Invalid CTC shape.');
  const result: Emission[] = [];
  let prev = 0,
    start = 0,
    a = 0,
    peak = 0;
  function flush(b: number) {
    if (!prev) return;
    const text = dictionary[prev]!;
    const end = start + text.length;
    result.push({ text, start, end, a, b, confidence: peak });
    start = end;
  }
  for (let i = 0; i < scores.length; i += classes) {
    let label = 0,
      max = -Infinity,
      sum = 0;
    for (let j = 0; j < classes; j++) {
      const value = scores[i + j]!;
      if (mode === 'probabilities' && value < 0) throw new Error('Negative CTC probability.');
      if (value > max) {
        label = j;
        max = value;
      }
      sum += value;
    }
    if (!Number.isFinite(sum)) throw new Error('Non-finite CTC scores.');
    let probability = max;
    if (mode === 'logits') {
      let denominator = 0;
      for (let j = 0; j < classes; j++) denominator += Math.exp(scores[i + j]! - max);
      probability = 1 / denominator;
    } else if (Math.abs(sum - 1) > 0.001 || max > 1) {
      throw new Error('Expected post-softmax CTC probabilities.');
    }
    if (label !== prev) {
      flush(i / classes);
      prev = label;
      a = i / classes;
      peak = 0;
    }
    peak = Math.max(peak, probability);
  }
  flush(scores.length / classes);
  return result;
}

export interface RecognitionLayout {
  readonly frames: number;
  readonly modelWidth: number;
  readonly contentWidth: number;
  readonly leftPadding: number;
}

interface Glyph extends Emission {
  readonly bbox: BBox;
  readonly estimated: boolean;
}

/** CTC peaks seed a monotonic segmentation. If every symbol can be matched
 * one-to-one to an ink island, even a displaced peak cannot split a digit. */
export function alignInk(
  image: PixelImage,
  scale: number,
  emissions: readonly Emission[],
  layout: RecognitionLayout,
): Glyph[] {
  const { width, height } = image;
  const glyphs = emissions.filter((e) => e.text.trim());
  if (!glyphs.length) return [];
  const packed = image.stride === 4 * width ? image.data : new Uint8ClampedArray(width * height * 4);
  if (packed !== image.data) {
    for (let y = 0; y < height; y++) {
      packed.set(image.data.subarray(y * image.stride, y * image.stride + width * 4), y * width * 4);
    }
  }
  const luma = { width, height, data: rgbaToLuma(packed, width, height) };
  const mask = removeGridRules(buildInkMask(luma), width, height, scale);
  const columns = new Uint32Array(width);
  const crossing = new Uint32Array(width + 1);
  const top = new Int32Array(width).fill(height);
  const bottom = new Int32Array(width);
  for (const comp of findConnectedComponents(mask, width, height)) {
    if (comp.area < Math.max(1, scale * 0.45)) continue;
    for (let x = comp.minX; x <= comp.maxX; x++) {
      if (x > comp.minX) crossing[x]!++;
      for (let y = comp.minY; y <= comp.maxY; y++) {
        if (!mask[y * width + x]) continue;
        columns[x]!++;
        top[x] = Math.min(top[x]!, y);
        bottom[x] = Math.max(bottom[x]!, y + 1);
      }
    }
  }
  const islands: { start: number; end: number }[] = [];
  for (let x = 0; x < width; x++) {
    if (!columns[x]) continue;
    if (!columns[x - 1]) islands.push({ start: x, end: x + 1 });
    else islands.at(-1)!.end = x + 1;
  }
  const centers = glyphs.map(({ a, b }) =>
    Math.min(
      width,
      Math.max(
        0,
        ((((a + b) * 0.5 * layout.modelWidth) / layout.frames - layout.leftPadding) * width) / layout.contentWidth,
      ),
    ),
  );
  // Only take the 1-island-per-glyph shortcut when EVERY CTC center sits inside
  // its matching ink island (prevents 1 extra speck/broken stroke + 1 merged glyph pair
  // from having equal counts and shifting character boxes off by one).
  const exactIslands =
    islands.length === glyphs.length &&
    glyphs.every((_, i) => centers[i]! >= islands[i]!.start && centers[i]! < islands[i]!.end);
  const cuts = [0];
  const uncertainCut = [false];
  for (let i = 1; i < glyphs.length; i++) {
    if (exactIslands) {
      cuts.push(islands[i]!.start);
      uncertainCut.push(false);
      continue;
    }
    const prev = centers[i - 1]!,
      next = centers[i]!;
    const target = (prev + next) / 2;
    const lo = Math.max(cuts.at(-1)! + 1, Math.ceil(prev));
    const hi = Math.min(width - 1, Math.floor(next));
    let best = Math.min(width, lo),
      cost = Infinity;
    for (let x = lo; x <= hi; x++) {
      const penalty = Math.abs(x - target) + 2 * Math.min(columns[x - 1]!, columns[x]!) + height * crossing[x]!;
      if (penalty < cost) {
        best = x;
        cost = penalty;
      }
    }
    cuts.push(best);
    const touchingInk = best > 0 && best < width && !!columns[best - 1] && !!columns[best];
    uncertainCut.push(lo > hi || !!crossing[best] || touchingInk);
  }
  cuts.push(width);
  uncertainCut.push(false);
  return glyphs.map((glyph, i) => {
    const a = cuts[i]!,
      b = cuts[i + 1]!;
    let left = b,
      right = a,
      y0 = height,
      y1 = 0;
    for (let x = a; x < b; x++) {
      if (!columns[x]) continue;
      left = Math.min(left, x);
      right = x + 1;
      y0 = Math.min(y0, top[x]!);
      y1 = Math.max(y1, bottom[x]!);
    }
    const empty = left >= right;
    const bbox = empty
      ? { x: Math.min(width - 1, a), y: 0, w: Math.max(1, b - a), h: height }
      : { x: left, y: y0, w: right - left, h: y1 - y0 };
    return {
      ...glyph,
      bbox,
      estimated: empty || !!crossing[a] || !!crossing[b] || uncertainCut[i]! || uncertainCut[i + 1]!,
    };
  });
}
