import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { requireThat, UGError } from './errors.mjs';

export const RUN_ID = /^[a-z0-9][a-z0-9-]{7,63}$/;
export const CACHE_KEY = /^[0-9a-f]{64}$/;
/** Reject network and device namespaces before any filesystem operation on an operator path. */
export function localPath(value) {
  requireThat(typeof value === 'string' && value.length > 0 && !value.includes('\0'), 'invalid local path');
  for (const candidate of [value, path.win32.normalize(value), path.posix.normalize(value)]) {
    requireThat(!/^[\\/]{2}/u.test(candidate), 'network and device paths are refused', 'path', 2);
  }
  return value;
}
/** Resolve the isolated storage root. */
export function home(env = process.env) {
  const root = path.resolve(localPath(env.ULTRAGEMINI_HOME || path.join(os.homedir(), '.ultragemini')));
  return env.ULTRAGEMINI_TEST_MODE === '1' ? path.join(root, 'test') : root;
}
/** Test containment using path components, including Windows case rules. */
export function contains(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return (
    relative === '' ||
    (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
  );
}
/** Resolve a generated path and reject symlinks/junctions in existing components. */
export async function contained(root, ...parts) {
  const target = path.resolve(root, ...parts);
  requireThat(contains(root, target), 'storage path escapes root', 'path', 2);
  let current = path.resolve(root);
  const descendants = path.relative(current, target).split(path.sep).filter(Boolean);
  for (const part of ['', ...descendants]) {
    current = path.join(current, part);
    try {
      requireThat(
        !(await fs.lstat(current)).isSymbolicLink(),
        'storage symlinks and junctions are refused',
        'path',
        2,
      );
    } catch (e) {
      if (e.code !== 'ENOENT') {
        throw e;
      }
    }
  }
  try {
    const realRoot = await fs.realpath(root),
      realTarget = await fs.realpath(target);
    // NTFS can resolve an unlinked, still-open lock into its private delete-pending directory.
    // Retry that lookup as contention; never accept the resolved outside path as contained.
    const volumeRelative = path.relative(path.parse(realTarget).root, realTarget);
    if (!contains(realRoot, realTarget) && /^\$Extend[\\/]\$Deleted[\\/]/iu.test(volumeRelative)) {
      throw Object.assign(new Error('storage entry is awaiting deletion'), { code: 'EBUSY' });
    }
    requireThat(contains(realRoot, realTarget), 'realpath escapes root', 'path', 2);
  } catch (e) {
    if (e.code !== 'ENOENT') {
      throw e;
    }
  }
  return target;
}
/** Create a private contained directory. */
export async function directory(root, ...parts) {
  const dir = await contained(root, ...parts);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}
/** Validate an identifier before joining it to a generated path. */
export function identifier(value, regex = RUN_ID) {
  requireThat(typeof value === 'string' && regex.test(value), 'invalid storage identifier');
  return value;
}
/** Refuse an entire deletion if any descendant is a reparse point. */
export async function remove(root, target) {
  await contained(root, target);
  requireThat(path.resolve(target) !== path.resolve(root), 'refusing to delete storage root', 'path', 2);
  const inspect = async (file) => {
    const st = await fs.lstat(file);
    if (st.isSymbolicLink()) {
      throw new UGError('path', 'refusing symlink deletion', 2);
    }
    if (st.isDirectory()) {
      for (const name of await fs.readdir(file)) {
        await inspect(path.join(file, name));
      }
    }
  };
  try {
    await inspect(target);
    await fs.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  } catch (e) {
    if (e.code !== 'ENOENT') {
      throw e;
    }
  }
}
