import path from 'node:path';
import { readRequest, validateRequest, requestStructure } from './request.mjs';
import { loadPolicy, privacyGate, providerOrigin, keyId } from './policy.mjs';
import { project, claim, newRunId, monitor } from './store.mjs';
import { home, identifier } from './paths.mjs';
import { backend, facts } from './backend.mjs';
import { plan } from './planning.mjs';
import { gc } from './maintenance.mjs';
import { budget } from './budget.mjs';
import { envelope } from './envelope.mjs';
import { diagnostic, addSecrets, clean } from './output.mjs';
import { UGError } from './errors.mjs';
import { restClient } from './rest.mjs';
import { execute } from './execute.mjs';
import { inventory } from './batch.mjs';
import { accountingDate } from './clock.mjs';
import { writeResult } from './completion.mjs';

/** Execute one parent run with one lease, deadline and whole-run budget, optionally across inventory batches. */
export async function run(options) {
  const env = options.env ?? process.env;
  const started = Date.now(),
    date = accountingDate(env),
    root = home(env);
  if (options.runId) {
    identifier(options.runId);
  }
  const raw = await readRequest(options.request);
  const structure = requestStructure(raw);
  let policy, policyError;
  try {
    policy = await loadPolicy(raw?.projectRoot ?? process.cwd());
    addSecrets(env[policy.provider.keyEnv]);
  } catch (error) {
    policyError = error;
  }
  if (policyError) {
    throw policyError;
  }
  privacyGate(policy, structure.privacy);
  const r = await validateRequest(raw);
  const origin = providerOrigin(policy, env),
    impl = backend(env);
  const sourceFacts = async (signal) =>
    facts(r, { signal, testMode: impl.name === 'echo' || impl.synthetic });
  if (options.planOnly) {
    const f = await sourceFacts();
    const p = plan(r, f, date);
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
          durationSec: f[m.id].durationSec,
          windowStartSec: m.startSec,
          windowEndSec: m.endSec,
        })),
      },
      exitCode: 0,
      root,
    };
  }
  const ctx = await project(root, policy, env),
    kid = await keyId(root, env[policy.provider.keyEnv]);
  const gcStarted = Date.now();
  await gc(ctx, kid, { limitMs: 5000 });
  const gcRemaining = Math.max(0, 5000 - (Date.now() - gcStarted));
  const runId = options.runId ?? newRunId(),
    record = await claim(ctx, runId, r);
  ctx.invocationId = record.status.invocationId;
  diagnostic(`runId: ${runId}`);
  const controller = new AbortController(),
    watch = monitor(ctx, record, controller);
  const account = budget(ctx, r, runId, date),
    keys = new Set();
  let timer = setTimeout(
    () => controller.abort(new UGError('timeout', 'run deadline exceeded')),
    Math.max(1, (r.timeoutSec ?? 1800) * 1000 - (Date.now() - started)),
  );
  const phase = async (name, change = true, allowAborted = false) => {
    if (!allowAborted) {
      controller.signal.throwIfAborted();
    }
    await watch.update({
      ...(change && record.status.phase !== name ? { phase: name } : {}),
      budget: await account.snapshot(),
    });
  };
  const protectKey = async (key, add) => {
    if (add) {
      keys.add(key);
    } else {
      keys.delete(key);
    }
    await watch.update({ cacheKeysInUse: [...keys] });
  };
  let out = {},
    error,
    automaticGc;
  try {
    await ctx.write(path.join(record.dir, 'request.json'), r);
    await phase('prepare');
    const f = await sourceFacts(controller.signal);
    if (impl.name === 'api') {
      await ctx.write(path.join(record.dir, 'probe.json'), f);
    }
    const planning = plan(r, f, date),
      deadline = started + planning.deadlineSec * 1000;
    if (deadline <= Date.now()) {
      throw new UGError('timeout', 'run deadline exceeded');
    }
    clearTimeout(timer);
    timer = setTimeout(
      () => controller.abort(new UGError('timeout', 'run deadline exceeded')),
      deadline - Date.now(),
    );
    const beforeNetwork = async () => {
      automaticGc ??= gc(ctx, kid, {
        limitMs: gcRemaining,
        signal: controller.signal,
        client: restClient(policy, { env, deadline: Math.min(deadline, Date.now() + gcRemaining) }),
      });
      await automaticGc;
    };
    const common = {
      request: r,
      ctx,
      runId,
      keyId: kid,
      signal: controller.signal,
      sourceFacts: f,
      planning,
      deadline,
      date,
      phase,
      protectKey,
      origin,
      env,
      beforeNetwork,
    };
    out =
      r.kind === 'inventory'
        ? await inventory({ ...common, progress: (batches) => watch.update({ batches }) })
        : await execute({ ...common, account });
    error = out.error;
  } catch (failure) {
    error = failure;
  } finally {
    clearTimeout(timer);
    try {
      await phase('cleanup', true, true);
    } finally {
      await watch.stop();
    }
  }
  if (controller.signal.aborted) {
    error = controller.signal.reason;
  }
  const value = envelope(r, runId, policy, {
    ...out,
    invocationId: ctx.invocationId,
    result: out.result,
    started,
    cost: await account.snapshot(),
    error,
  });
  if (out.cleanup) {
    value.provenance.cleanup = out.cleanup;
    for (const media of value.provenance.media) {
      if (media.transport === 'file' && out.cleanup.remoteDeleted?.[media.id] !== undefined) {
        media.remoteDeleted = out.cleanup.remoteDeleted[media.id];
      }
    }
  }
  if (
    !error &&
    !r.timeBindings.length &&
    !value.warnings.some((warning) => warning.code === 'times_not_mapped')
  ) {
    value.warnings.push({ code: 'times_not_mapped', detail: 'no bindings; times are unchanged' });
  }
  if (r.kind === 'inventory' && out.failures) {
    Object.assign(value, {
      failures: out.failures,
      missing: out.missing,
      succeeded: out.succeeded,
      failed: out.failed,
    });
    if (!error && out.partial) {
      value.state = 'partial';
    }
  }
  const details = error?.details ?? out.semanticDetails;
  if (details) {
    const file = path.join(record.dir, 'detail.json'),
      text = JSON.stringify(clean(details));
    await ctx.write(
      file,
      Buffer.byteLength(text) > 1024 * 1024 - 64
        ? { truncated: true, excerpt: text.slice(0, 128 * 1024) }
        : { details },
    );
    value.detailFile = file;
  }
  await writeResult(ctx, record.dir, value, ctx.invocationId);
  await ctx.write(path.join(record.dir, 'status.json'), {
    ...record.status,
    state: value.state,
    cacheKeysInUse: [],
    budget: await account.snapshot(),
  });
  return { value, exitCode: error?.exitCode ?? (error ? 1 : 0), root, runDir: record.dir, write: ctx.write };
}
