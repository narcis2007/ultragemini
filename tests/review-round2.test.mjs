import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { setup, ROOT, testEnvironment } from './helpers.mjs';
import { fakeGemini } from './fixtures/fake-gemini.mjs';
import { generateBody, requestShape } from '../plugins/ultragemini/scripts/lib/generate.mjs';
import { loadPreset } from '../plugins/ultragemini/scripts/lib/presets.mjs';
import { validateRequest } from '../plugins/ultragemini/scripts/lib/request.mjs';
import { validateValue } from '../plugins/ultragemini/scripts/lib/schema.mjs';
import {
  providerSchema,
  localResponseSchema,
  mapTimes,
} from '../plugins/ultragemini/scripts/lib/timebind.mjs';
import { run } from '../plugins/ultragemini/scripts/lib/runner.mjs';
import { readJson, atomic } from '../plugins/ultragemini/scripts/lib/files.mjs';
import { claim } from '../plugins/ultragemini/scripts/lib/store.mjs';
import { budget } from '../plugins/ultragemini/scripts/lib/budget.mjs';
import { gc, purge } from '../plugins/ultragemini/scripts/lib/maintenance.mjs';
import {
  ledgerEvent,
  readLedger,
  totals,
  recoverReservations,
  ledgerUsage,
  openReservations,
} from '../plugins/ultragemini/scripts/lib/ledger.mjs';
import { home } from '../plugins/ultragemini/scripts/lib/paths.mjs';
import { smoke, smokeProjectRoot } from '../plugins/ultragemini/scripts/lib/smoke.mjs';
import { failedResponse } from '../plugins/ultragemini/scripts/lib/attempt.mjs';
import { resultMetadata } from '../plugins/ultragemini/scripts/lib/completion.mjs';

function gate() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
async function fixture(t, options = {}) {
  const s = await setup(t),
    fake = await fakeGemini(options);
  t.after(() => fake.close());
  const env = {
    ...s.env,
    ULTRAGEMINI_BACKEND: 'api',
    ULTRAGEMINI_PREP: 'passthrough',
    ULTRAGEMINI_API_BASE_URL: fake.url,
    ULTRAGEMINI_TEST_POLL_MS: '5',
  };
  return { ...s, fake, env, invoke: async (raw) => run({ request: await s.save(raw), env }) };
}
const baseEvent = (runId, type, invocationId, usd = 0.04) => ({
  runId,
  invocationId,
  type,
  usd,
  attempt: 1,
  model: 'gemini-3.8-flash',
  privacy: 'non-client',
});

for (const name of ['watch-basic', 'cuts', 'inventory', 'critique']) {
  test(`lean ${name} request drops all array bounds, retaining local bounds and the REST contract`, async () => {
    const preset = await loadPreset(name);
    const body = generateBody(
      { ...preset.defaults, schema: preset.schema, timeBindings: preset.timeBindings },
      [
        {
          role: 'user',
          parts: [
            { text: 'Media id: clip' },
            { inlineData: { mimeType: 'video/mp4', data: 'YQ==' }, videoMetadata: { fps: 4 } },
            { text: 'private prompt' },
          ],
        },
      ],
    );
    const shape = requestShape(body);
    assert.equal(shape.schemaKeywordCounts.maxItems, 0);
    assert.equal(shape.schemaKeywordCounts.minItems, 0);
    assert.ok(shape.schemaKeywordCounts.additionalProperties > 0);
    assert.equal(body.store, false);
    assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingLevel: preset.defaults.thinking });
    assert.ok(JSON.stringify(preset.schema).includes('maxItems'));
    const walk = (schema) => {
      assert.equal(schema.maxItems, undefined);
      assert.equal(schema.minItems, undefined);
      Object.values(schema.properties ?? {}).forEach(walk);
      if (schema.items) walk(schema.items);
      (schema.anyOf ?? []).forEach(walk);
    };
    walk(body.generationConfig.responseJsonSchema);
    assert.deepEqual(body.contents[0].parts[1], {
      inlineData: { mimeType: 'video/mp4', data: 'YQ==' },
      videoMetadata: { fps: 4 },
    });
  });
}
test('lean schema preserves supported constraints and only removes time-coordinate numeric bounds', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['events'],
    properties: {
      events: {
        type: 'array',
        minItems: 1,
        maxItems: 2,
        items: {
          type: 'object',
          properties: {
            t: { anyOf: [{ type: 'number', minimum: 10, maximum: 20 }, { type: 'null' }] },
            confidence: { type: 'number', minimum: 0, maximum: 1, description: 'evidence' },
            label: { type: 'string', enum: ['yes', 'no'] },
          },
        },
      },
    },
  };
  const bindings = [{ path: '/events/*/t', kind: 'point', media: { fixed: 'clip' } }];
  const lean = providerSchema(schema, bindings),
    local = localResponseSchema(schema, bindings);
  assert.equal(lean.properties.events.maxItems, undefined);
  assert.equal(local.properties.events.maxItems, 2);
  assert.equal(local.properties.events.minItems, 1);
  assert.deepEqual(lean.properties.events.items.properties.t, {
    anyOf: [{ type: 'number' }, { type: 'null' }],
  });
  assert.deepEqual(
    lean.properties.events.items.properties.confidence,
    schema.properties.events.items.properties.confidence,
  );
  assert.deepEqual(lean.properties.events.items.properties.label.enum, ['yes', 'no']);
  assert.throws(() => validateValue({ events: [] }, local), { kind: 'schema_mismatch' });
});
test('array bounds are enforced before semantic mapping of provider output and on final values', async (t) => {
  const s = await fixture(t, { result: { events: [{ t: 999 }, { t: 999 }] } });
  const raw = {
    ...s.request,
    cache: 'use',
    meta: {},
    schema: {
      type: 'object',
      properties: {
        events: {
          type: 'array',
          maxItems: 1,
          items: { type: 'object', properties: { t: { type: 'number' } } },
        },
      },
    },
    timeBindings: [{ path: '/events/*/t', kind: 'point', media: { fixed: 'clip' } }],
  };
  const result = await s.invoke(raw);
  assert.equal(result.value.error.kind, 'schema_mismatch');
  assert.equal((await readLedger(s.ctx)).at(-1).type, 'settle');
  assert.deepEqual(await fs.readdir(path.join(s.ctx.dir, 'cache')), []);
  assert.throws(() => validateValue({ events: [{ t: 0 }, { t: 1 }] }, raw.schema), {
    kind: 'schema_mismatch',
  });
});
test('non-client generate failures persist a redacted, content-free request shape; client failures do not', async (t) => {
  const s = await fixture(t);
  const raw = {
    ...s.request,
    task: 'FAKE_402 PRIVATE_PROMPT_MARKER',
    meta: {},
    preset: 'cuts',
    schema: undefined,
  };
  const result = await s.invoke(raw);
  assert.equal(result.value.error.kind, 'billing');
  const file = path.join(result.runDir, 'attempt-1', 'response.json');
  const diagnostic = await readJson(file),
    shape = diagnostic.requestShape;
  assert.deepEqual(shape.topLevelKeys, ['store', 'contents', 'generationConfig']);
  assert.equal(shape.generationConfig.responseMimeType, 'application/json');
  assert.equal(shape.generationConfig.responseJsonSchema, undefined);
  assert.equal(shape.generationConfig.thinkingConfig.thinkingLevel, 'low');
  assert.equal(shape.schemaKeywordCounts.maxItems, 0);
  assert.ok(shape.schemaKeywordCounts.enum > 0);
  assert.ok(shape.schemaKeywordCounts.additionalProperties > 0);
  assert.deepEqual(shape.parts, [['text'], ['inlineData', 'videoMetadata'], ['text']]);
  const text = await fs.readFile(file, 'utf8');
  assert.ok(!text.includes('PRIVATE_PROMPT_MARKER'));
  assert.ok(!text.includes(Buffer.from('offline source').toString('base64')));
  assert.ok(!text.includes(s.env.ULTRAGEMINI_API_KEY));
  const large = { error: { message: 'x'.repeat(1024 * 1024) + s.env.ULTRAGEMINI_API_KEY } };
  await failedResponse(s.ctx, result.runDir, 'non-client', 2, large, shape);
  assert.ok((await fs.stat(path.join(result.runDir, 'attempt-2/response.json'))).size <= 1024 * 1024);
  assert.ok(
    !(await fs.readFile(path.join(result.runDir, 'attempt-2/response.json'), 'utf8')).includes(
      s.env.ULTRAGEMINI_API_KEY,
    ),
  );
  await failedResponse(s.ctx, result.runDir, 'client', 3, large, shape);
  await assert.rejects(fs.access(path.join(result.runDir, 'attempt-3')), { code: 'ENOENT' });
});

test('stale claim history plus settle/purge/reclaim cannot dedupe the new invocation into free spend', async (t) => {
  const s = await setup(t),
    id = 'claim-accounting-race';
  const request = await validateRequest(s.request);
  s.ctx.policy.budgets.perDayUsd = 0.1;
  const first = await claim(s.ctx, id, s.request);
  const paused = gate(),
    resume = gate(),
    mkdir = fs.mkdir;
  let intercept = true;
  fs.mkdir = async (file, ...args) => {
    if (file === first.dir && intercept) {
      intercept = false;
      paused.release();
      await resume.promise;
    }
    return mkdir(file, ...args);
  };
  const claiming = claim(s.ctx, id, s.request);
  try {
    await paused.promise;
    const a = budget({ ...s.ctx, invocationId: first.status.invocationId }, request, id);
    await a.reserve(1, 0.04);
    await a.outcome(1, 'settle', 0.04, { inputTokens: 1, outputTokens: 1, thinkingTokens: 0, toolTokens: 0 });
    first.status.state = 'done';
    await s.ctx.write(path.join(first.dir, 'status.json'), first.status);
    await purge(s.ctx, { run: id });
    resume.release();
    const second = await claiming;
    assert.match(second.status.invocationId, /^[0-9a-f-]{36}$/);
    assert.notEqual(second.status.invocationId, first.status.invocationId);
    const b = budget({ ...s.ctx, invocationId: second.status.invocationId }, request, id);
    const reservation = await b.reserve(1, 0.04);
    assert.equal(reservation.invocationId, second.status.invocationId);
    await assert.rejects(b.reserve(2, 0.03), { kind: 'budget' });
    assert.equal((await b.snapshot()).totalUsd, 0.04);
    const events = await readLedger(s.ctx);
    assert.equal(events.filter((e) => e.type === 'reserve').length, 2);
    assert.equal(totals(events).totalUsd, 0.08);
    assert.ok(events.every((e) => e.eventId.includes(':' + e.invocationId + ':')));
  } finally {
    resume.release();
    fs.mkdir = mkdir;
    await claiming.catch(() => {});
  }
});
test('legacy and invocation-scoped ledger groups coexist, recover independently, and sum without collision', async (t) => {
  const s = await setup(t),
    id = 'mixed-ledger-history';
  const current = randomUUID(),
    other = randomUUID();
  for (const invocationId of [undefined, current, other]) {
    await ledgerEvent(s.ctx, baseEvent(id, 'reserve', invocationId));
  }
  await ledgerEvent(s.ctx, {
    ...baseEvent(id, 'settle', undefined, 0.01),
    usage: { inputTokens: 5, outputTokens: 2, thinkingTokens: 0, toolTokens: 0 },
  });
  await ledgerEvent(s.ctx, baseEvent(id, 'release', other, 0));
  await recoverReservations(s.ctx, id, current);
  const events = await readLedger(s.ctx);
  assert.equal(events.length, 6);
  assert.equal(openReservations(events).length, 0);
  assert.equal(totals(events).totalUsd, 0.05);
  assert.equal(totals(events, { invocationId: current }).uncertainUsd, 0.04);
  assert.equal(ledgerUsage(events, id, current).inputTokens, null);
  assert.equal(events.find((e) => !e.invocationId).eventId, id + ':0:1:reserve');
  const legacyUsage = ledgerUsage(
    events.filter((e) => !e.invocationId),
    id,
  );
  assert.equal(legacyUsage.inputTokens, 5);
  assert.equal(legacyUsage.outputTokens, 2);
});
test('NTFS delete-pending realpaths are retried as contention without allowing an outside path', async (t) => {
  const s = await setup(t),
    realpath = fs.realpath;
  let calls = 0;
  fs.realpath = async (file, ...args) => {
    if (file === path.join(s.ctx.dir, 'ledger.lock') && calls++ < 2) {
      return path.join(path.parse(s.ctx.root).root, '$Extend', '$Deleted', 'pending-lock');
    }
    return realpath(file, ...args);
  };
  try {
    assert.deepEqual(await readLedger(s.ctx), []);
    assert.ok(calls >= 2);
  } finally {
    fs.realpath = realpath;
  }
});

for (const kind of ['run', 'prep']) {
  test(`kill after ${kind} result publication repairs status without overwriting the completed result`, async (t) => {
    const s = await setup(t),
      id = `published-before-status-${kind}`;
    const child = spawn(
      process.execPath,
      [path.join(ROOT, 'tests/fixtures/completion-crash.mjs'), s.projectRoot, id, kind],
      { env: testEnvironment(s.env), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
    );
    let stderr = '';
    child.stderr.on('data', (data) => {
      stderr += data;
    });
    const exited = once(child, 'close');
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    t.after(async () => {
      clearTimeout(timer);
      child.kill('SIGKILL');
      await exited;
    });
    const notice = await Promise.race([
      once(child, 'message'),
      exited.then(() => {
        throw Error(stderr);
      }),
    ]);
    assert.equal(notice[0], 'result_published');
    child.kill('SIGKILL');
    await exited;
    const dir = path.join(s.ctx.dir, 'runs', id),
      file = path.join(dir, 'result.json');
    const hash = async () =>
      createHash('sha256')
        .update(await fs.readFile(file))
        .digest('hex');
    const before = await hash(),
      status = await readJson(path.join(dir, 'status.json'));
    assert.equal(status.state, undefined);
    status.lease.heartbeatAt = '2000-01-01T00:00:00Z';
    await s.ctx.write(path.join(dir, 'status.json'), status);
    const paged = await s.cli(['result', id]);
    assert.equal(paged.code, 0, paged.stdout);
    assert.equal(paged.json.state, 'done');
    assert.equal(paged.json.paged.file, file);
    const metadata = await resultMetadata(s.ctx, dir);
    assert.equal(metadata.state, 'done');
    assert.equal(metadata.retainedPreparation, kind === 'prep');
    const report = await gc(s.ctx, null);
    assert.ok(report.repaired.includes(id));
    assert.ok(!report.recovered.includes(id));
    assert.equal(await hash(), before);
    assert.equal((await readJson(path.join(dir, 'status.json'))).state, 'done');
    if (kind === 'prep') await fs.access(path.join(dir, 'media/proxy.mp4'));
    else
      assert.deepEqual(
        (await readLedger(s.ctx)).map((e) => e.type),
        ['reserve', 'settle'],
      );
  });
}
test('recovery never replaces an existing malformed result or a result published during its final admission', async (t) => {
  const s = await setup(t),
    id = 'recovery-existing-result';
  const record = await claim(s.ctx, id, s.request);
  record.status.lease = { pid: 2147483647, hostname: os.hostname(), heartbeatAt: '2000-01-01T00:00:00Z' };
  await s.ctx.write(path.join(record.dir, 'status.json'), record.status);
  const file = path.join(record.dir, 'result.json');
  const link = fs.link;
  fs.link = async (source, target) => {
    if (target === file) await fs.writeFile(file, JSON.stringify({ ok: true, state: 'done', runId: id }));
    return link(source, target);
  };
  try {
    await gc(s.ctx, null);
  } finally {
    fs.link = link;
  }
  assert.equal((await readJson(file)).state, 'done');
  await fs.writeFile(file, '{incomplete');
  delete record.status.state;
  await s.ctx.write(path.join(record.dir, 'status.json'), record.status);
  assert.equal((await gc(s.ctx, null)).deferred, true);
  assert.equal(await fs.readFile(file, 'utf8'), '{incomplete');
  assert.equal(await atomic(s.ctx.root, file, {}, true, { exclusive: true }), false);
});
test('recovered mixed-attempt usage includes settled counters and unknown uncertain counters', async (t) => {
  const s = await setup(t),
    id = 'recover-mixed-usage';
  const record = await claim(s.ctx, id, s.request),
    invocationId = record.status.invocationId;
  record.status.lease = { pid: 2147483647, hostname: os.hostname(), heartbeatAt: '2000-01-01T00:00:00Z' };
  await s.ctx.write(path.join(record.dir, 'status.json'), record.status);
  const raw = baseEvent(id, 'reserve', invocationId);
  await ledgerEvent(s.ctx, raw);
  await ledgerEvent(s.ctx, {
    ...raw,
    type: 'settle',
    usd: 0.01,
    usage: { inputTokens: 100, outputTokens: 10, thinkingTokens: 3, toolTokens: 0 },
  });
  const settled = ledgerUsage(await readLedger(s.ctx), id, invocationId);
  assert.equal(settled.inputTokens, 100);
  assert.equal(settled.outputTokens, 10);
  assert.equal(settled.thinkingTokens, 3);
  await ledgerEvent(s.ctx, { ...raw, attempt: 2 });
  await gc(s.ctx, null);
  const result = await readJson(path.join(record.dir, 'result.json'));
  assert.equal(result.provenance.attempts, 2);
  assert.equal(result.provenance.costUsd.estimated, 0.01);
  assert.equal(result.provenance.costUsd.uncertain, 0.04);
  for (const field of ['inputTokens', 'outputTokens', 'thinkingTokens', 'toolTokens']) {
    assert.equal(result.provenance.usage[field], null);
    assert.ok(result.provenance.usage.unknown.includes(field));
  }
});

for (const status of ['cancelled', 'incomplete', 'failed', 'requires_action']) {
  test(`terminal Interaction ${status} preserves counters and settles its single accepted attempt`, async (t) => {
    const s = await fixture(t, { interactionStatus: status, directive: 'FAKE_INTERACTION_PENDING' });
    const response = await s.invoke({
      ...s.request,
      kind: 'transcribe',
      task: undefined,
      schema: undefined,
      meta: {},
      cache: 'off',
      media: [{ ...s.request.media[0], role: 'audio' }],
    });
    assert.equal(response.exitCode, 1);
    const events = await readLedger(s.ctx);
    assert.deepEqual(
      events.map((e) => e.type),
      ['reserve', 'settle'],
    );
    assert.equal(events[1].usage.inputTokens, 100);
    assert.equal(response.value.provenance.usage.outputTokens, 10);
    assert.ok(response.value.provenance.costUsd.estimated > 0);
    assert.equal(response.value.provenance.costUsd.uncertain, 0);
    assert.equal(s.fake.state.interactions.size, 1);
  });
}

for (const value of [
  '\\\\server\\share',
  '\\\\?\\C:\\private',
  '\\\\.\\C:\\private',
  '//server/share',
  '\\/server/a/../share',
]) {
  test(`environment and smoke paths are screened before filesystem or provider access: ${JSON.stringify(value)}`, async (t) => {
    const s = await setup(t);
    assert.throws(() => home({ ULTRAGEMINI_HOME: value }), { kind: 'path' });
    assert.throws(() => smokeProjectRoot(['node', 'smoke', value], {}, s.projectRoot), { kind: 'path' });
    assert.throws(() => smokeProjectRoot(['node', 'smoke'], { INIT_CWD: value }, s.projectRoot), {
      kind: 'path',
    });
    await assert.rejects(smoke({ projectRoot: value, env: s.env }), { kind: 'path' });
    await assert.rejects(
      smoke({ projectRoot: s.projectRoot, env: { ...s.env, ULTRAGEMINI_SMOKE_SPEECH_DIR: value } }),
      { kind: 'path' },
    );
    await assert.rejects(smoke({ projectRoot: s.projectRoot, env: { ...s.env, ULTRAGEMINI_HOME: value } }), {
      kind: 'path',
    });
  });
}
test('an environment home refusal still emits exactly one bounded CLI JSON error', async (t) => {
  const s = await setup(t);
  const response = await s.cli(['--help'], { env: { ...s.env, ULTRAGEMINI_HOME: '\\\\server\\share' } });
  assert.equal(response.code, 2);
  assert.equal(response.json.error.kind, 'path');
});
test('numeric object properties bind, serialize and map normally, while array indexes stay rejected', async (t) => {
  const s = await fixture(t, { result: { 0: { 1: 2, media_id: 'clip' } } });
  const schema = {
    type: 'object',
    properties: {
      0: {
        type: 'object',
        properties: {
          1: { type: 'number', minimum: 10, maximum: 20 },
          media_id: { type: 'string' },
        },
        required: ['1', 'media_id'],
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  };
  const timeBindings = [{ path: '/0/1', kind: 'point', media: { pointer: '/0/media_id' } }];
  const raw = {
    ...s.request,
    schema,
    timeBindings,
    meta: {},
    cache: 'off',
    media: [{ ...s.request.media[0], startSec: 10, endSec: 20 }],
  };
  const request = await validateRequest(raw);
  assert.equal(providerSchema(schema, timeBindings).properties['0'].properties['1'].minimum, undefined);
  const mapped = mapTimes({ 0: { 1: 2, media_id: 'clip' } }, timeBindings, {
    clip: { windowStartSec: 10, windowEndSec: 20, proxyDurationSec: 10 },
  });
  assert.equal(mapped.analysis['0']['1'], 12);
  const result = await s.invoke(raw);
  assert.equal(result.exitCode, 0, JSON.stringify(result.value));
  assert.equal(result.value.result['0']['1'], 12);
  assert.equal(request.timeBindings.length, 1);
  await assert.rejects(
    validateRequest({
      ...raw,
      schema: { type: 'array', maxItems: 2, items: schema },
      timeBindings: [{ ...timeBindings[0], path: '/0/0/1', media: { fixed: 'clip' } }],
    }),
    { kind: 'invalid_request' },
  );
});
