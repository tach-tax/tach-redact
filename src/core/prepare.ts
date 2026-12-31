import type { SurvivingToken } from './document.ts';
import { extractSurvivingAmountReads, type SignedCents } from './displayedAmount.ts';
import type { AuditedDocument } from './finalize.ts';
import { resolveManifestCells } from './formCells.ts';
import {
  FORM_MANIFESTS,
  extractPageYearTokens,
  resolveDocumentCalendarYear,
  type CalendarYear,
  type PageYearToken,
  type PreparedFormType,
} from './formManifests.ts';
import { detectPageFormInstances } from './forms.ts';
import { bboxUnion } from './geometry.ts';
import { buildAuditedLayout, type AuditedLayout, type AuditedLayoutPage, type LayoutOptions } from './layout.ts';
import type { BBox, PageData } from './types.ts';

export type { CalendarYear, FormBoxSpec, FormManifest, PageYearToken, PreparedFormType, RevisionDate } from './formManifests.ts';

interface Evidence {
  /** One-based page number. Token IDs are local to this page. */
  readonly page: number;
  readonly tokenIds: readonly number[];
  readonly bounds: BBox;
}

export interface PreparedField extends Evidence {
  readonly formType: PreparedFormType;
  /** Zero-based page-local form instance index (distinguishes 2-up / stacked forms on one page, P1-13). */
  readonly formInstance: number;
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
      readonly formInstance: number;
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
      readonly formInstance: number;
      readonly box: B;
      readonly label: string;
      readonly cell: BBox;
      readonly page: number;
    }
  | {
      readonly kind: 'unresolved';
      readonly formType: F;
      readonly formInstance: number;
      readonly box: B;
      readonly label: string;
      readonly cell?: BBox;
      readonly page: number;
      readonly why: 'noCell' | 'competingLabels' | 'crossesCells' | 'unresolvedSign' | 'multipleAmounts';
    };

export interface FigureLine extends Evidence {
  readonly text: string;
}

function isPreparedFormType(form: string): form is PreparedFormType {
  return form === 'W-2' || form === '1099-INT' || form === '1099-DIV' || form === '1099-NEC';
}

interface PageFormRegion {
  readonly formType: PreparedFormType;
  readonly formInstance: number;
  readonly bounds: BBox;
}

function detectPreparedFormRegions(page: AuditedLayoutPage): readonly PageFormRegion[] {
  const pageData: PageData = {
    pageIndex: page.pageIndex,
    width: page.width,
    height: page.height,
    rawCharCount: 0,
    isImageOnly: false,
    ocrUsed: page.ocrUsed === true,
    ...(page.ruleSegments && page.ruleSegments.length > 0 ? { ruleSegments: page.ruleSegments } : {}),
    tokens: page.tokens.map((t) => ({
      str: t.text,
      x: t.rect.x,
      y: t.rect.y,
      w: t.rect.w,
      h: t.rect.h,
      fontSize: Math.max(t.rect.h, 6),
      page: page.pageIndex,
      tokenIndex: t.id,
      provenance: t.source === 'ocr' ? 'ocr' : 'text',
    })),
  };

  const detected = detectPageFormInstances([pageData]).filter(
    (inst) => inst.isContinuation !== true && inst.formTypes.length > 0,
  );

  // If a page mixes a non-prepared form (e.g. Form 1040) with no distinct region bounds, stay fail-closed.
  const preparedInsts = detected.filter((inst) => inst.formTypes.length === 1 && isPreparedFormType(inst.formTypes[0]!));
  if (preparedInsts.length === 0) return [];
  if (preparedInsts.length !== detected.length) {
    // Allow mixed pages ONLY when every detected instance has explicit spatial partition bounds.
    const allPartitioned = detected.every(
      (inst) =>
        (inst.xMin !== undefined && inst.xMax !== undefined) ||
        (inst.yMin !== undefined && inst.yMax !== undefined),
    );
    if (!allPartitioned) return [];
  }

  return preparedInsts.map((inst, idx) => {
    const x = inst.xMin ?? 0;
    const y = inst.yMin ?? 0;
    const w = Math.max(1, (inst.xMax ?? page.width) - x);
    const h = Math.max(1, (inst.yMax ?? page.height) - y);
    return {
      formType: inst.formTypes[0] as PreparedFormType,
      formInstance: idx,
      bounds: { x, y, w, h },
    };
  });
}

function evidence(page: AuditedLayoutPage, tokens: readonly SurvivingToken[]): Evidence {
  return {
    page: page.pageIndex + 1,
    tokenIds: tokens.map((t) => t.id),
    bounds: tokens.length === 1 ? tokens[0]!.rect : bboxUnion(tokens.map((t) => t.rect)),
  };
}

function tokenInRegion(tok: SurvivingToken, region: BBox): boolean {
  const cx = tok.rect.x + tok.rect.w * 0.5;
  const cy = tok.rect.y + tok.rect.h * 0.5;
  return cx >= region.x && cx <= region.x + region.w && cy >= region.y && cy <= region.y + region.h;
}

/** Pure cell-bound form box extractor (REDACT-S3): partitions same-page form instances & uses canonical DisplayedAmount reads. */
export function extractFormBoxReads(page: AuditedLayoutPage): {
  readonly formType: PreparedFormType | undefined;
  readonly formTypes: readonly PreparedFormType[];
  readonly boxReads: readonly BoxRead[];
} {
  const boxReads: BoxRead[] = [];
  const formTypes = extractPage(page, '', [], boxReads, [], resolveDocumentCalendarYear([page]));
  return { formType: formTypes.length === 1 ? formTypes[0] : undefined, formTypes, boxReads };
}

function extractPage(
  page: AuditedLayoutPage,
  sourceLabel: string,
  fields: PreparedField[],
  boxReads: BoxRead[],
  figures: FigureLine[],
  docTaxYear?: string,
): readonly PreparedFormType[] {
  const regions = detectPreparedFormRegions(page);
  const byId = new Map(page.tokens.map((t) => [t.id, t]));
  const allRows = page.lines.map((line) =>
    line.tokenIds.map((id) => byId.get(id)!).filter((t): t is SurvivingToken => t !== undefined),
  );
  const ocrUsed = page.ocrUsed === true || page.tokens.some((t) => t.source === 'ocr');

  if (regions.length === 0) {
    for (const row of allRows) {
      const reads = extractSurvivingAmountReads(row, page.pageIndex, page.width, page.height, ocrUsed, page.ruleSegments);
      const toks = reads.flatMap((r) => r.tokens);
      if (toks.length > 0) figures.push({ ...evidence(page, toks), text: toks.map((t) => t.text).join(' ') });
    }
    return [];
  }

  // Astra P0-13: Construct canonical page-wide signed atomic amounts BEFORE any region filtering!
  const pageCanonicalReads = extractSurvivingAmountReads(
    page.tokens,
    page.pageIndex,
    page.width,
    page.height,
    ocrUsed,
    page.ruleSegments,
  );
  const pageForms = new Set<PreparedFormType>();
  for (const region of regions) {
    const { formType, formInstance, bounds } = region;
    pageForms.add(formType);
    // Astra P0-12: ALWAYS enforce region bounds whenever bounds are strictly smaller than the full page!
    const isFullPage =
      bounds.x <= 0.5 &&
      bounds.y <= 0.5 &&
      bounds.x + bounds.w >= page.width - 0.5 &&
      bounds.y + bounds.h >= page.height - 0.5;
    const regionTokens = isFullPage ? page.tokens : page.tokens.filter((t) => tokenInRegion(t, bounds));
    const regionIdSet = new Set(regionTokens.map((t) => t.id));
    const regionRows = isFullPage
      ? allRows
      : allRows.map((r) => r.filter((t) => regionIdSet.has(t.id))).filter((r) => r.length > 0);

    const manifest = FORM_MANIFESTS[formType];
    const cells = resolveManifestCells(
      regionTokens,
      regionRows,
      manifest,
      page.pageIndex,
      page.width,
      page.height,
      bounds,
      ocrUsed,
      pageCanonicalReads,
      docTaxYear,
      page.ruleSegments,
    );

    const targetSpecs = manifest.boxes.filter((b) => b.extract);
    for (const spec of targetSpecs) {
      const matching = cells.filter((c) => c.anchor.extractableMatch && c.anchor.spec.box === spec.box);
      if (matching.length === 0) {
        boxReads.push({ kind: 'unresolved', formType, formInstance, box: spec.box, label: spec.label, page: page.pageIndex + 1, why: 'noCell' });
        continue;
      }
      if (matching.length > 1) {
        boxReads.push({ kind: 'unresolved', formType, formInstance, box: spec.box, label: spec.label, page: page.pageIndex + 1, why: 'competingLabels' });
        continue;
      }
      const cell = matching[0]!;
      if (cell.crossingConflict) {
        boxReads.push({ kind: 'unresolved', formType, formInstance, box: spec.box, label: spec.label, cell: cell.cell, page: page.pageIndex + 1, why: 'crossesCells' });
        continue;
      }
      if (cell.unresolvedSignConflict) {
        boxReads.push({ kind: 'unresolved', formType, formInstance, box: spec.box, label: spec.label, cell: cell.cell, page: page.pageIndex + 1, why: 'unresolvedSign' });
        continue;
      }
      if (cell.malformedMoneyConflict) {
        boxReads.push({
          kind: 'unresolved',
          formType,
          formInstance,
          box: spec.box,
          label: spec.label,
          cell: cell.cell,
          page: page.pageIndex + 1,
          why: cell.amounts.length >= 1 ? 'multipleAmounts' : 'unresolvedSign',
        });
        continue;
      }
      if (cell.competingSummaryConflict && cell.amounts.length === 0) {
        boxReads.push({ kind: 'unresolved', formType, formInstance, box: spec.box, label: spec.label, cell: cell.cell, page: page.pageIndex + 1, why: 'competingLabels' });
        continue;
      }
      if (cell.amounts.length === 0) {
        boxReads.push({ kind: 'blank', formType, formInstance, box: spec.box, label: spec.label, cell: cell.cell, page: page.pageIndex + 1 });
        continue;
      }
      if (cell.amounts.length > 1) {
        boxReads.push({ kind: 'unresolved', formType, formInstance, box: spec.box, label: spec.label, cell: cell.cell, page: page.pageIndex + 1, why: 'multipleAmounts' });
        continue;
      }

      const amt = cell.amounts[0]!;
      const ev = evidence(page, amt.tokens);
      const read: Extract<BoxRead, { readonly kind: 'read' }> = {
        kind: 'read',
        formType,
        formInstance,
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
        formInstance: read.formInstance,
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
  }

  return [...pageForms];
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

    const resolvedYear = resolveDocumentCalendarYear(layout.pages);
    if (resolvedYear !== undefined) this.taxYear = resolvedYear;

    for (const page of layout.pages) {
      for (const form of extractPage(page, sourceLabel, fields, boxReads, figures, resolvedYear)) forms.add(form);
      for (const yt of extractPageYearTokens(page)) yearTokens.push(yt);
    }

    const repeatedFormKey = new Set<string>();
    const seenInst = new Map<string, Set<number>>();
    for (const f of fields) {
      const k = `${f.page}:${f.formType}`;
      let s = seenInst.get(k);
      if (!s) { s = new Set(); seenInst.set(k, s); }
      s.add(f.formInstance);
      if (s.size > 1) repeatedFormKey.add(k);
    }

    this.formTypes = Object.freeze([...forms]);
    this.fields = Object.freeze(fields.map((f) => Object.freeze(f)));
    this.boxReads = Object.freeze(boxReads.map((b) => Object.freeze(b)));
    this.figureLines = Object.freeze(figures.map((f) => Object.freeze(f)));
    this.yearTokens = Object.freeze(yearTokens.map((y) => Object.freeze(y)));
    this.#summary = [
      [sourceLabel, this.taxYear, ...forms].filter(Boolean).join(' '),
      ...fields.map((f) => {
        const instTag = repeatedFormKey.has(`${f.page}:${f.formType}`) ? ` #${f.formInstance + 1}` : '';
        return `p. ${f.page} ${f.formType}${instTag} Box ${f.box} ${f.label}  ${f.value}`;
      }),
      ...figures.map((f) => `p. ${f.page}  ${f.text}`),
    ].join('\n');
    Object.freeze(this);
  }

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
