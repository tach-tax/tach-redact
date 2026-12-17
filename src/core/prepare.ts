import type { SurvivingToken } from './document.ts';
import type { AuditedDocument } from './finalize.ts';
import { bboxUnion } from './geometry.ts';
import { buildAuditedLayout, type AuditedLayout, type AuditedLayoutPage, type LayoutOptions } from './layout.ts';
import type { BBox } from './types.ts';

export type PreparedFormType = 'W-2' | '1099-INT' | '1099-DIV' | '1099-NEC';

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
  readonly sourceLabel: string;
  /** Strength of the association with the box label, independent of OCR accuracy. */
  readonly confidence: 'high' | 'medium';
}

export interface FigureLine extends Evidence {
  readonly text: string;
}

interface Rule {
  readonly box: string;
  readonly label: string;
  readonly pattern: RegExp;
}

const rules: Record<PreparedFormType, readonly Rule[]> = {
  'W-2': [
    { box: '1', label: 'Wages, tips, other compensation', pattern: /^wages(?:,? tips,? other comp(?:ensation)?\.?)?$/i },
    { box: '2', label: 'Federal income tax withheld', pattern: /^federal (?:income )?tax (?:withheld|withholding)$/i },
  ],
  '1099-INT': [{ box: '1', label: 'Interest income', pattern: /^interest income$/i }],
  '1099-DIV': [
    { box: '1a', label: 'Total ordinary dividends', pattern: /^(?:total )?ordinary dividends$/i },
    { box: '1b', label: 'Qualified dividends', pattern: /^qualified dividends$/i },
  ],
  '1099-NEC': [{ box: '1', label: 'Nonemployee compensation', pattern: /^non[- ]?employee compensation$/i }],
};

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

function evidence(page: AuditedLayoutPage, tokens: SurvivingToken[]): Evidence {
  return {
    page: page.pageIndex + 1,
    tokenIds: tokens.map(t => t.id),
    bounds: tokens.length === 1 ? tokens[0]!.rect : bboxUnion(tokens.map(t => t.rect)),
  };
}

const money = /^(?:[-−+]?\$?|\$[-−]?)(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2})?$/;
const prefix = /^(?:[-−+$]|\(\$?)$/;
function isAmount(text: string): boolean {
  const amount = text.startsWith('(') && text.endsWith(')') ? text.slice(1, -1) : text;
  return money.test(amount) && /\$|\.\d{2}$|,\d{3}/.test(amount);
}

// Never join adjacent numeric tokens into a different number. A split sign or
// currency marker belongs to the same evidence as the digits.
function amountTokens(tokens: SurvivingToken[]): SurvivingToken[] | undefined {
  if (!tokens.length || tokens.length > 4) return undefined;
  const end = tokens.at(-1)!.text === ')' ? tokens.length - 2 : tokens.length - 1;
  if (end < 0 || !tokens.slice(0, end).every(t => prefix.test(t.text))) return undefined;
  return isAmount(tokens.map(t => t.text).join('')) ? tokens : undefined;
}

function monetaryTokens(row: SurvivingToken[]): SurvivingToken[] {
  const result: SurvivingToken[] = [];
  for (let i = 0; i < row.length; i++) {
    const start = i;
    while (i < row.length && prefix.test(row[i]!.text)) i++;
    if (row[i + 1]?.text === ')') i++;
    const amount = amountTokens(row.slice(start, i + 1));
    if (amount) result.push(...amount);
  }
  return result;
}

function extractPage(page: AuditedLayoutPage, sourceLabel: string, fields: PreparedField[], figures: FigureLine[]) {
  const formType = formOnPage(page);
  const byId = new Map(page.tokens.map(t => [t.id, t]));
  const rows = page.lines.map(line => line.tokenIds.map(id => byId.get(id)!));
  if (!formType) {
    // Keep only monetary tokens. Neighboring free text could contain names or account labels.
    for (const row of rows) {
      const amounts = monetaryTokens(row);
      if (amounts.length) figures.push({ ...evidence(page, amounts), text: amounts.map(t => t.text).join(' ') });
    }
    return;
  }

  // Read deterministic lines only. Provider placement must never select a tax value.
  const candidates: PreparedField[] = [];
  for (const [i, row] of rows.entries()) {
    for (const [start, anchor] of row.entries()) {
      const box = anchor.text.replace(/[.:]$/, '').toLowerCase();
      const rule = rules[formType].find(r => r.box === box);
      if (!rule) continue;
      const explicit = /^box$/i.test(row[start - 1]?.text ?? '');
      const left = explicit ? row[start - 1]!.rect.x : anchor.rect.x;
      let end = start + 1;
      while (end < row.length && !/^(?:box|\d{1,2}[a-z]?[.:]?)$/i.test(row[end]!.text)) end++;
      const rest = row.slice(start + 1, end);
      const firstAmount = rest.findIndex(t => isAmount(t.text) || prefix.test(t.text));
      const labelTokens = firstAmount < 0 ? rest : rest.slice(0, firstAmount);
      const label = labelTokens.map(t => t.text).join(' ').replace(/\s*[:.]$/, '');
      if (!(explicit && !label) && !rule.pattern.test(label)) continue;

      let tokens: SurvivingToken[] | undefined;
      if (firstAmount >= 0) {
        tokens = amountTokens(rest.slice(firstAmount));
      } else {
        const height = anchor.rect.h;
        const last = labelTokens.at(-1)?.rect ?? anchor.rect;
        const right = Math.min(row[end]?.rect.x ?? page.width, Math.max(last.x + last.w + height, left + 8 * height));
        const below = (rows[i + 1] ?? []).filter(t =>
          t.rect.y - anchor.rect.y <= height * 3.5 && t.rect.x >= left - height && t.rect.x < right);
        tokens = amountTokens(below);
      }
      if (tokens) candidates.push({
        formType, box, label: rule.label, value: tokens.map(t => t.text).join(' '), sourceLabel,
        ...evidence(page, tokens), confidence: firstAmount >= 0 ? 'high' : 'medium',
      });
    }
  }
  for (const field of candidates) {
    if (!candidates.some(other => other !== field &&
        (other.box === field.box || other.tokenIds.some(id => field.tokenIds.includes(id))))) fields.push(field);
  }
  return formType;
}

const issuer = Symbol();

class Prepared {
  readonly sourceLabel: string;
  readonly fields: readonly PreparedField[];
  readonly figureLines: readonly FigureLine[];
  readonly formTypes: readonly PreparedFormType[];
  readonly taxYear?: string;
  readonly #layout: AuditedLayout;
  readonly #summary: string;

  constructor(key: typeof issuer, layout: AuditedLayout, sourceLabel: string) {
    if (key !== issuer || typeof sourceLabel !== 'string') throw new TypeError('Invalid preparation input.');
    this.#layout = layout;
    this.sourceLabel = sourceLabel;
    const fields: PreparedField[] = [];
    const figures: FigureLine[] = [];
    const forms = new Set<PreparedFormType>();
    const years = new Set<string>();
    for (const page of layout.pages) {
      const form = extractPage(page, sourceLabel, fields, figures);
      if (form) forms.add(form);
      for (const { text } of page.lines) {
        if (/\b(?:tax year|calendar year|W-2|1099-[A-Z]+)\b/i.test(text)) {
          for (const [, year] of text.matchAll(/(?:^|\s|\()(20\d{2})(?=\s|\)|$)/g)) years.add(year!);
        }
      }
    }
    if (years.size === 1) this.taxYear = [...years][0]!;
    this.formTypes = Object.freeze([...forms]);
    this.fields = Object.freeze(fields.map(f => Object.freeze(f)));
    this.figureLines = Object.freeze(figures.map(f => Object.freeze(f)));
    this.#summary = [
      [sourceLabel, this.taxYear, ...forms].filter(Boolean).join(' '),
      ...fields.map(f => `p. ${f.page} ${f.formType} Box ${f.box} ${f.label}  ${f.value}`),
      ...figures.map(f => `p. ${f.page}  ${f.text}`),
    ].join('\n');
    Object.freeze(this);
  }

  // Layout remains available to local viewers, outside the serializable fields bundle.
  get layout(): AuditedLayout { return this.#layout; }
  static format(prepared: Prepared): string { return prepared.#summary; }
}

export type PreparedDocument = Prepared;

export async function prepareAuditedDocument(
  doc: AuditedDocument, sourceLabel: string, options: LayoutOptions = {},
): Promise<PreparedDocument> {
  return new Prepared(issuer, await buildAuditedLayout(doc, options), sourceLabel);
}

export function formatAuditedFiguresText(prepared: PreparedDocument): string {
  return Prepared.format(prepared);
}
