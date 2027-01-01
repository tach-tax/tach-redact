import type { LumaImage } from './types.ts';
import { readingGapBetweenTokens, type TextLine } from './geometry.ts';
import { glyphUncertainty } from './textGeometry.ts';
import type { OcrWordBox, PageToken } from './types.ts';

/** Shared by input OCR and verification. Keep localization uncertainty in
 * pixels until the final (possibly anisotropic) raster-to-page transform. */
export function ocrWordToToken(
  w: OcrWordBox, pageIndex: number, tokenIndex: number, scaleX: number, scaleY: number,
): PageToken | undefined {
  const trimmed = w.text.trim();
  if (trimmed.length === 0) return undefined;
  const x = Math.max(0, w.x0 * scaleX);
  const y = Math.max(0, w.y0 * scaleY);
  const width = Math.max(2, (w.x1 - w.x0) * scaleX);
  const height = Math.max(6, (w.y1 - w.y0) * scaleY);
  const fontSize = Math.max(6, height * 0.85);
  const conf = Number.isFinite(w.confidence) ? w.confidence : 0;

  return {
    str: trimmed,
    recognitionConfidence: conf,
    ...(w.characters?.length && trimmed === w.text ? {
      characters: w.characters.map(({ start, end, bbox, uncertaintyPx, estimated }) => ({
        start, end, estimated, uncertaintyPt: uncertaintyPx * Math.max(scaleX, scaleY),
        bbox: { x: bbox.x * scaleX, y: bbox.y * scaleY, w: bbox.w * scaleX, h: bbox.h * scaleY },
      })),
    } : {
      estimatedCharacters: true,
      uncertaintyPt: glyphUncertainty({ str: trimmed, w: width, h: height, angleDeg: w.angleDeg ?? 0 }),
    }),
    ...(w.angleDeg ? { angleDeg: w.angleDeg } : {}),
    x,
    y,
    w: width,
    h: height,
    fontSize,
    page: pageIndex,
    tokenIndex,
    provenance: 'ocr',
  };
}

const IRS_FORM_TOKEN_RE = /^(?:W-?2[CG]?|W-?4|W-?9|1099-[A-Z]{1,4}|1098(?:-[A-Z])?|1095-[A-Z]|1040(?:-[A-Z]+)?|1042-S|8949|8938|8889|8606|8995|8960|5498(?:-SA)?|3921|3922|K-1|1065|1120-?S|1041)$/i;
const TAX_YEAR_TOKEN_RE = /^(?:199\d|20[0-3]\d)$/;

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/** True if an OCR word looks like an SSN, masked SSN, TIN, date, email, or account-like digit run. */
export function isIdentifierShapedOcrWord(text: string): boolean {
  const t = text.trim();
  if (t.length < 4) return false;
  if (/@/.test(t)) return true;
  if (/[*•●#X]{2,}[-.\u2010-\u2014]?\d{2,4}/i.test(t)) return true;
  if (/^[0-9OoDQIl|!SBZ]{2,4}[-.\u2010-\u2014][0-9OoDQIl|!SBZ]{2,3}[-.\u2010-\u2014][0-9OoDQIl|!SBZ]{3,5}$/.test(t)) {
    return true;
  }
  if (/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/.test(t)) return true;
  const digits = (t.match(/\d/g) ?? []).length;
  return digits >= 4 && digits / t.length >= 0.45;
}

/**
 * Drops giant OCR border artifacts (e.g. a table border misread as "L", "E", or "D" with a cell-sized box)
 * that would otherwise wipe out real inner cell words during sparse merge or veto redactions.
 */
export function sanitizeOcrWords(words: readonly OcrWordBox[]): OcrWordBox[] {
  if (words.length === 0) return [];
  const sampleHeights: number[] = [];
  for (const w of words) {
    const h = w.y1 - w.y0;
    const width = w.x1 - w.x0;
    if (h >= 5 && width >= 3 && /[A-Za-z0-9]/.test(w.text) && w.text.length >= 2) {
      sampleHeights.push(h);
    }
  }
  const medH = sampleHeights.length >= 3 ? median(sampleHeights) : 0;

  const out: OcrWordBox[] = [];
  for (const w of words) {
    const text = w.text.trim();
    if (text.length === 0) continue;
    const bw = w.x1 - w.x0;
    const bh = w.y1 - w.y0;
    if (bw <= 0 || bh <= 0) continue;

    if (medH >= 6) {
      // Single-char non-digit border artifact wider or taller than 2.4x median height (e.g. cell-sized "L", "E", "D")
      if (text.length === 1 && !/\d/.test(text) && (bh > medH * 2.4 || bw > medH * 2.4)) continue;
      // Short 1-2 char giant border artifacts
      if (text.length <= 2 && (bh > medH * 3.0 || bw > (text.length + 1) * 1.5 * medH)) continue;
      // Low-confidence oversized short fragments (keep crisp large-font headers & SSNs!)
      if (bh > medH * 3.0 && text.length <= 4 && w.confidence < 75) continue;
      // Absurdly wide boxes relative to BOTH page median height AND the word's own height
      const maxExpectedW = (text.length + 1) * 1.8 * Math.max(medH, bh);
      if (bw > maxExpectedW) continue;
    }

    out.push(w);
  }
  return out;
}

function boxOverlapArea(a: OcrWordBox, b: OcrWordBox): number {
  const xOverlap = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
  const yOverlap = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  return xOverlap * yOverlap;
}

function boxIntersects(a: OcrWordBox, b: OcrWordBox, pad: number): boolean {
  return a.x0 < b.x1 + pad && a.x1 + pad > b.x0 && a.y0 < b.y1 + pad && a.y1 + pad > b.y0;
}

/**
 * Hardened PSM 3 + PSM 11 OCR word merger:
 *  - Sanitizes giant border-artifact boxes before merging
 *  - Suppresses a sparse word ONLY when >= 50% of its area is covered by kept primary words of similar height
 *  - Admits identifier-shaped sparse words at ANY confidence, and sparse-only alphanumeric words >= 25
 *    whenever the primary pass produced nothing in that spot
 */
export function mergeOcrPasses(
  rawPrimaryWords: readonly OcrWordBox[],
  rawSparseWords: readonly OcrWordBox[],
): OcrWordBox[] {
  const primaryWords = sanitizeOcrWords(rawPrimaryWords);
  const sparseWords = sanitizeOcrWords(rawSparseWords);

  const keptPrimary = primaryWords.filter((p) => {
    const isPunctSpeckle = /^[^A-Za-z0-9$]+$/.test(p.text);
    if (isPunctSpeckle && p.confidence < 80) {
      const replacedByAlpha = sparseWords.some(
        (s) => s.confidence >= 60 && /[A-Za-z0-9]/.test(s.text) && boxIntersects(p, s, 4),
      );
      if (replacedByAlpha) return false;
    }
    if (p.confidence >= 55) return true;
    const replacedByBetter = sparseWords.some(
      (s) => s.confidence > p.confidence + 15 && boxIntersects(p, s, 4),
    );
    return !replacedByBetter;
  });

  const addedSparse = sparseWords.filter((s) => {
    const sArea = Math.max(1, (s.x1 - s.x0) * (s.y1 - s.y0));
    const sH = Math.max(1, s.y1 - s.y0);

    // Measure area covered by kept primary words of similar height (0.4x .. 2.5x)
    let coveredArea = 0;
    for (const p of keptPrimary) {
      const pH = Math.max(1, p.y1 - p.y0);
      const hRatio = pH / sH;
      if (hRatio < 0.4 || hRatio > 2.5) continue;
      coveredArea += boxOverlapArea(s, p);
    }
    if (coveredArea / sArea >= 0.5) return false;

    // Identifier-shaped sparse words are admitted at ANY confidence!
    if (isIdentifierShapedOcrWord(s.text)) return true;

    // Sparse-only words where primary had nothing: admit at >= 30 confidence if alphanumeric
    if (s.confidence >= 30 && /[A-Za-z0-9]/.test(s.text)) return true;

    return false;
  });

  return [...keptPrimary, ...addedSparse];
}

const DIGIT_CONFUSABLE_MAP: Readonly<Record<string, string>> = {
  O: '0',
  o: '0',
  D: '0',
  Q: '0',
  I: '1',
  l: '1',
  '|': '1',
  '!': '1',
  S: '5',
  B: '8',
  Z: '2',
};

/**
 * Produces a 1:1 length-preserving digit-confusable view of an OCR token when the token is
 * mostly digits, separators, and confusable glyphs (e.g. `OOO-OO-1234` -> `000-00-1234`,
 * `000-00-l234` -> `000-00-1234`) so regex offsets map directly back to original tokens.
 */
export function confusableDigitView(token: string, forceDigitContext = false): string {
  const cleanEdge = token.trim().replace(/^[,;:()[\]]+|[,;:()[\]]+$/g, '');
  if (!forceDigitContext && IRS_FORM_TOKEN_RE.test(cleanEdge)) {
    return token;
  }
  if (!forceDigitContext) {
    // Require at least 3 actual digits OR an SSN-like 3-2-4 hyphenated shape with >= 2 digits
    const realDigits = (token.match(/\d/g) ?? []).length;
    const hasHyphenShape = /^[0-9OoDQIl|!SBZ]{3}[-.\u2010-\u2014][0-9OoDQIl|!SBZ]{2}[-.\u2010-\u2014][0-9OoDQIl|!SBZ]{4}$/.test(token);
    if (realDigits < 3 && !(hasHyphenShape && realDigits >= 2)) return token;
    const nonSepChars = token.replace(/[-.\u2010-\u2014\s]/g, '');
    if (nonSepChars.length === 0) return token;
    let digitOrConfusable = 0;
    for (let i = 0; i < nonSepChars.length; i += 1) {
      const ch = nonSepChars[i]!;
      if ((ch >= '0' && ch <= '9') || ch in DIGIT_CONFUSABLE_MAP) digitOrConfusable += 1;
    }
    if (digitOrConfusable / nonSepChars.length < 0.85) return token;
  }

  let out = '';
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]!;
    out += DIGIT_CONFUSABLE_MAP[ch] ?? ch;
  }
  return out;
}

export interface CompactDigitRun {
  readonly digits: string;
  readonly tokens: readonly PageToken[];
  readonly rawText: string;
}

/**
 * Joins adjacent digit/separator fragments within a single visual segment (respecting column gaps
 * so three separate amount columns `123` | `45` | `6789` are NEVER joined) to recover comb-split
 * or hyphen-split OCR SSNs like `000-00-` + `1234` or `0 0 0 0 0 1 2 3 4`.
 */
export function compactDigitRuns(
  line: TextLine,
  forceDigitContext = false,
  ocrUsed = false,
): CompactDigitRun[] {
  const runs: CompactDigitRun[] = [];
  let curTokens: PageToken[] = [];
  let curDigits = '';
  let prevWasIrsForm = false;

  const flush = (): void => {
    if (curTokens.length >= 2 && curDigits.length >= 9) {
      runs.push({
        digits: curDigits,
        tokens: [...curTokens],
        rawText: curTokens.map((t) => t.str).join(' '),
      });
    }
    curTokens = [];
    curDigits = '';
  };

  for (let i = 0; i < line.tokens.length; i += 1) {
    const tok = line.tokens[i]!;
    const cleanTok = tok.str.trim().replace(/^[,;:()[\]]+|[,;:()[\]]+$/g, '');

    // Never allow recognized IRS form identifiers (e.g. "1099-B", "1042-S") or their adjacent tax year ("2025")
    // to enter compact digit-run concatenation.
    if (!forceDigitContext && IRS_FORM_TOKEN_RE.test(cleanTok)) {
      flush();
      prevWasIrsForm = true;
      continue;
    }
    if (!forceDigitContext && prevWasIrsForm && TAX_YEAR_TOKEN_RE.test(cleanTok)) {
      flush();
      prevWasIrsForm = false;
      continue;
    }
    prevWasIrsForm = false;

    const prev = curTokens[curTokens.length - 1];
    if (prev !== undefined) {
      const gap = readingGapBetweenTokens(prev, tok);
      // Single-digit comb boxes (e.g. W-2 Box a 3-2-4 comb cells) can have ~22pt gaps between the 3-2-4 groups,
      // while multi-digit table columns use a tighter segment threshold.
      const isSingleCharComb = prev.str.length === 1 && tok.str.length === 1;
      const maxGap = isSingleCharComb ? Math.max(prev.fontSize * 2.5, 25) : Math.max(prev.fontSize * 2.2, 18);
      if (gap > maxGap) {
        flush();
      }
    }

    // Never swallow currency/decimal dollar figures into a digit run
    if (/^\$|\.\d{2}$|,$/.test(tok.str)) {
      flush();
      continue;
    }

    const mapped =
      ocrUsed || forceDigitContext
        ? confusableDigitView(tok.str, forceDigitContext || (curTokens.length > 0 && tok.str.length <= 4))
        : tok.str;
    const isDigitFragment = /^[\d-\u2010-\u2014]+$/.test(mapped) && /\d/.test(mapped);
    if (isDigitFragment) {
      curTokens.push(tok);
      curDigits += mapped.replace(/\D/g, '');
    } else {
      flush();
    }
  }
  flush();
  return runs;
}

/**
 * Pure output-pixel geometric proof that a low-confidence single-character OCR run (`9`/`S`/`5`/`8`)
 * is actually a preprinted `$` glyph (thin centered top+bottom vertical stem protrusions flanking a wide S-body).
 */
export function isDollarGlyphInPixels(luma: LumaImage, x0: number, y0: number, x1: number, y1: number): boolean {
  const lx0 = Math.max(0, Math.floor(x0) - 2);
  const lx1 = Math.min(luma.width, Math.ceil(x1) + 2);
  const ly0 = Math.max(0, Math.floor(y0) - 2);
  const ly1 = Math.min(luma.height, Math.ceil(y1) + 2);
  const rw = lx1 - lx0, rh = ly1 - ly0;
  if (rw < 4 || rh < 9) return false;
  // Build dark mask and erase full-span IRS box border lines (vertical/horizontal rules) before isolating the glyph.
  const mask = new Uint8Array(rw * rh);
  for (let y = 0; y < rh; y += 1) {
    const off = (ly0 + y) * luma.width + lx0;
    for (let x = 0; x < rw; x += 1) if ((luma.data[off + x] ?? 255) < 200) mask[y * rw + x] = 1;
  }
  const killCol = new Uint8Array(rw);
  for (let x = 0; x < rw; x += 1) {
    if (x >= 7 && x < rw - 7) continue;
    let c = 0; for (let y = 0; y < rh; y += 1) c += mask[y * rw + x]!;
    if (c >= rh * 0.55) killCol[x] = 1;
  }
  const killRow = new Uint8Array(rh);
  for (let y = 0; y < rh; y += 1) {
    if (y >= 6 && y < rh - 6) continue;
    let c = 0; for (let x = 0; x < rw; x += 1) c += mask[y * rw + x]!;
    if (c >= rw * 0.55) killRow[y] = 1;
  }
  for (let y = 0; y < rh; y += 1) for (let x = 0; x < rw; x += 1) if (killCol[x] || killRow[y]) mask[y * rw + x] = 0;
  // Isolate the largest 8-connected dark component (eliminates detached dashed borders and corner ticks cleanly).
  const compId = new Int32Array(rw * rh);
  let bestId = 0, bestCount = 0, nextId = 0;
  const q: number[] = [];
  for (let i = 0; i < rw * rh; i += 1) {
    if (mask[i] === 0 || compId[i] !== 0) continue;
    nextId += 1;
    let cnt = 0;
    q.length = 0; q.push(i); compId[i] = nextId;
    while (q.length > 0) {
      const cur = q.pop()!; cnt += 1;
      const cx = cur % rw, cy = (cur - cx) / rw;
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = cy + dy; if (ny < 0 || ny >= rh) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = cx + dx; if (nx < 0 || nx >= rw) continue;
          const ni = ny * rw + nx;
          if (mask[ni] === 1 && compId[ni] === 0) { compId[ni] = nextId; q.push(ni); }
        }
      }
    }
    if (cnt > bestCount) { bestCount = cnt; bestId = nextId; }
  }
  if (bestId === 0 || bestCount < 16) return false;
  let minX = rw, maxX = -1, minY = rh, maxY = -1;
  for (let y = 0; y < rh; y += 1) {
    for (let x = 0; x < rw; x += 1) {
      if (compId[y * rw + x] !== bestId) continue;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
  }
  const gw = maxX - minX + 1, gh = maxY - minY + 1;
  if (gw < 4 || gh < 9 || gh / gw < 1.2 || gh / gw > 3.2) return false;
  const span = (py: number) => {
    let l = maxX + 1, r = minX - 1;
    for (let px = minX; px <= maxX; px += 1) if (compId[py * rw + px] === bestId) { if (px < l) l = px; if (px > r) r = px; }
    return { s: r >= l ? r - l + 1 : 0, m: r >= l ? (l + r) * 0.5 - minX : -1 };
  };
  const top = span(minY), bot = span(maxY);
  const m1 = span(minY + Math.floor(gh * 0.3)), m2 = span(minY + Math.floor(gh * 0.7));
  if (!(top.s > 0 && top.s <= gw * 0.42 && top.m >= gw * 0.28 && top.m <= gw * 0.72 && bot.s > 0 && bot.s <= gw * 0.42 && bot.m >= gw * 0.28 && bot.m <= gw * 0.72 && Math.abs(top.m - bot.m) <= Math.max(2, gw * 0.22) && Math.max(m1.s, m2.s) >= gw * 0.72)) {
    return false;
  }
  let ctr = 0, lt = 0, rb = 0;
  for (let py = minY; py <= maxY; py += 1) {
    const ry = (py - minY) / gh;
    for (let px = minX; px <= maxX; px += 1) {
      if (compId[py * rw + px] !== bestId) continue;
      const rx = (px - minX) / gw;
      if (ry >= 0.4 && ry <= 0.6 && rx >= 0.35 && rx <= 0.65) ctr += 1;
      if (ry >= 0.18 && ry <= 0.45 && rx <= 0.25) lt += 1;
      if (ry >= 0.55 && ry <= 0.82 && rx >= 0.75) rb += 1;
    }
  }
  return ctr >= 2 && lt >= 2 && rb >= 2;
}

/**
 * Pure pixel-physics proof that a tiny 1..3 char non-word OCR noise token is an empty box,
 * stippled/halftone IRS grid line (>= 40% completely blank scanlines inside its vertical ink span),
 * or flat horizontal edge border strip — never a real printed digit or letter.
 */
export function isEmptyOrHalftoneGridArtifactInPixels(luma: LumaImage, x0: number, y0: number, x1: number, y1: number): boolean {
  const lx0 = Math.max(0, Math.floor(x0));
  const lx1 = Math.min(luma.width, Math.ceil(x1));
  const ly0 = Math.max(0, Math.floor(y0));
  const ly1 = Math.min(luma.height, Math.ceil(y1));
  if (lx1 <= lx0 || ly1 <= ly0) return true;
  let darkCount = 0, minX = lx1, maxX = lx0 - 1, minY = ly1, maxY = ly0 - 1;
  const rowHasDark: boolean[] = [];
  for (let py = ly0; py < ly1; py += 1) {
    const off = py * luma.width;
    let has = false;
    for (let px = lx0; px < lx1; px += 1) {
      if ((luma.data[off + px] ?? 255) < 200) {
        darkCount += 1;
        has = true;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
    }
    rowHasDark.push(has);
  }
  if (darkCount < 4) return true;
  const gw = maxX - minX + 1;
  const gh = maxY - minY + 1;
  if (gh >= 12) {
    let emptyRows = 0;
    for (let py = minY; py <= maxY; py += 1) if (!rowHasDark[py - ly0]) emptyRows += 1;
    if (emptyRows / gh >= 0.4) return true;
  }
  if (ly1 - ly0 >= 20 && gh <= 8 && gw >= (lx1 - lx0) * 0.75) return true;
  return false;
}

/**
 * Pure pixel-physics proof that an OCR run overlapping verified opaque black bars has
 * ZERO dark ink pixels outside those bars (pure OCR bar-edge hallucination, e.g. Tesseract reading
 * the left edge of stacked redaction bars as "PL").
 */
export function hasNoInkOutsideVerifiedBars(
  luma: LumaImage,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  barsPt: readonly { readonly x: number; readonly y: number; readonly w: number; readonly h: number }[],
  scaleX: number,
  scaleY: number,
): boolean {
  const lx0 = Math.max(0, Math.floor(x0));
  const lx1 = Math.min(luma.width, Math.ceil(x1));
  const ly0 = Math.max(0, Math.floor(y0));
  const ly1 = Math.min(luma.height, Math.ceil(y1));
  if (lx1 <= lx0 || ly1 <= ly0) return true;
  const pxBars = barsPt.map((b) => ({
    x0: b.x * scaleX - 1.5,
    y0: b.y * scaleY - 1.5,
    x1: (b.x + b.w) * scaleX + 1.5,
    y1: (b.y + b.h) * scaleY + 1.5,
  }));
  let insideDark = 0;
  let outsideDark = 0;
  for (let py = ly0; py < ly1; py += 1) {
    const off = py * luma.width;
    for (let px = lx0; px < lx1; px += 1) {
      if ((luma.data[off + px] ?? 255) >= 200) continue;
      if (pxBars.some((b) => px >= b.x0 && px <= b.x1 && py >= b.y0 && py <= b.y1)) {
        insideDark += 1;
        continue;
      }
      outsideDark += 1;
      if (outsideDark >= 4) return false;
    }
  }
  return insideDark >= 20;
}
