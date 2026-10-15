import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setup } from './helpers.mjs';
import { fakeGemini } from './fixtures/fake-gemini.mjs';
import { presetResult } from './fixtures/preset-results.mjs';
import { run } from '../plugins/ultragemini/scripts/lib/runner.mjs';
import { generateUsage, interactionUsage, sumUsage } from '../plugins/ultragemini/scripts/lib/usage.mjs';
import { estimate } from '../plugins/ultragemini/scripts/lib/pricing.mjs';
import { generateBody } from '../plugins/ultragemini/scripts/lib/generate.mjs';
import { loadPreset } from '../plugins/ultragemini/scripts/lib/presets.mjs';
import { validateRequest } from '../plugins/ultragemini/scripts/lib/request.mjs';
import { validateSchema } from '../plugins/ultragemini/scripts/lib/schema.mjs';
import { validateBindings, providerSchema, mapTimes } from '../plugins/ultragemini/scripts/lib/timebind.mjs';
import { readLedger, ledgerUsage } from '../plugins/ultragemini/scripts/lib/ledger.mjs';
import { records, intent, transition } from '../plugins/ultragemini/scripts/lib/journal.mjs';
import { restClient } from '../plugins/ultragemini/scripts/lib/rest.mjs';
import { gc } from '../plugins/ultragemini/scripts/lib/maintenance.mjs';
import { claim } from '../plugins/ultragemini/scripts/lib/store.mjs';
import { waitForDeletion } from '../plugins/ultragemini/scripts/lib/upload.mjs';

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
  return {
    ...s,
    fake,
    env,
    invoke: async (raw = s.request, extra = {}) =>
      run({ request: await s.save(raw), env: { ...env, ...extra } }),
  };
}

test('live proto3 usage settles at full input price and retains informational cached input', async (t) => {
  const contract = JSON.parse(
    await fs.readFile(new URL('./fixtures/contract/live-usage-2026-10-15.json', import.meta.url)),
  );
  const raw = contract.usageMetadata,
    usage = generateUsage(raw);
  assert.equal(usage.inputTokens, 7688);
  assert.equal(usage.outputTokens, 115);
  assert.equal(usage.thinkingTokens, 0);
  assert.equal(usage.toolTokens, 0);
  assert.equal(usage.cachedInputTokens, 5857);
  assert.deepEqual(usage.unknown, []);
  assert.equal(usage.raw, raw);
  assert.equal(estimate('gemini-3.8-flash', usage, '2026-10-15'), 0.00619725);
  const s = await fixture(t, { usage: raw });
  const response = await s.invoke({ ...s.request, cache: 'off' });
  assert.equal(response.exitCode, 0, JSON.stringify(response.value.error));
  assert.equal(response.value.provenance.costUsd.estimated, 0.00619725);
  assert.equal(response.value.provenance.costUsd.uncertain, 0);
  assert.equal(response.value.provenance.usage.cachedInputTokens, 5857);
  const events = await readLedger(s.ctx);
  assert.deepEqual(
    events.map((e) => e.type),
    ['reserve', 'settle'],
  );
  assert.equal(events[1].usage.cachedInputTokens, 5857);
  assert.equal(ledgerUsage(events, response.value.runId).cachedInputTokens, 5857);
  assert.equal(sumUsage([usage, usage]).cachedInputTokens, 11714);
});

test('omitted zero usage differs from absent, invalid and inconsistent accounting', () => {
  for (const [adapt, input, total] of [
    [generateUsage, 'promptTokenCount', 'totalTokenCount'],
    [interactionUsage, 'total_input_tokens', 'total_tokens'],
  ]) {
    assert.deepEqual(adapt({ [input]: 12, [total]: 12 }).unknown, []);
    assert.equal(adapt({ [input]: 12 }).outputTokens, 0);
    for (const raw of [undefined, null, [], {}, { [input]: -1 }, { [input]: 12, [total]: 13 }]) {
      const usage = adapt(raw);
      for (const counter of ['inputTokens', 'outputTokens', 'thinkingTokens', 'toolTokens']) {
        assert.equal(usage[counter], null, JSON.stringify(raw));
      }
    }
  }
  assert.equal(generateUsage({ promptTokenCount: 12, thoughtsTokenCount: null }).thinkingTokens, null);
  const interaction = interactionUsage({
    total_input_tokens: 7,
    total_output_tokens: 2,
    total_cached_tokens: 3,
  });
  assert.equal(interaction.cachedInputTokens, 3);
  assert.equal(interaction.thinkingTokens, 0);
});

test('Interactions with omitted zero counters settles rather than retaining a reservation', async (t) => {
  const s = await fixture(t, { interactionUsage: { total_input_tokens: 7, total_output_tokens: 2 } });
  const response = await s.invoke({
    ...s.request,
    kind: 'transcribe',
    task: undefined,
    schema: undefined,
    cache: 'off',
  });
  assert.equal(response.exitCode, 0, JSON.stringify(response.value.error));
  assert.deepEqual(
    (await readLedger(s.ctx)).map((e) => e.type),
    ['reserve', 'settle'],
  );
  assert.equal(response.value.provenance.usage.thinkingTokens, 0);
});

for (const presetName of ['watch-basic', 'cuts', 'inventory', 'critique']) {
  test(`${presetName} provider media references have enums in input order, without mutating local schemas`, async () => {
    const preset = await loadPreset(presetName);
    for (const ids of [['clip'], ['second', 'first']]) {
      const request = { ...preset.defaults, ...preset, media: ids.map((id) => ({ id })) };
      const original = JSON.stringify(preset.schema);
      const body = generateBody(request, []);
      const visit = (node) => {
        for (const [name, child] of Object.entries(node.properties ?? {})) {
          if (['media_id', 'clip_id', 'mediaId'].includes(name)) assert.deepEqual(child.enum, ids);
          visit(child);
        }
        if (node.items) visit(node.items);
        for (const option of node.anyOf ?? []) visit(option);
      };
      visit(body.generationConfig.responseJsonSchema);
      assert.equal(JSON.stringify(preset.schema), original);
    }
  });
}

test('custom pointer and numeric object properties receive media enums through nullable schemas', () => {
  const schema = {
    type: 'object',
    properties: {
      0: {
        anyOf: [
          { type: 'object', properties: { 1: { type: 'string' }, t: { type: 'number' } } },
          { type: 'null' },
        ],
      },
    },
  };
  const bindings = [{ path: '/0/t', kind: 'point', media: { pointer: '/0/1' } }];
  validateSchema(schema);
  validateBindings(bindings, ['a', 'b'], schema);
  assert.deepEqual(
    providerSchema(schema, bindings, ['a', 'b']).properties['0'].anyOf[0].properties['1'].enum,
    ['a', 'b'],
  );
});

test('unknown returned media ids remain semantic failures with every offending path in detail.json', async (t) => {
  let sent;
  const s = await fixture(t, {
    beforeRequest: ({ url, body }) => {
      if (url.pathname.endsWith(':generateContent')) sent = body;
    },
    result: {
      cuts: [2, 4.5].map((t_s) => ({ media_id: 'clip0', t_s, transition: 'hard', confidence: 'high' })),
      camera_moves: [],
      uncertainties: [],
    },
  });
  const response = await s.invoke({ ...s.request, schema: undefined, preset: 'cuts', cache: 'off' });
  assert.equal(response.value.error.kind, 'semantic_invalid');
  assert.deepEqual(sent.generationConfig.responseJsonSchema.properties.cuts.items.properties.media_id.enum, [
    'clip',
  ]);
  const detail = JSON.parse(await fs.readFile(response.value.detailFile));
  assert.deepEqual(detail.details.mediaReferences, [
    { path: '/cuts/0/media_id', mediaId: 'clip0' },
    { path: '/cuts/1/media_id', mediaId: 'clip0' },
  ]);
  assert.deepEqual(
    (await readLedger(s.ctx)).map((e) => e.type),
    ['reserve', 'settle'],
  );
});

test('actual requests scope media enums to multiple inputs and each partial inventory batch', async (t) => {
  const seen = [];
  const s = await fixture(t, {
    beforeRequest: ({ url, body }) => {
      if (url.pathname.endsWith(':generateContent')) seen.push(body);
    },
    result: ({ body, ids, prompt }) => {
      const result = presetResult(body, ids, prompt);
      if (ids.includes('m8')) result.clips[0].clip_id = 'invented';
      return result;
    },
  });
  for (const ids of [['z', 'a']]) {
    const response = await s.invoke({
      ...s.request,
      schema: undefined,
      preset: 'cuts',
      cache: 'off',
      media: ids.map((id) => ({ ...s.request.media[0], id })),
    });
    assert.equal(response.exitCode, 0, JSON.stringify(response.value.error));
  }
  const media = Array.from({ length: 9 }, (_, i) => ({ ...s.request.media[0], id: `m${i}`, endSec: 1 }));
  const response = await s.invoke({
    ...s.request,
    kind: 'inventory',
    schema: undefined,
    media,
    cache: 'off',
  });
  assert.equal(response.value.state, 'partial', JSON.stringify(response.value.failures));
  const detail = JSON.parse(await fs.readFile(response.value.detailFile));
  assert.deepEqual(detail.details.batches, [
    { batch: 2, mediaReferences: [{ path: '/clips/0/clip_id', mediaId: 'invented' }] },
  ]);
  assert.equal(seen.length, 3);
  for (const body of seen) {
    const ids = body.contents[0].parts
      .filter((part) => part.text?.startsWith('Media id: '))
      .map((part) => part.text.slice('Media id: '.length));
    const schema = body.generationConfig.responseJsonSchema;
    const reference =
      schema.properties.cuts?.items.properties.media_id ?? schema.properties.clips.items.properties.clip_id;
    assert.deepEqual(reference.enum, ids);
    if (schema.properties.hook_candidates) {
      assert.deepEqual(schema.properties.hook_candidates.items.properties.clip_id.enum, ids);
    }
  }
});

for (const status of [403, 404]) {
  test(`journaled cleanup and GC accept ${status} as gone, preserving other-key records`, async (t) => {
    const s = await fixture(t, { deleteStatus: status, missingFileStatus: status });
    const response = await s.invoke({ ...s.request, cache: 'off' }, { ULTRAGEMINI_TRANSPORT: 'files' });
    assert.equal(response.value.provenance.media[0].remoteDeleted, true);
    const [record] = await records(s.ctx);
    assert.equal(record.state, 'deleted');
    const pending = await intent(s.ctx, { runId: response.value.runId, keyId: record.keyId });
    await transition(s.ctx, pending.uploadId, 'created', 'files/already-gone');
    const other = await intent(s.ctx, { runId: response.value.runId, keyId: 'ffffffffffffffff' });
    await transition(s.ctx, other.uploadId, 'created', 'files/other-key');
    await gc(s.ctx, record.keyId, {
      client: restClient(s.policy, { env: s.env, deadline: Date.now() + 10000 }),
    });
    const entries = await records(s.ctx);
    assert.equal(entries.find((r) => r.uploadId === pending.uploadId).state, 'deleted');
    assert.equal(entries.find((r) => r.uploadId === other.uploadId).state, 'created');
    assert.ok(!s.fake.state.requests.some((r) => r.path === '/v1beta/files/other-key'));
    assert.equal(s.fake.state.files.size, 0);
  });
}

test('malformed results preserve evidence, clean scratch and expire client content normally', async (t) => {
  const s = await setup(t);
  for (const expired of [false, true]) {
    const id = `malformed-${expired ? 'expired' : 'recent'}`;
    const record = await claim(s.ctx, id, { ...s.request, privacy: 'client' });
    record.status.lease = { pid: 2147483647, hostname: os.hostname(), heartbeatAt: '2000-01-01T00:00:00Z' };
    record.status.retainedPreparation = true;
    if (expired) record.status.startedAt = '2000-01-01T00:00:00Z';
    await s.ctx.write(path.join(record.dir, 'status.json'), record.status);
    await fs.writeFile(path.join(record.dir, 'result.json'), '{incomplete');
    const scratch = path.join(record.dir, 'media');
    await fs.mkdir(scratch);
    await fs.writeFile(path.join(scratch, 'proxy.mp4'), 'private prepared media');
    const batchScratch = path.join(record.dir, 'batch-001', 'media');
    await fs.mkdir(batchScratch, { recursive: true });
    await fs.writeFile(path.join(batchScratch, 'proxy.mp4'), 'private batch media');
    const report = await gc(s.ctx, null);
    if (expired) {
      assert.ok(report.removed.includes(id));
      await assert.rejects(fs.stat(record.dir), { code: 'ENOENT' });
    } else {
      assert.equal(await fs.readFile(path.join(record.dir, 'result.json'), 'utf8'), '{incomplete');
      await assert.rejects(fs.stat(scratch), { code: 'ENOENT' });
      await assert.rejects(fs.stat(batchScratch), { code: 'ENOENT' });
    }
  }
});

test('deletion visibility checks stop at their deadline and keep all observed statuses', async () => {
  const name = 'files/still-visible';
  const client = { deadline: Date.now() + 10000, request: async () => ({ status: 200 }) };
  const check = await waitForDeletion(client, name, { timeoutMs: 25, interval: 5 });
  assert.equal(check.gone, false);
  assert.ok(check.statuses.length > 0);
  assert.ok(check.statuses.every((status) => status === 200));
});

for (const pointer of [false, true]) {
  test(`numeric array indexes in ${pointer ? 'media pointers' : 'time paths'} cannot hide in anyOf siblings`, async (t) => {
    const s = await setup(t);
    const schema = {
      type: 'object',
      anyOf: [{ type: 'object' }, { type: 'null' }],
      properties: {
        events: {
          type: 'array',
          maxItems: 2,
          items: {
            type: 'object',
            properties: {
              t: { type: 'number' },
              media: { type: 'string' },
            },
          },
        },
      },
    };
    validateSchema(schema);
    const bindings = [
      {
        path: pointer ? '/t' : '/events/0/t',
        kind: 'point',
        media: pointer ? { pointer: '/events/0/media' } : { fixed: 'clip' },
      },
    ];
    assert.throws(() => validateBindings(bindings, ['clip'], schema), /numeric array indexes/);
    await assert.rejects(
      validateRequest({ ...s.request, schema, timeBindings: bindings }),
      /numeric array indexes/,
    );
  });
}

test('numeric object keys remain valid through anyOf branches and sibling properties', () => {
  const schema = {
    type: 'object',
    anyOf: [{ type: 'object' }, { type: 'null' }],
    properties: {
      0: { type: 'object', properties: { 1: { type: 'number' }, 2: { type: 'string' } } },
    },
  };
  const bindings = [{ path: '/0/1', kind: 'point', media: { pointer: '/0/2' } }];
  validateSchema(schema);
  validateBindings(bindings, ['clip'], schema);
  const sent = providerSchema(schema, bindings, ['clip']);
  assert.deepEqual(sent.properties['0'].properties['2'].enum, ['clip']);
  const mapped = mapTimes({ 0: { 1: 2, 2: 'clip' } }, bindings, {
    clip: { windowStartSec: 10, windowEndSec: 20, proxyDurationSec: 10 },
  });
  assert.equal(mapped.analysis['0']['1'], 12);
});
