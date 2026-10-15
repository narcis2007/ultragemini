import path from 'node:path';
import { readJson } from './files.mjs';
import { readRequest, validateRequest } from './request.mjs';
import { loadPolicy } from './policy.mjs';
import { project, claim, monitor, newRunId } from './store.mjs';
import { home } from './paths.mjs';
import { mediaFacts } from './probe.mjs';
import { identify, encode, cleanupPrepared } from './prep.mjs';
import { plan } from './planning.mjs';
import { UGError } from './errors.mjs';
import { diagnostic } from './output.mjs';
import { writeResult } from './completion.mjs';

/** Debug local preparation; policy selects storage, proxies are retained, no privacy or network gate applies. */
export async function prepCommand({ request: file, projectRoot }) {
  const raw = await readRequest(file);
  const root = projectRoot ?? raw.projectRoot ?? process.cwd();
  const policy = await loadPolicy(root);
  const request = await validateRequest({ ...raw, projectRoot: root });
  const ctx = await project(home(), policy);
  const runId = newRunId();
  const record = await claim(ctx, runId, request);
  diagnostic(`runId: ${runId}`);
  const controller = new AbortController();
  const watch = monitor(ctx, record, controller);
  const started = Date.now();
  let timer = setTimeout(
    () => controller.abort(new UGError('timeout', 'preparation deadline exceeded')),
    (request.timeoutSec ?? 1800) * 1000,
  );
  let value;
  let failure;
  try {
    await watch.update({ phase: 'prepare' });
    const sourceFacts = await mediaFacts(request, { signal: controller.signal });
    const planning = plan(request, sourceFacts);
    const remaining = planning.deadlineSec * 1000 - (Date.now() - started);
    if (remaining <= 0) {
      throw new UGError('timeout', 'preparation deadline exceeded');
    }
    clearTimeout(timer);
    timer = setTimeout(
      () => controller.abort(new UGError('timeout', 'preparation deadline exceeded')),
      remaining,
    );
    await ctx.write(path.join(record.dir, 'request.json'), request);
    await ctx.write(path.join(record.dir, 'probe.json'), sourceFacts);
    const identified = await identify(request, ctx, runId, controller.signal, sourceFacts);
    const prepared = await encode(request, ctx, runId, controller.signal, identified);
    const invariants = {};
    for (const m of request.media) {
      invariants[m.id] = await readJson(path.join(record.dir, `invariant-${m.id}.json`));
    }
    value = {
      ultragemini: 1,
      ok: true,
      state: 'done',
      runId,
      kind: request.kind,
      timeMap: prepared.timeMap,
      proxies: prepared.artifacts.map(({ id, file, bytes }) => ({ id, file, bytes })),
      invariants,
      warnings: prepared.warnings,
      provenance: {
        retainedPreparation: true,
        policy: { projectId: policy.projectId, privacy: request.privacy },
      },
    };
  } catch (error) {
    failure = controller.signal.aborted ? controller.signal.reason : error;
    await cleanupPrepared(ctx, runId, new AbortController().signal);
    value = {
      ultragemini: 1,
      ok: false,
      state: failure.kind === 'cancelled' ? 'cancelled' : failure.kind === 'timeout' ? 'timeout' : 'failed',
      runId,
      error: { kind: failure.kind ?? 'media', message: failure.message, retryable: false },
      provenance: { policy: { projectId: policy.projectId, privacy: request.privacy } },
    };
  } finally {
    clearTimeout(timer);
    await watch.stop();
  }
  await writeResult(ctx, record.dir, value, record.status.invocationId);
  await ctx.write(path.join(record.dir, 'status.json'), {
    ...record.status,
    phase: 'cleanup',
    state: value.state,
    retainedPreparation: value.provenance?.retainedPreparation ?? false,
  });
  return { value, exitCode: failure?.exitCode ?? (failure ? 1 : 0), runDir: record.dir, write: ctx.write };
}
