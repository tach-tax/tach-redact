// Dedicated connect-src 'none' browser Web Worker entrypoint for @tach-tax/redact.
// Processes PDF bytes strictly in memory with zero outbound network requests.

// Bundle PDF.js worker module inside this dedicated worker so pdfjs runs in-thread with zero fetches.
import * as pdfjsWorkerModule from 'pdfjs-dist/build/pdf.worker.min.mjs';
import { redactPdf } from '../core/pipeline.ts';
import { formatAuditedFiguresText, prepareAuditedDocument } from '../core/prepare.ts';
import {
  EXPECTED_ENG_TRAINEDDATA_SHA256,
  PADDLE_MODELS,
  EXPECTED_PDFJS_WASM_SHA256S,
  EXPECTED_TESSERACT_WASM_SHA256,
} from '../core/assets.ts';
import { PaddleOcrEngine } from '../core/paddle.ts';
import { browserOrtRuntime, verifyAssetDigest } from './ortRuntime.ts';
import type {
  DisposeJobRequest,
  InitWorkerRequest,
  RedactPdfRequest,
  RenderPageRequest,
  WorkerRequest,
  WorkerResponse,
  WorkerStage,
} from '../core/workerProtocol.ts';
import { BrowserCanvasAdapter } from './browserCanvasAdapter.ts';
import { BrowserTesseractOcrAdapter } from './browserOcrAdapter.ts';
import { BrowserOnnxNerAdapter } from './browserOnnxAdapter.ts';
import { BrowserPdfJsAdapter } from './browserPdfjsAdapter.ts';
import { createSyntheticW2SamplePdf } from './syntheticSample.ts';

// Register pre-bundled pdfjs worker handlers on globalThis before calling pdfjs.getDocument().
Reflect.set(globalThis, 'pdfjsWorker', pdfjsWorkerModule);

const PREVIEW_DPI = 110;
const PREVIEW_MAX_DIM_PX = 1280;

const pdfAdapter = new BrowserPdfJsAdapter();
const canvasAdapter = new BrowserCanvasAdapter();
let nerAdapter: BrowserOnnxNerAdapter | null = null;
let paddle: PaddleOcrEngine | null = null;
let ocrAdapter: BrowserTesseractOcrAdapter | null = null;

interface StoredJobPdfs {
  readonly sourceBytes: Uint8Array;
  readonly resultBytes: Uint8Array;
  readonly pageCount: number;
}
const storedJobs = new Map<string, StoredJobPdfs>();

function postWorkerMessage(msg: WorkerResponse, transferables?: Transferable[]): void {
  const fn: unknown = Reflect.get(globalThis, 'postMessage');
  if (typeof fn !== 'function') return;
  if (transferables !== undefined && transferables.length > 0) {
    Reflect.apply(fn, globalThis, [msg, transferables]);
  } else {
    Reflect.apply(fn, globalThis, [msg]);
  }
}

function postProgress(jobId: string, stage: WorkerStage, detail: string): void {
  postWorkerMessage({ type: 'progress', jobId, stage, detail });
}

function toOwnedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

async function renderSinglePreview(pdfBytes: Uint8Array, pageIndex: number): Promise<ArrayBuffer> {
  const rendered = await pdfAdapter.renderPageToSurface(
    pdfBytes,
    pageIndex,
    PREVIEW_DPI,
    PREVIEW_MAX_DIM_PX,
    canvasAdapter,
    false,
  );
  try {
    return toOwnedArrayBuffer(await rendered.surface.toPngBytes());
  } finally {
    rendered.surface.dispose?.();
  }
}

async function handleInit(req: InitWorkerRequest): Promise<void> {
  if (paddle !== null) {
    await paddle.dispose();
    paddle = null;
  }
  if (nerAdapter !== null) {
    await nerAdapter.dispose();
    nerAdapter = null;
  }
  if (ocrAdapter !== null) {
    await ocrAdapter.dispose();
    ocrAdapter = null;
  }

  let pdfjsWasmWarning: string | undefined;
  if (req.pdfjsWasmAssets !== undefined) {
    const map = new Map<string, Uint8Array>();
    const rejected: string[] = [];
    for (const [name, buf] of Object.entries(req.pdfjsWasmAssets)) {
      const expected = EXPECTED_PDFJS_WASM_SHA256S[name];
      if (expected === undefined) {
        rejected.push(`unrecognized pdf.js WASM asset "${name}"`);
        continue;
      }
      const bytes = new Uint8Array(buf);
      try {
        await verifyAssetDigest(bytes, expected, `pdf.js WASM (${name})`);
        map.set(name, bytes);
      } catch (err) {
        rejected.push(err instanceof Error ? err.message : String(err));
      }
    }
    pdfAdapter.setPreloadedWasmAssets(map.size > 0 ? map : undefined);
    if (rejected.length > 0) {
      pdfjsWasmWarning = `Rejected unverified pdf.js WASM assets: ${rejected.join('; ')}`;
    }
  } else {
    pdfAdapter.setPreloadedWasmAssets(undefined);
  }

  let nerWarning: string | undefined;
  if (req.nerModelBytes !== undefined && req.nerTokenizerJson !== undefined) {
    try {
      if (req.ortWasmBytes === undefined || req.ortWasmBytes.byteLength === 0) {
        throw new Error('Preloaded ortWasmBytes is required for zero-network browser NER initialization.');
      }
      const modelBytes = new Uint8Array(req.nerModelBytes);
      const wasmBinary = new Uint8Array(req.ortWasmBytes);
      nerAdapter = await BrowserOnnxNerAdapter.loadFromBuffers({
        modelBytes,
        tokenizerJson: req.nerTokenizerJson,
        wasmBinary,
      });
    } catch (err) {
      nerWarning = `Local ONNX NER could not initialize: ${err instanceof Error ? err.message : String(err)}`;
      nerAdapter = null;
    }
  } else {
    nerWarning = 'Local ONNX NER model was not supplied.';
  }

  let ocrWarning: string | undefined;
  if (req.paddleAssets !== undefined) {
    try {
      if (!req.ortWasmBytes?.byteLength) throw new Error('Preloaded ortWasmBytes required for Paddle OCR.');
      const { variant, detBytes, recBytes, dictText } = req.paddleAssets;
      if (variant !== 'tiny' && variant !== 'small') throw new Error('Invalid Paddle OCR variant.');
      if (!(detBytes instanceof ArrayBuffer) || !(recBytes instanceof ArrayBuffer) || typeof dictText !== 'string') {
        throw new Error('Expected owned Paddle model buffers and UTF-8 recognition YAML.');
      }
      const config = PADDLE_MODELS[variant];
      const det = new Uint8Array(detBytes);
      const rec = new Uint8Array(recBytes);
      await verifyAssetDigest(det, config.det.onnx, 'PP-OCRv6 detector');
      await verifyAssetDigest(rec, config.rec.onnx, 'PP-OCRv6 recognizer');
      await verifyAssetDigest(new TextEncoder().encode(dictText), config.rec.yml, 'PP-OCRv6 dictionary');
      const runtime = await browserOrtRuntime(new Uint8Array(req.ortWasmBytes));
      paddle = await PaddleOcrEngine.create(runtime, variant, det, rec, dictText);
    } catch (err) {
      ocrWarning = `Local Paddle OCR could not initialize: ${err instanceof Error ? err.message : String(err)}`;
    }
  } else if (req.tesseractWasmBytes !== undefined && req.tesseractLangBytes !== undefined) {
    try {
      const wasmBinary = new Uint8Array(req.tesseractWasmBytes);
      const langBytes = new Uint8Array(req.tesseractLangBytes);
      await verifyAssetDigest(wasmBinary, EXPECTED_TESSERACT_WASM_SHA256, 'Tesseract WASM');
      await verifyAssetDigest(langBytes, EXPECTED_ENG_TRAINEDDATA_SHA256, 'OCR eng.traineddata');
      ocrAdapter = new BrowserTesseractOcrAdapter({
        wasmBinary,
        langBytes,
      });
    } catch (err) {
      ocrWarning = `Local OCR assets failed integrity verification: ${err instanceof Error ? err.message : String(err)}`;
      ocrAdapter = null;
    }
  } else {
    ocrWarning = 'Local OCR assets were not supplied; scanned image-only pages cannot be OCR-redacted.';
  }

  postWorkerMessage({
    type: 'ready',
    nerReady: nerAdapter !== null,
    ...(nerWarning !== undefined ? { nerWarning } : {}),
    ocrReady: paddle !== null || ocrAdapter !== null,
    ...(ocrWarning !== undefined ? { ocrWarning } : {}),
    ...(pdfjsWasmWarning !== undefined ? { pdfjsWasmWarning } : {}),
  });
}

async function handleRedact(req: RedactPdfRequest): Promise<void> {
  const { jobId } = req;
  postProgress(jobId, 'extract', 'Reading PDF structure and checking page ink locally...');

  let sourceBytes: Uint8Array;
  if (req.useSyntheticSample) {
    sourceBytes = await createSyntheticW2SamplePdf();
  } else if (req.pdfBytes !== undefined) {
    sourceBytes = new Uint8Array(req.pdfBytes);
  } else {
    throw new Error('No PDF bytes supplied to redaction worker.');
  }
  if (sourceBytes.byteLength === 0) {
    throw new Error('Empty PDF supplied to redaction worker.');
  }

  postProgress(jobId, 'detect', 'Scanning identifiers and protecting tax figures...');
  const result = await redactPdf(
    sourceBytes,
    {
      pdf: pdfAdapter,
      canvas: canvasAdapter,
      ...(paddle !== null ? { ocrEngine: paddle } : {}),
      ...(ocrAdapter !== null ? { ocr: ocrAdapter } : {}),
      ...(req.enableNer && nerAdapter !== null ? { ner: nerAdapter } : {}),
    },
    {
      redactEin: req.redactEin,
      enableNer: req.enableNer,
      ocrMode: req.ocrMode ?? 'auto',
      verifyOutputPixels: req.verifyOutputPixels ?? true,
      allowUnverified: req.allowUnverified ?? false,
      checkInk: true,
    },
  );
  postProgress(jobId, 'burn', 'Burned redacted pages cleanly...');
  postProgress(jobId, 'audit', `Completed self-audit (${result.report.assurance.level}).`);

  // Fail-closed: withhold output PDF bytes and redacted text when assurance is blocked unless explicitly overridden.
  if (result.report.assurance.level === 'blocked' && req.allowUnverified !== true) {
    const beforePreviewPngs: ArrayBuffer[] = [];
    if (result.report.pageCount > 0) {
      beforePreviewPngs.push(await renderSinglePreview(sourceBytes, 0));
    }
    postWorkerMessage(
      {
        type: 'blocked',
        jobId,
        report: result.report,
        beforePreviewPngs,
      },
      beforePreviewPngs,
    );
    return;
  }

  // Store source & result buffers in worker memory so any page (1..N) can be rendered lazily on demand.
  storedJobs.set(jobId, {
    sourceBytes,
    resultBytes: result.pdfBytes,
    pageCount: result.report.pageCount,
  });

  postProgress(jobId, 'preview', 'Rendering page 1 preview...');
  const beforePreviewPngs: ArrayBuffer[] = [];
  const afterPreviewPngs: ArrayBuffer[] = [];
  if (result.report.pageCount > 0) {
    beforePreviewPngs.push(await renderSinglePreview(sourceBytes, 0));
    afterPreviewPngs.push(await renderSinglePreview(result.pdfBytes, 0));
  }
  const outPdfBuf = toOwnedArrayBuffer(result.pdfBytes);
  const prepared = result.audited && result.report.assurance.level === 'verified' && !req.allowUnverified
    ? await prepareAuditedDocument(result.audited, 'doc-1') : undefined;

  const transferables: Transferable[] = [outPdfBuf, ...beforePreviewPngs, ...afterPreviewPngs];
  postWorkerMessage(
    {
      type: 'result',
      ...(prepared && { auditedFiguresText: formatAuditedFiguresText(prepared), auditedLayout: prepared.layout }),
      jobId,
      pdfBytes: outPdfBuf,
      redactedText: result.redactedText,
      pageTexts: result.pageTexts,
      report: result.report,
      beforePreviewPngs,
      afterPreviewPngs,
    },
    transferables,
  );
}

async function handleRenderPage(req: RenderPageRequest): Promise<void> {
  const job = storedJobs.get(req.jobId);
  if (job === undefined) {
    throw new Error(`Preview job "${req.jobId}" is no longer loaded in the worker.`);
  }
  if (req.pageIndex < 0 || req.pageIndex >= job.pageCount) {
    throw new Error(`Requested page index ${req.pageIndex} is out of bounds (pageCount=${job.pageCount}).`);
  }
  const beforePreviewPng = await renderSinglePreview(job.sourceBytes, req.pageIndex);
  const afterPreviewPng = await renderSinglePreview(job.resultBytes, req.pageIndex);
  postWorkerMessage(
    {
      type: 'page_preview',
      jobId: req.jobId,
      pageIndex: req.pageIndex,
      beforePreviewPng,
      afterPreviewPng,
    },
    [beforePreviewPng, afterPreviewPng],
  );
}

function handleDisposeJob(req: DisposeJobRequest): void {
  storedJobs.delete(req.jobId);
}

function isWorkerRequest(value: unknown): value is WorkerRequest {
  if (typeof value !== 'object' || value === null) return false;
  const t = Reflect.get(value, 'type');
  return t === 'init' || t === 'redact' || t === 'render_page' || t === 'dispose_job';
}

globalThis.addEventListener('messageerror', () => {
  postWorkerMessage({
    type: 'error',
    message: 'Worker message deserialization failed.',
  });
});

// Serialize re-initialization with inference so an active session cannot be released mid-job.
let pending = Promise.resolve();
globalThis.addEventListener('message', (event: Event) => {
  const data: unknown = Reflect.get(event, 'data');
  if (!isWorkerRequest(data)) return;
  pending = pending.then(async () => {
    switch (data.type) {
      case 'init': return handleInit(data);
      case 'dispose_job': return handleDisposeJob(data);
      case 'render_page': return handleRenderPage(data);
      case 'redact': return handleRedact(data);
    }
  }).catch((err: unknown) => {
    postWorkerMessage({
      type: 'error',
      ...(data.type !== 'init' ? { jobId: data.jobId } : {}),
      message: err instanceof Error ? err.message : String(err),
    });
  });
});
