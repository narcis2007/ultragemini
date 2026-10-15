import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { contained, identifier } from './paths.mjs';
import { atomic, lock, readJson } from './files.mjs';
import { requireThat } from './errors.mjs';

const uploadPattern = /^[a-z0-9][a-z0-9-]{7,63}$/;
const transitions = {
  intent: ['created', 'abandoned_reconcile', 'deleted'],
  created: ['deleted', 'delete_failed', 'abandoned_reconcile'],
  delete_failed: ['deleted', 'delete_failed', 'abandoned_reconcile'],
  abandoned_reconcile: ['deleted', 'delete_failed'],
  deleted: [],
};
/** Persist an upload intent before any remote operation. Each upload has its own file. */
export async function intent(ctx, { runId, keyId, bytes = 0, uploadId = randomUUID() }) {
  identifier(runId);
  identifier(uploadId, uploadPattern);
  requireThat(
    /^[0-9a-f]{16}$/.test(keyId) && Number.isSafeInteger(bytes) && bytes >= 0,
    'invalid upload intent',
  );
  const file = await contained(ctx.root, ctx.dir, 'journal', uploadId + '.json');
  return lock(ctx.root, file + '.lock', async () => {
    requireThat(!(await readJson(file, true)), 'upload id conflict');
    const now = new Date().toISOString();
    const record = {
      uploadId,
      runId,
      projectId: ctx.policy.projectId,
      keyId,
      state: 'intent',
      displayName: uploadId,
      bytes,
      createdAt: now,
      expiresAt: new Date(Date.now() + 48 * 3600000).toISOString(),
      updatedAt: now,
      attempts: 0,
    };
    await atomic(ctx.root, file, record);
    return record;
  });
}
/** Move an upload record forward under an exclusive per-record lock. */
export async function transition(ctx, uploadId, state, remoteName, { deletedByExpiry = false } = {}) {
  identifier(uploadId, uploadPattern);
  const file = await contained(ctx.root, ctx.dir, 'journal', uploadId + '.json');
  return lock(ctx.root, file + '.lock', async () => {
    const r = await readJson(file);
    requireThat(
      Object.hasOwn(transitions, r.state) && transitions[r.state].includes(state),
      'backwards or invalid journal transition',
    );
    if (remoteName !== undefined) {
      requireThat(/^files\/[a-z0-9-]{1,40}$/.test(remoteName), 'invalid remote file name');
      r.remoteName = remoteName;
    }
    if (state === 'created') {
      requireThat(r.remoteName, 'created needs remoteName');
    }
    r.state = state;
    if (deletedByExpiry) {
      r.deletedByExpiry = true;
    }
    r.updatedAt = new Date().toISOString();
    r.attempts++;
    await atomic(ctx.root, file, r);
    return r;
  });
}
/** List records without following any generated path through a link. */
export async function records(ctx) {
  const dir = await contained(ctx.root, ctx.dir, 'journal'),
    out = [];
  for (const name of await fs.readdir(dir)) {
    if (/^[a-z0-9][a-z0-9-]{7,63}\.json$/.test(name)) {
      const record = await readJson(await contained(ctx.root, dir, name));
      requireThat(
        record.uploadId === name.slice(0, -5) &&
          record.projectId === ctx.policy.projectId &&
          Object.hasOwn(transitions, record.state),
        'invalid journal identity',
      );
      identifier(record.runId);
      requireThat(/^[0-9a-f]{16}$/.test(record.keyId), 'invalid journal keyId');
      out.push(record);
    }
  }
  return out;
}
