import { asUprightBBox, unrotateBBoxFromUpright } from './geometry.ts';
import { buildInkMask, removeGridRules } from './inkMap.ts';
import type { BBox, LumaImage, RotationDegrees } from './types.ts';

/**
 * REDACT-S2 shared sign-zone geometric specification & local-background-aware raster sign-ink verification.
 * Textual sign ownership and raster sign-zone bounds derive from the SAME `SIGN_GEOMETRY` constants
 * so a drawn minus within textual sign distance can NEVER be clipped by a narrower raster zone (P0-02).
 */

export interface SignZoneLumaContext {
  readonly luma: LumaImage;
  readonly ruleFreeMask: Uint8Array;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly rotationDeg: RotationDegrees;
}

export const SIGN_GEOMETRY = {
  leftSignGap: (tSize: number): number => Math.max(tSize * 2.6, 26),
  leftAmbiguousMinusGap: (tSize: number): number => Math.max(tSize * 5.5, 55),
  leftRowLeadMinusGap: (tSize: number): number => Math.max(tSize * 10.0, 100),
  leftWideCurrencySignGap: (tSize: number): number => Math.max(tSize * 18, 220),
  leftOpenParenAmbiguousGap: (tSize: number): number => Math.max(tSize * 12, 120),
  leftDollarGap: (tSize: number): number => Math.max(tSize * 3.0, 32),
  trailingSignGap: (tSize: number): number => Math.max(tSize * 1.4, 14),
  trailingAmbiguousGap: (tSize: number): number => Math.max(tSize * 6.0, 60),
  trailingAccountingCueGap: (tSize: number): number => Math.max(tSize * 8.0, 80),
  closeParenGap: (tSize: number): number => Math.max(tSize * 1.5, 16),
  signGlyphWidth: (tSize: number): number => Math.max(tSize * 0.9, 8),
  leftRasterZoneWidth: (tSize: number): number =>
    SIGN_GEOMETRY.leftRowLeadMinusGap(tSize) + SIGN_GEOMETRY.signGlyphWidth(tSize),
  trailingRasterZoneWidth: (tSize: number): number =>
    SIGN_GEOMETRY.trailingAmbiguousGap(tSize) + SIGN_GEOMETRY.signGlyphWidth(tSize),
} as const;

const SIGN_CHECK_LUMA_THRESHOLD = 244;
const SOLID_DARK_LUMA_THRESHOLD = 120;

export function buildSignZoneLumaContext(
  luma: LumaImage,
  scaleX: number,
  scaleY: number,
  pageWidth: number,
  pageHeight: number,
  rotationDeg: RotationDegrees = 0,
): SignZoneLumaContext {
  const rawMask = buildInkMask(luma, SIGN_CHECK_LUMA_THRESHOLD);
  const ruleFreeMask = removeGridRules(rawMask, luma.width, luma.height, scaleX, scaleY);
  return { luma, ruleFreeMask, scaleX, scaleY, pageWidth, pageHeight, rotationDeg };
}

function computeContrastCutoff(bgSamples: number[], paperLuma = 255): number {
  if (bgSamples.length === 0) {
    return paperLuma <= SIGN_CHECK_LUMA_THRESHOLD
      ? Math.max(140, Math.round(paperLuma - 18))
      : Math.min(SIGN_CHECK_LUMA_THRESHOLD, 245);
  }
  bgSamples.sort((a, b) => a - b);
  const n = bgSamples.length;
  const median = bgSamples[Math.floor(n * 0.5)]!;
  const p10Idx = n >= 3 ? Math.max(1, Math.floor(n * 0.1)) : 0;
  const p90Idx = n >= 4 ? Math.min(n - 2, Math.floor(n * 0.9)) : n - 1;
  const bgNoise = bgSamples[p90Idx]! - bgSamples[p10Idx]!;
  return Math.max(
    140,
    bgNoise <= 4 && median >= 250
      ? Math.min(SIGN_CHECK_LUMA_THRESHOLD, Math.round(median - 10))
      : Math.min(240, Math.round(median - Math.max(18, bgNoise * 1.5))),
  );
}

/**
 * Axis-unified sign-stroke detector parameterized by `(u, v)` where `u` is along the upright horizontal
 * dash axis and `v` is along the upright vertical paren axis (eliminates 0/90/270 duplication).
 */
interface OrientedFrame {
  readonly u0: number;
  readonly u1: number;
  readonly v0: number;
  readonly v1: number;
  readonly uMax: number;
  readonly vMax: number;
  readonly scaleU: number;
  readonly scaleV: number;
  readonly idx: (u: number, v: number) => number;
}

function makeFrame(
  width: number, height: number, x0: number, y0: number, x1: number, y1: number,
  scaleX: number, scaleY: number, rotated90: boolean,
): OrientedFrame {
  return rotated90
    ? { u0: y0, u1: y1, v0: x0, v1: x1, uMax: height, vMax: width, scaleU: scaleY, scaleV: scaleX, idx: (u, v) => u * width + v }
    : { u0: x0, u1: x1, v0: y0, v1: y1, uMax: width, vMax: height, scaleU: scaleX, scaleV: scaleY, idx: (u, v) => v * width + u };
}

/** Returns true if pixel (u, v) lies on the perimeter of a hollow square/checkbox (5..18pt wide x 5..18pt tall with white interior). */
function isHollowCheckboxPixel(data: Uint8Array, f: OrientedFrame, u: number, v: number, thresh: number): boolean {
  const dark = (uu: number, vv: number): boolean => uu >= 0 && uu < f.uMax && vv >= 0 && vv < f.vMax && (data[f.idx(uu, vv)] ?? 255) <= thresh;
  if (!dark(u, v)) return false;
  const maxBoxU = Math.round(18 * f.scaleU), minBoxU = Math.max(5, Math.round(4.5 * f.scaleU));
  const maxBoxV = Math.round(18 * f.scaleV), minBoxV = Math.max(5, Math.round(4.5 * f.scaleV));
  // Flood-fill connected dark component bounded by 20pt x 20pt around (u, v)
  let loU = u, hiU = u, loV = v, hiV = v, count = 0;
  const padU = maxBoxU + 3, padV = maxBoxV + 3;
  const bU0 = Math.max(0, u - padU), bU1 = Math.min(f.uMax - 1, u + padU);
  const bV0 = Math.max(0, v - padV), bV1 = Math.min(f.vMax - 1, v + padV);
  const wU = bU1 - bU0 + 1, wV = bV1 - bV0 + 1;
  const seen = new Uint8Array(wU * wV);
  const qU: number[] = [u], qV: number[] = [v];
  seen[(v - bV0) * wU + (u - bU0)] = 1;
  for (let qi = 0; qi < qU.length && qi < 4000; qi += 1) {
    const cu = qU[qi]!, cv = qV[qi]!;
    count += 1;
    if (cu < loU) loU = cu; if (cu > hiU) hiU = cu;
    if (cv < loV) loV = cv; if (cv > hiV) hiV = cv;
    if (hiU - loU > maxBoxU || hiV - loV > maxBoxV) return false;
    for (let dv = -1; dv <= 1; dv += 1) {
      for (let du = -1; du <= 1; du += 1) {
        if (du === 0 && dv === 0) continue;
        const nu = cu + du, nv = cv + dv;
        if (nu < bU0 || nu > bU1 || nv < bV0 || nv > bV1) continue;
        const si = (nv - bV0) * wU + (nu - bU0);
        if (seen[si] === 1 || !dark(nu, nv)) continue;
        seen[si] = 1; qU.push(nu); qV.push(nv);
      }
    }
  }
  const bw = hiU - loU + 1, bh = hiV - loV + 1;
  if (bw < minBoxU || bh < minBoxV || bw > maxBoxU || bh > maxBoxV) return false;
  const aspect = Math.max(bw / bh, bh / bw);
  if (aspect > 1.65) return false;
  // Verify hollow interior + dark pixels on all 4 edges (top, bottom, left, right)
  let top = 0, bot = 0, left = 0, right = 0, midLight = 0, midTot = 0;
  for (let uu = loU; uu <= hiU; uu += 1) {
    if (dark(uu, loV) || dark(uu, loV + 1)) top += 1;
    if (dark(uu, hiV) || dark(uu, hiV - 1)) bot += 1;
  }
  for (let vv = loV; vv <= hiV; vv += 1) {
    if (dark(loU, vv) || dark(loU + 1, vv)) left += 1;
    if (dark(hiU, vv) || dark(hiU - 1, vv)) right += 1;
  }
  const inU0 = loU + Math.max(2, Math.floor(bw * 0.28)), inU1 = hiU - Math.max(2, Math.floor(bw * 0.28));
  const inV0 = loV + Math.max(2, Math.floor(bh * 0.28)), inV1 = hiV - Math.max(2, Math.floor(bh * 0.28));
  for (let vv = inV0; vv <= inV1; vv += 1) {
    for (let uu = inU0; uu <= inU1; uu += 1) { midTot += 1; if (!dark(uu, vv)) midLight += 1; }
  }
  return count > 0 && top >= bw * 0.65 && bot >= bw * 0.65 && left >= bh * 0.65 && right >= bh * 0.65 && midTot > 0 && midLight >= midTot * 0.5;
}

function hasSolidDarkSignStroke(data: Uint8Array, f: OrientedFrame, cbThresh: number): boolean {
  const ru = f.u1 - f.u0;
  const rv = f.v1 - f.v0;
  const darkAt = (u: number, v: number): boolean => (data[f.idx(u, v)] ?? 255) <= SOLID_DARK_LUMA_THRESHOLD;
  const minURun = Math.max(12, Math.round(20 * f.scaleU));
  const minVRun = rv + Math.max(3, Math.round(rv * 0.25));
  const isLongU = (u: number, v: number): boolean => {
    let lo = u, hi = u;
    while (lo > 0 && hi - lo + 1 < minURun && darkAt(lo - 1, v)) lo -= 1;
    while (hi + 1 < f.uMax && hi - lo + 1 < minURun && darkAt(hi + 1, v)) hi += 1;
    return hi - lo + 1 >= minURun;
  };
  const isLongV = (u: number, v: number): boolean => {
    let lo = v, hi = v, uLo = u, uHi = u;
    while (lo > 0 && hi - lo + 1 < minVRun) {
      if (darkAt(uLo, lo - 1)) { lo -= 1; }
      else if (uLo > 0 && darkAt(uLo - 1, lo - 1)) { uLo -= 1; lo -= 1; }
      else if (uLo + 1 < f.uMax && darkAt(uLo + 1, lo - 1)) { uLo += 1; lo -= 1; }
      else break;
    }
    while (hi + 1 < f.vMax && hi - lo + 1 < minVRun) {
      if (darkAt(uHi, hi + 1)) { hi += 1; }
      else if (uHi > 0 && darkAt(uHi - 1, hi + 1)) { uHi -= 1; hi += 1; }
      else if (uHi + 1 < f.uMax && darkAt(uHi + 1, hi + 1)) { uHi += 1; hi += 1; }
      else break;
    }
    return hi - lo + 1 >= minVRun;
  };

  const midV0 = f.v0 + Math.floor(rv * 0.15);
  const midV1 = Math.max(midV0 + 1, f.v1 - Math.floor(rv * 0.15));
  const minDashPx = Math.max(3, Math.round(2.0 * f.scaleU));
  const bandV = midV1 - midV0;
  const grid = new Uint8Array(ru * bandV);
  const uHit = new Uint8Array(ru);
  let total = 0, maxRun = 0, cols = 0;

  for (let v = midV0; v < midV1; v += 1) {
    const bv = (v - midV0) * ru;
    let run = 0;
    for (let u = f.u0; u < f.u1; u += 1) {
      const hasL = (u > f.u0 && darkAt(u - 1, v) && !isLongV(u - 1, v)) || (u > f.u0 + 1 && darkAt(u - 2, v) && !isLongV(u - 2, v));
      const hasR = (u + 1 < f.u1 && darkAt(u + 1, v) && !isLongV(u + 1, v)) || (u + 2 < f.u1 && darkAt(u + 2, v) && !isLongV(u + 2, v));
      if (darkAt(u, v) && !isLongU(u, v) && (!isLongV(u, v) || (hasL && hasR)) && !isHollowCheckboxPixel(data, f, u, v, cbThresh)) {
        total += 1;
        uHit[u - f.u0] = 1;
        grid[bv + (u - f.u0)] = 1;
        if (++run > maxRun) maxRun = run;
      } else run = 0;
    }
  }
  for (let i = 0; i < ru; i += 1) if (uHit[i] === 1) cols += 1;
  if (total >= 4 && maxRun >= minDashPx && cols >= minDashPx) return true;

  const minParen = Math.max(5, Math.round(rv * 0.45));
  for (let du = 0; du < ru; du += 1) {
    let vRun = 0;
    for (let dv = 0; dv < bandV; dv += 1) {
      const o = dv * ru + du;
      const hit = grid[o] === 1 || (du + 1 < ru && grid[o + 1] === 1) || (du + 2 < ru && grid[o + 2] === 1);
      if (hit) { if (++vRun >= minParen) return true; } else vRun = 0;
    }
  }
  return false;
}

/**
 * Checks a sign zone for any unexplained sign-like ink (black or faint minus dash, or parenthesis)
 * that OCR or the visibility filter may have dropped.
 */
export function hasUnexplainedSignInk(zone: BBox, ctx: SignZoneLumaContext): boolean {
  if (zone.w < 2 || zone.h < 2) return false;
  const rotated90 = ctx.rotationDeg === 90 || ctx.rotationDeg === 270;
  const rasterZone = unrotateBBoxFromUpright(asUprightBBox(zone), ctx.pageWidth, ctx.pageHeight, ctx.rotationDeg);
  const x0 = Math.max(0, Math.floor(rasterZone.x * ctx.scaleX));
  const y0 = Math.max(0, Math.floor(rasterZone.y * ctx.scaleY));
  const x1 = Math.min(ctx.luma.width, Math.ceil((rasterZone.x + rasterZone.w) * ctx.scaleX) - (rotated90 ? 0 : 1));
  const y1 = Math.min(ctx.luma.height, Math.ceil((rasterZone.y + rasterZone.h) * ctx.scaleY));
  const f = makeFrame(ctx.luma.width, ctx.luma.height, x0, y0, x1, y1, ctx.scaleX, ctx.scaleY, rotated90);
  const ru = f.u1 - f.u0;
  const rv = f.v1 - f.v0;
  if (ru < 3 || rv < 2) return false;

  const { data } = ctx.luma;
  const zoneSamples: number[] = [];
  for (let v = f.v0; v < f.v1; v += 1) {
    for (let u = f.u0; u < f.u1; u += 1) zoneSamples.push(data[f.idx(u, v)] ?? 255);
  }
  zoneSamples.sort((a, b) => a - b);
  const paperLuma = zoneSamples.length > 0 ? zoneSamples[Math.floor((zoneSamples.length - 1) * 0.8)]! : 255;
  const cbThresh = Math.min(220, Math.max(120, Math.round(paperLuma - 22)));
  if (hasSolidDarkSignStroke(data, f, cbThresh)) return true;
  const isShadedBg = paperLuma <= SIGN_CHECK_LUMA_THRESHOLD;
  const ruleThresh = isShadedBg ? Math.max(140, Math.round(paperLuma - 24)) : SIGN_CHECK_LUMA_THRESHOLD;

  const uMed = new Uint8Array(ru);
  for (let du = 0; du < ru; du += 1) {
    const s: number[] = [];
    for (let v = f.v0; v < f.v1; v += 1) s.push(data[f.idx(f.u0 + du, v)] ?? 255);
    s.sort((a, b) => a - b);
    uMed[du] = s[Math.floor(s.length * 0.5)] ?? 255;
  }
  const isShadedFillU = (du: number): boolean => {
    const m = uMed[du]!;
    if (m < 175 || m > SIGN_CHECK_LUMA_THRESHOLD) return false;
    let same = 0;
    for (let nu = Math.max(0, du - 2); nu <= Math.min(ru - 1, du + 2); nu += 1) {
      if (nu !== du && Math.abs(uMed[nu]! - m) <= 14) same += 1;
    }
    return same >= 2;
  };

  const borderU = new Uint8Array(ru);
  const border2d = new Uint8Array(ru * rv);
  for (let u = f.u0; u < f.u1; u += 1) {
    const du = u - f.u0;
    if (isShadedFillU(du)) continue;
    const ext = Math.max(2, Math.round(rv * 0.25));
    const vLo = Math.max(0, f.v0 - ext);
    const vHi = Math.min(f.vMax - 1, f.v1 + ext);
    if (vHi - vLo < rv + 3) continue;
    let neighborBg = 0;
    for (let nu = Math.max(0, du - 2); nu <= Math.min(ru - 1, du + 2); nu += 1) {
      if (nu !== du && uMed[nu]! > neighborBg) neighborBg = uMed[nu]!;
    }
    if (neighborBg === 0) neighborBg = paperLuma;
    const cCut = neighborBg <= SIGN_CHECK_LUMA_THRESHOLD ? Math.max(140, Math.round(neighborBg - 18)) : ruleThresh;
    const vMid = (f.v0 + f.v1) >> 1;
    const isWall = (uu: number, vv: number): boolean => (data[f.idx(uu, vv)] ?? 255) <= cCut;
    if (isWall(u, vMid)) {
      const path: [number, number][] = [[u, vMid]];
      let lo = vMid, hi = vMid, uLo = u, uHi = u;
      while (lo > vLo) {
        if (isWall(uLo, lo - 1)) lo -= 1;
        else if (uLo > 0 && isWall(uLo - 1, lo - 1)) { uLo -= 1; lo -= 1; }
        else if (uLo + 1 < f.uMax && isWall(uLo + 1, lo - 1)) { uLo += 1; lo -= 1; }
        else if (lo - 2 >= vLo && isWall(uLo, lo - 2)) lo -= 2;
        else break;
        path.push([uLo, lo]);
      }
      while (hi < vHi) {
        if (isWall(uHi, hi + 1)) hi += 1;
        else if (uHi > 0 && isWall(uHi - 1, hi + 1)) { uHi -= 1; hi += 1; }
        else if (uHi + 1 < f.uMax && isWall(uHi + 1, hi + 1)) { uHi += 1; hi += 1; }
        else if (hi + 2 <= vHi && isWall(uHi, hi + 2)) hi += 2;
        else break;
        path.push([uHi, hi]);
      }
      if (hi - lo + 1 >= (vHi - vLo + 1) * 0.85) {
        borderU[du] = 1;
        for (const [pu, pv] of path) {
          if (pv >= f.v0 && pv < f.v1) {
            const rowOff = (pv - f.v0) * ru;
            if (pu >= f.u0 && pu < f.u1) border2d[rowOff + (pu - f.u0)] = 1;
            // Mask faint anti-aliased fringe on skewed light-gray cell walls without touching solid dark bisecting signs!
            if (pu - 1 >= f.u0 && pu - 1 < f.u1 && (data[f.idx(pu - 1, pv)] ?? 255) > 175) {
              border2d[rowOff + (pu - 1 - f.u0)] = 1;
            }
            if (pu + 1 >= f.u0 && pu + 1 < f.u1 && (data[f.idx(pu + 1, pv)] ?? 255) > 175) {
              border2d[rowOff + (pu + 1 - f.u0)] = 1;
            }
          }
        }
      }
    }
  }

  const shadedRuleCache = new Map<number, boolean>();
  const isShadedRuleV = (v: number, thresh: number): boolean => {
    const key = (v << 9) | thresh;
    const cached = shadedRuleCache.get(key);
    if (cached !== undefined) return cached;
    const ext = Math.max(8, Math.round(ru * 0.6));
    const uLo = Math.max(0, f.u0 - ext);
    const uHi = Math.min(f.uMax - 1, f.u1 + ext);
    if (uHi - uLo < Math.max(ru + 8, 22)) { shadedRuleCache.set(key, false); return false; }
    let covered = 0;
    for (let u = uLo; u <= uHi; u += 1) if ((data[f.idx(u, v)] ?? 255) <= thresh) covered += 1;
    const hit = covered >= (uHi - uLo + 1) * 0.85;
    shadedRuleCache.set(key, hit);
    return hit;
  };

  const isRuleV = (v: number): boolean => {
    if (isShadedBg) return isShadedRuleV(v, ruleThresh);
    let darkRule = 0, checked = 0;
    for (let u = f.u0; u < f.u1; u += 1) {
      if (borderU[u - f.u0] === 1 || isShadedFillU(u - f.u0)) continue;
      checked += 1;
      const idx = f.idx(u, v);
      if ((data[idx] ?? 255) <= SIGN_CHECK_LUMA_THRESHOLD && ctx.ruleFreeMask[idx] === 0) darkRule += 1;
    }
    return checked > 0 && darkRule >= checked * 0.7;
  };

  const topOk = !isRuleV(f.v0);
  const botOk = !isRuleV(f.v1 - 1);
  const bgSamples: number[] = [];
  for (let u = f.u0; u < f.u1; u += 1) {
    if (borderU[u - f.u0] === 1 || isShadedFillU(u - f.u0)) continue;
    if (topOk) bgSamples.push(data[f.idx(u, f.v0)] ?? 255);
    if (botOk) bgSamples.push(data[f.idx(u, f.v1 - 1)] ?? 255);
  }
  const contrastCutoff = computeContrastCutoff(bgSamples, paperLuma);
  const uShaded = new Uint8Array(ru);
  const uLocalCut = new Uint8Array(ru);
  for (let du = 0; du < ru; du += 1) {
    if (isShadedFillU(du) || isShadedBg) {
      uShaded[du] = 1;
      const loc: number[] = [];
      for (let nu = Math.max(0, du - 2); nu <= Math.min(ru - 1, du + 2); nu += 1) {
        if (borderU[nu] === 1) continue;
        const vT = data[f.idx(f.u0 + nu, f.v0)] ?? 255;
        const vB = data[f.idx(f.u0 + nu, f.v1 - 1)] ?? 255;
        if (topOk && vT >= 175) loc.push(vT);
        if (botOk && vB >= 175) loc.push(vB);
      }
      loc.sort((a, b) => a - b);
      const bg = loc.length > 0 ? loc[Math.floor(loc.length * 0.5)]! : uMed[du]!;
      uLocalCut[du] = Math.max(140, Math.min(240, Math.round(bg - 18)));
    }
  }

  const midV0 = f.v0 + Math.floor(rv * 0.15);
  const midV1 = Math.max(midV0 + 1, f.v1 - Math.floor(rv * 0.15));
  const minDashPx = Math.max(3, Math.round(2.0 * f.scaleU));
  const bandV = midV1 - midV0;
  const bandGrid = new Uint8Array(ru * bandV);
  const uHit = new Uint8Array(ru);

  for (let v = midV0; v < midV1; v += 1) {
    const bv = (v - midV0) * ru;
    for (let u = f.u0; u < f.u1; u += 1) {
      const du = u - f.u0;
      if (borderU[du] === 1 || border2d[(v - f.v0) * ru + du] === 1) continue;
      const idx = f.idx(u, v);
      const val = data[idx] ?? 255;
      const isInk = uShaded[du] === 1
        ? val <= uLocalCut[du]! && !isShadedRuleV(v, uLocalCut[du]!)
        : val <= contrastCutoff && ctx.ruleFreeMask[idx] === 1;
      if (isInk && !isHollowCheckboxPixel(data, f, u, v, cbThresh)) bandGrid[bv + du] = 1;
    }
  }
  for (let v = midV0; v < midV1; v += 1) {
    const bv = (v - midV0) * ru;
    for (let du = 0; du < ru; du += 1) {
      if (borderU[du] !== 1 && border2d[(v - f.v0) * ru + du] !== 1) continue;
      const val = data[f.idx(f.u0 + du, v)] ?? 255;
      const cut = uShaded[du] === 1 ? uLocalCut[du]! : contrastCutoff;
      if (val > cut) continue;
      const hasL = (du > 0 && bandGrid[bv + du - 1] === 1) || (du > 1 && bandGrid[bv + du - 2] === 1) || (du > 2 && bandGrid[bv + du - 3] === 1);
      const hasR = (du + 1 < ru && bandGrid[bv + du + 1] === 1) || (du + 2 < ru && bandGrid[bv + du + 2] === 1) || (du + 3 < ru && bandGrid[bv + du + 3] === 1);
      if (hasL && hasR) bandGrid[bv + du] = 1;
    }
  }

  let totalSignPx = 0, maxURun = 0, inkUCount = 0;
  for (let dv = 0; dv < bandV; dv += 1) {
    const bv = dv * ru;
    let run = 0;
    for (let du = 0; du < ru; du += 1) {
      if (bandGrid[bv + du] === 1) {
        totalSignPx += 1;
        uHit[du] = 1;
        if (++run > maxURun) maxURun = run;
      } else run = 0;
    }
  }
  for (let i = 0; i < ru; i += 1) if (uHit[i] === 1) inkUCount += 1;
  if (totalSignPx >= 4 && maxURun >= minDashPx && inkUCount >= minDashPx) return true;

  const minParen = Math.max(5, Math.round(rv * 0.45));
  for (let du = 0; du < ru; du += 1) {
    let vRun = 0;
    for (let dv = 0; dv < bandV; dv += 1) {
      const o = dv * ru + du;
      const hit = bandGrid[o] === 1 || (du + 1 < ru && bandGrid[o + 1] === 1) || (du + 2 < ru && bandGrid[o + 2] === 1);
      if (hit) { if (++vRun >= minParen) return true; } else vRun = 0;
    }
  }
  return false;
}
