import {
  APT_NO_HDR_RE, EMPLOYER_STATE_ID_LINE_RE, EXPLICIT_ACCOUNT_BOX_HDR_RE, EXPLICIT_NAME_COL_HDR_RE,
  EXPLICIT_PAYEE_ANCHOR_RE, FILING_STATUS_NAME_CUE_RE, FILING_STATUS_STACKED_NAME_CUE_RE, FINANCIAL_DATE_ROW_RE, INLINE_ACCOUNT_RE, INLINE_DOB_RE,
  INLINE_NAME_RE, INLINE_PHONE_RE, INLINE_SSN_RE, IRS_FORM_TOKEN_RE, PIN_HDR_RE, extractFilingStatusNameRange, extractPayeeOrPreparedNameRange, isPureCityStateZip,
  MASKED_ALL_X_RE, MONTH_NAME_RE, NON_ACCOUNT_CODE_PREFIX_RE, NON_INLINE_ACCOUNT_WORDS,
  NUMBER_WORD_RE, NUMERIC_IRS_FORM_RE, OMB_LINE_RE, PO_OR_UNIT_PREFIX_RE, PUNCT_ONLY_RE,
  RAW_MASK_GLYPH_RE, SEGMENT_IDENTIFIER_CUE_RE, STREET_DIRECTIONAL_RE, STREET_ORDINAL_RE,
  STREET_SUFFIX_WORD_RE, TAX_BOILERPLATE_WORDS, TAX_YEAR_RE, US_STATE_CODES, US_STATE_NAMES,
  OFFICIAL_IRS_PAGE_RE, PERSON_ROLE_WORD_RE, extractLeadingPayeeNamePrefix, hasLegalEntitySuffixSimple, hasRealBirthCue,
  isAnchoredAccountCodeToken, isAnchoredPinToken, isAptNoValueToken, isExplicitNameColToken, isOfficialIrsStructuralNum, isPlainProseOrIrsPunct, isRedactedMarker, isValidAbaRouting,
  isValidCusip, isValidIban, isValidIsin, normalizeTextDashesAndMasks, trimInlineRoleNameRhs,
} from './captions.ts';
import { decide, type KeepProof, type Signal } from './disclosurePolicy.ts';
import { extractPageAmountReads, parseMoneyToken, type DisplayedAmountId } from './displayedAmount.ts';
import { bboxFromToken, columnCaptionAbove, groupTokensIntoLines, readingGapBetweenTokens, splitLineIntoSegments, type TextLine } from './geometry.ts';
import type { ClassifiedToken, PageData, PageToken, RedactionCategory, TokenClass, ValueTokenKind } from './types.ts';
/** Pure default-`ambiguous` token classifier backed by total `decide(signals, proofs)` (REDACT-S1). */
const DOLLAR_RE = /^\(?[-−+]?(?:US)?\$?(?:\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+\.\d{2})\)?$|^\(?[-−+]?(?:US)?\$\d+(?:\.\d{1,2})?\)?$|^(?:US)?\$(?:[-−+]|\()(?:\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\)?$|^(?:US)?\$?(?:\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+\.\d{2})[-−]$|^(?:US)?\$\d+(?:\.\d{1,2})?[-−]$/i;
const PERCENT_RE = /^[-+]?\d+(?:\.\d+)?%$/;
const DECIMAL_QTY_RE = /^[-+]?\d{1,3}(?:,\d{3})*\.\d{3,8}$|^\d+\.\d{3,8}$/;
const DATE_NUMERIC_RE = /^(?:0?[1-9]|1[0-2])[/-](?:0?[1-9]|[12]\d|3[01])[/-](?:\d{2}|\d{4})$|^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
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
const PERSON_ROLE_NUM_RE = PERSON_ROLE_WORD_RE;
const STRUCTURAL_NON_ID_MASK_RE = /\b(?:omb\s+(?:no\.?|number|#)|cat\.?\s*no\.?|sequence\s+no\.?|form\s+(?:no\.?|number|#|id)|(?:page|copy|box|line|part|schedule|section|sec\.?|item)\s+(?:no\.?|number|#|id|code)|(?:cusip|isin)\s*(?:no\.?|number|#|id)?|(?:total\s+)?(?:number|no\.?)\s+of\s+[a-z]+(?:\s+[a-z]+){0,3}|(?:zip(?:\s*\+\s*4)?|area|country|state|distribution|tax|currency|transaction|security|asset)\s+code|code\s+[a-z]{1,2}\b|12[a-d]\s+code|yes\s*[/,]?\s*no\b)\b/gi;
const KNOWN_ISSUER_INSTITUTION_RE = /^(?:edward\s+jones|charles\s+schwab|fidelity|vanguard|morgan\s+stanley|goldman\s+sachs|merrill\s+lynch|jpmorgan|wells\s+fargo|bank\s+of\s+america|citibank|e\*?trade|robinhood|betterment|wealthfront|raymond\s+james|ameriprise)(?:\s+[&a-z.,]+){0,3}$/i;
const NON_EMPLOYER_ID_LABEL_RE = new RegExp(`\\b(?:(?:employee|participant|worker|member|client|patient|student|subscriber|beneficiary|contractor|partner|shareholder|user|staff|personnel|customer|account|acct|emp|cust|part|payroll|badge|clock|taxpayer|recipient|borrower|vendor)id|id(?:entification(?:\\s*(?:number|no\\.?|#))?|entifier)?|ein|tin|ssn|itin|pin|nbr\\.?|nos?\\.?|num(?:ber)?|badge|clock)\\b|(?:${PERSON_ROLE_WORD_RE.source}|\\b(?:staff|personnel|payroll|vendor)\\b)\\s+code\\b|\\b(?:account|acct\\.?|a\\/c)\\s*(?:id|number|no\\.?|#)|(?:^|\\s)#(?=\\s|$|:|\\d)`, 'i');
const FINANCIAL_PROOF_RE = /\b(?:wages|tips|compensation|withheld|withholding|tax|taxes|interest|dividends?|income|amount|amounts|total|totals|subtotal|balance|shares?|units?|qty|quantity|hours?|rate|price|cost|basis|proceeds|gain|loss|fee|fees|dues|premium|benefit|credit|deduction|contribution|payment|distribution|refund|penalty|rent|royalties|value|limit|allowance|percent|ordinary|qualified|gross|net|taxable|exempt|federal|state|local|medicare|social\s+security|mortgage|tuition|loan|rollover|excess|backup|foreign|market|cash|stock|bond|capital|salary|salaries|bonus|bonuses|commission|commissions|overtime|earnings|pension|severance|vacation|reimbursement|regular|base|holiday|sick|pto|stipend|retro|retroactive|incentive|per\s+diem|differential|shift|draw|mileage|housing|relocation|signing|award|rsu|espp|pay|transactions?|paid|received|reported|earned|ytd|fmv|box\s+[0-9a-z]|line\s+[0-9a-z])\b/i;
const ACCOUNT_COLON_RE = /\b(?:account|acct\.?|a\/c)\s*[:#]/gi;
const VALUE_PROSE_RE = /\b(?:value|balance|cash|total|amount|equity|net|gross|interest|dividends?|yield|gain|loss|income|fees?|charges?|cost|basis|proceeds)(?:\s+\w+){0,2}\s+(?:of|in|from|for|on|per|by)\b/i;
const maskPositiveNonId = (t: string): string => t.replace(new RegExp(EMPLOYER_STATE_ID_LINE_RE.source, 'gi'), (m) => '_'.repeat(m.length)).replace(STRUCTURAL_NON_ID_MASK_RE, (m) => '_'.repeat(m.length));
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
const ROLE_INLINE_NAME_RE = /\b(?:(?:employee|recipient|taxpayer|spouse|dependent|preparer|beneficiary|payee|borrower|participant|student|partner|shareholder|patient|subscriber|member|customer|client|contractor|owner|holder)(?:['’]s|s)?\s+name|spouse|preparer|beneficiary|dependent|borrower|participant|employee|recipient|taxpayer|payee)\s*[:#]\s*(.+)$/i;
const ROLE_COLONLESS_NAME_RE = /\b(?:employee|recipient|taxpayer|spouse|dependent|preparer|beneficiary|payee|borrower|participant|student|partner|shareholder|owner|holder)(?:['’]s|s)?\s+name\s+([\p{L}][\p{L}'’-]+(?:\s+[\p{L}][\p{L}'’-]+){1,3})$/iu;
const STANDALONE_PERSON_ROLE_RE = /^(?:(?:box\s+)?[a-z0-9]{1,2}[.:]?\s+)?(?:(?:employee|recipient|taxpayer|borrower|participant|payee|student|partner|shareholder|beneficiary|spouse|dependent|patient|subscriber|member|customer|client|contractor|worker|preparer|co-?borrower|co-?applicant|debtor|winner|policyholder|transferor|donor|insured|annuitant|owner|joint\s+owner|applicant|claimant|decedent|trustee|guardian|tenant|retiree|payer\/borrower)(?:['’]s|s)?(?:\s+(?:name|information|details))?|(?:full\s+|legal\s+)?name|(?:(?:payable|pay)\s+)?to\s+the\s+order\s+of|order\s+of|(?:payable|pay)\s+to|(?:issued|prepared)\s+(?:to|for)|to|[A-Za-z][A-Za-z-]{2,20}(?:['’]s)\s+name)(?:\s*[:#])?$/i;
const EXPLICIT_ADDR_LABEL_RE = /\b(?:address(?:\s+or\s+description)?\s+of\s+property(?:\s+securing(?:\s+mortgage)?)?|property\s+securing(?:\s+mortgage)?|home\s+address|street\s+address|mailing\s+address|residence\s+address|residential\s+address|residence\s*:)\b/i;
const SALUTATION_NAME_RE = /(?:^|\s)(?:dear(?:\s+(?:mr\.?|mrs\.?|ms\.?|miss|dr\.?))?|attn\s*:|attention\s*:|hello)\s+([A-Z][\p{L}'’-]{1,28}(?:\s+[A-Z][\p{L}'’-]{1,28})?)/iu;
const ISSUER_HEADER_RE = /\b(?:employer|payer|filer|lender)(?:['’]s|s)?\s+name\b/i;
const IRS_TEMPLATE_TOKEN_RE = /^(?:(?:www\.)?irs\.gov\/form[a-z0-9-]+|(?:1[0-2]|0?[1-9])-(?:19|20)\d{2}|199A|1250|1202|897|28%|2[a-f]|1[a-b])$/i;
const IRS_TEMPLATE_LINE_RE = /\b(?:unrecap\.?\s*sec\.?\s*1250\b|section\s+1202\b|collectibles\s*\(28%\)|section\s+897\b|section\s+199a\b|(?:rev\s*\.?|revised|revision)\s*(?:(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s*[.,]*(?:\s*,)?(?:\s+\d{1,2}\s*,?)?|\d{1,2})[-/\s]+\d{4}\b|(?:www\.)?irs\.gov\/form[a-z0-9-]*\b|cat\.?\s*no(?:\.|\b)|omb(?:\s+(?:no(?:\.|\b)|number\b))?\s*[:#]?\s*1545-\d{4}(?:\s*,\s*1545-\d{4})*\b)/gi;
function stripEdgePunct(s: string): string { return s.trim().replace(/^[,;:()[\]"'‘’“”]+|[,;:()[\]"'‘’“”]+$/g, ''); }
function isItin(d: string): boolean {
  if (d.length !== 9 || !d.startsWith('9')) return false;
  const g = Number.parseInt(d.slice(3, 5), 10);
  return (g >= 50 && g <= 65) || (g >= 70 && g <= 88) || (g >= 90 && g <= 92) || (g >= 94 && g <= 99);
}
function sameHorizontalSegment(tokens: readonly PageToken[]): boolean {
  for (let i = 1; i < tokens.length; i += 1) {
    if (readingGapBetweenTokens(tokens[i - 1]!, tokens[i]!) > Math.max(tokens[i - 1]!.fontSize * 1.8, 16)) return false;
  }
  return true;
}
function lineHasSameSegmentRange(line: TextLine, start: number, end: number): PageToken[] {
  return line.tokens.filter((_, i) => line.tokenCharRanges[i]!.end > start && line.tokenCharRanges[i]!.start < end);
}
function getLocalSegmentAround(lineTokens: readonly PageToken[], idx: number): { readonly segTokens: readonly PageToken[]; readonly localIdx: number } {
  let start = idx, end = idx + 1;
  while (start > 0 && readingGapBetweenTokens(lineTokens[start - 1]!, lineTokens[start]!) <= Math.max(lineTokens[start - 1]!.fontSize * 1.8, 16)) start -= 1;
  while (end < lineTokens.length && readingGapBetweenTokens(lineTokens[end - 1]!, lineTokens[end]!) <= Math.max(lineTokens[end - 1]!.fontSize * 1.8, 16)) end += 1;
  return { segTokens: lineTokens.slice(start, end), localIdx: idx - start };
}
function isHouseNumberInStreetRun(segTokens: readonly PageToken[], localIdx: number): boolean {
  const prev = localIdx > 0 ? stripEdgePunct(segTokens[localIdx - 1]!.str) : '';
  if (PO_OR_UNIT_PREFIX_RE.test(prev)) return !(/^FL\.?$/i.test(prev) && ZIP5_RE.test(stripEdgePunct(segTokens[localIdx]!.str)) && isPrecededByUsState(segTokens, localIdx, false));
  if (localIdx > 0 && /^(?:form|tax|year|schedule|box|line|w-?2|1099|copy|for|in|as|of|page)$/i.test(prev)) return false;
  const after = segTokens.slice(localIdx + 1).map((t) => stripEdgePunct(t.str));
  if (after.length === 0 || !after.some((w) => STREET_SUFFIX_WORD_RE.test(w))) return false;
  const first = after[0] ?? '';
  if (/^points?$/i.test(first) && /^(?:paid|on|of|for)$/i.test(after[1] ?? '')) return false;
  return STREET_DIRECTIONAL_RE.test(first) || STREET_ORDINAL_RE.test(first) || /^[A-Za-z][A-Za-z.'’-]{1,20}$/.test(first);
}
function isPrecededByUsState(segTokens: readonly PageToken[], localIdx: number, segHasIdCue: boolean): boolean {
  if (localIdx < 2) return false;
  const rawState = segTokens[localIdx - 1]!.str.trim();
  if (/[:#]$/.test(rawState)) return false;
  const endsDot = /\.$/.test(rawState), stateNoDot = stripEdgePunct(rawState).replace(/\.$/, ''), stateTok = stateNoDot === 'Fl' ? 'FL' : stateNoDot, beforeStateRaw = segTokens[localIdx - 2]!.str.trim();
  if ((US_STATE_CODES.has(stateTok) || US_STATE_NAMES.has(stateTok.toLowerCase())) && beforeStateRaw.endsWith(','))
    return stateTok !== 'ID' || /^83[2-8]\d{2}(?:-\d{4})?$/.test(stripEdgePunct(segTokens[localIdx]!.str));
  if (!segHasIdCue && !endsDot && US_STATE_CODES.has(stateTok) && stateTok !== 'ID' && /^[A-Za-z]{2,}$/.test(stripEdgePunct(beforeStateRaw))) return true;
  return localIdx >= 3 && US_STATE_NAMES.has(`${stripEdgePunct(segTokens[localIdx - 2]!.str)} ${stateTok}`.toLowerCase()) && segTokens[localIdx - 3]!.str.trim().endsWith(',');
}
const PURE_CITY_STATE_ZIP_RE = /^[A-Za-z][A-Za-z .'-]{1,28},?\s+[A-Z]{2}\s+\d{5}(?:-\d{4})?$/;
const NON_ISSUER_ADDR_WORD_RE = /\b(?:residence|address|home|mailing|insured|customer|owner|beneficiary|taxpayer|employee|recipient|borrower|spouse|dependent)\b/i;
function isPositiveIssuerStreetLine(colText: string): boolean {
  const t = colText.trim();
  if (NON_ISSUER_ADDR_WORD_RE.test(t) || /\b(?:property|mortgage|wages|interest|dividends|securing)\b/i.test(t) || /:/.test(t)) return false;
  if (/^(?:p\.?\s*o\.?\s*box\s+\d+|(?:suite|ste\.?|unit|apt\.?|bldg\.?|building|floor|fl\.?|room|rm\.?)\b)/i.test(t)) return true;
  const words = t.split(/\s+/).map(stripEdgePunct);
  return /^(?:\d{1,6}[A-Za-z]?|one|two|three)$/i.test(words[0] ?? '') && words.slice(1).some((w) => STREET_SUFFIX_WORD_RE.test(w));
}
function findIssuerBlockTokenIndices(lines: readonly TextLine[]): ReadonlySet<number> {
  const out = new Set<number>();
  for (let i = 0; i < lines.length; i += 1) {
    const hdr = lines[i]!;
    if (!ISSUER_HEADER_RE.test(hdr.text)) continue;
    for (const seg of splitLineIntoSegments(hdr)) {
      if (!ISSUER_HEADER_RE.test(seg.map((t) => t.str).join(' '))) continue;
      const segMinX = seg[0]!.x;
      const minX = segMinX - 12;
      const maxX = Math.min(Math.max(seg[seg.length - 1]!.x + seg[seg.length - 1]!.w + 20, segMinX + 120), segMinX + 240);
      let stage: 'header' | 'corp' | 'addr' = 'header';
      let headerSkips = 0;
      let lastY = hdr.y + hdr.h, matchedCols = 0;
      for (let j = i + 1; j < lines.length && matchedCols < 6; j += 1) {
        const cand = lines[j]!;
        if (cand.y - lastY > Math.max(hdr.h * 3.2, 32)) break;
        const rawColToks = cand.tokens.filter((t) => t.x >= minX && t.x <= maxX);
        if (rawColToks.length === 0) continue;
        matchedCols += 1;
        const colToks = splitLineIntoSegments({ ...cand, tokens: rawColToks })[0] ?? rawColToks;
        const colText = colToks.map((t) => t.str).join(' ');
        if (stage === 'header') {
          if (headerSkips < 2 && /\b(?:street\s+address|city\s+or\s+town|state\s+or\s+province|zip\s+code|postal\s+code|telephone\s+no|foreign\s+postal)\b/i.test(colText) && !/\d/.test(colText)) {
            headerSkips += 1; lastY = cand.y + cand.h; continue;
          }
          if (hasLegalEntitySuffixSimple(colText) || KNOWN_ISSUER_INSTITUTION_RE.test(colText.trim())) {
            for (const t of colToks) out.add(t.tokenIndex);
            stage = 'corp'; lastY = cand.y + cand.h; continue;
          }
          break;
        }
        if (PURE_CITY_STATE_ZIP_RE.test(colText.trim()) && !NON_ISSUER_ADDR_WORD_RE.test(colText)) { for (const t of colToks) out.add(t.tokenIndex); break; }
        if (isPositiveIssuerStreetLine(colText)) { for (const t of colToks) out.add(t.tokenIndex); stage = 'addr'; lastY = cand.y + cand.h; continue; }
        if (stage === 'corp' && !NON_ISSUER_ADDR_WORD_RE.test(colText) && !/\b[A-Z]{2}\s+\d{5}(?:-\d{4})?\b/.test(colText) && hasLegalEntitySuffixSimple(colText)) { for (const t of colToks) out.add(t.tokenIndex); lastY = cand.y + cand.h; continue; }
        break;
      }
    }
  }
  return out;
}
function markInlineIdentifiersOnLine(
  line: TextLine,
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
  const tagMatch = (m: RegExpMatchArray, category: RedactionCategory, reason: string): void => {
    const val = m[1] ?? '', start = (m.index ?? 0) + m[0].lastIndexOf(val);
    tagRange(start, start + val.length, category, reason);
  };
  for (const m of norm.matchAll(INLINE_SSN_RE)) {
    const val = m[1] ?? '', digits = val.replace(/\D/g, '');
    if (digits.length < 4) continue;
    tagMatch(m, isItin(digits) ? 'ITIN' : 'SSN', 'inline_ssn');
  }
  for (const m of norm.matchAll(INLINE_DOB_RE)) tagMatch(m, 'DOB', 'inline_dob');
  for (const m of norm.matchAll(INLINE_PHONE_RE)) tagMatch(m, 'PHONE', 'inline_phone');
  for (const m of norm.matchAll(INLINE_ACCOUNT_RE)) {
    const val = m[1] ?? '';
    if (NON_INLINE_ACCOUNT_WORDS.has(val.split(/\s+/)[0]?.toLowerCase() ?? '') || TAX_YEAR_RE.test(val) || DOLLAR_RE.test(val) || DATE_NUMERIC_RE.test(val) || val.replace(/\D/g, '').length < 2) continue;
    tagMatch(m, 'ACCOUNT_NUMBER', 'inline_account');
  }
  for (let i = 0; i + 1 < line.tokens.length; i += 1) {
    const a = line.tokens[i]!, b = line.tokens[i + 1]!;
    if (/^\(\d{3}\)$/.test(a.str.trim()) && /^\d{3}[-.]\d{4}[,;.]?$/.test(normalizeTextDashesAndMasks(b.str.trim())) && sameHorizontalSegment([a, b])) {
      for (const tok of [a, b]) if (!inlineTags.has(tok.tokenIndex)) inlineTags.set(tok.tokenIndex, { category: 'PHONE', reason: 'paren_phone' });
    }
  }
  for (let i = 0; i + 2 < line.tokens.length; i += 1) {
    const a = line.tokens[i]!, b = line.tokens[i + 1]!, c = line.tokens[i + 2]!;
    const sa = stripEdgePunct(a.str), sb = stripEdgePunct(b.str), sc = stripEdgePunct(c.str);
    if (/^\d{3}$/.test(sa) && /^\d{2}$/.test(sb) && /^\d{4}$/.test(sc) && sameHorizontalSegment([a, b, c])) {
      const cat: RedactionCategory = isItin(sa + sb + sc) ? 'ITIN' : 'SSN';
      for (const tok of [a, b, c]) if (!inlineTags.has(tok.tokenIndex)) inlineTags.set(tok.tokenIndex, { category: cat, reason: 'spaced_ssn' });
    }
  }
  const scanInlineNames = (text: string, allowColonLess: boolean, tagFn: (s: number, e: number, r: string) => void): void => {
    const nm = ROLE_INLINE_NAME_RE.exec(text) ?? (allowColonLess ? ROLE_COLONLESS_NAME_RE.exec(text) : null) ?? INLINE_NAME_RE.exec(text);
    if (nm?.[1] !== undefined) {
      const rhs = trimInlineRoleNameRhs(nm[1]);
      if (rhs.length >= 2 && !isRedactedMarker(rhs) && !DOLLAR_RE.test(rhs) && !/^\d+$/.test(rhs) && !hasLegalEntitySuffixSimple(rhs, true) && !/[□☐☑]|\b(?:is\s+blind|was\s+born|were\s+born|dual-status|itemizes)\b/i.test(rhs) && !/^(?:n\/a|none|see\s+instructions|optional|required|box\b|line\b|and\s+(?:address|middle|initial|zip)|(?:street\s+)?address\b|(?:employee|recipient|payer|employer|lender|borrower|filer|taxpayer)(?:['’]s|s)?\b|social\s+security|tin\b|ssn\b|ein\b|street\b|city\b|state\b|zip\b)/i.test(rhs)) {
        const s0 = (nm.index ?? 0) + nm[0].lastIndexOf(nm[1]); tagFn(s0, s0 + rhs.length, 'inline_name');
      }
    }
    const fsHit = extractFilingStatusNameRange(text);
    if (fsHit !== null) tagFn(fsHit.start, fsHit.end, 'filing_status_name');
    const sm = SALUTATION_NAME_RE.exec(text);
    if (sm?.[1] !== undefined && !isRedactedMarker(sm[1]) && !/^(?:taxpayer|employee|recipient|sir|madam|customer|client)$/i.test(sm[1]))
      tagFn((sm.index ?? 0) + sm[0].lastIndexOf(sm[1]), (sm.index ?? 0) + sm[0].lastIndexOf(sm[1]) + sm[1].length, 'salutation_name');
    const pm = extractPayeeOrPreparedNameRange(text);
    if (pm !== null && !hasLegalEntitySuffixSimple(pm.value, true)) tagFn(pm.start, pm.end, 'inline_name');
  };
  scanInlineNames(line.text, false, (s, e, r) => tagRange(s, e, 'NAME', r));
  for (const seg of splitLineIntoSegments(line)) {
    scanInlineNames(seg.map((t) => t.str).join(' '), true, (s, e, r) => {
      let off = 0;
      for (const tok of seg) { const tEnd = off + tok.str.length; if (tEnd > s && off < e && !isRedactedMarker(tok.str) && !inlineTags.has(tok.tokenIndex)) inlineTags.set(tok.tokenIndex, { category: 'NAME', reason: r }); off = tEnd + 1; }
    });
  }
}
function markAmbiguousDigitRunsOnLine(line: TextLine, out: Map<number, string>, pageHasBirthCue: boolean): void {
  const flush = (toks: PageToken[], digits: number, minT: number, minD: number, maxD: number, reason: string): void => {
    if (toks.length >= minT && digits >= minD && digits <= maxD) for (const t of toks) if (!out.has(t.tokenIndex)) out.set(t.tokenIndex, reason);
  };
  if (!OMB_LINE_RE.test(line.text)) {
    let runToks: PageToken[] = [], runDigits = 0, grpToks: PageToken[] = [], grpDigits = 0;
    for (const tok of line.tokens) {
      const s = normalizeTextDashesAndMasks(tok.str.trim()), isComb = /^\d{1,2}-?$|^-?\d{1,2}$|^-$/.test(s);
      const prevC = runToks[runToks.length - 1];
      if (isComb && (prevC === undefined || readingGapBetweenTokens(prevC, tok) <= Math.max(prevC.fontSize * 2.2, 22))) { runToks.push(tok); runDigits += (s.match(/\d/g) ?? []).length; }
      else { flush(runToks, runDigits, 4, 5, 99, 'comb_digits'); runToks = isComb ? [tok] : []; runDigits = isComb ? (s.match(/\d/g) ?? []).length : 0; }
      const raw = stripEdgePunct(tok.str), isPart = /^\d{3,5}$/.test(raw), prevG = grpToks[grpToks.length - 1];
      if (isPart && (prevG === undefined || readingGapBetweenTokens(prevG, tok) <= Math.max(prevG.fontSize * 1.8, 16))) { grpToks.push(tok); grpDigits += raw.length; }
      else { flush(grpToks, grpDigits, 3, 10, 19, 'grouped_digits'); grpToks = isPart ? [tok] : []; grpDigits = isPart ? raw.length : 0; }
    }
    flush(runToks, runDigits, 4, 5, 99, 'comb_digits');
    flush(grpToks, grpDigits, 3, 10, 19, 'grouped_digits');
  }
  const isRevBefore = (idx: number): boolean => {
    const p1 = line.tokens[idx - 1];
    if (!p1 || !sameHorizontalSegment([p1, line.tokens[idx]!])) return false;
    if (/^(?:rev\.?|revised|revision)$/i.test(stripEdgePunct(p1.str))) return true;
    const p2 = line.tokens[idx - 2];
    return p1.str.trim() === '.' && !!p2 && sameHorizontalSegment([p2, p1, line.tokens[idx]!]) && /^(?:rev|revised|revision)$/i.test(stripEdgePunct(p2.str));
  };
  const hasBirth = pageHasBirthCue || hasRealBirthCue(line.text);
  for (let i = 0; i < line.tokens.length; i += 1) {
    if (!MONTH_NAME_RE.test(stripEdgePunct(line.tokens[i]!.str))) continue;
    const prev = line.tokens[i - 1], next = line.tokens[i + 1], next2 = line.tokens[i + 2];
    if (prev && next && /^(?:0?[1-9]|[12]\d|3[01])$/.test(stripEdgePunct(prev.str)) && /^(?:19|20)\d{2}$/.test(stripEdgePunct(next.str)) && sameHorizontalSegment([prev, line.tokens[i]!, next]) && (hasBirth || !isRevBefore(i - 1))) {
      out.set(prev.tokenIndex, 'textual_date_component'); out.set(next.tokenIndex, 'textual_date_component');
    }
    if (next && next2 && /^(?:0?[1-9]|[12]\d|3[01])$/.test(stripEdgePunct(next.str)) && /^(?:19|20)\d{2}$/.test(stripEdgePunct(next2.str)) && sameHorizontalSegment([line.tokens[i]!, next, next2]) && !/\b(?:were|was)\s+born\s+before\s+january\s+2,\s+(?:19|20)\d{2}\b/i.test(line.text) && (hasBirth || !isRevBefore(i))) {
      out.set(next.tokenIndex, 'textual_date_component'); out.set(next2.tokenIndex, 'textual_date_component');
    }
  }
  if (hasBirth) {
    const hasMonth = line.tokens.some((t) => MONTH_NAME_RE.test(stripEdgePunct(t.str)));
    const dayToks = line.tokens.filter((t) => /^(?:0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?$/i.test(stripEdgePunct(t.str)));
    const yearToks = line.tokens.filter((t) => /^(?:19|20)\d{2}$/.test(stripEdgePunct(t.str)));
    if (hasMonth && yearToks.length > 0) for (const t of [...dayToks, ...yearToks]) out.set(t.tokenIndex, 'textual_date_component');
    else if (line.tokens.length === 1 && yearToks.length === 1) out.set(yearToks[0]!.tokenIndex, 'year_near_birth_cue');
  }
}
function classifySingleToken(
  tok: PageToken, idxInLine: number, line: TextLine, ocrUsed: boolean, pageHasBirthCue: boolean,
  inIssuerBlock: boolean, aboveCaption: string, inlineTag: { readonly category: RedactionCategory; readonly reason: string } | undefined,
  ambiguousRunReason: string | undefined, amountTokenIndices: ReadonlySet<number>, rowLeftIdCue: boolean, rowLeftCaption: string,
  pageIsIrs: boolean, pageIs8949: boolean,
): { readonly tokenClass: TokenClass; readonly reason: string; readonly valueKind?: ValueTokenKind; readonly identifierKind?: RedactionCategory } {
  const raw = tok.str.trim();
  const clean = stripEdgePunct(raw);
  const norm = normalizeTextDashesAndMasks(clean);
  const upper = norm.toUpperCase();
  const { segTokens, localIdx } = getLocalSegmentAround(line.tokens, idxInLine);
  if (isRedactedMarker(raw)) return { tokenClass: 'structural', reason: 'redacted_marker' };
  // Collect ALL signals and ALL KeepProofs BEFORE deciding via total `decide(signals, proofs)`!
  const signals: Signal[] = [];
  const proofs: KeepProof[] = [];
  const segText = segTokens.map((t) => t.str).join(' ');
  let prefixStart = 0;
  for (let k = localIdx - 1; k >= 0; k -= 1) {
    const ps = normalizeTextDashesAndMasks(stripEdgePunct(segTokens[k]!.str));
    if (!TAX_YEAR_RE.test(ps) && /\d{2}-\d{7}|\d{3}-\d{2}-\d{4}|\$|\d{4,}|\d{1,3}(?:,\d{3})+|\d+\.\d+/.test(ps)) { prefixStart = k + 1; break; }
  }
  const prefixText = segTokens.slice(prefixStart, localIdx).map((t) => t.str).join(' ');
  const segHasBirthCue = hasRealBirthCue(segText);
  const aboveWithoutEmployer = maskPositiveNonId(aboveCaption);
  const aboveExplicit = NON_EMPLOYER_ID_LABEL_RE.test(aboveWithoutEmployer), aboveAcct = lastAccountColonEnd(aboveWithoutEmployer) >= 0;
  const aboveHasIdCue = aboveExplicit || aboveAcct;
  const prefixNoEmp = maskPositiveNonId(prefixText);
  const prefixExplicitEnd = lastMatchEnd(NON_EMPLOYER_ID_LABEL_RE, prefixNoEmp), prefixAcctEnd = lastAccountColonEnd(prefixNoEmp);
  const nonEmpEnd = Math.max(prefixExplicitEnd, prefixAcctEnd);
  const sameLineIdCue = nonEmpEnd >= 0 || rowLeftIdCue || /\bending\s+in\b/i.test(prefixText);
  const explicitIdCue = sameLineIdCue || (aboveHasIdCue && !(FINANCIAL_PROOF_RE.test(prefixText) && !sameLineIdCue));
  const bareAcctOnly = prefixExplicitEnd < 0 && !/\bending\s+in\b/i.test(prefixText) && !aboveExplicit && (prefixAcctEnd >= 0 || aboveAcct);
  const segHasIdCue = sameLineIdCue || SEGMENT_IDENTIFIER_CUE_RE.test(prefixText);
  const segHasIdOrBirthCue = segHasIdCue || segHasBirthCue;
  const segTokStart = segTokens.slice(0, localIdx).reduce((acc, t) => acc + t.str.length + 1, 0);
  const segTokCs = segTokStart + tok.str.length - tok.str.replace(/^[\s,;:()[\]"'‘’“”]+/, '').length;
  const segTokCe = segTokStart + tok.str.replace(/[\s,;:()[\]"'‘’“”]+$/, '').length;
  const tokInIrsTemplate = [...segText.replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-').matchAll(IRS_TEMPLATE_LINE_RE)].some((m) => segTokCs >= (m.index ?? 0) && segTokCe <= (m.index ?? 0) + m[0].length);
  if (inIssuerBlock) proofs.push({ kind: 'issuerBlock', label: 'issuer_header' });
  if (inlineTag !== undefined) {
    if (inlineTag.category === 'NAME') signals.push({ kind: 'label', role: 'person', reason: inlineTag.reason });
    else if (inlineTag.category === 'STREET_ADDRESS') signals.push({ kind: 'label', role: 'address', reason: inlineTag.reason });
    else signals.push({ kind: 'shape', category: inlineTag.category, reason: inlineTag.reason });
  }
  if (SSN_TOKEN_RE.test(norm) || /(?:^|[^\d])\d{3}-\d{2}-\d{4}(?=[^\d]|$)/.test(norm)) {
    const d = (/\d{3}[-.]\d{2}[-.]\d{4}/.exec(norm)?.[0] ?? norm).replace(/\D/g, '');
    signals.push({ kind: 'shape', category: isItin(d) ? 'ITIN' : 'SSN', reason: 'ssn_shape' });
  }
  if (MASKED_SSN_TOKEN_RE.test(norm) || MASKED_ALL_X_RE.test(norm)) signals.push({ kind: 'shape', category: 'SSN', reason: 'masked_ssn_shape' });
  if (SSN_FRAGMENT_RE.test(norm)) signals.push({ kind: 'shape', category: 'SSN', reason: 'ssn_fragment' });
  if (EMAIL_TOKEN_RE.test(clean)) signals.push({ kind: 'shape', category: 'EMAIL', reason: 'email_shape' });
  if (PHONE_TOKEN_RE.test(norm)) signals.push({ kind: 'shape', category: 'PHONE', reason: 'phone_shape' });
  if (PTIN_TOKEN_RE.test(upper)) signals.push({ kind: 'shape', category: 'ACCOUNT_NUMBER', reason: 'ptin_shape' });
  if (isValidIban(upper)) signals.push({ kind: 'shape', category: 'ACCOUNT_NUMBER', reason: 'iban_shape' });
  if (EIN_TOKEN_RE.test(norm)) signals.push({ kind: 'shape', category: 'EIN', reason: 'ein_shape' });
  if (ZIP_PLUS4_RE.test(norm) && isPrecededByUsState(segTokens, localIdx, segHasIdCue)) signals.push({ kind: 'shape', category: 'STREET_ADDRESS', reason: 'zip_plus4' });
  if (ZIP_EXT_ONLY_RE.test(norm) && localIdx > 0 && ZIP5_RE.test(stripEdgePunct(segTokens[localIdx - 1]!.str)) && isPrecededByUsState(segTokens, localIdx - 1, segHasIdCue)) signals.push({ kind: 'shape', category: 'STREET_ADDRESS', reason: 'zip_plus4_suffix' });
  if (STRUCTURED_HYPHEN_ID_RE.test(upper) && !NON_ACCOUNT_CODE_PREFIX_RE.test(upper) && !IRS_FORM_TOKEN_RE.test(upper)) signals.push({ kind: 'shape', category: 'ACCOUNT_NUMBER', reason: 'structured_account_shape' });
  if (ALPHA_PREFIX_ID_RE.test(upper) && !isValidIsin(upper) && !IRS_FORM_TOKEN_RE.test(upper)) signals.push({ kind: 'shape', category: 'ACCOUNT_NUMBER', reason: 'alpha_account_shape' });
  // F3 + Opus P1-1: Explicit non-employer ID label signal on EIN, decimal, comma-grouped, or trailing-dash values (bare ungrouped integers stay ambiguous!).
  const unsignedNorm = norm.replace(/^[-+]+|[-+]+$/g, '');
  if (explicitIdCue && /\d/.test(norm) && !raw.includes('$') && !(localIdx > 0 && segTokens[localIdx - 1]!.str.trim() === '$') && !(ZIP5_RE.test(clean) && isPrecededByUsState(segTokens, localIdx, false)) && !(bareAcctOnly && /^(?:\d{1,3}(?:,\d{3})+|\d{1,4})\.\d{2}$/.test(unsignedNorm)) &&
      (EIN_TOKEN_RE.test(unsignedNorm) || DECIMAL_QTY_RE.test(unsignedNorm) || /^\d+\.\d+$/.test(unsignedNorm) || /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(unsignedNorm) || (/\bcontrol\s+(?:number|no\.?|#)\b/i.test(aboveCaption + ' ' + prefixText) && /^\d{4,12}$/.test(unsignedNorm)))) {
    signals.push({ kind: 'label', role: 'id', reason: 'labelled_id_value' });
  }
  // F1 + Opus P0-2: Street address run (including lettered house numbers like "12A Oak Street") BEFORE box-code rules!
  if ((/^\d{1,5}[A-Za-z]?$/.test(clean) || NUMBER_WORD_RE.test(clean)) && !(localIdx === 0 && EXPLICIT_ADDR_LABEL_RE.test(segText)) && isHouseNumberInStreetRun(segTokens, localIdx)) {
    signals.push({ kind: 'streetRun', reason: 'street_house_number' });
  }
  const isNonIssAddr = (s: string) => EXPLICIT_ADDR_LABEL_RE.test(s) && !/\b(?:employer|payer|filer|lender)(?:['’]s|s)?\b/i.test(s);
  const isBox7Cond = (s: string) => /\bif\s+address(?:\s+or\s+description)?\s+of\s+property\s+securing\b|\bis\s+the\s+same\s+as\b|\bpayer['’]?s?\/borrower['’]?s?\s+address\b|\bthe\s+box\s+is\s+checked\b|\baddress\s+or\s+description\s+is\b|\b(?:entered\s+)?in\s+box\s+8\b/i.test(s);
  const isAddrCaptionInstr = isBox7Cond(segText) || isPureCityStateZip(segText) || /\b(?:number\s+and\s+street|apt\.?\s*no\.?|see\s+instructions|p\.?o\.?\s*box|city(?:\s+or|,)?\s*town|state\s+or\s+province|zip\s+code|reported\s+in|these\s+points|boxes?\s+\d|furnished\s+to\s+the\s+irs)\b/i.test(segText);
  const inlineAddrM = EXPLICIT_ADDR_LABEL_RE.exec(segText);
  const afterInlineAddr = inlineAddrM !== null && isNonIssAddr(segText) && segTokCs >= inlineAddrM.index + inlineAddrM[0].length;
  const explicitAddrCue = !inIssuerBlock && !isAddrCaptionInstr && ((isNonIssAddr(aboveCaption) && !isBox7Cond(aboveCaption)) || afterInlineAddr || (rowLeftCaption.length > 0 && isNonIssAddr(rowLeftCaption) && !isBox7Cond(rowLeftCaption)));
  if (explicitAddrCue && /[A-Za-z]{2,}/.test(clean) && !DOLLAR_RE.test(raw) && !isRedactedMarker(raw) && !US_STATE_CODES.has(clean) && !EXPLICIT_ADDR_LABEL_RE.test(clean) && (STREET_SUFFIX_WORD_RE.test(clean) || segTokens.some((st) => STREET_SUFFIX_WORD_RE.test(stripEdgePunct(st.str))))) signals.push({ kind: 'label', role: 'address', reason: 'labelled_property_address' });
  if (!inIssuerBlock && !DOLLAR_RE.test(raw) && isAptNoValueToken(raw, clean, aboveCaption, isAddrCaptionInstr)) signals.push({ kind: 'label', role: 'address', reason: 'apt_no_value' });
  const isPayeeHdr = EXPLICIT_PAYEE_ANCHOR_RE.test(aboveCaption) || EXPLICIT_PAYEE_ANCHOR_RE.test(rowLeftCaption);
  const isPayeeCont = EXPLICIT_PAYEE_ANCHOR_RE.test(aboveCaption) && /(?:\b(?:or|and)|&)\s*$/i.test(aboveCaption.trim());
  const underRoleHdr = !inIssuerBlock && (STANDALONE_PERSON_ROLE_RE.test(aboveCaption.trim()) || STANDALONE_PERSON_ROLE_RE.test(rowLeftCaption.trim()) || isPayeeCont || FILING_STATUS_STACKED_NAME_CUE_RE.test(aboveCaption) || FILING_STATUS_NAME_CUE_RE.test(rowLeftCaption)) && !STANDALONE_PERSON_ROLE_RE.test(segText.trim()) && !FILING_STATUS_NAME_CUE_RE.test(segText);
  const leadPayeeHit = underRoleHdr ? extractLeadingPayeeNamePrefix(segText, isPayeeHdr) : null;
  if (leadPayeeHit !== null && !hasLegalEntitySuffixSimple(leadPayeeHit.value, true) && segTokStart + tok.str.length > leadPayeeHit.start && segTokStart < leadPayeeHit.end && !isRedactedMarker(raw) && !DOLLAR_RE.test(raw)) signals.push({ kind: 'label', role: 'person', reason: 'role_labelled_name' });
  if (!inIssuerBlock && isExplicitNameColToken({ raw, clean, segText, lineText: line.text, aboveCap: aboveCaption, isPastLineStart: tok.x > line.tokens[0]!.x + 40 })) signals.push({ kind: 'label', role: 'person', reason: 'explicit_name_col' });
  if (!inIssuerBlock && EXPLICIT_ACCOUNT_BOX_HDR_RE.test(aboveCaption) && !EMPLOYER_STATE_ID_LINE_RE.test(aboveCaption) && segTokens.length <= 2 && isAnchoredAccountCodeToken(raw, segTokens.length === 1)) signals.push({ kind: 'shape', category: 'ACCOUNT_NUMBER', reason: 'anchored_account_code' });
  if (isAnchoredPinToken(clean, segTokens.map((t) => t.str), PIN_HDR_RE.test(aboveCaption) || PIN_HDR_RE.test(prefixText) || PIN_HDR_RE.test(rowLeftCaption), ambiguousRunReason === 'comb_digits')) signals.push({ kind: 'shape', category: 'ACCOUNT_NUMBER', reason: 'anchored_pin' });
  if (UNIT_ALNUM_RE.test(clean) && localIdx > 0 && PO_OR_UNIT_PREFIX_RE.test(stripEdgePunct(segTokens[localIdx - 1]!.str))) signals.push({ kind: 'streetRun', reason: 'street_unit_designator' });
  if (STREET_ORDINAL_RE.test(clean) && segTokens.slice(localIdx + 1).some((t) => STREET_SUFFIX_WORD_RE.test(stripEdgePunct(t.str)))) signals.push({ kind: 'streetRun', reason: 'street_ordinal' });
  if (signals.length > 0) {
    const decision = decide(signals, proofs);
    if (decision.kind === 'identifier') return { tokenClass: 'identifier', reason: decision.reason, identifierKind: decision.category };
    if (decision.kind === 'keep') return { tokenClass: 'structural', reason: 'issuer_block_kept' };
    return { tokenClass: 'ambiguous', reason: decision.reason };
  }
  if (ambiguousRunReason === 'comb_digits' && (/\b(?:social\s+security|ssn|tin|routing|account)\b/i.test(aboveCaption) || /\b(?:routing|account)\s+number\b/i.test(line.text))) return { tokenClass: 'identifier', reason: 'comb_labelled_id', identifierKind: /\b(?:social\s+security|ssn|tin)\b/i.test(aboveCaption) ? 'SSN' : 'ACCOUNT_NUMBER' };
  if (ambiguousRunReason !== undefined) return { tokenClass: 'ambiguous', reason: ambiguousRunReason };
  const prevTokRaw = localIdx > 0 ? segTokens[localIdx - 1]!.str.trim() : '';
  const isDetachedDollarAmt = /^(?:\$|us\$|usd)$/i.test(prevTokRaw) && /^\d+(?:,\d{3})*(?:\.\d{1,2})?$/.test(clean);
  const hasFinProof = FINANCIAL_PROOF_RE.test(prefixText) || FINANCIAL_PROOF_RE.test(aboveCaption) || /^\s*\d{1,2}[a-z]?\s+[A-Za-z]/i.test(prefixText);
  const unprovenBareNum = !raw.includes('$') && !isDetachedDollarAmt && /[A-Za-z]{2,}/.test(prefixText) && !hasFinProof && (/^\d{1,3}(?:,\d{3})+$/.test(clean) || DECIMAL_QTY_RE.test(clean) || (/:\s*$/.test(prefixText.trim()) && (/^\d{5,}\.\d{2}$/.test(clean) || (PERSON_ROLE_NUM_RE.test(prefixText) && /^\d+(?:,\d{3})*\.\d{2}$/.test(clean)))));
  if (unprovenBareNum) return { tokenClass: 'ambiguous', reason: 'unproven_non_financial_number' };
  if (parseMoneyToken(raw, ocrUsed) !== null || isDetachedDollarAmt || amountTokenIndices.has(tok.tokenIndex)) {
    const amtProof: KeepProof = { kind: 'amount', amount: `amt:${tok.page}:${tok.tokenIndex}` as DisplayedAmountId };
    if (decide([], [amtProof]).kind === 'keep') return { tokenClass: 'value', reason: 'dollar_amount', valueKind: 'dollar' };
  }
  if (PERCENT_RE.test(raw)) return { tokenClass: 'value', reason: 'percentage', valueKind: 'percentage' };
  if (DECIMAL_QTY_RE.test(clean)) return { tokenClass: 'value', reason: 'decimal_quantity', valueKind: 'share_count' };
  if (isValidIsin(upper)) return { tokenClass: 'value', reason: 'valid_isin', valueKind: 'isin' };
  if (/[A-Z]/.test(upper) && isValidCusip(upper)) {
    const lineHasFinCue = /\bcusip\b/i.test(line.text) || line.tokens.some((t) => DOLLAR_RE.test(t.str) || DECIMAL_QTY_RE.test(stripEdgePunct(t.str)));
    if (lineHasFinCue) return { tokenClass: 'value', reason: 'alphanumeric_cusip', valueKind: 'alnum_cusip' };
  }
  if (DATE_NUMERIC_RE.test(clean)) {
    const lineHasBirth = hasRealBirthCue(line.text);
    if ((FINANCIAL_DATE_ROW_RE.test(line.text) || FINANCIAL_DATE_ROW_RE.test(aboveCaption) || pageIs8949 || (pageIsIrs && /\bcreated\b/i.test(line.text))) && !lineHasBirth && !pageHasBirthCue) return { tokenClass: 'value', reason: 'financial_trade_date', valueKind: 'trade_date' };
    return { tokenClass: 'ambiguous', reason: pageHasBirthCue || lineHasBirth ? 'date_near_birth_cue' : 'unlabelled_date' };
  }
  if (!/\d/.test(clean)) {
    if (clean.length === 0 || PUNCT_ONLY_RE.test(clean)) return { tokenClass: 'structural', reason: 'punctuation' };
    const lower = clean.toLowerCase();
    if (TAX_BOILERPLATE_WORDS.has(lower) || US_STATE_CODES.has(clean) || US_STATE_NAMES.has(lower) || IRS_FORM_TOKEN_RE.test(clean)) return { tokenClass: 'structural', reason: 'closed_tax_caption' };
    if (tokInIrsTemplate && IRS_TEMPLATE_TOKEN_RE.test(clean) && decide([], [{ kind: 'templateText', form: 'IRS', phrase: clean, at: bboxFromToken(tok) }]).kind === 'keep') return { tokenClass: 'structural', reason: 'irs_template_text' };
    if (isPlainProseOrIrsPunct(raw, clean, segText)) return { tokenClass: 'structural', reason: 'alphabetic_prose_ner_governed' };
    if (RAW_MASK_GLYPH_RE.test(raw)) return { tokenClass: 'ambiguous', reason: 'masked_non_digit' };
    return { tokenClass: 'ambiguous', reason: 'unclassified_non_numeric' };
  }
  if (tokInIrsTemplate && OMB_LINE_RE.test(segText) && /^1545-\d{4}$/.test(norm)) return { tokenClass: 'structural', reason: 'omb_number' };
  if (!explicitIdCue && !segHasBirthCue && (EMPLOYER_STATE_ID_LINE_RE.test(prefixText) || EMPLOYER_STATE_ID_LINE_RE.test(aboveCaption)) && /^[A-Z0-9-]{4,14}$/i.test(norm)) return { tokenClass: 'structural', reason: 'employer_state_id' };
  if (tokInIrsTemplate && (IRS_TEMPLATE_TOKEN_RE.test(norm) || (!pageHasBirthCue && !segHasBirthCue && /^(?:0?[1-9]|[12]\d|3[01])$/.test(clean)))) return { tokenClass: 'structural', reason: 'irs_template_text' };
  if (IRS_FORM_TOKEN_RE.test(norm) && (!NUMERIC_IRS_FORM_RE.test(norm) || (!segHasIdOrBirthCue && (!aboveHasIdCue || (localIdx > 0 && /^form$/i.test(stripEdgePunct(segTokens[localIdx - 1]!.str))))))) return { tokenClass: 'structural', reason: 'irs_form_id' };
  if (FORM_GLUED_RE.test(clean)) return { tokenClass: 'structural', reason: 'irs_form_id' };
  if (PAGE_GLUED_RE.test(clean)) return { tokenClass: 'structural', reason: 'page_counter' };
  const adjYearForm = (localIdx > 0 && /^(?:form|year|copy|w-?2|1099|1098|1040)$/i.test(stripEdgePunct(segTokens[localIdx - 1]!.str))) ||
    (localIdx + 1 < segTokens.length && /^(?:form|w-?2|1099|1098|1040)$/i.test(stripEdgePunct(segTokens[localIdx + 1]!.str)));
  if (TAX_YEAR_RE.test(clean) && !segHasIdOrBirthCue && (!aboveHasIdCue || adjYearForm)) return { tokenClass: 'structural', reason: 'tax_year' };
  if (ZIP5_RE.test(clean) && isPrecededByUsState(segTokens, localIdx, segHasIdCue)) return { tokenClass: 'structural', reason: 'zip_after_state' };
  if (/^(?:401\(?k\)?|403\(?b\)?|457\(?b\)?)$/i.test(clean)) return { tokenClass: 'structural', reason: 'retirement_plan_code' };
  if (isOfficialIrsStructuralNum({ raw, clean, prevWord: localIdx > 0 ? stripEdgePunct(segTokens[localIdx - 1]!.str) : '', nextWord: localIdx + 1 < segTokens.length ? stripEdgePunct(segTokens[localIdx + 1]!.str) : '', segText, lineText: line.text, aboveCap: aboveCaption, pageIsIrs, segHasIdCue, aboveHasIdCue, segHasBirthCue, pageHasBirthCue })) return { tokenClass: 'structural', reason: 'irs_template_text' };
  if (BOX_CODE_RE.test(clean.replace(/\.$/, ''))) {
    const prevWord = localIdx > 0 ? stripEdgePunct(segTokens[localIdx - 1]!.str) : '';
    const nextWord = localIdx + 1 < segTokens.length ? stripEdgePunct(segTokens[localIdx + 1]!.str) : '';
    const explicitBoxPrefix = /^(?:box|line|part|page|copy|schedule|form|code|w-?2|1099|1040|1098|1095)$/i.test(prevWord);
    const prevIsMoney = localIdx > 0 && /^\d$/.test(clean) && /\.\d$/.test(segTokens[localIdx - 1]!.str.trim());
    const isKnownBoxKeyword = /^(?:of|wages|federal|state|local|social|medicare|tips|code|other|total|ordinary|qualified|foreign|interest|dividends|proceeds|cost|basis|acquired|sold|tax|withheld|allocated|dependent|nonqualified|wash|sale|short|long|gross|address|mortgage|nonemployee|compensation|nondividend|cash|noncash|exempt|exempt-interest|tax-exempt|bond|market|early|specified|fatca|investment|unrecap|section|collectibles)$/i.test(nextWord);
    const primaryBoxRe = /^(?:wages|interest|dividends|ordinary|qualified|federal|social|medicare|nonemployee|mortgage|tuition|refund|tax|state|local|gross|taxable|capital|adjusted|standard|itemized|deductions?|income|tips|allocated|dependent|distributions?|proceeds|cost|basis|rents?|royalties|substitute|excess|backup|foreign|exempt)$/i; const isPrimaryBoxTitle = primaryBoxRe.test(nextWord) || (/^(?:total|net)$/i.test(nextWord) && localIdx + 2 < segTokens.length && primaryBoxRe.test(stripEdgePunct(segTokens[localIdx + 2]!.str)));
    const isStateLocalTaxBox = /^(?:state|local)$/i.test(nextWord) && localIdx + 2 < segTokens.length && /^(?:tax|income)$/i.test(stripEdgePunct(segTokens[localIdx + 2]!.str));
    const hasStructuralNeighbor = explicitBoxPrefix || (!prevIsMoney && !segHasBirthCue && isStateLocalTaxBox) || (!prevIsMoney && !sameLineIdCue && !rowLeftIdCue && !segHasBirthCue && isPrimaryBoxTitle) || (!prevIsMoney && !explicitIdCue && !segHasIdOrBirthCue && !aboveHasIdCue && !rowLeftIdCue && (isKnownBoxKeyword || /^of$/i.test(prevWord) || (localIdx === 0 && nextWord.length >= 2 && /[A-Za-z]{2,}/.test(nextWord))));
    if (hasStructuralNeighbor) return { tokenClass: 'structural', reason: 'box_or_line_number' };
  }
  if (/^\d{9}$/.test(clean) && isValidAbaRouting(clean)) return { tokenClass: 'ambiguous', reason: 'bare_nine_digit' };
  return { tokenClass: 'ambiguous', reason: /^\d+$/.test(clean) ? 'bare_digits' : 'unclassified_alphanumeric' };
}
export function classifyPageTokens(
  page: PageData,
  options: { readonly includeInvisibleText?: boolean } = {},
): readonly ClassifiedToken[] {
  const includeInvisible = options.includeInvisibleText === true;
  const explainedWidgetIdx = new Set((page.explainedWidgetTokens ?? []).map((t) => t.tokenIndex));
  const visible = page.tokens.filter((t) => (t.provenance !== 'annot' || explainedWidgetIdx.has(t.tokenIndex)) && (includeInvisible || t.invisibleText !== true) && t.occludedByLaterPaint !== true && t.x + t.w > 0 && t.y + t.h > 0 && t.x < page.width && t.y < page.height && t.str.trim().length > 0);
  const lines = groupTokensIntoLines(visible);
  const issuerTokens = findIssuerBlockTokenIndices(lines);
  const pageHasBirthCue = lines.some((l) => hasRealBirthCue(l.text));
  const pageTextAll = lines.map((l) => l.text).join(' ');
  const pageIsIrs = OFFICIAL_IRS_PAGE_RE.test(pageTextAll);
  const pageIs8949 = /\bform\s+8949\b|sales\s+and\s+other\s+dispositions\s+of\s+capital\s+assets/i.test(pageTextAll);
  const amountTokenIndices = new Set<number>();
  for (const ar of page.amountReads ?? extractPageAmountReads(page)) {
    if (ar.kind === 'amount') for (const k of ar.amount.glyphs) amountTokenIndices.add(Number(k.split(':')[1]));
  }
  const results: ClassifiedToken[] = [];
  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li]!;
    const segs = splitLineIntoSegments(line);
    const inlineTags = new Map<number, { readonly category: RedactionCategory; readonly reason: string }>();
    const ambiguousRuns = new Map<number, string>();
    markInlineIdentifiersOnLine(line, inlineTags);
    markAmbiguousDigitRunsOnLine(line, ambiguousRuns, pageHasBirthCue);
    for (let i = 0; i < line.tokens.length; i += 1) {
      const tok = line.tokens[i]!;
      let aboveCap = /[A-Za-z0-9]/.test(tok.str) ? columnCaptionAbove(lines, li, tok) : '';
      const aboveDy = li > 0 ? tok.y - (lines[li - 1]!.y + lines[li - 1]!.h) : Infinity;
      if (aboveCap.length > 0 && li >= 2 && /^(?:securing\s+)?mortgage\b/i.test(aboveCap.trim())) {
        const above2 = columnCaptionAbove(lines.slice(0, li), li - 1, tok);
        if (EXPLICIT_ADDR_LABEL_RE.test(above2)) aboveCap = above2;
      }
      if (aboveCap.length > 0 && (STANDALONE_PERSON_ROLE_RE.test(aboveCap.trim()) || EXPLICIT_NAME_COL_HDR_RE.test(aboveCap) || APT_NO_HDR_RE.test(aboveCap) || FILING_STATUS_NAME_CUE_RE.test(aboveCap)) && aboveDy > 24) aboveCap = '';
      if (aboveCap.length === 0 && /\d/.test(tok.str)) {
        for (let k = li - 1; k >= Math.max(0, li - 2); k -= 1) {
          const pl = lines[k]!;
          if (tok.y - (pl.y + pl.h) <= 28 && PIN_HDR_RE.test(pl.text) && pl.tokens.some((t) => Math.abs(t.x - tok.x) <= 140)) { aboveCap = pl.text; break; }
        }
      }
      if (aboveCap.length > 0 && (NON_EMPLOYER_ID_LABEL_RE.test(maskPositiveNonId(aboveCap)) || lastAccountColonEnd(maskPositiveNonId(aboveCap)) >= 0) && aboveDy > 34) aboveCap = '';
      let rowLeftIdCue = false;
      let rowLeftCaption = '';
      const mySegI = segs.findIndex((sg) => sg.some((t) => t.tokenIndex === tok.tokenIndex));
      if (mySegI > 0) {
        const ps = segs[mySegI - 1]!, pt = ps.map((t) => t.str).join(' ');
        const gapToSeg = segs[mySegI]![0]!.x - (ps[ps.length - 1]!.x + ps[ps.length - 1]!.w);
        if (gapToSeg <= 400 && !/\d{2,}|\[REDACTED/i.test(pt)) {
          if (aboveCap.length === 0 || (!ISSUER_HEADER_RE.test(pt) && STANDALONE_PERSON_ROLE_RE.test(pt.trim())) || EXPLICIT_ADDR_LABEL_RE.test(pt) || PIN_HDR_RE.test(pt)) rowLeftCaption = pt;
          if (aboveCap.length === 0) {
            const ptMasked = maskPositiveNonId(pt);
            const segIsBoxCap = segs[mySegI]!.length >= 2 && BOX_CODE_RE.test(stripEdgePunct(tok.str)) && /^[A-Za-z]{2,}/.test(stripEdgePunct(segs[mySegI]![1]!.str));
            if (!segIsBoxCap && segs[mySegI]![0]!.tokenIndex === tok.tokenIndex && (NON_EMPLOYER_ID_LABEL_RE.test(ptMasked) || lastAccountColonEnd(ptMasked) >= 0)) rowLeftIdCue = true;
          }
        }
      }
      if (aboveCap.length === 0 && li > 0 && /\d/.test(tok.str) && aboveDy <= 34 && !/\d{2,}|\[REDACTED/i.test(lines[li - 1]!.text)) {
        for (const ps of splitLineIntoSegments(lines[li - 1]!)) {
          const pt = ps.map((t) => t.str).join(' ').trim();
          const ptMasked = maskPositiveNonId(pt);
          if (ps[0]!.x <= tok.x && tok.x - (ps[ps.length - 1]!.x + ps[ps.length - 1]!.w) <= 160 && !/\d{2,}/.test(pt) && (NON_EMPLOYER_ID_LABEL_RE.test(ptMasked) || lastAccountColonEnd(ptMasked) >= 0)) { aboveCap = pt; break; }
        }
      }
      const cls = classifySingleToken(tok, i, line, page.ocrUsed, pageHasBirthCue, issuerTokens.has(tok.tokenIndex), aboveCap, inlineTags.get(tok.tokenIndex), ambiguousRuns.get(tok.tokenIndex), amountTokenIndices, rowLeftIdCue, rowLeftCaption, pageIsIrs, pageIs8949);
      results.push({ page: page.pageIndex, tokenIndex: tok.tokenIndex, text: tok.str, tokenClass: cls.tokenClass, reason: cls.reason, ...(cls.valueKind !== undefined ? { valueKind: cls.valueKind } : {}), ...(cls.identifierKind !== undefined ? { identifierKind: cls.identifierKind } : {}) });
    }
  }
  return results;
}
