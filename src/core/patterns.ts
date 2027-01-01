import { PERSON_ROLE_WORD_RE } from './captions.ts';
import { intersectRanges, selection } from './textGeometry.ts';
import { bboxFromToken, columnCaptionAbove, groupTokensIntoLines, readingGapBetweenTokens, type TextLine } from './geometry.ts';
import { compactDigitRuns, confusableDigitView } from './ocrText.ts';
import type { PageData, PageToken, RedactionCategory, RedactionSpan } from './types.ts';

/** IRS invalid EIN prefixes (per IRS EIN prefix table; used for confidence scoring only). */
const INVALID_EIN_PREFIXES = new Set<string>([
  '00', '07', '08', '09', '17', '18', '19', '28', '29', '49', '69', '70', '78', '79', '89', '96', '97',
]);

const SSN_RE = /\b(\d{3})([-.\s])(\d{2})\2(\d{4})\b/g;
/** Generalized masked SSN on normalized view (dash-likes -> '-', mask-likes -> 'X'). */
const GENERAL_MASKED_SSN_RE = /(?<![A-Za-z0-9])(X{3}[-.\s]?X{2}[-.\s]?(?:X{0,3}\d{1,4})|X{5,8}\d{1,4})\b/gi;
const LAST4_SSN_RE = /\b(?:ssn|social\s+security(?:\s+number)?|tin)\s+(?:ending\s+in|last\s+4(?:\s+digits)?)\s*[:#-]?\s*(\d{4})\b/gi;
/** OCR-tolerant anchored SSN/TIN matcher (handles extra-digit OCR slips like "SSN: 000-004-1004"). */
const OCR_ANCHORED_SSN_RE = /\b(?:ssn|tin|social\s+security(?:\s+number)?)\s*[:#-]?\s*(\d{2,4}[-.\s]\d{2,3}[-.\s]\d{3,5}|\d{9})\b/gi;
const RECIPIENT_TIN_EIN_SHAPE_RE = /\b(?:recipient(?:['’]s|s)?\s+(?:tin|tax\s+id|identification\s+number)|employee(?:['’]s|s)?\s+(?:ssn|tin|social\s+security(?:\s+number)?)|taxpayer\s+id(?:entification)?(?:\s+(?:number|no\.?))?)\s*[:#-]?\s*(\d{2}-\d{7})\b/gi;
const PAT_STRUCTURAL_NO_PREFIX_RE = /\b(?:omb|cat\.?|form|page|copy|box|line|part|schedule|section|sec\.?|cusip|isin)\s*$/i;
const PAT_COUNT_OF_RE = /\b(?:total\s+)?(?:number|no\.?|num\.?)\s+of\b/i;
const LABELLED_NON_EMPLOYER_ID_RE = /(?:^|\s)((?:[A-Za-z][A-Za-z.'’-]{0,20}\s+){0,2}(?:(?:employee|participant|worker|member|client|patient|student|subscriber|beneficiary|contractor|partner|shareholder|user|staff|personnel|customer|account|acct|emp|cust|part|payroll|badge|clock|taxpayer|recipient|borrower|vendor)id\b|id(?:entification(?:\s*(?:number|no\.?|#))?|entifier)?(?:\s*\(\s*ein\s*\))?|ein|tin|ssn|itin|no\.?|nbr\.?|num(?:ber)?|badge|clock|code)|\b(?:account|acct\.?|a\/c)\s*(?:id|number|no\.?|#))\s*[:#]?\s*([-+]?(?:\d{2}-\d{7}|\d{1,3}(?:,\d{3})+(?:\.\d{1,6})?[-+]?|\d{2,8}\.\d{2,6}[-+]?))(?=\s|$|[,;.)])/gi;
const EIN_RE = /\b(\d{2})-(\d{7})\b/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_PAREN_RE = /(?:\+?1[-.\s]?)?\(\d{3}\)[-.\s]?\d{3}[-.\s]\d{4}\b/g;
const PHONE_ANCHORED_RE = /\b(?:phone|tel|telephone|fax|mobile|cell|ph\.?)(?:\s*(?:no\.?|num(?:ber)?|#))?\s*[:#]?\s*((?:\+?1[-.\s]?)?\d{3}[-.\s]\d{3}[-.\s]\d{4})\b/gi;
const PHONE_UNPAREN_RE = /(?<![A-Za-z0-9$-])(?:\+?1[-.\s])?[2-9]\d{2}[-.][2-9]\d{2}[-.]\d{4}(?![A-Za-z0-9])/g;
const NON_ACCOUNT_CODE_PREFIX_RE = /^(?:W-?2|1099|1098|1040|FORM|BOX|LINE|IRS|SSA|FTB|CUSIP|ISIN|EIN|TIN|SSN|SCH|PART|IT|[A-Z]{2}-(?:1040|540|740|140|201|502|760|100|104|40|1))-|^([A-Z]{2})-(?:1040|540|203|1041|1065|1120)-/i;
const DOB_ANCHORED_RE = /\b(?:date\s+of\s+birth|d\.?o\.?b\.?|birth\s*date|birthdate|birth|born)\s*[:#-]?\s*(\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}[/-]\d{1,2}[/-]\d{1,2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+\d{4})\b/gi;
const ACCOUNT_ANCHORED_RE = /\b(?:account(?:\s*(?:number|no\.?|id|#))?|acct\.?\s*(?:number|no\.?|#)?|a\/c\s*(?:no\.?|#)?|checking(?:\s*(?:account|acct\.?|number|no\.?|#)|(?=\s*[:#])|(?=\s+[0-9X*•-]{6,}))|savings(?:\s*(?:account|acct\.?|number|no\.?|#)|(?=\s*[:#])|(?=\s+[0-9X*•-]{6,}))|customer\s*(?:number|no\.?|id|#)|control\s*(?:number|no\.?)|loan\s*(?:number|no\.?|#)|policy\s*(?:number|no\.?|#)|client\s*id|member\s*id|driver['’]?s?\s+licen[cs]e(?:\s*(?:number|no\.?|#|id))?(?:\s+[A-Z]{2})?|passport(?:\s*(?:number|no\.?|#|id))?|(?<!employer(?:['’]s|s)?\s+)state\s+id(?:\s*(?:number|no\.?|#))?)\s*[:#]?\s*([A-Z0-9*•X][A-Z0-9*•X-]{2,24}(?:\s+(?:(?=[0-9A-Z*•X-]*\d)[0-9A-Z*•X-]{1,12}|X{2,4}(?:-\d{1,4})?)){0,5})\b/gi;
/** Structured brokerage/bank hyphenated account codes (e.g. CHK-407-0101, MIF-407-0202, PE-8008-RSU, SRB-1010-2025). */
const STRUCTURED_ACCOUNT_CODE_RE = /\b([A-Za-z]{2,5}-\d{3,5}-[A-Za-z0-9]{2,6})\b/g;
/** Unmistakable alpha-prefix account/ID shapes (e.g. AB7654321, CTL884129), excluding ISINs. */
const ALPHA_PREFIX_ACCOUNT_RE = /\b([A-Z]{2,4}\d{5,12})\b/g;
const SSN_FRAGMENT_RE = /\b(\d{3}-\d{2}-)(?=\s|$)/g;
const IBAN_RE = /\b([A-Z]{2}\d{2}(?:[\s-]?[A-Z0-9]{4}){2,7}(?:[\s-]?[A-Z0-9]{1,4})?)\b/g;
const ROUTING_ANCHORED_RE = /\b(?:routing(?:\s*(?:number|no\.?|#))?|aba(?:\s*(?:number|no\.?|#))?|rtn)\s*[:#]?\s*([0123678]\d{8})\b/gi;
const IP_PIN_ANCHORED_RE = /\b(?:identity\s+protection\s+pin|protection\s+pin|ip\s+pin|personal\s+identification\s+number\s*\(\s*pin\s*\)|number\s*\(\s*pin\s*\))\s*[:#]?\s*(\d{5,6})\b/gi;
const PTIN_RE = /\bP\d{8}\b/g;

/** 1:1 length-preserving normalization for pattern detection (Unicode dashes -> '-', mask glyphs -> 'X'). */
export function normalizeForPatternDetection(text: string): string {
  return text
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
    .replace(/[*•●▪■◆#✕✖×]/g, 'X');
}

/** Builds a 1:1 character-preserving OCR confusable-digit line view. */
function buildConfusableLineView(line: TextLine): string {
  const parts: string[] = [];
  for (let i = 0; i < line.tokens.length; i += 1) {
    const tok = line.tokens[i]!;
    parts.push(normalizeForPatternDetection(confusableDigitView(tok.str, false)));
  }
  return parts.join(' ');
}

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

/** ISO 13616 IBAN Mod-97-10 validator. */
export function isValidIban(raw: string): boolean {
  const compact = raw.replace(/[\s-]+/g, '').toUpperCase();
  if (compact.length < 15 || compact.length > 34) return false;
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(compact)) return false;
  const rearranged = `${compact.slice(4)}${compact.slice(0, 4)}`;
  let rem = 0;
  for (let i = 0; i < rearranged.length; i += 1) {
    const code = rearranged.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      rem = (rem * 10 + (code - 48)) % 97;
    } else if (code >= 65 && code <= 90) {
      const val = code - 55;
      rem = (rem * 100 + val) % 97;
    } else {
      return false;
    }
  }
  return rem === 1;
}

function tokensForCharRange(line: TextLine, start: number, end: number): PageToken[] {
  return line.tokens.filter((_, i) => {
    const range = line.tokenCharRanges[i]!;
    return range.end > start && range.start < end;
  });
}

function tokensInSameSegment(toks: readonly PageToken[]): boolean {
  for (let i = 1; i < toks.length; i += 1) {
    const prev = toks[i - 1]!;
    const cur = toks[i]!;
    const gap = readingGapBetweenTokens(prev, cur);
    if (gap > Math.max(prev.fontSize * 1.8, 16)) return false;
  }
  return true;
}

function pushMatch(
  out: RedactionSpan[],
  counter: { n: number },
  line: TextLine,
  start: number,
  end: number,
  category: RedactionCategory,
  confidence: number,
  anchorLabel?: string,
): void {
  const ranges = intersectRanges(line.tokenCharRanges, start, end);
  if (!ranges.length) return;
  out.push({
    id: `pat_p${line.page}_${counter.n++}`, page: line.page, category, confidence, source: 'pattern',
    ...selection(line, ranges),
    ...(anchorLabel !== undefined ? { anchorLabel } : {}),
  });
}

const NON_ACCOUNT_WORDS = new Set<string>([
  'see', 'instructions', 'number', 'account', 'type', 'individual', 'joint', 'ira', 'roth',
  'summary', 'statement', 'total', 'page', 'form', 'copy', 'date', 'none', 'n/a', 'balance',
  'value', 'fees', 'interest', 'dividends', 'proceeds', 'holder', 'owner', 'name',
  'bonds', 'notes', 'treasury', 'federal', 'state', 'income', 'paid', 'tax', 'wages',
]);

export function isPlausibleAccountValue(val: string): boolean {
  const trimmed = val.trim().replace(/^[,;:()[\]]+|[,;:()[\]]+$/g, '');
  const lower = trimmed.toLowerCase();
  if (NON_ACCOUNT_WORDS.has(lower)) return false;
  // Never treat a bare 4-digit year ("2025", "2025:") or currency/decimal amount ("$1,250.00") as an account number.
  if (/^(?:19|20)\d{2}$/.test(trimmed)) return false;
  if (/^\(?[-+]?\$?\d+(?:,\d{3})*(?:\.\d{1,4})?%?\)?$/.test(trimmed) && (trimmed.includes('$') || trimmed.includes('.') || trimmed.includes(','))) {
    return false;
  }
  if (/^(?:0?[1-9]|1[0-2])[-/](?:19|20)\d{2}$/.test(trimmed)) return false;
  if (/^\$/.test(trimmed)) return false;
  if (/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/.test(trimmed) || /^\d{4}[/-]\d{1,2}[/-]\d{1,2}$/.test(trimmed)) return false;
  const norm = normalizeForPatternDetection(trimmed);
  const digitOrMask = (norm.match(/[0-9X]/gi) ?? []).length;
  const digits = (norm.match(/\d/g) ?? []).length;
  return digits >= 2 && digitOrMask >= 4;
}


function hasNearbySsnLabelForTokens(page: PageData, toks: readonly PageToken[]): boolean {
  const first = toks[0];
  if (first === undefined) return false;
  const ssnLabelRe = /\b(?:social\s+security|ssn|tin|ssa\s+number|taxpayer\s+id(?:entification)?)\b/i;
  const idxSet = new Set(toks.map((t) => t.tokenIndex));
  const nearby = page.tokens.filter(
    (o) =>
      !idxSet.has(o.tokenIndex) &&
      ((o.y <= first.y + 4 && first.y - (o.y + o.h) <= 68 && Math.abs(o.x - first.x) <= 260) ||
        (Math.abs(o.y - first.y) <= Math.max(first.h, 14) && o.x < first.x && first.x - (o.x + o.w) <= 220)),
  );
  const labelText = nearby.map((o) => o.str).join(' ');
  if (/\b(?:routing|aba|rtn|employer\s+identification|ein)\b/i.test(labelText) && !/\b(?:social\s+security|ssn)\b/i.test(labelText)) {
    return false;
  }
  return ssnLabelRe.test(labelText);
}

function isNonSsnNineDigitContext(page: PageData, tok: PageToken, lineText: string): boolean {
  if (
    /\b(?:cusip|isin|routing|aba|rtn|employer\s+identification|ein|omb|shares|qty|proceeds|cost\s+basis|wages|salaries|tips|refund|income|interest|dividends|withheld|withholding|deduction|credit|owed|gain|loss|total|amount|balance|box\s+\d+[a-z]?|line\s+\d+[a-z]?)\b/i.test(
      lineText,
    ) ||
    /^\s*\d{1,2}[a-z]?\s+[a-z]/i.test(lineText) ||
    lineText.includes('$')
  ) {
    return true;
  }
  const nearby = page.tokens.filter(
    (o) =>
      o.tokenIndex !== tok.tokenIndex &&
      o.y <= tok.y + 4 &&
      tok.y - (o.y + o.h) <= 40 &&
      Math.abs(o.x - tok.x) <= 140,
  );
  const nearText = nearby.map((o) => o.str).join(' ');
  return /\b(?:cusip|routing|aba|rtn|employer\s+identification|ein|omb)\b/i.test(nearText) && !/\b(?:social\s+security|ssn)\b/i.test(nearText);
}

function detectSsnAndEinOnLine(
  line: TextLine,
  normText: string,
  confusableText: string,
  page: PageData,
  out: RedactionSpan[],
  counter: { n: number },
): void {
  const rawText = line.text;

  // Run SSN_RE on both normalized text and OCR confusable-digit view
  const seenSsnRanges = new Set<string>();
  const scanSsnText = (src: string): void => {
    for (const m of src.matchAll(SSN_RE)) {
      const full = m[0];
      const idx = m.index ?? 0;
      const sep = m[2] ?? '-';
      const rangeKey = `${idx}:${idx + full.length}`;
      if (seenSsnRanges.has(rangeKey)) continue;

      const toks = tokensForCharRange(line, idx, idx + full.length);
      if (toks.length === 0) continue;
      // Space-separated SSNs must lie in one horizontal segment (never 3 separate numeric columns).
      if (sep === ' ' && !tokensInSameSegment(toks)) continue;

      seenSsnRanges.add(rangeKey);
      const area = m[1] ?? '';
      const group = m[3] ?? '';
      const isItin = isItinParts(area, group);
      const isSynthetic = area === '000' || area === '666' || area.startsWith('9');
      const conf = isItin ? 0.96 : isSynthetic ? 0.92 : 0.98;
      pushMatch(out, counter, line, idx, idx + full.length, isItin ? 'ITIN' : 'SSN', conf);
    }
  };
  scanSsnText(normText);
  if (page.ocrUsed && confusableText !== normText) {
    scanSsnText(confusableText);
  }

  // Generalized masked SSNs: XXX-XX-1234, ###-##-1234, ●●●-●●-1234, XXXXXXX1234, XXX-XX-X234
  for (const m of normText.matchAll(GENERAL_MASKED_SSN_RE)) {
    const full = m[0];
    const idx = m.index ?? 0;
    const compact = full.replace(/[-.\s]/g, '');
    const maskCount = (compact.match(/X/gi) ?? []).length;
    const digitCount = (compact.match(/\d/g) ?? []).length;
    // Require 9-character SSN length (or 8-11 for XXXXXXX1234 -> 7 X's + 4 digits = 11) with >= 5 mask chars and 1..4 digits
    if (maskCount < 5 || digitCount < 1 || digitCount > 4) continue;
    if (compact.length !== 9 && !(maskCount >= 5 && maskCount <= 8 && digitCount === 4)) continue;
    pushMatch(out, counter, line, idx, idx + full.length, 'SSN', 0.95);
  }

  // Last-4 anchored SSN: "SSN ending in 1234"
  for (const m of normText.matchAll(LAST4_SSN_RE)) {
    const full = m[0];
    const val = m[1] ?? '';
    const start = (m.index ?? 0) + full.lastIndexOf(val);
    pushMatch(out, counter, line, start, start + val.length, 'SSN', 0.95, 'anchored_ssn');
  }

  // Recipient TIN in EIN format (2-7) is always redacted as SSN regardless of redactEin
  for (const m of normText.matchAll(RECIPIENT_TIN_EIN_SHAPE_RE)) {
    const full = m[0];
    const val = m[1] ?? '';
    const start = (m.index ?? 0) + full.lastIndexOf(val);
    pushMatch(out, counter, line, start, start + val.length, 'SSN', 0.96, 'anchored_ssn');
  }

  const anchoredScanSrc = page.ocrUsed ? confusableText : normText;
  for (const m of anchoredScanSrc.matchAll(OCR_ANCHORED_SSN_RE)) {
    const full = m[0];
    const val = m[1] ?? '';
    if (!page.ocrUsed && !/^\d{9}$/.test(val) && !/^\d{2}-\d{7}$/.test(val)) continue;
    const start = (m.index ?? 0) + full.lastIndexOf(val);
    const toks = tokensForCharRange(line, start, start + val.length);
    if (!tokensInSameSegment(toks)) continue;
    pushMatch(out, counter, line, start, start + val.length, 'SSN', page.ocrUsed ? 0.94 : 0.95, 'anchored_ssn');
  }

  // Comb-split / hyphen-split digit runs ("000-00- 1234" or "0 0 0 0 0 1 2 3 4" under SSN label)
  const digitRuns = compactDigitRuns(line, false, page.ocrUsed);
  for (const run of digitRuns) {
    if (run.digits.length !== 9) continue;
    const normRaw = normalizeForPatternDetection(run.rawText).trim();
    // Never misclassify a split 5-4 ZIP+4 ("78445 -9845") or unanchored 2-7 EIN ("94 -3812045") as an SSN.
    if (/^\d{5}\s*-\s*\d{4}$/.test(normRaw)) continue;
    const ssnAnchored = hasNearbySsnLabelForTokens(page, run.tokens);
    if (/^\d{2}\s*-\s*\d{7}$/.test(normRaw) && !ssnAnchored) continue;

    const hasValid324HyphenShape = /^\d{3}\s*-\s*\d{2}\s*-\s*\d{4}$/.test(normRaw);
    if (!hasValid324HyphenShape && !ssnAnchored) continue;
    const isSingleDigitComb = run.tokens.length >= 7 && run.tokens.every((t) => t.str.length <= 2);
    if (!isSingleDigitComb && !tokensInSameSegment(run.tokens)) continue;
    if (!hasValid324HyphenShape && run.tokens.length < 5 && !ssnAnchored) continue;
    const isItin = isItinParts(run.digits.slice(0, 3), run.digits.slice(3, 5));
    const start = line.tokenCharRanges[line.tokens.indexOf(run.tokens[0]!)]!.start;
    pushMatch(out, counter, line, start, start + run.rawText.length, isItin ? 'ITIN' : 'SSN',
      0.93, ssnAnchored ? 'anchored_ssn' : undefined);
  }
  for (const run of digitRuns) {
    if (run.digits.length !== 9 || !isValidAbaRouting(run.digits)) continue;
    const isComb = run.tokens.length >= 7 && run.tokens.every((t) => t.str.length <= 2);
    if (!isComb) continue;
    if (/\b(?:routing|aba|rtn)\b/i.test(rawText)) {
      const start = line.tokenCharRanges[line.tokens.indexOf(run.tokens[0]!)]!.start;
      pushMatch(out, counter, line, start, start + run.rawText.length, 'ACCOUNT_NUMBER', 0.95, 'routing');
    }
  }

  // Single-token bare 9-digit SSN/ITIN ONLY when positively anchored by a nearby SSN/TIN label
  // (e.g. Form 1040 spouse SSN "900001235" below "Spouse's social security number") and never in monetary/wage lines.
  for (const tok of line.tokens) {
    const cleanTok = tok.str.trim().replace(/^[,;:()[\]]+|[,;:()[\]]+$/g, '');
    if (!/^\d{9}$/.test(cleanTok)) continue;
    if (isNonSsnNineDigitContext(page, tok, rawText)) continue;
    if (!hasNearbySsnLabelForTokens(page, [tok])) continue;
    const isItin = isItinParts(cleanTok.slice(0, 3), cleanTok.slice(3, 5));
    const start = line.tokenCharRanges[line.tokens.indexOf(tok)]!.start + tok.str.indexOf(cleanTok);
    pushMatch(out, counter, line, start, start + cleanTok.length, isItin ? 'ITIN' : 'SSN',
      0.95, 'anchored_ssn');
  }

  for (const m of normText.matchAll(EIN_RE)) {
    const full = m[0];
    const idx = m.index ?? 0;
    const prefix = m[1] ?? '';
    const conf = INVALID_EIN_PREFIXES.has(prefix) ? 0.72 : 0.93;
    pushMatch(out, counter, line, idx, idx + full.length, 'EIN', conf);
  }
}

/**
 * Redacts ONLY the `-NNNN` extension of ZIP+4 codes (`94105-1234` -> keep `94105`, bar `-1234`)
 * when preceded by a 5-digit ZIP token on an address line.
 */
function detectZipPlus4Suffixes(page: PageData, line: TextLine, out: RedactionSpan[], counter: { n: number }): void {
  for (let i = 0; i < line.tokens.length; i += 1) {
    const tok = line.tokens[i]!;
    const norm = normalizeForPatternDetection(tok.str);
    const joined = /^\d{5}-\d{4}[,;.]?$/.test(norm);
    const zipIndex = joined ? i : i - 1;
    const prev = line.tokens[zipIndex];
    if (!prev || (!joined && (!/^-\d{4}[,;.]?$/.test(norm) || !/^\d{5}$/.test(prev.str) ||
        readingGapBetweenTokens(prev, tok) > Math.max(prev.fontSize, 8)))) continue;
    const beforeZip = line.tokens[zipIndex - 1]?.str.replace(/[,.:;]$/, '') ?? '';
    let hasCityOrState = /^[A-Z]{2}$/.test(beforeZip) || /[A-Za-z]{2,}/.test(beforeZip);
    if (!hasCityOrState) {
      const prevMidY = prev.y + prev.h * 0.5;
      hasCityOrState = page.tokens.some(
        (o) =>
          o.tokenIndex !== prev.tokenIndex &&
          o.x + o.w <= prev.x + 2 &&
          prev.x - (o.x + o.w) <= 65 &&
          Math.abs(o.y + o.h * 0.5 - prevMidY) <= Math.max(prev.h, o.h) * 1.1 &&
          /^[A-Z]{2}$/.test(o.str.replace(/[,.:;]$/, '')),
      );
    }
    if (!hasCityOrState) continue;
    const start = line.tokenCharRanges[i]!.start + (joined ? 5 : 0);
    pushMatch(out, counter, line, start, start + 5, 'STREET_ADDRESS', 0.94, 'zip_plus4_suffix');
  }
}

/**
 * Layer 1: Pure-TS deterministic regex + checksum recognizers over page text lines.
 * Preserves synthetic SSNs (000/666/9xx); validity rules only adjust confidence score.
 */
export function detectPatternSpans(page: PageData): RedactionSpan[] {
  const lines = groupTokensIntoLines(page.tokens);
  const out: RedactionSpan[] = [];
  const counter = { n: 0 };

  for (const tok of page.tokens) {
    if (tok.widgetCategory === 'SSN' || (tok.widgetCategory === 'COMB9' && hasNearbySsnLabelForTokens(page, [tok]))) {
      const id = `pat_p${page.pageIndex}_${counter.n}`;
      counter.n += 1;
      out.push({
        id,
        page: page.pageIndex,
        category: 'SSN',
        bbox: tok.widgetRect ?? bboxFromToken(tok),
        confidence: 0.98,
        source: 'acroform',
        tokenIndices: [tok.tokenIndex],
        anchorLabel: 'acroform_ssn_widget',
        value: tok.str,
      });
    }
  }

  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li]!;
    const rawText = line.text;
    const normText = normalizeForPatternDetection(rawText);
    const confusableText = buildConfusableLineView(line);

    detectSsnAndEinOnLine(line, normText, confusableText, page, out, counter);
    detectZipPlus4Suffixes(page, line, out, counter);

    for (const m of rawText.matchAll(EMAIL_RE)) {
      const full = m[0];
      const idx = m.index ?? 0;
      pushMatch(out, counter, line, idx, idx + full.length, 'EMAIL', 0.97);
    }

    for (const m of normText.matchAll(PHONE_PAREN_RE)) {
      const full = m[0];
      const idx = m.index ?? 0;
      pushMatch(out, counter, line, idx, idx + full.length, 'PHONE', 0.94);
    }
    for (const m of normText.matchAll(PHONE_ANCHORED_RE)) {
      const full = m[0];
      const val = m[1] ?? '';
      const start = (m.index ?? 0) + full.lastIndexOf(val);
      pushMatch(out, counter, line, start, start + val.length, 'PHONE', 0.92, 'phone');
    }
    for (const m of normText.matchAll(PHONE_UNPAREN_RE)) {
      const full = m[0];
      const idx = m.index ?? 0;
      if (/\b(?:ssn|tin|ein|social\s+security)\b/i.test(normText.slice(Math.max(0, idx - 20), idx))) continue;
      pushMatch(out, counter, line, idx, idx + full.length, 'PHONE', 0.87);
    }

    for (const m of normText.matchAll(DOB_ANCHORED_RE)) {
      const full = m[0];
      const val = m[1] ?? '';
      const start = (m.index ?? 0) + full.lastIndexOf(val);
      pushMatch(out, counter, line, start, start + val.length, 'DOB', 0.96, 'dob');
    }

    for (const m of normText.matchAll(ROUTING_ANCHORED_RE)) {
      const full = m[0];
      const val = m[1] ?? '';
      if (!isValidAbaRouting(val)) continue;
      const start = (m.index ?? 0) + full.lastIndexOf(val);
      pushMatch(out, counter, line, start, start + val.length, 'ACCOUNT_NUMBER', 0.96, 'routing');
    }

    // Positive-grammar labelled non-employer IDs (EIN/decimal/comma-grouped): allow wide same-row column gaps
    // ONLY when the value has no non-ID column caption directly above it (fixes Astra P0-02, P1-04 & Opus P0-3, P1-4)!
    for (const m of normText.matchAll(LABELLED_NON_EMPLOYER_ID_RE)) {
      const full = m[0];
      const lbl = (m[1] ?? '').trim();
      const val = m[2] ?? '';
      const mStart = m.index ?? 0;
      const start = mStart + full.lastIndexOf(val);
      const prefixBeforeVal = normText.slice(Math.max(0, mStart - 36), start);
      if (/^\d{2}-\d{7}$/.test(val)) continue;
      if (PAT_COUNT_OF_RE.test(prefixBeforeVal) || PAT_COUNT_OF_RE.test(lbl)) continue;
      if (/\bcode\s*$/i.test(lbl) && !PERSON_ROLE_WORD_RE.test(lbl) && !/\b(?:payroll|staff|personnel|badge|clock|pin|user|vendor)\b/i.test(lbl)) continue;
      if (/^(?:no\.?|nbr\.?|num(?:ber)?)$/i.test(lbl) && PAT_STRUCTURAL_NO_PREFIX_RE.test(normText.slice(Math.max(0, mStart - 16), mStart))) continue;
      if (/\b(?:omb|cat\.?|form|page|copy|box|line|part|schedule|cusip|isin)\s+(?:no\.?|number|id)\b/i.test(lbl)) continue;
      const toks = tokensForCharRange(line, start, start + val.length);
      if (toks.length === 0 || !tokensInSameSegment(toks)) continue;
      const labelToks = tokensForCharRange(line, mStart, start);
      const lastLabel = labelToks[labelToks.length - 1];
      const firstVal = toks[0]!;
      if (lastLabel !== undefined) {
        const kvGap = readingGapBetweenTokens(lastLabel, firstVal);
        const sameSegGap = Math.max(Math.max(lastLabel.fontSize, firstVal.fontSize, 8) * 1.8, 16);
        if (kvGap > sameSegGap) {
          if (kvGap > 300) continue;
          const aboveCap = columnCaptionAbove(lines, li, firstVal);
          if (aboveCap.length > 0 && !/\b(?:id|ein|tin|ssn|itin|no\.|number|account|acct\.?|control|badge|clock)\b/i.test(aboveCap)) continue;
        }
      }
      const isTin = /\b(?:ssn|tin|itin|taxpayer\s+id|social\s+security)\b/i.test(lbl);
      pushMatch(out, counter, line, start, start + val.length, isTin ? 'SSN' : 'ACCOUNT_NUMBER', 0.96, 'labelled_id');
    }

    // Grouped account numbers ("Account 1234 5678 9012 3456") + OCR splits ("SRB-101 0-2025")
    for (const m of normText.matchAll(ACCOUNT_ANCHORED_RE)) {
      const full = m[0];
      const rawCaptured = m[1] ?? '';
      const parts = rawCaptured.split(/\s+/).filter(Boolean);
      const firstPart = parts[0] ?? '';
      if (NON_ACCOUNT_WORDS.has(firstPart.toLowerCase())) continue;

      const keptParts: string[] = [firstPart];
      for (let pi = 1; pi < parts.length; pi += 1) {
        const part = parts[pi]!;
        const isDigitGroup = /^[0-9X]{2,8}$/i.test(part) && /\d|X/i.test(part);
        const isOcrSplitCont = page.ocrUsed && part.includes('-') && /[0-9]/.test(part);
        const isIbanGroup = /^[A-Z0-9]{2,4}$/.test(part) && /^[A-Z]{2}\d{2}/.test(firstPart);
        if (isDigitGroup || isOcrSplitCont || isIbanGroup) {
          keptParts.push(part);
        } else {
          break;
        }
      }

      const val = keptParts.join(' ');
      if (!isPlausibleAccountValue(val)) continue;
      const start = (m.index ?? 0) + full.indexOf(rawCaptured);
      const end = start + val.length;
      const toks = tokensForCharRange(line, start, end);
      if (!tokensInSameSegment(toks)) continue;
      pushMatch(out, counter, line, start, end, 'ACCOUNT_NUMBER', 0.93, 'account');
    }

    // Checksum-validated IBANs
    for (const m of normText.matchAll(IBAN_RE)) {
      const full = m[1] ?? m[0];
      if (!isValidIban(full)) continue;
      const idx = m.index ?? 0;
      const toks = tokensForCharRange(line, idx, idx + full.length);
      if (!tokensInSameSegment(toks)) continue;
      pushMatch(out, counter, line, idx, idx + full.length, 'ACCOUNT_NUMBER', 0.96, 'iban');
    }

    for (const m of normText.matchAll(STRUCTURED_ACCOUNT_CODE_RE)) {
      const full = m[1] ?? m[0];
      const prefix = full.slice(0, full.indexOf('-'));
      const upperCount = (prefix.match(/[A-Z]/g) ?? []).length;
      if (upperCount < 2) continue;
      if (NON_ACCOUNT_CODE_PREFIX_RE.test(full)) continue;
      if (!isPlausibleAccountValue(full)) continue;
      const idx = m.index ?? 0;
      pushMatch(out, counter, line, idx, idx + full.length, 'ACCOUNT_NUMBER', 0.91, 'structured_account');
    }

    for (const m of normText.matchAll(ALPHA_PREFIX_ACCOUNT_RE)) {
      const full = m[1] ?? m[0];
      if (/^[A-Z]{2}\d{10}$/.test(full)) continue; // Avoid 12-char ISIN prefix shape; ISIN checked separately
      if (NON_ACCOUNT_CODE_PREFIX_RE.test(full)) continue;
      const idx = m.index ?? 0;
      pushMatch(out, counter, line, idx, idx + full.length, 'ACCOUNT_NUMBER', 0.92, 'alpha_account_shape');
    }

    for (const m of normText.matchAll(SSN_FRAGMENT_RE)) {
      const full = m[1] ?? m[0];
      const idx = m.index ?? 0;
      pushMatch(out, counter, line, idx, idx + full.length, 'SSN', 0.92, 'ssn_fragment');
    }

    for (const m of normText.matchAll(IP_PIN_ANCHORED_RE)) {
      const full = m[0];
      const val = m[1] ?? '';
      const start = (m.index ?? 0) + full.lastIndexOf(val);
      pushMatch(out, counter, line, start, start + val.length, 'ACCOUNT_NUMBER', 0.95, 'ip_pin');
    }
    // Anchored 5-6 digit PIN below "Protection PIN, enter it here" or "Personal identification / number (PIN)" (single or comb-split)
    {
      const pinToks: PageToken[] = [];
      const flushPin = (): void => {
        const digits = pinToks.map((t) => t.str.trim()).join('');
        if ((digits.length === 5 || digits.length === 6) && /^\d+$/.test(digits)) {
          const first = pinToks[0]!;
          const nearby = page.tokens
            .filter((o) => !pinToks.includes(o) && ((o.y <= first.y + 4 && first.y - (o.y + o.h) <= 44 && Math.abs(o.x - first.x) <= 180) || (Math.abs(o.y - first.y) <= Math.max(first.h, 14) && o.x < first.x && first.x - (o.x + o.w) <= 180)))
            .map((o) => o.str)
            .join(' ');
          if (/\b(?:protection\s+pin|personal\s+identification\s+number|\(pin\)|ip\s+pin)\b/i.test(nearby)) {
            const sIdx = line.tokens.indexOf(first);
            const eIdx = line.tokens.indexOf(pinToks[pinToks.length - 1]!);
            if (sIdx >= 0 && eIdx >= sIdx) {
              pushMatch(out, counter, line, line.tokenCharRanges[sIdx]!.start, line.tokenCharRanges[eIdx]!.end, 'ACCOUNT_NUMBER', 0.95, 'ip_pin');
            }
          }
        }
        pinToks.length = 0;
      };
      for (const tok of line.tokens) {
        const tr = tok.str.trim();
        const prev = pinToks[pinToks.length - 1];
        if (/^\d{1,6}$/.test(tr) && (prev === undefined || readingGapBetweenTokens(prev, tok) <= Math.max(prev.fontSize * 2.5, 24))) {
          pinToks.push(tok);
        } else {
          flushPin();
          if (/^\d{1,6}$/.test(tr)) pinToks.push(tok);
        }
      }
      flushPin();
    }
    for (const m of rawText.matchAll(PTIN_RE)) {
      const full = m[0];
      const idx = m.index ?? 0;
      pushMatch(out, counter, line, idx, idx + full.length, 'ACCOUNT_NUMBER', 0.9, 'ptin');
    }
  }

  return out;
}
