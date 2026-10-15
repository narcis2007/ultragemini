import path from 'node:path';
import { inputEstimate } from './estimate.mjs';
import { requireThat, UGError } from './errors.mjs';
import { directory, contained } from './paths.mjs';
import { budget, reservation } from './budget.mjs';
import { sumUsage } from './usage.mjs';
import { execute } from './execute.mjs';
import { RUN_PROXY_LIMIT } from './prep.mjs';

/** Partition input order by clips, duration and input estimate; long but valid clips are singletons. */
export function makeBatches(request, facts) {
  const batches = [];
  let current = [];
  const estimate = (media) => inputEstimate({ ...request, media }, facts);
  const seconds = (media) => media.reduce((sum, item) => sum + facts[item.id].windowSec, 0);
  const close = () => {
    if (current.length) {
      batches.push(current);
    }
    current = [];
  };
  for (const media of request.media) {
    const duration = facts[media.id].windowSec;
    requireThat(
      duration <= 600,
      'inventory item exceeds 10 minutes; pass startSec and endSec windows',
      'too_long',
      2,
    );
    requireThat(
      estimate([media]) <= 150000,
      'inventory singleton exceeds 150k tokens; pass startSec and endSec windows',
      'too_large',
      2,
    );
    const candidate = [...current, media];
    if (
      current.length &&
      (candidate.length > 8 || seconds(candidate) > 360 || estimate(candidate) > 150000)
    ) {
      close();
    }
    current.push(media);
    if (duration >= 360) {
      close();
    }
  }
  close();
  return batches;
}

/** Serialize preparation while two workers may upload or generate; there is no deeper prefetch queue. */
export function serialPreparation() {
  let tail = Promise.resolve();
  return async (action) => {
    const previous = tail;
    let release;
    tail = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await action();
    } finally {
      release();
    }
  };
}

/** Run at most two inventory batches, publishing successful batch caches even when other batches fail. */
export async function inventory({
  request,
  ctx,
  runId,
  keyId,
  sourceFacts,
  planning,
  deadline,
  date,
  signal,
  phase,
  protectKey,
  origin,
  env,
  progress,
  beforeNetwork,
}) {
  const groups = makeBatches(request, sourceFacts);
  const parentDir = await contained(ctx.root, ctx.dir, 'runs', runId);
  const manifest = groups.map((media, index) => ({
    batch: index + 1,
    ids: media.map((item) => item.id),
    state: 'pending',
    attempts: 0,
    usage: null,
    resultFile: null,
  }));
  const results = [];
  let publication = Promise.resolve(),
    cursor = 0,
    totalBytes = 0;
  const publish = () => {
    publication = publication.then(async () => {
      await ctx.write(path.join(parentDir, 'batches.json'), manifest);
      await progress({
        total: groups.length,
        done: manifest.filter((m) => m.state === 'done').length,
        failed: manifest.filter((m) => m.state === 'failed').length,
      });
    });
    return publication;
  };
  const serial = serialPreparation();
  await publish();
  const worker = async () => {
    while (!signal.aborted && cursor < groups.length) {
      const index = cursor++;
      const r = { ...request, media: groups[index] };
      const artifactDir = await directory(ctx.root, parentDir, `batch-${String(index + 1).padStart(3, '0')}`);
      const childCtx = { ...ctx, artifactDir };
      const batchFacts = Object.fromEntries(r.media.map((media) => [media.id, sourceFacts[media.id]]));
      const p = {
        ...planning,
        inputTokens: inputEstimate(r, batchFacts),
        minutes: r.media.reduce((sum, media) => sum + batchFacts[media.id].windowSec, 0) / 60,
      };
      const account = budget(ctx, r, runId, date, index + 1);
      p.estimatedCostUsd = { low: 0, high: reservation(r, p.inputTokens, p.minutes, date) };
      const result = await execute({
        request: r,
        ctx: childCtx,
        runId,
        keyId,
        signal,
        sourceFacts: batchFacts,
        planning: p,
        deadline,
        date,
        account,
        phase,
        protectKey,
        origin,
        batch: index + 1,
        env,
        beforeNetwork,
        encode: (action) =>
          serial(async () => {
            requireThat(totalBytes < RUN_PROXY_LIMIT, 'run prepared bytes exceed 6 GB', 'too_large', 2);
            return action();
          }),
        preparedBytes: (bytes) => {
          totalBytes += bytes;
          requireThat(totalBytes <= RUN_PROXY_LIMIT, 'run prepared bytes exceed 6 GB', 'too_large', 2);
        },
      });
      results[index] = result;
      const resultFile = await contained(ctx.root, artifactDir, 'result.json');
      await ctx.write(resultFile, {
        ok: !result.error,
        result: result.result,
        error: result.error ? { kind: result.error.kind, message: result.error.message } : undefined,
        usage: result.usage,
        attemptUsage: result.attemptUsage,
        cache: result.cache,
        timeMap: result.timeMap,
      });
      Object.assign(manifest[index], {
        state: result.error ? 'failed' : 'done',
        attempts: result.attempts,
        attemptUsage: result.attemptUsage,
        usage: result.usage,
        cachedUsage: result.cachedUsage,
        resultFile,
        cache: result.cache,
      });
      await publish();
    }
  };
  // Join both workers even when artifact publication fails, before the parent releases its live lease.
  const workers = await Promise.allSettled([worker(), worker()]);
  const failedWorker = workers.find((worker) => worker.status === 'rejected');
  if (failedWorker) {
    throw failedWorker.reason;
  }
  await publication;
  const successes = results.filter((result) => result && !result.error);
  const failures = manifest
    .filter((entry) => entry.state !== 'done')
    .map((entry) => ({
      batch: entry.batch,
      ids: entry.ids,
      kind: results[entry.batch - 1]?.error?.kind ?? signal.reason?.kind ?? 'missing',
      message: results[entry.batch - 1]?.error?.message ?? 'batch did not complete',
    }));
  const missing = failures.flatMap((failure) => failure.ids);
  const done = results.filter(Boolean);
  const clips = new Map(
    successes.flatMap((result) => result.result.clips).map((clip) => [clip.clip_id, clip]),
  );
  const out = {
    result: {
      clips: request.media.filter((media) => clips.has(media.id)).map((media) => clips.get(media.id)),
      batches: manifest
        .filter((entry) => entry.state === 'done')
        .map((entry) => ({
          batch: entry.batch,
          ids: entry.ids,
          hook_candidates: results[entry.batch - 1].result.hook_candidates,
          story_ideas: results[entry.batch - 1].result.story_ideas,
        })),
    },
    failures,
    missing,
    succeeded: request.media.filter((media) => !missing.includes(media.id)).map((media) => media.id),
    failed: missing,
    partial: successes.length > 0 && failures.length > 0,
    usage: sumUsage(done.map((result) => result.usage)),
    cachedUsage: successes.some((result) => result.cachedUsage)
      ? sumUsage(successes.filter((result) => result.cachedUsage).map((result) => result.cachedUsage))
      : null,
    cache: {
      hit: successes.length === groups.length && successes.every((result) => result.cache.hit),
      batches: manifest.map((entry) => ({ batch: entry.batch, ...(entry.cache ?? { hit: false }) })),
    },
    timeMap: Object.assign({}, ...done.map((result) => result.timeMap)),
    mediaTransports: Object.assign({}, ...done.map((result) => result.mediaTransports)),
    warnings: done.flatMap((result) => result.warnings),
    attempts: done.reduce((sum, result) => sum + result.attempts, 0),
    modelVersion: successes.at(-1)?.modelVersion,
    cleanup: {
      completed: done.every((result) => result.cleanup?.completed),
      freshController: true,
      remoteDeleted: Object.assign({}, ...done.map((result) => result.cleanup?.remoteDeleted)),
    },
  };
  const semanticFailures = results.flatMap((result, index) =>
    result?.error?.kind === 'semantic_invalid' && result.error.details
      ? [{ batch: index + 1, ...result.error.details }]
      : [],
  );
  if (semanticFailures.length) {
    out.semanticDetails = { batches: semanticFailures };
  }
  if (!successes.length) {
    out.error = new UGError('batch_failed', 'no inventory batch succeeded');
  }
  return out;
}
