import type { FormType } from './forms.ts';
import { splitLineIntoSegments, type TextLine } from './geometry.ts';

/**
 * Unified form footer, reference-exclusion, and column-body-evidence helpers for `forms.ts`.
 * - Single footer classifier used across both footer recognition AND trailing-body exclusion (P1-15).
 * - Single form-reference exclusion applied before BOTH line-level and page-level detection (P1-16).
 * - Independent column body-evidence check so separated descriptive titles do not spawn phantom forms (P1-14).
 */

export const FORM_REFERENCE_LINE_RE =
  /\b(?:attach\s+(?:copy|form)|retain\s+copy|copy\s+[a-z0-9]\s+of\s+form|form\(s\)\s*w-?2|total\s+amount\s+from\s+form|see\s+instructions\s+for\s+form|instructions\s+for\s+form|reported\s+on\s+form|enter\s+on\s+form|include\s+on\s+form|transfer\s+to\s+form|carry\s+to\s+form)\b/i;

export const EXPLICIT_CONTINUATION_RE =
  /\b(?:form\s+[a-z0-9-]+\s*\(?\s*continued\s*\)?|continuation\s+(?:sheet|page|statement)|detail\s+for\s+(?:dividends|interest|proceeds)|supplemental\s+information)\b/i;

export const FULL_FORM_START_HEADER_RE =
  /\b(?:wage\s+and\s+tax\s+statement|(?:a\s+)?employee(?:['’]s|s)?\s+(?:social\s+security(?:\s+(?:number|no\.?))?|ssn)|(?:e\s+)?employee(?:['’]s|s)?\s+(?:first\s+)?name|1\s+wages,\s*tips|recipient(?:['’]s|s)?\s+(?:tin|ssn|name)|borrower(?:['’]s|s)?\s+(?:tin|ssn|name)|proceeds\s+from\s+broker|dividends\s+and\s+distributions|interest\s+income|u\.?s\.?\s+individual\s+income\s+tax\s+return)\b/i;

export const FOOTER_BOILERPLATE_RE =
  /^\s*(?:page\s+\d+(?:\s+of\s+\d+)?|copy\s+[a-z0-9]\b|department\s+of\s+the\s+treasury|internal\s+revenue\s+service|cat\.?\s*no\.?|omb\s+no\.?|www\.irs\.gov\/form[a-z0-9-]*|for\s+privacy\s+act|keep\s+(?:this\s+copy\s+)?for\s+your\s+records|do\s+not\s+(?:file|cut)|see\s+instructions|important\s+tax\s+return\s+document|notice\s+to\s+(?:employee|recipient))/i;

export const EXPLICIT_FORM_FOOTER_RE =
  /\b(?:(?:rev\s*[.:]?|revised|revision)\s*(?:(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s*[.,]*(?:\s+\d{1,2}\s*,?)?\s+|\d{1,2}\s*[-/\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]\s*)?(?:19|20)\d{2}|cat\.?\s*no\.?|www\.irs\.gov\/form[a-z0-9-]*|keep\s+(?:this\s+copy\s+)?for\s+your\s+records|department\s+of\s+the\s+treasury|internal\s+revenue\s+service|do\s+not\s+cut)\b/i;

const FORM_BODY_ANCHOR_RE =
  /\$\s*\d|\b(?:ssn|tin|ein|social\s+security|recipient|employee|employer|payer|borrower|wages|interest\s+income|dividends|nonemployee)\b|^\s*(?:box\s+)?\d{1,2}[a-g]?[.:]?\s+[a-z]{3,}/i;

/** True iff `segmentText` is strictly footer boilerplate (including `www.irs.gov/Form...` and repeated `Form X (Rev. ...)` footers). */
export function isFooterBoilerplateSegment(segmentText: string): boolean {
  const t = segmentText.trim();
  if (t.length === 0) return true;
  if (FOOTER_BOILERPLATE_RE.test(t)) return true;
  if (/^\s*www\.irs\.gov\/form[a-z0-9-]*\s*$/i.test(t)) return true;
  if (/^\s*form\s+[a-z0-9-]+\s*\(?\s*(?:rev\s*[.:]?|revised|revision)\b/i.test(t)) return true;
  return false;
}

/**
 * Checks whether column around `targetX` has independent form-body evidence below `headerY`
 * that is clearly separated horizontally from `otherX` (kills phantom instances from centered/right-aligned descriptive titles, P1-14).
 */
export function hasIndependentColumnBodyEvidence(
  lines: readonly TextLine[],
  targetX: number,
  otherX: number,
  headerY: number,
): boolean {
  const midX = (targetX + otherX) * 0.5;
  const targetIsRight = targetX > otherX;
  for (const l of lines) {
    if (l.y <= headerY + 12) continue;
    for (const seg of splitLineIntoSegments(l)) {
      const sx = seg[0]!.x;
      const inTargetSide = targetIsRight ? sx >= midX : sx < midX;
      if (!inTargetSide) continue;
      const text = seg.map((t) => t.str).join(' ').trim();
      if (isFooterBoilerplateSegment(text)) continue;
      if (FORM_BODY_ANCHOR_RE.test(text)) return true;
    }
  }
  return false;
}

export interface FormSignature {
  readonly label: FormType;
  readonly re: RegExp;
  readonly explicitCodeRe: RegExp;
  readonly boxCaptionRe?: RegExp;
}

export const FORM_SIGNATURES: readonly FormSignature[] = [
  { label: 'W-2', re: /\bform\s+w[-.\s]?2\b|\bw[-.]?2\b|wage\s+and\s+tax\s+statement|wage\s+and\s+tax\b[\s\S]{0,120}\bstatement/i, explicitCodeRe: /\b(?:form\s+)?w[-.\s]?2\b/i },
  { label: '1099-B', re: /\b1099-?b\b|proceeds\s+from\s+broker\s+and\s+barter/i, explicitCodeRe: /\b1099-?b\b/i },
  { label: '1099-DIV', re: /\b1099-?div\b|dividends\s+and\s+distributions/i, explicitCodeRe: /\b1099-?div\b/i },
  { label: '1099-INT', re: /\b1099-?int\b|interest\s+income/i, explicitCodeRe: /\b1099-?int\b/i, boxCaptionRe: /^\s*(?:box\s+)?1[a-z]?[.:]?\s+interest\s+income\b/i },
  { label: '1099-NEC', re: /\b1099-?nec\b|nonemployee\s+compensation/i, explicitCodeRe: /\b1099-?nec\b/i, boxCaptionRe: /^\s*(?:box\s+)?1[a-z]?[.:]?\s+non[- ]?employee\s+compensation\b/i },
  { label: '1099-MISC', re: /\b1099-?misc\b|miscellaneous\s+information/i, explicitCodeRe: /\b1099-?misc\b/i },
  { label: '1099-R', re: /\b1099-?r\b|distributions\s+from\s+pensions/i, explicitCodeRe: /\b1099-?r\b/i },
  { label: '1099-SA', re: /\b1099-?sa\b|distributions\s+from\s+an\s+hsa/i, explicitCodeRe: /\b1099-?sa\b/i },
  { label: '1099-G', re: /\b1099-?g\b|certain\s+government\s+payments/i, explicitCodeRe: /\b1099-?g\b/i },
  { label: '1099-K', re: /\b1099-?k\b|payment\s+card\s+and\s+third\s+party/i, explicitCodeRe: /\b1099-?k\b/i },
  { label: '1099-DA', re: /\b1099-?da\b|digital\s+asset\s+proceeds/i, explicitCodeRe: /\b1099-?da\b/i },
  { label: '1098-T', re: /\b1098[-\s]?t\b|tuition\s+statement/i, explicitCodeRe: /\b1098[-\s]?t\b/i },
  { label: '1098-E', re: /\b1098[-\s]?e\b|student\s+loan\s+interest/i, explicitCodeRe: /\b1098[-\s]?e\b/i },
  { label: '1098', re: /\bform\s+1098(?![-\s]?[te]\b)\b|mortgage\s+interest\s+statement/i, explicitCodeRe: /\bform\s+1098(?![-\s]?[te]\b)\b/i },
  { label: '1095-A', re: /\b1095-?a\b|health\s+insurance\s+marketplace\s+statement/i, explicitCodeRe: /\b1095-?a\b/i },
  { label: 'K-1', re: /\bschedule\s+k-?1\b/i, explicitCodeRe: /\bschedule\s+k-?1\b/i },
  { label: 'RSU supplement', re: /\b(?:rsu|restricted stock unit)\s+(?:tax\s+)?(?:supplement|statement)\b/i, explicitCodeRe: /\brsu\b/i },
  { label: '1040', re: /\bform\s+1040\b|u\.?s\.?\s+individual\s+income\s+tax\s+return/i, explicitCodeRe: /\bform\s+1040\b/i },
  { label: 'BROKERAGE_STATEMENT', re: /\b(?:consolidated|composite)\s+(?:tax\s+)?statement\b|\bbrokerage\s+statement\b/i, explicitCodeRe: /\bbrokerage\s+statement\b/i },
];

