import { readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { redactPdf } from '../core/pipeline.ts';
import { formatAuditedFiguresText, prepareAuditedDocument, type PreparedDocument } from '../core/prepare.ts';
import type { CliIo, ParsedCliArgs } from './cli.ts';
import { checkJsonOutput, collectPdfPaths, OutputPathError, writeJsonOutput } from './fsSafety.ts';
import { createNodeAdapters } from './index.ts';
import { StdioLayoutProvider } from './layoutProvider.ts';
import { PaddleAssetError } from './paddleAssets.ts';

type Entry =
  | ({ readonly status: 'verified' } & Pick<PreparedDocument, 'sourceLabel' | 'formTypes' | 'taxYear' | 'fields' | 'figureLines'>)
  | { readonly status: 'review' | 'blocked'; readonly sourceLabel: string };

async function confirm(io: CliIo): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
  io.writeErr('Release this batch as local JSON? [y/N]');
  const input = createInterface({ input: process.stdin, output: process.stderr });
  try {
    for await (const answer of input) return /^y(?:es)?$/i.test(answer.trim());
    return false;
  } finally {
    input.close();
  }
}

async function prepareBatch(args: ParsedCliArgs, io: CliIo): Promise<number> {
  const root = resolve(args.input);
  if (args.outJson) checkJsonOutput(args.outJson, root, args.force);
  const stat = statSync(root);
  const paths = stat.isDirectory() ? collectPdfPaths(root) : stat.isFile() && /\.pdf$/i.test(root) ? [root] : [];
  if (!paths.length) {
    io.writeErr('Expected a PDF or folder.');
    return 2;
  }
  const options = args.layoutProvider ? { layoutProvider: new StdioLayoutProvider(args.layoutProvider) } : {};
  const documents: Entry[] = [];
  const managed = await createNodeAdapters(args);
  try {
    for (const [index, path] of paths.entries()) {
      const label = `doc-${index + 1}`;
      const sourceLabel = args.includeFilenames ? basename(path) : label;
      let result;
      try {
        result = await redactPdf(readFileSync(path), managed.adapters, {
          enableNer: args.enableNer, ocrMode: args.ocrMode, redactEin: args.redactEin,
          checkInk: true, verifyOutputPixels: args.verifyOutputPixels, allowUnverified: false,
        });
      } catch (err) {
        if (err instanceof PaddleAssetError) throw err;
        documents.push({ status: 'blocked', sourceLabel });
        io.writeErr(`${label} blocked`);
        continue;
      }
      const status = result.report.assurance.level;
      if (status !== 'verified' || !result.audited) {
        const withheld = status === 'review' ? 'review' : 'blocked';
        documents.push({ status: withheld, sourceLabel });
        io.writeErr(`${label} ${withheld}`);
        continue;
      }
      // Never keep whole layouts for a batch or put filenames in the terminal review.
      const prepared = await prepareAuditedDocument(result.audited, label, options);
      io.writeErr(formatAuditedFiguresText(prepared).replace(label, `${label} verified`));
      const { formTypes, taxYear, fields, figureLines } = prepared;
      documents.push({
        status, sourceLabel, formTypes, ...(taxYear && { taxYear }), figureLines,
        fields: fields.map(field => ({ ...field, sourceLabel })),
      });
    }
  } finally {
    await managed.dispose();
  }

  if (!args.approve && !(await confirm(io))) {
    io.writeErr('JSON withheld. Use --approve to release verified figures.');
    return 3;
  }
  const bundle = { documents };
  if (args.outJson) writeJsonOutput(args.outJson, root, args.force, bundle);
  else io.writeOut(JSON.stringify(bundle, null, 2));
  if (documents.some(e => e.status === 'blocked')) return 1;
  return documents.some(e => e.status === 'review') ? 3 : 0;
}

export async function runPrepare(args: ParsedCliArgs, io: CliIo): Promise<number> {
  try {
    return await prepareBatch(args, io);
  } catch (error) {
    if (error instanceof PaddleAssetError || error instanceof OutputPathError) {
      io.writeErr(error.message);
      return 2;
    }
    io.writeErr('Local preparation failed. No batch released.');
    return 1;
  }
}
