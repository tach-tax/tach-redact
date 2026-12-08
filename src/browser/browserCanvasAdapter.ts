import type { CanvasAdapter, CanvasSurface } from '../core/types.ts';

const BAR_FILL_COLOR = '#1A1D21';
const BAR_LABEL_COLOR = '#F8FAFC';

type BrowserCanvasBacking = OffscreenCanvas | HTMLCanvasElement;
type BrowserContext2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

function makeBacking(width: number, height: number): {
  readonly canvas: BrowserCanvasBacking;
  readonly ctx: BrowserContext2D;
} {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx === null) {
      throw new Error('Failed to acquire 2D context on OffscreenCanvas.');
    }
    return { canvas, ctx };
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx === null) {
      throw new Error('Failed to acquire 2D context on HTMLCanvasElement.');
    }
    return { canvas, ctx };
  }
  throw new Error('Neither OffscreenCanvas nor document is available in this runtime.');
}

async function encodeCanvasBlob(
  canvas: BrowserCanvasBacking,
  type: 'image/jpeg' | 'image/png',
  quality?: number,
): Promise<Uint8Array> {
  if (typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas) {
    const blob = await canvas.convertToBlob(quality !== undefined ? { type, quality } : { type });
    return new Uint8Array(await blob.arrayBuffer());
  }
  // Narrowed by the OffscreenCanvas instanceof guard above when running on main thread fallback.
  const htmlCanvas = canvas as HTMLCanvasElement;
  const blob = await new Promise<Blob>((resolve, reject) => {
    htmlCanvas.toBlob(
      (result) => {
        if (result === null) {
          reject(new Error(`Canvas toBlob(${type}) returned null.`));
          return;
        }
        resolve(result);
      },
      type,
      quality,
    );
  });
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Browser/WebWorker CanvasSurface using OffscreenCanvas (with HTMLCanvasElement fallback).
 * Implements pixel ink sampling, opaque redaction bar burning, post-burn RANSAC deskew rotation,
 * and JPEG/PNG encoding without any Node native dependency.
 */
export class BrowserCanvasSurface implements CanvasSurface {
  public readonly width: number;
  public readonly height: number;
  public readonly canvas: BrowserCanvasBacking;
  public readonly ctx: BrowserContext2D;

  public constructor(width: number, height: number) {
    this.width = Math.max(1, Math.ceil(width));
    this.height = Math.max(1, Math.ceil(height));
    const backing = makeBacking(this.width, this.height);
    this.canvas = backing.canvas;
    this.ctx = backing.ctx;
    this.ctx.fillStyle = '#FFFFFF';
    this.ctx.fillRect(0, 0, this.width, this.height);
  }

  public sampleInkRatio(px: number, py: number, pw: number, ph: number): number {
    const x0 = Math.max(0, Math.min(this.width - 1, Math.floor(px)));
    const y0 = Math.max(0, Math.min(this.height - 1, Math.floor(py)));
    const x1 = Math.max(x0 + 1, Math.min(this.width, Math.ceil(px + pw)));
    const y1 = Math.max(y0 + 1, Math.min(this.height, Math.ceil(py + ph)));
    const rw = x1 - x0;
    const rh = y1 - y0;
    if (rw <= 0 || rh <= 0) return 0;

    const img = this.ctx.getImageData(x0, y0, rw, rh);
    const data = img.data;
    const totalPixels = rw * rh;
    let inkPixels = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i] ?? 255;
      const g = data[i + 1] ?? 255;
      const b = data[i + 2] ?? 255;
      const a = data[i + 3] ?? 0;
      if (a > 20 && (r < 242 || g < 242 || b < 242)) {
        inkPixels += 1;
      }
    }
    return totalPixels > 0 ? inkPixels / totalPixels : 0;
  }

  public drawRedactionBar(px: number, py: number, pw: number, ph: number, label: string): void {
    const x = Math.max(0, px);
    const y = Math.max(0, py);
    const w = Math.max(2, pw);
    const h = Math.max(2, ph);

    this.ctx.save();
    this.ctx.fillStyle = BAR_FILL_COLOR;
    this.ctx.fillRect(x, y, w, h);

    if (w >= 26 && h >= 10 && label.length > 0) {
      const fontPx = Math.max(8, Math.min(Math.floor(h * 0.68), Math.floor(w / (label.length * 0.65))));
      if (fontPx >= 8) {
        this.ctx.fillStyle = BAR_LABEL_COLOR;
        this.ctx.font = `bold ${fontPx}px sans-serif`;
        this.ctx.textAlign = 'center';
        this.ctx.textBaseline = 'middle';
        this.ctx.fillText(label, x + w * 0.5, y + h * 0.52, w - 4);
      }
    }
    this.ctx.restore();
  }

  public rotateInPlace(angleDeg: number): void {
    if (Math.abs(angleDeg) < 0.05) return;
    const snap = makeBacking(this.width, this.height);
    snap.ctx.drawImage(this.canvas, 0, 0);
    this.ctx.save();
    this.ctx.fillStyle = '#FFFFFF';
    this.ctx.fillRect(0, 0, this.width, this.height);
    this.ctx.translate(this.width / 2, this.height / 2);
    this.ctx.rotate((angleDeg * Math.PI) / 180);
    this.ctx.drawImage(snap.canvas, -this.width / 2, -this.height / 2);
    this.ctx.restore();
  }

  public async toJpegBytes(quality: number): Promise<Uint8Array> {
    const normalized = quality > 1 ? Math.min(1, Math.max(0.05, quality / 100)) : Math.min(1, Math.max(0.05, quality));
    return encodeCanvasBlob(this.canvas, 'image/jpeg', normalized);
  }

  public async toPngBytes(): Promise<Uint8Array> {
    return encodeCanvasBlob(this.canvas, 'image/png');
  }
}

export class BrowserCanvasAdapter implements CanvasAdapter {
  public createSurface(width: number, height: number): BrowserCanvasSurface {
    return new BrowserCanvasSurface(width, height);
  }
}
