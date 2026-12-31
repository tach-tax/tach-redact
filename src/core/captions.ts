/**
 * Closed caption, form-title, boilerplate, and pure checksum/shape predicates.
 * Pure lexical data module: zero geometry, zero detector imports, zero protection-policy imports.
 */

export const US_STATE_CODES: ReadonlySet<string> = new Set([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA',
  'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
  'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
  'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC',
  'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY',
  'DC', 'PR', 'VI', 'GU', 'AS', 'MP',
]);

export const US_STATE_NAMES: ReadonlySet<string> = new Set([
  'alabama', 'alaska', 'arizona', 'arkansas', 'california', 'colorado', 'connecticut',
  'delaware', 'florida', 'georgia', 'hawaii', 'idaho', 'illinois', 'indiana', 'iowa',
  'kansas', 'kentucky', 'louisiana', 'maine', 'maryland', 'massachusetts', 'michigan',
  'minnesota', 'mississippi', 'missouri', 'montana', 'nebraska', 'nevada', 'new hampshire',
  'new jersey', 'new mexico', 'new york', 'north carolina', 'north dakota', 'ohio',
  'oklahoma', 'oregon', 'pennsylvania', 'rhode island', 'south carolina', 'south dakota',
  'tennessee', 'texas', 'utah', 'vermont', 'virginia', 'washington', 'west virginia',
  'wisconsin', 'wyoming', 'district of columbia', 'puerto rico',
]);

export const TAX_BOILERPLATE_WORDS: ReadonlySet<string> = new Set([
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
  'earnings', 'wage', 'comp', 'federal', 'local', 'fund', 'distribution', 'bond',
]);

export const IRS_FORM_TOKEN_RE =
  /^(?:W-?2[CG]?|W-?4|W-?9|1099-[A-Z]{1,4}|1098(?:-[A-Z])?|1095-[A-C]|1040(?:-[A-Z]+)?|1042-S|8949|8938|8889|8606|8995|8960|5498(?:-SA)?|3921|3922|K-1|1065|1120-?S|1041|540|IT-201|IL-1040)$/i;

export const NUMERIC_IRS_FORM_RE =
  /^(?:1040|1098|1099|1095|8949|8938|8889|8606|8995|8960|5498|3921|3922|1065|1120|1041|540)$/;

export const TAX_YEAR_RE = /^(?:199\d|20[0-3]\d)$/;

export const REDACTED_MARKER_RE =
  /^\[?(?:REDACTED:)?(?:SSN|ITIN|NAME|ADDR|DOB|ACCT|EIN|EMAIL|PHONE|BARCODE)\]?$/i;

export const STREET_SUFFIX_WORD_RE =
  /^(?:st|street|streets|ave|avenue|avenues|rd|road|roads|blvd|boulevard|dr|drive|drives|ln|lane|lanes|way|ways|ct|court|courts|pl|place|places|plz|plaza|cir|circle|circles|pkwy|parkway|ter|terrace|trl|trail|trails|hwy|highway|broadway|turnpike|pike|sq|square|squares|loop|aly|alley|pass|row|run|xing|crossing|heights|hill|hills|park|parks|point|points|ridge|ridges|view|views|village|vista|woods)$/i;

export const STREET_DIRECTIONAL_RE = /^(?:N|S|E|W|NE|NW|SE|SW)$/i;
export const STREET_ORDINAL_RE = /^\d{1,3}(?:st|nd|rd|th)$/i;
export const NUMBER_WORD_RE = /^(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)$/i;
export const PO_OR_UNIT_PREFIX_RE = /^(?:apt\.?|apartment|unit|ste\.?|suite|fl\.?|floor|bldg\.?|building|rm\.?|room|lot)$/i;

export const MONTH_NAME_RE =
  /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?$/i;

export const MASKED_ALL_X_RE = /^(?:X{3}[-.]?X{2}[-.]?X{4}|X{4,})$/i;
export const RAW_MASK_GLYPH_RE = /[*•●▪■◆✕✖×]/;
export const PUNCT_ONLY_RE = /^[\p{P}\p{S}]+$/u;
export const PLAIN_PROSE_WORD_RE = /^[A-Za-z][A-Za-z'’.-]{0,30}(?:\(s\)?)?(?:\/[A-Za-z][A-Za-z'’.-]{0,30}(?:\(s\)?)?)?!?$/;

export const NON_ACCOUNT_CODE_PREFIX_RE =
  /^(?:W-?2|1099|1098|1095|1040|FORM|BOX|LINE|IRS|SSA|FTB|CUSIP|ISIN|EIN|TIN|SSN|SCH|PART|IT|[A-Z]{2}-(?:1040|540|740|140|201|502|760|100|104|40|1))-|^([A-Z]{2})-(?:1040|540|203|1041|1065|1120)-/i;

export const FINANCIAL_DATE_ROW_RE =
  /\b(?:date\s+(?:acquired|sold)|acquired|acquisition|origination|sold|trade\s+date|settlement\s+date|pay\s+(?:date|period)|period\s+(?:beginning|ending|start|end|from)|maturity|issued|effective|rev\.?|revised|incorporated|formed|box\s+1[bc]|cost\s+basis|holding\s+period|proceeds|dividends|distribution)\b/i;

export const BIRTH_CUE_RE = /\b(?:birth\w*|d\.?o\.?b\.?|born)\b/i;
export const OMB_LINE_RE = /\bomb\b/i;
export const EMPLOYER_STATE_ID_LINE_RE = /\bemployer(?:['’]s|s)?\s+state\s+id\b|\bbox\s*15\b/i;
export const SEGMENT_IDENTIFIER_CUE_RE =
  /\b(?:ssn|tin|itin|social\s+security(?!\s+(?:wages|tips|tax|medicare|benefits))|account|acct\.?|a\/c|id|identifier|badge|pin|routing|aba|loan|policy|member|client|customer|control|passport|licen[cs]e|ending|last\s+4|last\s+four|clock|(?:employee|participant|student|case|reference|ref\.?|file|claim|serial|tracking|confirmation)\s*(?:number|no\.?|#|id))(?!\w)/i;

export const FUZZY_STREET_WORDS: ReadonlySet<string> = new Set([
  'street', 'avenue', 'boulevard', 'drive', 'terrace', 'court', 'place', 'circle',
  'parkway', 'highway', 'suite', 'floor', 'north', 'south', 'east', 'west',
]);

export const NAME_GENERATIONAL_SUFFIXES: ReadonlySet<string> = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v']);

export const SHORT_NAME_EXCLUSIONS: ReadonlySet<string> = new Set([
  'mr', 'mrs', 'ms', 'miss', 'dr', 'jr', 'sr', 'ii', 'iii', 'iv', 'st', 'inc', 'llc', 'ltd',
  'corp', 'co', 'the', 'and', 'for', 'not', 'you', 'your', 'are', 'was', 'has', 'had', 'all',
  'any', 'one', 'two', 'per', 'use', 'see', 'may', 'new', 'old', 'yes', 'non', 'via', 'net',
  'due', 'pay', 'fee', 'add', 'out', 'off', 'top', 'end', 'row', 'col', 'zip', 'apt', 'ste',
]);

export const INLINE_SSN_RE =
  /\b(?:ssn|tin|social\s+security(?:\s+number)?|recipient(?:['’]s|s)?\s+(?:tin|tax\s+id|identification\s+number)|employee(?:['’]s|s)?\s+(?:ssn|tin|social\s+security(?:\s+number)?))\s*(?:ending\s+in|last\s+4(?:\s+digits)?)?\s*[:#-]?\s*([0-9X*•●#-]{4,14})\b/gi;
export const INLINE_DOB_RE =
  /\b(?:date\s+of\s+birth|d\.?o\.?b\.?|birth\s*date|birthdate|born)\s*[:#-]?\s*(\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}[/-]\d{1,2}[/-]\d{1,2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+\d{4})\b/gi;
export const INLINE_ACCOUNT_RE =
  /\b(?:account(?:\s*(?:number|no\.?|id|#))?|acct\.?\s*(?:number|no\.?|#)?|a\/c\s*(?:no\.?|#)?|checking|savings|customer\s*(?:number|no\.?|id|#)|control\s*(?:number|no\.?)|loan\s*(?:number|no\.?|#)|policy\s*(?:number|no\.?|#)|client\s*id|member\s*id|routing(?:\s*(?:number|no\.?|#))?|aba(?:\s*(?:number|no\.?|#))?|rtn|identity\s+protection\s+pin|ip\s+pin|driver['’]?s?\s+licen[cs]e(?:\s*(?:number|no\.?|#|id))?(?:\s+[A-Z]{2})?|passport(?:\s*(?:number|no\.?|#|id))?|(?<!employer(?:['’]s|s)?\s+)state\s+id(?:\s*(?:number|no\.?|#))?)\s*[:#]?\s*([A-Z0-9*•●#X-]{4,24}(?:\s+[0-9*•●#X-]{2,8}){0,4})\b/gi;
export const INLINE_PHONE_RE =
  /\b(?:phone|tel|telephone|fax|mobile|cell|ph\.?)(?:\s*(?:no\.?|num(?:ber)?|#))?\s*[:#]?\s*((?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]?\d{3}[-.\s]?\d{4})\b/gi;
export const INLINE_NAME_RE =
  /\b(?:(?:employee|recipient|taxpayer|spouse|dependent|preparer)(?:['’]s|s)?\s+name|dependent)\s*[:#]\s*(.+)$/i;
export const INLINE_PREPARED_FOR_RE =
  /\b(?:(?:Prepared|PREPARED|prepared)\s+(?:for|FOR)|(?:Pay|PAY|pay)(?:able|ABLE)?\s+(?:to|TO)(?:\s+(?:the|THE)\s+(?:order|ORDER)\s+(?:of|OF))?|(?:Payee|PAYEE|payee))\s*[:#–—-]?\s+([A-Z][a-zA-Z'’-]+(?:\s+[A-Z]\.?)?\s+[A-Z][a-zA-Z'’-]+)(?=\s*(?:$|\$|\d|,|;|\||—|-|\s+(?:by|BY|for|FOR|on|ON|at|AT|amount|AMOUNT)\b))/;

export const NON_INLINE_ACCOUNT_WORDS: ReadonlySet<string> = new Set([
  'number', 'account', 'balance', 'summary', 'statement', 'total', 'type', 'see',
  'instructions', 'holder', 'owner', 'name', 'date', 'none', 'n/a', 'individual', 'joint',
]);

const LEGAL_ENTITY_SUFFIX_RE =
  /\b(?:inc\.?|incorporated|llc|l\.l\.c\.?|llp|l\.l\.p\.?|l\.p\.?|corp\.?|corporation|ltd\.?|limited|plc|n\.a\.|f\.s\.b\.|co\.?,?\s*inc\.?|company|systems|technologies|services|securities|brokerage|bank|credit\s+union|investments|advisors|partners|holdings|group|capital|insurance|association|university|college|hospital|department|revenue|treasury)\b/i;

const ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}\d$/;
const CUSIP_SHAPE_RE = /^(?=.*\d)[0-9A-Z]{8}[0-9]$/;

export function isRedactedMarker(raw: string): boolean {
  const s = raw.trim();
  return REDACTED_MARKER_RE.test(s) || s.includes('[REDACTED:');
}

const IRS_BOX_OR_LINE_CAPTION_RE = /^(?:box|line|part|copy|page)\s+\d{1,2}[a-z]?$/i;

export function isTaxFormBoilerplate(text: string): boolean {
  const trimmed = text.trim();
  if (IRS_BOX_OR_LINE_CAPTION_RE.test(trimmed)) return true;
  const words = trimmed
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

export function hasLegalEntitySuffixSimple(text: string): boolean {
  return LEGAL_ENTITY_SUFFIX_RE.test(text);
}

/** 1:1 length-preserving normalization for dashes and mask glyphs. */
export function normalizeTextDashesAndMasks(text: string): string {
  return text
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
    .replace(/[*•●▪■◆#✕✖×]/g, 'X');
}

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

/**
 * ANSI X9.6 Mod-10 CUSIP check-digit verifier.
 * NOTE: A check digit alone NEVER exempts an unlabelled all-digit 9-digit number (~10% SSN collision).
 */
export function isValidCusip(raw: string): boolean {
  const s = raw.trim().toUpperCase();
  if (!CUSIP_SHAPE_RE.test(s)) return false;
  const digitCount = (s.match(/\d/g) ?? []).length;
  if (digitCount < 4) return false;
  let sum = 0;
  for (let i = 0; i < 8; i += 1) {
    const ch = s.charCodeAt(i);
    let val: number;
    if (ch >= 48 && ch <= 57) val = ch - 48;
    else if (ch >= 65 && ch <= 90) val = ch - 65 + 10;
    else return false;
    if (i % 2 === 1) val *= 2;
    sum += Math.floor(val / 10) + (val % 10);
  }
  const checkDigit = (10 - (sum % 10)) % 10;
  return s.charCodeAt(8) - 48 === checkDigit;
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
    if (code >= 48 && code <= 57) rem = (rem * 10 + (code - 48)) % 97;
    else if (code >= 65 && code <= 90) rem = (rem * 100 + (code - 55)) % 97;
    else return false;
  }
  return rem === 1;
}

const PURE_CSZ_SHAPE_RE = /^[A-Za-z][A-Za-z .'-]{1,28},?\s+[A-Z]{2}\s+\d{5}(?:-\d{4})?$/;
/** True iff text is strictly a City, ST ZIP line with NO street suffix ("Lombard Street, CA 94111" -> false!). */
export function isPureCityStateZip(text: string): boolean {
  const t = text.trim();
  if (!PURE_CSZ_SHAPE_RE.test(t)) return false;
  const cityPart = t.replace(/,?\s+[A-Z]{2}\s+\d{5}(?:-\d{4})?$/, '').trim();
  return !cityPart.split(/\s+/).some((w) => STREET_SUFFIX_WORD_RE.test(w.replace(/[,.;]+$/, '')));
}

const PAYEE_LEAD_RE = /\b(?:prepared\s+for|pay(?:able)?\s+to(?:\s+the\s+order\s+of)?|payee)\s*[:#–—-]?\s+/gi;
const PAYEE_STOP_WORD_RE = /^(?:in|of|for|by|on|at|to|the|and|or|from|with|per|as|usd|us\$|total|amount|dollars?|check|memo|date|sum|balance|payment|tax|filing|federal|state|local|information|record|official|internal|copy|irs|n\/a|none|taxpayer|employee|recipient|your|instructions)$/i;
/** Canonical payee / "Prepared for" name extractor shared by spatial, tokenClass, and witnessChecks. */
export function extractPayeeOrPreparedNameRange(text: string): { readonly start: number; readonly end: number; readonly value: string } | null {
  for (const m of text.matchAll(PAYEE_LEAD_RE)) {
    const start = (m.index ?? 0) + m[0].length;
    const rest = text.slice(start);
    const words: { readonly word: string; readonly end: number }[] = [];
    const wordRe = /([^\s,;:|—$]+)/g;
    let wm: RegExpExecArray | null;
    while ((wm = wordRe.exec(rest)) !== null) {
      const raw = wm[1]!;
      const clean = raw.replace(/[.,;:]+$/, '');
      if (words.length >= 4 || /^\d|\$/.test(raw) || PAYEE_STOP_WORD_RE.test(clean)) break;
      const isNameWord = /^[A-Z][a-zA-Z'’-]{1,28}$/.test(clean) || (words.length >= 1 && /^[A-Z]\.?$/.test(raw)) || (words.length >= 2 && /^(?:Jr|Sr|II|III|IV|V)\.?$/i.test(raw));
      if (!isNameWord) break;
      words.push({ word: raw, end: wm.index + raw.length });
      if (words.length >= 2 && /^(?:Jr|Sr|II|III|IV|V)\.?$/i.test(raw)) break;
    }
    if (words.length >= 2) {
      const end = start + words[words.length - 1]!.end;
      const value = text.slice(start, end).replace(/[.,;:]+$/, '').trim();
      if (value.length >= 3) return { start, end: start + value.length, value };
    }
  }
  return null;
}
