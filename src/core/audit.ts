import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  decodePDFRawStream,
} from 'pdf-lib';
import type { BurnedPageSurface } from './burn.ts';
import { bboxFromToken, groupTokensIntoLines } from './geometry.ts';
import { sanitizeOcrWords } from './ocrText.ts';
import { detectPatternSpans, normalizeForPatternDetection } from './patterns.ts';
import { isTaxFormBoilerplate, isValidCusip, isValidIsin } from './protect.ts';
import { detectSpatialSpans } from './spatial.ts';
import type {
  AuditVerdict,
  OcrAdapter,
  OcrWordBox,
  PageData,
  PageToken,
  PdfExtractorAdapter,
  RedactionSpan,
  SelfAuditResult,
} from './types.ts';

function digitsOnly(s: string): string {
  return s.replace(/\D/g, '');
}

const BARE_ZIP_OR_SHORT_NUM_RE = /^\d{4,5}(?:-\d{4})?$/;
const CURRENCY_OR_NUMERIC_RE = /^\(?[-+]?\$?\d{1,3}(?:,\d{3})*(?:\.\d+)?%?\)?$/;
const BAR_PLACEHOLDER_RE = /^\[?(?:REDACTED:)?(?:SSN|ITIN|NAME|ADDR|DOB|ACCT|EIN|EMAIL|PHONE|BARCODE)\]?$/i;
const BAR_EXPLICIT_PLACEHOLDER_RE = /^\[(?:REDACTED:)?(?:SSN|ITIN|NAME|ADDR|DOB|ACCT|EIN|EMAIL|PHONE|BARCODE)\]$/i;

interface ClippedRect {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

function unionIntervalLength(intervals: [number, number][]): number {
  if (intervals.length === 0) return 0;
  intervals.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curS = intervals[0]![0];
  let curE = intervals[0]![1];
  for (let i = 1; i < intervals.length; i += 1) {
    const [s, e] = intervals[i]!;
    if (s <= curE) {
      curE = Math.max(curE, e);
    } else {
      total += curE - curS;
      curS = s;
      curE = e;
    }
  }
  return total + (curE - curS);
}

/** Exact 2D geometric union area of axis-aligned rectangles (zero double-counting on overlaps). */
function unionRectArea(rects: readonly ClippedRect[]): number {
  if (rects.length === 0) return 0;
  if (rects.length === 1) {
    const r = rects[0]!;
    return Math.max(0, r.x1 - r.x0) * Math.max(0, r.y1 - r.y0);
  }
  const xs: number[] = [];
  for (const r of rects) {
    xs.push(r.x0, r.x1);
  }
  xs.sort((a, b) => a - b);
  let area = 0;
  for (let i = 0; i + 1 < xs.length; i += 1) {
    const xL = xs[i]!;
    const xR = xs[i + 1]!;
    const dx = xR - xL;
    if (dx <= 0) continue;
    const yIntervals: [number, number][] = [];
    for (const r of rects) {
      if (r.x0 <= xL && r.x1 >= xR) {
        yIntervals.push([r.y0, r.y1]);
      }
    }
    if (yIntervals.length > 0) {
      area += dx * unionIntervalLength(yIntervals);
    }
  }
  return area;
}

function isOcrBarTagArtifact(trimmed: string, insideVerifiedBurnedBar: boolean): boolean {
  // Any token with ':', '@', '/', '-', or 2+ digits (e.g. "SSN:900-00-1234", "DOB:04/17/1986",
  // "ACCT:000123456789", "PHONE:555-010-4477") can NEVER be suppressed as a burned bar artifact.
  if (/[:@/-]/.test(trimmed) || /\d.*\d/.test(trimmed)) return false;
  if (BAR_EXPLICIT_PLACEHOLDER_RE.test(trimmed)) return true;
  // Inside a burned bar that already passed post-encode visual opacity verification, Tesseract
  // routinely hallucinates non-identifier garbage from the centered white tag text ("Pe", "ssN}",
  // "Piss)", "PiNaMe]", "Issni_|", "[anor]", "INAME]"). Outside verified bars, never drop words.
  return insideVerifiedBurnedBar;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
}

const AUDIT_PATTERN_CATS = new Set(['SSN', 'ITIN', 'EMAIL', 'DOB', 'ACCOUNT_NUMBER', 'PHONE']);
const AUDIT_SPATIAL_CATS = new Set(['SSN', 'ITIN', 'ACCOUNT_NUMBER', 'DOB', 'NAME', 'STREET_ADDRESS']);
const AUDIT_PIXEL_SPATIAL_CATS = new Set(['SSN', 'ITIN', 'ACCOUNT_NUMBER', 'DOB', 'NAME', 'STREET_ADDRESS']);

const SUSPICIOUS_IDENTITY_LABEL_RE =
  /\b(?:spouse(?:'s|s)?\s+name|dependent(?:'s|s)?\s+name|taxpayer(?:'s|s)?\s+name|employee(?:'s|s)?\s+name|recipient(?:'s|s)?\s+name|preparer(?:'s|s)?\s+name|driver'?s?\s+licen[cs]e|passport(?:\s+(?:no\.?|number))?|(?<!employer(?:'s|s)?\s+)state\s+id|customer\s+(?:no\.?|number|id)|date\s+of\s+birth|birth\s*date|birthdate|d\.?o\.?b\.?|birth)\s*[:#]?\s*(.+)$/i;
const PROTECTED_DATE_LINE_RE =
  /\b(?:date\s+(?:acquired|sold)|acquired|sold|trade\s+date|settlement\s+date|pay\s+date|maturity|issued|effective|rev\.?|revised|incorporated|formed|box\s+1[bc]|cost\s+basis|holding\s+period)\b/i;
const BIRTH_ERA_DATE_RE =
  /\b(?:(?:0?[1-9]|1[0-2])[/-](?:0?[1-9]|[12]\d|3[01])[/-](19\d{2}|200\d|201[0-5])|(19\d{2}|200\d|201[0-5])-(?:0?[1-9]|1[0-2])-(?:0?[1-9]|[12]\d|3[01])|(?:0?[1-9]|[12]\d|3[01])\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+(19\d{2}|200\d|201[0-5])|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(?:0?[1-9]|[12]\d|3[01]),?\s+(19\d{2}|200\d|201[0-5]))\b/i;

function detectSuspiciousResidualContent(
  outPages: readonly PageData[],
  redactEin: boolean,
): { readonly count: number; readonly issues: readonly string[] } {
  let count = 0;
  const issues: string[] = [];

  for (const page of outPages) {
    const lines = groupTokensIntoLines(page.tokens);
    for (const line of lines) {
      const text = line.text;
      const lower = text.toLowerCase();

      // 1. Populated explicit identity field left without a [REDACTED:...] marker
      const idMatch = SUSPICIOUS_IDENTITY_LABEL_RE.exec(text);
      if (idMatch !== null && idMatch[1] !== undefined) {
        const rhs = idMatch[1].trim();
        if (
          rhs.length >= 2 &&
          !rhs.includes('[REDACTED:') &&
          !BAR_PLACEHOLDER_RE.test(rhs) &&
          !/^(?:n\/a|none|see\s+instructions|optional|required|box\b|line\b|and\s+(?:address|middle|initial|zip)|address\b)/i.test(rhs) &&
          !/\b(?:employee(?:'s|s)?\s+name|recipient(?:'s|s)?\s+name|taxpayer(?:'s|s)?\s+name|spouse(?:'s|s)?\s+name|dependent(?:'s|s)?\s+name|preparer(?:'s|s)?\s+name|first\s+name|last\s+name|street\s+address|zip\s+code|social\s+security)\b/i.test(
            rhs,
          ) &&
          !CURRENCY_OR_NUMERIC_RE.test(rhs) &&
          !isTaxFormBoilerplate(rhs)
        ) {
          count += 1;
          issues.push(`Populated identity field remained unredacted on page ${page.pageIndex + 1}.`);
        }
      }

      // 2. Unprotected 8-17 digit sequence (account/routing/ID/SSN-like run), excluding ISO/slash dates and W-2 employer state IDs.
      const isOmbLine = /\bomb\b/i.test(lower);
      const isEmployerStateIdLine = /\bemployer(?:'s|s)?\s+state\s+id\b/i.test(lower) || /\bbox\s*15\b/i.test(lower);
      for (const tok of line.tokens) {
        const raw = tok.str.trim().replace(/^[,;:()[\]]+|[,;:()[\]]+$/g, '');
        if (raw.length < 8) continue;
        if (BAR_PLACEHOLDER_RE.test(raw) || raw.includes('[REDACTED:')) continue;
        if (CURRENCY_OR_NUMERIC_RE.test(raw) || raw.includes('$') || raw.includes('.') || raw.includes(',')) continue;
        if (isValidCusip(raw) || isValidIsin(raw)) continue;
        if (!redactEin && /^\d{2}-\d{7}$/.test(raw)) continue;
        if (isOmbLine && /^1545-\d{4}$/.test(raw)) continue;
        if (isEmployerStateIdLine) continue;
        // Never flag ISO dates (2025-04-17) or slash dates (04/17/2025) as suspicious digit sequences.
        if (/^\d{4}-\d{2}-\d{2}$/.test(raw) || /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(raw)) continue;
        if (/^\d{8,17}$/.test(raw) || (/^\d+(?:-\d+)+$/.test(raw) && digitsOnly(raw).length >= 8 && digitsOnly(raw).length <= 17)) {
          count += 1;
          issues.push(`Unprotected ${digitsOnly(raw).length}-digit sequence remained visible on page ${page.pageIndex + 1}.`);
        }
      }

      // 3. Grouped space-separated 10-19 digit sequences (e.g. "1234 5678 9012" account/card numbers)
      if (!isOmbLine && !isEmployerStateIdLine) {
        let runDigits = 0;
        let runCount = 0;
        for (let ti = 0; ti < line.tokens.length; ti += 1) {
          const tok = line.tokens[ti]!;
          const raw = tok.str.trim().replace(/^[,;:()[\]]+|[,;:()[\]]+$/g, '');
          const isGroupPart = /^\d{3,5}$/.test(raw);
          const prev = ti > 0 ? line.tokens[ti - 1]! : undefined;
          const tightGap = prev !== undefined && Math.abs(tok.x - (prev.x + prev.w)) <= Math.max(prev.fontSize * 1.8, 16);
          if (isGroupPart && (runCount === 0 || tightGap)) {
            runDigits += raw.length;
            runCount += 1;
          } else {
            if (runCount >= 3 && runDigits >= 10 && runDigits <= 19) {
              count += 1;
              issues.push(`Unprotected grouped ${runDigits}-digit sequence remained visible on page ${page.pageIndex + 1}.`);
            }
            runDigits = isGroupPart ? raw.length : 0;
            runCount = isGroupPart ? 1 : 0;
          }
        }
        if (runCount >= 3 && runDigits >= 10 && runDigits <= 19) {
          count += 1;
          issues.push(`Unprotected grouped ${runDigits}-digit sequence remained visible on page ${page.pageIndex + 1}.`);
        }
      }

      // 4. Standalone birth-era dates (1900-2015) outside protected trade/acquisition/form-revision contexts
      if (!text.includes('[REDACTED:DOB]') && !PROTECTED_DATE_LINE_RE.test(text) && BIRTH_ERA_DATE_RE.test(text)) {
        count += 1;
        issues.push(`Unresolved birth-era date remained visible on page ${page.pageIndex + 1}.`);
      }
    }
  }

  return { count, issues };
}

function containsRedactedValue(haystackLower: string, rawLower: string): boolean {
  if (rawLower.length >= 4) return haystackLower.includes(rawLower);
  if (rawLower.length === 3) {
    return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(rawLower)}(?:$|[^a-z0-9])`).test(haystackLower);
  }
  return false;
}

/** Standard Levenshtein edit distance with early exit when > maxDist. */
export function boundedLevenshtein(a: string, b: string, maxDist = 1): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (la === 0) return lb;
  if (lb === 0) return la;

  let prev = new Int32Array(lb + 1);
  let cur = new Int32Array(lb + 1);
  for (let j = 0; j <= lb; j += 1) prev[j] = j;

  for (let i = 1; i <= la; i += 1) {
    cur[0] = i;
    let rowMin = cur[0]!;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      cur[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[lb]!;
}

/**
 * Fuzzy matcher for output-pixel closure:
 * Flags OCR tokens of >= 5 chars within edit distance <= 1 of any already-redacted value
 * (e.g. `000-00-1Z34` against `000-00-1234`), while never flagging currency figures like `$185,400.00`
 * or redaction bar labels like `[SSN]` / `[NAME]`.
 */
export function fuzzyMatchesRedactedValue(
  ocrToken: string,
  redactedValues: readonly string[],
): boolean {
  const cleaned = normalizeForPatternDetection(ocrToken.trim()).replace(/^[,;:()[\]]+|[,;:()[\]]+$/g, '');
  if (cleaned.length < 5) return false;
  if (BAR_PLACEHOLDER_RE.test(cleaned)) return false;
  if (CURRENCY_OR_NUMERIC_RE.test(cleaned)) return false;
  if (BARE_ZIP_OR_SHORT_NUM_RE.test(cleaned)) return false;

  const tokLower = cleaned.toLowerCase();
  const tokDigits = digitsOnly(cleaned);

  for (const raw of redactedValues) {
    const normRaw = normalizeForPatternDetection(raw.trim());
    if (normRaw.length < 5) continue;
    const rawLower = normRaw.toLowerCase();

    // Direct token-to-value fuzzy check
    if (boundedLevenshtein(tokLower, rawLower, 1) <= 1) return true;

    // 9-digit SSN/ITIN compact comparison (allows 1 OCR char slip like 000-00-1Z34 -> 8/9 matching chars)
    if (tokDigits.length >= 7 && digitsOnly(normRaw).length === 9) {
      const compactTok = tokLower.replace(/[-.\s]/g, '');
      const compactRaw = rawLower.replace(/[-.\s]/g, '');
      if (compactTok.length >= 8 && boundedLevenshtein(compactTok, compactRaw, 1) <= 1) {
        return true;
      }
    }

    // Per-word fuzzy check for multi-word redacted values (names/streets, words >= 5 chars).
    // Never fuzzy-match standard tax-form label words (e.g. "Wages" vs a 5-letter surname "Gates").
    if (isTaxFormBoilerplate(cleaned)) continue;
    const words = rawLower.split(/\s+/).filter((w) => w.length >= 5 && !CURRENCY_OR_NUMERIC_RE.test(w));
    for (const w of words) {
      // Skip common street suffixes or short generic words
      if (/^(?:street|avenue|boulevard|drive|terrace|court|place|circle|parkway|highway|suite|floor|north|south|east|west)$/.test(w)) {
        continue;
      }
      if (boundedLevenshtein(tokLower, w, 1) <= 1) return true;
    }
  }
  return false;
}

/**
 * Decodes Flate-compressed PDF content streams and extracts both literal `(...)` and hex `<...>`
 * text operands so our stream-level leak check actually inspects the rebuilt PDF streams rather than
 * vacuous compressed bytes.
 */
function extractDecodedPdfStreamText(doc: PDFDocument): { readonly text: string; readonly decodeErrors: number } {
  const parts: string[] = [];
  let decodeErrors = 0;

  const decodeStreamObj = (obj: unknown): void => {
    if (!(obj instanceof PDFRawStream)) return;
    // Skip embedded raster images (JPEG/PNG XObjects)
    const subtype = obj.dict.get(PDFName.of('Subtype'));
    if (subtype instanceof PDFName && subtype.asString() === '/Image') return;
    try {
      const bytes = decodePDFRawStream(obj).decode();
      let str = '';
      for (let i = 0; i < bytes.length; i += 1) {
        str += String.fromCharCode(bytes[i] ?? 0);
      }
      // Decode PDF hex strings <48656c6c6f> used by pdf-lib Helvetica drawText()
      for (const m of str.matchAll(/<([0-9A-Fa-f]{4,})>/g)) {
        const hex = m[1] ?? '';
        let decoded = '';
        for (let k = 0; k + 1 < hex.length; k += 2) {
          const code = Number.parseInt(hex.slice(k, k + 2), 16);
          if (code >= 0x20 && code <= 0x7e) decoded += String.fromCharCode(code);
        }
        if (decoded.length > 0) parts.push(decoded);
      }
      // Also capture literal strings (...)
      for (const m of str.matchAll(/\(([^()]{2,})\)/g)) {
        if (m[1] !== undefined) parts.push(m[1]);
      }
    } catch {
      decodeErrors += 1;
    }
  };

  for (let i = 0; i < doc.getPageCount(); i += 1) {
    const page = doc.getPage(i);
    const contents = page.node.Contents();
    if (contents instanceof PDFRawStream) {
      decodeStreamObj(contents);
    } else if (contents instanceof PDFArray) {
      for (let j = 0; j < contents.size(); j += 1) {
        decodeStreamObj(doc.context.lookup(contents.get(j)));
      }
    }
  }
  return { text: parts.join(' '), decodeErrors };
}

async function inspectPdfStructure(
  outputPdfBytes: Uint8Array,
): Promise<{
  readonly structuralClean: boolean;
  readonly metadataClean: boolean;
  readonly decodedStreamText: string;
  readonly issues: string[];
}> {
  const issues: string[] = [];
  let structuralClean = true;
  let metadataClean = true;

  const doc = await PDFDocument.load(outputPdfBytes, { updateMetadata: false });
  const catalog = doc.catalog;

  const forbiddenCatalogKeys = ['AcroForm', 'OpenAction', 'AA', 'JavaScript', 'JS'];
  for (const key of forbiddenCatalogKeys) {
    if (catalog.lookup(PDFName.of(key)) !== undefined) {
      structuralClean = false;
      issues.push(`Output PDF catalog contains forbidden key /${key}.`);
    }
  }

  const namesDict = catalog.lookup(PDFName.of('Names'));
  if (namesDict instanceof PDFDict) {
    for (const sub of ['EmbeddedFiles', 'JavaScript']) {
      if (namesDict.lookup(PDFName.of(sub)) !== undefined) {
        structuralClean = false;
        issues.push(`Output PDF Names dictionary contains forbidden /${sub}.`);
      }
    }
  }

  if (catalog.lookup(PDFName.of('Metadata')) !== undefined) {
    metadataClean = false;
    issues.push('Output PDF catalog still carries an XMP /Metadata stream.');
  }

  for (let i = 0; i < doc.getPageCount(); i += 1) {
    const page = doc.getPage(i);
    const annots = page.node.lookup(PDFName.of('Annots'));
    if (annots instanceof PDFArray && annots.size() > 0) {
      structuralClean = false;
      issues.push(`Output PDF page ${i + 1} still contains ${annots.size()} annotation(s).`);
    }
  }

  const infoFields: readonly [string, string | undefined][] = [
    ['Author', doc.getAuthor()],
    ['Title', doc.getTitle()],
    ['Subject', doc.getSubject()],
    ['Creator', doc.getCreator()],
    ['Keywords', doc.getKeywords()],
  ];
  for (const [label, val] of infoFields) {
    if (val !== undefined && val.trim().length > 0) {
      metadataClean = false;
      issues.push(`Output PDF /Info still carries non-empty ${label}.`);
    }
  }
  const producer = doc.getProducer();
  if (producer !== undefined && producer.trim().length > 0 && producer.trim() !== 'tach-redact') {
    metadataClean = false;
    issues.push('Output PDF /Info carries unexpected Producer metadata.');
  }
  if (doc.getCreationDate() !== undefined || doc.getModificationDate() !== undefined) {
    metadataClean = false;
    issues.push('Output PDF /Info still carries CreationDate or ModDate timestamps.');
  }

  const decoded = extractDecodedPdfStreamText(doc);
  if (decoded.decodeErrors > 0) {
    structuralClean = false;
    issues.push(`Output PDF contained ${decoded.decodeErrors} content stream(s) that failed audit decoding.`);
  }
  return { structuralClean, metadataClean, decodedStreamText: decoded.text, issues };
}

export interface OutputPixelVerificationResult {
  readonly findings: readonly RedactionSpan[];
  readonly issues: readonly string[];
  readonly unverifiedPages: readonly number[];
}

/**
 * Non-tautological output-pixel OCR closure:
 * Runs ONE sparse OCR pass on every burned output page surface, normalizes OCR words,
 * runs pattern & spatial identifier detectors, and runs fuzzy matching (edit distance <= 1)
 * against every already-redacted value. Returns any surviving pixel spans so pipeline.ts
 * can re-burn once and re-verify (failing closed if anything survives).
 */
export async function verifyOutputPixels(
  burnedSurfaces: readonly BurnedPageSurface[],
  approvedSpans: readonly RedactionSpan[],
  redactEin: boolean,
  ocrAdapter: OcrAdapter,
  burnedBarsByPage?: ReadonlyMap<number, readonly import('./types.ts').BBox[]>,
): Promise<OutputPixelVerificationResult> {
  const findings: RedactionSpan[] = [];
  const issues: string[] = [];
  const unverifiedPages: number[] = [];
  let counter = 0;

  const redactedValues: string[] = [];
  for (const s of approvedSpans) {
    const v = s.value?.trim();
    if (v !== undefined && v.length >= 5) redactedValues.push(v);
  }

  const VERIFY_TARGET_DPI = 200;

  for (const bp of burnedSurfaces) {
    // Run post-burn output-pixel OCR at >= 200 DPI (downsampling 300 DPI digital surfaces to 200 DPI
    // cuts WASM OCR time ~2.5x while preserving crisp glyph readability for closure).
    const shouldDownsample = bp.dpi > VERIFY_TARGET_DPI && bp.surface.resizeTo !== undefined;
    const verifyDpi = shouldDownsample ? VERIFY_TARGET_DPI : bp.dpi;
    const verifySurface = shouldDownsample
      ? bp.surface.resizeTo!(
          Math.max(1, Math.round((bp.surface.width * VERIFY_TARGET_DPI) / bp.dpi)),
          Math.max(1, Math.round((bp.surface.height * VERIFY_TARGET_DPI) / bp.dpi)),
        )
      : bp.surface;

    const pngBytes = await verifySurface.toPngBytes();
    let rawWords: readonly OcrWordBox[];
    if (ocrAdapter.recognizePng !== undefined) {
      // Single sparse pass (PSM 11) on burned output surface
      rawWords = await ocrAdapter.recognizePng(pngBytes, 11, verifyDpi);
    } else {
      const res = await ocrAdapter.recognizePage(pngBytes, verifySurface.width, verifySurface.height);
      rawWords = 'words' in res ? res.words : res;
    }

    const words = sanitizeOcrWords(rawWords);
    const scaleToPtX = bp.pageWidth / Math.max(1, verifySurface.width);
    const scaleToPtY = bp.pageHeight / Math.max(1, verifySurface.height);

    const pageBars = burnedBarsByPage?.get(bp.pageIndex);
    const tokens: PageToken[] = [];
    for (const w of words) {
      const trimmed = w.text.trim();
      if (trimmed.length === 0) continue;
      const x = Math.max(0, w.x0 * scaleToPtX);
      const y = Math.max(0, w.y0 * scaleToPtY);
      const width = Math.max(2, (w.x1 - w.x0) * scaleToPtX);
      const height = Math.max(6, (w.y1 - w.y0) * scaleToPtY);
      const tokArea = Math.max(1, width * height);
      const cx = x + width * 0.5;
      const cy = y + height * 0.5;
      // Require substantial geometric-union containment inside opacity-verified burned bar(s)
      // (>= 80% exact 2D union area, OR >= 75% horizontal union width with center inside a bar and
      // >= 50% vertical token-height union coverage, accounting for Tesseract PSM 11 vertical box
      // slack around solid black bars) so overlapping bars never double-count area and neither
      // protruding tokens nor thin bars are falsely suppressed.
      const clippedRects: ClippedRect[] = [];
      const hIntervals: [number, number][] = [];
      const vIntervals: [number, number][] = [];
      let centerInBar = false;
      if (pageBars !== undefined) {
        for (const b of pageBars) {
          const ix0 = Math.max(x, b.x);
          const iy0 = Math.max(y, b.y);
          const ix1 = Math.min(x + width, b.x + b.w);
          const iy1 = Math.min(y + height, b.y + b.h);
          if (ix1 <= ix0 || iy1 <= iy0) continue;
          clippedRects.push({ x0: ix0, y0: iy0, x1: ix1, y1: iy1 });
          const hOv = ix1 - ix0;
          const vOv = iy1 - iy0;
          if (vOv / Math.max(1, height) >= 0.50) {
            hIntervals.push([ix0, ix1]);
          }
          if (hOv / Math.max(1, width) >= 0.50) {
            vIntervals.push([iy0, iy1]);
          }
          if (cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h) {
            centerInBar = true;
          }
        }
      }
      const coveredArea = unionRectArea(clippedRects);
      const coveredW = unionIntervalLength(hIntervals);
      const coveredH = unionIntervalLength(vIntervals);
      const insideBurnedBar =
        pageBars !== undefined &&
        (coveredArea / tokArea >= 0.80 ||
          (centerInBar && coveredW / Math.max(1, width) >= 0.75 && coveredH / Math.max(1, height) >= 0.50));
      if (isOcrBarTagArtifact(trimmed, insideBurnedBar)) continue;
      tokens.push({
        str: trimmed,
        x,
        y,
        w: width,
        h: height,
        fontSize: Math.max(6, height * 0.85),
        page: bp.pageIndex,
        tokenIndex: tokens.length,
        provenance: 'ocr',
      });
    }

    if (tokens.length === 0) {
      if (bp.surface.sampleInkRatio(0, 0, bp.surface.width, bp.surface.height) >= 0.001) {
        unverifiedPages.push(bp.pageIndex);
        issues.push(`Output pixel OCR returned 0 readable tokens on non-blank page ${bp.pageIndex + 1}; verification inconclusive.`);
      }
      continue;
    }

    const ocrPage: PageData = {
      pageIndex: bp.pageIndex,
      width: bp.pageWidth,
      height: bp.pageHeight,
      tokens,
      rawCharCount: tokens.reduce((acc, t) => acc + t.str.length, 0),
      isImageOnly: true,
      ocrUsed: true,
    };

    const pageSeenBoxes: string[] = [];
    const pushFinding = (span: RedactionSpan, reason: string): void => {
      const key = `${Math.round(span.bbox.x / 4)}:${Math.round(span.bbox.y / 4)}:${span.category}`;
      if (pageSeenBoxes.includes(key)) return;
      pageSeenBoxes.push(key);
      findings.push({
        ...span,
        id: `outpx_p${bp.pageIndex}_${counter}`,
        source: 'output_closure',
        tokenIndices: [],
      });
      counter += 1;
      issues.push(reason);
    };

    // 1. Deterministic pattern & spatial checks on burned output pixels (incl. ACCOUNT_NUMBER, DOB, PHONE)
    for (const p of detectPatternSpans(ocrPage, { redactEin })) {
      if (AUDIT_PATTERN_CATS.has(p.category) || (redactEin && p.category === 'EIN')) {
        pushFinding(p, `Output pixel OCR detected surviving ${p.category} on page ${bp.pageIndex + 1}.`);
      }
    }
    for (const s of detectSpatialSpans(ocrPage, { redactEin })) {
      if (AUDIT_PIXEL_SPATIAL_CATS.has(s.category)) {
        pushFinding(s, `Output pixel OCR detected surviving spatial ${s.category} on page ${bp.pageIndex + 1}.`);
      }
    }

    // 3. Fuzzy match (edit distance <= 1) against already-redacted values
    if (redactedValues.length > 0) {
      for (const tok of tokens) {
        if (fuzzyMatchesRedactedValue(tok.str, redactedValues)) {
          pushFinding(
            {
              id: `fuzzy_${counter}`,
              page: bp.pageIndex,
              category: 'SSN',
              bbox: bboxFromToken(tok),
              confidence: 0.9,
              source: 'output_closure',
              tokenIndices: [],
              value: tok.str,
            },
            `Output pixel OCR detected fuzzy match to a redacted value on page ${bp.pageIndex + 1}.`,
          );
        }
      }
    }
  }

  return { findings, issues, unverifiedPages };
}

export interface SelfAuditOptions {
  readonly visualBarsVerified?: boolean;
  readonly barStraddleClean?: boolean;
  readonly unscannedPageCount?: number;
  readonly residualPixelFindings?: number;
  readonly pixelVerificationRun?: boolean;
  readonly pixelReburnCount?: number;
  readonly pixelIssues?: readonly string[];
  readonly unverifiedPixelPages?: readonly number[];
  readonly expectedPreservedProtectedTokens?: readonly PageToken[];
  readonly visuallyOccludedProtectedCount?: number;
}

/**
 * Post-burn self-audit:
 *  - Re-extracts text from the rebuilt PDF via pdfjs
 *  - Verifies zero redacted values survive in the rebuilt text layer OR decompressed PDF content streams
 *  - Re-runs deterministic patterns + spatial SSN checks on the rebuilt text layer
 *  - Inspects PDF catalog, page dictionaries, and /Info via pdf-lib
 *  - Incorporates non-tautological output-pixel OCR closure findings, bar opacity, and bar straddle results
 */
export async function runSelfAudit(
  outputPdfBytes: Uint8Array,
  approvedSpans: readonly RedactionSpan[],
  visibleInputProtectedTokens: readonly PageToken[],
  redactEin: boolean,
  pdfAdapter: PdfExtractorAdapter,
  visualBarsVerifiedOrOpts: boolean | SelfAuditOptions = true,
  unscannedPageCountLegacy = 0,
): Promise<SelfAuditResult> {
  const opts: SelfAuditOptions =
    typeof visualBarsVerifiedOrOpts === 'boolean'
      ? { visualBarsVerified: visualBarsVerifiedOrOpts, unscannedPageCount: unscannedPageCountLegacy }
      : visualBarsVerifiedOrOpts;

  const visualBarsVerified = opts.visualBarsVerified ?? false;
  const barStraddleClean = opts.barStraddleClean ?? false;
  const unscannedPageCount = opts.unscannedPageCount ?? 0;
  const residualPixelFindings = opts.residualPixelFindings ?? 0;
  const pixelVerificationRun = opts.pixelVerificationRun ?? false;
  const pixelReburnCount = opts.pixelReburnCount ?? 0;
  const unverifiedPixelPages = opts.unverifiedPixelPages ?? [];

  const outPages = await pdfAdapter.extractPages(outputPdfBytes);
  const fullOutText = outPages.map((p) => p.tokens.map((t) => t.str).join(' ')).join('\n');
  const fullOutLower = fullOutText.toLowerCase();
  const fullOutDigits = digitsOnly(fullOutText);

  const struct = await inspectPdfStructure(outputPdfBytes);
  const decodedStreamLower = struct.decodedStreamText.toLowerCase();

  const issues: string[] = [...struct.issues, ...(opts.pixelIssues ?? [])];
  let leakedValueCount = 0;
  let leakedBytesCount = 0;

  const checkedValues = new Set<string>();
  for (const span of approvedSpans) {
    const raw = span.value?.trim();
    if (raw === undefined || raw.length < 3) continue;
    if (span.category === 'STREET_ADDRESS' && BARE_ZIP_OR_SHORT_NUM_RE.test(raw)) continue;

    const rawLower = raw.toLowerCase();
    const key = `${span.category}:${rawLower}`;
    if (checkedValues.has(key)) continue;
    checkedValues.add(key);

    if (containsRedactedValue(fullOutLower, rawLower)) {
      leakedValueCount += 1;
      issues.push(`Redacted ${span.category} value still present in rebuilt text layer.`);
    }
    if (rawLower.length >= 4 && containsRedactedValue(decodedStreamLower, rawLower)) {
      leakedBytesCount += 1;
      issues.push(`Redacted ${span.category} value still present in decoded output PDF content streams.`);
    }

    if (span.category === 'SSN' || span.category === 'ITIN') {
      const digits = digitsOnly(raw);
      if (digits.length === 9 && fullOutDigits.includes(digits)) {
        leakedValueCount += 1;
        issues.push(`Redacted ${span.category} digit sequence still present in rebuilt text layer.`);
      }
    }
  }

  let residualPatternCount = 0;
  for (const page of outPages) {
    for (const r of detectPatternSpans(page, { redactEin })) {
      if (AUDIT_PATTERN_CATS.has(r.category)) {
        residualPatternCount += 1;
        issues.push(`Residual ${r.category} pattern detected in rebuilt text layer on page ${page.pageIndex + 1}.`);
      }
    }
    for (const sr of detectSpatialSpans(page, { redactEin })) {
      if (AUDIT_SPATIAL_CATS.has(sr.category)) {
        residualPatternCount += 1;
        issues.push(`Residual spatial ${sr.category} detected in rebuilt text layer on page ${page.pageIndex + 1}.`);
      }
    }
  }

  const suspicious = detectSuspiciousResidualContent(outPages, redactEin);
  const residualSuspiciousCount = suspicious.count;
  for (const si of suspicious.issues) issues.push(si);

  if (!visualBarsVerified) {
    issues.push('One or more burned redaction bars failed canvas pixel opacity verification.');
  }
  if (!barStraddleClean) {
    issues.push('One or more glyph ink components straddled the edge of a burned redaction bar.');
  }
  if (unscannedPageCount > 0) {
    issues.push(`${unscannedPageCount} page(s) requiring OCR were not scanned; manual review required.`);
  }

  // Match expected protected tokens strictly per page so a token on page 1 can never mask a drop on page 2.
  const outTokenCounts = new Map<string, number>();
  for (const page of outPages) {
    for (const tok of page.tokens) {
      const key = `${page.pageIndex}\0${tok.str.trim()}`;
      outTokenCounts.set(key, (outTokenCounts.get(key) ?? 0) + 1);
    }
  }
  const targetProtectedTokens = opts.expectedPreservedProtectedTokens ?? visibleInputProtectedTokens;
  let protectedTokensPreserved = 0;
  for (const tok of targetProtectedTokens) {
    const key = `${tok.page}\0${tok.str.trim()}`;
    const count = outTokenCounts.get(key) ?? 0;
    if (count > 0) {
      protectedTokensPreserved += 1;
      outTokenCounts.set(key, count - 1);
    }
  }
  const protectedTokensExpected = targetProtectedTokens.length;
  const textLayerDropped = Math.max(0, protectedTokensExpected - protectedTokensPreserved);
  const visuallyOccluded = Math.max(0, opts.visuallyOccludedProtectedCount ?? 0);
  if (visuallyOccluded > 0) {
    protectedTokensPreserved = Math.max(0, protectedTokensPreserved - visuallyOccluded);
    issues.push(
      `${visuallyOccluded} protected tax token(s) were visually occluded by a burned redaction bar.`,
    );
  }
  if (textLayerDropped > 0) {
    issues.push(
      `${textLayerDropped} protected tax token(s) were not preserved in the rebuilt output text layer.`,
    );
  }

  const checksClean =
    leakedValueCount === 0 &&
    leakedBytesCount === 0 &&
    residualPatternCount === 0 &&
    residualPixelFindings === 0 &&
    struct.structuralClean &&
    struct.metadataClean &&
    visualBarsVerified &&
    barStraddleClean &&
    unscannedPageCount === 0;

  const hasUnresolvedReviewCondition =
    !pixelVerificationRun ||
    unverifiedPixelPages.length > 0 ||
    residualSuspiciousCount > 0 ||
    protectedTokensPreserved < protectedTokensExpected;

  const verdict: AuditVerdict = !checksClean
    ? 'fail'
    : hasUnresolvedReviewCondition
      ? 'unverified'
      : 'pass';

  // `passed` is strictly equivalent to `verdict === 'pass'` (never true on unverified runs or unresolved suspicious/preservation drops).
  const passed = verdict === 'pass';

  return {
    passed,
    verdict,
    leakedValueCount,
    leakedBytesCount,
    residualPatternCount,
    residualSuspiciousCount,
    residualPixelFindings,
    ...(unverifiedPixelPages.length > 0 ? { unverifiedPixelPages } : {}),
    pixelVerificationRun,
    pixelReburnCount,
    barStraddleClean,
    metadataClean: struct.metadataClean,
    structuralClean: struct.structuralClean,
    protectedTokensInput: visibleInputProtectedTokens.length,
    protectedTokensPreserved,
    protectedTokensExpected,
    visualBarsVerified,
    issues,
  };
}
