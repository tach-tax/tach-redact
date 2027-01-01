import { classifyPrefix, hasVerticalRuleBetween } from './amountOwnership.ts';
import { extractSurvivingAmountReads } from './displayedAmount.ts';
import { normalizeMoneySignText } from './moneySyntax.ts';
import type { SurvivingPage, SurvivingToken } from './document.ts';
import { AuditedDocument } from './finalize.ts';
import { asRasterBBox, bboxUnion, rotateBBoxToUpright } from './geometry.ts';
import type { BBox, RuleSegment } from './types.ts';

export interface AuditedPageView {
  readonly pageIndex: number;
  readonly width: number;
  readonly height: number;
  readonly survivingBoxes: readonly { readonly id: number; readonly rect: BBox }[];
  readonly redactedPng?: Uint8Array;
}

export interface TableProposal {
  readonly bounds: BBox;
  readonly cells: readonly { readonly row: number; readonly column: number; readonly bounds: BBox }[];
}

export interface LayoutProvider {
  locate(page: AuditedPageView): Promise<readonly TableProposal[]>;
  dispose?(): Promise<void>;
}

export interface LayoutOptions {
  readonly layoutProvider?: LayoutProvider;
}

export interface AuditedLine {
  readonly bounds: BBox;
  readonly tokenIds: readonly number[];
  readonly text: string;
}

export interface Cell extends AuditedLine {
  readonly row: number;
  readonly column: number;
}

export interface AuditedTable {
  readonly bounds: BBox;
  readonly cells: readonly Cell[];
}

export interface AuditedLayoutPage extends SurvivingPage {
  readonly lines: readonly AuditedLine[];
  readonly tables: readonly AuditedTable[];
}

export interface AuditedLayout {
  readonly pages: readonly AuditedLayoutPage[];
}

function invalid(): never {
  throw new TypeError('Invalid layout proposal.');
}

function record(value: unknown, keys: string[], strict: boolean): Record<string, unknown> {
  if (typeof value !== 'object' || !value || Array.isArray(value) ||
      !keys.every(k => Object.hasOwn(value, k)) || (strict && Object.keys(value).length !== keys.length)) invalid();
  return value as Record<string, unknown>;
}

function index(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid();
  return value;
}

function contains(outer: BBox, inner: BBox): boolean {
  return outer.x <= inner.x && outer.y <= inner.y &&
    outer.x + outer.w >= inner.x + inner.w && outer.y + outer.h >= inner.y + inner.h;
}

/** Copy numeric primitives only, even for an in-process provider returning custom objects. */
export function parseProposals(value: unknown, width: number, height: number, strict = true): TableProposal[] {
  function box(raw: unknown, parent: BBox): BBox {
    const { x, y, w, h } = record(raw, ['x', 'y', 'w', 'h'], strict);
    if (typeof x !== 'number' || typeof y !== 'number' || typeof w !== 'number' || typeof h !== 'number' ||
        ![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0 || !contains(parent, { x, y, w, h })) invalid();
    return { x, y, w, h };
  }

  if (!Array.isArray(value) || value.length > 256) invalid();
  const tables: TableProposal[] = [];
  let remaining = 4096;
  for (const raw of value) {
    const table = record(raw, ['bounds', 'cells'], strict);
    const bounds = box(table.bounds, { x: 0, y: 0, w: width, h: height });
    const items = table.cells;
    if (!Array.isArray(items) || items.length > remaining) invalid();
    const seen = new Set<string>();
    const cells = [];
    for (const item of items) {
      const cell = record(item, ['row', 'column', 'bounds'], strict);
      const row = index(cell.row);
      const column = index(cell.column);
      const key = `${row}:${column}`;
      if (seen.has(key)) invalid();
      seen.add(key);
      cells.push({ row, column, bounds: box(cell.bounds, bounds) });
      remaining--;
    }
    tables.push({ bounds, cells });
  }
  return tables;
}

function line(tokens: readonly SurvivingToken[], bounds = bboxUnion(tokens.map(t => t.rect))): AuditedLine {
  return { bounds, tokenIds: tokens.map(t => t.id), text: tokens.map(t => t.text).join(' ') };
}

function hasHorizontalRuleBetween(a: BBox, b: BBox, rules?: readonly RuleSegment[]): boolean {
  if (!rules || rules.length === 0) return false;
  const ya = a.y + a.h * 0.5;
  const yb = b.y + b.h * 0.5;
  const y0 = Math.min(ya, yb);
  const y1 = Math.max(ya, yb);
  if (y1 - y0 < 0.5) return false;
  const xMin = Math.min(a.x, b.x);
  const xMax = Math.max(a.x + a.w, b.x + b.w);
  return rules.some((r) => r.orientation === 'h' && r.pos > y0 && r.pos < y1 && r.end >= xMin + 1 && r.start <= xMax - 1);
}

function rowsOf(page: SurvivingPage): SurvivingToken[][] {
  const { tokens, ruleSegments } = page;
  const mid = (t: SurvivingToken) => t.rect.y + t.rect.h / 2;
  const isDetachedSign = (t: SurvivingToken): boolean => {
    const s = t.text.trim();
    if (/^[-−–—+()\[\]]$/.test(s)) return true;
    const pk = classifyPrefix(normalizeMoneySignText(s));
    return pk !== null && pk !== 'dollar';
  };
  const nonSigns = tokens.filter((t) => !isDetachedSign(t)).sort((a, b) => mid(a) - mid(b) || a.id - b.id);
  const signs = tokens.filter(isDetachedSign).sort((a, b) => mid(a) - mid(b) || a.id - b.id);
  const rows: SurvivingToken[][] = [];
  for (const t of nonSigns) {
    const row = rows.at(-1);
    const anchor = row?.[0];
    if (row && anchor && mid(t) - mid(anchor) <= Math.max(t.rect.h, anchor.rect.h) * 0.5) row.push(t);
    else rows.push([t]);
  }
  // Canonical monetary ownership from extractSurvivingAmountReads: preserve resolved sign-to-amount binding!
  const rowByTokenId = new Map<number, SurvivingToken[]>();
  for (const row of rows) for (const t of row) rowByTokenId.set(t.id, row);
  const ownerRowBySignId = new Map<number, SurvivingToken[]>();
  for (const entry of extractSurvivingAmountReads(tokens, page.pageIndex, page.width, page.height, page.ocrUsed, ruleSegments)) {
    const core = entry.tokens.find((t) => !isDetachedSign(t) && /\d/.test(t.text));
    const coreRow = core !== undefined ? rowByTokenId.get(core.id) : undefined;
    if (coreRow === undefined) continue;
    for (const et of entry.tokens) {
      if (isDetachedSign(et)) ownerRowBySignId.set(et.id, coreRow);
    }
  }
  for (const s of signs) {
    const ownedRow = ownerRowBySignId.get(s.id);
    if (ownedRow !== undefined) {
      ownedRow.push(s);
      continue;
    }
    const sTrim = s.text.trim();
    const sPrefix = classifyPrefix(normalizeMoneySignText(sTrim));
    const isOpenSign = /^[-−–—+(\[]$/.test(sTrim) || (sPrefix !== null && sPrefix !== 'dollar');
    let bestRow: SurvivingToken[] | undefined;
    let bestScore = Infinity;
    for (const row of rows) {
      for (const r of row) {
        if (hasVerticalRuleBetween(s.rect, r.rect, ruleSegments) || hasHorizontalRuleBetween(s.rect, r.rect, ruleSegments)) continue;
        const maxH = Math.max(s.rect.h, r.rect.h);
        const dy = Math.abs(mid(s) - mid(r));
        const gapRight = r.rect.x - (s.rect.x + s.rect.w);
        const gapLeft = s.rect.x - (r.rect.x + r.rect.w);
        const dx = Math.max(gapLeft, gapRight);
        if (dy > maxH * 0.65 || dx > Math.max(maxH * 3.0, 28)) continue;
        const isNum = /[\d$]/.test(r.text);
        const preferredSide = isOpenSign ? gapRight >= -2 && isNum : gapLeft >= -2 && isNum;
        const score = (preferredSide ? 0 : 100) + Math.max(0, dx) * 2.5 + dy;
        if (score < bestScore) { bestScore = score; bestRow = row; }
      }
    }
    if (bestRow) bestRow.push(s);
    else rows.push([s]);
  }
  rows.sort((a, b) => mid(a[0]!) - mid(b[0]!) || a[0]!.id - b[0]!.id);
  for (const row of rows) row.sort((a, b) => a.rect.x - b.rect.x || a.id - b.id);
  return rows;
}

/** Plain text for local copy and paste, using only finalization-issued survivors. */
export function toUprightSurvivingPage(page: SurvivingPage): SurvivingPage {
  const rot = page.rotationDeg ?? 0;
  if (rot === 0) return page;
  const swapped = rot === 90 || rot === 270;
  const width = swapped ? page.height : page.width;
  const height = swapped ? page.width : page.height;
  const tokens = page.tokens.map((t) => {
    const up = rotateBBoxToUpright(asRasterBBox(t.rect), page.width, page.height, rot);
    return { ...t, rect: { x: up.x, y: up.y, w: up.w, h: up.h } };
  });
  const ruleSegments = page.ruleSegments?.map((r) => {
    const rb = r.orientation === 'h' ? { x: r.start, y: r.pos, w: r.end - r.start, h: 1 } : { x: r.pos, y: r.start, w: 1, h: r.end - r.start };
    const up = rotateBBoxToUpright(asRasterBBox(rb), page.width, page.height, rot);
    const orient: 'h' | 'v' = swapped ? (r.orientation === 'h' ? 'v' : 'h') : r.orientation;
    return orient === 'h'
      ? { orientation: 'h' as const, pos: up.y + up.h * 0.5, start: up.x, end: up.x + up.w }
      : { orientation: 'v' as const, pos: up.x + up.w * 0.5, start: up.y, end: up.y + up.h };
  });
  return { ...page, width, height, tokens, ...(ruleSegments ? { ruleSegments } : {}) };
}

export function formatAuditedText(doc: AuditedDocument): string {
  return AuditedDocument.pagesOf(doc).map(rawPage => {
    const page = toUprightSurvivingPage(rawPage);
    const lines = rowsOf(page).map(row => line(row).text);
    return [`Page ${page.pageIndex + 1}`, ...lines].join('\n');
  }).join('\n\n');
}

// Split at gutters or drawn vertical rules, then cluster aligned column starts across adjacent rows.
function clusterTables(rows: SurvivingToken[][], ruleSegments?: readonly RuleSegment[]): AuditedTable[] {
  const tables: AuditedTable[] = [];
  let group: AuditedLine[][] = [];
  const flush = () => {
    if (group.length < 2) {
      group = [];
      return;
    }
    const columns: BBox[] = [];
    for (const { bounds } of group.flat().sort((a, b) => a.bounds.x - b.bounds.x)) {
      const last = columns.at(-1);
      if (!last || bounds.x - last.x > Math.max(bounds.h, last.h)) columns.push(bounds);
    }
    const cells = group.flatMap((parts, row) => parts.map(part => ({
      ...part, row, column: columns.findLastIndex(c => c.x <= part.bounds.x),
    })));
    tables.push({ bounds: bboxUnion(cells.map(c => c.bounds)), cells });
    group = [];
  };
  for (const row of rows) {
    const parts: SurvivingToken[][] = [];
    for (const t of row) {
      const part = parts.at(-1);
      const prevTok = part?.at(-1);
      const prev = prevTok?.rect;
      if (part && prev && t.rect.x - prev.x - prev.w < Math.max(prev.h, t.rect.h) * 1.5 && !hasVerticalRuleBetween(prev, t.rect, ruleSegments)) part.push(t);
      else parts.push([t]);
    }
    const last = group.at(-1)?.[0]?.bounds;
    if (parts.length < 2 || (last && row[0]!.rect.y - last.y > 4 * last.h)) flush();
    if (parts.length >= 2) group.push(parts.map(p => line(p)));
  }
  flush();
  return tables;
}

async function locateTables(page: SurvivingPage, ordered: SurvivingToken[], provider: LayoutProvider): Promise<AuditedTable[]> {
  const { pageIndex, width, height } = page;
  const proposed = await provider.locate({
    pageIndex, width, height, survivingBoxes: page.tokens.map(({ id, rect }) => ({ id, rect: { ...rect } })),
  });
  const tables = parseProposals(proposed, width, height, false);
  // A token belongs to at most one cell across the entire page. Prefer the tightest enclosing box.
  const owners = new Map<number, BBox>();
  for (const { cells } of tables) {
    for (const { bounds } of cells) {
      for (const t of ordered) {
        const prev = owners.get(t.id);
        if (contains(bounds, t.rect) && (!prev || bounds.w * bounds.h < prev.w * prev.h)) owners.set(t.id, bounds);
      }
    }
  }
  return tables.map(({ bounds, cells }) => ({
    bounds,
    cells: cells.map(({ row, column, bounds: box }) => ({
      row, column, ...line(ordered.filter(t => owners.get(t.id) === box), box),
    })).sort((a, b) => a.row - b.row || a.column - b.column),
  }));
}

export async function buildAuditedLayout(doc: AuditedDocument, options: LayoutOptions = {}): Promise<AuditedLayout> {
  const pages: AuditedLayoutPage[] = [];
  for (const rawPage of AuditedDocument.pagesOf(doc)) {
    const page = toUprightSurvivingPage(rawPage);
    const rows = rowsOf(page);
    const tables = options.layoutProvider
      ? await locateTables(page, rows.flat(), options.layoutProvider)
      : clusterTables(rows, page.ruleSegments);
    pages.push({ ...page, lines: rows.map(row => line(row)), tables });
  }
  return { pages };
}
