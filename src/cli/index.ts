import './ortEnv.ts';
import type { PaddleVariant } from '../core/assets.ts';
import { MissingPaddleAssetError, readPaddleAssets } from './paddleAssets.ts';
import { PaddleOcrEngine } from '../core/paddle.ts';
import { nodeOrtRuntime } from './ortRuntime.ts';
import { existsSync, readFileSync } from 'node:fs';
import { redactPdf } from '../core/pipeline.ts';
import type { OcrMode, PipelineAdapters, RedactResult } from '../core/types.ts';
import { NodeCanvasAdapter } from './canvasAdapter.ts';
import { isSameRealPathOrInode, writeFileAtomic } from './fsSafety.ts';
import { NodeTesseractOcrAdapter, resolveOcrDataPath } from './ocrAdapter.ts';
import { NodeOnnxNerAdapter, resolveModelPaths } from './onnxAdapter.ts';
import { canSafelyLoadOrtInCurrentThread } from './ortEnv.ts';
import { NodePdfJsAdapter } from './pdfjsAdapter.ts';

export interface NodeRedactOptions {
  readonly ocrEngine?: 'tesseract' | 'paddle';
  readonly variant?: PaddleVariant;
  readonly cacheDir?: string;
  readonly redactEin?: boolean;
  readonly ocrMode?: OcrMode;
  readonly enableNer?: boolean;
  readonly modelDir?: string;
  readonly ocrDataPath?: string;
  readonly checkInk?: boolean;
  readonly verifyOutputPixels?: boolean;
  readonly allowUnverified?: boolean;
}

export interface ManagedNodeAdapters {
  readonly adapters: PipelineAdapters;
  readonly modelLoaded: boolean;
  readonly ocrDataAvailable: boolean;
  readonly nerWarning?: string;
  dispose(): Promise<void>;
}

export async function createNodeAdapters(options: NodeRedactOptions & {
  readonly enableNer: boolean;
  readonly ocrMode: OcrMode;
}): Promise<ManagedNodeAdapters> {
  // Separate input OCR policy (`ocrMode`) from post-burn output pixel verification (`verifyOutputPixels`)
  // so Node and Browser behave identically when `ocrMode: 'never'` and OCR assets are available.
  const needsOcrAdapter = options.ocrMode !== 'never' || options.verifyOutputPixels !== false;
  const usePaddle = options.ocrEngine === 'paddle';
  let paddle: ReturnType<typeof readPaddleAssets> | undefined;
  let ocrUnavailableError: MissingPaddleAssetError | undefined;
  if (needsOcrAdapter && usePaddle) {
    try {
      paddle = readPaddleAssets(options.variant, options.cacheDir);
    } catch (err) {
      // Only absent files can wait for the ink scan. Integrity failures are always fatal.
      if (!(err instanceof MissingPaddleAssetError) || options.ocrMode === 'always') throw err;
      ocrUnavailableError = err;
    }
  }
  const pdf = new NodePdfJsAdapter();
  const canvas = await NodeCanvasAdapter.create();
  const ocrDataResolved = needsOcrAdapter && !usePaddle ? resolveOcrDataPath(options.ocrDataPath) : null;
  // Parity with browser worker: never construct a throwing OCR adapter when eng.traineddata is absent;
  // let pipeline.ts emit a structured `blocked` result (`OCR_UNAVAILABLE`) for `ocrMode: 'always'`.
  const ocr =
    needsOcrAdapter && ocrDataResolved !== null
      ? new NodeTesseractOcrAdapter(options.ocrDataPath)
      : undefined;
  let ner: NodeOnnxNerAdapter | undefined;
  let nerWarning: string | undefined;

  if (options.enableNer) {
    if (!canSafelyLoadOrtInCurrentThread()) {
      nerWarning =
        'ONNX NER disabled inside worker_thread because ORT_DISABLE_TELEMETRY=1 was not inherited from the parent process.';
    } else {
      const resolved = resolveModelPaths(options.modelDir);
      if (resolved !== null) {
        ner = await NodeOnnxNerAdapter.load(resolved.modelPath, resolved.tokenizerPath);
      } else {
        nerWarning =
          'Local ONNX NER model not found (set TACH_REDACT_MODEL_DIR or --model-dir, or pass --no-ner to run deterministic + 2D layout rules only).';
      }
    }
  }

  let ocrEngine: PipelineAdapters['ocrEngine'];
  try {
    if (needsOcrAdapter && paddle) {
      ocrEngine = await PaddleOcrEngine.create(await nodeOrtRuntime(), paddle.variant, paddle.det, paddle.rec, paddle.yaml);
    }
  } catch (err) {
    await ner?.dispose();
    throw err;
  }

  const adapters: PipelineAdapters = {
    ...(ocrEngine ? { ocrEngine } : {}),
    ...(ocrUnavailableError ? { ocrUnavailableError } : {}),
    pdf,
    canvas,
    ...(ocr !== undefined ? { ocr } : {}),
    ...(ner !== undefined ? { ner } : {}),
  };

  return {
    adapters,
    modelLoaded: ner !== undefined,
    ocrDataAvailable: ocrDataResolved !== null || ocrEngine !== undefined,
    ...(nerWarning !== undefined ? { nerWarning } : {}),
    async dispose(): Promise<void> {
      await Promise.all([ocr?.dispose(), ocrEngine?.dispose(), ner?.dispose()]);
    },
  };
}

export async function redactPdfBufferNode(
  pdfBytes: Uint8Array,
  options: NodeRedactOptions = {},
): Promise<RedactResult> {
  const enableNer = options.enableNer ?? true;
  const ocrMode = options.ocrMode ?? 'auto';
  const verifyOutputPixels = options.verifyOutputPixels ?? true;
  const managed = await createNodeAdapters({ ...options, enableNer, ocrMode, verifyOutputPixels });
  try {
    return await redactPdf(pdfBytes, managed.adapters, {
      redactEin: options.redactEin ?? false,
      ocrMode,
      enableNer,
      checkInk: options.checkInk ?? true,
      verifyOutputPixels,
      allowUnverified: options.allowUnverified ?? false,
    });
  } finally {
    await managed.dispose();
  }
}

export async function redactPdfFile(
  inputPath: string,
  outputPath: string,
  options: NodeRedactOptions & { readonly textOutPath?: string; readonly force?: boolean } = {},
  sharedAdapters?: PipelineAdapters,
): Promise<{ readonly result: RedactResult; readonly written: boolean }> {
  if (isSameRealPathOrInode(inputPath, outputPath)) {
    throw new Error('Refusing to overwrite input PDF: output path must differ from input path.');
  }
  if (
    options.textOutPath !== undefined &&
    (isSameRealPathOrInode(inputPath, options.textOutPath) || isSameRealPathOrInode(outputPath, options.textOutPath))
  ) {
    throw new Error('Refusing to write colliding paths: text output path must differ from input and output PDF paths.');
  }
  if (options.force !== true) {
    if (existsSync(outputPath)) {
      throw new Error('Refusing to overwrite existing output PDF without --force.');
    }
    if (options.textOutPath !== undefined && existsSync(options.textOutPath)) {
      throw new Error('Refusing to overwrite existing text output without --force.');
    }
  }

  const raw = readFileSync(inputPath);
  const inputBytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);

  let result: RedactResult;
  if (sharedAdapters !== undefined) {
    result = await redactPdf(inputBytes, sharedAdapters, {
      redactEin: options.redactEin ?? false,
      ocrMode: options.ocrMode ?? 'auto',
      enableNer: options.enableNer ?? true,
      checkInk: options.checkInk ?? true,
      verifyOutputPixels: options.verifyOutputPixels ?? true,
      allowUnverified: options.allowUnverified ?? false,
    });
  } else {
    result = await redactPdfBufferNode(inputBytes, options);
  }

  const blocked = result.report.assurance.level === 'blocked';
  if (blocked && options.allowUnverified !== true) {
    return { result, written: false };
  }

  writeFileAtomic(outputPath, result.pdfBytes);
  if (options.textOutPath !== undefined) {
    writeFileAtomic(options.textOutPath, result.redactedText, 'utf8');
  }
  return { result, written: true };
}

export { NodeCanvasAdapter, NodeCanvasSurface } from './canvasAdapter.ts';
export { CliUsageError, parseCliArgs, runCli, type CliIo, type ParsedCliArgs } from './cli.ts';
export { NodeTesseractOcrAdapter, resolveOcrDataPath } from './ocrAdapter.ts';
export { NodeOnnxNerAdapter, resolveModelPaths } from './onnxAdapter.ts';
export { NodePdfJsAdapter } from './pdfjsAdapter.ts';
export { StdioLayoutProvider, type StdioLayoutOptions } from './layoutProvider.ts';
export {
  buildAuditedLayout,
  type AuditedLayout, type AuditedLayoutPage, type AuditedLine, type AuditedPageView, type AuditedTable,
  type Cell, type LayoutOptions, type LayoutProvider, type TableProposal,
} from '../core/layout.ts';
export {
  formatAuditedFiguresText, prepareAuditedDocument,
  type FigureLine, type PreparedDocument, type PreparedField, type PreparedFormType,
} from '../core/prepare.ts';
