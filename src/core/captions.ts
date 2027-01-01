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

/** Comprehensive USPS Publication 28 C1 street suffixes (single canonical owner across captions, spatial, ner, tokenClass, witnessChecks). */
export const STREET_SUFFIX_WORD_RE =
  /^(?:st|street|streets|ave|avenue|avenues|blvd|boulevard|rd|road|roads|dr|drive|drives|ln|lane|lanes|way|ways|ct|court|courts|pl|place|places|plz|plaza|cir|circle|circles|pkwy|parkway|ter|terrace|trl|trail|trails|hwy|highway|broadway|turnpike|pike|sq|square|squares|loop|aly|alley|pass|row|run|xing|crossing|prairie|rapid|rapids|branch|ranch|valley|valleys|summit|ridge|ridges|bridge|bridges|fort|forge|forges|forest|island|islands|mission|cliff|cliffs|inlet|glen|glens|brook|brooks|creek|creeks|meadow|meadows|heights|hill|hills|park|parks|point|points|spring|springs|station|view|views|village|vista|walk|well|wells|woods|estate|estates|field|fields|flat|flats|garden|gardens|grove|groves|harbor|haven|hollow|junction|knoll|knolls|lake|lakes|landing|lodge|manor|mill|mills|mount|orchard|oval|overpass|path|penthouse|pine|pines|plain|plains|port|rest|river|route|shoal|shore|shores|skyway|spur|stream|trace|track|tunnel|union|viaduct)$/i;

/** Canonical personal-role vocabulary shared across patterns, tokenClass, and witnessChecks (independent of EIN policy). */
export const PERSON_ROLE_WORD_RE =
  /\b(?:employee|recipient|taxpayer|contractor|partner|shareholder|patient|participant|beneficiary|borrower|student|dependent|spouse|worker|member|client|customer|subscriber|payee|owner|trustee|insured|debtor|applicant|claimant|annuitant|policyholder|guardian|tenant|retiree|decedent|donor|transferor|winner|preparer|co-?borrower|co-?applicant)(?:['’]s|s)?\b/i;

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
export const FORM_1040_AGE_BOILERPLATE_RE = /\b(?:(?:were|was)\s+)?born\s+before\s+january(?:\s+2,?)?\s+(?:19|20)\d{2}\b/i;
export const OFFICIAL_IRS_PAGE_RE = /\b(?:omb\s+no\.?\s*1545-|department\s+of\s+the\s+treasury|internal\s+revenue\s+service|www\.irs\.gov\/|cat\.?\s*no\.?\s*\d{5}[a-z]|form\s+1040\s*\(\d{4}\)\s*page\s+2)\b/i;
export function hasRealBirthCue(text: string): boolean {
  return BIRTH_CUE_RE.test(text) && !FORM_1040_AGE_BOILERPLATE_RE.test(text);
}
export const OMB_LINE_RE = /\bomb\b/i;
export const EMPLOYER_STATE_ID_LINE_RE = /\bemployer(?:['’]s|s)?\s+state\s+id(?:\s+(?:number|no\.?|#))?\b|\bbox\s*15\b/i;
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
export const NON_INLINE_ACCOUNT_WORDS: ReadonlySet<string> = new Set([
  'number', 'account', 'balance', 'summary', 'statement', 'total', 'type', 'see',
  'instructions', 'holder', 'owner', 'name', 'date', 'none', 'n/a', 'individual', 'joint',
]);

const LEGAL_ENTITY_SUFFIX_RE =
  /\b(?:inc\.?|incorporated|llc|l\.l\.c\.?|llp|l\.l\.p\.?|l\.p\.?|corp\.?|corporation|ltd\.?|limited|plc|n\.a\.|f\.s\.b\.|co\.?,?\s*inc\.?|company|systems|technologies|services|securities|brokerage|bank|credit\s+union|investments|advisors|partners|holdings|group|capital|insurance|lending|mortgage|financial|savings|consulting|association|university|college|hospital|department|revenue|treasury)\b/i;
const RECIPIENT_SAFE_ENTITY_SUFFIX_RE =
  /\b(?:inc\.?|incorporated|l\.?\s*l\.?\s*c\.?|l\.?\s*l\.?\s*p\.?|p\.?\s*l\.?\s*l\.?\s*c\.?|corp\.?|corporation|ltd\.?|limited|p\.?\s*l\.?\s*c\.?|n\.\s*a\.|f\.?\s*s\.?\s*b\.?|p\.\s*c\.|l\.\s*p\.|&\s*co\.?|&\s*company|credit\s+union|national\s+bank|savings\s+bank|trust\s+company|bank\s+of\s+[a-z]+|securities|brokerage|investments|advisors|advisers|mortgage|insurance|technologies|systems|solutions|company|university|college|hospital|department|revenue|treasury)\b/i;
export const TRAILING_LEGAL_ENTITY_TOKEN_RE =
  /^(?:l\.?\s*l\.?\s*c\.?|l\.?\s*l\.?\s*p\.?|p\.?\s*l\.?\s*l\.?\s*c\.?|inc\.?|incorporated|corp\.?|corporation|ltd\.?|limited|p\.?\s*l\.?\s*c\.?|f\.?\s*s\.?\s*b\.?|n\.\s*a\.|p\.\s*c\.|l\.\s*p\.|&\s*co\.?)$/i;

export const EXPLICIT_PAYEE_ANCHOR_RE =
  /\b(?:pay(?:able)?\s+to(?:\s+the\s+order\s+of)?|to\s+the\s+order\s+of|prepared\s+for|payee)\b|^\s*order\s+of\b/i;
export const EXPLICIT_ACCOUNT_BOX_HDR_RE =
  /\b(?:account\s*(?:number|no\.?|id|#)|acct\.?\s*(?:number|no\.?|#)|a\/c\s*(?:no\.?|#)|control\s*(?:number|no\.?)|customer\s*(?:number|no\.?|id|#)|client\s*id|member\s*id|loan\s*(?:number|no\.?|#)|policy\s*(?:number|no\.?|#))\b/i;
export const EXPLICIT_NAME_COL_HDR_RE =
  /\b(?:(?:your|spouse['’]?s?|employee['’]?s?|recipient['’]?s?|taxpayer['’]?s?|borrower['’]?s?)\s+)?(?:first\s+name(?:\s+and\s+(?:middle\s+)?initial)?|last\s+name|surname)\b/i;
export const DEPENDENT_GRID_NAME_ROW_RE = /^\s*(?:\(see\s+instructions\)\s*)?\([12]\)\s*(?:first|last)\s+name\b/i;
export const FILING_STATUS_NAME_CUE_RE =
  /\b(?:if\s+the\s+qualifying\s+person\s+is\s+a\s+child\s+but\s+not\s+your\s+dependent|and\s+full\s+name\s+here|attach\s+statement\s+if\s+required\))\s*:/i;
export const FILING_STATUS_STACKED_NAME_CUE_RE =
  /\bif\s+the\s+qualifying\s+person\s+is\s+a\s+child\s+but\s+not\s+your\s+dependent\s*:/i;
export const APT_NO_HDR_RE = /\b(?:apt\.?|apartment|unit)\s*(?:no\.?|number|#)\b/i;
export const PIN_HDR_RE =
  /\b(?:(?:identity\s+)?protection\s+pin|personal\s+identification(?:\s+number\s*\(\s*pin\s*\))?|number\s*\(\s*pin\s*\)|ip\s+pin)\b/i;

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

export function hasLegalEntitySuffixSimple(text: string, isRecipientAnchored = false): boolean {
  return isRecipientAnchored ? RECIPIENT_SAFE_ENTITY_SUFFIX_RE.test(text) : LEGAL_ENTITY_SUFFIX_RE.test(text);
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

const PAYEE_LEAD_RE = /(?:\b(?:prepared\s+for|pay(?:able)?\s+to(?:\s+the\s+order\s+of)?|to\s+the\s+order\s+of|payee)|^\s*order\s+of)\s*[:#–—-]?\s+/gi;
const PAYEE_TRAIL_STOP_RE = /(?:\s+(?:in\s+the\s+amount\s+of|for\s+the\s+sum\s+of|in|of|for|by|on|at|to|the|or|and|&|usd|us\$|total|amount|dollars?|check|memo|date|sum|balance|payment|exactly|only)\.?)+$/i;
const PAYEE_BOILERPLATE_ONLY_RE = /^(?:n\/a|none|the\s+order\s+of|order\s+of|taxpayer|employee|recipient|your|instructions|see\s+instructions|information|record|official|internal|copy|irs|federal|state|local|tax|filing|total|amount|dollars?|usd|us\$|exactly|cash|bearer)$/i;
const PAYEE_SPAN_BOUNDARY_RE = /(?:\s+(?:in\s+the\s+amount\s+of|for\s+the\s+sum\s+of)\b|\s+(?:usd|us\$)(?=\s|$|\d)|\s+(?:ssn|tin|ein|ptin|dob|phone|email|account|acct|amount|total)\s*[:#]|\s*[-−–—(]\s*(?=[\$\d]|usd\b|us\$)|[\$\d;|—]|\s*:\s*(?=[\$\d]))/i;

function trimPayeeCandidate(raw: string): string {
  const stripTrail = (v: string): string => v.replace(/[,;:\s–—-]+$/, '').replace(/(?<!\b\p{L})\.+$/u, '').trim();
  let s = stripTrail(raw);
  for (let k = 0; k < 3; k += 1) {
    const next = stripTrail(s.replace(PAYEE_TRAIL_STOP_RE, ''));
    if (next === s) break;
    s = next;
  }
  return s;
}

/** Truncates an inline role-labelled name RHS (`Payee: Hope Banks $1,250.00`) before monetary/field boundaries. */
export function trimInlineRoleNameRhs(raw: string): string {
  const bIdx = raw.search(PAYEE_SPAN_BOUNDARY_RE);
  const sliced = bIdx >= 0 ? raw.slice(0, bIdx) : raw;
  return trimPayeeCandidate(sliced);
}

export function extractFilingStatusNameRange(text: string): { readonly start: number; readonly end: number; readonly value: string } | null {
  const fm = FILING_STATUS_NAME_CUE_RE.exec(text);
  if (fm === null) return null;
  const rhs = trimInlineRoleNameRhs(text.slice(fm.index + fm[0].length).trimStart());
  if (rhs.length < 2 || !/[A-Za-z]{2,}/.test(rhs) || isRedactedMarker(rhs)) return null;
  const start = text.indexOf(rhs, fm.index + fm[0].length);
  return start >= 0 ? { start, end: start + rhs.length, value: rhs } : null;
}

export function isExplicitNameColToken(args: {
  readonly raw: string;
  readonly clean: string;
  readonly segText: string;
  readonly lineText: string;
  readonly aboveCap: string;
  readonly isPastLineStart: boolean;
}): boolean {
  const { raw, clean, segText, lineText, aboveCap, isPastLineStart } = args;
  if (isRedactedMarker(raw) || !/^[\p{L}](?:[\p{L}'’.-]*)?$/u.test(clean)) return false;
  if (EXPLICIT_NAME_COL_HDR_RE.test(aboveCap) && !DEPENDENT_GRID_NAME_ROW_RE.test(aboveCap) && !EXPLICIT_NAME_COL_HDR_RE.test(segText) && !/^\d+\s+/.test(segText.trim()) && !/^[a-z]\s+(?:employee|control|employer)/i.test(segText.trim()) && !/^(?:home\s+address|street\s+address|city|state|zip|if\s+joint|social\s+security|dependents?|suff\.?)/i.test(segText.trim())) return true;
  return DEPENDENT_GRID_NAME_ROW_RE.test(lineText) && !DEPENDENT_GRID_NAME_ROW_RE.test(segText) && isPastLineStart;
}

/** Recognizes alphabetic-only or low-digit account codes directly below an explicit Account Number box. */
export function isAnchoredAccountCodeToken(raw: string, allowMixedAlpha = false): boolean {
  const trimmed = raw.trim().replace(/^[,;:()[\]]+|[,;:()[\]]+$/g, '');
  if (trimmed.length < 4 || trimmed.length > 28 || isRedactedMarker(trimmed)) return false;
  if (/^\(?[-−+]?\$/.test(trimmed) || /^(?:19|20)\d{2}$/.test(trimmed)) return false;
  if (/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/.test(trimmed) || /^\d{4}[/-]\d{1,2}[/-]\d{1,2}$/.test(trimmed)) return false;
  if (/^\(?[-−+]?\d{1,3}(?:,\d{3})+(?:\.\d{1,4})?%?\)?$/.test(trimmed) || /^\(?[-−+]?\d+\.\d{1,4}%?\)?$/.test(trimmed)) return false;
  if (!/^[A-Z0-9*•●#X][A-Z0-9*•●#X/_-]{3,27}$/i.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  if (NON_INLINE_ACCOUNT_WORDS.has(lower) || TAX_BOILERPLATE_WORDS.has(lower) || US_STATE_CODES.has(trimmed) || IRS_FORM_TOKEN_RE.test(trimmed)) return false;
  if (/^(?:form|copy|rev\.?|cat\.?|www\.|irs|dept|department|treasury|internal|revenue|service|keep|for|your|records|instructions|see|fatca|requirement|state|local|federal|tax|withheld|income|interest|dividends|bond|cusip|total|amount|checking|savings|individual|joint|primary|secondary|personal|business|corporate|direct|deposit)$/i.test(lower)) return false;
  if (/[\d*•●#]/.test(trimmed)) return true;
  return allowMixedAlpha ? /^[A-Za-z][A-Za-z_-]{3,27}$/.test(trimmed) : /^[A-Z][A-Z_-]{3,27}$/.test(trimmed);
}

export function isAptNoValueToken(raw: string, clean: string, aboveCap: string, isAddrCapInstr: boolean): boolean {
  return APT_NO_HDR_RE.test(aboveCap) && !isAddrCapInstr && !isRedactedMarker(raw) && /^[#]?[A-Za-z0-9][A-Za-z0-9/-]{0,12}$/.test(clean) && !/^\d{5}$/.test(clean);
}

export function isAnchoredPinToken(clean: string, segTokStrs: readonly string[], hasPinHdr: boolean, isComb: boolean): boolean {
  if (!hasPinHdr || !/^\d{1,6}$/.test(clean)) return false;
  if (/^\d{5,6}$/.test(clean) || isComb) return true;
  const len = segTokStrs.filter((s) => /^\d{1,2}$/.test(s.trim())).map((s) => s.trim()).join('').length;
  return len === 5 || len === 6;
}

function isPlausiblePayeeValue(value: string, allowShort = false): boolean {
  if (isRedactedMarker(value) || PAYEE_BOILERPLATE_ONLY_RE.test(value) || /\d/.test(value)) return false;
  if (/^(?:the|this|that|these|your|our|any|all|for|from|with|see|attach|file|enter)\s+/i.test(value)) return false;
  if (allowShort) {
    if (value.length < 2) return false;
    if (/^(?:to|of|in|on|at|by|or|if|as|is|be|no|na)$/.test(value)) return false;
    return (value.match(/\p{L}/gu) ?? []).length >= 2;
  }
  return value.length >= 3 && /[A-Za-z]{2,}/.test(value);
}

/** Whole-span payee / "Prepared for" / "TO THE ORDER OF" extractor shared by spatial, tokenClass, and witnessChecks. */
export function extractPayeeOrPreparedNameRange(text: string): { readonly start: number; readonly end: number; readonly value: string } | null {
  for (const m of text.matchAll(PAYEE_LEAD_RE)) {
    const start = (m.index ?? 0) + m[0].length;
    const rest = text.slice(start);
    const bIdx = rest.search(PAYEE_SPAN_BOUNDARY_RE);
    const rawSlice = bIdx >= 0 ? rest.slice(0, bIdx) : rest;
    const value = trimPayeeCandidate(rawSlice);
    if (isPlausiblePayeeValue(value, true)) return { start, end: start + value.length, value };
  }
  return null;
}

/** Extracts the leading non-numeric payee/person name span on a stacked row before an optional `$`/`USD`/bare amount. */
export function extractLeadingPayeeNamePrefix(
  text: string,
  explicitPayeeAnchor = false,
): { readonly start: number; readonly end: number; readonly value: string } | null {
  const leadSpaces = text.length - text.trimStart().length;
  const trimmed = text.slice(leadSpaces);
  if (trimmed.length < (explicitPayeeAnchor ? 2 : 3) || isRedactedMarker(trimmed) || isPureCityStateZip(trimmed)) return null;
  if (/^\s*(?:\d|\$|us\$|usd\b|\(|\[)/i.test(trimmed)) return null;
  const bIdx = trimmed.search(PAYEE_SPAN_BOUNDARY_RE);
  const rawSlice = bIdx >= 0 ? trimmed.slice(0, bIdx) : trimmed;
  const value = trimPayeeCandidate(rawSlice);
  if (!isPlausiblePayeeValue(value, explicitPayeeAnchor)) return null;
  const headForCase = value.replace(/^(?:&|and|or|c\/o|dba)\s+/i, '');
  if (explicitPayeeAnchor) {
    if (!/^\p{L}/u.test(headForCase)) return null;
  } else if (!/^\p{Lu}/u.test(headForCase) && !/^(?:de|la|del|van|von|di|da|mc|mac|o')\s+\p{Lu}/iu.test(headForCase)) return null;
  if (/[□☐☑]|[:#]/.test(value)) return null;
  if (explicitPayeeAnchor) {
    if (/^(?:see\s+instructions|home\s+address|street\s+address|social\s+security|mailing\s+address|city,?\s+town|zip\s+code|form\s+\d|box\s+\d|line\s+\d)/i.test(value)) return null;
    return { start: leadSpaces, end: leadSpaces + value.length, value };
  }
  if (/\b(?:at\s+any\s+time|if\s+treating|if\s+you\s+checked|if\s+more|than\s+four|digital\s+assets|did\s+you|entire\s+tax\s+year)\b/i.test(value)) return null;
  if (value.split(/\s+/).filter((w) => /^[a-z]{3,}$/.test(w) && !/^(?:and|van|von|del|der|den|de|la|di|da|dos|das|mac|ben|bin)$/.test(w)).length >= 2) return null;
  if (/\b(?:tin|ssn|ein|name|address|home|mailing|residential|residence|number|no\.?|id|borrower|employee|recipient|lender|payer|employer|taxpayer|worker|participant|contractor|partner|shareholder|beneficiary|patient|subscriber|member|client|customer|dependent|spouse|trustee|owner|debtor|insured|payee|holder|social\s+security|zip|city|state|wages|tax|withheld|withholding|interest|income|dividends|compensation|premium|proceeds|gain|loss|deduction|contribution|benefit|tips?|payment|distribution|credit|federal|local|exempt|foreign|mortgage|tuition|rent|royalties|other|form|copy|instructions|born|before|january|penalties|perjury|signature|use|only|preparer|self-employed|disabled|student|mfs|hoh|apart|because|underpayment|results|nondeductible|boxes?|refund|blind|qualifying|attach|sch\.?|eic)\b/i.test(value)) return null;
  if (isTaxFormBoilerplate(value) && !/^[A-Z][a-zA-Z'’-]+(?:\s+[A-Z][a-zA-Z'’-]+){1,3}$/.test(value)) return null;
  return { start: leadSpaces, end: leadSpaces + value.length, value };
}

/** True iff a non-digit token is plain English prose or standard IRS template typography (em-dash compounds, footnotes, bullets, edge punct). */
export function isPlainProseOrIrsPunct(raw: string, clean: string, segText: string): boolean {
  const r = raw.trim();
  if (r === '•' && !/[•●*]{2}|\d/.test(segText.replace(/\$[\d,]+(?:\.\d{2})?/g, ''))) return true;
  if (/^\*[A-Za-z][A-Za-z'’.-]{1,28}:?$|^[A-Za-z][A-Za-z'’./()-]{1,28}\*$/.test(r)) return true;
  if (RAW_MASK_GLYPH_RE.test(r)) return false;
  const stripped = clean.replace(/^[.,;:?!()[\]"'‘’“”/—–-]+|[.,;:?!()[\]"'‘’“”/—–-]+$/g, '');
  if (stripped.length === 0 || PUNCT_ONLY_RE.test(stripped)) return true;
  if (/^\([a-z]\)\.?$/i.test(r)) return true;
  const parts = stripped.split(/[—–/]+/).filter((p) => p.length > 0);
  if (parts.length === 0) return false;
  if (parts.every((p) => PLAIN_PROSE_WORD_RE.test(p) || /^[A-Za-z]$/.test(p)) && !/^X{3,}$/i.test(stripped) && !/^[A-Z]{2,}-[A-Z]{2,}$/.test(stripped)) {
    return true;
  }
  return false;
}

const OFFICIAL_IRS_FORM_CODE_RE = /^(?:1099-[A-Z]{1,4}|1098(?:-[A-Z])?|1040(?:-[A-Z]+)?|8995-A|1-A|12A|8814|4972|8812|2441|8839|8919|8863|8888|1099|W-?2[CG]?|301\.9100-2)$/i;
const IRS_LINE_BOX_CODE_RE = /^(?:[1-9]|[1-3]\d)[a-z]?$/i;
const IRS_SUBLINE_COL_TOK_RE = /^(?:[0-9]|[1-3]\d)[a-z]?$|^[A-Za-z]$|^\$$/i;

/** True iff a numeric/alphanumeric token on an official IRS form is unmistakably structural template syntax, a form/line code, a calendar year, or a 1040 whole-dollar line amount. */
export function isOfficialIrsStructuralNum(args: {
  readonly raw: string;
  readonly clean: string;
  readonly prevWord: string;
  readonly nextWord: string;
  readonly segText: string;
  readonly lineText: string;
  readonly aboveCap: string;
  readonly pageIsIrs: boolean;
  readonly segHasIdCue: boolean;
  readonly aboveHasIdCue: boolean;
  readonly segHasBirthCue?: boolean;
  readonly pageHasBirthCue?: boolean;
}): boolean {
  const { raw, clean, prevWord, nextWord, segText, lineText, aboveCap, pageIsIrs, segHasIdCue, aboveHasIdCue, segHasBirthCue = false, pageHasBirthCue = false } = args;
  const cNoDot = clean.replace(/[.,;]+$/, '');
  if (/^-0-\.?$/.test(raw.trim())) return true;
  if (FORM_1040_AGE_BOILERPLATE_RE.test(lineText) && /^(?:2|(?:19|20)\d{2})$/.test(cNoDot)) return true;
  if (/^(?:1[0-9]|2[0-9]|3[0-5])$/.test(cNoDot) && (/\bcalendar\s+year\b/i.test(aboveCap) || /\b(?:calendar\s+year|for\s+the\s+year|ending)\b/i.test(lineText) || /^(?:20|2[0-9])$/.test(prevWord) || /^(?:2[0-9]|3[0-5])$/.test(nextWord))) return true;
  if (/^\d{1,2}$/.test(cNoDot) && (/\bnumber\s+of\s+properties\b/i.test(aboveCap) || /^months?$|^years?$/i.test(nextWord))) return true;
  if (/^\d{1,6}$/.test(cNoDot) && /^sh\.?$|^shares?$/i.test(nextWord)) return true;
  if (/^\d{1,2}[–-]?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\.?$/i.test(cNoDot)) return true;
  if (/^\d{1,2}$/.test(cNoDot) && /(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\.?$/i.test(prevWord) && /\b(?:for\s+the\s+year|tax\s+year|jan\.)\b/i.test(lineText)) return true;
  if (!pageIsIrs) return false;
  if (TAX_YEAR_RE.test(cNoDot) && !segHasBirthCue && !pageHasBirthCue && ((!segHasIdCue && !aboveHasIdCue) || /\bestimated\s+tax\b/i.test(lineText))) return true;
  if (/^\([1-9]\)$/.test(raw.trim())) return true;
  if (/^[1-4]$/.test(cNoDot) && !segHasIdCue && !aboveHasIdCue && /\b(?:rollover|qcd|hfd|pso|8814|4972|check\s+if|dependents?)\b/i.test(lineText)) return true;
  if (OFFICIAL_IRS_FORM_CODE_RE.test(cNoDot) && (!segHasIdCue || (/^12A$/i.test(cNoDot) && /^no\.?$/i.test(prevWord) && !/\b(?:apt|apartment|unit)\b/i.test(lineText))) && !APT_NO_HDR_RE.test(aboveCap)) return true;
  if (/^\d{5}[A-Z]$/i.test(cNoDot) && /\bcat\.?\s*no\.?\b/i.test(lineText)) return true;
  if (/^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(cNoDot) && /\bcreated\b/i.test(lineText)) return true;
  if (/^\d{5}$/.test(cNoDot) && (/\bzip\s+code\b/i.test(aboveCap) || /\b[A-Z]{2}\s+\d{5}\b/.test(lineText)) && !segHasIdCue) return true;
  if (TAX_YEAR_RE.test(cNoDot + nextWord.replace(/[.,;]+$/, '')) || TAX_YEAR_RE.test(prevWord.replace(/[.,;]+$/, '') + cNoDot)) return true;
  if (/^[0-9]$/.test(cNoDot) && !segHasIdCue && !aboveHasIdCue && !segHasBirthCue && !pageHasBirthCue && lineText.trim().split(/\s+/).length >= 4 && lineText.trim().split(/\s+/).every((w) => IRS_SUBLINE_COL_TOK_RE.test(w.replace(/[.,;]+$/, '')))) return true;
  if (IRS_LINE_BOX_CODE_RE.test(cNoDot) && !segHasIdCue && !APT_NO_HDR_RE.test(aboveCap) && (!aboveHasIdCue || (/^(?:amount|subtract|add|enter|total|estimated)$/i.test(nextWord) && /\.\s*\.\s*\./.test(lineText)))) {
    if (/^(?:12[a-e]|1[a-z]|[2-7][ab]|8b|11[ab]|13[ab]|25[a-d])$/i.test(cNoDot)) return true;
    if (/^(?:boxes?|lines?|columns?|column|through|and|or|dependent|form\(s\)|forms?|schedule|part|copy|box|line|to)$/i.test(prevWord)) return true;
    if (/^(?:locality|wages|tips|federal|state|local|mortgage|points|outstanding|number|address|nonemployee|ordinary|qualified|interest|dividends|tax|credits|deduction|income|payments|refund|amount|totals?|subtract|add|enter|check|other|additional|adjustments|capital|see|through|and|or|\([a-h]\))$/i.test(nextWord)) return true;
    if (/\.\s*\.\s*\./.test(lineText) || /\b(?:box|boxes|line|lines|schedule|form\s+1040|form\s+8949|form\s+w-?2|form\s+1098|form\s+1099)\b/i.test(lineText)) return true;
    if (segText.trim() === cNoDot && /^(?:[1-9]|1\d|2\d|3\d)$/.test(cNoDot)) return true;
    if (!segHasBirthCue && !pageHasBirthCue && segText.trim().split(/\s+/).every((w) => /^(?:[0-9]|[1-3]\d)[a-z]?$|^[A-Za-z]$|^\$$/i.test(w.replace(/[.,;]+$/, '')))) return true;
    if (lineText.trim().endsWith(cNoDot) && /\b(?:check\s+here|estimated\s+tax|earned\s+income|payments?|see\s+instructions|form\s+1040|you\s+owe|tax\s+penalty|applied\s+to|return|from\s+form|subtract|add\s+lines)\b/i.test(lineText)) return true;
    if (prevWord.length === 0 && /^(?:\(?[-−+]?\$?(?:\d{1,3}(?:,\d{3})+(?:\.\d{2})?|\d+\.\d{2})\)?|-0-|\d{1,6})$/.test(nextWord) && (new RegExp(`\\b${cNoDot}\\b[\\s\\S]+\\b${cNoDot}\\b`, 'i').test(lineText) || /\b(?:tax\s*\(see\s+instructions\)|check\s+if\s+any\s+from\s+form\(s\))\b/i.test(lineText))) return true;
  }
  if (/^\d{1,7}$/.test(cNoDot) && !segHasIdCue && !aboveHasIdCue && !APT_NO_HDR_RE.test(aboveCap) && (/\.\s*\.\s*\./.test(lineText) || /\b(?:tax\s*\(see\s+instructions\)|check\s+if\s+any\s+from\s+form\(s\))\b/i.test(lineText)) && (IRS_LINE_BOX_CODE_RE.test(prevWord.replace(/[.,;]+$/, '')) || new RegExp(`\\b(?:[1-9]|[1-3]\\d)[a-z]?\\s+${cNoDot}\\b`).test(lineText))) return true;
  if (/^(?:1|12)$/.test(cNoDot) && !segHasIdCue && !aboveHasIdCue && /\b(?:someone\s+can\s+claim|form\s+8863|standard\s+deduction|number\s+of\s+properties)\b/i.test(lineText + ' ' + aboveCap)) return true;
  return false;
}
