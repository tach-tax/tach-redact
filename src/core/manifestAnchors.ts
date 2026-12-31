import { classifyPrefix } from './amountOwnership.ts';
import type { SurvivingToken } from './document.ts';
import type { FormBoxSpec } from './formManifests.ts';
import { bboxUnion } from './geometry.ts';
import {
  isPartialParenAmount,
  normalizeMoneySignText,
  parseMoneyToken,
  splitLabeledMoneyToken,
} from './moneySyntax.ts';

/**
 * REDACT-S3 manifest box anchor discovery & wrapped caption reassembly:
 * - Registers full manifest boxes AND number-only competing boxes (`4 $7,440.00`, P0-06).
 * - Splits glued labeled-money tokens (`Total:$7,440.00`) into caption boundary + monetary evidence (P0-07).
 * - Reassembles geometrically compatible wrapped extractable captions (`1 Wages, tips, other` + `compensation`, P1-10).
 * - Classifies malformed monetary candidates (`$1,2O0.00`, `$1,25.00`) BEFORE generic captions (P1-12).
 */

export interface ManifestAnchor {
  readonly spec: FormBoxSpec;
  extractableMatch: boolean;
  exactMatch: boolean;
  labelText: string;
  readonly x: number;
  readonly y: number;
  readonly h: number;
  labelRight: number;
  labelBottom: number;
  readonly labelTokenIds: Set<number>;
}

const BOX_CODE_TOKEN_RE = /^(?:box|[a-f]|\d{1,2}[a-g]?)[.:]?$/i;
const NUMERIC_BOX_CODE_RE = /^\d{1,2}[a-g]?$/i;
const NON_BOX_PREFIX_RE = /^(?:page|copy|form|part|line|year|for|omb|cat|rev|section|sec)\.?$/i;
const NON_CELL_BANNER_RE =
  /^(?:form\s+(?:w-?2|1099|1098|1040)|copy\s+[a-z0-9]|department\s+of\s+the\s+treasury|internal\s+revenue\s+service|omb\s+no|cat\.?\s*no|for\s+(?:calendar|tax)\s+year|\[?redacted)/i;
const WRAPPED_CONTINUATION_RE =
  /^(?:withheld|withholding|compensation|comp\.?|distributions?|dividends?|interest|tax|wages|tips|paid|income|penalty|gain|code|other|and|or|of|for|from|\(see\b)/i;
export const GENERIC_VALUE_COL_HEADER_RE = /^(?:(?:your\s+|dollar\s+|(?:19|20)\d{2}\s+)?amounts?(?:\s+(?:reported(?:\s+to\s+(?:the\s+)?irs)?|\(?usd\)?|\(\$\)))?|total\s+reported(?:\s+to\s+(?:the\s+)?irs)?|(?:us\s+)?dollars?|usd|us\$|values?(?:\s*\(\$\))?|figures?|reported(?:\s+to\s+(?:the\s+)?irs)?|(?:current|tax)\s+year)$/i;

/** True iff `text` is a pure monetary amount, partial paren amount, or sign/currency token (NOT a glued `Label:$amt`). */
export function isMoneyOrSignToken(text: string, ocrUsed = false): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  if (splitLabeledMoneyToken(trimmed, ocrUsed) !== null) return false;
  const norm = normalizeMoneySignText(trimmed);
  return (
    parseMoneyToken(norm, ocrUsed) !== null ||
    isPartialParenAmount(norm, ocrUsed) ||
    classifyPrefix(norm) !== null ||
    norm === ')' ||
    norm === '<' ||
    norm === '>' ||
    norm === '[' ||
    norm === ']' ||
    norm === '~'
  );
}

/** True iff `text` looks like malformed/unparsed monetary evidence (`$1,2O0.00`, `$1,25.00`, `-$`, `($500`). */
export function isMalformedMoneyCandidate(text: string): boolean {
  const norm = normalizeMoneySignText(text.trim());
  if (norm.length === 0 || norm === '$') return false;
  if (norm.includes('$')) return true;
  if (/^\(?[-+]?(?:\d+[OoIl]\d*(?:,\d+)*|\d{1,3}(?:,\d{1,2})+)\.\d{1,2}\)?$/.test(norm)) return true;
  if (/\d{1,3}(?:,\d{3})+|\d+\.\d{2}/.test(norm)) return true;
  return false;
}

export function splitRowSegments(row: readonly SurvivingToken[]): SurvivingToken[][] {
  if (row.length === 0) return [];
  const segs: SurvivingToken[][] = [[row[0]!]];
  for (let i = 1; i < row.length; i += 1) {
    const prev = row[i - 1]!;
    const cur = row[i]!;
    if (cur.rect.x - (prev.rect.x + prev.rect.w) > Math.max(prev.rect.h * 2.5, 22)) segs.push([cur]);
    else segs[segs.length - 1]!.push(cur);
  }
  return segs;
}

function makeCaptionAnchor(
  label: string,
  x: number,
  y: number,
  h: number,
  labelRight: number,
  labelBottom: number,
  labelTokenIds: Iterable<number>,
): ManifestAnchor {
  return {
    spec: { box: '__caption__', label, pattern: /(?!)/, extract: false },
    extractableMatch: false,
    exactMatch: false,
    labelText: label,
    x,
    y,
    h: Math.max(h, 6),
    labelRight,
    labelBottom,
    labelTokenIds: new Set(labelTokenIds),
  };
}

/**
 * Discovers ALL box anchors on the page/region from the form's complete manifest,
 * registers number-only competing boxes and glued summary labels (`Total:$7,440.00`),
 * and reassembles wrapped extractable captions (`1 Wages, tips, other` + `compensation`).
 */
export function discoverManifestAnchors(
  rows: readonly (readonly SurvivingToken[])[],
  manifestSpecs: readonly FormBoxSpec[],
  ocrUsed = false,
  canonicalTokenIds: ReadonlySet<number> = new Set(),
): ManifestAnchor[] {
  const byBox = new Map(manifestSpecs.map((s) => [s.box.toLowerCase(), s]));
  const anchors: ManifestAnchor[] = [];
  const deferredBareNumbers: { readonly spec: FormBoxSpec; readonly tok: SurvivingToken }[] = [];

  for (const row of rows) {
    for (const seg of splitRowSegments(row)) {
      const covered = new Set<number>();

      // Pass A: Match manifest box codes in this segment.
      for (let start = 0; start < seg.length; start += 1) {
        const tok = seg[start]!;
        if (covered.has(tok.id) || canonicalTokenIds.has(tok.id)) continue;
        const prevWord = seg[start - 1]?.text.trim() ?? '';
        const explicit = /^box$/i.test(prevWord);
        if (!explicit && NON_BOX_PREFIX_RE.test(prevWord)) continue;

        const rawBox = tok.text.replace(/[.:]$/, '').toLowerCase();
        const spec = byBox.get(rawBox);
        if (spec === undefined) continue;

        const anchorStart = explicit ? start - 1 : start;
        let end = start + 1;
        while (end < seg.length) {
          const t = seg[end]!;
          if (isMoneyOrSignToken(t.text, ocrUsed) || isMalformedMoneyCandidate(t.text)) break;
          const nextBox = t.text.replace(/[.:]$/, '').toLowerCase();
          if (end > start + 1 && (nextBox === 'box' || (BOX_CODE_TOKEN_RE.test(t.text) && byBox.has(nextBox)))) break;
          end += 1;
        }

        const labelToks = seg.slice(start + 1, end);
        const labelText = labelToks.map((t) => t.text).join(' ').replace(/\s*[:.]$/, '').trim();
        const exactMatch = (explicit && labelText.length === 0) || spec.pattern.test(labelText);

        const hasAlphaCaption =
          labelToks.length > 0 && /\p{L}{2}/u.test(labelText) && !/^(?:of|to|for|and|or)$/i.test(labelText);
        const isNumberFollowedByMoney =
          labelToks.length === 0 &&
          start === 0 &&
          NUMERIC_BOX_CODE_RE.test(rawBox) &&
          end < seg.length &&
          (isMoneyOrSignToken(seg[end]!.text, ocrUsed) || isMalformedMoneyCandidate(seg[end]!.text));
        const isCompetingBoundary =
          !exactMatch &&
          ((hasAlphaCaption && (explicit || start === 0 || NUMERIC_BOX_CODE_RE.test(rawBox))) ||
            isNumberFollowedByMoney);

        if (!exactMatch && !isCompetingBoundary) {
          if (labelToks.length === 0 && start === 0 && seg.length === 1 && NUMERIC_BOX_CODE_RE.test(rawBox)) {
            deferredBareNumbers.push({ spec, tok });
          }
          continue;
        }

        const allLabelToks = seg.slice(anchorStart, end);
        for (const lt of allLabelToks) covered.add(lt.id);
        const rect = allLabelToks.length === 1 ? allLabelToks[0]!.rect : bboxUnion(allLabelToks.map((t) => t.rect));
        anchors.push({
          spec,
          extractableMatch: exactMatch && spec.extract,
          exactMatch,
          labelText,
          x: rect.x,
          y: rect.y,
          h: Math.max(rect.h, 6),
          labelRight: rect.x + rect.w,
          labelBottom: rect.y + rect.h,
          labelTokenIds: new Set(allLabelToks.map((t) => t.id)),
        });
        start = Math.max(start, end - 1);
      }

      // Pass B: Register glued labeled-money tokens (`Total:$7,440.00`, P0-07) as caption boundaries!
      if (seg.length > 0 && !covered.has(seg[0]!.id)) {
        const split = splitLabeledMoneyToken(seg[0]!.text, ocrUsed);
        if (split !== null && /\p{L}/u.test(split.label) && !NON_CELL_BANNER_RE.test(split.label)) {
          const t0 = seg[0]!;
          const frac = Math.min(0.6, Math.max(0.15, (split.label.length + 1) / Math.max(1, t0.text.length)));
          // Do NOT add t0.id to labelTokenIds so the monetary part remains visible to canonical amount extraction
          // while the caption boundary cleanly closes any blank box above it!
          anchors.push(makeCaptionAnchor(split.label, t0.rect.x, t0.rect.y, t0.rect.h, t0.rect.x + t0.rect.w * frac, t0.rect.y + t0.rect.h, []));
          continue;
        }
      }

      // Pass C: Uncovered leading alphabetic caption (handles leading bullet/dash `- Union dues`, skips canonical amount/sign tokens).
      const capStart =
        seg.length >= 2 &&
        /^[-•*–—·]$/.test(seg[0]!.text.trim()) &&
        !canonicalTokenIds.has(seg[0]!.id) &&
        /^[A-Za-z]/.test(seg[1]!.text.trim())
          ? 1
          : 0;
      let capEnd = capStart;
      while (
        capEnd < seg.length &&
        !covered.has(seg[capEnd]!.id) &&
        !canonicalTokenIds.has(seg[capEnd]!.id) &&
        !isMoneyOrSignToken(seg[capEnd]!.text, ocrUsed) &&
        !isMalformedMoneyCandidate(seg[capEnd]!.text) &&
        splitLabeledMoneyToken(seg[capEnd]!.text, ocrUsed) === null
      ) {
        capEnd += 1;
      }
      if (capEnd > capStart) {
        const capToks = seg.slice(capStart, capEnd);
        const capText = capToks.map((t) => t.text).join(' ').trim();
        const hasMoneyAfter =
          capEnd < seg.length &&
          (isMoneyOrSignToken(seg[capEnd]!.text, ocrUsed) ||
            isMalformedMoneyCandidate(seg[capEnd]!.text) ||
            splitLabeledMoneyToken(seg[capEnd]!.text, ocrUsed) !== null);
        if (/\p{L}/u.test(capText) && !NON_CELL_BANNER_RE.test(capText) && !/^(?:usd|dollars?)$/i.test(capText)) {
          const rect = capToks.length === 1 ? capToks[0]!.rect : bboxUnion(capToks.map((t) => t.rect));
          // Reassemble wrapped manifest captions even when shorter caption already matched OR money follows (Astra P1-09)!
          const parent = [...anchors]
            .reverse()
            .find(
              (a) =>
                a.spec.box !== '__caption__' &&
                Math.abs(rect.x - a.x) <= 24 &&
                rect.y >= a.labelBottom - 2 &&
                rect.y - a.labelBottom <= Math.max(a.h * 1.5, 12),
            );
          const combinedLabel = parent !== undefined ? `${parent.labelText} ${capText}`.replace(/\s*[:.]$/, '').trim() : '';
          const completesParent = parent !== undefined && parent.spec.pattern.test(combinedLabel);
          const continuesParent =
            parent !== undefined &&
            (parent.exactMatch
              ? completesParent && !hasMoneyAfter && WRAPPED_CONTINUATION_RE.test(capText)
              : completesParent || (!hasMoneyAfter && WRAPPED_CONTINUATION_RE.test(capText)));
          if (parent !== undefined && continuesParent) {
            parent.labelText = combinedLabel;
            parent.labelBottom = Math.max(parent.labelBottom, rect.y + rect.h);
            parent.labelRight = Math.max(parent.labelRight, rect.x + rect.w);
            for (const ct of capToks) parent.labelTokenIds.add(ct.id);
            if (completesParent) {
              parent.exactMatch = true;
              parent.extractableMatch = parent.spec.extract;
            }
          } else {
            anchors.push(
              makeCaptionAnchor(
                capText,
                rect.x,
                rect.y,
                rect.h,
                rect.x + rect.w,
                rect.y + rect.h,
                capToks.map((t) => t.id),
              ),
            );
          }
        }
      }
    }
  }

  // Register lone column-aligned manifest box numbers as boundary-only anchors (P0-06).
  for (const { spec, tok } of deferredBareNumbers) {
    const alignedWithManifest = anchors.some(
      (a) => a.spec.box !== '__caption__' && Math.abs(tok.rect.x - a.x) <= 18 && Math.abs(tok.rect.y - a.y) > 6,
    );
    if (!alignedWithManifest) continue;
    anchors.push({
      spec,
      extractableMatch: false,
      exactMatch: false,
      labelText: '',
      x: tok.rect.x,
      y: tok.rect.y,
      h: Math.max(tok.rect.h, 6),
      labelRight: tok.rect.x + tok.rect.w,
      labelBottom: tok.rect.y + tok.rect.h,
      labelTokenIds: new Set([tok.id]),
    });
  }

  return anchors;
}
