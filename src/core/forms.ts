import { groupTokensIntoLines, type TextLine } from './geometry.ts';
import type {
  ExpectedPersonRow,
  FormFloorMiss,
  PageData,
  PageFormInstance,
  PublicRedactionBox,
  RedactionCategory,
} from './types.ts';

/**
 * Form type detection, repeated-form instance partitioning, and identifier minimums.
 * Over-counting form instances can only cause `review`, never false `verified`.
 */

export interface FormIdentifierFloor {
  readonly formType: string;
  readonly requireTin: boolean;
  readonly requireName: boolean;
  readonly requireStreetAddress: boolean;
}

export const FORM_FLOORS: Readonly<Record<string, FormIdentifierFloor>> = {
  'W-2': { formType: 'W-2', requireTin: true, requireName: true, requireStreetAddress: true },
  '1099-B': { formType: '1099-B', requireTin: true, requireName: true, requireStreetAddress: true },
  '1099-DIV': { formType: '1099-DIV', requireTin: true, requireName: true, requireStreetAddress: true },
  '1099-INT': { formType: '1099-INT', requireTin: true, requireName: true, requireStreetAddress: true },
  '1099-NEC': { formType: '1099-NEC', requireTin: true, requireName: true, requireStreetAddress: true },
  '1099-MISC': { formType: '1099-MISC', requireTin: true, requireName: true, requireStreetAddress: false },
  '1099-R': { formType: '1099-R', requireTin: true, requireName: true, requireStreetAddress: false },
  '1099-SA': { formType: '1099-SA', requireTin: true, requireName: true, requireStreetAddress: false },
  '1099-G': { formType: '1099-G', requireTin: true, requireName: true, requireStreetAddress: false },
  '1099-K': { formType: '1099-K', requireTin: true, requireName: true, requireStreetAddress: false },
  '1099-DA': { formType: '1099-DA', requireTin: true, requireName: true, requireStreetAddress: false },
  '1098': { formType: '1098', requireTin: true, requireName: true, requireStreetAddress: false },
  '1098-T': { formType: '1098-T', requireTin: true, requireName: true, requireStreetAddress: false },
  '1098-E': { formType: '1098-E', requireTin: true, requireName: true, requireStreetAddress: false },
  '1095-A': { formType: '1095-A', requireTin: true, requireName: true, requireStreetAddress: false },
  'K-1': { formType: 'K-1', requireTin: true, requireName: true, requireStreetAddress: false },
  'RSU supplement': { formType: 'RSU supplement', requireTin: true, requireName: true, requireStreetAddress: true },
  '1040': { formType: '1040', requireTin: true, requireName: true, requireStreetAddress: true },
};

const FORM_SIGNATURES: readonly { readonly label: string; readonly re: RegExp }[] = [
  {
    label: 'W-2',
    re: /\bform\s+w[-.\s]?2\b|\bw[-.]?2\b|wage\s+and\s+tax\s+statement|wage\s+and\s+tax\b[\s\S]{0,120}\bstatement/i,
  },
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
  { label: '1095-A', re: /\b1095-?a\b|health\s+insurance\s+marketplace\s+statement/i },
  { label: 'K-1', re: /\bschedule\s+k-?1\b/i },
  { label: 'RSU supplement', re: /\b(?:rsu|restricted stock unit)\s+(?:tax\s+)?(?:supplement|statement)\b/i },
  { label: '1040', re: /\bform\s+1040\b|u\.?s\.?\s+individual\s+income\s+tax\s+return/i },
  { label: 'BROKERAGE_STATEMENT', re: /\b(?:consolidated|composite)\s+(?:tax\s+)?statement\b|\bbrokerage\s+statement\b/i },
];

const EXPLICIT_CONTINUATION_RE =
  /\b(?:form\s+[a-z0-9-]+\s*\(?\s*continued\s*\)?|continuation\s+(?:sheet|page|statement)|detail\s+for\s+(?:dividends|interest|proceeds)|supplemental\s+information)\b/i;
const FULL_FORM_START_HEADER_RE =
  /\b(?:wage\s+and\s+tax\s+statement|employee(?:'s|s)?\s+social\s+security\s+number|recipient(?:'s|s)?\s+tin|proceeds\s+from\s+broker|dividends\s+and\s+distributions|interest\s+income|u\.?s\.?\s+individual\s+income\s+tax\s+return)\b/i;

export function detectFormTypesForPage(page: PageData): string[] {
  const found = new Set<string>();
  const pageText = page.tokens.map((t) => t.str).join(' ');
  for (const sig of FORM_SIGNATURES) {
    if (sig.re.test(pageText)) found.add(sig.label);
  }
  return [...found];
}

export function detectFormTypes(pages: readonly PageData[]): string[] {
  const found = new Set<string>();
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
    } else if (/\btaxpayer(?:'s|s)?\s+name\s*:/i.test(txt)) {
      const nextLine = lines[i + 1];
      const nextIsTaxpayerTin =
        nextLine !== undefined &&
        nextLine.y - (line.y + line.h) <= 28 &&
        !/\b(?:spouse|dependent|home\s+address|1a\s+wages|wages)\b/i.test(nextLine.text) &&
        /\b(?:ssn|social\s+security|tin)\b/i.test(nextLine.text);
      const yMax = nextIsTaxpayerTin ? nextLine!.y + nextLine!.h + 2 : line.y + line.h + 2;
      rows.push({ role: 'taxpayer', yMin: line.y - 2, yMax, requireTin: true });
    }

    if (/\bspouse(?:'s|s)?\s+(?:first\s+name|name)\b/i.test(txt)) {
      if (/\bspouse(?:'s|s)?\s+name\s*:\s*\S+/i.test(txt)) {
        isJoint = true;
        const nextLine = lines[i + 1];
        const nextIsSpouseTin =
          nextLine !== undefined &&
          nextLine.y - (line.y + line.h) <= 28 &&
          !/\b(?:dependent|taxpayer|home\s+address|1a\s+wages|wages)\b/i.test(nextLine.text) &&
          (/\bspouse(?:'s|s)?\s+(?:ssn|social\s+security|tin)\b/i.test(nextLine.text) ||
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

    if (/\bdependent(?:'s|s)?\s+(?:ssn|social\s+security(?:\s+(?:no\.?|number))?|tin)\s*[:#]/i.test(txt)) {
      rows.push({ role: 'dependent', yMin: line.y - 2, yMax: line.y + line.h + 2, requireTin: false, requireName: false });
    } else if (/\bdependents?\s*:/i.test(txt) || /\bdependent(?:'s|s)?\s+name\s*:/i.test(txt)) {
      if (/\bdependent(?:'s|s)?\s+name\s*:\s*\S+/i.test(txt)) {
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

/**
 * Detects horizontal side-by-side form copies on a single line (e.g. landscape 3-up W-2s)
 * by finding repeated occurrences of a form header signature separated horizontally across the line.
 */
function findHorizontalHeaderCopies(line: TextLine, re: RegExp): number[] {
  const globalRe = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  const xs: number[] = [];
  for (const m of line.text.matchAll(globalRe)) {
    const start = m.index ?? 0;
    const tokIdx = line.tokenCharRanges.findIndex((r) => r.end > start);
    if (tokIdx < 0) continue;
    const x = line.tokens[tokIdx]!.x;
    if (xs.every((prev) => Math.abs(x - prev) >= 140)) {
      xs.push(x);
    }
  }
  return xs.sort((a, b) => a - b);
}

export function detectPageFormInstances(pages: readonly PageData[]): PageFormInstance[] {
  const instances: PageFormInstance[] = [];
  let prevForms = new Set<string>();

  for (const page of pages) {
    const lines = groupTokensIntoLines(page.tokens);
    const pageText = page.tokens.map((t) => t.str).join(' ');

    const headerHits: { readonly label: string; readonly y: number; readonly copyXs: readonly number[] }[] = [];
    const lastYByLabel = new Map<string, number>();
    const has1040OnPage = FORM_SIGNATURES.some((s) => s.label === '1040' && s.re.test(pageText));

    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li]!;
      for (const sig of FORM_SIGNATURES) {
        if (!sig.re.test(line.text)) continue;
        if (
          /\b(?:attach\s+(?:copy|form)|retain\s+copy|copy\s+[a-z0-9]\s+of\s+form|form\(s\)\s*w-?2|total\s+amount\s+from\s+form|see\s+instructions\s+for\s+form)\b/i.test(
            line.text,
          )
        ) {
          continue;
        }
        const prevY = lastYByLabel.get(sig.label);
        if (prevY !== undefined) {
          if (Math.abs(line.y - prevY) < 72) continue;
          const trailingBodyLines = lines.slice(li + 1).filter(
            (nl) =>
              nl.text.trim().length > 0 &&
              !/^\s*(?:page\s+\d+(?:\s+of\s+\d+)?|copy\s+[a-z0-9]\b|department\s+of\s+the\s+treasury|internal\s+revenue\s+service|cat\.\s*no\.|omb\s+no\.|for\s+privacy\s+act)/i.test(
                nl.text,
              ),
          );
          if (trailingBodyLines.length === 0) continue;
        }
        lastYByLabel.set(sig.label, line.y);
        const copyXs = findHorizontalHeaderCopies(line, sig.re);
        headerHits.push({ label: sig.label, y: line.y, copyXs });
      }
    }

    for (const label of detectFormTypesForPage(page)) {
      if (!lastYByLabel.has(label)) {
        if (label === 'W-2' && has1040OnPage && /\bform\(s\)\s*w-?2\b/i.test(pageText) && !/\bwage\s+and\s+tax\s+statement\b/i.test(pageText)) {
          continue;
        }
        lastYByLabel.set(label, 0);
        headerHits.push({ label, y: 0, copyXs: [0] });
      }
    }
    headerHits.sort((a, b) => a.y - b.y);

    const regions: { labels: string[]; yStart: number; copyXs: number[] }[] = [];
    for (const hit of headerHits) {
      const last = regions[regions.length - 1];
      if (last !== undefined && Math.abs(hit.y - last.yStart) < 55) {
        if (!last.labels.includes(hit.label)) last.labels.push(hit.label);
        if (hit.copyXs.length > last.copyXs.length) last.copyXs = [...hit.copyXs];
      } else {
        regions.push({ labels: [hit.label], yStart: hit.y, copyXs: [...hit.copyXs] });
      }
    }

    if (regions.length === 0) {
      instances.push({ pageIndex: page.pageIndex, formTypes: [] });
      continue;
    }

    const pageFormTypes = headerHits.map((h) => h.label);
    const sharesPrevForm = pageFormTypes.length > 0 && pageFormTypes.every((f) => prevForms.has(f));
    const isContinuationPage =
      page.pageIndex > 0 &&
      regions.length === 1 &&
      sharesPrevForm &&
      EXPLICIT_CONTINUATION_RE.test(pageText) &&
      !FULL_FORM_START_HEADER_RE.test(pageText);

    for (let ri = 0; ri < regions.length; ri += 1) {
      const reg = regions[ri]!;
      const nextReg = regions[ri + 1];
      const yMin = ri === 0 ? 0 : Math.max(0, reg.yStart - 10);
      const yMax = nextReg !== undefined ? Math.max(yMin + 10, nextReg.yStart - 6) : page.height;
      const regLines = lines.filter((l) => l.y + l.h >= yMin && l.y <= yMax);
      const has1040 = reg.labels.includes('1040');
      const f1040Meta = has1040 ? detect1040ExpectedPersonRows(regLines) : undefined;
      const minTins = f1040Meta?.isJoint ? 2 : undefined;

      if (reg.copyXs.length > 1) {
        for (let ci = 0; ci < reg.copyXs.length; ci += 1) {
          const xMin = ci === 0 ? 0 : Math.max(0, reg.copyXs[ci]! - 12);
          const xMax = ci + 1 < reg.copyXs.length ? Math.max(xMin + 10, reg.copyXs[ci + 1]! - 12) : page.width;
          instances.push({
            pageIndex: page.pageIndex,
            formTypes: reg.labels,
            ...(regions.length > 1 ? { yMin, yMax } : {}),
            xMin,
            xMax,
            ...(isContinuationPage ? { isContinuation: true } : {}),
          });
        }
      } else {
        instances.push({
          pageIndex: page.pageIndex,
          formTypes: reg.labels,
          ...(regions.length > 1 ? { yMin, yMax } : {}),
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

/**
 * Evaluates form-level identifier minimums and returns coordinate-free `FormFloorMiss` entries
 * for `computeAssurance` (so `assurance.ts` never touches bounding boxes or geometry!).
 */
export function evaluateFormMinimums(
  formsByPage: readonly PageFormInstance[] | undefined,
  boxes: readonly PublicRedactionBox[] | undefined,
  formTypesDetected: readonly string[],
  countsByCategory: Readonly<Record<RedactionCategory, number>>,
): readonly FormFloorMiss[] {
  const misses: FormFloorMiss[] = [];

  if (formsByPage !== undefined && formsByPage.length > 0 && boxes !== undefined) {
    const boxesByPage = new Map<number, PublicRedactionBox[]>();
    for (const box of boxes) {
      const list = boxesByPage.get(box.page);
      if (list !== undefined) list.push(box);
      else boxesByPage.set(box.page, [box]);
    }

    for (const inst of formsByPage) {
      if (inst.isContinuation === true) continue;
      const allPageBoxes = boxesByPage.get(inst.pageIndex) ?? [];
      const regionBoxes = allPageBoxes.filter((b) => {
        const yOk =
          inst.yMin === undefined || inst.yMax === undefined
            ? true
            : b.bbox.y + b.bbox.h >= inst.yMin && b.bbox.y <= inst.yMax;
        const xOk =
          inst.xMin === undefined || inst.xMax === undefined
            ? true
            : b.bbox.x + b.bbox.w * 0.5 >= inst.xMin && b.bbox.x + b.bbox.w * 0.5 <= inst.xMax;
        return yOk && xOk;
      });

      let tin = 0;
      let name = 0;
      let addr = 0;
      for (const box of regionBoxes) {
        if (box.category === 'SSN' || box.category === 'ITIN') tin += 1;
        else if (box.category === 'NAME') name += 1;
        else if (box.category === 'STREET_ADDRESS' && box.source !== 'pattern') addr += 1;
      }

      for (const formType of inst.formTypes) {
        const floor = FORM_FLOORS[formType];
        if (floor === undefined) continue;
        const missing: string[] = [];
        const minTins = formType === '1040' && inst.minTins !== undefined ? inst.minTins : 1;
        const depRows =
          formType === '1040' && inst.expectedPersonRows !== undefined
            ? inst.expectedPersonRows.filter((r) => r.role === 'dependent')
            : [];
        const boxCenterInRow = (b: PublicRedactionBox, row: { readonly yMin: number; readonly yMax: number }): boolean => {
          const cy = b.bbox.y + b.bbox.h * 0.5;
          return cy >= row.yMin && cy <= row.yMax;
        };
        const effectiveTin =
          depRows.length > 0
            ? regionBoxes.filter(
                (b) =>
                  (b.category === 'SSN' || b.category === 'ITIN') &&
                  !depRows.some((dr) => boxCenterInRow(b, dr)),
              ).length
            : tin;

        if (floor.requireTin && effectiveTin < minTins) {
          missing.push(minTins > 1 ? `SSN/ITIN (expected >= ${minTins})` : 'SSN/ITIN');
        }
        if (floor.requireName && name < 1) missing.push('NAME');
        if (floor.requireStreetAddress && addr < 1) missing.push('STREET_ADDRESS');

        if (formType === '1040' && inst.expectedPersonRows !== undefined) {
          for (const row of inst.expectedPersonRows) {
            const rowBoxes = regionBoxes.filter((b) => boxCenterInRow(b, row));
            if (row.requireName !== false && !rowBoxes.some((b) => b.category === 'NAME')) {
              missing.push(`${row.role} NAME`);
            }
            if (row.requireTin && !rowBoxes.some((b) => b.category === 'SSN' || b.category === 'ITIN')) {
              missing.push(`${row.role} SSN/ITIN`);
            }
          }
        }

        if (missing.length > 0) {
          misses.push({ formType, pageIndex: inst.pageIndex, missing: [...new Set(missing)] });
        }
      }
    }
    return misses;
  }

  const tinCount = (countsByCategory.SSN ?? 0) + (countsByCategory.ITIN ?? 0);
  const nameCount = countsByCategory.NAME ?? 0;
  const addrCount = countsByCategory.STREET_ADDRESS ?? 0;
  for (const formType of formTypesDetected) {
    const floor = FORM_FLOORS[formType];
    if (floor === undefined) continue;
    const missing: string[] = [];
    if (floor.requireTin && tinCount < 1) missing.push('SSN/ITIN');
    if (floor.requireName && nameCount < 1) missing.push('NAME');
    if (floor.requireStreetAddress && addrCount < 1) missing.push('STREET_ADDRESS');
    if (missing.length > 0) misses.push({ formType, pageIndex: -1, missing });
  }
  return misses;
}
