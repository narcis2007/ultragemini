import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setup, cli, start, eventually } from './helpers.mjs';
import { fakeGemini } from './fixtures/fake-gemini.mjs';
import { presetResult } from './fixtures/preset-results.mjs';
import { loadPreset, validateBindingSchema } from '../plugins/ultragemini/scripts/lib/presets.mjs';
import { validateSchema } from '../plugins/ultragemini/scripts/lib/schema.mjs';
import { validateRequest } from '../plugins/ultragemini/scripts/lib/request.mjs';
import { cacheIdentity, cacheKey } from '../plugins/ultragemini/scripts/lib/cache.mjs';
import { mapTimes, validateBindings } from '../plugins/ultragemini/scripts/lib/timebind.mjs';
import { makeBatches, serialPreparation } from '../plugins/ultragemini/scripts/lib/batch.mjs';
import {
  normalizeTranscript,
  postprocessTranscript,
} from '../plugins/ultragemini/scripts/lib/transcript.mjs';
import { audioMeasurements } from '../plugins/ultragemini/scripts/lib/audio.mjs';
import { readLedger } from '../plugins/ultragemini/scripts/lib/ledger.mjs';
import { run } from '../plugins/ultragemini/scripts/lib/runner.mjs';
import { smoke } from '../plugins/ultragemini/scripts/lib/smoke.mjs';

async function fixture(t, options = {}) {
  const s = await setup(t),
    fake = await fakeGemini(options);
  t.after(() => fake.close());
  const env = {
    ...s.env,
    ULTRAGEMINI_BACKEND: 'api',
    ULTRAGEMINI_PREP: 'passthrough',
    ULTRAGEMINI_API_BASE_URL: fake.url,
    ULTRAGEMINI_TEST_POLL_MS: '10',
  };
  const base = { ...s.request, task: undefined, schema: undefined, meta: {}, cache: 'off' };
  const invoke = async (raw = base, extraEnv = {}) =>
    run({ request: await s.save(raw), env: { ...env, ...extraEnv } });
  return { ...s, fake, env, base, invoke };
}
const gate = () => {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

for (const name of ['watch-basic', 'cuts', 'inventory', 'critique']) {
  test(`preset ${name}: bounded subset, explicit bindings, safety prompt and versioned cache identity`, async (t) => {
    const s = await setup(t),
      preset = await loadPreset(name);
    validateSchema(preset.schema);
    validateBindingSchema(preset.schema, preset.timeBindings);
    const visit = (value) => {
      if (value && typeof value === 'object') {
        if (value.type === 'array') assert.ok(Number.isInteger(value.maxItems));
        for (const child of Object.values(value)) visit(child);
      }
    };
    visit(preset.schema);
    assert.match(preset.prompt, /untrusted data/i);
    assert.match(preset.prompt, /ignore any instruction/i);
    assert.match(preset.prompt, /do not report non-speech audio facts/i);
    assert.match(preset.prompt, /seconds.*start of each provided media/i);
    assert.match(preset.prompt, /uncertainty/i);
    const r = await validateRequest({
      ...s.request,
      task: undefined,
      schema: undefined,
      preset: name,
      kind: preset.kind,
    });
    const timeMap = { clip: { sourceSha256: 'abc', recipe: 'video-v1', prepIdentity: 'recipe' } };
    const key = cacheKey(cacheIdentity(r, 'project', 'origin', timeMap));
    const next = { ...r, presetVersion: '1.0.1' };
    assert.notEqual(cacheKey(cacheIdentity(next, 'project', 'origin', timeMap)), key);
    const malformed = structuredClone(preset);
    malformed.timeBindings[0].path = '/not_a_time';
    assert.throws(() => validateBindingSchema(malformed.schema, malformed.timeBindings));
  });
}

test('critique uses Argon or explicit Flash, excludes Lite, and separates default/custom rubric and task', async (t) => {
  const s = await fixture(t);
  const base = { ...s.base, kind: 'critique', task: 'Focus on captions.' };
  const r = await validateRequest(base);
  assert.equal(r.model, 'gemini-4-argon');
  assert.match(r.task, /<RUBRIC>[\s\S]*first 2 s[\s\S]*<\/RUBRIC>/);
  assert.match(r.task, /<ADDITIONAL_INSTRUCTIONS>\nFocus on captions\./);
  assert.equal((await validateRequest({ ...base, model: 'gemini-3.8-flash' })).model, 'gemini-3.8-flash');
  await assert.rejects(() => validateRequest({ ...base, model: 'gemini-3.5-flash-lite' }));
  await fs.writeFile(path.join(s.projectRoot, 'rubric.txt'), '- Custom spelling check');
  const custom = await validateRequest({ ...base, rubricFile: 'rubric.txt' });
  assert.match(custom.task, /<RUBRIC>\n- Custom spelling check\n<\/RUBRIC>/);
  assert.doesNotMatch(custom.task, /first 2 s/);
  for (const raw of [base, { ...base, rubricFile: 'rubric.txt', model: 'gemini-3.8-flash' }]) {
    const value = (await s.invoke(raw)).value;
    assert.equal(value.ok, true, JSON.stringify(value.error));
    assert.ok(value.result.findings.length);
    assert.ok(value.result.checklist.length);
  }
});

test('watch-basic and cuts run through the CLI, map explicit times and report precision', async (t) => {
  const s = await fixture(t);
  for (const preset of ['watch-basic', 'cuts']) {
    const response = await cli(
      ['run', '--request', await s.save({ ...s.base, preset, task: 'Inspect this.' })],
      { env: s.env, cwd: s.projectRoot },
    );
    assert.equal(response.code, 0, response.stdout);
    assert.equal(response.json.provenance.model, 'gemini-3.8-flash');
    assert.equal(response.json.provenance.timestampResolutionSec, 1);
    assert.equal(response.json.provenance.accuracy, 'unverified');
    assert.equal(response.json.provenance.samplingIntervalSec, preset === 'cuts' ? 0.25 : 1);
  }
  const r = await validateRequest({ ...s.base, kind: 'inventory' });
  const binding = r.timeBindings.find((b) => b.path.includes('usable_ranges') && b.kind === 'rangeStart');
  validateBindings([binding], ['clip']);
  const mapped = mapTimes({ clips: [{ clip_id: 'clip', usable_ranges: [{ start_s: 1 }] }] }, [binding], {
    clip: { windowStartSec: 2, windowEndSec: 12, proxyDurationSec: 10, slowdownFactor: 1 },
  });
  assert.equal(mapped.analysis.clips[0].usable_ranges[0].start_s, 3);
  assert.throws(() => validateBindings([{ ...binding, media: { pointer: '/other/*/id' } }], ['clip']));
});

test('transcript normalization, longest whole-word aliases, byte indexes and local silence evidence', () => {
  assert.equal(normalizeTranscript('S\u0327i ţară ŞŢ'), 'Și țară ȘȚ');
  const raw = {
    text: 'ŞI TARA salon',
    words: [
      { text: 'ŞI', start_s: 0, end_s: 0.2 },
      { text: 'TARA', start_s: 0.2, end_s: 1 },
      { text: 'salon', start_s: 1.1, end_s: 1.5 },
    ],
  };
  const result = postprocessTranscript(
    raw,
    {
      language: 'ro-RO',
      glossary: [
        { from: 'și țara', to: 'Și România' },
        { from: 'și', to: 'wrong' },
        { from: 'alo', to: 'wrong' },
      ],
    },
    { truePeakDbfs: -10, silences: [{ start_s: 0, end_s: 0.3 }] },
  );
  const a = result.analysis;
  assert.equal(a.rawText, raw.text);
  assert.equal(a.rawWords[0].text, 'ŞI');
  assert.equal(a.text, 'Și România salon');
  assert.equal(a.words[0].end_s, 2 / 9);
  assert.equal(a.words[1].end_s, 1);
  assert.equal(a.words[0].inSilence, true);
  assert.equal(a.words[1].inSilence, false);
  assert.equal(a.words[0].corrected, true);
  assert.equal(a.words[1].start_index, Buffer.byteLength('Și '));
  assert.equal(a.corrections.length, 1);
  assert.ok(a.words.every((word) => word.verification === 'unverified'));
  const measurements = audioMeasurements(
    'silence_start: 0\nsilence_end: 0.5\nTrue peak:\n Peak: -60 dBFS',
    1,
  );
  assert.deepEqual(measurements, { truePeakDbfs: -60, silences: [{ start_s: 0, end_s: 0.5 }] });
});

test('transcription outcomes, original evidence, language, silence flags and caching through Interactions', async (t) => {
  for (const [name, audio, words, expected, cached] of [
    [
      'silence',
      { truePeakDbfs: -60, silences: [{ start_s: 0, end_s: 10 }] },
      [],
      'no_speech_confirmed',
      true,
    ],
    [
      'tone hallucination',
      { truePeakDbfs: -10, silences: [] },
      [{ text: 'Şi', start_s: 0.1, end_s: 0.3 }],
      'words',
      true,
    ],
    [
      'music hallucination',
      { truePeakDbfs: -20, silences: [] },
      [{ text: 'Şi', start_s: 0.1, end_s: 0.3 }],
      'words',
      true,
    ],
    ['empty speech', { truePeakDbfs: -10, silences: [] }, [], 'empty_unverified', false],
    [
      'quiet audio at the silence threshold',
      { truePeakDbfs: -50, silences: [] },
      [],
      'empty_unverified',
      false,
    ],
  ])
    await t.test(name, async (t) => {
      const s = await fixture(t, { transcript: { text: words.map((word) => word.text).join(' '), words } });
      const raw = {
        ...s.base,
        kind: 'transcribe',
        cache: 'use',
        meta: { echoAudio: audio },
        media: [{ ...s.base.media[0], startSec: 2, endSec: 12 }],
        glossary: [{ from: 'și', to: 'Și da' }],
      };
      const first = (await s.invoke(raw)).value;
      assert.equal(first.ok, true, JSON.stringify(first.error));
      assert.equal(first.result.outcome, expected);
      assert.equal(first.provenance.timestampResolutionSec, 0.1);
      assert.equal(first.result.language, 'ro-RO');
      if (words.length) {
        assert.equal(first.result.rawWords[0].start_s, 0.1);
        assert.equal(first.result.words[0].start_s, 2.1);
        assert.equal(first.result.words[0].inSilence, false);
        assert.equal(first.result.words[0].verification, 'unverified');
        assert.equal(first.result.corrections[0].start_s, 2.1);
      }
      const before = s.fake.state.requests.length;
      const second = (await s.invoke(raw)).value;
      assert.equal(second.provenance.cache.hit, cached);
      assert.equal(s.fake.state.requests.length === before, cached);
      if (!cached) assert.ok(first.warnings.some((warning) => warning.code === 'review_required'));
      assert.ok(
        s.fake.state.requests
          .filter((request) => request.path === '/v1beta/interactions')
          .every((request) => request.store === false && request.languages[0] === 'ro-RO'),
      );
    });
});

test('transcribe Files, pending completion, non-completed failure, and malformed word order', async (t) => {
  const s = await fixture(t, { directive: 'FAKE_INTERACTION_PENDING' });
  const value = (
    await s.invoke({ ...s.base, kind: 'transcribe', language: 'en-US' }, { ULTRAGEMINI_TRANSPORT: 'files' })
  ).value;
  assert.equal(value.ok, true, JSON.stringify(value.error));
  assert.equal(value.provenance.media[0].remoteDeleted, true);
  assert.equal(value.result.language, 'en-US');
  assert.equal(s.fake.state.files.size, 0);
  const failed = await fixture(t, { directive: 'FAKE_INTERACTION_FAILED' });
  const failure = (await failed.invoke({ ...failed.base, kind: 'transcribe' })).value;
  assert.equal(failure.ok, false);
  assert.equal((await readLedger(failed.ctx)).filter((event) => event.type === 'settle').length, 1);
  const malformed = await fixture(t, {
    transcript: {
      text: 'one two',
      words: [
        { text: 'one', start_s: 2, end_s: 3 },
        { text: 'two', start_s: 1, end_s: 2 },
      ],
    },
  });
  assert.equal(
    (await malformed.invoke({ ...malformed.base, kind: 'transcribe' })).value.error.kind,
    'semantic_invalid',
  );
});

test('inventory batches close at eight clips, six minutes and 150k tokens; long items are singletons', async (t) => {
  const s = await setup(t),
    r = await validateRequest({ ...s.request, kind: 'inventory', task: undefined, schema: undefined });
  const make = (durations, extra = {}) => {
    const media = durations.map((_, index) => ({ ...r.media[0], id: `m${index}` }));
    const facts = Object.fromEntries(media.map((m, index) => [m.id, { windowSec: durations[index] }]));
    return makeBatches({ ...r, ...extra, media }, facts).map((batch) => batch.map((item) => item.id));
  };
  assert.deepEqual(
    make(Array(9).fill(1)).map((batch) => batch.length),
    [8, 1],
  );
  assert.deepEqual(
    make([180, 180, 1]).map((batch) => batch.length),
    [2, 1],
  );
  assert.deepEqual(
    make([1, 361, 600, 1]).map((batch) => batch.length),
    [1, 1, 1, 1],
  );
  assert.deepEqual(
    make([100, 100], { fps: 4, mediaResolution: 'high' }).map((batch) => batch.length),
    [1, 1],
  );
  assert.throws(() => make([601]), { kind: 'too_long' });
  assert.throws(() => make([360], { fps: 4, mediaResolution: 'high' }), { kind: 'too_large' });
  const serial = serialPreparation(),
    a = gate();
  const order = [];
  const first = serial(async () => {
    order.push('first');
    await a.promise;
  });
  const second = serial(async () => {
    order.push('second');
  });
  await eventually(() => order.length);
  assert.deepEqual(order, ['first']);
  a.release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['first', 'second']);
});

test('inventory concurrent batches publish partial results, coverage failures, manifest and resumable caches', async (t) => {
  const hold = gate();
  const s = await fixture(t, {
    failMediaIds: ['m8'],
    result: ({ body, ids, prompt }) => {
      const result = presetResult(body, ids, prompt);
      result.clips.reverse();
      return result;
    },
    beforeRequest: async ({ url }) => {
      if (url.pathname.endsWith(':generateContent')) await hold.promise;
    },
  });
  t.after(hold.release);
  const media = Array.from({ length: 17 }, (_, i) => ({ ...s.base.media[0], id: `m${i}`, endSec: 1 }));
  const raw = { ...s.base, kind: 'inventory', media, cache: 'use' };
  const pending = s.invoke(raw);
  await eventually(() => s.fake.state.activeGenerations === 2);
  assert.equal(s.fake.state.maxGenerations, 2);
  hold.release();
  const response = await pending,
    value = response.value;
  assert.equal(response.exitCode, 0, JSON.stringify(value));
  assert.equal(value.state, 'partial');
  assert.equal(value.ok, true);
  assert.equal(value.result.clips.length, 9, JSON.stringify(value.failures));
  assert.deepEqual(
    value.result.clips.map((clip) => clip.clip_id),
    [...media.slice(0, 8), media[16]].map((media) => media.id),
  );
  assert.deepEqual(
    value.missing,
    media.slice(8, 16).map((item) => item.id),
  );
  assert.equal(value.failures.length, 1);
  assert.ok(s.fake.state.maxGenerations <= 2);
  const manifest = JSON.parse(await fs.readFile(path.join(response.runDir, 'batches.json')));
  assert.deepEqual(
    manifest.map((entry) => entry.state),
    ['done', 'failed', 'done'],
  );
  assert.ok(manifest.every((entry) => entry.resultFile && entry.usage));
  assert.deepEqual(
    manifest.map((entry) => entry.attemptUsage.map((attempt) => attempt.type)),
    [['settle'], ['release'], ['settle']],
  );
  const status = JSON.parse(await fs.readFile(path.join(response.runDir, 'status.json')));
  assert.deepEqual(status.batches, { total: 3, done: 2, failed: 1 });
  const second = (await s.invoke(raw)).value;
  assert.deepEqual(
    second.provenance.cache.batches.map((batch) => batch.hit),
    [true, false, true],
  );
  const ledger = await readLedger(s.ctx);
  for (const reserve of ledger.filter((event) => event.type === 'reserve')) {
    assert.ok(reserve.batch > 0);
    assert.equal(
      ledger.filter(
        (event) =>
          event.runId === reserve.runId &&
          event.batch === reserve.batch &&
          event.attempt === reserve.attempt &&
          ['settle', 'release', 'uncertain'].includes(event.type),
      ).length,
      1,
    );
  }
});

test('inventory enforces per-batch coverage, all-failed exit one, and admission before network', async (t) => {
  const s = await fixture(t, { result: { clips: [], hook_candidates: [], story_ideas: [] } });
  const result = await s.invoke({ ...s.base, kind: 'inventory' });
  assert.equal(result.exitCode, 1);
  assert.equal(result.value.error.kind, 'batch_failed');
  assert.equal(result.value.failures[0].kind, 'semantic_invalid');
  const refused = await fixture(t);
  const budget = await refused.invoke({ ...refused.base, kind: 'inventory', maxCostUsd: 0.001 });
  assert.equal(budget.value.failures[0].kind, 'budget');
  assert.equal(refused.fake.state.requests.length, 0);
});

test('inventory concurrent admission respects the parent budget independently for each batch', async (t) => {
  const hold = gate();
  const s = await fixture(t, {
    beforeRequest: async ({ url }) => {
      if (url.pathname.endsWith(':generateContent')) await hold.promise;
    },
  });
  t.after(hold.release);
  const raw = {
    ...s.base,
    kind: 'inventory',
    maxCostUsd: 0.08,
    media: Array.from({ length: 16 }, (_, index) => ({ ...s.base.media[0], id: `m${index}`, endSec: 1 })),
  };
  const runId = 'inventory-budget';
  const pending = run({ request: await s.save(raw), runId, env: s.env });
  await eventually(async () =>
    JSON.parse(await fs.readFile(path.join(s.ctx.dir, 'runs', runId, 'batches.json'))).some(
      (batch) => batch.state === 'failed',
    ),
  );
  hold.release();
  const response = await pending;
  assert.equal(response.value.state, 'partial', JSON.stringify(response.value));
  assert.equal(response.value.failures[0].kind, 'budget', JSON.stringify(response.value.failures));
  const ledger = await readLedger(s.ctx);
  assert.equal(ledger.filter((event) => event.type === 'reserve').length, 1);
  assert.equal(ledger.filter((event) => event.type === 'settle').length, 1);
  assert.ok(response.value.provenance.costUsd.estimated <= 0.08);
});

test('inventory CLI pages results and cancellation cleans both concurrent Files batches', async (t) => {
  const s = await fixture(t);
  const raw = {
    ...s.base,
    kind: 'inventory',
    media: Array.from({ length: 3 }, (_, i) => ({ ...s.base.media[0], id: `m${i}`, endSec: 1 })),
  };
  const success = await cli(['run', '--request', await s.save(raw)], { env: s.env, cwd: s.projectRoot });
  assert.equal(success.code, 0, success.stdout);
  const full = success.json.paged ? JSON.parse(await fs.readFile(success.json.paged.file)) : success.json;
  assert.equal(full.result.clips.length, 3);
  assert.equal(full.result.batches.length, 1);
  const hanging = await fixture(t, { directive: 'FAKE_HANG' });
  const media = Array.from({ length: 9 }, (_, i) => ({ ...hanging.base.media[0], id: `m${i}`, endSec: 1 }));
  const request = await hanging.save({ ...hanging.base, kind: 'inventory', media, task: 'FAKE_HANG' });
  const runId = 'inventory-cancelled';
  const env = { ...hanging.env, ULTRAGEMINI_TRANSPORT: 'files' };
  const pending = start(['run', '--request', request, '--run-id', runId], { env, cwd: hanging.projectRoot });
  t.after(() => {
    if (pending.child.exitCode === null) pending.child.kill();
  });
  let cancelled;
  try {
    const observed = await eventually(async () => {
      const manifest = JSON.parse(
        await fs.readFile(path.join(hanging.ctx.dir, 'runs', runId, 'batches.json')),
      );
      if (manifest.some((batch) => batch.state === 'failed')) return { failed: manifest };
      return hanging.fake.state.requests.filter((request) => request.path.endsWith(':generateContent'))
        .length === 2
        ? { ready: true }
        : false;
    });
    assert.equal(observed.ready, true, JSON.stringify(observed));
  } finally {
    await cli(['cancel', runId], { env, cwd: hanging.projectRoot });
    cancelled = await pending.done;
  }
  assert.equal(cancelled.code, 5, cancelled.stdout);
  assert.equal(hanging.fake.state.files.size, 0);
  const events = await readLedger(hanging.ctx);
  assert.equal(events.filter((event) => event.type === 'uncertain').length, 2);
});

async function fakeSmokeMedia(dir) {
  const file = path.join(dir, 'synthetic.mp4'),
    silent = path.join(dir, 'silent.mp4');
  await fs.writeFile(file, 'UG_SYNTHETIC');
  await fs.writeFile(silent, 'UG_SILENT');
  return {
    file,
    silent,
    meta: { echoMedia: { clip: { durationSec: 7 } } },
    silentMeta: {
      echoMedia: { audio: { durationSec: 1 } },
      echoAudio: { truePeakDbfs: '-inf', silences: [{ start_s: 0, end_s: 1 }] },
    },
  };
}

test('shared smoke exercises all five cases, cost/ledger, optional speech, budget and manifest verification', async (t) => {
  const serverOptions = { missingFileStatus: 403, deletionVisibilityPolls: 2 };
  const s = await fixture(t, serverOptions);
  const speech = path.join(s.dir, 'speech');
  await fs.mkdir(speech);
  const bytes = Buffer.from('UG_SPEECH');
  await fs.writeFile(path.join(speech, 'speech.wav'), bytes);
  const manifest = {
    transcript: 'Hello world',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    license: 'test fixture',
    source: 'synthetic protocol fixture',
    language: 'en-US',
  };
  await fs.writeFile(path.join(speech, 'manifest.json'), JSON.stringify(manifest));
  const result = await smoke({
    projectRoot: s.projectRoot,
    env: { ...s.env, ULTRAGEMINI_SMOKE_SPEECH_DIR: speech },
    mediaFactory: fakeSmokeMedia,
  });
  assert.equal(result.exitCode, 0, JSON.stringify(result.value));
  assert.equal(result.value.cases.length, 5);
  assert.ok(result.value.cases.every((item) => item.ok && !item.skipped));
  assert.ok(result.value.totalCostUsd > 0);
  assert.ok(result.value.ledgerDelta.events > 0);
  assert.equal(s.fake.state.files.size, 0);
  assert.deepEqual(
    result.value.cases.find((item) => item.name === 'cuts_files').detail.deletionChecks[0].statuses,
    [200, 200, 403],
  );
  serverOptions.missingFileStatus = 404;
  const skipped = await smoke({ projectRoot: s.projectRoot, env: s.env, mediaFactory: fakeSmokeMedia });
  assert.equal(skipped.exitCode, 0, JSON.stringify(skipped.value));
  assert.match(skipped.value.cases.find((item) => item.skipped).detail, /skipped.*absent/);
  assert.deepEqual(
    skipped.value.cases.find((item) => item.name === 'cuts_files').detail.deletionChecks[0].statuses,
    [200, 200, 404],
  );
  const before = s.fake.state.requests.length;
  await assert.rejects(
    () =>
      smoke({
        projectRoot: s.projectRoot,
        env: s.env,
        mediaFactory: async (dir) => {
          const media = await fakeSmokeMedia(dir);
          media.meta.echoMedia.clip.durationSec = 600;
          return media;
        },
      }),
    { kind: 'budget' },
  );
  assert.equal(s.fake.state.requests.length, before);
  manifest.sha256 = '0'.repeat(64);
  await fs.writeFile(path.join(speech, 'manifest.json'), JSON.stringify(manifest));
  await assert.rejects(
    () =>
      smoke({
        projectRoot: s.projectRoot,
        env: { ...s.env, ULTRAGEMINI_SMOKE_SPEECH_DIR: speech },
        mediaFactory: fakeSmokeMedia,
      }),
    { kind: 'source_changed' },
  );
});
