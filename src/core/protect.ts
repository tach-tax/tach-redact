import { selection, wholeToken } from './textGeometry.ts';
import {
  CONFIRMED_NER_FINANCIAL_INSTITUTION_PHRASES,
  GOV_AND_TAX_AGENCY_PHRASES,
  SAFE_SINGLE_TOKEN_FINANCIAL_BRANDS,
  hasLegalEntitySuffix,
  isAmbiguousBrandPhrase,
} from './financialBrands.ts';
import { bboxIntersects, bboxOverlapArea, detectTabularLineIndices, groupTokensIntoLines } from './geometry.ts';
import type { PageData, PageToken, ProtectedKind, ProtectedSpan, ProtectionTier, RedactionSpan } from './types.ts';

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

const W2_BOX14_UNAMBIGUOUS_CODES = new Set<string>([
  'RSU', 'ESPP', 'ISO', 'NSO', 'CASDI', 'CA-SDI', 'VPDI', 'NYPFL', 'PFL', 'FLI', 'SDI', 'SUI',
  '401K', '401(K)', 'HSA', 'FSA', 'GTL', 'LTD', 'STD', 'SUI/SDI', 'CA-VPDI', 'NY-PFL',
  'NY-SDI', 'NJ-SDI', 'NJ-FLI', 'WA-PFML', 'MA-PFML', 'OR-STT',
]);

const W2_BOX14_CONTEXTUAL_CODES = new Set<string>(['ROTH']);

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

const DOLLAR_RE = /^\(?[-−+]?(?:US)?\$?\d{1,3}(?:,\d{3})+(?:\.\d{2,4})?\)?$|^\(?[-−+]?(?:US)?\$\d+(?:\.\d{1,4})?\)?$|^\(?[-−+]?\d+\.\d{2}\)?$/i;
const DECIMAL_QTY_RE = /^[-+]?\d{1,3}(?:,\d{3})*\.\d{1,8}$|^\d+\.\d{3,8}$/;
const PERCENT_RE = /^[-+]?\d+(?:\.\d+)?%$/;
const DATE_NUMERIC_RE = /^(?:0?[1-9]|1[0-2])[/-](?:0?[1-9]|[12]\d|3[01])[/-](?:\d{2}|\d{4})$|^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const TAX_YEAR_RE = /^(?:199\d|20[0-3]\d)$/;
const IRS_FORM_RE = /^(?:W-?2[CG]?|W-?4|W-?9|1099-[A-Z]{1,4}|1098(?:-[A-Z])?|1040(?:-[A-Z]+)?|1042-S|8949|8938|8889|8606|8995|8960|5498(?:-SA)?|3921|3922|K-1|1065|1120-?S|1041|540|IT-201|IL-1040)$/i;
const NUMERIC_IRS_FORM_RE = /^(?:1040|1098|8949|8938|8889|8606|8995|8960|5498|3921|3922|1065|1120|1041|540)$/;
const ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}\d$/;
const CUSIP_SHAPE_RE = /^(?=.*\d)[0-9A-Z]{8}[0-9]$/;
const BOX_LABEL_RE = /^(?:Box|Line|Part|Form|Schedule|Copy)$/i;
const BARE_ZIP_RE = /^\d{5}(?:-\d{4})?$/;
const STREET_SUFFIX_WORD_RE =
  /^(?:st|street|streets|ave|avenue|avenues|rd|road|roads|blvd|boulevard|dr|drive|drives|ln|lane|lanes|way|ways|ct|court|courts|pl|place|places|plz|plaza|cir|circle|circles|pkwy|parkway|ter|terrace|trl|trail|trails|hwy|highway|broadway|turnpike|pike|sq|square|squares|loop|aly|alley|pass|row|run|xing|crossing|prairie|rapid|rapids|branch|ranch|valley|valleys|summit|ridge|ridges|bridge|bridges|fort|forge|forges|forest|island|islands|mission|cliff|cliffs|inlet|glen|glens|brook|brooks|creek|creeks|meadow|meadows|heights|hill|hills|park|parks|point|points|spring|springs|station|view|views|village|vista|walk|well|wells|woods|estate|estates|field|fields|flat|flats|garden|gardens|grove|groves|harbor|haven|hollow|junction|knoll|knolls|lake|lakes|landing|lodge|manor|mill|mills|mount|orchard|oval|overpass|path|pine|pines|plain|plains|port|rest|river|shoal|shore|shores|skyway|spur|stream|trace|track|tunnel|union|viaduct)$/i;
const STREET_DIRECTIONAL_RE = /^(?:N|S|E|W|NE|NW|SE|SW)$/i;
const STREET_ORDINAL_RE = /^\d{1,3}(?:st|nd|rd|th)$/i;
const PO_OR_UNIT_PREFIX_RE = /^(?:box|apt\.?|apartment|unit|ste\.?|suite|fl\.?|floor|bldg\.?|building|rm\.?|room|lot|#)$/i;

/** ISO 6166 Mod-10 Luhn verifier for 12-character ISINs. */
export function isValidIsin(raw: string): boolean {
  const s = raw.trim().toUpperCase();
  if (!ISIN_RE.test(s)) return false;
  let digits = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s.charCodeAt(i);
    digits += ch >= 65 && ch <= 90 ? String(ch - 55) : s[i]!;
  }
  let sum = 0;
  for (let i = digits.length - 1, alt = false; i >= 0; i -= 1, alt = !alt) {
    const v = (digits.charCodeAt(i) - 48) * (alt ? 2 : 1);
    sum += v > 9 ? v - 9 : v;
  }
  return sum % 10 === 0;
}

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

/**
 * Returns the matched normalized financial-institution phrase (if any) so callers can check
 * `isAmbiguousBrandPhrase(phrase)` and require corroboration for person/street-shaped brands.
 */
export function findMatchedFinancialBrandPhrase(text: string): string | null {
  const norm = normalizePhrase(text);
  if (norm.length < 3) return null;
  const nodot = stripTrailingDotsForMatch(norm);
  if (NORMALIZED_BRAND_SET.has(norm)) return norm;
  if (NORMALIZED_BRAND_SET.has(nodot)) return nodot;

  const padded = ` ${norm} `;
  const paddedNoDot = ` ${nodot} `;
  for (const phrase of NORMALIZED_BRAND_PHRASES) {
    if (padded.includes(` ${phrase} `) || paddedNoDot.includes(` ${phrase} `)) {
      return phrase;
    }
  }
  return null;
}

/**
 * Require strictly MORE than half the words (`> 0.5`) to be boilerplate so 2-word
 * taxpayer names containing one boilerplate word (`GRANT HILL`, `LARRY PAGE`, `BILL GROSS`,
 * `JOHNNY CASH`) are never suppressed.
 */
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
  return hits / words.length > 0.5;
}

function stripEdgePunctuation(s: string): string {
  return s.replace(/^[,;:()[\]]+|[,;:()[\]]+$/g, '');
}

function addProtectedSpan(
  out: ProtectedSpan[],
  page: number,
  kind: ProtectedKind,
  tier: ProtectionTier,
  tokens: readonly PageToken[],
  label: string,
): void {
  if (tokens.length === 0) return;
  const { bbox, tokenIndices, textRange } = selection({ tokens }, tokens.map(wholeToken));
  out.push({ page, kind, tier, bbox, tokenIndices, textRange, label });
}

function getLocalSegmentAround(lineTokens: readonly PageToken[], idx: number): {
  readonly segTokens: readonly PageToken[];
  readonly localIdx: number;
} {
  let start = idx;
  while (start > 0) {
    const cur = lineTokens[start]!;
    const prev = lineTokens[start - 1]!;
    if (cur.x - (prev.x + prev.w) > Math.max(prev.fontSize * 1.8, 16)) break;
    start -= 1;
  }
  let end = idx + 1;
  while (end < lineTokens.length) {
    const prev = lineTokens[end - 1]!;
    const next = lineTokens[end]!;
    if (next.x - (prev.x + prev.w) > Math.max(prev.fontSize * 1.8, 16)) break;
    end += 1;
  }
  return { segTokens: lineTokens.slice(start, end), localIdx: idx - start };
}

function isHouseNumberInStreetSegment(segTokens: readonly PageToken[], localIdx: number): boolean {
  const prevTok = localIdx > 0 ? segTokens[localIdx - 1] : undefined;
  const prevClean = prevTok !== undefined ? stripEdgePunctuation(prevTok.str) : '';
  // e.g. "PO BOX 2019", "APT 2024", "UNIT 1040", "# 2020"
  if (PO_OR_UNIT_PREFIX_RE.test(prevClean)) return true;

  // Must be at start of street segment (not after "Form", "Tax", "Year", "W-2", etc.)
  if (localIdx > 0 && /^(?:form|tax|year|schedule|box|line|w-?2|1099|copy|for|in|as|of)$/i.test(prevClean)) {
    return false;
  }

  const after = segTokens.slice(localIdx + 1).map((t) => stripEdgePunctuation(t.str));
  if (after.length === 0) return false;
  const first = after[0] ?? '';
  const second = after[1] ?? '';

  // Direct street suffix or Broadway ("2020 BROADWAY", "1040 OAK ST", "2024 S MAPLE ST", "2015 5TH AVE")
  const hasSuffix = after.some((w) => STREET_SUFFIX_WORD_RE.test(w));
  if (hasSuffix) {
    if (
      STREET_DIRECTIONAL_RE.test(first) ||
      STREET_ORDINAL_RE.test(first) ||
      /^[A-Za-z][A-Za-z.'-]{1,20}$/.test(first)
    ) {
      return true;
    }
  }
  // Ordinal + street word or directional + capitalized street word
  if (STREET_DIRECTIONAL_RE.test(first) && /^[A-Za-z][A-Za-z.'-]{1,20}$/.test(second) && !TAX_BOILERPLATE_WORDS.has(second.toLowerCase())) {
    return true;
  }
  return false;
}

function isStreetDirectionalContext(segTokens: readonly PageToken[], localIdx: number): boolean {
  const tok = segTokens[localIdx];
  if (tok === undefined || !STREET_DIRECTIONAL_RE.test(stripEdgePunctuation(tok.str))) return false;
  const prevTok = localIdx > 0 ? segTokens[localIdx - 1] : undefined;
  const nextTok = localIdx + 1 < segTokens.length ? segTokens[localIdx + 1] : undefined;
  if (prevTok !== undefined && /^\d{1,6}$/.test(stripEdgePunctuation(prevTok.str))) return true;
  if (nextTok !== undefined && segTokens.slice(localIdx + 1).some((t) => STREET_SUFFIX_WORD_RE.test(stripEdgePunctuation(t.str)))) {
    return true;
  }
  return false;
}

function hasIssuerCorroboration(
  segText: string,
  lineLower: string,
  prevLineLower: string,
): boolean {
  if (hasLegalEntitySuffix(segText, false)) return true;
  if (/\b(?:payer|employer|filer|lender|broker|custodian|institution|issuer|form\s+(?:1099|1098|w-?2|5498|1040)|consolidated|statement)\b/i.test(lineLower)) {
    return true;
  }
  if (/\b(?:payer'?s?\s+name|employer'?s?\s+name|filer'?s?\s+name|lender'?s?\s+name|issuer'?s?\s+name|broker)\b/i.test(prevLineLower)) {
    return true;
  }
  if (/\b\d{2}-\d{7}\b/.test(lineLower)) return true;
  return false;
}

function detectPhraseProtectedSpans(
  pageIndex: number,
  lineTokens: readonly PageToken[],
  lineLower: string,
  prevLineLower: string,
  out: ProtectedSpan[],
): void {
  const normed = lineTokens.map((t) => normalizePhrase(stripEdgePunctuation(t.str)));
  const normedNoDot = normed.map((s) => stripTrailingDotsForMatch(s));

  for (let start = 0; start < lineTokens.length; start += 1) {
    for (let len = Math.min(6, lineTokens.length - start); len >= 1; len -= 1) {
      const slice = normed.slice(start, start + len).join(' ');
      const sliceNoDot = normedNoDot.slice(start, start + len).join(' ');
      const matchedBrand = NORMALIZED_BRAND_SET.has(slice)
        ? slice
        : NORMALIZED_BRAND_SET.has(sliceNoDot)
          ? sliceNoDot
          : null;

      if (matchedBrand !== null) {
        const toks = lineTokens.slice(start, start + len);
        const { segTokens } = getLocalSegmentAround(lineTokens, start);
        const segText = segTokens.map((t) => t.str).join(' ');
        // Person-shaped and street-shaped brands require corroboration before being protected.
        if (isAmbiguousBrandPhrase(matchedBrand) && !hasIssuerCorroboration(segText, lineLower, prevLineLower)) {
          continue;
        }
        addProtectedSpan(out, pageIndex, 'FINANCIAL_INSTITUTION', 'CONTEXTUAL', toks, toks.map((t) => t.str).join(' '));
        break;
      }

      if (len >= 2 && US_STATE_NAMES.has(slice)) {
        const { segTokens, localIdx } = getLocalSegmentAround(lineTokens, start);
        const prevInSeg = localIdx > 0 ? stripEdgePunctuation(segTokens[localIdx - 1]!.str) : '';
        const nextAfterPhrase = segTokens[localIdx + len] !== undefined ? stripEdgePunctuation(segTokens[localIdx + len]!.str) : '';
        const isStreet = /^\d{1,6}$/.test(prevInSeg) || STREET_DIRECTIONAL_RE.test(prevInSeg) || STREET_SUFFIX_WORD_RE.test(nextAfterPhrase);
        const hasStateHint =
          /\b(?:state|jurisdiction|resident|withhold|box\s*15)\b/i.test(lineLower) ||
          /^\d{5}(?:-\d{4})?$/.test(nextAfterPhrase) ||
          (localIdx === 0 && segTokens.length === len);
        if (!isStreet && hasStateHint) {
          const toks = lineTokens.slice(start, start + len);
          addProtectedSpan(out, pageIndex, 'US_STATE', 'CONTEXTUAL', toks, toks.map((t) => t.str).join(' '));
          break;
        }
      }

      if (len >= 2 && COUNTRY_NAMES.has(slice)) {
        const { segTokens, localIdx } = getLocalSegmentAround(lineTokens, start);
        const hasCountryHint =
          /\b(?:country|foreign|possession|treaty|territory|citizenship|resident)\b/i.test(lineLower) ||
          (localIdx === 0 && segTokens.length === len);
        if (hasCountryHint) {
          const toks = lineTokens.slice(start, start + len);
          addProtectedSpan(out, pageIndex, 'COUNTRY', 'CONTEXTUAL', toks, toks.map((t) => t.str).join(' '));
          break;
        }
      }
    }
  }
}

const BOX12_HINT_RE = /^(?:12[a-d]|code|codes)$/i;

function hasNearbyBox12Hint(
  tok: PageToken,
  segTokens: readonly PageToken[],
  localIdx: number,
  lineTokens: readonly PageToken[],
): boolean {
  if (isStreetDirectionalContext(segTokens, localIdx)) return false;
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
  tokIdxInLine: number,
  lineLower: string,
  isTabularLine: boolean,
  lineTokens: readonly PageToken[],
): { readonly kind: ProtectedKind; readonly tier: ProtectionTier } | null {
  const raw = tok.str;
  const clean = stripEdgePunctuation(raw);
  const upper = clean.toUpperCase();
  const lower = clean.toLowerCase();

  const { segTokens, localIdx } = getLocalSegmentAround(lineTokens, tokIdxInLine);
  const prevSegTok = localIdx > 0 ? segTokens[localIdx - 1] : undefined;
  const nextSegTok = localIdx + 1 < segTokens.length ? segTokens[localIdx + 1] : undefined;
  const prevLineTok = tokIdxInLine > 0 ? lineTokens[tokIdxInLine - 1] : undefined;
  const nextLineTok = tokIdxInLine + 1 < lineTokens.length ? lineTokens[tokIdxInLine + 1] : undefined;

  // --- HARD protection tier ---
  if (DOLLAR_RE.test(raw)) return { kind: 'DOLLAR', tier: 'HARD' };
  if (PERCENT_RE.test(raw)) return { kind: 'PERCENTAGE', tier: 'HARD' };
  if (DATE_NUMERIC_RE.test(clean) || upper === 'VARIOUS') return { kind: 'TRADE_DATE', tier: 'HARD' };
  if (DECIMAL_QTY_RE.test(clean)) return { kind: 'SHARE_COUNT', tier: 'HARD' };
  if (ISIN_RE.test(upper) && isValidIsin(upper)) {
    return { kind: 'ISIN', tier: lineLower.includes('isin') || isTabularLine ? 'HARD' : 'CONTEXTUAL' };
  }
  // Global all-digit CUSIP check-digit exemption is intentionally REMOVED (~10% collision with bare SSNs).
  // Only alphanumeric CUSIPs (containing at least one letter A-Z, so zero SSN collision) in CUSIP/tabular
  // rows receive HARD protection; unlabelled all-digit CUSIPs go to `review` via `tokenClass.ts`.
  if (tok.widgetCategory !== 'SSN' && tok.widgetCategory !== 'COMB9' && CUSIP_SHAPE_RE.test(upper)) {
    const hasLetter = /[A-Z]/.test(upper);
    if (hasLetter && isValidCusip(upper) && (lineLower.includes('cusip') || isTabularLine)) {
      return { kind: 'CUSIP', tier: 'HARD' };
    }
    if (hasLetter && (lineLower.includes('cusip') || isTabularLine)) {
      return { kind: 'CUSIP', tier: 'CONTEXTUAL' };
    }
    if (!hasLetter && /\bcusip\s*[:#]/i.test(lineLower) && isValidCusip(upper)) {
      return { kind: 'CUSIP', tier: 'CONTEXTUAL' };
    }
  }

  // --- CONTEXTUAL protection tier ---
  if (TAX_YEAR_RE.test(clean)) {
    if (!isHouseNumberInStreetSegment(segTokens, localIdx)) {
      return { kind: 'TAX_YEAR', tier: 'CONTEXTUAL' };
    }
  }

  if (IRS_FORM_RE.test(clean)) {
    // Numeric-only IRS form numbers (1040, 540, 1065, 8949...) are never protected when leading a street address!
    if (!NUMERIC_IRS_FORM_RE.test(clean) || !isHouseNumberInStreetSegment(segTokens, localIdx)) {
      return { kind: 'IRS_FORM_LABEL', tier: 'CONTEXTUAL' };
    }
  }

  if (BOX_LABEL_RE.test(clean) && nextSegTok !== undefined && /^[0-9A-Za-z]{1,4}[a-z]?$/.test(stripEdgePunctuation(nextSegTok.str))) {
    // Do not protect "BOX 2019" in "PO BOX 2019"
    const prevClean = prevSegTok !== undefined ? stripEdgePunctuation(prevSegTok.str) : '';
    if (!/^(?:p\.?o\.?|po)$/i.test(prevClean)) {
      return { kind: 'IRS_FORM_LABEL', tier: 'CONTEXTUAL' };
    }
  }

  // Box 14 codes: exact uppercase required; surname-colliding ROTH needs Box 14/dollar/IRA context
  if (clean === upper && W2_BOX14_UNAMBIGUOUS_CODES.has(upper)) {
    return { kind: 'W2_CODE', tier: 'CONTEXTUAL' };
  }
  if (clean === upper && W2_BOX14_CONTEXTUAL_CODES.has(upper)) {
    const hasBox14Context =
      isTabularLine ||
      segTokens.some((t) => DOLLAR_RE.test(t.str) || /^(?:14|box|ira|401k|401\(k\)|other)$/i.test(stripEdgePunctuation(t.str))) ||
      /\b(?:box\s*14|401\(?k\)?|contrib|deferral)\b/i.test(lineLower);
    const looksLikeSurname =
      prevSegTok !== undefined &&
      /^[A-Za-z]{2,}$/.test(stripEdgePunctuation(prevSegTok.str)) &&
      !segTokens.some((t) => DOLLAR_RE.test(t.str) || /^(?:ira|401k|401\(k\))$/i.test(stripEdgePunctuation(t.str)));
    if (hasBox14Context && !looksLikeSurname) {
      return { kind: 'W2_CODE', tier: 'CONTEXTUAL' };
    }
  }

  if (clean === upper && W2_BOX12_CODES.has(upper) && hasNearbyBox12Hint(tok, segTokens, localIdx, lineTokens)) {
    return { kind: 'W2_CODE', tier: 'CONTEXTUAL' };
  }

  if (
    clean === upper &&
    FORM_8949_CODES.has(upper) &&
    !isStreetDirectionalContext(segTokens, localIdx) &&
    (lineLower.includes('8949') || lineLower.includes('wash') || lineLower.includes('code') || isTabularLine)
  ) {
    return { kind: 'FORM_8949_CODE', tier: 'CONTEXTUAL' };
  }

  // Tickers require exact uppercase AND tabular or brokerage/security context (never "JON SNOW").
  if (clean === upper && KNOWN_TICKERS.has(upper)) {
    const hasTickerContext =
      isTabularLine ||
      /\b(?:cusip|symbol|ticker|shares|qty|proceeds|basis|acquired|sold|1099-?b|wash|dividend|stock|etf|fund)\b/i.test(lineLower) ||
      lineTokens.some((t) => DOLLAR_RE.test(t.str) || DECIMAL_QTY_RE.test(stripEdgePunctuation(t.str)) || isValidCusip(stripEdgePunctuation(t.str)));
    if (hasTickerContext) {
      return { kind: 'TICKER', tier: 'CONTEXTUAL' };
    }
  }

  // 2-letter US state codes require city-state-ZIP, standalone cell, or state hint without surname shape.
  if (US_STATE_CODES.has(clean)) {
    const nextClean = nextSegTok !== undefined ? stripEdgePunctuation(nextSegTok.str) : '';
    const nextIsZip = /^\d{5}(?:-\d{4})?$/.test(nextClean);
    const prevEndsComma = prevSegTok !== undefined && prevSegTok.str.trim().endsWith(',');
    const prevIsPlainAlphaName =
      prevSegTok !== undefined &&
      /^[A-Za-z]{2,}$/.test(prevSegTok.str.trim()) &&
      !prevEndsComma &&
      !/^(?:state|st|box|15|16|17|code)$/i.test(prevSegTok.str.trim());
    const lineHasStateHint =
      /\b(?:state|box\s*1[567]|box\s*1[123]|st\s*:|jurisdiction|withhold|employer|payer|resident|residency|nonresident|part[- ]year|mover|moved|wages|tax|income|id\s*:)\b/i.test(lineLower);
    const isStandaloneCell = prevSegTok === undefined && nextSegTok === undefined;
    const isStandaloneInLine = prevLineTok === undefined && nextLineTok === undefined;

    if (nextIsZip || prevEndsComma || isStandaloneCell || isStandaloneInLine) {
      return { kind: 'US_STATE', tier: 'CONTEXTUAL' };
    }
    if ((lineHasStateHint || isTabularLine) && !prevIsPlainAlphaName) {
      return { kind: 'US_STATE', tier: 'CONTEXTUAL' };
    }
  }

  // Full US state and country names need context; never protected inside person names or street names!
  if (US_STATE_NAMES.has(lower)) {
    const prevClean = prevSegTok !== undefined ? stripEdgePunctuation(prevSegTok.str) : '';
    const nextClean = nextSegTok !== undefined ? stripEdgePunctuation(nextSegTok.str) : '';
    const inStreet =
      /^\d{1,6}$/.test(prevClean) ||
      STREET_DIRECTIONAL_RE.test(prevClean) ||
      STREET_SUFFIX_WORD_RE.test(nextClean);
    const nextIsZip = /^\d{5}(?:-\d{4})?$/.test(nextClean);
    const prevEndsComma = prevSegTok !== undefined && prevSegTok.str.trim().endsWith(',');
    const isStandaloneCell = prevSegTok === undefined && nextSegTok === undefined;
    const hasStateHint = /\b(?:state|jurisdiction|resident|withhold|box\s*15)\b/i.test(lineLower);
    const adjacentPlainWord =
      (prevSegTok !== undefined && /^[A-Za-z]{2,}$/.test(prevSegTok.str.trim()) && !prevEndsComma && !/^(?:state|of)$/i.test(prevClean)) ||
      (nextSegTok !== undefined && /^[A-Za-z]{2,}$/.test(nextClean) && !nextIsZip);
    if (!inStreet && (nextIsZip || prevEndsComma || isStandaloneCell || (hasStateHint && !adjacentPlainWord))) {
      return { kind: 'US_STATE', tier: 'CONTEXTUAL' };
    }
  }

  if (COUNTRY_NAMES.has(lower)) {
    const prevClean = prevSegTok !== undefined ? stripEdgePunctuation(prevSegTok.str) : '';
    const nextClean = nextSegTok !== undefined ? stripEdgePunctuation(nextSegTok.str) : '';
    const inStreet = /^\d{1,6}$/.test(prevClean) || STREET_SUFFIX_WORD_RE.test(nextClean);
    const isStandaloneCell = prevSegTok === undefined && nextSegTok === undefined;
    const hasCountryHint = /\b(?:country|foreign|possession|treaty|territory|citizenship)\b/i.test(lineLower);
    const adjacentPlainWord =
      (prevSegTok !== undefined && /^[A-Za-z]{2,}$/.test(prevSegTok.str.trim()) && !prevSegTok.str.trim().endsWith(',') && !/^(?:country|foreign|of)$/i.test(prevClean)) ||
      (nextSegTok !== undefined && /^[A-Za-z]{2,}$/.test(nextClean));
    if (!inStreet && (isStandaloneCell || (hasCountryHint && !adjacentPlainWord))) {
      return { kind: 'COUNTRY', tier: 'CONTEXTUAL' };
    }
  }

  // Bare-integer SHARE_COUNT (CONTEXTUAL): never protect house numbers leading a street segment!
  if (
    isTabularLine &&
    /^\d{1,6}$/.test(clean) &&
    prevSegTok !== undefined &&
    !PO_OR_UNIT_PREFIX_RE.test(stripEdgePunctuation(prevSegTok.str)) &&
    !isHouseNumberInStreetSegment(segTokens, localIdx)
  ) {
    return { kind: 'SHARE_COUNT', tier: 'CONTEXTUAL' };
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
    const prevLineLower = lineIdx > 0 ? (lines[lineIdx - 1]?.text.toLowerCase() ?? '') : '';

    detectPhraseProtectedSpans(page.pageIndex, line.tokens, lineLower, prevLineLower, spans);

    for (let i = 0; i < line.tokens.length; i += 1) {
      const tok = line.tokens[i];
      if (tok === undefined) continue;
      if (!DOLLAR_RE.test(tok.str)) {
        for (const m of tok.str.matchAll(/\(?[-−+]?(?:US)?\$\d+(?:,\d{3})*(?:\.\d+)?\)?/gi)) {
          const { bbox, textRange, tokenIndices, value } = selection(page, [{
            tokenIndex: tok.tokenIndex, start: m.index, end: m.index + m[0].length,
          }]);
          spans.push({ page: page.pageIndex, kind: 'DOLLAR', tier: 'HARD', bbox, tokenIndices, textRange, label: value });
        }
      }
      const classified = classifySingleTokenProtection(tok, i, lineLower, isTabular, line.tokens);
      if (classified !== null) {
        addProtectedSpan(spans, page.pageIndex, classified.kind, classified.tier, [tok], tok.str);
        if (classified.kind === 'DOLLAR' && i > 0) {
          const prev = line.tokens[i - 1]!;
          const gapPrev = tok.x - (prev.x + prev.w);
          if (gapPrev >= -2 && gapPrev <= Math.max(tok.fontSize * 1.8, 16) && /^(?:usd|us\$|\$|[-−(])$/i.test(prev.str.trim())) {
            addProtectedSpan(spans, page.pageIndex, 'DOLLAR', 'HARD', [prev], prev.str);
            if (i > 1) {
              const prev2 = line.tokens[i - 2]!;
              const gap2 = prev.x - (prev2.x + prev2.w);
              const p1 = prev.str.trim(), p2 = prev2.str.trim();
              if (gap2 >= -2 && gap2 <= Math.max(tok.fontSize * 1.8, 16) && ((/^[-−(]$/.test(p1) && /^(?:usd|us\$|\$)$/i.test(p2)) || (/^(?:usd|us\$|\$)$/i.test(p1) && /^[-−(]$/.test(p2)))) {
                addProtectedSpan(spans, page.pageIndex, 'DOLLAR', 'HARD', [prev2], prev2.str);
              }
            }
          }
        }
      }
    }
  }
  return spans;
}

function getTier(prot: ProtectedSpan): ProtectionTier {
  if (prot.tier !== undefined) return prot.tier;
  if (
    prot.kind === 'DOLLAR' ||
    prot.kind === 'PERCENTAGE' ||
    (prot.kind === 'ISIN' && isValidIsin(prot.label)) ||
    prot.kind === 'TRADE_DATE' ||
    (prot.kind === 'CUSIP' && /[A-Z]/i.test(prot.label) && isValidCusip(prot.label))
  ) {
    return 'HARD';
  }
  return 'CONTEXTUAL';
}

/**
 * Single-owner override rule:
 *  - `CONTEXTUAL` never blocks a span whose source is `spatial`, `manual`, or `acroform`.
 *  - `HARD` blocks only on token identity (never box-only overlap), with explicit overrides
 *    for anchored DOB vs TRADE_DATE, anchored ACCOUNT_NUMBER vs SHARE_COUNT/CUSIP, and
 *    anchored SSN/ITIN vs CUSIP.
 */
function isAllowedProtectedOverride(candidate: RedactionSpan, prot: ProtectedSpan): boolean {
  if (candidate.source === 'manual') return true;

  const tier = getTier(prot);
  if (tier === 'CONTEXTUAL') {
    if (prot.kind === 'IRS_FORM_LABEL') {
      return false;
    }
    if (candidate.source === 'spatial' || candidate.source === 'acroform' || candidate.source === 'output_closure') {
      return true;
    }
    if (
      (candidate.category === 'SSN' || candidate.category === 'ITIN') &&
      candidate.source === 'pattern'
    ) {
      // Never allow an unanchored pattern SSN/ITIN to override a protected tax year without explicit anchor evidence.
      if (prot.kind === 'TAX_YEAR') {
        return candidate.anchorLabel === 'anchored_ssn';
      }
      return true;
    }
  }

  if (
    candidate.category === 'DOB' &&
    (candidate.source === 'spatial' || candidate.anchorLabel !== undefined) &&
    (prot.kind === 'TRADE_DATE' || prot.kind === 'TAX_YEAR')
  ) {
    return true;
  }
  if (
    candidate.category === 'ACCOUNT_NUMBER' &&
    (candidate.source === 'spatial' || candidate.anchorLabel !== undefined) &&
    (prot.kind === 'SHARE_COUNT' || prot.kind === 'CUSIP' || prot.kind === 'ISIN' || (prot.kind === 'DOLLAR' && !prot.label.includes('$')))
  ) {
    return true;
  }
  if (
    (candidate.category === 'SSN' || candidate.category === 'ITIN') &&
    prot.kind === 'CUSIP' &&
    (candidate.source === 'spatial' ||
      candidate.source === 'acroform' ||
      candidate.anchorLabel === 'acroform_ssn_widget' ||
      candidate.anchorLabel === 'anchored_ssn')
  ) {
    return true;
  }
  return false;
}

function isProtectedFromCandidate(candidate: RedactionSpan, prot: ProtectedSpan): boolean {
  if (candidate.page !== prot.page) return false;
  return !isAllowedProtectedOverride(candidate, prot);
}

/**
 * Two-tier Zero-Corruption Filter:
 *  - `CONTEXTUAL` protections never veto `spatial`, `manual`, or `acroform` spans.
 *  - `HARD` protections veto ONLY on shared text, NEVER on box-only overlap (adjacent boxes
 *    are accepted so `safePaddedBar` clamps padding; hard base-box overlaps increment `rejectedCount`
 *    so `computeAssurance` records `IDENTIFIER_REJECTED_BY_PROTECTION` -> `review`).
 *  - Bare-ZIP drop after trimming applies ONLY when the bare-ZIP run immediately followed a
 *    protected `US_STATE` token (never dropping 5-digit house numbers like `12345 S MAPLE ST`).
 */
export interface ProtectionFilterResult {
  readonly accepted: RedactionSpan[];
  readonly rejectedCount: number;
  readonly accounting: { readonly found: number; readonly burned: number; readonly rejected: number; readonly unverified: number };
}

export function enforceZeroCorruption(
  candidates: readonly RedactionSpan[],
  protectedSpans: readonly ProtectedSpan[],
  pageTokensByPage: ReadonlyMap<number, readonly PageToken[]>,
): ProtectionFilterResult {
  const protectedByPage = new Map<number, ProtectedSpan[]>();
  for (const p of protectedSpans) {
    const arr = protectedByPage.get(p.page) ?? [];
    arr.push(p);
    protectedByPage.set(p.page, arr);
  }

  const accepted: RedactionSpan[] = [];
  let burned = 0;
  let rejected = 0;
  let unverified = 0;

  for (const cand of candidates) {
    const pageProt = protectedByPage.get(cand.page) ?? [];
    const activeProt = pageProt.filter((p) => isProtectedFromCandidate(cand, p));
    const blockedTokenSet = new Set<number>();
    const protectedStateTokenSet = new Set<number>();
    const hardActiveProt: ProtectedSpan[] = [];

    for (const p of activeProt) {
      const protectedRanges = p.textRange;
      for (const idx of p.tokenIndices) {
        if (cand.textRange && protectedRanges && !cand.textRange.some(c =>
          c.tokenIndex === idx && protectedRanges.some(r =>
            r.tokenIndex === idx && c.start < r.end && r.start < c.end))) continue;
        blockedTokenSet.add(idx);
        if (p.kind === 'US_STATE') protectedStateTokenSet.add(idx);
      }
      if (getTier(p) === 'HARD') hardActiveProt.push(p);
    }

    const overlapsProtectedToken = cand.tokenIndices.some((idx) => blockedTokenSet.has(idx));

    const subset = (tokens: readonly PageToken[]) => selection({ tokens },
      tokens.map(t => cand.textRange?.find(r => r.tokenIndex === t.tokenIndex) ?? wholeToken(t)));

    const emitByVisualLineIfOverlapsProt = (
      span: RedactionSpan,
      tokensForSpan: readonly PageToken[],
      idSuffixBase: string,
    ): RedactionSpan[] => {
      if (tokensForSpan.length > 1 && activeProt.some((p) => bboxIntersects(span.bbox, p.bbox, 0))) {
        const visualLines = groupTokensIntoLines(tokensForSpan);
        if (visualLines.length > 1) {
          return visualLines.map((vl, li) => ({
            ...span,
            id: `${idSuffixBase}_l${li}`,
            ...subset(vl.tokens),
          }));
        }
      }
      return [span];
    };

    if (!overlapsProtectedToken) {
      // Output-pixel re-burn (box-only findings with empty tokenIndices) must NEVER bypass
      // protection: reject any output_closure box that materially overlaps a protected span.
      // Scoped strictly to output_closure so detected BARCODE or manual boxes are never silently vetoed.
      if (cand.tokenIndices.length === 0 && cand.source === 'output_closure') {
        const overlapsProtectedBox = activeProt.some((p) => {
          const inter = bboxOverlapArea(cand.bbox, p.bbox);
          if (inter <= 0) return false;
          const minArea = Math.max(1, Math.min(cand.bbox.w * cand.bbox.h, p.bbox.w * p.bbox.h));
          return inter / minArea >= 0.20;
        });
        if (overlapsProtectedBox) {
          rejected += 1;
          continue;
        }
      }
      const pageTokens = pageTokensByPage.get(cand.page) ?? [];
      const tokenByIdx = new Map<number, PageToken>();
      for (const t of pageTokens) tokenByIdx.set(t.tokenIndex, t);
      const candTokens = cand.tokenIndices
        .map((idx) => tokenByIdx.get(idx))
        .filter((t): t is PageToken => t !== undefined);
      const splitSpans = emitByVisualLineIfOverlapsProt(cand, candTokens, cand.id);
      // For token-backed candidates whose tokens are distinct from protected tokens, box-only proximity
      // never suppresses a real identifier (bar padding clamps in burn.ts); record review if base boxes touch.
      if (splitSpans.some((s) => hardActiveProt.some((p) => bboxIntersects(s.bbox, p.bbox, -1e-8)))) unverified += 1;
      else burned += 1;
      for (const s of splitSpans) accepted.push(s);
      continue;
    }

    if (cand.tokenIndices.length > 1) {
      const pageTokens = pageTokensByPage.get(cand.page) ?? [];
      const tokenByIdx = new Map<number, PageToken>();
      for (const t of pageTokens) tokenByIdx.set(t.tokenIndex, t);

      const runs: { readonly tokens: PageToken[]; readonly precededByState: boolean }[] = [];
      let curRun: PageToken[] = [];
      let precededByState = false;

      for (const idx of cand.tokenIndices) {
        if (blockedTokenSet.has(idx)) {
          if (curRun.length > 0) {
            runs.push({ tokens: curRun, precededByState });
            curRun = [];
          }
          precededByState = protectedStateTokenSet.has(idx);
          continue;
        }
        const tok = tokenByIdx.get(idx);
        if (tok !== undefined) curRun.push(tok);
      }
      if (curRun.length > 0) runs.push({ tokens: curRun, precededByState });

      let emitted = 0;
      for (const r of runs) {
        const part = subset(r.tokens);
        if (cand.category === 'STREET_ADDRESS' && r.precededByState && BARE_ZIP_RE.test(part.value)) continue;
        const baseSpan: RedactionSpan = {
          ...cand,
          id: runs.length === 1 ? cand.id : `${cand.id}_s${emitted}`,
          ...part,
        };
        for (const s of emitByVisualLineIfOverlapsProt(baseSpan, r.tokens, baseSpan.id)) {
          accepted.push(s);
        }
        emitted += 1;
      }
      if (emitted > 0) {
        burned += 1;
        continue;
      }
    }

    rejected += 1;
  }

  const found = candidates.length;
  if (found !== burned + rejected + unverified) {
    throw new Error(`Protection conservation violated: ${found} !== ${burned}+${rejected}+${unverified}`);
  }
  return { accepted, rejectedCount: rejected + unverified, accounting: { found, burned, rejected, unverified } };
}

export { hasLegalEntitySuffix, isAmbiguousBrandPhrase };
