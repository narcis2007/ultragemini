import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setup, start, eventually, walk } from './helpers.mjs';
import { readJson } from '../plugins/ultragemini/scripts/lib/files.mjs';
import { readLedger, ledgerEvent } from '../plugins/ultragemini/scripts/lib/ledger.mjs';
import { claim } from '../plugins/ultragemini/scripts/lib/store.mjs';
import { intent, records } from '../plugins/ultragemini/scripts/lib/journal.mjs';
import { keyId } from '../plugins/ultragemini/scripts/lib/policy.mjs';
import { validateRequest } from '../plugins/ultragemini/scripts/lib/request.mjs';
import { backend } from '../plugins/ultragemini/scripts/lib/backend.mjs';

test('CLI help, strict grammar, all commands emit one bounded JSON line', async (t) => {
  const s = await setup(t),
    help = await s.cli(['--help']);
  assert.equal(help.code, 0);
  for (const c of [
    'run',
    'status',
    'cancel',
    'result',
    'doctor',
    'policy',
    'ledger',
    'gc',
    'purge',
    'prep',
    'frames',
  ])
    assert.ok(help.json.commands.some((x) => x.startsWith(c)));
  for (const args of [
    ['oops'],
    ['run'],
    ['run', '--request'],
    ['--help', 'extra'],
    ['status'],
    ['gc', '--unknown'],
    ['purge', '--all-client', '--run', 'some-run'],
    ['ledger', '--since', '2026-02-31'],
    ['ledger', '--since', '2026-13-01'],
  ])
    assert.equal((await s.cli(args)).code, 2, args.join(' '));
  for (const args of [['doctor', '--smoke']]) {
    const r = await s.cli(args);
    assert.equal(r.code, 3);
    assert.equal(r.json.error.kind, 'policy');
  }
  assert.equal((await s.cli(['frames'])).code, 2);
  assert.equal((await s.cli(['prep'])).code, 2);
  assert.equal((await s.cli(['doctor', '--catalog'])).json.error.kind, 'policy');
  const d = await s.cli(['doctor']);
  assert.ok([0, 4].includes(d.code));
  assert.equal(d.json.modelCallMade, false);
  assert.ok(d.json.checks.node.ok);
  assert.ok(d.json.checks.homeWritable);
  assert.equal((await s.cli(['policy', 'show'])).code, 0);
  assert.equal((await s.cli(['ledger'])).code, 0);
  assert.equal((await s.cli(['gc'])).code, 0);
});
test('policy init/check template, missing/invalid policies, client authorization and dedicated credentials', async (t) => {
  const s = await setup(t),
    dir = path.join(s.dir, 'ug m1 țest');
  await fs.mkdir(dir);
  const init = await s.cli(['policy', 'init', '--project-root', dir]);
  assert.equal(init.code, 0);
  assert.equal(Object.hasOwn(init.json.policy, 'defaultPrivacy'), false);
  assert.equal(init.json.policy.clientFootage.allowed, false);
  assert.equal((await s.cli(['policy', 'check', '--project-root', dir])).code, 0);
  assert.equal((await s.cli(['policy', 'init', '--project-root', dir])).code, 3);
  const missing = await s.run({
    ...s.request,
    projectRoot: s.dir,
    media: [{ ...s.request.media[0], path: path.join(s.projectRoot, s.request.media[0].path) }],
  });
  assert.equal(missing.code, 3);
  assert.equal(missing.json.error.kind, 'policy');
  const client = await s.run({ ...s.request, privacy: undefined });
  assert.equal(client.code, 3);
  assert.equal(client.json.error.kind, 'privacy');
  s.policy.clientFootage = {
    allowed: true,
    basis: 'recorded consent',
    approvedBy: 'owner',
    approvedAt: '2026-10-15T00:00:00Z',
  };
  s.policy.provider.keyEnv = 'PROJECT_TEST_KEY';
  await fs.writeFile(path.join(s.projectRoot, '.ultragemini/policy.json'), JSON.stringify(s.policy));
  const file = await s.save({ ...s.request, privacy: 'client' }),
    r = await s.cli(['run', '--request', file], {
      env: { ...s.env, ULTRAGEMINI_API_KEY: 'wrong-global-key', PROJECT_TEST_KEY: 'the-correct-project-key' },
    });
  assert.equal(r.code, 0);
  assert.equal(r.json.provenance.policy.privacy, 'client');
  assert.equal(r.json.provenance.policy.billing, 'operator-declared');
  await fs.writeFile(path.join(s.projectRoot, '.ultragemini/policy.json'), ' '.repeat(16385));
  assert.equal((await s.cli(['policy', 'check'])).code, 3);
});
test('echo backend and preparation passthrough cannot run outside test mode', async (t) => {
  const s = await setup(t),
    file = await s.save();
  const denied = await s.cli(['run', '--request', file], { env: { ...s.env, ULTRAGEMINI_TEST_MODE: '0' } });
  assert.equal(denied.code, 2);
  assert.throws(
    () =>
      backend({
        ...s.env,
        ULTRAGEMINI_BACKEND: 'api',
        ULTRAGEMINI_TEST_MODE: '0',
        ULTRAGEMINI_PREP: 'passthrough',
      }),
    { kind: 'policy' },
  );
});
test('plan-only creates no run, LATEST or ledger; run ids are claimed once', async (t) => {
  const s = await setup(t),
    p = await s.run(s.request, ['--plan-only']);
  assert.equal(p.code, 0);
  assert.ok(p.json.deadlineSec >= 60);
  assert.equal(p.json.cleanupSec, 60);
  assert.equal((await fs.readdir(path.join(s.ctx.dir, 'runs'))).length, 0);
  await assert.rejects(() => fs.access(path.join(s.ctx.dir, 'ledger.jsonl')));
  const r = await s.run(s.request, ['--run-id', 'identity-run']);
  assert.equal(r.code, 0);
  assert.equal((await fs.readFile(path.join(s.ctx.dir, 'LATEST'), 'utf8')).trim(), 'identity-run');
  const conflict = await s.run(s.request, ['--run-id', 'identity-run']);
  assert.equal(conflict.code, 2);
  assert.equal(conflict.json.error.kind, 'run_id_conflict');
  assert.equal((await s.cli(['result', 'identity-run'])).json.runId, 'identity-run');
  const status = await s.cli(['status', 'identity-run']);
  assert.equal(status.json.status.state, 'done');
  assert.ok(status.json.status.lease.heartbeatAt);
  assert.equal((await s.run(s.request, ['--run-id', '../escape'])).code, 2);
  assert.equal((await s.cli(['result', '../escape'])).code, 2);
});
test('cache use/refresh/off, fresh metadata and zero cost hits with a content-free ledger', async (t) => {
  const s = await setup(t),
    first = await s.run();
  assert.equal(first.code, 0);
  assert.equal(first.json.result.answer, 'yes');
  assert.ok(first.json.warnings.some((w) => w.code === 'times_not_mapped'));
  assert.equal(first.json.provenance.attempts, 1);
  const hit = await s.run({
    ...s.request,
    label: 'second invocation',
    meta: { echoResult: { answer: 'changed' }, note: 'new meta' },
  });
  assert.equal(hit.code, 0);
  assert.notEqual(hit.json.runId, first.json.runId);
  assert.equal(hit.json.result.answer, 'yes');
  assert.equal(hit.json.label, 'second invocation');
  assert.equal(hit.json.meta.note, 'new meta');
  assert.equal(hit.json.provenance.cache.sourceRunId, first.json.runId);
  assert.equal(hit.json.provenance.usage.inputTokens, 0);
  assert.equal(hit.json.provenance.costUsd.estimated, 0);
  assert.equal(hit.json.provenance.cachedUsage.inputTokens, 100);
  const refresh = await s.run({
    ...s.request,
    cache: 'refresh',
    meta: { echoResult: { answer: 'refreshed' } },
  });
  assert.equal(refresh.json.result.answer, 'refreshed');
  const off = await s.run({ ...s.request, cache: 'off', meta: { echoResult: { answer: 'off' } } });
  assert.equal(off.json.result.answer, 'off');
  const again = await s.run();
  assert.equal(again.json.result.answer, 'refreshed');
  const events = await readLedger(s.ctx);
  assert.ok(events.some((e) => e.type === 'cache_hit' && e.usd === 0));
  for (const e of events)
    for (const forbidden of ['label', 'path', 'task', 'transcript', 'meta', 'content'])
      assert.equal(e[forbidden], undefined);
  await fs.writeFile(path.join(s.projectRoot, 'clip ț.mp4'), 'changed source bytes');
  const miss = await s.run();
  assert.equal(miss.json.provenance.cache.hit, false);
});
test('schema and semantic failure never populate cache, mapped cache times are not mapped twice', async (t) => {
  const s = await setup(t),
    schema = {
      type: 'object',
      properties: {
        shots: {
          type: 'array',
          maxItems: 10,
          items: {
            type: 'object',
            properties: {
              clip_id: { type: 'string' },
              start_s: { type: 'number', minimum: 10, maximum: 20 },
              end_s: { type: 'number', minimum: 10, maximum: 20 },
            },
            required: ['clip_id', 'start_s', 'end_s'],
          },
        },
      },
      required: ['shots'],
    },
    timeBindings = ['rangeStart', 'rangeEnd'].map((kind, i) => ({
      path: '/shots/*/' + (i ? 'end_s' : 'start_s'),
      kind,
      media: { pointer: '/shots/*/clip_id' },
    }));
  const base = {
    ...s.request,
    schema,
    timeBindings,
    media: [{ ...s.request.media[0], startSec: 10, endSec: 20 }],
    meta: { echoResult: { shots: [{ clip_id: 'clip', start_s: 1, end_s: 2 }] } },
  };
  const ok = await s.run(base);
  assert.equal(ok.code, 0);
  assert.equal(ok.json.result.shots[0].start_s, 11);
  const hit = await s.run(base);
  assert.equal(hit.json.result.shots[0].start_s, 11);
  assert.equal(hit.json.provenance.cache.hit, true);
  for (const shot of [
    { clip_id: 'clip', start_s: 11, end_s: 12 },
    { clip_id: 'clip', start_s: 2, end_s: 1 },
    { clip_id: 'unknown', start_s: 1, end_s: 2 },
  ]) {
    const bad = await s.run({ ...base, cache: 'refresh', meta: { echoResult: { shots: [shot] } } });
    assert.equal(bad.code, 1);
    assert.equal(bad.json.error.kind, 'semantic_invalid');
  }
  const badSchema = await s.run({ ...base, cache: 'refresh', meta: { echoResult: { shots: 'bad' } } });
  assert.equal(badSchema.json.error.kind, 'schema_mismatch');
  assert.equal((await fs.readdir(path.join(s.ctx.dir, 'cache'))).length, 1);
  const inventory = {
    ...s.request,
    kind: 'inventory',
    task: undefined,
    schema: undefined,
    meta: { echoResult: { clips: [], hook_candidates: [], story_ideas: [] } },
  };
  const failedInventory = await s.run(inventory);
  assert.equal(failedInventory.json.error.kind, 'batch_failed');
  assert.equal(failedInventory.json.failures[0].kind, 'semantic_invalid');
  const words = {
    ...s.request,
    kind: 'transcribe',
    task: undefined,
    schema: undefined,
    meta: {
      echoResult: {
        words: [
          { text: 'a', start_s: 2, end_s: 3 },
          { text: 'b', start_s: 1, end_s: 2 },
        ],
      },
    },
  };
  assert.equal((await s.run(words)).json.error.kind, 'semantic_invalid');
});
test('budget refuses before send, retries reserve separately, and missing/aborted usage stays uncertain', async (t) => {
  const s = await setup(t),
    tooSmall = await s.run({ ...s.request, maxCostUsd: 0.001 });
  assert.equal(tooSmall.code, 3);
  assert.equal(tooSmall.json.error.kind, 'budget');
  assert.equal((await readLedger(s.ctx)).length, 0);
  const retry = await s.run({
    ...s.request,
    cache: 'off',
    meta: { ...s.request.meta, echoFailures: [{ status: 503 }], echoBackoffMs: 1 },
  });
  assert.equal(retry.code, 0);
  assert.equal(retry.json.provenance.attempts, 2);
  const events = await readLedger(s.ctx);
  assert.equal(events.filter((e) => e.type === 'reserve').length, 2);
  assert.equal(events.filter((e) => e.type === 'release').length, 1);
  assert.equal(events.filter((e) => e.type === 'settle').length, 1);
  const unknown = await s.run({
    ...s.request,
    cache: 'off',
    meta: { ...s.request.meta, echoMissingUsage: true },
  });
  assert.equal(unknown.code, 0);
  assert.ok(unknown.json.provenance.costUsd.uncertain > 0);
  assert.equal(unknown.json.provenance.usage.inputTokens, null);
  s.policy.budgets.perDayUsd = 0.01;
  await fs.writeFile(path.join(s.projectRoot, '.ultragemini/policy.json'), JSON.stringify(s.policy));
  const daily = await s.run({ ...s.request, cache: 'off' });
  assert.equal(daily.json.error.kind, 'budget');
});
test('whole-run reservations include earlier uncertain attempts; malformed source files are request errors', async (t) => {
  const s = await setup(t),
    planned = await s.run(s.request, ['--plan-only']),
    limit = planned.json.estimatedCostUsd.high * 1.5,
    retry = await s.run({
      ...s.request,
      cache: 'off',
      maxCostUsd: limit,
      meta: { echoFailures: [{ network: true }], echoBackoffMs: 1 },
    });
  assert.equal(retry.code, 3);
  assert.equal(retry.json.error.kind, 'budget');
  assert.ok(retry.json.provenance.costUsd.uncertain > 0);
  const events = await readLedger(s.ctx);
  assert.equal(events.filter((e) => e.type === 'reserve').length, 1);
  assert.equal(events.filter((e) => e.type === 'uncertain').length, 1);
  const missing = await s.run({ ...s.request, media: [{ ...s.request.media[0], path: 'missing.mp4' }] });
  assert.equal(missing.code, 2);
  const r = await validateRequest(s.request, { testMode: true });
  await fs.writeFile(r.media[0].path, 'mutated after validation');
  await assert.rejects(
    () => backend(s.env).prepare(r, s.ctx, 'source-run1', null, new AbortController().signal),
    { kind: 'source_changed' },
  );
});
test('cooperative cancel, observable phases and fresh cleanup controller; purge waits for cleanup', async (t) => {
  const s = await setup(t),
    file = await s.save({
      ...s.request,
      cache: 'off',
      meta: { ...s.request.meta, echoDelayMs: 60000, echoUpload: true },
    }),
    running = start(['run', '--request', file, '--run-id', 'cancel-run1'], {
      env: { ...s.env, ULTRAGEMINI_TEST_HEARTBEAT_MS: '250' },
      cwd: s.projectRoot,
      timeoutMs: 45000,
    });
  await eventually(async () => {
    const status = await readJson(path.join(s.ctx.dir, 'runs/cancel-run1/status.json'), true);
    return status?.phase === 'generate' && status.budget.reservedUsd > 0;
  });
  const status = await s.cli(['status', 'cancel-run1']);
  assert.equal(status.json.status.phase, 'generate');
  assert.ok(status.json.status.lease.heartbeatAt);
  const firstBeat = Date.parse(status.json.status.lease.heartbeatAt);
  await eventually(async () => {
    const current = await readJson(path.join(s.ctx.dir, 'runs/cancel-run1/status.json'));
    return Date.parse(current.lease.heartbeatAt) > firstBeat;
  }, 15000);
  assert.equal((await s.cli(['cancel', 'cancel-run1'])).code, 0);
  const done = await running.done;
  assert.equal(done.code, 5);
  assert.equal(done.json.state, 'cancelled');
  assert.equal(done.json.provenance.cleanup.freshController, true);
  assert.ok(done.json.provenance.costUsd.uncertain > 0);
  assert.ok((await records(s.ctx)).every((r) => r.state === 'deleted'));
  assert.equal((await s.cli(['result', 'cancel-run1'])).code, 5);
  assert.equal((await s.cli(['purge', '--run', 'cancel-run1'])).code, 0);
  await assert.rejects(() => fs.access(path.join(s.ctx.dir, 'runs/cancel-run1')));
  const file2 = await s.save({ ...s.request, cache: 'off', meta: { ...s.request.meta, echoDelayMs: 60000 } }),
    running2 = start(['run', '--request', file2, '--run-id', 'purge-live1'], {
      env: s.env,
      cwd: s.projectRoot,
    });
  await eventually(async () => {
    return (await readJson(path.join(s.ctx.dir, 'runs/purge-live1/status.json'), true))?.phase === 'generate';
  });
  assert.equal((await s.cli(['purge', '--run', 'purge-live1', '--cancel'])).code, 0);
  assert.equal((await running2.done).code, 5);
});
test('stale leases recover as abandoned, including batch scratch; journal and reservations survive', async (t) => {
  const s = await setup(t),
    run = await claim(s.ctx, 'abandoned-1', s.request);
  await s.ctx.write(path.join(run.dir, 'request.json'), s.request);
  run.status.lease = { pid: 2147483647, hostname: os.hostname(), heartbeatAt: '2000-01-01T00:00:00Z' };
  await s.ctx.write(path.join(run.dir, 'status.json'), run.status);
  await fs.mkdir(path.join(run.dir, 'media'));
  await fs.writeFile(path.join(run.dir, 'media', 'clip.mp4'), 'abandoned proxy');
  for (const batch of ['batch-001', 'batch-002']) {
    await fs.mkdir(path.join(run.dir, batch, 'media'), { recursive: true });
    await fs.writeFile(path.join(run.dir, batch, 'media', 'clip.mp4'), 'abandoned batch proxy');
    await fs.writeFile(path.join(run.dir, batch, 'result.json'), '{}');
  }
  await ledgerEvent(s.ctx, {
    runId: 'abandoned-1',
    invocationId: run.status.invocationId,
    type: 'reserve',
    model: s.request.model ?? 'gemini-3.8-flash',
    privacy: 'non-client',
    usd: 0.1,
  });
  const kid = await keyId(s.ctx.root, s.env.ULTRAGEMINI_API_KEY),
    pending = await intent(s.ctx, { runId: 'abandoned-1', keyId: kid });
  assert.equal((await s.run()).code, 0);
  assert.equal((await readJson(path.join(run.dir, 'result.json'))).state, 'abandoned');
  assert.equal(
    (await records(s.ctx)).find((r) => r.uploadId === pending.uploadId).state,
    'abandoned_reconcile',
  );
  await assert.rejects(() => fs.access(path.join(run.dir, 'media')));
  for (const batch of ['batch-001', 'batch-002']) {
    await assert.rejects(() => fs.access(path.join(run.dir, batch, 'media')));
    await fs.access(path.join(run.dir, batch, 'result.json'));
  }
  const report = await s.cli(['gc']);
  assert.ok(report.json.pending.some((r) => r.uploadId === pending.uploadId));
  assert.equal(
    (await readLedger(s.ctx)).filter((e) => e.type === 'uncertain' && e.runId === 'abandoned-1').length,
    1,
  );
  const purged = await s.cli(['purge', '--run', 'abandoned-1']);
  assert.ok(purged.json.pending.length);
  assert.ok((await records(s.ctx)).some((r) => r.uploadId === pending.uploadId));
});
test('paging for successes and failures, and secrets never enter stdout, stderr or home files', async (t) => {
  const s = await setup(t),
    secret = s.env.ULTRAGEMINI_API_KEY,
    url = 'https://example.test/upload/resumable?upload_id=secret';
  const r = await s.run({
    ...s.request,
    task: `Never output ${secret} ${url}`,
    meta: { echoResult: { answer: `${secret} ${url}` } },
    cache: 'off',
  });
  assert.equal(r.code, 0);
  assert.ok(!r.stdout.includes(secret) && !r.stdout.includes(url));
  assert.ok(!r.stderr.includes(secret));
  const paged = await s.run({
    ...s.request,
    schema: { type: 'object', properties: { text: { type: 'string' } } },
    cache: 'off',
    meta: { echoResultChars: 20000 },
  });
  assert.equal(paged.code, 0);
  assert.ok(paged.json.paged.file);
  assert.equal((await readJson(paged.json.paged.file)).result.text.length, 20000);
  assert.ok((await s.cli(['result', paged.json.runId])).json.paged);
  const failure = await s.run({
    ...s.request,
    cache: 'off',
    meta: { echoFailures: [{ status: 400, message: `${secret} ${url}` }], echoDetailsChars: 20000 },
  });
  assert.equal(failure.code, 1);
  assert.ok(failure.json.detailFile);
  assert.ok(!failure.stdout.includes(secret));
  const hugeFailure = await s.run({
    ...s.request,
    cache: 'off',
    media: Array.from({ length: 8 }, (_, i) => ({ ...s.request.media[0], id: 'clip' + i })),
    meta: { padding: 'x'.repeat(3500), echoFailures: [{ status: 400 }] },
  });
  assert.equal(hugeFailure.code, 1);
  assert.ok(hugeFailure.json.paged);
  assert.ok(hugeFailure.json.detailFile);
  assert.equal((await readJson(hugeFailure.json.paged.file)).state, 'failed');
  for (const file of await walk(s.storage)) {
    const content = await fs.readFile(file, 'utf8');
    assert.ok(!content.includes(secret), file);
    assert.ok(!content.includes(url), file);
  }
});
