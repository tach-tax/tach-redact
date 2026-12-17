import { PADDLE_MODELS, type PaddleVariant } from './assets.ts';
import { alignInk, decodeCtc, parseDictionary, type Emission } from './ctc.ts';
import { detectLines } from './dbNet.ts';
import { INK_LUMA_THRESHOLD, buildInkMask, findConnectedComponents, rgbaToLuma } from './inkMap.ts';
import { bboxUnion } from './geometry.ts';
import type { OcrEngine, OcrResult, OcrScope, PixelImage } from './ocrEngine.ts';
import type { OnnxSession, OrtRuntime } from './onnx.ts';
import { projectBox, rectify, sample, type Quad } from './perspective.ts';
import type { OcrWordBox, RotationDegrees } from './types.ts';

interface Line {
  readonly quad: Quad;
  readonly width: number;
}

function line(quad: Quad): Line {
  const [a, b, c] = quad;
  const ratio = Math.hypot(b.x - a.x, b.y - a.y) / Math.hypot(c.x - b.x, c.y - b.y);
  return { quad, width: Math.min(3200, Math.max(1, Math.ceil(48 * ratio))) };
}

function reverse({ quad: [a, b, c, d], width }: Line): Line {
  return { quad: [c, d, a, b], width };
}

function recognitionInput(crop: PixelImage, width: number, padded: number, data: Float32Array) {
  const rgb = new Float32Array(3);
  for (let y = 0; y < 48; y++) {
    for (let x = 0; x < width; x++) {
      sample(crop, ((x + 0.5) * crop.width) / width, ((y + 0.5) * crop.height) / 48, rgb);
      for (let k = 0; k < 3; k++) data[(k * 48 + y) * padded + x] = rgb[2 - k]! / 127.5 - 1;
    }
  }
}

function words(
  source: PixelImage,
  dpi: number,
  crop: ReturnType<typeof rectify>,
  line: Line,
  emissions: Emission[],
  frames: number,
  modelWidth: number,
): OcrWordBox[] {
  const glyphs = alignInk(crop.image, (dpi / 72) * crop.scale, emissions, {
    frames,
    modelWidth,
    contentWidth: line.width,
    leftPadding: 0,
  });
  const [a, b] = line.quad;
  const angleDeg = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
  const result: OcrWordBox[] = [];
  for (let i = 0; i < glyphs.length; ) {
    const start = glyphs[i]!.start;
    let j = i + 1;
    while (j < glyphs.length) {
      const prev = glyphs[j - 1]!,
        next = glyphs[j]!;
      // Recover obvious physical word gaps even if CTC omitted a space.
      if (prev.end !== next.start || next.bbox.x - prev.bbox.x - prev.bbox.w > crop.image.height * 0.24) break;
      j++;
    }
    const group = glyphs.slice(i, j);
    const characters = group.map((g) => ({
      start: g.start - start,
      end: g.end - start,
      bbox: projectBox(crop.Hinv, g.bbox, source),
      uncertaintyPx: (g.estimated ? Math.max(1, g.bbox.w / 2) : 0.75) / crop.scale,
      estimated: g.estimated,
    }));
    const { x, y, w, h } = bboxUnion(characters.map((g) => g.bbox));
    if (w > 0 && h > 0)
      result.push({
        text: group.map((g) => g.text).join(''),
        characters,
        x0: x,
        y0: y,
        x1: x + w,
        y1: y + h,
        angleDeg,
        confidence: (100 * group.reduce((total, g) => total + g.confidence, 0)) / group.length,
      });
    i = j;
  }
  return result;
}

const currency = /^[-+]?\$(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,4})?$/;

/** Only accept a complete second reading of the same signed digits.
 * An intact decimal point must not move during a grouping repair. */
export function matchesCurrencyRetry(expected: string, observed: string): boolean {
  if (!currency.test(observed)) return false;
  if (currency.test(expected)) {
    if (expected.includes(',')) return observed === expected;
    return observed.replaceAll(',', '') === expected;
  }
  if (expected.includes(';')) {
    // A confused thousands separator cannot justify a new decimal position.
    return observed === expected.replaceAll(';', ',');
  }
  return observed.replace(/[.,]/g, '') === expected.replace(/[.,]/g, '');
}

// A short leading minus can fall outside DB's contour. Inspect a strip in
// reading order (including quarter turns) before accepting a positive value.
function extendLeft(l: Line, fraction: number): Line {
  const [a, b, c, d] = l.quad;
  const x = (d.y - a.y) * fraction;
  const y = (a.x - d.x) * fraction;
  return line([{ x: a.x - x, y: a.y - y }, b, c, { x: d.x - x, y: d.y - y }]);
}

function possibleMinus(source: PixelImage, l: Line): boolean {
  const [a, , , d] = extendLeft(l, 0.6).quad;
  const x = d.y - a.y, y = a.x - d.x;
  const { image } = rectify(source, [a, { x: a.x + x, y: a.y + y }, { x: d.x + x, y: d.y + y }, d]);
  const { width, height } = image;
  // A faint minus can fragment at the darker threshold, while a darker
  // one can merge with adjacent ink at the lighter threshold. Check both.
  const luma = { width, height, data: rgbaToLuma(image.data, width, height) };
  return [175, INK_LUMA_THRESHOLD].some(threshold =>
    findConnectedComponents(buildInkMask(luma, threshold), width, height).some(c =>
      c.width >= height * 0.12 && c.width <= height * 0.45 && c.width >= 2 * c.height &&
      c.minY > height * 0.3 && c.maxY < height * 0.8 && c.maxX >= width * 0.4 && c.fillRatio > 0.55));
}

function score(runs: readonly OcrWordBox[]): number {
  return runs.reduce((sum, r) => sum + r.text.length * (r.confidence / 100) ** 3, 0);
}

export class PaddleOcrEngine implements OcrEngine {
  private disposed = false;

  private readonly detector: OnnxSession;
  private readonly recognizer: OnnxSession;
  private readonly dictionary: readonly string[];
  private readonly threshold: number;

  private constructor(
    detector: OnnxSession,
    recognizer: OnnxSession,
    dictionary: readonly string[],
    threshold: number,
  ) {
    this.detector = detector;
    this.recognizer = recognizer;
    this.dictionary = dictionary;
    this.threshold = threshold;
  }

  /** Platform loaders authenticate all three buffers before creating sessions. */
  public static async create(
    runtime: OrtRuntime,
    variant: PaddleVariant,
    det: Uint8Array,
    rec: Uint8Array,
    yaml: string,
  ) {
    const config = PADDLE_MODELS[variant];
    const dictionary = parseDictionary(yaml, config.classes);
    const detector = await runtime.createSession(det, 'detector');
    try {
      const recognizer = await runtime.createSession(rec, variant === 'small' ? 'smallRecognizer' : undefined);
      return new PaddleOcrEngine(detector, recognizer, dictionary, config.boxThreshold);
    } catch (err) {
      await detector.release();
      throw err;
    }
  }

  private async batch(source: PixelImage, dpi: number, lines: Line[]) {
    const padded = Math.max(320, ...lines.map((l) => Math.ceil(l.width / 8) * 8));
    const size = 3 * 48 * padded;
    const data = new Float32Array(size * lines.length);
    const crops = lines.map((l, i) => {
      const crop = rectify(source, l.quad);
      recognitionInput(crop.image, l.width, padded, data.subarray(i * size, (i + 1) * size));
      return crop;
    });
    const output = await this.recognizer.run({ x: { data, dims: [lines.length, 3, 48, padded] } }, 'fetch_name_0');
    const [n, frames, classes] = output.dims;
    if (
      output.dims.length !== 3 ||
      n !== lines.length ||
      !frames ||
      classes !== this.dictionary.length ||
      output.data.length !== n * frames * classes
    )
      throw new Error('Invalid PP-OCRv6 recognizer output.');
    return lines.map((l, i) => {
      const scores = output.data.subarray(i * frames * classes, (i + 1) * frames * classes);
      return words(source, dpi, crops[i]!, l, decodeCtc(scores, this.dictionary), frames, padded);
    });
  }

  public async recognize(image: PixelImage, dpi: number, scope: OcrScope): Promise<OcrResult> {
    if (this.disposed) throw new Error('Paddle OCR engine disposed.');
    if (
      ![image.width, image.height, image.stride].every(Number.isSafeInteger) ||
      !Number.isFinite(dpi) ||
      image.width < 1 ||
      image.height < 1 ||
      image.stride < image.width * 4 ||
      image.data.length < (image.height - 1) * image.stride + image.width * 4 ||
      !(dpi > 0)
    ) {
      throw new Error('Invalid OCR input.');
    }
    const regions = await detectLines(this.detector, image, scope, this.threshold);
    const lines = regions.map(line).sort((a, b) => a.width - b.width);
    if (!lines.length) return { runs: [], orientation: 0 };
    // Compare opposite reading directions on representative long crops. DB
    // determines the axis but does not distinguish upside-down text.
    const samples: Line[] = [];
    const normal: OcrWordBox[][] = [],
      flipped: OcrWordBox[][] = [];
    let forward = 0,
      backward = 0;
    while (lines.length && normal.length < 3) {
      const l = lines.pop()!;
      samples.push(l);
      const opposite = reverse(l);
      const [a, b] =
        l.width <= 1600
          ? await this.batch(image, dpi, [l, opposite])
          : [...(await this.batch(image, dpi, [l])), ...(await this.batch(image, dpi, [opposite]))];
      normal.push(a!);
      flipped.push(b!);
      forward += score(a!);
      backward += score(b!);
      if (Math.abs(forward - backward) >= 6) break;
    }
    const flip = backward > forward;
    const groups = flip ? flipped : normal;
    for (let i = 0; i < lines.length; ) {
      let end = i + 1;
      // Bound the usual CTC score buffer to about 15 MiB on Small.
      // A longer individual line still runs alone at full width.
      while (
        end < lines.length &&
        end - i < 4 &&
        (end + 1 - i) * Math.max(320, Math.ceil(lines[end]!.width / 8) * 8) <= 1600
      )
        end++;
      const batch = lines.slice(i, end);
      groups.push(...(await this.batch(image, dpi, flip ? batch.map(reverse) : batch)));
      i = end;
    }
    let ambiguousFields = false;
    if (scope !== 'sparse') {
      const ordered = [...samples, ...lines];
      for (const [index, group] of groups.entries()) {
        const word = group[0];
        if (group.length !== 1 || !word || !/^[-+]?\$\d[\d.,;]*$/.test(word.text)) continue;
        const original = ordered[index]!;
        const crop = flip ? reverse(original) : original;
        const malformed = !currency.test(word.text);
        const checkGrouping = /^[-+]?\$\d{4,}(?:\.\d+)?$/.test(word.text);
        const checkSign = word.text.startsWith('$') && possibleMinus(image, crop);
        if (!malformed && !checkGrouping && !checkSign) continue;
        // A possible minus must be present in the new reading itself.
        const expected = checkSign ? '-' + word.text : word.text;
        const [a, b, c, d] = extendLeft(crop, 0.4).quad;
        const shift = (p: typeof a, delta: number) => ({
          x: p.x + (d.x - a.x) * delta, y: p.y + (d.y - a.y) * delta,
        });
        for (const extra of [0.1, -0.14, 0, -0.07]) {
          const adjusted = line([shift(a, -extra), shift(b, -extra), shift(c, extra), shift(d, extra)]);
          const [retry] = await this.batch(image, dpi, [adjusted]);
          const candidate = retry?.[0];
          if (candidate && retry.length === 1 && matchesCurrencyRetry(expected, candidate.text)) {
            groups[index] = retry;
            break;
          }
        }
        if (groups[index] === group) ambiguousFields = true;
      }
    }
    const runs = groups.flat();
    const votes = new Map<RotationDegrees, number>();
    for (const run of runs) {
      const correction = (((4 - Math.round(run.angleDeg! / 90)) % 4) * 90) as RotationDegrees;
      votes.set(correction, (votes.get(correction) ?? 0) + run.text.length);
    }
    const orientation = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
    return { runs, orientation, ...(ambiguousFields && { ambiguousFields }) };
  }

  public async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await Promise.all([this.detector.release(), this.recognizer.release()]);
  }
}
