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
import { burnForTestInspection } from './helpers/burnInspect.ts';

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

    for (const preserved of ['$185,400.00', '$38,210.50', '$23,000.00', '$14,200.00', '$42,500.00', '$1,601.60', '$14,890.00', 'RSU', 'CASDI', 'CA']) {
      expect(outText).toContain(preserved);
    }
    expect(outText).not.toContain('12-3456789');
    expect(res.report.countsByCategory.EIN).toBeGreaterThanOrEqual(1);

    const resKeepEin = await redactPdfBufferNode(input, { redactEin: false, ocrMode: 'never' });
    expect(resKeepEin.report.selfAudit.leakedValueCount).toBe(0);
    const { extractedText: outKeepEin } = await burnForTestInspection(input, { redactEin: false, ocrMode: 'never' });
    expect(outKeepEin).toContain('12-3456789');
    expect(outKeepEin).toContain('$185,400.00');
  });

  it('Multi-page 1099-B with unlabelled all-digit CUSIPs goes to honest privacyUncertain review and withholds export', async () => {
    const input = await createSyntheticMultiPage1099BPdf(3);
    const res = await redactPdfBufferNode(input, { ocrMode: 'never' });

    expect(res.report.pageCount).toBe(3);
    expect(res.report.formTypesDetected).toContain('1099-B');
    expect(res.report.countsByCategory.SSN).toBeGreaterThanOrEqual(3);
    expect(res.report.countsByCategory.NAME).toBeGreaterThanOrEqual(3);
    expect(res.report.countsByCategory.ACCOUNT_NUMBER).toBeGreaterThanOrEqual(3);
    expect(res.report.countsByCategory.DOB).toBeGreaterThanOrEqual(1);
    expect(res.report.countsByCategory.EMAIL).toBeGreaterThanOrEqual(1);
    expect(res.report.countsByCategory.PHONE).toBeGreaterThanOrEqual(1);
    // Unlabelled all-digit CUSIPs (037833100, 594918104) default to `ambiguous` -> honest review (withheld).
    expect(res.verdict).toBe('review');
    expect(res.withheld).toBe(true);
    expect(res.pdfBytes.byteLength).toBe(0);
    expect(res.report.ledger?.ambiguousKept).toBeGreaterThanOrEqual(6);
  });

  it('1099-DIV: scrubs ROSE BOND and 666-12-3456 while preserving Edward Jones, dividends, NY, and "US Treasury Bond Fund"', async () => {
    const input = await createSynthetic1099DivPdf();
    const res = await redactPdfBufferNode(input, { ocrMode: 'never' });

    // Edward Jones is a person-named brokerage without a legal-entity suffix (LLC/Inc.), so the independent
    // output witness (which has zero brand-allowlist exemption) honestly flags OUTPUT_NER_FINDING -> review.
    expect(res.verdict).toBe('review');
    expect(res.withheld).toBe(true);
    expect(res.report.selfAudit.leakedValueCount).toBe(0);
    expect(res.report.selfAudit.residualPatternCount).toBe(0);
    expect(res.report.countsByCategory.SSN).toBeGreaterThanOrEqual(1);
    expect(res.report.countsByCategory.NAME).toBeGreaterThanOrEqual(1);
    expect(res.report.countsByCategory.STREET_ADDRESS).toBeGreaterThanOrEqual(1);

    const { extractedText: outText } = await burnForTestInspection(input, { ocrMode: 'never', enableNer: true });
    expect(outText).not.toContain('666-12-3456');
    expect(outText).not.toContain('ROSE BOND');
    expect(outText).not.toContain('118 OAK RIDGE LANE');

    for (const preserved of ['Edward Jones', '$4,820.50', '$3,910.00', '$142.30', '$1,250.00', 'NY', 'Bond']) {
      expect(outText).toContain(preserved);
    }
  });

  it('Scanned image-only W-2: auto-triggers OCR, redacts synthetic SSN & DOB, and withholds when NER disabled / form incomplete', async () => {
    const input = await createSyntheticScannedW2Pdf();
    const res = await redactPdfBufferNode(input, { ocrMode: 'auto', enableNer: false });

    expect(res.report.ocrPages).toEqual([0]);
    expect(res.report.countsByCategory.SSN).toBeGreaterThanOrEqual(1);
    expect(res.report.countsByCategory.DOB).toBeGreaterThanOrEqual(1);
    expect(res.verdict).toBe('review');
    expect(res.withheld).toBe(true);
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
    // `--no-pixel-verify` skips post-burn pixel verification -> privacy-uncertain review (exit 3, outputs withheld!)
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

    const parsed = JSON.parse(stdoutAll) as { written: boolean; privacyUncertain: boolean };
    expect(parsed.written).toBe(false);
    expect(parsed.privacyUncertain).toBe(true);

    // Verified run (real NER + OCR) writes PDF and audited text cleanly and exits 0.
    const verifiedCode = await runCli(
      [w2Path, '--out', outPdf, '--text-out', outTxt, '--ocr', 'auto'],
      { writeOut: () => {}, writeErr: () => {} },
    );
    expect(verifiedCode).toBe(0);
    const txtContent = readFileSync(outTxt, 'utf8');
    expect(txtContent).toContain('$185,400.00');
    expect(txtContent).not.toContain('900-00-1234');

    const bBytes = await createSyntheticMultiPage1099BPdf(2);
    mkdirSync(inDir, { recursive: true });
    writeFileSync(join(inDir, 'a_w2.pdf'), w2Bytes);
    writeFileSync(join(inDir, 'b_1099b.pdf'), bBytes);

    const batchOut: string[] = [];
    const batchCode = await runCli([inDir, '--out', outDir, '--text-out', txtDir, '--ocr', 'never', '--no-ner', '--accept-review'], {
      writeOut: (l) => batchOut.push(l),
      writeErr: () => {},
    });
    // Privacy-uncertain batch with --no-ner exits 3 (never releases unverified outputs) and leaks zero PII.
    expect(batchCode).toBe(3);
    expect(batchOut.length).toBe(2);
    expect(batchOut.join('\n')).not.toContain('900-00-1234');
  });
});
