import { degrees, PDFDocument, setCharacterSpacing, setWordSpacing, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { NodeCanvasAdapter } from '../src/cli/canvasAdapter.ts';
import { NodePdfJsAdapter } from '../src/cli/pdfjsAdapter.ts';
import {
  UnigramTokenizer,
  asRasterBBox,
  burnAndRebuildPdf,
  safePaddedBar,
  componentsStraddling,
  splitRawTextItemsToWordTokens,
  detectNerSpans,
  detectPatternSpans,
  detectProtectedSpans,
  detectSpatialSpans,
  locateRange,
  propagateDocumentWide,
  redactPdf,
} from '../src/core/index.ts';
import { sensitiveEnvelope } from '../src/core/textGeometry.ts';
import type { OnnxNerAdapter, PageData, PageToken } from '../src/core/types.ts';

const pdf = new NodePdfJsAdapter();
const canvas = await NodeCanvasAdapter.create();
const ner: OnnxNerAdapter = {
  tokenizerJson: JSON.stringify({ model: { vocab: [] } }),
  async run({ seqLen }) {
    return { seqLen, numLabels: 1, logits: new Float32Array(seqLen) };
  },
};
const ocr = { recognizePage: async () => [
  { text: 'Summary', confidence: 99, x0: 40, y0: 30, x1: 160, y1: 60 },
] };

describe('Adjacent identifiers and amounts', () => {
  it('burns just the SSN and preserves the dollar amount in pixels, PDF, TXT and audited tokens', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Courier);
    const page = doc.addPage([288, 180]);
    page.drawText('Summary of earnings', { x: 20, y: 150, font, size: 10 });
    page.drawText('SSN:000-00-1234$85,000', { x: 20, y: 110, font, size: 10 });
    const bytes = await doc.save();
    const result = await redactPdf(bytes, { pdf, canvas, ner, ocr }, { ocrMode: 'never' });
    expect(result.verdict, JSON.stringify(result.report.assurance)).toBe('verified');
    if (result.verdict !== 'verified') throw new Error('expected verified');
    expect(result.report.selfAudit.protectedTokensPreserved).toBe(1);
    const extracted = (await pdf.extractPages(result.pdfBytes))[0]!;
    const tokens = result.audited.pages[0]!.tokens;
    expect(new Set(tokens.map(t => t.id)).size).toBe(tokens.length);
    for (const text of [result.redactedText, extracted.tokens.map(t => t.str).join(' '), tokens.map(t => t.text).join(' ')]) {
      expect(text).toContain('$85,000');
      expect(text).toContain('SSN:');
      expect(text.replace('$85,000', '')).not.toMatch(/\d/);
    }
    // Courier at 10pt has a 6pt advance. Compare every column to the original ink.
    async function pixels(input: Uint8Array) {
      const { surface } = await pdf.renderPageToSurface(input, 0, 300, 4096, canvas);
      try {
        return surface.readLuma!();
      } finally {
        surface.dispose?.();
      }
    }
    const before = await pixels(bytes);
    const after = await pixels(result.pdfBytes);
    for (let y = 263; y < 291; y++) {
      const row = y * after.width;
      expect(after.data.slice(row + 184, row + 458).every(p => p < 60)).toBe(true);
      for (let x = 459; x < 633; x++) {
        expect(Math.abs(after.data[row + x]! - before.data[row + x]!), String([x, y])).toBeLessThan(100);
      }
    }
  });
});

function fixture(...words: string[]): PageData {
  let x = 10;
  const tokens: PageToken[] = words.map((str, tokenIndex) => {
    const token = { page: 0, tokenIndex, str, x, y: 20, w: str.length * 10, h: 10, fontSize: 10 };
    x += token.w + 5;
    return token;
  });
  return { pageIndex: 0, width: 500, height: 200, tokens, rawCharCount: 60, isImageOnly: false, ocrUsed: false };
}

describe('locateRange', () => {
  it.each([
    [0, 20, 20, 20, 10],
    [90, 10, 30, 10, 20],
    [180, 40, 20, 20, 10],
    [270, 10, 50, 10, 20],
  ])('follows reading direction at %i degrees', (angleDeg, x, y, w, h) => {
    const base = fixture('ABCDEF').tokens[0]!;
    const token = { ...base, angleDeg, ...(angleDeg % 180 ? { w: 10, h: 60 } : {}) };
    const result = locateRange({ tokens: [token] }, { tokenIndex: 0, start: 1, end: 3 });
    expect(result.value).toBe('BC');
    expect(result.bbox.x).toBeCloseTo(x);
    expect(result.bbox.y).toBeCloseTo(y);
    expect(result.bbox.w).toBeCloseTo(w);
    expect(result.bbox.h).toBeCloseTo(h);
  });

  it('expands partial UTF-16 offsets to grapheme boundaries and honors aligned glyph boxes', () => {
    const token = { ...fixture('A😀e\u0301B').tokens[0]!, w: 40, recognitionConfidence: 99 };
    const range = { tokenIndex: 0, start: 2, end: 4 };
    expect(locateRange({ tokens: [token] }, range)).toMatchObject({
      bbox: { x: 20, y: 20, w: 20, h: 10 }, value: '😀e\u0301', quality: 'estimated',
      textRange: [{ tokenIndex: 0, start: 1, end: 5 }],
    });
    const bbox = { x: 14.25, y: 20, w: 31.5, h: 9 };
    const characters = [{ start: 1, end: 5, bbox, uncertaintyPt: 0.75 }];
    expect(locateRange({ tokens: [{ ...token, characters }] }, range)).toMatchObject({
      bbox, quality: 'aligned', uncertaintyPt: 0.75,
    });
    expect(() => locateRange({ tokens: [token] }, { ...range, end: 7 })).toThrow(RangeError);
  });

  it('keeps offsets on both ends of a multi-token match', () => {
    const page = fixture('SSN:000', '00', '1234$85,000');
    const span = detectPatternSpans(page, { redactEin: false })[0]!;
    expect(span.textRange).toEqual([
      { tokenIndex: 0, start: 4, end: 7 },
      { tokenIndex: 1, start: 0, end: 2 },
      { tokenIndex: 2, start: 0, end: 4 },
    ]);
    expect(locateRange(page, span.textRange!).value).toBe('000 00 1234');
    expect(detectProtectedSpans(page).find(p => p.kind === 'DOLLAR')?.bbox.x).toBeCloseTo(150);
  });

  it('selects only the ZIP+4 suffix, including when it shares a token with the ZIP', () => {
    const page = fixture('Denver,', 'CO', '80301-4455');
    const span = detectPatternSpans(page, { redactEin: false }).find(s => s.anchorLabel === 'zip_plus4_suffix');
    expect(span).toMatchObject({ textRange: [{ tokenIndex: 2, start: 5, end: 10 }], value: '-4455',
      bbox: { x: 160, y: 20, w: 50, h: 10 } });
  });

  it('propagates a repeated identifier inside another token without selecting the amount', () => {
    const source = fixture('SSN:000-00-1234$85,000');
    const page = fixture('ID:000-00-1234/000-00-1234$12.34');
    const seed = detectPatternSpans(source, { redactEin: false });
    const found = propagateDocumentWide([{ ...page, pageIndex: 1 }], seed);
    expect(found[0]).toMatchObject({ textRange: [{ tokenIndex: 0, start: 3, end: 14 }], value: '000-00-1234' });
    expect(found[1]).toMatchObject({ textRange: [{ tokenIndex: 0, start: 15, end: 26 }], value: '000-00-1234' });
  });
});

it('uses native glyph advances when label and digits have different widths', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([288, 180]).drawText('SSN:000-00-1234$85,000', { x: 20, y: 110, font, size: 10 });
  const page = (await pdf.extractPages(await doc.save()))[0]!;
  const [ssn] = detectPatternSpans(page, { redactEin: false });
  expect(ssn!.bbox.x).toBeCloseTo(20 + font.widthOfTextAtSize('SSN:', 10));
  expect(ssn!.bbox.w).toBeCloseTo(font.widthOfTextAtSize('000-00-1234', 10));
});

it('preserves two distinct SSN matches within one token through deduplication and burn', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Courier);
  const page = doc.addPage([288, 180]);
  page.drawText('Summary of earnings', { x: 20, y: 150, font, size: 10 });
  page.drawText('000-00-1234/000-00-5678$85,000', { x: 20, y: 110, font, size: 10 });
  const result = await redactPdf(await doc.save(), { pdf, canvas, ner, ocr }, { ocrMode: 'never' });
  expect(result.report.countsByCategory.SSN).toBe(2);
  expect(result.redactedText).toContain('$85,000');
  expect(result.redactedText).not.toMatch(/1234|5678/);
});

it('keeps a spatial SSN anchor from swallowing a label or neighboring amount', () => {
  const page = fixture("Employee's", 'SSN:', '000-00-1234$85,000');
  const span = detectSpatialSpans(page, { redactEin: false }).find(s => s.category === 'SSN');
  expect(span).toMatchObject({ value: '000-00-1234', textRange: [{ tokenIndex: 2, start: 0, end: 11 }] });
});

it('uses the tokenizer entity offsets for NER across partially matched words', async () => {
  const page = fixture('Label:Jane', 'Doe$85,000');
  const tokenizerJson = JSON.stringify({ model: { vocab: [
    ['<s>', 0], ['▁Label:', 0], ['</s>', 0], ['<unk>', 0], ['Jane', 0], ['▁Doe', 0], ['$85,000', 0],
  ] } });
  const adapter: OnnxNerAdapter = {
    tokenizerJson,
    async run({ seqLen, inputIds }) {
      const logits = new Float32Array(seqLen * 5);
      inputIds.forEach((id, i) => { logits[i * 5 + (id === 4n ? 1 : id === 5n ? 2 : 0)] = 10; });
      return { logits, seqLen, numLabels: 5 };
    },
  };
  const spans = await detectNerSpans(page, adapter, new UnigramTokenizer(tokenizerJson));
  expect(spans[0]).toMatchObject({ value: 'Jane Doe', textRange: [
    { tokenIndex: 0, start: 6, end: 10 }, { tokenIndex: 1, start: 0, end: 3 },
  ] });
});

it('clips surviving geometry to final pixel edges and withholds an amount if another bar covers a digit', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Courier);
  doc.addPage([288, 180]).drawText('SSN:000-00-1234$85,000', { x: 20, y: 110, font, size: 10 });
  const bytes = await doc.save();
  const pages = await pdf.extractPages(bytes);
  const source = pages[0]!;
  const spans = detectPatternSpans(source, { redactEin: false });
  const protectedSpans = detectProtectedSpans(source);
  const burned = await burnAndRebuildPdf(bytes, pages, spans, protectedSpans, pdf, canvas, true);
  const bar = burned.burnedBarsByPage.get(0)![0]!;
  const amount = burned.survivingPages[0]!.tokens.find(t => t.text === '$85,000')!;
  expect(amount.rect.x).toBeGreaterThanOrEqual(bar.x + bar.w - 1e-8);
  const additional = await burnAndRebuildPdf(bytes, pages, [...spans, {
    id: 'box', page: 0, source: 'manual', category: 'NAME', tokenIndices: [], confidence: 1,
    bbox: { x: 118, y: 62, w: 3, h: 9 },
  }], protectedSpans, pdf, canvas, true);
  expect(additional.redactedText).not.toContain('$85,000');
  expect(additional.visuallyOccludedProtectedCount).toBe(1);
});

it('does not verify a connected glyph that straddles the sensitive and protected ranges', async () => {
  const base = fixture('SSN:000-00-1234$85,000');
  const page = { ...base, tokens: base.tokens.map(t => ({ ...t,
    characters: Array.from(t.str, (_, start) => ({
      start, end: start + 1, bbox: { x: 10 + start * 10, y: 20, w: 10, h: 10 },
    })),
  })) };
  const surface = canvas.createSurface(500, 200);
  surface.ctx.fillStyle = 'black';
  surface.ctx.fillRect(155, 20, 10, 9);
  const burned = await burnAndRebuildPdf(new Uint8Array(), [page],
    detectPatternSpans(page, { redactEin: false }), detectProtectedSpans(page), {
      async extractPages() { return [page]; },
      async renderPageToSurface() { return { surface, scale: 1, pageWidth: 500, pageHeight: 200 }; },
    }, canvas, false);
  expect(burned.barStraddleClean).toBe(false);
});

it.each([90, 180, 270])('keeps a tight amount and ZIP prefix after a %i degree PDF rotation', async angle => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Courier);
  const page = doc.addPage([288, 180]);
  page.drawText('SSN:000-00-1234$85,000', { x: 20, y: 110, font, size: 10 });
  page.drawText('Denver, CO 80301-4455', { x: 20, y: 70, font, size: 10 });
  page.setRotation(degrees(angle));
  const bytes = await doc.save();
  const result = await redactPdf(bytes, { pdf, canvas, ner, ocr }, { ocrMode: 'never' });
  expect(result.verdict, JSON.stringify(result.report.selfAudit)).toBe('verified');
  if (result.verdict !== 'verified') throw new Error('expected verified');
  const output = (await pdf.extractPages(result.pdfBytes))[0]!;
  for (const text of [result.redactedText, output.tokens.map(t => t.str).join(' '),
    result.audited.pages[0]!.tokens.map(t => t.text).join(' ')]) {
    expect(text).toContain('$85,000');
    expect(text).toContain('80301');
    expect(text).not.toMatch(/4455|1234/);
  }
});

it('places an estimated OCR suffix after the fifth digit on a skewed proportional-font scan', () => {
  const page = fixture('CO', '80301-4455');
  const zip = { ...page.tokens[1]!, x: 129.6, w: 52.56, provenance: 'ocr' as const };
  const result = locateRange({ tokens: [zip] }, { tokenIndex: 1, start: 5, end: 10 });
  // The fifth digit reaches the right edge of pixel 434 on the 200 dpi scan.
  expect(Math.floor(result.bbox.x * 200 / 72)).toBe(435);
  expect(result.quality).toBe('estimated');
});

it.each([['▁Label:', 'Jane'], ['▁Label:Ja', 'ne']])(
  'widens NER pieces after %s before propagation and burning', async (label, firstPiece) => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Courier);
    doc.addPage([288, 180]).drawText('Label:Jane Quillfeather$85,000', { x: 20, y: 110, font, size: 10 });
    const bytes = await doc.save();
    const [page] = await pdf.extractPages(bytes);
    const tokenizerJson = JSON.stringify({ model: { vocab: [
      ['<s>', 0], [label, 0], ['</s>', 0], ['<unk>', 0], [firstPiece, 0], ['▁Quill', 0],
      ['feather', 0], ['$85,000', 0],
    ] } });
    const spans = await detectNerSpans(page!, {
      tokenizerJson,
      async run({ seqLen, inputIds }) {
        const logits = new Float32Array(seqLen * 5);
        inputIds.forEach((id, i) => { logits[i * 5 + (id === 4n ? 1 : id === 5n ? 2 : 0)] = 10; });
        return { logits, seqLen, numLabels: 5 };
      },
    }, new UnigramTokenizer(tokenizerJson));
    expect(spans[0]).toMatchObject({ value: 'Jane Quillfeather', textRange: [
      { tokenIndex: 0, start: 6, end: 10 }, { tokenIndex: 1, start: 0, end: 12 },
    ] });
    const repeat = { ...fixture('Jane', 'Quillfeather'), pageIndex: 1 };
    expect(propagateDocumentWide([repeat], spans)[0]?.value).toBe('Jane Quillfeather');
    const burned = await burnAndRebuildPdf(bytes, [page!], spans, detectProtectedSpans(page!), pdf, canvas, true);
    const bar = burned.burnedBarsByPage.get(0)![0]!;
    expect(bar.x + bar.w).toBeGreaterThanOrEqual(158);
    for (const text of [burned.redactedText, burned.survivingPages[0]!.tokens.map(t => t.text).join(' '),
      (await pdf.extractPages(burned.pdfBytes))[0]!.tokens.map(t => t.str).join(' ')]) {
      expect(text).not.toMatch(/Jane|Quill|feather/);
      expect(text).toContain('Label:');
      expect(text).toContain('$85,000');
    }
  },
);

it('covers a separated edge digit and flags the adjacent protected amount for review on estimated OCR', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Courier);
  const page = doc.addPage([288, 180]);
  page.drawText('Summary of earnings', { x: 20, y: 150, font, size: 10 });
  page.drawText('SSN:000-00-1234$85,000', { x: 20, y: 110, font, size: 10 });
  const bytes = await doc.save();
  const pages = await pdf.extractPages(bytes);
  const source = pages[0]!;
  const tokens = source.tokens.map(t => {
    if (!t.str.startsWith('SSN:')) return t;
    const { characters, ...rest } = t;
    // Move the estimated right edge into the gap before the final digit.
    return { ...rest, provenance: 'ocr' as const, x: 14, estimatedCharacters: true };
  });
  const estimated = { ...source, tokens };
  const spans = detectPatternSpans(estimated, { redactEin: false });
  const burned = await burnAndRebuildPdf(bytes, [estimated], spans, detectProtectedSpans(estimated), pdf, canvas, true);
  const bar = burned.burnedBarsByPage.get(0)![0]!;
  expect(bar.x + bar.w).toBeGreaterThanOrEqual(146);
  expect(burned.redactedText).not.toMatch(/1234|85,000/);
  expect(burned.visuallyOccludedProtectedCount).toBe(1);
  expect(spans[0]).toMatchObject({ quality: 'estimated', value: '000-00-1234' });
  expect(locateRange(estimated, spans[0]!.textRange!).uncertaintyPt).toBeGreaterThanOrEqual(6);
  const result = await redactPdf(bytes, { canvas, ner, pdf: {
    extractPages: async data => data === bytes
      ? [{ ...source, tokens: [], isImageOnly: true, rawCharCount: 0 }] : pdf.extractPages(data),
    renderPageToSurface: pdf.renderPageToSurface.bind(pdf),
  }, ocrEngine: {
    async recognize(input, _dpi, scope) {
      const scale = input.width / 288;
      return { orientation: 0, runs: scope === 'fullPage' ? tokens.map(t => ({
        text: t.str, confidence: 99, x0: t.x * scale, y0: t.y * scale,
        x1: (t.x + t.w) * scale, y1: (t.y + t.h) * scale,
      })) : await ocr.recognizePage() };
    },
    async dispose() {},
  } }, { ocrMode: 'always' });
  expect(result.verdict, JSON.stringify(result.report.assurance)).toBe('review');
  if (result.verdict !== 'review') throw new Error('expected review');
  expect(result.privacyUncertain).toBe(false);
  expect(result.report.assurance.reasons.map(r => r.code)).toContain('PROTECTED_TOKEN_DROPPED');
  expect(result).not.toHaveProperty('audited');
  // At 300 DPI the last digit spans x=433..458. Check the encoded PDF.
  const { surface } = await pdf.renderPageToSurface(result.pdfBytes, 0, 300, 4096, canvas);
  try {
    expect(surface.sampleInkRatio(434, 263, 24, 28)).toBe(1);
  } finally {
    surface.dispose?.();
  }
});

it('keeps untouched embedded amounts verbatim in PDF, text and audited tokens', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([288, 180]);
  page.drawText('Total:$85,000', { x: 20, y: 150, size: 10 });
  page.drawText('SSN:000-00-1234', { x: 20, y: 110, size: 10 });
  const result = await redactPdf(await doc.save(), { pdf, canvas, ner, ocr }, { ocrMode: 'never' });
  expect(result.verdict, JSON.stringify(result.report.assurance)).toBe('verified');
  if (result.verdict !== 'verified') throw new Error('expected verified');
  expect(result.redactedText).toContain('Total:$85,000');
  expect(result.audited.pages[0]!.tokens.map(t => t.text)).toContain('Total:$85,000');
  expect((await pdf.extractPages(result.pdfBytes))[0]!.tokens.map(t => t.str)).toContain('Total:$85,000');
  expect(result.report.selfAudit.protectedTokensPreserved).toBe(1);
});

it('checks the reading axis even for one-glyph bars narrower than the font height', () => {
  const mask = new Uint8Array(40 * 40);
  for (let y = 14; y < 22; y++) mask.fill(1, y * 40 + 11, y * 40 + 21);
  const bar = asRasterBBox({ x: 15, y: 10, w: 5, h: 16 });
  expect(componentsStraddling(mask, 40, 40, bar, 1, 1)).toHaveLength(1);
  expect(componentsStraddling(mask, 40, 40, bar, 1, 1, 90)).toHaveLength(0);
});

it('rejects inconsistent native advances even if the glyph strings match', () => {
  const str = 'A123';
  const [token] = splitRawTextItemsToWordTokens([{
    str, x: 10, y: 10, w: 30, h: 10, fontSize: 10, provenance: 'text',
    glyphs: Array.from(str, text => ({ text, advance: 6 })),
  }], 0);
  expect(token).toMatchObject({ estimatedCharacters: true, uncertaintyPt: 7.5 });
  expect(locateRange({ tokens: [token!] }, { tokenIndex: 0, start: 1, end: 4 }).quality).toBe('estimated');
});

it('uses measured PDF character spacing and falls back when word spacing splits the operator', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Courier);
  const page = doc.addPage([288, 180]);
  page.pushOperators(setCharacterSpacing(0.2));
  page.drawText('SSN:000-00-1234$85,000', { x: 20, y: 110, font, size: 10 });
  page.pushOperators(setWordSpacing(1));
  page.drawText('A BCD', { x: 20, y: 60, font, size: 10 });
  const [source] = await pdf.extractPages(await doc.save());
  const [span] = detectPatternSpans(source!, { redactEin: false });
  expect(span!.bbox.x).toBeCloseTo(44.8, 5);
  expect(span!.bbox.w).toBeCloseTo(68.2, 5);
  expect(span).toMatchObject({ quality: 'aligned', uncertaintyPt: 0 });
  const split = source!.tokens.find(t => t.str === 'BCD')!;
  expect(split.estimatedCharacters).toBe(true);
  expect(split.uncertaintyPt).toBeGreaterThanOrEqual(6);
});

it('does not pad estimated outer token edges across a word gap into a neighboring protected date', async () => {
  const ssnToken = {
    str: 'SSN:000-00-1234', tokenIndex: 0, page: 0, x: 20, y: 40, w: 79.5, h: 10,
    fontSize: 10, provenance: 'ocr' as const, uncertaintyPt: 5.3,
  };
  const dateToken = {
    str: '12/31/2024', tokenIndex: 1, page: 0, x: 102.5, y: 40, w: 50, h: 10,
    fontSize: 10, provenance: 'ocr' as const,
  };
  const page: PageData = {
    pageIndex: 0, width: 288, height: 180, isImageOnly: true, ocrUsed: true, rawCharCount: 0,
    tokens: [ssnToken, dateToken],
  };
  const [span] = detectPatternSpans(page, { redactEin: false });
  expect(span).toBeDefined();
  const protectedSpans = detectProtectedSpans(page);
  expect(protectedSpans.some(p => p.tokenIndices.includes(1))).toBe(true);
  const env = sensitiveEnvelope(span!, new Map([[0, ssnToken], [1, dateToken]]), protectedSpans);
  // Outer right edge of SSN:000-00-1234 stays at 99.5pt, leaving the 3pt gap to 102.5pt intact.
  expect(env.x + env.w).toBeLessThanOrEqual(ssnToken.x + ssnToken.w + 1e-6);
  expect(env.x + env.w).toBeLessThan(dateToken.x);
});

it('falls back to the unwidened NER range when widening pulls in a glued digit', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Courier);
  doc.addPage([288, 180]).drawText('Jane Quillfeather1', { x: 20, y: 110, font, size: 10 });
  const [page] = await pdf.extractPages(await doc.save());
  const tokenizerJson = JSON.stringify({ model: { vocab: [
    ['<s>', 0], ['</s>', 0], ['<unk>', 0], ['▁Jane', 0], ['▁Quillfeather', 0], ['1', 0],
  ] } });
  const spans = await detectNerSpans(page!, {
    tokenizerJson,
    async run({ seqLen, inputIds }) {
      const logits = new Float32Array(seqLen * 5);
      inputIds.forEach((id, i) => { logits[i * 5 + (id === 3n ? 1 : id === 4n ? 2 : 0)] = 10; });
      return { logits, seqLen, numLabels: 5 };
    },
  }, new UnigramTokenizer(tokenizerJson));
  expect(spans).toHaveLength(1);
  expect(spans[0]!.value).toBe('Jane Quillfeather');
});

it('keeps lateral SSN padding when a diagonal neighbor is already clear vertically', () => {
  const span = {
    id: 'id', page: 0, category: 'SSN', source: 'pattern', confidence: 1, tokenIndices: [],
    bbox: { x: 23.48, y: 162.21, w: 48.51, h: 8.17 },
  } as const;
  const neighbor = { x: 18, y: 171.36, w: 5.4, h: 1.8 };
  const bar = safePaddedBar(span, 432, 360, [
    { page: 0, kind: 'DOLLAR', label: 'amount', tokenIndices: [], bbox: neighbor },
  ], 2, new Map());
  expect(bar.x).toBeCloseTo(span.bbox.x - 2);
  expect(bar.y + bar.h).toBeLessThan(neighbor.y);
});

it.each(['#757575', '#757576'])('preserves every burned scan sample for %s', async color => {
  const page = { ...fixture(), width: 72, height: 72, isImageOnly: true };
  const source = canvas.createSurface(200, 200);
  source.ctx.fillStyle = color;
  source.ctx.fillRect(10, 20, 153, 87);
  const expected = source.readRgba();
  const burned = await burnAndRebuildPdf(new Uint8Array(), [page], [], [], {
    async extractPages() { return [page]; },
    async renderPageToSurface() {
      return { surface: source, scale: 200 / 72, pageWidth: 72, pageHeight: 72 };
    },
  }, canvas, true);
  const { surface } = await pdf.renderPageToSurface(burned.pdfBytes, 0, 200, 4096, canvas);
  try {
    const actual = surface.readRgba!();
    expect(actual.length).toBe(expected.length);
    expect(actual.every((sample, i) => sample === expected[i])).toBe(true);
  } finally {
    surface.dispose?.();
  }
});
