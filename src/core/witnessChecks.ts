import {
  BIRTH_CUE_RE, EMPLOYER_STATE_ID_LINE_RE, FINANCIAL_DATE_ROW_RE, INLINE_ACCOUNT_RE, INLINE_DOB_RE,
  INLINE_PHONE_RE, INLINE_PREPARED_FOR_RE, INLINE_SSN_RE, IRS_FORM_TOKEN_RE, MASKED_ALL_X_RE,
  MONTH_NAME_RE, NON_ACCOUNT_CODE_PREFIX_RE, NON_INLINE_ACCOUNT_WORDS, NUMBER_WORD_RE, NUMERIC_IRS_FORM_RE,
  OMB_LINE_RE, PLAIN_PROSE_WORD_RE, PO_OR_UNIT_PREFIX_RE, PUNCT_ONLY_RE, RAW_MASK_GLYPH_RE,
  SEGMENT_IDENTIFIER_CUE_RE, STREET_DIRECTIONAL_RE, STREET_ORDINAL_RE, STREET_SUFFIX_WORD_RE,
  TAX_BOILERPLATE_WORDS, TAX_YEAR_RE, US_STATE_CODES, US_STATE_NAMES, hasLegalEntitySuffixSimple,
  isRedactedMarker, isValidAbaRouting, isValidCusip, isValidIban, isValidIsin,
  normalizeTextDashesAndMasks,
} from './captions.ts';
import { columnCaptionAbove, groupTokensIntoLines, readingGapBetweenTokens, splitLineIntoSegments, type TextLine } from './geometry.ts';
import type { PageData, PageToken, RedactionCategory } from './types.ts';

/** Independent output-only witness scanner (NEVER imports tokenClass/disclosurePolicy/input detectors). */

export interface WitnessTokenFinding { readonly tokenIndex: number; readonly token: PageToken; readonly category: RedactionCategory; readonly reason: string; }

export interface WitnessScanResult { readonly findings: readonly WitnessTokenFinding[]; readonly ambiguousCount: number; readonly ambiguousReasons: readonly string[]; }

const DOLLAR_RE = /^\(?[-−+]?(?:US)?\$?(?:\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+\.\d{2})\)?$|^\(?[-−+]?(?:US)?\$\d+(?:\.\d{1,2})?\)?$|^(?:US)?\$(?:[-−+]|\()(?:\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\)?$|^(?:US)?\$?(?:\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+\.\d{2})[-−]$|^(?:US)?\$\d+(?:\.\d{1,2})?[-−]$/i;
const OCR_S_DOLLAR_RE = /^\(?[-+]?S\d{1,3}(?:,\d{3})+\.\d{2}\)?$/;
const LABELED_DOLLAR_RE = /^[A-Za-z][A-Za-z0-9._-]{0,18}:\(?[-+]?\$(?:\d{1,3}(?:,\d{3})*|\d+)(?:\.\d{1,2})?\)?$/;
const PERCENT_RE = /^[-+]?\d+(?:\.\d+)?%$/;
const DECIMAL_QTY_RE = /^[-+]?\d{1,3}(?:,\d{3})*\.\d{3,8}$|^\d+\.\d{3,8}$/;
const DATE_NUMERIC_RE =
  /^(?:0?[1-9]|1[0-2])[/-](?:0?[1-9]|[12]\d|3[01])[/-](?:\d{2}|\d{4})$|^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;

const SSN_RE = /^\d{3}[-.]\d{2}[-.]\d{4}$/;
const SSN_FRAG_RE = /^\d{3}-\d{2}-$|^\d{3}-\d{2}$/;
const MASKED_SSN_RE = /^(?:X{3}[-.]?X{2}[-.]?(?:X{0,3}\d{1,4})|X{5,8}\d{1,4})$/i;
const EIN_RE = /^\d{2}-\d{7}$/;
const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const PHONE_RE = /^(?:\+?1[-.]?)?\(\d{3}\)[-.]?\d{3}[-.]\d{4}$|^(?:\+?1[-.])?[2-9]\d{2}[-.][2-9]\d{2}[-.]\d{4}$/;
const PTIN_RE = /^P\d{8}$/;
const STRUCT_ID_RE = /^[A-Z]{2,5}-\d{3,6}(?:-[A-Z0-9]{2,6})?$/;
const ALPHA_ID_RE = /^[A-Z]{1,4}\d{5,12}$/;
const ZIP5_RE = /^\d{5}$/;
const ZIP_PLUS4_RE = /^\d{5}-\d{4}$/;
const ZIP_EXT_RE = /^-\d{4}$/;
const BOX_CODE_RE = /^(?:\d{1,2}[a-g]?|\d{1,2}[A-G]?)$/;
const PAGE_GLUED_RE = /^(?:page\d{1,3}|of\d{1,3})$/i;
const FORM_GLUED_RE = /^form[.\s-]?(?:w-?2[cg]?|w-?4|w-?9|1099-[a-z]{1,4}|1098(?:-[a-z])?|1095-[a-c]|1040(?:-[a-z]+)?|1042-s|8949|5498(?:-sa)?|k-1)$/i;
const UNIT_ALNUM_RE = /^(?:\d{1,3}[A-Za-z]|[A-Za-z]\d{1,3})$/;

const PERSON_ROLE_WORD_RE = /\b(?:employee|recipient|taxpayer|contractor|partner|shareholder|patient|participant|beneficiary|borrower|student|dependent|spouse|worker|member|client|customer|subscriber|debtor|winner|policyholder|transferor|donor|insured|owner|trustee|proprietor|grantor|fiduciary|payee|individual)(?:['’]s|s)?\b/i;
const EMPLOYER_EIN_CTX_RE = /\b(?:employer|payer|filer|lender|issuer|partnership|corporation|withholding\s+agent|plan\s+administrator|mortgagee|creditor)(?:['’]s|s)?\s+(?:fed(?:eral)?\s+)?(?:tin|ein|[i1l]d(?:entification)?(?:\s*(?:number|no\.?|#))?)(?:\s*\(\s*ein\s*\)?|\b)/i;
const STANDALONE_FED_EIN_RE = /^\s*(?:(?:box\s+)?[a-f][.:]?\s+)?(?:fed(?:eral)?\s*(?:id(?:entification)?(?:\s*(?:number|no\.?|#))?|ein)|ein)(?:\s*[:#])?\s*$/i;
const STRUCTURAL_NON_ID_MASK_RE = /\b(?:omb\s+(?:no\.?|number|#)|cat\.?\s*no\.?|form\s+(?:no\.?|number|#|id)|(?:page|copy|box|line|part|schedule|section|sec\.?|item)\s+(?:no\.?|number|#|id|code)|(?:cusip|isin)\s*(?:no\.?|number|#|id)?|(?:total\s+)?(?:number|no\.?)\s+of\s+[a-z]+(?:\s+[a-z]+){0,3}|(?:zip(?:\s*\+\s*4)?|area|country|state|distribution|tax|currency|transaction|security|asset)\s+code|code\s+[a-z]{1,2}\b|12[a-d]\s+code|yes\s*[/,]?\s*no\b)\b/gi;
const KNOWN_ISSUER_INSTITUTION_RE = /^(?:edward\s+jones|charles\s+schwab|fidelity|vanguard|morgan\s+stanley|goldman\s+sachs|merrill\s+lynch|jpmorgan|wells\s+fargo|bank\s+of\s+america|citibank|e\*?trade|robinhood|betterment|wealthfront|raymond\s+james|ameriprise)(?:\s+[&a-z.,]+){0,3}$/i;
const NON_EMPLOYER_ID_LABEL_RE = /\b(?:(?:employee|participant|worker|member|client|patient|student|subscriber|beneficiary|contractor|partner|shareholder|user|staff|personnel|customer|account|acct|emp|cust|part|payroll|badge|clock|taxpayer|recipient|borrower|vendor)id|id(?:entification(?:\s*(?:number|no\.?|#))?|entifier)?|ein|tin|ssn|itin|pin|nbr\.?|nos?\.?|num(?:ber)?|badge|clock)\b|\b(?:employee|worker|participant|staff|member|client|patient|customer|payroll|contractor)\s+code\b|\b(?:account|acct\.?|a\/c)\s*(?:id|number|no\.?|#)\b|(?:^|\s)#(?=\s|$|:|\d)/i;
const WITNESS_FIN_PROOF_RE = /\b(?:wages|tips|compensation|withheld|withholding|tax|taxes|interest|dividends?|income|amount|amounts|total|totals|subtotal|balance|shares?|units?|qty|quantity|hours?|rate|price|cost|basis|proceeds|gain|loss|fee|fees|dues|premium|benefit|credit|deduction|contribution|payment|distribution|refund|penalty|rent|royalties|value|limit|allowance|percent|ordinary|qualified|gross|net|taxable|exempt|federal|state|local|medicare|social\s+security|mortgage|tuition|loan|rollover|excess|backup|foreign|market|cash|stock|bond|capital|salary|salaries|bonus|bonuses|commission|commissions|overtime|earnings|pension|severance|vacation|reimbursement|regular|base|holiday|sick|pto|stipend|retro|retroactive|incentive|per\s+diem|differential|shift|draw|mileage|housing|relocation|signing|award|rsu|espp|pay|transactions?|paid|received|reported|earned|ytd|fmv|box\s+[0-9a-z]|line\s+[0-9a-z])\b/i;
const maskWitnessNonId = (t: string): string => (PERSON_ROLE_WORD_RE.test(t) ? t : t.replace(new RegExp(EMPLOYER_EIN_CTX_RE.source, 'gi'), (m) => '_'.repeat(m.length))).replace(new RegExp(EMPLOYER_STATE_ID_LINE_RE.source, 'gi'), (m) => '_'.repeat(m.length)).replace(STRUCTURAL_NON_ID_MASK_RE, (m) => '_'.repeat(m.length));
const ACCOUNT_COLON_RE = /\b(?:account|acct\.?|a\/c)\s*[:#]/gi;
const VALUE_PROSE_RE = /\b(?:value|balance|cash|total|amount|equity|net|gross|interest|dividends?|yield|gain|loss|income|fees?|charges?|cost|basis|proceeds)(?:\s+\w+){0,2}\s+(?:of|in|from|for|on|per|by)\b/i;
function lastAccountColonEnd(text: string): number {
  let best = -1;
  for (const m of text.matchAll(ACCOUNT_COLON_RE)) {
    if (!VALUE_PROSE_RE.test(text.slice(Math.max(0, (m.index ?? 0) - 36), m.index ?? 0))) best = Math.max(best, (m.index ?? 0) + m[0].length);
  }
  return best;
}
function lastMatchEnd(re: RegExp, text: string): number {
  let best = -1;
  for (const m of text.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))) best = Math.max(best, (m.index ?? 0) + m[0].length);
  return best;
}
const WITNESS_INLINE_ROLE_NAME_RE = /\b(?:(?:employee|recipient|taxpayer|spouse|dependent|preparer|beneficiary|payee|borrower|participant|student|partner|shareholder|patient|subscriber|member|customer|client|contractor|owner|holder)(?:['’]s|s)?\s+name|spouse|preparer|beneficiary|dependent|borrower|participant|employee|recipient|taxpayer|payee)\s*[:#]\s*([^\n]+)$/i;
const WITNESS_COLONLESS_ROLE_NAME_RE = /\b(?:employee|recipient|taxpayer|spouse|dependent|preparer|beneficiary|payee|borrower|participant|student|partner|shareholder|owner|holder)(?:['’]s|s)?\s+name\s+([\p{L}][\p{L}'’-]+(?:\s+[\p{L}][\p{L}'’-]+){1,3})$/iu;
const WITNESS_STANDALONE_ROLE_RE = /^(?:(?:box\s+)?[a-z0-9]{1,2}[.:]?\s+)?(?:(?:employee|recipient|taxpayer|borrower|participant|payee|student|partner|shareholder|beneficiary|spouse|dependent|patient|subscriber|member|customer|client|contractor|worker|preparer|co-?borrower|co-?applicant|debtor|winner|policyholder|transferor|donor|insured|annuitant|owner|joint\s+owner|applicant|claimant|decedent|trustee|guardian|tenant|retiree|payer\/borrower)(?:['’]s|s)?(?:\s+(?:name|information|details))?|(?:full\s+|legal\s+)?name|(?:payable|pay)\s+to(?:\s+the\s+order\s+of)?|(?:issued|prepared)\s+(?:to|for)|to|[A-Za-z][A-Za-z-]{2,20}(?:['’]s)\s+name)(?:\s*[:#])?$/i;
const EXPLICIT_NON_ISSUER_ADDR_HDR_RE = /\b(?:address(?:\s+or\s+description)?\s+of\s+property\s+securing(?:\s+mortgage)?|property\s+securing(?:\s+mortgage)?|address\s+of\s+property(?!\s+securing\b)|property\s+address|(?:employee|recipient|taxpayer|borrower|home|mailing|residential|residence|street)(?:['’]s|s)?\s+address)\b/i;
const WITNESS_SALUTATION_RE = /(?:^|\s)(?:dear(?:\s+(?:mr\.?|mrs\.?|ms\.?|miss|dr\.?))?|attn\s*:|attention\s*:|hello)\s+([A-Z][\p{L}'’-]{1,28}(?:\s+[A-Z][\p{L}'’-]{1,28})?)/iu;
const ISSUER_HEADER_RE = /\b(?:employer|payer|filer|lender)(?:['’]s|s)?\s+name\b/i;
const IRS_TEMPLATE_TOKEN_RE = /^(?:(?:www\.)?irs\.gov\/form[a-z0-9-]+|(?:1[0-2]|0?[1-9])-(?:19|20)\d{2}|199A|1250|1202|897|28%|2[a-f]|1[a-b])$/i;
const IRS_TEMPLATE_LINE_RE = /\b(?:unrecap\.?\s*sec\.?\s*1250\b|section\s+1202\b|collectibles\s*\(28%\)|section\s+897\b|section\s+199a\b|(?:rev\s*\.?|revised|revision)\s*(?:(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s*[.,]*(?:\s*,)?(?:\s+\d{1,2}\s*,?)?|\d{1,2})[-/\s]+\d{4}\b|(?:www\.)?irs\.gov\/form[a-z0-9-]*\b|cat\.?\s*no(?:\.|\b)|omb(?:\s+(?:no(?:\.|\b)|number\b))?\s*[:#]?\s*1545-\d{4}(?:\s*,\s*1545-\d{4})*\b)/gi;

function stripEdge(s: string): string { return s.trim().replace(/^[,;:()[\]"'‘’“”]+|[,;:()[\]"'‘’“”]+$/g, ''); }
function isItin(d: string): boolean {
  if (d.length !== 9 || !d.startsWith('9')) return false;
  const g = Number.parseInt(d.slice(3, 5), 10);
  return (g >= 50 && g <= 65) || (g >= 70 && g <= 88) || (g >= 90 && g <= 92) || (g >= 94 && g <= 99);
}
function sameSeg(tokens: readonly PageToken[]): boolean {
  for (let i = 1; i < tokens.length; i += 1) if (readingGapBetweenTokens(tokens[i - 1]!, tokens[i]!) > Math.max(tokens[i - 1]!.fontSize * 1.8, 16)) return false;
  return true;
}
function localSegment(lineTokens: readonly PageToken[], idx: number): { readonly segTokens: readonly PageToken[]; readonly localIdx: number } {
  let start = idx, end = idx + 1;
  while (start > 0 && readingGapBetweenTokens(lineTokens[start - 1]!, lineTokens[start]!) <= Math.max(lineTokens[start - 1]!.fontSize * 1.8, 16)) start -= 1;
  while (end < lineTokens.length && readingGapBetweenTokens(lineTokens[end - 1]!, lineTokens[end]!) <= Math.max(lineTokens[end - 1]!.fontSize * 1.8, 16)) end += 1;
  return { segTokens: lineTokens.slice(start, end), localIdx: idx - start };
}
function isStreetRun(segTokens: readonly PageToken[], localIdx: number): boolean {
  const prev = localIdx > 0 ? stripEdge(segTokens[localIdx - 1]!.str) : '';
  if (PO_OR_UNIT_PREFIX_RE.test(prev)) return !(/^FL\.?$/i.test(prev) && ZIP5_RE.test(stripEdge(segTokens[localIdx]!.str)) && isPrecededByState(segTokens, localIdx, false));
  if (localIdx > 0 && /^(?:form|tax|year|schedule|box|line|w-?2|1099|copy|for|in|as|of|page)$/i.test(prev)) return false;
  const after = segTokens.slice(localIdx + 1).map((t) => stripEdge(t.str));
  if (after.length === 0 || !after.some((w) => STREET_SUFFIX_WORD_RE.test(w))) return false;
  const first = after[0] ?? '';
  return STREET_DIRECTIONAL_RE.test(first) || STREET_ORDINAL_RE.test(first) || /^[A-Za-z][A-Za-z.'’-]{1,20}$/.test(first);
}
function isPrecededByState(segTokens: readonly PageToken[], localIdx: number, segHasIdCue: boolean): boolean {
  if (localIdx < 1) return false;
  const rawState = segTokens[localIdx - 1]!.str.trim();
  if (/[:#]$/.test(rawState)) return false;
  const endsDot = /\.$/.test(rawState), stateNoDot = stripEdge(rawState).replace(/\.$/, ''), stateTok = stateNoDot === 'Fl' ? 'FL' : stateNoDot.replace(/[×✕]/g, 'X');
  const beforeRaw = localIdx >= 2 ? segTokens[localIdx - 2]!.str.trim() : '';
  if (localIdx === 1 || isRedactedMarker(beforeRaw)) return !segHasIdCue && !endsDot && ZIP5_RE.test(stripEdge(segTokens[localIdx]!.str)) && US_STATE_CODES.has(stateTok) && !/^(?:ID|IN|OR|ME|OK|HI)$/.test(stateTok);
  if ((US_STATE_CODES.has(stateTok) || US_STATE_NAMES.has(stateTok.toLowerCase())) && beforeRaw.endsWith(','))
    return stateTok !== 'ID' || /^83[2-8]\d{2}(?:-\d{4})?$/.test(stripEdge(segTokens[localIdx]!.str));
  if (!segHasIdCue && !endsDot && US_STATE_CODES.has(stateTok) && stateTok !== 'ID' && /^[A-Za-z]{2,}$/.test(stripEdge(beforeRaw))) return true;
  return localIdx >= 3 && US_STATE_NAMES.has(`${stripEdge(segTokens[localIdx - 2]!.str)} ${stateTok}`.toLowerCase()) && segTokens[localIdx - 3]!.str.trim().endsWith(',');
}

const PURE_CITY_STATE_ZIP_RE = /^[A-Za-z][A-Za-z .'-]{1,28},?\s+[A-Z]{2}\s+\d{5}(?:-\d{4})?$/;
const NON_ISSUER_ADDR_WORD_RE = /\b(?:residence|address|home|mailing|insured|customer|owner|beneficiary|taxpayer|employee|recipient|borrower|spouse|dependent)\b/i;

function isPositiveIssuerStreetLine(colText: string): boolean {
  const t = colText.trim();
  if (NON_ISSUER_ADDR_WORD_RE.test(t) || /\b(?:property|mortgage|wages|interest|dividends|securing)\b/i.test(t) || /:/.test(t)) return false;
  if (/^(?:p\.?\s*o\.?\s*box\s+\d+|(?:suite|ste\.?|unit|apt\.?|bldg\.?|building|floor|fl\.?|room|rm\.?)\b)/i.test(t)) return true;
  const words = t.split(/\s+/).map(stripEdge);
  return /^(?:\d{1,6}[A-Za-z]?|one|two|three)$/i.test(words[0] ?? '') && words.slice(1).some((w) => STREET_SUFFIX_WORD_RE.test(w));
}

/** Positive issuer-block grammar on an output page: header -> corp -> optional street -> optional pure City/State/ZIP. */
export function findOutputIssuerBlockTokens(lines: readonly TextLine[]): ReadonlySet<number> {
  const allowed = new Set<number>();
  for (let i = 0; i < lines.length; i += 1) {
    const hdr = lines[i]!;
    if (!ISSUER_HEADER_RE.test(hdr.text)) continue;
    for (const seg of splitLineIntoSegments(hdr)) {
      if (!ISSUER_HEADER_RE.test(seg.map((t) => t.str).join(' '))) continue;
      const segMinX = seg[0]!.x;
      const colMinX = segMinX - 12;
      const colMaxX = Math.max(seg[seg.length - 1]!.x + seg[seg.length - 1]!.w + 20, segMinX + 120);
      let stage: 'header' | 'corp' | 'addr' = 'header';
      let headerSkips = 0;
      let lastY = hdr.y + hdr.h;
      for (let j = i + 1; j < Math.min(lines.length, i + 6); j += 1) {
        const cand = lines[j]!;
        if (cand.y - lastY > Math.max(hdr.h * 3.2, 32)) break;
        const colToks = cand.tokens.filter((t) => t.x >= colMinX && t.x <= colMaxX);
        if (colToks.length === 0) continue;
        const colText = colToks.map((t) => t.str).join(' ');
        if (stage === 'header') {
          if (headerSkips === 0 && /\b(?:street\s+address|city\s+or\s+town|state\s+or\s+province|zip\s+code|postal\s+code|telephone\s+no)\b/i.test(colText) && !/\d/.test(colText)) {
            headerSkips = 1; lastY = cand.y + cand.h; continue;
          }
          if (hasLegalEntitySuffixSimple(colText) || KNOWN_ISSUER_INSTITUTION_RE.test(colText.trim())) {
            for (const t of colToks) allowed.add(t.tokenIndex);
            stage = 'corp'; lastY = cand.y + cand.h; continue;
          }
          break;
        }
        if (PURE_CITY_STATE_ZIP_RE.test(colText.trim()) && !NON_ISSUER_ADDR_WORD_RE.test(colText)) { for (const t of colToks) allowed.add(t.tokenIndex); break; }
        if (isPositiveIssuerStreetLine(colText)) { for (const t of colToks) allowed.add(t.tokenIndex); stage = 'addr'; lastY = cand.y + cand.h; continue; }
        if (stage === 'corp' && !NON_ISSUER_ADDR_WORD_RE.test(colText) && !/\b[A-Z]{2}\s+\d{5}(?:-\d{4})?\b/.test(colText) && hasLegalEntitySuffixSimple(colText)) { for (const t of colToks) allowed.add(t.tokenIndex); lastY = cand.y + cand.h; continue; }
        break;
      }
    }
  }
  return allowed;
}

export function scanOutputPageIndependently(
  page: PageData,
  options: { readonly redactEin: boolean; readonly includeInvisibleText?: boolean },
): WitnessScanResult {
  const includeInvisible = options.includeInvisibleText === true;
  const visible = page.tokens.filter(
    (t) => t.provenance !== 'annot' && (includeInvisible || t.invisibleText !== true) && t.occludedByLaterPaint !== true && t.x + t.w > 0 && t.y + t.h > 0 && t.x < page.width && t.y < page.height && t.str.trim().length > 0,
  );
  const lines = groupTokensIntoLines(visible);
  const issuerTokens = findOutputIssuerBlockTokens(lines);
  const pageHasBirthCue = lines.some((l) => BIRTH_CUE_RE.test(l.text));

  const findings: WitnessTokenFinding[] = [];
  const foundIdx = new Set<number>();
  let ambiguousCount = 0;
  const ambiguousReasons: string[] = [];

  const pushFinding = (tok: PageToken, category: RedactionCategory, reason: string): void => {
    if (foundIdx.has(tok.tokenIndex)) return;
    foundIdx.add(tok.tokenIndex);
    findings.push({ tokenIndex: tok.tokenIndex, token: tok, category, reason });
  };

  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li]!;
    const normLine = normalizeTextDashesAndMasks(line.text);

    const tagRange = (start: number, end: number, category: RedactionCategory, reason: string): void => {
      const toks: PageToken[] = [];
      for (let i = 0; i < line.tokens.length; i += 1) {
        const r = line.tokenCharRanges[i]!;
        if (r.end > start && r.start < end) toks.push(line.tokens[i]!);
      }
      if (toks.length === 0 || !sameSeg(toks)) return;
      for (const tok of toks) {
        if (!isRedactedMarker(tok.str)) pushFinding(tok, category, reason);
      }
    };

    // 1. Inline identifiers (SSN, DOB, phone, account)
    for (const m of normLine.matchAll(INLINE_SSN_RE)) {
      const val = m[1] ?? '', digits = val.replace(/\D/g, '');
      if (digits.length < 4) continue;
      const before = normLine.slice(Math.max(0, (m.index ?? 0) - 24), (m.index ?? 0) + m[0].length);
      const empPos = lastMatchEnd(EMPLOYER_EIN_CTX_RE, before), nonEmpPos = lastMatchEnd(NON_EMPLOYER_ID_LABEL_RE, maskWitnessNonId(before));
      if (!options.redactEin && empPos >= 0 && empPos >= nonEmpPos && EIN_RE.test(val)) continue;
      const start = (m.index ?? 0) + m[0].lastIndexOf(val);
      tagRange(start, start + val.length, isItin(digits) ? 'ITIN' : 'SSN', 'witness_inline_ssn');
    }
    for (const m of normLine.matchAll(INLINE_DOB_RE)) {
      const val = m[1] ?? '';
      const start = (m.index ?? 0) + m[0].lastIndexOf(val);
      tagRange(start, start + val.length, 'DOB', 'witness_inline_dob');
    }
    for (const m of normLine.matchAll(INLINE_PHONE_RE)) {
      const val = m[1] ?? '';
      const start = (m.index ?? 0) + m[0].lastIndexOf(val);
      tagRange(start, start + val.length, 'PHONE', 'witness_inline_phone');
    }
    for (const m of normLine.matchAll(INLINE_ACCOUNT_RE)) {
      const val = m[1] ?? '';
      const firstWord = val.split(/\s+/)[0]?.toLowerCase() ?? '';
      if (NON_INLINE_ACCOUNT_WORDS.has(firstWord)) continue;
      if (TAX_YEAR_RE.test(val) || DOLLAR_RE.test(val) || DATE_NUMERIC_RE.test(val)) continue;
      if (val.replace(/\D/g, '').length < 2) continue;
      const start = (m.index ?? 0) + m[0].lastIndexOf(val);
      tagRange(start, start + val.length, 'ACCOUNT_NUMBER', 'witness_inline_account');
    }

    // 2. Role & salutation names: union of whole-line (gap before name) + per-segment (gap after name)
    const scanRoleNames = (text: string, allowColonLess: boolean, tagFn: (s: number, e: number, r: string) => void): void => {
      const rm = WITNESS_INLINE_ROLE_NAME_RE.exec(text) ?? (allowColonLess ? WITNESS_COLONLESS_ROLE_NAME_RE.exec(text) : null);
      if (rm?.[1] !== undefined) {
        const rhs = rm[1].trim();
        if (rhs.length >= 2 && !isRedactedMarker(rhs) && !DOLLAR_RE.test(rhs) && !/^\d+$/.test(rhs) && !/^(?:n\/a|none|see\s+instructions|optional|required|box\b|line\b|and\s+(?:address|middle|initial|zip)|(?:street\s+)?address\b|(?:employee|recipient|payer|employer|lender|borrower|filer|taxpayer)(?:['’]s|s)?\b|city\b|state\b|zip\b|tin\b|ssn\b|ein\b|if\s+different|social\s+security)/i.test(rhs))
          tagFn((rm.index ?? 0) + rm[0].lastIndexOf(rm[1]), (rm.index ?? 0) + rm[0].lastIndexOf(rm[1]) + rm[1].length, 'witness_role_name');
      }
      const sm = WITNESS_SALUTATION_RE.exec(text);
      if (sm?.[1] !== undefined && !isRedactedMarker(sm[1].trim()) && !/^(?:taxpayer|employee|recipient|sir|madam|customer|client)$/i.test(sm[1].trim()))
        tagFn((sm.index ?? 0) + sm[0].lastIndexOf(sm[1]), (sm.index ?? 0) + sm[0].lastIndexOf(sm[1]) + sm[1].length, 'witness_salutation_name');
      const pm = INLINE_PREPARED_FOR_RE.exec(text);
      if (pm?.[1] !== undefined && !isRedactedMarker(pm[1]) && !/^(?:tax|filing|federal|state|information|record|official|internal|copy|irs)\b/i.test(pm[1].trim()) && !hasLegalEntitySuffixSimple(pm[1]))
        tagFn((pm.index ?? 0) + pm[0].lastIndexOf(pm[1]), (pm.index ?? 0) + pm[0].lastIndexOf(pm[1]) + pm[1].length, 'witness_prepared_for');
    };
    scanRoleNames(line.text, false, (s, e, r) => tagRange(s, e, 'NAME', r));
    for (const seg of splitLineIntoSegments(line)) {
      scanRoleNames(seg.map((t) => t.str).join(' '), true, (s, e, r) => {
        let off = 0;
        for (const tok of seg) { const tEnd = off + tok.str.length; if (tEnd > s && off < e && !isRedactedMarker(tok.str)) pushFinding(tok, 'NAME', r); off = tEnd + 1; }
      });
    }

    // 3. Parenthesized phone & spaced SSN
    for (let i = 0; i + 1 < line.tokens.length; i += 1) {
      const a = line.tokens[i]!;
      const b = line.tokens[i + 1]!;
      if (/^\(\d{3}\)$/.test(a.str.trim()) && /^\d{3}[-.]\d{4}[,;.]?$/.test(normalizeTextDashesAndMasks(b.str.trim())) && sameSeg([a, b])) {
        pushFinding(a, 'PHONE', 'witness_paren_phone');
        pushFinding(b, 'PHONE', 'witness_paren_phone');
      }
    }
    for (let i = 0; i + 2 < line.tokens.length; i += 1) {
      const a = line.tokens[i]!, b = line.tokens[i + 1]!, c = line.tokens[i + 2]!;
      const sa = stripEdge(a.str), sb = stripEdge(b.str), sc = stripEdge(c.str);
      if (/^\d{3}$/.test(sa) && /^\d{2}$/.test(sb) && /^\d{4}$/.test(sc) && sameSeg([a, b, c])) {
        const cat: RedactionCategory = isItin(sa + sb + sc) ? 'ITIN' : 'SSN';
        pushFinding(a, cat, 'witness_spaced_ssn');
        pushFinding(b, cat, 'witness_spaced_ssn');
        pushFinding(c, cat, 'witness_spaced_ssn');
      }
    }

    // 4. Comb digits, grouped digits, textual dates
    const ambigRuns = new Map<number, string>();
    if (!OMB_LINE_RE.test(line.text)) {
      let runToks: PageToken[] = [], runDigits = 0;
      const flushComb = () => { if (runToks.length >= 4 && runDigits >= 5) for (const t of runToks) ambigRuns.set(t.tokenIndex, 'comb_digits'); runToks = []; runDigits = 0; };
      for (const tok of line.tokens) {
        const s = normalizeTextDashesAndMasks(tok.str.trim());
        const isComb = /^\d{1,2}-?$|^-?\d{1,2}$|^-$/.test(s);
        const prev = runToks[runToks.length - 1];
        if (isComb && (prev === undefined || readingGapBetweenTokens(prev, tok) <= Math.max(prev.fontSize * 2.2, 22))) {
          runToks.push(tok); runDigits += (s.match(/\d/g) ?? []).length;
        } else { flushComb(); if (isComb) { runToks.push(tok); runDigits = (s.match(/\d/g) ?? []).length; } }
      }
      flushComb();
      let grpToks: PageToken[] = [], grpDigits = 0;
      const flushGrp = () => { if (grpToks.length >= 3 && grpDigits >= 10 && grpDigits <= 19) for (const t of grpToks) if (!ambigRuns.has(t.tokenIndex)) ambigRuns.set(t.tokenIndex, 'grouped_digits'); grpToks = []; grpDigits = 0; };
      for (const tok of line.tokens) {
        const rawG = stripEdge(tok.str);
        const isPart = /^\d{3,5}$/.test(rawG);
        const prev = grpToks[grpToks.length - 1];
        if (isPart && (prev === undefined || readingGapBetweenTokens(prev, tok) <= Math.max(prev.fontSize * 1.8, 16))) { grpToks.push(tok); grpDigits += rawG.length; }
        else { flushGrp(); if (isPart) { grpToks.push(tok); grpDigits = rawG.length; } }
      }
      flushGrp();
    }
    const isRevBefore = (idx: number): boolean => {
      const p1 = line.tokens[idx - 1];
      if (!p1 || !sameSeg([p1, line.tokens[idx]!])) return false;
      if (/^(?:rev\.?|revised|revision)$/i.test(stripEdge(p1.str))) return true;
      const p2 = line.tokens[idx - 2];
      return p1.str.trim() === '.' && !!p2 && sameSeg([p2, p1, line.tokens[idx]!]) && /^(?:rev|revised|revision)$/i.test(stripEdge(p2.str));
    };
    const hasBirth = pageHasBirthCue || BIRTH_CUE_RE.test(line.text);
    for (let i = 0; i < line.tokens.length; i += 1) {
      if (!MONTH_NAME_RE.test(stripEdge(line.tokens[i]!.str))) continue;
      const prev = line.tokens[i - 1], next = line.tokens[i + 1], next2 = line.tokens[i + 2];
      if (prev && next && /^(?:0?[1-9]|[12]\d|3[01])$/.test(stripEdge(prev.str)) && /^(?:19|20)\d{2}$/.test(stripEdge(next.str)) && sameSeg([prev, line.tokens[i]!, next]) && (hasBirth || !isRevBefore(i - 1))) {
        ambigRuns.set(prev.tokenIndex, 'textual_date_component'); ambigRuns.set(next.tokenIndex, 'textual_date_component');
      }
      if (next && next2 && /^(?:0?[1-9]|[12]\d|3[01])$/.test(stripEdge(next.str)) && /^(?:19|20)\d{2}$/.test(stripEdge(next2.str)) && sameSeg([line.tokens[i]!, next, next2]) && (hasBirth || !isRevBefore(i))) {
        ambigRuns.set(next.tokenIndex, 'textual_date_component'); ambigRuns.set(next2.tokenIndex, 'textual_date_component');
      }
    }
    if (hasBirth) {
      const hasMonth = line.tokens.some((t) => MONTH_NAME_RE.test(stripEdge(t.str)));
      const yearToks = line.tokens.filter((t) => /^(?:19|20)\d{2}$/.test(stripEdge(t.str)));
      if (hasMonth && yearToks.length > 0) for (const t of yearToks) ambigRuns.set(t.tokenIndex, 'textual_date_component');
      else if (line.tokens.length === 1 && yearToks.length === 1) ambigRuns.set(yearToks[0]!.tokenIndex, 'year_near_birth_cue');
    }

    // 5. Per-token evidence-first check (ID labels & street runs BEFORE any shape exemption!)
    for (let i = 0; i < line.tokens.length; i += 1) {
      const tok = line.tokens[i]!;
      if (foundIdx.has(tok.tokenIndex)) continue;
      const raw = tok.str.trim();
      const clean = stripEdge(raw);
      const norm = normalizeTextDashesAndMasks(clean);
      const upper = norm.toUpperCase();
      if (isRedactedMarker(raw)) continue;

      const { segTokens, localIdx } = localSegment(line.tokens, i);
      const segText = segTokens.map((t) => t.str).join(' ');
      const segTokStart = segTokens.slice(0, localIdx).reduce((acc, t) => acc + t.str.length + 1, 0);
      const segTokCs = segTokStart + tok.str.length - tok.str.replace(/^[\s,;:()[\]"'‘’“”]+/, '').length;
      const segTokCe = segTokStart + tok.str.replace(/[\s,;:()[\]"'‘’“”]+$/, '').length;
      const tokInIrsTemplate = [...segText.replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-').matchAll(IRS_TEMPLATE_LINE_RE)].some((m) => segTokCs >= (m.index ?? 0) && segTokCe <= (m.index ?? 0) + m[0].length);
      let prefixStart = 0;
      for (let k = localIdx - 1; k >= 0; k -= 1) {
        const ps = normalizeTextDashesAndMasks(stripEdge(segTokens[k]!.str));
        if (!TAX_YEAR_RE.test(ps) && /\d{2}-\d{7}|\d{3}-\d{2}-\d{4}|\$|\d{4,}|\d{1,3}(?:,\d{3})+|\d+\.\d+/.test(ps)) { prefixStart = k + 1; break; }
      }
      const prefixText = segTokens.slice(prefixStart, localIdx).map((t) => t.str).join(' ');
      const segHasBirthCue = BIRTH_CUE_RE.test(segText);
      let aboveCap = columnCaptionAbove(lines, li, tok);
      const aboveDy = li > 0 ? tok.y - (lines[li - 1]!.y + lines[li - 1]!.h) : Infinity;
      const aboveNoEmpRaw = maskWitnessNonId(aboveCap);
      if (aboveCap.length > 0 && li >= 2 && (STANDALONE_FED_EIN_RE.test(aboveCap.trim()) || EMPLOYER_EIN_CTX_RE.test(aboveCap) || /^mortgage\b/i.test(aboveCap.trim()))) { const a2 = columnCaptionAbove(lines.slice(0, li), li - 1, tok); if (PERSON_ROLE_WORD_RE.test(a2) && !EXPLICIT_NON_ISSUER_ADDR_HDR_RE.test(a2)) aboveCap = a2 + ' ' + aboveCap; else if ((!PERSON_ROLE_WORD_RE.test(a2) && EMPLOYER_EIN_CTX_RE.test(a2)) || (/^mortgage\b/i.test(aboveCap.trim()) && EXPLICIT_NON_ISSUER_ADDR_HDR_RE.test(a2))) aboveCap = a2; }
      const aboveIsEmpEin = !PERSON_ROLE_WORD_RE.test(aboveCap) && EMPLOYER_EIN_CTX_RE.test(aboveCap);
      if (aboveCap.length > 0 && !aboveIsEmpEin && (NON_EMPLOYER_ID_LABEL_RE.test(aboveNoEmpRaw) || lastAccountColonEnd(aboveNoEmpRaw) >= 0) && aboveDy > 34) aboveCap = '';
      const aboveNoEmp = maskWitnessNonId(aboveCap);
      let aboveExplicit = NON_EMPLOYER_ID_LABEL_RE.test(aboveNoEmp), aboveAcct = lastAccountColonEnd(aboveNoEmp) >= 0;
      if (aboveCap.length === 0 && !aboveExplicit && !aboveAcct && li > 0 && /\d/.test(norm)) {
        const pl = lines[li - 1]!;
        if (aboveDy <= 34 && tok.y >= pl.y && !/\d{2,}|\[REDACTED/i.test(pl.text)) {
          for (const pseg of splitLineIntoSegments(pl)) {
            const pLeft = pseg[0]!.x, pRight = pseg[pseg.length - 1]!.x + pseg[pseg.length - 1]!.w;
            if (pLeft > tok.x || tok.x - pRight > 160) continue;
            const pTxt = pseg.map((t) => t.str).join(' ').trim();
            if (/\d{2,}/.test(pTxt)) continue;
            const pNoEmp = maskWitnessNonId(pTxt);
            if (NON_EMPLOYER_ID_LABEL_RE.test(pNoEmp)) aboveExplicit = true; else if (lastAccountColonEnd(pNoEmp) >= 0) aboveAcct = true;
          }
        }
      }
      const aboveHasIdCue = aboveExplicit || aboveAcct;
      let rowLeftTxt = '';
      if (i - localIdx > 0) {
        const leftSegs = splitLineIntoSegments({ ...line, tokens: line.tokens.slice(0, i - localIdx) });
        const prevSeg = leftSegs[leftSegs.length - 1];
        if (prevSeg && prevSeg.length > 0 && segTokens[0]!.x - (prevSeg[prevSeg.length - 1]!.x + prevSeg[prevSeg.length - 1]!.w) <= 400) {
          const prevTxt = prevSeg.map((t) => t.str).join(' ');
          if (!/\$|\d{2,}|\[REDACTED/i.test(prevTxt) && (aboveCap.length === 0 || (!ISSUER_HEADER_RE.test(prevTxt) && WITNESS_STANDALONE_ROLE_RE.test(prevTxt.trim())) || EXPLICIT_NON_ISSUER_ADDR_HDR_RE.test(prevTxt))) rowLeftTxt = prevTxt;
        }
      }
      const isBox7Text = (s: string) => /\bif\s+address(?:\s+or\s+description)?\s+of\s+property\s+securing\b|\bis\s+the\s+same\s+as\b|\bpayer['’]?s?\/borrower['’]?s?\s+address\b|\bthe\s+box\s+is\s+checked\b|\baddress\s+or\s+description\s+is\b|\b(?:entered\s+)?in\s+box\s+8\b/i.test(s);
      const isAddrCapInstr = isBox7Text(segText) || PURE_CITY_STATE_ZIP_RE.test(segText.trim()) || /\b(?:number\s+and\s+street|apt\.?\s*no\.?|see\s+instructions|p\.?o\.?\s*box|city(?:\s+or|,)?\s+town|state\s+or\s+province|post\s+office|state,?\s+and\s+zip)\b/i.test(segText);
      const immAboveCap = li > 0 ? (/^mortgage\b/i.test(columnCaptionAbove(lines.slice(li - 1, li + 1), 1, tok).trim()) && li >= 2 ? aboveCap : columnCaptionAbove(lines.slice(li - 1, li + 1), 1, tok)) : '';
      const aboveAddrCue = !isAddrCapInstr && ((EXPLICIT_NON_ISSUER_ADDR_HDR_RE.test(immAboveCap) && !isBox7Text(immAboveCap) && !ISSUER_HEADER_RE.test(immAboveCap) && aboveDy <= 30) || (EXPLICIT_NON_ISSUER_ADDR_HDR_RE.test(prefixText) && !isBox7Text(prefixText) && !ISSUER_HEADER_RE.test(prefixText)) || (rowLeftTxt.length > 0 && EXPLICIT_NON_ISSUER_ADDR_HDR_RE.test(rowLeftTxt) && !isBox7Text(rowLeftTxt) && !ISSUER_HEADER_RE.test(rowLeftTxt)));
      const stackedRoleOk = WITNESS_STANDALONE_ROLE_RE.test(aboveCap.trim()) && li > 0 && tok.y - (lines[li - 1]!.y + lines[li - 1]!.h) <= 24 && WITNESS_STANDALONE_ROLE_RE.test(columnCaptionAbove(lines.slice(li - 1, li + 1), 1, tok).trim());
      const roleNameCtx = !issuerTokens.has(tok.tokenIndex) && (stackedRoleOk || WITNESS_STANDALONE_ROLE_RE.test(rowLeftTxt.trim())) && !WITNESS_STANDALONE_ROLE_RE.test(segText.trim()) && !EXPLICIT_NON_ISSUER_ADDR_HDR_RE.test(segText) && !/\b(?:tin|ssn|ein|name|address|home|mailing|residential|residence|number|no\.?|id|borrower|employee|recipient|lender|payer|employer|taxpayer|social\s+security|zip|street|city|state|wages|tax|withheld|withholding|interest|income|dividends|compensation|premium|bond|proceeds|gain|loss|deduction|contribution|benefit|tips?|payment|distribution|credit|federal|state|local|exempt|foreign|mortgage|tuition|rent|royalties|other|form|copy|instructions)\b|[:#]|\d/i.test(segText) && !/^[A-Za-z][A-Za-z .'-]+,\s*[A-Z]{2}\b/.test(segText.trim());
      const prefixNoEmp = maskWitnessNonId(prefixText);
      const empEnd = !PERSON_ROLE_WORD_RE.test(prefixText) && !PERSON_ROLE_WORD_RE.test(aboveCap) && lastMatchEnd(EMPLOYER_EIN_CTX_RE, prefixText) >= 0 ? lastMatchEnd(EMPLOYER_EIN_CTX_RE, prefixText) : -1;
      let prefixExplicitEnd = lastMatchEnd(NON_EMPLOYER_ID_LABEL_RE, prefixNoEmp), prefixAcctEnd = lastAccountColonEnd(prefixNoEmp);
      const segIsBoxCap = segTokens.length >= 2 && BOX_CODE_RE.test(clean) && /^[A-Za-z]{2,}/.test(stripEdge(segTokens[1]!.str));
      if (!segIsBoxCap && prefixExplicitEnd < 0 && prefixAcctEnd < 0 && localIdx === 0 && rowLeftTxt.length > 0 && /\d/.test(norm)) {
        const pNoEmp = maskWitnessNonId(rowLeftTxt);
        if (NON_EMPLOYER_ID_LABEL_RE.test(pNoEmp)) prefixExplicitEnd = 1; else if (lastAccountColonEnd(pNoEmp) >= 0) prefixAcctEnd = 1;
      }
      const nonEmpEnd = Math.max(prefixExplicitEnd, prefixAcctEnd);
      const hasEmployerEinCue = (empEnd >= 0 && empEnd >= nonEmpEnd) || (!PERSON_ROLE_WORD_RE.test(aboveCap) && EMPLOYER_EIN_CTX_RE.test(aboveCap) && nonEmpEnd < 0 && !aboveHasIdCue);
      const sameLineIdCue = !(hasEmployerEinCue && EIN_RE.test(norm)) && (nonEmpEnd >= 0 || /\bending\s+in\b/i.test(prefixText));
      const explicitIdCue = !(hasEmployerEinCue && EIN_RE.test(norm)) && (sameLineIdCue || (aboveHasIdCue && !(WITNESS_FIN_PROOF_RE.test(prefixText) && !sameLineIdCue)));
      const bareAcctOnly = prefixExplicitEnd < 0 && !/\bending\s+in\b/i.test(prefixText) && !aboveExplicit && (prefixAcctEnd >= 0 || aboveAcct);
      const segHasIdCue = !(hasEmployerEinCue && EIN_RE.test(norm)) && (sameLineIdCue || SEGMENT_IDENTIFIER_CUE_RE.test(prefixText));
      const unsignedNorm = norm.replace(/^[-+]|[-+]$/g, '');

      // Hard identifier shapes first
      if (SSN_RE.test(norm) || /(?:^|[^\d])\d{3}-\d{2}-\d{4}(?=[^\d]|$)/.test(norm)) { pushFinding(tok, isItin(norm.replace(/\D/g, '')) ? 'ITIN' : 'SSN', 'witness_ssn_shape'); continue; }
      if (MASKED_SSN_RE.test(norm) || MASKED_ALL_X_RE.test(norm) || SSN_FRAG_RE.test(norm)) { pushFinding(tok, 'SSN', 'witness_masked_or_frag_ssn'); continue; }
      if (EMAIL_RE.test(clean)) { pushFinding(tok, 'EMAIL', 'witness_email'); continue; }
      if (PHONE_RE.test(norm)) { pushFinding(tok, 'PHONE', 'witness_phone'); continue; }
      if (PTIN_RE.test(upper) || isValidIban(upper)) { pushFinding(tok, 'ACCOUNT_NUMBER', 'witness_ptin_or_iban'); continue; }
      if (STRUCT_ID_RE.test(upper) && !NON_ACCOUNT_CODE_PREFIX_RE.test(upper) && !IRS_FORM_TOKEN_RE.test(upper)) { pushFinding(tok, 'ACCOUNT_NUMBER', 'witness_structured_id'); continue; }
      if (ALPHA_ID_RE.test(upper) && !isValidIsin(upper) && !IRS_FORM_TOKEN_RE.test(upper) && !(page.ocrUsed && /^[A-Z]{2}\d{5}$/.test(upper) && US_STATE_CODES.has(upper.slice(0, 2)) && upper.slice(0, 2) !== 'ID')) { pushFinding(tok, 'ACCOUNT_NUMBER', 'witness_alpha_id'); continue; }

      // F3 + Astra P0-03..06: Explicit non-employer ID label OVERRIDES EIN, signed decimal, comma-grouped shapes.
      if (explicitIdCue && /\d/.test(norm) && !/^\(?[-+]?\$/.test(raw) && !(localIdx > 0 && segTokens[localIdx - 1]!.str.trim() === '$') && !(ZIP5_RE.test(clean) && isPrecededByState(segTokens, localIdx, false)) && !(bareAcctOnly && /^(?:\d{1,3}(?:,\d{3})+|\d{1,4})\.\d{2}$/.test(unsignedNorm))) {
        if (EIN_RE.test(unsignedNorm) || DECIMAL_QTY_RE.test(unsignedNorm) || /^\d+\.\d+$/.test(unsignedNorm) || /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(unsignedNorm)) {
          const isTinCue = /\b(?:taxpayer\s+id|ssn|tin|itin|social\s+security)\b/i.test(`${prefixText} ${aboveCap}`);
          pushFinding(tok, isTinCue ? 'SSN' : 'ACCOUNT_NUMBER', 'witness_labelled_id'); continue;
        }
      }
      if (EIN_RE.test(norm)) {
        if (options.redactEin) pushFinding(tok, 'EIN', 'witness_ein');
        else if (!hasEmployerEinCue) { ambiguousCount += 1; ambiguousReasons.push('unanchored_ein_or_id'); }
        continue;
      }
      if (ZIP_PLUS4_RE.test(norm) && isPrecededByState(segTokens, localIdx, segHasIdCue)) { pushFinding(tok, 'STREET_ADDRESS', 'witness_zip_plus4'); continue; }
      if (ZIP_EXT_RE.test(norm) && localIdx > 0 && ZIP5_RE.test(stripEdge(segTokens[localIdx - 1]!.str)) && isPrecededByState(segTokens, localIdx - 1, segHasIdCue)) { pushFinding(tok, 'STREET_ADDRESS', 'witness_zip_plus4_suffix'); continue; }
      // F1 + Opus P0-3: Street address run (numeric, lettered, or number-word) + non-issuer address anchor values.
      if ((/^\d{1,5}[A-Za-z]?$/.test(clean) || NUMBER_WORD_RE.test(clean)) && isStreetRun(segTokens, localIdx)) {
        if (!issuerTokens.has(tok.tokenIndex)) pushFinding(tok, 'STREET_ADDRESS', 'witness_street_run');
        continue;
      }
      if (aboveAddrCue && !issuerTokens.has(tok.tokenIndex) && !DOLLAR_RE.test(raw) && !BOX_CODE_RE.test(clean) && !EXPLICIT_NON_ISSUER_ADDR_HDR_RE.test(clean) && !/^(?:city|town|post|office|state|zip|code|foreign|country|apt|dependents?|address|of|property|securing|mortgage|instructions|if|different|same|as|check)$/i.test(clean) && (STREET_SUFFIX_WORD_RE.test(clean) || segTokens.some((t) => STREET_SUFFIX_WORD_RE.test(stripEdge(t.str))) || segTokens.some((t) => /[A-Za-z]{2,}/.test(stripEdge(t.str)) && !TAX_BOILERPLATE_WORDS.has(stripEdge(t.str).toLowerCase()) && !US_STATE_CODES.has(stripEdge(t.str))))) { pushFinding(tok, 'STREET_ADDRESS', 'witness_under_address_label'); continue; }
      if (roleNameCtx && /^[\p{L}][\p{L}'’-]{1,28}$/u.test(clean) && !DOLLAR_RE.test(raw) && !US_STATE_CODES.has(clean) && (segTokens.filter((t) => /^[\p{L}][\p{L}'’-]{1,28}$/u.test(stripEdge(t.str))).length >= 2 || (segTokens.length === 1 && /^[A-Z]/.test(clean) && !TAX_BOILERPLATE_WORDS.has(clean.toLowerCase())))) { pushFinding(tok, 'NAME', 'witness_role_name'); continue; }
      if (ambigRuns.has(tok.tokenIndex)) { ambiguousCount += 1; ambiguousReasons.push(ambigRuns.get(tok.tokenIndex)!); continue; }

      // Financial values (incl. independent split accounting `$ - 500`, `$ ( 500 )`, `$1, 250.00` & rebuilt OCR S-currency)
      const prevRaw = localIdx > 0 ? segTokens[localIdx - 1]!.str.trim() : '';
      const prev2Raw = localIdx > 1 ? segTokens[localIdx - 2]!.str.trim() : '';
      const nextRaw = localIdx + 1 < segTokens.length ? segTokens[localIdx + 1]!.str.trim() : '';
      const next2Raw = localIdx + 2 < segTokens.length ? segTokens[localIdx + 2]!.str.trim() : '';
      const isCurrTok = (s: string) => /^[([\-−+]*(?:us\$|usd|\$)[([\-−+]*$/i.test(s);
      const isSplitAccounting = !explicitIdCue && !segHasIdCue && !aboveHasIdCue && ((isCurrTok(prevRaw) && /^\(?[-−+]?\d+(?:,\d{3})*(?:\.\d{1,2})?\)?$/.test(raw)) || (isCurrTok(prev2Raw) && (prevRaw === '-' || prevRaw === '(') && /^\d+(?:,\d{3})*(?:\.\d{1,2})?\)?$/.test(raw)) || ((/^(?:[-+(]|(?:us)?\$[-+(]?|usd[-+(]?)$/i.test(raw) || isCurrTok(raw)) && (/^\(?[-−+]?(?:us\$|usd|\$)?\d/i.test(nextRaw) || ((nextRaw === '-' || nextRaw === '(') && /^\d/.test(next2Raw)))) || (/^\(?[-−+]?(?:us)?\$\d{1,3},$/i.test(raw) && /^\d{3}(?:,\d{3})*(?:\.\d{1,2})?\)?$/.test(nextRaw)) || (/^\(?[-−+]?(?:us)?\$\d{1,3},$/i.test(prevRaw) && /^\d{3}(?:,\d{3})*(?:\.\d{1,2})?\)?$/.test(raw)) || (/^\(?[-−+]?(?:us)?\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d$/i.test(prevRaw) && /^\d[-−)]?$/.test(raw)));
      const wFinProof = WITNESS_FIN_PROOF_RE.test(prefixText) || WITNESS_FIN_PROOF_RE.test(aboveCap) || /^\s*\d{1,2}[a-z]?\s+[A-Za-z]/i.test(prefixText);
      if (!raw.includes('$') && !isCurrTok(prevRaw) && /[A-Za-z]{2,}/.test(prefixText) && !wFinProof && (/^\d{1,3}(?:,\d{3})+$/.test(clean) || DECIMAL_QTY_RE.test(clean) || (/:\s*$/.test(prefixText.trim()) && (/^\d{5,}\.\d{2}$/.test(clean) || (PERSON_ROLE_WORD_RE.test(prefixText) && /^\d+(?:,\d{3})*\.\d{2}$/.test(clean)))))) { ambiguousCount += 1; ambiguousReasons.push('unproven_non_financial_number'); continue; }
      if (DOLLAR_RE.test(raw) || LABELED_DOLLAR_RE.test(raw) || isSplitAccounting || ((page.ocrUsed || (includeInvisible && tok.invisibleText === true)) && !explicitIdCue && !segHasIdCue && !aboveHasIdCue && OCR_S_DOLLAR_RE.test(raw))) continue;
      if (PERCENT_RE.test(raw) || DECIMAL_QTY_RE.test(clean) || isValidIsin(upper)) continue;
      if (/[A-Z]/.test(upper) && isValidCusip(upper) && (/\bcusip\b/i.test(line.text) || line.tokens.some((t) => DOLLAR_RE.test(t.str)))) continue;
      if (DATE_NUMERIC_RE.test(clean)) { if (FINANCIAL_DATE_ROW_RE.test(line.text) && !BIRTH_CUE_RE.test(line.text) && !pageHasBirthCue) continue; ambiguousCount += 1; ambiguousReasons.push(pageHasBirthCue || BIRTH_CUE_RE.test(line.text) ? 'date_near_birth_cue' : 'unlabelled_date'); continue; }

      if (!/\d/.test(clean)) {
        if (page.ocrUsed && /^[A-Z][×✕]$/.test(clean) && US_STATE_CODES.has(clean.replace(/[×✕]/g, 'X'))) continue;
        if (RAW_MASK_GLYPH_RE.test(raw)) { ambiguousCount += 1; ambiguousReasons.push('masked_non_digit'); continue; }
        if (clean.length === 0 || PUNCT_ONLY_RE.test(clean)) continue;
        const lower = clean.toLowerCase();
        if (TAX_BOILERPLATE_WORDS.has(lower) || US_STATE_CODES.has(clean) || US_STATE_NAMES.has(lower) || IRS_FORM_TOKEN_RE.test(clean)) continue;
        if (tokInIrsTemplate && IRS_TEMPLATE_TOKEN_RE.test(clean)) continue;
        if ((PLAIN_PROSE_WORD_RE.test(clean) || (clean.includes('/') && clean.split('/').every((p) => p.length >= 2 && PLAIN_PROSE_WORD_RE.test(p)))) && !/^X{3,}$/i.test(clean) && !/^[A-Z]{2,}-[A-Z]{2,}$/.test(clean)) continue;
        ambiguousCount += 1;
        ambiguousReasons.push('unclassified_non_numeric');
        continue;
      }

      // Numeric structural tokens (OMB, Employer State ID, IRS form ID, tax year, ZIP after state, official template tokens, box codes)
      if (tokInIrsTemplate && OMB_LINE_RE.test(segText) && /^1545-\d{4}$/.test(norm)) continue;
      if (!explicitIdCue && !segHasBirthCue && EMPLOYER_STATE_ID_LINE_RE.test(prefixText) && /^[A-Z0-9-]{4,14}$/i.test(norm)) continue;
      if (tokInIrsTemplate && (IRS_TEMPLATE_TOKEN_RE.test(norm) || (!pageHasBirthCue && !segHasBirthCue && /^(?:0?[1-9]|[12]\d|3[01])$/.test(clean)))) continue;
      if (IRS_FORM_TOKEN_RE.test(clean) && (!NUMERIC_IRS_FORM_RE.test(clean) || (!segHasIdCue && (!aboveHasIdCue || (localIdx > 0 && /^form$/i.test(stripEdge(segTokens[localIdx - 1]!.str))))))) continue;
      if (FORM_GLUED_RE.test(clean) || PAGE_GLUED_RE.test(clean)) continue;
      const adjYearForm = (localIdx > 0 && /^(?:form|year|copy|w-?2|1099|1098|1040)$/i.test(stripEdge(segTokens[localIdx - 1]!.str))) ||
        (localIdx + 1 < segTokens.length && /^(?:form|w-?2|1099|1098|1040)$/i.test(stripEdge(segTokens[localIdx + 1]!.str)));
      if (TAX_YEAR_RE.test(clean) && !segHasIdCue && !segHasBirthCue && (!aboveHasIdCue || adjYearForm)) continue;
      if ((ZIP5_RE.test(clean) && isPrecededByState(segTokens, localIdx, segHasIdCue)) || (!explicitIdCue && !segHasIdCue && !aboveHasIdCue && page.ocrUsed && /^[A-Z]{2}\d{5}$/.test(upper) && US_STATE_CODES.has(upper.slice(0, 2)) && upper.slice(0, 2) !== 'ID')) continue;
      if (UNIT_ALNUM_RE.test(clean) && localIdx > 0 && PO_OR_UNIT_PREFIX_RE.test(stripEdge(segTokens[localIdx - 1]!.str))) { if (!issuerTokens.has(tok.tokenIndex)) pushFinding(tok, 'STREET_ADDRESS', 'witness_street_unit'); continue; }
      if (/^(?:401\(?k\)?|403\(?b\)?|457\(?b\)?)$/i.test(clean)) continue;
      if (BOX_CODE_RE.test(clean.replace(/\.$/, ''))) {
        const prevWord = localIdx > 0 ? stripEdge(segTokens[localIdx - 1]!.str) : '';
        const nextWord = localIdx + 1 < segTokens.length ? stripEdge(segTokens[localIdx + 1]!.str) : '';
        const explicitBoxPrefix = /^(?:box|line|part|page|copy|schedule|form|code|w-?2|1099|1040|1098|1095)$/i.test(prevWord);
        const prevIsMoney = localIdx > 0 && /^\d$/.test(clean) && /\.\d$/.test(segTokens[localIdx - 1]!.str.trim());
        const isKnownBoxKeyword = /^(?:of|wages|federal|state|local|social|medicare|tips|code|other|total|ordinary|qualified|foreign|interest|dividends|proceeds|cost|basis|acquired|sold|tax|withheld|allocated|dependent|nonqualified|wash|sale|short|long|gross|address|mortgage|nonemployee|compensation|nondividend|cash|noncash|exempt|exempt-interest|tax-exempt|bond|market|early|specified|fatca|investment|unrecap|section|collectibles)$/i.test(nextWord);
        const primaryBoxRe = /^(?:wages|interest|dividends|ordinary|qualified|federal|social|medicare|nonemployee|mortgage|tuition|refund|tax|state|local|gross|taxable|capital|adjusted|standard|itemized|deductions?|income|tips|allocated|dependent|distributions?|proceeds|cost|basis|rents?|royalties|substitute|excess|backup|foreign|exempt)$/i; const isPrimaryBoxTitle = primaryBoxRe.test(nextWord) || (/^(?:total|net)$/i.test(nextWord) && localIdx + 2 < segTokens.length && primaryBoxRe.test(stripEdge(segTokens[localIdx + 2]!.str)));
        const isStateLocalTaxBox = /^(?:state|local)$/i.test(nextWord) && localIdx + 2 < segTokens.length && /^(?:tax|income)$/i.test(stripEdge(segTokens[localIdx + 2]!.str));
        const hasStructuralNeighbor = explicitBoxPrefix || (!prevIsMoney && !segHasBirthCue && isStateLocalTaxBox) || (!prevIsMoney && !sameLineIdCue && !segHasBirthCue && isPrimaryBoxTitle) || (!prevIsMoney && !explicitIdCue && !segHasIdCue && !aboveHasIdCue && !segHasBirthCue && (isKnownBoxKeyword || /^of$/i.test(prevWord) || (localIdx === 0 && nextWord.length >= 2 && /[A-Za-z]{2,}/.test(nextWord))));
        if (hasStructuralNeighbor) continue;
      }
      if (STREET_ORDINAL_RE.test(clean) && segTokens.slice(localIdx + 1).some((t) => STREET_SUFFIX_WORD_RE.test(stripEdge(t.str)))) { if (!issuerTokens.has(tok.tokenIndex)) pushFinding(tok, 'STREET_ADDRESS', 'witness_street_ordinal'); continue; }
      if (/^\d{9}$/.test(clean) && isValidAbaRouting(clean)) { ambiguousCount += 1; ambiguousReasons.push('bare_nine_digit'); continue; }
      ambiguousCount += 1;
      ambiguousReasons.push(/^\d+$/.test(clean) ? 'bare_digits' : 'unclassified_alphanumeric');
    }
  }

  return { findings, ambiguousCount, ambiguousReasons };
}
