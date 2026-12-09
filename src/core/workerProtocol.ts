import type { OcrMode, RedactionReport } from './types.ts';

export type WorkerStage = 'init' | 'extract' | 'detect' | 'burn' | 'audit' | 'preview';

export interface InitWorkerRequest {
  readonly type: 'init';
  readonly ortWasmBytes?: ArrayBuffer;
  readonly nerModelBytes?: ArrayBuffer;
  readonly nerTokenizerJson?: string;
  readonly tesseractWasmBytes?: ArrayBuffer;
  readonly tesseractLangBytes?: ArrayBuffer;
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
  readonly redactedText: string;
  readonly pageTexts: readonly string[];
  readonly report: RedactionReport;
  readonly beforePreviewPngs: readonly ArrayBuffer[];
  readonly afterPreviewPngs: readonly ArrayBuffer[];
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
  | RenderPageResponse
  | ErrorWorkerResponse;
