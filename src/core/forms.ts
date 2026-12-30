import { groupTokensIntoLines, splitLineIntoSegments, type TextLine } from './geometry.ts';
import type {
  ExpectedPersonRow,
  FormFloorMiss,
  PageData,
  PageFormInstance,
  PublicRedactionBox,
  RedactionCategory,
} from './types.ts';

/**
 * Form type detection, 2D partitioning, and 1-to-1 identifier floor accounting (zero cross-form borrowing).
 */

export type FormType =
  | 'W-2' | '1099-B' | '1099-DIV' | '1099-INT' | '1099-NEC' | '1099-MISC'
  | '1099-R' | '1099-SA' | '1099-G' | '1099-K' | '1099-DA'
  | '1098' | '1098-T' | '1098-E' | '1095-A' | 'K-1'
  | 'RSU supplement' | '1040' | 'BROKERAGE_STATEMENT';

export interface FormIdentifierFloor {
  readonly formType: FormType;
  readonly requireTin: boolean;
  readonly requireName: boolean;
  readonly requireStreetAddress: boolean;
}

const floorSpec = (formType: FormType, requireStreetAddress: boolean): FormIdentifierFloor => ({
  formType, requireTin: true, requireName: true, requireStreetAddress,
});

export const FORM_FLOORS: Readonly<Record<FormType, FormIdentifierFloor>> = {
  'W-2': floorSpec('W-2', true), '1099-B': floorSpec('1099-B', true), '1099-DIV': floorSpec('1099-DIV', true),
  '1099-INT': floorSpec('1099-INT', true), '1099-NEC': floorSpec('1099-NEC', true), '1099-MISC': floorSpec('1099-MISC', false),
  '1099-R': floorSpec('1099-R', false), '1099-SA': floorSpec('1099-SA', false), '1099-G': floorSpec('1099-G', false),
  '1099-K': floorSpec('1099-K', false), '1099-DA': floorSpec('1099-DA', false), '1098': floorSpec('1098', true),
  '1098-T': floorSpec('1098-T', false), '1098-E': floorSpec('1098-E', false), '1095-A': floorSpec('1095-A', false),
  'K-1': floorSpec('K-1', false), 'RSU supplement': floorSpec('RSU supplement', true), '1040': floorSpec('1040', true),
  'BROKERAGE_STATEMENT': floorSpec('BROKERAGE_STATEMENT', false),
};

interface FormSignature {
  readonly label: FormType;
  readonly re: RegExp;
  readonly explicitCodeRe: RegExp;
  readonly boxCaptionRe?: RegExp;
}

const FORM_SIGNATURES: readonly FormSignature[] = [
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

const EXPLICIT_CONTINUATION_RE = /\b(?:form\s+[a-z0-9-]+\s*\(?\s*continued\s*\)?|continuation\s+(?:sheet|page|statement)|detail\s+for\s+(?:dividends|interest|proceeds)|supplemental\s+information)\b/i;
const FULL_FORM_START_HEADER_RE = /\b(?:wage\s+and\s+tax\s+statement|(?:a\s+)?employee(?:['’]s|s)?\s+(?:social\s+security(?:\s+(?:number|no\.?))?|ssn)|(?:e\s+)?employee(?:['’]s|s)?\s+(?:first\s+)?name|1\s+wages,\s*tips|recipient(?:['’]s|s)?\s+(?:tin|ssn|name)|borrower(?:['’]s|s)?\s+(?:tin|ssn|name)|proceeds\s+from\s+broker|dividends\s+and\s+distributions|interest\s+income|u\.?s\.?\s+individual\s+income\s+tax\s+return)\b/i;
const FOOTER_BOILERPLATE_RE = /^\s*(?:page\s+\d+(?:\s+of\s+\d+)?|copy\s+[a-z0-9]\b|department\s+of\s+the\s+treasury|internal\s+revenue\s+service|cat\.\s*no\.|omb\s+no\.|for\s+privacy\s+act|keep\s+(?:this\s+copy\s+)?for\s+your\s+records|do\s+not\s+(?:file|cut)|see\s+instructions|important\s+tax\s+return\s+document|notice\s+to\s+(?:employee|recipient))/i;
const EXPLICIT_FORM_FOOTER_RE = /\b(?:(?:rev\s*\.?|revised|revision)\s*(?:(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s*[.,]*(?:\s+\d{1,2}\s*,?)?\s+|\d{1,2}\s*[-/\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]\s*)?(?:19|20)\d{2}|cat\.?\s*no\.?|www\.irs\.gov\/form[a-z0-9-]*|keep\s+(?:this\s+copy\s+)?for\s+your\s+records|department\s+of\s+the\s+treasury|internal\s+revenue\s+service|do\s+not\s+cut)\b/i;

function isKnownFormType(label: string): label is FormType {
  return Object.prototype.hasOwnProperty.call(FORM_FLOORS, label);
}

export function detectFormTypesForPage(page: PageData): FormType[] {
  const found = new Set<FormType>();
  const pageText = page.tokens.map((t) => t.str).join(' ');
  for (const sig of FORM_SIGNATURES) {
    if (sig.re.test(pageText)) found.add(sig.label);
  }
  return [...found];
}

export function detectFormTypes(pages: readonly PageData[]): FormType[] {
  const found = new Set<FormType>();
  for (const page of pages) {
    for (const label of detectFormTypesForPage(page)) found.add(label);
  }
  return [...found];
}

function detect1040ExpectedPersonRows(
  lines: readonly TextLine[],
): { readonly rows: readonly ExpectedPersonRow[]; readonly isJoint: boolean } {
  const rows: ExpectedPersonRow[] = [];
  let isJoint = false;

  const isPopulatedDataLine = (line: TextLine | undefined): boolean => {
    if (line === undefined) return false;
    const t = line.text.trim();
    if (t.length < 2) return false;
    if (
      /\b(?:first\s*name|last\s*name|social\s+security|home\s+address|city,\s*town|dependents:|filing\s+status|wages,\s*salaries|total\s+income|digital\s+assets|attach\s+form|standard\s+deduction|sign\s+here|refund)\b/i.test(t) ||
      /^\s*(?:income|deductions|tax\s+and\s+credits|payments|refund|amount\s+you\s+owe)\s*$/i.test(t)
    ) {
      return false;
    }
    return /[A-Za-z0-9]/.test(t);
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const txt = line.text;

    if (/\byour\s+first\s+name\b/i.test(txt)) {
      const next = lines[i + 1];
      if (isPopulatedDataLine(next)) {
        rows.push({ role: 'taxpayer', yMin: next!.y - 2, yMax: next!.y + next!.h + 2, requireTin: true });
      }
    } else if (/\btaxpayer(?:['’]s|s)?\s+name\s*:/i.test(txt)) {
      const nextLine = lines[i + 1];
      const nextIsTaxpayerTin =
        nextLine !== undefined &&
        nextLine.y - (line.y + line.h) <= 28 &&
        !/\b(?:spouse|dependent|home\s+address|1a\s+wages|wages)\b/i.test(nextLine.text) &&
        /\b(?:ssn|social\s+security|tin)\b/i.test(nextLine.text);
      const yMax = nextIsTaxpayerTin ? nextLine!.y + nextLine!.h + 2 : line.y + line.h + 2;
      rows.push({ role: 'taxpayer', yMin: line.y - 2, yMax, requireTin: true });
    }

    if (/\bspouse(?:['’]s|s)?\s+(?:first\s+name|name)\b/i.test(txt)) {
      if (/\bspouse(?:['’]s|s)?\s+name\s*:\s*\S+/i.test(txt)) {
        isJoint = true;
        const nextLine = lines[i + 1];
        const nextIsSpouseTin =
          nextLine !== undefined &&
          nextLine.y - (line.y + line.h) <= 28 &&
          !/\b(?:dependent|taxpayer|home\s+address|1a\s+wages|wages)\b/i.test(nextLine.text) &&
          (/\bspouse(?:['’]s|s)?\s+(?:ssn|social\s+security|tin)\b/i.test(nextLine.text) ||
            /^\s*(?:ssn|social\s+security(?:\s+(?:no\.?|number))?|tin)\s*[:#]/i.test(nextLine.text));
        let yMax = nextIsSpouseTin ? nextLine!.y + nextLine!.h + 2 : line.y + line.h + 2;
        if (nextIsSpouseTin && !/\d{4,}/.test(nextLine!.text)) {
          const valLine = lines[i + 2];
          if (
            valLine !== undefined &&
            valLine.y - (nextLine!.y + nextLine!.h) <= 28 &&
            !/\b(?:dependent|taxpayer|home\s+address|wages)\b/i.test(valLine.text) &&
            /\d{4,}/.test(valLine.text)
          ) {
            yMax = valLine.y + valLine.h + 2;
          }
        }
        rows.push({ role: 'spouse', yMin: line.y - 2, yMax, requireTin: true });
      } else {
        const next = lines[i + 1];
        if (isPopulatedDataLine(next)) {
          isJoint = true;
          rows.push({ role: 'spouse', yMin: next!.y - 2, yMax: next!.y + next!.h + 2, requireTin: true });
        }
      }
    }

    if (
      /\bfilling\s+status\s*:\s*married\s+filing\s+jointly\b/i.test(txt) ||
      /\bfiling\s+status\s*:\s*married\s+filing\s+jointly\b/i.test(txt) ||
      /\[[xX✓✔]\]\s*married\s+filing\s+jointly\b/i.test(txt) ||
      /^\s*married\s+filing\s+jointly\s*$/i.test(txt)
    ) {
      isJoint = true;
    }

    if (/\bdependent(?:['’]s|s)?\s+(?:ssn|social\s+security(?:\s+(?:no\.?|number))?|tin)\s*[:#]/i.test(txt)) {
      rows.push({ role: 'dependent', yMin: line.y - 2, yMax: line.y + line.h + 2, requireTin: false, requireName: false });
    } else if (/\bdependents?\s*:/i.test(txt) || /\bdependent(?:['’]s|s)?\s+name\s*:/i.test(txt)) {
      if (/\bdependent(?:['’]s|s)?\s+name\s*:\s*\S+/i.test(txt)) {
        rows.push({ role: 'dependent', yMin: line.y - 2, yMax: line.y + line.h + 2, requireTin: false });
      } else {
        for (let k = i + 1; k < Math.min(lines.length, i + 6); k += 1) {
          const cand = lines[k]!;
          if (cand.y - lines[k - 1]!.y > Math.max(cand.h * 3, 30)) break;
          if (!isPopulatedDataLine(cand)) break;
          if (/^\s*\d{1,2}[a-z]?\s+[A-Za-z]/i.test(cand.text)) break;
          rows.push({ role: 'dependent', yMin: cand.y - 2, yMax: cand.y + cand.h + 2, requireTin: false });
        }
      }
    }
  }

  return { rows, isJoint };
}

interface HeaderOccurrence {
  readonly label: FormType;
  readonly x: number;
  readonly y: number;
  readonly explicitCode: boolean;
  readonly bodyStartY?: number;
}

function findHeaderOccurrencesOnLine(line: TextLine, sig: FormSignature): { readonly real: HeaderOccurrence[]; readonly captions: HeaderOccurrence[] } {
  const globalRe = new RegExp(sig.re.source, sig.re.flags.includes('g') ? sig.re.flags : `${sig.re.flags}g`);
  const real: HeaderOccurrence[] = [];
  const captions: HeaderOccurrence[] = [];
  let lineSegs: ReturnType<typeof splitLineIntoSegments> | undefined;
  for (const m of line.text.matchAll(globalRe)) {
    const start = m.index ?? 0;
    const tokIdx = line.tokenCharRanges.findIndex((r) => r.end > start);
    if (tokIdx < 0) continue;
    const x = line.tokens[tokIdx]!.x;
    const explicitCode = sig.explicitCodeRe.test(m[0]);
    if (!explicitCode && sig.boxCaptionRe !== undefined) {
      lineSegs ??= splitLineIntoSegments(line);
      const occSeg = lineSegs.find((s) => x >= s[0]!.x - 2 && x <= s[s.length - 1]!.x + s[s.length - 1]!.w + 2);
      if (occSeg !== undefined) {
        const ti = occSeg.findIndex((t) => t.x >= x - 2);
        const startI = ti > 0 && /^(?:box|\d{1,2}[a-z]?)[.:]?$/i.test(occSeg[ti - 1]!.str) ? ti - 1 : Math.max(0, ti);
        if (sig.boxCaptionRe.test(occSeg.slice(startI).map((t) => t.str).join(' '))) {
          if (!captions.some((h) => Math.abs(h.x - x) < 120)) captions.push({ label: sig.label, x, y: line.y, explicitCode: false });
          continue;
        }
      }
    }
    const existing = real.find((h) => Math.abs(h.x - x) < (h.explicitCode !== explicitCode ? 160 : 120));
    if (existing === undefined) real.push({ label: sig.label, x, y: line.y, explicitCode });
    else if (explicitCode && !existing.explicitCode) real[real.indexOf(existing)] = { ...existing, explicitCode: true };
  }
  return { real, captions };
}

export function detectPageFormInstances(pages: readonly PageData[]): PageFormInstance[] {
  const instances: PageFormInstance[] = [];
  let prevForms = new Set<FormType>();

  for (const page of pages) {
    const lines = groupTokensIntoLines(page.tokens);
    const pageText = page.tokens.map((t) => t.str).join(' ');
    const has1040OnPage = FORM_SIGNATURES.some((s) => s.label === '1040' && s.re.test(pageText));

    const rawHits: HeaderOccurrence[] = [];
    const captionHits: HeaderOccurrence[] = [];
    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li]!;
      for (const sig of FORM_SIGNATURES) {
        if (!sig.re.test(line.text)) continue;
        if (/\b(?:attach\s+(?:copy|form)|retain\s+copy|copy\s+[a-z0-9]\s+of\s+form|form\(s\)\s*w-?2|total\s+amount\s+from\s+form|see\s+instructions\s+for\s+form)\b/i.test(line.text)) continue;
        const { real: occs, captions: capOccs } = findHeaderOccurrencesOnLine(line, sig);
        for (const c of capOccs) {
          if (!captionHits.some((h) => h.label === c.label && Math.abs(h.x - c.x) < 120 && Math.abs(h.y - c.y) < 16)) captionHits.push(c);
        }
        for (const rawOcc of occs) {
          let occ = rawOcc;
          const sameColHits = rawHits.filter((h) => h.label === occ.label && Math.abs(h.x - occ.x) < (h.explicitCode !== occ.explicitCode ? 160 : 120));
          const dupHit = sameColHits.find((h) => Math.abs(occ.y - h.y) < 16 || ((!occ.explicitCode || !h.explicitCode) && Math.abs(occ.y - h.y) < 48));
          if (dupHit !== undefined) {
            if (occ.explicitCode && !dupHit.explicitCode) rawHits[rawHits.indexOf(dupHit)] = { ...dupHit, x: Math.min(dupHit.x, occ.x), explicitCode: true };
            continue;
          }
          const sameLabelHits = rawHits.filter((h) => h.label === occ.label);
          const withOcc = [...rawHits, occ];
          const pageHasMultiCol = occs.length > 1 || withOcc.some((a, ai) => withOcc.slice(ai + 1).some((b) => Math.abs(a.y - b.y) < 85 && Math.abs(a.x - b.x) >= 120));
          const occSegText = splitLineIntoSegments(line).find((s) => occ.x >= s[0]!.x - 2 && occ.x <= s[s.length - 1]!.x + s[s.length - 1]!.w + 2)?.map((t) => t.str).join(' ') ?? '';
          const formSlug = occ.label.replace(/[^a-z0-9]/gi, '').toLowerCase();
          const hasLineFooter = /\b(?:cat\.?\s*no\.?|keep\s+(?:this\s+copy\s+)?for\s+your\s+records)\b/i.test(line.text) || (formSlug.length >= 2 && line.text.toLowerCase().includes(`www.irs.gov/form${formSlug}`));
          const refHits = sameColHits.length > 0 ? sameColHits : !pageHasMultiCol && sameLabelHits.length > 0 && (EXPLICIT_FORM_FOOTER_RE.test(occSegText) || hasLineFooter) ? sameLabelHits : [];
          const lastRef = refHits[refHits.length - 1];
          if (lastRef !== undefined) {
            const firstRef = refHits[0]!, crossColSinglePage = sameColHits.length === 0;
            const multiCol = !crossColSinglePage && (rawHits.some((h) => Math.abs(h.x - occ.x) >= 120) || occs.length > 1);
            const segInCol = (l: TextLine, refX: number): string[] =>
              splitLineIntoSegments(l).filter((s) => !multiCol || Math.abs(s[0]!.x - refX) < 160).map((s) => s.map((t) => t.str).join(' ').trim()).filter((t) => t.length > 0);
            const trailingBodyLines = lines.slice(li + 1).filter((nl) => segInCol(nl, occ.x).some((t) => !FOOTER_BOILERPLATE_RE.test(t)));
            if (trailingBodyLines.length === 0 && (!crossColSinglePage || occ.y > lastRef.y + 120)) {
              const tinCapRe = /\b(?:ssn\b|social\s+security\s+(?:number\b|no(?:\.|\b)|#)|recipient['’]?s?\s+(?:tin|identification\s+number)\b|borrower['’]?s?\s+(?:tin|identification\s+number)\b)/i;
              const aboveFirst = lines.filter((ml) => ml.y < firstRef.y - 16 && segInCol(ml, firstRef.x).some((t) => !FOOTER_BOILERPLATE_RE.test(t) && !sig.re.test(t)));
              const inBetween = lines.filter((ml) => ml.y > lastRef.y + 6 && ml.y < occ.y - 8);
              const betweenSsn = inBetween.filter((ml) => segInCol(ml, occ.x).some((t) => tinCapRe.test(t)));
              const dualPanelTin = betweenSsn.length >= 1 && aboveFirst.some((ml) => segInCol(ml, firstRef.x).some((t) => tinCapRe.test(t)));
              const bottomTitledCol = (!crossColSinglePage || firstRef.y > 120 || occ.x > firstRef.x + 120 || dualPanelTin) && (aboveFirst.length >= 2 || aboveFirst.some((ml) => segInCol(ml, firstRef.x).some((t) => FULL_FORM_START_HEADER_RE.test(t) || /\$\d|\b(?:ssn|tin|wages|employee|recipient|borrower)\b/i.test(t))));
              const betweenWages = inBetween.filter((ml) => segInCol(ml, occ.x).some((t) => /\b1[.:]?\s+wages\b/i.test(t)));
              const ssnSplit = betweenSsn.length >= 2 && betweenSsn[betweenSsn.length - 1]!.y - betweenSsn[0]!.y >= 80;
              const wageSplit = betweenWages.length >= 2 && betweenWages[betweenWages.length - 1]!.y - betweenWages[0]!.y >= 80;
              const hasPanelContentBetween = inBetween.some((ml) => segInCol(ml, occ.x).some((t) => !FOOTER_BOILERPLATE_RE.test(t)));
              if ((!bottomTitledCol || !hasPanelContentBetween) && !ssnSplit && !wageSplit) continue;
              if (!bottomTitledCol && (ssnSplit || wageSplit)) {
                const splitY = ssnSplit ? betweenSsn[betweenSsn.length - 1]!.y - 8 : Math.max(lastRef.y + 80, betweenWages[betweenWages.length - 1]!.y - 60);
                occ = { ...occ, bodyStartY: splitY };
              }
            }
          }
          rawHits.push(occ);
        }
      }
    }

    const mergedHits = [...rawHits, ...captionHits.filter((c) => !rawHits.some((h) => h.label === c.label))];
    const hits = mergedHits.filter((h) => {
      if (h.label !== 'BROKERAGE_STATEMENT') return true;
      return !mergedHits.some((o) => o.label !== 'BROKERAGE_STATEMENT' && Math.abs(o.y - h.y) <= 24 && Math.abs(o.x - h.x) < 160);
    });

    for (const label of detectFormTypesForPage(page)) {
      if (label === 'BROKERAGE_STATEMENT' && hits.some((h) => h.label !== 'BROKERAGE_STATEMENT')) continue;
      if (!hits.some((h) => h.label === label)) {
        if (label === 'W-2' && has1040OnPage && /\bform\(s\)\s*w-?2\b/i.test(pageText) && !/\bwage\s+and\s+tax\s+statement\b/i.test(pageText)) {
          continue;
        }
        hits.push({ label, x: 0, y: 0, explicitCode: true });
      }
    }

    if (hits.length === 0) {
      instances.push({ pageIndex: page.pageIndex, formTypes: [] });
      continue;
    }

    // Partition page into 2D per-instance regions (distinct columns dx >= 120pt & dy < 55pt share a band).
    hits.sort((a, b) => a.y - b.y || a.x - b.x);
    const bands: { yMin: number; hits: HeaderOccurrence[] }[] = [];
    for (const hit of hits) {
      const lastBand = bands[bands.length - 1];
      const fitsInLastBandHorizontally = lastBand !== undefined && Math.abs(hit.y - lastBand.yMin) < 85 && lastBand.hits.every((eh) => Math.abs(eh.x - hit.x) >= 120);
      if (fitsInLastBandHorizontally) lastBand.hits.push(hit);
      else bands.push({ yMin: hit.y, hits: [hit] });
    }

    const pageFormTypes = [...new Set(hits.map((h) => h.label))];
    const sharesPrevForm = pageFormTypes.length > 0 && pageFormTypes.every((f) => prevForms.has(f));
    const isContinuationPage =
      page.pageIndex > 0 &&
      hits.length === 1 &&
      sharesPrevForm &&
      EXPLICIT_CONTINUATION_RE.test(pageText) &&
      !FULL_FORM_START_HEADER_RE.test(pageText);

    const aboveBand0 = lines.filter((l) => l.y < bands[0]!.yMin - 16 && !FOOTER_BOILERPLATE_RE.test(l.text));
    const bottomTitled =
      bands.length > 1 &&
      (aboveBand0.length >= 2 || aboveBand0.some((l) => FULL_FORM_START_HEADER_RE.test(l.text) || /\$\d|\b(?:ssn|tin|wages|employee|recipient|borrower)\b/i.test(l.text)));

    for (let bi = 0; bi < bands.length; bi += 1) {
      const band = bands[bi]!;
      const prevBand = bi > 0 ? bands[bi - 1] : undefined;
      const nextBand = bands[bi + 1];
      const curTopY = band.hits[0]?.bodyStartY ?? band.yMin;
      const nextTopY = nextBand !== undefined ? (nextBand.hits[0]?.bodyStartY ?? nextBand.yMin) : undefined;
      const yMin = bottomTitled
        ? bi === 0 ? 0 : Math.min(page.height, prevBand!.yMin + 14)
        : bi === 0 ? 0 : Math.max(0, curTopY - 8);
      const yMax = bottomTitled
        ? nextBand === undefined ? page.height : Math.max(yMin + 10, band.yMin + 14)
        : nextTopY !== undefined ? Math.max(yMin + 10, nextTopY - 6) : page.height;
      band.hits.sort((a, b) => a.x - b.x);

      for (let ci = 0; ci < band.hits.length; ci += 1) {
        const hit = band.hits[ci]!;
        const nextHit = band.hits[ci + 1];
        const hasCols = band.hits.length > 1;
        const xMin = !hasCols ? undefined : ci === 0 ? 0 : Math.max(0, hit.x - 12);
        const xMax = !hasCols ? undefined : nextHit !== undefined ? Math.max((xMin ?? 0) + 10, nextHit.x - 12) : page.width;
        const instYMin = bands.length > 1 ? yMin : undefined;
        const instYMax = bands.length > 1 ? yMax : undefined;

        const regLines: TextLine[] = lines
          .filter((l) => (instYMin === undefined || instYMax === undefined || (l.y + l.h >= instYMin && l.y <= instYMax)) && (xMin === undefined || xMax === undefined || (l.xEnd >= xMin && l.x <= xMax)))
          .map((l) => {
            if (xMin === undefined || xMax === undefined) return l;
            const colToks = l.tokens.filter((t) => t.x + t.w * 0.5 >= xMin && t.x + t.w * 0.5 <= xMax);
            return { ...l, tokens: colToks, text: colToks.map((t) => t.str).join(' ') };
          })
          .filter((l) => l.tokens.length > 0);
        const f1040Meta = hit.label === '1040' ? detect1040ExpectedPersonRows(regLines) : undefined;
        const minTins = f1040Meta?.isJoint ? 2 : undefined;

        // Every PageFormInstance owns EXACTLY ONE FormType (never pooled across multiple forms!).
        instances.push({
          pageIndex: page.pageIndex,
          formTypes: [hit.label],
          ...(instYMin !== undefined && instYMax !== undefined ? { yMin: instYMin, yMax: instYMax } : {}),
          ...(xMin !== undefined && xMax !== undefined ? { xMin, xMax } : {}),
          ...(isContinuationPage ? { isContinuation: true } : {}),
          ...(minTins !== undefined ? { minTins } : {}),
          ...(f1040Meta !== undefined && f1040Meta.rows.length > 0 ? { expectedPersonRows: f1040Meta.rows } : {}),
        });
      }
    }

    prevForms = new Set(pageFormTypes);
  }
  return instances;
}

/** Evaluates per-instance form identifier minimums with 1-to-1 mask ownership (kills P1-01). */
export function evaluateFormMinimums(
  formsByPage: readonly PageFormInstance[] | undefined,
  boxes: readonly PublicRedactionBox[] | undefined,
  formTypesDetected: readonly string[],
  countsByCategory: Readonly<Record<RedactionCategory, number>>,
): readonly FormFloorMiss[] {
  const misses: FormFloorMiss[] = [];

  if (formsByPage !== undefined && formsByPage.length > 0 && boxes !== undefined) {
    const instancesByPage = new Map<number, PageFormInstance[]>();
    for (const inst of formsByPage) {
      if (inst.isContinuation === true || inst.formTypes.length === 0) continue;
      const list = instancesByPage.get(inst.pageIndex);
      if (list !== undefined) list.push(inst); else instancesByPage.set(inst.pageIndex, [inst]);
    }
    const boxesByPage = new Map<number, PublicRedactionBox[]>();
    for (const box of boxes) {
      const list = boxesByPage.get(box.page);
      if (list !== undefined) list.push(box); else boxesByPage.set(box.page, [box]);
    }
    for (const [pageIndex, pageInstances] of instancesByPage) {
      const ownedBoxesByInst = new Map<PageFormInstance, PublicRedactionBox[]>();
      for (const inst of pageInstances) ownedBoxesByInst.set(inst, []);
      for (const box of boxesByPage.get(pageIndex) ?? []) {
        const cx = box.bbox.x + box.bbox.w * 0.5;
        const cy = box.bbox.y + box.bbox.h * 0.5;
        let bestInst: PageFormInstance | undefined;
        let bestDist = Infinity;
        for (const inst of pageInstances) {
          if (inst.yMin !== undefined && inst.yMax !== undefined && (cy < inst.yMin || cy > inst.yMax)) continue;
          if (inst.xMin !== undefined && inst.xMax !== undefined && (cx < inst.xMin || cx > inst.xMax)) continue;
          const icx = inst.xMin !== undefined && inst.xMax !== undefined ? (inst.xMin + inst.xMax) * 0.5 : cx;
          const icy = inst.yMin !== undefined && inst.yMax !== undefined ? (inst.yMin + inst.yMax) * 0.5 : cy;
          const dist = Math.abs(cx - icx) + Math.abs(cy - icy);
          if (dist < bestDist) { bestDist = dist; bestInst = inst; }
        }
        if (bestInst !== undefined) ownedBoxesByInst.get(bestInst)!.push(box);
      }

      for (const inst of pageInstances) {
        const regionBoxes = ownedBoxesByInst.get(inst) ?? [];
        let tin = 0;
        let name = 0;
        let addr = 0;
        for (const box of regionBoxes) {
          if (box.category === 'SSN' || box.category === 'ITIN') tin += 1;
          else if (box.category === 'NAME') name += 1;
          else if (box.category === 'STREET_ADDRESS' && box.source !== 'pattern') addr += 1;
        }

        for (const rawType of inst.formTypes) {
          if (!isKnownFormType(rawType)) { misses.push({ formType: rawType, pageIndex: inst.pageIndex, missing: ['UNCONFIGURED_FORM_FLOOR'] }); continue; }
          const floor = FORM_FLOORS[rawType];
          const missing: string[] = [];
          const minTins = rawType === '1040' && inst.minTins !== undefined ? inst.minTins : 1;
          const depRows = rawType === '1040' && inst.expectedPersonRows !== undefined ? inst.expectedPersonRows.filter((r) => r.role === 'dependent') : [];
          const boxCenterInRow = (b: PublicRedactionBox, row: { readonly yMin: number; readonly yMax: number }): boolean => {
            const cy = b.bbox.y + b.bbox.h * 0.5;
            return cy >= row.yMin && cy <= row.yMax;
          };
          const effectiveTin = depRows.length > 0
            ? regionBoxes.filter((b) => (b.category === 'SSN' || b.category === 'ITIN') && !depRows.some((dr) => boxCenterInRow(b, dr))).length
            : tin;
          if (floor.requireTin && effectiveTin < minTins) missing.push(minTins > 1 ? `SSN/ITIN (expected >= ${minTins})` : 'SSN/ITIN');
          if (floor.requireName && name < 1) missing.push('NAME');
          if (floor.requireStreetAddress && addr < 1) missing.push('STREET_ADDRESS');
          if (rawType === '1040' && inst.expectedPersonRows !== undefined) {
            for (const row of inst.expectedPersonRows) {
              const rowBoxes = regionBoxes.filter((b) => boxCenterInRow(b, row));
              if (row.requireName !== false && !rowBoxes.some((b) => b.category === 'NAME')) missing.push(`${row.role} NAME`);
              if (row.requireTin && !rowBoxes.some((b) => b.category === 'SSN' || b.category === 'ITIN')) missing.push(`${row.role} SSN/ITIN`);
            }
          }
          if (missing.length > 0) misses.push({ formType: rawType, pageIndex: inst.pageIndex, missing: [...new Set(missing)] });
        }
      }
    }
    return misses;
  }

  const tinCount = (countsByCategory.SSN ?? 0) + (countsByCategory.ITIN ?? 0);
  const nameCount = countsByCategory.NAME ?? 0;
  const addrCount = countsByCategory.STREET_ADDRESS ?? 0;
  for (const rawType of formTypesDetected) {
    if (!isKnownFormType(rawType)) {
      misses.push({ formType: rawType, pageIndex: -1, missing: ['UNCONFIGURED_FORM_FLOOR'] });
      continue;
    }
    const floor = FORM_FLOORS[rawType];
    const missing: string[] = [];
    if (floor.requireTin && tinCount < 1) missing.push('SSN/ITIN');
    if (floor.requireName && nameCount < 1) missing.push('NAME');
    if (floor.requireStreetAddress && addrCount < 1) missing.push('STREET_ADDRESS');
    if (missing.length > 0) misses.push({ formType: rawType, pageIndex: -1, missing });
  }
  return misses;
}
