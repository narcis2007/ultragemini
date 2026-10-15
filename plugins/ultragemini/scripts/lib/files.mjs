// Adapted from ultracodex (Apache-2.0), Copyright 2026 KingGyuSuh and Narcis Ciobotariu.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { contained, directory } from './paths.mjs';
import { clean, redact } from './output.mjs';
import { requireThat, UGError } from './errors.mjs';

/** Read bounded UTF-8 from a regular file through a read-only handle. */
export async function readText(file, max) {
  const handle = await fs.open(file, 'r');
  try {
    const st = await handle.stat();
    requireThat(st.isFile() && st.size <= max, 'file is not regular or exceeds size limit');
    const buffer = Buffer.alloc(Math.min(st.size + 1, max + 1));
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const r = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (!r.bytesRead) {
        break;
      }
      bytesRead += r.bytesRead;
    }
    requireThat(bytesRead <= max, 'file exceeds size limit');
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}
/** Parse file contents without forwarding escaped or truncated text in engine error messages. */
export function parseJson(text, name = 'JSON file') {
  try {
    return JSON.parse(text);
  } catch {
    throw new SyntaxError(`${name} is not valid JSON`);
  }
}
/** Read JSON; only a missing optional file becomes null. */
export async function readJson(file, optional = false, max = 8 * 1024 * 1024) {
  try {
    return parseJson(await readText(file, max));
  } catch (e) {
    if (optional && e.code === 'ENOENT') {
      return null;
    }
    throw e;
  }
}
/** Publish private redacted text using temp+rename, retrying Windows sharing failures. */
export async function atomic(
  root,
  file,
  value,
  json = true,
  { rename = fs.rename, wait = pause, exclusive = false } = {},
) {
  await directory(root, path.dirname(file));
  await contained(root, file);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(json ? JSON.stringify(clean(value)) + '\n' : redact(value));
      await handle.sync();
    } finally {
      await handle.close();
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await contained(root, file);
        if (exclusive) {
          await fs.link(temp, file);
        } else {
          await rename(temp, file);
        }
        return true;
      } catch (e) {
        if (exclusive && e.code === 'EEXIST') {
          return false;
        }
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || attempt >= 20) {
          throw e;
        }
        await wait(Math.min(25 * (attempt + 1), 200));
      }
    }
  } finally {
    await fs.rm(temp, { force: true });
  }
}
/** Serialize read-modify-write operations between processes. */
export async function lock(root, file, action, { timeoutMs = 10000, onStale, onWait } = {}) {
  const started = Date.now(),
    token = randomUUID();
  let handle;
  while (!handle) {
    try {
      await contained(root, file);
      handle = await fs.open(file, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, token }));
    } catch (e) {
      if (handle) {
        await handle.close();
        handle = undefined;
        await fs.rm(file, { force: true });
      }
      if (['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
        if (Date.now() - started >= timeoutMs) {
          throw new UGError('storage_busy', 'storage lock timed out');
        }
        await onWait?.();
        await pause(Math.min(25, Math.max(1, timeoutMs - (Date.now() - started))));
        continue;
      }
      if (e.code !== 'EEXIST') {
        throw e;
      }
      const st = await fs.stat(file).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 30000) {
        const owner = await readJson(file, true).catch(() => null);
        let alive = Number.isSafeInteger(owner?.pid) && owner.pid > 0;
        if (alive) {
          try {
            process.kill(owner.pid, 0);
          } catch (e) {
            alive = e.code !== 'ESRCH';
          }
        }
        if (!alive) {
          await onStale?.(owner);
          // Only one reclaimer may compare and remove a particular dead generation.
          // The recovery guard uses the same lock protocol, so a killed reclaimer is recoverable too.
          const guard = `${file}.reclaim`;
          await lock(
            root,
            guard,
            async () => {
              const current = await readJson(file, true).catch(() => null);
              const latest = await fs.stat(file).catch(() => null);
              if (current?.token === owner?.token && latest?.mtimeMs === st.mtimeMs) {
                await fs.rm(file, { force: true });
              }
            },
            { timeoutMs: Math.max(0, timeoutMs - (Date.now() - started)) },
          );
        }
      }
      if (Date.now() - started >= timeoutMs) {
        throw new UGError('storage_busy', 'storage lock timed out');
      }
      await onWait?.();
      await pause(Math.min(10 + Math.random() * 25, Math.max(1, timeoutMs - (Date.now() - started))));
    }
  }
  try {
    return await action();
  } finally {
    await handle.close();
    if ((await readJson(file, true))?.token === token) {
      await fs.rm(file, { force: true });
    }
  }
}
