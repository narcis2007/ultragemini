import path from 'node:path';
import { readRequest, validateRequest } from './request.mjs';
import { loadPolicy, privacyGate, providerOrigin, keyId } from './policy.mjs';
import { project, claim, newRunId, monitor } from './store.mjs';
import { home, identifier } from './paths.mjs';
import { backend, facts } from './backend.mjs';
import { plan } from './planning.mjs';
import { gc } from './maintenance.mjs';
import { cacheIdentity, cacheKey, cacheWrite } from './cache.mjs';
import { cachedOrEncode } from './cache-pipeline.mjs';
import { validateValue } from './schema.mjs';
import { providerSchema, mapTimes } from './timebind.mjs';
import { budget, reservation } from './budget.mjs';
import { ledgerEvent } from './ledger.mjs';
import { sumUsage, zeroUsage } from './usage.mjs';
import { envelope } from './envelope.mjs';
import { diagnostic } from './output.mjs';
import { UGError } from './errors.mjs';
import { assertPreparedSources } from './prep.mjs';
import { restClient, wait } from './rest.mjs';
import { failedResponse } from './attempt.mjs';

/** Execute one bounded run through identification, cache, preparation and a replaceable backend. */
export async function run(options) {
  const started = Date.now(),
    date = new Date(started).toISOString(),
    root = home();
  if (options.runId) {
    identifier(options.runId);
  }
  const raw = await readRequest(options.request),
    projectRoot = raw?.projectRoot ?? process.cwd();
  let policy, policyError;
  // Load credentials for redaction before interpreting any content-bearing request errors.
  try {
    policy = await loadPolicy(projectRoot);
  } catch (e) {
    policyError = e;
  }
  const r = await validateRequest(raw);
  if (policyError) {
    throw policyError;
  }
  privacyGate(policy, r.privacy);
  const origin = providerOrigin(policy),
    impl = backend();
  if (r.needsPreset && impl.name !== 'echo') {
    throw new UGError('not_implemented', 'presets and transcription postprocessing arrive in milestone 4');
  }
  if (options.planOnly) {
    const sourceFacts = await facts(r, { testMode: impl.name === 'echo' || impl.synthetic });
    const p = plan(r, sourceFacts, date);
    delete p.inputTokens;
    delete p.minutes;
    return {
      value: {
        ultragemini: 1,
        runnerVersion: '0.1.0',
        ok: true,
        state: 'planned',
        ...p,
        media: r.media.map((m) => ({
          id: m.id,
          durationSec: sourceFacts[m.id].durationSec,
          windowStartSec: m.startSec,
          windowEndSec: m.endSec,
        })),
      },
      exitCode: 0,
      root,
    };
  }
  const ctx = await project(root, policy),
    kid = await keyId(root, process.env[policy.provider.keyEnv]);
  const gcStarted = Date.now();
  await gc(ctx, kid, { limitMs: 5000 });
  const gcRemaining = Math.max(0, 5000 - (Date.now() - gcStarted));
  const runId = options.runId ?? newRunId(),
    record = await claim(ctx, runId, r);
  diagnostic(`runId: ${runId}`);
  const controller = new AbortController(),
    watch = monitor(ctx, record, controller),
    account = budget(ctx, r, runId, date);
  let timer = setTimeout(
    () => controller.abort(new UGError('timeout', 'run deadline exceeded')),
    Math.max(1, (r.timeoutSec ?? 1800) * 1000 - (Date.now() - started)),
  );
  let p,
    timeMap = {},
    warnings = [],
    result,
    error,
    cache = { hit: false },
    cachedUsage = null,
    modelVersion,
    attempts = 0,
    usage = zeroUsage(),
    cleanup;
  const phase = async (name) => {
    controller.signal.throwIfAborted();
    await watch.update({ phase: name, budget: await account.snapshot() });
  };
  try {
    await ctx.write(path.join(record.dir, 'request.json'), r);
    await phase('prepare');
    const sourceFacts = await facts(r, {
      testMode: impl.name === 'echo' || impl.synthetic,
      signal: controller.signal,
    });
    if (impl.name === 'api') {
      await ctx.write(path.join(record.dir, 'probe.json'), sourceFacts);
    }
    p = plan(r, sourceFacts, date);
    warnings.push(...p.warnings);
    const remaining = p.deadlineSec * 1000 - (Date.now() - started);
    if (remaining <= 0) {
      throw new UGError('timeout', 'run deadline exceeded');
    }
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new UGError('timeout', 'run deadline exceeded')), remaining);
    const identified = await (impl.identify ?? impl.prepare)(
      r,
      ctx,
      runId,
      kid,
      controller.signal,
      sourceFacts,
    );
    timeMap = identified.timeMap;
    const key = cacheKey(cacheIdentity(r, policy.projectId, origin + ':' + impl.name, timeMap));
    await watch.update({ cacheKeysInUse: [key] });
    const validate = (analysis, entry) => {
      validateValue(analysis, r.schema);
      return mapTimes(analysis, r.timeBindings, entry?.timeMap ?? timeMap, { mapped: true, kind: r.kind })
        .analysis;
    };
    const { hit, prepared } = await cachedOrEncode(ctx, r, key, validate, async () => {
      return impl.encode ? impl.encode(r, ctx, runId, kid, controller.signal, identified) : identified;
    });
    if (hit) {
      timeMap = hit.timeMap ?? timeMap;
      result = validate(hit.analysis);
      modelVersion = hit.modelVersion;
      cachedUsage = hit.usage;
      cache = {
        hit: true,
        sourceRunId: hit.sourceRunId,
        ageSec: (Date.now() - Date.parse(hit.createdAt)) / 1000,
      };
      await ledgerEvent(ctx, { runId, type: 'cache_hit', model: r.model, privacy: r.privacy, usd: 0 });
    } else {
      timeMap = prepared.timeMap;
      warnings.push(...(prepared.warnings ?? []));
      // No provider operation, including orphan reconciliation or countTokens, precedes this read-only fit.
      await account.fit(p.estimatedCostUsd.high);
      let reserveUsd = p.estimatedCostUsd.high;
      if (impl.name === 'api') {
        const deadline = started + p.deadlineSec * 1000;
        await gc(ctx, kid, {
          limitMs: gcRemaining,
          signal: controller.signal,
          client: restClient(policy, { deadline: Math.min(deadline, Date.now() + gcRemaining) }),
        });
        const counted = await impl.count(
          r,
          ctx,
          runId,
          kid,
          controller.signal,
          prepared,
          deadline,
          warnings,
          p.inputTokens,
          phase,
          () => account.fit(p.estimatedCostUsd.high),
        );
        reserveUsd = reservation(r, counted, p.minutes, date);
      }
      if (impl.name === 'echo') {
        await phase('count');
        await phase('upload');
        await impl.upload?.(r, ctx, runId, kid);
        await phase('process');
      }
      const usages = [];
      for (let attempt = 1; attempt <= 4; attempt++) {
        await phase('generate');
        const reserved = reserveUsd;
        await account.reserve(attempt, reserved);
        attempts = attempt;
        let sent = false,
          response,
          resolved = false;
        try {
          await watch.update({ budget: await account.snapshot() });
          if (prepared.artifacts) {
            await assertPreparedSources(prepared.artifacts);
          }
          response = await impl.generate(r, {
            signal: controller.signal,
            attempt,
            sent: () => {
              sent = true;
            },
          });
          usages.push(response.usage);
          usage = sumUsage(usages);
          modelVersion = response.modelVersion;
          const cost = account.cost(response.usage);
          await account.outcome(
            attempt,
            cost === null ? 'uncertain' : 'settle',
            cost === null ? reserved : cost,
            response.usage,
          );
          resolved = true;
          if (response.error) {
            throw response.error;
          }
          await phase('postprocess');
          validateValue(response.analysis, providerSchema(r.schema, r.timeBindings));
          const mapped = mapTimes(response.analysis, r.timeBindings, timeMap, { kind: r.kind });
          result = mapped.analysis;
          warnings.push(...mapped.warnings);
          validateValue(result, r.schema);
          if (r.cache !== 'off') {
            await cacheWrite(ctx, key, { request: r, runId, analysis: result, usage, modelVersion, timeMap });
          }
          break;
        } catch (e) {
          const rawResponse = response?.raw ?? e.raw;
          const certainlyNoBill = e.certainNoBill;
          if (controller.signal.aborted) {
            e = controller.signal.reason;
          }
          if (!resolved) {
            await account.outcome(
              attempt,
              sent && !certainlyNoBill ? 'uncertain' : 'release',
              sent && !certainlyNoBill ? reserved : 0,
            );
          }
          try {
            await failedResponse(ctx, record.dir, r.privacy, attempt, rawResponse);
          } catch {
            warnings.push({ code: 'diagnostics_failed', detail: 'failed response could not be retained' });
          }
          if (!e.retryable || attempt >= 4 || (e.maxRetries && attempt > e.maxRetries)) {
            throw e;
          }
          await phase('backoff');
          const delay =
            impl.name === 'echo' && r.meta.echoBackoffMs !== undefined
              ? r.meta.echoBackoffMs
              : (e.retryAfterMs ?? Math.min(30000, 1000 * 2 ** (attempt - 1)) * (0.8 + Math.random() * 0.4));
          await wait(
            Math.min(delay, Math.max(1, started + p.deadlineSec * 1000 - Date.now())),
            controller.signal,
          );
        }
      }
    }
    if (!r.timeBindings.length) {
      warnings.push({ code: 'times_not_mapped', detail: 'no bindings; times are unchanged' });
    }
  } catch (e) {
    error = controller.signal.aborted ? controller.signal.reason : e;
  } finally {
    clearTimeout(timer);
    try {
      await watch.update({ phase: 'cleanup', budget: await account.snapshot() });
    } catch (failure) {
      error ??= failure;
    }
    const fresh = new AbortController(),
      cleanupTimer = setTimeout(
        () => fresh.abort(new UGError('timeout', 'cleanup deadline exceeded')),
        60000,
      );
    try {
      cleanup = await impl.cleanup(r, ctx, runId, fresh.signal);
    } catch (e) {
      warnings.push({ code: 'cleanup_failed', detail: e.message });
    } finally {
      clearTimeout(cleanupTimer);
      await watch.stop();
    }
  }
  if (controller.signal.aborted && !error) {
    error = controller.signal.reason;
  }
  const value = envelope(r, runId, policy, {
    result,
    timeMap,
    usage,
    cachedUsage,
    cost: await account.snapshot(),
    cache,
    attempts,
    started,
    warnings,
    modelVersion,
    error,
    mediaTransports: impl.mediaTransports,
  });
  if (cleanup) {
    value.provenance.cleanup = cleanup;
    for (const media of value.provenance.media) {
      if (media.transport === 'file' && cleanup.remoteDeleted?.[media.id] !== undefined) {
        media.remoteDeleted = cleanup.remoteDeleted[media.id];
      }
    }
  }
  if (error?.details) {
    const file = path.join(record.dir, 'detail.json'),
      text = JSON.stringify(error.details);
    await ctx.write(
      file,
      Buffer.byteLength(text) > 1024 * 1024 - 64
        ? { truncated: true, excerpt: text.slice(0, 128 * 1024) }
        : { details: error.details },
    );
    value.detailFile = file;
  }
  await ctx.write(path.join(record.dir, 'result.json'), value);
  await ctx.write(path.join(record.dir, 'status.json'), {
    ...record.status,
    state: value.state,
    cacheKeysInUse: [],
    budget: await account.snapshot(),
  });
  return { value, exitCode: error?.exitCode ?? (error ? 1 : 0), root, runDir: record.dir, write: ctx.write };
}
