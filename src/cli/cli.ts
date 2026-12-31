import type { PaddleVariant } from '../core/assets.ts';
import { DEFAULT_PADDLE_VARIANT, PaddleAssetError } from './paddleAssets.ts';
import { existsSync, statSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { buildSafeOutputFilename } from '../core/assurance.ts';
import type { AssuranceLevel, OcrMode, RedactionReport } from '../core/types.ts';
import { buildAuditedLayout } from '../core/layout.ts';
import { StdioLayoutProvider } from './layoutProvider.ts';
import {
  checkJsonOutput,
  collectPdfPaths,
  isPathInsideOrSameDir,
  isSameRealPathOrInode,
  OutputPathError,
  PublishPartialError,
  resolveCanonicalPath,
  validateOutputDestination,
} from './fsSafety.ts';
import { createNodeAdapters, redactPdfFile, type ManagedNodeAdapters } from './index.ts';

export class CliUsageError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export interface ParsedCliArgs {
  readonly input: string;
  readonly out: string;
  readonly reportJson: boolean;
  readonly textStdout: boolean;
  readonly layoutJson?: string;
  readonly layoutProvider?: string;
  readonly previewOut?: string;
  readonly includeFilenames: boolean;
  readonly textOut?: string;
  readonly enableNer: boolean;
  readonly modelDir?: string;
  readonly ocrDataPath?: string;
  readonly ocrMode: OcrMode;
  readonly ocrEngine: 'tesseract' | 'paddle';
  readonly variant: PaddleVariant;
  readonly cacheDir?: string;
  readonly verifyOutputPixels: boolean;
  readonly acceptReview: boolean;
  readonly keepFilenames: boolean;
  readonly force: boolean;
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
  '  tach-redact setup [--variant small|tiny] [--cache-dir <dir>] [--check]',
  '  tach-redact <input.pdf|dir> --out <output.pdf|dir> [options]',
  '',
  'Options:',
  '  -o, --out <path>          Verified output PDF file or directory (required; never written on review/blocked)',
  '  --preview-out <path>      Separate local-only preview PDF path for fidelity-only review (never --out)',
  '  --layout-json <path>      Write verified layout JSON file or directory',
  '  --text-stdout             Print verified lines only to stdout',
  '  --layout-provider <cmd>   Local geometry command for --layout-json',
  '  --report-json             Emit JSON redaction summary to stdout (neutral file IDs, counts, boxes, assurance)',
  '  --include-filenames       Include original input/output filenames in reports (omitted by default)',
  '  --text-out <path>         Write verified audited plain text file or directory',
  '  --no-ner                  Disable local ONNX NER layer (assurance -> review, privacyUncertain: true)',
  '  --model-dir <dir>         Directory containing Mozilla/smart-pii-redactor-v1-onnx assets',
  '  --ocr-engine <engine>     paddle (default, run tach-redact setup) or tesseract',
  '  --variant <small|tiny>    PP-OCRv6 model size for setup and OCR (default: tiny)',
  '  --cache-dir <dir>         PP-OCRv6 cache root (same as setup)',
  '  --ocr-data <path>         Path to SHA-256-verified Tesseract eng.traineddata (or .gz)',
  '  --ocr <auto|always|never> Local input OCR policy for scanned pages (default: auto)',
  '  --no-pixel-verify         Skip post-burn output pixel OCR verification (assurance -> review)',
  '  --accept-review           Acknowledge review exit status (never grants release on privacy-uncertain review)',
  '  --keep-filenames          Keep relative source paths in directory mode instead of redacted-N.pdf',
  '  --force                   Overwrite existing output files if they already exist',
  '  -h, --help                Show this help message',
  '',
  'Exit codes:',
  '  0  verified (or fidelity-only review with --accept-review)',
  '  1  blocked (audit leak, residual pixel finding, unscanned page, or visual bar failure)',
  '  2  invalid arguments, setup failed, or missing/corrupt Paddle assets',
  '  3  batch approval pending or review required (privacy-uncertain review withholds PDF/text export)',
].join('\n');

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let layoutJson: string | undefined;
  let previewOut: string | undefined;
  let layoutProvider: string | undefined;
  let textStdout = false;
  let input = '';
  let out = '';
  let reportJson = false;
  let includeFilenames = false;
  let textOut: string | undefined;
  let enableNer = true;
  let modelDir: string | undefined;
  let ocrDataPath: string | undefined;
  let ocrEngine: 'tesseract' | 'paddle' = 'paddle';
  let variant: PaddleVariant = DEFAULT_PADDLE_VARIANT;
  let cacheDir: string | undefined;
  let ocrMode: OcrMode = 'auto';
  let verifyOutputPixels = true;
  let acceptReview = false;
  let keepFilenames = false;
  let force = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--out' || arg === '-o') {
      const val = argv[i + 1];
      if (val === undefined) throw new CliUsageError(`${arg} requires a path argument.`);
      out = val;
      i += 1;
    } else if (arg === '--preview-out') {
      const val = argv[i + 1];
      if (val === undefined) throw new CliUsageError('--preview-out requires a path argument.');
      previewOut = val;
      i += 1;
    } else if (arg === '--text-stdout') {
      textStdout = true;
    } else if (arg === '--layout-json' || arg === '--layout-provider') {
      const val = argv[++i];
      if (!val?.trim() || val.startsWith('-')) throw new CliUsageError(`${arg} requires an argument.`);
      if (arg === '--layout-json') layoutJson = val;
      if (arg === '--layout-provider') layoutProvider = val;
    } else if (arg === '--report-json') {
      reportJson = true;
    } else if (arg === '--include-filenames') {
      includeFilenames = true;
    } else if (arg === '--text-out') {
      const val = argv[i + 1];
      if (val === undefined) throw new CliUsageError('--text-out requires a path argument.');
      textOut = val;
      i += 1;

    } else if (arg === '--no-ner') {
      enableNer = false;
    } else if (arg === '--no-pixel-verify') {
      verifyOutputPixels = false;
    } else if (arg === '--accept-review') {
      acceptReview = true;
    } else if (arg === '--keep-filenames') {
      keepFilenames = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--model-dir') {
      const val = argv[i + 1];
      if (val === undefined) throw new CliUsageError('--model-dir requires a directory argument.');
      modelDir = val;
      i += 1;
    } else if (arg === '--ocr-data') {
      const val = argv[i + 1];
      if (val === undefined) throw new CliUsageError('--ocr-data requires a file path argument.');
      ocrDataPath = val;
      i += 1;
    } else if (arg === '--ocr-engine') {
      const val = argv[++i];
      if (val !== 'tesseract' && val !== 'paddle') throw new CliUsageError('Expected --ocr-engine tesseract or paddle.');
      ocrEngine = val;
    } else if (arg === '--variant') {
      const val = argv[++i];
      if (val !== 'small' && val !== 'tiny') throw new CliUsageError('Expected --variant small or tiny.');
      variant = val;
    } else if (arg === '--cache-dir') {
      const val = argv[++i];
      if (!val?.trim() || val.startsWith('-')) throw new CliUsageError('Expected --cache-dir <dir>.');
      cacheDir = val;
    } else if (arg === '--ocr') {
      const val = argv[i + 1];
      if (val !== 'auto' && val !== 'always' && val !== 'never') {
        throw new CliUsageError('Invalid --ocr value. Expected auto, always, or never.');
      }
      ocrMode = val;
      i += 1;
    } else if (arg.startsWith('-')) {
      throw new CliUsageError('Unknown CLI flag. Run with --help to see supported options.');
    } else if (input.length === 0) {
      input = arg;
    } else {
      throw new CliUsageError('Unexpected extra positional argument.');
    }
  }

  if (layoutProvider && !layoutJson) throw new CliUsageError('A layout provider requires --layout-json.');
  if (textStdout && reportJson) throw new CliUsageError('Choose --text-stdout or --report-json.');
  return {
    textStdout,
    ...(layoutJson && { layoutJson }),
    ...(layoutProvider && { layoutProvider }),
    ...(previewOut !== undefined ? { previewOut } : {}),
    input,
    out,
    reportJson,
    includeFilenames,
    ...(textOut !== undefined ? { textOut } : {}),
    enableNer,
    ...(modelDir !== undefined ? { modelDir } : {}),
    ...(ocrDataPath !== undefined ? { ocrDataPath } : {}),
    ocrMode,
    ocrEngine,
    variant,
    ...(cacheDir && { cacheDir }),
    verifyOutputPixels,
    acceptReview,
    keepFilenames,
    force,
    help,
  };
}

interface PdfJob {
  readonly fileId: string;
  readonly safeOutputLabel: string;
  readonly safeTextLabel?: string;
  readonly inputPath: string;
  readonly outputPath: string;
  readonly outputLabel: string;
  readonly textOutPath?: string;
}

function collectPdfJobs(
  inputPath: string,
  outPath: string,
  textOutPath?: string,
  keepFilenames = false,
  force = false,
): PdfJob[] {
  const absIn = resolve(inputPath);
  const absOut = resolve(outPath);
  const absTextOut = textOutPath !== undefined ? resolve(textOutPath) : undefined;
  const stat = statSync(absIn);

  if (stat.isFile()) {
    validateOutputDestination(absOut, absIn, force, 'output PDF');
    if (absTextOut !== undefined) {
      validateOutputDestination(absTextOut, absIn, force, 'text output');
      if (isSameRealPathOrInode(absOut, absTextOut)) {
        throw new OutputPathError('Refusing to overwrite output PDF: --text-out path must differ.');
      }
    }
    return [
      {
        fileId: 'file-1',
        safeOutputLabel: 'output-1.pdf',
        ...(absTextOut !== undefined ? { safeTextLabel: 'output-1.txt' } : {}),
        inputPath: absIn,
        outputPath: absOut,
        outputLabel: basename(absOut),
        ...(absTextOut !== undefined ? { textOutPath: absTextOut } : {}),
      },
    ];
  }

  if (stat.isDirectory()) {
    if (isPathInsideOrSameDir(absIn, absOut)) {
      throw new OutputPathError('Refusing to write outputs inside input directory: --out directory must be outside input directory.');
    }
    if (absTextOut !== undefined && isPathInsideOrSameDir(absIn, absTextOut)) {
      throw new OutputPathError('Refusing to write text outputs inside input directory: --text-out directory must be outside input directory.');
    }
    const found = collectPdfPaths(absIn);
    const seenPdfDests = new Set<string>();
    const seenTxtDests = new Set<string>();
    const jobs: PdfJob[] = [];

    for (let idx = 0; idx < found.length; idx += 1) {
      const full = found[idx]!;
      const relOut = keepFilenames ? relative(absIn, full) : buildSafeOutputFilename(idx);
      const dstPdf = join(absOut, relOut);
      validateOutputDestination(dstPdf, full, force, `output PDF for job file-${idx + 1}`);
      const canonPdf = resolveCanonicalPath(dstPdf);
      if (seenPdfDests.has(canonPdf)) {
        throw new OutputPathError(`Output filename collision detected for job file-${idx + 1}; aborting before writing.`);
      }
      seenPdfDests.add(canonPdf);

      let dstTxt: string | undefined;
      if (absTextOut !== undefined) {
        dstTxt = join(absTextOut, relOut.replace(/\.pdf$/i, '.txt'));
        validateOutputDestination(dstTxt, full, force, `text output for job file-${idx + 1}`);
        if (isSameRealPathOrInode(dstPdf, dstTxt)) {
          throw new OutputPathError(`Text output path collides with PDF output path for job file-${idx + 1}.`);
        }
        const canonTxt = resolveCanonicalPath(dstTxt);
        if (seenTxtDests.has(canonTxt)) {
          throw new OutputPathError(`Text output filename collision detected for job file-${idx + 1}; aborting before writing.`);
        }
        seenTxtDests.add(canonTxt);
      }

      jobs.push({
        fileId: `file-${idx + 1}`,
        safeOutputLabel: `output-${idx + 1}.pdf`,
        ...(dstTxt !== undefined ? { safeTextLabel: `output-${idx + 1}.txt` } : {}),
        inputPath: full,
        outputPath: dstPdf,
        outputLabel: relOut,
        ...(dstTxt !== undefined ? { textOutPath: dstTxt } : {}),
      });
    }
    return jobs;
  }

  throw new Error('Input path is neither a regular file nor a directory.');
}

interface PublicJobSummary {
  readonly fileId: string;
  readonly inputFile: string;
  readonly outputFile: string;
  readonly written: boolean;
  readonly writtenFiles: readonly string[];
  readonly privacyUncertain?: boolean;
  readonly staleOutputPresent?: boolean;
  readonly nerLoaded: boolean;
  readonly nerStatus: 'loaded' | 'disabled' | 'unavailable';
  readonly assuranceLevel: AssuranceLevel;
  readonly assuranceReasons: readonly string[];
  readonly error?: string;
  readonly report?: RedactionReport;
}

export async function runCli(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  if (argv[0] === 'setup') {
    if (argv.includes('--help') || argv.includes('-h')) {
      io.writeOut(HELP_TEXT);
      return 0;
    }
    try {
      const { setup } = await import('./setup.ts');
      io.writeOut(await setup(argv.slice(1)));
      return 0;
    } catch (err) {
      io.writeErr(err instanceof Error && !('code' in err) ? err.message : 'PP-OCRv6 setup failed.');
      return 2;
    }
  }
  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    if (err instanceof CliUsageError) {
      io.writeErr(`Error: ${err.message}\n`);
      io.writeErr(HELP_TEXT);
      return 2;
    }
    throw err;
  }
  if (parsed.help) {
    io.writeOut(HELP_TEXT);
    return 0;
  }

  if (parsed.input.length === 0 || parsed.out.length === 0) {
    io.writeErr('Error: <input.pdf|dir> and --out <output.pdf|dir> are required.\n');
    io.writeErr(HELP_TEXT);
    return 2;
  }

  const jobs = collectPdfJobs(parsed.input, parsed.out, parsed.textOut, parsed.keepFilenames, parsed.force);
  const layouts = new Map<PdfJob, string>();
  if (parsed.layoutJson) {
    const directory = statSync(parsed.input).isDirectory();
    const seen = new Set(
      jobs.flatMap((job) => [job.outputPath, ...(job.textOutPath ? [job.textOutPath] : [])]).map(resolveCanonicalPath),
    );
    for (const job of jobs) {
      const path = directory ? join(parsed.layoutJson, job.outputLabel.replace(/\.pdf$/i, '.json')) : parsed.layoutJson;
      checkJsonOutput(path, parsed.input, parsed.force);
      const canonical = resolveCanonicalPath(path);
      if (seen.has(canonical)) throw new OutputPathError('JSON output path collides with another output.');
      seen.add(canonical);
      layouts.set(job, path);
    }
  }
  if (parsed.previewOut !== undefined) {
    if (jobs.length !== 1) {
      io.writeErr(`Error: --preview-out is only supported for a single PDF input (found ${jobs.length} PDF(s)).\n`);
      return 2;
    }
    const onlyJob = jobs[0]!;
    const absPreview = resolve(parsed.previewOut);
    const absOutRoot = resolve(parsed.out);
    const inputIsDir = statSync(parsed.input).isDirectory();
    validateOutputDestination(absPreview, onlyJob.inputPath, parsed.force, 'preview PDF');
    if (inputIsDir && isPathInsideOrSameDir(resolve(parsed.input), absPreview)) {
      throw new OutputPathError('Refusing to write preview inside input directory: --preview-out must be outside input directory.');
    }
    if (isSameRealPathOrInode(absPreview, absOutRoot) || (inputIsDir && isPathInsideOrSameDir(absOutRoot, absPreview))) {
      throw new OutputPathError('Refusing to write colliding paths: --preview-out must be distinct from and outside --out.');
    }
    if (parsed.layoutJson !== undefined && (isSameRealPathOrInode(absPreview, resolve(parsed.layoutJson)) || (inputIsDir && isPathInsideOrSameDir(resolve(parsed.layoutJson), absPreview)))) {
      throw new OutputPathError('Refusing to write colliding paths: --preview-out must be distinct from and outside --layout-json.');
    }
    if (isSameRealPathOrInode(absPreview, onlyJob.outputPath)) {
      throw new OutputPathError('Refusing to write colliding paths: --preview-out must differ from output PDF path.');
    }
    if (onlyJob.textOutPath !== undefined && isSameRealPathOrInode(absPreview, onlyJob.textOutPath)) {
      throw new OutputPathError('Refusing to write colliding paths: --preview-out must differ from text output path.');
    }
    if (parsed.textOut !== undefined && inputIsDir && isPathInsideOrSameDir(resolve(parsed.textOut), absPreview)) {
      throw new OutputPathError('Refusing to write colliding paths: --preview-out must be outside --text-out.');
    }
    const onlyLayout = layouts.get(onlyJob);
    if (onlyLayout !== undefined && isSameRealPathOrInode(absPreview, onlyLayout)) {
      throw new OutputPathError('Refusing to write colliding paths: --preview-out must differ from --layout-json path.');
    }
  }
  const layoutOptions = parsed.layoutProvider ? { layoutProvider: new StdioLayoutProvider(parsed.layoutProvider) } : {};
  let managed: ManagedNodeAdapters;
  try {
    managed = await createNodeAdapters(parsed);
  } catch (err) {
    if (!(err instanceof PaddleAssetError)) throw err;
    io.writeErr(err.message);
    return 2;
  }

  if (parsed.enableNer && !managed.modelLoaded && managed.nerWarning !== undefined) {
    io.writeErr(`Warning: ${managed.nerWarning}`);
  }

  const summaries: PublicJobSummary[] = [];
  let anyBlocked = false;
  let anyReview = false;
  let anyPrivacyUncertainReview = false;
  let withheld = false;
  const nerStatus: 'loaded' | 'disabled' | 'unavailable' = !parsed.enableNer
    ? 'disabled'
    : managed.modelLoaded
      ? 'loaded'
      : 'unavailable';

  try {
    for (const job of jobs) {
      const publicInputFile = parsed.includeFilenames ? basename(job.inputPath) : job.fileId;
      const publicOutputFile = parsed.includeFilenames ? job.outputLabel : job.safeOutputLabel;
      const layoutPath = layouts.get(job);
      const mapWrittenFile = (wf: string): string => {
        if (parsed.includeFilenames) return basename(wf);
        if (wf === job.outputPath) return job.safeOutputLabel;
        if (job.textOutPath !== undefined && wf === job.textOutPath) return job.safeTextLabel ?? 'output.txt';
        if (layoutPath !== undefined && wf === layoutPath) return `${job.fileId}.layout.json`;
        if (parsed.previewOut !== undefined && wf === resolve(parsed.previewOut)) return 'preview';
        return 'output';
      };
      try {
        const wantsLayout = layoutPath !== undefined || parsed.textStdout;
        const { result, written, writtenFiles, layoutBuilt } = await redactPdfFile(
          job.inputPath,
          job.outputPath,
          {
            ocrMode: parsed.ocrMode,
            enableNer: parsed.enableNer,
            verifyOutputPixels: parsed.verifyOutputPixels,
            force: parsed.force,
            ...(job.textOutPath !== undefined ? { textOutPath: job.textOutPath } : {}),
            ...(parsed.previewOut !== undefined && jobs.length === 1 ? { previewOutPath: resolve(parsed.previewOut) } : {}),
            ...(wantsLayout
              ? {
                  layoutJson: {
                    ...(layoutPath !== undefined ? { path: layoutPath } : {}),
                    build: (audited) => buildAuditedLayout(audited, layoutOptions),
                  },
                }
              : {}),
          },
          managed.adapters,
        );
        const assurance = result.report.assurance;
        const publicWrittenFiles = writtenFiles.map(mapWrittenFile);

        if (wantsLayout) {
          if (result.verdict === 'verified' && layoutBuilt !== undefined) {
            if (parsed.textStdout) {
              const layout = layoutBuilt as Awaited<ReturnType<typeof buildAuditedLayout>>;
              io.writeOut(layout.pages.map((page) => page.lines.map((line) => line.text).join('\n')).join('\n\n'));
            }
          } else {
            withheld = true;
            io.writeErr(
              `Audited output withheld for ${job.fileId}.` +
                (layoutPath && existsSync(layoutPath) ? ' Existing layout was not updated.' : ''),
            );
          }
        }

        const writtenSet = new Set(writtenFiles);
        const requestedDestinations = [
          job.outputPath,
          ...(job.textOutPath !== undefined ? [job.textOutPath] : []),
          ...(layoutPath !== undefined ? [layoutPath] : []),
        ];
        const staleOutputPresent = requestedDestinations.some(
          (dest) => !writtenSet.has(dest) && existsSync(dest),
        );
        if (staleOutputPresent) {
          io.writeErr(`Warning: one or more requested outputs for ${publicOutputFile} were withheld and not updated; previously written output file(s) remain on disk.`);
        }

        summaries.push({
          fileId: job.fileId,
          inputFile: publicInputFile,
          outputFile: publicOutputFile,
          written,
          writtenFiles: publicWrittenFiles,
          ...(result.verdict === 'review' ? { privacyUncertain: result.privacyUncertain } : {}),
          ...(staleOutputPresent ? { staleOutputPresent: true } : {}),
          nerLoaded: managed.modelLoaded,
          nerStatus,
          assuranceLevel: assurance.level,
          assuranceReasons: assurance.reasons.map((r) => r.code),
          report: result.report,
        });

        if (result.verdict === 'blocked') anyBlocked = true;
        if (result.verdict === 'review') {
          anyReview = true;
          if (result.privacyUncertain) anyPrivacyUncertainReview = true;
        }
      } catch (err) {
        if (err instanceof PaddleAssetError) {
          io.writeErr(err.message);
          return 2;
        }
        const partialWritten = err instanceof PublishPartialError ? err.writtenFiles.map(mapWrittenFile) : [];
        if (jobs.length === 1 && !(err instanceof PublishPartialError)) throw err;
        anyBlocked = true;
        summaries.push({
          fileId: job.fileId,
          inputFile: publicInputFile,
          outputFile: publicOutputFile,
          written: partialWritten.length > 0,
          writtenFiles: partialWritten,
          nerLoaded: managed.modelLoaded,
          nerStatus,
          assuranceLevel: 'blocked',
          assuranceReasons: ['FILE_PROCESSING_ERROR'],
          error: err instanceof Error ? err.name : 'ProcessingError',
        });
      }
    }
  } finally {
    await managed.dispose();
  }

  if (parsed.reportJson) {
    const payload = summaries.length === 1 ? summaries[0] : { files: summaries };
    io.writeOut(JSON.stringify(payload, null, 2));
  } else if (parsed.textStdout) {
    for (const s of summaries) {
      if (s.report === undefined) {
        io.writeErr(
          `BLOCKED ${s.outputFile} | error=${s.error ?? 'ProcessingError'} | written=[${s.writtenFiles.join(',')}]`,
        );
      } else if (s.writtenFiles.length > 0) {
        io.writeErr(`${s.assuranceLevel.toUpperCase()} ${s.outputFile} | written=[${s.writtenFiles.join(',')}]`);
      }
    }
  } else {
    for (const s of summaries) {
      const r = s.report;
      if (r === undefined) {
        io.writeOut(
          `BLOCKED ${s.outputFile} | error=${s.error ?? 'ProcessingError'} | written=[${s.writtenFiles.join(',')}]`,
        );
        continue;
      }
      const cats = Object.entries(r.countsByCategory)
        .filter(([, count]) => count > 0)
        .map(([cat, count]) => `${cat}=${count}`)
        .join(', ');
      const reasonStr = s.assuranceReasons.length > 0 ? ` reasons=[${s.assuranceReasons.join(',')}]` : '';
      const statusLabel =
        s.assuranceLevel === 'blocked'
          ? 'BLOCKED'
          : s.assuranceLevel === 'review'
            ? s.privacyUncertain
              ? 'REVIEW (privacy uncertain - output withheld)'
              : 'REVIEW (fidelity preview only)'
            : 'VERIFIED';
      io.writeOut(
        `${statusLabel} ${s.outputFile} | pages=${r.pageCount} ocr=${r.ocrPages.length} redactions=${r.totalRedactions} (${cats || 'none'}) | written=[${s.writtenFiles.join(',')}] | ner=${s.nerStatus} | audit=${r.selfAudit.verdict.toUpperCase()}${reasonStr}`,
      );
    }
  }

  if (anyBlocked) return 1;
  if (withheld || anyPrivacyUncertainReview || (anyReview && !parsed.acceptReview)) return 3;
  return 0;
}
