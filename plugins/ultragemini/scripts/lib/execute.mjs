import { backend } from './backend.mjs';
import { runDir } from './store.mjs';
import { cacheIdentity, cacheKey, cacheWrite } from './cache.mjs';
import { cachedOrEncode } from './cache-pipeline.mjs';
import { validateValue } from './schema.mjs';
import { localResponseSchema, mapTimes } from './timebind.mjs';
import { reservation } from './budget.mjs';
import { ledgerEvent } from './ledger.mjs';
import { sumUsage, zeroUsage, unknownUsage } from './usage.mjs';
import { failedResponse } from './attempt.mjs';
import { assertPreparedSources } from './prep.mjs';
import { wait } from './rest.mjs';
import { postprocessTranscript, validateTranscript } from './transcript.mjs';
import { UGError } from './errors.mjs';

/** Execute a single request or inventory batch under its parent's deadline, lease and accounting identity. */
export async function execute({
  request: r,
  ctx,
  runId,
  keyId,
  signal,
  sourceFacts,
  planning,
  deadline,
  date,
  account,
  phase,
  protectKey,
  origin,
  batch = 0,
  env = process.env,
  encode = (action) => action(),
  preparedBytes = () => {},
  beforeNetwork = async () => {},
}) {
  const impl = backend(env);
  const dir = await runDir(ctx, runId);
  const out = {
    warnings: [...planning.warnings],
    timeMap: {},
    usage: zeroUsage(),
    cache: { hit: false },
    cachedUsage: null,
    attempts: 0,
    attemptUsage: [],
    mediaTransports: impl.mediaTransports ?? {},
  };
  let key;
  const validate = (analysis, entry) => {
    if (r.kind === 'transcribe') {
      validateTranscript(analysis);
    } else {
      validateValue(analysis, localResponseSchema(r.schema, r.timeBindings));
    }
    const mapped = mapTimes(analysis, r.timeBindings, entry?.timeMap ?? out.timeMap, {
      mapped: true,
      kind: r.kind,
    });
    if (r.kind === 'transcribe') {
      validateTranscript(mapped.analysis);
    } else {
      validateValue(mapped.analysis, r.schema);
    }
    out.warnings.push(...mapped.warnings);
    return mapped.analysis;
  };
  try {
    await phase('prepare');
    const identified = await (impl.identify ?? impl.prepare)(r, ctx, runId, keyId, signal, sourceFacts);
    out.timeMap = identified.timeMap;
    key = cacheKey(cacheIdentity(r, ctx.policy.projectId, origin + ':' + impl.name, out.timeMap));
    await protectKey(key, true);
    const { hit, prepared } = await cachedOrEncode(ctx, r, key, validate, () =>
      encode(async () => {
        signal.throwIfAborted();
        const value = impl.encode ? await impl.encode(r, ctx, runId, keyId, signal, identified) : identified;
        await preparedBytes(value.artifacts?.reduce((sum, artifact) => sum + artifact.bytes, 0) ?? 0);
        return value;
      }),
    );
    if (hit) {
      out.timeMap = hit.timeMap ?? out.timeMap;
      out.result = validate(hit.analysis);
      out.modelVersion = hit.modelVersion;
      out.cachedUsage = hit.usage;
      out.cache = {
        hit: true,
        sourceRunId: hit.sourceRunId,
        ageSec: (Date.now() - Date.parse(hit.createdAt)) / 1000,
      };
      await ledgerEvent(ctx, {
        runId,
        invocationId: ctx.invocationId,
        batch,
        type: 'cache_hit',
        model: r.model,
        privacy: r.privacy,
        usd: 0,
      });
      return out;
    }
    out.timeMap = prepared.timeMap;
    out.warnings.push(...(prepared.warnings ?? []));
    await account.fit(planning.estimatedCostUsd.high);
    let reserveUsd = planning.estimatedCostUsd.high;
    if (impl.name === 'api') {
      await beforeNetwork();
      const counted = await impl.count(
        r,
        ctx,
        runId,
        keyId,
        signal,
        prepared,
        deadline,
        out.warnings,
        planning.inputTokens,
        phase,
        () => account.fit(planning.estimatedCostUsd.high),
      );
      reserveUsd = reservation(r, counted, planning.minutes, date);
    } else {
      await phase('count');
      await phase('upload');
      await impl.upload?.(r, ctx, runId, keyId);
      await phase('process');
    }
    const usages = [];
    for (let attempt = 1; attempt <= 4; attempt++) {
      await phase('generate');
      await account.reserve(attempt, reserveUsd);
      out.attempts = attempt;
      let sent = false,
        response,
        resolved = false;
      try {
        await phase('generate', false);
        if (prepared.artifacts) {
          await assertPreparedSources(prepared.artifacts);
        }
        response = await impl.generate(r, {
          signal,
          attempt,
          sent: () => {
            sent = true;
          },
        });
        usages.push(response.usage);
        out.usage = sumUsage(usages);
        out.modelVersion = response.modelVersion;
        const cost = account.cost(response.usage);
        out.attemptUsage.push(
          await account.outcome(
            attempt,
            cost === null ? 'uncertain' : 'settle',
            cost ?? reserveUsd,
            response.usage,
          ),
        );
        resolved = true;
        if (response.error) {
          throw response.error;
        }
        await phase('postprocess');
        let analysis = response.analysis,
          cacheable = true;
        if (r.kind === 'transcribe') {
          const processed = postprocessTranscript(analysis, r, prepared.audio);
          // Validate every original word before aliases can conceal a malformed intermediate timestamp.
          mapTimes(
            { words: processed.analysis.rawWords },
            r.timeBindings.filter((b) => b.path.startsWith('/words/')),
            out.timeMap,
            { kind: 'transcribe' },
          );
          analysis = processed.analysis;
          out.warnings.push(...processed.warnings);
          cacheable = processed.cacheable;
        } else {
          validateValue(analysis, localResponseSchema(r.schema, r.timeBindings));
        }
        const mapped = mapTimes(analysis, r.timeBindings, out.timeMap, { kind: r.kind });
        out.result = mapped.analysis;
        out.warnings.push(...mapped.warnings);
        if (r.kind === 'transcribe') {
          validateTranscript(out.result);
        } else {
          validateValue(out.result, r.schema);
        }
        if (r.cache !== 'off' && cacheable) {
          await cacheWrite(ctx, key, {
            request: r,
            runId,
            analysis: out.result,
            usage: out.usage,
            modelVersion: out.modelVersion,
            timeMap: out.timeMap,
          });
        }
        if (!r.timeBindings.length) {
          out.warnings.push({ code: 'times_not_mapped', detail: 'no bindings; times are unchanged' });
        }
        break;
      } catch (failure) {
        const raw = response?.raw ?? failure.raw;
        const certain = failure.certainNoBill;
        const error = signal.aborted ? signal.reason : failure;
        if (!resolved) {
          const usage = sent && !certain ? unknownUsage() : undefined;
          if (usage) {
            usages.push(usage);
            out.usage = sumUsage(usages);
          }
          out.attemptUsage.push(
            await account.outcome(
              attempt,
              sent && !certain ? 'uncertain' : 'release',
              sent && !certain ? reserveUsd : 0,
              usage,
            ),
          );
        }
        try {
          await failedResponse(
            ctx,
            dir,
            r.privacy,
            attempt,
            raw,
            response?.requestShape ?? failure.requestShape,
          );
        } catch {
          out.warnings.push({ code: 'diagnostics_failed', detail: 'failed response could not be retained' });
        }
        if (!error.retryable || attempt >= 4 || (error.maxRetries && attempt > error.maxRetries)) {
          throw error;
        }
        await phase('backoff');
        const delay =
          impl.name === 'echo' && r.meta.echoBackoffMs !== undefined
            ? r.meta.echoBackoffMs
            : (error.retryAfterMs ??
              Math.min(30000, 1000 * 2 ** (attempt - 1)) * (0.8 + Math.random() * 0.4));
        await wait(Math.min(delay, Math.max(1, deadline - Date.now())), signal);
      }
    }
  } catch (error) {
    out.error = signal.aborted ? signal.reason : error;
  } finally {
    try {
      await phase('cleanup', true, true);
    } catch (error) {
      out.error ??= error;
    }
    const fresh = new AbortController();
    const timer = setTimeout(() => fresh.abort(new UGError('timeout', 'cleanup deadline exceeded')), 60000);
    try {
      out.cleanup = await impl.cleanup(r, ctx, runId, fresh.signal);
    } catch (error) {
      out.warnings.push({ code: 'cleanup_failed', detail: error.message });
    } finally {
      clearTimeout(timer);
    }
    if (key) {
      await protectKey(key, false);
    }
  }
  return out;
}
