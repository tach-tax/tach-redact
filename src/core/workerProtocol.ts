import type { PaddleAssets } from './assets.ts';
import type { OcrMode, RedactionReport } from './types.ts';

export type { PaddleAssets, PaddleVariant } from './assets.ts';

export type WorkerStage = 'init' | 'extract' | 'detect' | 'burn' | 'audit' | 'preview';

export interface InitWorkerRequest {
  readonly type: 'init';
  readonly ortWasmBytes?: ArrayBuffer;
  readonly paddleAssets?: PaddleAssets;
  readonly nerModelBytes?: ArrayBuffer;
  readonly nerTokenizerJson?: string;
  readonly tesseractWasmBytes?: ArrayBuffer;
  readonly tesseractLangBytes?: ArrayBuffer;
  /** Optional preloaded pdf.js wasm assets (e.g. jbig2.wasm, openjpeg.wasm, qcms_bg.wasm) keyed by filename. */
  readonly pdfjsWasmAssets?: Readonly<Record<string, ArrayBuffer>>;
}

export interface RedactPdfRequest {
  readonly type: 'redact';
  readonly jobId: string;
  readonly pdfBytes?: ArrayBuffer;
  readonly useSyntheticSample?: boolean;
  readonly redactEin: boolean;
  readonly enableNer: boolean;
  readonly ocrMode?: OcrMode;
  readonly verifyOutputPixels?: boolean;
  readonly allowUnverified?: boolean;
}

export interface RenderPageRequest {
  readonly type: 'render_page';
  readonly jobId: string;
  readonly pageIndex: number;
}

export interface DisposeJobRequest {
  readonly type: 'dispose_job';
  readonly jobId: string;
}

export type WorkerRequest = InitWorkerRequest | RedactPdfRequest | RenderPageRequest | DisposeJobRequest;

export interface InitWorkerResponse {
  readonly type: 'ready';
  readonly nerReady: boolean;
  readonly nerWarning?: string;
  readonly ocrReady: boolean;
  readonly ocrWarning?: string;
  readonly pdfjsWasmWarning?: string;
}

export interface ProgressWorkerResponse {
  readonly type: 'progress';
  readonly jobId: string;
  readonly stage: WorkerStage;
  readonly detail: string;
}

export interface RedactPdfResponse {
  readonly type: 'result';
  readonly jobId: string;
  readonly pdfBytes: ArrayBuffer;
  /**
   * `formatAuditedText` of the finalization-issued `AuditedDocument`. Present only for
   * `verified` runs without `allowUnverified`; no other text leaves the worker.
   */
  readonly auditedText?: string;
  readonly report: RedactionReport;
  readonly beforePreviewPngs: readonly ArrayBuffer[];
  readonly afterPreviewPngs: readonly ArrayBuffer[];
}

export interface BlockedWorkerResponse {
  readonly type: 'blocked';
  readonly jobId: string;
  readonly report: RedactionReport;
  readonly beforePreviewPngs: readonly ArrayBuffer[];
}

export interface RenderPageResponse {
  readonly type: 'page_preview';
  readonly jobId: string;
  readonly pageIndex: number;
  readonly beforePreviewPng: ArrayBuffer;
  readonly afterPreviewPng: ArrayBuffer;
}

export interface ErrorWorkerResponse {
  readonly type: 'error';
  readonly jobId?: string;
  readonly message: string;
}

export type WorkerResponse =
  | InitWorkerResponse
  | ProgressWorkerResponse
  | RedactPdfResponse
  | BlockedWorkerResponse
  | RenderPageResponse
  | ErrorWorkerResponse;
