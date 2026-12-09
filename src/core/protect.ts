import {
  CONFIRMED_NER_FINANCIAL_INSTITUTION_PHRASES,
  GOV_AND_TAX_AGENCY_PHRASES,
  SAFE_SINGLE_TOKEN_FINANCIAL_BRANDS,
  hasLegalEntitySuffix,
} from './financialBrands.ts';
import { bboxFromToken, bboxIntersects, bboxUnion, detectTabularLineIndices, groupTokensIntoLines } from './geometry.ts';
import type { BBox, PageData, PageToken, ProtectedKind, ProtectedSpan, RedactionSpan } from './types.ts';

const US_STATE_CODES = new Set<string>([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA',
  'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
  'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
  'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC',
  'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY',
  'DC', 'PR', 'VI', 'GU', 'AS', 'MP',
]);

const US_STATE_NAMES = new Set<string>([
  'alabama', 'alaska', 'arizona', 'arkansas', 'california', 'colorado', 'connecticut',
  'delaware', 'florida', 'georgia', 'hawaii', 'idaho', 'illinois', 'indiana', 'iowa',
  'kansas', 'kentucky', 'louisiana', 'maine', 'maryland', 'massachusetts', 'michigan',
  'minnesota', 'mississippi', 'missouri', 'montana', 'nebraska', 'nevada', 'new hampshire',
  'new jersey', 'new mexico', 'new york', 'north carolina', 'north dakota', 'ohio',
  'oklahoma', 'oregon', 'pennsylvania', 'rhode island', 'south carolina', 'south dakota',
  'tennessee', 'texas', 'utah', 'vermont', 'virginia', 'washington', 'west virginia',
  'wisconsin', 'wyoming', 'district of columbia', 'puerto rico',
]);

const COUNTRY_NAMES = new Set<string>([
  'usa', 'u.s.a.', 'united states', 'united states of america', 'canada', 'united kingdom',
  'england', 'ireland', 'germany', 'france', 'switzerland', 'singapore', 'japan', 'india',
  'australia', 'china', 'hong kong', 'taiwan', 'south korea', 'netherlands', 'sweden',
  'norway', 'denmark', 'finland', 'spain', 'italy', 'israel', 'mexico', 'brazil', 'cayman islands',
  'bermuda', 'luxembourg', 'new zealand',
]);

/**
 * Normalizes phrases for financial-brand matching:
 *  - NFKD-folds diacritics ("Lazard Frères" -> "lazard freres")
 *  - Preserves apostrophes ("Sandler O'Neill"), dots, "&", "*", "+", "/", "-"
 */
export function normalizePhrase(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^a-z0-9'*+.\s&/-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTrailingDotsForMatch(norm: string): string {
  return norm.replace(/\.(?=\s|$)/g, '').replace(/\s+/g, ' ').trim();
}

/** Combined empirically verified financial institution phrases (multi-word + unmistakable non-human single-word trademarks). */
export const FINANCIAL_INSTITUTION_PHRASES: readonly string[] = [
  ...new Set([
    ...CONFIRMED_NER_FINANCIAL_INSTITUTION_PHRASES,
    ...SAFE_SINGLE_TOKEN_FINANCIAL_BRANDS,
    ...GOV_AND_TAX_AGENCY_PHRASES,
  ]),
];

const NORMALIZED_BRAND_PHRASES: readonly string[] = [
  ...new Set(
    FINANCIAL_INSTITUTION_PHRASES.flatMap((p) => {
      const n = normalizePhrase(p);
      const nodot = stripTrailingDotsForMatch(n);
      return nodot !== n ? [n, nodot] : [n];
    }),
  ),
];

const NORMALIZED_BRAND_SET = new Set<string>(NORMALIZED_BRAND_PHRASES);

const TAX_BOILERPLATE_WORDS = new Set<string>([
  'form', 'schedule', 'box', 'line', 'part', 'section', 'copy', 'page', 'total', 'subtotal',
  'summary', 'statement', 'proceeds', 'basis', 'reported', 'noncovered', 'covered', 'uncovered',
  'short-term', 'long-term', 'transactions', 'transaction', 'securities', 'security', 'broker',
  'barter', 'exchange', 'dividends', 'distributions', 'interest', 'income', 'wages', 'tips',
  'compensation', 'withheld', 'withholding', 'federal', 'state', 'local', 'medicare', 'social',
  'security', 'tax', 'taxable', 'exempt', 'ordinary', 'qualified', 'capital', 'gain', 'gains',
  'loss', 'losses', 'wash', 'sale', 'disallowed', 'accrued', 'market', 'discount', 'acquisition',
  'acquired', 'disposed', 'sold', 'date', 'quantity', 'shares', 'cusip', 'symbol', 'ticker',
  'description', 'property', 'recipient', 'payer', 'employer', 'employee', 'taxpayer', 'spouse',
  'dependent', 'partner', 'shareholder', 'borrower', 'lender', 'student', 'participant', 'filer',
  'issuer', 'account', 'number', 'control', 'identification', 'tin', 'ssn', 'ein', 'itin',
  'omb', 'irs', 'department', 'treasury', 'internal', 'revenue', 'service', 'instructions',
  'which', 'for', 'the', 'and', 'from', 'with', 'not', 'see', 'back', 'attach', 'return',
  'continued', 'consolidated', 'composite', 'supplemental', 'information', 'official',
  'adjusted', 'adjustment', 'code', 'codes', 'checkbox', 'checked', 'applicable', 'amount',
  'foreign', 'country', 'possession', 'paid', 'received', 'gross', 'net', 'cost', 'other',
  'nondividend', 'liquidation', 'cash', 'noncash', 'precious', 'collectibles',
  'digital', 'asset', 'assets', 'realized', 'unrealized', 'vest', 'vesting', 'grant', 'exercise',
  'rsu', 'espp', 'iso', 'nso', 'disqualifying', 'disposition', 'fmv', 'spread',
]);

const W2_BOX12_CODES = new Set<string>([
  'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'J', 'K', 'L', 'M', 'N', 'P', 'Q', 'R', 'S', 'T',
  'V', 'W', 'Y', 'Z', 'AA', 'BB', 'DD', 'EE', 'FF', 'GG', 'HH', 'II',
]);

const W2_BOX14_CODES = new Set<string>([
  'RSU', 'ESPP', 'ISO', 'NSO', 'CASDI', 'CA-SDI', 'VPDI', 'NYPFL', 'PFL', 'FLI', 'SDI', 'SUI',
  '401K', '401(K)', 'HSA', 'FSA', 'ROTH', 'GTL', 'LTD', 'STD', 'SUI/SDI', 'CA-VPDI', 'NY-PFL',
  'NY-SDI', 'NJ-SDI', 'NJ-FLI', 'WA-PFML', 'MA-PFML', 'OR-STT',
]);

const FORM_8949_CODES = new Set<string>([
  'B', 'T', 'O', 'W', 'Q', 'N', 'C', 'D', 'E', 'H', 'L', 'M', 'X', 'Y', 'Z', 'S',
]);

const KNOWN_TICKERS = new Set<string>([
  'AAPL', 'MSFT', 'NVDA', 'GOOG', 'GOOGL', 'AMZN', 'META', 'TSLA', 'BRK.B', 'BRK.A', 'JPM',
  'VTI', 'VOO', 'SPY', 'QQQ', 'IVV', 'VXUS', 'BND', 'SCHB', 'SCHD', 'SCHX', 'SWTSX', 'VTSAX',
  'VFIAX', 'FXAIX', 'FSKAX', 'SPAXX', 'VMFXX', 'SGOV', 'SHV', 'BIL', 'TLT', 'GLD', 'SLV',
  'BTC', 'ETH', 'SOL', 'USDC', 'USDT', 'AVGO', 'ORCL', 'NFLX', 'AMD', 'INTC', 'CRM', 'ADBE',
  'UBER', 'ABNB', 'PLTR', 'SNOW', 'COIN', 'SQ', 'SHOP', 'PYPL', 'COST', 'WMT', 'DIS', 'NKE',
]);

const DOLLAR_RE = /^\(?[-+]?\$?\d{1,3}(?:,\d{3})+(?:\.\d{2,4})?\)?$|^\(?[-+]?\$\d+(?:\.\d{1,4})?\)?$|^\(?[-+]?\d+\.\d{2}\)?$/;
const DECIMAL_QTY_RE = /^[-+]?\d{1,3}(?:,\d{3})*\.\d{1,8}$|^\d+\.\d{3,8}$/;
const PERCENT_RE = /^[-+]?\d+(?:\.\d+)?%$/;
const DATE_NUMERIC_RE = /^(?:0?[1-9]|1[0-2])[/-](?:0?[1-9]|[12]\d|3[01])[/-](?:\d{2}|\d{4})$|^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const TAX_YEAR_RE = /^(?:199\d|20[0-3]\d)$/;
const IRS_FORM_RE = /^(?:W-?2[CG]?|W-?4|W-?9|1099-[A-Z]{1,4}|1098(?:-[A-Z])?|1040(?:-[A-Z]+)?|1042-S|8949|8938|8889|8606|8995|8960|5498(?:-SA)?|3921|3922|K-1|1065|1120-?S|1041|540|IT-201|IL-1040)$/i;
const ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}\d$/;
const CUSIP_SHAPE_RE = /^(?=.*\d)[0-9A-Z]{8}[0-9]$/;
const BOX_LABEL_RE = /^(?:Box|Line|Part|Form|Schedule|Copy)$/i;
const BARE_ZIP_RE = /^\d{5}(?:-\d{4})?$/;

/** Standard Mod-10 CUSIP check-digit verifier (ANSI X9.6). */
export function isValidCusip(raw: string): boolean {
  const s = raw.trim().toUpperCase();
  if (!CUSIP_SHAPE_RE.test(s)) return false;
  const digitCount = (s.match(/\d/g) ?? []).length;
  if (digitCount < 4) return false;
  let sum = 0;
  for (let i = 0; i < 8; i += 1) {
    const ch = s.charCodeAt(i);
    let val: number;
    if (ch >= 48 && ch <= 57) {
      val = ch - 48;
    } else if (ch >= 65 && ch <= 90) {
      val = ch - 65 + 10;
    } else {
      return false;
    }
    if (i % 2 === 1) val *= 2;
    sum += Math.floor(val / 10) + (val % 10);
  }
  const checkDigit = (10 - (sum % 10)) % 10;
  return s.charCodeAt(8) - 48 === checkDigit;
}

/**
 * Whole-phrase match against known financial institutions (NFKD-folded, apostrophe-preserving).
 * Never matches a single human surname like "Morgan" or "Charles" against multi-word brands.
 */
export function isFinancialInstitutionText(text: string): boolean {
  const norm = normalizePhrase(text);
  if (norm.length < 3) return false;
  const nodot = stripTrailingDotsForMatch(norm);
  if (NORMALIZED_BRAND_SET.has(norm) || NORMALIZED_BRAND_SET.has(nodot)) return true;

  const padded = ` ${norm} `;
  const paddedNoDot = ` ${nodot} `;
  for (const phrase of NORMALIZED_BRAND_PHRASES) {
    if (padded.includes(` ${phrase} `) || paddedNoDot.includes(` ${phrase} `)) {
      return true;
    }
  }
  return false;
}

export function isTaxFormBoilerplate(text: string): boolean {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0);
  if (words.length === 0) return true;
  let hits = 0;
  for (const w of words) {
    if (TAX_BOILERPLATE_WORDS.has(w)) hits += 1;
  }
  return hits / words.length >= 0.5;
}

function stripEdgePunctuation(s: string): string {
  return s.replace(/^[,;:()[\]]+|[,;:()[\]]+$/g, '');
}

function addProtectedSpan(
  out: ProtectedSpan[],
  page: number,
  kind: ProtectedKind,
  tokens: readonly PageToken[],
  label: string,
): void {
  if (tokens.length === 0) return;
  out.push({
    page,
    kind,
    bbox: bboxUnion(tokens.map(bboxFromToken)),
    tokenIndices: tokens.map((t) => t.tokenIndex),
    label,
  });
}

function detectPhraseProtectedSpans(
  pageIndex: number,
  lineTokens: readonly PageToken[],
  out: ProtectedSpan[],
): void {
  const normed = lineTokens.map((t) => normalizePhrase(stripEdgePunctuation(t.str)));
  const normedNoDot = normed.map((s) => stripTrailingDotsForMatch(s));

  for (let start = 0; start < lineTokens.length; start += 1) {
    // Window up to 6 tokens (covers "merrill lynch pierce fenner & smith").
    for (let len = Math.min(6, lineTokens.length - start); len >= 1; len -= 1) {
      const slice = normed.slice(start, start + len).join(' ');
      const sliceNoDot = normedNoDot.slice(start, start + len).join(' ');
      if (NORMALIZED_BRAND_SET.has(slice) || NORMALIZED_BRAND_SET.has(sliceNoDot)) {
        const toks = lineTokens.slice(start, start + len);
        addProtectedSpan(out, pageIndex, 'FINANCIAL_INSTITUTION', toks, toks.map((t) => t.str).join(' '));
        break;
      }
      if (len >= 2 && US_STATE_NAMES.has(slice)) {
        const toks = lineTokens.slice(start, start + len);
        addProtectedSpan(out, pageIndex, 'US_STATE', toks, toks.map((t) => t.str).join(' '));
        break;
      }
      if (len >= 2 && COUNTRY_NAMES.has(slice)) {
        const toks = lineTokens.slice(start, start + len);
        addProtectedSpan(out, pageIndex, 'COUNTRY', toks, toks.map((t) => t.str).join(' '));
        break;
      }
    }
  }
}

const BOX12_HINT_RE = /^(?:12[a-d]|code|codes)$/i;

function hasNearbyBox12Hint(
  tok: PageToken,
  prevTok: PageToken | undefined,
  lineTokens: readonly PageToken[],
): boolean {
  // Never treat a street directional (e.g. "S" in "1234 S MAPLE ST") as a W-2 Box 12 code.
  if (prevTok !== undefined && /^\d{1,6}$/.test(prevTok.str.trim()) && /^[NSEW]$/i.test(tok.str.trim())) {
    return false;
  }
  for (let i = 0; i < lineTokens.length; i += 1) {
    const other = lineTokens[i];
    if (other === undefined || other.tokenIndex === tok.tokenIndex) continue;
    const cleanOther = stripEdgePunctuation(other.str);
    const isDirectHint = BOX12_HINT_RE.test(cleanOther);
    const nextOther = lineTokens[i + 1];
    const isBox12Pair =
      /^box$/i.test(cleanOther) &&
      nextOther !== undefined &&
      /^12[a-d]?$/i.test(stripEdgePunctuation(nextOther.str));
    if (!isDirectHint && !isBox12Pair) continue;
    const horizDist =
      other.x + other.w <= tok.x
        ? tok.x - (other.x + other.w)
        : tok.x + tok.w <= other.x
          ? other.x - (tok.x + tok.w)
          : 0;
    if (horizDist <= 110) return true;
  }
  return false;
}

function classifySingleTokenProtection(
  tok: PageToken,
  prevTok: PageToken | undefined,
  nextTok: PageToken | undefined,
  lineLower: string,
  isTabularLine: boolean,
  lineTokens: readonly PageToken[],
): ProtectedKind | null {
  const raw = tok.str;
  const clean = stripEdgePunctuation(raw);
  const upper = clean.toUpperCase();
  const lower = clean.toLowerCase();

  if (DOLLAR_RE.test(raw)) return 'DOLLAR';
  if (PERCENT_RE.test(raw)) return 'PERCENTAGE';
  if (DATE_NUMERIC_RE.test(clean) || upper === 'VARIOUS') return 'TRADE_DATE';
  if (TAX_YEAR_RE.test(clean)) {
    const looksLikeStreetNum =
      nextTok !== undefined &&
      /^[A-Za-z][A-Za-z.'-]{1,20}$/.test(stripEdgePunctuation(nextTok.str)) &&
      /\b(?:st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|way|ct|court|pl|place|cir|circle|pkwy|parkway|ter|terrace|trl|trail|hwy|highway|apt|suite|ste|unit)\b/i.test(lineLower);
    if (!looksLikeStreetNum) return 'TAX_YEAR';
  }
  if (DECIMAL_QTY_RE.test(clean)) return 'SHARE_COUNT';
  if (IRS_FORM_RE.test(clean)) return 'IRS_FORM_LABEL';
  if (BOX_LABEL_RE.test(clean) && nextTok !== undefined && /^[0-9A-Za-z]{1,4}[a-z]?$/.test(stripEdgePunctuation(nextTok.str))) {
    return 'IRS_FORM_LABEL';
  }
  if (ISIN_RE.test(upper)) return 'ISIN';
  if (tok.widgetCategory !== 'SSN' && tok.widgetCategory !== 'COMB9' && CUSIP_SHAPE_RE.test(upper) && (isValidCusip(upper) || lineLower.includes('cusip') || isTabularLine)) {
    return 'CUSIP';
  }
  if (W2_BOX14_CODES.has(upper)) return 'W2_CODE';
  if (W2_BOX12_CODES.has(upper) && hasNearbyBox12Hint(tok, prevTok, lineTokens)) {
    return 'W2_CODE';
  }
  if (FORM_8949_CODES.has(upper) && (lineLower.includes('8949') || lineLower.includes('wash') || lineLower.includes('code') || isTabularLine)) {
    return 'FORM_8949_CODE';
  }
  if (KNOWN_TICKERS.has(upper)) return 'TICKER';
  if (US_STATE_CODES.has(clean)) {
    const nextClean = nextTok !== undefined ? stripEdgePunctuation(nextTok.str) : '';
    const nextIsZip = /^\d{5}(?:-\d{4})?$/.test(nextClean);
    const prevEndsComma = prevTok !== undefined && prevTok.str.trim().endsWith(',');
    const lineHasStateHint =
      /\b(?:state|box\s*1[567]|box\s*1[123]|st\s*:|jurisdiction|withhold|employer|payer|resident|residency|nonresident|part[- ]year|mover|moved|wages|tax|income|id\s*:)\b/i.test(lineLower);
    const isStandaloneCell = prevTok === undefined && nextTok === undefined;
    if (nextIsZip || prevEndsComma || lineHasStateHint || isTabularLine || isStandaloneCell) {
      return 'US_STATE';
    }
  }
  if (US_STATE_NAMES.has(lower)) return 'US_STATE';
  if (COUNTRY_NAMES.has(lower)) return 'COUNTRY';
  if (isTabularLine && /^\d{1,6}$/.test(clean) && prevTok !== undefined && !/^(?:apt|unit|ste|suite|box|#)$/i.test(prevTok.str)) {
    return 'SHARE_COUNT';
  }
  return null;
}

/** Identifies every protected bounding box on a page BEFORE redaction decisions are finalized. */
export function detectProtectedSpans(page: PageData): ProtectedSpan[] {
  const spans: ProtectedSpan[] = [];
  const lines = groupTokensIntoLines(page.tokens);
  const tabularLines = detectTabularLineIndices(lines);

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    if (line === undefined) continue;
    const isTabular = tabularLines.has(lineIdx);
    const lineLower = line.text.toLowerCase();

    detectPhraseProtectedSpans(page.pageIndex, line.tokens, spans);

    for (let i = 0; i < line.tokens.length; i += 1) {
      const tok = line.tokens[i];
      if (tok === undefined) continue;
      const prevTok = i > 0 ? line.tokens[i - 1] : undefined;
      const nextTok = i + 1 < line.tokens.length ? line.tokens[i + 1] : undefined;
      const kind = classifySingleTokenProtection(tok, prevTok, nextTok, lineLower, isTabular, line.tokens);
      if (kind !== null) {
        addProtectedSpan(spans, page.pageIndex, kind, [tok], tok.str);
      }
    }
  }
  return spans;
}

const RECIPIENT_NAME_ANCHOR_LABELS = new Set<string>([
  'recipient_name',
  'inline_recipient',
  'inline_employee',
  'inline_taxpayer',
  'inline_payee',
  'inline_borrower',
  'inline_student',
  'inline_participant',
  'inline_beneficiary',
  'inline_holder',
  'inline_owner',
  'inline_partner',
  'inline_shareholder',
  'inline_account',
]);

function isAllowedProtectedOverride(candidate: RedactionSpan, prot: ProtectedSpan): boolean {
  if (candidate.category === 'DOB' && (candidate.source === 'spatial' || candidate.anchorLabel !== undefined) && (prot.kind === 'TRADE_DATE' || prot.kind === 'TAX_YEAR')) {
    return true;
  }
  if (candidate.category === 'ACCOUNT_NUMBER' && (candidate.source === 'spatial' || candidate.anchorLabel !== undefined) && (prot.kind === 'SHARE_COUNT' || prot.kind === 'CUSIP')) {
    return true;
  }
  // Explicit recipient/employee name anchor takes precedence over FINANCIAL_INSTITUTION_PHRASES
  // when a real taxpayer literally shares a brand name (e.g. RECIPIENT'S name: "William Blair").
  if (
    candidate.category === 'NAME' &&
    candidate.source === 'spatial' &&
    candidate.anchorLabel !== undefined &&
    RECIPIENT_NAME_ANCHOR_LABELS.has(candidate.anchorLabel) &&
    prot.kind === 'FINANCIAL_INSTITUTION' &&
    !hasLegalEntitySuffix(candidate.value ?? '', true)
  ) {
    return true;
  }
  if (
    (candidate.category === 'SSN' || candidate.category === 'ITIN') &&
    prot.kind === 'CUSIP' &&
    (candidate.source === 'spatial' ||
      candidate.anchorLabel === 'acroform_ssn_widget' ||
      candidate.anchorLabel === 'anchored_ssn')
  ) {
    return true;
  }
  if (candidate.source === 'manual') {
    return true;
  }
  return false;
}

function isProtectedFromCandidate(candidate: RedactionSpan, prot: ProtectedSpan): boolean {
  if (candidate.page !== prot.page) return false;
  return !isAllowedProtectedOverride(candidate, prot);
}

/**
 * Hard Zero-Corruption Filter:
 *  - Rejects or trims any candidate redaction span that overlaps a protected bounding box.
 *  - When splitting a STREET_ADDRESS around a protected US state code, skips trailing standalone ZIP codes
 *    so shared employer/employee city ZIPs are never over-redacted or falsely audited.
 */
export function enforceZeroCorruption(
  candidates: readonly RedactionSpan[],
  protectedSpans: readonly ProtectedSpan[],
  pageTokensByPage: ReadonlyMap<number, readonly PageToken[]>,
): { readonly accepted: RedactionSpan[]; readonly rejectedCount: number } {
  const protectedByPage = new Map<number, ProtectedSpan[]>();
  for (const p of protectedSpans) {
    const arr = protectedByPage.get(p.page) ?? [];
    arr.push(p);
    protectedByPage.set(p.page, arr);
  }

  const accepted: RedactionSpan[] = [];
  let rejectedCount = 0;

  for (const cand of candidates) {
    const pageProt = protectedByPage.get(cand.page) ?? [];
    const activeProt = pageProt.filter((p) => isProtectedFromCandidate(cand, p));
    const blockedTokenSet = new Set<number>();
    for (const p of activeProt) {
      for (const idx of p.tokenIndices) blockedTokenSet.add(idx);
    }

    const overlapsProtectedToken = cand.tokenIndices.some((idx) => blockedTokenSet.has(idx));
    const overlapsProtectedBox = activeProt.some((p) => bboxIntersects(cand.bbox, p.bbox, 0));

    if (!overlapsProtectedToken && !overlapsProtectedBox) {
      accepted.push(cand);
      continue;
    }

    if (cand.tokenIndices.length > 1) {
      const pageTokens = pageTokensByPage.get(cand.page) ?? [];
      const tokenByIdx = new Map<number, PageToken>();
      for (const t of pageTokens) tokenByIdx.set(t.tokenIndex, t);

      const keptTokens: PageToken[] = [];
      for (const idx of cand.tokenIndices) {
        if (blockedTokenSet.has(idx)) continue;
        const tok = tokenByIdx.get(idx);
        if (tok === undefined) continue;
        const tokBox = bboxFromToken(tok);
        if (activeProt.some((p) => bboxIntersects(tokBox, p.bbox, 0))) continue;
        keptTokens.push(tok);
      }

      if (keptTokens.length > 0) {
        const trimmedBBox: BBox = bboxUnion(keptTokens.map(bboxFromToken));
        const trimmedValue = keptTokens.map((t) => t.str).join(' ');
        if (!activeProt.some((p) => bboxIntersects(trimmedBBox, p.bbox, 0))) {
          if (cand.category === 'STREET_ADDRESS' && BARE_ZIP_RE.test(trimmedValue.trim())) {
            rejectedCount += 1;
            continue;
          }
          accepted.push({
            ...cand,
            bbox: trimmedBBox,
            tokenIndices: keptTokens.map((t) => t.tokenIndex),
            value: trimmedValue,
          });
          continue;
        }
        let run: PageToken[] = [];
        let subIdx = 0;
        const flushRun = (): void => {
          if (run.length === 0) return;
          const runVal = run.map((t) => t.str).join(' ').trim();
          if (cand.category === 'STREET_ADDRESS' && BARE_ZIP_RE.test(runVal)) {
            run = [];
            return;
          }
          const runBox = bboxUnion(run.map(bboxFromToken));
          if (!activeProt.some((p) => bboxIntersects(runBox, p.bbox, 0))) {
            accepted.push({
              ...cand,
              id: `${cand.id}_s${subIdx}`,
              bbox: runBox,
              tokenIndices: run.map((t) => t.tokenIndex),
              value: runVal,
            });
            subIdx += 1;
          }
          run = [];
        };
        for (const tok of keptTokens) {
          const tentative = [...run, tok];
          const box = bboxUnion(tentative.map(bboxFromToken));
          if (activeProt.some((p) => bboxIntersects(box, p.bbox, 0))) {
            flushRun();
            run = [tok];
          } else {
            run = tentative;
          }
        }
        flushRun();
        if (subIdx > 0) continue;
      }
    }

    rejectedCount += 1;
  }

  return { accepted, rejectedCount };
}

export { hasLegalEntitySuffix };
