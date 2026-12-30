import type { SurvivingToken } from './document.ts';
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
import type { SignedCents } from './displayedAmount.ts';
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
  /** Exact signed integer cents parsed from the printed amount. */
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

const MONEY_RE = /^(?:[-−+]?\$?|\$[-−]?)(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2})?$/;
const PREFIX_RE = /^(?:[-−+$]|\(\$?)$/;

function isAmount(text: string): boolean {
  const amount = text.startsWith('(') && text.endsWith(')') ? text.slice(1, -1) : text;
  return MONEY_RE.test(amount) && /\$|\.\d{2}$|,\d{3}/.test(amount);
}

function parseSignedCentsOrNull(text: string): SignedCents | null {
  const trimmed = text.replace(/\s+/g, '');
  const paren = trimmed.startsWith('(') && trimmed.endsWith(')');
  const inner = paren ? trimmed.slice(1, -1) : trimmed;
  const neg = paren || inner.startsWith('-') || inner.startsWith('−') || inner.startsWith('$-') || inner.startsWith('$−');
  const digits = inner.replace(/^[-−+$]+/, '').replace(/,/g, '');
  const m = /^(\d+)(?:\.(\d{2}))?$/.exec(digits);
  if (m === null) return null;
  const whole = Number.parseInt(m[1]!, 10);
  const frac = m[2] !== undefined ? Number.parseInt(m[2], 10) : 0;
  if (!Number.isSafeInteger(whole)) return null;
  const absCents = whole * 100 + frac;
  const signed = neg ? -absCents : absCents;
  return (signed === 0 ? 0 : signed) as SignedCents;
}

function amountTokens(tokens: readonly SurvivingToken[]): SurvivingToken[] | undefined {
  if (!tokens.length || tokens.length > 4) return undefined;
  const end = tokens.at(-1)!.text === ')' ? tokens.length - 2 : tokens.length - 1;
  if (end < 0 || !tokens.slice(0, end).every((t) => PREFIX_RE.test(t.text))) return undefined;
  return isAmount(tokens.map((t) => t.text).join('')) ? [...tokens] : undefined;
}

interface AtomicAmount {
  readonly tokens: readonly SurvivingToken[];
  readonly text: string;
  readonly cents: SignedCents;
  readonly bounds: BBox;
}

function extractAtomicAmounts(row: readonly SurvivingToken[]): AtomicAmount[] {
  const out: AtomicAmount[] = [];
  for (let i = 0; i < row.length; i += 1) {
    const start = i;
    while (i < row.length && PREFIX_RE.test(row[i]!.text)) i += 1;
    if (i >= row.length) break;
    let end = i + 1;
    if (end < row.length && row[end]!.text === ')') end += 1;
    const toks = amountTokens(row.slice(start, end));
    if (toks !== undefined) {
      const joined = toks.map((t) => t.text).join(' ');
      const cents = parseSignedCentsOrNull(toks.map((t) => t.text).join(''));
      if (cents !== null) {
        out.push({
          tokens: toks,
          text: joined,
          cents,
          bounds: toks.length === 1 ? toks[0]!.rect : bboxUnion(toks.map((t) => t.rect)),
        });
        i = end - 1;
      }
    }
  }
  return out;
}

function splitRowSegments(row: readonly SurvivingToken[]): SurvivingToken[][] {
  if (row.length === 0) return [];
  const segs: SurvivingToken[][] = [[row[0]!]];
  for (let i = 1; i < row.length; i += 1) {
    const prev = row[i - 1]!;
    const cur = row[i]!;
    const gap = cur.rect.x - (prev.rect.x + prev.rect.w);
    if (gap > Math.max(prev.rect.h * 2.5, 22)) {
      segs.push([cur]);
    } else {
      segs[segs.length - 1]!.push(cur);
    }
  }
  return segs;
}

interface ManifestAnchor {
  readonly spec: FormBoxSpec;
  readonly x: number;
  readonly y: number;
  readonly h: number;
  readonly labelRight: number;
  readonly labelBottom: number;
  readonly labelTokenIds: ReadonlySet<number>;
}

interface PartitionedCell {
  readonly anchor: ManifestAnchor;
  cell: BBox;
  readonly amounts: AtomicAmount[];
  crossingConflict: boolean;
}

const BOX_CODE_TOKEN_RE = /^(?:box|[a-f]|\d{1,2}[a-g]?)[.:]?$/i;

function discoverManifestAnchors(
  rows: readonly (readonly SurvivingToken[])[],
  manifestSpecs: readonly FormBoxSpec[],
): ManifestAnchor[] {
  const byBox = new Map(manifestSpecs.map((s) => [s.box.toLowerCase(), s]));
  const anchors: ManifestAnchor[] = [];

  for (const row of rows) {
    for (const seg of splitRowSegments(row)) {
      for (let start = 0; start < seg.length; start += 1) {
        const tok = seg[start]!;
        const rawBox = tok.text.replace(/[.:]$/, '').toLowerCase();
        const spec = byBox.get(rawBox);
        if (spec === undefined) continue;

        const explicit = /^box$/i.test(seg[start - 1]?.text ?? '');
        const anchorStart = explicit ? start - 1 : start;
        // Scan forward within this horizontal segment until next box code or monetary token.
        let end = start + 1;
        while (end < seg.length) {
          const t = seg[end]!;
          if (isAmount(t.text) || PREFIX_RE.test(t.text)) break;
          const nextBox = t.text.replace(/[.:]$/, '').toLowerCase();
          if (end > start + 1 && (nextBox === 'box' || (BOX_CODE_TOKEN_RE.test(t.text) && byBox.has(nextBox)))) break;
          end += 1;
        }

        const labelToks = seg.slice(start + 1, end);
        const labelText = labelToks.map((t) => t.text).join(' ').replace(/\s*[:.]$/, '').trim();
        if (!(explicit && labelText.length === 0) && !spec.pattern.test(labelText)) continue;

        const allLabelToks = seg.slice(anchorStart, end);
        const rect = allLabelToks.length === 1 ? allLabelToks[0]!.rect : bboxUnion(allLabelToks.map((t) => t.rect));
        anchors.push({
          spec,
          x: rect.x,
          y: rect.y,
          h: Math.max(rect.h, 6),
          labelRight: rect.x + rect.w,
          labelBottom: rect.y + rect.h,
          labelTokenIds: new Set(allLabelToks.map((t) => t.id)),
        });
        start = Math.max(start, end - 1);
      }
    }
  }
  return anchors;
}

/**
 * Partitions a page into non-overlapping 2D box cells using EVERY anchor from the form's
 * COMPLETE manifest BEFORE filtering or assigning any amount candidate (kills P0-02 & F4).
 */
function partitionPageIntoCells(anchors: readonly ManifestAnchor[], pageWidth: number, pageHeight: number): PartitionedCell[] {
  // Pass 1: Initial vertical extent using same-column anchors strictly below.
  const tentative = anchors.map((a) => {
    const colTol = Math.max(a.labelRight - a.x, 45);
    let bottom = Math.min(pageHeight, a.labelBottom + Math.max(a.h * 4.5, 42));
    for (const b of anchors) {
      if (b === a || b.y <= a.y + 4) continue;
      if (Math.abs(b.x - a.x) <= colTol) {
        bottom = Math.min(bottom, b.y - 2);
      }
    }
    return {
      anchor: a,
      top: Math.max(0, a.y - 2),
      bottom: Math.max(a.labelBottom, bottom),
      left: Math.max(0, a.x - 6),
      right: pageWidth,
    };
  });

  // Pass 2: Horizontal extent — stop strictly left of ANY right-side neighbor whose vertical band overlaps!
  for (const c of tentative) {
    let right = pageWidth;
    for (const other of tentative) {
      if (other === c) continue;
      if (other.anchor.x <= c.anchor.x + 12) continue;
      const vertOverlap = other.top < c.bottom && other.bottom > c.top;
      if (vertOverlap) {
        right = Math.min(right, other.anchor.x - 4);
      }
    }
    c.right = Math.max(c.left + 8, right);
  }

  // Clamp left edges so no cell invades a left neighbor's right boundary.
  for (const c of tentative) {
    for (const other of tentative) {
      if (other === c || other.anchor.x >= c.anchor.x) continue;
      const vertOverlap = other.top < c.bottom && other.bottom > c.top;
      if (vertOverlap && c.left < other.right) {
        c.left = other.right;
      }
    }
  }

  // Pass 3: Tighten bottom edge against ANY anchor below that falls inside [left, right).
  for (const c of tentative) {
    for (const other of tentative) {
      if (other === c || other.anchor.y <= c.anchor.y + 4) continue;
      if (other.anchor.x >= c.left - 8 && other.anchor.x < c.right) {
        c.bottom = Math.min(c.bottom, other.anchor.y - 2);
      }
    }
    c.bottom = Math.max(c.top + 4, c.bottom);
  }

  return tentative.map((c) => ({
    anchor: c.anchor,
    cell: { x: c.left, y: c.top, w: Math.max(1, c.right - c.left), h: Math.max(1, c.bottom - c.top) },
    amounts: [],
    crossingConflict: false,
  }));
}

/**
 * Pure cell-bound form box extractor (REDACT-S3): partitions a page using EVERY box anchor
 * from the form's complete manifest before assigning monetary amounts.
 */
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

  if (!formType) {
    // Keep only monetary tokens on unrecognized statements.
    for (const row of rows) {
      const amounts = extractAtomicAmounts(row).flatMap((a) => a.tokens);
      if (amounts.length > 0) {
        figures.push({ ...evidence(page, amounts), text: amounts.map((t) => t.text).join(' ') });
      }
    }
    return undefined;
  }

  const manifest = FORM_MANIFESTS[formType];
  const anchors = discoverManifestAnchors(rows, manifest.boxes);
  const cells = partitionPageIntoCells(anchors, page.width, page.height);
  const allLabelIds = new Set<number>();
  for (const a of anchors) for (const id of a.labelTokenIds) allLabelIds.add(id);

  // Extract ALL atomic monetary amounts on the page outside label tokens, and assign strictly by cell ownership!
  const allAmounts: AtomicAmount[] = [];
  for (const row of rows) {
    const nonLabel = row.filter((t) => !allLabelIds.has(t.id));
    for (const amt of extractAtomicAmounts(nonLabel)) allAmounts.push(amt);
  }

  for (const amt of allAmounts) {
    const area = Math.max(1, amt.bounds.w * amt.bounds.h);
    const cx = amt.bounds.x + amt.bounds.w * 0.5;
    const cy = amt.bounds.y + amt.bounds.h * 0.5;
    const overlapping = cells.filter((c) => bboxOverlapArea(amt.bounds, c.cell) / area >= 0.15);
    if (overlapping.length > 1) {
      for (const c of overlapping) c.crossingConflict = true;
      continue;
    }
    if (overlapping.length === 1) {
      overlapping[0]!.amounts.push(amt);
      continue;
    }
    // Check center-point containment for very thin amounts.
    const owner = cells.find(
      (c) => cx >= c.cell.x && cx <= c.cell.x + c.cell.w && cy >= c.cell.y && cy <= c.cell.y + c.cell.h,
    );
    if (owner !== undefined) owner.amounts.push(amt);
  }

  // Group cells by target box; duplicate anchors for the same target box on one page -> competingLabels!
  const targetSpecs = manifest.boxes.filter((b) => b.extract);
  for (const spec of targetSpecs) {
    const matching = cells.filter((c) => c.anchor.spec.box === spec.box);
    if (matching.length === 0) {
      boxReads.push({
        kind: 'unresolved',
        formType,
        box: spec.box,
        label: spec.label,
        page: page.pageIndex + 1,
        why: 'noCell',
      });
      continue;
    }
    if (matching.length > 1) {
      boxReads.push({
        kind: 'unresolved',
        formType,
        box: spec.box,
        label: spec.label,
        page: page.pageIndex + 1,
        why: 'competingLabels',
      });
      continue;
    }
    const cell = matching[0]!;
    if (cell.crossingConflict) {
      boxReads.push({
        kind: 'unresolved',
        formType,
        box: spec.box,
        label: spec.label,
        cell: cell.cell,
        page: page.pageIndex + 1,
        why: 'crossesCells',
      });
      continue;
    }
    if (cell.amounts.length === 0) {
      boxReads.push({
        kind: 'blank',
        formType,
        box: spec.box,
        label: spec.label,
        cell: cell.cell,
        page: page.pageIndex + 1,
      });
      continue;
    }
    if (cell.amounts.length > 1) {
      boxReads.push({
        kind: 'unresolved',
        formType,
        box: spec.box,
        label: spec.label,
        cell: cell.cell,
        page: page.pageIndex + 1,
        why: 'multipleAmounts',
      });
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
      cents: amt.cents,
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
  get layout(): AuditedLayout {
    return this.#layout;
  }
  static format(prepared: Prepared): string {
    return prepared.#summary;
  }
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
