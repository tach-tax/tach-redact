import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

/**
 * Resolves a path to its canonical real path even when the leaf (or intermediate directories)
 * do not yet exist, by resolving the deepest existing ancestor with realpathSync.
 */
export function resolveCanonicalPath(targetPath: string): string {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  // Handle dangling symlinks by resolving their parent directory
  const pendingSegments: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    pendingSegments.unshift(basename(cursor));
    cursor = parent;
  }
  let baseReal = cursor;
  if (existsSync(cursor)) {
    try {
      baseReal = realpathSync(cursor);
    } catch {
      baseReal = cursor;
    }
  }
  return pendingSegments.length > 0 ? join(baseReal, ...pendingSegments) : baseReal;
}

/**
 * Returns true if `pathA` and `pathB` refer to the same file via string equality, symlink target,
 * hardlink inode (`dev` + `ino`), or case-insensitive filesystem alias.
 */
export function isSameRealPathOrInode(pathA: string, pathB: string): boolean {
  const absA = resolve(pathA);
  const absB = resolve(pathB);
  if (absA === absB) return true;

  const realA = resolveCanonicalPath(absA);
  const realB = resolveCanonicalPath(absB);
  if (realA === realB) return true;

  try {
    if (existsSync(absA) && existsSync(absB)) {
      const statA = statSync(absA);
      const statB = statSync(absB);
      if (statA.dev === statB.dev && statA.ino === statB.ino) {
        return true;
      }
    }
  } catch {
    // Ignore stat errors on missing targets
  }

  // Also check if pathB is a symlink whose target resolves to pathA
  try {
    const lstatB = lstatSync(absB);
    if (lstatB.isSymbolicLink() && realpathSync(absB) === realA) {
      return true;
    }
  } catch {
    // Target does not exist yet
  }

  return false;
}

/** Returns true if `candidateDir` is the same directory as or nested inside `parentDir`. */
export function isPathInsideOrSameDir(parentDir: string, candidateDir: string): boolean {
  const realParent = resolveCanonicalPath(parentDir);
  const realCand = resolveCanonicalPath(candidateDir);
  if (realCand === realParent) return true;
  const prefix = realParent.endsWith(sep) ? realParent : `${realParent}${sep}`;
  return realCand.startsWith(prefix);
}

/** Atomically writes a file by writing to a unique sibling temp file and renaming into place. */
export function writeFileAtomic(targetPath: string, data: Uint8Array | string, encoding?: BufferEncoding, overwrite = true): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.tach-redact-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(tmpPath, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, data, encoding ?? 'utf8');
    } finally {
      closeSync(fd);
    }
    if (overwrite) renameSync(tmpPath, targetPath);
    else {
      linkSync(tmpPath, targetPath);
      unlinkSync(tmpPath);
    }
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

export function collectPdfPaths(root: string): string[] {
  const found: string[] = [];
  function walk(dir: string): void {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.pdf$/i.test(entry.name)) found.push(full);
    }
  }
  walk(root);
  if (!found.length) throw new Error('No .pdf files found in input directory.');
  return found;
}

export class OutputPathError extends Error {}

/** Reject even dangling symlinks and hardlinked destinations, including under --force. */
export function checkJsonOutput(target: string, input: string, force: boolean): void {
  const path = resolve(target);
  if (isSameRealPathOrInode(input, path) || (statSync(input).isDirectory() && isPathInsideOrSameDir(input, path))) {
    throw new OutputPathError('Refusing to overwrite input or write JSON inside the input directory.');
  }
  for (let cursor = path; ; cursor = dirname(cursor)) {
    const stat = lstatSync(cursor, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new OutputPathError('Refusing symlinks in JSON output path.');
    if (cursor === path && stat) {
      if (!stat.isFile() || stat.nlink !== 1) throw new OutputPathError('Unsafe JSON output destination.');
      if (!force) throw new OutputPathError('Refusing to overwrite existing JSON output without --force.');
    }
    if (cursor === dirname(cursor)) break;
  }
}

export function writeJsonOutput(target: string, input: string, force: boolean, value: unknown): void {
  checkJsonOutput(target, input, force);
  writeFileAtomic(resolve(target), JSON.stringify(value, null, 2) + '\n', 'utf8', force);
}
