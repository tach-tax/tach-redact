import { bboxOverlapArea } from './geometry.ts';
import type { BBox } from './types.ts';

interface GuardHit {
  readonly pos0: number;
  readonly pos1: number;
  readonly modPx: number;
  readonly line: number;
}

interface GuardStrip {
  pos0Sum: number;
  pos1Sum: number;
  modSum: number;
  count: number;
  lineMin: number;
  lineMax: number;
  lastPos0: number;
  lastMod: number;
}

function matchesStartRuns(
  b0: number,
  w1: number,
  b1: number,
  w2: number,
  b2: number,
  w3: number,
  b3: number,
  w4: number,
  scaleAxis: number,
): number {
  const total = b0 + w1 + b1 + w2 + b2 + w3 + b3 + w4;
  const modPx = total / 17;
  const modPt = modPx / scaleAxis;
  if (modPt < 0.36 || modPt > 2.5) return 0;

  if (b0 < 5.2 * modPx || b0 > 10.8 * modPx) return 0;
  const maxNarrowB = Math.max(b1, b2, b3);
  const maxNarrowW = Math.max(w1, w2, w3);
  if (b0 < 3.2 * maxNarrowB || b0 < 2.8 * maxNarrowW) return 0;
  const maxNarrowAllowed = Math.max(2.4 * modPx, 3);
  if (maxNarrowB > maxNarrowAllowed || maxNarrowW > maxNarrowAllowed) return 0;

  const minPair2 = Math.max(1.1 * modPx, 2);
  const maxPair2 = Math.max(3.2 * modPx, 5);
  const p1 = w1 + b1;
  const p2 = w2 + b2;
  const p3 = w3 + b3;
  if (p1 < minPair2 || p1 > maxPair2) return 0;
  if (p2 < minPair2 || p2 > maxPair2) return 0;
  if (p3 < minPair2 || p3 > maxPair2) return 0;

  if (w4 < Math.max(1.5 * modPx, 2) || w4 > Math.max(4.8 * modPx, 6)) return 0;
  return modPx;
}

function matchesStopRuns(
  b0: number,
  w1: number,
  b1: number,
  w2: number,
  b2: number,
  w3: number,
  b3: number,
  w4: number,
  b4: number,
  scaleAxis: number,
): number {
  const total = b0 + w1 + b1 + w2 + b2 + w3 + b3 + w4 + b4;
  const modPx = total / 18;
  const modPt = modPx / scaleAxis;
  if (modPt < 0.36 || modPt > 2.5) return 0;

  if (b0 < 4.5 * modPx || b0 > 9.5 * modPx) return 0;
  const maxNarrowB = Math.max(b1, b2, b3, b4);
  if (b0 < 2.8 * maxNarrowB) return 0;
  const maxNarrowAllowed = Math.max(2.4 * modPx, 3);
  if (maxNarrowB > maxNarrowAllowed || Math.max(w1, w3) > maxNarrowAllowed) return 0;

  const minPair2 = Math.max(1.1 * modPx, 2);
  const maxPair2 = Math.max(3.2 * modPx, 5);
  const p1 = w1 + b1;
  const p2 = b2 + w3;
  if (p1 < minPair2 || p1 > maxPair2) return 0;
  if (p2 < minPair2 || p2 > maxPair2) return 0;

  if (w2 < Math.max(1.5 * modPx, 2) || w2 > Math.max(4.8 * modPx, 6)) return 0;
  const p3 = b3 + w4;
  if (p3 < Math.max(1.7 * modPx, 3) || p3 > Math.max(4.6 * modPx, 6)) return 0;
  return modPx;
}

function groupGuardStrips(
  hits: readonly GuardHit[],
  scalePerp: number,
): readonly {
  readonly pos0: number;
  readonly pos1: number;
  readonly modPx: number;
  readonly lineMin: number;
  readonly lineMax: number;
}[] {
  const active: GuardStrip[] = [];
  const finished: GuardStrip[] = [];
  const maxLineGap = Math.max(2, Math.round(1.8 * scalePerp));

  for (const h of hits) {
    let best: GuardStrip | undefined;
    let bestDiff = Infinity;
    for (let i = active.length - 1; i >= 0; i -= 1) {
      const s = active[i]!;
      if (h.line - s.lineMax > maxLineGap) {
        finished.push(s);
        active.splice(i, 1);
        continue;
      }
      if (h.line === s.lineMax) continue;
      const posTol = Math.max(3, 1.8 * Math.max(h.modPx, s.lastMod));
      const posDiff = Math.abs(h.pos0 - s.lastPos0);
      if (posDiff <= posTol && Math.abs(h.modPx - s.lastMod) <= Math.max(h.modPx, s.lastMod) * 0.35) {
        if (posDiff < bestDiff) {
          bestDiff = posDiff;
          best = s;
        }
      }
    }
    if (best !== undefined) {
      best.pos0Sum += h.pos0;
      best.pos1Sum += h.pos1;
      best.modSum += h.modPx;
      best.count += 1;
      best.lineMax = h.line;
      best.lastPos0 = h.pos0;
      best.lastMod = h.modPx;
    } else {
      active.push({
        pos0Sum: h.pos0,
        pos1Sum: h.pos1,
        modSum: h.modPx,
        count: 1,
        lineMin: h.line,
        lineMax: h.line,
        lastPos0: h.pos0,
        lastMod: h.modPx,
      });
    }
  }
  for (const s of active) finished.push(s);

  const out: { pos0: number; pos1: number; modPx: number; lineMin: number; lineMax: number }[] = [];
  for (const s of finished) {
    const spanPx = s.lineMax - s.lineMin + 1;
    const spanPt = spanPx / scalePerp;
    if (spanPt < 7.5) continue;
    if (s.count / spanPx < 0.55) continue;
    out.push({
      pos0: Math.round(s.pos0Sum / s.count),
      pos1: Math.round(s.pos1Sum / s.count),
      modPx: s.modSum / s.count,
      lineMin: s.lineMin,
      lineMax: s.lineMax,
    });
  }
  return out;
}

function scanDirection(
  rawMask: Uint8Array,
  width: number,
  height: number,
  scaleX: number,
  scaleY: number,
  vertical: boolean,
): BBox[] {
  const axisLen = vertical ? height : width;
  const perpLen = vertical ? width : height;
  const scaleAxis = vertical ? scaleY : scaleX;
  const scalePerp = vertical ? scaleX : scaleY;

  const runDark = new Uint8Array(axisLen);
  const runStart = new Int32Array(axisLen);
  const runLen = new Int32Array(axisLen);

  const fwdStarts: GuardHit[] = [];
  const fwdStops: GuardHit[] = [];
  const revStarts: GuardHit[] = [];
  const revStops: GuardHit[] = [];

  for (let line = 0; line < perpLen; line += 1) {
    let nRuns = 0;
    let prev = vertical ? rawMask[line]! : rawMask[line * width]!;
    let start = 0;
    for (let pos = 1; pos < axisLen; pos += 1) {
      const v = vertical ? rawMask[pos * width + line]! : rawMask[line * width + pos]!;
      if (v !== prev) {
        runDark[nRuns] = prev;
        runStart[nRuns] = start;
        runLen[nRuns] = pos - start;
        nRuns += 1;
        prev = v;
        start = pos;
      }
    }
    runDark[nRuns] = prev;
    runStart[nRuns] = start;
    runLen[nRuns] = axisLen - start;
    nRuns += 1;

    if (nRuns < 8) continue;

    for (let i = 0; i <= nRuns - 8; i += 1) {
      if (runDark[i] === 1) {
        // Forward start: B0 W1 B1 W2 B2 W3 B3 W4 (8:1:1:1:1:1:1:3)
        const sMod = matchesStartRuns(
          runLen[i]!,
          runLen[i + 1]!,
          runLen[i + 2]!,
          runLen[i + 3]!,
          runLen[i + 4]!,
          runLen[i + 5]!,
          runLen[i + 6]!,
          runLen[i + 7]!,
          scaleAxis,
        );
        if (sMod > 0) {
          fwdStarts.push({
            pos0: runStart[i]!,
            pos1: runStart[i + 7]! + runLen[i + 7]!,
            modPx: sMod,
            line,
          });
        }
        if (i <= nRuns - 9) {
          // Forward stop: B0 W1 B1 W2 B2 W3 B3 W4 B4 (7:1:1:3:1:1:1:2:1)
          const eMod = matchesStopRuns(
            runLen[i]!,
            runLen[i + 1]!,
            runLen[i + 2]!,
            runLen[i + 3]!,
            runLen[i + 4]!,
            runLen[i + 5]!,
            runLen[i + 6]!,
            runLen[i + 7]!,
            runLen[i + 8]!,
            scaleAxis,
          );
          if (eMod > 0) {
            fwdStops.push({
              pos0: runStart[i]!,
              pos1: runStart[i + 8]! + runLen[i + 8]!,
              modPx: eMod,
              line,
            });
          }
          // Reversed stop: B4 W4 B3 W3 B2 W2 B1 W1 B0 (1:2:1:1:1:3:1:1:7)
          const reMod = matchesStopRuns(
            runLen[i + 8]!,
            runLen[i + 7]!,
            runLen[i + 6]!,
            runLen[i + 5]!,
            runLen[i + 4]!,
            runLen[i + 3]!,
            runLen[i + 2]!,
            runLen[i + 1]!,
            runLen[i]!,
            scaleAxis,
          );
          if (reMod > 0) {
            revStops.push({
              pos0: runStart[i]!,
              pos1: runStart[i + 8]! + runLen[i + 8]!,
              modPx: reMod,
              line,
            });
          }
        }
      } else {
        // Reversed start: W4 B3 W3 B2 W2 B1 W1 B0 (3:1:1:1:1:1:1:8)
        const rsMod = matchesStartRuns(
          runLen[i + 7]!,
          runLen[i + 6]!,
          runLen[i + 5]!,
          runLen[i + 4]!,
          runLen[i + 3]!,
          runLen[i + 2]!,
          runLen[i + 1]!,
          runLen[i]!,
          scaleAxis,
        );
        if (rsMod > 0) {
          revStarts.push({
            pos0: runStart[i]!,
            pos1: runStart[i + 7]! + runLen[i + 7]!,
            modPx: rsMod,
            line,
          });
        }
      }
    }
  }

  const results: BBox[] = [];
  const toBBox = (a0: number, a1: number, p0: number, p1: number): BBox =>
    vertical
      ? { x: p0 / scaleX, y: a0 / scaleY, w: (p1 - p0 + 1) / scaleX, h: (a1 - a0 + 1) / scaleY }
      : { x: a0 / scaleX, y: p0 / scaleY, w: (a1 - a0 + 1) / scaleX, h: (p1 - p0 + 1) / scaleY };

  const validateUnpairedBody = (a0: number, a1: number, p0: number, p1: number, modPx: number): boolean => {
    const aSpan = a1 - a0 + 1;
    const pSpan = p1 - p0 + 1;
    if (aSpan < 26 * modPx || aSpan / scaleAxis < 30) return false;
    let ink = 0;
    let totalTrans = 0;
    let emptyPerp = 0;
    for (let l = p0; l <= p1; l += 1) {
      let prev = vertical ? rawMask[a0 * width + l]! : rawMask[l * width + a0]!;
      let lInk = prev;
      let tr = 0;
      for (let a = a0 + 1; a <= a1; a += 1) {
        const v = vertical ? rawMask[a * width + l]! : rawMask[l * width + a]!;
        if (v !== prev) tr += 1;
        lInk += v;
        prev = v;
      }
      if (lInk === 0) emptyPerp += 1;
      ink += lInk;
      totalTrans += tr;
    }
    const fill = ink / Math.max(1, aSpan * pSpan);
    const meanTrans = totalTrans / Math.max(1, pSpan);
    return fill >= 0.22 && fill <= 0.85 && emptyPerp / Math.max(1, pSpan) <= 0.12 && meanTrans >= 14;
  };

  const walkUnpaired = (
    startPos: number,
    dir: 1 | -1,
    p0: number,
    p1: number,
    modPx: number,
  ): number => {
    const pSpan = p1 - p0 + 1;
    const maxDist = Math.ceil(560 * modPx);
    const maxGap = Math.ceil(Math.max(4.0 * modPx, 4.5 * scaleAxis));
    let lastInkPos = startPos;
    let gap = 0;
    for (let step = 1; step <= maxDist; step += 1) {
      const a = startPos + dir * step;
      if (a < 0 || a >= axisLen) break;
      let colInk = 0;
      for (let l = p0; l <= p1; l += 1) {
        if ((vertical ? rawMask[a * width + l] : rawMask[l * width + a]) === 1) colInk += 1;
      }
      if (colInk / Math.max(1, pSpan) >= 0.08) {
        lastInkPos = a;
        gap = 0;
      } else {
        gap += 1;
        if (gap > maxGap) break;
      }
    }
    return lastInkPos;
  };

  const pairDirection = (startsRaw: readonly GuardHit[], stopsRaw: readonly GuardHit[], reversed: boolean): void => {
    const starts = groupGuardStrips(startsRaw, scalePerp);
    const stops = groupGuardStrips(stopsRaw, scalePerp);
    const usedStops = new Set<number>();

    for (const st of starts) {
      let bestStopIdx = -1;
      let bestDist = Infinity;
      for (let si = 0; si < stops.length; si += 1) {
        if (usedStops.has(si)) continue;
        const sp = stops[si]!;
        const overlap = Math.min(st.lineMax, sp.lineMax) - Math.max(st.lineMin, sp.lineMin) + 1;
        const minSpan = Math.min(st.lineMax - st.lineMin + 1, sp.lineMax - sp.lineMin + 1);
        if (overlap < 0.65 * minSpan) continue;
        if (Math.abs(st.modPx - sp.modPx) > Math.max(st.modPx, sp.modPx) * 0.40) continue;
        const dist = reversed ? st.pos0 - sp.pos1 : sp.pos0 - st.pos1;
        const avgMod = (st.modPx + sp.modPx) * 0.5;
        if (dist < 8 * avgMod || dist > 540 * avgMod) continue;
        if (dist < bestDist) {
          bestDist = dist;
          bestStopIdx = si;
        }
      }

      if (bestStopIdx >= 0) {
        usedStops.add(bestStopIdx);
        const sp = stops[bestStopIdx]!;
        const a0 = reversed ? sp.pos0 : st.pos0;
        const a1 = reversed ? st.pos1 : sp.pos1;
        const p0 = Math.min(st.lineMin, sp.lineMin);
        const p1 = Math.max(st.lineMax, sp.lineMax);
        results.push(toBBox(a0, a1, p0, p1));
      } else {
        // Compact / truncated PDF417 (or degraded stop pattern): walk across contiguous barcode body from start guard.
        const endPos = reversed
          ? walkUnpaired(st.pos0, -1, st.lineMin, st.lineMax, st.modPx)
          : walkUnpaired(st.pos1, 1, st.lineMin, st.lineMax, st.modPx);
        const a0 = reversed ? endPos : st.pos0;
        const a1 = reversed ? st.pos1 : endPos;
        if (validateUnpairedBody(a0, a1, st.lineMin, st.lineMax, st.modPx)) {
          results.push(toBBox(a0, a1, st.lineMin, st.lineMax));
        }
      }
    }

    // Also recover symbols whose start guard was clipped/degraded when the 9-run stop guard is intact.
    for (let si = 0; si < stops.length; si += 1) {
      if (usedStops.has(si)) continue;
      const sp = stops[si]!;
      const endPos = reversed
        ? walkUnpaired(sp.pos1, 1, sp.lineMin, sp.lineMax, sp.modPx)
        : walkUnpaired(sp.pos0, -1, sp.lineMin, sp.lineMax, sp.modPx);
      const a0 = reversed ? sp.pos0 : endPos;
      const a1 = reversed ? endPos : sp.pos1;
      if (validateUnpairedBody(a0, a1, sp.lineMin, sp.lineMax, sp.modPx)) {
        results.push(toBBox(a0, a1, sp.lineMin, sp.lineMax));
      }
    }
  };

  pairDirection(fwdStarts, fwdStops, false);
  pairDirection(revStarts, revStops, true);
  return results;
}

/**
 * Structural ISO/IEC 15438 PDF417 detector scanning the raw ink mask directly for vertically/horizontally
 * persistent start (`8:1:1:1:1:1:1:3`) and stop (`7:1:1:3:1:1:1:2:1`) bar patterns across all four
 * orientations (`0°`, `90°`, `180°`, `270°`), including truncated/compact PDF417 and symbols placed
 * immediately adjacent to printed text.
 */
export function detectPdf417ByStartStopPatterns(
  rawMask: Uint8Array,
  width: number,
  height: number,
  scaleX: number,
  scaleY: number,
): BBox[] {
  const candidates = [
    ...scanDirection(rawMask, width, height, scaleX, scaleY, false),
    ...scanDirection(rawMask, width, height, scaleX, scaleY, true),
  ];

  // Deduplicate overlapping detections (prefer larger encompassing box when start/stop overlap)
  candidates.sort((a, b) => b.w * b.h - a.w * a.h);
  const kept: BBox[] = [];
  for (const c of candidates) {
    const dup = kept.some((k) => {
      const inter = bboxOverlapArea(c, k);
      if (inter <= 0) return false;
      const minArea = Math.max(1, Math.min(c.w * c.h, k.w * k.h));
      return inter / minArea >= 0.40;
    });
    if (!dup) kept.push(c);
  }
  return kept;
}
