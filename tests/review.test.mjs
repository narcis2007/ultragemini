import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setup, CLI } from './helpers.mjs';
import { fakeGemini } from './fixtures/fake-gemini.mjs';
import { claim, runRecord } from '../plugins/ultragemini/scripts/lib/store.mjs';
import { ledgerEvent, readLedger, totals } from '../plugins/ultragemini/scripts/lib/ledger.mjs';
import { intent, transition, records } from '../plugins/ultragemini/scripts/lib/journal.mjs';
import { gc, purge, active } from '../plugins/ultragemini/scripts/lib/maintenance.mjs';
import { atomic, lock, readJson } from '../plugins/ultragemini/scripts/lib/files.mjs';
import { localPath } from '../plugins/ultragemini/scripts/lib/paths.mjs';
import {
  validateRequest,
  requestStructure,
  readRequest,
} from '../plugins/ultragemini/scripts/lib/request.mjs';
import { loadPolicy, initPolicy } from '../plugins/ultragemini/scripts/lib/policy.mjs';
import { run } from '../plugins/ultragemini/scripts/lib/runner.mjs';
import { frames } from '../plugins/ultragemini/scripts/lib/frames.mjs';
import { restClient, pages } from '../plugins/ultragemini/scripts/lib/rest.mjs';
import { transcribe } from '../plugins/ultragemini/scripts/lib/interactions.mjs';
import { mapTimes } from '../plugins/ultragemini/scripts/lib/timebind.mjs';
import { envelope } from '../plugins/ultragemini/scripts/lib/envelope.mjs';
import { addSecrets, clean } from '../plugins/ultragemini/scripts/lib/output.mjs';
import { accountingDate } from '../plugins/ultragemini/scripts/lib/clock.mjs';
import { price } from '../plugins/ultragemini/scripts/lib/pricing.mjs';
import { budget } from '../plugins/ultragemini/scripts/lib/budget.mjs';
import { uploadFile } from '../plugins/ultragemini/scripts/lib/upload.mjs';
import { parse } from '../plugins/ultragemini/scripts/gemini-node.mjs';

const terminal = new Set(['settle', 'uncertain', 'release']);
const event = (runId, type = 'reserve', usd = 0.75) => ({
  runId,
  type,
  usd,
  attempt: 1,
  model: 'gemini-3.8-flash',
  privacy: 'client',
});
function gate() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
async function finished(s, id, old = false) {
  const record = await claim(s.ctx, id, s.request);
  record.status.state = 'done';
  if (old) record.status.startedAt = '2000-01-01T00:00:00Z';
  await s.ctx.write(path.join(record.dir, 'status.json'), record.status);
  return record;
}
async function dead(s, id) {
  const record = await claim(s.ctx, id, s.request);
  record.status.lease = { pid: 2147483647, hostname: os.hostname(), heartbeatAt: '2000-01-01T00:00:00Z' };
  await s.ctx.write(path.join(record.dir, 'status.json'), record.status);
  return record;
}
async function api(t, options = {}, extra = {}) {
  const s = await setup(t),
    fake = await fakeGemini(options);
  t.after(() => fake.close());
  const env = {
    ...s.env,
    ULTRAGEMINI_BACKEND: 'api',
    ULTRAGEMINI_PREP: 'passthrough',
    ULTRAGEMINI_API_BASE_URL: fake.url,
    ULTRAGEMINI_TEST_POLL_MS: '5',
    ...extra,
  };
  return {
    ...s,
    env,
    fake,
    invoke: async (raw = s.request) => run({ request: await s.save({ ...raw, cache: 'off' }), env }),
  };
}

for (const cleanup of ['purge', 'retention']) {
  test(`historical run ids cannot be reused after ${cleanup}`, async (t) => {
    const s = await setup(t),
      id = `historic-${cleanup}`;
    const record = await finished(s, id, true);
    await ledgerEvent(s.ctx, event(id));
    await ledgerEvent(s.ctx, event(id, 'settle', 0.1));
    if (cleanup === 'purge') await purge(s.ctx, { run: id });
    else await gc(s.ctx, null);
    await assert.rejects(fs.access(record.dir), { code: 'ENOENT' });
    await assert.rejects(claim(s.ctx, id, s.request), { kind: 'run_id_conflict', exitCode: 2 });
    const response = await s.run(s.request, ['--run-id', id]);
    assert.equal(response.code, 2);
    assert.equal(response.json.error.kind, 'run_id_conflict');
    assert.equal(totals(await readLedger(s.ctx)).totalUsd, 0.1);
  });
}
test('a journal-only historical id is refused after its run was purged', async (t) => {
  const s = await setup(t),
    id = 'journal-history';
  await finished(s, id);
  await intent(s.ctx, { runId: id, keyId: '1111111111111111' });
  await purge(s.ctx, { run: id });
  await assert.rejects(claim(s.ctx, id, s.request), { kind: 'run_id_conflict' });
});

for (const directive of ['FAKE_INTERACTION_POLL_503', 'FAKE_INTERACTION_POLL_404']) {
  test(`accepted interaction ${directive} never resubmits or releases`, async (t) => {
    const s = await api(t, { directive });
    const response = await s.invoke({
      ...s.request,
      kind: 'transcribe',
      task: undefined,
      schema: undefined,
      media: [{ ...s.request.media[0], role: 'audio' }],
    });
    assert.equal(
      s.fake.state.requests.filter((r) => r.method === 'POST' && r.path === '/v1beta/interactions').length,
      1,
    );
    const events = await readLedger(s.ctx);
    assert.equal(events.filter((e) => e.type === 'release').length, 0);
    assert.equal(events.filter((e) => terminal.has(e.type)).length, 1);
    if (directive.endsWith('503')) {
      assert.equal(response.exitCode, 0, JSON.stringify(response.value));
      assert.equal(events.at(-1).type, 'settle');
      assert.equal(
        s.fake.state.requests.filter((r) => r.method === 'GET' && r.path.startsWith('/v1beta/interactions/'))
          .length,
        3,
      );
    } else {
      assert.equal(response.exitCode, 1);
      assert.equal(events.at(-1).type, 'uncertain');
      assert.equal(response.value.provenance.usage.inputTokens, null);
    }
  });
}
test('accepted interaction with permanently retryable polls retains its reservation at deadline', async (t) => {
  const s = await setup(t);
  const fake = await fakeGemini({ directive: 'FAKE_INTERACTION_POLL_503', pollFailures: Infinity });
  t.after(() => fake.close());
  const client = restClient(s.policy, {
    env: { ...s.env, ULTRAGEMINI_API_BASE_URL: fake.url },
    deadline: Date.now() + 1500,
  });
  await assert.rejects(
    transcribe(client, { data: 'YQ==', mimeType: 'audio/flac' }, undefined, 10),
    (e) => e.kind === 'timeout' && !e.certainNoBill && !e.retryable,
  );
  assert.equal(fake.state.interactions.size, 1);
});

test('ledger readers wait for an append snapshot and reject committed corruption', async (t) => {
  const s = await setup(t),
    file = path.join(s.ctx.dir, 'ledger.jsonl');
  const halfway = gate(),
    resume = gate();
  t.after(resume.release);
  const writing = lock(s.ctx.root, path.join(s.ctx.dir, 'ledger.lock'), async () => {
    const raw = {
      ...event('snapshot-ledger'),
      batch: 0,
      eventId: 'snapshot-ledger:0:1:reserve',
      ts: accountingDate(s.env),
    };
    const text = JSON.stringify(raw) + '\n',
      split = Math.floor(text.length / 2);
    await fs.writeFile(file, text.slice(0, split));
    halfway.release();
    await resume.promise;
    await fs.appendFile(file, text.slice(split));
  });
  await halfway.promise;
  // An unlocked reader deterministically sees the half line at the open/stat boundary.
  const reading = readLedger(s.ctx, { onWait: resume.release });
  reading.finally(resume.release).catch(() => {});
  const fitting = budget(s.ctx, s.request, 'reader-budget').fit(0.01);
  await fs.access(path.join(s.ctx.dir, 'ledger.lock'));
  await writing;
  assert.equal((await reading).length, 1);
  await fitting;
  await fs.appendFile(file, '{broken}\n');
  await assert.rejects(readLedger(s.ctx));
});
test('a transient Windows realpath sharing failure stays inside the ledger lock retry', async (t) => {
  const s = await setup(t),
    realpath = fs.realpath;
  let refused = 0;
  fs.realpath = async (file, ...args) => {
    if (file === path.join(s.ctx.dir, 'ledger.lock') && refused++ < 2) {
      throw Object.assign(new Error('Windows delete pending'), { code: 'EPERM' });
    }
    return realpath(file, ...args);
  };
  try {
    assert.deepEqual(await readLedger(s.ctx), []);
    await ledgerEvent(s.ctx, event('windows-sharing'));
    assert.equal((await readLedger(s.ctx)).length, 1);
    assert.ok(refused >= 2);
  } finally {
    fs.realpath = realpath;
  }
});

for (const succeeds of [false, true]) {
  test(`sent timeout usage remains unknown${succeeds ? ' after a successful retry' : ''}`, async (t) => {
    const s = await setup(t);
    const raw = {
      ...s.request,
      cache: 'off',
      meta: {
        echoResult: { answer: 'yes' },
        echoFailures: [succeeds ? { code: 'deadline_exceeded' } : { timeout: true }],
        echoBackoffMs: 0,
      },
    };
    const response = await s.run(raw);
    assert.equal(response.code, succeeds ? 0 : 1, response.stdout);
    const events = await readLedger(s.ctx);
    assert.equal(events.filter((e) => e.type === 'uncertain').length, 1);
    assert.equal(events.filter((e) => e.type === 'reserve').length, succeeds ? 2 : 1);
    for (const field of ['inputTokens', 'outputTokens', 'thinkingTokens', 'toolTokens']) {
      assert.equal(response.json.provenance.usage[field], null, field);
      assert.equal(events.find((e) => e.type === 'uncertain').usage[field], null, field);
    }
    assert.ok(response.json.provenance.costUsd.uncertain > 0);
  });
}

test('gc refreshes leases when a new run uploads after the collector snapshot', async (t) => {
  const s = await api(t, { directive: 'FAKE_HANG' }, { ULTRAGEMINI_TRANSPORT: 'files' });
  const snapped = gate(),
    resume = gate();
  t.after(resume.release);
  const client = restClient(s.policy, { env: s.env });
  const collecting = gc(s.ctx, '1111111111111111', {
    client,
    afterSnapshot: async () => {
      snapped.release();
      await resume.promise;
    },
  });
  await snapped.promise;
  const record = await claim(s.ctx, 'new-live-upload', s.request);
  const source = path.join(s.projectRoot, s.request.media[0].path);
  const remote = await uploadFile(
    client,
    s.ctx,
    record.status.runId,
    '1111111111111111',
    {
      id: 'clip',
      file: source,
      bytes: (await fs.stat(source)).size,
      mimeType: 'video/mp4',
    },
    new AbortController().signal,
  );
  const upload = (await records(s.ctx)).find((r) => r.remoteName === remote.name);
  // If the stale snapshot wins, gc issues a DELETE here (even a 404 closes the journal).
  resume.release();
  await collecting;
  assert.equal(s.fake.state.requests.filter((r) => r.method === 'DELETE').length, 0);
  assert.equal(s.fake.state.files.size, 1);
  assert.equal((await records(s.ctx)).find((r) => r.uploadId === upload.uploadId).state, 'created');
  const young = await intent(s.ctx, { runId: 'lease-not-written', keyId: '1111111111111111' });
  await gc(s.ctx, '1111111111111111', { client });
  assert.equal((await records(s.ctx)).find((r) => r.uploadId === young.uploadId).state, 'intent');
});

test('two reclaimers observing one dead token cannot admit two daily reservations', async (t) => {
  const s = await setup(t),
    file = path.join(s.ctx.dir, 'ledger.lock');
  await fs.writeFile(file, JSON.stringify({ pid: 2147483647, token: 'dead-owner' }));
  await fs.utimes(file, new Date(0), new Date(0));
  const seenA = gate(),
    seenB = gate(),
    allowA = gate(),
    allowB = gate(),
    admittedA = gate(),
    finishA = gate();
  t.after(() => {
    allowA.release();
    allowB.release();
    finishA.release();
  });
  const seen = [];
  const a = ledgerEvent(s.ctx, event('reclaimer-a'), {
    perDay: 1,
    lockOptions: {
      onStale: async (owner) => {
        seen.push(owner.token);
        seenA.release();
        await allowA.promise;
      },
    },
    beforeAppend: async () => {
      admittedA.release();
      await finishA.promise;
    },
  });
  await seenA.promise;
  let bAttempted = false;
  const b = ledgerEvent(s.ctx, event('reclaimer-b'), {
    perDay: 1,
    lockOptions: {
      onStale: async (owner) => {
        seen.push(owner.token);
        seenB.release();
        await allowB.promise;
        bAttempted = true;
      },
      onWait: () => {
        if (bAttempted) finishA.release();
      },
    },
  });
  // Attach handlers before either operation can reject.
  const results = Promise.allSettled([a, b]);
  b.finally(finishA.release).catch(() => {});
  await seenB.promise;
  assert.deepEqual(seen, ['dead-owner', 'dead-owner']);
  allowA.release();
  await admittedA.promise;
  allowB.release();
  const outcomes = await results;
  assert.equal(outcomes.filter((r) => r.status === 'fulfilled').length, 1, JSON.stringify(outcomes));
  assert.equal(outcomes.find((r) => r.status === 'rejected').reason.kind, 'budget');
  const raw = await readLedger(s.ctx);
  assert.equal(raw.length, 1);
  assert.equal(totals(raw).totalUsd, 0.75);
});

test('atomic publication tolerates three seconds of Windows sharing errors and removes scratch on failure', async (t) => {
  const s = await setup(t),
    file = path.join(s.ctx.root, 'sharing.json');
  let elapsed = 0,
    attempts = 0;
  const sharing = () => Object.assign(new Error('locked'), { code: 'EPERM' });
  await atomic(s.ctx.root, file, { ok: true }, true, {
    rename: async (...args) => {
      attempts++;
      if (elapsed < 3000) throw sharing();
      await fs.rename(...args);
    },
    wait: async (ms) => {
      elapsed += ms;
    },
  });
  assert.ok(elapsed >= 3000 && elapsed <= 3500);
  assert.ok(attempts > 8);
  assert.equal((await readJson(file)).ok, true);
  await assert.rejects(
    atomic(s.ctx.root, file, {}, true, {
      rename: async () => {
        throw sharing();
      },
      wait: async () => {},
    }),
    { code: 'EPERM' },
  );
  assert.ok(!(await fs.readdir(s.ctx.root)).some((name) => name.endsWith('.tmp')));
});
test('a killed stale-lock reclaimer can itself be recovered without bypassing the money lock', async (t) => {
  const s = await setup(t),
    file = path.join(s.ctx.dir, 'ledger.lock');
  for (const target of [file, file + '.reclaim']) {
    await fs.writeFile(target, JSON.stringify({ pid: 2147483647, token: 'dead-' + path.basename(target) }));
    await fs.utimes(target, new Date(0), new Date(0));
  }
  await ledgerEvent(s.ctx, event('guard-recovery'), { perDay: 1 });
  assert.equal((await readLedger(s.ctx)).length, 1);
  assert.ok(!(await fs.readdir(s.ctx.dir)).some((name) => name.includes('.reclaim')));
});

const forbidden = [
  '\\\\server\\share\\clip',
  '\\\\?\\C:\\clip',
  '\\\\.\\C:\\clip',
  '//server/share/clip',
  '\\/server/share/clip',
  '/\\server\\share\\clip',
  '//server/a/../share/clip',
];
for (const value of forbidden) {
  test(`network/device namespace is rejected before access: ${JSON.stringify(value)}`, async (t) => {
    const s = await setup(t);
    assert.throws(() => localPath(value), { kind: 'path' });
    assert.throws(() => parse(['frames', '--media', value, '--at', '0']), { kind: 'path' });
    assert.throws(() => parse(['status', 'some-run-id', '--project-root', value]), { kind: 'path' });
    for (const field of ['taskFile', 'schemaFile', 'rubricFile', 'projectRoot', 'media']) {
      const raw = {
        ...s.request,
        ...(field === 'media' ? { media: [{ ...s.request.media[0], path: value }] } : { [field]: value }),
      };
      assert.throws(() => requestStructure(raw), { kind: 'path' }, field);
      await assert.rejects(validateRequest(raw), { kind: 'path' }, field);
    }
    await assert.rejects(readRequest(value), { kind: 'path' });
    await assert.rejects(loadPolicy(value), { kind: 'path' });
    await assert.rejects(initPolicy(value), { kind: 'path' });
    await assert.rejects(frames(s.ctx, { media: value, at: '0', projectRoot: s.projectRoot }), {
      kind: 'path',
    });
  });
}
test('privacy refusal precedes resolution of missing media, task, schema and rubric files', async (t) => {
  const s = await setup(t);
  for (const field of ['media', 'taskFile', 'schemaFile', 'rubricFile']) {
    const raw = {
      ...s.request,
      privacy: 'client',
      ...(field === 'media'
        ? { media: [{ ...s.request.media[0], path: 'absent.mp4' }] }
        : { [field]: 'absent.txt' }),
    };
    await assert.rejects(run({ request: await s.save(raw), env: s.env }), { kind: 'privacy', exitCode: 3 });
  }
});

test('error redaction precedes the 500 character boundary', () => {
  const secret = 'sensitive-boundary-credential';
  addSecrets(secret);
  const value = clean(envelope({}, undefined, undefined, { error: new Error('x'.repeat(490) + secret) }));
  assert.equal(value.error.message, 'x'.repeat(490) + '[REDACTED]');
  assert.ok(!value.error.message.includes('sensitive'));
});
test('final URLs reject credentials in page tokens and interaction ids before sending', async (t) => {
  const s = await api(t);
  let called = 0;
  const client = restClient(s.policy, {
    env: s.env,
    fetchImpl: async () => {
      called++;
      throw Error('sent');
    },
  });
  await assert.rejects(
    client.request('/v1beta/files', {
      query: new URLSearchParams({ pageToken: s.env.ULTRAGEMINI_API_KEY }),
    }),
    { kind: 'provider_output' },
  );
  await assert.rejects(client.request('/v1beta/interactions/' + s.env.ULTRAGEMINI_API_KEY), {
    kind: 'provider_output',
  });
  assert.equal(called, 0);
  const paging = restClient(s.policy, {
    env: s.env,
    fetchImpl: async () => {
      called++;
      return new Response(JSON.stringify({ files: [], nextPageToken: s.env.ULTRAGEMINI_API_KEY }));
    },
  });
  await assert.rejects(pages(paging, '/v1beta/files', 'files', 100), { kind: 'provider_output' });
  assert.equal(called, 1);
});

test('source-window excursions clamp identically on fresh mapping and cache revalidation', () => {
  const bindings = [{ path: '/t', kind: 'point', media: { fixed: 'clip' } }];
  const timeMap = {
    clip: {
      windowStartSec: 10,
      windowEndSec: 20,
      proxyDurationSec: 10.02,
      proxyVideoFps: 25,
      slowdownFactor: 1,
    },
  };
  const fresh = mapTimes({ t: 10.02 }, bindings, timeMap);
  const cache = mapTimes({ t: 20.02 }, bindings, timeMap, { mapped: true });
  assert.equal(fresh.analysis.t, 20);
  assert.deepEqual(fresh, cache);
  assert.equal(fresh.warnings[0].code, 'time_clamped');
});
test('numeric binding indexes are rejected in the request before any billable attempt', async (t) => {
  const s = await setup(t);
  const raw = {
    ...s.request,
    schema: {
      type: 'object',
      properties: {
        events: {
          type: 'array',
          maxItems: 2,
          items: { type: 'object', properties: { t: { type: 'number' } } },
        },
      },
    },
    timeBindings: [{ path: '/events/0/t', kind: 'point', media: { fixed: 'clip' } }],
  };
  await assert.rejects(validateRequest(raw), { kind: 'invalid_request' });
});
test('cache revalidation clamps before enforcing source schema bounds, matching the fresh result', async (t) => {
  const s = await setup(t);
  const raw = {
    ...s.request,
    media: [{ ...s.request.media[0], startSec: 10, endSec: 20 }],
    schema: {
      type: 'object',
      properties: { t: { type: 'number', minimum: 10, maximum: 20 } },
      required: ['t'],
      additionalProperties: false,
    },
    timeBindings: [{ path: '/t', kind: 'point', media: { fixed: 'clip' } }],
    meta: { echoResult: { t: 10.02 }, echoTimeMap: { clip: { proxyDurationSec: 10.02 } } },
  };
  const fresh = await s.run(raw);
  assert.equal(fresh.code, 0, fresh.stdout);
  const file = path.join(s.ctx.dir, 'cache', (await fs.readdir(path.join(s.ctx.dir, 'cache')))[0]);
  const entry = await readJson(file);
  entry.analysis.t = 20.02;
  await s.ctx.write(file, entry);
  const cached = await s.run(raw);
  assert.equal(cached.code, 0, cached.stdout);
  assert.equal(cached.json.provenance.cache.hit, true);
  assert.deepEqual(cached.json.result, fresh.json.result);
  assert.equal(cached.json.result.t, 20);
  assert.ok(cached.json.warnings.some((w) => w.code === 'time_clamped'));
});

for (const state of ['done', 'failed']) {
  test(`large ${state} results page and never block bounded status maintenance`, async (t) => {
    const s = await setup(t),
      id = `large-result-${state}`;
    const record = await finished(s, id);
    record.status.state = state;
    await s.ctx.write(path.join(record.dir, 'status.json'), record.status);
    await s.ctx.write(path.join(record.dir, 'result.json'), {
      ultragemini: 1,
      runId: id,
      ok: state === 'done',
      state,
      result: { text: '\u021b'.repeat(5 * 1024 ** 2) },
    });
    assert.ok((await fs.stat(path.join(record.dir, 'result.json'))).size > 8 * 1024 ** 2);
    assert.equal((await active(s.ctx)).runs[0].status.state, state);
    assert.equal((await gc(s.ctx, null)).recovered.length, 0);
    const value = (await runRecord(s.ctx, id, 'result.json')).value;
    assert.equal(value.state, state);
    assert.equal(value.paged.file, path.join(record.dir, 'result.json'));
    const response = await s.cli(['result', id]);
    assert.equal(response.code, state === 'done' ? 0 : 1, response.stdout);
    assert.equal(response.json.paged.file, value.paged.file);
    if (state === 'failed') assert.equal(response.json.detailFile, value.paged.file);
  });
}
test('expired client content is removed while old-key cleanup journal remains', async (t) => {
  const s = await setup(t),
    id = 'expired-client-old-key';
  const record = await finished(s, id, true);
  record.status.privacy = 'client';
  await s.ctx.write(path.join(record.dir, 'status.json'), record.status);
  await s.ctx.write(path.join(record.dir, 'request.json'), { sensitive: 'client transcript' });
  const journal = await intent(s.ctx, { runId: id, keyId: '2222222222222222' });
  await transition(s.ctx, journal.uploadId, 'created', 'files/old-key');
  const report = await gc(s.ctx, '1111111111111111');
  assert.ok(report.removed.includes(id));
  assert.ok(report.pending.some((r) => r.uploadId === journal.uploadId && !r.keyMatches));
  await assert.rejects(fs.access(record.dir), { code: 'ENOENT' });
  assert.equal((await records(s.ctx))[0].state, 'created');
});
test('purge settles stale reservations and gc recovers reservations without directories', async (t) => {
  const s = await setup(t),
    id = 'purged-reservation';
  await dead(s, id);
  await ledgerEvent(s.ctx, event(id));
  await purge(s.ctx, { run: id });
  assert.equal((await readLedger(s.ctx)).at(-1).type, 'uncertain');
  await ledgerEvent(s.ctx, event('directory-missing'));
  await gc(s.ctx, null);
  const events = await readLedger(s.ctx);
  assert.equal(events.filter((e) => e.runId === id && terminal.has(e.type)).length, 1);
  assert.equal(events.filter((e) => e.runId === 'directory-missing' && e.type === 'uncertain').length, 1);
});
test('settlement after midnight belongs to the reservation UTC day', async (t) => {
  const s = await setup(t);
  s.env.ULTRAGEMINI_TEST_NOW = '2026-10-15T23:59:50Z';
  await ledgerEvent(s.ctx, event('midnight-settle'));
  s.env.ULTRAGEMINI_TEST_NOW = '2026-10-16T00:00:10Z';
  await ledgerEvent(s.ctx, event('midnight-settle', 'settle', 0.5));
  const events = await readLedger(s.ctx);
  assert.equal(events[1].ts, '2026-10-16T00:00:10.000Z');
  assert.equal(totals(events, { day: '2026-10-15' }).totalUsd, 0.5);
  assert.equal(totals(events, { day: '2026-10-16' }).totalUsd, 0);
  assert.equal(totals(events, { since: '2026-10-16' }).totalUsd, 0);
});
test('racing distinct outcomes yields exactly one terminal raw event per reservation', async (t) => {
  const s = await setup(t),
    id = 'racing-outcomes';
  await ledgerEvent(s.ctx, event(id));
  const outcomes = await Promise.all(
    ['settle', 'uncertain', 'release'].map((type) =>
      ledgerEvent(s.ctx, event(id, type, type === 'release' ? 0 : 0.2)),
    ),
  );
  const raw = await readLedger(s.ctx);
  assert.equal(raw.filter((e) => terminal.has(e.type)).length, 1);
  assert.ok(outcomes.every((e) => e.eventId === outcomes[0].eventId));
});
test('concurrent interactions have distinct ids, exact polling results and unknown-id 404s', async (t) => {
  const s = await api(t, {
    directive: 'FAKE_INTERACTION_PENDING',
    transcript: ({ body }) => ({ text: Buffer.from(body.input[0].data, 'base64').toString(), words: [] }),
  });
  const client = restClient(s.policy, { env: s.env });
  const results = await Promise.all(
    ['first', 'second'].map((text) =>
      transcribe(
        client,
        {
          data: Buffer.from(text).toString('base64'),
          mimeType: 'audio/flac',
        },
        undefined,
        1,
      ),
    ),
  );
  assert.deepEqual(
    results.map((r) => r.text),
    ['first', 'second'],
  );
  assert.equal(s.fake.state.interactions.size, 2);
  const ids = s.fake.state.requests.filter((r) => r.method === 'GET').map((r) => r.path);
  assert.equal(new Set(ids).size, 2);
  await assert.rejects(client.request('/v1beta/interactions/unknown-id'), (e) => e.provider.status === 404);
});
test('test clock gates both sides of promotional changes and is ignored outside test mode', async (t) => {
  const s = await setup(t);
  for (const [model, before, after, amount] of [
    ['gemini-4-argon', '2026-11-30T23:59:59Z', '2026-12-01T00:00:00Z', 2],
    ['gemini-3.8-flash', '2026-12-31T23:59:59Z', '2027-01-01T00:00:00Z', 0.75],
  ]) {
    s.env.ULTRAGEMINI_TEST_NOW = before;
    assert.equal(price(model, accountingDate(s.env)).input, amount);
    const first = await s.run({ ...s.request, model }, ['--plan-only']);
    assert.equal(first.code, 0, first.stdout);
    const limit = first.json.estimatedCostUsd.high * 1.5;
    const accepted = await s.run({ ...s.request, model, cache: 'off', maxCostUsd: limit });
    assert.equal(accepted.code, 0, accepted.stdout);
    const admitted = (await readLedger(s.ctx)).find((e) => e.runId === accepted.json.runId);
    assert.equal(admitted.ts, accountingDate(s.env));
    s.env.ULTRAGEMINI_TEST_NOW = after;
    assert.equal(price(model, accountingDate(s.env)).input, amount * 2);
    const later = await s.run({ ...s.request, model }, ['--plan-only']);
    assert.equal(later.json.estimatedCostUsd.high, first.json.estimatedCostUsd.high * 2);
    const response = await s.run({ ...s.request, model, cache: 'off', maxCostUsd: limit });
    assert.equal(response.code, 3, response.stdout);
  }
  assert.equal(
    accountingDate({ ULTRAGEMINI_TEST_MODE: '1', ULTRAGEMINI_TEST_NOW: '2026-10-15' }),
    '2026-10-15T00:00:00.000Z',
  );
  assert.notEqual(accountingDate({ ULTRAGEMINI_TEST_NOW: '2000-01-01' }).slice(0, 4), '2000');
});
test('critique guidance distinguishes measured cut precision from phrase timing', async () => {
  const file = path.resolve(path.dirname(CLI), '../skills/gemini-critique/SKILL.md');
  const text = await fs.readFile(file, 'utf8');
  assert.match(text, /cut times were within 0\.15 s on one Reel/);
  assert.match(text, /Phrase and event times can be off by about 1 s/);
  assert.doesNotMatch(text, /about 1 s, even when sampled at fps 4/);
});
