import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  decodePDFRawStream,
} from 'pdf-lib';

/**
 * Independent output PDF structure, metadata, and Flate-decoded content stream inspector.
 * Imports ONLY `pdf-lib` — zero detector, zoning, or protection-policy dependencies.
 */

export interface PdfStructureInspection {
  readonly structuralClean: boolean;
  readonly metadataClean: boolean;
  readonly pageCount: number;
  readonly decodedStreamText: string;
  readonly issues: readonly string[];
}

function extractDecodedPdfStreamText(doc: PDFDocument): { readonly text: string; readonly decodeErrors: number } {
  const parts: string[] = [];
  let decodeErrors = 0;

  const decodeStreamObj = (obj: unknown): void => {
    if (!(obj instanceof PDFRawStream)) return;
    const subtype = obj.dict.get(PDFName.of('Subtype'));
    if (subtype instanceof PDFName && subtype.asString() === '/Image') return;
    try {
      const bytes = decodePDFRawStream(obj).decode();
      let str = '';
      for (let i = 0; i < bytes.length; i += 1) {
        str += String.fromCharCode(bytes[i] ?? 0);
      }
      for (const m of str.matchAll(/<([0-9A-Fa-f]{4,})>/g)) {
        const hex = m[1] ?? '';
        let decoded = '';
        for (let k = 0; k + 1 < hex.length; k += 2) {
          const code = Number.parseInt(hex.slice(k, k + 2), 16);
          if (code >= 0x20 && code <= 0x7e) decoded += String.fromCharCode(code);
        }
        if (decoded.length > 0) parts.push(decoded);
      }
      for (const m of str.matchAll(/\(([^()]{2,})\)/g)) {
        if (m[1] !== undefined) parts.push(m[1]);
      }
    } catch {
      decodeErrors += 1;
    }
  };

  for (let i = 0; i < doc.getPageCount(); i += 1) {
    const page = doc.getPage(i);
    const contents = page.node.Contents();
    if (contents instanceof PDFRawStream) {
      decodeStreamObj(contents);
    } else if (contents instanceof PDFArray) {
      for (let j = 0; j < contents.size(); j += 1) {
        decodeStreamObj(doc.context.lookup(contents.get(j)));
      }
    }
  }
  return { text: parts.join(' '), decodeErrors };
}

export async function inspectPdfStructure(outputPdfBytes: Uint8Array): Promise<PdfStructureInspection> {
  const issues: string[] = [];
  let structuralClean = true;
  let metadataClean = true;

  const doc = await PDFDocument.load(outputPdfBytes, { updateMetadata: false });
  const catalog = doc.catalog;

  for (const key of ['AcroForm', 'OpenAction', 'AA', 'JavaScript', 'JS']) {
    if (catalog.lookup(PDFName.of(key)) !== undefined) {
      structuralClean = false;
      issues.push(`Output PDF catalog contains forbidden key /${key}.`);
    }
  }

  const namesDict = catalog.lookup(PDFName.of('Names'));
  if (namesDict instanceof PDFDict) {
    for (const sub of ['EmbeddedFiles', 'JavaScript']) {
      if (namesDict.lookup(PDFName.of(sub)) !== undefined) {
        structuralClean = false;
        issues.push(`Output PDF Names dictionary contains forbidden /${sub}.`);
      }
    }
  }

  if (catalog.lookup(PDFName.of('Metadata')) !== undefined) {
    metadataClean = false;
    issues.push('Output PDF catalog still carries an XMP /Metadata stream.');
  }

  for (let i = 0; i < doc.getPageCount(); i += 1) {
    const page = doc.getPage(i);
    const annots = page.node.lookup(PDFName.of('Annots'));
    if (annots instanceof PDFArray && annots.size() > 0) {
      structuralClean = false;
      issues.push(`Output PDF page ${i + 1} still contains ${annots.size()} annotation(s).`);
    }
  }

  const infoFields: readonly [string, string | undefined][] = [
    ['Author', doc.getAuthor()],
    ['Title', doc.getTitle()],
    ['Subject', doc.getSubject()],
    ['Creator', doc.getCreator()],
    ['Keywords', doc.getKeywords()],
  ];
  for (const [label, val] of infoFields) {
    if (val !== undefined && val.trim().length > 0) {
      metadataClean = false;
      issues.push(`Output PDF /Info still carries non-empty ${label}.`);
    }
  }
  const producer = doc.getProducer();
  if (producer !== undefined && producer.trim().length > 0 && producer.trim() !== 'tach-redact') {
    metadataClean = false;
    issues.push('Output PDF /Info carries unexpected Producer metadata.');
  }
  if (doc.getCreationDate() !== undefined || doc.getModificationDate() !== undefined) {
    metadataClean = false;
    issues.push('Output PDF /Info still carries CreationDate or ModDate timestamps.');
  }

  const decoded = extractDecodedPdfStreamText(doc);
  if (decoded.decodeErrors > 0) {
    structuralClean = false;
    issues.push(`Output PDF contained ${decoded.decodeErrors} content stream(s) that failed audit decoding.`);
  }

  return {
    structuralClean,
    metadataClean,
    pageCount: doc.getPageCount(),
    decodedStreamText: decoded.text,
    issues,
  };
}
