import type { SurvivingToken } from './document.ts';
import {
  extractSurvivingAmountReads,
  isPartialParenAmount,
  parseMoneyToken,
  type DisplayedAmount,
  type SignedCents,
} from './displayedAmount.ts';
import type { AuditedDocument } from './finalize.ts';
import {
  FORM_MANIFESTS,
  extractPageYearTokens,
  resolveDocumentCalendarYear,
  type CalendarYear,
  type FormBoxSpec,
  type PageYearToken,
  type PreparedFormType,
} from './formManifests.ts';
import { bboxOverlapArea, bboxUnion } from './geometry.ts';
import { buildAuditedLayout, type AuditedLayout, type AuditedLayoutPage, type LayoutOptions } from './layout.ts';
import type { BBox } from './types.ts';

export type { CalendarYear, FormBoxSpec, FormManifest, PageYearToken, PreparedFormType, RevisionDate } from './formManifests.ts';

interface Evidence {
  /** One-based page number. Token IDs are local to this page. */
  readonly page: number;
  readonly tokenIds: readonly number[];
  readonly bounds: BBox;
}

export interface PreparedField extends Evidence {
  readonly formType: PreparedFormType;
  readonly box: string;
  readonly label: string;
  /** Exact printed amount, including currency, separators and sign. */
  readonly value: string;
  /** Exact signed integer cents parsed by canonical DisplayedAmount. */
  readonly cents: SignedCents;
  readonly sourceLabel: string;
}

export type BoxRead<F extends PreparedFormType = PreparedFormType, B extends string = string> =
  | {
      readonly kind: 'read';
      readonly formType: F;
      readonly box: B;
      readonly label: string;
      readonly cell: BBox;
      readonly value: string;
      readonly cents: SignedCents;
      readonly page: number;
      readonly tokenIds: readonly number[];
      readonly bounds: BBox;
    }
  | {
      readonly kind: 'blank';
      readonly formType: F;
      readonly box: B;
      readonly label: string;
      readonly cell: BBox;
      readonly page: number;
    }
  | {
      readonly kind: 'unresolved';
      readonly formType: F;
      readonly box: B;
      readonly label: string;
      readonly cell?: BBox;
      readonly page: number;
      readonly why: 'noCell' | 'competingLabels' | 'crossesCells' | 'unresolvedSign' | 'multipleAmounts';
    };

export interface FigureLine extends Evidence {
  readonly text: string;
}

function formOnPage(page: AuditedLayoutPage): PreparedFormType | undefined {
  const forms = new Set<string>();
  for (const { text } of page.lines) {
    for (const [name] of text.matchAll(/\b(?:W\s*[-–]?\s*2|1099\s*[-–]?\s*[A-Z]+|1040)\b/gi)) {
      forms.add(name.toUpperCase().replace(/\s|[-–]/g, '').replace(/^(W|1099)/, '$1-'));
    }
  }
  const [form] = forms;
  if (forms.size === 1 && (form === 'W-2' || form === '1099-INT' || form === '1099-DIV' || form === '1099-NEC')) return form;
  return undefined;
}

function evidence(page: AuditedLayoutPage, tokens: readonly SurvivingToken[]): Evidence {
  return {
    page: page.pageIndex + 1,
    tokenIds: tokens.map((t) => t.id),
    bounds: tokens.length === 1 ? tokens[0]!.rect : bboxUnion(tokens.map((t) => t.rect)),
  };
}

const SIGN_OR_CURRENCY_PREFIX_RE = /^(?:[-−–—+]\$?|\$[-−–—(]?|\(\$?)$/;
const UNPARSED_MONEY_LIKE_RE = /\$\s*\d|\d{1,3}(?:,\d{3})+|\d+\.\d{2}/;

function isMoneyOrSignToken(text: string, ocrUsed = false): boolean {
  const trimmed = text.trim();
  return (
    parseMoneyToken(trimmed, ocrUsed) !== null ||
    isPartialParenAmount(trimmed, ocrUsed) ||
    SIGN_OR_CURRENCY_PREFIX_RE.test(trimmed) ||
    trimmed === ')'
  );
}

function splitRowSegments(row: readonly SurvivingToken[]): SurvivingToken[][] {
  if (row.length === 0) return [];
  const segs: SurvivingToken[][] = [[row[0]!]];
  for (let i = 1; i < row.length; i += 1) {
    const prev = row[i - 1]!;
    const cur = row[i]!;
    if (cur.rect.x - (prev.rect.x + prev.rect.w) > Math.max(prev.rect.h * 2.5, 22)) segs.push([cur]);
    else segs[segs.length - 1]!.push(cur);
  }
  return segs;
}

interface ManifestAnchor {
  readonly spec: FormBoxSpec;
  /** True only when the caption matches the manifest's exact extractable spec; false for competing/boundary-only captions. */
  readonly extractableMatch: boolean;
  /** True when the caption fully matched its manifest regex (not a partial/wrapped prefix). */
  readonly exactMatch: boolean;
  readonly x: number;
  readonly y: number;
  readonly h: number;
  readonly labelRight: number;
  readonly labelBottom: number;
  readonly labelTokenIds: ReadonlySet<number>;
}

interface AtomicAmount {
  readonly read: DisplayedAmount;
  readonly tokens: readonly SurvivingToken[];
  readonly text: string;
  readonly bounds: BBox;
}

interface PartitionedCell {
  readonly anchor: ManifestAnchor;
  cell: BBox;
  readonly amounts: AtomicAmount[];
  crossingConflict: boolean;
  unresolvedSignConflict: boolean;
  competingSummaryConflict: boolean;
}

const BOX_CODE_TOKEN_RE = /^(?:box|[a-f]|\d{1,2}[a-g]?)[.:]?$/i;
const NON_BOX_PREFIX_RE = /^(?:page|copy|form|part|line|year|for|omb|cat|rev|section|sec)\.?$/i;

/**
 * Discovers ALL box anchors on the page from the form's COMPLETE manifest AND registers every
 * unnumbered alphabetic caption (e.g. `Net pay`, `Total`, `Subtotal`) as a non-extractable
 * cell-closing boundary so a blank box can NEVER absorb unrelated amounts below or beside it
 * (kills P0-02, F4, Opus P0-2, Codex P0-8)!
 */
function discoverManifestAnchors(
  rows: readonly (readonly SurvivingToken[])[],
  manifestSpecs: readonly FormBoxSpec[],
  ocrUsed = false,
): ManifestAnchor[] {
  const byBox = new Map(manifestSpecs.map((s) => [s.box.toLowerCase(), s]));
  const anchors: ManifestAnchor[] = [];
  const NON_CELL_BANNER_RE =
    /^(?:form\s+(?:w-?2|1099|1098|1040)|copy\s+[a-z0-9]|department\s+of\s+the\s+treasury|internal\s+revenue\s+service|omb\s+no|cat\.?\s*no|for\s+(?:calendar|tax)\s+year|\[?redacted)/i;

  for (const row of rows) {
    for (const seg of splitRowSegments(row)) {
      const covered = new Set<number>();
      for (let start = 0; start < seg.length; start += 1) {
        const tok = seg[start]!;
        const prevWord = seg[start - 1]?.text.trim() ?? '';
        const explicit = /^box$/i.test(prevWord);
        if (!explicit && NON_BOX_PREFIX_RE.test(prevWord)) continue;

        const rawBox = tok.text.replace(/[.:]$/, '').toLowerCase();
        const spec = byBox.get(rawBox);
        if (spec === undefined) continue;

        const anchorStart = explicit ? start - 1 : start;
        let end = start + 1;
        while (end < seg.length) {
          const t = seg[end]!;
          if (isMoneyOrSignToken(t.text, ocrUsed)) break;
          const nextBox = t.text.replace(/[.:]$/, '').toLowerCase();
          if (end > start + 1 && (nextBox === 'box' || (BOX_CODE_TOKEN_RE.test(t.text) && byBox.has(nextBox)))) break;
          end += 1;
        }

        const labelToks = seg.slice(start + 1, end);
        const labelText = labelToks.map((t) => t.text).join(' ').replace(/\s*[:.]$/, '').trim();
        const exactMatch = (explicit && labelText.length === 0) || spec.pattern.test(labelText);

        const hasAlphaCaption = labelToks.length > 0 && /\p{L}{2}/u.test(labelText) && !/^(?:of|to|for|and|or)$/i.test(labelText);
        const isCompetingBoundary =
          !exactMatch &&
          hasAlphaCaption &&
          (explicit || start === 0 || /^\d{1,2}[a-g]?$/i.test(rawBox));
        if (!exactMatch && !isCompetingBoundary) continue;

        const allLabelToks = seg.slice(anchorStart, end);
        for (const lt of allLabelToks) covered.add(lt.id);
        const rect = allLabelToks.length === 1 ? allLabelToks[0]!.rect : bboxUnion(allLabelToks.map((t) => t.rect));
        anchors.push({
          spec,
          extractableMatch: exactMatch && spec.extract,
          exactMatch,
          x: rect.x,
          y: rect.y,
          h: Math.max(rect.h, 6),
          labelRight: rect.x + rect.w,
          labelBottom: rect.y + rect.h,
          labelTokenIds: new Set(allLabelToks.map((t) => t.id)),
        });
        start = Math.max(start, end - 1);
      }

      // Register any uncovered leading caption in this segment (e.g. "Total", "Net pay", "401(k) $1,250.00")
      // as a boundary-only cell anchor, UNLESS it is a tightly-wrapped label tail for an incomplete manifest label above!
      let capEnd = 0;
      while (capEnd < seg.length && !covered.has(seg[capEnd]!.id) && !isMoneyOrSignToken(seg[capEnd]!.text, ocrUsed)) capEnd += 1;
      if (capEnd > 0) {
        const capToks = seg.slice(0, capEnd);
        const capText = capToks.map((t) => t.text).join(' ').trim();
        const hasMoneyAfter = capEnd < seg.length && isMoneyOrSignToken(seg[capEnd]!.text, ocrUsed);
        if (
          /\p{L}/u.test(capText) &&
          !NON_CELL_BANNER_RE.test(capText) &&
          !/^(?:usd|dollars?)$/i.test(capText)
        ) {
          const rect = capToks.length === 1 ? capToks[0]!.rect : bboxUnion(capToks.map((t) => t.rect));
          const isWrappedLabelContinuation =
            !hasMoneyAfter &&
            /^(?:withheld|withholding|compensation|comp\.?|distributions?|dividends?|interest|tax|wages|tips|paid|income|penalty|gain|code|other|and|or|of|for|from|\(see\b)/i.test(capText) &&
            anchors.some(
              (a) =>
                a.spec.box !== '__caption__' &&
                !a.exactMatch &&
                Math.abs(rect.x - a.x) <= 18 &&
                rect.y >= a.labelBottom - 2 &&
                rect.y - a.labelBottom <= Math.max(a.h * 0.9, 6),
            );
          if (!isWrappedLabelContinuation) {
            anchors.push({
              spec: { box: '__caption__', label: capText, pattern: /(?!)/, extract: false },
              extractableMatch: false,
              exactMatch: false,
              x: rect.x,
              y: rect.y,
              h: Math.max(rect.h, 6),
              labelRight: rect.x + rect.w,
              labelBottom: rect.y + rect.h,
              labelTokenIds: new Set(capToks.map((t) => t.id)),
            });
          }
        }
      }
    }
  }
  return anchors;
}

/** Partitions a page into non-overlapping 2D box cells BEFORE any amount filtering (kills P0-02, F4, P1-1, P0-6). */
function partitionPageIntoCells(anchors: readonly ManifestAnchor[], pageWidth: number, pageHeight: number): PartitionedCell[] {
  const tentative = anchors.map((a) => {
    const colTol = Math.max(a.labelRight - a.x, 45);
    let bottom = Math.min(pageHeight, a.labelBottom + Math.max(a.h * 4.5, 42));
    for (const b of anchors) {
      if (b === a || b.y <= a.y + 4) continue;
      if (Math.abs(b.x - a.x) <= colTol) bottom = Math.min(bottom, b.y - 2);
    }
    return {
      anchor: a,
      top: Math.max(0, a.y - 2),
      bottom: Math.max(a.labelBottom, bottom),
      left: Math.max(0, a.x - 6),
      right: pageWidth,
    };
  });

  for (const c of tentative) {
    let right = pageWidth;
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
  }));
}

function pointInBox(x: number, y: number, b: BBox): boolean {
  return x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
}

/** Pure cell-bound form box extractor (REDACT-S3): uses canonical DisplayedAmount reads & full manifest cells. */
export function extractFormBoxReads(page: AuditedLayoutPage): {
  readonly formType: PreparedFormType | undefined;
  readonly boxReads: readonly BoxRead[];
} {
  const boxReads: BoxRead[] = [];
  const formType = extractPage(page, '', [], boxReads, []);
  return { formType, boxReads };
}

function extractPage(
  page: AuditedLayoutPage,
  sourceLabel: string,
  fields: PreparedField[],
  boxReads: BoxRead[],
  figures: FigureLine[],
): PreparedFormType | undefined {
  const formType = formOnPage(page);
  const byId = new Map(page.tokens.map((t) => [t.id, t]));
  const rows = page.lines.map((line) => line.tokenIds.map((id) => byId.get(id)!).filter((t): t is SurvivingToken => t !== undefined));

  const ocrUsed = page.tokens.some((t) => t.source === 'ocr');
  if (!formType) {
    for (const row of rows) {
      const reads = extractSurvivingAmountReads(row, page.pageIndex, page.width, page.height, ocrUsed);
      const toks = reads.flatMap((r) => r.tokens);
      if (toks.length > 0) figures.push({ ...evidence(page, toks), text: toks.map((t) => t.text).join(' ') });
    }
    return undefined;
  }

  const manifest = FORM_MANIFESTS[formType];
  const anchors = discoverManifestAnchors(rows, manifest.boxes, ocrUsed);
  const cells = partitionPageIntoCells(anchors, page.width, page.height);
  const allLabelIds = new Set<number>();
  for (const a of anchors) for (const id of a.labelTokenIds) allLabelIds.add(id);

  // Single canonical pass over ORIGINAL full page.tokens (preserving OCR provenance, real geometry & intervening labels),
  // then skip any read whose tokens belong to a manifest label!
  const nonLabelTokens = page.tokens.filter((t) => !allLabelIds.has(t.id));
  const canonicalReads = extractSurvivingAmountReads(page.tokens, page.pageIndex, page.width, page.height, ocrUsed);
  const parsedTokenIds = new Set<number>();
  const allAmounts: AtomicAmount[] = [];
  const unresolvedSignBounds: BBox[] = [];
  for (const entry of canonicalReads) {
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
    });
  }

  // Entity/fund/org exclusion (anywhere + tail-anchored) + payroll/summary grammar:
  const ENTITY_ANYWHERE_RE =
    /\b(?:llc|inc|corp|corporation|ltd|lp|llp|fund|portfolio|reit|etf|credit\s+union|partners|holdings|logistics|athletics|administrators|processing|solutions|technologies|industries|association|foundation|properties|realty|mortgage|supply|xpress|express|center|centre|clinic|class\s+[a-z0-9]+|series\s+[a-z0-9]+|shares|advisers|advisors|tax\s+free|tax_free|municipal|muni)\b/i;
  const ENTITY_TAIL_RE = /\b(?:co|company|services|systems|more|group|bank|trust|index)\s*$/i;
  const SUMMARY_HEAD_RE =
    /\b(?:totals?|subtotal|grand_total|net|gross|ytd|year_to_date|take_home|amount_due|summary|balance|deductions?|earnings?|contributions?|withholdings?|withholding|refund|current|prior|tax(?:es)?|withheld|pretax|pre_tax|post_tax|after_tax|overtime|voluntary|additional|insurance)\b/i;
  const SUMMARY_NOUN_RE =
    /^(?:totals?|subtotal|grand_total|net|gross|ytd|year_to_date|take_home|amount_due|amount|due|summary|balance|pay|payroll|wages?|tips|salar(?:y|ies)|income|comp(?:ensation)?|tax(?:es|able)?|withhold(?:ing|ings|held)|withheld|deductions?|earnings?|contributions?|benefits?|check|direct|deposit|stock|company|fica|medicare|oasdi|social_security|health|life|insurance|pretax|pre_tax|post_tax|after_tax|before|after|post|other|overtime|voluntary|additional|less|paid|hours|roth|fsa|hsa|unemployment|disability|medical|dental|vision|401k|refund|period|current|prior|federal|state|local|year|regular|statutory|employee|employer)$/i;
  const isSummaryRowCaption = (label: string): boolean => {
    const clean = label.replace(/401\s*\(\s*k\s*\)/gi, '401k').replace(/[():.,/&'-]+/g, ' ').trim();
    if (clean.length === 0 || ENTITY_ANYWHERE_RE.test(clean) || ENTITY_TAIL_RE.test(clean)) return false;
    const norm = clean.replace(
      /\b(?:social\s+security|pre\s+tax|post\s+tax|after\s+tax|year\s+to\s+date|take\s+home|grand\s+total|amount\s+due)\b/gi,
      (m) => m.toLowerCase().replace(/\s+/g, '_'),
    );
    const words = norm.split(/\s+/);
    const contentWords = words.filter((w) => !/^(?:for|this|of|to|in|on|at|by|the|a|an|and|or|from|per|all)$/i.test(w));
    const sumCount = contentWords.filter((w) => SUMMARY_NOUN_RE.test(w)).length;
    if (/^(?:take_home|year_to_date|amount_due|grand_total)\b/i.test(norm)) {
      return contentWords.length <= 1 || sumCount >= Math.max(2, contentWords.length - 1);
    }
    if (contentWords.length <= 1) return SUMMARY_HEAD_RE.test(norm);
    return SUMMARY_HEAD_RE.test(norm) && sumCount >= 2 && sumCount >= contentWords.length - 1;
  };
  const hasCompetingSummaryRow = (amt: AtomicAmount, c: PartitionedCell): boolean => {
    const rowMidY = amt.bounds.y + amt.bounds.h * 0.5;
    if (amt.bounds.y < c.anchor.labelBottom) return false;
    return anchors.some((cap) => {
      if (cap.spec.box !== '__caption__' || cap.x >= c.cell.x) return false;
      if (Math.abs(cap.y + cap.h * 0.5 - rowMidY) > Math.max(amt.bounds.h, 10)) return false;
      if (!isSummaryRowCaption(cap.spec.label)) return false;
      const hasOwnDashPlaceholder = nonLabelTokens.some(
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
      if (insideLeftManifestCell) return false;
      const hasOwnAmount = allAmounts.some(
        (o) => o !== amt && Math.abs(o.bounds.y + o.bounds.h * 0.5 - rowMidY) <= Math.max(amt.bounds.h, 10) && o.bounds.x >= cap.labelRight - 2 && o.bounds.x < amt.bounds.x - 4,
      );
      return !hasOwnAmount;
    });
  };
  const isForeignRightColumnAmount = (amt: AtomicAmount, c: PartitionedCell): boolean => {
    if (c.cell.x + c.cell.w < page.width - 1) return false;
    const farRight = amt.bounds.x > c.anchor.labelRight + 30;
    if (!farRight) return false;
    const rowMidY = amt.bounds.y + amt.bounds.h * 0.5;
    const hasInterveningCaption = nonLabelTokens.some(
      (t) =>
        !parsedTokenIds.has(t.id) &&
        /\p{L}/u.test(t.text) &&
        !/^(?:usd|dollars?)$/i.test(t.text.trim()) &&
        Math.abs(t.rect.y + t.rect.h * 0.5 - rowMidY) <= Math.max(amt.bounds.h, 10) &&
        t.rect.x >= c.anchor.labelRight + 12 &&
        t.rect.x + t.rect.w <= amt.bounds.x + 4,
    );
    if (hasInterveningCaption) return true;
    const strictlyBelow = amt.bounds.y > c.anchor.labelBottom + 2;
    return strictlyBelow && amt.bounds.x > Math.max(c.anchor.labelRight + 80, c.anchor.x + 180);
  };

  for (const b of unresolvedSignBounds) {
    const area = Math.max(1, b.w * b.h);
    const cx = b.x + b.w * 0.5;
    const cy = b.y + b.h * 0.5;
    const hits = cells.filter((c) => bboxOverlapArea(b, c.cell) / area >= 0.15 || pointInBox(cx, cy, c.cell));
    for (const c of hits) c.unresolvedSignConflict = true;
  }

  for (const amt of allAmounts) {
    const area = Math.max(1, amt.bounds.w * amt.bounds.h);
    const cx = amt.bounds.x + amt.bounds.w * 0.5;
    const cy = amt.bounds.y + amt.bounds.h * 0.5;
    const overlapping = cells.filter((c) => bboxOverlapArea(amt.bounds, c.cell) / area >= 0.15);
    const tokenCells = new Set<PartitionedCell>();
    for (const t of amt.tokens) {
      const tc = cells.find((c) => pointInBox(t.rect.x + t.rect.w * 0.5, t.rect.y + t.rect.h * 0.5, c.cell));
      if (tc !== undefined) tokenCells.add(tc);
    }
    if (overlapping.length > 1 || tokenCells.size > 1) {
      for (const c of new Set([...overlapping, ...tokenCells])) c.crossingConflict = true;
      continue;
    }
    const owner = overlapping.length === 1 ? overlapping[0]! : cells.find((c) => pointInBox(cx, cy, c.cell));
    if (owner === undefined || isForeignRightColumnAmount(amt, owner)) continue;
    if (hasCompetingSummaryRow(amt, owner)) {
      owner.competingSummaryConflict = true;
      continue;
    }
    owner.amounts.push(amt);
  }

  const targetSpecs = manifest.boxes.filter((b) => b.extract);
  for (const spec of targetSpecs) {
    const matching = cells.filter((c) => c.anchor.extractableMatch && c.anchor.spec.box === spec.box);
    if (matching.length === 0) {
      boxReads.push({ kind: 'unresolved', formType, box: spec.box, label: spec.label, page: page.pageIndex + 1, why: 'noCell' });
      continue;
    }
    if (matching.length > 1) {
      boxReads.push({ kind: 'unresolved', formType, box: spec.box, label: spec.label, page: page.pageIndex + 1, why: 'competingLabels' });
      continue;
    }
    const cell = matching[0]!;
    if (cell.crossingConflict) {
      boxReads.push({ kind: 'unresolved', formType, box: spec.box, label: spec.label, cell: cell.cell, page: page.pageIndex + 1, why: 'crossesCells' });
      continue;
    }
    if (cell.unresolvedSignConflict) {
      boxReads.push({ kind: 'unresolved', formType, box: spec.box, label: spec.label, cell: cell.cell, page: page.pageIndex + 1, why: 'unresolvedSign' });
      continue;
    }
    if (cell.competingSummaryConflict && cell.amounts.length === 0) {
      boxReads.push({ kind: 'unresolved', formType, box: spec.box, label: spec.label, cell: cell.cell, page: page.pageIndex + 1, why: 'competingLabels' });
      continue;
    }
    if (cell.amounts.length === 0) {
      // Opus P1-3: If the cell contains unparsed money-like tokens (e.g. malformed currency/sign), emit `unresolved`, NEVER `blank`!
      const cellHasUnparsedMoney = nonLabelTokens.some((t) => {
        if (parsedTokenIds.has(t.id)) return false;
        const cx = t.rect.x + t.rect.w * 0.5;
        const cy = t.rect.y + t.rect.h * 0.5;
        return pointInBox(cx, cy, cell.cell) && (t.text.includes('$') || UNPARSED_MONEY_LIKE_RE.test(t.text));
      });
      boxReads.push(
        cellHasUnparsedMoney
          ? { kind: 'unresolved', formType, box: spec.box, label: spec.label, cell: cell.cell, page: page.pageIndex + 1, why: 'unresolvedSign' }
          : { kind: 'blank', formType, box: spec.box, label: spec.label, cell: cell.cell, page: page.pageIndex + 1 },
      );
      continue;
    }
    if (cell.amounts.length > 1) {
      boxReads.push({ kind: 'unresolved', formType, box: spec.box, label: spec.label, cell: cell.cell, page: page.pageIndex + 1, why: 'multipleAmounts' });
      continue;
    }

    const amt = cell.amounts[0]!;
    const ev = evidence(page, amt.tokens);
    const read: Extract<BoxRead, { readonly kind: 'read' }> = {
      kind: 'read',
      formType,
      box: spec.box,
      label: spec.label,
      cell: cell.cell,
      value: amt.text,
      cents: amt.read.cents,
      ...ev,
    };
    boxReads.push(read);
    fields.push({
      formType: read.formType,
      box: read.box,
      label: read.label,
      value: read.value,
      cents: read.cents,
      sourceLabel,
      page: read.page,
      tokenIds: read.tokenIds,
      bounds: read.bounds,
    });
  }

  return formType;
}

const issuer = Symbol();

class Prepared {
  readonly sourceLabel: string;
  readonly fields: readonly PreparedField[];
  readonly boxReads: readonly BoxRead[];
  readonly figureLines: readonly FigureLine[];
  readonly formTypes: readonly PreparedFormType[];
  readonly taxYear?: CalendarYear;
  readonly yearTokens: readonly PageYearToken[];
  readonly #layout: AuditedLayout;
  readonly #summary: string;

  constructor(key: typeof issuer, layout: AuditedLayout, sourceLabel: string) {
    if (key !== issuer || typeof sourceLabel !== 'string') throw new TypeError('Invalid preparation input.');
    this.#layout = layout;
    this.sourceLabel = sourceLabel;
    const fields: PreparedField[] = [];
    const boxReads: BoxRead[] = [];
    const figures: FigureLine[] = [];
    const forms = new Set<PreparedFormType>();
    const yearTokens: PageYearToken[] = [];

    for (const page of layout.pages) {
      const form = extractPage(page, sourceLabel, fields, boxReads, figures);
      if (form) forms.add(form);
      for (const yt of extractPageYearTokens(page)) yearTokens.push(yt);
    }

    const resolvedYear = resolveDocumentCalendarYear(layout.pages);
    if (resolvedYear !== undefined) this.taxYear = resolvedYear;

    this.formTypes = Object.freeze([...forms]);
    this.fields = Object.freeze(fields.map((f) => Object.freeze(f)));
    this.boxReads = Object.freeze(boxReads.map((b) => Object.freeze(b)));
    this.figureLines = Object.freeze(figures.map((f) => Object.freeze(f)));
    this.yearTokens = Object.freeze(yearTokens.map((y) => Object.freeze(y)));
    this.#summary = [
      [sourceLabel, this.taxYear, ...forms].filter(Boolean).join(' '),
      ...fields.map((f) => `p. ${f.page} ${f.formType} Box ${f.box} ${f.label}  ${f.value}`),
      ...figures.map((f) => `p. ${f.page}  ${f.text}`),
    ].join('\n');
    Object.freeze(this);
  }

  // Layout remains available to local viewers, outside the serializable fields bundle.
  get layout(): AuditedLayout { return this.#layout; }
  static format(prepared: Prepared): string { return prepared.#summary; }
}

export type PreparedDocument = Prepared;

export async function prepareAuditedDocument(
  doc: AuditedDocument,
  sourceLabel: string,
  options: LayoutOptions = {},
): Promise<PreparedDocument> {
  return new Prepared(issuer, await buildAuditedLayout(doc, options), sourceLabel);
}

export function formatAuditedFiguresText(prepared: PreparedDocument): string {
  return Prepared.format(prepared);
}
