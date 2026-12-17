import type { PixelImage } from './ocrEngine.ts';
import type { BBox } from './types.ts';

export interface Point {
  readonly x: number;
  readonly y: number;
}
export type Quad = readonly [Point, Point, Point, Point];
export type Matrix = readonly [number, number, number, number, number, number, number, number, number];

export function project(m: Matrix, x: number, y: number): Point {
  const w = m[6] * x + m[7] * y + m[8];
  return { x: (m[0] * x + m[1] * y + m[2]) / w, y: (m[3] * x + m[4] * y + m[5]) / w };
}

// Adjugate suffices for homogeneous coordinates (the overall scale cancels).
function inverse([a, b, c, d, e, f, g, h, i]: Matrix): Matrix {
  return [
    e * i - f * h,
    c * h - b * i,
    b * f - c * e,
    f * g - d * i,
    a * i - c * g,
    c * d - a * f,
    d * h - e * g,
    b * g - a * h,
    a * e - b * d,
  ];
}

export function homography([a, b, c, d]: Quad, width: number, height: number) {
  const dx = a.x - b.x + c.x - d.x;
  const dy = a.y - b.y + c.y - d.y;
  const u = b.x - c.x,
    v = d.x - c.x;
  const s = b.y - c.y,
    t = d.y - c.y;
  const det = u * t - v * s;
  if (Math.abs(det) < 1e-8 || width <= 0 || height <= 0) throw new Error('Degenerate OCR quadrilateral.');
  const g = (dx * t - dy * v) / det;
  const h = (u * dy - s * dx) / det;
  const Hinv: Matrix = [
    (b.x - a.x + g * b.x) / width,
    (d.x - a.x + h * d.x) / height,
    a.x,
    (b.y - a.y + g * b.y) / width,
    (d.y - a.y + h * d.y) / height,
    a.y,
    g / width,
    h / height,
    1,
  ];
  return { H: inverse(Hinv), Hinv };
}

export function projectBox(m: Matrix, box: BBox, image: PixelImage): BBox {
  const { x, y, w, h } = box;
  const points = [project(m, x, y), project(m, x + w, y), project(m, x + w, y + h), project(m, x, y + h)];
  const xs = points.map((p) => Math.max(0, Math.min(image.width, p.x)));
  const ys = points.map((p) => Math.max(0, Math.min(image.height, p.y)));
  const left = Math.min(...xs),
    top = Math.min(...ys);
  return { x: left, y: top, w: Math.max(...xs) - left, h: Math.max(...ys) - top };
}

/** Bilinear resampling at pixel centers. Composite transparent input over paper. */
export function sample(image: PixelImage, x: number, y: number, rgb: Float32Array): void {
  const { width, height, data, stride } = image;
  x = Math.min(width - 1, Math.max(0, x - 0.5));
  y = Math.min(height - 1, Math.max(0, y - 0.5));
  const ix = Math.floor(x),
    iy = Math.floor(y);
  const dx = x - ix,
    dy = y - iy;
  const a = iy * stride + ix * 4;
  const b = a + (ix < width - 1 ? 4 : 0);
  const step = iy < height - 1 ? stride : 0;
  for (let k = 0; k < 3; k++) {
    const top = (255 - data[a + k]!) * data[a + 3]! * (1 - dx) + (255 - data[b + k]!) * data[b + 3]! * dx;
    const bottom =
      (255 - data[a + step + k]!) * data[a + step + 3]! * (1 - dx) +
      (255 - data[b + step + k]!) * data[b + step + 3]! * dx;
    rgb[k] = 255 - (top * (1 - dy) + bottom * dy) / 255;
  }
}

export function rectify(source: PixelImage, quad: Quad) {
  const [a, b, c, d] = quad;
  const distance = (p: Point, q: Point) => Math.hypot(p.x - q.x, p.y - q.y);
  const w = Math.max(distance(a, b), distance(c, d));
  const h = Math.max(distance(a, d), distance(b, c));
  const scale = Math.min(1, 256 / h, 8192 / w);
  const width = Math.max(1, Math.round(w * scale)),
    height = Math.max(1, Math.round(h * scale));
  const transform = homography(quad, width, height);
  const data = new Uint8ClampedArray(width * height * 4);
  const rgb = new Float32Array(3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = project(transform.Hinv, x + 0.5, y + 0.5);
      sample(source, p.x, p.y, rgb);
      const i = (y * width + x) * 4;
      data[i] = rgb[0]!;
      data[i + 1] = rgb[1]!;
      data[i + 2] = rgb[2]!;
      data[i + 3] = 255;
    }
  }
  return { ...transform, image: { data, width, height, stride: width * 4 }, scale };
}
