import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { createNodeAdapters } from '../src/cli/index.ts';
import { buildSignZoneLumaContext, extractPageAmountReads, extractSurvivingAmountReads, parseMoneyToken, reconcileDisplayedAmounts } from '../src/core/displayedAmount.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import { prepareAuditedDocument } from '../src/core/prepare.ts';
import type { PageData, PageToken } from '../src/core/types.ts';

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

  it('Round-2 regressions: exclusive sign ownership (Codex P0-4), boxed-grid border noise (Codex P0-5), swapped magnitudes (Codex P0-6) & wide/unpaired sign marks (Opus P1-3)', async () => {
    // 1. Codex P0-4: "$100.00" (10pt) "-" (2pt) "$20.00" -> +10000 and -2000 (NEVER double-claim '-')!
    const twoAmtLine: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$100.00', x: 100, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '-', x: 150, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '$20.00', x: 156, y: 100, w: 34, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
      ],
    };
    const twoReads = extractPageAmountReads(twoAmtLine);
    expect(twoReads).toHaveLength(2);
    expect(twoReads[0]?.kind === 'amount' ? twoReads[0].amount.cents : null).toBe(10000);
    expect(twoReads[1]?.kind === 'amount' ? twoReads[1].amount.cents : null).toBe(-2000);

    // Reverse spacing: "$100.00" (1pt) "-" (12pt) "$20.00" -> -10000 and +2000 (exclusive ownership!)
    const trailLine: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$100.00', x: 100, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '-', x: 141, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '$20.00', x: 157, y: 100, w: 34, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
      ],
    };
    const trailReads = extractPageAmountReads(trailLine);
    expect(trailReads[0]?.kind === 'amount' ? trailReads[0].amount.cents : null).toBe(-10000);
    expect(trailReads[1]?.kind === 'amount' ? trailReads[1].amount.cents : null).toBe(2000);

    // 2. Codex P0-5: Solid black minus inside tightly boxed grid cell MUST still trigger unexplained_sign_ink!
    const w = 300, h = 100;
    const data = new Uint8Array(w * h).fill(255);
    // Vertical grid border at x=82 (full height y=10..80) + horizontal cell borders at y=30 and y=42!
    for (let y = 10; y <= 80; y += 1) data[y * w + 82] = 0;
    for (let x = 20; x <= 260; x += 1) { data[30 * w + x] = 0; data[42 * w + x] = 0; }
    // Solid black minus dash at x=90..97, y=35..36 (inside the sign zone left of "$1,250.00" at x=100, y=30, h=12)
    for (let y = 35; y <= 36; y += 1) for (let x = 90; x <= 97; x += 1) data[y * w + x] = 0;
    const lumaCtx = buildSignZoneLumaContext({ data, width: w, height: h }, 1, 1, w, h, 0);
    const boxedPage: PageData = {
      pageIndex: 0, width: w, height: h, rawCharCount: 10, isImageOnly: false, ocrUsed: false,
      tokens: [{ str: '$1,250.00', x: 100, y: 30, w: 50, h: 12, fontSize: 10, page: 0, tokenIndex: 0 }],
    };
    const boxedReads = extractPageAmountReads(boxedPage, lumaCtx);
    expect(boxedReads[0]?.kind).toBe('unresolvedSign');

    // 3. Codex P0-6: +$100 (y=100, h=14) and -$200 (y=120, h=14) swapped to +$200 (y=100) and -$100 (y=120) -> 0 preserved, 2 mismatches!
    const swapIn: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$100.00', x: 200, y: 100, w: 40, h: 14, fontSize: 12, page: 0, tokenIndex: 0 },
        { str: '-$200.00', x: 200, y: 120, w: 44, h: 14, fontSize: 12, page: 0, tokenIndex: 1 },
      ],
    };
    const swapOut: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$200.00', x: 200, y: 100, w: 40, h: 14, fontSize: 12, page: 0, tokenIndex: 0 },
        { str: '-$100.00', x: 200, y: 120, w: 44, h: 14, fontSize: 12, page: 0, tokenIndex: 1 },
      ],
    };
    const swapRecon = reconcileDisplayedAmounts(extractPageAmountReads(swapIn), extractPageAmountReads(swapOut), new Set());
    expect(swapRecon.preserved).toBe(0);
    expect(swapRecon.mismatches).toHaveLength(2);

    // 4. Opus P1-3: Wide-gap '-' (40pt), wide-gap '-$' (40pt), unclosed '( 912.40', and '(912.40' -> unresolvedSign (ambiguous_sign_mark)!
    const ambigCases: readonly PageToken[][] = [
      [{ str: '-', x: 100, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 0 }, { str: '912.40', x: 144, y: 100, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: 1 }],
      [{ str: '-$', x: 100, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 0 }, { str: '912.40', x: 150, y: 100, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: 1 }],
      [{ str: '(', x: 100, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 0 }, { str: '912.40', x: 108, y: 100, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: 1 }],
      [{ str: '(912.40', x: 100, y: 100, w: 36, h: 10, fontSize: 10, page: 0, tokenIndex: 0 }],
    ];
    for (const toks of ambigCases) {
      const pg: PageData = { pageIndex: 0, width: 612, height: 792, rawCharCount: 10, isImageOnly: false, ocrUsed: false, tokens: toks };
      const r = extractPageAmountReads(pg);
      expect(r, `Expected unresolvedSign for ${toks.map((t) => t.str).join(' ')}`).toHaveLength(1);
      expect(r[0]?.kind).toBe('unresolvedSign');
      if (r[0]?.kind === 'unresolvedSign') expect(r[0].reason).toBe('ambiguous_sign_mark');
    }

    // Round-3 strict regressions (Opus P0-1, Opus P1-1, Codex P0-5, Codex P0-6, Codex P0-7):
    // 5. Opus P0-1: '(' [66pt gap] '1,250.00' ')' AND 'Adjusted' '(' '1,250.00' ')' -> unresolvedSign (NEVER +125000)!
    const wideParenPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '(', x: 100, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '1,250.00', x: 170, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: ')', x: 212, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
      ],
    };
    expect(extractPageAmountReads(wideParenPg)[0]?.kind).toBe('unresolvedSign');

    const adjustedParenPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'Adjusted', x: 40, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '(', x: 82, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '1,250.00', x: 120, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: ')', x: 162, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      ],
    };
    expect(extractPageAmountReads(adjustedParenPg)[0]?.kind).toBe('unresolvedSign');

    // 6. Opus P1-1: split "( 1,250.00)" where ')' is attached to digits -> valid -125000 (NEVER silently dropped)!
    const splitCloseParenPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 15, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '(', x: 100, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '1,250.00)', x: 108, y: 100, w: 44, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
      ],
    };
    const splitCloseReads = extractPageAmountReads(splitCloseParenPg);
    expect(splitCloseReads).toHaveLength(1);
    expect(splitCloseReads[0]?.kind === 'amount' ? splitCloseReads[0].amount.cents : null).toBe(-125000);

    // 7. Codex P0-5: "$100.00" (10pt) "-" (2pt) "$" (2pt) "20.00" -> [+10000, -2000]!
    const detachedDollarLine: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$100.00', x: 100, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '-', x: 150, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '$', x: 156, y: 100, w: 5, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: '20.00', x: 163, y: 100, w: 28, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      ],
    };
    const ddReads = extractPageAmountReads(detachedDollarLine);
    expect(ddReads[0]?.kind === 'amount' ? ddReads[0].amount.cents : null).toBe(10000);
    expect(ddReads[1]?.kind === 'amount' ? ddReads[1].amount.cents : null).toBe(-2000);

    // 8. Codex P0-6: black minus ink BETWEEN detached '$' (x84..89) and '1,250.00' (x100..150) -> unresolvedSign!
    const innerGapPage: PageData = {
      pageIndex: 0, width: w, height: h, rawCharCount: 10, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$', x: 84, y: 30, w: 5, h: 12, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '1,250.00', x: 100, y: 30, w: 50, h: 12, fontSize: 10, page: 0, tokenIndex: 1 },
      ],
    };
    expect(extractPageAmountReads(innerGapPage, lumaCtx)[0]?.kind).toBe('unresolvedSign');

    // 9. Codex P0-7: detached '-' at x=170 moves between two $100.00 rows 12pt apart (y=100, y=112) -> 0 preserved, 2 sign_mismatches!
    const moveMinusIn: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '-', x: 170, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '$100.00', x: 200, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '$100.00', x: 200, y: 112, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
      ],
    };
    const moveMinusOut: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$100.00', x: 200, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '-', x: 170, y: 112, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '$100.00', x: 200, y: 112, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
      ],
    };
    const moveRecon = reconcileDisplayedAmounts(extractPageAmountReads(moveMinusIn), extractPageAmountReads(moveMinusOut), new Set());
    expect(moveRecon.preserved).toBe(0);
    expect(moveRecon.mismatches.filter((m) => m.reason === 'sign_mismatch')).toHaveLength(2);

    // Round-4 strict regressions (Codex P0-4, P0-5, P1-2, P1-3):
    // 10. Codex P0-4: "$100.00 - $ [19pt] 20.00" -> [+10000, -2000] (NEVER steal '-' onto $100.00)!
    const wideDollarLine: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$100.00', x: 100, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '-', x: 150, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '$', x: 156, y: 100, w: 5, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: '20.00', x: 180, y: 100, w: 28, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      ],
    };
    const wdReads = extractPageAmountReads(wideDollarLine);
    expect(wdReads[0]?.kind === 'amount' ? wdReads[0].amount.cents : null).toBe(10000);
    expect(wdReads[1]?.kind === 'amount' ? wdReads[1].amount.cents : null).toBe(-2000);

    // 11. Codex P0-5: "Adjusted ( 1,250.00" with distant ')' (21pt) OR no ')' -> unresolvedSign!
    const adjDistantClose: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'Adjusted', x: 40, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '(', x: 82, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '1,250.00', x: 120, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: ')', x: 181, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      ],
    };
    expect(extractPageAmountReads(adjDistantClose)[0]?.kind).toBe('unresolvedSign');
    const adjNoClose: PageData = { ...adjDistantClose, tokens: adjDistantClose.tokens.slice(0, 3) };
    expect(extractPageAmountReads(adjNoClose)[0]?.kind).toBe('unresolvedSign');

    // 12. Codex P1-2: Wide-gap '$' at x=50, black minus at x=60..67, '1,250.00' at x=100 -> unresolvedSign!
    const wideInkData = new Uint8Array(w * h).fill(255);
    for (let y = 35; y <= 36; y += 1) for (let x = 60; x <= 67; x += 1) wideInkData[y * w + x] = 0;
    const wideInkCtx = buildSignZoneLumaContext({ data: wideInkData, width: w, height: h }, 1, 1, w, h, 0);
    const wideGapDollarPg: PageData = {
      pageIndex: 0, width: w, height: h, rawCharCount: 10, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$', x: 50, y: 30, w: 5, h: 12, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '1,250.00', x: 100, y: 30, w: 50, h: 12, fontSize: 10, page: 0, tokenIndex: 1 },
      ],
    };
    expect(extractPageAmountReads(wideGapDollarPg, wideInkCtx)[0]?.kind).toBe('unresolvedSign');

    // 13. Codex P1-3: Output unresolvedSign at (192,100) blocks borrowing adjacent row $100.00 at (200,112)!
    const blkIn: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 10, isImageOnly: false, ocrUsed: false,
      tokens: [{ str: '$100.00', x: 200, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 0 }],
    };
    const blkOut: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '(', x: 192, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '$100.00', x: 200, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '$100.00', x: 200, y: 112, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
      ],
    };
    const blkRecon = reconcileDisplayedAmounts(extractPageAmountReads(blkIn), extractPageAmountReads(blkOut), new Set());
    expect(blkRecon.preserved).toBe(0);
    expect(blkRecon.mismatches).toHaveLength(1);

    // Round-5 regressions (Opus P1, Codex P0-4, Codex P1-2, Opus P2 #1):
    // 14. "- $ [40pt] 1,250.00", "-$ [60pt] 1,250.00", and "$100.00 - $ [33pt] 20.00" -> unresolvedSign (NEVER positive)!
    const wideMinusDollarPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '-', x: 100, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '$', x: 106, y: 100, w: 5, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '1,250.00', x: 151, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
      ],
    };
    expect(extractPageAmountReads(wideMinusDollarPg)[0]?.kind).toBe('unresolvedSign');

    const wideCombinedMinusDollarPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '-$', x: 100, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '1,250.00', x: 170, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
      ],
    };
    expect(extractPageAmountReads(wideCombinedMinusDollarPg)[0]?.kind).toBe('unresolvedSign');

    const gap33DollarLine: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$100.00', x: 100, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '-', x: 150, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '$', x: 156, y: 100, w: 5, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: '20.00', x: 194, y: 100, w: 28, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      ],
    };
    const gap33Reads = extractPageAmountReads(gap33DollarLine);
    expect(gap33Reads[0]?.kind === 'amount' ? gap33Reads[0].amount.cents : null).toBe(10000);
    expect(gap33Reads[1]?.kind).toBe('unresolvedSign');

    // 15. Distant '(' at x=140 or x=90 still blocks borrowing adjacent row via UnresolvedSignAmount.coreBBox!
    for (const parenX of [140, 90] as const) {
      const distOut: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: '(', x: parenX, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: '$100.00', x: 200, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '$100.00', x: 200, y: 112, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        ],
      };
      const distRecon = reconcileDisplayedAmounts(extractPageAmountReads(blkIn), extractPageAmountReads(distOut), new Set());
      expect(distRecon.preserved, `Distant '(' at x=${parenX} borrowed adjacent row!`).toBe(0);
      expect(distRecon.mismatches).toHaveLength(1);
    }

    // Round-6 & Round-7 regressions (Opus P1-1 & Codex P0-1 & P1-2):
    // "Loss -$ [gap] 1,250.00", "Loss $− [15pt] 1,250.00", and "Loss - [11..40pt] 1,250.00" NEVER read positive!
    for (const signTok of ['-$', '$\u2212'] as const) {
      for (const gap of [15, 24, 40, 60] as const) {
        const labeledMinusDollar: PageData = {
          pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false,
          tokens: [
            { str: 'Loss', x: 76, y: 100, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
            { str: signTok, x: 100, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
            { str: '1,250.00', x: 110 + gap, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          ],
        };
        const lr = extractPageAmountReads(labeledMinusDollar);
        expect(lr).toHaveLength(1);
        if (gap <= 26) {
          expect(lr[0]?.kind === 'amount' ? lr[0].amount.cents : null, `${signTok} gap=${gap}pt must be -125000`).toBe(-125000);
        } else {
          expect(lr[0]?.kind, `${signTok} gap=${gap}pt must be unresolvedSign`).toBe('unresolvedSign');
        }
      }
    }
    for (const gap of [11, 20, 40] as const) {
      const bareMinusAfterWord: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Loss', x: 76, y: 100, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: '-', x: 100, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '1,250.00', x: 104 + gap, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        ],
      };
      expect(extractPageAmountReads(bareMinusAfterWord)[0]?.kind, `Loss - gap=${gap}pt must be unresolvedSign`).toBe('unresolvedSign');
    }

    // Round-8 Codex P1-2: Unrecognized drawn trailing minus ink at x=154..161 (luma 240) right after "$1,250.00" (x=100..150) -> unresolvedSign!
    const trailData = new Uint8Array(w * h).fill(255);
    for (let y = 35; y <= 36; y += 1) for (let x = 154; x <= 161; x += 1) trailData[y * w + x] = 240;
    const trailLumaCtx = buildSignZoneLumaContext({ data: trailData, width: w, height: h }, 1, 1, w, h, 0);
    const trailPage: PageData = {
      pageIndex: 0, width: w, height: h, rawCharCount: 10, isImageOnly: false, ocrUsed: false,
      tokens: [{ str: '$1,250.00', x: 100, y: 30, w: 50, h: 12, fontSize: 10, page: 0, tokenIndex: 0 }],
    };
    const trailInkReads = extractPageAmountReads(trailPage, trailLumaCtx);
    expect(trailInkReads).toHaveLength(1);
    expect(trailInkReads[0]?.kind).toBe('unresolvedSign');
    if (trailInkReads[0]?.kind === 'unresolvedSign') expect(trailInkReads[0].reason).toBe('unexplained_sign_ink');

    // Round-9 Codex P0-1, P1-4, P1-6:
    // 1. Cross-box detached minus: "$85,000.00" (8pt) "-" (16pt) "$500.00" -> +8500000 and -50000 (NEVER flips both boxes)!
    const crossBoxMinusPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$85,000.00', x: 240, y: 204, w: 52, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '-', x: 300, y: 204, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '$500.00', x: 320, y: 204, w: 38, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
      ],
    };
    const crossBoxReads = extractPageAmountReads(crossBoxMinusPg);
    expect(crossBoxReads).toHaveLength(2);
    expect(crossBoxReads[0]?.kind === 'amount' ? crossBoxReads[0].amount.cents : null).toBe(8500000);
    expect(crossBoxReads[1]?.kind === 'amount' ? crossBoxReads[1].amount.cents : null).toBe(-50000);

    // 2. Detached trailing '-' at 16pt gap with no following amount -> unresolvedSign (NEVER silently positive)!
    const wideTrailMinusPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 15, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$1,250.00', x: 100, y: 30, w: 50, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '-', x: 166, y: 30, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
      ],
    };
    expect(extractPageAmountReads(wideTrailMinusPg)[0]?.kind).toBe('unresolvedSign');

    // 3. Accounting negative formats round-trip cleanly through canonical text & parseMoneyToken!
    for (const rawFmt of ['$-1,250.00', '$(1,250.00)', '$1,250.00-'] as const) {
      const fmtPg: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 15, isImageOnly: false, ocrUsed: false,
        tokens: [{ str: rawFmt, x: 100, y: 30, w: 50, h: 10, fontSize: 10, page: 0, tokenIndex: 0 }],
      };
      const fr = extractPageAmountReads(fmtPg)[0];
      expect(fr?.kind).toBe('amount');
      if (fr?.kind === 'amount') {
        expect(fr.amount.cents).toBe(-125000);
        const rt = parseMoneyToken(fr.amount.text);
        expect(rt?.inlineSign, `Canonical text "${fr.amount.text}" for "${rawFmt}" must round-trip!`).toBe('negative');
        expect(rt?.magnitudeCents).toBe(125000);
      }
    }

    // Round-10 & Round-11 regressions (Codex P0-1, P0-2, P1-1 & Opus P2 #2):
    // 1. Detached '-' before already-signed "($500.00)" or "(500.00)" -> unresolvedSign (NEVER silently positive AND never flips dash placeholder)!
    const beforeSignedPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$85,000.00', x: 230, y: 204, w: 52, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '-', x: 288, y: 204, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '($500.00)', x: 300, y: 204, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
      ],
    };
    const bsReads = extractPageAmountReads(beforeSignedPg);
    expect(bsReads).toHaveLength(2);
    expect(bsReads[0]?.kind).toBe('unresolvedSign');
    expect(bsReads[1]?.kind === 'amount' ? bsReads[1].amount.cents : null).toBe(-50000);

    // 2. Codex P0-2: Detached Unicode figure dash U+2012 "‒" before "$1,250.00" -> -125000 (NEVER +125000)!
    const figDashPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 12, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '\u2012', x: 92, y: 30, w: 5, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '$1,250.00', x: 100, y: 30, w: 50, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
      ],
    };
    const fdReads = extractPageAmountReads(figDashPg);
    expect(fdReads[0]?.kind === 'amount' ? fdReads[0].amount.cents : null).toBe(-125000);

    // 3. Codex P1-1 & P0-1: Drawn trailing 5x1pt black minus stroke at 16pt gap — upright AND rotated 90°/270° -> unresolvedSign!
    const w2 = 400, h2 = 160;
    const d2 = new Uint8Array(w2 * h2).fill(255);
    for (let y = 69; y <= 70; y += 1) for (let x = 332; x <= 341; x += 1) d2[y * w2 + x] = 0;
    const luma2x = buildSignZoneLumaContext({ data: d2, width: w2, height: h2 }, 2, 2, 200, 80, 0);
    const drawnTrail16Pg: PageData = {
      pageIndex: 0, width: 200, height: 80, rawCharCount: 10, isImageOnly: false, ocrUsed: false,
      tokens: [{ str: '$1,250.00', x: 100, y: 30, w: 50, h: 10, fontSize: 10, page: 0, tokenIndex: 0 }],
    };
    expect(extractPageAmountReads(drawnTrail16Pg, luma2x)[0]?.kind).toBe('unresolvedSign');

    // Rotated 90° scan: raster 160x400 (scale 2, unrotated page 80x200), black vertical stroke x=69..70, y=58..67!
    const rw90 = 160, rh90 = 400;
    const d90 = new Uint8Array(rw90 * rh90).fill(255);
    for (let y = 58; y <= 67; y += 1) for (let x = 69; x <= 70; x += 1) d90[y * rw90 + x] = 0;
    const luma90 = buildSignZoneLumaContext({ data: d90, width: rw90, height: rh90 }, 2, 2, 80, 200, 90);
    expect(extractPageAmountReads(drawnTrail16Pg, luma90)[0]?.kind).toBe('unresolvedSign');

    // Rotated 270° scan: raster 160x400 (scale 2, unrotated page 80x200), black vertical stroke x=89..90, y=332..341!
    const d270 = new Uint8Array(rw90 * rh90).fill(255);
    for (let y = 332; y <= 341; y += 1) for (let x = 89; x <= 90; x += 1) d270[y * rw90 + x] = 0;
    const luma270 = buildSignZoneLumaContext({ data: d270, width: rw90, height: rh90 }, 2, 2, 80, 200, 270);
    expect(extractPageAmountReads(drawnTrail16Pg, luma270)[0]?.kind).toBe('unresolvedSign');

    // Round-12 Opus #4 + Codex P0-1: Normal-spaced "12,000.00 - (500.00)" AND split-paren "$85,000.00 - ( $500.00 )" -> unresolvedSign!
    const normSpacedDashPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '12,000.00', x: 100, y: 100, w: 45, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '-', x: 147.8, y: 100, w: 3.3, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '(500.00)', x: 153.9, y: 100, w: 38, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
      ],
    };
    expect(extractPageAmountReads(normSpacedDashPg)[0]?.kind).toBe('unresolvedSign');

    const splitParenAfterDashPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$85,000.00', x: 100, y: 100, w: 50, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '-', x: 158, y: 100, w: 5, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '(', x: 171, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: '$500.00', x: 175, y: 100, w: 36, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        { str: ')', x: 211, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
      ],
    };
    expect(extractPageAmountReads(splitParenAfterDashPg)[0]?.kind).toBe('unresolvedSign');

    // Round-12 Opus #5 + Codex P0-2: Rotated 90°/270° faint luma 200 minus WITH black vertical grid rule at x=60 / x=80 -> unresolvedSign!
    const d90Rule = new Uint8Array(rw90 * rh90).fill(255);
    for (let y = 0; y < rh90; y += 1) d90Rule[y * rw90 + 60] = 0;
    for (let y = 58; y <= 67; y += 1) for (let x = 69; x <= 70; x += 1) d90Rule[y * rw90 + x] = 200;
    const luma90Rule = buildSignZoneLumaContext({ data: d90Rule, width: rw90, height: rh90 }, 2, 2, 80, 200, 90);
    expect(extractPageAmountReads(drawnTrail16Pg, luma90Rule)[0]?.kind).toBe('unresolvedSign');

    const d270Rule = new Uint8Array(rw90 * rh90).fill(255);
    for (let y = 0; y < rh90; y += 1) d270Rule[y * rw90 + 80] = 0;
    for (let y = 332; y <= 341; y += 1) for (let x = 89; x <= 90; x += 1) d270Rule[y * rw90 + x] = 200;
    const luma270Rule = buildSignZoneLumaContext({ data: d270Rule, width: rw90, height: rh90 }, 2, 2, 80, 200, 270);
    expect(extractPageAmountReads(drawnTrail16Pg, luma270Rule)[0]?.kind).toBe('unresolvedSign');

    // Round-13 & Round-14: 3-token unified lookahead ($ (500.00 ), $( 500.00 ), ( $ 500.00 ), ($500.00 ), -$ 500.00, - 500.00)!
    for (const [label, extraToks] of [
      ['$85,000.00 - ( $ 500.00 )', [
        { str: '(', x: 168, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: '$', x: 174, y: 100, w: 6, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        { str: '500.00', x: 184, y: 100, w: 30, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
        { str: ')', x: 216, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
      ]],
      ['$85,000.00 - ($500.00 )', [
        { str: '($500.00', x: 168, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: ')', x: 212, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      ]],
      ['$85,000.00 - $ (500.00)', [
        { str: '$', x: 168, y: 100, w: 6, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: '(500.00)', x: 176, y: 100, w: 38, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      ]],
      ['$85,000.00 - $ (500.00 )', [
        { str: '$', x: 168, y: 100, w: 6, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: '(500.00', x: 176, y: 100, w: 34, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        { str: ')', x: 212, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
      ]],
      ['$85,000.00 - $( 500.00 )', [
        { str: '$(', x: 168, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: '500.00', x: 180, y: 100, w: 30, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        { str: ')', x: 212, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
      ]],
      ['$85,000.00 - -$ 500.00', [
        { str: '-$', x: 168, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: '500.00', x: 182, y: 100, w: 30, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      ]],
      ['$85,000.00 - - 500.00', [
        { str: '-', x: 168, y: 100, w: 5, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: '500.00', x: 178, y: 100, w: 30, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      ]],
    ] as const) {
      const pg: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 30, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: '$85,000.00', x: 100, y: 100, w: 50, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: '-', x: 158, y: 100, w: 5, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          ...extraToks,
        ],
      };
      const rr = extractPageAmountReads(pg);
      expect(rr, `${label} MUST produce 2 reads`).toHaveLength(2);
      expect(rr[0]?.kind, `${label} MUST emit unresolvedSign for $85,000.00`).toBe('unresolvedSign');
      expect(rr[1]?.kind === 'amount' ? rr[1].amount.cents : null, `${label} MUST parse second amount as -50000`).toBe(-50000);
    }

    // Split "$ (500.00 )" attaches '$' into glyphs AND canonical signed text "($500.00)"!
    const splitDollarParenPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$', x: 100, y: 100, w: 6, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '(500.00', x: 108, y: 100, w: 34, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: ')', x: 144, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
      ],
    };
    const sdpRead = extractPageAmountReads(splitDollarParenPg)[0];
    expect(sdpRead?.kind === 'amount' ? sdpRead.amount.cents : null).toBe(-50000);
    expect(sdpRead?.kind === 'amount' ? sdpRead.amount.glyphs : []).toContain('0:0');
    expect(sdpRead?.kind === 'amount' ? sdpRead.amount.text : null).toBe('($500.00)');

    // Detached "$ -500.00" canonical text MUST be "-$500.00" (never "-$-500.00")!
    const detachedDollarNegPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 15, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$', x: 100, y: 100, w: 6, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '-500.00', x: 112, y: 100, w: 34, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
      ],
    };
    const ddnRead = extractPageAmountReads(detachedDollarNegPg)[0];
    expect(ddnRead?.kind === 'amount' ? ddnRead.amount.cents : null).toBe(-50000);
    expect(ddnRead?.kind === 'amount' ? ddnRead.amount.text : null).toBe('-$500.00');

    // Detached '$' + bare integer ("$85,000.00 - $ 500" AND wide-gap "$85,000.00 - $ [40pt] 500"): lookahead and extraction agree!
    const detachedDollarIntPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 24, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$85,000.00', x: 40, y: 100, w: 50, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '-', x: 100, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '$', x: 108, y: 100, w: 6, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: '500', x: 118, y: 100, w: 18, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      ],
    };
    const ddiReads = extractPageAmountReads(detachedDollarIntPg);
    expect(ddiReads).toHaveLength(2);
    expect(ddiReads[0]?.kind === 'amount' ? ddiReads[0].amount.cents : null).toBe(8500000);
    expect(ddiReads[1]?.kind === 'amount' ? ddiReads[1].amount.cents : null).toBe(-50000);

    const wideDollarIntPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 24, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$85,000.00', x: 40, y: 100, w: 50, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '-', x: 100, y: 100, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '$', x: 108, y: 100, w: 6, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: '500', x: 154, y: 100, w: 18, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      ],
    };
    const wdiReads = extractPageAmountReads(wideDollarIntPg);
    expect(wdiReads).toHaveLength(2);
    expect(wdiReads[0]?.kind === 'amount' ? wdiReads[0].amount.cents : null).toBe(8500000);
    expect(wdiReads[1]?.kind).toBe('unresolvedSign');

    // Geometry-derived metric parity: tok.h=14, fontSize=10 produces IDENTICAL sign ownership & glyphs in BOTH audit and extractSurvivingAmountReads!
    const metricParityToks: PageData['tokens'] = [
      { str: '$85,000.00', x: 40, y: 100, w: 56, h: 14, fontSize: 10, page: 0, tokenIndex: 0 },
      { str: '-', x: 101, y: 100, w: 4, h: 14, fontSize: 10, page: 0, tokenIndex: 1 },
      { str: '$1,250.00', x: 121, y: 100, w: 46, h: 14, fontSize: 10, page: 0, tokenIndex: 2 },
    ];
    const mpAudit = extractPageAmountReads({ pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false, tokens: metricParityToks });
    const mpSurv = extractSurvivingAmountReads(
      metricParityToks.map((t) => ({ id: t.tokenIndex, text: t.str, rect: { x: t.x, y: t.y, w: t.w, h: t.h }, source: 'text' as const })),
      0, 612, 792,
    );
    expect(mpAudit.map((r) => (r.kind === 'amount' ? r.amount.cents : null))).toEqual([-8500000, 125000]);
    expect(mpSurv.map((r) => (r.kind === 'amount' ? r.read.cents : null))).toEqual([-8500000, 125000]);
    expect(mpSurv.map((r) => (r.kind === 'amount' ? r.read.glyphs : []))).toEqual(mpAudit.map((r) => (r.kind === 'amount' ? r.amount.glyphs : [])));

    // Round-14 Opus P0 #1 + Codex P0-5: Trailing '-' before prose words NEVER silently flips positive!
    // Hugging dash ("$1,250.00 -" [2.8pt] "Adjusted" [12pt]) -> -125000; symmetric ("$1,250.00 - CR", "- USD", "- Regular") -> unresolvedSign!
    const hugAdjustedPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$1,250.00', x: 100, y: 100, w: 45, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '-', x: 147.8, y: 100, w: 3.3, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: 'Adjusted', x: 163.1, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
      ],
    };
    const hugReads = extractPageAmountReads(hugAdjustedPg);
    expect(hugReads[0]?.kind === 'amount' ? hugReads[0].amount.cents : null).toBe(-125000);

    for (const word of ['Regular', 'CR', 'USD'] as const) {
      const symDashPg: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: '$1,250.00', x: 100, y: 100, w: 45, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: '-', x: 147.8, y: 100, w: 3.3, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: word, x: 154, y: 100, w: 30, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        ],
      };
      expect(extractPageAmountReads(symDashPg)[0]?.kind, `$1,250.00 - ${word} MUST NOT flip positive`).toBe('unresolvedSign');
    }

    // Matrix check across 7, 8, 10pt fonts (left gap 0..14pt x right gap 3..30pt): NEVER silently flips positive!
    for (const fontSize of [7, 8, 10] as const) {
      for (const leftGap of [0, 2, 5, 10, 14] as const) {
        for (const rightGap of [3, 6, 12, 23, 30] as const) {
          const matPg: PageData = {
            pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false,
            tokens: [
              { str: '$1,250.00', x: 40, y: 100, w: 45, h: fontSize, fontSize, page: 0, tokenIndex: 0 },
              { str: '-', x: 85 + leftGap, y: 100, w: 4, h: fontSize, fontSize, page: 0, tokenIndex: 1 },
              { str: 'Regular', x: 89 + leftGap + rightGap, y: 100, w: 36, h: fontSize, fontSize, page: 0, tokenIndex: 2 },
            ],
          };
          const r = extractPageAmountReads(matPg)[0];
          expect(r, `font=${fontSize} left=${leftGap} right=${rightGap} produced no read!`).toBeDefined();
          const flippedPositive = r?.kind === 'amount' && r.amount.cents > 0;
          expect(flippedPositive, `font=${fontSize} left=${leftGap} right=${rightGap} silently flipped positive!`).toBe(false);
        }
      }
    }

    // Codex P1-4: 14pt amount + 8pt dash (6pt left, 23pt right) -> negative in BOTH audit & prepare!
    const mixedSizeDashPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '$85,000.00', x: 40, y: 100, w: 60, h: 14, fontSize: 14, page: 0, tokenIndex: 0 },
        { str: '-', x: 106, y: 103, w: 4, h: 8, fontSize: 8, page: 0, tokenIndex: 1 },
        { str: 'Regular', x: 133, y: 103, w: 36, h: 8, fontSize: 8, page: 0, tokenIndex: 2 },
      ],
    };
    expect(extractPageAmountReads(mixedSizeDashPg)[0]?.kind === 'amount' ? (extractPageAmountReads(mixedSizeDashPg)[0] as { amount: { cents: number } }).amount.cents : null).toBe(-8500000);

    // Round-13 & Round-14 Codex P0-2 / P0-6: Single black speckle pixel MUST NOT collapse contrastCutoff to 140 (upright + 90° + 270°, incl. n=4 narrow zone)!
    const dSpeck0 = new Uint8Array(w2 * h2).fill(255);
    dSpeck0[60 * w2 + 310] = 0; // single black speckle on top background row of trailing zone
    for (let y = 69; y <= 70; y += 1) for (let x = 332; x <= 341; x += 1) dSpeck0[y * w2 + x] = 200;
    const lumaSpeck0 = buildSignZoneLumaContext({ data: dSpeck0, width: w2, height: h2 }, 2, 2, 200, 80, 0);
    expect(extractPageAmountReads(drawnTrail16Pg, lumaSpeck0)[0]?.kind).toBe('unresolvedSign');

    // Narrow 4px sign zone (x=95..100 -> 4px after right trim) with bottom horizontal grid rule excluded (leaving exactly 4 bg samples: [0,255,255,255])!
    const dNarrow4 = new Uint8Array(200 * 80).fill(255);
    for (let x = 0; x < 200; x += 1) dNarrow4[41 * 200 + x] = 0; // bottom grid rule at y1-1=41
    dNarrow4[30 * 200 + 95] = 0; // single black speckle on top row y0=30 (1 of 4 bg samples!)
    for (let y = 35; y <= 36; y += 1) for (let x = 95; x <= 98; x += 1) dNarrow4[y * 200 + x] = 200; // 4px-wide faint luma-200 minus
    const lumaNarrow4 = buildSignZoneLumaContext({ data: dNarrow4, width: 200, height: 80 }, 1, 1, 200, 80, 0);
    const narrow4Pg: PageData = {
      pageIndex: 0, width: 200, height: 80, rawCharCount: 15, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'Box', x: 70, y: 30, w: 23.5, h: 12, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '$1,250.00', x: 100, y: 30, w: 50, h: 12, fontSize: 10, page: 0, tokenIndex: 1 },
      ],
    };
    expect(extractPageAmountReads(narrow4Pg, lumaNarrow4)[0]?.kind).toBe('unresolvedSign');

    const dSpeck90 = new Uint8Array(rw90 * rh90).fill(255);
    dSpeck90[60 * rw90 + 60] = 0; // single black speckle on left background col of rotated 90° trailing zone
    for (let y = 58; y <= 67; y += 1) for (let x = 69; x <= 70; x += 1) dSpeck90[y * rw90 + x] = 200;
    const lumaSpeck90 = buildSignZoneLumaContext({ data: dSpeck90, width: rw90, height: rh90 }, 2, 2, 80, 200, 90);
    expect(extractPageAmountReads(drawnTrail16Pg, lumaSpeck90)[0]?.kind).toBe('unresolvedSign');

    const dSpeck270 = new Uint8Array(rw90 * rh90).fill(255);
    dSpeck270[335 * rw90 + 80] = 0; // single black speckle on left background col of rotated 270° trailing zone
    for (let y = 332; y <= 341; y += 1) for (let x = 89; x <= 90; x += 1) dSpeck270[y * rw90 + x] = 200;
    const lumaSpeck270 = buildSignZoneLumaContext({ data: dSpeck270, width: rw90, height: rh90 }, 2, 2, 80, 200, 270);
    expect(extractPageAmountReads(drawnTrail16Pg, lumaSpeck270)[0]?.kind).toBe('unresolvedSign');

    // Round-14 Opus P1 #4: Drawn black minus on shaded backgrounds (1.0=255, 0.97=247, 0.95=242, 0.93=237, 0.90=230) at 0°/90°/270° -> ALWAYS unresolvedSign!
    for (const bg of [255, 247, 242, 237, 230] as const) {
      const sh0 = new Uint8Array(w2 * h2).fill(bg);
      for (let y = 69; y <= 70; y += 1) for (let x = 332; x <= 341; x += 1) sh0[y * w2 + x] = 0;
      const ctxSh0 = buildSignZoneLumaContext({ data: sh0, width: w2, height: h2 }, 2, 2, 200, 80, 0);
      expect(extractPageAmountReads(drawnTrail16Pg, ctxSh0)[0]?.kind, `bg=${bg} rot=0 MUST emit unresolvedSign`).toBe('unresolvedSign');

      const sh90 = new Uint8Array(rw90 * rh90).fill(bg);
      for (let y = 58; y <= 67; y += 1) for (let x = 69; x <= 70; x += 1) sh90[y * rw90 + x] = 0;
      const ctxSh90 = buildSignZoneLumaContext({ data: sh90, width: rw90, height: rh90 }, 2, 2, 80, 200, 90);
      expect(extractPageAmountReads(drawnTrail16Pg, ctxSh90)[0]?.kind, `bg=${bg} rot=90 MUST emit unresolvedSign`).toBe('unresolvedSign');

      const sh270 = new Uint8Array(rw90 * rh90).fill(bg);
      for (let y = 332; y <= 341; y += 1) for (let x = 89; x <= 90; x += 1) sh270[y * rw90 + x] = 0;
      const ctxSh270 = buildSignZoneLumaContext({ data: sh270, width: rw90, height: rh90 }, 2, 2, 80, 200, 270);
      expect(extractPageAmountReads(drawnTrail16Pg, ctxSh270)[0]?.kind, `bg=${bg} rot=270 MUST emit unresolvedSign`).toBe('unresolvedSign');
    }
    // Positive control on 10% gray shaded cell WITH black top+bottom+left box borders (Codex P1-1 empty bgSamples!) and NO minus sign -> +125000!
    const shClean = new Uint8Array(w2 * h2).fill(230);
    for (let x = 0; x < w2; x += 1) { shClean[60 * w2 + x] = 0; shClean[79 * w2 + x] = 0; }
    for (let y = 0; y < h2; y += 1) shClean[y * w2 + 320] = 0;
    const ctxShClean = buildSignZoneLumaContext({ data: shClean, width: w2, height: h2 }, 2, 2, 200, 80, 0);
    const shCleanRead = extractPageAmountReads(drawnTrail16Pg, ctxShClean)[0];
    expect(shCleanRead?.kind === 'amount' ? shCleanRead.amount.cents : null).toBe(125000);

    // Mixed white + shaded cell edges inside sign zone (0°/90°/270° for luma 230/237/242, ink luma 0, 130, 150) -> ALWAYS unresolvedSign!
    for (const bg of [230, 237, 242] as const) {
      for (const ink of [0, 130, 150] as const) {
        const mix0 = new Uint8Array(200 * 80).fill(255);
        for (let y = 20; y < 55; y += 1) for (let x = 82; x < 160; x += 1) mix0[y * 200 + x] = bg;
        for (let y = 35; y <= 36; y += 1) for (let x = 88; x <= 94; x += 1) mix0[y * 200 + x] = ink;
        const ctxMix0 = buildSignZoneLumaContext({ data: mix0, width: 200, height: 80 }, 1, 1, 200, 80, 0);
        const mixAmtPg: PageData = {
          pageIndex: 0, width: 200, height: 80, rawCharCount: 10, isImageOnly: false, ocrUsed: false,
          tokens: [{ str: '$1,250.00', x: 100, y: 30, w: 50, h: 12, fontSize: 10, page: 0, tokenIndex: 0 }],
        };
        expect(extractPageAmountReads(mixAmtPg, ctxMix0)[0]?.kind, `mixed white+gray(${bg}) ink=${ink} rot=0`).toBe('unresolvedSign');

        const mix90 = new Uint8Array(rw90 * rh90).fill(255);
        for (let y = 52; y < 95; y += 1) for (let x = 55; x < 85; x += 1) mix90[y * rw90 + x] = bg;
        for (let y = 58; y <= 67; y += 1) for (let x = 69; x <= 70; x += 1) mix90[y * rw90 + x] = ink;
        const ctxMix90 = buildSignZoneLumaContext({ data: mix90, width: rw90, height: rh90 }, 2, 2, 80, 200, 90);
        expect(extractPageAmountReads(drawnTrail16Pg, ctxMix90)[0]?.kind, `mixed white+gray(${bg}) ink=${ink} rot=90`).toBe('unresolvedSign');

        const mix270 = new Uint8Array(rw90 * rh90).fill(255);
        for (let y = 326; y < 370; y += 1) for (let x = 75; x < 105; x += 1) mix270[y * rw90 + x] = bg;
        for (let y = 332; y <= 341; y += 1) for (let x = 89; x <= 90; x += 1) mix270[y * rw90 + x] = ink;
        const ctxMix270 = buildSignZoneLumaContext({ data: mix270, width: rw90, height: rh90 }, 2, 2, 80, 200, 270);
        expect(extractPageAmountReads(drawnTrail16Pg, ctxMix270)[0]?.kind, `mixed white+gray(${bg}) ink=${ink} rot=270`).toBe('unresolvedSign');
      }
    }

    // 5px black OR gray (luma=150) minus bisected by a 1px vertical dark rule -> MUST STILL emit unresolvedSign!
    for (const minusInk of [0, 150] as const) {
      const bisect = new Uint8Array(200 * 80).fill(255);
      for (let y = 10; y < 70; y += 1) bisect[y * 200 + 90] = 0; // 1px vertical rule at x=90
      for (let y = 35; y <= 36; y += 1) for (let x = 88; x <= 92; x += 1) if (x !== 90) bisect[y * 200 + x] = minusInk;
      const ctxBisect = buildSignZoneLumaContext({ data: bisect, width: 200, height: 80 }, 1, 1, 200, 80, 0);
      const bisectPg: PageData = {
        pageIndex: 0, width: 200, height: 80, rawCharCount: 10, isImageOnly: false, ocrUsed: false,
        tokens: [{ str: '$1,250.00', x: 100, y: 30, w: 50, h: 12, fontSize: 10, page: 0, tokenIndex: 0 }],
      };
      expect(extractPageAmountReads(bisectPg, ctxBisect)[0]?.kind, `bisect ink=${minusInk}`).toBe('unresolvedSign');
    }

    // Uniform shaded bg=220 with luma=200 minus (20-unit contrast!) at 0°/90°/270° -> ALWAYS unresolvedSign!
    const sh220 = new Uint8Array(200 * 80).fill(220);
    for (let y = 35; y <= 36; y += 1) for (let x = 88; x <= 94; x += 1) sh220[y * 200 + x] = 200;
    const ctxSh220 = buildSignZoneLumaContext({ data: sh220, width: 200, height: 80 }, 1, 1, 200, 80, 0);
    const sh220Pg: PageData = {
      pageIndex: 0, width: 200, height: 80, rawCharCount: 10, isImageOnly: false, ocrUsed: false,
      tokens: [{ str: '$1,250.00', x: 100, y: 30, w: 50, h: 12, fontSize: 10, page: 0, tokenIndex: 0 }],
    };
    expect(extractPageAmountReads(sh220Pg, ctxSh220)[0]?.kind).toBe('unresolvedSign');

    // Positive control: shaded cells (luma 190..242) with 1px gray vertical/horizontal rules (luma 150/180/200) at 0°/90°/270° -> clean +125000 without minus, unresolvedSign WITH minus!
    for (const bg of [190, 210, 230, 242] as const) {
      for (const rule of [150, 180, 200] as const) {
        if (rule >= bg) continue;
        // 0° clean shaded + 1px gray left border
        const g0 = new Uint8Array(200 * 80).fill(bg);
        for (let y = 10; y < 70; y += 1) g0[y * 200 + 85] = rule;
        const r0 = extractPageAmountReads(sh220Pg, buildSignZoneLumaContext({ data: g0, width: 200, height: 80 }, 1, 1, 200, 80, 0))[0];
        expect(r0?.kind === 'amount' ? r0.amount.cents : null, `clean shaded bg=${bg} rule=${rule} rot=0`).toBe(125000);
        // 0° same shaded + 1px gray border + black minus
        for (let y = 35; y <= 36; y += 1) for (let x = 89; x <= 95; x += 1) g0[y * 200 + x] = 0;
        expect(extractPageAmountReads(sh220Pg, buildSignZoneLumaContext({ data: g0, width: 200, height: 80 }, 1, 1, 200, 80, 0))[0]?.kind, `minus shaded bg=${bg} rule=${rule} rot=0`).toBe('unresolvedSign');
        // 90° clean shaded + 1px gray horizontal rule (upright vertical border!)
        const g90 = new Uint8Array(rw90 * rh90).fill(bg);
        for (let x = 40; x < 100; x += 1) g90[64 * rw90 + x] = rule;
        const r90 = extractPageAmountReads(drawnTrail16Pg, buildSignZoneLumaContext({ data: g90, width: rw90, height: rh90 }, 2, 2, 80, 200, 90))[0];
        expect(r90?.kind === 'amount' ? r90.amount.cents : null, `clean shaded bg=${bg} rule=${rule} rot=90`).toBe(125000);
      }
    }

    // Positive control: isolated 12px vertical box border (y=28..39) next to an 8pt token (y=30..37, NO minus) -> clean +125000!
    const shortBorder = new Uint8Array(200 * 80).fill(255);
    for (let y = 28; y <= 39; y += 1) shortBorder[y * 200 + 85] = 0;
    const ctxShortBorder = buildSignZoneLumaContext({ data: shortBorder, width: 200, height: 80 }, 1, 1, 200, 80, 0);
    const shortBorderPg: PageData = {
      pageIndex: 0, width: 200, height: 80, rawCharCount: 10, isImageOnly: false, ocrUsed: false,
      tokens: [{ str: '$1,250.00', x: 100, y: 30, w: 50, h: 8, fontSize: 8, page: 0, tokenIndex: 0 }],
    };
    const sbRead = extractPageAmountReads(shortBorderPg, ctxShortBorder)[0];
    expect(sbRead?.kind === 'amount' ? sbRead.amount.cents : null).toBe(125000);
  });
});
