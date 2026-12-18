#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function runChecked(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (res.status !== 0) {
    throw new Error(
      `Command failed (exit ${String(res.status)}): ${cmd} ${args.join(' ')}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
    );
  }
  return res;
}

function runExpectStatus(cmd, args, expectedStatus, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (res.status !== expectedStatus) {
    throw new Error(
      `Expected exit ${expectedStatus}, got ${String(res.status)} for: ${cmd} ${args.join(' ')}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
    );
  }
  return res;
}

const tmpDir = mkdtempSync(join(tmpdir(), 'tach-redact-smoke-'));
let tarballPath = '';

try {
  const tarballName = execFileSync('npm', ['pack', '--silent'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  tarballPath = join(REPO_ROOT, tarballName);
  if (!existsSync(tarballPath)) {
    throw new Error(`Expected packed tarball at ${tarballPath}`);
  }

  runChecked('npm', ['init', '-y'], { cwd: tmpDir });
  runChecked('npm', ['install', '--no-audit', '--no-fund', '--omit=peer', tarballPath], { cwd: tmpDir });

  // 1. CLI --help exits 0
  const helpRes = runExpectStatus('npx', ['--no-install', 'tach-redact', '--help'], 0, { cwd: tmpDir });
  if (!helpRes.stdout.includes('Usage:')) {
    throw new Error('Help output missing Usage:');
  }

  // 2. Invalid CLI flags return exit code 2 consistently
  runExpectStatus('npx', ['--no-install', 'tach-redact', '--unknown-flag'], 2, { cwd: tmpDir });
  runExpectStatus(
    'npx',
    ['--no-install', 'tach-redact', 'in.pdf', '--out', 'out.pdf', '--ocr', 'invalid-mode'],
    2,
    { cwd: tmpDir },
  );

  // 3. Missing PII-named input exits 1 and never echoes the raw PII filename
  const missingRes = runExpectStatus(
    'npx',
    ['--no-install', 'tach-redact', '--no-ner', '/nonexistent/Alex_Example_900-00-1234.pdf', '--out', join(tmpDir, 'out.pdf')],
    1,
    { cwd: tmpDir },
  );
  if (missingRes.stderr.includes('Alex_Example') || missingRes.stderr.includes('900-00-1234')) {
    throw new Error(`Missing-file stderr leaked raw PII filename: ${missingRes.stderr}`);
  }

  // 4. Strict TypeScript consumer check WITHOUT @types/node globals and with skipLibCheck: false
  const consumerTs = [
    "import { redactPdf } from '@tach-tax/redact';",
    "import { BrowserCanvasAdapter } from '@tach-tax/redact/browser';",
    "import { runCli, redactPdfBufferNode } from '@tach-tax/redact/cli';",
    'export const refs = { redactPdf, BrowserCanvasAdapter, runCli, redactPdfBufferNode };',
    '',
  ].join('\n');
  writeFileSync(join(tmpDir, 'consumer.ts'), consumerTs, 'utf8');
  writeFileSync(
    join(tmpDir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          skipLibCheck: false,
          noEmit: true,
          target: 'ES2023',
          lib: ['ES2023', 'DOM'],
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          types: [],
        },
        include: ['consumer.ts'],
      },
      null,
      2,
    ),
    'utf8',
  );
  const tscBin = join(REPO_ROOT, 'node_modules', '.bin', 'tsc');
  runExpectStatus(tscBin, ['--noEmit', '-p', join(tmpDir, 'tsconfig.json')], 0, { cwd: tmpDir });

  // 5. Install @napi-rs/canvas and verify digital, scan, review (exit 3), accept-review (exit 0), and blocked (exit 1)
  runChecked('npm', ['install', '--no-audit', '--no-fund', '@napi-rs/canvas@1.2.1'], { cwd: tmpDir });

  runChecked(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
        import fs from "node:fs";
        import { createCanvas } from "@napi-rs/canvas";
        import { PDFDocument, StandardFonts } from "pdf-lib";

        const w2 = await PDFDocument.create();
        const p1 = w2.addPage([612, 792]);
        const f = await w2.embedFont(StandardFonts.Helvetica);
        p1.drawText("Form W-2 Wage and Tax Statement 2025", { x: 40, y: 740, size: 12, font: f });
        p1.drawText("Employee Name: Alex Example", { x: 40, y: 700, size: 10, font: f });
        p1.drawText("Employee SSN: 900-00-1234", { x: 40, y: 680, size: 10, font: f });
        p1.drawText("Box 1 Wages: $125,000.00", { x: 40, y: 650, size: 10, font: f });
        fs.writeFileSync("Alex_Example_W2.pdf", await w2.save());

        const c = createCanvas(1700, 2200);
        const ctx = c.getContext("2d");
        ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, 1700, 2200);
        ctx.fillStyle = "#000000"; ctx.font = "bold 40px sans-serif";
        ctx.fillText("Form W-2 Wage and Tax Statement 2025", 100, 200);
        ctx.font = "34px sans-serif";
        ctx.fillText("Employee SSN: 900-00-5678", 100, 320);
        ctx.fillText("Box 1 Wages: $98,500.00", 100, 420);
        const scan = await PDFDocument.create();
        const sp = scan.addPage([612, 792]);
        const img = await scan.embedPng(c.toBuffer("image/png"));
        sp.drawImage(img, { x: 0, y: 0, width: 612, height: 792 });
        fs.writeFileSync("scan.pdf", await scan.save());
      `,
    ],
    { cwd: tmpDir },
  );

  // Digital smoke WITHOUT --accept-review MUST exit 3 (review)
  const digitalReview = runExpectStatus(
    'npx',
    [
      '--no-install',
      'tach-redact',
      'Alex_Example_W2.pdf',
      '--out',
      'digital.redacted.pdf',
      '--text-out',
      'digital.txt',
      '--cache-dir',
      'empty-cache',
      '--no-ner',
      '--report-json',
    ],
    3,
    { cwd: tmpDir },
  );
  const digitalReport = JSON.parse(digitalReview.stdout);
  const digitalTxt = readFileSync(join(tmpDir, 'digital.txt'), 'utf8');
  if (digitalReport.written !== true || digitalReport.assuranceLevel !== 'review') {
    throw new Error(`Unexpected digital review report: ${digitalReview.stdout}`);
  }
  if (digitalReport.inputFile !== 'file-1' || digitalReview.stdout.includes('Alex_Example')) {
    throw new Error(`Digital JSON report leaked raw input filename: ${digitalReview.stdout}`);
  }
  if (digitalReport.report.countsByCategory.SSN < 1 || digitalReport.report.countsByCategory.NAME < 1) {
    throw new Error('Digital smoke missed SSN or NAME redaction');
  }
  if (digitalTxt.includes('900-00-1234') || digitalTxt.includes('Alex Example')) {
    throw new Error('PII leaked into digital.txt');
  }
  if (!digitalTxt.includes('$125,000.00')) {
    throw new Error('Wages lost in digital.txt');
  }

  // Digital smoke WITH --accept-review MUST exit 0
  runExpectStatus(
    'npx',
    [
      '--no-install',
      'tach-redact',
      'Alex_Example_W2.pdf',
      '--out',
      'digital.accepted.pdf',
      '--cache-dir',
      'empty-cache',
      '--no-ner',
      '--accept-review',
    ],
    0,
    { cwd: tmpDir },
  );

  // This installation has no Paddle models, even when the host has a populated cache.
  const missing = runExpectStatus(
    'npx',
    ['--no-install', 'tach-redact', 'scan.pdf', '--out', 'missing.pdf', '--cache-dir', 'empty-cache', '--no-ner'],
    2,
    { cwd: tmpDir },
  );
  if (!missing.stderr.includes('tach-redact setup') || !missing.stderr.includes('--ocr-engine tesseract') ||
      existsSync(join(tmpDir, 'missing.pdf'))) {
    throw new Error('Missing Tiny models must stop scan processing and explain how to enable OCR.');
  }

  // Scanned smoke WITHOUT --accept-review MUST exit 3 (NER disabled -> review)
  const scanReview = runExpectStatus(
    'npx',
    [
      '--no-install',
      'tach-redact',
      'scan.pdf',
      '--out',
      'scan.redacted.pdf',
      '--text-out',
      'scan.txt',
      '--ocr-engine',
      'tesseract',
      '--no-ner',
      '--report-json',
    ],
    3,
    { cwd: tmpDir },
  );
  const scanReport = JSON.parse(scanReview.stdout);
  const scanTxt = readFileSync(join(tmpDir, 'scan.txt'), 'utf8');
  if (!scanReport.report.selfAudit.passed || scanReport.report.selfAudit.verdict !== 'pass') {
    throw new Error(`Scan audit did not pass: ${scanReview.stdout}`);
  }
  if (!scanReport.report.ocrPages.includes(0) || scanReport.report.countsByCategory.SSN < 1) {
    throw new Error('Scan OCR or SSN redaction failed');
  }
  if (scanTxt.includes('900-00-5678')) {
    throw new Error('Scan SSN leaked in scan.txt');
  }

  // Scanned smoke WITH --accept-review MUST exit 0
  runExpectStatus(
    'npx',
    ['--no-install', 'tach-redact', 'scan.pdf', '--out', 'scan.accepted.pdf', '--ocr-engine', 'tesseract', '--no-ner', '--accept-review'],
    0,
    { cwd: tmpDir },
  );

  // Blocked smoke (image-only scan with --ocr never) MUST exit 1 and NOT create output file
  const blockedRes = runExpectStatus(
    'npx',
    [
      '--no-install',
      'tach-redact',
      'scan.pdf',
      '--out',
      'scan.blocked.pdf',
      '--ocr',
      'never',
      '--no-ner',
      '--no-pixel-verify',
      '--report-json',
    ],
    1,
    { cwd: tmpDir },
  );
  const blockedReport = JSON.parse(blockedRes.stdout);
  if (blockedReport.written !== false || blockedReport.assuranceLevel !== 'blocked') {
    throw new Error(`Expected blocked report with written=false: ${blockedRes.stdout}`);
  }
  if (existsSync(join(tmpDir, 'scan.blocked.pdf'))) {
    throw new Error('Blocked run unexpectedly wrote output PDF');
  }

  console.log(`Clean-room tarball smoke PASSED (${tarballName}): CLI exit codes 0/1/2/3, strict TS consumer, digital + OCR scan + blocked checks verified.`);
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
  if (tarballPath && existsSync(tarballPath)) {
    rmSync(tarballPath, { force: true });
  }
}
