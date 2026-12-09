import { bboxFromToken, bboxUnion, groupTokensIntoLines, type TextLine } from './geometry.ts';
import type { PageData, PageToken, RedactionCategory, RedactionSpan } from './types.ts';

/** IRS invalid EIN prefixes (per IRS EIN prefix table; used for confidence scoring only). */
const INVALID_EIN_PREFIXES = new Set<string>([
  '00', '07', '08', '09', '17', '18', '19', '28', '29', '49', '69', '70', '78', '79', '89', '96', '97',
]);

const SSN_RE = /\b(\d{3})([-.\s])(\d{2})\2(\d{4})\b/g;
const MASKED_SSN_RE = /(?<![A-Za-z0-9*•])(?:(?:XXX|xxx|\*{3}|•{3}|x{3})[-.–—\s](?:XX|xx|\*{2}|•{2}|x{2})[-.–—\s]\d{4}|(?:\*{5}|•{5}|XXXXX|xxxxx)\d{4})\b/g;
/** OCR-tolerant anchored SSN/TIN matcher (handles extra-digit OCR slips like "SSN: 000-004-1004"). */
const OCR_ANCHORED_SSN_RE = /\b(?:ssn|tin|social\s+security(?:\s+number)?)\s*[:#-]?\s*(\d{2,4}[-.\s]\d{2,3}[-.\s]\d{3,5}|\d{9})\b/gi;
const EIN_RE = /\b(\d{2})-(\d{7})\b/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_PAREN_RE = /(?:\+?1[-.\s]?)?\(\d{3}\)[-.\s]?\d{3}[-.\s]\d{4}\b/g;
const PHONE_ANCHORED_RE = /\b(?:phone|tel|telephone|fax|mobile|cell|ph\.?)\s*[:#]?\s*((?:\+?1[-.\s]?)?\d{3}[-.\s]\d{3}[-.\s]\d{4})\b/gi;
const PHONE_UNPAREN_RE = /(?<![A-Za-z0-9$-])(?:\+?1[-.\s])?[2-9]\d{2}[-.][2-9]\d{2}[-.]\d{4}(?![A-Za-z0-9])/g;
const NON_ACCOUNT_CODE_PREFIX_RE = /^(?:W-?2|1099|1098|1040|FORM|BOX|LINE|IRS|SSA|FTB|CUSIP|ISIN|EIN|TIN|SSN|SCH|PART|IT|[A-Z]{2}-(?:1040|540|740|140|201|502|760|100|104|40|1))-|^([A-Z]{2})-(?:1040|540|203|1041|1065|1120)-/i;
const DOB_ANCHORED_RE = /\b(?:date\s+of\s+birth|d\.?o\.?b\.?|birth\s*date|birthdate|born)\s*[:#-]?\s*(\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}-\d{2}-\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4})\b/gi;
const ACCOUNT_ANCHORED_RE = /\b(?:account(?:\s*(?:number|no\.?|id|#))?|acct\.?\s*(?:number|no\.?|#)?|a\/c\s*(?:no\.?|#)?|control\s*(?:number|no\.?)|loan\s*(?:number|no\.?|#)|policy\s*(?:number|no\.?|#)|client\s*id|member\s*id)\s*[:#]?\s*([A-Z0-9*•X][A-Z0-9*•X-]{2,24}(?:\s[0-9*•X][A-Z0-9*•X-]{1,12})?)\b/gi;
/** Structured brokerage/bank hyphenated account codes (e.g. CHK-407-0101, MIF-407-0202, PE-8008-RSU, SRB-1010-2025). */
const STRUCTURED_ACCOUNT_CODE_RE = /\b([A-Za-z]{2,5}-\d{3,5}-[A-Za-z0-9]{2,6})\b/g;
const ROUTING_ANCHORED_RE = /\b(?:routing(?:\s*(?:number|no\.?|#))?|aba(?:\s*(?:number|no\.?|#))?|rtn)\s*[:#]?\s*([0123678]\d{8})\b/gi;
const IP_PIN_ANCHORED_RE = /\b(?:identity\s+protection\s+pin|ip\s+pin)\s*[:#]?\s*(\d{6})\b/gi;
const PTIN_RE = /\bP\d{8}\b/g;

function isItinParts(area: string, group: string): boolean {
  if (!area.startsWith('9')) return false;
  const g = Number.parseInt(group, 10);
  return (g >= 50 && g <= 65) || (g >= 70 && g <= 88) || (g >= 90 && g <= 92) || (g >= 94 && g <= 99);
}

/** ABA routing 3-7-1 weighted mod-10 checksum. */
export function isValidAbaRouting(digits: string): boolean {
  if (!/^[0123678]\d{8}$/.test(digits)) return false;
  const d = Array.from(digits, (ch) => Number.parseInt(ch, 10));
  const sum =
    3 * ((d[0] ?? 0) + (d[3] ?? 0) + (d[6] ?? 0)) +
    7 * ((d[1] ?? 0) + (d[4] ?? 0) + (d[7] ?? 0)) +
    1 * ((d[2] ?? 0) + (d[5] ?? 0) + (d[8] ?? 0));
  return sum % 10 === 0;
}

function tokensForCharRange(line: TextLine, start: number, end: number): PageToken[] {
  const tokenByIndex = new Map<number, PageToken>();
  for (const t of line.tokens) tokenByIndex.set(t.tokenIndex, t);
  const matched: PageToken[] = [];
  for (const range of line.tokenCharRanges) {
    if (range.end > start && range.start < end) {
      const tok = tokenByIndex.get(range.tokenIndex);
      if (tok !== undefined) matched.push(tok);
    }
  }
  return matched;
}

function pushMatch(
  out: RedactionSpan[],
  counter: { n: number },
  line: TextLine,
  start: number,
  end: number,
  category: RedactionCategory,
  confidence: number,
  value: string,
  anchorLabel?: string,
): void {
  const toks = tokensForCharRange(line, start, end);
  if (toks.length === 0) return;
  const id = `pat_p${line.page}_${counter.n}`;
  counter.n += 1;
  const span: RedactionSpan =
    anchorLabel !== undefined
      ? {
          id,
          page: line.page,
          category,
          bbox: bboxUnion(toks.map(bboxFromToken)),
          confidence,
          source: 'pattern',
          tokenIndices: toks.map((t) => t.tokenIndex),
          anchorLabel,
          value,
        }
      : {
          id,
          page: line.page,
          category,
          bbox: bboxUnion(toks.map(bboxFromToken)),
          confidence,
          source: 'pattern',
          tokenIndices: toks.map((t) => t.tokenIndex),
          value,
        };
  out.push(span);
}

const NON_ACCOUNT_WORDS = new Set<string>([
  'see', 'instructions', 'number', 'account', 'type', 'individual', 'joint', 'ira', 'roth',
  'summary', 'statement', 'total', 'page', 'form', 'copy', 'date', 'none', 'n/a',
]);

export function isPlausibleAccountValue(val: string): boolean {
  const lower = val.toLowerCase();
  if (NON_ACCOUNT_WORDS.has(lower)) return false;
  if (/^\$?\d{1,3}(?:,\d{3})*\.\d{2}$/.test(val)) return false;
  if (/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/.test(val)) return false;
  const digitOrMask = (val.match(/[0-9*•X]/gi) ?? []).length;
  const digits = (val.match(/\d/g) ?? []).length;
  return digits >= 2 && digitOrMask >= 4;
}

export interface PatternOptions {
  readonly redactEin: boolean;
}

function detectSsnAndEinOnLine(
  line: TextLine,
  page: PageData,
  options: PatternOptions,
  out: RedactionSpan[],
  counter: { n: number },
): void {
  const text = line.text;
  for (const m of text.matchAll(SSN_RE)) {
    const full = m[0];
    const idx = m.index ?? 0;
    const area = m[1] ?? '';
    const group = m[3] ?? '';
    const isItin = isItinParts(area, group);
    const isSynthetic = area === '000' || area === '666' || area.startsWith('9');
    const conf = isItin ? 0.96 : isSynthetic ? 0.92 : 0.98;
    pushMatch(out, counter, line, idx, idx + full.length, isItin ? 'ITIN' : 'SSN', conf, full);
  }

  for (const m of text.matchAll(MASKED_SSN_RE)) {
    const full = m[0];
    const idx = m.index ?? 0;
    pushMatch(out, counter, line, idx, idx + full.length, 'SSN', 0.95, full);
  }

  for (const m of text.matchAll(OCR_ANCHORED_SSN_RE)) {
    const full = m[0];
    const val = m[1] ?? '';
    if (!options.redactEin && /^\d{2}-\d{7}$/.test(val)) continue;
    if (!page.ocrUsed && !/^\d{9}$/.test(val)) continue;
    const start = (m.index ?? 0) + full.lastIndexOf(val);
    pushMatch(out, counter, line, start, start + val.length, 'SSN', page.ocrUsed ? 0.94 : 0.95, val, 'anchored_ssn');
  }

  if (options.redactEin) {
    for (const m of text.matchAll(EIN_RE)) {
      const full = m[0];
      const idx = m.index ?? 0;
      const prefix = m[1] ?? '';
      const conf = INVALID_EIN_PREFIXES.has(prefix) ? 0.72 : 0.93;
      pushMatch(out, counter, line, idx, idx + full.length, 'EIN', conf, full);
    }
  }
}

/**
 * Layer 1: Pure-TS Presidio-style regex + checksum recognizers over page text lines.
 * Preserves synthetic SSNs (000/666/9xx) synthetic test SSNs; validity rules only adjust score.
 */
export function detectPatternSpans(page: PageData, options: PatternOptions): RedactionSpan[] {
  const lines = groupTokensIntoLines(page.tokens);
  const out: RedactionSpan[] = [];
  const counter = { n: 0 };

  // F-01 & V3-05: Emit direct SSN spans for SSN-named 9-digit widgets, and for unnamed 9-box comb widgets
  // ONLY when a nearby SSN/TIN label sits above or immediately left of the widget (never routing numbers / EINs).
  const hasNearbySsnLabel = (tok: PageToken): boolean => {
    const ssnLabelRe = /\b(?:social\s+security|ssn|tin|taxpayer\s+id(?:entification)?)\b/i;
    const nearby = page.tokens.filter(
      (o) =>
        o.tokenIndex !== tok.tokenIndex &&
        ((o.y <= tok.y + 4 && tok.y - (o.y + o.h) <= 60 && Math.abs(o.x - tok.x) <= 140) ||
          (Math.abs(o.y - tok.y) <= Math.max(tok.h, 14) && o.x < tok.x && tok.x - (o.x + o.w) <= 180)),
    );
    const labelText = nearby.map((o) => o.str).join(" ");
    if (/\b(?:routing|aba|rtn|employer\s+identification|ein)\b/i.test(labelText) && !/\b(?:social\s+security|ssn)\b/i.test(labelText)) {
      return false;
    }
    return ssnLabelRe.test(labelText);
  };
  for (const tok of page.tokens) {
    if (tok.widgetCategory === 'SSN' || (tok.widgetCategory === 'COMB9' && hasNearbySsnLabel(tok))) {
      const id = `pat_p${page.pageIndex}_${counter.n}`;
      counter.n += 1;
      out.push({
        id,
        page: page.pageIndex,
        category: 'SSN',
        bbox: tok.widgetRect ?? bboxFromToken(tok),
        confidence: 0.98,
        source: 'pattern',
        tokenIndices: [tok.tokenIndex],
        anchorLabel: 'acroform_ssn_widget',
        value: tok.str,
      });
    }
  }

  for (const line of lines) {
    const text = line.text;
    detectSsnAndEinOnLine(line, page, options, out, counter);

    for (const m of text.matchAll(EMAIL_RE)) {
      const full = m[0];
      const idx = m.index ?? 0;
      pushMatch(out, counter, line, idx, idx + full.length, 'EMAIL', 0.97, full);
    }

    for (const m of text.matchAll(PHONE_PAREN_RE)) {
      const full = m[0];
      const idx = m.index ?? 0;
      pushMatch(out, counter, line, idx, idx + full.length, 'PHONE', 0.94, full);
    }
    for (const m of text.matchAll(PHONE_ANCHORED_RE)) {
      const full = m[0];
      const val = m[1] ?? '';
      const start = (m.index ?? 0) + full.lastIndexOf(val);
      pushMatch(out, counter, line, start, start + val.length, 'PHONE', 0.92, val, 'phone');
    }
    for (const m of text.matchAll(PHONE_UNPAREN_RE)) {
      const full = m[0];
      const idx = m.index ?? 0;
      if (/\b(?:ssn|tin|ein|social\s+security)\b/i.test(text.slice(Math.max(0, idx - 20), idx))) continue;
      pushMatch(out, counter, line, idx, idx + full.length, 'PHONE', 0.87, full);
    }

    for (const m of text.matchAll(DOB_ANCHORED_RE)) {
      const full = m[0];
      const val = m[1] ?? '';
      const start = (m.index ?? 0) + full.lastIndexOf(val);
      pushMatch(out, counter, line, start, start + val.length, 'DOB', 0.96, val, 'dob');
    }

    for (const m of text.matchAll(ROUTING_ANCHORED_RE)) {
      const full = m[0];
      const val = m[1] ?? '';
      if (!isValidAbaRouting(val)) continue;
      const start = (m.index ?? 0) + full.lastIndexOf(val);
      pushMatch(out, counter, line, start, start + val.length, 'ACCOUNT_NUMBER', 0.96, val, 'routing');
    }

    for (const m of text.matchAll(ACCOUNT_ANCHORED_RE)) {
      const full = m[0];
      const rawVal = m[1] ?? '';
      // If an OCR split produced "SRB-101 0-2025", keep both parts only if the second looks like an account continuation (contains "-" or >=3 digits and isn't a standalone year or dollar).
      let val = rawVal;
      if (rawVal.includes(' ')) {
        const parts = rawVal.split(' ');
        const firstPart = parts[0] ?? '';
        const secondPart = parts[1] ?? '';
        const isSplitContinuation = page.ocrUsed && secondPart.includes('-');
        val = isSplitContinuation ? rawVal : firstPart;
      }
      if (!isPlausibleAccountValue(val)) continue;
      const start = (m.index ?? 0) + full.indexOf(val);
      pushMatch(out, counter, line, start, start + val.length, 'ACCOUNT_NUMBER', 0.93, val, 'account');
    }

    for (const m of text.matchAll(STRUCTURED_ACCOUNT_CODE_RE)) {
      const full = m[1] ?? m[0];
      const prefix = full.slice(0, full.indexOf("-"));
      const upperCount = (prefix.match(/[A-Z]/g) ?? []).length;
      if (upperCount < 2) continue;
      if (NON_ACCOUNT_CODE_PREFIX_RE.test(full)) continue;
      if (!isPlausibleAccountValue(full)) continue;
      const idx = m.index ?? 0;
      pushMatch(out, counter, line, idx, idx + full.length, 'ACCOUNT_NUMBER', 0.91, full, 'structured_account');
    }

    for (const m of text.matchAll(IP_PIN_ANCHORED_RE)) {
      const full = m[0];
      const val = m[1] ?? '';
      const start = (m.index ?? 0) + full.lastIndexOf(val);
      pushMatch(out, counter, line, start, start + val.length, 'ACCOUNT_NUMBER', 0.95, val, 'ip_pin');
    }
    for (const m of text.matchAll(PTIN_RE)) {
      const full = m[0];
      const idx = m.index ?? 0;
      pushMatch(out, counter, line, idx, idx + full.length, 'ACCOUNT_NUMBER', 0.9, full, 'ptin');
    }
  }

  return out;
}
