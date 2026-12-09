import {
  BAR_FILL_COLOR,
  BAR_LABEL_COLOR,
  rgbaToLuma,
  sampleInkRatioFromLuma,
} from '../core/inkMap.ts';
import type { CanvasAdapter, CanvasSurface, LumaImage } from '../core/types.ts';

interface NapiCanvasLike {
  readonly width: number;
  readonly height: number;
  getContext(type: '2d'): NapiCtx2DLike;
  toBuffer(mime: 'image/jpeg', quality?: number): Buffer;
  toBuffer(mime: 'image/png'): Buffer;
}

interface NapiCtx2DLike {
  fillStyle: string;
  font: string;
  textAlign: string;
  textBaseline: string;
  fillRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number, maxWidth?: number): void;
  getImageData(x: number, y: number, w: number, h: number): { readonly data: Uint8ClampedArray };
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  rotate(angle: number): void;
  drawImage(
    image: unknown,
    dx: number,
    dy: number,
    dw?: number,
    dh?: number,
    dx2?: number,
    dy2?: number,
    dw2?: number,
    dh2?: number,
  ): void;
}

interface NapiCanvasModule {
  createCanvas(width: number, height: number): NapiCanvasLike;
  loadImage(source: Buffer | Uint8Array): Promise<{ readonly width: number; readonly height: number }>;
}

let cachedCanvasMod: NapiCanvasModule | null = null;

export async function loadNodeCanvasModule(): Promise<NapiCanvasModule> {
  if (cachedCanvasMod !== null) return cachedCanvasMod;
  try {
    const raw: unknown = await import('@napi-rs/canvas');
    if (typeof raw !== 'object' || raw === null || !('createCanvas' in raw) || !('loadImage' in raw)) {
      throw new Error('Loaded @napi-rs/canvas module is missing createCanvas/loadImage.');
    }
    // Runtime check above guarantees createCanvas and loadImage exist on the loaded peer module.
    const mod = raw as NapiCanvasModule;
    cachedCanvasMod = mod;
    return mod;
  } catch (err) {
    throw new Error(
      `The Node CLI requires optional peer dependency "@napi-rs/canvas". Install it with "npm install @napi-rs/canvas" (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
}

export class NodeCanvasSurface implements CanvasSurface {
  public readonly width: number;
  public readonly height: number;
  public readonly canvas: NapiCanvasLike;
  public readonly ctx: NapiCtx2DLike;
  private readonly mod: NapiCanvasModule;

  public constructor(mod: NapiCanvasModule, width: number, height: number) {
    this.mod = mod;
    this.width = Math.max(1, Math.ceil(width));
    this.height = Math.max(1, Math.ceil(height));
    this.canvas = mod.createCanvas(this.width, this.height);
    this.ctx = this.canvas.getContext('2d');
    this.ctx.fillStyle = '#FFFFFF';
    this.ctx.fillRect(0, 0, this.width, this.height);
  }

  public readLuma(): LumaImage {
    const rgba = this.ctx.getImageData(0, 0, this.width, this.height).data;
    return {
      data: rgbaToLuma(rgba, this.width, this.height),
      width: this.width,
      height: this.height,
    };
  }

  public cropRegion(px: number, py: number, pw: number, ph: number): NodeCanvasSurface {
    const x0 = Math.max(0, Math.min(this.width - 1, Math.floor(px)));
    const y0 = Math.max(0, Math.min(this.height - 1, Math.floor(py)));
    const w = Math.max(1, Math.min(this.width - x0, Math.ceil(pw)));
    const h = Math.max(1, Math.min(this.height - y0, Math.ceil(ph)));
    const dst = new NodeCanvasSurface(this.mod, w, h);
    dst.ctx.drawImage(this.canvas, x0, y0, w, h, 0, 0, w, h);
    return dst;
  }

  public resizeTo(targetWidth: number, targetHeight: number): NodeCanvasSurface {
    const w = Math.max(1, Math.round(targetWidth));
    const h = Math.max(1, Math.round(targetHeight));
    const dst = new NodeCanvasSurface(this.mod, w, h);
    dst.ctx.drawImage(this.canvas, 0, 0, this.width, this.height, 0, 0, w, h);
    return dst;
  }

  public sampleInkRatio(px: number, py: number, pw: number, ph: number): number {
    const x0 = Math.max(0, Math.min(this.width - 1, Math.floor(px)));
    const y0 = Math.max(0, Math.min(this.height - 1, Math.floor(py)));
    const x1 = Math.max(x0 + 1, Math.min(this.width, Math.ceil(px + pw)));
    const y1 = Math.max(y0 + 1, Math.min(this.height, Math.ceil(py + ph)));
    const rw = x1 - x0;
    const rh = y1 - y0;
    if (rw <= 0 || rh <= 0) return 0;

    const rgba = this.ctx.getImageData(x0, y0, rw, rh).data;
    const luma: LumaImage = { data: rgbaToLuma(rgba, rw, rh), width: rw, height: rh };
    return sampleInkRatioFromLuma(luma, 0, 0, rw, rh);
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
    const snap = this.mod.createCanvas(this.width, this.height);
    snap.getContext('2d').drawImage(this.canvas, 0, 0);
    this.ctx.save();
    this.ctx.fillStyle = '#FFFFFF';
    this.ctx.fillRect(0, 0, this.width, this.height);
    this.ctx.translate(this.width / 2, this.height / 2);
    this.ctx.rotate((angleDeg * Math.PI) / 180);
    this.ctx.drawImage(snap, -this.width / 2, -this.height / 2);
    this.ctx.restore();
  }

  public async toJpegBytes(quality: number): Promise<Uint8Array> {
    const buf = this.canvas.toBuffer('image/jpeg', quality);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  public async toPngBytes(): Promise<Uint8Array> {
    const buf = this.canvas.toBuffer('image/png');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
}

export class NodeCanvasAdapter implements CanvasAdapter {
  private readonly mod: NapiCanvasModule;

  private constructor(mod: NapiCanvasModule) {
    this.mod = mod;
  }

  public static async create(): Promise<NodeCanvasAdapter> {
    return new NodeCanvasAdapter(await loadNodeCanvasModule());
  }

  public createSurface(width: number, height: number): NodeCanvasSurface {
    return new NodeCanvasSurface(this.mod, width, height);
  }
}
