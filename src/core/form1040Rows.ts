import { splitLineIntoSegments, type TextLine } from './geometry.ts';
import type { ExpectedPersonRow } from './types.ts';

/**
 * Form 1040 expected person-row & transposed-column coverage obligations:
 *  - Taxpayer row, Spouse row (joint returns)
 *  - Filing-status name entry fields (MFS spouse full name, HOH/QSS qualifying child, nonresident/dual-status spouse)
 *  - Row-oriented Dependents tables AND 2025 transposed Dependent 1..4 column grids (independent First name, Last name, SSN per populated column)
 */

const BOILERPLATE_DATA_LINE_RE =
  /\b(?:first\s*name|last\s*name|social\s+security|home\s+address|city,\s*town|dependents:|dependent\s+\d|relationship\s+to\s+you|filing\s+status|wages,\s*salaries|total\s+income|digital\s+assets|attach\s+form|standard\s+deduction|sign\s+here|refund|if\s+treating\s+a\s+nonresident|if\s+you\s+checked|married\s+filing|head\s+of\s+household|qualifying\s+surviving|see\s+instructions|check\s+if\s+lived|full-time|permanently|child\s+tax|credit\s+for\s+other)\b/i;

function isPopulatedDataText(raw: string): boolean {
  const t = raw.trim();
  if (t.length < 2) return false;
  if (
    BOILERPLATE_DATA_LINE_RE.test(t) ||
    /^\s*(?:income|deductions|tax\s+and\s+credits|payments|refund|amount\s+you\s+owe)\s*$/i.test(t)
  ) {
    return false;
  }
  return /[A-Za-z0-9]/.test(t);
}

function isPopulatedDataLine(line: TextLine | undefined): boolean {
  return line !== undefined && isPopulatedDataText(line.text);
}

const FILING_STATUS_NAME_ANCHORS: readonly { readonly re: RegExp; readonly role: 'spouse' | 'dependent' }[] = [
  { re: /\band\s+full\s+name\s+here\s*:/i, role: 'spouse' },
  { re: /\bif\s+the\s+qualifying\s+person\s+is\s+a\s+child\s+but\s+not\s+your\s+dependent\s*:/i, role: 'dependent' },
  { re: /\battach\s+statement\s+if\s+required\)\s*:/i, role: 'spouse' },
];

export function detect1040ExpectedPersonRows(
  lines: readonly TextLine[],
): { readonly rows: readonly ExpectedPersonRow[]; readonly isJoint: boolean } {
  const rows: ExpectedPersonRow[] = [];
  let isJoint = false;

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

    // P0-02: Official 1040 filing-status name entry fields (MFS spouse, HOH/QSS qualifying child, nonresident spouse)
    for (const anchor of FILING_STATUS_NAME_ANCHORS) {
      if (!anchor.re.test(txt)) continue;
      const segs = splitLineIntoSegments(line);
      const aSegIdx = segs.findIndex((s) => anchor.re.test(s.map((t) => t.str).join(' ')));
      if (aSegIdx < 0) continue;
      const aSeg = segs[aSegIdx]!;
      const aText = aSeg.map((t) => t.str).join(' ');
      const aStart = aSeg[0]!.x;
      const aEnd = aSeg[aSeg.length - 1]!.x + aSeg[aSeg.length - 1]!.w;
      const m = anchor.re.exec(aText);
      const inlineAfter = m !== null ? aText.slice(m.index + m[0].length).trim() : '';
      if (isPopulatedDataText(inlineAfter)) {
        rows.push({ role: anchor.role, yMin: line.y - 2, yMax: line.y + line.h + 2, xMin: aStart - 4, xMax: aEnd + 4, requireTin: false, requireName: true });
        continue;
      }
      const nextSeg = segs[aSegIdx + 1];
      if (nextSeg !== undefined && isPopulatedDataText(nextSeg.map((t) => t.str).join(' '))) {
        const nx0 = nextSeg[0]!.x;
        const nx1 = nextSeg[nextSeg.length - 1]!.x + nextSeg[nextSeg.length - 1]!.w;
        rows.push({ role: anchor.role, yMin: line.y - 2, yMax: line.y + line.h + 2, xMin: nx0 - 4, xMax: nx1 + 4, requireTin: false, requireName: true });
        continue;
      }
      for (let k = i + 1; k < Math.min(lines.length, i + 4); k += 1) {
        const cand = lines[k]!;
        if (cand.y - (line.y + line.h) > 22) break;
        for (const cs of splitLineIntoSegments(cand)) {
          const cx0 = cs[0]!.x;
          const cx1 = cs[cs.length - 1]!.x + cs[cs.length - 1]!.w;
          if (cx0 < aStart - 16 || cx0 > aEnd + 40) continue;
          const ct = cs.map((t) => t.str).join(' ').trim();
          if (FILING_STATUS_NAME_ANCHORS.some((f) => f.re.test(ct))) continue;
          if (isPopulatedDataText(ct) && /[A-Za-z]{2,}/.test(ct)) {
            rows.push({ role: anchor.role, yMin: cand.y - 2, yMax: cand.y + cand.h + 2, xMin: cx0 - 4, xMax: cx1 + 4, requireTin: false, requireName: true });
            break;
          }
        }
      }
    }

    // P0-01: 2025 Form 1040 transposed Dependents column grid (`Dependent 1`, `Dependent 2`, `Dependent 3`, `Dependent 4`)
    if (/\bdependent\s+1\b/i.test(txt) && /\bdependent\s+2\b/i.test(txt)) {
      const depSegs = splitLineIntoSegments(line)
        .filter((s) => /\bdependent\s+[1-4]\b/i.test(s.map((t) => t.str).join(' ')))
        .map((s) => ({ x0: s[0]!.x, x1: s[s.length - 1]!.x + s[s.length - 1]!.w }))
        .sort((a, b) => a.x0 - b.x0);
      if (depSegs.length >= 2) {
        const cols = depSegs.map((col, ci) => {
          const prev = depSegs[ci - 1];
          const next = depSegs[ci + 1];
          const xMin = prev !== undefined ? (prev.x1 + col.x0) * 0.5 : col.x0 - 30;
          const xMax = next !== undefined ? (col.x1 + next.x0) * 0.5 : col.x1 + 90;
          return { xMin, xMax };
        });
        let firstLine: TextLine | undefined;
        let lastLine: TextLine | undefined;
        let ssnLine: TextLine | undefined;
        let relLine: TextLine | undefined;
        for (let k = i + 1; k < Math.min(lines.length, i + 10); k += 1) {
          const cand = lines[k]!;
          if (cand.y - line.y > 70) break;
          if (/\(1\)\s*first\s+name/i.test(cand.text)) firstLine = cand;
          else if (/\(2\)\s*last\s+name/i.test(cand.text)) lastLine = cand;
          else if (/\(3\)\s*ssn/i.test(cand.text)) ssnLine = cand;
          else if (/\(4\)\s*relationship/i.test(cand.text)) relLine = cand;
        }
        const cellText = (l: TextLine | undefined, col: { readonly xMin: number; readonly xMax: number }): string => {
          if (l === undefined) return '';
          return l.tokens
            .filter((t) => {
              const cx = t.x + t.w * 0.5;
              return cx >= col.xMin && cx <= col.xMax;
            })
            .map((t) => t.str)
            .join(' ')
            .trim();
        };
        for (const col of cols) {
          const fn = cellText(firstLine, col);
          const ln = cellText(lastLine, col);
          const sn = cellText(ssnLine, col);
          const rl = cellText(relLine, col);
          const populated = [fn, ln, sn, rl].some((v) => isPopulatedDataText(v));
          if (!populated) continue;
          if (firstLine !== undefined && isPopulatedDataText(fn)) {
            rows.push({ role: 'dependent', yMin: firstLine.y - 3, yMax: firstLine.y + firstLine.h + 3, xMin: col.xMin, xMax: col.xMax, requireTin: false, requireName: true });
          }
          if (lastLine !== undefined && isPopulatedDataText(ln)) {
            rows.push({ role: 'dependent', yMin: lastLine.y - 3, yMax: lastLine.y + lastLine.h + 3, xMin: col.xMin, xMax: col.xMax, requireTin: false, requireName: true });
          }
          if (ssnLine !== undefined && /\d{4,}/.test(sn.replace(/\s+/g, ''))) {
            rows.push({ role: 'dependent', yMin: ssnLine.y - 3, yMax: ssnLine.y + ssnLine.h + 3, xMin: col.xMin, xMax: col.xMax, requireTin: true, requireName: false });
          }
        }
      }
      continue;
    }

    if (/\bdependent(?:['’]s|s)?\s+(?:ssn|social\s+security(?:\s+(?:no\.?|number))?|tin)\s*[:#]/i.test(txt)) {
      rows.push({ role: 'dependent', yMin: line.y - 2, yMax: line.y + line.h + 2, requireTin: false, requireName: false });
    } else if ((/\bdependents?\s*:/i.test(txt) && !/\bnot\s+your\s+dependent\s*:/i.test(txt)) || /\bdependent(?:['’]s|s)?\s+name\s*:/i.test(txt)) {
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
