import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setup, cli, start, eventually, walk, CLI } from './helpers.mjs';
import { fakeGemini, SENTINEL } from './fixtures/fake-gemini.mjs';
import { restClient, retryDelay } from '../plugins/ultragemini/scripts/lib/rest.mjs';
import { transcribe } from '../plugins/ultragemini/scripts/lib/interactions.mjs';
import { readLedger } from '../plugins/ultragemini/scripts/lib/ledger.mjs';
import { records, intent } from '../plugins/ultragemini/scripts/lib/journal.mjs';
import { readJson } from '../plugins/ultragemini/scripts/lib/files.mjs';
import { cachedOrEncode } from '../plugins/ultragemini/scripts/lib/cache-pipeline.mjs';
import { uploadFile, activeFile, deleteFile } from '../plugins/ultragemini/scripts/lib/upload.mjs';
import { keyId } from '../plugins/ultragemini/scripts/lib/policy.mjs';
import { claim } from '../plugins/ultragemini/scripts/lib/store.mjs';

async function fixture(t, options = {}, extra = {}) {
  const s = await setup(t);
  const fake = await fakeGemini(options);
  t.after(() => fake.close());
  const env = {
    ...s.env,
    ULTRAGEMINI_BACKEND: 'api',
    ULTRAGEMINI_PREP: 'passthrough',
    ULTRAGEMINI_API_BASE_URL: fake.url,
    ULTRAGEMINI_TEST_POLL_MS: '10',
    ...extra,
  };
  const request = { ...s.request, meta: {}, cache: 'off' };
  const run = async (r = request, args = []) =>
    cli(['run', '--request', await s.save(r), ...args], { env, cwd: s.projectRoot });
  return { ...s, env, request, fake, run, command: (args) => cli(args, { env, cwd: s.projectRoot }) };
}
function outcomes(events) {
  for (const reserve of events.filter((e) => e.type === 'reserve')) {
    assert.equal(
      events.filter(
        (e) =>
          e.runId === reserve.runId &&
          e.attempt === reserve.attempt &&
          ['settle', 'release', 'uncertain'].includes(e.type),
      ).length,
      1,
    );
  }
}
function gate() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

for (const transport of ['auto', 'files']) {
  test(`real API ${transport}: accounting, cleanup, cache skips injected encoder, redaction`, async (t) => {
    const s = await fixture(t, {}, { ULTRAGEMINI_TRANSPORT: transport });
    const r = await s.run({ ...s.request, cache: 'use' });
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(r.json.result, { answer: 'yes' });
    assert.equal(r.json.provenance.usage.outputTokens, 15);
    assert.ok(r.json.provenance.costUsd.estimated > 0);
    assert.equal(r.json.provenance.media[0].transport, transport === 'files' ? 'file' : 'inline');
    if (transport === 'files') {
      assert.equal(r.json.provenance.media[0].remoteDeleted, true);
    } else {
      assert.equal(Object.hasOwn(r.json.provenance.media[0], 'remoteDeleted'), false);
    }
    const phases = await readJson(path.join(s.ctx.dir, 'runs', r.json.runId, 'phase-history.json'));
    assert.deepEqual(phases, [
      'validate',
      'prepare',
      ...(transport === 'files' ? ['upload', 'process'] : []),
      'count',
      'generate',
      'postprocess',
      'cleanup',
    ]);
    assert.equal(s.fake.state.files.size, 0);
    const events = await readLedger(s.ctx);
    assert.deepEqual(
      events.map((e) => e.type),
      ['reserve', 'settle'],
    );
    outcomes(events);
    const before = s.fake.state.requests.length;
    const hit = await s.run({ ...s.request, cache: 'use', label: 'fresh', meta: { user: 'fresh' } });
    assert.equal(hit.code, 0, hit.stdout);
    assert.equal(hit.json.provenance.cache.hit, true);
    assert.equal(hit.json.provenance.media[0].transport, null);
    assert.equal(Object.hasOwn(hit.json.provenance.media[0], 'remoteDeleted'), false);
    assert.equal(s.fake.state.requests.length, before);
    const key = (await fs.readdir(path.join(s.ctx.dir, 'cache')))[0].slice(0, -5);
    let encodes = 0;
    await cachedOrEncode(
      s.ctx,
      { cache: 'use', privacy: 'non-client' },
      key,
      () => {},
      () => {
        encodes++;
        throw new Error('must not encode a hit');
      },
    );
    assert.equal(encodes, 0);
    for (const file of await walk(s.storage)) {
      const content = await fs.readFile(file, 'utf8');
      assert.ok(!content.includes(SENTINEL), file);
      assert.doesNotMatch(content, /upload_id|x-goog-upload/i, file);
    }
    assert.ok(!r.stdout.includes(SENTINEL) && !r.stderr.includes(SENTINEL));
    assert.ok(s.fake.state.requests.every((q) => q.keyInHeader && !q.keyInUrl));
    assert.equal(s.fake.state.requests.find((q) => q.path.endsWith(':generateContent')).store, false);
  });
}

const directives = {
  FAKE_429: [0, null, 2],
  FAKE_429_DAILY: [1, 'quota', 1],
  FAKE_402: [1, 'billing', 1],
  FAKE_503: [0, null, 2],
  FAKE_SAFETY: [1, 'blocked', 1],
  FAKE_BLOCK_PROMPT: [1, 'blocked', 1],
  FAKE_MAX_TOKENS: [1, 'truncated', 1],
  FAKE_UNKNOWN_FINISH: [1, 'unknown_finish', 1],
  FAKE_EMPTY: [0, null, 2],
  FAKE_THOUGHT_PARTS: [0, null, 1],
  FAKE_BADJSON: [1, 'parse', 1],
  FAKE_MISSING_USAGE: [0, null, 1],
};
for (const [directive, [code, kind, attempts]] of Object.entries(directives)) {
  test(`CLI directive ${directive} resolves each reservation once`, async (t) => {
    const s = await fixture(t);
    const result = await s.run({ ...s.request, task: directive });
    assert.equal(result.code, code, result.stdout);
    if (kind) assert.equal(result.json.error.kind, kind);
    assert.equal(result.json.provenance.attempts, attempts);
    const events = await readLedger(s.ctx);
    outcomes(events);
    if (directive === 'FAKE_MISSING_USAGE') assert.equal(events.at(-1).type, 'uncertain');
    if (['FAKE_429', 'FAKE_503'].includes(directive)) assert.equal(events[1].type, 'release');
    if (['FAKE_SAFETY', 'FAKE_BLOCK_PROMPT', 'FAKE_MAX_TOKENS'].includes(directive)) {
      assert.equal(events[1].type, 'settle');
    }
  });
}

test('out-of-window semantic results fail after settling usage', async (t) => {
  const s = await fixture(t);
  const r = await s.run({
    ...s.request,
    task: 'FAKE_TIMES_OUT_OF_WINDOW',
    schema: {
      type: 'object',
      properties: { at: { type: 'number' } },
      required: ['at'],
      additionalProperties: false,
    },
    timeBindings: [{ path: '/at', media: { fixed: 'clip' }, kind: 'point' }],
  });
  assert.equal(r.json.error.kind, 'semantic_invalid', r.stdout);
  assert.equal((await readLedger(s.ctx)).at(-1).type, 'settle');
});

test('budget refuses before all network; count failures fallback or fail; counted capacity', async (t) => {
  const s = await fixture(t, {}, { ULTRAGEMINI_TRANSPORT: 'files' });
  const result = await s.run({ ...s.request, maxCostUsd: 0.001 });
  assert.equal(result.json.error.kind, 'budget', result.stdout);
  assert.equal(s.fake.state.requests.length, 0);
  for (const status of [401, 402, 404, 429, 503]) {
    const f = await fixture(t, { countStatus: status });
    const r = await f.run();
    if ([429, 503].includes(status)) {
      assert.equal(r.code, 0, r.stdout);
      assert.ok(r.json.warnings.some((w) => w.code === 'count_estimated'));
    } else assert.equal(r.code, 1, r.stdout);
  }
  const large = await fixture(t, { totalTokens: 1048576 });
  assert.equal((await large.run()).json.error.kind, 'too_large');
});

test('privacy gate precedes count/upload; transport cannot force inline', async (t) => {
  const s = await fixture(t);
  const denied = await s.run({ ...s.request, privacy: 'client' });
  assert.equal(denied.code, 3);
  assert.equal(s.fake.state.requests.length, 0);
  const bad = await fixture(t, {}, { ULTRAGEMINI_TRANSPORT: 'inline' });
  assert.equal((await bad.run()).json.error.kind, 'invalid_request');
  assert.equal(bad.fake.state.requests.length, 0);
});

test('automatic Files transport uses checked 8 MiB chunks; failed processing and foreign sessions refuse', async (t) => {
  const s = await fixture(t);
  await fs.writeFile(path.join(s.projectRoot, s.request.media[0].path), Buffer.alloc(14_000_001, 97));
  assert.equal((await s.run()).code, 0);
  const chunks = s.fake.state.requests.filter((r) => r.path === '/session');
  assert.deepEqual(
    chunks.map((r) => r.bytes),
    [8 * 1024 * 1024, 14_000_001 - 8 * 1024 * 1024],
  );
  for (const directive of ['FAKE_FILE_FAILED', 'FAKE_FOREIGN_SESSION']) {
    const f = await fixture(t, { directive }, { ULTRAGEMINI_TRANSPORT: 'files' });
    const result = await f.run();
    assert.equal(result.code, 1, result.stdout);
    assert.equal(
      result.json.error.kind,
      directive === 'FAKE_FILE_FAILED' ? 'file_processing' : 'provider_output',
    );
    assert.equal(f.fake.state.files.size, 0);
  }
});

test('HTTP timeout keeps reservation uncertain and cleanup uses an independent deadline', async (t) => {
  const s = await fixture(t, {}, { ULTRAGEMINI_TRANSPORT: 'files', ULTRAGEMINI_TEST_HTTP_MS: '2000' });
  const result = await s.run({ ...s.request, task: 'FAKE_HANG' });
  assert.equal(result.json.error.kind, 'timeout', result.stdout);
  assert.equal(result.json.state, 'timeout');
  assert.equal(s.fake.state.files.size, 0);
  assert.equal((await readLedger(s.ctx)).at(-1).type, 'uncertain');
});

test('generation and countTokens can outlast control timeouts within the run deadline', async (t) => {
  const count = gate(),
    generate = gate(),
    control = gate();
  t.after(() => {
    count.release();
    generate.release();
    control.release();
  });
  const s = await fixture(
    t,
    {
      beforeRequest: async ({ url }) => {
        if (url.pathname.endsWith(':countTokens')) await count.promise;
        if (url.pathname.endsWith(':generateContent')) await generate.promise;
        if (url.pathname === '/v1beta/models') await control.promise;
      },
    },
    { ULTRAGEMINI_TEST_CONTROL_HTTP_MS: '750' },
  );
  const running = s.run();
  await eventually(() => s.fake.state.requests.some((r) => r.path.endsWith(':countTokens')));
  const client = restClient(s.policy, { env: s.env, deadline: Date.now() + 15000 });
  await assert.rejects(() => client.request('/v1beta/models'), { kind: 'timeout' });
  count.release();
  await eventually(() => s.fake.state.requests.some((r) => r.path.endsWith(':generateContent')));
  await assert.rejects(() => client.request('/v1beta/models'), { kind: 'timeout' });
  generate.release();
  const result = await running;
  assert.equal(result.code, 0, result.stdout);
  assert.equal(
    result.json.warnings.some((warning) => warning.code === 'count_estimated'),
    false,
  );
  assert.equal((await readLedger(s.ctx)).at(-1).type, 'settle');
});

test('Interactions POST and poll GET outlast control timeouts but respect the run deadline', async (t) => {
  let post = gate();
  const poll = gate(),
    control = gate();
  t.after(() => {
    post.release();
    poll.release();
    control.release();
  });
  const s = await fixture(
    t,
    {
      directive: 'FAKE_INTERACTION_PENDING',
      beforeRequest: async ({ url, req }) => {
        if (url.pathname === '/v1beta/interactions' && req.method === 'POST') await post.promise;
        if (url.pathname.startsWith('/v1beta/interactions/')) await poll.promise;
        if (url.pathname === '/v1beta/models') await control.promise;
      },
    },
    { ULTRAGEMINI_TEST_CONTROL_HTTP_MS: '750' },
  );
  const client = restClient(s.policy, { env: s.env, deadline: Date.now() + 15000 });
  const running = transcribe(client, { data: 'YQ==', mimeType: 'audio/flac' }, undefined, 10);
  await eventually(() => s.fake.state.requests.some((r) => r.path === '/v1beta/interactions'));
  await assert.rejects(() => client.request('/v1beta/models'), { kind: 'timeout' });
  post.release();
  await eventually(() => s.fake.state.requests.some((r) => r.path.startsWith('/v1beta/interactions/')));
  await assert.rejects(() => client.request('/v1beta/models'), { kind: 'timeout' });
  poll.release();
  const result = await running;
  assert.equal(result.text, 'Hello world');
  post = gate();
  const limited = restClient(s.policy, { env: s.env, deadline: Date.now() + 1000 });
  const expired = assert.rejects(() => transcribe(limited, { data: 'YQ==', mimeType: 'audio/flac' }), {
    kind: 'timeout',
  });
  await eventually(() => s.fake.state.requests.filter((r) => r.path === '/v1beta/interactions').length === 2);
  await expired;
});

test('upload start accepts an absent status and refuses present non-active status', async (t) => {
  for (const uploadStartStatus of [null, 'active', 'final']) {
    const s = await fixture(t, { uploadStartStatus }, { ULTRAGEMINI_TRANSPORT: 'files' });
    const result = await s.run();
    if (uploadStartStatus === 'final') {
      assert.equal(result.json.error.kind, 'upload_ambiguous', result.stdout);
      assert.equal(
        s.fake.state.requests.some((request) => request.path === '/session'),
        false,
      );
    } else {
      assert.equal(result.code, 0, result.stdout);
      assert.equal(s.fake.state.uploadStarts, 1);
      assert.equal(result.json.provenance.media[0].remoteDeleted, true);
    }
    assert.equal(s.fake.state.files.size, 0);
  }
});

test('redirects are refused and never followed; test origins cannot escape loopback', async (t) => {
  const s = await fixture(t);
  const client = restClient(s.policy, { env: s.env });
  await assert.rejects(
    () =>
      client.request('/v1beta/models/gemini-3.8-flash:generateContent', {
        method: 'POST',
        body: {
          store: false,
          contents: [{ role: 'user', parts: [{ text: 'FAKE_REDIRECT' }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            responseJsonSchema: {},
            maxOutputTokens: 100,
          },
        },
      }),
    { kind: 'provider_output', message: 'provider redirect refused', retryable: false, certainNoBill: true },
  );
  assert.equal(s.fake.state.redirects, 0);
  const redirected = await s.run({ ...s.request, task: 'FAKE_REDIRECT' });
  assert.equal(redirected.json.error.kind, 'provider_output', redirected.stdout);
  assert.equal(redirected.json.error.message, 'provider redirect refused');
  assert.equal(redirected.json.error.retryable, false);
  assert.equal(redirected.json.provenance.attempts, 1);
  const events = await readLedger(s.ctx);
  assert.deepEqual(
    events.map((event) => event.type),
    ['reserve', 'release'],
  );
  outcomes(events);
  assert.equal(redirected.json.provenance.costUsd.uncertain, 0);
  assert.equal(s.fake.state.redirects, 0);
  const uploadRedirect = await fixture(t, { uploadStartRedirect: true }, { ULTRAGEMINI_TRANSPORT: 'files' });
  const refusedUpload = await uploadRedirect.run();
  assert.equal(refusedUpload.json.error.message, 'provider redirect refused');
  assert.equal(
    uploadRedirect.fake.state.requests.filter((request) => request.path === '/upload/v1beta/files').length,
    1,
  );
  assert.equal(uploadRedirect.fake.state.redirects, 0);
  for (const origin of ['', 'https://generativelanguage.googleapis.com', 'http://example.com']) {
    assert.throws(() => restClient(s.policy, { env: { ...s.env, ULTRAGEMINI_API_BASE_URL: origin } }), {
      kind: 'policy',
    });
  }
});

test('gc skips live leases and closes unmatched expired intents by expiry', async (t) => {
  const s = await fixture(t);
  const client = restClient(s.policy, { env: s.env });
  const kid = await keyId(s.ctx.root, SENTINEL);
  const record = await claim(s.ctx, 'live-upload-run', { kind: 'watch', privacy: 'non-client' });
  const file = path.join(s.projectRoot, s.request.media[0].path);
  const uploaded = await uploadFile(
    client,
    s.ctx,
    'live-upload-run',
    kid,
    { id: 'clip', file, bytes: (await fs.stat(file)).size, mimeType: 'video/mp4' },
    new AbortController().signal,
  );
  assert.equal((await s.command(['gc'])).code, 0);
  assert.equal(s.fake.state.files.size, 1);
  await s.ctx.write(path.join(record.dir, 'result.json'), { ok: true, state: 'done' });
  await s.ctx.write(path.join(record.dir, 'status.json'), { ...record.status, state: 'done' });
  const expired = await intent(s.ctx, { runId: 'expired-intent1', keyId: kid });
  expired.createdAt = '2000-01-01T00:00:00Z';
  expired.updatedAt = '2000-01-01T00:00:00Z';
  await s.ctx.write(path.join(s.ctx.dir, 'journal', expired.uploadId + '.json'), expired);
  assert.equal((await s.command(['gc'])).code, 0);
  assert.equal(s.fake.state.files.size, 0);
  const closed = (await records(s.ctx)).find((r) => r.uploadId === expired.uploadId);
  assert.equal(closed.state, 'deleted');
  assert.equal(closed.deletedByExpiry, true);
});

test('upload status, offset and size ambiguity retain orphan intents; delete failures are retriable', async (t) => {
  for (const uploadFault of ['status', 'offset', 'size']) {
    const s = await fixture(t, { uploadFault }, { ULTRAGEMINI_TRANSPORT: 'files' });
    const result = await s.run();
    assert.equal(result.code, 0, result.stdout);
    assert.equal(s.fake.state.uploadStarts, 2);
    assert.ok((await records(s.ctx)).some((r) => r.state === 'abandoned_reconcile'));
    assert.equal((await s.command(['gc'])).code, 0);
    assert.equal(s.fake.state.files.size, 0);
  }
  const options = { directive: 'FAKE_DELETE_FAILED' };
  const s = await fixture(t, options, { ULTRAGEMINI_TRANSPORT: 'files' });
  const result = await s.run();
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.json.provenance.media[0].remoteDeleted, false);
  assert.ok((await records(s.ctx)).some((r) => r.state === 'delete_failed'));
  options.directive = '';
  assert.equal((await s.command(['gc'])).code, 0);
  assert.equal(s.fake.state.files.size, 0);
  await deleteFile(restClient(s.policy, { env: s.env }), 'files/already-gone');
});

test('ambiguous finalize starts afresh; gc matches orphan display names with paging and ownership', async (t) => {
  const s = await fixture(
    t,
    { directive: 'FAKE_AMBIGUOUS_FINALIZE', pageSize: 1 },
    { ULTRAGEMINI_TRANSPORT: 'files' },
  );
  const result = await s.run();
  assert.equal(result.code, 0, result.stdout);
  assert.equal(s.fake.state.uploadStarts, 2);
  assert.ok((await records(s.ctx)).some((r) => r.state === 'abandoned_reconcile'));
  assert.equal(s.fake.state.files.size, 1);
  const foreign = await intent(s.ctx, { runId: 'foreign-run1', keyId: '0123456789abcdef' });
  await s.ctx.write(path.join(s.ctx.dir, 'journal', foreign.uploadId + '.json'), {
    ...foreign,
    updatedAt: '2000-01-01T00:00:00Z',
  });
  const gc = await s.command(['gc']);
  assert.equal(gc.code, 0, gc.stdout);
  assert.equal(s.fake.state.files.size, 0);
  assert.equal((await records(s.ctx)).find((r) => r.uploadId === foreign.uploadId).state, 'intent');
  assert.ok(gc.json.pending.some((r) => r.keyMatches === false));
});

test('HTTP caps, establishment failures, Retry-After and RetryInfo precedence', async (t) => {
  const s = await fixture(t);
  const over = restClient(s.policy, {
    env: s.env,
    fetchImpl: async () => new Response('x'.repeat(4 * 1024 * 1024 + 1)),
  });
  await assert.rejects(() => over.request('/v1beta/files'), { kind: 'provider_output' });
  for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'CERT_HAS_EXPIRED', 'ECONNRESET']) {
    const client = restClient(s.policy, {
      env: s.env,
      fetchImpl: async () => {
        throw Object.assign(new Error('network'), { cause: { code } });
      },
    });
    await assert.rejects(
      () => client.request('/v1beta/files'),
      (e) => e.certainNoBill === (code !== 'ECONNRESET'),
    );
  }
  assert.equal(retryDelay(new Headers({ 'retry-after': '2' }), {}), 2000);
  assert.equal(
    retryDelay(
      new Headers({ 'retry-after': 'Thu, 15 Oct 2026 12:00:02 GMT' }),
      {},
      Date.parse('2026-10-15T12:00:00Z'),
    ),
    2000,
  );
  assert.equal(
    retryDelay(new Headers(), {
      error: { details: [{ '@type': 'google.rpc.RetryInfo', retryDelay: '0.05s' }] },
    }),
    50,
  );
  assert.equal((await s.run({ ...s.request, task: 'FAKE_429 FAKE_RETRYINFO' })).code, 0);
});

for (const stage of ['upload', 'poll', 'generate', 'backoff']) {
  test(`cancel during ${stage} aborts foreground and deletes files under fresh cleanup`, async (t) => {
    const directive = stage === 'upload' ? 'FAKE_UPLOAD_HANG' : stage === 'poll' ? 'FAKE_PROCESSING' : '';
    const s = await fixture(t, { directive }, { ULTRAGEMINI_TRANSPORT: 'files' });
    const runId = `cancel-${stage}-run`;
    const file = await s.save({
      ...s.request,
      task: stage === 'backoff' ? 'FAKE_503 FAKE_LONG_BACKOFF' : 'FAKE_HANG',
    });
    const running = start(['run', '--request', file, '--run-id', runId], { env: s.env, cwd: s.projectRoot });
    await eventually(async () => {
      if (stage === 'upload') return s.fake.state.files.size > 0;
      if (stage === 'generate') return s.fake.state.requests.some((r) => r.path.endsWith(':generateContent'));
      if (stage === 'poll') return s.fake.state.requests.some((r) => r.path.startsWith('/v1beta/files/'));
      const status = await readJson(path.join(s.ctx.dir, 'runs', runId, 'status.json'));
      return status.phase === 'backoff';
    });
    assert.equal((await s.command(['cancel', runId])).code, 0);
    const result = await running.done;
    assert.equal(result.code, 5, result.stdout);
    assert.equal(result.json.state, 'cancelled');
    assert.equal(result.json.provenance.cleanup.freshController, true);
    assert.equal(s.fake.state.files.size, 0);
    const events = await readLedger(s.ctx);
    outcomes(events);
    if (stage === 'generate') assert.equal(events.at(-1).type, 'uncertain');
  });
}

test('hard killed owner is abandoned; gc resolves reservations and remote files', async (t) => {
  const s = await fixture(t, {}, { ULTRAGEMINI_TRANSPORT: 'files' });
  const runId = 'hard-killed-run';
  const file = await s.save({ ...s.request, task: 'FAKE_HANG' });
  const childEnv = { ...s.env };
  delete childEnv.GEMINI_API_KEY;
  delete childEnv.GOOGLE_API_KEY;
  const child = spawn(process.execPath, [CLI, 'run', '--request', file, '--run-id', runId], {
    env: childEnv,
    cwd: s.projectRoot,
    windowsHide: true,
    stdio: 'ignore',
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
  });
  await eventually(() => s.fake.state.requests.some((r) => r.path.endsWith(':generateContent')));
  const closed = once(child, 'close');
  child.kill('SIGKILL');
  await closed;
  assert.equal(await readJson(path.join(s.ctx.dir, 'runs', runId, 'result.json'), true), null);
  const before = await readLedger(s.ctx);
  assert.deepEqual(
    before.filter((e) => e.runId === runId).map((e) => e.type),
    ['reserve'],
  );
  assert.equal(s.fake.state.files.size, 1);
  const statusFile = path.join(s.ctx.dir, 'runs', runId, 'status.json');
  const status = await readJson(statusFile);
  status.lease.heartbeatAt = '2000-01-01T00:00:00Z';
  await s.ctx.write(statusFile, status);
  const gc = await s.command(['gc']);
  assert.equal(gc.code, 0, gc.stdout);
  assert.ok(gc.json.recovered.includes(runId));
  assert.equal(s.fake.state.files.size, 0);
  const events = await readLedger(s.ctx);
  outcomes(events);
  assert.equal(events.at(-1).type, 'uncertain');
  const recovered = await readJson(path.join(s.ctx.dir, 'runs', runId, 'result.json'));
  for (const field of ['inputTokens', 'outputTokens', 'thinkingTokens', 'toolTokens']) {
    assert.equal(recovered.provenance.usage[field], null, field);
    assert.ok(recovered.provenance.usage.unknown.includes(field));
  }
});

test('client attempts keep no provider body; catalog is policy/key gated and paged', async (t) => {
  const s = await fixture(t);
  s.policy.clientFootage = {
    allowed: true,
    basis: 'test consent',
    approvedBy: 'test',
    approvedAt: '2026-10-15T00:00:00Z',
  };
  await fs.writeFile(path.join(s.projectRoot, '.ultragemini/policy.json'), JSON.stringify(s.policy));
  const result = await s.run({ ...s.request, privacy: 'client', task: 'FAKE_BADJSON' });
  assert.equal(result.code, 1);
  assert.ok(!(await walk(s.storage)).some((f) => /attempt-\d/.test(f)));
  const cat = await s.command(['doctor', '--catalog']);
  assert.equal(cat.code, 0, cat.stdout);
  assert.equal(cat.json.models.length, 5);
  assert.ok(s.fake.state.requests.filter((r) => r.path === '/v1beta/models').length > 1);
  const missing = await fixture(t, { missingModel: 'gemini-4-argon' });
  assert.equal((await missing.command(['doctor', '--catalog'])).json.error.kind, 'model');
  assert.equal((await s.command(['doctor', '--catalog', '--project-root', s.dir])).code, 3);
  assert.throws(
    () => restClient(s.policy, { env: { ...s.env, ULTRAGEMINI_API_KEY: '' } }),
    (e) => e.exitCode === 4,
  );
  s.policy.provider.keyEnv = 'PROJECT_MISSING_TEST_KEY';
  delete s.env.PROJECT_MISSING_TEST_KEY;
  await fs.writeFile(path.join(s.projectRoot, '.ultragemini/policy.json'), JSON.stringify(s.policy));
  assert.equal((await s.command(['doctor', '--catalog'])).code, 4);
});

test('Interactions inline and Files, polling, word offsets, store false and failures', async (t) => {
  for (const uri of [undefined, 'file']) {
    const s = await fixture(t, { directive: 'FAKE_INTERACTION_PENDING' });
    const client = restClient(s.policy, { env: s.env });
    let uploaded;
    if (uri) {
      const file = path.join(s.projectRoot, s.request.media[0].path);
      uploaded = await uploadFile(
        client,
        s.ctx,
        'interaction-run1',
        await keyId(s.ctx.root, SENTINEL),
        { id: 'clip', file, bytes: (await fs.stat(file)).size, mimeType: 'audio/flac' },
        new AbortController().signal,
      );
      await activeFile(client, uploaded, undefined, 0);
    }
    const result = await transcribe(
      client,
      { language: 'en', mimeType: 'audio/flac', ...(uri ? { uri: uploaded.uri } : { data: 'YXVkaW8=' }) },
      undefined,
      10,
    );
    assert.equal(result.text, 'Hello world');
    assert.equal(result.words[0].startSec, 0.1);
    assert.equal(result.words[1].endSec, 0.85);
    assert.equal(result.usage.inputTokens, 100);
    assert.equal(s.fake.state.requests.find((r) => r.path === '/v1beta/interactions').store, false);
    if (uploaded) await deleteFile(client, uploaded.name);
  }
  const s = await fixture(t, { directive: 'FAKE_INTERACTION_FAILED' });
  await assert.rejects(
    () => transcribe(restClient(s.policy, { env: s.env }), { data: 'YQ==', mimeType: 'audio/flac' }),
    { kind: 'provider_output' },
  );
  const hanging = await fixture(t, { directive: 'FAKE_INTERACTION_HANG' });
  await assert.rejects(
    () =>
      transcribe(
        restClient(hanging.policy, { env: hanging.env, deadline: Date.now() + 30 }),
        { data: 'YQ==', mimeType: 'audio/flac' },
        undefined,
        10,
      ),
    { kind: 'timeout' },
  );
});

test('four attempts maximum; empty gets one retry; a new reservation must fit after billed emptiness', async (t) => {
  for (const [task, attempts, kind] of [
    ['FAKE_503 FAKE_ALWAYS', 4, 'server'],
    ['FAKE_EMPTY FAKE_ALWAYS', 2, 'empty_output'],
  ]) {
    const s = await fixture(t);
    const result = await s.run({ ...s.request, task });
    assert.equal(result.json.error.kind, kind, result.stdout);
    assert.equal(result.json.provenance.attempts, attempts);
    outcomes(await readLedger(s.ctx));
  }
  const s = await fixture(t, {
    usage: {
      promptTokenCount: 100,
      candidatesTokenCount: 8192,
      thoughtsTokenCount: 0,
      toolUsePromptTokenCount: 0,
    },
  });
  const result = await s.run({ ...s.request, task: 'FAKE_EMPTY', maxCostUsd: 0.04 });
  assert.equal(result.json.error.kind, 'budget', result.stdout);
  assert.equal(result.json.provenance.attempts, 1);
  outcomes(await readLedger(s.ctx));
});

test('failed provider diagnostics are capped and redacted, including secrets in model strings', async (t) => {
  const url = 'http://127.0.0.1/session?upload_id=never-persist';
  const s = await fixture(t, { result: { answer: SENTINEL + url, extra: 'x'.repeat(1100000) } });
  const result = await s.run();
  assert.equal(result.code, 1);
  assert.equal(result.json.error.kind, 'schema_mismatch');
  const responseFiles = (await walk(s.storage)).filter((file) => /attempt-\d.*response\.json$/.test(file));
  assert.equal(responseFiles.length, 1);
  assert.ok((await fs.stat(responseFiles[0])).size <= 1024 * 1024);
  for (const file of await walk(s.storage)) {
    const content = await fs.readFile(file, 'utf8');
    assert.ok(!content.includes(SENTINEL), file);
    assert.doesNotMatch(content, /upload_id|x-goog-upload/i, file);
  }
  assert.ok(!result.stdout.includes(SENTINEL) && !result.stderr.includes(SENTINEL));
});

test('strict fake rejects unknown fields, casing, retention, URL credentials and upload omissions', async (t) => {
  const s = await fixture(t);
  const post = (route, body, headers = {}) =>
    fetch(s.fake.url + route, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': SENTINEL, ...headers },
      body: JSON.stringify(body),
    });
  for (const body of [
    { store: true },
    { store: false, generation_config: {} },
    { store: false, contents: [], generationConfig: {}, unknown: true },
  ]) {
    assert.equal((await post('/v1beta/models/gemini-3.8-flash:generateContent', body)).status, 400);
  }
  assert.equal((await post('/v1beta/interactions', { store: false, generationConfig: {} })).status, 400);
  assert.equal((await post('/upload/v1beta/files', { file: { display_name: 'test' } })).status, 400);
  assert.equal((await post('/v1beta/files?key=bad', {})).status, 400);
  assert.equal((await post('/v1beta/files', {}, { 'x-goog-api-key': 'bad' })).status, 401);
  const quota = await fixture(t, { countStatus: 429, countDaily: true });
  assert.equal((await quota.run()).json.error.kind, 'quota');
});
