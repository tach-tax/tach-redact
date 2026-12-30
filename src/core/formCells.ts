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
import type { BBox } from './types.ts';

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

const ORPHAN_CURRENCY_SIGN_RE = /^(?:-\$|\$-|\(\$|[$]\()$/;
const ENTITY_ANYWHERE_RE =
  /\b(?:llc|inc|corp|corporation|ltd|lp|llp|fund|portfolio|reit|etf|credit\s+union|partners|holdings|logistics|athletics|administrators|processing|solutions|technologies|industries|association|foundation|properties|realty|mortgage|supply|xpress|express|center|centre|clinic|class\s+[a-z0-9]+|series\s+[a-z0-9]+|shares|advisers|advisors|tax\s+free|tax_free|municipal|muni)\b/i;
const ENTITY_TAIL_RE = /\b(?:co|company|services|systems|more|group|bank|trust|index)\s*$/i;
const SUMMARY_HEAD_RE =
  /\b(?:totals?|subtotal|grand_total|net|gross|ytd|year_to_date|take_home|amount_due|summary|balance|deductions?|earnings?|contributions?|withholdings?|withholding|refund|current|prior|tax(?:es)?|withheld|pretax|pre_tax|post_tax|after_tax|overtime|voluntary|additional|insurance|regular|bonus|deferred|commission|severance|vacation|sick|pto|holiday|reimbursement|stipend|allowance|direct_deposit|401k|social_security|medicare|retirement|pension|savings|checking|hsa|fsa|roth)\b/i;
const SUMMARY_NOUN_RE =
  /^(?:totals?|subtotal|grand_total|net|gross|ytd|year_to_date|take_home|amount_due|amount|due|summary|balance|pay|payroll|wages?|tips|salar(?:y|ies)|income|comp(?:ensation)?|tax(?:es|able)?|withhold(?:ing|ings|held)|withheld|deductions?|earnings?|contributions?|benefits?|check|direct|deposit|direct_deposit|stock|company|fica|medicare|oasdi|social_security|health|life|insurance|pretax|pre_tax|post_tax|after_tax|before|after|post|other|overtime|voluntary|additional|less|paid|hours|roth|fsa|hsa|unemployment|disability|medical|dental|vision|401k|refund|period|current|prior|federal|state|local|year|regular|statutory|employee|employer|bonus|deferred|commission|severance|vacation|sick|pto|holiday|reimbursement|stipend|allowance)$/i;

function pointInBox(x: number, y: number, b: BBox): boolean {
  return x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
}

export function isSummaryRowCaption(label: string): boolean {
  const clean = label.replace(/401\s*\(\s*k\s*\)/gi, '401k').replace(/[():.,/&'-]+/g, ' ').trim();
  if (clean.length === 0 || ENTITY_ANYWHERE_RE.test(clean) || ENTITY_TAIL_RE.test(clean)) return false;
  const norm = clean.replace(
    /\b(?:social\s+security|direct\s+deposit|pre\s+tax|post\s+tax|after\s+tax|year\s+to\s+date|take\s+home|grand\s+total|amount\s+due)\b/gi,
    (m) => m.toLowerCase().replace(/\s+/g, '_'),
  );
  const words = norm.split(/\s+/);
  if (/^(?:take_home|year_to_date|amount_due|grand_total)\b/i.test(norm)) return true;
  if (words.length === 1) return SUMMARY_HEAD_RE.test(norm);
  return SUMMARY_HEAD_RE.test(norm) && words.filter((w) => SUMMARY_NOUN_RE.test(w)).length >= 2;
}

/** Partitions a region into non-overlapping 2D box cells BEFORE any amount filtering. */
function isTableValueColumnHeader(a: ManifestAnchor, anchors: readonly ManifestAnchor[]): boolean {
  if (a.spec.box !== '__caption__') return false;
  const label = a.spec.label.trim();
  if (GENERIC_VALUE_COL_HEADER_RE.test(label)) return true;
  if (/^(?:total(?:\s+amount)?|amount)$/i.test(label)) {
    const stackedLeftBoxes = anchors.filter(
      (b) =>
        b.spec.box !== '__caption__' &&
        b.x + 12 < a.x &&
        b.y > a.y + 2 &&
        b.y - a.labelBottom <= 140,
    );
    if (stackedLeftBoxes.length >= 2) {
      const hasInterveningHeader = anchors.some(
        (h) =>
          h !== a &&
          h.spec.box === '__caption__' &&
          Math.abs(h.y - a.y) <= Math.max(a.h, 10) &&
          h.x > stackedLeftBoxes[0]!.x + 12 &&
          h.x < a.x - 12,
      );
      if (!hasInterveningHeader) return true;
    }
  }
  return false;
}

export function partitionPageIntoCells(
  anchors: readonly ManifestAnchor[],
  regionBounds: BBox,
): PartitionedCell[] {
  const minX = regionBounds.x;
  const minY = regionBounds.y;
  const maxX = regionBounds.x + regionBounds.w;
  const maxY = regionBounds.y + regionBounds.h;
  const activeAnchors = anchors.filter((a) => !isTableValueColumnHeader(a, anchors));

  const tentative = activeAnchors.map((a) => {
    const colTol = Math.max(a.labelRight - a.x, 45);
    let bottom = Math.min(maxY, a.labelBottom + Math.max(a.h * 4.5, 42));
    for (const b of activeAnchors) {
      if (b === a || b.y <= a.y + 4) continue;
      if (Math.abs(b.x - a.x) <= colTol) bottom = Math.min(bottom, b.y - 2);
    }
    return {
      anchor: a,
      top: Math.max(minY, a.y - 1),
      bottom: Math.max(a.labelBottom, bottom),
      left: Math.max(minX, a.x - 6),
      right: maxX,
    };
  });

  for (const c of tentative) {
    let right = maxX;
    for (const other of tentative) {
      if (other === c || other.anchor.x <= c.anchor.x + 12) continue;
      if (other.top < c.bottom && other.bottom > c.top) right = Math.min(right, other.anchor.x - 4);
    }
    c.right = Math.max(c.left + 8, right);
  }

  for (const c of tentative) {
    for (const other of tentative) {
      if (other === c || other.anchor.x >= c.anchor.x) continue;
      if (other.top < c.bottom && other.bottom > c.top && c.left < other.right) c.left = other.right;
    }
  }

  for (const c of tentative) {
    for (const other of tentative) {
      if (other === c || other.anchor.y <= c.anchor.y + 4) continue;
      if (other.anchor.x >= c.left - 8 && other.anchor.x < c.right) c.bottom = Math.min(c.bottom, other.anchor.y - 2);
    }
    c.bottom = Math.max(c.top + 4, c.bottom);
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
): readonly PartitionedCell[] {
  const anchors = discoverManifestAnchors(rows, manifest.boxes, ocrUsed);
  const cells = partitionPageIntoCells(anchors, regionBounds);
  const allLabelIds = new Set<number>();
  for (const a of anchors) for (const id of a.labelTokenIds) allLabelIds.add(id);

  const nonLabelTokens = regionTokens.filter((t) => !allLabelIds.has(t.id));
  const canonicalReads =
    pageCanonicalReads ?? extractSurvivingAmountReads(regionTokens, pageIndex, pageWidth, pageHeight, ocrUsed);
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

  for (const b of straddlingRegionBounds) {
    for (const c of cells) {
      if (bboxOverlapArea(b, c.cell) > 0) c.crossingConflict = true;
    }
  }

  // Row-level summary ownership (Astra P0-11): summary/multi-column caption owns numeric columns to its right!
  const hasCompetingSummaryRow = (amt: AtomicAmount, c: PartitionedCell): boolean => {
    const rowMidY = amt.bounds.y + amt.bounds.h * 0.5;
    if (amt.bounds.y < c.anchor.labelBottom) return false;
    return anchors.some((cap) => {
      if (cap.spec.box !== '__caption__' || cap.x >= c.cell.x) return false;
      if (Math.abs(cap.y + cap.h * 0.5 - rowMidY) > Math.max(amt.bounds.h, 10)) return false;
      const isEntity = ENTITY_ANYWHERE_RE.test(cap.spec.label) || ENTITY_TAIL_RE.test(cap.spec.label);
      if (isEntity) return false;
      const hasLeftRowAmount = allAmounts.some(
        (other) =>
          other !== amt &&
          Math.abs(other.bounds.y + other.bounds.h * 0.5 - rowMidY) <= Math.max(amt.bounds.h, 10) &&
          other.bounds.x >= cap.labelRight - 2 &&
          other.bounds.x < c.cell.x,
      );
      if (!isSummaryRowCaption(cap.spec.label) && !hasLeftRowAmount) return false;
      const hasOwnDashPlaceholder =
        !hasLeftRowAmount &&
        nonLabelTokens.some(
          (t) =>
            /^[-−–—]$/.test(t.text.trim()) &&
            Math.abs(t.rect.y + t.rect.h * 0.5 - rowMidY) <= Math.max(amt.bounds.h, 10) &&
            t.rect.x >= cap.labelRight - 2 &&
            t.rect.x < c.cell.x,
        );
      if (hasOwnDashPlaceholder) return false;
      const insideLeftManifestCell = cells.some(
        (mc) => mc.anchor.spec.box !== '__caption__' && mc.anchor.y < cap.y && pointInBox(cap.x + 2, cap.y + cap.h * 0.5, mc.cell),
      );
      return !insideLeftManifestCell;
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
      } else if ((norm === '-' || norm === '(') && c.amounts.length > 0) {
        // Astra P0-08: unconsumed standalone `-` or `(` left of an unsigned amount on same row inside cell!
        const tMidY = t.rect.y + t.rect.h * 0.5;
        const hitsAmt = c.amounts.some(
          (a) =>
            a.read.sign.kind !== 'negative' &&
            Math.abs(a.bounds.y + a.bounds.h * 0.5 - tMidY) <= Math.max(a.bounds.h, 10) &&
            t.rect.x + t.rect.w <= a.bounds.x + 2 &&
            !cellUnparsed.some(
              (m) =>
                m.id !== t.id &&
                /\p{L}/u.test(m.text) &&
                Math.abs(m.rect.y + m.rect.h * 0.5 - tMidY) <= Math.max(a.bounds.h, 10) &&
                m.rect.x >= t.rect.x + t.rect.w &&
                m.rect.x + m.rect.w <= a.bounds.x,
            ),
        );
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
