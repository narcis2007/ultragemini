import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setup } from './helpers.mjs';
import {
  validateRequest,
  readRequest,
  validateSourceStats,
} from '../plugins/ultragemini/scripts/lib/request.mjs';
import {
  validatePolicy,
  template,
  privacyGate,
  providerOrigin,
  keyId,
} from '../plugins/ultragemini/scripts/lib/policy.mjs';

test('every request bound, exclusivity, enum and unknown field', async (t) => {
  const s = await setup(t),
    base = s.request;
  const bad = {
    unknown: { oops: 1 },
    kind: { kind: 'other' },
    preset: { preset: 'inventory' },
    taskType: { task: 4 },
    taskBytes: { task: 'ț'.repeat(17000) },
    taskChars: { task: 'x'.repeat(32769) },
    taskBoth: { taskFile: 'file' },
    schemaBoth: { schemaFile: 'file' },
    schemaPreset: { preset: 'cuts' },
    schemaNull: { schema: null },
    mediaEmpty: { media: [] },
    mediaMax: { media: Array(9).fill(base.media[0]) },
    fpsLow: { fps: 0.09 },
    fpsHigh: { fps: 10.01 },
    fpsType: { fps: '1' },
    resolution: { mediaResolution: 'ultra' },
    thinking: { thinking: 'minimal' },
    outputLow: { maxOutputTokens: 255 },
    outputHigh: { maxOutputTokens: 32769 },
    outputFraction: { maxOutputTokens: 256.1 },
    language: { language: 'xx' },
    privacy: { privacy: 'staff' },
    cache: { cache: 'yes' },
    costLow: { maxCostUsd: 0.0009 },
    costHigh: { maxCostUsd: 20.01 },
    timeoutLow: { timeoutSec: 29 },
    timeoutHigh: { timeoutSec: 1801 },
    label: { label: 'x'.repeat(65) },
    meta: { meta: { x: 'x'.repeat(4096) } },
    metaArray: { meta: [] },
    projectRelative: { projectRoot: 'relative' },
    model: { model: 'unknown-model' },
    schemaLarge: { schema: { type: 'string', description: 'x'.repeat(65536) } },
    missingTask: { task: '' },
    missingSchema: { schema: undefined },
    bindingsType: { timeBindings: {} },
    rubricKind: { rubricFile: 'x' },
  };
  for (const [name, patch] of Object.entries(bad))
    await t.test(name, () =>
      assert.rejects(() => validateRequest({ ...base, ...patch }, { testMode: true }), undefined, name),
    );
  for (const [name, media] of Object.entries({
    unknown: [{ ...base.media[0], url: 'x' }],
    duplicate: [base.media[0], base.media[0]],
    idUpper: [{ ...base.media[0], id: 'CLIP' }],
    idLength: [{ ...base.media[0], id: 'x'.repeat(33) }],
    role: [{ ...base.media[0], role: 'text' }],
    start: [{ ...base.media[0], startSec: -1 }],
    end: [{ ...base.media[0], endSec: -1 }],
    reversed: [{ ...base.media[0], startSec: 10, endSec: 10 }],
    directory: [{ ...base.media[0], path: '.' }],
    pathType: [{ ...base.media[0], path: 4 }],
    idType: [{ ...base.media[0], id: 42 }],
  }))
    await t.test('media ' + name, () =>
      assert.rejects(() => validateRequest({ ...base, media }, { testMode: true })),
    );
  const valid = await validateRequest(
    {
      ...base,
      task: 'ș\r\nț',
      fps: 0.1,
      maxOutputTokens: 256,
      maxCostUsd: 0.001,
      timeoutSec: 30,
      label: 'x'.repeat(64),
    },
    { testMode: true },
  );
  assert.equal(valid.task, 'ș\nț');
  assert.equal(valid.media[0].path, path.join(s.projectRoot, 'clip ț.mp4'));
});
test('request, text/schema/rubric file byte bounds and path resolution', async (t) => {
  const s = await setup(t),
    req = { ...s.request };
  delete req.task;
  delete req.schema;
  await fs.writeFile(path.join(s.projectRoot, 'task ț.txt'), 'description');
  await fs.writeFile(path.join(s.projectRoot, 'schema ș.json'), JSON.stringify(s.request.schema));
  assert.equal(
    (
      await validateRequest(
        { ...req, taskFile: 'task ț.txt', schemaFile: 'schema ș.json' },
        { testMode: true },
      )
    ).task,
    'description',
  );
  await fs.writeFile(path.join(s.projectRoot, 'large'), 'x'.repeat(262145));
  await assert.rejects(() => validateRequest({ ...s.request, task: undefined, taskFile: 'large' }));
  await fs.writeFile(path.join(s.projectRoot, 'large'), 'x'.repeat(65537));
  await assert.rejects(() => validateRequest({ ...s.request, schema: undefined, schemaFile: 'large' }));
  await assert.rejects(() =>
    validateRequest({ ...s.request, kind: 'critique', schema: undefined, rubricFile: 'large' }),
  );
  await fs.writeFile(path.join(s.projectRoot, 'large'), 'x'.repeat(524289));
  await assert.rejects(() => readRequest(path.join(s.projectRoot, 'large')));
  validateSourceStats({ isFile: () => true, size: 8 * 1024 ** 3 });
  assert.throws(() => validateSourceStats({ isFile: () => true, size: 8 * 1024 ** 3 + 1 }));
});
test('kind rules, real presets, transcribe languages and glossary bounds', async (t) => {
  const s = await setup(t),
    base = { ...s.request, schema: undefined, task: undefined, meta: {} };
  for (const kind of ['inventory', 'critique'])
    assert.equal((await validateRequest({ ...base, kind })).presetVersion, '1.0.0');
  const r = await validateRequest({ ...base, preset: 'cuts' });
  assert.ok(r.schema);
  assert.equal(r.fps, 4);
  assert.equal(r.thinking, 'low');
  assert.equal((await validateRequest({ ...base, kind: 'transcribe' })).language, 'ro-RO');
  for (const f of ['task', 'schema', 'fps', 'mediaResolution', 'thinking', 'maxOutputTokens'])
    await assert.rejects(() => validateRequest({ ...base, kind: 'transcribe', [f]: s.request[f] ?? 1 }));
  for (const language of ['ro-RO', 'en-US'])
    assert.equal((await validateRequest({ ...base, kind: 'transcribe', language })).language, language);
  const tr = { ...base, kind: 'transcribe' };
  for (const patch of [
    { language: 'ro' },
    { glossary: Array(201).fill({ from: 'a', to: 'b' }) },
    { glossary: [{ from: 'x'.repeat(65), to: 'y' }] },
    { glossary: [{ from: 'x', to: 'y'.repeat(65) }] },
    { glossary: [{ from: 'a', to: 'b', extra: 1 }] },
    { glossary: [{ from: 'one two three four five', to: 'x' }] },
    { glossary: [{ from: '!', to: 'x' }] },
  ])
    await assert.rejects(() => validateRequest({ ...tr, ...patch }));
  assert.equal(
    (await validateRequest({ ...tr, glossary: Array(200).fill({ from: 'a', to: 'b' }) })).glossary.length,
    200,
  );
  for (const kind of ['critique', 'transcribe'])
    await assert.rejects(() => validateRequest({ ...base, kind, media: [...base.media, ...base.media] }));
  const items = Array.from({ length: 200 }, (_, i) => ({ ...base.media[0], id: `clip${i}` }));
  assert.equal((await validateRequest({ ...base, kind: 'inventory', media: items })).media.length, 200);
  await assert.rejects(() =>
    validateRequest({ ...base, kind: 'inventory', media: [...items, { ...items[0], id: 'last' }] }),
  );
  await assert.rejects(() =>
    validateRequest({ ...base, kind: 'inventory', media: [{ ...base.media[0], role: 'audio' }] }),
  );
  await assert.rejects(() =>
    validateRequest({ ...base, preset: 'cuts', task: 'x'.repeat(4097) }, { testMode: true }),
  );
});
test('strict policy bounds and privacy authorization', async (t) => {
  const p = template();
  assert.equal(validatePolicy(p), p);
  assert.throws(() => privacyGate(p, 'client'), { kind: 'privacy' });
  privacyGate(p, 'non-client');
  const cases = [
    { unknown: 1 },
    { projectId: 123 },
    { projectId: '../escape' },
    { projectId: 'x'.repeat(42) },
    { version: 2 },
    { defaultPrivacy: 'client' },
  ];
  for (const c of cases) assert.throws(() => validatePolicy({ ...p, ...c }), { kind: 'policy' });
  for (const [k, values] of Object.entries({
    keyEnv: ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'lowercase', 'A'.repeat(65)],
    googleProject: ['x'.repeat(101)],
    billing: ['paid'],
    kind: ['vertex'],
  }))
    for (const v of values)
      assert.throws(() => validatePolicy({ ...p, provider: { ...p.provider, [k]: v } }), { kind: 'policy' });
  for (const [k, max] of Object.entries({
    runsDays: 365,
    cacheDays: 365,
    clientRunsDays: 30,
    clientCacheDays: 30,
  }))
    for (const v of [0, max + 1, 1.5])
      assert.throws(() => validatePolicy({ ...p, retention: { ...p.retention, [k]: v } }));
  for (const [k, lo, hi] of [
    ['perRunUsd', 0.01, 50],
    ['perDayUsd', 0.01, 500],
  ])
    for (const v of [lo - 0.001, hi + 0.001])
      assert.throws(() => validatePolicy({ ...p, budgets: { ...p.budgets, [k]: v } }));
  for (const [k, v] of [
    ['basis', 'x'.repeat(501)],
    ['approvedBy', 'x'.repeat(101)],
    ['approvedAt', 'yesterday'],
    ['allowed', 'yes'],
  ])
    assert.throws(() => validatePolicy({ ...p, clientFootage: { ...p.clientFootage, [k]: v } }));
  for (const k of ['provider', 'clientFootage', 'retention', 'budgets'])
    assert.throws(() => validatePolicy({ ...p, [k]: { ...p[k], unknown: 1 } }));
  const approved = {
    ...p,
    clientFootage: {
      allowed: true,
      basis: 'consent',
      approvedBy: 'operator',
      approvedAt: '2026-10-15T00:00:00Z',
    },
  };
  privacyGate(validatePolicy(approved), 'client');
  const s = await setup(t),
    a = await keyId(s.ctx.root, 'secret'),
    b = await keyId(s.ctx.root, 'secret'),
    c = await keyId(s.ctx.root, 'rotated');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{16}$/);
});
test('origin overrides are pinned or tightly gated without any HTTP', () => {
  const p = template();
  assert.equal(
    providerOrigin(p, { ULTRAGEMINI_API_BASE_URL: 'http://evil.test' }),
    'https://generativelanguage.googleapis.com',
  );
  for (const url of [
    'https://127.0.0.1',
    'http://example.com',
    'http://127.0.0.1@evil.test',
    'http://localhost/path',
    'http://localhost/?key=x',
  ])
    assert.throws(
      () =>
        providerOrigin(p, {
          ULTRAGEMINI_TEST_MODE: '1',
          ULTRAGEMINI_API_BASE_URL: url,
          ULTRAGEMINI_API_KEY: 'ultragemini-test-key',
        }),
      { kind: 'policy' },
    );
  assert.throws(() =>
    providerOrigin(p, {
      ULTRAGEMINI_TEST_MODE: '1',
      ULTRAGEMINI_API_BASE_URL: 'http://localhost:4444',
      ULTRAGEMINI_API_KEY: 'real-key',
    }),
  );
  assert.equal(
    providerOrigin(p, {
      ULTRAGEMINI_TEST_MODE: '1',
      ULTRAGEMINI_API_BASE_URL: 'http://127.0.0.1:4444',
      ULTRAGEMINI_API_KEY: 'ultragemini-test-key',
    }),
    'http://127.0.0.1:4444',
  );
});
