import {
  EXPLICIT_CONTINUATION_RE,
  EXPLICIT_FORM_FOOTER_RE,
  buildReferenceFilteredLines,
  computeHorizontalPanelSplits,
  computeVerticalBandBounds,
  isAffirmativeFormBodySegment,
  FULL_FORM_START_HEADER_RE,
  hasIndependentColumnBodyEvidence,
  FORM_SIGNATURES,
  isFooterBoilerplateSegment,
  type FormSignature,
} from './formFooters.ts';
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

function isKnownFormType(label: string): label is FormType {
  return Object.prototype.hasOwnProperty.call(FORM_FLOORS, label);
}

/** Detects form types over eligible non-reference lines so `See instructions for Form 1040` never leaks in (P1-16). */
export function detectFormTypesForPage(page: PageData): FormType[] {
  const found = new Set<FormType>();
  const eligibleLines = buildReferenceFilteredLines(groupTokensIntoLines(page.tokens));
  const eligibleText = eligibleLines.map((l) => l.text).join(' ');
  for (const sig of FORM_SIGNATURES) {
    if (sig.re.test(eligibleText)) found.add(sig.label);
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
      /\bfill?ing\s+status\s*:\s*married\s+filing\s+jointly\b/i.test(txt) ||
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
  readonly xEnd: number;
  readonly y: number;
  readonly explicitCode: boolean;
  readonly bodyStartY?: number;
}

function findHeaderOccurrencesOnLine(
  line: TextLine,
  sig: FormSignature,
): { readonly real: HeaderOccurrence[]; readonly captions: HeaderOccurrence[] } {
  const globalRe = new RegExp(sig.re.source, sig.re.flags.includes('g') ? sig.re.flags : `${sig.re.flags}g`);
  const real: HeaderOccurrence[] = [];
  const captions: HeaderOccurrence[] = [];
  let lineSegs: ReturnType<typeof splitLineIntoSegments> | undefined;
  for (const m of line.text.matchAll(globalRe)) {
    const start = m.index ?? 0;
    const tokIdx = line.tokenCharRanges.findIndex((r) => r.end > start);
    if (tokIdx < 0) continue;
    let anchorTokIdx = tokIdx;
    if (anchorTokIdx > 0) {
      const prevT = line.tokens[anchorTokIdx - 1]!;
      const curT = line.tokens[anchorTokIdx]!;
      if (/^(?:form|schedule)$/i.test(prevT.str.trim()) && curT.x - (prevT.x + prevT.w) <= Math.max(prevT.fontSize * 1.8, 16)) {
        anchorTokIdx -= 1;
      }
    }
    const mEnd = start + m[0].length;
    let endTokIdx = anchorTokIdx;
    for (let ti = anchorTokIdx; ti < line.tokenCharRanges.length; ti += 1) {
      if (line.tokenCharRanges[ti]!.start < mEnd) endTokIdx = ti;
    }
    const x = line.tokens[anchorTokIdx]!.x;
    const xEnd = line.tokens[endTokIdx]!.x + line.tokens[endTokIdx]!.w;
    const explicitCode = sig.explicitCodeRe.test(m[0]);
    if (!explicitCode && sig.boxCaptionRe !== undefined) {
      lineSegs ??= splitLineIntoSegments(line);
      const occSeg = lineSegs.find((s) => x >= s[0]!.x - 2 && x <= s[s.length - 1]!.x + s[s.length - 1]!.w + 2);
      if (occSeg !== undefined) {
        const ti = occSeg.findIndex((t) => t.x >= x - 2);
        const startI = ti > 0 && /^(?:box|\d{1,2}[a-z]?)[.:]?$/i.test(occSeg[ti - 1]!.str) ? ti - 1 : Math.max(0, ti);
        if (sig.boxCaptionRe.test(occSeg.slice(startI).map((t) => t.str).join(' '))) {
          if (!captions.some((h) => Math.abs(h.x - x) < 120)) captions.push({ label: sig.label, x, xEnd, y: line.y, explicitCode: false });
          continue;
        }
      }
    }
    const existing = real.find((h) => Math.abs(h.x - x) < (h.explicitCode !== explicitCode ? 160 : 120));
    if (existing === undefined) real.push({ label: sig.label, x, xEnd, y: line.y, explicitCode });
    else if (explicitCode && !existing.explicitCode) real[real.indexOf(existing)] = { ...existing, xEnd: Math.max(existing.xEnd, xEnd), explicitCode: true };
  }
  return { real, captions };
}

export function detectPageFormInstances(pages: readonly PageData[]): PageFormInstance[] {
  const instances: PageFormInstance[] = [];
  let prevForms = new Set<FormType>();

  for (const page of pages) {
    const rawLines = groupTokensIntoLines(page.tokens);
    const lines = buildReferenceFilteredLines(rawLines);
    const eligiblePageText = lines.map((l) => l.text).join(' ');
    const has1040OnPage = FORM_SIGNATURES.some((s) => s.label === '1040' && s.re.test(eligiblePageText));

    const rawHits: HeaderOccurrence[] = [];
    const captionHits: HeaderOccurrence[] = [];
    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li]!;
      for (const sig of FORM_SIGNATURES) {
        if (!sig.re.test(line.text)) continue;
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

          // P1-14: A separated descriptive title ("Interest Income") near an explicit code ("Form 1099-INT")
          // does NOT create a second instance unless its column has independent form-body evidence!
          const pairedTitleHit = rawHits.find(
            (h) => h.label === occ.label && h.explicitCode !== occ.explicitCode && Math.abs(occ.y - h.y) < 55,
          );
          if (pairedTitleHit !== undefined) {
            const titleOcc = occ.explicitCode ? pairedTitleHit : occ;
            const codeOcc = occ.explicitCode ? occ : pairedTitleHit;
            if (!hasIndependentColumnBodyEvidence(lines, titleOcc.x, codeOcc.x, Math.max(titleOcc.y, codeOcc.y))) {
              if (occ.explicitCode && !pairedTitleHit.explicitCode) {
                rawHits[rawHits.indexOf(pairedTitleHit)] = occ;
              }
              continue;
            }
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
            // P1-15: Unified footer boilerplate check covers www.irs.gov/Form... & repeated Form (Rev. ...) footers!
            const trailingBodyLines = lines.slice(li + 1).filter((nl) => segInCol(nl, occ.x).some((t) => isAffirmativeFormBodySegment(t)));
            if (trailingBodyLines.length === 0 && (!crossColSinglePage || occ.y > lastRef.y + 120)) {
              const tinCapRe = /\b(?:ssn\b|social\s+security\s+(?:number\b|no(?:\.|\b)|#)|recipient['’]?s?\s+(?:tin|identification\s+number)\b|borrower['’]?s?\s+(?:tin|identification\s+number)\b)/i;
              const aboveFirst = lines.filter((ml) => ml.y < firstRef.y - 16 && segInCol(ml, firstRef.x).some((t) => !isFooterBoilerplateSegment(t) && !sig.re.test(t)));
              const inBetween = lines.filter((ml) => ml.y > lastRef.y + 6 && ml.y < occ.y - 8);
              const betweenSsn = inBetween.filter((ml) => segInCol(ml, occ.x).some((t) => tinCapRe.test(t)));
              const dualPanelTin = betweenSsn.length >= 1 && aboveFirst.some((ml) => segInCol(ml, firstRef.x).some((t) => tinCapRe.test(t)));
              const bottomTitledCol = (!crossColSinglePage || firstRef.y > 120 || occ.x > firstRef.x + 120 || dualPanelTin) && (aboveFirst.length >= 2 || aboveFirst.some((ml) => segInCol(ml, firstRef.x).some((t) => FULL_FORM_START_HEADER_RE.test(t) || /\$\d|\b(?:ssn|tin|wages|employee|recipient|borrower)\b/i.test(t))));
              const betweenWages = inBetween.filter((ml) => segInCol(ml, occ.x).some((t) => /\b1[.:]?\s+wages\b/i.test(t)));
              const ssnSplit = betweenSsn.length >= 2 && betweenSsn[betweenSsn.length - 1]!.y - betweenSsn[0]!.y >= 80;
              const wageSplit = betweenWages.length >= 2 && betweenWages[betweenWages.length - 1]!.y - betweenWages[0]!.y >= 80;
              const hasPanelContentBetween = inBetween.some((ml) => segInCol(ml, occ.x).some((t) => !isFooterBoilerplateSegment(t)));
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
      return !mergedHits.some((o) => {
        if (o.label === 'BROKERAGE_STATEMENT') return false;
        if (Math.abs(o.y - h.y) <= 24 && (Math.abs(o.x - h.x) < 160 || Math.max(o.x - h.xEnd, h.x - o.xEnd) <= 80)) return true;
        if (!/^1099-/.test(o.label) || o.y < h.y - 6 || Math.abs(o.x - h.x) >= 220) return false;
        const hasDiv = (page.ruleSegments ?? []).some((r) => r.orientation === 'h' && r.pos > h.y + 8 && r.pos < o.y - 4 && r.end - r.start >= page.width * 0.7);
        const tinRe = /\b(?:ssn|tin|itin|social\s+security|recipient['’]?s?\s+tin)\b|\b\d{3}-\d{2}-\d{4}\b/i;
        return !hasDiv && !(lines.some((l) => l.y > h.y + 4 && l.y < o.y - 4 && tinRe.test(l.text)) && lines.some((l) => l.y >= o.y - 2 && tinRe.test(l.text)));
      });
    });

    // P1-16: Page-level fallback uses reference-filtered detectFormTypesForPage!
    for (const label of detectFormTypesForPage(page)) {
      if (label === 'BROKERAGE_STATEMENT' && hits.some((h) => h.label !== 'BROKERAGE_STATEMENT')) continue;
      if (!hits.some((h) => h.label === label)) {
        if (label === 'W-2' && has1040OnPage && /\bform\(s\)\s*w-?2\b/i.test(eligiblePageText) && !/\bwage\s+and\s+tax\s+statement\b/i.test(eligiblePageText)) continue;
        hits.push({ label, x: 0, xEnd: 0, y: 0, explicitCode: true });
      }
    }

    if (hits.length === 0) {
      instances.push({ pageIndex: page.pageIndex, formTypes: [] });
      continue;
    }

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
      EXPLICIT_CONTINUATION_RE.test(eligiblePageText) &&
      !FULL_FORM_START_HEADER_RE.test(eligiblePageText);

    const bandBounds = computeVerticalBandBounds(bands.map((b) => ({ yMin: b.yMin, ...(b.hits[0]?.bodyStartY !== undefined ? { bodyStartY: b.hits[0]!.bodyStartY } : {}) })), lines, page.height, page.width, page.ruleSegments);

    for (let bi = 0; bi < bands.length; bi += 1) {
      const band = bands[bi]!;
      const { yMin, yMax } = bandBounds[bi]!;
      band.hits.sort((a, b) => a.x - b.x);
      const bandTokens = page.tokens.filter((t) => t.y + t.h >= yMin && t.y <= yMax);
      const colSplits = computeHorizontalPanelSplits(band.hits, bandTokens, page.width, page.ruleSegments);

      for (let ci = 0; ci < band.hits.length; ci += 1) {
        const hit = band.hits[ci]!;
        const hasCols = band.hits.length > 1;
        const xMin = !hasCols ? undefined : ci === 0 ? 0 : colSplits[ci - 1]!;
        const xMax = !hasCols ? undefined : ci + 1 < band.hits.length ? colSplits[ci]! : page.width;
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

/** Evaluates per-instance form identifier minimums with 1-to-1 mask ownership. */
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
        let tin = 0, name = 0, addr = 0;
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
