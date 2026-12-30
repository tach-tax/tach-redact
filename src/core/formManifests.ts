import { bboxUnion } from './geometry.ts';
import type { AuditedLayoutPage } from './layout.ts';
import type { SurvivingToken } from './document.ts';
import type { BBox } from './types.ts';

/**
 * REDACT-S3 & REDACT-S6:
 *  - Pinned official IRS form box manifests listing EVERY printed box (both target and competing boxes)
 *    so 2D cell partitioning happens across the full form before any candidate amount filtering.
 *  - Disjoint branded `CalendarYear` vs `RevisionDate` so a form revision date (`(Rev. January 2024)`)
 *    can NEVER mint a `CalendarYear` or populate `taxYear`.
 */

export type PreparedFormType = 'W-2' | '1099-INT' | '1099-DIV' | '1099-NEC';

export interface FormBoxSpec {
  readonly box: string;
  readonly label: string;
  readonly pattern: RegExp;
  /** True only for boxes extracted into PreparedDocument.fields; false for competing boxes that still partition cells! */
  readonly extract: boolean;
}

export interface FormManifest {
  readonly formType: PreparedFormType;
  readonly boxes: readonly FormBoxSpec[];
}

export const FORM_MANIFESTS: Readonly<Record<PreparedFormType, FormManifest>> = {
  'W-2': {
    formType: 'W-2',
    boxes: [
      { box: 'a', label: "Employee's social security number", pattern: /^employee(?:['’]s|s)?\s+social\s+security\s+(?:number|no\.?)$/i, extract: false },
      { box: 'b', label: 'Employer identification number (EIN)', pattern: /^employer\s+(?:identification|id)\s+number(?:\s*\(ein\))?$/i, extract: false },
      { box: 'c', label: "Employer's name, address, and ZIP code", pattern: /^employer(?:['’]s|s)?\s+name/i, extract: false },
      { box: 'd', label: 'Control number', pattern: /^control\s+number$/i, extract: false },
      { box: 'e', label: "Employee's first name and initial", pattern: /^employee(?:['’]s|s)?\s+(?:first\s+)?name/i, extract: false },
      { box: 'f', label: "Employee's address and ZIP code", pattern: /^employee(?:['’]s|s)?\s+address/i, extract: false },
      { box: '1', label: 'Wages, tips, other compensation', pattern: /^wages(?:,?\s*tips,?\s*other\s+comp(?:ensation)?\.?)?$/i, extract: true },
      { box: '2', label: 'Federal income tax withheld', pattern: /^federal\s+(?:income\s+)?tax\s+(?:withheld|withholding)$/i, extract: true },
      { box: '3', label: 'Social security wages', pattern: /^social\s+security\s+wages$/i, extract: false },
      { box: '4', label: 'Social security tax withheld', pattern: /^social\s+security\s+tax\s+(?:withheld|withholding)$/i, extract: false },
      { box: '5', label: 'Medicare wages and tips', pattern: /^medicare\s+wages(?:\s+and\s+tips)?$/i, extract: false },
      { box: '6', label: 'Medicare tax withheld', pattern: /^medicare\s+tax\s+(?:withheld|withholding)$/i, extract: false },
      { box: '7', label: 'Social security tips', pattern: /^social\s+security\s+tips$/i, extract: false },
      { box: '8', label: 'Allocated tips', pattern: /^allocated\s+tips$/i, extract: false },
      { box: '10', label: 'Dependent care benefits', pattern: /^dependent\s+care\s+benefits$/i, extract: false },
      { box: '11', label: 'Nonqualified plans', pattern: /^nonqualified\s+plans$/i, extract: false },
      { box: '12a', label: 'Code 12a', pattern: /^(?:see\s+instructions\s+for\s+box\s+12|code\b.*)?$/i, extract: false },
      { box: '12b', label: 'Code 12b', pattern: /^(?:code\b.*)?$/i, extract: false },
      { box: '12c', label: 'Code 12c', pattern: /^(?:code\b.*)?$/i, extract: false },
      { box: '12d', label: 'Code 12d', pattern: /^(?:code\b.*)?$/i, extract: false },
      { box: '13', label: 'Statutory employee / Retirement plan / Third-party sick pay', pattern: /^(?:statutory\s+employee|retirement\s+plan)/i, extract: false },
      { box: '14', label: 'Other', pattern: /^other$/i, extract: false },
      { box: '15', label: 'State', pattern: /^state(?:\s+employer(?:['’]s|s)?\s+state\s+id.*)?$/i, extract: false },
      { box: '16', label: 'State wages, tips, etc.', pattern: /^state\s+wages(?:,?\s*tips,?\s*etc\.?)?$/i, extract: false },
      { box: '17', label: 'State income tax', pattern: /^state\s+(?:income\s+)?tax(?:\s+withheld)?$/i, extract: false },
      { box: '18', label: 'Local wages, tips, etc.', pattern: /^local\s+wages(?:,?\s*tips,?\s*etc\.?)?$/i, extract: false },
      { box: '19', label: 'Local income tax', pattern: /^local\s+(?:income\s+)?tax$/i, extract: false },
      { box: '20', label: 'Locality name', pattern: /^locality\s+name$/i, extract: false },
    ],
  },
  '1099-INT': {
    formType: '1099-INT',
    boxes: [
      { box: '1', label: 'Interest income', pattern: /^interest\s+income$/i, extract: true },
      { box: '2', label: 'Early withdrawal penalty', pattern: /^early\s+withdrawal\s+penalty$/i, extract: false },
      { box: '3', label: 'Interest on U.S. Savings Bonds and Treasury obligations', pattern: /^interest\s+on\s+u\.?s\.?\s+savings\s+bonds(?:\s+and\s+treas(?:ury|\.)?\s+obligations)?$/i, extract: false },
      { box: '4', label: 'Federal income tax withheld', pattern: /^federal\s+income\s+tax\s+withheld$/i, extract: false },
      { box: '5', label: 'Investment expenses', pattern: /^investment\s+expenses$/i, extract: false },
      { box: '6', label: 'Foreign tax paid', pattern: /^foreign\s+tax\s+paid$/i, extract: false },
      { box: '7', label: 'Foreign country or U.S. territory', pattern: /^foreign\s+country/i, extract: false },
      { box: '8', label: 'Tax-exempt interest', pattern: /^tax-?exempt\s+interest$/i, extract: false },
      { box: '9', label: 'Specified private activity bond interest', pattern: /^specified\s+private\s+activity\s+bond\s+interest$/i, extract: false },
      { box: '10', label: 'Market discount', pattern: /^market\s+discount$/i, extract: false },
      { box: '11', label: 'Bond premium', pattern: /^bond\s+premium$/i, extract: false },
      { box: '12', label: 'Bond premium on Treasury obligations', pattern: /^bond\s+premium\s+on\s+treasury/i, extract: false },
      { box: '13', label: 'Bond premium on tax-exempt bond', pattern: /^bond\s+premium\s+on\s+tax-?exempt/i, extract: false },
      { box: '14', label: 'Tax-exempt and tax credit bond CUSIP no.', pattern: /^tax-?exempt\s+and\s+tax\s+credit\s+bond\s+cusip/i, extract: false },
      { box: '15', label: 'State', pattern: /^state$/i, extract: false },
      { box: '16', label: 'State identification no.', pattern: /^state\s+identification/i, extract: false },
      { box: '17', label: 'State tax withheld', pattern: /^state\s+tax\s+withheld$/i, extract: false },
    ],
  },
  '1099-DIV': {
    formType: '1099-DIV',
    boxes: [
      { box: '1a', label: 'Total ordinary dividends', pattern: /^(?:total\s+)?ordinary\s+dividends$/i, extract: true },
      { box: '1b', label: 'Qualified dividends', pattern: /^qualified\s+dividends$/i, extract: true },
      { box: '2a', label: 'Total capital gain distr.', pattern: /^total\s+capital\s+gain\s+distr/i, extract: false },
      { box: '2b', label: 'Unrecap. Sec. 1250 gain', pattern: /^unrecap\.?\s*sec\.?\s*1250\s+gain$/i, extract: false },
      { box: '2c', label: 'Section 1202 gain', pattern: /^section\s+1202\s+gain$/i, extract: false },
      { box: '2d', label: 'Collectibles (28%) gain', pattern: /^collectibles\s*\(28%\)\s*gain$/i, extract: false },
      { box: '2e', label: 'Section 897 ordinary dividends', pattern: /^section\s+897\s+ordinary\s+dividends$/i, extract: false },
      { box: '2f', label: 'Section 897 capital gain', pattern: /^section\s+897\s+capital\s+gain$/i, extract: false },
      { box: '3', label: 'Nondividend distributions', pattern: /^nondividend\s+distributions$/i, extract: false },
      { box: '4', label: 'Federal income tax withheld', pattern: /^federal\s+income\s+tax\s+withheld$/i, extract: false },
      { box: '5', label: 'Section 199A dividends', pattern: /^section\s+199a\s+dividends$/i, extract: false },
      { box: '6', label: 'Investment expenses', pattern: /^investment\s+expenses$/i, extract: false },
      { box: '7', label: 'Foreign tax paid', pattern: /^foreign\s+tax\s+paid$/i, extract: false },
      { box: '8', label: 'Foreign country or U.S. territory', pattern: /^foreign\s+country/i, extract: false },
      { box: '9', label: 'Cash liquidation distributions', pattern: /^cash\s+liquidation\s+distributions$/i, extract: false },
      { box: '10', label: 'Noncash liquidation distributions', pattern: /^noncash\s+liquidation\s+distributions$/i, extract: false },
      { box: '11', label: 'FATCA filing requirement', pattern: /^fatca\s+filing\s+requirement$/i, extract: false },
      { box: '12', label: 'Exempt-interest dividends', pattern: /^exempt-?interest\s+dividends$/i, extract: false },
      { box: '13', label: 'Specified private activity bond interest dividends', pattern: /^specified\s+private\s+activity\s+bond/i, extract: false },
      { box: '14', label: 'State', pattern: /^state$/i, extract: false },
      { box: '15', label: 'State identification no.', pattern: /^state\s+identification/i, extract: false },
      { box: '16', label: 'State tax withheld', pattern: /^state\s+tax\s+withheld$/i, extract: false },
    ],
  },
  '1099-NEC': {
    formType: '1099-NEC',
    boxes: [
      { box: '1', label: 'Nonemployee compensation', pattern: /^non[- ]?employee\s+compensation$/i, extract: true },
      { box: '2', label: 'Payer made direct sales totaling $5,000 or more', pattern: /^payer\s+made\s+direct\s+sales/i, extract: false },
      { box: '4', label: 'Federal income tax withheld', pattern: /^federal\s+income\s+tax\s+withheld$/i, extract: false },
      { box: '5', label: 'State tax withheld', pattern: /^state\s+tax\s+withheld$/i, extract: false },
      { box: '6', label: "State/Payer's state no.", pattern: /^state\/payer(?:['’]s|s)?\s+state\s+no\.?$/i, extract: false },
      { box: '7', label: 'State income', pattern: /^state\s+income$/i, extract: false },
    ],
  },
};

declare const calendarYearBrand: unique symbol;
declare const revisionDateBrand: unique symbol;

/** Branded tax/calendar year authorized ONLY by an unambiguous calendar-year role (never a form revision date). */
export type CalendarYear = string & { readonly [calendarYearBrand]: 'CalendarYear' };

/** Branded IRS form revision date (e.g. `(Rev. January 2024)` or `(Rev. 1-2022)`); disjoint from `CalendarYear`. */
export type RevisionDate = string & { readonly [revisionDateBrand]: 'RevisionDate' };

export type PageYearToken =
  | {
      readonly kind: 'calendarYear';
      readonly year: CalendarYear;
      readonly page: number;
      readonly tokenIds: readonly number[];
      readonly bounds: BBox;
    }
  | {
      readonly kind: 'revisionDate';
      readonly revision: RevisionDate;
      readonly page: number;
      readonly tokenIds: readonly number[];
      readonly bounds: BBox;
    };

function mintCalendarYear(year: string): CalendarYear {
  if (!/^20\d{2}$/.test(year)) throw new RangeError(`Invalid CalendarYear: ${year}`);
  return year as CalendarYear;
}

function mintRevisionDate(raw: string): RevisionDate {
  return raw as RevisionDate;
}

const REVISION_SPAN_RE =
  /\(?\b(?:rev\s*\.?|revised|revision)\s*(?:[a-z]+\s*[.,]*(?:\s*,)?\s*(?:(?:\d{1,2}\s*,?\s+)?|[-/\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]\s*))?(?:\d{1,2}\s*[-/\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]\s*)?(?:19|20)\d{2}\s*\)?/gi;
const NON_CALENDAR_YEAR_CTX_RE =
  /\b(?:rev\s*\.?|revised|revision|omb\s+no\.?|cat\.?\s*no\.?|copyright|©|printed|effective|expires?)\b/i;
const EXPLICIT_CALENDAR_LABEL_RE = /\b(?:for\s+calendar\s+year|calendar\s+year|tax\s+year)\b/i;
const FORM_TITLE_RE = /\b(?:form\s+)?(?:w\s*[-–]?\s*2|1099\s*[-–]?\s*[a-z]+)\b/i;
const YEAR_TOKEN_RE = /^(20\d{2})$/;

function lineBounds(tokens: readonly SurvivingToken[]): BBox {
  return tokens.length === 1 ? tokens[0]!.rect : bboxUnion(tokens.map((t) => t.rect));
}

/** True iff `tokens[ti]` ends with `)` that has no matching opening `(` in the same contiguous horizontal segment. */
function hasUnmatchedCloseParen(tokens: readonly SurvivingToken[], ti: number): boolean {
  const trimmed = tokens[ti]!.text.trim();
  if (!trimmed.endsWith(')') || trimmed.startsWith('(')) return false;
  let depth = 1;
  for (let j = ti - 1; j >= 0; j -= 1) {
    const prev = tokens[j]!;
    const next = tokens[j + 1]!;
    if (next.rect.x - (prev.rect.x + prev.rect.w) > Math.max(prev.rect.h * 2.5, 24)) break;
    for (let ci = prev.text.length - 1; ci >= 0; ci -= 1) {
      const ch = prev.text[ci];
      if (ch === ')') depth += 1;
      else if (ch === '(') {
        depth -= 1;
        if (depth === 0) return false;
      }
    }
  }
  return true;
}

/**
 * Extracts disjoint `CalendarYear` and `RevisionDate` tokens from an audited layout page.
 * Revision dates (`(Rev. January 2024)`, `(Rev. 1-2022)`, etc.) are tagged `revisionDate` first and
 * excluded from `calendarYear` minting, even when sitting on the same line as `Form 1099-DIV`.
 */
export function extractPageYearTokens(page: AuditedLayoutPage): readonly PageYearToken[] {
  const byId = new Map(page.tokens.map((t) => [t.id, t]));
  const rows = page.lines.map((line) => ({
    line,
    tokens: line.tokenIds.map((id) => byId.get(id)!).filter((t): t is SurvivingToken => t !== undefined),
  }));

  const out: PageYearToken[] = [];
  const consumedTokenIds = new Set<number>();

  // Pass 1: Identify ALL RevisionDate spans (single-line AND cross-line wrapped "(Rev. January" / "2024)")
  // and reserve their token IDs so they can NEVER mint a CalendarYear!
  const OPEN_REV_RE =
    /\(?\b(?:rev\s*\.?|revised|revision)\s*(?:(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s*[.,]*(?:\s*,)?(?:\s+\d{1,2}\s*,?)?)?(?=\s|$)/gi;
  const MONTH_WORD_RE =
    /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?$/i;

  for (let ri = 0; ri < rows.length; ri += 1) {
    const { line, tokens } = rows[ri]!;
    if (tokens.length === 0) continue;
    // Build exact char ranges for tokens on this line.
    const ranges: { readonly token: SurvivingToken; readonly start: number; readonly end: number }[] = [];
    let pos = 0;
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      const idx = line.text.indexOf(tok.text, pos);
      const start = idx >= 0 ? idx : pos;
      const end = start + tok.text.length;
      ranges.push({ token: tok, start, end });
      pos = end;
    }

    for (const m of line.text.matchAll(REVISION_SPAN_RE)) {
      const mStart = m.index ?? 0;
      const mEnd = mStart + m[0].length;
      const spanTokens = ranges.filter((r) => r.end > mStart && r.start < mEnd).map((r) => r.token);
      if (spanTokens.length === 0) continue;
      // Seam B — Paren-aware horizontal continuity (Opus P1-3 + Codex P0-3):
      // Closed parenthetical "(Rev. January ... 2024)" may span wider inner spacing (up to 60pt);
      // unclosed "(Rev. January" must stay within normal word spacing (<= 12pt) so it NEVER steals another column's "2025"!
      const opensParen = spanTokens[0]!.text.trim().startsWith('(');
      const closesParen = spanTokens[spanTokens.length - 1]!.text.trim().endsWith(')');
      let hasColumnGap = false;
      for (let si = 1; si < spanTokens.length; si += 1) {
        const prevT = spanTokens[si - 1]!;
        const currT = spanTokens[si]!;
        const maxGap =
          opensParen && closesParen
            ? Math.max(prevT.rect.h * 6.0, 60)
            : opensParen && !closesParen
              ? Math.max(prevT.rect.h * 1.2, 12)
              : Math.max(prevT.rect.h * 2.2, 22);
        if (currT.rect.x - (prevT.rect.x + prevT.rect.w) > maxGap) {
          hasColumnGap = true;
          break;
        }
      }
      if (hasColumnGap) continue;
      for (const t of spanTokens) consumedTokenIds.add(t.id);
      out.push({
        kind: 'revisionDate',
        revision: mintRevisionDate(m[0].trim()),
        page: page.pageIndex + 1,
        tokenIds: spanTokens.map((t) => t.id),
        bounds: lineBounds(spanTokens),
      });
    }

    // Wrapped cross-line revision date: e.g. "(Rev. January" (even with other text on the same row,
    // Opus P1-2!) and "2024)" on row ri+1 (even sharing a row with "For calendar year", Codex P1-3!).
    for (const openMatch of line.text.matchAll(OPEN_REV_RE)) {
      const mStart = openMatch.index ?? 0;
      const mEnd = mStart + openMatch[0].length;
      const headToks = ranges.filter((r) => r.end > mStart && r.start < mEnd).map((r) => r.token);
      if (headToks.length === 0 || headToks.every((t) => consumedTokenIds.has(t.id))) continue;
      const headRect = lineBounds(headToks);
      // Codex P1-3 & Opus P2: Measure the horizontal segment containing headToks[0] using tight column-gutter gap
      // (and never crossing an adjacent "For calendar year" label!), so tight 10pt gutters stay separate!
      let segStartIdx = tokens.indexOf(headToks[0]!);
      while (segStartIdx > 0) {
        const pTok = tokens[segStartIdx - 1]!;
        const cTok = tokens[segStartIdx]!;
        if (cTok.rect.x - (pTok.rect.x + pTok.rect.w) >= Math.max(pTok.rect.h * 0.9, 8)) break;
        const leftSlice = tokens.slice(Math.max(0, segStartIdx - 3), segStartIdx).map((t) => t.text).join(' ');
        if (EXPLICIT_CALENDAR_LABEL_RE.test(leftSlice)) break;
        segStartIdx -= 1;
      }
      const segStartX = segStartIdx >= 0 ? tokens[segStartIdx]!.rect.x : headRect.x;
      revWrap: for (const requireClose of [true, false]) {
        for (let k = ri + 1; k < Math.min(rows.length, ri + 6); k += 1) {
          const nextRow = rows[k]!;
          const rowHasCalLabel = EXPLICIT_CALENDAR_LABEL_RE.test(nextRow.line.text);
          if (!requireClose && rowHasCalLabel) continue;
          for (let ni = 0; ni < nextRow.tokens.length; ni += 1) {
            const nt = nextRow.tokens[ni]!;
            if (consumedTokenIds.has(nt.id)) continue;
            const dy = nt.rect.y - (headRect.y + headRect.h);
            if (dy < -4 || dy > Math.max(headRect.h * 3.6, 36)) continue;
            const nextCloseTok = nextRow.tokens[ni + 1];
            const hasSplitClose =
              nextCloseTok !== undefined &&
              nextCloseTok.text.trim() === ')' &&
              nextCloseTok.rect.x - (nt.rect.x + nt.rect.w) <= Math.max(nt.rect.h * 2, 20);
            const hasClosingParen = nt.text.trim().endsWith(')') || hasSplitClose;
            if (requireClose !== hasClosingParen) continue;
            const leftBound = Math.min(headRect.x, segStartX);
            const horizAligned =
              (hasClosingParen ? nt.rect.x + nt.rect.w >= leftBound - 16 : nt.rect.x >= leftBound - 6) &&
              nt.rect.x <= headRect.x + headRect.w + 40;
            if (!horizAligned) continue;
            const clean = nt.text.replace(/^[(\s]+|[)\s:.,]+$/g, '');
            if (YEAR_TOKEN_RE.test(clean) || /^(?:\d{1,2}[-/\u2010-\u2015\u2212\uFE58\uFE63\uFF0D])?(?:19|20)\d{2}$/.test(clean)) {
              const combined = hasSplitClose && nextCloseTok !== undefined ? [...headToks, nt, nextCloseTok] : [...headToks, nt];
              for (const t of combined) consumedTokenIds.add(t.id);
              out.push({
                kind: 'revisionDate',
                revision: mintRevisionDate(`${openMatch[0].trim()} ${nt.text.trim()}${hasSplitClose ? ')' : ''}`),
                page: page.pageIndex + 1,
                tokenIds: combined.map((t) => t.id),
                bounds: lineBounds(combined),
              });
              break revWrap;
            }
          }
        }
      }
    }
  }

  // Pass 2: Mint CalendarYear ONLY from unambiguous calendar-year roles (excluding all revisionDate tokens).
  for (let ri = 0; ri < rows.length; ri += 1) {
    const { line, tokens } = rows[ri]!;
    if (tokens.length === 0) continue;

    // 2a. Explicit stacked "For calendar year" / "Tax year" header with a 4-digit year cell directly below!
    if (EXPLICIT_CALENDAR_LABEL_RE.test(line.text)) {
      // Find the token span of the calendar-year label itself (in case another form title shares the same Y band).
      const labelToks = tokens.filter((t) =>
        /^(?:for|calendar|tax|year)$/i.test(t.text.replace(/[:.,()]/g, '')),
      );
      const labelRect = labelToks.length > 0 ? lineBounds(labelToks) : line.bounds;

      // Check inline year right after the label on the same line (not consumed by RevisionDate).
      let foundInline = false;
      for (let ti = 0; ti < tokens.length; ti += 1) {
        const t = tokens[ti]!;
        if (consumedTokenIds.has(t.id)) continue;
        // Never treat an unmatched closing revision paren like "2024)" as an inline calendar year (while keeping "(Tax Year 2025)")!
        if (hasUnmatchedCloseParen(tokens, ti)) continue;
        const clean = t.text.replace(/^[(\s]+|[)\s:.,]+$/g, '');
        if (!YEAR_TOKEN_RE.test(clean)) continue;
        if (t.rect.x >= labelRect.x - 4 && t.rect.x <= labelRect.x + labelRect.w + 80) {
          consumedTokenIds.add(t.id);
          out.push({
            kind: 'calendarYear',
            year: mintCalendarYear(clean),
            page: page.pageIndex + 1,
            tokenIds: [t.id],
            bounds: t.rect,
          });
          foundInline = true;
        }
      }

      // Check directly below the label cell across subsequent rows within vertical cell distance
      // (left-column form headers can sit at an intermediate Y between "For calendar year" and "2025").
      if (!foundInline) {
        const candidates: SurvivingToken[] = [];
        for (let k = ri + 1; k < Math.min(rows.length, ri + 6); k += 1) {
          const nextRow = rows[k]!;
          for (let ni = 0; ni < nextRow.tokens.length; ni += 1) {
            const t = nextRow.tokens[ni]!;
            if (consumedTokenIds.has(t.id)) continue;
            if (hasUnmatchedCloseParen(nextRow.tokens, ni)) continue;
            const clean = t.text.replace(/^[(\s]+|[)\s:.,]+$/g, '');
            if (!YEAR_TOKEN_RE.test(clean)) continue;
            const dy = t.rect.y - (labelRect.y + labelRect.h);
            const horizAligned =
              t.rect.x + t.rect.w >= labelRect.x - 16 && t.rect.x <= labelRect.x + labelRect.w + 24;
            if (dy >= -4 && dy <= Math.max(labelRect.h * 3.5, 34) && horizAligned) {
              candidates.push(t);
            }
          }
        }
        if (candidates.length === 1) {
          const c = candidates[0]!;
          const clean = c.text.replace(/^[(\s]+|[)\s:.,]+$/g, '');
          consumedTokenIds.add(c.id);
          out.push({
            kind: 'calendarYear',
            year: mintCalendarYear(clean),
            page: page.pageIndex + 1,
            tokenIds: [c.id],
            bounds: c.rect,
          });
        }
      }
    }

    // 2b. Form title line year (e.g. "Form W-2 Wage and Tax Statement 2025", "Form W-2 (Tax Year 2025)"),
    // STRICTLY excluding any token consumed by a RevisionDate span or preceded by Rev/OMB/Cat/Copyright!
    if (FORM_TITLE_RE.test(line.text)) {
      for (let ti = 0; ti < tokens.length; ti += 1) {
        const t = tokens[ti]!;
        if (consumedTokenIds.has(t.id)) continue;
        // Reject unmatched closing revision parens ("2024)") while allowing matched parentheticals ("(Tax Year 2025)")!
        if (hasUnmatchedCloseParen(tokens, ti)) continue;
        const clean = t.text.replace(/^[(\s]+|[)\s:.,]+$/g, '');
        if (!YEAR_TOKEN_RE.test(clean)) continue;
        const prevWindow = tokens.slice(Math.max(0, ti - 3), ti).map((p) => p.text).join(' ');
        if (NON_CALENDAR_YEAR_CTX_RE.test(prevWindow)) continue;
        // Reject parenthesized month-year strings like "(January 2024)" without an explicit calendar-year label.
        const prevTokClean = ti > 0 ? tokens[ti - 1]!.text.replace(/^[(\s]+|[)\s:.,]+$/g, '') : '';
        if (MONTH_WORD_RE.test(prevTokClean)) continue;
        consumedTokenIds.add(t.id);
        out.push({
          kind: 'calendarYear',
          year: mintCalendarYear(clean),
          page: page.pageIndex + 1,
          tokenIds: [t.id],
          bounds: t.rect,
        });
      }
    }
  }

  return out;
}

/** Resolves a single unambiguous document `CalendarYear`, or `undefined` if absent or conflicting. */
export function resolveDocumentCalendarYear(pages: readonly AuditedLayoutPage[]): CalendarYear | undefined {
  const years = new Set<CalendarYear>();
  for (const page of pages) {
    for (const tok of extractPageYearTokens(page)) {
      if (tok.kind === 'calendarYear') years.add(tok.year);
    }
  }
  return years.size === 1 ? [...years][0] : undefined;
}
