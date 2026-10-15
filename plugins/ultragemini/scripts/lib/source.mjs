import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { UGError, requireThat } from './errors.mjs';

const identity = (st) => ({ size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, dev: st.dev });
const equal = (a, b) => ['size', 'mtimeMs', 'ino', 'dev'].every((k) => a[k] === b[k]);

/** Capture read-only source identity and enforce the source-file bound. */
export async function sourceSnapshot(file) {
  const st = await fs.stat(file);
  requireThat(st.isFile() && st.size <= 8 * 1024 ** 3, 'source must be a regular file of at most 8 GiB');
  return identity(st);
}

/** Detect source replacement or mutation against the exact snapshot hashed for preparation. */
export async function assertSource(file, snapshot) {
  try {
    if (equal(await sourceSnapshot(file), snapshot)) {
      return;
    }
  } catch (e) {
    if (e.kind === 'source_changed') {
      throw e;
    }
  }
  throw new UGError('source_changed', 'source changed during media preparation');
}

/** Hash through a read-only handle, comparing path and handle identity before and after hashing. */
export async function hashSource(file, expected, signal) {
  signal?.throwIfAborted();
  let snapshot;
  try {
    snapshot = await sourceSnapshot(file);
  } catch (error) {
    if (expected) {
      throw new UGError('source_changed', 'source disappeared or changed before hashing');
    }
    throw error;
  }
  if (
    expected &&
    !['size', 'mtimeMs', 'ino'].every((k) => expected[k] === undefined || expected[k] === snapshot[k])
  ) {
    throw new UGError('source_changed', 'source changed before hashing');
  }
  const handle = await fs.open(file, 'r');
  try {
    if (!equal(identity(await handle.stat()), snapshot)) {
      throw new UGError('source_changed', 'source replaced');
    }
    const hash = createHash('sha256');
    for await (const data of handle.createReadStream({ autoClose: false, signal })) {
      hash.update(data);
    }
    if (!equal(identity(await handle.stat()), snapshot)) {
      throw new UGError('source_changed', 'source changed');
    }
    await assertSource(file, snapshot);
    return { snapshot, sha256: hash.digest('hex') };
  } finally {
    await handle.close();
  }
}
