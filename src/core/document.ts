import type { BBox, PageToken, RotationDegrees, RuleSegment } from './types.ts';

export type { AuditedDocument } from './finalize.ts';

/** Page-local identity and bounds in the rebuilt PDF, in top-left PDF points. */
export interface SurvivingToken {
  readonly id: number;
  readonly text: string;
  readonly rect: BBox;
  readonly source: 'text' | 'ocr';
  readonly confidence?: number;
}

export interface SurvivingPage {
  readonly pageIndex: number;
  readonly width: number;
  readonly height: number;
  readonly tokens: readonly SurvivingToken[];
  readonly ocrUsed?: boolean;
  readonly rotationDeg?: RotationDegrees;
  readonly ruleSegments?: readonly RuleSegment[];
}

/** Copy the allowlist explicitly. Never retain a PageToken, even as the rect. */
export function projectSurvivingPage(
  pageIndex: number,
  width: number,
  height: number,
  survivors: readonly PageToken[],
  ocrUsed?: boolean,
  rotationDeg?: RotationDegrees,
  ruleSegments?: readonly RuleSegment[],
): SurvivingPage {
  const tokens = survivors.map((t): SurvivingToken => {
    if (t.provenance === 'annot' || t.invisibleText || t.occludedByLaterPaint) {
      throw new Error('Hidden token in final text projection.');
    }
    return Object.freeze({
      id: t.tokenIndex,
      text: t.str,
      rect: Object.freeze({ x: t.x, y: t.y, w: t.w, h: t.h }),
      source: t.provenance === 'ocr' ? 'ocr' : 'text',
    });
  });
  const frozenRules = ruleSegments && ruleSegments.length > 0 ? Object.freeze(ruleSegments.map((r) => Object.freeze({ ...r }))) : undefined;
  return Object.freeze({ pageIndex, width, height, tokens: Object.freeze(tokens), ...(ocrUsed ? { ocrUsed: true } : {}), ...(rotationDeg !== undefined && rotationDeg !== 0 ? { rotationDeg } : {}), ...(frozenRules ? { ruleSegments: frozenRules } : {}) });
}
