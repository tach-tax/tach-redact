import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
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
export function writeFileAtomic(targetPath: string, data: Uint8Array | string, encoding?: BufferEncoding): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.tach-redact-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  try {
    if (typeof data === 'string') {
      writeFileSync(tmpPath, data, encoding ?? 'utf8');
    } else {
      writeFileSync(tmpPath, data);
    }
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}
