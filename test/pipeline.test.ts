import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/cli.ts';
import { redactPdfBufferNode } from '../src/cli/index.ts';
import { NodePdfJsAdapter } from '../src/cli/pdfjsAdapter.ts';
import {
  createSynthetic1099DivPdf,
  createSyntheticMultiPage1099BPdf,
  createSyntheticScannedW2Pdf,
  createSyntheticW2Pdf,
} from './helpers/syntheticPdfs.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function extractAllText(pdfBytes: Uint8Array): Promise<string> {
  const adapter = new NodePdfJsAdapter();
  const pages = await adapter.extractPages(pdfBytes);
  return pages.map((p) => p.tokens.map((t) => t.str).join(' ')).join('\n');
}

function pdfAscii(pdfBytes: Uint8Array): string {
  return Buffer.from(pdfBytes).toString('latin1');
}

describe('End-to-end Zero-Leak + Tax-Preservation redaction pipeline', () => {
  it('W-2: scrubs SSN, ALL-CAPS name, street address, control number, hidden white text, and metadata while preserving wages, codes, EIN, and state', async () => {
    const input = await createSyntheticW2Pdf();
    const res = await redactPdfBufferNode(input, { ocrMode: 'never' });

    expect(res.report.selfAudit.passed).toBe(true);
    expect(res.report.formTypesDetected).toContain('W-2');
    expect(res.report.droppedHiddenTokenCount).toBeGreaterThanOrEqual(1);

    const outText = await extractAllText(res.pdfBytes);
    const outRaw = pdfAscii(res.pdfBytes);

    for (const secret of ['900-00-1234', 'ALEXANDER J VANCE', '742 EVERGREEN TERRACE', 'CTL-884129', 'WHITE_HIDDEN_SECRET_TOKEN', 'SyntheticPayroll']) {
      expect(outText).not.toContain(secret);
      expect(outRaw).not.toContain(secret);
    }

    for (const preserved of ['$185,400.00', '$38,210.50', '$23,000.00', '$14,200.00', '$42,500.00', '$1,601.60', '$14,890.00', 'RSU', 'CASDI', 'CA', '12-3456789']) {
      expect(outText).toContain(preserved);
    }

    const resWithEin = await redactPdfBufferNode(input, { redactEin: true, ocrMode: 'never' });
    const outWithEin = await extractAllText(resWithEin.pdfBytes);
    expect(outWithEin).not.toContain('12-3456789');
    expect(outWithEin).toContain('$185,400.00');
  });

  it('Multi-page 1099-B: scrubs SSN/name/address/account/DOB/email/phone across ALL 3 pages while preserving Charles Schwab, CUSIPs, trade dates, dollars, shares, codes, and CA/NY', async () => {
    const input = await createSyntheticMultiPage1099BPdf(3);
    const res = await redactPdfBufferNode(input, { ocrMode: 'never' });

    expect(res.report.pageCount).toBe(3);
    expect(res.report.selfAudit.passed).toBe(true);
    expect(res.report.formTypesDetected).toContain('1099-B');

    const outText = await extractAllText(res.pdfBytes);
    const outRaw = pdfAscii(res.pdfBytes);

    for (const secret of ['900-00-1234', 'ALEXANDER J VANCE', '742 EVERGREEN TERRACE', '8421-9034', '04/12/1988', 'alex.vance@example.test', '555-0192']) {
      expect(outText).not.toContain(secret);
      expect(outRaw).not.toContain(secret);
    }

    for (const preserved of [
      'Charles Schwab',
      '037833100',
      '594918104',
      '67066G104',
      '125.5000',
      '42.2500',
      '01/15/2025',
      '06/20/2025',
      '09/12/2025',
      '$28,450.25',
      '$19,100.00',
      '$54,120.80',
      'CA',
      'NY',
    ]) {
      expect(outText).toContain(preserved);
    }
  });

  it('1099-DIV: scrubs ROSE BOND and 666-12-3456 while preserving Edward Jones, dividends, NY, and "US Treasury Bond Fund"', async () => {
    const input = await createSynthetic1099DivPdf();
    const res = await redactPdfBufferNode(input, { ocrMode: 'never' });

    expect(res.report.selfAudit.passed).toBe(true);
    const outText = await extractAllText(res.pdfBytes);

    expect(outText).not.toContain('666-12-3456');
    expect(outText).not.toContain('ROSE BOND');
    expect(outText).not.toContain('118 OAK RIDGE LANE');

    for (const preserved of ['Edward Jones', '$4,820.50', '$3,910.00', '$142.30', '$1,250.00', 'NY', 'Bond']) {
      expect(outText).toContain(preserved);
    }
  });

  it('Scanned image-only W-2: auto-triggers tesseract.js OCR, redacts synthetic SSN & DOB, preserves wages & WA', async () => {
    const input = await createSyntheticScannedW2Pdf();
    const res = await redactPdfBufferNode(input, { ocrMode: 'auto', enableNer: false });

    expect(res.report.ocrPages).toEqual([0]);
    expect(res.report.selfAudit.passed).toBe(true);

    const outText = await extractAllText(res.pdfBytes);
    expect(outText).not.toContain('000-42-9876');
    expect(outText).not.toContain('07/19/1991');
    expect(outText).toContain('94,200.00');
    expect(outText).toContain('WA');
  });
});

describe('Headless tach-redact CLI', () => {
  it('runs single file & directory mode with --report-json and --text-out, emitting ZERO raw PII to stdout/stderr/JSON', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tach-redact-cli-'));
    tempDirs.push(dir);
    const inDir = join(dir, 'in');
    const outDir = join(dir, 'out');
    const txtDir = join(dir, 'txt');
    const w2Path = join(dir, 'w2.pdf');
    const outPdf = join(dir, 'w2.redacted.pdf');
    const outTxt = join(dir, 'w2.redacted.txt');

    const w2Bytes = await createSyntheticW2Pdf();
    writeFileSync(w2Path, w2Bytes);

    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    // `--no-pixel-verify` skips post-burn pixel verification, so CLI exits 3 (review) unless `--accept-review`.
    const reviewCode = await runCli(
      [w2Path, '--out', outPdf, '--report-json', '--text-out', outTxt, '--ocr', 'never', '--no-pixel-verify'],
      {
        writeOut: (l) => stdoutLines.push(l),
        writeErr: (l) => stderrLines.push(l),
      },
    );

    expect(reviewCode).toBe(3);
    const stdoutAll = stdoutLines.join('\n');
    const stderrAll = stderrLines.join('\n');
    const combinedIo = `${stdoutAll}\n${stderrAll}`;

    for (const secret of ['900-00-1234', 'ALEXANDER', 'VANCE', 'EVERGREEN', 'CTL-884129']) {
      expect(combinedIo).not.toContain(secret);
    }

    const parsed: unknown = JSON.parse(stdoutAll);
    expect(typeof parsed).toBe('object');
    const txtContent = readFileSync(outTxt, 'utf8');
    expect(txtContent).toContain('$185,400.00');
    expect(txtContent).not.toContain('900-00-1234');

    // With `--accept-review`, review results exit 0 (`--force` required to replace existing output).
    const acceptedCode = await runCli(
      [w2Path, '--out', outPdf, '--ocr', 'never', '--accept-review', '--force'],
      { writeOut: () => {}, writeErr: () => {} },
    );
    expect(acceptedCode).toBe(0);

    const bBytes = await createSyntheticMultiPage1099BPdf(2);
    mkdirSync(inDir, { recursive: true });
    writeFileSync(join(inDir, 'a_w2.pdf'), w2Bytes);
    writeFileSync(join(inDir, 'b_1099b.pdf'), bBytes);

    const batchOut: string[] = [];
    const batchCode = await runCli([inDir, '--out', outDir, '--text-out', txtDir, '--ocr', 'never', '--no-ner', '--accept-review'], {
      writeOut: (l) => batchOut.push(l),
      writeErr: () => {},
    });
    expect(batchCode).toBe(0);
    expect(batchOut.length).toBe(2);
    expect(batchOut.join('\n')).not.toContain('900-00-1234');
  });
});
