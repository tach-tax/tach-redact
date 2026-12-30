import { PDFDocument, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { NodeCanvasAdapter } from '../src/cli/canvasAdapter.ts';
import { NodePdfJsAdapter } from '../src/cli/pdfjsAdapter.ts';
import { burnAndRebuildPdf, isOpaqueRedactionBar } from '../src/core/burn.ts';
import { AuditedDocument } from '../src/core/finalize.ts';
import * as core from '../src/core/index.ts';
import type { OcrAdapter, OnnxNerAdapter, PageData, PageToken, PdfExtractorAdapter, RedactionSpan } from '../src/core/types.ts';

import { createCanaryPassMockNer } from './helpers/mockNer.ts';

const pdf = new NodePdfJsAdapter();
const canvas = await NodeCanvasAdapter.create();
const ner: OnnxNerAdapter = createCanaryPassMockNer();
const word = (text: string, x: number, y: number) => ({
  text, confidence: 99, x0: x * 200 / 72, y0: y * 200 / 72,
  x1: (x + 62) * 200 / 72, y1: (y + 10) * 200 / 72,
});
const ocr: OcrAdapter = { recognizePage: async () => [word('Summary', 20, 20)] };

async function fixture(count = 1): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < count; i++) {
    const page = doc.addPage([288, 180]);
    page.drawText('Summary of earnings', { x: 20, y: 150, font, size: 10 });
    page.drawText('SSN: 900-00-1234', { x: 20, y: 110, font, size: 10 });
    page.drawText('$1,250.00', { x: 20, y: 70, font, size: 10 });
    page.drawText('INVISIBLE', { x: 20, y: 40, font, size: 10, opacity: 0 });
  }
  return doc.save();
}

function token(str: string, tokenIndex: number, x: number, y: number): PageToken {
  return { str, tokenIndex, x, y, w: 8, h: 8, fontSize: 8, page: 0, provenance: 'ocr' };
}

function mask(x: number, y: number, w: number, h: number): RedactionSpan {
  return {
    id: `manual-${x}`, page: 0, category: 'NAME', bbox: { x, y, w, h },
    confidence: 1, source: 'manual', tokenIndices: [],
  };
}

describe('Final document and raster ownership', () => {
  it('uses the extended and merged masks after deskew for PDF, TXT and output coordinates', async () => {
    const surface = canvas.createSurface(360, 180);
    // This component crosses the initial right edge at x=52. The nearby token
    // limits snapping, so the component check must extend the mask past it.
    surface.ctx.fillStyle = 'black';
    surface.ctx.fillRect(46, 40, 16, 10);
    const page: PageData = {
      pageIndex: 0, width: 360, height: 180, isImageOnly: true, ocrUsed: true, rawCharCount: 0,
      tokens: [
        token('Extended', 0, 56, 41),
        token('Hull', 1, 109, 53),
        ...Array.from({ length: 16 }, (_, i) => token(`Keep${i}`, i + 2, 20 + 20 * i, 110 + i)),
      ],
    };
    const source: PdfExtractorAdapter = {
      extractPages: async () => [page],
      renderPageToSurface: async () => ({ surface, pageWidth: 360, pageHeight: 180, scale: 1 }),
    };
    const burned = await burnAndRebuildPdf(new Uint8Array(), [page], [
      mask(20, 40, 30, 10), mask(100, 30, 45, 16), mask(136, 39, 30, 25),
    ], [], source, canvas, true);
    expect(burned).not.toHaveProperty('burnedSurfaces');
    expect(burned.burnedSkewByPage.get(0)).toBeCloseTo(-2.9);
    const bars = burned.burnedBarsByPage.get(0)!;
    expect(bars).toHaveLength(2);
    expect(bars[0]!.w).toBeGreaterThan(42);
    expect(bars[1]!.w).toBeGreaterThan(65);
    const survivors = burned.survivingPages[0]!.tokens;
    expect(survivors.map((t) => t.text)).toEqual(page.tokens.slice(2).map((t) => t.str));
    expect(survivors[0]!.rect.y).toBeCloseTo(117.46, 0);
    expect(survivors[0]!.source).toBe('ocr');
    const extracted = (await pdf.extractPages(burned.pdfBytes))[0]!;
    for (const text of [burned.redactedText, extracted.tokens.map((t) => t.str).join(' ')]) {
      expect(text).toContain('Keep0');
      expect(text).not.toMatch(/Extended|Hull/);
      expect(text.match(/\[REDACTED:NAME\]/g)).toHaveLength(2);
    }
  });

  it('exports only audited lines in page order through the browser entry point', async () => {
    const result = await core.redactPdf(await fixture(2), { pdf, canvas, ocr, ner }, { ocrMode: 'never' });
    expect(result.verdict).toBe('verified');
    if (result.verdict !== 'verified') throw new Error('expected verified');
    const { formatAuditedText } = await import('../src/browser/index.ts');
    const text = formatAuditedText(result.audited);
    expect(text.split('\n\n')).toEqual([1, 2].map(n => `Page ${n}\nSummary of earnings\nSSN:\n$1,250.00`));
    expect(text).not.toMatch(/900-00|INVISIBLE/);
    // @ts-expect-error Raw results cannot substitute for an audited document.
    expect(() => formatAuditedText(result)).toThrow(TypeError);
  });

  it('issues a nominal, immutable, allowlisted handle only for verified runs and enforces sealed 3-way withholding', async () => {
    const bytes = await fixture();
    const source: PdfExtractorAdapter = {
      renderPageToSurface: pdf.renderPageToSurface.bind(pdf),
      async extractPages(input) {
        const pages = await pdf.extractPages(input);
        if (input !== bytes) return pages;
        const page = pages[0]!;
        return [{ ...page, tokens: [
          ...page.tokens,
          { ...token('Annotation', 100, 20, 150), provenance: 'annot' },
          { ...token('Occluded', 101, 20, 150), occludedByLaterPaint: true },
        ] }];
      },
    };
    const adapters = { pdf: source, canvas, ocr, ner };
    const result = await core.redactPdf(bytes, adapters, { ocrMode: 'never' });
    expect(result.verdict, JSON.stringify(result.report.assurance)).toBe('verified');
    if (result.verdict !== 'verified') throw new Error('expected verified');
    const handle = result.audited;
    expect(handle).toBeInstanceOf(AuditedDocument);
    expect(core).not.toHaveProperty('finalizeRedaction');
    expect(core).not.toHaveProperty('AuditedDocument');
    // @ts-expect-error The module-private issuance key cannot be reproduced.
    expect(() => new AuditedDocument(Symbol(), handle.pages)).toThrow(TypeError);
    // @ts-expect-error Structural copies do not carry the private brand.
    const copy: core.AuditedDocument = { pages: handle.pages };
    expect(copy).not.toBeInstanceOf(AuditedDocument);
    // Prototype-forged objects pass instanceof but MUST fail the private-field brand check.
    const forged = Object.create(Object.getPrototypeOf(handle), { pages: { value: [] } }) as AuditedDocument;
    expect(AuditedDocument.is(handle)).toBe(true);
    expect(AuditedDocument.pagesOf(handle)).toBe(handle.pages);
    expect(AuditedDocument.is(forged)).toBe(false);
    expect(() => core.formatAuditedText(forged)).toThrow(TypeError);
    expect(() => core.formatAuditedText(copy)).toThrow(TypeError);
    expect(core.formatAuditedText(handle)).not.toMatch(/900-00|Annotation|Occluded|INVISIBLE|REDACTED/);
    expect(() => AuditedDocument.pagesOf(forged)).toThrow(TypeError);
    expect(Object.isFrozen(AuditedDocument)).toBe(true);
    expect(Object.isFrozen(AuditedDocument.prototype)).toBe(true);
    expect(JSON.stringify(handle)).toBe('{}');
    expect(JSON.stringify(handle.pages)).not.toMatch(/900-00|Annotation|Occluded|INVISIBLE|REDACTED/);
    expect(Object.isFrozen(handle.pages)).toBe(true);
    const page = handle.pages[0]!;
    expect(Object.keys(page).sort()).toEqual(['height', 'pageIndex', 'tokens', 'width']);
    expect(page.tokens.some((t) => t.text === '$1,250.00')).toBe(true);
    for (const t of page.tokens) {
      expect(Object.keys(t).sort()).toEqual(['id', 'rect', 'source', 'text']);
      expect(Object.keys(t.rect).sort()).toEqual(['h', 'w', 'x', 'y']);
      expect(Object.isFrozen(t.rect) && Object.isFrozen(t) && Object.isFrozen(page.tokens)).toBe(true);
    }
    // @ts-expect-error REDACT-S4 deletes checkInk from RedactOptions; runtime casts cannot bypass ink checks either.
    const unchecked = await core.redactPdf(bytes, adapters, { ocrMode: 'never', checkInk: false });
    expect(unchecked.verdict).toBe('review');
    expect(unchecked.withheld).toBe(true);
    expect(unchecked).not.toHaveProperty('audited');
    const review = await core.redactPdf(bytes, adapters, { ocrMode: 'never', enableNer: false });
    expect(review.verdict).toBe('review');
    expect(review.withheld).toBe(true);
    expect(review.pdfBytes.byteLength).toBe(0);
    expect(review.redactedText).toBe('');
    expect(review).not.toHaveProperty('audited');
  });

  it('keeps rejected pixel findings blocked and withholds bytes unconditionally', async () => {
    const result = await core.redactPdf(await fixture(), {
      pdf, canvas, ner, ocr: { recognizePage: async () => [word('900-00-9876', 20, 101)] },
    }, { ocrMode: 'never' });
    expect(result.report.selfAudit.pixelReburnCount).toBe(0);
    expect(result.report.selfAudit.residualPixelFindings).toBeGreaterThan(0);
    expect(result.report.rejectedProtectedCount).toBeGreaterThan(0);
    expect(result.verdict).toBe('blocked');
    expect(result.report.assurance.reasons.some((r) => r.code === 'RESIDUAL_PIXEL_FINDING')).toBe(true);
    expect(result.pdfBytes.length).toBe(0);
    expect(result.withheld).toBe(true);
    expect(result).not.toHaveProperty('audited');
  });

  it('keeps ambiguous input blocked after pixel verification and withholds bytes', async () => {
    let checks = 0;
    const result = await core.redactPdf(await fixture(), {
      pdf, canvas, ner,
      ocrEngine: {
        async recognize(_image, _dpi, scope) {
          if (scope === 'fullPage') return { orientation: 0, runs: [word('Earnings', 120, 25)], ambiguousFields: true };
          expect(scope).toBe('sparse');
          return { orientation: 0, runs: [++checks === 1 ? word('900-00-7654', 20, 21) : word('Earnings', 90, 21)] };
        },
        async dispose() {},
      },
    }, { ocrMode: 'always' });

    expect(result.verdict).toBe('blocked');
    expect(result.report.assurance.reasons.some(r => r.code === 'AMBIGUOUS_OCR_FIELD')).toBe(true);
    expect(result.report.selfAudit.pixelVerificationRun).toBe(true);
    expect(checks).toBe(1);
    expect(result.report.selfAudit.pixelReburnCount).toBe(0);
    expect(result.report.selfAudit.residualPixelFindings).toBe(1);
    expect(result.pdfBytes.length).toBe(0);
    expect(result.withheld).toBe(true);
    expect(result).not.toHaveProperty('audited');
  });

  it('keeps a vetoed finding when another finding was repaired on the same page', async () => {
    let calls = 0;
    const result = await core.redactPdf(await fixture(), { pdf, canvas, ner, ocr: {
      recognizePage: async () => ++calls === 1
        ? [word('900-00-9876', 20, 101), word('900-00-7654', 20, 21)]
        : [word('Earnings', 90, 21)],
    } }, { ocrMode: 'never' });
    expect(calls).toBe(2);
    expect(result.report.selfAudit.pixelReburnCount).toBe(1);
    expect(result.report.selfAudit.residualPixelFindings).toBe(1);
    expect(result.report.assurance.level).toBe('blocked');
    expect(result).not.toHaveProperty('audited');
  });

  it('counts a masked protected amount once even when it also disappears from the text layer', async () => {
    const bytes = await fixture();
    const doc = await PDFDocument.load(bytes);
    doc.getPage(0).drawText('$1,250.00', { x: 160, y: 70, size: 10 });
    const result = await core.redactPdf(await doc.save(), { pdf, canvas, ner, ocr }, {
      ocrMode: 'never', manualBoxes: [mask(18, 98, 55, 15)],
    });
    const audit = result.report.selfAudit;
    expect(audit.protectedTokensExpected).toBe(2);
    expect(audit.protectedTokensPreserved).toBe(1);
    expect(audit.issues.some((message) => message.includes('visually occluded'))).toBe(true);
    expect(result.report.assurance.level).toBe('review');
    expect(result).not.toHaveProperty('audited');
  });

  it('checks redacted values in plain text even if PDF font conversion would omit them', async () => {
    const bytes = await fixture();
    const burned = await burnAndRebuildPdf(
      bytes, await pdf.extractPages(bytes), [mask(15, 55, 120, 18)], [], pdf, canvas, true,
    );
    const insp = await core.inspectOutputDocument(burned.pdfBytes, false, pdf);
    const audit = core.reconcileOutputAudit(
      insp, [{ ...mask(10, 10, 30, 12), value: '東京太郎' }], [],
      { redactedText: '東京太郎', pixelVerificationRun: true, visualBarsVerified: true, barStraddleClean: true },
    );
    expect(audit.residualPatternCount).toBe(0);
    expect(audit.leakedValueCount).toBe(1);
    expect(audit.verdict).toBe('fail');
  });

  it('only releases the last candidate after a successful re-burn, with review required', async () => {
    let calls = 0;
    const result = await core.redactPdf(await fixture(), { pdf, canvas, ner, ocr: {
      recognizePage: async () => [++calls === 1 ? word('900-00-9876', 20, 21) : word('Earnings', 90, 21)],
    } }, { ocrMode: 'never' });
    expect(calls).toBe(2);
    expect(result.report.selfAudit.residualPixelFindings).toBe(0);
    expect(result.report.assurance.level).toBe('review');
    expect(result.report.assurance.reasons.some((r) => r.code === 'OUTPUT_PIXEL_REBURN')).toBe(true);
    expect(result.redactedText).not.toContain('Summary');
    expect(result).not.toHaveProperty('audited');
  });

  it('requires every painted pixel to be opaque black even when given a label', () => {
    const surface = canvas.createSurface(120, 40);
    surface.drawRedactionBar(5, 7, 100, 24, '[NAME]');
    const rgba = surface.ctx.getImageData(5, 7, 100, 24).data;
    expect(rgba.every((v, i) => v === (i % 4 === 3 ? 255 : 0))).toBe(true);
    expect(isOpaqueRedactionBar(surface, 5, 7, 100, 24)).toBe(true);
    surface.ctx.fillStyle = 'white';
    surface.ctx.fillRect(49, 17, 1, 1);
    expect(isOpaqueRedactionBar(surface, 5, 7, 100, 24)).toBe(false);
    expect(isOpaqueRedactionBar(surface, 5, 7, 100, 24, 0, surface.readLuma(), true)).toBe(false);
    surface.dispose();
  });

  it('releases each input, burn and verification surface before rendering the next page', async () => {
    const events: string[] = [];
    let live = 0;
    const tracked: PdfExtractorAdapter = {
      extractPages: pdf.extractPages.bind(pdf),
      async renderPageToSurface(...args) {
        expect(live).toBe(0);
        const rendered = await pdf.renderPageToSurface(...args);
        const surface = rendered.surface;
        const dispose = surface.dispose!.bind(surface);
        live++;
        surface.dispose = () => {
          events.push(`${args[2]}-${args[1]}`);
          live--;
          dispose();
        };
        return rendered;
      },
    };
    const result = await core.redactPdf(await fixture(3), { pdf: tracked, canvas, ocr, ner }, { ocrMode: 'never' });
    expect(result.report.selfAudit.visualBarsVerified).toBe(true);
    expect(live).toBe(0);
    expect(events).toEqual([144, 300, 200].flatMap((dpi) => [0, 1, 2].map((n) => `${dpi}-${n}`)));
    await expect(core.redactPdf(await fixture(), { pdf: tracked, canvas, ocr: {
      recognizePage: async () => { throw new Error('verification interrupted'); },
    } }, { ocrMode: 'never' })).rejects.toThrow('verification interrupted');
    expect(live).toBe(0);
  });
});
