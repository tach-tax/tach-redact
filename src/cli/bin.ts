#!/usr/bin/env node
import './ortEnv.ts';
import { runCli } from './cli.ts';

const FS_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  ENOENT: 'File or directory not found.',
  EACCES: 'Permission denied accessing file or directory.',
  EPERM: 'Operation not permitted on file or directory.',
  EISDIR: 'Expected a file path, received a directory.',
  ENOTDIR: 'Expected a directory path, received a file.',
  EEXIST: 'Target file already exists.',
};

function sanitizeErrorMessage(msg: string): string {
  // Never echo absolute local paths or raw filenames that may contain PII.
  return msg
    .replace(/['"`]?(?:[A-Za-z]:)?(?:\/|\\)[^\s'"`,;()]+['"`]?/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatSafeError(err: unknown): string {
  if (err instanceof Error) {
    const code = 'code' in err && typeof err.code === 'string' ? err.code : undefined;
    if (code !== undefined && code in FS_ERROR_MESSAGES) {
      return `${code}: ${FS_ERROR_MESSAGES[code]}`;
    }
    if (code !== undefined) {
      return `${code}: Operation failed.`;
    }
    return sanitizeErrorMessage(err.message);
  }
  return 'Unexpected fatal error.';
}

runCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    process.stderr.write(`Fatal error: ${formatSafeError(err)}\n`);
    process.exitCode = 1;
  });
