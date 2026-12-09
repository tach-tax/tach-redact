import type { OcrWordBox, RotationDegrees } from './types.ts';

/**
 * Expected SHA-256 digest of upstream Apache-2.0 tesseract-ocr/tessdata_fast v4.1.0 eng.traineddata (4,113,088 bytes).
 * Source: https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/eng.traineddata
 */
export const EXPECTED_ENG_TRAINEDDATA_SHA256 =
  '7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2';

/**
 * Expected SHA-256 digests of Mozilla/smart-pii-redactor-v1-onnx q4 assets.
 * Source: https://huggingface.co/Mozilla/smart-pii-redactor-v1-onnx
 */
export const EXPECTED_NER_MODEL_Q4_SHA256 =
  'd4d7a4f984bd57032bc9a8d4c642879d5b460b995a317082f22d6e5d964c0357';
export const EXPECTED_NER_TOKENIZER_SHA256 =
  '34db0a1703b637fb1be0fd0a16496d73a0ef728fb37f35bbcfa4936a8f331fe1';

const TAX_OCR_KEYWORDS = new Set<string>([
  'form', 'w-2', 'w2', '1099', '1099-b', '1099-div', '1099-int', '1099-nec', '1099-sa', '5498-sa',
  '1040', 'ssn', 'tin', 'ein', 'wages', 'tax', 'box', 'recipient', 'employee', 'employer',
  'taxpayer', 'account', 'address', 'federal', 'state', 'income', 'dividends', 'interest',
  'proceeds', 'total', 'statement', 'payer', 'social', 'security', 'withheld', 'distribution',
]);

export interface ScoredOcrAttempt {
  readonly words: readonly OcrWordBox[];
  readonly rotationDeg: RotationDegrees;
  readonly uprightWidth: number;
  readonly uprightHeight: number;
  readonly score: number;
  readonly goodWordCount: number;
  readonly keywordHits: number;
  readonly meanConfidence: number;
}

/** Parses Tesseract GetTSVText(0) output into word-level bounding boxes. */
export function parseTesseractTsvWords(tsv: string): OcrWordBox[] {
  const words: OcrWordBox[] = [];
  const lines = tsv.split(/\r?\n/);
  for (const line of lines) {
    if (!line.startsWith('5\t')) continue;
    const cols = line.split('\t');
    if (cols.length < 12) continue;
    const x = Number.parseFloat(cols[6] ?? '');
    const y = Number.parseFloat(cols[7] ?? '');
    const w = Number.parseFloat(cols[8] ?? '');
    const h = Number.parseFloat(cols[9] ?? '');
    const conf = Number.parseFloat(cols[10] ?? '');
    const text = cols.slice(11).join('\t').trim();
    if (text.length === 0 || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) {
      continue;
    }
    words.push({
      text,
      x0: x,
      y0: y,
      x1: x + w,
      y1: y + h,
      confidence: Number.isFinite(conf) ? conf : 0,
    });
  }
  return words;
}

export function scoreOcrWords(
  words: readonly OcrWordBox[],
  rotationDeg: RotationDegrees,
  uprightWidth: number,
  uprightHeight: number,
): ScoredOcrAttempt {
  let goodWordCount = 0;
  let keywordHits = 0;
  let confSum = 0;
  let confCount = 0;

  for (const w of words) {
    const clean = w.text.toLowerCase().replace(/^[^a-z0-9$-]+|[^a-z0-9$-]+$/g, '');
    if (clean.length === 0) continue;
    if (w.confidence >= 45 && /[a-z0-9]/i.test(clean)) {
      goodWordCount += 1;
      confSum += w.confidence;
      confCount += 1;
    }
    if (TAX_OCR_KEYWORDS.has(clean) || /^\$[\d,]+\.\d{2}$/.test(clean) || /^\d{3}-\d{2}-\d{4}$/.test(clean)) {
      keywordHits += 1;
    }
  }

  const meanConfidence = confCount > 0 ? confSum / confCount : 0;
  const score = goodWordCount * 2 + keywordHits * 18 + (meanConfidence >= 60 ? meanConfidence * 0.4 : 0);
  return { words, rotationDeg, uprightWidth, uprightHeight, score, goodWordCount, keywordHits, meanConfidence };
}

function ocrBoxIntersects(a: OcrWordBox, b: OcrWordBox, pad: number): boolean {
  return a.x0 < b.x1 + pad && a.x1 + pad > b.x0 && a.y0 < b.y1 + pad && a.y1 + pad > b.y0;
}

/**
 * Merges a supplemental PSM 11 (sparse text) OCR pass into a primary PSM 3 (auto layout) pass:
 *  - Preserves high-confidence primary words (dense tables, decimal dollar figures)
 *  - Replaces low-confidence merged cell blobs (or tiny punctuation speckles) when PSM 11
 *    produces a substantially higher-confidence word in the same region
 *  - Appends reliable PSM 11 words that do not overlap any kept primary word
 */
export function mergeSparseOcrWords(
  primaryWords: readonly OcrWordBox[],
  sparseWords: readonly OcrWordBox[],
): OcrWordBox[] {
  const keptPrimary = primaryWords.filter((p) => {
    const isPunctSpeckle = /^[^A-Za-z0-9$]+$/.test(p.text);
    if (isPunctSpeckle && p.confidence < 80) {
      const replacedByAlpha = sparseWords.some(
        (s) => s.confidence >= 65 && /[A-Za-z0-9]/.test(s.text) && ocrBoxIntersects(p, s, 4),
      );
      if (replacedByAlpha) return false;
    }
    if (p.confidence >= 55) return true;
    const replacedByBetter = sparseWords.some(
      (s) => s.confidence > p.confidence + 15 && ocrBoxIntersects(p, s, 4),
    );
    return !replacedByBetter;
  });

  const addedSparse = sparseWords.filter((s) => {
    if (s.confidence < 55) return false;
    return !keptPrimary.some((p) => ocrBoxIntersects(p, s, 2));
  });

  return [...keptPrimary, ...addedSparse];
}

export interface TesseractCoreInstance {
  readonly FS: {
    writeFile(path: string, data: Uint8Array): void;
    unlink(path: string): void;
  };
  readonly TessBaseAPI: new () => {
    Init(datapath: string, lang: string, oem: number): number;
    SetPageSegMode?(psm: number): void;
    SetImageFile(): number | undefined;
    GetTSVText(pageNumber: number): string;
    End(): void;
  };
  destroy(obj: unknown): void;
}
