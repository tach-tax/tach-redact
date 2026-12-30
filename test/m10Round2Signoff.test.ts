import { describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { createNodeAdapters } from '../src/cli/index.ts';
import { NodeCanvasAdapter } from '../src/cli/canvasAdapter.ts';
import { NodePdfJsAdapter } from '../src/cli/pdfjsAdapter.ts';
import { resolveDocumentCalendarYear } from '../src/core/formManifests.ts';
import { burnAndRebuildPdf } from '../src/core/burn.ts';
import { extractPageAmountReads, reconcileDisplayedAmounts } from '../src/core/displayedAmount.ts';
import { sealRelease } from '../src/core/finalize.ts';
import { detectPageFormInstances } from '../src/core/forms.ts';
import { toUprightSurvivingPage } from '../src/core/layout.ts';
import { freezePreservationObligations } from '../src/core/ledger.ts';
import { inspectOutputDocument } from '../src/core/outputAudit.ts';
import { extractFormBoxReads, prepareAuditedDocument } from '../src/core/prepare.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import { buildRedactWorkerResponse } from '../src/core/workerProtocol.ts';
import { scanOutputPageIndependently } from '../src/core/witnessChecks.ts';
import type { AuditedLayoutPage } from '../src/core/layout.ts';
import type { PageData, RotationDegrees } from '../src/core/types.ts';


interface TextLineSpec {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly size?: number;
}

interface DrawRectSpec {
  readonly x: number;
  readonly yPdf: number;
  readonly w: number;
  readonly h: number;
}

async function buildLinesPdf(
  lines: readonly TextLineSpec[],
  rects: readonly DrawRectSpec[] = [],
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const l of lines) {
    const size = l.size ?? 10;
    page.drawText(l.text, { x: l.x, y: 792 - l.y, size, font, color: rgb(0, 0, 0) });
  }
  for (const r of rects) {
    page.drawRectangle({ x: r.x, y: r.yPdf, width: r.w, height: r.h, color: rgb(0, 0, 0) });
  }
  return new Uint8Array(await doc.save());
}

function makeLayoutPage(
  items: readonly { readonly text: string; readonly x: number; readonly y: number; readonly size?: number }[],
): AuditedLayoutPage {
  const tokens: { id: number; text: string; rect: { x: number; y: number; w: number; h: number }; source: 'text' }[] = [];
  let id = 0;
  for (const item of items) {
    const sz = item.size ?? 10;
    let cx = item.x;
    for (const part of item.text.split(/\s+/).filter(Boolean)) {
      const w = Math.max(4, part.length * sz * 0.55);
      tokens.push({ id: id++, text: part, rect: { x: cx, y: item.y, w, h: sz }, source: 'text' });
      cx += w + sz * 0.35;
    }
  }
  const byRow = new Map<number, typeof tokens>();
  for (const t of tokens) {
    const key = Math.round(t.rect.y / 3) * 3;
    const arr = byRow.get(key) ?? [];
    arr.push(t);
    byRow.set(key, arr);
  }
  const lines = [...byRow.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, row]) => {
      const sorted = [...row].sort((a, b) => a.rect.x - b.rect.x);
      const minX = Math.min(...sorted.map((t) => t.rect.x));
      const minY = Math.min(...sorted.map((t) => t.rect.y));
      const maxX = Math.max(...sorted.map((t) => t.rect.x + t.rect.w));
      const maxY = Math.max(...sorted.map((t) => t.rect.y + t.rect.h));
      return {
        text: sorted.map((t) => t.text).join(' '),
        tokenIds: sorted.map((t) => t.id),
        bounds: { x: minX, y: minY, w: maxX - minX, h: maxY - minY },
      };
    });
  return { pageIndex: 0, width: 612, height: 792, tokens, lines, tables: [] };
}

const S_BASE: readonly TextLineSpec[] = [{ text: 'SSN: 900-00-1234', x: 40, y: 80 }];
const W2_BASE: readonly TextLineSpec[] = [
  { text: 'Form W-2', x: 40, y: 42, size: 12 },
  { text: "Employee's social security number: 900-00-1234", x: 40, y: 80 },
  { text: "Employee's name: JORDAN RIVERA", x: 40, y: 110 },
  { text: '742 EVERGREEN TERRACE', x: 40, y: 126 },
  { text: 'AUSTIN, TX 78701', x: 40, y: 142 },
];

const realManagedPromise = createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'paddle', variant: 'tiny' });
async function runRealPipeline(bytes: Uint8Array) {
  const managed = await realManagedPromise;
  return redactPdf(bytes, managed.adapters, { verifyOutputPixels: true });
}

describe('M10 v0.4.1 Round-2 sign-off regressions (Opus 5.6 + Codex Astra 6.3)', () => {
  it('REDACT-S1 (Astra P0-01..07, P1-01, Opus P0-3, P2-3): names, surnames, non-employer EIN/signed/offset IDs, spelled-out addresses & empty ID guard', async () => {
    // P0-01: Tax boilerplate words as explicitly labelled personal names MUST NOT survive in verified output
    for (const line of ['Prepared for Grant Page', "Recipient's name Grant Page", "Employee's name Grant Page"]) {
      const res = await runRealPipeline(await buildLinesPdf([...S_BASE, { text: line, x: 40, y: 200 }]));
      if (res.verdict === 'verified') {
        const body = res.auditedText.replace(/^Page \d+\s*/gm, '');
        expect(body, line).not.toMatch(/\bGrant\b/i);
        expect(body, line).not.toMatch(/\bPage\b/i);
      }
    }

    // P0-02: Lowercase component of burned compound surname MUST NOT survive in verified output
    {
      const res = await runRealPipeline(
        await buildLinesPdf([
          ...S_BASE,
          { text: 'Employee name: MARIA GARCIA-LOPEZ', x: 40, y: 110 },
          { text: 'Copy for garcia', x: 40, y: 220 },
        ]),
      );
      if (res.verdict === 'verified') expect(res.auditedText).not.toMatch(/\bgarcia\b/i);
    }

    // P0-03, P0-04, P0-05, Opus P2-3: non-employer EIN, signed decimals, standalone/Document ID, Employee No./Member number
    for (const idLine of [
      'Employee ID (EIN): 12-3456789',
      "Recipient's EIN: 12-3456789",
      'Participant EIN: 12-3456789',
      'Participant ID: -1234.56',
      'Employee ID: +482193.01',
      'Employee ID: -1,234.56',
      'ID: 8421.9034',
      'Document ID: 482193.01',
      'Employee No. 48,213',
      'Member number 1234.56',
    ]) {
      const res = await runRealPipeline(await buildLinesPdf([...S_BASE, { text: idLine, x: 40, y: 200 }]));
      if (res.verdict === 'verified') {
        expect(res.auditedText, idLine).not.toMatch(/12-3456789|1234\.56|482193\.01|1,234\.56|8421\.9034|48,213/);
      }
    }

    // P0-06 & P0-07: wide horizontal ID gap, offset prev-row ID label, short number under ID header
    {
      const r1 = await runRealPipeline(
        await buildLinesPdf([
          ...S_BASE,
          { text: 'Employee number', x: 40, y: 200 },
          { text: '482193.01', x: 150, y: 200 },
        ]),
      );
      if (r1.verdict === 'verified') expect(r1.auditedText).not.toContain('482193.01');

      const r2 = await runRealPipeline(
        await buildLinesPdf([
          ...S_BASE,
          { text: 'Participant ID', x: 40, y: 200 },
          { text: '8421.9034', x: 130, y: 215 },
        ]),
      );
      if (r2.verdict === 'verified') expect(r2.auditedText).not.toContain('8421.9034');

      const r3 = await runRealPipeline(
        await buildLinesPdf([
          ...S_BASE,
          { text: 'Participant ID', x: 40, y: 200 },
          { text: '42 Active', x: 40, y: 215 },
        ]),
      );
      if (r3.verdict === 'verified') expect(r3.auditedText).not.toContain('42 Active');
    }

    // P1-01: Empty ID label far left of Box 2 withholding MUST NOT burn 1,250.00!
    {
      const res = await runRealPipeline(
        await buildLinesPdf([
          ...W2_BASE,
          { text: '2 Federal income tax withheld', x: 300, y: 180 },
          { text: 'Employee ID:', x: 40, y: 205 },
          { text: '1,250.00', x: 300, y: 205 },
        ]),
      );
      expect(res.verdict).toBe('verified');
      if (res.verdict === 'verified') expect(res.auditedText).toContain('1,250.00');
    }

    // Opus P0-3: Form 1098 Box 8 spelled-out house numbers & bare street names NEVER survive in verified output
    for (const addr of ['One Lombard Street', 'Two Rivers Way', 'Twelve Oaks Lane', 'Lombard Street']) {
      const bytes = await buildLinesPdf([
        { text: 'Form 1098 Mortgage Interest Statement 2025', x: 40, y: 42, size: 12 },
        { text: "LENDER'S name", x: 40, y: 80, size: 8 },
        { text: 'First Horizon Mortgage Corp', x: 40, y: 96, size: 10 },
        { text: "LENDER'S TIN", x: 300, y: 80, size: 8 },
        { text: '04-3523567', x: 300, y: 96, size: 10 },
        { text: "BORROWER'S name", x: 40, y: 136, size: 8 },
        { text: 'MARIA ELENA VASQUEZ', x: 40, y: 152, size: 11 },
        { text: '418 CEDAR CREEK ROAD', x: 40, y: 168, size: 10 },
        { text: 'AUSTIN, TX 78701', x: 40, y: 184, size: 10 },
        { text: "BORROWER'S TIN", x: 300, y: 136, size: 8 },
        { text: '666-12-3456', x: 300, y: 152, size: 11 },
        { text: '1 Mortgage interest received', x: 40, y: 224, size: 8 },
        { text: '$18,450.00', x: 40, y: 240, size: 10 },
        { text: '8 Address of property securing mortgage', x: 40, y: 278, size: 8 },
        { text: addr, x: 40, y: 294, size: 10 },
      ]);
      const res = await runRealPipeline(bytes);
      if (res.verdict === 'verified') {
        expect(res.auditedText, addr).not.toMatch(/Lombard|Rivers Way|Oaks Lane/i);
      }
    }
  }, 180_000);

  it('REDACT-S2 (Opus P0-4, P2-1, P2-4, Astra P0-08..10, P1-02..08): USD signs, wide/drawn minuses, split cents, accounting exprs, rotation & deep freeze', async () => {
    // Opus P0-4: `- USD 1,250.00` MUST NOT be released as positive +125000!
    {
      const pg = makeLayoutPage([
        { text: 'Form 1099-INT 2025', x: 40, y: 42 },
        { text: '1 Interest income', x: 40, y: 180 },
        { text: '- USD 1,250.00', x: 40, y: 200 },
      ]);
      const r = extractFormBoxReads(pg).boxReads.find((b) => b.box === '1');
      expect(r?.kind === 'read' ? r.cents : 'unresolved').not.toBe(125000);
      if (r?.kind === 'read') expect(r.cents).toBe(-125000);
    }

    // Astra P0-08: wide detached minus inside cell NEVER produces positive +125000
    {
      const pg = makeLayoutPage([
        { text: 'Form W-2 2025', x: 40, y: 42 },
        { text: '1 Wages', x: 40, y: 180 },
        { text: '-', x: 40, y: 200 },
        { text: '$1,250.00', x: 102, y: 200 },
      ]);
      const r = extractFormBoxReads(pg).boxReads.find((b) => b.box === '1');
      expect(r?.kind).toBe('unresolved');
      if (r?.kind === 'unresolved') expect(r.why).toBe('unresolvedSign');
    }

    // Astra P0-09: drawn minus rectangle in left/trailing ambiguity zone triggers UNRESOLVED_AMOUNT_SIGN
    {
      const leftRectPdf = await buildLinesPdf(
        [...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '$1,250.00', x: 100, y: 200 }],
        [{ x: 60, yPdf: 792 - 200 + 3, w: 5, h: 1.2 }],
      );
      const resLeft = await runRealPipeline(leftRectPdf);
      expect(resLeft.verdict).not.toBe('verified');
      if (resLeft.verdict !== 'verified') expect(resLeft.reasons.some((r) => r.code === 'UNRESOLVED_AMOUNT_SIGN')).toBe(true);

      const rightRectPdf = await buildLinesPdf(
        [...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '$1,250.00', x: 100, y: 200 }],
        [{ x: 178, yPdf: 792 - 200 + 3, w: 5, h: 1.2 }],
      );
      const resRight = await runRealPipeline(rightRectPdf);
      expect(resRight.verdict).not.toBe('verified');
      if (resRight.verdict !== 'verified') expect(resRight.reasons.some((r) => r.code === 'UNRESOLVED_AMOUNT_SIGN')).toBe(true);
    }

    // Astra P0-10: split fractional digit `$1,250.5` + `9` NEVER truncates to 125050
    {
      const pg: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: '$1,250.5', x: 40, y: 200, w: 39, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: '9', x: 80.5, y: 200, w: 5.5, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: 'Other', x: 88, y: 200, w: 26, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        ],
      };
      const reads = extractPageAmountReads(pg);
      const firstAmt = reads.find((r) => r.kind === 'amount');
      expect(firstAmt?.kind === 'amount' ? firstAmt.amount.cents : null).toBe(125059);
    }

    // Opus P2-4: trailing CR and (loss) NEVER silently positive
    for (const expr of ['1,250.00 CR', '$1,250.00 (loss)']) {
      const pg = makeLayoutPage([
        { text: 'Form 1099-INT 2025', x: 40, y: 42 },
        { text: '1 Interest income', x: 40, y: 180 },
        { text: expr, x: 40, y: 200 },
      ]);
      const r = extractFormBoxReads(pg).boxReads.find((b) => b.box === '1');
      expect(r?.kind, expr).toBe('unresolved');
    }

    // Astra P1-02 & P1-03: `$ - 500`, `$ ( 500 )`, `$ (500)`, `$1, 250.00`, `RSU:$1250.00`
    for (const [expr, expectedCents] of [
      ['$ - 500', -50000],
      ['$ ( 500 )', -50000],
      ['$ (500)', -50000],
      ['$1, 250.00', 125000],
    ] as const) {
      const res = await runRealPipeline(
        await buildLinesPdf([...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: expr, x: 40, y: 200 }]),
      );
      expect(res.verdict, expr).toBe('verified');
      if (res.verdict === 'verified') {
        const prep = await prepareAuditedDocument(res.audited, 'doc');
        const b1 = prep.boxReads.find((b) => b.box === '1');
        expect(b1?.kind === 'read' ? b1.cents : null, expr).toBe(expectedCents);
      }
    }
    {
      const rsu = await runRealPipeline(await buildLinesPdf([...W2_BASE, { text: 'RSU:$1250.00', x: 40, y: 200 }]));
      expect(rsu.verdict).toBe('verified');
    }

    // Astra P1-05, P1-06, P1-07: Rotated OCR S-currency ambiguity === 0, rotated split-sign `-` + `$1,250.00` reconciles 1/1, 180° upright layout
    {
      const pdf = new NodePdfJsAdapter();
      const canvas = await NodeCanvasAdapter.create();
      const doc = await PDFDocument.create();
      doc.addPage([612, 792]);
      const blankPdf = new Uint8Array(await doc.save());

      for (const rotDeg of [0, 90, 180, 270] as readonly RotationDegrees[]) {
        const swapped = rotDeg === 90 || rotDeg === 270;
        const inPage: PageData = {
          pageIndex: 0, width: swapped ? 792 : 612, height: swapped ? 612 : 792,
          rawCharCount: 20, isImageOnly: true, ocrUsed: true, ocrRotationDeg: rotDeg,
          tokens: [
            { str: '-', x: 40, y: 125, w: 5, h: 10, fontSize: 10, page: 0, tokenIndex: 0, provenance: 'ocr' },
            { str: '$1,250.00', x: 51, y: 125, w: 45, h: 10, fontSize: 10, page: 0, tokenIndex: 1, provenance: 'ocr' },
            { str: '-S1,250.00', x: 240, y: 200, w: 50, h: 10, fontSize: 10, page: 0, tokenIndex: 2, provenance: 'ocr' },
          ],
        };
        const inputReads = extractPageAmountReads(inPage);
        expect(inputReads, `rot=${rotDeg}`).toHaveLength(2);
        const burned = await burnAndRebuildPdf(blankPdf, [inPage], [], [], pdf, canvas, false);
        const inspection = await inspectOutputDocument(burned.pdfBytes, false, pdf, 1);
        expect(inspection.textAmbiguousCount, `P1-05 rot=${rotDeg}`).toBe(0);
        const outReads = extractPageAmountReads(
          { ...inspection.outPages[0]!, ocrUsed: true },
          undefined,
          { includeInvisibleText: true },
        );
        const recon = reconcileDisplayedAmounts(inputReads, outReads, new Set(), undefined, {
          pageTransforms: burned.pageTransforms,
          emittedTokenBoxes: burned.emittedTokenBoxes,
        });
        expect(recon.preserved, `P1-06 rot=${rotDeg}`).toBe(2);
        expect(recon.mismatches, `P1-06 rot=${rotDeg}`).toHaveLength(0);
      }

      // P1-07: 180° rotated OCR W-2 keeps upright reading order
      const rot180Page: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 40, isImageOnly: true, ocrUsed: true, ocrRotationDeg: 180,
        tokens: [
          { str: 'Form', x: 40, y: 40, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 0, provenance: 'ocr' },
          { str: 'W-2', x: 68, y: 40, w: 20, h: 10, fontSize: 10, page: 0, tokenIndex: 1, provenance: 'ocr' },
          { str: '2025', x: 92, y: 40, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 2, provenance: 'ocr' },
          { str: '1', x: 40, y: 100, w: 6, h: 10, fontSize: 10, page: 0, tokenIndex: 3, provenance: 'ocr' },
          { str: 'Wages', x: 50, y: 100, w: 30, h: 10, fontSize: 10, page: 0, tokenIndex: 4, provenance: 'ocr' },
          { str: '$1,250.00', x: 40, y: 125, w: 45, h: 10, fontSize: 10, page: 0, tokenIndex: 5, provenance: 'ocr' },
        ],
      };
      const burned180 = await burnAndRebuildPdf(blankPdf, [rot180Page], [], [], pdf, canvas, false);
      expect(burned180.survivingPages[0]?.rotationDeg).toBe(180);
      const upright180 = toUprightSurvivingPage(burned180.survivingPages[0]!);
      const byY = [...upright180.tokens].sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
      expect(byY.map((tk) => tk.text)).toEqual(['Form', 'W-2', '2025', '1', 'Wages', '$1,250.00']);
      const layout180 = makeLayoutPage(
        byY.map((tk) => ({ text: tk.text, x: tk.rect.x, y: tk.rect.y, size: tk.rect.h })),
      );
      const b1 = extractFormBoxReads(layout180).boxReads.find((r) => r.box === '1');
      expect(b1?.kind === 'read' ? b1.cents : null).toBe(125000);
    }

    // Astra P1-08: freezePreservationObligations clones & deeply freezes cached amountReads
    {
      const pg: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 10, isImageOnly: false, ocrUsed: false,
        tokens: [{ str: '$500.00', x: 40, y: 100, w: 36, h: 10, fontSize: 10, page: 0, tokenIndex: 0 }],
      };
      const mutableReads = structuredClone(extractPageAmountReads(pg));
      const obligations = freezePreservationObligations([{ ...pg, amountReads: mutableReads }], { redactEin: false });
      if (mutableReads[0]?.kind === 'amount') (mutableReads[0].amount as { cents: number }).cents = 999999;
      expect(obligations.amountReads[0]?.kind === 'amount' ? obligations.amountReads[0].amount.cents : null).toBe(50000);
      expect(Object.isFrozen(obligations.amountReads[0])).toBe(true);
    }

    // Opus P2-1: Dense 5.5pt rows stay distinct during reconciliation
    {
      const p: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: '$100.00', x: 100, y: 100, w: 40, h: 9, fontSize: 9, page: 0, tokenIndex: 0 },
          { str: '$200.00', x: 100, y: 105.5, w: 40, h: 9, fontSize: 9, page: 0, tokenIndex: 1 },
        ],
      };
      const reads = extractPageAmountReads(p);
      const recon = reconcileDisplayedAmounts(reads, reads, new Set());
      expect(recon.preserved).toBe(2);
      expect(recon.mismatches).toHaveLength(0);
    }
  }, 180_000);

  it('REDACT-S3/S4/S5/S6 (Opus P0-1..2, P1-1..2, P2-2, Astra P0-11..17, P1-09..12): multi-form isolation, table headers, pre-printed $, wrapped captions, sealRelease & year roles', async () => {
    // Opus P0-1: Side-by-side 1099-INTs MUST NOT cross-attribute Box 4 from right form to left form!
    {
      const pg = makeLayoutPage([
        { text: 'Form 1099-INT 2025', x: 30, y: 42 },
        { text: 'Form 1099-INT 2025', x: 320, y: 42 },
        { text: '1 Interest income', x: 30, y: 160 },
        { text: '$1,250.00', x: 30, y: 176 },
        { text: '4 Federal income tax withheld', x: 30, y: 210 },
        { text: '1 Interest income', x: 320, y: 160 },
        { text: '$2,400.00', x: 320, y: 176 },
        { text: '4 Federal income tax withheld', x: 320, y: 210 },
        { text: '$12.50', x: 320, y: 226 },
      ]);
      const reads = extractFormBoxReads(pg).boxReads;
      const b4Inst0 = reads.find((r) => r.formInstance === 0 && r.box === '4');
      const b4Inst1 = reads.find((r) => r.formInstance === 1 && r.box === '4');
      expect(b4Inst0?.kind).toBe('blank');
      expect(b4Inst1?.kind === 'read' ? b4Inst1.cents : null).toBe(1250);
    }

    // Opus P0-2 & Astra P0-14: Reference text beside form title NEVER disables form detection or identifier floor!
    {
      const rDiv = await runRealPipeline(
        await buildLinesPdf([
          { text: 'Form 1099-DIV 2025', x: 30, y: 42, size: 12 },
          { text: 'Attach Copy B to your tax return', x: 330, y: 42, size: 9 },
          { text: 'SSN: 900-00-1234', x: 30, y: 80 },
          { text: 'Hope Banks', x: 30, y: 110 },
        ]),
      );
      expect(rDiv.verdict).not.toBe('verified');

      const rW2 = await runRealPipeline(
        await buildLinesPdf([
          ...S_BASE,
          { text: 'Form W-2', x: 40, y: 42, size: 12 },
          { text: 'See instructions for Form 1040', x: 310, y: 42, size: 9 },
          { text: '1 Wages', x: 40, y: 180 },
          { text: '$80,000.00', x: 40, y: 200 },
        ]),
      );
      expect(rW2.verdict).not.toBe('verified');
      expect(rW2.report.formTypesDetected).toContain('W-2');
    }

    // Opus P1-1: Table column headers (`Amount`, `Amount ($)`, `Total`) NEVER blank filled 1099-DIV boxes!
    for (const hdr of ['Amount', 'Amount ($)', 'Total']) {
      const pg = makeLayoutPage([
        { text: 'Form 1099-DIV 2025', x: 40, y: 42 },
        { text: hdr, x: 350, y: 164 },
        { text: '1a Total ordinary dividends', x: 40, y: 180 },
        { text: '$2,222.22', x: 350, y: 180 },
        { text: '1b Qualified dividends', x: 40, y: 198 },
        { text: '$1,111.11', x: 350, y: 198 },
      ]);
      const reads = extractFormBoxReads(pg).boxReads;
      expect(reads.find((r) => r.box === '1a')?.kind, hdr).toBe('read');
      expect(reads.find((r) => r.box === '1b')?.kind, hdr).toBe('read');
    }

    // Opus P1-2 & Astra P1-04: Pre-printed `$` with right-aligned amount reads cleanly; bare `$` stays blank!
    {
      const pgFilled = makeLayoutPage([
        { text: 'Form 1099-INT 2025', x: 40, y: 42 },
        { text: '1 Interest income', x: 40, y: 180 },
        { text: '$', x: 40, y: 200 },
        { text: '1,234.56', x: 140, y: 200 },
      ]);
      const b1 = extractFormBoxReads(pgFilled).boxReads.find((r) => r.box === '1');
      expect(b1?.kind === 'read' ? b1.cents : null).toBe(123456);

      const pgBlank = makeLayoutPage([
        { text: 'Form 1099-INT 2025', x: 40, y: 42 },
        { text: '1 Interest income', x: 40, y: 180 },
        { text: '$', x: 40, y: 200 },
      ]);
      expect(extractFormBoxReads(pgBlank).boxReads.find((r) => r.box === '1')?.kind).toBe('blank');
    }

    // Astra P0-11: Unrecognized payroll summaries & dash-in-one-column rows NEVER populate blank Box 2!
    for (const row of [
      [{ text: 'Direct deposit', x: 40, y: 205 }, { text: '$600.00', x: 190, y: 205 }, { text: '$4,200.00', x: 300, y: 205 }],
      [{ text: '401(k)', x: 40, y: 205 }, { text: '$600.00', x: 190, y: 205 }, { text: '$4,200.00', x: 300, y: 205 }],
      [{ text: 'Social security wages', x: 40, y: 205 }, { text: '$600.00', x: 190, y: 205 }, { text: '$4,200.00', x: 300, y: 205 }],
      [{ text: 'Net pay', x: 40, y: 205 }, { text: '-', x: 180, y: 205 }, { text: '$600.00', x: 245, y: 205 }, { text: '$4,200.00', x: 300, y: 205 }],
    ]) {
      const pg = makeLayoutPage([
        { text: 'Form W-2 2025', x: 40, y: 42 },
        { text: '2 Federal income tax withheld', x: 300, y: 180 },
        ...row,
      ]);
      const b2 = extractFormBoxReads(pg).boxReads.find((r) => r.box === '2');
      expect(b2?.kind, row[0]!.text).not.toBe('read');
    }

    // Astra P0-12: Mixed 1099-INT above 1099-MISC NEVER borrows lower 1099-MISC Box 4 into upper 1099-INT!
    {
      const pg = makeLayoutPage([
        { text: 'Form 1099-INT 2025', x: 40, y: 42 },
        { text: '1 Interest income', x: 40, y: 180 },
        { text: '$80,000.00', x: 40, y: 196 },
        { text: 'Form 1099-MISC Miscellaneous information', x: 40, y: 420 },
        { text: '4 Federal income tax withheld', x: 40, y: 555 },
        { text: '$1,250.00', x: 200, y: 555 },
      ]);
      const b4 = extractFormBoxReads(pg).boxReads.find((r) => r.formType === '1099-INT' && r.box === '4');
      expect(b4?.kind).not.toBe('read');
    }

    // Astra P0-13: Minus straddling inferred panel gutter NEVER flips negative to positive +125000!
    {
      const pg = makeLayoutPage([
        { text: 'Form W-2 2025', x: 40, y: 42 },
        { text: 'Form W-2 2025', x: 330, y: 42 },
        { text: '1 Wages', x: 40, y: 180 },
        { text: '$80,000.00', x: 40, y: 200 },
        { text: '1 Wages', x: 325, y: 180 },
        { text: '-', x: 316, y: 200 },
        { text: '$1,250.00', x: 330, y: 200 },
      ]);
      const rightB1 = extractFormBoxReads(pg).boxReads.find((r) => r.formInstance === 1 && r.box === '1');
      expect(rightB1?.kind === 'read' ? rightB1.cents : 'unresolved').not.toBe(125000);
    }

    // Astra P0-15: buildRedactWorkerResponse enforces identical sealRelease binding (rejects mutated auditedText)!
    {
      const res = await runRealPipeline(
        await buildLinesPdf([...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '$80,000.00', x: 40, y: 200 }]),
      );
      expect(res.verdict).toBe('verified');
      if (res.verdict === 'verified') {
        const tampered = { ...res, auditedText: `${res.auditedText}\n` };
        expect(() => sealRelease(tampered)).toThrow(TypeError);
        expect(() => buildRedactWorkerResponse('j1', tampered, { beforePreviewPngs: [] })).toThrow(TypeError);
      }
    }

    // Astra P0-16, P0-17, Opus P2-2: Monetary token, stacked/separated Copyright year & Dept 2034 NEVER become taxYear!
    {
      expect(
        resolveDocumentCalendarYear([
          makeLayoutPage([
            { text: 'Form W-2', x: 40, y: 42 },
            { text: 'For calendar year', x: 40, y: 240 },
            { text: '1 Wages $ 2024', x: 40, y: 254 },
          ]),
        ]),
      ).toBeUndefined();

      expect(
        resolveDocumentCalendarYear([
          makeLayoutPage([
            { text: 'Form W-2', x: 40, y: 42 },
            { text: 'For calendar year', x: 40, y: 240 },
            { text: 'Copyright', x: 40, y: 254 },
            { text: '2024', x: 40, y: 268 },
          ]),
        ]),
      ).toBeUndefined();

      expect(
        resolveDocumentCalendarYear([
          makeLayoutPage([
            { text: 'Form W-2', x: 40, y: 42 },
            { text: 'Copyright', x: 340, y: 42 },
            { text: '2024', x: 451, y: 42 },
          ]),
        ]),
      ).toBeUndefined();

      expect(
        resolveDocumentCalendarYear([
          makeLayoutPage([
            { text: 'Form W-2', x: 40, y: 42 },
            { text: 'Dept 2034', x: 340, y: 42 },
          ]),
        ]),
      ).toBeUndefined();
    }

    // Astra P1-09: Wrapped captions (`1 Wages` + `tips, other compensation`; `2 Federal income` + `tax withheld $200.00`)
    {
      const pg = makeLayoutPage([
        { text: 'Form W-2 2025', x: 40, y: 42 },
        { text: '1 Wages', x: 40, y: 180 },
        { text: 'tips, other compensation', x: 40, y: 192 },
        { text: '$1,250.00', x: 40, y: 208 },
        { text: '2 Federal income', x: 300, y: 180 },
        { text: 'tax withheld $200.00', x: 300, y: 192 },
      ]);
      const reads = extractFormBoxReads(pg).boxReads;
      expect(reads.find((r) => r.box === '1')?.kind === 'read' ? (reads.find((r) => r.box === '1') as { cents: number }).cents : null).toBe(125000);
      expect(reads.find((r) => r.box === '2')?.kind === 'read' ? (reads.find((r) => r.box === '2') as { cents: number }).cents : null).toBe(20000);
    }

    // Astra P1-10, P1-11, P1-12: Descriptive title, common/wrapped 1040 references, and explanatory footer produce ZERO phantom instances!
    {
      const pDesc: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 80, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Form', x: 40, y: 42, w: 28, h: 12, fontSize: 12, page: 0, tokenIndex: 0 },
          { str: 'W-2', x: 72, y: 42, w: 24, h: 12, fontSize: 12, page: 0, tokenIndex: 1 },
          { str: 'Wage', x: 320, y: 42, w: 30, h: 12, fontSize: 12, page: 0, tokenIndex: 2 },
          { str: 'and', x: 354, y: 42, w: 20, h: 12, fontSize: 12, page: 0, tokenIndex: 3 },
          { str: 'Tax', x: 378, y: 42, w: 20, h: 12, fontSize: 12, page: 0, tokenIndex: 4 },
          { str: 'Statement', x: 402, y: 42, w: 54, h: 12, fontSize: 12, page: 0, tokenIndex: 5 },
          { str: '1', x: 40, y: 180, w: 6, h: 10, fontSize: 10, page: 0, tokenIndex: 6 },
          { str: 'Wages', x: 50, y: 180, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: 7 },
          { str: '$80,000.00', x: 40, y: 200, w: 50, h: 10, fontSize: 10, page: 0, tokenIndex: 8 },
          { str: '2', x: 300, y: 180, w: 6, h: 10, fontSize: 10, page: 0, tokenIndex: 9 },
          { str: 'Federal', x: 310, y: 180, w: 36, h: 10, fontSize: 10, page: 0, tokenIndex: 10 },
          { str: '$4,200.00', x: 300, y: 200, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 11 },
        ],
      };
      expect(detectPageFormInstances([pDesc])).toHaveLength(1);

      const pRefs: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 100, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Form', x: 40, y: 42, w: 24, h: 12, fontSize: 12, page: 0, tokenIndex: 0 },
          { str: 'W-2', x: 68, y: 42, w: 22, h: 12, fontSize: 12, page: 0, tokenIndex: 1 },
          { str: 'See', x: 40, y: 670, w: 18, h: 9, fontSize: 9, page: 0, tokenIndex: 2 },
          { str: 'Form', x: 62, y: 670, w: 22, h: 9, fontSize: 9, page: 0, tokenIndex: 3 },
          { str: '1040', x: 88, y: 670, w: 22, h: 9, fontSize: 9, page: 0, tokenIndex: 4 },
          { str: 'for', x: 114, y: 670, w: 14, h: 9, fontSize: 9, page: 0, tokenIndex: 5 },
          { str: 'details', x: 132, y: 670, w: 30, h: 9, fontSize: 9, page: 0, tokenIndex: 6 },
          { str: 'See', x: 40, y: 690, w: 18, h: 9, fontSize: 9, page: 0, tokenIndex: 7 },
          { str: 'instructions', x: 62, y: 690, w: 48, h: 9, fontSize: 9, page: 0, tokenIndex: 8 },
          { str: 'for', x: 114, y: 690, w: 14, h: 9, fontSize: 9, page: 0, tokenIndex: 9 },
          { str: 'Form', x: 40, y: 702, w: 22, h: 9, fontSize: 9, page: 0, tokenIndex: 10 },
          { str: '1040', x: 66, y: 702, w: 22, h: 9, fontSize: 9, page: 0, tokenIndex: 11 },
        ],
      };
      expect(detectPageFormInstances([pRefs]).flatMap((i) => i.formTypes)).toEqual(['W-2']);

      const pFooter: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 100, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Form', x: 40, y: 42, w: 24, h: 12, fontSize: 12, page: 0, tokenIndex: 0 },
          { str: 'W-2', x: 68, y: 42, w: 22, h: 12, fontSize: 12, page: 0, tokenIndex: 1 },
          { str: '$80,000.00', x: 40, y: 200, w: 50, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: 'Form', x: 40, y: 660, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
          { str: 'W-2', x: 68, y: 660, w: 20, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
          { str: '(2025)', x: 92, y: 660, w: 30, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
          { str: 'For', x: 40, y: 680, w: 16, h: 9, fontSize: 9, page: 0, tokenIndex: 6 },
          { str: 'more', x: 60, y: 680, w: 22, h: 9, fontSize: 9, page: 0, tokenIndex: 7 },
          { str: 'information', x: 86, y: 680, w: 46, h: 9, fontSize: 9, page: 0, tokenIndex: 8 },
          { str: 'see', x: 136, y: 680, w: 16, h: 9, fontSize: 9, page: 0, tokenIndex: 9 },
          { str: 'instructions.', x: 156, y: 680, w: 50, h: 9, fontSize: 9, page: 0, tokenIndex: 10 },
        ],
      };
      expect(detectPageFormInstances([pFooter])).toHaveLength(1);
    }

    // Independent witness check sanity for spelled-out address + non-employer EIN
    {
      const wScan = scanOutputPageIndependently(
        {
          pageIndex: 0, width: 612, height: 792, rawCharCount: 40, isImageOnly: false, ocrUsed: false,
          tokens: [
            { str: 'One', x: 40, y: 294, w: 20, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
            { str: 'Lombard', x: 64, y: 294, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
            { str: 'Street', x: 108, y: 294, w: 30, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
            { str: 'Participant', x: 40, y: 340, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
            { str: 'EIN:', x: 92, y: 340, w: 20, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
            { str: '12-3456789', x: 116, y: 340, w: 52, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
          ],
        },
        { redactEin: false },
      );
      expect(wScan.findings.some((f) => f.category === 'STREET_ADDRESS')).toBe(true);
      expect(wScan.findings.some((f) => f.category === 'ACCOUNT_NUMBER')).toBe(true);
    }
  }, 180_000);
});
