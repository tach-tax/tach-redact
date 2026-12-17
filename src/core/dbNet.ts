import type { OcrScope, PixelImage } from './ocrEngine.ts';
import type { OnnxSession } from './onnx.ts';
import { sample, type Point, type Quad } from './perspective.ts';

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

export function detectorInput(image: PixelImage, scope: OcrScope) {
  // Sparse verification permits a longer long side on elongated scans.
  // All scopes keep the 960px short-side bound, so on near-square pages
  // sparse and full-page inputs have the same resolution.
  const limit = scope === 'sparse' ? 1920 : 1536;
  // Only small regional crops may be magnified before stride-32 rounding.
  const ratio = Math.min(scope === 'region' ? 1.5 : 1, limit / Math.max(image.width, image.height),
    960 / Math.min(image.width, image.height));
  const resize = (n: number) => Math.max(32, 32 * Math.round((n * ratio) / 32));
  const width = resize(image.width),
    height = resize(image.height);
  const sx = image.width / width,
    sy = image.height / height;
  const plane = width * height;
  const data = new Float32Array(plane * 3);
  // Resolve lazy canvas readback once, outside the resampling loop.
  const pixels = { width: image.width, height: image.height, stride: image.stride, data: image.data };
  const rgb = new Float32Array(3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      sample(pixels, (x + 0.5) * sx, (y + 0.5) * sy, rgb);
      for (let k = 0; k < 3; k++) {
        data[k * plane + y * width + x] = (rgb[2 - k]! / 255 - MEAN[k]!) / STD[k]!;
      }
    }
  }
  return { data, width, height, sx, sy };
}

function hull(points: Point[]): Point[] {
  points.sort((a, b) => a.x - b.x || a.y - b.y);
  function chain() {
    const result: Point[] = [];
    for (const p of points) {
      while (result.length >= 2) {
        const a = result.at(-2)!,
          b = result.at(-1)!;
        if ((b.x - a.x) * (p.y - a.y) > (b.y - a.y) * (p.x - a.x)) break;
        result.pop();
      }
      result.push(p);
    }
    result.pop();
    return result;
  }
  const lower = chain();
  points.reverse();
  return lower.concat(chain());
}

interface Rectangle {
  readonly angle: number;
  readonly l: number;
  readonly r: number;
  readonly t: number;
  readonly b: number;
}

function minRectangle(contour: Point[]): Rectangle | undefined {
  const vertices = hull(contour);
  let best: Rectangle | undefined;
  let area = Infinity;
  for (let i = 0; i < vertices.length; i++) {
    const a = vertices[i]!,
      b = vertices[(i + 1) % vertices.length]!;
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    const c = Math.cos(angle),
      s = Math.sin(angle);
    let l = Infinity,
      r = -Infinity,
      t = Infinity,
      bottom = -Infinity;
    for (const p of vertices) {
      const u = p.x * c + p.y * s,
        v = p.y * c - p.x * s;
      l = Math.min(l, u);
      r = Math.max(r, u);
      t = Math.min(t, v);
      bottom = Math.max(bottom, v);
    }
    const size = (r - l) * (bottom - t);
    if (size < area) {
      best = { l, r, t, b: bottom, angle };
      area = size;
    }
  }
  return best;
}

function candidate(
  contour: Point[],
  map: Float32Array,
  width: number,
  sx: number,
  sy: number,
  threshold: number,
): Quad | undefined {
  const rect = minRectangle(contour);
  if (!rect) return;
  const { l, r, t, b, angle } = rect;
  const w = r - l,
    h = b - t;
  if (Math.min(w, h) < 3) return;
  const c = Math.cos(angle),
    s = Math.sin(angle);
  const corner = (u: number, v: number): Point => ({ x: u * c - v * s, y: u * s + v * c });
  const points = [corner(l, t), corner(r, t), corner(r, b), corner(l, b)];
  const xs = points.map((p) => p.x),
    ys = points.map((p) => p.y);
  const left = Math.max(0, Math.floor(Math.min(...xs)));
  const right = Math.min(width - 1, Math.ceil(Math.max(...xs)));
  const top = Math.max(0, Math.floor(Math.min(...ys)));
  const bottom = Math.min(map.length / width - 1, Math.ceil(Math.max(...ys)));
  // Fast DB score includes low-probability holes inside the fitted quad.
  let sum = 0,
    count = 0;
  for (let y = top; y <= bottom; y++) {
    for (let x = left; x <= right; x++) {
      const u = x * c + y * s,
        v = y * c - x * s;
      if (u < l - 1e-6 || u > r + 1e-6 || v < t - 1e-6 || v > b + 1e-6) continue;
      sum += map[y * width + x]!;
      count++;
    }
  }
  if (!count || sum / count < threshold) return;
  // Offsetting the rectangle by area * unclip_ratio / perimeter, then
  // re-fitting its minimum rectangle, expands each edge by this distance.
  const pad = (w * h * 1.4) / (2 * (w + h));
  const expanded = [
    corner(l - pad, t - pad),
    corner(r + pad, t - pad),
    corner(r + pad, b + pad),
    corner(l - pad, b + pad),
  ].map((p) => ({ x: (p.x + 0.5) * sx, y: (p.y + 0.5) * sy }));
  let start = h > w ? 1 : 0;
  const a = expanded[start]!,
    end = expanded[start + 1]!;
  if (Math.abs(end.x - a.x) > Math.abs(end.y - a.y) ? end.x < a.x : end.y < a.y) start += 2;
  const at = (i: number) => expanded[(start + i) % 4]!;
  return [at(0), at(1), at(2), at(3)];
}

export async function detectLines(
  session: OnnxSession,
  image: PixelImage,
  scope: OcrScope,
  threshold: number,
): Promise<Quad[]> {
  const { data, width, height, sx, sy } = detectorInput(image, scope);
  const { data: map, dims } = await session.run({ x: { data, dims: [1, 3, height, width] } }, 'fetch_name_0');
  if (dims.join() !== [1, 1, height, width].join() || map.length !== width * height) {
    throw new Error('Invalid PP-OCRv6 detector output.');
  }
  for (let i = 0; i < map.length; i++) {
    const value = map[i]!;
    if (!(value >= 0 && value <= 1)) throw new Error('Invalid PP-OCRv6 detector probability.');
  }
  const visited = new Uint8Array(map.length);
  const queue = new Int32Array(map.length);
  const quads: Quad[] = [];
  let candidates = 0;
  for (let i = 0; i < map.length && candidates < 3000; i++) {
    if (visited[i] || map[i]! <= 0.2) continue;
    candidates++;
    let tail = 1;
    queue[0] = i;
    visited[i] = 1;
    const contour: Point[] = [];
    for (let head = 0; head < tail; head++) {
      const idx = queue[head]!;
      const x = idx % width,
        y = Math.floor(idx / width);
      let edge = false;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const next = idx + dy * width + dx;
          if (x + dx < 0 || x + dx >= width || next < 0 || next >= map.length || map[next]! <= 0.2) {
            edge = true;
          } else if (!visited[next]) {
            queue[tail++] = next;
            visited[next] = 1;
          }
        }
      }
      if (edge) contour.push({ x, y });
    }
    if (contour.length < 4) continue;
    const quad = candidate(contour, map, width, sx, sy, threshold);
    if (quad) quads.push(quad);
  }
  return quads;
}
