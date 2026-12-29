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

export class OutputPathError extends Error {}

/**
 * Thrown when one or more companion files were committed before a subsequent publish failed.
 * Preserves the exact committed destination receipt so callers never lose track of written files.
 */
export class PublishPartialError extends Error {
  public readonly writtenFiles: readonly string[];
  public readonly causeError: unknown;

  public constructor(causeError: unknown, writtenFiles: readonly string[]) {
    super(causeError instanceof Error ? causeError.message : String(causeError));
    this.name = 'PublishPartialError';
    this.writtenFiles = Object.freeze([...writtenFiles]);
    this.causeError = causeError;
  }
}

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
 * or hardlink inode (`dev` + `ino`).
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
      if (statA.dev === statB.dev && statA.ino === statB.ino) return true;
    }
  } catch {
    // Ignore stat errors on missing targets
  }

  try {
    const lstatB = lstatSync(absB);
    if (lstatB.isSymbolicLink() && realpathSync(absB) === realA) return true;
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

/**
 * Refuses any symlink along the destination path (including dangling leaf symlinks) and refuses
 * non-regular or hardlinked (`nlink > 1`) existing destinations, even under `--force`.
 */
export function refuseUnsafeOutputPath(targetPath: string, force: boolean, label = 'output'): void {
  const abs = resolve(targetPath);
  for (let cursor = abs; ; cursor = dirname(cursor)) {
    const st = lstatSync(cursor, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      throw new OutputPathError(`Refusing symlink in ${label} path.`);
    }
    if (cursor === abs && st !== undefined) {
      if (!st.isFile() || st.nlink !== 1) {
        throw new OutputPathError(`Unsafe ${label} destination (not a single-link regular file).`);
      }
      if (!force) {
        throw new OutputPathError(`Refusing to overwrite existing ${label} without --force.`);
      }
    }
    if (cursor === dirname(cursor)) break;
  }
}

/**
 * Validates that an output path does not collide with the input path (or sit inside an input dir),
 * contains no symlinks, and respects `--force`.
 */
export function validateOutputDestination(
  targetPath: string,
  inputPath: string,
  force: boolean,
  label = 'output',
): void {
  const absTarget = resolve(targetPath);
  const absInput = resolve(inputPath);
  if (isSameRealPathOrInode(absInput, absTarget)) {
    throw new OutputPathError(`Refusing to overwrite input: ${label} path must differ from input path.`);
  }
  const inStat = lstatSync(absInput, { throwIfNoEntry: false });
  if (inStat?.isDirectory() && isPathInsideOrSameDir(absInput, absTarget)) {
    throw new OutputPathError(`Refusing to write ${label} inside the input directory.`);
  }
  refuseUnsafeOutputPath(absTarget, force, label);
}

/**
 * Simple, safe per-file atomic publishing:
 *  - Refuses symlinks (including dangling leaf symlinks) and hardlinked destinations.
 *  - Writes full payload to a unique 0o600 sibling temp file (`wx`).
 *  - Publishes atomically: `linkSync` + `unlinkSync` normally (atomic no-clobber), or
 *    `renameSync` under `--force`.
 *  - Always cleans up the temp file on error.
 */
export function publishFileAtomic(
  targetPath: string,
  data: Uint8Array | string,
  options: { readonly encoding?: BufferEncoding; readonly force?: boolean; readonly label?: string } = {},
): void {
  const force = options.force === true;
  const label = options.label ?? 'output';
  const abs = resolve(targetPath);
  refuseUnsafeOutputPath(abs, force, label);

  const dir = dirname(abs);
  mkdirSync(dir, { recursive: true });
  refuseUnsafeOutputPath(abs, force, label);

  const tmpPath = join(dir, `.tach-redact-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(tmpPath, 'wx', 0o600);
  try {
    try {
      if (typeof data === 'string') {
        writeFileSync(fd, data, options.encoding ?? 'utf8');
      } else {
        writeFileSync(fd, data);
      }
    } finally {
      closeSync(fd);
    }
    // Re-check right before publishing to guard against symlink/hardlink swaps.
    refuseUnsafeOutputPath(abs, force, label);
    if (force) {
      renameSync(tmpPath, abs);
    } else {
      linkSync(tmpPath, abs);
      // Destination is now durably committed; temp cleanup failure MUST NOT misreport failure!
      try {
        unlinkSync(tmpPath);
      } catch {
        // Best-effort temp cleanup after successful hard-link publish.
      }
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

/** Legacy alias preserved for internal callers (`setup.ts`, `prepare.ts`). */
export function writeFileAtomic(
  targetPath: string,
  data: Uint8Array | string,
  encoding?: BufferEncoding,
  overwrite = true,
): void {
  publishFileAtomic(targetPath, data, {
    ...(encoding !== undefined ? { encoding } : {}),
    force: overwrite,
  });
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

export function checkJsonOutput(target: string, input: string, force: boolean): void {
  validateOutputDestination(target, input, force, 'JSON output');
}

export function writeJsonOutput(target: string, input: string, force: boolean, value: unknown): void {
  checkJsonOutput(target, input, force);
  publishFileAtomic(resolve(target), JSON.stringify(value, null, 2) + '\n', {
    encoding: 'utf8',
    force,
    label: 'JSON output',
  });
}
