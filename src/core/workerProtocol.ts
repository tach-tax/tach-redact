import type { PaddleAssets } from './assets.ts';
import { sealRelease } from './finalize.ts';
import type { AssuranceReason, OcrMode, RedactionReport, RedactResult } from './types.ts';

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
  readonly redactEin?: boolean;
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
  readonly pdfjsWasmWarning?: string;
}

export interface ProgressWorkerResponse {
  readonly type: 'progress';
  readonly jobId: string;
  readonly stage: WorkerStage;
  readonly detail: string;
}

/** Sealed 3-way discriminated union matching core `RedactResult`. */
export interface VerifiedWorkerResponse {
  readonly type: 'result';
  readonly verdict: 'verified';
  readonly jobId: string;
  readonly pdfBytes: ArrayBuffer;
  readonly auditedText: string;
  readonly report: RedactionReport;
  readonly beforePreviewPngs: readonly ArrayBuffer[];
  readonly afterPreviewPngs: readonly ArrayBuffer[];
}

export interface PrivacyUncertainReviewWorkerResponse {
  readonly type: 'review';
  readonly verdict: 'review';
  readonly privacyUncertain: true;
  readonly jobId: string;
  readonly reasons: readonly AssuranceReason[];
  readonly report: RedactionReport;
}

export interface FidelityReviewWorkerResponse {
  readonly type: 'review';
  readonly verdict: 'review';
  readonly privacyUncertain: false;
  readonly jobId: string;
  readonly reasons: readonly AssuranceReason[];
  readonly previewPdfBytes: ArrayBuffer;
  readonly report: RedactionReport;
  readonly beforePreviewPngs: readonly ArrayBuffer[];
  readonly afterPreviewPngs: readonly ArrayBuffer[];
}

export interface BlockedWorkerResponse {
  readonly type: 'blocked';
  readonly verdict: 'blocked';
  readonly jobId: string;
  readonly reasons: readonly AssuranceReason[];
  readonly report: RedactionReport;
}

export type RedactWorkerOutcomeResponse =
  | VerifiedWorkerResponse
  | PrivacyUncertainReviewWorkerResponse
  | FidelityReviewWorkerResponse
  | BlockedWorkerResponse;

export interface RenderPageResponse {
  readonly type: 'page_preview';
  readonly jobId: string;
  readonly pageIndex: number;
  readonly beforePreviewPng: ArrayBuffer;
  readonly afterPreviewPng?: ArrayBuffer;
}

export interface ErrorWorkerResponse {
  readonly type: 'error';
  readonly jobId?: string;
  readonly message: string;
}

export type WorkerResponse =
  | InitWorkerResponse
  | ProgressWorkerResponse
  | RedactWorkerOutcomeResponse
  | RenderPageResponse
  | ErrorWorkerResponse;

function toOwnedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

/**
 * Single canonical builder translating a sealed core `RedactResult` into its exact sealed
 * wire response plus Transferable buffer list. Guarantees zero PDF/text leakage on `blocked`
 * or `privacyUncertain: true` review results.
 */
export function buildRedactWorkerResponse(
  jobId: string,
  result: RedactResult,
  previews: {
    readonly beforePreviewPngs: readonly ArrayBuffer[];
    readonly afterPreviewPngs?: readonly ArrayBuffer[];
  },
): { readonly message: RedactWorkerOutcomeResponse; readonly transferables: ArrayBuffer[] } {
  // REDACT-S5: Enforce canonical PrivacyClear / auditedText / byte binding identically to sealRelease (P0-15).
  const sealed = sealRelease(result);
  if (result.verdict === 'blocked') {
    const message: BlockedWorkerResponse = {
      type: 'blocked',
      verdict: 'blocked',
      jobId,
      reasons: result.reasons,
      report: result.report,
    };
    return { message, transferables: [] };
  }

  if (result.verdict === 'review') {
    if (result.privacyUncertain) {
      const message: PrivacyUncertainReviewWorkerResponse = {
        type: 'review',
        verdict: 'review',
        privacyUncertain: true,
        jobId,
        reasons: result.reasons,
        report: result.report,
      };
      return { message, transferables: [] };
    }
    if (sealed.verdict !== 'review') throw new TypeError('Invalid fidelity preview release.');
    const previewPdfBytes = toOwnedArrayBuffer(sealed.preview);
    const afterPreviewPngs = previews.afterPreviewPngs ?? [];
    const message: FidelityReviewWorkerResponse = {
      type: 'review',
      verdict: 'review',
      privacyUncertain: false,
      jobId,
      reasons: result.reasons,
      previewPdfBytes,
      report: result.report,
      beforePreviewPngs: previews.beforePreviewPngs,
      afterPreviewPngs,
    };
    return {
      message,
      transferables: [previewPdfBytes, ...previews.beforePreviewPngs, ...afterPreviewPngs],
    };
  }

  if (sealed.verdict !== 'verified') throw new TypeError('Invalid verified release.');
  const pdfBytes = toOwnedArrayBuffer(sealed.pdf);
  const afterPreviewPngs = previews.afterPreviewPngs ?? [];
  const message: VerifiedWorkerResponse = {
    type: 'result',
    verdict: 'verified',
    jobId,
    pdfBytes,
    auditedText: sealed.auditedText,
    report: result.report,
    beforePreviewPngs: previews.beforePreviewPngs,
    afterPreviewPngs,
  };
  return {
    message,
    transferables: [pdfBytes, ...previews.beforePreviewPngs, ...afterPreviewPngs],
  };
}
