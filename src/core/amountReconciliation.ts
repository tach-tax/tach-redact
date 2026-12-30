import {
  asRasterBBox, asUprightBBox, rotateBBoxToUpright, rotateRasterBox, unrotateBBoxFromUpright,
} from './geometry.ts';
import type { AmountRead, DisplayedAmount, UnresolvedSignAmount } from './displayedAmount.ts';
import type { BBox, PageData, PageToken, RotationDegrees } from './types.ts';

/**
 * REDACT-S2 registered, globally optimal, order-preserving 1-to-1 monetary reconciliation.
 * - Transforms rotated/deskewed OCR coordinates into a shared coordinate frame (P1-01).
 * - Enforces strict non-crossing monotone row and column assignment (P0-04).
 * - Preserves frozen obligation counts for removed unresolved amounts (P1-09).
 * - Models burned / missing / sign_mismatch / unresolved_sign as mutually exclusive outcomes (P2-01).
 */

export interface OutputPageTransform {
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly rotationDeg: RotationDegrees;
  readonly skewDeg: number;
  readonly surfaceWidth: number;
  readonly surfaceHeight: number;
}

export interface ReconcileDisplayedAmountsOptions {
  readonly pageTransforms?: ReadonlyMap<number, OutputPageTransform>;
  readonly emittedTokenBoxes?: ReadonlyMap<string, BBox>;
}

export interface AmountReconciliationResult {
  readonly expected: number;
  readonly preserved: number;
  readonly unresolvedSigns: readonly UnresolvedSignAmount[];
  readonly removedUnresolved: readonly UnresolvedSignAmount[];
  readonly mismatches: readonly {
    readonly input: DisplayedAmount;
    readonly reason: 'burned' | 'missing' | 'sign_mismatch' | 'unresolved_sign';
  }[];
}

/** Projects an upright input bounding box into the rebuilt output PDF page coordinate system. */
export function projectUprightBoxToOutput(box: BBox, transform: OutputPageTransform): BBox {
  const raster = unrotateBBoxFromUpright(asUprightBBox(box), transform.pageWidth, transform.pageHeight, transform.rotationDeg);
  let proj: BBox = { x: raster.x, y: raster.y, w: raster.w, h: raster.h };
  if (transform.skewDeg !== 0) {
    const scaleX = transform.surfaceWidth / Math.max(1, transform.pageWidth);
    const scaleY = transform.surfaceHeight / Math.max(1, transform.pageHeight);
    const px = asRasterBBox({ x: raster.x * scaleX, y: raster.y * scaleY, w: raster.w * scaleX, h: raster.h * scaleY });
    const rotated = rotateRasterBox(px, transform.surfaceWidth, transform.surfaceHeight, transform.skewDeg, true);
    const sx = transform.pageWidth / Math.max(1, transform.surfaceWidth);
    const sy = transform.pageHeight / Math.max(1, transform.surfaceHeight);
    proj = { x: rotated.x * sx, y: rotated.y * sy, w: rotated.w * sx, h: rotated.h * sy };
  }
  // burn.ts drawCleanInvisibleTextLayer draws surviving tokens horizontally anchored at (proj.x, baseline = proj.y + proj.h * 0.85).
  if (transform.rotationDeg === 90 || transform.rotationDeg === 270) {
    return { x: proj.x, y: proj.y + proj.h * 0.85 - box.h * 0.85, w: box.w, h: box.h };
  }
  return proj;
}

/** Maps a re-extracted output page back into upright input coordinates (undoing deskew + page rotation). */
export function projectOutputPageToUpright(page: PageData, transform: OutputPageTransform): PageData {
  if (transform.rotationDeg === 0 && transform.skewDeg === 0) return page;
  const swapped = transform.rotationDeg === 90 || transform.rotationDeg === 270;
  const uprightW = swapped ? transform.pageHeight : transform.pageWidth;
  const uprightH = swapped ? transform.pageWidth : transform.pageHeight;
  const scaleX = transform.surfaceWidth / Math.max(1, transform.pageWidth);
  const scaleY = transform.surfaceHeight / Math.max(1, transform.pageHeight);
  const invSx = transform.pageWidth / Math.max(1, transform.surfaceWidth);
  const invSy = transform.pageHeight / Math.max(1, transform.surfaceHeight);

  const tokens: PageToken[] = page.tokens.map((tok) => {
    let raster = asRasterBBox({ x: tok.x, y: tok.y, w: tok.w, h: tok.h });
    if (transform.skewDeg !== 0) {
      const px = asRasterBBox({ x: raster.x * scaleX, y: raster.y * scaleY, w: raster.w * scaleX, h: raster.h * scaleY });
      const unskewed = rotateRasterBox(px, transform.surfaceWidth, transform.surfaceHeight, -transform.skewDeg, false);
      raster = asRasterBBox({
        x: unskewed.x * invSx,
        y: unskewed.y * invSy,
        w: unskewed.w * invSx,
        h: unskewed.h * invSy,
      });
    }
    const up = rotateBBoxToUpright(raster, transform.pageWidth, transform.pageHeight, transform.rotationDeg);
    return {
      ...tok,
      x: up.x,
      y: up.y,
      w: up.w,
      h: up.h,
      fontSize: Math.max(up.h, 6),
    };
  });
  return { ...page, width: uprightW, height: uprightH, tokens };
}

interface PositionedInput {
  readonly idx: number;
  readonly amount: DisplayedAmount;
  readonly box: BBox;
}

type PositionedOutput =
  | { readonly idx: number; readonly kind: 'amount'; readonly amount: DisplayedAmount; readonly page: number; readonly box: BBox }
  | { readonly idx: number; readonly kind: 'unresolvedSign'; readonly unresolved: UnresolvedSignAmount; readonly page: number; readonly box: BBox };

interface RowBand<T extends { readonly box: BBox }> {
  readonly y: number;
  readonly h: number;
  readonly items: T[];
}

function groupIntoRowBands<T extends { readonly box: BBox }>(items: readonly T[]): RowBand<T>[] {
  const sorted = [...items].sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  const bands: RowBand<T>[] = [];
  for (const item of sorted) {
    const cy = item.box.y + item.box.h * 0.5;
    let best: RowBand<T> | undefined;
    let bestDiff = Infinity;
    for (const band of bands) {
      const bandCy = band.y + band.h * 0.5;
      const tol = Math.min(Math.min(band.h, item.box.h) * 0.55, 5);
      const diff = Math.abs(cy - bandCy);
      if (diff <= tol && diff < bestDiff) {
        bestDiff = diff;
        best = band;
      }
    }
    if (best !== undefined) best.items.push(item);
    else bands.push({ y: item.box.y, h: Math.max(item.box.h, 6), items: [item] });
  }
  for (const band of bands) band.items.sort((a, b) => a.box.x - b.box.x || a.box.y - b.box.y);
  bands.sort((a, b) => a.y - b.y);
  return bands;
}

interface MonotoneMatch {
  readonly count: number;
  readonly cost: number;
  readonly pairs: readonly (readonly [number, number])[];
}

function solveMonotoneAssignment(
  n: number,
  m: number,
  edgeCost: (i: number, j: number) => number | undefined,
): MonotoneMatch {
  if (n === 0 || m === 0) return { count: 0, cost: 0, pairs: [] };
  const cols = m + 1;
  const bestCount = new Int32Array((n + 1) * cols);
  const bestCost = new Float64Array((n + 1) * cols);
  const choice = new Uint8Array((n + 1) * cols);

  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      const idx = i * cols + j;
      const skipI = (i - 1) * cols + j;
      const skipJ = i * cols + (j - 1);
      let cCount = bestCount[skipI]!;
      let cCost = bestCost[skipI]!;
      let cCode = 0;

      const jCount = bestCount[skipJ]!;
      const jCost = bestCost[skipJ]!;
      if (jCount > cCount || (jCount === cCount && jCost < cCost)) {
        cCount = jCount;
        cCost = jCost;
        cCode = 1;
      }

      const w = edgeCost(i - 1, j - 1);
      if (w !== undefined) {
        const diag = (i - 1) * cols + (j - 1);
        const mCount = bestCount[diag]! + 1;
        const mCost = bestCost[diag]! + w;
        if (mCount > cCount || (mCount === cCount && mCost < cCost)) {
          cCount = mCount;
          cCost = mCost;
          cCode = 2;
        }
      }

      bestCount[idx] = cCount;
      bestCost[idx] = cCost;
      choice[idx] = cCode;
    }
  }

  const pairs: [number, number][] = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const c = choice[i * cols + j]!;
    if (c === 2) {
      pairs.push([i - 1, j - 1]);
      i -= 1;
      j -= 1;
    } else if (c === 0) {
      i -= 1;
    } else {
      j -= 1;
    }
  }
  pairs.reverse();
  return { count: bestCount[n * cols + m]!, cost: bestCost[n * cols + m]!, pairs };
}

function pairDistance(inBox: BBox, outBox: BBox): number | undefined {
  const maxDy = Math.min(Math.max(inBox.h * 1.4, 12), 16);
  const maxDx = Math.max(inBox.w * 1.5, 95);
  const dx = Math.abs(outBox.x - inBox.x);
  const dy = Math.abs(outBox.y - inBox.y);
  if (dy > maxDy || dx > maxDx) return undefined;
  return dx + dy * 4;
}

/**
 * Reconciles frozen input `AmountRead` obligations against output `AmountRead` observations:
 * 1. Projects input boxes through optional `pageTransforms` into the output coordinate frame.
 * 2. Matches row bands monotonically in Y, and amounts within each row monotonically in X (zero crossings).
 * 3. Compares signed cents ONLY after positional identity is established.
 */
export function reconcileDisplayedAmounts(
  inputReads: readonly AmountRead[],
  outputReads: readonly AmountRead[],
  burnedKeys: ReadonlySet<string>,
  occludedKeys?: ReadonlySet<string>,
  options?: ReconcileDisplayedAmountsOptions,
): AmountReconciliationResult {
  const unresolvedSigns: UnresolvedSignAmount[] = [];
  const removedUnresolved: UnresolvedSignAmount[] = [];
  const mismatches: { readonly input: DisplayedAmount; readonly reason: 'burned' | 'missing' | 'sign_mismatch' | 'unresolved_sign' }[] = [];

  const outSlots: PositionedOutput[] = outputReads.map((r, idx) =>
    r.kind === 'amount'
      ? { idx, kind: 'amount', amount: r.amount, page: r.amount.page, box: r.amount.coreBBox }
      : { idx, kind: 'unresolvedSign', unresolved: r, page: r.page, box: r.coreBBox },
  );

  const expected = inputReads.length;
  let preserved = 0;
  const activeInputs: PositionedInput[] = [];

  for (const read of inputReads) {
    if (read.kind === 'unresolvedSign') {
      const wasRemoved = read.glyphKeys.some((k) => burnedKeys.has(k) || occludedKeys?.has(k) === true);
      if (wasRemoved) removedUnresolved.push(read);
      else unresolvedSigns.push(read);
      continue;
    }
    const amt = read.amount;
    if (amt.glyphs.some((k) => burnedKeys.has(k) || occludedKeys?.has(k) === true)) {
      mismatches.push({ input: amt, reason: 'burned' });
      continue;
    }
    const emittedCore =
      options?.emittedTokenBoxes?.get(amt.glyphs[amt.glyphs.length - 1]!) ??
      options?.emittedTokenBoxes?.get(amt.glyphs[0]!);
    const xform = options?.pageTransforms?.get(amt.page);
    const box = emittedCore ?? (xform !== undefined ? projectUprightBoxToOutput(amt.coreBBox, xform) : amt.coreBBox);
    activeInputs.push({ idx: activeInputs.length, amount: amt, box });
  }

  const inByPage = new Map<number, PositionedInput[]>();
  for (const inp of activeInputs) {
    const list = inByPage.get(inp.amount.page);
    if (list !== undefined) list.push(inp);
    else inByPage.set(inp.amount.page, [inp]);
  }
  const outByPage = new Map<number, PositionedOutput[]>();
  for (const out of outSlots) {
    const list = outByPage.get(out.page);
    if (list !== undefined) list.push(out);
    else outByPage.set(out.page, [out]);
  }

  const matchedOutForIn = new Map<number, PositionedOutput>();

  for (const [page, pageIns] of inByPage) {
    const pageOuts = outByPage.get(page) ?? [];
    if (pageOuts.length === 0) continue;

    const inBands = groupIntoRowBands(pageIns);
    const outBands = groupIntoRowBands(pageOuts);
    const rowCache = new Map<string, MonotoneMatch>();

    const getRowMatch = (ri: number, rj: number): MonotoneMatch => {
      const key = `${ri}:${rj}`;
      const cached = rowCache.get(key);
      if (cached !== undefined) return cached;
      const ib = inBands[ri]!;
      const ob = outBands[rj]!;
      const res = solveMonotoneAssignment(ib.items.length, ob.items.length, (a, b) =>
        pairDistance(ib.items[a]!.box, ob.items[b]!.box),
      );
      rowCache.set(key, res);
      return res;
    };

    const R = inBands.length;
    const C = outBands.length;
    const cols = C + 1;
    const dpCount = new Int32Array((R + 1) * cols);
    const dpCost = new Float64Array((R + 1) * cols);
    const dpChoice = new Uint8Array((R + 1) * cols);

    for (let ri = 1; ri <= R; ri += 1) {
      for (let rj = 1; rj <= C; rj += 1) {
        const idx = ri * cols + rj;
        let bestCnt = dpCount[(ri - 1) * cols + rj]!;
        let bestCst = dpCost[(ri - 1) * cols + rj]!;
        let code = 0;

        const skipJ = ri * cols + (rj - 1);
        if (dpCount[skipJ]! > bestCnt || (dpCount[skipJ]! === bestCnt && dpCost[skipJ]! < bestCst)) {
          bestCnt = dpCount[skipJ]!;
          bestCst = dpCost[skipJ]!;
          code = 1;
        }

        const rm = getRowMatch(ri - 1, rj - 1);
        if (rm.count > 0) {
          const diag = (ri - 1) * cols + (rj - 1);
          const mCnt = dpCount[diag]! + rm.count;
          const mCst = dpCost[diag]! + rm.cost;
          if (mCnt > bestCnt || (mCnt === bestCnt && mCst < bestCst)) {
            bestCnt = mCnt;
            bestCst = mCst;
            code = 2;
          }
        }

        dpCount[idx] = bestCnt;
        dpCost[idx] = bestCst;
        dpChoice[idx] = code;
      }
    }

    let ri = R;
    let rj = C;
    while (ri > 0 && rj > 0) {
      const c = dpChoice[ri * cols + rj]!;
      if (c === 2) {
        const ib = inBands[ri - 1]!;
        const ob = outBands[rj - 1]!;
        const rm = getRowMatch(ri - 1, rj - 1);
        for (const [ai, bj] of rm.pairs) matchedOutForIn.set(ib.items[ai]!.idx, ob.items[bj]!);
        ri -= 1;
        rj -= 1;
      } else if (c === 0) {
        ri -= 1;
      } else {
        rj -= 1;
      }
    }
  }

  for (const inp of activeInputs) {
    const slot = matchedOutForIn.get(inp.idx);
    if (slot === undefined) {
      mismatches.push({ input: inp.amount, reason: 'missing' });
      continue;
    }
    if (slot.kind === 'unresolvedSign') {
      unresolvedSigns.push(slot.unresolved);
      mismatches.push({ input: inp.amount, reason: 'unresolved_sign' });
      continue;
    }
    const cand = slot.amount;
    if (cand.cents === inp.amount.cents) {
      preserved += 1;
    } else if (Math.abs(cand.cents) === Math.abs(inp.amount.cents)) {
      mismatches.push({ input: inp.amount, reason: 'sign_mismatch' });
    } else {
      mismatches.push({ input: inp.amount, reason: 'missing' });
    }
  }

  return { expected, preserved, unresolvedSigns, removedUnresolved, mismatches };
}
