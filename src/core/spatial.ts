import {
  bboxFromToken,
  bboxUnion,
  groupTokensIntoLines,
  type TextLine,
} from './geometry.ts';
import { isPlausibleAccountValue } from './patterns.ts';
import { hasLegalEntitySuffix, isFinancialInstitutionText, isTaxFormBoilerplate } from './protect.ts';
import type { PageData, PageToken, RedactionCategory, RedactionSpan } from './types.ts';

export interface LineSegment {
  readonly lineIndex: number;
  readonly page: number;
  readonly x: number;
  readonly xEnd: number;
  readonly y: number;
  readonly h: number;
  readonly tokens: readonly PageToken[];
  readonly text: string;
  readonly nextSiblingX: number;
}

interface AnchorRule {
  readonly id: string;
  readonly category: RedactionCategory;
  readonly phrases: readonly string[];
  readonly isIssuerSide: boolean;
  readonly allowAddressBelow: boolean;
  readonly allowSingleWordName?: boolean;
}

const ANCHOR_RULES: readonly AnchorRule[] = [
  {
    id: 'employee_ssn',
    category: 'SSN',
    phrases: [
      'employee s social security number',
      'employees social security number',
      'employee s social security',
      'employees social security',
      'employee s ssn',
      'employees ssn',
      'employee s ssa number',
      'employees ssa number',
      'employee ssa number',
      'ssa number',
      'recipient s tin',
      'recipients tin',
      'recipient s identification number',
      'recipients identification number',
      'recipient s tax id',
      'participant s tin',
      'borrower s tin',
      'student s tin',
      'payee s tin',
      'partner s ssn or tin',
      'partner s identifying number',
      'shareholder s identifying number',
      'your social security number',
      'spouse s social security number',
      'beneficiary s ssn',
      'taxpayer identification number',
      'social security number',
    ],
    isIssuerSide: false,
    allowAddressBelow: false,
  },
  {
    id: 'issuer_ein',
    category: 'EIN',
    phrases: [
      'employer identification number',
      'employer s ein',
      'employer s fed id number',
      'employers fed id number',
      'employer fed id number',
      'payer s tin',
      'payers tin',
      'payer s federal identification number',
      'filer s tin',
      'lender s tin',
      'partnership s employer identification number',
      'corporation s employer identification number',
    ],
    isIssuerSide: true,
    allowAddressBelow: false,
  },
  {
    id: 'recipient_name',
    category: 'NAME',
    phrases: [
      'employee s first name and initial',
      'employees first name and initial',
      'employee s name',
      'employees name',
      'employee name',
      'name of employee',
      'recipient s name',
      'recipients name',
      'recipient name',
      'name of recipient',
      'payee s name',
      'payee name',
      'borrower s name',
      'borrower name',
      'student s name',
      'student name',
      'participant s name',
      'participant name',
      'partner s name',
      'partner name',
      'shareholder s name',
      'shareholder name',
      'name of taxpayer',
      'full name',
      'account holder',
      'account owner',
      'owner name',
      'taxpayer name',
      'prepared for',
      'your first name and middle initial',
      'spouse s first name and middle initial',
      'registration',
    ],
    isIssuerSide: false,
    allowAddressBelow: true,
  },
  {
    id: 'recipient_last_name',
    category: 'NAME',
    phrases: [
      'last name',
      'your last name',
      'spouse s last name',
      'surname',
    ],
    isIssuerSide: false,
    allowAddressBelow: false,
    allowSingleWordName: true,
  },
  {
    id: 'issuer_name',
    category: 'NAME',
    phrases: [
      'employer s name address and zip code',
      'employers name address and zip code',
      'employer s name',
      'payer s name street address',
      'payers name street address',
      'payer s name',
      'payers name',
      'filer s name',
      'lender s name',
    ],
    isIssuerSide: true,
    allowAddressBelow: true,
  },
  {
    id: 'recipient_address',
    category: 'STREET_ADDRESS',
    phrases: [
      'street address including apt no',
      'street address',
      'recipient s street address',
      'employee s address',
      'mailing address',
      'home address',
      'residential address',
      'recipient address',
    ],
    isIssuerSide: false,
    allowAddressBelow: false,
  },
  {
    id: 'account_number',
    category: 'ACCOUNT_NUMBER',
    phrases: [
      'account number see instructions',
      'number see instructions',
      'account number',
      'account no',
      'account #',
      'acct number',
      'acct no',
      'acct #',
      'control number',
      'loan number',
      'policy number',
      'client id',
      'member id',
    ],
    isIssuerSide: false,
    allowAddressBelow: false,
  },
  {
    id: 'dob_anchor',
    category: 'DOB',
    phrases: ['date of birth', 'birth date', 'birthdate', 'dob'],
    isIssuerSide: false,
    allowAddressBelow: false,
  },
];

const FORM_SIGNATURES: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: 'W-2', re: /\b(?:form\s+)?w-?2\b|wage\s+and\s+tax\s+statement/i },
  { label: '1099-B', re: /\b1099-?b\b|proceeds\s+from\s+broker\s+and\s+barter/i },
  { label: '1099-DIV', re: /\b1099-?div\b|dividends\s+and\s+distributions/i },
  { label: '1099-INT', re: /\b1099-?int\b|interest\s+income/i },
  { label: '1099-NEC', re: /\b1099-?nec\b|nonemployee\s+compensation/i },
  { label: '1099-MISC', re: /\b1099-?misc\b|miscellaneous\s+information/i },
  { label: '1099-R', re: /\b1099-?r\b|distributions\s+from\s+pensions/i },
  { label: '1099-SA', re: /\b1099-?sa\b|distributions\s+from\s+an\s+hsa/i },
  { label: '1099-G', re: /\b1099-?g\b|certain\s+government\s+payments/i },
  { label: '1099-K', re: /\b1099-?k\b|payment\s+card\s+and\s+third\s+party/i },
  { label: '1099-DA', re: /\b1099-?da\b|digital\s+asset\s+proceeds/i },
  { label: '1098-T', re: /\b1098-?t\b|tuition\s+statement/i },
  { label: '1098-E', re: /\b1098-?e\b|student\s+loan\s+interest/i },
  { label: '1098', re: /\bform\s+1098\b|mortgage\s+interest\s+statement/i },
  { label: 'K-1', re: /\bschedule\s+k-?1\b/i },
  { label: '1040', re: /\bform\s+1040\b|u\.?s\.?\s+individual\s+income\s+tax\s+return/i },
  { label: 'BROKERAGE_STATEMENT', re: /\b(?:consolidated|composite)\s+(?:tax\s+)?statement\b|\bbrokerage\s+statement\b/i },
];

const UNAMBIGUOUS_CORPORATE_WORDS = new Set<string>([
  "incorporated", "llc", "llp", "corp", "corporation", "company", "ltd", "limited", "plc",
  "systems", "technologies", "technology", "solutions", "services", "holdings",
  "partnership", "university", "college", "hospital", "department", "agency",
  "investments", "securities", "brokerage", "financial", "clearing", "payroll",
  "enterprises", "industries", "funds", "logistics", "cloud", "tech", "healthvault",
]);

export function isCorporateEntityText(text: string, isRecipientAnchored = false): boolean {
  if (hasLegalEntitySuffix(text, isRecipientAnchored)) return true;
  if (isRecipientAnchored) return false;
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 0);
  return words.some((w) => UNAMBIGUOUS_CORPORATE_WORDS.has(w));
}

export function detectFormTypes(pages: readonly PageData[]): string[] {
  const found = new Set<string>();
  const sampleText = pages
    .slice(0, 5)
    .map((p) => p.tokens.map((t) => t.str).join(' '))
    .join('\n');
  for (const sig of FORM_SIGNATURES) {
    if (sig.re.test(sampleText)) found.add(sig.label);
  }
  return [...found];
}

function normLabel(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9#]+/g, ' ').replace(/\s+/g, ' ').trim();
}

const SEG_DOLLAR_RE = /^\(?[-+]?\$?\d{1,3}(?:,\d{3})+(?:\.\d{2,4})?\)?$|^\(?[-+]?\$\d+(?:\.\d{1,4})?\)?$/;
const SEG_DATE_RE = /^(?:\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}-\d{2}-\d{2}|VARIOUS)$/i;

export function isNumericOrTabularSegment(seg: LineSegment): boolean {
  let dollarOrDecimal = 0;
  let dateCount = 0;
  for (const tok of seg.tokens) {
    if (SEG_DOLLAR_RE.test(tok.str) || /^\d+\.\d{2,}$/.test(tok.str)) dollarOrDecimal += 1;
    if (SEG_DATE_RE.test(tok.str)) dateCount += 1;
  }
  return dollarOrDecimal >= 1 || dateCount >= 2;
}

/** Splits each visual line into horizontal box cells wherever tokens are separated by a wide column gap. */
export function splitLinesIntoSegments(lines: readonly TextLine[], pageWidth: number): LineSegment[] {
  const segments: LineSegment[] = [];
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    if (line === undefined || line.tokens.length === 0) continue;
    const rawGroups: PageToken[][] = [];
    let current: PageToken[] = [];
    for (const tok of line.tokens) {
      const prev = current[current.length - 1];
      if (prev !== undefined) {
        const gap = tok.x - (prev.x + prev.w);
        const gapThreshold = Math.max(prev.fontSize * 1.8, 16);
        const distinctWidget =
          prev.widgetRect !== undefined &&
          tok.widgetRect !== undefined &&
          (prev.widgetRect.x !== tok.widgetRect.x || prev.widgetRect.y !== tok.widgetRect.y);
        if (gap > gapThreshold || distinctWidget) {
          rawGroups.push(current);
          current = [tok];
          continue;
        }
      }
      current.push(tok);
    }
    if (current.length > 0) rawGroups.push(current);

    for (let gIdx = 0; gIdx < rawGroups.length; gIdx += 1) {
      const grp = rawGroups[gIdx];
      if (grp === undefined || grp.length === 0) continue;
      const box = bboxUnion(grp.map(bboxFromToken));
      const nextGrp = rawGroups[gIdx + 1];
      const nextSiblingX = nextGrp !== undefined && nextGrp[0] !== undefined ? nextGrp[0].x : pageWidth;
      segments.push({
        lineIndex: lineIdx,
        page: line.page,
        x: box.x,
        xEnd: box.x + box.w,
        y: box.y,
        h: box.h,
        tokens: grp,
        text: grp.map((t) => t.str).join(' '),
        nextSiblingX,
      });
    }
  }
  return segments;
}

function matchAnchorRule(
  segText: string,
  ocrUsed = false,
): { readonly rule: AnchorRule; readonly matchedPhrase: string; readonly hasInlineColon: boolean } | null {
  const norm = normLabel(segText);
  if (norm.length < 3) return null;
  for (const rule of ANCHOR_RULES) {
    for (const phrase of rule.phrases) {
      if (norm === phrase || norm.startsWith(`${phrase} `) || norm.includes(phrase)) {
        if (norm.length > phrase.length + 45 && !segText.includes(':')) continue;
        return { rule, matchedPhrase: phrase, hasInlineColon: segText.includes(':') };
      }
    }
  }
  if (ocrUsed && /\b(?:employee|recipient)\s*s?\s+[a-z]{3,6}\s+(?:street\s+)?address\b/.test(norm)) {
    const recipRule = ANCHOR_RULES.find((r) => r.id === 'recipient_name');
    if (recipRule !== undefined && norm.length <= 90) {
      return { rule: recipRule, matchedPhrase: 'ocr_recipient_name_address', hasInlineColon: segText.includes(':') };
    }
  }
  return null;
}

const STREET_START_RE = /^(?:\d{1,6}\s+[A-Za-z0-9]|\bP\.?\s*O\.?\s*Box\b|\bPO\s+Box\b)/i;
const STREET_SUFFIX_RE = /\b(?:st|street|ave|avenue|blvd|boulevard|rd|road|dr|drive|ln|lane|ct|court|way|pl|place|ter|terrace|cir|circle|pkwy|parkway|hwy|highway|apt|suite|ste|unit|fl|floor|bldg|#\d+)\b/i;
const CITY_STATE_ZIP_RE = /^[A-Za-z .'-]+,?\s+[A-Z]{2}\s+\d{5}(?:-\d{4})?$/;
const DOLLAR_LIKE_RE = /^\(?-?\$?\d{1,3}(?:,\d{3})*(?:\.\d{2})\)?$/;

function looksLikeStreetLine(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 5) return false;
  if (CITY_STATE_ZIP_RE.test(trimmed)) return false;
  if (STREET_START_RE.test(trimmed)) return true;
  if (/\d/.test(trimmed) && STREET_SUFFIX_RE.test(trimmed) && !DOLLAR_LIKE_RE.test(trimmed)) return true;
  return false;
}

/** Recognizes individual or joint taxpayer names (including "&" and "and", e.g. "Sam & Taylor Chen"). */
export function looksLikePersonName(text: string, isRecipientAnchored = false, allowGluedCamel = false): boolean {
  const cleaned = text.trim();
  const isPersonalTrust =
    /\b(?:revocable|irrevocable|living|family\s+trust|grantor|testamentary|trustee|ttee|fbo|u\/a|dtd|estate\s+of)\b/i.test(cleaned);
  if (cleaned.length < 3 || cleaned.length > (isPersonalTrust ? 96 : 72)) return false;
  if (!isPersonalTrust && /\d/.test(cleaned)) return false;
  // Recipient/employee box anchors take precedence over financial brand phrases (e.g. taxpayer named William Blair).
  if (!isRecipientAnchored && !isPersonalTrust && isFinancialInstitutionText(cleaned)) return false;
  if (isCorporateEntityText(cleaned, isRecipientAnchored || isPersonalTrust)) return false;
  if (isTaxFormBoilerplate(cleaned)) return false;
  const normalized =
    (allowGluedCamel || isRecipientAnchored) && /^[A-Z][a-z]{2,15}[A-Z][a-z]{2,15}$/.test(cleaned)
      ? cleaned.replace(/([a-z])([A-Z])/g, "$1 $2")
      : cleaned;
  const words = normalized.replace(/[,.'&/-]/g, ' ').split(/\s+/).filter((w) => w.length > 0);
  if (words.length < 2 || words.length > (isPersonalTrust ? 10 : 6)) return false;
  const alphaWords = words.filter((w) => /^[A-Za-z]+$/.test(w));
  return alphaWords.length >= 2;
}

function extractInlineAfterColon(seg: LineSegment): readonly PageToken[] {
  const colonIdx = seg.tokens.findIndex((t) => t.str.includes(':'));
  if (colonIdx < 0) return [];
  const colonTok = seg.tokens[colonIdx];
  if (colonTok === undefined) return [];
  const afterColon = colonTok.str.slice(colonTok.str.indexOf(':') + 1).trim();
  if (afterColon.length > 0) return seg.tokens.slice(colonIdx);
  return seg.tokens.slice(colonIdx + 1);
}

const INLINE_STOP_TOKEN_RE = /^(?:\||ssn:?|tin:?|ein:?|account:?|acct:?|address:?|dob:?|box|stock:?|plan:?|page|date:?)$/i;
const INLINE_NAME_LABEL_RE = /^(?:recipient|employee|taxpayer|payee|borrower|student|participant|beneficiary|holder|owner|partner|shareholder|account):$/i;
const INLINE_ADDR_LABEL_RE = /^(?:address|street|property|residence|premises):$/i;

function extractInlineLabeledSpans(
  line: TextLine,
  out: RedactionSpan[],
  counter: { n: number },
): void {
  const tokens = line.tokens;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    const raw = tok.str.trim();

    const prevRaw = i > 0 ? (tokens[i - 1]?.str.trim() ?? "") : "";
    const isMultiTokenNameLabel =
      /^name:$/i.test(raw) &&
      /^(?:employee(?:'s|s)?|recipient(?:'s|s)?|taxpayer(?:'s|s)?|payee(?:'s|s)?|borrower(?:'s|s)?|student(?:'s|s)?|participant(?:'s|s)?|beneficiary(?:'s|s)?|holder(?:'s|s)?|owner(?:'s|s)?|partner(?:'s|s)?|shareholder(?:'s|s)?|full|member(?:'s|s)?|customer(?:'s|s)?)$/i.test(prevRaw);
    const isNameLabel = INLINE_NAME_LABEL_RE.test(raw) || isMultiTokenNameLabel;
    const isAddrLabel = INLINE_ADDR_LABEL_RE.test(raw);
    if (!isNameLabel && !isAddrLabel) continue;

    const collected: PageToken[] = [];
    for (let j = i + 1; j < tokens.length; j += 1) {
      const next = tokens[j];
      if (next === undefined) break;
      const prev = j === i + 1 ? tok : tokens[j - 1]!;
      const gap = next.x - (prev.x + prev.w);
      if (j > i + 1 && gap > Math.max(prev.fontSize * 2.2, 20)) break;
      if (INLINE_STOP_TOKEN_RE.test(next.str.trim()) || /^[A-Za-z]{2,15}:$/.test(next.str.trim())) break;
      collected.push(next);
    }
    if (collected.length === 0) continue;

    if (isNameLabel) {
      const value = collected.map((t) => t.str).join(' ');
      if (looksLikePersonName(value, true)) {
        addSpatialSpan(out, counter, line.page, 'NAME', collected, 0.95, `inline_${raw.slice(0, -1).toLowerCase()}`);
      }
      continue;
    }

    if (isAddrLabel) {
      const streetToks: PageToken[] = [];
      for (let k = 0; k < collected.length; k += 1) {
        const ct = collected[k]!;
        streetToks.push(ct);
        if (ct.str.endsWith(',') && k >= 2) break;
      }
      const streetVal = streetToks.map((t) => t.str).join(' ').replace(/,\s*$/, '');
      if (looksLikeStreetLine(streetVal)) {
        addSpatialSpan(out, counter, line.page, 'STREET_ADDRESS', streetToks, 0.94, 'inline_address');
      }
    }
  }
}

function findSegmentsBelow(
  anchor: LineSegment,
  allSegments: readonly LineSegment[],
  maxLines: number,
  skipNumericSegments: boolean,
): LineSegment[] {
  const results: LineSegment[] = [];
  const minX = anchor.x - 18;
  const maxX = Math.min(anchor.nextSiblingX - 6, Math.max(anchor.xEnd + 80, anchor.x + 210));
  let lastY = anchor.y + anchor.h;
  const maxGap = Math.max(anchor.h * 2.8, 28);

  for (const cand of allSegments) {
    if (cand.y <= anchor.y + anchor.h * 0.4) continue;
    if (cand.y - lastY > maxGap) break;
    if (cand.x < minX || cand.x >= maxX) continue;
    if (skipNumericSegments && isNumericOrTabularSegment(cand)) break;
    if (matchAnchorRule(cand.text) !== null) break;
    results.push(cand);
    lastY = cand.y + cand.h;
    if (results.length >= maxLines) break;
  }
  return results;
}

function addSpatialSpan(
  out: RedactionSpan[],
  counter: { n: number },
  page: number,
  category: RedactionCategory,
  tokens: readonly PageToken[],
  confidence: number,
  anchorLabel: string,
): void {
  if (tokens.length === 0) return;
  const id = `spa_p${page}_${counter.n}`;
  counter.n += 1;
  out.push({
    id,
    page,
    category,
    bbox: bboxUnion(tokens.map(bboxFromToken)),
    confidence,
    source: 'spatial',
    tokenIndices: tokens.map((t) => t.tokenIndex),
    anchorLabel,
    value: tokens.map((t) => t.str).join(' '),
  });
}

function resolveAnchorValue(
  rule: AnchorRule,
  anchor: LineSegment,
  allSegments: readonly LineSegment[],
  ocrUsed: boolean,
  out: RedactionSpan[],
  counter: { n: number },
): void {
  const inlineToks = extractInlineAfterColon(anchor);
  const inlineText = inlineToks.map((t) => t.str).join(' ');

  if (rule.category === 'NAME') {
    const isRecip = !rule.isIssuerSide;
    if (inlineToks.length > 0 && looksLikePersonName(inlineText, isRecip)) {
      addSpatialSpan(out, counter, anchor.page, 'NAME', inlineToks, 0.94, rule.id);
    } else {
      const below = findSegmentsBelow(anchor, allSegments, rule.allowAddressBelow ? 3 : 1, true);
      let nameTaken = false;
      for (const b of below) {
        let bNameTokens: readonly PageToken[] = b.tokens;
        if (ocrUsed) {
          const picked: PageToken[] = [];
          for (const t of b.tokens) {
            const alpha = t.str.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, "");
            if (alpha.length < 2 || !/^[A-Za-z]+$/.test(alpha)) {
              if (picked.length > 0 && (/\$|\d/.test(t.str) || /[|]/.test(t.str))) break;
              continue;
            }
            const prev = picked[picked.length - 1];
            if (prev !== undefined && t.x - (prev.x + prev.w) > Math.max(prev.h * 2.5, 22)) break;
            picked.push(t);
          }
          bNameTokens = picked;
        }
        const bNameText = ocrUsed
          ? bNameTokens.map((t) => t.str.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, "")).filter((s) => s.length > 0).join(" ")
          : b.text;
        const isSingleSurname =
          rule.allowSingleWordName === true &&
          /^[A-Za-z][A-Za-z'-]{1,35}$/.test(bNameText.trim()) &&
          !isTaxFormBoilerplate(bNameText) &&
          !isCorporateEntityText(bNameText, true);
        if (!nameTaken && bNameTokens.length > 0 && (looksLikePersonName(bNameText, isRecip, ocrUsed) || isSingleSurname)) {
          addSpatialSpan(out, counter, anchor.page, 'NAME', bNameTokens, 0.93, rule.id);
          nameTaken = true;
        } else if (rule.allowAddressBelow && looksLikeStreetLine(b.text)) {
          let addrToks: readonly PageToken[] = b.tokens;
          if (ocrUsed) {
            const picked: PageToken[] = [];
            for (const t of b.tokens) {
              if (!/[A-Za-z0-9]/.test(t.str)) continue;
              const prev = picked[picked.length - 1];
              if (prev !== undefined && t.x - (prev.x + prev.w) > Math.max(prev.h * 3, 28)) break;
              picked.push(t);
            }
            addrToks = picked;
          }
          if (addrToks.length > 0) {
            addSpatialSpan(out, counter, anchor.page, 'STREET_ADDRESS', addrToks, 0.91, `${rule.id}_addr`);
          }
        } else if (CITY_STATE_ZIP_RE.test(b.text.trim())) {
          break;
        }
      }
    }
    return;
  }

  if (rule.category === 'STREET_ADDRESS') {
    if (inlineToks.length > 0 && looksLikeStreetLine(inlineText)) {
      addSpatialSpan(out, counter, anchor.page, 'STREET_ADDRESS', inlineToks, 0.93, rule.id);
      return;
    }
    const below = findSegmentsBelow(anchor, allSegments, 2, true);
    for (const b of below) {
      if (looksLikeStreetLine(b.text)) {
        addSpatialSpan(out, counter, anchor.page, 'STREET_ADDRESS', b.tokens, 0.92, rule.id);
      } else if (CITY_STATE_ZIP_RE.test(b.text.trim())) {
        break;
      }
    }
    return;
  }

  if (rule.category === 'ACCOUNT_NUMBER') {
    const candidates = inlineToks.length > 0 ? [{ tokens: inlineToks, text: inlineText }] : findSegmentsBelow(anchor, allSegments, 1, false);
    for (const c of candidates) {
      const plausible = c.tokens.filter((t) => isPlausibleAccountValue(t.str));
      if (plausible.length > 0) {
        addSpatialSpan(out, counter, anchor.page, 'ACCOUNT_NUMBER', plausible, 0.94, rule.id);
        return;
      }
    }
    return;
  }

  if (rule.category === 'SSN' || rule.category === 'EIN') {
    const candidates = inlineToks.length > 0 ? [{ tokens: inlineToks, text: inlineText }] : findSegmentsBelow(anchor, allSegments, 1, false);
    for (const c of candidates) {
      const hasOcrToken = ocrUsed;
      if (
        /(?:\d{3}[-.\s]\d{2}[-.\s]\d{4}|\b\d{9}\b|\*{3}|XXX)/i.test(c.text) ||
        (hasOcrToken && rule.category === 'SSN' && /\b\d{2}[-.\s]\d{2}[-.\s]\d{4}\b/.test(c.text))
      ) {
        addSpatialSpan(out, counter, anchor.page, 'SSN', c.tokens, 0.97, rule.id);
        return;
      }
      if (rule.category === 'EIN' && /\d{2}-\d{7}/.test(c.text)) {
        addSpatialSpan(out, counter, anchor.page, 'EIN', c.tokens, 0.95, rule.id);
        return;
      }
    }
    return;
  }

  if (rule.category === 'DOB') {
    const candidates = inlineToks.length > 0 ? [{ tokens: inlineToks, text: inlineText }] : findSegmentsBelow(anchor, allSegments, 1, false);
    for (const c of candidates) {
      if (/\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}-\d{2}-\d{2}/.test(c.text)) {
        addSpatialSpan(out, counter, anchor.page, 'DOB', c.tokens, 0.95, rule.id);
        return;
      }
    }
  }
}

function detectUnanchoredAddressBlocks(
  segments: readonly LineSegment[],
  issuerOwnedSegmentSet: ReadonlySet<LineSegment>,
  ocrUsed: boolean,
  out: RedactionSpan[],
  counter: { n: number },
): void {
  for (const seg of segments) {
    if (issuerOwnedSegmentSet.has(seg) || isNumericOrTabularSegment(seg)) continue;
    const hasCityStateZip = CITY_STATE_ZIP_RE.test(seg.text.trim());
    const hasOcrStreetAndZip = ocrUsed && looksLikeStreetLine(seg.text) && /\b\d{5}(?:-\d{4})?\b/.test(seg.text);
    if (!hasCityStateZip && !hasOcrStreetAndZip) continue;

    const singleLineStreet = looksLikeStreetLine(seg.text);
    const above = segments.filter(
      (s) =>
        s.y < seg.y &&
        seg.y - (s.y + s.h) <= Math.max(seg.h * 2.5, 28) &&
        Math.abs(s.x - seg.x) <= 28 &&
        !isNumericOrTabularSegment(s) &&
        !issuerOwnedSegmentSet.has(s),
    );
    above.sort((a, b) => b.y - a.y);
    const streetCand = singleLineStreet ? seg : above[0];
    if (streetCand === undefined || !looksLikeStreetLine(streetCand.text)) continue;

    const aboveStreet = singleLineStreet
      ? above
      : segments.filter(
          (s) =>
            s.y < streetCand.y &&
            streetCand.y - (s.y + s.h) <= Math.max(streetCand.h * 2.5, 28) &&
            Math.abs(s.x - streetCand.x) <= 28,
        );
    aboveStreet.sort((a, b) => b.y - a.y);
    const ownerLine = aboveStreet[0];
    if (ownerLine !== undefined && (issuerOwnedSegmentSet.has(ownerLine) || isFinancialInstitutionText(ownerLine.text) || isCorporateEntityText(ownerLine.text))) {
      continue;
    }
    if (isFinancialInstitutionText(streetCand.text)) continue;

    if (!singleLineStreet) {
      addSpatialSpan(out, counter, streetCand.page, 'STREET_ADDRESS', streetCand.tokens, 0.89, 'mailing_block');
    }
    if (ownerLine !== undefined) {
      let ownerTokens: readonly PageToken[] = ownerLine.tokens;
      if (ocrUsed) {
        const picked: PageToken[] = [];
        for (const t of ownerLine.tokens) {
          const alpha = t.str.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, "");
          if (alpha.length < 2 || !/^[A-Za-z]+$/.test(alpha)) {
            if (picked.length > 0 && (/\$|\d/.test(t.str) || /[|]/.test(t.str))) break;
            continue;
          }
          const prev = picked[picked.length - 1];
          if (prev !== undefined && t.x - (prev.x + prev.w) > Math.max(prev.h * 2.5, 22)) break;
          picked.push(t);
        }
        ownerTokens = picked;
      }
      const ownerText = ownerTokens
        .map((t) => t.str.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, ""))
        .filter((s) => s.length > 0)
        .join(" ");
      if (ownerTokens.length > 0 && looksLikePersonName(ownerText, false, ocrUsed)) {
        addSpatialSpan(out, counter, ownerLine.page, 'NAME', ownerTokens, 0.86, 'mailing_block_name');
      }
    }
  }
}

export interface SpatialOptions {
  readonly redactEin: boolean;
}

/**
 * Returns all token indices inside issuer/employer/payer blocks (e.g. "Employer's name, address",
 * "PAYER'S name, street address") when redactEin is false so ONNX NER never over-redacts payer identity.
 */
export function collectIssuerOwnedTokenIndices(page: PageData, redactEin: boolean): Set<number> {
  const owned = new Set<number>();
  if (redactEin) return owned;
  const lines = groupTokensIntoLines(page.tokens);
  const segments = splitLinesIntoSegments(lines, page.width);

  for (const seg of segments) {
    if (isNumericOrTabularSegment(seg)) continue;
    const matched = matchAnchorRule(seg.text);
    if (matched !== null && matched.rule.isIssuerSide) {
      for (const t of seg.tokens) owned.add(t.tokenIndex);
      for (const child of findSegmentsBelow(seg, segments, 4, false)) {
        for (const t of child.tokens) owned.add(t.tokenIndex);
      }
      continue;
    }
    // Also treat corporate/bank header lines (e.g. "Lone Star Savings Bank", "Nimbus Cloud Inc.")
    // and their 1-2 immediate address lines beneath them as issuer-owned!
    if (isCorporateEntityText(seg.text) || isFinancialInstitutionText(seg.text)) {
      for (const t of seg.tokens) owned.add(t.tokenIndex);
      for (const child of findSegmentsBelow(seg, segments, 2, true)) {
        if (looksLikeStreetLine(child.text) || CITY_STATE_ZIP_RE.test(child.text.trim())) {
          for (const t of child.tokens) owned.add(t.tokenIndex);
        }
      }
    }
  }
  return owned;
}

/** Layer 2: 2D Box-Anchor + Inline Key-Value Spatial Engine over a single page. */
export function detectSpatialSpans(page: PageData, options: SpatialOptions): RedactionSpan[] {
  const lines = groupTokensIntoLines(page.tokens);
  const segments = splitLinesIntoSegments(lines, page.width);
  const out: RedactionSpan[] = [];
  const counter = { n: 0 };
  const issuerOwnedSegments = new Set<LineSegment>();

  for (const line of lines) {
    extractInlineLabeledSpans(line, out, counter);
  }

  for (const seg of segments) {
    if (isNumericOrTabularSegment(seg)) continue;
    const matched = matchAnchorRule(seg.text, page.ocrUsed);
    if (matched === null) continue;
    if (matched.rule.isIssuerSide && !options.redactEin) {
      issuerOwnedSegments.add(seg);
      for (const child of findSegmentsBelow(seg, segments, 4, false)) {
        issuerOwnedSegments.add(child);
      }
      if (matched.rule.id === 'issuer_ein') {
        const inlineToks = extractInlineAfterColon(seg);
        const cands = inlineToks.length > 0 ? [{ tokens: inlineToks, text: inlineToks.map((t) => t.str).join(' ') }] : findSegmentsBelow(seg, segments, 1, false);
        for (const c of cands) {
          if (/\b\d{3}-\d{2}-\d{4}\b/.test(c.text)) {
            addSpatialSpan(out, counter, page.pageIndex, 'SSN', c.tokens, 0.96, 'payer_ssn');
          }
        }
      }
      continue;
    }
    resolveAnchorValue(matched.rule, seg, segments, page.ocrUsed, out, counter);
  }

  detectUnanchoredAddressBlocks(segments, issuerOwnedSegments, page.ocrUsed, out, counter);
  return out;
}
