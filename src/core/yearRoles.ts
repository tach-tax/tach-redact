import { extractSurvivingAmountReads } from './displayedAmount.ts';
import { FORM_REFERENCE_CLAUSE_RE, LEADING_FORM_REF_TARGET_RE, WRAPPED_REF_LEADIN_RE } from './formFooters.ts';
import { splitRowSegments } from './manifestAnchors.ts';
import { bboxUnion } from './geometry.ts';
import type { AuditedLayoutPage } from './layout.ts';
import type { SurvivingToken } from './document.ts';
import type { BBox } from './types.ts';

/**
 * REDACT-S6: Disjoint branded `CalendarYear` vs `RevisionDate` resolution.
 * Pass 1 classifies ALL complete revision-date and non-calendar metadata spans
 * (`(Rev. ...)`, `(Rev: ...)`, `(Rev. Date: ...)`, `(Rev. 01 / 15 / 2024)`,
 * `Copyright 2024`, `© 2024`, `OMB No.`, `Cat. No.`, etc.) and reserves their tokens.
 * Pass 2 applies ONE unified exclusion predicate to every calendar-year branch and
 * builds context strictly from unconsumed tokens after any closed revision span (P0-09, P1-17).
 */

declare const CalendarYearBrand: unique symbol;
export type CalendarYear = `${number}` & { readonly [CalendarYearBrand]: true };

declare const RevisionDateBrand: unique symbol;
export type RevisionDate = string & { readonly [RevisionDateBrand]: true };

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

const DASH_SEP = '[-/\\u2010-\\u2015\\u2212\\uFE58\\uFE63\\uFF0D]';
const MONTH_PAT =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';

const REVISION_SPAN_RE = new RegExp(
  `\\(?\\b(?:rev(?:\\s*[.:])?(?:\\s*date\\s*[.:]?)?|revised(?:\\s+date)?\\s*[.:]?|revision(?:\\s+date)?\\s*[.:]?)\\s*(?:(?:[a-z]+\\s*[.,]*(?:\\s*,)?\\s*(?:(?:\\d{1,2}\\s*,?\\s+)?|${DASH_SEP}\\s*))|(?:\\d{1,2}\\s*${DASH_SEP}\\s*){1,2})?(?:19|20)\\d{2}\\s*\\)?`,
  'gi',
);

const OPEN_REV_RE = new RegExp(
  `\\(?\\b(?:rev(?:\\s*[.:])?(?:\\s*date\\s*[.:]?)?|revised(?:\\s+date)?\\s*[.:]?|revision(?:\\s+date)?\\s*[.:]?)\\s*(?:${MONTH_PAT}\\s*[.,]*(?:\\s*,)?(?:\\s+\\d{1,2}\\s*,?)?)?(?=\\s|$)`,
  'gi',
);

const NON_CALENDAR_META_SPAN_RE = new RegExp(
  `\\(?\\s*(?:©|\\(c\\)|\\b(?:copyright|omb\\s+no\\.?|cat\\.?\\s*no\\.?|printed|effective|expires?|updated|version)\\b)\\s*[.:/-]*(?:${MONTH_PAT}\\s*[.,]*(?:\\s*,)?\\s*)?(?:\\d{1,2}\\s*(?:${DASH_SEP}|,)\\s*){0,2}(?:19|20)\\d{2}\\s*\\)?`,
  'gi',
);

const NON_CALENDAR_CTX_RE =
  /©|\(c\)|\b(?:rev\s*[.:]?|revised|revision|omb\s+no\.?|cat\.?\s*no\.?|copyright|printed|effective|expires?|updated|version|dept\.?|department|suite|ste\.?|batch|unit|bldg\.?|building|room|floor|ext\.?|store|loc\.?|ref\.?|box|line|control|code|account|acct|id|no\.?|#)\b/i;
const HISTORICAL_OR_EXPLANATORY_YEAR_PREFIX_RE =
  /\b(?:prior|previous|last|preceding|next|following|carryover|carryforward|carryback|from|submit|file|new|box\s+\d|line\s+\d|amount\s+is\s+for|refund\s+for|attributable\s+to|w-?4)\b/i;
const STACKED_META_LABEL_RE =
  /©|\(c\)|\b(?:copyright|omb\s+no\.?|cat\.?\s*no\.?|printed|effective|expires?|updated|version|dept\.?|department|suite|ste\.?|batch|unit|bldg\.?|building|room|floor|ext\.?|store|loc\.?|ref\.?|code|box|line|control|no\.?)\b/i;
const CURRENCY_PREFIX_TOK_RE = /^(?:\$|usd|us\$|[-+]\$|\$-|\(\$)$/i;

const EXPLICIT_CALENDAR_LABEL_RE = /\b(?:for\s+calendar\s+year|calendar\s+year|tax\s+year)\b/i;
const FORM_TITLE_RE = /\b(?:form\s+)?(?:w\s*[-–]?\s*2|1099\s*[-–]?\s*[a-z]+)\b|\bwage\s+and\s+tax\s+statement\b/i;
const POSITIVE_CAL_PREFIX_RE = /^(?:(?:form\s+)?(?:w-?2[cg]?|1099(?:-[a-z]{1,4})?|1098(?:-[a-z])?|1095-[a-c]|1040(?:-[a-z]+)?)|wage|wages|and|tax|statement|interest|income|dividends|distributions|copy|[a-d12]|for|the|current|reporting|substitute|corrected|reissued|[-–—|:(),\s])*$/i;
const YEAR_TOKEN_RE = /^(20\d{2})$/;
const MONTH_WORD_RE = new RegExp(`^${MONTH_PAT}\\.?$`, 'i');

function lineBounds(tokens: readonly SurvivingToken[]): BBox {
  return tokens.length === 1 ? tokens[0]!.rect : bboxUnion(tokens.map((t) => t.rect));
}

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
 * Unified negative-context check applied identically to EVERY calendar-year resolution branch.
 * Walks backwards ONLY through unconsumed tokens in the same contiguous segment so a closed
 * `RevisionDate` span terminates its own negative context (`Form 1099-INT (Rev. January 2024) 2025` -> `2025`, P1-17).
 */
function hasUnconsumedNonCalendarContext(
  tokens: readonly SurvivingToken[],
  ti: number,
  consumedTokenIds: ReadonlySet<number>,
): boolean {
  const ctxTokens: SurvivingToken[] = [];
  for (let k = ti - 1; k >= Math.max(0, ti - 4); k -= 1) {
    const prev = tokens[k]!;
    const next = tokens[k + 1]!;
    if (consumedTokenIds.has(prev.id)) break;
    if (next.rect.x - (prev.rect.x + prev.rect.w) > Math.max(prev.rect.h * 2.5, 24)) break;
    ctxTokens.unshift(prev);
  }
  if (ctxTokens.length === 0) return false;
  const ctxText = ctxTokens.map((t) => t.text).join(' ');
  if (NON_CALENDAR_CTX_RE.test(ctxText)) return true;
  const immediatePrev = ctxTokens[ctxTokens.length - 1]!.text.replace(/^[(\s]+|[)\s:.,]+$/g, '');
  if (MONTH_WORD_RE.test(immediatePrev)) return true;
  return false;
}

function buildCharRanges(
  lineText: string,
  tokens: readonly SurvivingToken[],
): readonly { readonly token: SurvivingToken; readonly start: number; readonly end: number }[] {
  const ranges: { readonly token: SurvivingToken; readonly start: number; readonly end: number }[] = [];
  let pos = 0;
  for (const tok of tokens) {
    const idx = lineText.indexOf(tok.text, pos);
    const start = idx >= 0 ? idx : pos;
    const end = start + tok.text.length;
    ranges.push({ token: tok, start, end });
    pos = end;
  }
  return ranges;
}

function spanHasColumnGap(spanTokens: readonly SurvivingToken[], closedParenAllowed: boolean): boolean {
  const opensParen = spanTokens[0]!.text.trim().startsWith('(');
  const closesParen = spanTokens[spanTokens.length - 1]!.text.trim().endsWith(')');
  for (let si = 1; si < spanTokens.length; si += 1) {
    const prevT = spanTokens[si - 1]!;
    const currT = spanTokens[si]!;
    const maxGap =
      closedParenAllowed && opensParen && closesParen
        ? Math.max(prevT.rect.h * 6.0, 60)
        : opensParen && !closesParen
          ? Math.max(prevT.rect.h * 1.2, 12)
          : Math.max(prevT.rect.h * 2.2, 22);
    if (currT.rect.x - (prevT.rect.x + prevT.rect.w) > maxGap) return true;
  }
  return false;
}

/**
 * Extracts disjoint `CalendarYear` and `RevisionDate` tokens from an audited layout page.
 * All revision dates and non-calendar metadata dates are reserved in Pass 1 before any `CalendarYear` minting.
 */
export function extractPageYearTokens(page: AuditedLayoutPage): readonly PageYearToken[] {
  const byId = new Map(page.tokens.map((t) => [t.id, t]));
  const rows = page.lines.map((line) => ({
    line,
    tokens: line.tokenIds.map((id) => byId.get(id)!).filter((t): t is SurvivingToken => t !== undefined),
  }));

  const out: PageYearToken[] = [];
  const consumedTokenIds = new Set<number>();

  // Pass 0 (Astra P0-16): Reserve ALL monetary expression tokens (and currency-prefixed tokens) so money NEVER becomes a tax year!
  const ocrUsed = page.ocrUsed === true || page.tokens.some((t) => t.source === 'ocr');
  for (const entry of extractSurvivingAmountReads(page.tokens, page.pageIndex, page.width, page.height, ocrUsed)) {
    for (const t of entry.tokens) consumedTokenIds.add(t.id);
  }
  for (let ri = 0; ri < rows.length; ri += 1) {
    const { line, tokens } = rows[ri]!;
    // Reserve wrapped cross-line references (`See instructions for` / `Form 1099-INT (2024)`, Astra P0-12)
    if (ri > 0 && tokens.length > 0 && rows[ri - 1]!.tokens.length > 0) {
      const prevRow = rows[ri - 1]!;
      const curTop = Math.min(...tokens.map((t) => t.rect.y));
      const prevBot = Math.max(...prevRow.tokens.map((t) => t.rect.y + t.rect.h));
      const curH = Math.max(...tokens.map((t) => t.rect.h), 8);
      if (curTop - prevBot <= Math.max(curH * 2.5, 24)) {
        const prevSegs = splitRowSegments(prevRow.tokens);
        for (const seg of splitRowSegments(tokens)) {
          const segTxt = seg.map((t) => t.text).join(' ');
          if (
            LEADING_FORM_REF_TARGET_RE.test(segTxt) &&
            prevSegs.some((ps) => Math.abs(ps[0]!.rect.x - seg[0]!.rect.x) <= 28 && WRAPPED_REF_LEADIN_RE.test(ps.map((t) => t.text).join(' ')))
          ) {
            for (const st of seg) consumedTokenIds.add(st.id);
          }
        }
      }
    }
    // Reserve ALL tokens inside cross-form reference clauses ("See Form W-2 (2024) for prior year details", Astra P0-14)
    const refRanges = buildCharRanges(line.text, tokens);
    for (const m of line.text.matchAll(FORM_REFERENCE_CLAUSE_RE)) {
      const mStart = m.index ?? 0;
      const mEnd = mStart + m[0].length;
      for (const r of refRanges) {
        if (r.end > mStart && r.start < mEnd) consumedTokenIds.add(r.token.id);
      }
    }
    // Reserve currency-prefixed numeric tokens even across right-aligned column gaps with zero intervening tokens (Astra P0-13)
    for (let ti = 1; ti < tokens.length; ti += 1) {
      const prev = tokens[ti - 1]!;
      const cur = tokens[ti]!;
      if (CURRENCY_PREFIX_TOK_RE.test(prev.text.trim()) && cur.rect.x - (prev.rect.x + prev.rect.w) <= Math.max(prev.rect.h * 16, 160)) {
        consumedTokenIds.add(cur.id);
      }
    }
  }

  // Pass 1: Reserve ALL RevisionDate spans (single-line and cross-line wrapped) + non-calendar metadata spans.
  for (let ri = 0; ri < rows.length; ri += 1) {
    const { line, tokens } = rows[ri]!;
    if (tokens.length === 0) continue;
    const ranges = buildCharRanges(line.text, tokens);

    for (const m of line.text.matchAll(REVISION_SPAN_RE)) {
      const mStart = m.index ?? 0;
      const mEnd = mStart + m[0].length;
      const spanTokens = ranges.filter((r) => r.end > mStart && r.start < mEnd).map((r) => r.token);
      if (spanTokens.length === 0 || spanHasColumnGap(spanTokens, true)) continue;
      for (const t of spanTokens) consumedTokenIds.add(t.id);
      out.push({ kind: 'revisionDate', revision: mintRevisionDate(m[0].trim()), page: page.pageIndex + 1, tokenIds: spanTokens.map((t) => t.id), bounds: lineBounds(spanTokens), });
    }

    for (const m of line.text.matchAll(NON_CALENDAR_META_SPAN_RE)) {
      const mStart = m.index ?? 0;
      const mEnd = mStart + m[0].length;
      const spanTokens = ranges.filter((r) => r.end > mStart && r.start < mEnd).map((r) => r.token);
      if (spanTokens.length === 0) continue;
      // Astra P0-17: Allow separated same-row metadata years (`Copyright` at x=340, `2024` at x=451) up to 150pt with no intervening token!
      let blocked = false;
      for (let si = 1; si < spanTokens.length; si += 1) {
        const gap = spanTokens[si]!.rect.x - (spanTokens[si - 1]!.rect.x + spanTokens[si - 1]!.rect.w);
        if (gap > 150) { blocked = true; break; }
      }
      if (blocked) continue;
      for (const t of spanTokens) consumedTokenIds.add(t.id);
    }

    // Stacked metadata labels (Astra P0-17): `Copyright` / `©` / `OMB` / `Cat.` above `20xx` in same column!
    for (let ti = 0; ti < tokens.length; ti += 1) {
      const mt = tokens[ti]!;
      if (!STACKED_META_LABEL_RE.test(mt.text)) continue;
      for (let k = ri + 1; k < Math.min(rows.length, ri + 4); k += 1) {
        const nr = rows[k]!;
        for (const nt of nr.tokens) {
          if (consumedTokenIds.has(nt.id)) continue;
          const dy = nt.rect.y - (mt.rect.y + mt.rect.h);
          if (dy < -4 || dy > 24) continue;
          if (nt.rect.x + nt.rect.w >= mt.rect.x - 16 && nt.rect.x <= mt.rect.x + mt.rect.w + 40) {
            const clean = nt.text.replace(/^[( 	]+|[) 	:.,]+$/g, '');
            if (/^(?:19|20)\d{2}$/.test(clean)) consumedTokenIds.add(nt.id);
          }
        }
      }
    }

    // Wrapped cross-line revision date: "(Rev. January" / "2024)"
    for (const openMatch of line.text.matchAll(OPEN_REV_RE)) {
      const mStart = openMatch.index ?? 0;
      const mEnd = mStart + openMatch[0].length;
      const headToks = ranges.filter((r) => r.end > mStart && r.start < mEnd).map((r) => r.token);
      if (headToks.length === 0 || headToks.every((t) => consumedTokenIds.has(t.id))) continue;
      const headRect = lineBounds(headToks);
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
              out.push({ kind: 'revisionDate', revision: mintRevisionDate(`${openMatch[0].trim()} ${nt.text.trim()}${hasSplitClose ? ')' : ''}`), page: page.pageIndex + 1, tokenIds: combined.map((t) => t.id), bounds: lineBounds(combined), });
              break revWrap;
            }
          }
        }
      }
    }
  }

  const FORM_SUBTITLE_WORD_RE =
    /^(?:form|w-?2[cg]?|1099(?:-[a-z]{1,4})?|1098(?:-[a-z])?|1095-[a-c]|1040(?:-[a-z]+)?|wage|wages|and|tax|statement|interest|income|dividends|distributions|nonemployee|compensation|miscellaneous|information|mortgage|tuition|proceeds|from|broker|barter|consolidated|composite|copy|a|b|c|d|1|2|for|the|calendar|year|ended|ending|december|dec|31|returns?|federal|state|u\.?s\.?|individual|schedule|k-?1)$/i;

  // Pass 2: Positive CalendarYear grammar — mint ONLY from explicit calendar-year labels OR tightly bound form-title positions!
  for (let ri = 0; ri < rows.length; ri += 1) {
    const { line, tokens } = rows[ri]!;
    if (tokens.length === 0) continue;
    const rowSegs = splitRowSegments(tokens);

    // 2a. Positive-proof "For calendar year" / "Calendar year" / "Tax year" header (checked per horizontal segment!).
    const calSeg = rowSegs.find((sg) => EXPLICIT_CALENDAR_LABEL_RE.test(sg.map((st) => st.text).join(' ')));
    const calSegText = calSeg ? calSeg.map((st) => st.text).join(' ') : '';
    const calSegM = calSeg ? EXPLICIT_CALENDAR_LABEL_RE.exec(calSegText) : null;
    const calPrefix = calSegM !== null ? calSegText.slice(0, calSegM.index) : '';
    if (calSegM !== null && !HISTORICAL_OR_EXPLANATORY_YEAR_PREFIX_RE.test(calPrefix) && POSITIVE_CAL_PREFIX_RE.test(calPrefix)) {
      const labelToks = tokens.filter((t) => !consumedTokenIds.has(t.id) && /^(?:for|calendar|tax|year)$/i.test(t.text.replace(/[:.,()]/g, '')));
      const labelRect = labelToks.length > 0 ? lineBounds(labelToks) : line.bounds;

      let foundInline = false;
      for (let ti = 0; ti < tokens.length; ti += 1) {
        const t = tokens[ti]!;
        if (consumedTokenIds.has(t.id) || hasUnmatchedCloseParen(tokens, ti)) continue;
        if (hasUnconsumedNonCalendarContext(tokens, ti, consumedTokenIds)) continue;
        const clean = t.text.replace(/^[(\s]+|[)\s:.,]+$/g, '');
        if (!YEAR_TOKEN_RE.test(clean)) continue;
        const seg = rowSegs.find((sg) => sg.some((st) => st.id === t.id)) ?? [t];
        const segIdx = seg.findIndex((st) => st.id === t.id);
        const segTextBefore = seg.slice(0, segIdx).map((st) => st.text).join(' ');
        if (HISTORICAL_OR_EXPLANATORY_YEAR_PREFIX_RE.test(segTextBefore)) continue;
        const hasInterveningWord = tokens.some((mid) => !consumedTokenIds.has(mid.id) && mid.rect.x >= labelRect.x + labelRect.w - 1 && mid.rect.x + mid.rect.w <= t.rect.x + 1 && /[A-Za-z0-9]/.test(mid.text) && !/^(?:for|calendar|tax|year|is)$/i.test(mid.text.replace(/[:.,()]/g, '')));
        if (hasInterveningWord) continue;
        const segUnconsumedAfter = seg.slice(segIdx + 1).filter((st) => !consumedTokenIds.has(st.id) && /[A-Za-z0-9]/.test(st.text));
        const afterTxt = segUnconsumedAfter.map((st) => st.text).join(' ');
        const isFiscalClause = /^(?:or\s+fiscal\s+year|fiscal\s+year|or\s+other\s+tax\s+year)/i.test(afterTxt);
        if (segUnconsumedAfter.length > 0 && !isFiscalClause && !segUnconsumedAfter.every((st) => FORM_SUBTITLE_WORD_RE.test(st.text.replace(/[():.,]/g, '')))) continue;
        if (t.rect.x >= labelRect.x - 4 && t.rect.x <= labelRect.x + labelRect.w + 80) {
          consumedTokenIds.add(t.id);
          out.push({ kind: 'calendarYear', year: mintCalendarYear(clean), page: page.pageIndex + 1, tokenIds: [t.id], bounds: t.rect });
          foundInline = true;
        }
      }

      if (!foundInline) {
        const candidates: SurvivingToken[] = [];
        for (let k = ri + 1; k < Math.min(rows.length, ri + 6); k += 1) {
          const nextRow = rows[k]!;
          const nextSegs = splitRowSegments(nextRow.tokens);
          const colToks = nextRow.tokens.filter(
            (t) =>
              t.rect.y - (labelRect.y + labelRect.h) >= -4 &&
              t.rect.y - (labelRect.y + labelRect.h) <= Math.max(labelRect.h * 3.5, 34) &&
              t.rect.x + t.rect.w >= labelRect.x - 16 &&
              t.rect.x <= labelRect.x + labelRect.w + 24,
          );
          if (
            colToks.some(
              (t) =>
                STACKED_META_LABEL_RE.test(t.text) ||
                (!consumedTokenIds.has(t.id) &&
                  (NON_CALENDAR_CTX_RE.test(t.text) ||
                    (/^\d{1,2}[a-g]?$/i.test(t.text.trim()) && colToks.some((o) => /[A-Za-z]{3,}/.test(o.text))))),
            )
          ) {
            break;
          }
          for (let ni = 0; ni < nextRow.tokens.length; ni += 1) {
            const t = nextRow.tokens[ni]!;
            if (consumedTokenIds.has(t.id) || hasUnmatchedCloseParen(nextRow.tokens, ni)) continue;
            if (hasUnconsumedNonCalendarContext(nextRow.tokens, ni, consumedTokenIds)) continue;
            const clean = t.text.replace(/^[(\s]+|[)\s:.,]+$/g, '');
            if (!YEAR_TOKEN_RE.test(clean)) continue;
            // Positive stacked-cell invariant: candidate MUST be standalone in its segment (kills "2019 MARKET STREET", "1 Wages 2024"!)
            const tSeg = nextSegs.find((sg) => sg.some((st) => st.id === t.id)) ?? [t];
            const otherUnconsumed = tSeg.filter((st) => st.id !== t.id && !consumedTokenIds.has(st.id) && /[A-Za-z0-9]/.test(st.text));
            if (otherUnconsumed.length > 0) continue;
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
          out.push({ kind: 'calendarYear', year: mintCalendarYear(clean), page: page.pageIndex + 1, tokenIds: [c.id], bounds: c.rect });
        }
      }
    }

    // 2b. Positive form-title year grammar: checks ONLY the span between Form token and Year token.
    const hasStackedMetaAbove = (t: SurvivingToken): boolean => {
      if (ri <= 0) return false;
      for (let pri = ri - 1; pri >= Math.max(0, ri - 2); pri -= 1) {
        const pr = rows[pri]!;
        if (pr.tokens.length === 0) continue;
        const pBot = Math.max(...pr.tokens.map((x) => x.rect.y + x.rect.h));
        const dy = t.rect.y - pBot;
        if (dy < -4) continue;
        if (dy > Math.max(t.rect.h * 2.8, 28)) break;
        for (const pseg of splitRowSegments(pr.tokens)) {
          const pL = pseg[0]!.rect.x, pR = pseg[pseg.length - 1]!.rect.x + pseg[pseg.length - 1]!.rect.w;
          if (pL <= t.rect.x + t.rect.w + 12 && pR >= t.rect.x - 12 && STACKED_META_LABEL_RE.test(pseg.map((x) => x.text).join(' '))) return true;
        }
      }
      return false;
    };

    for (let si = 0; si < rowSegs.length; si += 1) {
      const seg = rowSegs[si]!;
      const unconsumedSeg = seg.filter((st) => !consumedTokenIds.has(st.id));
      if (unconsumedSeg.length === 0) continue;
      const segText = unconsumedSeg.map((st) => st.text).join(' ');
      if (!FORM_TITLE_RE.test(segText) || /^(?:prior|previous|last|preceding|corrects)\b/i.test(segText.trim())) continue;
      const formIdx = unconsumedSeg.findIndex((st) => /^(?:w[-–]?2[cg]?|1099[-–]?[a-z]{1,4}|1098[-–]?[a-z]?|1095[-–]?[a-c]|1040(?:-[a-z]+)?)$/i.test(st.text.replace(/[():.,]/g, '')));

      for (let ui = 0; ui < unconsumedSeg.length; ui += 1) {
        const t = unconsumedSeg[ui]!;
        const ti = tokens.indexOf(t);
        if (ti < 0 || hasUnmatchedCloseParen(tokens, ti)) continue;
        const clean = t.text.replace(/^[(\s]+|[)\s:.,]+$/g, '');
        if (!YEAR_TOKEN_RE.test(clean)) continue;
        if (hasUnconsumedNonCalendarContext(tokens, ti, consumedTokenIds) || hasStackedMetaAbove(t)) continue;
        const between = formIdx >= 0 ? unconsumedSeg.slice(Math.min(formIdx, ui) + 1, Math.max(formIdx, ui)) : unconsumedSeg.filter((st) => st.id !== t.id);
        const betweenWords = between.map((st) => st.text.replace(/[():.,|]/g, '').trim()).filter((w) => w.length > 0 && !/^[–—|/-]+$/.test(w));
        if (!betweenWords.every((w) => FORM_SUBTITLE_WORD_RE.test(w))) continue;
        consumedTokenIds.add(t.id);
        out.push({ kind: 'calendarYear', year: mintCalendarYear(clean), page: page.pageIndex + 1, tokenIds: [t.id], bounds: t.rect });
      }

      const nextSeg = rowSegs[si + 1];
      const segTailText = unconsumedSeg.slice(Math.max(0, unconsumedSeg.length - 2)).map((st) => st.text).join(' ');
      if (nextSeg !== undefined && !NON_CALENDAR_CTX_RE.test(segTailText)) {
        const nextUnconsumed = nextSeg.filter((st) => !consumedTokenIds.has(st.id) && /[A-Za-z0-9]/.test(st.text));
        if (nextUnconsumed.length === 1) {
          const t = nextUnconsumed[0]!;
          const ti = tokens.indexOf(t);
          const clean = t.text.replace(/^[(\s]+|[)\s:.,]+$/g, '');
          const segRight = seg[seg.length - 1]!.rect.x + seg[seg.length - 1]!.rect.w;
          const segH = Math.max(...seg.map((st) => st.rect.h), 8);
          const gap = t.rect.x - segRight;
          const isDedicatedBanner = t.rect.h >= segH * 1.15 || (gap >= -2 && gap <= Math.max(segH * 2.4, 28));
          if (ti >= 0 && YEAR_TOKEN_RE.test(clean) && isDedicatedBanner && !hasUnmatchedCloseParen(tokens, ti) && !hasUnconsumedNonCalendarContext(tokens, ti, consumedTokenIds) && !hasStackedMetaAbove(t)) {
            consumedTokenIds.add(t.id);
            out.push({ kind: 'calendarYear', year: mintCalendarYear(clean), page: page.pageIndex + 1, tokenIds: [t.id], bounds: t.rect });
          }
        }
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
