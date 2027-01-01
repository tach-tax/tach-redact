import './ortEnv.ts';
import type { PaddleVariant } from '../core/assets.ts';
import { MissingPaddleAssetError, readPaddleAssets } from './paddleAssets.ts';
import { PaddleOcrEngine } from '../core/paddle.ts';
import { nodeOrtRuntime } from './ortRuntime.ts';
import { existsSync, readFileSync } from 'node:fs';
import { redactPdf } from '../core/pipeline.ts';
import type { AuditedDocument } from '../core/document.ts';
import type { OcrMode, PipelineAdapters, RedactResult } from '../core/types.ts';
import { NodeCanvasAdapter } from './canvasAdapter.ts';
import {
  PublishPartialError,
  isPathInsideOrSameDir,
  isSameRealPathOrInode,
  publishFileAtomic,
  validateOutputDestination,
} from './fsSafety.ts';
import { NodeTesseractOcrAdapter, resolveOcrDataPath } from './ocrAdapter.ts';
import { NodeOnnxNerAdapter, resolveModelPaths } from './onnxAdapter.ts';
import { canSafelyLoadOrtInCurrentThread } from './ortEnv.ts';
import { NodePdfJsAdapter } from './pdfjsAdapter.ts';

export interface NodeRedactOptions {
  readonly ocrEngine?: 'tesseract' | 'paddle';
  readonly variant?: PaddleVariant;
  readonly cacheDir?: string;
  readonly ocrMode?: OcrMode;
  readonly enableNer?: boolean;
  readonly modelDir?: string;
  readonly ocrDataPath?: string;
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
      ocrMode,
      enableNer,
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
  readonly staleOutputPresent?: boolean;
  readonly layoutBuilt?: unknown;
}

export interface RedactPdfFileOptions extends NodeRedactOptions {
  readonly textOutPath?: string;
  readonly previewOutPath?: string;
  readonly layoutJson?: {
    readonly path?: string;
    readonly build: (audited: AuditedDocument) => Promise<unknown>;
  };
  readonly force?: boolean;
}

/**
 * Redacts a single PDF file and publishes outputs atomically according to the sealed 3-way contract:
 *  - `verified`: builds optional layout BEFORE any write, then publishes `--text-out` (`auditedText`),
 *    then `--layout-json`, then PDF **LAST** as the commit marker.
 *  - `review` (`privacyUncertain: true`): withholds ALL output files (`written: false`, `writtenFiles: []`).
 *  - `review` (`privacyUncertain: false`): publishes local non-verified preview PDF only (never audited text).
 *  - `blocked`: withholds ALL output files (`written: false`, `writtenFiles: []`).
 * If a publish step fails after earlier companion files succeeded, throws `PublishPartialError`
 * carrying the exact committed `writtenFiles` receipt.
 */
export async function redactPdfFile(
  inputPath: string,
  outputPath: string,
  options: RedactPdfFileOptions = {},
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
  const conflicts = (a: string, b: string): boolean => isSameRealPathOrInode(a, b) || isPathInsideOrSameDir(a, b) || isPathInsideOrSameDir(b, a);
  if (options.previewOutPath !== undefined) {
    validateOutputDestination(options.previewOutPath, inputPath, force, 'preview PDF');
    if (conflicts(inputPath, options.previewOutPath)) {
      throw new Error('Refusing to write colliding paths: preview PDF path must be distinct from and outside input path.');
    }
    if (conflicts(outputPath, options.previewOutPath)) {
      throw new Error('Refusing to write colliding paths: preview PDF path must be distinct from and outside output PDF path.');
    }
    if (options.textOutPath !== undefined && conflicts(options.textOutPath, options.previewOutPath)) {
      throw new Error('Refusing to write colliding paths: preview PDF path must be distinct from and outside text output path.');
    }
  }
  const layoutPath = options.layoutJson?.path;
  if (layoutPath !== undefined) {
    validateOutputDestination(layoutPath, inputPath, force, 'JSON output');
    if (conflicts(outputPath, layoutPath)) {
      throw new Error('Refusing to write colliding paths: JSON output path must be distinct from and outside output PDF path.');
    }
    if (options.textOutPath !== undefined && conflicts(options.textOutPath, layoutPath)) {
      throw new Error('Refusing to write colliding paths: JSON output path must be distinct from and outside text output path.');
    }
    if (options.previewOutPath !== undefined && conflicts(options.previewOutPath, layoutPath)) {
      throw new Error('Refusing to write colliding paths: preview PDF path must be distinct from and outside JSON output path.');
    }
  }

  const raw = readFileSync(inputPath);
  const inputBytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);

  let result: RedactResult;
  if (sharedAdapters !== undefined) {
    result = await redactPdf(inputBytes, sharedAdapters, {
      ocrMode: options.ocrMode ?? 'auto',
      enableNer: options.enableNer ?? true,
      verifyOutputPixels: options.verifyOutputPixels ?? true,
    });
  } else {
    result = await redactPdfBufferNode(inputBytes, options);
  }

  // Sealed release gate: NEVER publish shareable PDF, text, or layout on `blocked` or `privacyUncertain: true` review!
  if (result.verdict === 'blocked' || (result.verdict === 'review' && result.privacyUncertain)) {
    const staleOutputPresent = existsSync(outputPath);
    return { result, written: false, writtenFiles: [], ...(staleOutputPresent ? { staleOutputPresent: true } : {}) };
  }

  const writtenFiles: string[] = [];
  const commit = (path: string, data: Uint8Array | string, opts: { readonly encoding?: BufferEncoding; readonly label: string }): void => {
    try {
      publishFileAtomic(path, data, { ...opts, force });
      writtenFiles.push(path);
    } catch (err) {
      if (writtenFiles.length > 0) throw new PublishPartialError(err, writtenFiles);
      throw err;
    }
  };

  if (result.verdict === 'verified') {
    // Build requested layout BEFORE publishing anything so provider failure/timeout commits ZERO files!
    let layoutBuilt: unknown;
    let layoutPayload: string | undefined;
    if (options.layoutJson !== undefined) {
      layoutBuilt = await options.layoutJson.build(result.audited);
      if (layoutPath !== undefined) {
        layoutPayload = JSON.stringify(layoutBuilt, null, 2) + '\n';
      }
    }
    // Publish companions first, then publish PDF LAST as the commit marker.
    if (options.textOutPath !== undefined) {
      commit(options.textOutPath, result.auditedText, { encoding: 'utf8', label: 'text output' });
    }
    if (layoutPath !== undefined && layoutPayload !== undefined) {
      commit(layoutPath, layoutPayload, { encoding: 'utf8', label: 'JSON output' });
    }
    commit(outputPath, result.pdf, { label: 'output PDF' });
    return {
      result,
      written: true,
      writtenFiles,
      ...(layoutBuilt !== undefined ? { layoutBuilt } : {}),
    };
  }

  // Fidelity-only review (`privacyUncertain: false`): NEVER write to requested `--out`!
  // Write local non-verified preview ONLY when a separate `--preview-out` path is explicitly provided.
  if (options.previewOutPath !== undefined) {
    commit(options.previewOutPath, result.previewPdf, { label: 'preview PDF' });
  }
  const staleOutputPresent = existsSync(outputPath);
  return { result, written: false, writtenFiles, ...(staleOutputPresent ? { staleOutputPresent: true } : {}) };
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

