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

  // 4a. Strict TypeScript consumer check with DOM lib and skipLibCheck: false
  // Confirm private handoff doc is NOT inside the packed tarball
  const tarList = execFileSync('tar', ['-tzf', tarballPath], { encoding: 'utf8' });
  const forbiddenTarEntries = ['redaction-first-epic', 'dist/core/prepare.', 'dist/core/formCells.', 'dist/core/formManifests.', 'dist/core/manifestAnchors.', 'dist/core/yearRoles.', 'dist/cli/prepare.'];
  const leakedEntries = forbiddenTarEntries.filter((bad) => tarList.includes(bad));
  if (leakedEntries.length > 0) {
    throw new Error(`Forbidden or obsolete files leaked into packed tarball: ${leakedEntries.join(', ')}`);
  }

  const consumerTs = [
    "import { redactPdf, buildAgentExport, buildRedactWorkerResponse, buildSafeOutputFilename, computeAssurance, REDACTION_CATEGORIES } from '@tach-tax/redact';",
    "import type { OcrMode, RedactionReport, AssuranceLevel, AssuranceReason } from '@tach-tax/redact/types';",
    "import type { WorkerRequest, WorkerResponse, WorkerStage } from '@tach-tax/redact/protocol';",
    "import { BrowserCanvasAdapter } from '@tach-tax/redact/browser';",
    "import { runCli, redactPdfBufferNode, redactPdfFile } from '@tach-tax/redact/cli';",
    'export type _Check = [OcrMode, RedactionReport, AssuranceLevel, AssuranceReason, WorkerRequest, WorkerResponse, WorkerStage];',
    'export const refs = { redactPdf, buildAgentExport, buildRedactWorkerResponse, buildSafeOutputFilename, computeAssurance, REDACTION_CATEGORIES, BrowserCanvasAdapter, runCli, redactPdfBufferNode, redactPdfFile };',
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

  // 4b. Strict non-DOM Node-only TypeScript consumer (no DOM lib, no @types/node) against core + cli declarations
  const nodeConsumerTs = [
    "import { redactPdf, buildAgentExport, buildRedactWorkerResponse, buildSafeOutputFilename, computeAssurance, REDACTION_CATEGORIES } from '@tach-tax/redact';",
    "import { runCli, redactPdfBufferNode, redactPdfFile } from '@tach-tax/redact/cli';",
    'export const refs = { redactPdf, buildAgentExport, buildRedactWorkerResponse, buildSafeOutputFilename, computeAssurance, REDACTION_CATEGORIES, runCli, redactPdfBufferNode, redactPdfFile };',
    '',
  ].join('\n');
  writeFileSync(join(tmpDir, 'consumer-nodom.ts'), nodeConsumerTs, 'utf8');
  writeFileSync(
    join(tmpDir, 'tsconfig.nodom.json'),
    JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          skipLibCheck: false,
          noEmit: true,
          target: 'ES2023',
          lib: ['ES2023'],
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          types: [],
        },
        include: ['consumer-nodom.ts'],
      },
      null,
      2,
    ),
    'utf8',
  );
  runExpectStatus(tscBin, ['--noEmit', '-p', join(tmpDir, 'tsconfig.nodom.json')], 0, { cwd: tmpDir });

  // 5. Install @napi-rs/canvas + onnxruntime-node and verify sealed 3-way contract in CLI
  runChecked('npm', ['install', '--no-audit', '--no-fund', '@napi-rs/canvas@1.2.1', 'onnxruntime-node@1.31.1'], { cwd: tmpDir });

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
        p1.drawText("a Employee's social security number", { x: 40, y: 716, size: 8, font: f });
        p1.drawText("900-00-1234", { x: 40, y: 700, size: 10, font: f });
        p1.drawText("b Employer identification number (EIN)", { x: 180, y: 716, size: 8, font: f });
        p1.drawText("12-3456789", { x: 180, y: 700, size: 10, font: f });
        p1.drawText("e Employee's name", { x: 40, y: 676, size: 8, font: f });
        p1.drawText("ALEXANDER J VANCE", { x: 40, y: 660, size: 10, font: f });
        p1.drawText("742 EVERGREEN TERRACE", { x: 40, y: 644, size: 10, font: f });
        p1.drawText("SAN FRANCISCO, CA 94105", { x: 40, y: 628, size: 10, font: f });
        p1.drawText("Box 1 Wages: $125,000.00", { x: 300, y: 700, size: 10, font: f });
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

  // Digital smoke WITH --no-ner MUST exit 3 AND WITHHOLD PDF/text (privacyUncertain: true)
  const digitalReview = runExpectStatus(
    'npx',
    [
      '--no-install',
      'tach-redact',
      'Alex_Example_W2.pdf',
      '--out',
      'digital.withheld.pdf',
      '--text-out',
      'digital.withheld.txt',
      '--cache-dir',
      'empty-cache',
      '--no-ner',
      '--report-json',
    ],
    3,
    { cwd: tmpDir },
  );
  const digitalReport = JSON.parse(digitalReview.stdout);
  if (
    digitalReport.written !== false ||
    digitalReport.assuranceLevel !== 'review' ||
    digitalReport.privacyUncertain !== true ||
    existsSync(join(tmpDir, 'digital.withheld.pdf')) ||
    existsSync(join(tmpDir, 'digital.withheld.txt'))
  ) {
    throw new Error(`Privacy-uncertain review failed to withhold PDF/text: ${digitalReview.stdout}`);
  }
  if (digitalReport.inputFile !== 'file-1' || digitalReview.stdout.includes('Alex_Example')) {
    throw new Error(`Digital JSON report leaked raw input filename: ${digitalReview.stdout}`);
  }

  // Digital smoke WITH real models (default PaddleOCR Tiny + Mozilla NER) MUST exit 0 and write verified outputs
  const digitalVerified = runExpectStatus(
    'npx',
    [
      '--no-install',
      'tach-redact',
      'Alex_Example_W2.pdf',
      '--out',
      'digital.verified.pdf',
      '--text-out',
      'digital.verified.txt',
      '--report-json',
    ],
    0,
    { cwd: tmpDir },
  );
  const verifiedReport = JSON.parse(digitalVerified.stdout);
  const verifiedTxt = readFileSync(join(tmpDir, 'digital.verified.txt'), 'utf8');
  if (verifiedReport.written !== true || verifiedReport.assuranceLevel !== 'verified') {
    throw new Error(`Expected verified digital W-2 with real models: ${digitalVerified.stdout}`);
  }
  if (verifiedTxt.includes('900-00-1234') || verifiedTxt.includes('ALEXANDER') || verifiedTxt.includes('EVERGREEN')) {
    throw new Error('PII leaked into verified audited text');
  }
  if (!verifiedTxt.includes('$125,000.00')) {
    throw new Error('Wages lost in verified audited text');
  }
  if (verifiedTxt.includes('12-3456789')) {
    throw new Error('EIN survived in verified audited text under v0.5.0 unconditional EIN redaction');
  }
  const keepEinRejected = runExpectStatus(
    'npx',
    ['--no-install', 'tach-redact', 'Alex_Example_W2.pdf', '--out', 'keep-ein.pdf', '--keep-ein'],
    2,
    { cwd: tmpDir },
  );
  if (!keepEinRejected.stderr.includes('Unknown CLI flag') || existsSync(join(tmpDir, 'keep-ein.pdf'))) {
    throw new Error(`Expected --keep-ein to fail closed with exit 2: ${keepEinRejected.stderr}`);
  }

  // Missing Paddle models on scan exits 2 with clear setup guidance
  const missing = runExpectStatus(
    'npx',
    ['--no-install', 'tach-redact', 'scan.pdf', '--out', 'missing.pdf', '--cache-dir', 'empty-cache', '--no-ner'],
    2,
    { cwd: tmpDir },
  );
  if (
    !missing.stderr.includes('tach-redact setup') ||
    !missing.stderr.includes('--ocr-engine tesseract') ||
    existsSync(join(tmpDir, 'missing.pdf'))
  ) {
    throw new Error('Missing Tiny models must stop scan processing and explain how to enable OCR.');
  }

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

  console.log(`Clean-room tarball smoke PASSED (${tarballName}): CLI exit codes 0/1/2/3, non-DOM TS consumer, real-model verified + withheld review + blocked checks verified.`);
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
  if (tarballPath && existsSync(tarballPath)) {
    rmSync(tarballPath, { force: true });
  }
}
