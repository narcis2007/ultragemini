import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { contained, directory, identifier } from './paths.mjs';
import { atomic, readJson } from './files.mjs';
import { UGError } from './errors.mjs';
import { readLedger } from './ledger.mjs';
import { records } from './journal.mjs';
import { resultMetadata } from './completion.mjs';

/** Open a policy-selected project namespace. */
export async function project(root, policy, env = process.env) {
  const dir = await directory(root, 'projects', policy.projectId);
  for (const name of ['runs', 'cache', 'journal']) {
    await directory(root, dir, name);
  }
  return { root, dir, policy, env, write: (file, value) => atomic(root, file, value) };
}
/** Resolve a validated run identifier under its project. */
export async function runDir(ctx, id) {
  identifier(id);
  return ctx.artifactDir ? contained(ctx.root, ctx.artifactDir) : contained(ctx.root, ctx.dir, 'runs', id);
}
/** Generate an all-lowercase discoverable id. */
export function newRunId() {
  return (
    new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d{3}Z/, 'z')
      .replace('T', 't') +
    '-' +
    randomBytes(3).toString('hex')
  );
}
/** Claim without overwriting any existing run state. */
export async function claim(ctx, id, request) {
  const dir = await runDir(ctx, id);
  if (
    (await readLedger(ctx)).some((event) => event.runId === id) ||
    (await records(ctx)).some((record) => record.runId === id)
  ) {
    throw new UGError('run_id_conflict', 'run id has historical accounting or uploads', 2);
  }
  try {
    await fs.mkdir(dir, { mode: 0o700 });
  } catch (e) {
    if (e.code === 'EEXIST') {
      throw new UGError('run_id_conflict', 'run id already exists', 2);
    }
    throw e;
  }
  await atomic(ctx.root, path.join(ctx.dir, 'LATEST'), id, false);
  const now = new Date().toISOString(),
    status = {
      runId: id,
      invocationId: randomUUID(),
      projectId: ctx.policy.projectId,
      kind: request.kind,
      privacy: request.privacy,
      phase: 'validate',
      startedAt: now,
      updatedAt: now,
      lease: { pid: process.pid, hostname: os.hostname(), heartbeatAt: now },
      cacheKeysInUse: [],
      batches: { total: 1, done: 0, failed: 0 },
      budget: { reservedUsd: 0, settledUsd: 0, uncertainUsd: 0 },
    };
  await ctx.write(path.join(dir, 'status.json'), status);
  return { dir, status };
}
/** A fresh heartbeat or an extant owner keeps a run protected from cleanup. */
export function liveLease(status, now = Date.now()) {
  if (!status || status.state) {
    return false;
  }
  if (!status.lease) {
    return true;
  }
  if (now - Date.parse(status.lease.heartbeatAt) <= 60000) {
    return true;
  }
  if (status.lease.hostname !== os.hostname()) {
    return true;
  }
  try {
    process.kill(status.lease.pid, 0);
    return true;
  } catch (e) {
    return e.code !== 'ESRCH';
  }
}
/** Serialize phase updates with heartbeat writes. */
export function monitor(ctx, run, controller) {
  const phases = process.env.ULTRAGEMINI_TEST_MODE === '1' ? [run.status.phase] : null;
  let queue = Promise.resolve(),
    stopped = false;
  const update = (changes) => {
    queue = queue.then(async () => {
      Object.assign(run.status, changes);
      const now = new Date().toISOString();
      run.status.updatedAt = now;
      run.status.lease.heartbeatAt = now;
      await ctx.write(path.join(run.dir, 'status.json'), run.status);
      if (phases && changes.phase !== undefined) {
        phases.push(changes.phase);
        await ctx.write(path.join(run.dir, 'phase-history.json'), phases);
      }
    });
    return queue;
  };
  const beat = setInterval(
    () => {
      if (!stopped) {
        update({}).catch((e) => controller.abort(e));
      }
    },
    process.env.ULTRAGEMINI_TEST_MODE === '1'
      ? Number(process.env.ULTRAGEMINI_TEST_HEARTBEAT_MS ?? 10000)
      : 10000,
  );
  const cancel = setInterval(() => {
    fs.lstat(path.join(run.dir, 'cancel'))
      .then(() => controller.abort(new UGError('cancelled', 'run cancelled', 5)))
      .catch((e) => {
        if (e.code !== 'ENOENT') {
          controller.abort(e);
        }
      });
  }, 500);
  const signal = () => controller.abort(new UGError('cancelled', 'run cancelled by signal', 5));
  for (const name of ['SIGINT', 'SIGTERM', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])]) {
    process.on(name, signal);
  }
  return {
    update,
    stop: async () => {
      stopped = true;
      clearInterval(beat);
      clearInterval(cancel);
      for (const name of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
        process.removeListener(name, signal);
      }
      await queue;
    },
  };
}
/** Read records only through generated, contained paths. */
export async function runRecord(ctx, id, name = 'status.json') {
  const dir = await runDir(ctx, id);
  const file = await contained(ctx.root, dir, name);
  if (name === 'result.json') {
    const st = await fs.stat(file).catch((error) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
    if (st?.isFile() && st.size >= 7999) {
      let status = await readJson(await contained(ctx.root, dir, 'status.json'), false, 128 * 1024);
      if (!status.state) {
        status = { ...status, ...(await resultMetadata(ctx, dir)) };
      }
      let chars = 0;
      for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
        chars += chunk.length;
      }
      const ok = ['done', 'partial'].includes(status.state);
      return {
        dir,
        value: {
          ultragemini: 1,
          runId: id,
          kind: status.kind,
          ok,
          state: status.state,
          paged: { file, chars },
          ...(!ok ? { detailFile: file } : {}),
        },
      };
    }
  }
  const value = await readJson(file, true, 128 * 1024);
  if (!value) {
    throw new UGError('unknown_run', 'run record not found', 2);
  }
  return { value, dir };
}
/** Request cooperative cancellation without altering a completed result. */
export async function cancelRun(ctx, id) {
  const { value, dir } = await runRecord(ctx, id);
  if (!value.state) {
    await atomic(ctx.root, path.join(dir, 'cancel'), 'cancel', false);
  }
  return { runId: id, state: value.state ?? 'cancelling' };
}
