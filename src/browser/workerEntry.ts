// Dedicated connect-src 'none' browser Web Worker entrypoint for @tach-tax/redact.
// Processes PDF bytes strictly in memory with zero outbound network requests.

// Bundle PDF.js worker module inside this dedicated worker so pdfjs runs in-thread with zero fetches.
import * as pdfjsWorkerModule from 'pdfjs-dist/build/pdf.worker.min.mjs';
import { redactPdf } from '../core/pipeline.ts';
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
  const pngBytes = await rendered.surface.toPngBytes();
  return toOwnedArrayBuffer(pngBytes);
}

async function handleInit(req: InitWorkerRequest): Promise<void> {
  if (nerAdapter !== null) {
    await nerAdapter.dispose();
    nerAdapter = null;
  }
  if (ocrAdapter !== null) {
    await ocrAdapter.dispose();
    ocrAdapter = null;
  }

  let nerWarning: string | undefined;
  if (req.nerModelBytes !== undefined && req.nerTokenizerJson !== undefined) {
    try {
      const wasmBinary = req.ortWasmBytes !== undefined ? new Uint8Array(req.ortWasmBytes) : undefined;
      nerAdapter = await BrowserOnnxNerAdapter.loadFromBuffers({
        modelBytes: new Uint8Array(req.nerModelBytes),
        tokenizerJson: req.nerTokenizerJson,
        ...(wasmBinary !== undefined ? { wasmBinary } : {}),
      });
    } catch (err) {
      nerWarning = `Local ONNX NER could not initialize: ${err instanceof Error ? err.message : String(err)}`;
      nerAdapter = null;
    }
  } else {
    nerWarning = 'Local ONNX NER model was not supplied.';
  }

  let ocrWarning: string | undefined;
  if (req.tesseractWasmBytes !== undefined && req.tesseractLangBytes !== undefined) {
    ocrAdapter = new BrowserTesseractOcrAdapter({
      wasmBinary: new Uint8Array(req.tesseractWasmBytes),
      langBytes: new Uint8Array(req.tesseractLangBytes),
    });
  } else {
    ocrWarning = 'Local OCR assets were not supplied; scanned image-only pages cannot be OCR-redacted.';
  }

  postWorkerMessage({
    type: 'ready',
    nerReady: nerAdapter !== null,
    ...(nerWarning !== undefined ? { nerWarning } : {}),
    ocrReady: ocrAdapter !== null,
    ...(ocrWarning !== undefined ? { ocrWarning } : {}),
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
      ...(ocrAdapter !== null ? { ocr: ocrAdapter } : {}),
      ...(req.enableNer && nerAdapter !== null ? { ner: nerAdapter } : {}),
    },
    {
      redactEin: req.redactEin,
      enableNer: req.enableNer,
      ocrMode: req.ocrMode ?? 'auto',
      verifyOutputPixels: req.verifyOutputPixels ?? true,
      checkInk: true,
    },
  );
  postProgress(jobId, 'burn', 'Burned redacted pages cleanly...');
  postProgress(jobId, 'audit', `Completed self-audit (${result.report.assurance.level}).`);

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

  const transferables: Transferable[] = [outPdfBuf, ...beforePreviewPngs, ...afterPreviewPngs];
  postWorkerMessage(
    {
      type: 'result',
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

globalThis.addEventListener('message', (event: Event) => {
  const data: unknown = Reflect.get(event, 'data');
  if (!isWorkerRequest(data)) return;
  if (data.type === 'init') {
    void handleInit(data).catch((err: unknown) => {
      postWorkerMessage({
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    });
    return;
  }
  if (data.type === 'dispose_job') {
    handleDisposeJob(data);
    return;
  }
  if (data.type === 'render_page') {
    void handleRenderPage(data).catch((err: unknown) => {
      postWorkerMessage({
        type: 'error',
        jobId: data.jobId,
        message: err instanceof Error ? err.message : String(err),
      });
    });
    return;
  }
  void handleRedact(data).catch((err: unknown) => {
    postWorkerMessage({
      type: 'error',
      jobId: data.jobId,
      message: err instanceof Error ? err.message : String(err),
    });
  });
});
