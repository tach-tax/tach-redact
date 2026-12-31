import type { SurvivingToken } from './document.ts';
import {
  extractSurvivingAmountReads,
  type DisplayedAmount,
  type SurvivingAmountEntry,
} from './displayedAmount.ts';
import type { FormManifest } from './formManifests.ts';
import { bboxOverlapArea, bboxUnion } from './geometry.ts';
import {
  discoverManifestAnchors,
  GENERIC_VALUE_COL_HEADER_RE,
  isMalformedMoneyCandidate,
  type ManifestAnchor,
} from './manifestAnchors.ts';
import { normalizeMoneySignText } from './moneySyntax.ts';
import type { BBox, RuleSegment } from './types.ts';

/**
 * REDACT-S3 two-dimensional manifest cell partitioning & amount ownership resolution:
 * - Meaningful core containment (>= 65% + core center inside cell, P0-05)
 * - Row-level multi-column payroll/summary ownership (P0-08)
 * - Right-aligned amount preservation without silent blanking (P1-11)
 * - Unparsed/malformed money and orphaned sign-currency checks independent of parsed count (P0-01, P1-12)
 */

export interface AtomicAmount {
  readonly read: DisplayedAmount;
  readonly tokens: readonly SurvivingToken[];
  readonly text: string;
  readonly bounds: BBox;
  readonly coreBounds: BBox;
}

export interface PartitionedCell {
  readonly anchor: ManifestAnchor;
  readonly cell: BBox;
  readonly amounts: AtomicAmount[];
  crossingConflict: boolean;
  unresolvedSignConflict: boolean;
  competingSummaryConflict: boolean;
  malformedMoneyConflict: boolean;
}

const ORPHAN_CURRENCY_SIGN_RE = /^(?:-\$|\$-|\(\$|[$]\(|-US\$|US\$-|\(US\$|US\$\(|-USD|USD-|\(USD|USD\()$/i;
const ENTITY_ANYWHERE_RE =
  /\b(?:llc|inc|corp|corporation|ltd|lp|llp|reit|etf|n\.a\.|f\.s\.b\.|holdings|logistics|athletics|administrators|technologies|industries|properties|realty|class\s+[a-z0-9]+|series\s+[a-z0-9]+|advisers|advisors|(?:index|mutual|bond|money\s+market|stock\s+market|equity|growth|income)\s+fund|tax[\s_-]+free\s+(?:income|bond|fund|municipal|muni|portfolio)|municipal|muni)\b/i;
const ENTITY_TAIL_RE = /\b(?:company|corp|inc|llc|ltd|lp|llp|group)\s*$/i;
const PROPER_ENTITY_TAIL_RE = /\b(?:[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\s+(?:Bank|Center|Supply|Xpress|Portfolio|Index|Processing)|Co\.)\s*$|^Home State$/;
const COMPARATIVE_NON_CURRENT_COL_RE = /\b(?:prior|previous|last|preceding|est(?:imated)?)\s*(?:tax\s+|calendar\s+)?year\b|\b(?:prior|previous|last)\b/i;
const NON_TABULAR_ADDRESS_OR_LOC_RE =
  /^\[REDACTED:|^[A-Z][A-Za-z .'-]+,\s*[A-Z]{2}\s+\d{5}(?:-\d{4})?$|\b(?:acct\.?|account|control)\s+(?:type|number|no\.?|id|holder|owner|status)\b|\b(?:payer|employer|filer|lender|recipient|employee|borrower)(?:['’]s|s)?\s+(?:name|tin|ssn|ein|address|id|street|city)\b|\b(?:street\s+address|city\s+or\s+town|zip\s+code|fatca\s+filing)\b/i;

function pointInBox(x: number, y: number, b: BBox): boolean {
  return x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
}

function isNonTabularLeftEntity(label: string): boolean {
  const raw = label.trim();
  const clean = raw.replace(/[():.,/&'-]+/g, ' ').trim();
  if (clean.length === 0) return true;
  if (NON_TABULAR_ADDRESS_OR_LOC_RE.test(raw)) return true;
  return ENTITY_ANYWHERE_RE.test(clean) || ENTITY_TAIL_RE.test(clean) || PROPER_ENTITY_TAIL_RE.test(raw);
}

function isNonCurrentYearHeader(label: string, docTaxYear?: string): boolean {
  const clean = label.trim();
  if (COMPARATIVE_NON_CURRENT_COL_RE.test(clean)) return true;
  if (docTaxYear !== undefined && /^(?:19|20)\d{2}$/.test(clean) && clean !== docTaxYear) return true;
  return false;
}

/** Structural table value-column header detection (zero amounts on header row, supports single-row & multi-row). */
function isTableValueColumnHeader(
  a: ManifestAnchor,
  anchors: readonly ManifestAnchor[],
  allAmounts: readonly AtomicAmount[],
  docTaxYear?: string,
): boolean {
  if (a.spec.box !== '__caption__') return false;
  const label = a.spec.label.trim();
  if (isNonCurrentYearHeader(label, docTaxYear)) return false;
  if (allAmounts.some((amt) => Math.abs(amt.bounds.y - a.y) <= Math.max(a.h, amt.bounds.h, 10))) return false;
  if (anchors.some((b) => b.spec.box !== '__caption__' && Math.abs(b.y - a.y) <= Math.max(a.h, b.h, 10))) return false;
  if (GENERIC_VALUE_COL_HEADER_RE.test(label)) return true;
  const leftManifestBelow = anchors.filter((b) => b.spec.box !== '__caption__' && b.x + 12 < a.x && b.y > a.y + 2 && b.y - a.labelBottom <= 140);
  if (leftManifestBelow.length < 2) return false;
  const alignedRows = leftManifestBelow.filter((b) => {
    const rowAmts = allAmounts.filter((amt) => Math.abs(amt.bounds.y - b.y) <= Math.max(b.h, amt.bounds.h, 10));
    const underCol = rowAmts.some((amt) => amt.bounds.x + amt.bounds.w >= a.x - 16 && amt.bounds.x <= a.labelRight + 24);
    const closerAmt = rowAmts.some((amt) => amt.bounds.x > b.labelRight - 4 && amt.bounds.x + amt.bounds.w < a.x - 16);
    return underCol && !closerAmt;
  });
  if (alignedRows.length < 2) return false;
  return !anchors.some((h) => h !== a && h.spec.box === '__caption__' && Math.abs(h.y - a.y) <= Math.max(a.h, 10) && h.x > leftManifestBelow[0]!.x + 12 && h.x < a.x - 12);
}

/** Finds non-current-year comparative column x-bands (e.g. `2024` or `Prior year` beside `2025` on a 2025 form, Astra P0-10). */
function detectExcludedComparativeColumns(
  rows: readonly (readonly SurvivingToken[])[],
  anchors: readonly ManifestAnchor[],
  allAmounts: readonly AtomicAmount[],
  regionBounds: BBox,
  docTaxYear?: string,
  rules?: readonly RuleSegment[],
): readonly { readonly xMin: number; readonly xMax: number; readonly yStart: number }[] {
  const excluded: { readonly xMin: number; readonly xMax: number; readonly yStart: number }[] = [];
  for (const row of rows) {
    if (row.length === 0) continue;
    const rowY = Math.min(...row.map((t) => t.rect.y)), rowH = Math.max(...row.map((t) => t.rect.h), 8);
    if (allAmounts.some((amt) => Math.abs(amt.bounds.y - rowY) <= Math.max(rowH, amt.bounds.h, 10))) continue;
    if (anchors.some((b) => b.spec.box !== '__caption__' && Math.abs(b.y - rowY) <= Math.max(rowH, b.h, 10))) continue;
    const segs: SurvivingToken[][] = [[row[0]!]];
    for (let i = 1; i < row.length; i += 1) {
      const prev = row[i - 1]!, cur = row[i]!;
      if (cur.rect.x - (prev.rect.x + prev.rect.w) >= Math.max(prev.rect.h * 1.4, 14)) segs.push([cur]);
      else segs[segs.length - 1]!.push(cur);
    }
    const hdrs = segs.map((sg) => ({ text: sg.map((t) => t.text).join(' ').trim(), x: sg[0]!.rect.x, xEnd: sg[sg.length - 1]!.rect.x + sg[sg.length - 1]!.rect.w }));
    if (!hdrs.some((h) => isNonCurrentYearHeader(h.text, docTaxYear))) continue;
    if (!anchors.some((b) => b.spec.box !== '__caption__' && b.y > rowY + 2 && b.y - (rowY + rowH) <= 140)) continue;
    for (let hi = 0; hi < hdrs.length; hi += 1) {
      const h = hdrs[hi]!;
      if (!isNonCurrentYearHeader(h.text, docTaxYear)) continue;
      let xMin = hi > 0 ? (hdrs[hi - 1]!.xEnd + h.x) * 0.5 : Math.max(regionBounds.x, h.x - 40);
      let xMax = hi + 1 < hdrs.length ? (h.xEnd + hdrs[hi + 1]!.x) * 0.5 : regionBounds.x + regionBounds.w;
      if (rules && rules.length > 0) {
        const leftV = rules.filter((r) => r.orientation === 'v' && r.pos <= h.x + 2 && r.pos >= xMin - 20 && r.end >= rowY + rowH).sort((a, b) => b.pos - a.pos)[0];
        if (leftV !== undefined) xMin = leftV.pos;
        const rightV = rules.filter((r) => r.orientation === 'v' && r.pos >= h.xEnd - 2 && r.pos <= xMax + 20 && r.end >= rowY + rowH).sort((a, b) => a.pos - b.pos)[0];
        if (rightV !== undefined) xMax = rightV.pos;
      }
      excluded.push({ xMin, xMax, yStart: rowY + rowH });
    }
  }
  return excluded;
}

export function partitionPageIntoCells(
  anchors: readonly ManifestAnchor[],
  regionBounds: BBox,
  allAmounts: readonly AtomicAmount[] = [],
  docTaxYear?: string,
  rules?: readonly RuleSegment[],
): PartitionedCell[] {
  const minX = regionBounds.x, minY = regionBounds.y, maxX = regionBounds.x + regionBounds.w, maxY = regionBounds.y + regionBounds.h;
  const activeAnchors = anchors.filter((a) => !isTableValueColumnHeader(a, anchors, allAmounts, docTaxYear));
  const tentative = activeAnchors.map((a) => {
    let bottom = Math.min(maxY, a.labelBottom + Math.max(a.h * 4.5, 42));
    for (const b of activeAnchors) {
      if (b === a || b.y <= a.y + 4) continue;
      if (b.labelRight > a.x - 6 && b.x < Math.max(a.labelRight, a.x + 45)) bottom = Math.min(bottom, b.y - 2);
    }
    if (rules && rules.length > 0) {
      for (const r of rules) {
        if (r.orientation === 'h' && r.pos > a.labelBottom + 1 && r.pos < bottom && r.start <= a.x + 24 && r.end >= a.labelRight - 10) {
          bottom = Math.min(bottom, r.pos - 0.5);
        }
      }
    }
    return { anchor: a, top: Math.max(minY, a.y - 1), bottom: Math.max(a.labelBottom, bottom), left: Math.max(minX, a.x - 6), right: maxX };
  });
  for (const c of tentative) {
    let right = maxX;
    for (const other of tentative) {
      if (other !== c && other.anchor.x > c.anchor.x + 12 && other.top < c.bottom && other.bottom > c.top) right = Math.min(right, other.anchor.x - 4);
    }
    c.right = Math.max(c.left + 8, right);
  }
  return tentative.map((c) => ({
    anchor: c.anchor,
    cell: { x: c.left, y: c.top, w: Math.max(1, c.right - c.left), h: Math.max(1, c.bottom - c.top) },
    amounts: [],
    crossingConflict: false,
    unresolvedSignConflict: false,
    competingSummaryConflict: false,
    malformedMoneyConflict: false,
  }));
}

/**
 * Resolves all manifest cells and atomic signed amounts within one form-instance region.
 */
function tokenCenterInBox(t: SurvivingToken, b: BBox): boolean {
  return pointInBox(t.rect.x + t.rect.w * 0.5, t.rect.y + t.rect.h * 0.5, b);
}

export function resolveManifestCells(
  regionTokens: readonly SurvivingToken[],
  rows: readonly (readonly SurvivingToken[])[],
  manifest: FormManifest,
  pageIndex: number,
  pageWidth: number,
  pageHeight: number,
  regionBounds: BBox,
  ocrUsed: boolean,
  pageCanonicalReads?: readonly SurvivingAmountEntry[],
  docTaxYear?: string,
  rules?: readonly RuleSegment[],
): readonly PartitionedCell[] {
  const canonicalReads =
    pageCanonicalReads ?? extractSurvivingAmountReads(regionTokens, pageIndex, pageWidth, pageHeight, ocrUsed, rules);
  const canonicalTokenIds = new Set<number>();
  for (const e of canonicalReads) {
    if (e.tokens.some((t) => tokenCenterInBox(t, regionBounds))) {
      for (const t of e.tokens) canonicalTokenIds.add(t.id);
    }
  }
  const anchors = discoverManifestAnchors(rows, manifest.boxes, ocrUsed, canonicalTokenIds);
  const allLabelIds = new Set<number>();
  for (const a of anchors) for (const id of a.labelTokenIds) allLabelIds.add(id);

  const nonLabelTokens = regionTokens.filter((t) => !allLabelIds.has(t.id));
  const parsedTokenIds = new Set<number>();
  const allAmounts: AtomicAmount[] = [];
  const unresolvedSignBounds: BBox[] = [];
  const straddlingRegionBounds: BBox[] = [];

  for (const entry of canonicalReads) {
    const insideCount = entry.tokens.filter((t) => tokenCenterInBox(t, regionBounds)).length;
    if (insideCount === 0) continue;
    if (insideCount < entry.tokens.length) {
      // Astra P0-13: expression straddles a multi-form partition boundary (e.g. `-` left of x=318, `$1,250.00` right)!
      for (const t of entry.tokens) if (tokenCenterInBox(t, regionBounds)) parsedTokenIds.add(t.id);
      const b = entry.kind === 'unresolvedSign' ? entry.unresolved.bbox : entry.read.bbox;
      straddlingRegionBounds.push(b);
      continue;
    }
    if (entry.tokens.some((t) => allLabelIds.has(t.id))) continue;
    for (const t of entry.tokens) parsedTokenIds.add(t.id);
    if (entry.kind === 'unresolvedSign') {
      unresolvedSignBounds.push(entry.unresolved.bbox);
      continue;
    }
    allAmounts.push({
      read: entry.read,
      tokens: entry.tokens,
      text: entry.tokens.map((t) => t.text).join(' '),
      bounds: entry.tokens.length === 1 ? entry.tokens[0]!.rect : bboxUnion(entry.tokens.map((t) => t.rect)),
      coreBounds: entry.read.coreBBox,
    });
  }

  const excludedCols = detectExcludedComparativeColumns(rows, anchors, allAmounts, regionBounds, docTaxYear, rules);
  const isInExcludedCol = (b: BBox): boolean => {
    const cx = b.x + b.w * 0.5;
    return excludedCols.some((ec) => b.y >= ec.yStart - 2 && cx >= ec.xMin && cx <= ec.xMax);
  };
  const cells = partitionPageIntoCells(anchors, regionBounds, allAmounts, docTaxYear, rules);

  for (const b of straddlingRegionBounds) {
    for (const c of cells) {
      if (bboxOverlapArea(b, c.cell) > 0) c.crossingConflict = true;
    }
  }

  const hasCompetingSummaryRow = (amt: AtomicAmount, c: PartitionedCell): boolean => {
    const rowMidY = amt.bounds.y + amt.bounds.h * 0.5;
    if (amt.bounds.y < c.anchor.labelBottom) return false;
    return anchors.some((cap) => {
      if (cap === c.anchor || cap.x >= c.cell.x) return false;
      if (Math.abs(cap.y + cap.h * 0.5 - rowMidY) > Math.max(amt.bounds.h, 10)) return false;
      if (cap.spec.box === '__caption__') {
        const insideLeftManifestCell = cells.some(
          (mc) => mc.anchor.spec.box !== '__caption__' && mc.anchor.y < cap.y && pointInBox(cap.x + 2, cap.y + cap.h * 0.5, mc.cell),
        );
        if (insideLeftManifestCell) return false;
      }
      const hasLeftRowAmount = allAmounts.some(
        (other) =>
          other !== amt &&
          Math.abs(other.bounds.y + other.bounds.h * 0.5 - rowMidY) <= Math.max(amt.bounds.h, 10) &&
          other.bounds.x >= cap.labelRight - 2 &&
          other.bounds.x < c.cell.x,
      );
      if (cap.spec.box === '__caption__' && !hasLeftRowAmount && isNonTabularLeftEntity(cap.spec.label)) return false;
      if (cap.spec.box !== '__caption__' && hasLeftRowAmount) return false;
      return true;
    });
  };

  // Foreign right column check (P1-11): only reject when an intervening caption exists on the same row
  // (never discard legitimate right-aligned amounts in open cells solely by horizontal distance!).
  const hasInterveningRightCaption = (amt: AtomicAmount, c: PartitionedCell): boolean => {
    if (amt.bounds.x <= c.anchor.labelRight + 24) return false;
    const rowMidY = amt.bounds.y + amt.bounds.h * 0.5;
    return nonLabelTokens.some(
      (t) =>
        !parsedTokenIds.has(t.id) &&
        /\p{L}/u.test(t.text) &&
        !/^(?:usd|dollars?)$/i.test(t.text.trim()) &&
        Math.abs(t.rect.y + t.rect.h * 0.5 - rowMidY) <= Math.max(amt.bounds.h, 10) &&
        t.rect.x >= c.anchor.labelRight + 12 &&
        t.rect.x + t.rect.w <= amt.bounds.x + 4,
    );
  };

  for (const b of unresolvedSignBounds) {
    if (isInExcludedCol(b)) continue;
    const area = Math.max(1, b.w * b.h);
    const cx = b.x + b.w * 0.5;
    const cy = b.y + b.h * 0.5;
    const hits = cells.filter(
      (c) => (bboxOverlapArea(b, c.cell) / area >= 0.15 && b.y + b.h > c.anchor.y + 1) || pointInBox(cx, cy, c.cell),
    );
    for (const c of hits) c.unresolvedSignConflict = true;
  }

  // Assign amounts requiring meaningful core containment + consistent token ownership (P0-05).
  for (const amt of allAmounts) {
    if (isInExcludedCol(amt.bounds)) continue;
    const area = Math.max(1, amt.bounds.w * amt.bounds.h);
    const coreArea = Math.max(1, amt.coreBounds.w * amt.coreBounds.h);
    const coreCx = amt.coreBounds.x + amt.coreBounds.w * 0.5;
    const coreCy = amt.coreBounds.y + amt.coreBounds.h * 0.5;

    const overlapping = cells.filter(
      (c) => bboxOverlapArea(amt.bounds, c.cell) / area >= 0.15 && amt.bounds.y + amt.bounds.h > c.anchor.y + 1,
    );
    const tokenCells = new Set<PartitionedCell>();
    for (const t of amt.tokens) {
      const tc = cells.find((c) => pointInBox(t.rect.x + t.rect.w * 0.5, t.rect.y + t.rect.h * 0.5, c.cell));
      if (tc !== undefined) tokenCells.add(tc);
    }

    if (overlapping.length > 1 || tokenCells.size > 1) {
      for (const c of new Set([...overlapping, ...tokenCells])) c.crossingConflict = true;
      continue;
    }

    const candidate = overlapping.length === 1 ? overlapping[0]! : cells.find((c) => pointInBox(coreCx, coreCy, c.cell));
    if (candidate === undefined) continue;

    // Meaningful core containment: core center must lie inside cell AND >= 65% of core area must be contained!
    const coreInside =
      pointInBox(coreCx, coreCy, candidate.cell) &&
      bboxOverlapArea(amt.coreBounds, candidate.cell) / coreArea >= 0.65;
    if (!coreInside) {
      // Marginal overlap strictly inside cell body -> unresolved straddle, NEVER positive ownership (P0-05).
      if (overlapping.length === 1) candidate.crossingConflict = true;
      continue;
    }

    if (hasInterveningRightCaption(amt, candidate)) {
      candidate.competingSummaryConflict = true;
      continue;
    }
    if (hasCompetingSummaryRow(amt, candidate)) {
      candidate.competingSummaryConflict = true;
      continue;
    }
    candidate.amounts.push(amt);
  }

  // Post-assignment cell invariants: pre-printed `$` attachment (Opus P1-2/Astra P1-04),
  // wide detached `-`/`(` sign check (Astra P0-08), split fractional digit check (Astra P0-10), & malformed money.
  for (const c of cells) {
    const cellUnparsed = nonLabelTokens.filter((t) => !parsedTokenIds.has(t.id) && tokenCenterInBox(t, c.cell));

    // Attach lone pre-printed `$` inside a cell with a single unsigned amount on the same row (no intervening caption/sign).
    if (c.amounts.length === 1) {
      const only = c.amounts[0]!;
      if (!only.text.includes('$')) {
        const rowMidY = only.bounds.y + only.bounds.h * 0.5;
        const bareDollars = cellUnparsed.filter(
          (t) =>
            t.text.trim() === '$' &&
            Math.abs(t.rect.y + t.rect.h * 0.5 - rowMidY) <= Math.max(only.bounds.h, 10) &&
            t.rect.x + t.rect.w <= only.bounds.x + 2,
        );
        if (bareDollars.length === 1) {
          const dTok = bareDollars[0]!;
          const intervening = cellUnparsed.some(
            (t) =>
              t.id !== dTok.id &&
              Math.abs(t.rect.y + t.rect.h * 0.5 - rowMidY) <= Math.max(only.bounds.h, 10) &&
              t.rect.x >= dTok.rect.x + dTok.rect.w - 2 &&
              t.rect.x + t.rect.w <= only.bounds.x + 2,
          );
          if (!intervening) {
            const combinedToks = [dTok, ...only.tokens];
            c.amounts[0] = {
              read: only.read,
              tokens: combinedToks,
              text: combinedToks.map((t) => t.text).join(' '),
              bounds: bboxUnion(combinedToks.map((t) => t.rect)),
              coreBounds: only.coreBounds,
            };
            parsedTokenIds.add(dTok.id);
          }
        }
      }
    }

    for (const t of cellUnparsed) {
      if (parsedTokenIds.has(t.id)) continue;
      const norm = normalizeMoneySignText(t.text.trim());
      if (ORPHAN_CURRENCY_SIGN_RE.test(norm)) {
        c.unresolvedSignConflict = true;
      } else if (isMalformedMoneyCandidate(t.text)) {
        c.malformedMoneyConflict = true;
      } else if ((norm === '-' || norm === '(' || norm === ')' || norm === '<' || norm === '>') && c.amounts.length > 0) {
        // Unconsumed standalone `-`/`(` left OR `-`/`)` right of an unsigned amount on same row inside cell!
        const tMidY = t.rect.y + t.rect.h * 0.5;
        const hitsAmt = c.amounts.some((a) => {
          if (a.read.sign.kind === 'negative') return false;
          if (Math.abs(a.bounds.y + a.bounds.h * 0.5 - tMidY) > Math.max(a.bounds.h, 10)) return false;
          const isLeft = (norm === '-' || norm === '(' || norm === '<') && t.rect.x + t.rect.w <= a.bounds.x + 2;
          const isRight = (norm === '-' || norm === ')' || norm === '>') && t.rect.x >= a.bounds.x + a.bounds.w - 2;
          if (!isLeft && !isRight) return false;
          const loX = isLeft ? t.rect.x + t.rect.w : a.bounds.x + a.bounds.w;
          const hiX = isLeft ? a.bounds.x : t.rect.x;
          return !cellUnparsed.some(
            (m) =>
              m.id !== t.id &&
              /\p{L}/u.test(m.text) &&
              Math.abs(m.rect.y + m.rect.h * 0.5 - tMidY) <= Math.max(a.bounds.h, 10) &&
              m.rect.x >= loX &&
              m.rect.x + m.rect.w <= hiX,
          );
        });
        if (hitsAmt) c.unresolvedSignConflict = true;
      } else if (/^\d$/.test(norm) && c.amounts.length > 0) {
        // Astra P0-10: unparsed single digit immediately right of a 1-decimal amount (`$1,250.5` + `9`)!
        const tMidY = t.rect.y + t.rect.h * 0.5;
        const splitCents = c.amounts.some(
          (a) =>
            /\.\d$/.test(a.text.trim()) &&
            Math.abs(a.bounds.y + a.bounds.h * 0.5 - tMidY) <= Math.max(a.bounds.h, 10) &&
            t.rect.x - (a.bounds.x + a.bounds.w) >= -2 &&
            t.rect.x - (a.bounds.x + a.bounds.w) <= 15,
        );
        if (splitCents) c.malformedMoneyConflict = true;
      }
    }
  }

  return cells;
}
