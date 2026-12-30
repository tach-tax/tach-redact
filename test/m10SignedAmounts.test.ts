import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { createNodeAdapters } from '../src/cli/index.ts';
import { extractPageAmountReads, reconcileDisplayedAmounts } from '../src/core/displayedAmount.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import { prepareAuditedDocument } from '../src/core/prepare.ts';
import type { PageData } from '../src/core/types.ts';

async function buildForm8949NativePdf(opts: {
  readonly signStyle: 'attached' | 'detached' | 'paren';
  readonly gapPt?: number;
  readonly signGray?: number;
}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const draw = (text: string, x: number, y: number, size = 10, gray = 0): void => {
    page.drawText(text, { x, y: 792 - y, size, font, color: rgb(gray, gray, gray) });
  };
  draw('Form 8949 Sales and Other Dispositions of Capital Assets 2025', 40, 42, 11);
  draw('Taxpayer name: ALEXANDER J VANCE', 40, 74, 10);
  draw('SSN: 900-00-1234', 340, 74, 10);
  draw('Home address: 742 EVERGREEN TERRACE', 40, 96, 10);
  draw('SAN FRANCISCO, CA 94105', 40, 112, 10);

  draw('Proceeds', 220, 170, 9);
  draw('Cost basis', 320, 170, 9);
  draw('Gain or loss', 420, 170, 9);

  draw('$5,000.00', 220, 192, 10);
  draw('$6,250.00', 320, 192, 10);
  const gray = opts.signGray ?? 0;
  if (opts.signStyle === 'attached') {
    draw('-$1,250.00', 420, 192, 10, gray);
  } else if (opts.signStyle === 'paren') {
    draw('($1,250.00)', 420, 192, 10, gray);
  } else {
    const gap = opts.gapPt ?? 12;
    draw('-', 420 - gap, 192, 10, gray);
    draw('$1,250.00', 420, 192, 10, 0);
  }
  return new Uint8Array(await doc.save());
}

async function buildForm8949ScanPdf(dpi: number, gapPt: number): Promise<Uint8Array> {
  const pageW = 612;
  const pageH = 792;
  const scale = dpi / 72;
  const canvas = createCanvas(Math.round(pageW * scale), Math.round(pageH * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000000';
  const draw = (text: string, xPt: number, yPt: number, sizePt = 10): void => {
    ctx.font = `${Math.round(sizePt * scale)}px DejaVu Sans`;
    ctx.fillText(text, Math.round(xPt * scale), Math.round(yPt * scale));
  };

  draw('Form 8949 Sales and Other Dispositions of Capital Assets 2025', 40, 52, 11);
  draw('Taxpayer name: ALEXANDER J VANCE', 40, 86, 10);
  draw('SSN: 900-00-1234', 340, 86, 10);
  draw('Home address: 742 EVERGREEN TERRACE', 40, 108, 10);
  draw('SAN FRANCISCO, CA 94105', 40, 126, 10);

  draw('Proceeds', 200, 180, 10);
  draw('Cost basis', 310, 180, 10);
  draw('Gain or loss', 420, 180, 10);

  draw('$5,000.00', 200, 206, 10);
  draw('$6,250.00', 310, 206, 10);
  // Solid black detached minus sign at gapPt to the left of $1,250.00 (P0-01 Skeptic repro!)
  draw('-', 436 - gapPt, 206, 10);
  draw('$1,250.00', 436, 206, 10);

  const doc = await PDFDocument.create();
  const page = doc.addPage([pageW, pageH]);
  const img = await doc.embedPng(canvas.toBuffer('image/png'));
  page.drawImage(img, { x: 0, y: 0, width: pageW, height: pageH });
  return new Uint8Array(await doc.save());
}

async function buildFilledWidget1099DivPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const draw = (text: string, x: number, y: number, size = 10): void => {
    page.drawText(text, { x, y: 792 - y, size, font, color: rgb(0, 0, 0) });
  };
  draw('Form 1099-DIV Dividends and Distributions 2025', 40, 44, 12);
  draw("PAYER'S name", 40, 80, 8);
  draw('Fidelity Brokerage Services LLC', 40, 96, 10);
  draw("PAYER'S TIN", 300, 80, 8);
  draw('04-3523567', 300, 96, 10);
  draw("RECIPIENT'S name", 40, 134, 8);
  draw('MARIA ELENA VASQUEZ', 40, 150, 11);
  draw('418 CEDAR CREEK ROAD', 40, 166, 10);
  draw('AUSTIN, TX 78701', 40, 182, 10);
  draw("RECIPIENT'S TIN", 300, 134, 8);
  draw('666-12-3456', 300, 150, 11);
  draw('1a Total ordinary dividends', 40, 224, 9);
  draw('1b Qualified dividends', 40, 254, 9);
  draw('7 Foreign tax paid', 40, 284, 9);

  const form = doc.getForm();
  const f1a = form.createTextField('box_1a');
  f1a.setText('$4,820.50');
  f1a.addToPage(page, { x: 220, y: 792 - 230, width: 100, height: 18 });

  const f1b = form.createTextField('box_1b');
  f1b.setText('$3,910.00');
  f1b.addToPage(page, { x: 220, y: 792 - 260, width: 100, height: 18 });

  const f7 = form.createTextField('box_7');
  f7.setText('$142.30');
  f7.addToPage(page, { x: 220, y: 792 - 290, width: 100, height: 18 });

  form.updateFieldAppearances(font);
  return new Uint8Array(await doc.save());
}

describe('M10 Fuzzer 2 (REDACT-S2): Signed DisplayedAmount polarity & filled PDF widgets', () => {
  it('P0-01 native detached & faint minus signs NEVER flip -$1,250.00 to verified +$1,250.00', async () => {
    const managed = await createNodeAdapters({
      enableNer: true,
      ocrMode: 'auto',
      ocrEngine: 'paddle',
      variant: 'tiny',
      verifyOutputPixels: true,
    });
    try {
      const variants = [
        { name: 'faint_detached_0.94_gap12', bytes: await buildForm8949NativePdf({ signStyle: 'detached', gapPt: 12, signGray: 0.94 }) },
        { name: 'black_detached_gap16', bytes: await buildForm8949NativePdf({ signStyle: 'detached', gapPt: 16, signGray: 0 }) },
        { name: 'black_detached_gap8', bytes: await buildForm8949NativePdf({ signStyle: 'detached', gapPt: 8, signGray: 0 }) },
        { name: 'attached_minus', bytes: await buildForm8949NativePdf({ signStyle: 'attached', signGray: 0 }) },
        { name: 'parens_loss', bytes: await buildForm8949NativePdf({ signStyle: 'paren', signGray: 0 }) },
      ];

      for (const v of variants) {
        const res = await redactPdf(v.bytes, managed.adapters, {
          enableNer: true,
          ocrMode: 'auto',
          verifyOutputPixels: true,
        });
        if (res.verdict === 'verified') {
          const prepared = await prepareAuditedDocument(res.audited, v.name);
          const allText = `${res.auditedText}\n${prepared.figureLines.map((f) => f.text).join('\n')}`;
          const hasNegative1250 = /(?:-\s*\$1,250\.00|\(\$1,250\.00\))/.test(allText);
          expect(
            hasNegative1250,
            `${v.name}: verified Form 8949 flipped -$1,250.00 to positive! auditedText=${res.auditedText}`,
          ).toBe(true);
        }
      }
    } finally {
      await managed.dispose();
    }
  }, 120_000);

  it('P0-01 scanned Form 8949 across 150/200/300 DPI and 4/8/16pt gaps NEVER flips -$1,250.00 to verified +$1,250.00', async () => {
    const managed = await createNodeAdapters({
      enableNer: true,
      ocrMode: 'auto',
      ocrEngine: 'paddle',
      variant: 'tiny',
      verifyOutputPixels: true,
    });
    try {
      for (const dpi of [150, 200, 300] as const) {
        for (const gapPt of [4, 8, 16] as const) {
          const bytes = await buildForm8949ScanPdf(dpi, gapPt);
          const res = await redactPdf(bytes, managed.adapters, {
            enableNer: true,
            ocrMode: 'auto',
            verifyOutputPixels: true,
          });
          if (res.verdict === 'verified') {
            const hasNegative = /(?:-\s*\$1,250\.00|\(\$1,250\.00\))/.test(res.auditedText);
            expect(
              hasNegative,
              `Scan ${dpi}DPI gap=${gapPt}pt verified with positive +$1,250.00 instead of -$1,250.00! auditedText=${res.auditedText}`,
            ).toBe(true);
          }
        }
      }
    } finally {
      await managed.dispose();
    }
  }, 180_000);

  it('P1-03: --ocr never on filled PDF financial widgets NEVER silently returns verified 0/0', async () => {
    const managed = await createNodeAdapters({
      enableNer: true,
      ocrMode: 'never',
      ocrEngine: 'tesseract',
      verifyOutputPixels: true,
    });
    try {
      const bytes = await buildFilledWidget1099DivPdf();
      const res = await redactPdf(bytes, managed.adapters, {
        enableNer: true,
        ocrMode: 'never',
        verifyOutputPixels: true,
      });
      expect(res.verdict, 'Filled financial widgets under --ocr never MUST NOT silently verify 0/0').not.toBe('verified');
      expect(res.report.selfAudit.protectedTokensExpected ?? 0).toBeGreaterThanOrEqual(3);
      expect(res.report.selfAudit.protectedTokensPreserved).toBe(0);
    } finally {
      await managed.dispose();
    }
  }, 60_000);

  it('Round-1 regressions: swapped signs 20pt apart (Astra P0-3), gray-0.94 minus (Astra P0-4), and Social security tax + drawn minus (Opus P0-4)', async () => {
    // 1. Astra P0-3: +$100.00 at y=100 and -$100.00 at y=120 trade signs -> MUST report 2 sign_mismatches!
    const inPage: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$100.00', x: 200, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '-$100.00', x: 200, y: 120, w: 44, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
      ],
    };
    const swappedOutPage: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '-$100.00', x: 200, y: 100, w: 44, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '$100.00', x: 200, y: 120, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
      ],
    };
    const recon = reconcileDisplayedAmounts(
      extractPageAmountReads(inPage),
      extractPageAmountReads(swappedOutPage),
      new Set(),
    );
    expect(recon.preserved).toBe(0);
    expect(recon.mismatches.filter((m) => m.reason === 'sign_mismatch')).toHaveLength(2);

    // 2. Opus P0-4 & Astra P0-4: "4 Social security tax withheld" + faint/drawn minus + "1,620.00" MUST NOT verify positive!
    const managed = await createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'tesseract', verifyOutputPixels: true });
    try {
      const doc = await PDFDocument.create();
      const page = doc.addPage([612, 792]);
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const draw = (t: string, x: number, y: number, sz = 10, g = 0) =>
        page.drawText(t, { x, y: 792 - y, size: sz, font, color: rgb(g, g, g) });
      draw('Form W-2 Wage and Tax Statement 2025', 40, 42, 12);
      draw("a Employee's social security number: 900-00-1234", 40, 80);
      draw("e Employee's name: ALEXANDER J VANCE", 40, 100);
      draw('742 EVERGREEN TERRACE', 40, 116);
      draw('SAN FRANCISCO, CA 94105', 40, 132);
      draw('4 Social security tax withheld', 40, 180);
      // Faint gray-0.94 drawn minus right before "1,620.00" (no '$' sign!)
      page.drawRectangle({ x: 222, y: 792 - 177, width: 7, height: 1.5, color: rgb(0.94, 0.94, 0.94) });
      draw('1,620.00', 236, 180);
      const res = await redactPdf(new Uint8Array(await doc.save()), managed.adapters, {
        enableNer: true,
        ocrMode: 'auto',
        verifyOutputPixels: true,
      });
      expect(res.verdict, 'Drawn/faint gray-0.94 minus after Social security tax MUST NOT verify positive!').not.toBe('verified');
      expect(res.report.assurance.reasons.some((r) => r.code === 'UNRESOLVED_AMOUNT_SIGN')).toBe(true);
    } finally {
      await managed.dispose();
    }
  }, 60_000);
});
