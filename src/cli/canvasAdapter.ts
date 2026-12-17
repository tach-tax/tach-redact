import {
  BAR_FILL_COLOR,
  rgbaToLuma,
  sampleInkRatioFromLuma,
} from '../core/inkMap.ts';
import type { CanvasAdapter, CanvasSurface, LumaImage } from '../core/types.ts';

interface NapiCanvasLike {
  width: number;
  height: number;
  data?(): Uint8Array;
  getContext(type: '2d'): NapiCtx2DLike;
  toBuffer(mime: 'image/jpeg', quality?: number): Uint8Array;
  toBuffer(mime: 'image/png'): Uint8Array;
}

interface NapiCtx2DLike {
  fillStyle: string;
  globalAlpha: number;
  globalCompositeOperation: string;
  fillRect(x: number, y: number, w: number, h: number): void;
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
  loadImage(source: Uint8Array): Promise<{ readonly width: number; readonly height: number }>;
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
  } catch {
    throw new Error(
      'The Node CLI requires optional peer dependency "@napi-rs/canvas". Install it with "npm install @napi-rs/canvas".',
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
    this.width = Math.max(1, Math.ceil(width - 1e-8));
    this.height = Math.max(1, Math.ceil(height - 1e-8));
    this.canvas = mod.createCanvas(this.width, this.height);
    this.ctx = this.canvas.getContext('2d');
    this.ctx.fillStyle = '#FFFFFF';
    this.ctx.fillRect(0, 0, this.width, this.height);
  }

  public readRgba(): Uint8ClampedArray {
    return this.ctx.getImageData(0, 0, this.width, this.height).data;
  }

  public readLuma(): LumaImage {
    // Opaque white-backed pages can be read synchronously from Skia's
    // native pixels. Never retain this borrowed view across a draw/resize.
    const pixels = this.canvas.data?.();
    const rgba = pixels && pixels.byteLength === this.width * this.height * 4
      ? new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength)
      : this.readRgba();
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

  public dispose(): void {
    this.canvas.width = 1;
    this.canvas.height = 1;
  }

  public drawRedactionBar(px: number, py: number, pw: number, ph: number, _label: string): void {
    const x = Math.floor(px);
    const y = Math.floor(py);
    this.ctx.save();
    this.ctx.globalAlpha = 1;
    this.ctx.globalCompositeOperation = 'source-over';
    this.ctx.fillStyle = BAR_FILL_COLOR;
    this.ctx.fillRect(x, y, Math.ceil(px + pw) - x, Math.ceil(py + ph) - y);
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
    snap.width = 1;
    snap.height = 1;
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
