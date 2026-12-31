import { normalizeTextDashesAndMasks } from './captions.ts';
import { bboxFromToken, bboxUnion } from './geometry.ts';
import type { BBox, PageToken } from './types.ts';

/**
 * REDACT-S2 canonical monetary lexical grammar, exact integer cents,
 * component-based canonical serialization, and bounded contiguous numeric fragment lexing.
 */

export interface MoneyComponents {
  readonly labelPrefix?: string;
  readonly hasDollar: boolean;
  readonly wholeStr: string;
  readonly fracStr: string;
  readonly magnitudeCents: number;
  readonly inlineSign: 'negative' | 'positive' | 'none';
  readonly style?: 'minus' | 'paren';
}

export interface ParsedMoneyToken {
  readonly magnitudeCents: number;
  readonly inlineSign: 'negative' | 'positive' | 'none';
  readonly style?: 'minus' | 'paren';
}

export interface LexedLineFragment {
  readonly tokens: readonly PageToken[];
  readonly text: string;
  readonly norm: string;
  readonly bbox: BBox;
  readonly fontSize: number;
  readonly isMergedNumeric: boolean;
}

const MONEY_CORE_RE = /^(?:\$)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/;
const OCR_S_MONEY_RE = /^S(\d{1,3}(?:,\d{3})+\.\d{2})$/;
const BARE_NUMERIC_CORE_RE = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/;
const LABELED_PREFIX_RE = /^([A-Za-z][A-Za-z0-9._-]{0,18}):(.+)$/;

/** Single monetary-sign normalization primitive shared across parsing, captions, and PDF text encoding. */
export function normalizeMoneySignText(text: string): string {
  return normalizeTextDashesAndMasks(text);
}

/** Splits an optional glued alphabetic label prefix (e.g. `Total:$7,440.00` or `RSU:-$500.00`). */
export function splitLabeledMoneyToken(
  raw: string,
  ocrUsed = false,
): { readonly label: string; readonly valueText: string } | null {
  const norm = normalizeMoneySignText(raw.trim());
  const m = LABELED_PREFIX_RE.exec(norm);
  if (m?.[1] === undefined || m[2] === undefined) return null;
  const valueText = m[2].trim();
  if (valueText.length === 0) return null;
  if (parseMoneyComponents(valueText, ocrUsed) !== null || isPartialParenAmount(valueText, ocrUsed)) {
    return { label: m[1], valueText };
  }
  return null;
}

/**
 * Parses a printed monetary token into structured components and exact integer magnitude cents.
 * Rejects bare integers without currency/grouping/.cc cues AND rejects 3+ decimal share quantities.
 */
export function parseMoneyComponents(raw: string, ocrUsed = false): MoneyComponents | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const norm = normalizeMoneySignText(trimmed);

  let labelPrefix: string | undefined;
  let body = norm;
  const labeledMatch = LABELED_PREFIX_RE.exec(norm);
  if (labeledMatch?.[1] !== undefined && labeledMatch[2] !== undefined) {
    labelPrefix = labeledMatch[1];
    body = labeledMatch[2].trim();
  }
  body = body.replace(/^(\(?[-+]?)US\$/i, '$1$').replace(/^US\$([-+(])/i, '$$$1');

  let inlineSign: 'negative' | 'positive' | 'none' = 'none';
  let style: 'minus' | 'paren' | undefined;

  if (body.startsWith('(') && body.endsWith(')')) {
    inlineSign = 'negative';
    style = 'paren';
    body = body.slice(1, -1).trim();
  } else if (body.startsWith('$(') && body.endsWith(')')) {
    inlineSign = 'negative';
    style = 'paren';
    body = `$${body.slice(2, -1).trim()}`;
  } else if (body.startsWith('-')) {
    inlineSign = 'negative';
    style = 'minus';
    body = body.slice(1).trim();
  } else if (body.startsWith('$-')) {
    inlineSign = 'negative';
    style = 'minus';
    body = `$${body.slice(2).trim()}`;
  } else if (body.endsWith('-') && body.length > 2) {
    inlineSign = 'negative';
    style = 'minus';
    body = body.slice(0, -1).trim();
  } else if (body.startsWith('+')) {
    inlineSign = 'positive';
    body = body.slice(1).trim();
  } else if (body.startsWith('$+')) {
    inlineSign = 'positive';
    body = `$${body.slice(2).trim()}`;
  }

  if (ocrUsed) {
    const ocrS = OCR_S_MONEY_RE.exec(body);
    if (ocrS?.[1] !== undefined) body = `$${ocrS[1]}`;
  }

  const hasDollar = body.startsWith('$');
  const hasCurrencyCue = hasDollar || /,\d{3}/.test(body) || /\.\d{2}$/.test(body);
  if (!hasCurrencyCue) return null;

  const m = MONEY_CORE_RE.exec(body);
  if (m === null) return null;
  const wholeRaw = m[1] ?? '';
  const fracRaw = m[2] ?? '';
  const whole = Number.parseInt(wholeRaw.replace(/,/g, ''), 10);
  const frac =
    fracRaw.length === 0 ? 0 : fracRaw.length === 1 ? Number.parseInt(fracRaw, 10) * 10 : Number.parseInt(fracRaw, 10);
  if (!Number.isSafeInteger(whole) || !Number.isSafeInteger(frac)) return null;
  const magnitudeCents = whole * 100 + frac;
  if (!Number.isSafeInteger(magnitudeCents)) return null;

  return {
    ...(labelPrefix !== undefined ? { labelPrefix } : {}),
    hasDollar,
    wholeStr: wholeRaw,
    fracStr: fracRaw,
    magnitudeCents,
    inlineSign,
    ...(style !== undefined ? { style } : {}),
  };
}

/**
 * Parses a printed monetary token into exact integer magnitude cents and any inline sign.
 * Returns null for non-monetary numbers (bare integers without $ / commas / .cc) and 3+ decimal quantities.
 */
export function parseMoneyToken(raw: string, ocrUsed = false): ParsedMoneyToken | null {
  const comp = parseMoneyComponents(raw, ocrUsed);
  if (comp === null) return null;
  return {
    magnitudeCents: comp.magnitudeCents,
    inlineSign: comp.inlineSign,
    ...(comp.style !== undefined ? { style: comp.style } : {}),
  };
}

/**
 * Parses a bare integer/decimal token ONLY when a detached currency symbol (`$`) has already been proven
 * in the same accounting expression (e.g. `$ 500`, `($ 500 )`, `$ -500`, `$ 500-`).
 */
export function parseBareAmountWithCurrency(
  raw: string,
  ocrUsed = false,
): MoneyComponents | null {
  const norm = normalizeMoneySignText(raw.trim());
  if (norm.length === 0) return null;
  let comp: MoneyComponents | null = null;
  if (BARE_NUMERIC_CORE_RE.test(norm)) {
    comp = parseMoneyComponents(`$${norm}`, ocrUsed);
  } else if (/^[-+]\d/.test(norm) && BARE_NUMERIC_CORE_RE.test(norm.slice(1))) {
    comp = parseMoneyComponents(`${norm[0]}$${norm.slice(1)}`, ocrUsed);
  } else if (norm.endsWith('-') && norm.length >= 2 && BARE_NUMERIC_CORE_RE.test(norm.slice(0, -1))) {
    comp = parseMoneyComponents(`$${norm}`, ocrUsed);
  } else if (norm.startsWith('(') && norm.endsWith(')') && BARE_NUMERIC_CORE_RE.test(norm.slice(1, -1).trim())) {
    comp = parseMoneyComponents(`($${norm.slice(1, -1).trim()})`, ocrUsed);
  }
  return comp !== null ? { ...comp, hasDollar: false } : null;
}

/**
 * Serializes a canonical, always-round-trippable printed representation directly from parsed components.
 * Preserves optional label prefixes (`RSU:-$500.00`), explicit signs (`+$500.00`), and negative zero (`-$0.00`).
 */
export function buildCanonicalSignedText(
  comp: MoneyComponents,
  signKind: 'negative' | 'positive' | 'none',
  style: 'minus' | 'paren' | undefined,
  hasDetachedDollar = false,
): string {
  const dollar = comp.hasDollar || hasDetachedDollar ? '$' : '';
  const magnitude = comp.fracStr.length > 0 ? `${comp.wholeStr}.${comp.fracStr}` : comp.wholeStr;
  let core: string;
  if (signKind === 'negative') {
    core = style === 'paren' ? `(${dollar}${magnitude})` : `-${dollar}${magnitude}`;
  } else if (signKind === 'positive') {
    core = `+${dollar}${magnitude}`;
  } else {
    core = `${dollar}${magnitude}`;
  }
  return comp.labelPrefix !== undefined ? `${comp.labelPrefix}:${core}` : core;
}

/** True iff `s` has an opening or closing paren attached to a monetary magnitude without its matching mate. */
export function isPartialParenAmount(s: string, ocrUsed: boolean): boolean {
  const norm = normalizeMoneySignText(s.trim()).replace(/^(\(?)US\$/i, '$1$').replace(/^US\$([()])/i, '$$$1');
  const mOpen = /^(?:\(\$?|\$\()(.+)$/.exec(norm);
  if (mOpen?.[1] !== undefined && !norm.endsWith(')')) {
    const body = norm.startsWith('$(') || norm.startsWith('($') ? `$${mOpen[1]}` : mOpen[1];
    return parseMoneyComponents(body, ocrUsed) !== null || parseBareAmountWithCurrency(mOpen[1], ocrUsed) !== null;
  }
  if (norm.endsWith(')') && !norm.startsWith('(') && !norm.startsWith('$(')) {
    const inner = norm.slice(0, -1);
    return parseMoneyComponents(inner, ocrUsed) !== null || parseBareAmountWithCurrency(inner, ocrUsed) !== null;
  }
  return false;
}

function canJoinNumericFragments(leftNorm: string, rightNorm: string): boolean {
  if (leftNorm.length === 0 || rightNorm.length === 0) return false;
  if (/[A-Za-z]{2,}/.test(rightNorm) || rightNorm.includes('$')) return false;
  if (!/\d/.test(leftNorm)) return false;
  if (/\d-\d|\d\/\d/.test(leftNorm) || /\d-\d|\d\/\d/.test(rightNorm)) return false;

  // Case A: "$1," + "250.00" or "1," + "250.00)"
  if (leftNorm.endsWith(',') && /^\d[\d,.\-)]*$/.test(rightNorm)) return true;
  // Case B: "$1" + ",250.00" or "$1,250" + ",000.00"
  if (/\d$/.test(leftNorm) && /^,\d[\d,.\-)]*$/.test(rightNorm)) return true;
  // Case C: "$1,250" + "." or "$1,250" + ".50"
  if (/\d$/.test(leftNorm) && !leftNorm.includes('.') && (rightNorm === '.' || /^\.\d[\d\-)]*$/.test(rightNorm))) {
    return true;
  }
  // Case D: "$1,250." + "50" or "$1,250." + "50)"
  if (leftNorm.endsWith('.') && /\d\.$/.test(leftNorm) && /^\d[\d\-)]*$/.test(rightNorm)) return true;
  // Case E: "$1,250.5" + "9" (split fractional cent digit, P0-10)
  if (/\.\d$/.test(leftNorm) && /^\d[\-)]*$/.test(rightNorm)) return true;
  return false;
}

/**
 * Bounded contiguous monetary fragment lexer: merges split PDF numeric runs
 * (`$1,` + `250.00`, `$1` + `,250.00`, `$1,250` + `.` + `50`) into complete expressions
 * BEFORE parsing so partial fragments NEVER silently truncate digits.
 */
export function lexLineMoneyFragments(tokens: readonly PageToken[]): readonly LexedLineFragment[] {
  const out: LexedLineFragment[] = [];
  let i = 0;
  while (i < tokens.length) {
    const first = tokens[i]!;
    const group: PageToken[] = [first];
    let text = first.str.trim();
    let norm = normalizeMoneySignText(text);

    while (i + 1 < tokens.length) {
      const prev = group[group.length - 1]!;
      const next = tokens[i + 1]!;
      const nextTrim = next.str.trim();
      const nextNorm = normalizeMoneySignText(nextTrim);
      const tSize = Math.max(prev.h, next.h, 6);
      const gap = next.x - (prev.x + prev.w);
      if (gap < -2 || gap > Math.max(tSize * 0.9, 9)) break;
      if (!canJoinNumericFragments(norm, nextNorm)) break;
      group.push(next);
      text += nextTrim;
      norm += nextNorm;
      i += 1;
    }

    const bbox = group.length === 1 ? bboxFromToken(first) : bboxUnion(group.map(bboxFromToken));
    const fontSize = Math.max(...group.map((t) => Math.max(t.h, t.fontSize, 6)));
    out.push({
      tokens: group,
      text,
      norm,
      bbox,
      fontSize,
      isMergedNumeric: group.length > 1,
    });
    i += 1;
  }
  return out;
}
