// Dedicated connect-src 'none' browser Web Worker entrypoint for @tach-tax/redact.
// Processes PDF bytes strictly in memory with zero outbound network requests.

// Bundle PDF.js worker module inside this dedicated worker so pdfjs runs in-thread with zero fetches.
import * as pdfjsWorkerModule from 'pdfjs-dist/build/pdf.worker.min.mjs';
import { redactPdf } from '../core/pipeline.ts';
import {
  EXPECTED_ENG_TRAINEDDATA_SHA256,
  EXPECTED_NER_MODEL_Q4_SHA256,
  EXPECTED_NER_TOKENIZER_SHA256,
  EXPECTED_ORT_WASM_SHA256S,
  EXPECTED_PDFJS_WASM_SHA256S,
  EXPECTED_TESSERACT_WASM_SHA256,
} from '../core/tesseractTsv.ts';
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
  try {
    return toOwnedArrayBuffer(await rendered.surface.toPngBytes());
  } finally {
    rendered.surface.dispose?.();
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof globalThis.crypto?.subtle?.digest !== 'function') {
    throw new Error('Web Crypto SHA-256 verification is unavailable in this worker environment.');
  }
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy);
  const out = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < out.length; i += 1) {
    hex += out[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

async function verifyAssetDigest(bytes: Uint8Array, expected: string | ReadonlySet<string>, label: string): Promise<void> {
  const actual = await sha256Hex(bytes);
  const ok = typeof expected === 'string' ? actual === expected : expected.has(actual);
  if (!ok) {
    throw new Error(`SHA-256 integrity mismatch for ${label}: received digest ${actual}.`);
  }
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
      const tokenizerBytes = new TextEncoder().encode(req.nerTokenizerJson);
      const wasmBinary = new Uint8Array(req.ortWasmBytes);
      await verifyAssetDigest(modelBytes, EXPECTED_NER_MODEL_Q4_SHA256, 'ONNX NER model');
      await verifyAssetDigest(tokenizerBytes, EXPECTED_NER_TOKENIZER_SHA256, 'ONNX NER tokenizer');
      await verifyAssetDigest(wasmBinary, EXPECTED_ORT_WASM_SHA256S, 'ONNX Runtime Web WASM');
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
  if (req.tesseractWasmBytes !== undefined && req.tesseractLangBytes !== undefined) {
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
    ocrReady: ocrAdapter !== null,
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
