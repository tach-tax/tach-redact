import {
  BIRTH_CUE_RE,
  EMPLOYER_STATE_ID_LINE_RE,
  FINANCIAL_DATE_ROW_RE,
  IRS_FORM_TOKEN_RE,
  MASKED_ALL_X_RE,
  MONTH_NAME_RE,
  NON_ACCOUNT_CODE_PREFIX_RE,
  NUMERIC_IRS_FORM_RE,
  OMB_LINE_RE,
  PLAIN_PROSE_WORD_RE,
  PO_OR_UNIT_PREFIX_RE,
  PUNCT_ONLY_RE,
  RAW_MASK_GLYPH_RE,
  STREET_DIRECTIONAL_RE,
  STREET_ORDINAL_RE,
  STREET_SUFFIX_WORD_RE,
  TAX_BOILERPLATE_WORDS,
  TAX_YEAR_RE,
  US_STATE_CODES,
  US_STATE_NAMES,
  isRedactedMarker,
  isTaxFormBoilerplate,
  isValidAbaRouting,
  isValidCusip,
  isValidIban,
  isValidIsin,
  normalizeTextDashesAndMasks,
} from './captions.ts';
import { groupTokensIntoLines, readingGapBetweenTokens, type TextLine } from './geometry.ts';
import type {
  ClassifiedToken,
  PageData,
  PageToken,
  RedactionCategory,
  TokenClass,
  ValueTokenKind,
} from './types.ts';

/**
 * Pure default-`ambiguous` shape and same-row token classifier.
 * Uses ONLY each visible token's characters and its same-row text run.
 * NEVER uses columns, vertical distance, vertical rules, or drawn lines.
 */

const DOLLAR_RE =
  /^\(?[-+]?\$?\d{1,3}(?:,\d{3})+(?:\.\d{2,4})?\)?$|^\(?[-+]?\$\d+(?:\.\d{1,4})?\)?$|^\(?[-+]?\d+\.\d{2}\)?$/;
const OCR_S_DOLLAR_RE = /^\(?[-+]?S\d{1,3}(?:,\d{3})+\.\d{2}\)?$/;
const LABELED_DOLLAR_RE =
  /^[A-Za-z][A-Za-z0-9._-]{0,18}:\(?[-+]?\$\d{1,3}(?:,\d{3})*(?:\.\d{1,4})?\)?$/;
const PERCENT_RE = /^[-+]?\d+(?:\.\d+)?%$/;
const DECIMAL_QTY_RE = /^[-+]?\d{1,3}(?:,\d{3})*\.\d{3,8}$|^\d+\.\d{3,8}$/;
const DATE_NUMERIC_RE =
  /^(?:0?[1-9]|1[0-2])[/-](?:0?[1-9]|[12]\d|3[01])[/-](?:\d{2}|\d{4})$|^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;

const SSN_TOKEN_RE = /^\d{3}[-.]\d{2}[-.]\d{4}$/;
const SSN_FRAGMENT_RE = /^\d{3}-\d{2}-$|^\d{3}-\d{2}$/;
const MASKED_SSN_TOKEN_RE = /^(?:X{3}[-.]?X{2}[-.]?(?:X{0,3}\d{1,4})|X{5,8}\d{1,4})$/i;
const EIN_TOKEN_RE = /^\d{2}-\d{7}$/;
const EMAIL_TOKEN_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const PHONE_TOKEN_RE = /^(?:\+?1[-.]?)?\(\d{3}\)[-.]?\d{3}[-.]\d{4}$|^(?:\+?1[-.])?[2-9]\d{2}[-.][2-9]\d{2}[-.]\d{4}$/;
const PTIN_TOKEN_RE = /^P\d{8}$/;
const STRUCTURED_HYPHEN_ID_RE = /^[A-Z]{2,5}-\d{3,6}(?:-[A-Z0-9]{2,6})?$/;
const ALPHA_PREFIX_ID_RE = /^[A-Z]{1,4}\d{5,12}$/;
const ZIP5_RE = /^\d{5}$/;
const ZIP_PLUS4_RE = /^\d{5}-\d{4}$/;
const ZIP_EXT_ONLY_RE = /^-\d{4}$/;
const BOX_CODE_RE = /^(?:\d{1,2}[a-g]?|\d{1,2}[A-G]?)$/;
const PAGE_GLUED_RE = /^(?:page\d{1,3}|of\d{1,3})$/i;
const FORM_GLUED_RE = /^form[.\s-]?(?:w-?2[cg]?|w-?4|w-?9|1099-[a-z]{1,4}|1098(?:-[a-z])?|1095-[a-c]|1040(?:-[a-z]+)?|1042-s|8949|5498(?:-sa)?|k-1)$/i;
const UNIT_ALNUM_RE = /^(?:\d{1,3}[A-Za-z]|[A-Za-z]\d{1,3})$/;

const INLINE_SSN_RE =
  /\b(?:ssn|tin|social\s+security(?:\s+number)?|recipient(?:'s|s)?\s+(?:tin|tax\s+id|identification\s+number)|employee(?:'s|s)?\s+(?:ssn|tin|social\s+security(?:\s+number)?))\s*(?:ending\s+in|last\s+4(?:\s+digits)?)?\s*[:#-]?\s*([0-9X*•●#-]{4,14})\b/gi;
const INLINE_DOB_RE =
  /\b(?:date\s+of\s+birth|d\.?o\.?b\.?|birth\s*date|birthdate|born)\s*[:#-]?\s*(\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}[/-]\d{1,2}[/-]\d{1,2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+\d{4})\b/gi;
const INLINE_ACCOUNT_RE =
  /\b(?:account(?:\s*(?:number|no\.?|id|#))?|acct\.?\s*(?:number|no\.?|#)?|a\/c\s*(?:no\.?|#)?|checking|savings|customer\s*(?:number|no\.?|id|#)|control\s*(?:number|no\.?)|loan\s*(?:number|no\.?|#)|policy\s*(?:number|no\.?|#)|client\s*id|member\s*id|routing(?:\s*(?:number|no\.?|#))?|aba(?:\s*(?:number|no\.?|#))?|rtn|identity\s+protection\s+pin|ip\s+pin|driver'?s?\s+licen[cs]e(?:\s*(?:number|no\.?|#|id))?(?:\s+[A-Z]{2})?|passport(?:\s*(?:number|no\.?|#|id))?|(?<!employer(?:'s|s)?\s+)state\s+id(?:\s*(?:number|no\.?|#))?)\s*[:#]?\s*([A-Z0-9*•●#X-]{4,24}(?:\s+[0-9*•●#X-]{2,8}){0,4})\b/gi;
const INLINE_PHONE_RE =
  /\b(?:phone|tel|telephone|fax|mobile|cell|ph\.?)(?:\s*(?:no\.?|num(?:ber)?|#))?\s*[:#]?\s*((?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]?\d{3}[-.\s]?\d{4})\b/gi;
const INLINE_NAME_RE =
  /\b(?:employee(?:'s|s)?\s+name|recipient(?:'s|s)?\s+name|taxpayer(?:'s|s)?\s+name|spouse(?:'s|s)?\s+name|dependent(?:'s|s)?\s+name|preparer(?:'s|s)?\s+name)\s*[:#]\s*(.+)$/i;

const NON_INLINE_ACCOUNT_WORDS = new Set([
  'number', 'account', 'balance', 'summary', 'statement', 'total', 'type', 'see',
  'instructions', 'holder', 'owner', 'name', 'date', 'none', 'n/a', 'individual', 'joint',
]);

function stripEdgePunct(s: string): string { return s.trim().replace(/^[,;:()[\]"'‘’“”]+|[,;:()[\]"'‘’“”]+$/g, ''); }

function isItin(d: string): boolean {
  if (d.length !== 9 || !d.startsWith('9')) return false;
  const g = Number.parseInt(d.slice(3, 5), 10);
  return (g >= 50 && g <= 65) || (g >= 70 && g <= 88) || (g >= 90 && g <= 92) || (g >= 94 && g <= 99);
}

function sameHorizontalSegment(tokens: readonly PageToken[]): boolean {
  for (let i = 1; i < tokens.length; i += 1) {
    const prev = tokens[i - 1]!;
    if (readingGapBetweenTokens(prev, tokens[i]!) > Math.max(prev.fontSize * 1.8, 16)) return false;
  }
  return true;
}

function lineHasSameSegmentRange(line: TextLine, start: number, end: number): PageToken[] {
  const toks: PageToken[] = [];
  for (let i = 0; i < line.tokens.length; i += 1) {
    const r = line.tokenCharRanges[i]!;
    if (r.end > start && r.start < end) toks.push(line.tokens[i]!);
  }
  return toks;
}

function getLocalSegmentAround(lineTokens: readonly PageToken[], idx: number): {
  readonly segTokens: readonly PageToken[];
  readonly localIdx: number;
} {
  let start = idx;
  while (start > 0 && readingGapBetweenTokens(lineTokens[start - 1]!, lineTokens[start]!) <= Math.max(lineTokens[start - 1]!.fontSize * 1.8, 16)) start -= 1;
  let end = idx + 1;
  while (end < lineTokens.length && readingGapBetweenTokens(lineTokens[end - 1]!, lineTokens[end]!) <= Math.max(lineTokens[end - 1]!.fontSize * 1.8, 16)) end += 1;
  return { segTokens: lineTokens.slice(start, end), localIdx: idx - start };
}

function isHouseNumberInStreetRun(segTokens: readonly PageToken[], localIdx: number): boolean {
  const prev = localIdx > 0 ? stripEdgePunct(segTokens[localIdx - 1]!.str) : '';
  if (PO_OR_UNIT_PREFIX_RE.test(prev)) return true;
  if (localIdx > 0 && /^(?:form|tax|year|schedule|box|line|w-?2|1099|copy|for|in|as|of|page)$/i.test(prev)) {
    return false;
  }
  const after = segTokens.slice(localIdx + 1).map((t) => stripEdgePunct(t.str));
  if (after.length === 0) return false;
  const first = after[0] ?? '';
  const hasSuffix = after.some((w) => STREET_SUFFIX_WORD_RE.test(w));
  if (hasSuffix) {
    return (
      STREET_DIRECTIONAL_RE.test(first) ||
      STREET_ORDINAL_RE.test(first) ||
      /^[A-Za-z][A-Za-z.'-]{1,20}$/.test(first)
    );
  }
  return false;
}

function isPrecededByUsState(segTokens: readonly PageToken[], localIdx: number): boolean {
  if (localIdx < 2) return false;
  const stateTok = stripEdgePunct(segTokens[localIdx - 1]!.str);
  const beforeStateRaw = segTokens[localIdx - 2]!.str.trim();
  // Require "City, ST ZIP" comma delimiter before the state so "Employee ID 48213"
  // or "Participant ID 90417" can NEVER masquerade as Idaho ("ID") + ZIP.
  if (US_STATE_CODES.has(stateTok) && beforeStateRaw.endsWith(',')) return true;
  if (US_STATE_NAMES.has(stateTok.toLowerCase()) && beforeStateRaw.endsWith(',')) return true;
  if (localIdx >= 3) {
    const prev2 = stripEdgePunct(segTokens[localIdx - 2]!.str);
    const beforePairRaw = segTokens[localIdx - 3]!.str.trim();
    const pair = `${prev2} ${stateTok}`.toLowerCase();
    if (US_STATE_NAMES.has(pair) && beforePairRaw.endsWith(',')) return true;
  }
  return false;
}

function markInlineIdentifiersOnLine(
  line: TextLine,
  redactEin: boolean,
  inlineTags: Map<number, { readonly category: RedactionCategory; readonly reason: string }>,
): void {
  const norm = normalizeTextDashesAndMasks(line.text);
  const tagRange = (start: number, end: number, category: RedactionCategory, reason: string): void => {
    const toks = lineHasSameSegmentRange(line, start, end);
    if (toks.length === 0 || !sameHorizontalSegment(toks)) return;
    for (const tok of toks) {
      if (isRedactedMarker(tok.str)) continue;
      if (!inlineTags.has(tok.tokenIndex)) inlineTags.set(tok.tokenIndex, { category, reason });
    }
  };

  for (const m of norm.matchAll(INLINE_SSN_RE)) {
    const val = m[1] ?? '';
    const digits = val.replace(/\D/g, '');
    if (digits.length < 4) continue;
    const before = norm.slice(Math.max(0, (m.index ?? 0) - 24), (m.index ?? 0) + m[0].length).toLowerCase();
    const isPayer = /\b(?:payer|employer|filer|lender)\b/.test(before);
    if (!redactEin && isPayer && EIN_TOKEN_RE.test(val)) continue;
    const start = (m.index ?? 0) + m[0].lastIndexOf(val);
    tagRange(start, start + val.length, isItin(digits) ? 'ITIN' : 'SSN', 'inline_ssn');
  }

  for (const m of norm.matchAll(INLINE_DOB_RE)) {
    const val = m[1] ?? '';
    const start = (m.index ?? 0) + m[0].lastIndexOf(val);
    tagRange(start, start + val.length, 'DOB', 'inline_dob');
  }

  for (const m of norm.matchAll(INLINE_PHONE_RE)) {
    const val = m[1] ?? '';
    const start = (m.index ?? 0) + m[0].lastIndexOf(val);
    tagRange(start, start + val.length, 'PHONE', 'inline_phone');
  }

  for (const m of norm.matchAll(INLINE_ACCOUNT_RE)) {
    const val = m[1] ?? '';
    const firstWord = val.split(/\s+/)[0]?.toLowerCase() ?? '';
    if (NON_INLINE_ACCOUNT_WORDS.has(firstWord)) continue;
    if (TAX_YEAR_RE.test(val) || DOLLAR_RE.test(val) || DATE_NUMERIC_RE.test(val)) continue;
    const digits = val.replace(/\D/g, '');
    if (digits.length < 2) continue;
    const start = (m.index ?? 0) + m[0].lastIndexOf(val);
    tagRange(start, start + val.length, 'ACCOUNT_NUMBER', 'inline_account');
  }

  // Parenthesized phone across two adjacent tokens on the same row: "(415)" + "555-0192"
  for (let i = 0; i + 1 < line.tokens.length; i += 1) {
    const a = line.tokens[i]!;
    const b = line.tokens[i + 1]!;
    if (/^\(\d{3}\)$/.test(a.str.trim()) && /^\d{3}[-.]\d{4}[,;.]?$/.test(normalizeTextDashesAndMasks(b.str.trim())) && sameHorizontalSegment([a, b])) {
      for (const tok of [a, b]) {
        if (!inlineTags.has(tok.tokenIndex)) inlineTags.set(tok.tokenIndex, { category: 'PHONE', reason: 'paren_phone' });
      }
    }
  }

  // Space-separated 3-2-4 SSN within one horizontal segment (e.g. "900 00 1234")
  for (let i = 0; i + 2 < line.tokens.length; i += 1) {
    const a = line.tokens[i]!;
    const b = line.tokens[i + 1]!;
    const c = line.tokens[i + 2]!;
    const sa = stripEdgePunct(a.str);
    const sb = stripEdgePunct(b.str);
    const sc = stripEdgePunct(c.str);
    if (/^\d{3}$/.test(sa) && /^\d{2}$/.test(sb) && /^\d{4}$/.test(sc) && sameHorizontalSegment([a, b, c])) {
      const cat: RedactionCategory = isItin(sa + sb + sc) ? 'ITIN' : 'SSN';
      for (const tok of [a, b, c]) {
        if (!inlineTags.has(tok.tokenIndex)) inlineTags.set(tok.tokenIndex, { category: cat, reason: 'spaced_ssn' });
      }
    }
  }

  // Explicit inline name field (e.g. "Employee Name: John Smith") left unredacted on the same row
  const nameMatch = INLINE_NAME_RE.exec(line.text);
  if (nameMatch !== null && nameMatch[1] !== undefined) {
    const rhs = nameMatch[1].trim();
    if (
      rhs.length >= 2 &&
      !isRedactedMarker(rhs) &&
      !DOLLAR_RE.test(rhs) &&
      !/^(?:n\/a|none|see\s+instructions|optional|required|box\b|line\b|and\s+(?:address|middle|initial|zip)|address\b)/i.test(rhs) &&
      !isTaxFormBoilerplate(rhs)
    ) {
      const start = (nameMatch.index ?? 0) + nameMatch[0].lastIndexOf(nameMatch[1]);
      tagRange(start, start + nameMatch[1].length, 'NAME', 'inline_name');
    }
  }
}

/** Detect comb-digit runs, grouped digits (`1234 5678 9012`), and textual dates (`12 March 1995`). */
function markAmbiguousDigitRunsOnLine(line: TextLine, out: Map<number, string>): void {
  if (!OMB_LINE_RE.test(line.text)) {
    let runToks: PageToken[] = [];
    let runDigits = 0;
    const flushComb = (): void => {
      if (runToks.length >= 4 && runDigits >= 5) for (const t of runToks) out.set(t.tokenIndex, 'comb_digits');
      runToks = []; runDigits = 0;
    };
    for (const tok of line.tokens) {
      const s = normalizeTextDashesAndMasks(tok.str.trim());
      const isComb = /^\d{1,2}-?$|^-?\d{1,2}$|^-$/.test(s);
      const prev = runToks[runToks.length - 1];
      const close = prev === undefined || readingGapBetweenTokens(prev, tok) <= Math.max(prev.fontSize * 2.2, 22);
      if (isComb && close) { runToks.push(tok); runDigits += (s.match(/\d/g) ?? []).length; }
      else { flushComb(); if (isComb) { runToks.push(tok); runDigits = (s.match(/\d/g) ?? []).length; } }
    }
    flushComb();

    let grpToks: PageToken[] = [];
    let grpDigits = 0;
    const flushGrp = (): void => {
      if (grpToks.length >= 3 && grpDigits >= 10 && grpDigits <= 19) {
        for (const t of grpToks) if (!out.has(t.tokenIndex)) out.set(t.tokenIndex, 'grouped_digits');
      }
      grpToks = []; grpDigits = 0;
    };
    for (const tok of line.tokens) {
      const raw = stripEdgePunct(tok.str);
      const isPart = /^\d{3,5}$/.test(raw);
      const prev = grpToks[grpToks.length - 1];
      const close = prev === undefined || readingGapBetweenTokens(prev, tok) <= Math.max(prev.fontSize * 1.8, 16);
      if (isPart && close) { grpToks.push(tok); grpDigits += raw.length; }
      else { flushGrp(); if (isPart) { grpToks.push(tok); grpDigits = raw.length; } }
    }
    flushGrp();
  }

  for (let i = 0; i < line.tokens.length; i += 1) {
    if (!MONTH_NAME_RE.test(stripEdgePunct(line.tokens[i]!.str))) continue;
    const prev = line.tokens[i - 1];
    const next = line.tokens[i + 1];
    const next2 = line.tokens[i + 2];
    if (prev && next && /^(?:0?[1-9]|[12]\d|3[01])$/.test(stripEdgePunct(prev.str)) &&
        /^(?:19|20)\d{2}$/.test(stripEdgePunct(next.str)) && sameHorizontalSegment([prev, line.tokens[i]!, next])) {
      out.set(prev.tokenIndex, 'textual_date_component');
      out.set(next.tokenIndex, 'textual_date_component');
    }
    if (next && next2 && /^(?:0?[1-9]|[12]\d|3[01])$/.test(stripEdgePunct(next.str)) &&
        /^(?:19|20)\d{2}$/.test(stripEdgePunct(next2.str)) && sameHorizontalSegment([line.tokens[i]!, next, next2])) {
      out.set(next.tokenIndex, 'textual_date_component');
      out.set(next2.tokenIndex, 'textual_date_component');
    }
  }
}

function classifySingleToken(
  tok: PageToken,
  idxInLine: number,
  line: TextLine,
  redactEin: boolean,
  ocrUsed: boolean,
  pageHasBirthCue: boolean,
  inlineTag: { readonly category: RedactionCategory; readonly reason: string } | undefined,
  ambiguousRunReason: string | undefined,
): { readonly tokenClass: TokenClass; readonly reason: string; readonly valueKind?: ValueTokenKind; readonly identifierKind?: RedactionCategory } {
  const raw = tok.str.trim();
  const clean = stripEdgePunct(raw);
  const norm = normalizeTextDashesAndMasks(clean);
  const upper = norm.toUpperCase();
  const { segTokens, localIdx } = getLocalSegmentAround(line.tokens, idxInLine);

  if (isRedactedMarker(raw)) return { tokenClass: 'structural', reason: 'redacted_marker' };
  if (inlineTag !== undefined) return { tokenClass: 'identifier', reason: inlineTag.reason, identifierKind: inlineTag.category };

  if (SSN_TOKEN_RE.test(norm) || /(?:^|[^\d])\d{3}-\d{2}-\d{4}(?=[^\d]|$)/.test(norm)) {
    const m = /\d{3}[-.]\d{2}[-.]\d{4}/.exec(norm);
    const d = (m?.[0] ?? norm).replace(/\D/g, '');
    return { tokenClass: 'identifier', reason: 'ssn_shape', identifierKind: isItin(d) ? 'ITIN' : 'SSN' };
  }
  if (MASKED_SSN_TOKEN_RE.test(norm) || MASKED_ALL_X_RE.test(norm)) {
    return { tokenClass: 'identifier', reason: 'masked_ssn_shape', identifierKind: 'SSN' };
  }
  if (SSN_FRAGMENT_RE.test(norm)) return { tokenClass: 'identifier', reason: 'ssn_fragment', identifierKind: 'SSN' };
  if (EMAIL_TOKEN_RE.test(clean)) return { tokenClass: 'identifier', reason: 'email_shape', identifierKind: 'EMAIL' };
  if (PHONE_TOKEN_RE.test(norm)) return { tokenClass: 'identifier', reason: 'phone_shape', identifierKind: 'PHONE' };
  if (PTIN_TOKEN_RE.test(upper)) return { tokenClass: 'identifier', reason: 'ptin_shape', identifierKind: 'ACCOUNT_NUMBER' };
  if (isValidIban(upper)) return { tokenClass: 'identifier', reason: 'iban_shape', identifierKind: 'ACCOUNT_NUMBER' };
  if (EIN_TOKEN_RE.test(norm)) {
    return redactEin
      ? { tokenClass: 'identifier', reason: 'ein_shape', identifierKind: 'EIN' }
      : { tokenClass: 'structural', reason: 'employer_ein' };
  }
  if (ZIP_PLUS4_RE.test(norm) && isPrecededByUsState(segTokens, localIdx)) {
    return { tokenClass: 'identifier', reason: 'zip_plus4', identifierKind: 'STREET_ADDRESS' };
  }
  if (
    ZIP_EXT_ONLY_RE.test(norm) &&
    localIdx > 0 &&
    ZIP5_RE.test(stripEdgePunct(segTokens[localIdx - 1]!.str)) &&
    isPrecededByUsState(segTokens, localIdx - 1)
  ) {
    return { tokenClass: 'identifier', reason: 'zip_plus4_suffix', identifierKind: 'STREET_ADDRESS' };
  }
  if (STRUCTURED_HYPHEN_ID_RE.test(upper) && !NON_ACCOUNT_CODE_PREFIX_RE.test(upper) && !IRS_FORM_TOKEN_RE.test(upper)) {
    return { tokenClass: 'identifier', reason: 'structured_account_shape', identifierKind: 'ACCOUNT_NUMBER' };
  }
  if (ALPHA_PREFIX_ID_RE.test(upper) && !isValidIsin(upper) && !IRS_FORM_TOKEN_RE.test(upper)) {
    return { tokenClass: 'identifier', reason: 'alpha_account_shape', identifierKind: 'ACCOUNT_NUMBER' };
  }

  if (ambiguousRunReason !== undefined) return { tokenClass: 'ambiguous', reason: ambiguousRunReason };

  if (DOLLAR_RE.test(raw) || LABELED_DOLLAR_RE.test(raw) || (ocrUsed && OCR_S_DOLLAR_RE.test(raw))) {
    return { tokenClass: 'value', reason: 'dollar_amount', valueKind: 'dollar' };
  }
  if (PERCENT_RE.test(raw)) return { tokenClass: 'value', reason: 'percentage', valueKind: 'percentage' };
  if (DECIMAL_QTY_RE.test(clean)) return { tokenClass: 'value', reason: 'decimal_quantity', valueKind: 'share_count' };
  if (isValidIsin(upper)) return { tokenClass: 'value', reason: 'valid_isin', valueKind: 'isin' };
  if (/[A-Z]/.test(upper) && isValidCusip(upper)) {
    const lineHasFinCue = /\bcusip\b/i.test(line.text) || line.tokens.some((t) => DOLLAR_RE.test(t.str) || DECIMAL_QTY_RE.test(stripEdgePunct(t.str)));
    if (lineHasFinCue) return { tokenClass: 'value', reason: 'alphanumeric_cusip', valueKind: 'alnum_cusip' };
  }
  if (DATE_NUMERIC_RE.test(clean)) {
    const lineHasBirth = BIRTH_CUE_RE.test(line.text);
    const explicitFinancialDateLabel = FINANCIAL_DATE_ROW_RE.test(line.text);
    if (explicitFinancialDateLabel && !lineHasBirth && !pageHasBirthCue) {
      return { tokenClass: 'value', reason: 'financial_trade_date', valueKind: 'trade_date' };
    }
    return { tokenClass: 'ambiguous', reason: pageHasBirthCue || lineHasBirth ? 'date_near_birth_cue' : 'unlabelled_date' };
  }

  if (!/\d/.test(clean)) {
    if (RAW_MASK_GLYPH_RE.test(raw)) return { tokenClass: 'ambiguous', reason: 'masked_non_digit' };
    if (clean.length === 0 || PUNCT_ONLY_RE.test(clean)) return { tokenClass: 'structural', reason: 'punctuation' };
    const lower = clean.toLowerCase();
    if (
      TAX_BOILERPLATE_WORDS.has(lower) ||
      US_STATE_CODES.has(clean) ||
      US_STATE_NAMES.has(lower) ||
      IRS_FORM_TOKEN_RE.test(clean)
    ) {
      return { tokenClass: 'structural', reason: 'closed_tax_caption' };
    }
    if (
      PLAIN_PROSE_WORD_RE.test(clean) &&
      !/^X{3,}$/i.test(clean) &&
      !/^[A-Z]{2,}-[A-Z]{2,}$/.test(clean)
    ) {
      return { tokenClass: 'structural', reason: 'alphabetic_prose_ner_governed' };
    }
    return { tokenClass: 'ambiguous', reason: 'unclassified_non_numeric' };
  }
  const segText = segTokens.map((t) => t.str).join(' ');
  if (OMB_LINE_RE.test(segText) && /^1545-\d{4}$/.test(norm)) return { tokenClass: 'structural', reason: 'omb_number' };
  if (EMPLOYER_STATE_ID_LINE_RE.test(segText) && /^[A-Z0-9-]{4,14}$/i.test(norm)) {
    return { tokenClass: 'structural', reason: 'employer_state_id' };
  }
  if (IRS_FORM_TOKEN_RE.test(clean) && (!NUMERIC_IRS_FORM_RE.test(clean) || !isHouseNumberInStreetRun(segTokens, localIdx))) {
    return { tokenClass: 'structural', reason: 'irs_form_id' };
  }
  if (FORM_GLUED_RE.test(clean)) return { tokenClass: 'structural', reason: 'irs_form_id' };
  if (PAGE_GLUED_RE.test(clean)) return { tokenClass: 'structural', reason: 'page_counter' };
  if (TAX_YEAR_RE.test(clean) && !isHouseNumberInStreetRun(segTokens, localIdx)) return { tokenClass: 'structural', reason: 'tax_year' };
  if (ZIP5_RE.test(clean) && isPrecededByUsState(segTokens, localIdx)) return { tokenClass: 'structural', reason: 'zip_after_state' };
  if (/^\d{1,4}$/.test(clean) && isHouseNumberInStreetRun(segTokens, localIdx)) return { tokenClass: 'structural', reason: 'street_house_number' };
  if (UNIT_ALNUM_RE.test(clean) && localIdx > 0 && PO_OR_UNIT_PREFIX_RE.test(stripEdgePunct(segTokens[localIdx - 1]!.str))) {
    return { tokenClass: 'structural', reason: 'street_unit_designator' };
  }
  if (/^(?:401\(?k\)?|403\(?b\)?|457\(?b\)?)$/i.test(clean)) return { tokenClass: 'structural', reason: 'retirement_plan_code' };
  if (BOX_CODE_RE.test(clean)) {
    const prevWord = localIdx > 0 ? stripEdgePunct(segTokens[localIdx - 1]!.str) : '';
    const nextWord = localIdx + 1 < segTokens.length ? stripEdgePunct(segTokens[localIdx + 1]!.str) : '';
    const hasStructuralNeighbor =
      /^(?:box|line|part|page|copy|schedule|of|form|code|w-?2|1099|1040|1098|1095)$/i.test(prevWord) ||
      /^(?:of|wages|federal|state|local|social|medicare|tips|code|other|total|ordinary|qualified|foreign|interest|dividends|proceeds|cost|basis|acquired|sold|tax|withheld|allocated|dependent|nonqualified|wash|sale|short|long|gross)$/i.test(nextWord) ||
      (localIdx === 0 && nextWord.length >= 2 && /[A-Za-z]{2,}/.test(nextWord));
    if (hasStructuralNeighbor) return { tokenClass: 'structural', reason: 'box_or_line_number' };
  }
  if (STREET_ORDINAL_RE.test(clean) && segTokens.slice(localIdx + 1).some((t) => STREET_SUFFIX_WORD_RE.test(stripEdgePunct(t.str)))) {
    return { tokenClass: 'structural', reason: 'street_ordinal' };
  }
  if (/^\d{9}$/.test(clean) && isValidAbaRouting(clean)) return { tokenClass: 'ambiguous', reason: 'bare_nine_digit' };

  return { tokenClass: 'ambiguous', reason: /^\d+$/.test(clean) ? 'bare_digits' : 'unclassified_alphanumeric' };
}

/**
 * Classifies every visible token on a page into `value`, `identifier`, `structural`, or `ambiguous`.
 * Uses strictly token characters + same-row text runs (zero column/vertical-rule inference).
 */
export function classifyPageTokens(
  page: PageData,
  options: { readonly redactEin: boolean; readonly includeInvisibleText?: boolean },
): readonly ClassifiedToken[] {
  const includeInvisible = options.includeInvisibleText === true;
  const visible = page.tokens.filter(
    (t) =>
      t.provenance !== 'annot' &&
      (includeInvisible || t.invisibleText !== true) &&
      t.occludedByLaterPaint !== true &&
      t.x + t.w > 0 &&
      t.y + t.h > 0 &&
      t.x < page.width &&
      t.y < page.height &&
      t.str.trim().length > 0,
  );
  const lines = groupTokensIntoLines(visible);
  const pageHasBirthCue = lines.some((l) => BIRTH_CUE_RE.test(l.text));

  const results: ClassifiedToken[] = [];
  for (const line of lines) {
    const inlineTags = new Map<number, { readonly category: RedactionCategory; readonly reason: string }>();
    const ambiguousRuns = new Map<number, string>();
    markInlineIdentifiersOnLine(line, options.redactEin, inlineTags);
    markAmbiguousDigitRunsOnLine(line, ambiguousRuns);

    for (let i = 0; i < line.tokens.length; i += 1) {
      const tok = line.tokens[i]!;
      const cls = classifySingleToken(
        tok,
        i,
        line,
        options.redactEin,
        page.ocrUsed,
        pageHasBirthCue,
        inlineTags.get(tok.tokenIndex),
        ambiguousRuns.get(tok.tokenIndex),
      );
      results.push({
        page: page.pageIndex,
        tokenIndex: tok.tokenIndex,
        text: tok.str,
        tokenClass: cls.tokenClass,
        reason: cls.reason,
        ...(cls.valueKind !== undefined ? { valueKind: cls.valueKind } : {}),
        ...(cls.identifierKind !== undefined ? { identifierKind: cls.identifierKind } : {}),
      });
    }
  }
  return results;
}
