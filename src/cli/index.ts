import './ortEnv.ts';
import type { PaddleVariant } from '../core/assets.ts';
import { MissingPaddleAssetError, readPaddleAssets } from './paddleAssets.ts';
import { PaddleOcrEngine } from '../core/paddle.ts';
import { nodeOrtRuntime } from './ortRuntime.ts';
import { readFileSync } from 'node:fs';
import { redactPdf } from '../core/pipeline.ts';
import type { OcrMode, PipelineAdapters, RedactResult } from '../core/types.ts';
import { NodeCanvasAdapter } from './canvasAdapter.ts';
import { isSameRealPathOrInode, publishFileAtomic, validateOutputDestination } from './fsSafety.ts';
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
  const needsOcrAdapter = options.ocrMode !== 'never' || options.verifyOutputPixels !== false;
  const usePaddle = options.ocrEngine === 'paddle';
  let paddle: ReturnType<typeof readPaddleAssets> | undefined;
  let ocrUnavailableError: MissingPaddleAssetError | undefined;
  if (needsOcrAdapter && usePaddle) {
    try {
      paddle = readPaddleAssets(options.variant, options.cacheDir);
    } catch (err) {
      if (!(err instanceof MissingPaddleAssetError) || options.ocrMode === 'always') throw err;
      ocrUnavailableError = err;
    }
  }
  const pdf = new NodePdfJsAdapter();
  const canvas = await NodeCanvasAdapter.create();
  const ocrDataResolved = needsOcrAdapter && !usePaddle ? resolveOcrDataPath(options.ocrDataPath) : null;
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
    });
  } finally {
    await managed.dispose();
  }
}

export interface RedactPdfFileOutcome {
  readonly result: RedactResult;
  readonly written: boolean;
  readonly writtenFiles: readonly string[];
}

/**
 * Redacts a single PDF file and publishes outputs atomically according to the sealed 3-way contract:
 *  - `verified`: publishes optional `--text-out` (`auditedText`) first, then PDF LAST as commit marker.
 *  - `review` (`privacyUncertain: true`): withholds ALL output files (`written: false`, `writtenFiles: []`).
 *  - `review` (`privacyUncertain: false`): publishes local non-verified preview PDF only (never audited text).
 *  - `blocked`: withholds ALL output files (`written: false`, `writtenFiles: []`).
 */
export async function redactPdfFile(
  inputPath: string,
  outputPath: string,
  options: NodeRedactOptions & { readonly textOutPath?: string; readonly force?: boolean } = {},
  sharedAdapters?: PipelineAdapters,
): Promise<RedactPdfFileOutcome> {
  const force = options.force === true;
  validateOutputDestination(outputPath, inputPath, force, 'output PDF');
  if (options.textOutPath !== undefined) {
    validateOutputDestination(options.textOutPath, inputPath, force, 'text output');
    if (isSameRealPathOrInode(outputPath, options.textOutPath)) {
      throw new Error('Refusing to write colliding paths: text output path must differ from output PDF path.');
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
    });
  } else {
    result = await redactPdfBufferNode(inputBytes, options);
  }

  // Sealed release gate: NEVER publish shareable PDF or text on `blocked` or `privacyUncertain: true` review!
  if (result.verdict === 'blocked' || (result.verdict === 'review' && result.privacyUncertain)) {
    return { result, written: false, writtenFiles: [] };
  }

  const writtenFiles: string[] = [];
  if (result.verdict === 'verified') {
    // Publish companion text first, then publish PDF LAST as the commit marker.
    if (options.textOutPath !== undefined) {
      publishFileAtomic(options.textOutPath, result.auditedText, { encoding: 'utf8', force, label: 'text output' });
      writtenFiles.push(options.textOutPath);
    }
    publishFileAtomic(outputPath, result.pdf, { force, label: 'output PDF' });
    writtenFiles.push(outputPath);
    return { result, written: true, writtenFiles };
  }

  // Fidelity-only review (`privacyUncertain: false`): local non-verified preview PDF ONLY (no audited text!).
  publishFileAtomic(outputPath, result.previewPdf, { force, label: 'output PDF' });
  writtenFiles.push(outputPath);
  return { result, written: true, writtenFiles };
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
