import type { OcrEngine } from './ocrEngine.ts';
import type { AuditedDocument } from './document.ts';
import type { AmountRead } from './displayedAmount.ts';
import type { PrivacyClear } from './finalize.ts';
import type { UprightBBox } from './geometry.ts';

/**
 * Runtime-neutral domain types and adapter interfaces for Tach PDF redaction.
 * All bounding boxes use top-left origin in PDF points (1 pt = 1/72 in):
 *   x: left edge (0 .. pageWidth)
 *   y: top edge (0 .. pageHeight)
 *   w: width >= 0
 *   h: height >= 0
 */

export type RedactionCategory =
  | 'SSN'
  | 'ITIN'
  | 'NAME'
  | 'STREET_ADDRESS'
  | 'DOB'
  | 'ACCOUNT_NUMBER'
  | 'EIN'
  | 'EMAIL'
  | 'PHONE'
  | 'BARCODE';

export const REDACTION_CATEGORIES: readonly RedactionCategory[] = [
  'SSN',
  'ITIN',
  'NAME',
  'STREET_ADDRESS',
  'DOB',
  'ACCOUNT_NUMBER',
  'EIN',
  'EMAIL',
  'PHONE',
  'BARCODE',
] as const;

export type RedactionSource =
  | 'pattern'
  | 'spatial'
  | 'ner'
  | 'propagation'
  | 'header_repeat'
  | 'manual'
  | 'acroform'
  | 'barcode'
  | 'output_closure';

export type OcrMode = 'auto' | 'always' | 'never';

export type RotationDegrees = 0 | 90 | 180 | 270;

export type TokenProvenance = 'text' | 'annot' | 'ocr';

export type ProtectionTier = 'HARD' | 'CONTEXTUAL';

export type ProtectedKind =
  | 'DOLLAR'
  | 'SHARE_COUNT'
  | 'PERCENTAGE'
  | 'TRADE_DATE'
  | 'TAX_YEAR'
  | 'US_STATE'
  | 'COUNTRY'
  | 'CUSIP'
  | 'ISIN'
  | 'TICKER'
  | 'W2_CODE'
  | 'FORM_8949_CODE'
  | 'IRS_FORM_LABEL'
  | 'FINANCIAL_INSTITUTION';

/** Four-way same-row token class; defaults to `ambiguous`. */
export type TokenClass = 'value' | 'identifier' | 'structural' | 'ambiguous';

export type ValueTokenKind =
  | 'dollar'
  | 'percentage'
  | 'share_count'
  | 'trade_date'
  | 'isin'
  | 'alnum_cusip';

export interface ClassifiedToken {
  readonly page: number;
  readonly tokenIndex: number;
  readonly text: string;
  readonly tokenClass: TokenClass;
  readonly reason: string;
  readonly valueKind?: ValueTokenKind;
  readonly identifierKind?: RedactionCategory;
}

export type TokenDisposition = 'kept' | 'burned';

/** Zero-PII review item surfaced in reports (never carries raw token text). */
export interface ReviewItem {
  readonly page: number;
  readonly tokenIndex: number;
  readonly tokenClass: TokenClass;
  readonly disposition: TokenDisposition;
  readonly reason: string;
}

export interface LedgerSummary {
  readonly totalVisibleTokens: number;
  readonly valueCount: number;
  readonly valueKept: number;
  readonly valueBurned: number;
  readonly identifierCount: number;
  readonly identifierBurned: number;
  readonly identifierKept: number;
  readonly structuralCount: number;
  readonly ambiguousCount: number;
  readonly ambiguousKept: number;
  readonly ambiguousBurned: number;
  readonly reviewItems: readonly ReviewItem[];
}

export interface FormFloorMiss {
  readonly formType: string;
  readonly pageIndex: number;
  readonly missing: readonly string[];
}

export interface BBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface LumaImage {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
}

/** Half-open UTF-16 offsets in one reconciled page token. */
export interface TextRange {
  readonly tokenIndex: number;
  readonly start: number;
  readonly end: number;
}

export interface CharacterSpan {
  readonly estimated?: boolean;
  readonly start: number;
  readonly end: number;
  readonly bbox: BBox;
  readonly uncertaintyPt?: number;
}

export interface PageToken {
  /** Recognition score independent of geometric precision. */
  readonly recognitionConfidence?: number;
  readonly uncertaintyPt?: number;
  readonly characters?: readonly CharacterSpan[];
  /** True for estimated advances when native glyph alignment is unavailable. */
  readonly estimatedCharacters?: boolean;
  readonly str: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly fontSize: number;
  readonly page: number;
  readonly tokenIndex: number;
  readonly provenance?: TokenProvenance;
  readonly untrusted?: boolean;
  readonly angleDeg?: number;
  readonly widgetRect?: BBox;
  readonly widgetCategory?: 'SSN' | 'COMB9';
  readonly isSubSpanSplit?: boolean;
  /** True when the PDF operator list drew this text with Tr=3/7 or fill/stroke alpha 0. */
  readonly invisibleText?: boolean;
  /** True when a later opaque raster image or filled path painted over this text in operator order. */
  readonly occludedByLaterPaint?: boolean;
  /** Operator-list index where this text run was painted (used for per-token occlusion). */
  readonly paintOpIndex?: number;
}

export interface PageCoverage {
  readonly pageIndex: number;
  readonly basis: 'text' | 'ocr' | 'text+ocr';
  readonly glyphClusters: number;
  readonly explainedByText: number;
  readonly explainedByOcr: number;
  readonly unexplained: number;
  readonly ocrMeanConf: number | null;
  readonly ambiguousFields?: boolean;
  readonly unreadHandwritingRegions?: number;
}

export interface RuleSegment {
  readonly orientation: 'h' | 'v';
  readonly pos: number;
  readonly start: number;
  readonly end: number;
}

export interface PageData {
  readonly pageIndex: number;
  readonly width: number;
  readonly height: number;
  readonly tokens: readonly PageToken[];
  readonly rawCharCount: number;
  readonly isImageOnly: boolean;
  readonly ocrUsed: boolean;
  /** Clockwise degrees applied to the source raster to make OCR tokens upright (0/90/180/270). */
  readonly ocrRotationDeg?: RotationDegrees;
  readonly hasRasterImages?: boolean;
  readonly rasterImageCoverage?: number;
  readonly hasOpaqueAnnotations?: boolean;
  readonly hasVectorOutlinedText?: boolean;
  readonly hasUnparseableOps?: boolean;
  readonly hasImageDecodeError?: boolean;
  readonly hasDocumentInspectError?: boolean;
  readonly hasXfa?: boolean;
  readonly appearanceRects?: readonly BBox[];
  readonly emptyAppearanceRects?: readonly BBox[];
  readonly textWidgetRects?: readonly BBox[];
  readonly ocrRegions?: readonly UprightBBox[];
  readonly barcodeBoxes?: readonly UprightBBox[];
  readonly ocrMeanConfidence?: number;
  readonly coverage?: PageCoverage;
  readonly explainedWidgetTokens?: readonly PageToken[];
  readonly amountReads?: readonly AmountRead[];
  readonly ruleSegments?: readonly RuleSegment[];
}

export interface ProtectedSpan {
  readonly page: number;
  readonly kind: ProtectedKind;
  readonly tier?: ProtectionTier;
  readonly bbox: BBox;
  readonly tokenIndices: readonly number[];
  /** In reading order. Absent for boxes and legacy whole-token selections. */
  readonly textRange?: readonly TextRange[];
  readonly label: string;
}

export interface RedactionSpan {
  readonly id: string;
  readonly page: number;
  readonly category: RedactionCategory;
  readonly bbox: BBox;
  readonly confidence: number;
  readonly source: RedactionSource;
  readonly tokenIndices: readonly number[];
  /** In reading order. Absent for boxes and legacy whole-token selections. */
  readonly textRange?: readonly TextRange[];
  readonly quality?: 'aligned' | 'estimated';
  readonly uncertaintyPt?: number;
  readonly anchorLabel?: string;
  /** Internal only for propagation and in-memory self-audit; never serialized in RedactionReport. */
  readonly value?: string;
}

/** Zero-PII public box included in RedactionReport and CLI JSON output. */
export interface PublicRedactionBox {
  readonly id: string;
  readonly page: number;
  readonly category: RedactionCategory;
  readonly bbox: BBox;
  readonly normalizedBBox: BBox;
  readonly confidence: number;
  readonly source: RedactionSource;
}

export type AssuranceLevel = 'verified' | 'review' | 'blocked';

export type AssuranceReasonCode =
  | 'AUDIT_LEAK_OR_RESIDUAL'
  | 'RESIDUAL_PIXEL_FINDING'
  | 'AMBIGUOUS_OCR_FIELD'
  | 'UNSCANNED_PAGE'
  | 'VISUAL_BAR_FAILED'
  | 'IMAGE_DECODE_FAILED'
  | 'DOCUMENT_INSPECT_FAILED'
  | 'AMBIGUOUS_TOKEN_KEPT'
  | 'AMBIGUOUS_TOKEN_BURNED'
  | 'AMBIGUOUS_OUTPUT_TOKEN'
  | 'OUTPUT_NER_FINDING'
  | 'ZERO_REDACTIONS'
  | 'EXPECTED_IDENTIFIER_MISSING'
  | 'NER_UNAVAILABLE'
  | 'NER_DISABLED'
  | 'UNREAD_REGIONS'
  | 'LOW_OCR_CONFIDENCE'
  | 'PIXEL_VERIFY_SKIPPED'
  | 'OUTPUT_PIXEL_REBURN'
  | 'IDENTIFIER_REJECTED_BY_PROTECTION'
  | 'PROTECTED_TOKEN_DROPPED'
  | 'UNRESOLVED_AMOUNT_SIGN'
  | 'UNVERIFIED_RESIDUAL_CONTENT'
  | 'XFA_UNSUPPORTED';

export interface AssuranceReason {
  readonly code: AssuranceReasonCode;
  readonly severity: 'blocked' | 'review';
  /** Present on `review` reasons: true when privacy is uncertain, false for fidelity-only review. */
  readonly privacyUncertain?: boolean;
  readonly message: string;
  readonly pages?: readonly number[];
}

export interface AssuranceVerdict {
  readonly level: AssuranceLevel;
  /** Present when `level === 'review'`: true withholds shareable PDF/text; false allows local non-verified preview. */
  readonly privacyUncertain?: boolean;
  readonly reasons: readonly AssuranceReason[];
}

export type AuditVerdict = 'pass' | 'fail' | 'unverified';

export interface ExpectedPersonRow {
  readonly role: 'taxpayer' | 'spouse' | 'dependent';
  readonly yMin: number;
  readonly yMax: number;
  readonly xMin?: number;
  readonly xMax?: number;
  readonly requireTin: boolean;
  readonly requireName?: boolean;
}

export interface PageFormInstance {
  readonly pageIndex: number;
  readonly formTypes: readonly string[];
  readonly isContinuation?: boolean;
  readonly yMin?: number;
  readonly yMax?: number;
  readonly xMin?: number;
  readonly xMax?: number;
  readonly minTins?: number;
  readonly minNames?: number;
  readonly expectedPersonRows?: readonly ExpectedPersonRow[];
}

export interface SelfAuditResult {
  readonly passed: boolean;
  readonly verdict: AuditVerdict;
  readonly leakedValueCount: number;
  readonly leakedBytesCount: number;
  readonly residualPatternCount: number;
  readonly residualSuspiciousCount?: number;
  readonly residualPixelFindings?: number;
  readonly ambiguousOutputTokenCount?: number;
  readonly outputNerFindings?: number;
  readonly unverifiedPixelPages?: readonly number[];
  readonly ambiguousOcrPages?: readonly number[];
  readonly inspectedPixelPages?: readonly number[];
  readonly pixelVerificationRun?: boolean;
  readonly pixelReburnCount?: number;
  readonly barStraddleClean?: boolean;
  readonly metadataClean: boolean;
  readonly structuralClean: boolean;
  readonly protectedTokensInput: number;
  readonly protectedTokensPreserved: number;
  readonly protectedTokensExpected?: number;
  readonly unresolvedSignCount?: number;
  readonly amountSignMismatches?: number;
  readonly visualBarsVerified: boolean;
  readonly issues: readonly string[];
}

export interface RedactionReport {
  readonly pageCount: number;
  readonly ocrPages: readonly number[];
  readonly imageOnlyUnscannedPages: readonly number[];
  readonly nerUsed: boolean;
  readonly nerStatus?: 'loaded' | 'disabled' | 'unavailable';
  readonly redactEin: true;
  readonly formTypesDetected: readonly string[];
  readonly formsByPage?: readonly PageFormInstance[];
  readonly formFloorMisses?: readonly FormFloorMiss[];
  readonly countsByCategory: Readonly<Record<RedactionCategory, number>>;
  readonly totalRedactions: number;
  readonly boxes: readonly PublicRedactionBox[];
  readonly protectedTokenCount: number;
  readonly rejectedProtectedCount?: number;
  readonly droppedHiddenTokenCount: number;
  readonly ledger?: LedgerSummary;
  readonly coverage: readonly PageCoverage[];
  readonly selfAudit: SelfAuditResult;
  readonly assurance: AssuranceVerdict;
  readonly warnings: readonly string[];
}

export interface RedactOptions {
  readonly ocrMode?: OcrMode;
  readonly enableNer?: boolean;
  readonly verifyOutputPixels?: boolean;
  readonly manualBoxes?: readonly RedactionSpan[];
  readonly onProgress?: (stage: 'extract' | 'detect' | 'burn' | 'audit', detail: string) => void;
}

/** Sealed 3-way discriminated union result across core, worker, and CLI. */
export interface VerifiedRedactResult {
  readonly verdict: 'verified';
  readonly privacy: PrivacyClear;
  readonly pdf: Uint8Array;
  readonly auditedText: string;
  readonly audited: AuditedDocument;
  readonly pdfBytes: Uint8Array;
  readonly redactedText: string;
  readonly pageTexts: readonly string[];
  readonly report: RedactionReport;
  readonly withheld: false;
}

export interface PrivacyUncertainReviewResult {
  readonly verdict: 'review';
  readonly privacyUncertain: true;
  readonly reasons: readonly AssuranceReason[];
  readonly pdfBytes: Uint8Array;
  readonly redactedText: '';
  readonly pageTexts: readonly [];
  readonly report: RedactionReport;
  readonly withheld: true;
}

export interface FidelityReviewResult {
  readonly verdict: 'review';
  readonly privacyUncertain: false;
  readonly privacy: PrivacyClear;
  readonly reasons: readonly AssuranceReason[];
  readonly previewPdf: Uint8Array;
  readonly pdfBytes: Uint8Array;
  readonly redactedText: string;
  readonly pageTexts: readonly string[];
  readonly report: RedactionReport;
  readonly withheld: false;
}

export interface BlockedRedactResult {
  readonly verdict: 'blocked';
  readonly reasons: readonly AssuranceReason[];
  readonly pdfBytes: Uint8Array;
  readonly redactedText: '';
  readonly pageTexts: readonly [];
  readonly report: RedactionReport;
  readonly withheld: true;
}

export type RedactResult =
  | VerifiedRedactResult
  | PrivacyUncertainReviewResult
  | FidelityReviewResult
  | BlockedRedactResult;

/** Strict release projection where `withheld` carries NO byte or preview fields at all. */
export type Release =
  | {
      readonly verdict: 'verified';
      readonly privacy: PrivacyClear;
      readonly pdf: Uint8Array;
      readonly auditedText: string;
      readonly audited: AuditedDocument;
    }
  | {
      readonly verdict: 'review';
      readonly privacy: PrivacyClear;
      readonly misses: readonly AssuranceReason[];
      readonly preview: Uint8Array;
    }
  | {
      readonly verdict: 'withheld';
      readonly reasons: readonly [AssuranceReason, ...AssuranceReason[]];
    };

export interface RenderedPageImage {
  readonly width: number;
  readonly height: number;
  readonly dpi: number;
  readonly pngBytes: Uint8Array;
}

/** Pixel-surface abstraction implemented by OffscreenCanvas/HTMLCanvas in browser or @napi-rs/canvas in Node. */
export interface CanvasSurface {
  readonly width: number;
  readonly height: number;
  /** Release the backing store when the owner has finished with this page. */
  dispose?(): void;
  readLuma?(): LumaImage;
  readRgba?(): Uint8ClampedArray;
  cropRegion?(px: number, py: number, pw: number, ph: number): CanvasSurface;
  resizeTo?(targetWidth: number, targetHeight: number): CanvasSurface;
  sampleInkRatio(px: number, py: number, pw: number, ph: number): number;
  drawRedactionBar(px: number, py: number, pw: number, ph: number, label: string): void;
  rotateInPlace?(angleDeg: number): void;
  toJpegBytes(quality: number): Promise<Uint8Array>;
  toPngBytes(): Promise<Uint8Array>;
}

export interface CanvasAdapter {
  createSurface(width: number, height: number): CanvasSurface;
}

export interface PdfExtractorAdapter {
  extractPages(pdfBytes: Uint8Array): Promise<readonly PageData[]>;
  renderPageToSurface(
    pdfBytes: Uint8Array,
    pageIndex: number,
    dpi: number,
    maxDimensionPx: number,
    canvasAdapter: CanvasAdapter,
    preferNativeRaster?: boolean,
  ): Promise<{
    readonly surface: CanvasSurface;
    readonly scale: number;
    readonly scaleX?: number;
    readonly scaleY?: number;
    readonly pageWidth: number;
    readonly pageHeight: number;
    readonly imageDecodeFailed?: boolean;
  }>;
}

export interface OcrWordBox {
  /** UTF-16 offsets within text, in the same input pixels as the word. */
  readonly characters?: readonly {
    readonly start: number;
    readonly end: number;
    readonly bbox: BBox;
    readonly uncertaintyPx: number;
    readonly estimated: boolean;
  }[];
  readonly angleDeg?: number;
  readonly text: string;
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly confidence: number;
}

export interface OcrRecognitionResult {
  readonly words: readonly OcrWordBox[];
  readonly rotationDeg: RotationDegrees;
  readonly uprightWidth: number;
  readonly uprightHeight: number;
}

export interface OcrAdapter {
  recognizePage(
    imageBytes: Uint8Array,
    imageWidth: number,
    imageHeight: number,
    dpi?: number,
  ): Promise<readonly OcrWordBox[] | OcrRecognitionResult>;
  recognizePng?(
    pngBytes: Uint8Array,
    psm: number,
    dpi?: number,
  ): Promise<readonly OcrWordBox[]>;
  rotatePng?(
    pngBytes: Uint8Array,
    angleDeg: RotationDegrees,
  ): Promise<{ readonly bytes: Uint8Array; readonly width: number; readonly height: number }>;
}

export interface OnnxNerInput {
  readonly inputIds: BigInt64Array;
  readonly attentionMask: BigInt64Array;
  readonly seqLen: number;
}

export interface OnnxNerOutput {
  readonly logits: Float32Array;
  readonly seqLen: number;
  readonly numLabels: number;
}

export interface OnnxNerAdapter {
  readonly tokenizerJson: string;
  run(input: OnnxNerInput): Promise<OnnxNerOutput>;
}

export interface PipelineAdapters {
  readonly pdf: PdfExtractorAdapter;
  readonly canvas: CanvasAdapter;
  readonly ocr?: OcrAdapter;
  /** Caller-owned engine. May be reused across multiple documents. */
  readonly ocrEngine?: OcrEngine;
  /** Raised only when input OCR is required and the selected engine is unavailable. */
  readonly ocrUnavailableError?: Error;
  readonly ner?: OnnxNerAdapter;
}
