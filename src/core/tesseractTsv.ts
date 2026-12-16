import { mergeOcrPasses } from './ocrText.ts';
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

/** Pinned SHA-256 digests of tesseract.js-core@7.0.0 SIMD LSTM WASM binary. */
export const EXPECTED_TESSERACT_WASM_SHA256 =
  '34e8d50cac216427d86bf397d610fdd9f49492539bbcdfbfccc4eda20c810bea';

/** Pinned SHA-256 digests of onnxruntime-web@1.31.1 WASM binaries. */
export const EXPECTED_ORT_WASM_SHA256S: ReadonlySet<string> = new Set([
  '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d', // ort-wasm-simd-threaded.wasm
  '5ab8361783822d02a57d1e97cf2514bceb451a628f2b29ae0d7b6e618201ff8f', // ort-wasm-simd-threaded.jsep.wasm
  'b89a3efceeb6df2ba29a66fef59f48fd7b7c22a62af54c3cfe05e63863a07fd5', // ort-wasm-simd-threaded.jspi.wasm
  'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec', // ort-wasm-simd-threaded.asyncify.wasm
]);

/** Pinned SHA-256 digests of pdfjs-dist@5.6.205 / 6.x decoder WASM binaries. */
export const EXPECTED_PDFJS_WASM_SHA256S: Readonly<Record<string, string>> = {
  'jbig2.wasm': 'e6bee67724a7b5436fe8162638e3708cfc8d52b6342db69a49715e30ff27cfdc',
  'openjpeg.wasm': '004a0e62db930ba9ff2a22212f4554d0bb57a0635a8287caf70f98117cee14ba',
  'qcms_bg.wasm': '663d86126d5f5fcb1c61490f94353e2a8375660b8c5498ab3ebab5a34b08800e',
  'quickjs-eval.wasm': '7bcacc9f22cacf7e9b23866d2a6d1639693d40c7f144e41b7c69ed37ba9cbe8f',
};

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
  /** Fraction of multi-character words (>= 3 chars) whose bounding box is landscape (wider than tall). */
  readonly horizontalRatio: number;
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
  let landscapeWords = 0;
  let portraitWords = 0;

  for (const w of words) {
    const clean = w.text.toLowerCase().replace(/^[^a-z0-9$-]+|[^a-z0-9$-]+$/g, '');
    if (clean.length === 0) continue;
    const bw = w.x1 - w.x0;
    const bh = w.y1 - w.y0;
    if (w.confidence >= 45 && /[a-z0-9]/i.test(clean)) {
      goodWordCount += 1;
      confSum += w.confidence;
      confCount += 1;
    }
    // Multi-character words (>= 3 chars) on an upright page are landscape (bw > bh);
    // Tesseract PSM 3's vertical-line detector on 90/270-deg rotated scans produces portrait boxes (bh > bw)!
    if (clean.length >= 3 && w.confidence >= 35 && bw > 0 && bh > 0) {
      if (bw >= bh * 1.1) {
        landscapeWords += 1;
      } else if (bh >= bw * 1.15) {
        portraitWords += 1;
      }
    }
    if (TAX_OCR_KEYWORDS.has(clean) || /^\$[\d,]+\.\d{2}$/.test(clean) || /^\d{3}-\d{2}-\d{4}$/.test(clean)) {
      keywordHits += 1;
    }
  }

  const orientedTotal = landscapeWords + portraitWords;
  const horizontalRatio = orientedTotal >= 3 ? landscapeWords / orientedTotal : 1;
  const meanConfidence = confCount > 0 ? confSum / confCount : 0;
  let score = goodWordCount * 2 + keywordHits * 18 + (meanConfidence >= 60 ? meanConfidence * 0.4 : 0);
  // Heavily penalize sideways (90/270-deg) orientations so upright horizontal text always wins.
  if (portraitWords >= 3 && horizontalRatio < 0.75) {
    score *= Math.max(0.15, horizontalRatio * 0.4);
  }
  return {
    words,
    rotationDeg,
    uprightWidth,
    uprightHeight,
    score,
    goodWordCount,
    keywordHits,
    meanConfidence,
    horizontalRatio,
  };
}

/**
 * Merges a supplemental PSM 11 (sparse text) OCR pass into a primary PSM 3 (auto layout) pass
 * via the hardened sanitizer & area-coverage merger in `ocrText.ts`.
 */
export function mergeSparseOcrWords(
  primaryWords: readonly OcrWordBox[],
  sparseWords: readonly OcrWordBox[],
): OcrWordBox[] {
  return mergeOcrPasses(primaryWords, sparseWords);
}

export interface TesseractCoreInstance {
  readonly FS: {
    writeFile(path: string, data: Uint8Array): void;
    unlink(path: string): void;
  };
  readonly TessBaseAPI: new () => {
    Init(datapath: string, lang: string, oem: number): number;
    SetPageSegMode?(psm: number): void;
    SetVariable?(name: string, value: string): boolean | number | void;
    SetImageFile(): number | undefined;
    GetTSVText(pageNumber: number): string;
    End(): void;
  };
  destroy(obj: unknown): void;
}
