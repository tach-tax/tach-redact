import type { FormType } from './forms.ts';
import { splitLineIntoSegments, type TextLine } from './geometry.ts';
import type { PageToken, RuleSegment } from './types.ts';

/**
 * Unified form signature, segment-level reference filtering, footer classification,
 * and independent column body-evidence helpers for `forms.ts`.
 * Fixes Opus P0-2, Astra P0-14, P1-10, P1-11, P1-12.
 */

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
  { label: '8949', re: /\bform\s+8949\b|sales\s+and\s+other\s+dispositions\s+of\s+capital\s+assets/i, explicitCodeRe: /\bform\s+8949\b/i },
  { label: '1040', re: /\bform\s+1040\b|u\.?s\.?\s+individual\s+income\s+tax\s+return/i, explicitCodeRe: /\bform\s+1040\b/i },
  { label: 'BROKERAGE_STATEMENT', re: /\b(?:consolidated|composite)\s+(?:tax\s+)?statement\b|\bbrokerage\s+statement\b/i, explicitCodeRe: /\bbrokerage\s+statement\b/i },
];

const REF_FORM_CODE =
  '(?:form(?:\\(s\\))?\\s+(?:1040(?:-[a-z]+)?|w-?2[cg]?|1099-[a-z]{1,4}|1098(?:-[a-z])?|1095-[a-c]|8949|5498(?:-sa)?|1042-s|w-?4|w-?9)|schedule\\s+[a-z0-9-]+(?:\\s*\\(\\s*form\\s+1040(?:-[a-z]+)?\\s*\\))?)';
const REF_FORM_TARGET =
  `${REF_FORM_CODE}(?:\\s+(?:or|and)\\s+${REF_FORM_CODE})?(?:\\s*\\(?(?:19|20)\\d{2}\\)?)?(?:\\s*,?\\s*line\\s+[0-9a-z-]+)?`;

/** Matches ONLY the cross-form instruction/reference clause span (NEVER dropping adjacent real titles on the same segment). */
export const FORM_REFERENCE_CLAUSE_RE = new RegExp(
  `(?:\\(\\s*)?\\b(?:` +
  `attach(?:\\s+[a-z0-9'’-]+){0,6}\\s+to\\s+(?:your\\s+)?(?:(?:federal|state|local|income)\\s+)*(?:tax\\s+return|return|${REF_FORM_TARGET})` +
  `|attach\\s+(?:copy\\s+[a-z0-9](?:\\s+of\\s+${REF_FORM_TARGET})?|forms?\\s+(?:w-?2[cg]?|1099-[a-z]{1,4})(?:\\s+and\\s+(?:w-?2[cg]?|1099-[a-z]{1,4}))?|${REF_FORM_TARGET})` +
  `|\\bw-?2\\s+here\\.?|\\b1099-r\\s+if\\s+tax\\b|\\bw-?2,\\s*see\\b` +
  `|retain\\s+copy\\s+[a-z0-9](?:\\s+of\\s+${REF_FORM_TARGET})?` +
  `|form\\(s\\)\\s*(?:w-?2[cg]?|1099-[a-z]{1,4})(?:,?\\s*(?:and|or)?\\s*form\\(s\\)\\s*1099-[a-z]{1,4})*` +
  `|(?:received\\s+any|same\\s+information\\s+as|not\\s+reported(?:\\s+to\\s+you)?\\s+on|reported(?:\\s+to\\s+you)?\\s+on)\\s+${REF_FORM_TARGET}` +
  `|total\\s+amount\\s+from\\s+${REF_FORM_TARGET}` +
  `|(?:see\\s+(?:the\\s+)?)?instructions\\s+for\\s+${REF_FORM_TARGET}` +
  `|see\\s+(?:your\\s+)?${REF_FORM_TARGET}(?:\\s+for\\s+[^.;|]+)?` +
  `|(?:compare|replace|replaces|corrects)\\s+(?:with\\s+)?(?:your\\s+)?${REF_FORM_TARGET}` +
  `|(?:your\\s+)?${REF_FORM_TARGET}\\s+(?:will\\s+be|was|is|has\\s+been|can\\s+be)\\b[^.;|]*` +
  `|(?:(?:also\\s+)?report(?:ed)?|enter|include)(?:\\s+[a-z0-9,'’"-]+){0,10}\\s+(?:on|with|of|to)\\s+(?:your\\s+)?${REF_FORM_TARGET}` +
  `|(?:transfer|carry|refer)(?:\\s+[a-z0-9,'’"-]+){0,6}\\s+to\\s+(?:your\\s+)?${REF_FORM_TARGET}` +
  `|(?:for\\s+use|send)\\s+with\\s+(?:your\\s+)?${REF_FORM_TARGET}` +
  `|use(?:\\s+[a-z0-9,'’"-]+){0,6}\\s+(?:on|with)\\s+(?:your\\s+)?${REF_FORM_TARGET}` +
  `|(?:you\\s+must\\s+|must\\s+|please\\s+)?file(?:\\s+(?:this|your|a)\\s+(?:copy|return|form))?(?:\\s+with(?:\\s+your)?)?\\s+${REF_FORM_TARGET}` +
  `|(?:use|complete(?:\\s+a)?(?:\\s+separate)?)\\s+${REF_FORM_TARGET}` +
  `|${REF_FORM_TARGET}\\s*,?\\s*(?:line|box)\\s+[0-9a-z-]+` +
  `|\\(\\s*${REF_FORM_CODE}\\s*\\)\\s*,?\\s*schedule\\s+[a-z0-9-]+` +
  `|(?:line|box)\\s+[0-9a-z-]+\\s+of\\s+${REF_FORM_TARGET}` +
  `)(?:\\s*\\))?`,
  'gi',
);

export const WRAPPED_REF_LEADIN_RE =
  /\b(?:instructions\s+for|see(?:\s+(?:the\s+instructions\s+for|your))?|refer\s+to(?:\s+your)?|attach(?:\s+\w+){0,4}\s+to|report(?:ed)?(?:\s+\w+){0,4}\s+on|enter(?:\s+\w+){0,4}\s+on|include(?:\s+\w+){0,4}\s+with|file(?:\s+\w+){0,4}\s+with|line\s+[0-9a-z-]+\s+of|total\s+amount\s+from|copy\s+[a-z0-9]\s+of)\s*$/i;
const WRAPPED_INSTR_RE = /\bsee\s+(?:the\s+)?instructions\s*$/i;
export const LEADING_FORM_REF_TARGET_RE =
  /^\s*\(?\s*(?:(?:for|on|to|with|of)\s+)?(?:your\s+)?(?:form(?:\(s\))?\s+(?:1040(?:-[a-z]+)?|w-?2[cg]?|1099-[a-z]{1,4}|1098(?:-[a-z])?|1095-[a-c]|8949|5498(?:-sa)?|1042-s|w-?4|w-?9)|schedule\s+[a-z0-9-]+)(?:\s*\))?(?:\s+for\s+[^.;|]+)?(?:\s*[.;|])?/i;

export const FORM_REFERENCE_SEG_RE = new RegExp(FORM_REFERENCE_CLAUSE_RE.source, 'i');

export const EXPLICIT_CONTINUATION_RE =
  /\b(?:form\s+[a-z0-9-]+\s*\(?\s*continued\s*\)?|continuation\s+(?:sheet|page|statement)|detail\s+for\s+(?:dividends|interest|proceeds)|supplemental\s+information)\b/i;

export const FULL_FORM_START_HEADER_RE =
  /\b(?:wage\s+and\s+tax\s+statement|(?:a\s+)?employee(?:['’]s|s)?\s+(?:social\s+security(?:\s+(?:number|no\.?))?|ssn)|(?:e\s+)?employee(?:['’]s|s)?\s+(?:first\s+)?name|1\s+wages,\s*tips|recipient(?:['’]s|s)?\s+(?:tin|ssn|name)|borrower(?:['’]s|s)?\s+(?:tin|ssn|name)|proceeds\s+from\s+broker|dividends\s+and\s+distributions|interest\s+income|u\.?s\.?\s+individual\s+income\s+tax\s+return)\b/i;

const FOOTER_BOILERPLATE_RE =
  /^\s*(?:page\s+\d+(?:\s+of\s+\d+)?|copy\s+[a-z0-9]\b|department\s+of\s+the\s+treasury|internal\s+revenue\s+service|cat\.?\s*no\.?|omb\s+no\.?|www\.irs\.gov\/form[a-z0-9-]*|for\s+(?:privacy\s+act|more\s+information|additional\s+information)|paperwork\s+reduction|keep\s+(?:this\s+copy\s+)?for\s+your\s+records|do\s+not\s+(?:file|cut)|see\s+instructions|important\s+tax\s+return\s+document|notice\s+to\s+(?:employee|recipient))/i;

export const EXPLICIT_FORM_FOOTER_RE =
  /\b(?:(?:rev\s*[.:]?|revised|revision)\s*(?:(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s*[.,]*(?:\s+\d{1,2}\s*,?)?\s+|\d{1,2}\s*[-/\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]\s*)?(?:19|20)\d{2}|\(?(?:19|20)\d{2}\)|cat\.?\s*no\.?|www\.irs\.gov\/form[a-z0-9-]*|keep\s+(?:this\s+copy\s+)?for\s+your\s+records|department\s+of\s+the\s+treasury|internal\s+revenue\s+service|do\s+not\s+cut)\b/i;

const IDENTITY_ANCHOR_RE =
  /\b(?:ssn|tin|social\s+security\s+(?:number|no\.?)|employee(?:['’]s|s)?\s+(?:first\s+)?name|recipient(?:['’]s|s)?\s+(?:tin|ssn|name)|borrower(?:['’]s|s)?\s+(?:tin|ssn|name))\b/i;
const PRINCIPAL_BOX1_RE = /^\s*(?:box\s+)?1[a]?[.:]?\s+(?:wages|interest\s+income|(?:total\s+)?ordinary\s+dividends|non[- ]?employee\s+compensation)\b/i;
const AFFIRMATIVE_BODY_RE =
  /\$\s*\d|\b(?:ssn|tin|social\s+security\s+(?:number|no\.?)|employee(?:['’]s|s)?\s+(?:first\s+)?name|recipient(?:['’]s|s)?\s+(?:tin|ssn|name)|borrower(?:['’]s|s)?\s+(?:tin|ssn|name))\b|^\s*(?:box\s+)?\d{1,2}[a-g]?[.:]?\s+[a-z]{3,}/i;

/** True iff `segmentText` is strictly footer/explanatory boilerplate. */
export function isFooterBoilerplateSegment(segmentText: string): boolean {
  const t = segmentText.trim();
  if (t.length === 0) return true;
  if (FOOTER_BOILERPLATE_RE.test(t)) return true;
  if (/^\s*www\.irs\.gov\/form[a-z0-9-]*\s*$/i.test(t)) return true;
  if (/^\s*form\s+[a-z0-9-]+\s*\(?\s*(?:rev\s*[.:]?|revised|revision|(?:19|20)\d{2})\b/i.test(t)) return true;
  return false;
}

/** True iff `segmentText` contains affirmative form-body evidence (NOT generic prose, Astra P1-12). */
const EXPLANATORY_PROSE_RE =
  /\b(?:for\s+(?:more|additional|further)|see\s+(?:the\s+)?instructions|if\s+you\s+have|contact\s+your|visit\s+(?:www\.|https?:)|questions\s+about|keep\s+this|retain\s+this|furnished\s+to\s+the\s+irs|do\s+not\s+(?:attach|send|file|cut))\b/i;

export function isAffirmativeFormBodySegment(segmentText: string): boolean {
  const t = segmentText.trim();
  if (t.length === 0 || isFooterBoilerplateSegment(t) || EXPLANATORY_PROSE_RE.test(t)) return false;
  if (AFFIRMATIVE_BODY_RE.test(t)) return true;
  if (/^\d{3}-\d{2}-\d{4}$|^\d{2}-\d{7}$/.test(t)) return true;
  return /^[A-Z][A-Z'’-]{1,20}(?:\s+[A-Z][A-Z'’-]{1,20}){1,3}$/.test(t);
}

/**
 * Filters out ONLY form-reference segments (inline OR wrapped cross-line like
 * `See instructions for` / `Form 1040`), preserving real form headers in other columns
 * on the same visual row (fixes Opus P0-2, Astra P0-14, Astra P1-11).
 */
export function buildReferenceFilteredLines(lines: readonly TextLine[], ruleSegments?: readonly RuleSegment[], pageWidth = 612): readonly TextLine[] {
  const lineSegsList = lines.map((l) => splitLineIntoSegments(l));
  const out: TextLine[] = [];

  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li]!;
    const segs = lineSegsList[li]!;
    const prevLine = li > 0 ? lines[li - 1] : undefined;
    const prevSegs = li > 0 ? lineSegsList[li - 1]! : [];
    const keptTokens: PageToken[] = [];

    for (const seg of segs) {
      const segText = seg.map((t) => t.str).join(' ');
      // Strip ONLY tokens overlapping cross-form reference clauses; preserve real form titles in the same segment!
      const refSpans: { readonly start: number; readonly end: number }[] = [];
      for (const m of segText.matchAll(FORM_REFERENCE_CLAUSE_RE)) {
        if (m.index !== undefined && m[0].length > 0) {
          refSpans.push({ start: m.index, end: m.index + m[0].length });
        }
      }
      let activeSeg: readonly PageToken[] = seg;
      if (refSpans.length > 0) {
        const filteredSeg: PageToken[] = [];
        let off = 0;
        for (const t of seg) {
          const tStart = off;
          const tEnd = off + t.str.length;
          off = tEnd + 1;
          const inRef = refSpans.some((sp) => tEnd > sp.start && tStart < sp.end);
          if (!inRef) filteredSeg.push(t);
        }
        if (filteredSeg.length === 0) continue;
        activeSeg = filteredSeg;
      }
      const activeText = activeSeg.map((t) => t.str).join(' ');
      const segLeft = activeSeg[0]!.x;
      const segRight = activeSeg[activeSeg.length - 1]!.x + activeSeg[activeSeg.length - 1]!.w;
      const dividerBlocksWrap = prevLine !== undefined && (ruleSegments ?? []).some((r) => r.orientation === 'h' && r.pos > prevLine.y + prevLine.h - 2 && r.pos < line.y + 2 && (r.end - r.start >= pageWidth * 0.5 || (r.start <= segLeft + 8 && r.end >= segRight - 8 && r.end - r.start >= Math.max(80, (segRight - segLeft) * 1.1))));
      const headingHasIndependentBody = /\b(?:19|20)\d{2}\b/.test(activeText) && lines.slice(li + 1, li + 6).some((nl) => nl.y - line.y <= 90 && Math.abs(nl.x - segLeft) <= 48 && /\b(?:ssn|tin|itin|social\s+security|recipient|employee|borrower)\b|\b\d{3}-\d{2}-\d{4}\b|\b1[a]?[.:]?\s+(?:wages|interest|ordinary\s+dividends|non[- ]?employee)\b/i.test(nl.text));
      const wrapMatch = prevLine !== undefined && !dividerBlocksWrap && !headingHasIndependentBody && line.y - (prevLine.y + prevLine.h) <= Math.max(line.h * 2.5, 24) &&
        prevSegs.some((ps) => {
          if (Math.abs(ps[0]!.x - activeSeg[0]!.x) > 28) return false;
          const pt = ps.map((t) => t.str).join(' ');
          return WRAPPED_REF_LEADIN_RE.test(pt) || (WRAPPED_INSTR_RE.test(pt) && /^\s*(?:for|to|on|with|of)\s+/i.test(activeText));
        })
          ? LEADING_FORM_REF_TARGET_RE.exec(activeText)
          : null;
      if (wrapMatch !== null) {
        const cutEnd = wrapMatch[0].length;
        let off = 0;
        const remainder: PageToken[] = [];
        for (const t of activeSeg) {
          const tStart = off;
          const tEnd = off + t.str.length;
          off = tEnd + 1;
          if (tStart >= cutEnd || (tEnd > cutEnd && t.str.trim() !== '|')) remainder.push(t);
        }
        if (remainder.length === 0) continue;
        activeSeg = remainder;
      }
      keptTokens.push(...activeSeg);
    }

    if (keptTokens.length === line.tokens.length) {
      out.push(line);
    } else if (keptTokens.length > 0) {
      let text = '';
      const ranges: { readonly tokenIndex: number; readonly start: number; readonly end: number }[] = [];
      for (let i = 0; i < keptTokens.length; i += 1) {
        if (i > 0) text += ' ';
        const start = text.length;
        text += keptTokens[i]!.str;
        ranges.push({ tokenIndex: keptTokens[i]!.tokenIndex, start, end: text.length });
      }
      out.push({
        ...line,
        x: keptTokens[0]!.x,
        xEnd: keptTokens[keptTokens.length - 1]!.x + keptTokens[keptTokens.length - 1]!.w,
        tokens: keptTokens,
        text,
        tokenCharRanges: ranges,
      });
    }
  }
  return out;
}

/**
 * Checks whether `targetX`'s column has genuinely INDEPENDENT form-body evidence
 * (repeated identity anchors OR repeated principal Box 1 across BOTH halves — NOT merely
 * complementary Box 2 or `$` amounts in a single two-column W-2/1099, Astra P1-10).
 */
export function hasIndependentColumnBodyEvidence(
  lines: readonly TextLine[],
  targetX: number,
  otherX: number,
  headerY: number,
): boolean {
  const midX = (targetX + otherX) * 0.5;
  const targetIsRight = targetX > otherX;
  let targetHasId = false, otherHasId = false;
  let targetHasBox1 = false, otherHasBox1 = false;

  for (const l of lines) {
    if (l.y <= headerY + 12) continue;
    for (const seg of splitLineIntoSegments(l)) {
      const sx = seg[0]!.x;
      const inTarget = targetIsRight ? sx >= midX : sx < midX;
      const text = seg.map((t) => t.str).join(' ').trim();
      if (isFooterBoilerplateSegment(text)) continue;
      if (IDENTITY_ANCHOR_RE.test(text)) {
        if (inTarget) targetHasId = true;
        else otherHasId = true;
      }
      if (PRINCIPAL_BOX1_RE.test(text)) {
        if (inTarget) targetHasBox1 = true;
        else otherHasBox1 = true;
      }
    }
  }
  return (targetHasId && otherHasId) || (targetHasBox1 && otherHasBox1);
}

export interface PanelTitleSpan {
  readonly x: number;
  readonly xEnd: number;
  readonly y?: number;
}

export interface VerticalBandSpec {
  readonly yMin: number;
  readonly bodyStartY?: number;
}

/**
 * Computes horizontal panel split x-coordinates between side-by-side form titles using
 * 1D band content-gutter occupancy (so centered titles never cross-attribute boxes).
 */
const PANEL_IDENTITY_START_RE =
  /\b(?:recipient['’]?s?\s+(?:tin|ssn|name|identification)|employee['’]?s?\s+(?:social\s+security|ssn|name)|payer['’]?s?\s+(?:name|tin|federal)|employer['’]?s?\s+(?:name|id|ein)|borrower['’]?s?\s+(?:tin|name)|lender['’]?s?\s+(?:name|tin))\b|^\s*(?:ssn|tin|itin|social\s+security(?:\s+number)?)\s*:/i;

export function computeHorizontalPanelSplits(
  hits: readonly PanelTitleSpan[],
  bandTokens: readonly PageToken[],
  pageWidth: number,
  rules?: readonly RuleSegment[],
): readonly number[] {
  if (hits.length <= 1) return [];
  const splits: number[] = [];
  const contentMinX = bandTokens.length > 0 ? Math.min(...bandTokens.map((t) => t.x)) : 0;
  const contentMaxX = bandTokens.length > 0 ? Math.max(...bandTokens.map((t) => t.x + t.w)) : pageWidth;
  const bandMinY = bandTokens.length > 0 ? Math.min(...bandTokens.map((t) => t.y)) : 0;
  const bandMaxY = bandTokens.length > 0 ? Math.max(...bandTokens.map((t) => t.y + t.h)) : 0;
  const bandH = Math.max(1, bandMaxY - bandMinY);

  for (let ci = 0; ci + 1 < hits.length; ci += 1) {
    const left = hits[ci]!;
    const right = hits[ci + 1]!;
    const titleMid = (left.xEnd + right.x) * 0.5;
    const panelMid = contentMinX + ((ci + 1) / hits.length) * (contentMaxX - contentMinX);
    const localTokens = bandTokens.filter((t) => (left.y === undefined || Math.abs(t.y - left.y) > 10) && (right.y === undefined || Math.abs(t.y - right.y) > 10));

    // 1. Drawn tall vertical panel divider rule strictly between panels (fixes Astra P0-05, Opus P0-4)
    if (rules && rules.length > 0) {
      const ruleLo = Math.max(contentMinX + 20, left.x + 12);
      const ruleHi = Math.min(contentMaxX - 20, right.xEnd - 12);
      const spanV = (r: RuleSegment): number => Math.min(r.end, bandMaxY) - Math.max(r.start, bandMinY);
      const tallVerts = rules.filter(
        (r) =>
          r.orientation === 'v' &&
          r.pos > ruleLo &&
          r.pos < ruleHi &&
          r.end >= bandMinY &&
          r.start <= bandMaxY &&
          spanV(r) >= Math.max(48, bandH * 0.55) &&
          !localTokens.some((t) => t.x + 2 < r.pos && t.x + t.w - 2 > r.pos),
      );
      if (tallVerts.length > 0) {
        tallVerts.sort((a, b) => {
          const dSpan = spanV(b) - spanV(a);
          return Math.abs(dSpan) > 20 ? dSpan : Math.abs(a.pos - panelMid) - Math.abs(b.pos - panelMid);
        });
        splits.push(tallVerts[0]!.pos);
        continue;
      }
    }

    const sMin = Math.max(0, Math.floor(Math.min(left.xEnd, right.x)));
    const sMax = Math.min(Math.ceil(pageWidth), Math.ceil(Math.max(left.xEnd, right.x)));
    if (sMax - sMin < 4) {
      splits.push(titleMid);
      continue;
    }

    const len = sMax - sMin + 1;
    const occ = new Uint16Array(len);
    for (const t of localTokens) {
      const a = Math.max(sMin, Math.floor(t.x));
      const b = Math.min(sMax, Math.ceil(t.x + t.w));
      for (let x = a; x <= b; x += 1) occ[x - sMin] = (occ[x - sMin] ?? 0) + 1;
    }
    const rowYMap = new Map<number, PageToken[]>();
    for (const t of localTokens) {
      const ky = Math.round(t.y / 6);
      const arr = rowYMap.get(ky);
      if (arr) arr.push(t); else rowYMap.set(ky, [t]);
    }
    for (const rToks of rowYMap.values()) {
      const leftSide = rToks.filter((t) => t.x < right.x - 16).sort((a, b) => a.x - b.x);
      if (leftSide.length >= 2 && /[A-Za-z]{2,}/.test(leftSide[0]!.str) && /^\(?[-−+]?(?:US)?\$\d/i.test(leftSide[leftSide.length - 1]!.str.trim())) {
        const a = Math.max(sMin, Math.floor(leftSide[0]!.x));
        const b = Math.min(sMax, Math.ceil(leftSide[leftSide.length - 1]!.x + leftSide[leftSide.length - 1]!.w));
        for (let x = a; x <= b; x += 1) occ[x - sMin] = (occ[x - sMin] ?? 0) + 1;
      }
    }

    let minOcc = 0xffff;
    for (let i = 0; i < len; i += 1) if (occ[i]! < minOcc) minOcc = occ[i]!;

    const gutters: { readonly g0: number; readonly g1: number }[] = [];
    let runStart = -1;
    for (let i = 0; i < len; i += 1) {
      if (occ[i] === minOcc) {
        if (runStart < 0) runStart = i;
      } else if (runStart >= 0) {
        gutters.push({ g0: sMin + runStart, g1: sMin + i - 1 });
        runStart = -1;
      }
    }
    if (runStart >= 0) gutters.push({ g0: sMin + runStart, g1: sMin + len - 1 });

    const wideGutters = gutters.filter((g) => g.g1 - g.g0 >= 4);
    const candidates = wideGutters.length > 0 ? wideGutters : gutters;
    if (candidates.length === 0) {
      splits.push(titleMid);
      continue;
    }

    // Score zero/min-occupancy gutters by proximity to balanced content midpoint (not arbitrary title indents!)
    let best = candidates[0]!;
    let bestScore = Infinity;
    for (const g of candidates) {
      const gMid = (g.g0 + g.g1) * 0.5;
      const gWidth = g.g1 - g.g0;
      const score = Math.abs(gMid - panelMid) + 0.2 * Math.abs(gMid - titleMid) - Math.min(gWidth, 80) * 0.2;
      if (score < bestScore) {
        bestScore = score;
        best = g;
      }
    }
    splits.push((best.g0 + best.g1) * 0.5);
  }
  return splits;
}

/**
 * Computes per-transition vertical bounds for stacked multi-form bands using:
 * 1. Drawn wide horizontal divider rules;
 * 2. Bottom-titled Form A ending immediately after its title;
 * 3. Form B identity-header start boundary when Form B is bottom/mid-titled;
 * 4. Largest inter-block gap including directly below cur.yMin.
 */
export function computeVerticalBandBounds(
  bands: readonly VerticalBandSpec[],
  lines: readonly TextLine[],
  pageHeight: number,
  pageWidth = 612,
  rules?: readonly RuleSegment[],
): readonly { readonly yMin: number; readonly yMax: number }[] {
  if (bands.length === 0) return [];
  if (bands.length === 1) return [{ yMin: 0, yMax: pageHeight }];

  const isAffirmativeLine = (l: TextLine): boolean =>
    splitLineIntoSegments(l).some((seg) => isAffirmativeFormBodySegment(seg.map((t) => t.str).join(' ')));
  const isIdentityLine = (l: TextLine): boolean => PANEL_IDENTITY_START_RE.test(l.text);

  const hasBodyInRange = (yLo: number, yHi: number): boolean =>
    lines.some((l) => l.y > yLo && l.y < yHi && isAffirmativeLine(l));

  const splitYs: number[] = [];
  for (let bi = 0; bi + 1 < bands.length; bi += 1) {
    const cur = bands[bi]!;
    const next = bands[bi + 1]!;
    const bandTop = bi === 0 ? 0 : splitYs[bi - 1]!;
    const nextEnd = bi + 2 < bands.length ? bands[bi + 2]!.yMin - 6 : pageHeight;

    // 1. Drawn wide horizontal divider rule strictly between Form bi and Form bi+1 (fixes Astra P0-06, P1-08, Opus P0-3)
    if (rules && rules.length > 0) {
      const wideHoriz = rules.filter(
        (r) =>
          r.orientation === 'h' &&
          r.pos > cur.yMin + 8 &&
          r.pos < next.yMin - 4 &&
          r.end - r.start >= pageWidth * 0.72,
      );
      if (wideHoriz.length > 0) {
        wideHoriz.sort((a, b) => b.pos - a.pos);
        splitYs.push(wideHoriz[0]!.pos);
        continue;
      }
    }

    if (next.bodyStartY !== undefined) {
      splitYs.push(Math.max(cur.yMin + 12, next.bodyStartY - 6));
      continue;
    }

    const curHasBodyAbove = hasBodyInRange(bandTop, cur.yMin - 6);
    const nextHasBodyBelow = hasBodyInRange(next.yMin + 14, nextEnd);
    const betweenLines = lines
      .filter((l) => l.y > cur.yMin + 12 && l.y < next.yMin - 6 && isAffirmativeLine(l))
      .sort((a, b) => a.y - b.y);

    const curIsMidTitled =
      curHasBodyAbove &&
      betweenLines.length > 0 &&
      !isIdentityLine(betweenLines[0]!) &&
      (nextHasBodyBelow || betweenLines.some((l) => isIdentityLine(l)));
    if (curHasBodyAbove && !curIsMidTitled) {
      const firstBelow = betweenLines[0];
      const splitY = firstBelow !== undefined ? Math.min(firstBelow.y - 4, (cur.yMin + 14 + firstBelow.y) * 0.5) : Math.min(pageHeight, cur.yMin + 14);
      splitYs.push(Math.max(cur.yMin + 12, splitY));
      continue;
    }

    // 3. Top-titled Form bi -> Top-titled/Mid-titled Form bi+1: check if Form bi+1 starts with an identity block above next.yMin!
    const idLinesBetween = betweenLines.filter((l) => isIdentityLine(l));
    // Group identity lines into contiguous blocks (separated by >= 55pt -> 2nd identity block belongs to Form bi+1!)
    const idBlocks: TextLine[][] = [];
    for (const il of idLinesBetween) {
      const prevBlock = idBlocks[idBlocks.length - 1];
      if (prevBlock && il.y - prevBlock[prevBlock.length - 1]!.y <= 55) prevBlock.push(il);
      else idBlocks.push([il]);
    }
    if (idBlocks.length >= 2) {
      const secondStart = idBlocks[idBlocks.length - 1]![0]!;
      const prevContent = betweenLines.filter((l) => l.y + l.h < secondStart.y).pop();
      splitYs.push(prevContent !== undefined ? (prevContent.y + prevContent.h + secondStart.y) * 0.5 : secondStart.y - 6);
      continue;
    }

    if (nextHasBodyBelow) {
      splitYs.push(Math.max(cur.yMin + 14, next.yMin - 8));
      continue;
    }

    if (betweenLines.length === 0) {
      splitYs.push(Math.min(pageHeight, cur.yMin + 14));
      continue;
    }

    // 4. Top-titled Form bi over bottom-titled Form bi+1 without 2nd identity block: pick largest gap (including right after cur.yMin)
    let bestSplit = (cur.yMin + 14 + betweenLines[0]!.y) * 0.5;
    let bestGap = betweenLines[0]!.y - (cur.yMin + 14);
    for (let k = 0; k + 1 < betweenLines.length; k += 1) {
      const gap = betweenLines[k + 1]!.y - (betweenLines[k]!.y + betweenLines[k]!.h);
      if (gap > bestGap) {
        bestGap = gap;
        bestSplit = (betweenLines[k]!.y + betweenLines[k]!.h + betweenLines[k + 1]!.y) * 0.5;
      }
    }
    splitYs.push(Math.max(cur.yMin + 12, bestSplit));
  }

  return bands.map((_, bi) => {
    const yMin = bi === 0 ? 0 : splitYs[bi - 1]!;
    const yMax = bi + 1 < bands.length ? Math.max(yMin + 10, splitYs[bi]!) : pageHeight;
    return { yMin, yMax };
  });
}
