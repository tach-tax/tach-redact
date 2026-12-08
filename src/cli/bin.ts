#!/usr/bin/env node
import { basename } from 'node:path';
import { runCli } from './cli.ts';

function formatSafeError(err: unknown): string {
  if (err instanceof Error) {
    const code = 'code' in err && typeof err.code === 'string' ? err.code : undefined;
    const rawPath = 'path' in err && typeof err.path === 'string' ? err.path : undefined;
    if (code !== undefined && rawPath !== undefined) {
      return `${code}: ${basename(rawPath)}`;
    }
    return err.message;
  }
  return String(err);
}

runCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    process.stderr.write(`Fatal error: ${formatSafeError(err)}\n`);
    process.exitCode = 1;
  });
