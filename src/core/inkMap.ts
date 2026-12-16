import { asRasterBBox, type RasterBBox } from './geometry.ts';
import type { BBox, LumaImage } from './types.ts';

/** Unified bar colors and pixel ink thresholds shared by Node CLI and Browser Web Worker. */
export const BAR_FILL_COLOR = '#000000';
export const BAR_LABEL_COLOR = '#FFFFFF';
export const INK_LUMA_THRESHOLD = 200;
export const VISIBLE_TOKEN_LUMA_THRESHOLD = 235;
export const INK_SCAN_DPI = 144;
export const INK_SCAN_MAX_DIM_PX = 2048;

export interface InkComponent {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly width: number;
  readonly height: number;
  readonly area: number;
  readonly fillRatio: number;
}

export interface InkAnalysisResult {
  readonly glyphClusters: number;
  readonly explainedByText: number;
  readonly unexplainedClusters: readonly RasterBBox[];
  readonly ocrRegions: readonly RasterBBox[];
  readonly barcodeBoxes: readonly RasterBBox[];
  readonly handwritingRegions: readonly RasterBBox[];
}

/**
 * Converts RGBA ImageData bytes to 8-bit luma composited over white (0 = black, 255 = white).
 * Single shared implementation for both NodeCanvasSurface and BrowserCanvasSurface.
 */
export function rgbaToLuma(rgba: Uint8ClampedArray, width: number, height: number): Uint8Array {
  const count = width * height;
  const out = new Uint8Array(count);
  for (let i = 0, p = 0; p < count; i += 4, p += 1) {
    const a = rgba[i + 3] ?? 255;
    if (a === 0) {
      out[p] = 255;
      continue;
    }
    const r = rgba[i] ?? 255;
    const g = rgba[i + 1] ?? 255;
    const b = rgba[i + 2] ?? 255;
    const luma = (77 * r + 150 * g + 29 * b) >> 8;
    out[p] = a === 255 ? luma : Math.round((luma * a + 255 * (255 - a)) / 255);
  }
  return out;
}

/** Unified ink ratio computation over a LumaImage rect. */
export function sampleInkRatioFromLuma(
  luma: LumaImage,
  px: number,
  py: number,
  pw: number,
  ph: number,
  threshold = VISIBLE_TOKEN_LUMA_THRESHOLD,
): number {
  const x0 = Math.max(0, Math.min(luma.width - 1, Math.floor(px)));
  const y0 = Math.max(0, Math.min(luma.height - 1, Math.floor(py)));
  const x1 = Math.max(x0 + 1, Math.min(luma.width, Math.ceil(px + pw)));
  const y1 = Math.max(y0 + 1, Math.min(luma.height, Math.ceil(py + ph)));
  const rw = x1 - x0;
  const rh = y1 - y0;
  if (rw <= 0 || rh <= 0) return 0;

  let ink = 0;
  const { data, width } = luma;
  for (let y = y0; y < y1; y += 1) {
    const row = y * width;
    for (let x = x0; x < x1; x += 1) {
      if ((data[row + x] ?? 255) <= threshold) ink += 1;
    }
  }
  return ink / (rw * rh);
}

/**
 * Checks whether a non-OCR token's bounding box contains genuine 2D visible glyph ink on the
 * rule-free mask (not merely a 1-2 pt horizontal or vertical grid line with white text punching
 * holes through it).
 */
export function hasVisibleGlyphInk(
  ruleFreeMask: Uint8Array,
  width: number,
  height: number,
  px: number,
  py: number,
  pw: number,
  ph: number,
  tokenStr: string,
  minInkRatio: number,
  luma?: LumaImage,
): boolean {
  const x0 = Math.max(0, Math.min(width - 1, Math.floor(px)));
  const y0 = Math.max(0, Math.min(height - 1, Math.floor(py)));
  const x1 = Math.max(x0 + 1, Math.min(width, Math.ceil(px + pw)));
  const y1 = Math.max(y0 + 1, Math.min(height, Math.ceil(py + ph)));
  const rw = x1 - x0;
  const rh = y1 - y0;
  if (rw <= 0 || rh <= 0) return false;

  let count = 0;
  let inkRows = 0;
  let minInkRow = rh;
  let maxInkRow = -1;
  const colHasInk = new Uint8Array(rw);

  for (let y = y0; y < y1; y += 1) {
    const row = y * width;
    let rowHit = false;
    for (let x = x0; x < x1; x += 1) {
      if (ruleFreeMask[row + x] === 1) {
        count += 1;
        rowHit = true;
        colHasInk[x - x0] = 1;
      }
    }
    if (rowHit) {
      inkRows += 1;
      const ly = y - y0;
      if (ly < minInkRow) minInkRow = ly;
      if (ly > maxInkRow) maxInkRow = ly;
    }
  }

  const totalPx = rw * rh;
  const ratio = count / totalPx;
  if (ratio < minInkRatio) return false;

  // Per-row local luma-contrast uniformity gate.
  // Any opaque cover (tight baseline-to-cap-height or overhanging drawRectangle / Square annotation)
  // produces uniform horizontal rows across the token box (low row-internal luma spread), even when
  // 1-4 rows of the ascent/descent token box remain white paper above or below a tight cover.
  // Real visible glyphs (including reverse-video white-on-dark and dark-on-shaded text) cross both
  // stroke and background pixels horizontally, producing high luma spread (>= 40) on most glyph rows.
  if (luma !== undefined && ratio >= 0.5) {
    const lumaData = luma.data;
    const lumaW = luma.width;
    const rx0 = rw >= 6 ? x0 + 1 : x0;
    const rx1 = rw >= 6 ? x1 - 1 : x1;
    let mixedRows = 0;
    for (let y = y0; y < y1; y += 1) {
      const row = y * lumaW;
      let rowMin = 255;
      let rowMax = 0;
      for (let x = rx0; x < rx1; x += 1) {
        const v = lumaData[row + x] ?? 255;
        if (v < rowMin) rowMin = v;
        if (v > rowMax) rowMax = v;
      }
      if (rowMax - rowMin >= 40) {
        mixedRows += 1;
      }
    }
    if (mixedRows / rh < 0.15) {
      return false;
    }
  }

  // For alphanumeric tokens, reject thin 1D horizontal/vertical rule remnants (e.g. white text
  // drawn directly across a black grid line so only 4-6 rows out of 39 have ink).
  const alnumCount = (tokenStr.match(/[A-Za-z0-9]/g) ?? []).length;
  if (alnumCount > 0) {
    const rowSpan = maxInkRow >= minInkRow ? maxInkRow - minInkRow + 1 : 0;
    if (rh >= 10 && (inkRows / rh < 0.25 || rowSpan / rh < 0.28)) {
      return false;
    }
    if (alnumCount >= 3 && rw >= 16) {
      let inkCols = 0;
      let minInkCol = rw;
      let maxInkCol = -1;
      for (let lx = 0; lx < rw; lx += 1) {
        if (colHasInk[lx] === 1) {
          inkCols += 1;
          if (lx < minInkCol) minInkCol = lx;
          if (lx > maxInkCol) maxInkCol = lx;
        }
      }
      const colSpan = maxInkCol >= minInkCol ? maxInkCol - minInkCol + 1 : 0;
      if (inkCols / rw < 0.16 || colSpan / rw < 0.22) {
        return false;
      }
    }
  }

  return true;
}

/** Builds a binary ink mask (1 = ink, 0 = background) from a LumaImage. */
export function buildInkMask(luma: LumaImage, threshold = INK_LUMA_THRESHOLD): Uint8Array {
  const len = luma.width * luma.height;
  const mask = new Uint8Array(len);
  const data = luma.data;
  for (let i = 0; i < len; i += 1) {
    if ((data[i] ?? 255) <= threshold) mask[i] = 1;
  }
  return mask;
}

/**
 * Strips horizontal and vertical grid rules (>= 18 pt long and <= 2 pt thick) from a binary ink mask.
 * Computes H and V rule pixels against the original mask before subtracting their union so grid
 * intersections and table borders vanish cleanly without affecting text glyphs.
 */
export function removeGridRules(
  mask: Uint8Array,
  width: number,
  height: number,
  scaleX: number,
  scaleY = scaleX,
): Uint8Array {
  const out = new Uint8Array(mask);
  const minHorizLen = Math.max(8, Math.round(18 * scaleX));
  const maxHorizThick = Math.max(2, Math.ceil(2.4 * scaleY));
  const minVertLen = Math.max(8, Math.round(18 * scaleY));
  const maxVertThick = Math.max(2, Math.ceil(2.4 * scaleX));
  const isRule = new Uint8Array(width * height);

  // Horizontal rules
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let x = 0;
    while (x < width) {
      if (mask[row + x] === 0) {
        x += 1;
        continue;
      }
      const startX = x;
      while (x < width && mask[row + x] === 1) x += 1;
      const runLen = x - startX;
      if (runLen < minHorizLen) continue;

      let thinPixels = 0;
      const sampleStep = runLen > 64 ? 2 : 1;
      let sampled = 0;
      for (let rx = startX; rx < x; rx += sampleStep) {
        sampled += 1;
        let thick = 1;
        for (let dy = 1; dy <= maxHorizThick + 1 && y - dy >= 0 && mask[(y - dy) * width + rx] === 1; dy += 1) {
          thick += 1;
        }
        for (let dy = 1; dy <= maxHorizThick + 1 && y + dy < height && mask[(y + dy) * width + rx] === 1; dy += 1) {
          thick += 1;
        }
        if (thick <= maxHorizThick) thinPixels += 1;
      }
      if (sampled > 0 && thinPixels / sampled >= 0.72) {
        for (let rx = startX; rx < x; rx += 1) {
          // Only strip columns that are locally thin (preserve glyphs touching a horizontal rule!)
          let thick = 1;
          for (let dy = 1; dy <= maxHorizThick + 1 && y - dy >= 0 && mask[(y - dy) * width + rx] === 1; dy += 1) {
            thick += 1;
          }
          for (let dy = 1; dy <= maxHorizThick + 1 && y + dy < height && mask[(y + dy) * width + rx] === 1; dy += 1) {
            thick += 1;
          }
          if (thick <= maxHorizThick) isRule[row + rx] = 1;
        }
      }
    }
  }

  // Vertical rules
  for (let x = 0; x < width; x += 1) {
    let y = 0;
    while (y < height) {
      if (mask[y * width + x] === 0) {
        y += 1;
        continue;
      }
      const startY = y;
      while (y < height && mask[y * width + x] === 1) y += 1;
      const runLen = y - startY;
      if (runLen < minVertLen) continue;

      let thinPixels = 0;
      const sampleStep = runLen > 64 ? 2 : 1;
      let sampled = 0;
      for (let ry = startY; ry < y; ry += sampleStep) {
        sampled += 1;
        const row = ry * width;
        let thick = 1;
        for (let dx = 1; dx <= maxVertThick + 1 && x - dx >= 0 && mask[row + x - dx] === 1; dx += 1) {
          thick += 1;
        }
        for (let dx = 1; dx <= maxVertThick + 1 && x + dx < width && mask[row + x + dx] === 1; dx += 1) {
          thick += 1;
        }
        if (thick <= maxVertThick) thinPixels += 1;
      }
      if (sampled > 0 && thinPixels / sampled >= 0.72) {
        for (let ry = startY; ry < y; ry += 1) {
          const row = ry * width;
          let thick = 1;
          for (let dx = 1; dx <= maxVertThick + 1 && x - dx >= 0 && mask[row + x - dx] === 1; dx += 1) {
            thick += 1;
          }
          for (let dx = 1; dx <= maxVertThick + 1 && x + dx < width && mask[row + x + dx] === 1; dx += 1) {
            thick += 1;
          }
          if (thick <= maxVertThick) isRule[row + x] = 1;
        }
      }
    }
  }

  // Also strip isolated 2x2..4x4 corner junctions left where H and V rules crossed.
  for (let i = 0; i < out.length; i += 1) {
    if (isRule[i] === 1) out[i] = 0;
  }
  return out;
}

/** Fast 8-connected component labeling over a binary mask (iterative Int32Array queue). */
export function findConnectedComponents(
  mask: Uint8Array,
  width: number,
  height: number,
  roiX0 = 0,
  roiY0 = 0,
  roiX1 = width,
  roiY1 = height,
): InkComponent[] {
  const xStart = Math.max(0, roiX0);
  const yStart = Math.max(0, roiY0);
  const xEnd = Math.min(width, roiX1);
  const yEnd = Math.min(height, roiY1);
  const rw = xEnd - xStart;
  const rh = yEnd - yStart;
  if (rw <= 0 || rh <= 0) return [];

  const visited = new Uint8Array(rw * rh);
  const stack = new Int32Array(Math.min(rw * rh, 262_144));
  const components: InkComponent[] = [];

  for (let ly = 0; ly < rh; ly += 1) {
    const gy = yStart + ly;
    const gRow = gy * width;
    const lRow = ly * rw;
    for (let lx = 0; lx < rw; lx += 1) {
      const lIdx = lRow + lx;
      if (visited[lIdx] === 1 || mask[gRow + xStart + lx] === 0) continue;

      let sp = 0;
      stack[sp] = lIdx;
      sp += 1;
      visited[lIdx] = 1;

      let minX = xStart + lx;
      let maxX = minX;
      let minY = gy;
      let maxY = gy;
      let area = 0;

      while (sp > 0) {
        sp -= 1;
        const cur = stack[sp]!;
        const cy = Math.floor(cur / rw);
        const cx = cur - cy * rw;
        const gxCur = xStart + cx;
        const gyCur = yStart + cy;
        area += 1;
        if (gxCur < minX) minX = gxCur;
        if (gxCur > maxX) maxX = gxCur;
        if (gyCur < minY) minY = gyCur;
        if (gyCur > maxY) maxY = gyCur;

        for (let dy = -1; dy <= 1; dy += 1) {
          const ny = cy + dy;
          if (ny < 0 || ny >= rh) continue;
          const nLocalRow = ny * rw;
          const nGlobalRow = (yStart + ny) * width;
          for (let dx = -1; dx <= 1; dx += 1) {
            if (dx === 0 && dy === 0) continue;
            const nx = cx + dx;
            if (nx < 0 || nx >= rw) continue;
            const nLocalIdx = nLocalRow + nx;
            if (visited[nLocalIdx] === 1) continue;
            if (mask[nGlobalRow + xStart + nx] === 0) continue;
            visited[nLocalIdx] = 1;
            if (sp < stack.length) {
              stack[sp] = nLocalIdx;
              sp += 1;
            }
          }
        }
      }

      const cw = maxX - minX + 1;
      const ch = maxY - minY + 1;
      components.push({
        minX,
        minY,
        maxX,
        maxY,
        width: cw,
        height: ch,
        area,
        fillRatio: area / Math.max(1, cw * ch),
      });
    }
  }
  return components;
}

function isGlyphLikeComponent(c: InkComponent, scaleX: number, scaleY: number): boolean {
  const wPt = c.width / scaleX;
  const hPt = c.height / scaleY;
  if (hPt < 2.5 || hPt > 40) return false;
  if (wPt < 0.6 || wPt > 48) return false;
  // Reject solid horizontal bars or shaded rects wider than 4x height.
  if (wPt > 4 * hPt && c.fillRatio > 0.85) return false;
  // Reject tiny 1-2px anti-aliasing speckles or grid-crossing nubs.
  if (c.area < Math.max(3, Math.round(scaleX * scaleY * 1.2))) return false;
  return true;
}

interface GlyphBoxPt {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly fillRatio: number;
}

function clusterGlyphBoxes(boxes: readonly GlyphBoxPt[]): BBox[] {
  if (boxes.length < 3) return [];
  const sorted = [...boxes].sort((a, b) => (Math.abs(a.y - b.y) > 4 ? a.y - b.y : a.x - b.x));
  const visited = new Uint8Array(sorted.length);
  const clusters: BBox[] = [];

  for (let i = 0; i < sorted.length; i += 1) {
    if (visited[i] === 1) continue;
    const queue: number[] = [i];
    visited[i] = 1;
    const members: GlyphBoxPt[] = [];

    while (queue.length > 0) {
      const idx = queue.pop()!;
      const cur = sorted[idx]!;
      members.push(cur);

      for (let j = 0; j < sorted.length; j += 1) {
        if (visited[j] === 1) continue;
        const cand = sorted[j]!;
        const vOverlap = Math.min(cur.y + cur.h, cand.y + cand.h) - Math.max(cur.y, cand.y);
        const minH = Math.min(cur.h, cand.h);
        if (minH <= 0 || vOverlap / minH < 0.45) continue;
        const gap = Math.max(0, Math.max(cand.x - (cur.x + cur.w), cur.x - (cand.x + cand.w)));
        const maxGap = Math.max(Math.max(cur.h, cand.h) * 1.65, 10);
        if (gap <= maxGap) {
          visited[j] = 1;
          queue.push(j);
        }
      }
    }

    if (members.length < 3) continue;
    // Require at least 2 real glyph-shaped members (>= 35% of cluster) so rows of solid checkboxes,
    // dotted leaders, or segmented vertical/horizontal grid-line ticks never trigger false OCR.
    let realGlyphMembers = 0;
    for (const m of members) {
      const isThinVertTick = m.w <= 2.2 && m.h / Math.max(0.5, m.w) >= 4;
      const isThinHorizDash = m.h <= 2.2 && m.w / Math.max(0.5, m.h) >= 4;
      const isSolidBlock = m.fillRatio >= 0.88;
      if (!isThinVertTick && !isThinHorizDash && !isSolidBlock) {
        realGlyphMembers += 1;
      }
    }
    if (realGlyphMembers < 2 || realGlyphMembers / members.length < 0.35) continue;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const m of members) {
      if (m.x < minX) minX = m.x;
      if (m.y < minY) minY = m.y;
      if (m.x + m.w > maxX) maxX = m.x + m.w;
      if (m.y + m.h > maxY) maxY = m.y + m.h;
    }
    clusters.push({ x: minX, y: minY, w: maxX - minX, h: maxY - minY });
  }
  return clusters;
}

/** Merges overlapping or closely adjacent BBoxes (padded by `padPt`) into clean OCR regions. */
export function mergeOcrRegions(
  boxes: readonly BBox[],
  pageWidthPt: number,
  pageHeightPt: number,
  padPt = 6,
  mergeGapPt = 10,
): BBox[] {
  if (boxes.length === 0) return [];
  const padded: BBox[] = boxes.map((b) => {
    const x = Math.max(0, b.x - padPt);
    const y = Math.max(0, b.y - padPt);
    const x2 = Math.min(pageWidthPt, b.x + b.w + padPt);
    const y2 = Math.min(pageHeightPt, b.y + b.h + padPt);
    return { x, y, w: Math.max(1, x2 - x), h: Math.max(1, y2 - y) };
  });

  const merged: BBox[] = [...padded];
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < merged.length; i += 1) {
      const a = merged[i];
      if (a === undefined) continue;
      for (let j = i + 1; j < merged.length; j += 1) {
        const b = merged[j];
        if (b === undefined) continue;
        const intersects =
          a.x - mergeGapPt <= b.x + b.w &&
          a.x + a.w + mergeGapPt >= b.x &&
          a.y - mergeGapPt <= b.y + b.h &&
          a.y + a.h + mergeGapPt >= b.y;
        if (intersects) {
          const x = Math.min(a.x, b.x);
          const y = Math.min(a.y, b.y);
          const x2 = Math.max(a.x + a.w, b.x + b.w);
          const y2 = Math.max(a.y + a.h, b.y + b.h);
          merged[i] = { x, y, w: x2 - x, h: y2 - y };
          merged.splice(j, 1);
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
  }
  return merged;
}

/**
 * Detects 1D vertical-bar barcodes (Code 128, Code 39, UPC) AND 4-state postal barcodes
 * (USPS Intelligent Mail Barcode / IMb, POSTNET) on the raw ink mask BEFORE grid-rule removal
 * (which otherwise strips vertical bars >= 18pt tall and <= 2.4pt thick).
 */
export function detect1DBarcodeRegions(
  rawUnexplainedMask: Uint8Array,
  width: number,
  height: number,
  scaleX: number,
  scaleY: number,
): BBox[] {
  const comps = findConnectedComponents(rawUnexplainedMask, width, height);
  interface BarSeg {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  }
  const stdBars: BarSeg[] = [];
  const postalBars: BarSeg[] = [];
  const horizStdBars: BarSeg[] = [];
  const horizPostalBars: BarSeg[] = [];

  for (const c of comps) {
    const wPt = c.width / scaleX;
    const hPt = c.height / scaleY;
    // Standard 1D vertical bar segment (0.3..14pt wide including 4x wide bars, 12..90pt tall)
    if (wPt >= 0.3 && wPt <= 14.0 && hPt >= 12 && hPt <= 90 && hPt >= wPt * 1.5 && c.fillRatio >= 0.70) {
      stdBars.push({ x: c.minX / scaleX, y: c.minY / scaleY, w: wPt, h: hPt });
    }
    // USPS IMb / POSTNET 4-state vertical bars (0.4..3.0pt wide, 2.8..13.5pt tall: tracker/ascender/descender/full)
    if (wPt >= 0.4 && wPt <= 3.0 && hPt >= 2.8 && hPt <= 13.5 && hPt >= wPt * 1.6 && c.fillRatio >= 0.70) {
      postalBars.push({ x: c.minX / scaleX, y: c.minY / scaleY, w: wPt, h: hPt });
    }
    // 90/270-degree rotated 1D horizontal bar segment (12..90pt wide, 0.3..14pt tall)
    if (hPt >= 0.3 && hPt <= 14.0 && wPt >= 12 && wPt <= 90 && wPt >= hPt * 1.5 && c.fillRatio >= 0.70) {
      horizStdBars.push({ x: c.minX / scaleX, y: c.minY / scaleY, w: wPt, h: hPt });
    }
    // 90/270-degree rotated USPS IMb / POSTNET horizontal bars (2.8..13.5pt wide, 0.4..3.0pt tall)
    if (hPt >= 0.4 && hPt <= 3.0 && wPt >= 2.8 && wPt <= 13.5 && wPt >= hPt * 1.6 && c.fillRatio >= 0.70) {
      horizPostalBars.push({ x: c.minX / scaleX, y: c.minY / scaleY, w: wPt, h: hPt });
    }
  }

  const results: BBox[] = [];

  // Pass 1: Standard uniform-height 1D barcodes (Code 128, Code 39, UPC, EAN)
  if (stdBars.length >= 10) {
    stdBars.sort((a, b) => (Math.abs(a.y - b.y) > 4 ? a.y - b.y : a.x - b.x));
    const visited = new Uint8Array(stdBars.length);

    for (let i = 0; i < stdBars.length; i += 1) {
      if (visited[i] === 1) continue;
      const seed = stdBars[i]!;
      visited[i] = 1;
      const group: BarSeg[] = [seed];
      const queue: number[] = [i];

      while (queue.length > 0) {
        const idx = queue.pop()!;
        const cur = stdBars[idx]!;
        const maxGap = Math.min(14.0, Math.max(8.5, cur.h * 0.28));
        for (let j = 0; j < stdBars.length; j += 1) {
          if (visited[j] === 1) continue;
          const cand = stdBars[j]!;
          if (Math.abs(cand.y - cur.y) > 4.0 || Math.abs(cand.h - cur.h) > Math.max(5, cur.h * 0.30)) continue;
          const hGap = Math.max(0, Math.max(cand.x - (cur.x + cur.w), cur.x - (cand.x + cand.w)));
          if (hGap <= maxGap) {
            visited[j] = 1;
            group.push(cand);
            queue.push(j);
          }
        }
      }

      if (group.length < 10) continue;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let barWidthSum = 0;
      for (const b of group) {
        if (b.x < minX) minX = b.x;
        if (b.y < minY) minY = b.y;
        if (b.x + b.w > maxX) maxX = b.x + b.w;
        if (b.y + b.h > maxY) maxY = b.y + b.h;
        barWidthSum += b.w;
      }
      const totalW = maxX - minX;
      const totalH = maxY - minY;
      const fillFrac = barWidthSum / Math.max(1, totalW);
      const barsPerInch = group.length / Math.max(0.25, totalW / 72);
      if (totalW >= 30 && totalH >= 12 && fillFrac >= 0.18 && fillFrac <= 0.85 && barsPerInch >= 8) {
        results.push({ x: minX, y: minY, w: totalW, h: totalH });
      }
    }
  }

  // Pass 2: USPS Intelligent Mail Barcode (IMb, 65 bars) & POSTNET (32/52/62 bars)
  if (postalBars.length >= 28) {
    postalBars.sort((a, b) => a.x - b.x);
    const visited = new Uint8Array(postalBars.length);

    for (let i = 0; i < postalBars.length; i += 1) {
      if (visited[i] === 1) continue;
      visited[i] = 1;
      const group: BarSeg[] = [postalBars[i]!];
      const queue: number[] = [i];

      while (queue.length > 0) {
        const idx = queue.pop()!;
        const cur = postalBars[idx]!;
        for (let j = 0; j < postalBars.length; j += 1) {
          if (visited[j] === 1) continue;
          const cand = postalBars[j]!;
          const vOverlap = Math.min(cur.y + cur.h, cand.y + cand.h) - Math.max(cur.y, cand.y);
          if (vOverlap < 2.0) continue;
          const hGap = Math.max(0, Math.max(cand.x - (cur.x + cur.w), cur.x - (cand.x + cand.w)));
          if (hGap <= 4.8) {
            visited[j] = 1;
            group.push(cand);
            queue.push(j);
          }
        }
      }

      if (group.length < 28) continue;
      group.sort((a, b) => a.x - b.x);
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const b of group) {
        if (b.x < minX) minX = b.x;
        if (b.y < minY) minY = b.y;
        if (b.x + b.w > maxX) maxX = b.x + b.w;
        if (b.y + b.h > maxY) maxY = b.y + b.h;
      }
      const totalW = maxX - minX;
      const totalH = maxY - minY;
      const barsPerInch = group.length / Math.max(0.25, totalW / 72);
      if (totalW < 65 || totalH < 6.5 || totalH > 16.5 || barsPerInch < 14 || barsPerInch > 34) continue;

      // Verify uniform center-to-center bar pitch (rejects arbitrary text or dotted rules)
      const pitches: number[] = [];
      for (let k = 1; k < group.length; k += 1) {
        const cPrev = group[k - 1]!.x + group[k - 1]!.w * 0.5;
        const cCur = group[k]!.x + group[k]!.w * 0.5;
        const p = cCur - cPrev;
        if (p > 0.5) pitches.push(p);
      }
      if (pitches.length < 24) continue;
      const meanPitch = pitches.reduce((acc, v) => acc + v, 0) / pitches.length;
      const variance = pitches.reduce((acc, v) => acc + (v - meanPitch) * (v - meanPitch), 0) / pitches.length;
      const cv = Math.sqrt(variance) / Math.max(0.1, meanPitch);
      if (cv <= 0.35 && meanPitch >= 2.0 && meanPitch <= 5.2) {
        results.push({ x: minX, y: minY, w: totalW, h: totalH });
      }
    }
  }

  // Pass 3: 90/270-degree rotated 1D horizontal-bar barcodes
  if (horizStdBars.length >= 10) {
    horizStdBars.sort((a, b) => (Math.abs(a.x - b.x) > 4 ? a.x - b.x : a.y - b.y));
    const visited = new Uint8Array(horizStdBars.length);

    for (let i = 0; i < horizStdBars.length; i += 1) {
      if (visited[i] === 1) continue;
      visited[i] = 1;
      const group: BarSeg[] = [horizStdBars[i]!];
      const queue: number[] = [i];

      while (queue.length > 0) {
        const idx = queue.pop()!;
        const cur = horizStdBars[idx]!;
        const maxGap = Math.min(14.0, Math.max(8.5, cur.w * 0.28));
        for (let j = 0; j < horizStdBars.length; j += 1) {
          if (visited[j] === 1) continue;
          const cand = horizStdBars[j]!;
          if (Math.abs(cand.x - cur.x) > 4.0 || Math.abs(cand.w - cur.w) > Math.max(5, cur.w * 0.30)) continue;
          const vGap = Math.max(0, Math.max(cand.y - (cur.y + cur.h), cur.y - (cand.y + cand.h)));
          if (vGap <= maxGap) {
            visited[j] = 1;
            group.push(cand);
            queue.push(j);
          }
        }
      }

      if (group.length < 10) continue;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let barHeightSum = 0;
      for (const b of group) {
        if (b.x < minX) minX = b.x;
        if (b.y < minY) minY = b.y;
        if (b.x + b.w > maxX) maxX = b.x + b.w;
        if (b.y + b.h > maxY) maxY = b.y + b.h;
        barHeightSum += b.h;
      }
      const totalW = maxX - minX;
      const totalH = maxY - minY;
      const fillFrac = barHeightSum / Math.max(1, totalH);
      const barsPerInch = group.length / Math.max(0.25, totalH / 72);
      if (totalH >= 30 && totalW >= 12 && fillFrac >= 0.18 && fillFrac <= 0.85 && barsPerInch >= 8) {
        results.push({ x: minX, y: minY, w: totalW, h: totalH });
      }
    }
  }

  // Pass 4: 90/270-degree rotated USPS IMb / POSTNET horizontal bars
  if (horizPostalBars.length >= 28) {
    horizPostalBars.sort((a, b) => a.y - b.y);
    const visited = new Uint8Array(horizPostalBars.length);

    for (let i = 0; i < horizPostalBars.length; i += 1) {
      if (visited[i] === 1) continue;
      visited[i] = 1;
      const group: BarSeg[] = [horizPostalBars[i]!];
      const queue: number[] = [i];

      while (queue.length > 0) {
        const idx = queue.pop()!;
        const cur = horizPostalBars[idx]!;
        for (let j = 0; j < horizPostalBars.length; j += 1) {
          if (visited[j] === 1) continue;
          const cand = horizPostalBars[j]!;
          const hOverlap = Math.min(cur.x + cur.w, cand.x + cand.w) - Math.max(cur.x, cand.x);
          if (hOverlap < 2.0) continue;
          const vGap = Math.max(0, Math.max(cand.y - (cur.y + cur.h), cur.y - (cand.y + cand.h)));
          if (vGap <= 4.8) {
            visited[j] = 1;
            group.push(cand);
            queue.push(j);
          }
        }
      }

      if (group.length < 28) continue;
      group.sort((a, b) => a.y - b.y);
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const b of group) {
        if (b.x < minX) minX = b.x;
        if (b.y < minY) minY = b.y;
        if (b.x + b.w > maxX) maxX = b.x + b.w;
        if (b.y + b.h > maxY) maxY = b.y + b.h;
      }
      const totalW = maxX - minX;
      const totalH = maxY - minY;
      const barsPerInch = group.length / Math.max(0.25, totalH / 72);
      if (totalH < 65 || totalW < 6.5 || totalW > 16.5 || barsPerInch < 14 || barsPerInch > 34) continue;

      const pitches: number[] = [];
      for (let k = 1; k < group.length; k += 1) {
        const cPrev = group[k - 1]!.y + group[k - 1]!.h * 0.5;
        const cCur = group[k]!.y + group[k]!.h * 0.5;
        const p = cCur - cPrev;
        if (p > 0.5) pitches.push(p);
      }
      if (pitches.length < 24) continue;
      const meanPitch = pitches.reduce((acc, v) => acc + v, 0) / pitches.length;
      const variance = pitches.reduce((acc, v) => acc + (v - meanPitch) * (v - meanPitch), 0) / pitches.length;
      const cv = Math.sqrt(variance) / Math.max(0.1, meanPitch);
      if (cv <= 0.35 && meanPitch >= 2.0 && meanPitch <= 5.2) {
        results.push({ x: minX, y: minY, w: totalW, h: totalH });
      }
    }
  }

  return results;
}

/**
 * Classifies unexplained residual regions with dense 2D module structure (QR / PDF417 / DataMatrix)
 * while rejecting numeric tables, scanned text lines, and solid shaded boxes.
 */
export function detectBarcodeRegions(
  unexplainedMask: Uint8Array,
  width: number,
  height: number,
  scaleX: number,
  scaleY: number,
  rawUnexplainedMask?: Uint8Array,
): BBox[] {
  // Coarse cell (~4.5pt) groups modules cleanly across compact 24pt QR AND large 90pt Version-1 QR codes
  // (where 2-module white gaps can span ~8pt) without bridging unrelated lines.
  const cellPx = Math.max(4, Math.round(4.5 * Math.min(scaleX, scaleY)));
  const gw = Math.ceil(width / cellPx);
  const gh = Math.ceil(height / cellPx);
  const grid = new Uint8Array(gw * gh);

  for (let gy = 0; gy < gh; gy += 1) {
    const py0 = gy * cellPx;
    const py1 = Math.min(height, py0 + cellPx);
    for (let gx = 0; gx < gw; gx += 1) {
      const px0 = gx * cellPx;
      const px1 = Math.min(width, px0 + cellPx);
      let ink = 0;
      for (let py = py0; py < py1; py += 1) {
        const row = py * width;
        for (let px = px0; px < px1; px += 1) {
          if (unexplainedMask[row + px] === 1) {
            ink += 1;
            break;
          }
        }
        if (ink > 0) break;
      }
      if (ink > 0) grid[gy * gw + gx] = 1;
    }
  }

  const coarseComps = findConnectedComponents(grid, gw, gh);
  const barcodes: BBox[] = [];

  for (const c of coarseComps) {
    const x0 = c.minX * cellPx;
    const y0 = c.minY * cellPx;
    const x1 = Math.min(width, (c.maxX + 1) * cellPx);
    const y1 = Math.min(height, (c.maxY + 1) * cellPx);
    const bw = x1 - x0;
    const bh = y1 - y0;
    const wPt = bw / scaleX;
    const hPt = bh / scaleY;
    // Allow compact QR (>= 24x24pt), wide PDF417 (>= 40x12pt), or vertical PDF417 (>= 12x40pt)
    if (!((wPt >= 24 && hPt >= 24) || (wPt >= 40 && hPt >= 12) || (hPt >= 40 && wPt >= 12))) continue;
    // Cap huge full-page scans from being misclassified as one giant barcode
    if (wPt > 420 && hPt > 420) continue;

    // Tighten to exact ink bounds inside candidate block
    let tMinX = x1;
    let tMinY = y1;
    let tMaxX = x0;
    let tMaxY = y0;
    let inkTotal = 0;
    for (let py = y0; py < y1; py += 1) {
      const row = py * width;
      for (let px = x0; px < x1; px += 1) {
        if (unexplainedMask[row + px] === 1) {
          inkTotal += 1;
          if (px < tMinX) tMinX = px;
          if (px > tMaxX) tMaxX = px;
          if (py < tMinY) tMinY = py;
          if (py > tMaxY) tMaxY = py;
        }
      }
    }
    const tw = tMaxX - tMinX + 1;
    const th = tMaxY - tMinY + 1;
    const twPt = tw / scaleX;
    const thPt = th / scaleY;
    if (!((twPt >= 24 && thPt >= 24) || (twPt >= 40 && thPt >= 12) || (thPt >= 40 && twPt >= 12))) continue;

    const fillRatio = inkTotal / Math.max(1, tw * th);
    if (fillRatio < 0.25 || fillRatio > 0.78) continue;

    const minRowTrans = twPt < 18 ? 2 : twPt < thPt ? Math.max(3, Math.min(5, Math.floor(twPt / 14))) : Math.max(4, Math.min(6, Math.floor(twPt / 14)));
    const minColTrans = thPt < 18 ? 2 : thPt < twPt ? Math.max(3, Math.min(5, Math.floor(thPt / 14))) : Math.max(4, Math.min(6, Math.floor(thPt / 14)));
    let totalHTrans = 0;
    let rowsWithHighHTrans = 0;
    let rowsWith2HTrans = 0;
    let emptyRows = 0;
    for (let py = tMinY; py <= tMaxY; py += 1) {
      const row = py * width;
      let prev = unexplainedMask[row + tMinX] ?? 0;
      let trans = 0;
      let rowInk = prev;
      for (let px = tMinX + 1; px <= tMaxX; px += 1) {
        const v = unexplainedMask[row + px] ?? 0;
        if (v !== prev) trans += 1;
        rowInk += v;
        prev = v;
      }
      if (rowInk === 0) emptyRows += 1;
      totalHTrans += trans;
      if (trans >= minRowTrans) rowsWithHighHTrans += 1;
      if (trans >= 2) rowsWith2HTrans += 1;
    }

    let totalVTrans = 0;
    let colsWithHighVTrans = 0;
    let colsWith2VTrans = 0;
    let emptyCols = 0;
    for (let px = tMinX; px <= tMaxX; px += 1) {
      let prev = unexplainedMask[tMinY * width + px] ?? 0;
      let trans = 0;
      let colInk = prev;
      for (let py = tMinY + 1; py <= tMaxY; py += 1) {
        const v = unexplainedMask[py * width + px] ?? 0;
        if (v !== prev) trans += 1;
        colInk += v;
        prev = v;
      }
      if (colInk === 0) emptyCols += 1;
      totalVTrans += trans;
      if (trans >= minColTrans) colsWithHighVTrans += 1;
      if (trans >= 2) colsWith2VTrans += 1;
    }

    const aspect = twPt / Math.max(1, thPt);
    const emptyRowFrac = emptyRows / Math.max(1, th);
    const emptyColFrac = emptyCols / Math.max(1, tw);
    const meanHTransPerIn = (totalHTrans / Math.max(1, th)) / (twPt / 72);
    const meanVTransPerIn = (totalVTrans / Math.max(1, tw)) / (thPt / 72);
    const highHRowFrac = rowsWithHighHTrans / Math.max(1, th);
    const highVColFrac = colsWithHighVTrans / Math.max(1, tw);
    const highH2RowFrac = rowsWith2HTrans / Math.max(1, th);
    const highV2ColFrac = colsWith2VTrans / Math.max(1, tw);

    // Check for PDF417 solid full-height start/stop bars (>= 85% ink across symbol height near left/right edge
    // in rawUnexplainedMask ?? unexplainedMask) to separate genuine 3-6 row PDF417 strips from prose/headlines.
    const barCheckMask = rawUnexplainedMask ?? unexplainedMask;
    const hasVerticalStartStopBars = (() => {
      if (!(aspect > 1.35 && twPt >= 40 && thPt >= 12)) return false;
      const edgePx = Math.max(4, Math.round(tw * 0.25));
      const padOutPx = Math.ceil(12 * scaleX);
      let solidCols = 0;
      const scanRange = (sx0: number, sx1: number) => {
        for (let px = sx0; px <= sx1; px += 1) {
          let ink = 0;
          for (let py = tMinY; py <= tMaxY; py += 1) {
            if (barCheckMask[py * width + px] === 1) ink += 1;
          }
          if (ink / Math.max(1, th) >= 0.85) {
            solidCols += 1;
            if (solidCols >= 2) return;
          }
        }
      };
      scanRange(Math.max(0, tMinX - padOutPx), Math.min(tMaxX, tMinX + edgePx));
      if (solidCols < 2) scanRange(Math.max(tMinX, tMaxX - edgePx), Math.min(width - 1, tMaxX + padOutPx));
      return solidCols >= 2;
    })();
    const hasHorizontalStartStopBars = (() => {
      if (!(aspect < 0.74 && thPt >= 40 && twPt >= 12)) return false;
      const edgePx = Math.max(4, Math.round(th * 0.25));
      const padOutPx = Math.ceil(12 * scaleY);
      let solidRows = 0;
      const scanRange = (sy0: number, sy1: number) => {
        for (let py = sy0; py <= sy1; py += 1) {
          const row = py * width;
          let ink = 0;
          for (let px = tMinX; px <= tMaxX; px += 1) {
            if (barCheckMask[row + px] === 1) ink += 1;
          }
          if (ink / Math.max(1, tw) >= 0.85) {
            solidRows += 1;
            if (solidRows >= 2) return;
          }
        }
      };
      scanRange(Math.max(0, tMinY - padOutPx), Math.min(tMaxY, tMinY + edgePx));
      if (solidRows < 2) scanRange(Math.max(tMinY, tMaxY - edgePx), Math.min(height - 1, tMaxY + padOutPx));
      return solidRows >= 2;
    })();

    // Square 2D matrix (QR / DataMatrix / Aztec): works from 24pt compact up to 90pt+ Version-1 QR
    const isQrOrMatrix =
      aspect >= 0.65 &&
      aspect <= 1.55 &&
      emptyRowFrac <= 0.12 &&
      emptyColFrac <= 0.12 &&
      fillRatio >= 0.26 &&
      fillRatio <= 0.76 &&
      meanHTransPerIn >= 6 &&
      meanVTransPerIn >= 6 &&
      highHRowFrac >= 0.65 &&
      highVColFrac >= 0.60;

    // Stacked 2D barcode (PDF417 & wide 2D module grids):
    //  - Standard tall PDF417 (>= 16pt): >= 16 H-trans/in, >= 3.5 V-trans/in, highVColFrac >= 0.30.
    //  - Short/compact 3-6 row PDF417 strip (12-28pt, X = 0.6-1.5pt): >= 20 H-trans/in, fill >= 0.42,
    //    emptyRowFrac <= 0.06, highHRowFrac >= 0.90, >= 1.8 V-trans/in, highV2ColFrac >= 0.12, AND solid
    //    full-height PDF417 start/stop bar columns (eliminating text/headline/table false positives).
    const isPdf417StandardH =
      aspect > 1.35 &&
      twPt >= 40 &&
      thPt >= 16 &&
      fillRatio >= 0.30 &&
      fillRatio <= 0.78 &&
      emptyRowFrac <= 0.12 &&
      emptyColFrac <= 0.28 &&
      meanHTransPerIn >= 16 &&
      meanVTransPerIn >= 3.5 &&
      highHRowFrac >= 0.65 &&
      highVColFrac >= 0.30;
    const isPdf417ShortH =
      aspect > 1.35 &&
      twPt >= 40 &&
      thPt >= 12 &&
      fillRatio >= 0.42 &&
      fillRatio <= 0.78 &&
      emptyRowFrac <= 0.06 &&
      emptyColFrac <= 0.28 &&
      meanHTransPerIn >= 20 &&
      meanVTransPerIn >= 1.8 &&
      highHRowFrac >= 0.90 &&
      highV2ColFrac >= 0.08 &&
      hasVerticalStartStopBars;
    const isPdf417Stacked = isPdf417StandardH || isPdf417ShortH;

    // 90-degree rotated (vertical) PDF417 symbol: exact transpose of isPdf417Stacked.
    const isPdf417StandardV =
      aspect < 0.74 &&
      thPt >= 40 &&
      twPt >= 16 &&
      fillRatio >= 0.30 &&
      fillRatio <= 0.78 &&
      emptyColFrac <= 0.12 &&
      emptyRowFrac <= 0.28 &&
      meanVTransPerIn >= 16 &&
      meanHTransPerIn >= 3.5 &&
      highVColFrac >= 0.65 &&
      highHRowFrac >= 0.30;
    const isPdf417ShortV =
      aspect < 0.74 &&
      thPt >= 40 &&
      twPt >= 12 &&
      fillRatio >= 0.42 &&
      fillRatio <= 0.78 &&
      emptyColFrac <= 0.06 &&
      emptyRowFrac <= 0.28 &&
      meanVTransPerIn >= 20 &&
      meanHTransPerIn >= 1.8 &&
      highVColFrac >= 0.90 &&
      highH2RowFrac >= 0.08 &&
      hasHorizontalStartStopBars;
    const isPdf417Vertical = isPdf417StandardV || isPdf417ShortV;

    if (isQrOrMatrix || isPdf417Stacked || isPdf417Vertical) {
      let bx = tMinX / scaleX;
      let by = tMinY / scaleY;
      let bxEnd = (tMaxX + 1) / scaleX;
      let byEnd = (tMaxY + 1) / scaleY;
      const bwPt = tw / scaleX;
      const bhPt = th / scaleY;
      // For PDF417, absorb adjacent start/stop vertical bars BOTH from detached coarse components AND from
      // rawUnexplainedMask (which retains the 1-module stop bars that removeGridRules strips!).
      if (isPdf417Stacked) {
        for (const other of coarseComps) {
          if (other === c) continue;
          const ox0 = (other.minX * cellPx) / scaleX;
          const oy0 = (other.minY * cellPx) / scaleY;
          const ox1 = Math.min(width, (other.maxX + 1) * cellPx) / scaleX;
          const oy1 = Math.min(height, (other.maxY + 1) * cellPx) / scaleY;
          const ow = ox1 - ox0;
          const oh = oy1 - oy0;
          if (ow > 24 || Math.abs(oy0 - by) > 8 || Math.abs(oh - bhPt) > Math.max(8, bhPt * 0.25)) continue;
          if (ox1 <= bx + 4 && bx - ox1 <= 18) bx = Math.min(bx, ox0);
          if (ox0 >= bxEnd - 4 && ox0 - bxEnd <= 18) bxEnd = Math.max(bxEnd, ox1);
        }
        if (rawUnexplainedMask !== undefined) {
          const maxScanPx = Math.ceil(28 * scaleX);
          const maxGapPx = Math.ceil(Math.max(5.5, bhPt * 0.22) * scaleX);
          const padY = Math.max(4, Math.round(4 * scaleY));
          const isStartStopCol = (px: number): boolean => {
            let inInk = 0;
            for (let py = tMinY; py <= tMaxY; py += 1) {
              if (rawUnexplainedMask[py * width + px] === 1) inInk += 1;
            }
            if (inInk / Math.max(1, th) < 0.72) return false;
            // Ensure this vertical bar terminates at the barcode height (not a taller table grid border)
            const aboveStart = Math.max(0, tMinY - padY);
            const aboveEnd = Math.max(0, tMinY - 2);
            let aboveInk = 0;
            for (let py = aboveStart; py < aboveEnd; py += 1) {
              if (rawUnexplainedMask[py * width + px] === 1) aboveInk += 1;
            }
            if (aboveEnd > aboveStart && aboveInk / (aboveEnd - aboveStart) >= 0.50) return false;
            const belowStart = Math.min(height, tMaxY + 2);
            const belowEnd = Math.min(height, tMaxY + padY);
            let belowInk = 0;
            for (let py = belowStart; py < belowEnd; py += 1) {
              if (rawUnexplainedMask[py * width + px] === 1) belowInk += 1;
            }
            if (belowEnd > belowStart && belowInk / (belowEnd - belowStart) >= 0.50) return false;
            return true;
          };
          const startLeft = Math.max(0, Math.floor(bx * scaleX) - 1);
          let gap = 0;
          for (let px = startLeft; px >= Math.max(0, startLeft - maxScanPx); px -= 1) {
            if (isStartStopCol(px)) {
              bx = Math.min(bx, px / scaleX);
              gap = 0;
            } else {
              gap += 1;
              if (gap > maxGapPx) break;
            }
          }
          const startRight = Math.min(width - 1, Math.ceil(bxEnd * scaleX));
          gap = 0;
          for (let px = startRight; px <= Math.min(width - 1, startRight + maxScanPx); px += 1) {
            if (isStartStopCol(px)) {
              bxEnd = Math.max(bxEnd, (px + 1) / scaleX);
              gap = 0;
            } else {
              gap += 1;
              if (gap > maxGapPx) break;
            }
          }
        }
      } else if (isPdf417Vertical && rawUnexplainedMask !== undefined) {
        const maxScanPx = Math.ceil(28 * scaleY);
        const maxGapPx = Math.ceil(Math.max(5.5, bwPt * 0.22) * scaleY);
        const padX = Math.max(4, Math.round(4 * scaleX));
        const isStartStopRow = (py: number): boolean => {
          let inInk = 0;
          const row = py * width;
          for (let px = tMinX; px <= tMaxX; px += 1) {
            if (rawUnexplainedMask[row + px] === 1) inInk += 1;
          }
          if (inInk / Math.max(1, tw) < 0.72) return false;
          const leftStart = Math.max(0, tMinX - padX);
          const leftEnd = Math.max(0, tMinX - 2);
          let leftInk = 0;
          for (let px = leftStart; px < leftEnd; px += 1) {
            if (rawUnexplainedMask[row + px] === 1) leftInk += 1;
          }
          if (leftEnd > leftStart && leftInk / (leftEnd - leftStart) >= 0.50) return false;
          const rightStart = Math.min(width, tMaxX + 2);
          const rightEnd = Math.min(width, tMaxX + padX);
          let rightInk = 0;
          for (let px = rightStart; px < rightEnd; px += 1) {
            if (rawUnexplainedMask[row + px] === 1) rightInk += 1;
          }
          if (rightEnd > rightStart && rightInk / (rightEnd - rightStart) >= 0.50) return false;
          return true;
        };
        const startTop = Math.max(0, Math.floor(by * scaleY) - 1);
        let gap = 0;
        for (let py = startTop; py >= Math.max(0, startTop - maxScanPx); py -= 1) {
          if (isStartStopRow(py)) {
            by = Math.min(by, py / scaleY);
            gap = 0;
          } else {
            gap += 1;
            if (gap > maxGapPx) break;
          }
        }
        const startBot = Math.min(height - 1, Math.ceil(byEnd * scaleY));
        gap = 0;
        for (let py = startBot; py <= Math.min(height - 1, startBot + maxScanPx); py += 1) {
          if (isStartStopRow(py)) {
            byEnd = Math.max(byEnd, (py + 1) / scaleY);
            gap = 0;
          } else {
            gap += 1;
            if (gap > maxGapPx) break;
          }
        }
      }
      barcodes.push({
        x: bx,
        y: by,
        w: bxEnd - bx,
        h: byEnd - by,
      });
    }
  }

  return barcodes;
}

/**
 * Pixel-first unexplained-ink detector:
 *  1. Build ink mask (luma <= 200) and strip H/V grid rules (>= 18pt long, <= 2pt thick)
 *  2. Subtract explained boxes (trusted text-layer tokens dilated by 2 pt)
 *  3. Find glyph-like connected components & cluster by baseline (>= 3 glyphs, non-solid)
 *  4. Repeat on inverted mask inside large dark solid components (reverse-video text)
 *  5. Classify dense 2D module grids as barcodes and large cursive blobs as handwriting regions
 */
export function findUnexplainedGlyphClusters(
  luma: LumaImage,
  pageWidthPt: number,
  pageHeightPt: number,
  explainedBoxesPt: readonly BBox[],
  scaleX: number,
  scaleY = scaleX,
): InkAnalysisResult {
  const rawMask = buildInkMask(luma, INK_LUMA_THRESHOLD);
  const dilateX = Math.max(2, Math.ceil(2 * scaleX));
  const dilateY = Math.max(2, Math.ceil(2 * scaleY));

  // Detect 1D vertical-bar barcodes BEFORE removeGridRules strips parallel vertical lines.
  const rawUnexplainedMask = new Uint8Array(rawMask);
  for (const box of explainedBoxesPt) {
    const x0 = Math.max(0, Math.floor(box.x * scaleX) - dilateX);
    const y0 = Math.max(0, Math.floor(box.y * scaleY) - dilateY);
    const x1 = Math.min(luma.width, Math.ceil((box.x + box.w) * scaleX) + dilateX);
    const y1 = Math.min(luma.height, Math.ceil((box.y + box.h) * scaleY) + dilateY);
    for (let y = y0; y < y1; y += 1) {
      const row = y * luma.width;
      rawUnexplainedMask.fill(0, row + x0, row + x1);
    }
  }
  const barcode1DBoxes = detect1DBarcodeRegions(rawUnexplainedMask, luma.width, luma.height, scaleX, scaleY);

  const ruleFreeMask = removeGridRules(rawMask, luma.width, luma.height, scaleX, scaleY);

  // Subtract explained text boxes dilated by 2 pt.
  const unexplainedMask = new Uint8Array(ruleFreeMask);
  for (const box of explainedBoxesPt) {
    const x0 = Math.max(0, Math.floor(box.x * scaleX) - dilateX);
    const y0 = Math.max(0, Math.floor(box.y * scaleY) - dilateY);
    const x1 = Math.min(luma.width, Math.ceil((box.x + box.w) * scaleX) + dilateX);
    const y1 = Math.min(luma.height, Math.ceil((box.y + box.h) * scaleY) + dilateY);
    for (let y = y0; y < y1; y += 1) {
      const row = y * luma.width;
      unexplainedMask.fill(0, row + x0, row + x1);
    }
  }
  // Exclude 1D barcode pixels from 2D barcode & glyph searches
  for (const bb of barcode1DBoxes) {
    const x0 = Math.max(0, Math.floor(bb.x * scaleX) - 1);
    const y0 = Math.max(0, Math.floor(bb.y * scaleY) - 1);
    const x1 = Math.min(luma.width, Math.ceil((bb.x + bb.w) * scaleX) + 1);
    const y1 = Math.min(luma.height, Math.ceil((bb.y + bb.h) * scaleY) + 1);
    for (let y = y0; y < y1; y += 1) {
      unexplainedMask.fill(0, y * luma.width + x0, y * luma.width + x1);
    }
  }

  // Detect 2D barcodes on unexplained mask first, passing rawUnexplainedMask so PDF417 start/stop bars
  // stripped by removeGridRules are absorbed cleanly, then exclude barcode pixels from glyph clustering.
  const barcode2DBoxes = detectBarcodeRegions(
    unexplainedMask,
    luma.width,
    luma.height,
    scaleX,
    scaleY,
    rawUnexplainedMask,
  );
  const barcodeBoxes = [...barcode1DBoxes, ...barcode2DBoxes];
  const glyphSearchMask = new Uint8Array(unexplainedMask);
  for (const bb of barcode2DBoxes) {
    const x0 = Math.max(0, Math.floor(bb.x * scaleX) - 1);
    const y0 = Math.max(0, Math.floor(bb.y * scaleY) - 1);
    const x1 = Math.min(luma.width, Math.ceil((bb.x + bb.w) * scaleX) + 1);
    const y1 = Math.min(luma.height, Math.ceil((bb.y + bb.h) * scaleY) + 1);
    for (let y = y0; y < y1; y += 1) {
      glyphSearchMask.fill(0, y * luma.width + x0, y * luma.width + x1);
    }
  }

  const comps = findConnectedComponents(glyphSearchMask, luma.width, luma.height);
  const glyphBoxes: GlyphBoxPt[] = [];
  const handwritingRegions: BBox[] = [];

  for (const c of comps) {
    const wPt = c.width / scaleX;
    const hPt = c.height / scaleY;
    if (isGlyphLikeComponent(c, scaleX, scaleY)) {
      glyphBoxes.push({
        x: c.minX / scaleX,
        y: c.minY / scaleY,
        w: wPt,
        h: hPt,
        fillRatio: c.fillRatio,
      });
    } else if (wPt >= 24 && hPt >= 8 && c.fillRatio >= 0.55) {
      // Step 6: Check inverted mask inside large solid components for reverse-video white text.
      const invW = c.width;
      const invH = c.height;
      const invMask = new Uint8Array(invW * invH);
      for (let ly = 0; ly < invH; ly += 1) {
        const gRow = (c.minY + ly) * luma.width;
        const lRow = ly * invW;
        for (let lx = 0; lx < invW; lx += 1) {
          // Bright pixel inside dark solid component
          if ((luma.data[gRow + c.minX + lx] ?? 0) > INK_LUMA_THRESHOLD) {
            invMask[lRow + lx] = 1;
          }
        }
      }
      // Subtract explained text boxes from inverted mask too
      for (const box of explainedBoxesPt) {
        const bx0 = Math.max(0, Math.floor(box.x * scaleX) - dilateX - c.minX);
        const by0 = Math.max(0, Math.floor(box.y * scaleY) - dilateY - c.minY);
        const bx1 = Math.min(invW, Math.ceil((box.x + box.w) * scaleX) + dilateX - c.minX);
        const by1 = Math.min(invH, Math.ceil((box.y + box.h) * scaleY) + dilateY - c.minY);
        if (bx1 <= bx0 || by1 <= by0) continue;
        for (let ly = by0; ly < by1; ly += 1) {
          invMask.fill(0, ly * invW + bx0, ly * invW + bx1);
        }
      }
      const invComps = findConnectedComponents(invMask, invW, invH);
      for (const ic of invComps) {
        // Ignore border background components touching outer edge of solid box
        if (ic.minX === 0 || ic.minY === 0 || ic.maxX === invW - 1 || ic.maxY === invH - 1) continue;
        if (isGlyphLikeComponent(ic, scaleX, scaleY)) {
          glyphBoxes.push({
            x: (c.minX + ic.minX) / scaleX,
            y: (c.minY + ic.minY) / scaleY,
            w: ic.width / scaleX,
            h: ic.height / scaleY,
            fillRatio: ic.fillRatio,
          });
        }
      }
    } else if (
      wPt >= 48 &&
      wPt <= 260 &&
      hPt >= 12 &&
      hPt <= 65 &&
      wPt >= hPt * 1.6 &&
      c.fillRatio >= 0.04 &&
      c.fillRatio <= 0.28
    ) {
      // Wide horizontal cursive signature stroke blob
      handwritingRegions.push({
        x: c.minX / scaleX,
        y: c.minY / scaleY,
        w: wPt,
        h: hPt,
      });
    }
  }

  const unexplainedClusters = clusterGlyphBoxes(glyphBoxes);
  const ocrRegions = mergeOcrRegions(unexplainedClusters, pageWidthPt, pageHeightPt, 8, 12);

  // Estimate explained text clusters (fast approximate count from explained boxes grouped by line)
  const explainedByText = explainedBoxesPt.length > 0 ? Math.max(1, Math.ceil(explainedBoxesPt.length / 4)) : 0;
  const glyphClusters = explainedByText + unexplainedClusters.length;

  return {
    glyphClusters,
    explainedByText,
    unexplainedClusters: unexplainedClusters.map(asRasterBBox),
    ocrRegions: ocrRegions.map(asRasterBBox),
    barcodeBoxes: barcodeBoxes.map(asRasterBBox),
    handwritingRegions: handwritingRegions.map(asRasterBBox),
  };
}

/** Fast deterministic FNV-1a 64-bit (2x32) pixel hash for region OCR caching. */
export function hashLumaRegion(luma: LumaImage, px: number, py: number, pw: number, ph: number): string {
  const x0 = Math.max(0, Math.min(luma.width - 1, Math.floor(px)));
  const y0 = Math.max(0, Math.min(luma.height - 1, Math.floor(py)));
  const x1 = Math.max(x0 + 1, Math.min(luma.width, Math.ceil(px + pw)));
  const y1 = Math.max(y0 + 1, Math.min(luma.height, Math.ceil(py + ph)));
  const rw = x1 - x0;
  const rh = y1 - y0;

  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const stepX = rw > 256 ? 2 : 1;
  const stepY = rh > 256 ? 2 : 1;
  const { data, width } = luma;

  for (let y = y0; y < y1; y += stepY) {
    const row = y * width;
    for (let x = x0; x < x1; x += stepX) {
      // Quantize to binary ink bucket so slight anti-alias jitter still hashes stably
      const bit = (data[row + x] ?? 255) <= INK_LUMA_THRESHOLD ? 1 : 0;
      h1 ^= bit;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= bit + ((x - x0) & 7);
      h2 = Math.imul(h2, 0x85ebca6b);
    }
  }
  return `${rw}x${rh}:${(h1 >>> 0).toString(16)}_${(h2 >>> 0).toString(16)}`;
}

/**
 * Extends bar edges outward within the line band until reaching a blank column gap >= 0.25 em,
 * bounded by neighbor tokens so sub-span proportional drift never clips a leading or trailing glyph.
 */
export function snapBarToInkGaps(
  ruleFreeMask: Uint8Array,
  width: number,
  height: number,
  barPt: BBox,
  fontSizePt: number,
  scaleX: number,
  scaleY: number,
  boundsPt: { readonly minX: number; readonly maxX: number; readonly minY: number; readonly maxY: number },
): BBox {
  const gapMinPx = Math.max(2, Math.round(Math.max(fontSizePt, 6) * 0.25 * scaleX));
  const maxExtendPx = Math.max(8, Math.round(Math.max(fontSizePt, 8) * 2.5 * scaleX));
  const y0 = Math.max(0, Math.floor(barPt.y * scaleY));
  const y1 = Math.min(height, Math.ceil((barPt.y + barPt.h) * scaleY));
  if (y1 <= y0) return barPt;

  const colHasInk = (cx: number): boolean => {
    if (cx < 0 || cx >= width) return false;
    for (let y = y0; y < y1; y += 1) {
      if (ruleFreeMask[y * width + cx] === 1) return true;
    }
    return false;
  };

  let leftPx = Math.max(0, Math.floor(barPt.x * scaleX));
  let rightPx = Math.min(width, Math.ceil((barPt.x + barPt.w) * scaleX));
  const minLeftPx = Math.max(0, Math.ceil(boundsPt.minX * scaleX));
  const maxRightPx = Math.min(width, Math.floor(boundsPt.maxX * scaleX));

  // Scan left only if there is ink right at or just outside the left edge
  if (leftPx > minLeftPx && (colHasInk(leftPx) || colHasInk(leftPx - 1))) {
    let blankRun = 0;
    let cur = leftPx - 1;
    let furthestInk = leftPx;
    const limit = Math.max(minLeftPx, leftPx - maxExtendPx);
    while (cur >= limit) {
      if (colHasInk(cur)) {
        furthestInk = cur;
        blankRun = 0;
      } else {
        blankRun += 1;
        if (blankRun >= gapMinPx) break;
      }
      cur -= 1;
    }
    if (furthestInk < leftPx) {
      leftPx = Math.max(minLeftPx, furthestInk - Math.max(1, Math.round(0.5 * scaleX)));
    }
  }

  // Scan right only if there is ink right at or just outside the right edge
  if (rightPx < maxRightPx && (colHasInk(rightPx - 1) || colHasInk(rightPx))) {
    let blankRun = 0;
    let cur = rightPx;
    let furthestInk = rightPx - 1;
    const limit = Math.min(maxRightPx, rightPx + maxExtendPx);
    while (cur < limit) {
      if (colHasInk(cur)) {
        furthestInk = cur;
        blankRun = 0;
      } else {
        blankRun += 1;
        if (blankRun >= gapMinPx) break;
      }
      cur += 1;
    }
    if (furthestInk >= rightPx) {
      rightPx = Math.min(maxRightPx, furthestInk + 1 + Math.max(1, Math.round(0.5 * scaleX)));
    }
  }

  return {
    x: leftPx / scaleX,
    y: barPt.y,
    w: Math.max(barPt.w, (rightPx - leftPx) / scaleX),
    h: barPt.h,
  };
}

/** True if component `c` consists (>= 85%) of straight 1-2px H/V box-grid hairline borders (incl. L/T corners). */
function isHairlineBorderComponent(
  mask: Uint8Array, width: number, height: number, c: InkComponent, barH: number, scaleX: number, scaleY: number,
): boolean {
  const minRun = Math.max(10, Math.round(4 * Math.min(scaleX, scaleY)));
  if (c.height <= 2 && c.width >= Math.max(minRun, c.height * 3)) return true;
  if (c.width <= 2 && c.height >= Math.max(minRun, c.width * 4) && c.height > barH * 1.05) return true;
  if (c.width < minRun && c.height < minRun) return false;
  const { width: rw, height: rh, minX, minY } = c;
  const onRule = new Uint8Array(rw * rh);
  const thickAt = (gx: number, gy: number, horiz: boolean): number => {
    let t = 1;
    for (const dir of [-1, 1] as const) {
      for (let d = 1; d <= 2; d += 1) {
        const nx = horiz ? gx : gx + dir * d;
        const ny = horiz ? gy + dir * d : gy;
        if (nx < 0 || nx >= width || ny < 0 || ny >= height || mask[ny * width + nx] === 0) break;
        t += 1;
      }
    }
    return t;
  };
  for (let ly = 0; ly < rh; ly += 1) {
    for (let lx = 0; lx < rw; ) {
      if (mask[(minY + ly) * width + minX + lx] === 0) { lx += 1; continue; }
      const s = lx;
      while (lx < rw && mask[(minY + ly) * width + minX + lx] === 1) lx += 1;
      if (lx - s < minRun) continue;
      let thin = 0;
      for (let x = s; x < lx; x += 1) if (thickAt(minX + x, minY + ly, true) <= 2) thin += 1;
      if (thin / (lx - s) >= 0.7) onRule.fill(1, ly * rw + s, ly * rw + lx);
    }
  }
  for (let lx = 0; lx < rw; lx += 1) {
    for (let ly = 0; ly < rh; ) {
      if (mask[(minY + ly) * width + minX + lx] === 0) { ly += 1; continue; }
      const s = ly;
      while (ly < rh && mask[(minY + ly) * width + minX + lx] === 1) ly += 1;
      if (ly - s < minRun) continue;
      let thin = 0;
      for (let y = s; y < ly; y += 1) if (thickAt(minX + lx, minY + y, false) <= 2) thin += 1;
      if (thin / (ly - s) >= 0.7) for (let y = s; y < ly; y += 1) onRule[y * rw + lx] = 1;
    }
  }
  let inkPx = 0, rulePx = 0;
  for (let ly = 0; ly < rh; ly += 1) {
    for (let lx = 0; lx < rw; lx += 1) {
      if (mask[(minY + ly) * width + minX + lx] === 1) { inkPx += 1; if (onRule[ly * rw + lx] === 1) rulePx += 1; }
    }
  }
  return inkPx > 0 && rulePx / inkPx >= 0.85;
}

/**
 * Checks whether any non-rule ink component on the pre-burn rule-free mask straddles a redaction bar's edge
 * (i.e. intersects the bar AND extends outside it by > 1 px).
 * Ignores straight 1-2px box-grid hairline borders so dense 3-up/4-up forms do not false-block.
 */
export function componentsStraddling(
  preBurnRuleFreeMask: Uint8Array,
  width: number,
  height: number,
  barPt: RasterBBox,
  scaleX: number,
  scaleY: number,
): RasterBBox[] {
  const bx0 = Math.max(0, Math.floor(barPt.x * scaleX));
  const by0 = Math.max(0, Math.floor(barPt.y * scaleY));
  const bx1 = Math.min(width, Math.ceil((barPt.x + barPt.w) * scaleX));
  const by1 = Math.min(height, Math.ceil((barPt.y + barPt.h) * scaleY));
  if (bx1 <= bx0 || by1 <= by0) return [];

  const padX = Math.max(8, Math.round(16 * scaleX));
  const padY = Math.max(6, Math.round(10 * scaleY));
  const roiX0 = Math.max(0, bx0 - padX);
  const roiY0 = Math.max(0, by0 - padY);
  const roiX1 = Math.min(width, bx1 + padX);
  const roiY1 = Math.min(height, by1 + padY);

  const comps = findConnectedComponents(preBurnRuleFreeMask, width, height, roiX0, roiY0, roiX1, roiY1);
  const straddling: RasterBBox[] = [];
  const edgeTol = Math.max(1, Math.round(0.5 * Math.min(scaleX, scaleY)));

  for (const c of comps) {
    // Ignore tiny speckles, large non-glyph border artifacts, and straight 1-2px box-grid hairlines
    if (c.area < 4) continue;
    const wPt = c.width / scaleX;
    const hPt = c.height / scaleY;
    if (wPt > 45 || hPt > 45) continue;
    if (wPt > 4 * hPt && c.fillRatio > 0.85) continue;
    if (hPt > 4 * wPt && c.fillRatio > 0.85) continue;
    if (isHairlineBorderComponent(preBurnRuleFreeMask, width, height, c, by1 - by0, scaleX, scaleY)) continue;

    // Must actually overlap the bar interior along the bar's reading axis (not a 1px vertical graze
    // from an adjacent label line above or City/State/ZIP line below!)
    const overlapX = Math.max(0, Math.min(c.maxX + 1, bx1) - Math.max(c.minX, bx0));
    const overlapY = Math.max(0, Math.min(c.maxY + 1, by1) - Math.max(c.minY, by0));
    if (overlapX <= 0 || overlapY <= 0) continue;

    const isHorizontalBar = bx1 - bx0 >= by1 - by0;
    const sameAxisOverlap = isHorizontalBar
      ? overlapY / Math.max(1, c.height) >= 0.45
      : overlapX / Math.max(1, c.width) >= 0.45;
    if (!sameAxisOverlap) continue;

    // Must extend beyond the bar's reading-axis edge by more than edgeTol
    const extendsOutside = isHorizontalBar
      ? c.minX < bx0 - edgeTol || c.maxX >= bx1 + edgeTol
      : c.minY < by0 - edgeTol || c.maxY >= by1 + edgeTol;
    if (!extendsOutside) continue;

    straddling.push(
      asRasterBBox({
        x: c.minX / scaleX,
        y: c.minY / scaleY,
        w: c.width / scaleX,
        h: c.height / scaleY,
      }),
    );
  }

  return straddling;
}
