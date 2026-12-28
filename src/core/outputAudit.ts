import { inspectPdfStructure } from './pdfStructure.ts';
import { classifyPageTokens } from './tokenClass.ts';
import type { PageData, PdfExtractorAdapter } from './types.ts';

/**
 * Independent post-burn output document witness.
 * STRICT DATA & MODULE BOUNDARY:
 *  - Receives ONLY final output PDF bytes, `redactEin`, and `pdfAdapter`.
 *  - NEVER receives detector spans, redacted values, input protected tokens, or burner expectations.
 *  - Imports ONLY `pdfStructure.ts`, `tokenClass.ts`, and `types.ts`.
 */

export interface OutputDocumentInspection {
  readonly outPages: readonly PageData[];
  readonly fullOutText: string;
  readonly decodedStreamText: string;
  readonly residualPatternCount: number;
  readonly textAmbiguousCount: number;
  readonly metadataClean: boolean;
  readonly structuralClean: boolean;
  readonly issues: readonly string[];
}

export async function inspectOutputDocument(
  outputPdfBytes: Uint8Array,
  redactEin: boolean,
  pdfAdapter: PdfExtractorAdapter,
): Promise<OutputDocumentInspection> {
  const outPages = await pdfAdapter.extractPages(outputPdfBytes);
  const fullOutText = outPages.map((p) => p.tokens.map((t) => t.str).join(' ')).join('\n');
  const struct = await inspectPdfStructure(outputPdfBytes);

  const issues: string[] = [...struct.issues];
  let residualPatternCount = 0;
  let textAmbiguousCount = 0;

  for (const page of outPages) {
    for (const c of classifyPageTokens(page, { redactEin, includeInvisibleText: true })) {
      if (c.tokenClass === 'identifier') {
        residualPatternCount += 1;
        issues.push(
          `Residual ${c.identifierKind ?? 'identifier'} (${c.reason}) detected in rebuilt text layer on page ${page.pageIndex + 1}.`,
        );
      } else if (c.tokenClass === 'ambiguous') {
        textAmbiguousCount += 1;
        issues.push(
          `Ambiguous token (${c.reason}) remained visible in rebuilt text layer on page ${page.pageIndex + 1}.`,
        );
      }
    }
  }

  return {
    outPages,
    fullOutText,
    decodedStreamText: struct.decodedStreamText,
    residualPatternCount,
    textAmbiguousCount,
    metadataClean: struct.metadataClean,
    structuralClean: struct.structuralClean,
    issues,
  };
}
