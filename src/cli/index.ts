import './ortEnv.ts';
import { readFileSync } from 'node:fs';
import { redactPdf } from '../core/pipeline.ts';
import type { OcrMode, PipelineAdapters, RedactResult } from '../core/types.ts';
import { NodeCanvasAdapter } from './canvasAdapter.ts';
import { isSameRealPathOrInode, writeFileAtomic } from './fsSafety.ts';
import { NodeTesseractOcrAdapter, resolveOcrDataPath } from './ocrAdapter.ts';
import { NodeOnnxNerAdapter, resolveModelPaths } from './onnxAdapter.ts';
import { NodePdfJsAdapter } from './pdfjsAdapter.ts';

export interface NodeRedactOptions {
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

export async function createNodeAdapters(options: {
  readonly enableNer: boolean;
  readonly modelDir?: string;
  readonly ocrDataPath?: string;
  readonly ocrMode: OcrMode;
  readonly verifyOutputPixels?: boolean;
}): Promise<ManagedNodeAdapters> {
  const pdf = new NodePdfJsAdapter();
  const canvas = await NodeCanvasAdapter.create();
  // Separate input OCR policy (`ocrMode`) from post-burn output pixel verification (`verifyOutputPixels`)
  // so Node and Browser behave identically when `ocrMode: 'never'` and OCR assets are available.
  const needsOcrAdapter = options.ocrMode !== 'never' || options.verifyOutputPixels !== false;
  const ocrDataResolved = needsOcrAdapter ? resolveOcrDataPath(options.ocrDataPath) : null;
  const ocr =
    needsOcrAdapter && (ocrDataResolved !== null || options.ocrMode === 'always')
      ? new NodeTesseractOcrAdapter(options.ocrDataPath)
      : undefined;
  let ner: NodeOnnxNerAdapter | undefined;
  let nerWarning: string | undefined;

  if (options.enableNer) {
    const resolved = resolveModelPaths(options.modelDir);
    if (resolved !== null) {
      ner = await NodeOnnxNerAdapter.load(resolved.modelPath, resolved.tokenizerPath);
    } else {
      nerWarning =
        'Local ONNX NER model not found (set TACH_REDACT_MODEL_DIR or --model-dir, or pass --no-ner to run deterministic + 2D layout rules only).';
    }
  }

  const adapters: PipelineAdapters = {
    pdf,
    canvas,
    ...(ocr !== undefined ? { ocr } : {}),
    ...(ner !== undefined ? { ner } : {}),
  };

  return {
    adapters,
    modelLoaded: ner !== undefined,
    ocrDataAvailable: ocrDataResolved !== null,
    ...(nerWarning !== undefined ? { nerWarning } : {}),
    async dispose(): Promise<void> {
      if (ocr !== undefined) await ocr.dispose();
      if (ner !== undefined) await ner.dispose();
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
  const managed = await createNodeAdapters({
    enableNer,
    ocrMode,
    verifyOutputPixels,
    ...(options.modelDir !== undefined ? { modelDir: options.modelDir } : {}),
    ...(options.ocrDataPath !== undefined ? { ocrDataPath: options.ocrDataPath } : {}),
  });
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
  options: NodeRedactOptions & { readonly textOutPath?: string } = {},
  sharedAdapters?: PipelineAdapters,
): Promise<{ readonly result: RedactResult; readonly written: boolean }> {
  if (isSameRealPathOrInode(inputPath, outputPath)) {
    throw new Error('Refusing to overwrite input PDF: --out path must differ from input path.');
  }
  if (options.textOutPath !== undefined && isSameRealPathOrInode(inputPath, options.textOutPath)) {
    throw new Error('Refusing to overwrite input PDF: --text-out path must differ from input path.');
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
