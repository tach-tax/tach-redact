import { bboxIntersects, bboxUnion, isVerticalAngle, type RawTextItem, type OrientedRunBasis } from './geometry.ts';
import type { BBox, PageData, PageToken, ProtectedSpan, RedactionSpan, TextRange } from './types.ts';

export type { TextRange } from './types.ts';

export interface LocatedRange {
  readonly bbox: BBox;
  readonly textRange: readonly TextRange[];
  readonly tokenIndices: readonly number[];
  readonly value: string;
  readonly quality: 'aligned' | 'estimated';
  readonly uncertaintyPt: number;
}

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

export function wholeToken(t: PageToken): TextRange {
  return { tokenIndex: t.tokenIndex, start: 0, end: t.str.length };
}

/** Intersect a line or block match with its source offsets before discarding separators. */
export function intersectRanges(offsets: readonly TextRange[], start: number, end: number): TextRange[] {
  return offsets.filter(r => start < r.end && end > r.start).map(r => ({
    tokenIndex: r.tokenIndex,
    start: Math.max(0, start - r.start),
    end: Math.min(end, r.end) - r.start,
  }));
}

/** One average grapheme advance along the reading axis. */
export function glyphUncertainty(t: Pick<PageToken, 'angleDeg' | 'str' | 'w' | 'h'>): number {
  const extent = isVerticalAngle(t.angleDeg) ? t.h : t.w;
  return extent / Math.max(1, [...segmenter.segment(t.str)].length);
}

function estimate(t: PageToken, from: number, to: number): BBox {
  const quadrant = ((Math.round((t.angleDeg ?? 0) / 90) % 4) + 4) % 4;
  const a = quadrant >= 2 ? 1 - to : from;
  const b = quadrant >= 2 ? 1 - from : to;
  return quadrant % 2
    ? { x: t.x, y: t.y + a * t.h, w: t.w, h: (b - a) * t.h }
    : { x: t.x + a * t.w, y: t.y, w: (b - a) * t.w, h: t.h };
}

/** Locate UTF-16 ranges in upright points. Never split a grapheme or aligned glyph.
 * Keep fractional boundaries here. Only the final raster transform rounds outwards. */
export function locateRange(
  page: Pick<PageData, 'tokens'>, range: TextRange | readonly TextRange[],
): LocatedRange {
  const ranges = 'tokenIndex' in range ? [range] : range;
  if (!ranges.length) throw new RangeError('Empty text selection');
  const boxes: BBox[] = [];
  const textRange: TextRange[] = [];
  const values: string[] = [];
  let uncertaintyPt = 0;
  let aligned = true;
  for (const r of ranges) {
    const t = page.tokens[r.tokenIndex]?.tokenIndex === r.tokenIndex
      ? page.tokens[r.tokenIndex] : page.tokens.find(tok => tok.tokenIndex === r.tokenIndex);
    if (!t || !Number.isInteger(r.start) || !Number.isInteger(r.end) ||
        r.start < 0 || r.end <= r.start || r.end > t.str.length) {
      throw new RangeError('Invalid token or text offsets');
    }
    let { start, end } = r;
    if (start === 0 && end === t.str.length && !t.characters?.length) {
      aligned = false;
      boxes.push({ x: t.x, y: t.y, w: t.w, h: t.h });
      textRange.push(r);
      values.push(t.str);
      uncertaintyPt = Math.max(uncertaintyPt, t.uncertaintyPt ?? glyphUncertainty(t));
      continue;
    }
    const units = [...segmenter.segment(t.str)];
    const glyphs = t.characters ?? [];
    // A single ligature may cover multiple graphemes, or vice versa.
    let changed = true;
    while (changed) {
      const prevStart = start;
      const prevEnd = end;
      for (const g of glyphs) {
        if (g.start < end && start < g.end) {
          start = Math.min(start, g.start);
          end = Math.max(end, g.end);
        }
      }
      start = units.find(u => u.index + u.segment.length > start)!.index;
      end = units.find(u => u.index >= end)?.index ?? t.str.length;
      changed = start !== prevStart || end !== prevEnd;
    }
    const selected = glyphs.filter(g => g.start < end && g.end > start);
    for (const g of selected) {
      boxes.push(g.bbox);
      uncertaintyPt = Math.max(uncertaintyPt, g.uncertaintyPt ?? 0);
    }
    uncertaintyPt = Math.max(uncertaintyPt, t.uncertaintyPt ?? 0);
    let covered = start;
    for (const g of selected) if (g.start <= covered) covered = Math.max(covered, g.end);
    if (t.estimatedCharacters || selected.some(g => g.estimated) || covered < end) {
      aligned = false;
      uncertaintyPt = Math.max(uncertaintyPt, glyphUncertainty(t));
    }
    if (covered < end) {
      // Scanned words have no font metrics. Use the same advance estimates
      // as native runs with missing glyphs, especially for narrow separators.
      let first = 0;
      let last = 0;
      let total = 0;
      for (const u of units) {
        const advance = t.provenance === 'ocr' ? charWeight(u.segment) : 1;
        total += advance;
        if (u.index < start) first = total;
        if (u.index < end) last = total;
      }
      boxes.push(estimate(t, first / total, last / total));
    }
    textRange.push({ tokenIndex: r.tokenIndex, start, end });
    values.push(t.str.slice(start, end));
  }
  return {
    textRange, tokenIndices: textRange.map(r => r.tokenIndex), bbox: bboxUnion(boxes),
    value: values.join(' '), quality: aligned ? 'aligned' : 'estimated', uncertaintyPt,
  };
}

export function selection(page: Pick<PageData, 'tokens'>, ranges: readonly TextRange[]) {
  // Keep protection and detection in the same nominal coordinate system.
  // Expand individual uncertain boundaries when planning a mask.
  return locateRange(page, ranges);
}

/** Padding and ink snapping may never cut into this minimum mask.
 * Recompute each shared boundary independently, including for callers
 * supplying ranges without detection metadata. */
export function sensitiveEnvelope(
  span: RedactionSpan, tokens: ReadonlyMap<number, PageToken>, protectedSpans: readonly ProtectedSpan[] = [],
): BBox {
  let bbox = span.bbox;
  for (const range of span.textRange ?? []) {
    const t = tokens.get(range.tokenIndex);
    if (!t || (range.start === 0 && range.end === t.str.length)) continue;
    const { bbox: cell, quality, uncertaintyPt: pad } = locateRange({ tokens: [t] }, range);
    if (pad <= 0) continue;
    // Pad only interior cut boundaries (never past the token's outer edges, so
    // an estimated range cannot spill across a word gap into a neighboring token).
    const padStart = range.start > 0 ? pad : 0;
    const padEnd = range.end < t.str.length ? pad : 0;
    const quadrant = ((Math.round((t.angleDeg ?? 0) / 90) % 4) + 4) % 4;
    let x0 = cell.x;
    let y0 = cell.y;
    let x1 = cell.x + cell.w;
    let y1 = cell.y + cell.h;
    if (quadrant === 0) {
      x0 = Math.max(t.x, x0 - padStart);
      x1 = Math.min(t.x + t.w, x1 + padEnd);
    } else if (quadrant === 2) {
      x0 = Math.max(t.x, x0 - padEnd);
      x1 = Math.min(t.x + t.w, x1 + padStart);
    } else if (quadrant === 1) {
      y0 = Math.max(t.y, y0 - padStart);
      y1 = Math.min(t.y + t.h, y1 + padEnd);
    } else {
      y0 = Math.max(t.y, y0 - padEnd);
      y1 = Math.min(t.y + t.h, y1 + padStart);
    }
    const expanded = { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
    // No defensible cut between the two values. Cover the token and let
    // protected-fragment accounting report the loss, even for tiny overlaps.
    const collision = quality === 'estimated' && protectedSpans.some(p => bboxIntersects(expanded, p.bbox));
    bbox = bboxUnion(collision ? [bbox, expanded, t] : [bbox, expanded]);
  }
  return bbox;
}

/** Partition before visibility testing, so hidden fragments cannot borrow ink
 * from the identifier and protected accounting sees the actual value. */
export function partitionToken(t: PageToken, boundaries: readonly TextRange[]) {
  const offsets = new Set([0, t.str.length]);
  for (const r of boundaries) {
    if (r.tokenIndex !== t.tokenIndex) continue;
    offsets.add(r.start);
    offsets.add(r.end);
  }
  const cuts = [...offsets].sort((a, b) => a - b);
  if (cuts.length <= 2) return [{ token: t, range: wholeToken(t) }];
  return cuts.slice(1).map((end, i) => {
    const range = { tokenIndex: t.tokenIndex, start: cuts[i]!, end };
    const { bbox, value, textRange } = locateRange({ tokens: [t] }, range);
    const { characters: _characters, ...fields } = t;
    return { token: { ...fields, ...bbox, str: value }, range: textRange[0]! };
  });
}

function charWeight(ch: string): number {
  if (/[0-9]/.test(ch)) return 0.56;
  if (ch === '-' || ch === '\u2013' || ch === '\u2011' || ch === '\u2014' || ch === '\u2212') return 0.34;
  if (ch === ' ') return 0.28;
  if (/[ilI.,|!':;()[\]\\/]/.test(ch)) return 0.26;
  if (/[fjrt]/.test(ch)) return 0.34;
  if (/[mw]/.test(ch)) return 0.82;
  if (/[MW@#%&]/.test(ch)) return 0.92;
  if (/[a-z]/.test(ch)) return 0.54;
  if (/[JLTFEPSZ]/.test(ch)) return 0.62;
  if (/[A-Z]/.test(ch)) return 0.72;
  return 0.60;
}

function computeOrientedSubBox(
  basis: OrientedRunBasis,
  fracStart: number,
  fracEnd: number,
): BBox {
  const s0 = basis.advance * fracStart;
  const s1 = basis.advance * fracEnd;
  const x0 = basis.originX + s0 * basis.ux - basis.descent * basis.vx;
  const y0 = basis.originY + s0 * basis.uy - basis.descent * basis.vy;
  const x1 = basis.originX + s1 * basis.ux - basis.descent * basis.vx;
  const y1 = basis.originY + s1 * basis.uy - basis.descent * basis.vy;
  const x2 = basis.originX + s1 * basis.ux + basis.ascent * basis.vx;
  const y2 = basis.originY + s1 * basis.uy + basis.ascent * basis.vy;
  const x3 = basis.originX + s0 * basis.ux + basis.ascent * basis.vx;
  const y3 = basis.originY + s0 * basis.uy + basis.ascent * basis.vy;

  const minX = Math.max(0, Math.min(x0, x1, x2, x3));
  const minY = Math.max(0, Math.min(y0, y1, y2, y3));
  const maxX = Math.max(x0, x1, x2, x3);
  const maxY = Math.max(y0, y1, y2, y3);
  return {
    x: minX,
    y: minY,
    w: maxX - minX,
    h: maxY - minY,
  };
}

/** Map native glyph advances to the run once. Word and substring selection
 * then use exactly the same character boundaries, even on rotated baselines. */
export function splitRawTextItemsToWordTokens(items: readonly RawTextItem[], page: number): PageToken[] {
  const tokens: PageToken[] = [];
  for (const item of items) {
    const { glyphs: metrics, runBasis, ...fields } = item;
    const words = [...item.str.matchAll(/\S+/g)];
    if (!words.length) continue;
    const extent = runBasis?.advance ?? (isVerticalAngle(item.angleDeg) ? item.h : item.w);
    // Never normalize unmeasured spacing or kerning into seemingly exact cells.
    const glyphs = metrics && metrics.every(g => g.text && g.advance > 0) &&
      metrics.map(g => g.text).join('') === item.str &&
      Math.abs(metrics.reduce((sum, g) => sum + g.advance, 0) - extent) <= 0.01
      ? metrics : undefined;
    const units = glyphs ?? Array.from(segmenter.segment(item.str),
      ({ segment }) => ({ text: segment, advance: charWeight(segment) }));
    const total = units.reduce((sum, u) => sum + u.advance, 0);
    const base = { ...fields, page, tokenIndex: 0, fontSize: Math.max(6, item.fontSize) };
    let offset = 0;
    let advance = 0;
    const characters = units.map(unit => {
      const start = offset;
      const from = advance / total;
      offset += unit.text.length;
      advance += unit.advance;
      const to = advance / total;
      const bbox = runBasis ? computeOrientedSubBox(runBasis, from, to) : estimate(base, from, to);
      return { start, end: offset, bbox };
    });
    const run = { ...base, characters, estimatedCharacters: !glyphs };
    for (const m of words) {
      const range = { tokenIndex: 0, start: m.index, end: m.index + m[0].length };
      const { bbox } = locateRange({ tokens: [run] }, range);
      tokens.push({
        ...run, ...bbox, str: m[0], tokenIndex: tokens.length,
        ...(!glyphs ? { uncertaintyPt: glyphUncertainty({ ...base, ...bbox, str: m[0] }) } : {}),
        characters: characters.filter(c => c.start >= range.start && c.end <= range.end)
          .map(c => ({ ...c, start: c.start - range.start, end: c.end - range.start })),
        ...(words.length > 1 ? { isSubSpanSplit: true } : {}),
      });
    }
  }
  return tokens;
}
