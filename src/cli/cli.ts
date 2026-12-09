import { readdirSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { buildSafeOutputFilename } from '../core/assurance.ts';
import type { AssuranceLevel, OcrMode, RedactionReport } from '../core/types.ts';
import { createNodeAdapters, redactPdfFile } from './index.ts';

export interface ParsedCliArgs {
  readonly input: string;
  readonly out: string;
  readonly reportJson: boolean;
  readonly textOut?: string;
  readonly redactEin: boolean;
  readonly enableNer: boolean;
  readonly modelDir?: string;
  readonly ocrDataPath?: string;
  readonly ocrMode: OcrMode;
  readonly verifyOutputPixels: boolean;
  readonly acceptReview: boolean;
  readonly allowUnverified: boolean;
  readonly keepFilenames: boolean;
  readonly help: boolean;
}

export interface CliIo {
  writeOut(line: string): void;
  writeErr(line: string): void;
}

const DEFAULT_IO: CliIo = {
  writeOut: (line) => process.stdout.write(`${line}\n`),
  writeErr: (line) => process.stderr.write(`${line}\n`),
};

const HELP_TEXT = [
  'Usage:',
  '  tach-redact <input.pdf|dir> --out <output.pdf|dir> [options]',
  '',
  'Options:',
  '  --out <path>              Output PDF file or directory (required; must differ from input)',
  '  --report-json             Emit JSON redaction summary to stdout (counts, boxes, assurance, basenames only)',
  '  --text-out <path>         Write clean redacted plain text file or directory',
  '  --redact-ein              Also redact employer/payer EINs (kept visible by default)',
  '  --no-ner                  Disable local ONNX NER layer (assurance -> review: NER_DISABLED)',
  '  --model-dir <dir>         Directory containing Mozilla/smart-pii-redactor-v1-onnx assets',
  '  --ocr-data <path>         Path to local SHA-256-verified eng.traineddata (or .gz) for OCR',
  '  --ocr <auto|always|never> Local OCR fallback policy for scanned pages (default: auto)',
  '  --no-pixel-verify         Skip post-burn output pixel OCR verification (assurance -> review)',
  '  --accept-review           Exit 0 (instead of 3) when assurance level is review',
  '  --allow-unverified        Write output even when assurance level is blocked (still exits 1)',
  '  --keep-filenames          Keep source filenames in directory mode instead of redacted-N.pdf',
  '  -h, --help                Show this help message',
  '',
  'Exit codes:',
  '  0  verified (or review with --accept-review)',
  '  1  blocked (audit leak, residual pixel finding, unscanned page, or visual bar failure)',
  '  2  invalid arguments',
  '  3  review required (zero redactions, missing expected identifier, NER off/unavailable, unread regions, etc.)',
].join('\n');

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let input = '';
  let out = '';
  let reportJson = false;
  let textOut: string | undefined;
  let redactEin = false;
  let enableNer = true;
  let modelDir: string | undefined;
  let ocrDataPath: string | undefined;
  let ocrMode: OcrMode = 'auto';
  let verifyOutputPixels = true;
  let acceptReview = false;
  let allowUnverified = false;
  let keepFilenames = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--out' || arg === '-o') {
      const val = argv[i + 1];
      if (val === undefined) throw new Error(`${arg} requires a path argument.`);
      out = val;
      i += 1;
    } else if (arg === '--report-json') {
      reportJson = true;
    } else if (arg === '--text-out') {
      const val = argv[i + 1];
      if (val === undefined) throw new Error('--text-out requires a path argument.');
      textOut = val;
      i += 1;
    } else if (arg === '--redact-ein') {
      redactEin = true;
    } else if (arg === '--no-ner') {
      enableNer = false;
    } else if (arg === '--no-pixel-verify') {
      verifyOutputPixels = false;
    } else if (arg === '--accept-review') {
      acceptReview = true;
    } else if (arg === '--allow-unverified') {
      allowUnverified = true;
    } else if (arg === '--keep-filenames') {
      keepFilenames = true;
    } else if (arg === '--model-dir') {
      const val = argv[i + 1];
      if (val === undefined) throw new Error('--model-dir requires a directory argument.');
      modelDir = val;
      i += 1;
    } else if (arg === '--ocr-data') {
      const val = argv[i + 1];
      if (val === undefined) throw new Error('--ocr-data requires a file path argument.');
      ocrDataPath = val;
      i += 1;
    } else if (arg === '--ocr') {
      const val = argv[i + 1];
      if (val !== 'auto' && val !== 'always' && val !== 'never') {
        throw new Error(`Invalid --ocr value "${val ?? ''}". Expected auto, always, or never.`);
      }
      ocrMode = val;
      i += 1;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else if (input.length === 0) {
      input = arg;
    } else {
      throw new Error(`Unexpected extra positional argument: ${arg}`);
    }
  }

  return {
    input,
    out,
    reportJson,
    ...(textOut !== undefined ? { textOut } : {}),
    redactEin,
    enableNer,
    ...(modelDir !== undefined ? { modelDir } : {}),
    ...(ocrDataPath !== undefined ? { ocrDataPath } : {}),
    ocrMode,
    verifyOutputPixels,
    acceptReview,
    allowUnverified,
    keepFilenames,
    help,
  };
}

interface PdfJob {
  readonly inputPath: string;
  readonly outputPath: string;
  readonly textOutPath?: string;
}

function collectPdfJobs(
  inputPath: string,
  outPath: string,
  textOutPath?: string,
  keepFilenames = false,
): PdfJob[] {
  const absIn = resolve(inputPath);
  const absOut = resolve(outPath);
  const absTextOut = textOutPath !== undefined ? resolve(textOutPath) : undefined;
  const stat = statSync(absIn);

  if (stat.isFile()) {
    if (absIn === absOut) {
      throw new Error('Refusing to overwrite input PDF: --out path must differ from input path.');
    }
    return [{ inputPath: absIn, outputPath: absOut, ...(absTextOut !== undefined ? { textOutPath: absTextOut } : {}) }];
  }

  if (stat.isDirectory()) {
    if (absIn === absOut) {
      throw new Error('Refusing to overwrite input directory: --out directory must differ from input directory.');
    }
    const found: string[] = [];
    const walk = (dir: string): void => {
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.pdf')) {
          found.push(full);
        }
      }
    };
    walk(absIn);
    if (found.length === 0) {
      throw new Error('No .pdf files found in input directory.');
    }

    return found.map((full, idx) => {
      // P1-8: Default to privacy-safe neutral output filenames (`redacted-N.pdf`) in directory mode
      const outName = keepFilenames ? basename(full) : buildSafeOutputFilename(idx);
      const dstPdf = join(absOut, outName);
      if (resolve(full) === resolve(dstPdf)) {
        throw new Error(`Refusing to overwrite input PDF "${basename(full)}".`);
      }
      const dstTxt = absTextOut !== undefined ? join(absTextOut, outName.replace(/\.pdf$/i, '.txt')) : undefined;
      return { inputPath: full, outputPath: dstPdf, ...(dstTxt !== undefined ? { textOutPath: dstTxt } : {}) };
    });
  }

  throw new Error('Input path is neither a regular file nor a directory.');
}

interface PublicJobSummary {
  readonly inputFile: string;
  readonly outputFile: string;
  readonly written: boolean;
  readonly nerLoaded: boolean;
  readonly nerStatus: 'loaded' | 'disabled' | 'unavailable';
  readonly assuranceLevel: AssuranceLevel;
  readonly assuranceReasons: readonly string[];
  readonly report: RedactionReport;
}

export async function runCli(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    io.writeOut(HELP_TEXT);
    return 0;
  }
  if (parsed.input.length === 0 || parsed.out.length === 0) {
    io.writeErr('Error: <input.pdf|dir> and --out <output.pdf|dir> are required.\n');
    io.writeErr(HELP_TEXT);
    return 2;
  }

  const jobs = collectPdfJobs(parsed.input, parsed.out, parsed.textOut, parsed.keepFilenames);
  const managed = await createNodeAdapters({
    enableNer: parsed.enableNer,
    ocrMode: parsed.ocrMode,
    ...(parsed.modelDir !== undefined ? { modelDir: parsed.modelDir } : {}),
    ...(parsed.ocrDataPath !== undefined ? { ocrDataPath: parsed.ocrDataPath } : {}),
  });

  if (parsed.enableNer && !managed.modelLoaded && managed.nerWarning !== undefined) {
    io.writeErr(`Warning: ${managed.nerWarning}`);
  }

  const summaries: PublicJobSummary[] = [];
  let anyBlocked = false;
  let anyReview = false;
  const nerStatus: 'loaded' | 'disabled' | 'unavailable' = !parsed.enableNer
    ? 'disabled'
    : managed.modelLoaded
      ? 'loaded'
      : 'unavailable';

  try {
    for (const job of jobs) {
      const { result, written } = await redactPdfFile(
        job.inputPath,
        job.outputPath,
        {
          redactEin: parsed.redactEin,
          ocrMode: parsed.ocrMode,
          enableNer: parsed.enableNer,
          verifyOutputPixels: parsed.verifyOutputPixels,
          allowUnverified: parsed.allowUnverified,
          ...(job.textOutPath !== undefined ? { textOutPath: job.textOutPath } : {}),
        },
        managed.adapters,
      );
      const assurance = result.report.assurance;
      summaries.push({
        inputFile: basename(job.inputPath),
        outputFile: basename(job.outputPath),
        written,
        nerLoaded: managed.modelLoaded,
        nerStatus,
        assuranceLevel: assurance.level,
        assuranceReasons: assurance.reasons.map((r) => r.code),
        report: result.report,
      });
      if (assurance.level === 'blocked') anyBlocked = true;
      if (assurance.level === 'review') anyReview = true;
    }
  } finally {
    await managed.dispose();
  }

  if (parsed.reportJson) {
    const payload = summaries.length === 1 ? summaries[0] : { files: summaries };
    io.writeOut(JSON.stringify(payload, null, 2));
  } else {
    for (const s of summaries) {
      const r = s.report;
      const cats = Object.entries(r.countsByCategory)
        .filter(([, count]) => count > 0)
        .map(([cat, count]) => `${cat}=${count}`)
        .join(', ');
      const reasonStr = s.assuranceReasons.length > 0 ? ` reasons=[${s.assuranceReasons.join(',')}]` : '';
      const statusLabel =
        s.assuranceLevel === 'blocked'
          ? 'BLOCKED'
          : s.assuranceLevel === 'review'
            ? 'REVIEW'
            : 'VERIFIED';
      io.writeOut(
        `${statusLabel} ${s.outputFile} | pages=${r.pageCount} ocr=${r.ocrPages.length} redactions=${r.totalRedactions} (${cats || 'none'}) | ner=${s.nerStatus} | audit=${r.selfAudit.passed ? 'PASS' : 'FAIL'}${reasonStr}`,
      );
    }
  }

  // P0-4: Single-owner CLI exit codes from computeAssurance: 1 on blocked, 3 on review unless --accept-review, 0 on verified.
  if (anyBlocked) return 1;
  if (anyReview && !parsed.acceptReview) return 3;
  return 0;
}
