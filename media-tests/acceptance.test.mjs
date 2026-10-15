import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setup, cli, eventually } from '../tests/helpers.mjs';
import { fixtures, flashTime, beepTime, imageMean } from './fixtures.mjs';
import { probe, mediaFacts } from '../plugins/ultragemini/scripts/lib/probe.mjs';
import {
  prepare,
  prepTools,
  cleanupPrepared,
  recipe,
  assertPreparedSources,
} from '../plugins/ultragemini/scripts/lib/prep.mjs';
import { validateRequest } from '../plugins/ultragemini/scripts/lib/request.mjs';
import { claim } from '../plugins/ultragemini/scripts/lib/store.mjs';
import { grabFrame, createContactSheet } from '../plugins/ultragemini/scripts/lib/frames.mjs';
import { mapTimes } from '../plugins/ultragemini/scripts/lib/timebind.mjs';
import { readJson } from '../plugins/ultragemini/scripts/lib/files.mjs';
import { child } from '../plugins/ultragemini/scripts/lib/doctor.mjs';
import { fakeGemini } from '../tests/fixtures/fake-gemini.mjs';
import { run } from '../plugins/ultragemini/scripts/lib/runner.mjs';

test('media acceptance: real recipes, timeline invariants and original-source frames', async (t) => {
  const s = await setup(t);
  const tools = await prepTools(); // Required suite: unavailable FFmpeg is a failure, not a skip.
  const files = await fixtures(s.dir);
  const signal = new AbortController().signal;
  let sequence = 0;
  const prep = async (file, overrides = {}) => {
    const request = await validateRequest(
      {
        ...s.request,
        meta: {},
        mediaResolution: 'high',
        media: [{ path: file, id: 'clip', role: 'video', startSec: 0, endSec: 4 }],
        ...overrides,
      },
      { testMode: false },
    );
    const sourceFacts = await mediaFacts(request);
    const runId = `media-run-${String(sequence++).padStart(4, '0')}`;
    const record = await claim(s.ctx, runId, request);
    const prepared = await prepare(request, s.ctx, runId, signal, sourceFacts);
    return { request, sourceFacts, runId, record, ...prepared };
  };

  for (const name of ['cfr', 'vfr', 'pts', 'rotated', 'sar', 'hdr', 'offset']) {
    await t.test(`${name}: geometry, duration, time map, invariant and source-frame comparison`, async () => {
      const original = await probe(files[name]);
      if (name === 'hdr' && !(tools.filters.zscale && tools.filters.tonemap)) {
        assert.throws(() => recipe({ kind: 'watch' }, original, tools), /hdr_unsupported/);
        return;
      }
      const p = await prep(files[name]);
      const output = p.artifacts[0].file;
      const measured = await readJson(path.join(p.record.dir, 'invariant-clip.json'));
      assert.equal(measured.ok, true, JSON.stringify(measured));
      assert.ok(Math.abs(p.timeMap.clip.proxyDurationSec - 4) <= measured.toleranceSec + 1e-6);
      assert.equal(p.timeMap.clip.recipe, 'video-v1');
      assert.match(p.timeMap.clip.sourceSha256, /^[0-9a-f]{64}$/);
      assert.match(p.timeMap.clip.preparedSha256, /^[0-9a-f]{64}$/);
      assert.equal(p.timeMap.clip.slowdownFactor, 1);
      if (name === 'vfr') assert.equal(original.vfr, true);
      if (name === 'pts') assert.ok(original.sourceStartOffsetSec >= 4.9);
      if (name === 'rotated') assert.equal(original.video.rotation, 90);
      if (name === 'sar') assert.equal(original.video.sampleAspectRatio, '2:1');
      if (name === 'hdr') {
        assert.equal(original.hdr, true);
        assert.equal((await probe(output)).hdr, false);
        assert.throws(() => recipe({ kind: 'watch' }, original, { filters: {} }), /hdr_unsupported/);
      }
      if (name === 'offset') {
        assert.ok(original.audio.offsetSec > 0.3);
        assert.ok(Math.abs((await flashTime(output)) - (await beepTime(output))) <= 1 / 30);
        assert.ok(p.timeMap.clip.streamOffsetsSec.some((v) => v.type === 'audio' && v.offsetSec > 0.3));
      }
      const mapped = mapTimes(
        { time: 1 },
        [{ path: '/time', kind: 'point', media: { fixed: 'clip' } }],
        p.timeMap,
      ).analysis.time;
      assert.equal(mapped, 1);
      const sourceGrab = path.join(s.dir, `${name}-source.png`);
      const proxyGrab = path.join(s.dir, `${name}-proxy.png`);
      await grabFrame(files[name], mapped, sourceGrab);
      await grabFrame(output, 1, proxyGrab);
      const means = [await imageMean(sourceGrab), await imageMean(proxyGrab)];
      if (name !== 'hdr') assert.ok(Math.abs(means[0] - means[1]) < 10, `${name}: ${means}`);
      else assert.ok(means.every(Number.isFinite));
      if (process.platform !== 'win32') assert.equal((await fs.stat(output)).mode & 0o777, 0o600);
      await assertPreparedSources(p.artifacts);
      await cleanupPrepared(s.ctx, p.runId, signal);
      await assert.rejects(() => fs.access(output));
      await fs.access(files[name]);
    });
  }

  for (const startSec of [0, 2]) {
    await t.test(
      `white flash and 1 kHz beep align within one frame: window starts ${startSec}s`,
      async () => {
        const p = await prep(files.av, {
          media: [{ path: files.av, id: 'clip', role: 'video', startSec, endSec: 4 }],
        });
        const output = p.artifacts[0].file;
        const flash = await flashTime(output);
        const beep = await beepTime(output);
        assert.ok(Math.abs(flash - beep) <= 1 / 30, `flash=${flash}, beep=${beep}`);
        assert.ok(Math.abs(flash - (3 - startSec)) <= 1 / 30, `flash=${flash}`);
        assert.ok(Math.abs(beep - (3 - startSec)) <= 1 / 30, `beep=${beep}`);
        const mapped = mapTimes(
          { t: flash },
          [{ path: '/t', kind: 'point', media: { fixed: 'clip' } }],
          p.timeMap,
        );
        assert.ok(Math.abs(mapped.analysis.t - 3) <= 1 / 30);
        const original = path.join(s.dir, `aligned-${startSec}-original.png`);
        const proxy = path.join(s.dir, `aligned-${startSec}-proxy.png`);
        await grabFrame(files.av, 3.03, original);
        await grabFrame(output, 3.03 - startSec, proxy);
        assert.ok(Math.abs((await imageMean(original)) - (await imageMean(proxy))) < 5);
        await cleanupPrepared(s.ctx, p.runId, signal);
      },
    );
  }

  await t.test('audio-v1 transcribe recipe is FLAC mono 16 kHz for audio and video inputs', async () => {
    for (const file of [files.audio, files.av, files.offset]) {
      const p = await prep(file, {
        kind: 'transcribe',
        task: undefined,
        schema: undefined,
        mediaResolution: undefined,
        media: [
          { path: file, id: 'clip', role: file === files.audio ? 'audio' : 'video', startSec: 1, endSec: 3 },
        ],
      });
      const f = await probe(p.artifacts[0].file);
      assert.equal(f.video, undefined);
      assert.equal(f.audio.codec, 'flac');
      assert.equal(f.audio.sampleRate, 16000);
      assert.equal(f.audio.channels, 1);
      assert.equal(p.timeMap.clip.recipe, 'audio-v1');
      assert.equal(p.timeMap.clip.windowStartSec, 1);
      const mapped = mapTimes(
        { words: [{ start_s: 0.5 }] },
        [{ path: '/words/*/start_s', kind: 'point', media: { fixed: 'clip' } }],
        p.timeMap,
      );
      assert.equal(mapped.analysis.words[0].start_s, 1.5);
      assert.ok(Math.abs(f.durationSec - 2) <= 0.064);
      await cleanupPrepared(s.ctx, p.runId, signal);
    }
  });

  await t.test(
    'aborting a real FFmpeg job joins its process and permits cleanup under a fresh controller',
    async () => {
      const request = await validateRequest(
        {
          ...s.request,
          meta: {},
          mediaResolution: 'high',
          media: [{ id: 'clip', path: files.cfr, role: 'video', startSec: 0, endSec: 4 }],
        },
        { testMode: false },
      );
      const sourceFacts = await mediaFacts(request);
      const runId = 'cancel-media-job1';
      const record = await claim(s.ctx, runId, request);
      const controller = new AbortController();
      const pending = prepare(request, s.ctx, runId, controller.signal, sourceFacts);
      const expectedFailure = assert.rejects(() => pending, /cancel-media/);
      await eventually(async () => {
        await fs.access(path.join(record.dir, 'media', 'clip.mp4'));
        return true;
      });
      controller.abort(new Error('cancel-media'));
      await expectedFailure;
      await cleanupPrepared(s.ctx, runId, new AbortController().signal);
      await assert.rejects(() => fs.access(path.join(record.dir, 'media')));
    },
  );

  await t.test('contact sheets fall back when drawtext is missing or fails', async () => {
    const file = path.join(s.dir, 'fallback-source.png');
    await grabFrame(files.cfr, 1, file);
    for (const mode of ['missing', 'failed']) {
      const runId = `sheet-fallback-${mode}`;
      const record = await claim(s.ctx, runId, { kind: 'frames', privacy: 'client' });
      const result = await createContactSheet(
        s.ctx,
        record.dir,
        [file],
        [1],
        { filters: { drawtext: mode === 'failed' } },
        signal,
        { fontFile: path.join(s.dir, 'missing-font.ttf') },
      );
      assert.equal(result.labelled, false);
      await fs.access(result.file);
    }
  });

  await t.test(
    'failed invariant persists measured diagnostics and cleanup removes failed proxy',
    async () => {
      const request = await validateRequest(
        {
          ...s.request,
          meta: {},
          media: [{ id: 'clip', path: files.cfr, role: 'video', startSec: 0, endSec: 4 }],
        },
        { testMode: false },
      );
      const sourceFacts = await mediaFacts(request);
      sourceFacts.clip.windowSec = 2; // Simulate an invariant disagreement between planner and encoder.
      const runId = 'invariant-failure1';
      const record = await claim(s.ctx, runId, request);
      await assert.rejects(() => prepare(request, s.ctx, runId, signal, sourceFacts), {
        kind: 'prep_invariant',
      });
      const measured = await readJson(path.join(record.dir, 'invariant-clip.json'));
      assert.equal(measured.ok, false);
      assert.ok(measured.durationErrorSec > 1.9);
      await cleanupPrepared(s.ctx, runId, signal);
      await assert.rejects(() => fs.access(path.join(record.dir, 'media')));
    },
  );

  await t.test(
    'real API plan-only, Files generation, cleanup and cached rerun without an encode',
    async () => {
      const fake = await fakeGemini();
      t.after(() => fake.close());
      const env = {
        ...s.env,
        ULTRAGEMINI_BACKEND: 'api',
        ULTRAGEMINI_API_BASE_URL: fake.url,
        ULTRAGEMINI_TRANSPORT: 'files',
        ULTRAGEMINI_TEST_POLL_MS: '10',
      };
      const request = { ...s.request, meta: {}, media: [{ id: 'clip', role: 'video', path: files.cfr }] };
      const file = await s.save(request);
      const before = await fs.readdir(path.join(s.ctx.dir, 'runs'));
      const planned = await cli(['run', '--request', file, '--plan-only'], { env, cwd: s.projectRoot });
      assert.equal(planned.code, 0, planned.stdout);
      assert.equal(planned.json.media[0].durationSec, 4);
      assert.ok(planned.json.deadlineSec >= 130);
      assert.deepEqual(await fs.readdir(path.join(s.ctx.dir, 'runs')), before);
      const run = await cli(['run', '--request', file], { env, cwd: s.projectRoot });
      assert.equal(run.code, 0, run.stdout);
      assert.equal(run.json.provenance.media[0].remoteDeleted, true);
      assert.equal(fake.state.files.size, 0);
      assert.equal(run.json.provenance.attempts, 1);
      assert.equal(run.json.provenance.cleanup.completed, true);
      const dir = path.join(s.ctx.dir, 'runs', run.json.runId);
      assert.equal((await readJson(path.join(dir, 'invariant-clip.json'))).ok, true);
      assert.equal((await readJson(path.join(dir, 'time-map.json'))).clip.recipe, 'video-v1');
      await assert.rejects(() => fs.access(path.join(dir, 'media')));
      assert.ok((await readJson(path.join(dir, 'prepared.json'))).length);
      const hit = await cli(['run', '--request', file], { env, cwd: s.projectRoot });
      assert.equal(hit.code, 0, hit.stdout);
      assert.equal(hit.json.provenance.cache.hit, true);
      const hitDir = path.join(s.ctx.dir, 'runs', hit.json.runId);
      await assert.rejects(() => fs.access(path.join(hitDir, 'invariant-clip.json')));
      await assert.rejects(() => fs.access(path.join(hitDir, 'prepared.json')));
    },
  );

  await t.test(
    'prep retains local proxies, uses no privacy gate or ledger, and gc honours retention',
    async () => {
      const request = {
        ...s.request,
        privacy: 'client',
        meta: {},
        media: [{ id: 'clip', role: 'video', path: files.cfr }],
      };
      const file = await s.save(request);
      const before = await fs.readFile(path.join(s.ctx.dir, 'ledger.jsonl'), 'utf8');
      const result = await s.cli(['prep', '--request', file, '--project-root', s.projectRoot]);
      assert.equal(result.code, 0, result.stdout);
      const full = result.json.paged ? await readJson(result.json.paged.file) : result.json;
      assert.equal(full.invariants.clip.ok, true);
      await fs.access(full.proxies[0].file);
      assert.equal((await s.cli(['gc'])).code, 0);
      await fs.access(full.proxies[0].file);
      assert.equal(await fs.readFile(path.join(s.ctx.dir, 'ledger.jsonl'), 'utf8'), before);
    },
  );

  await t.test('frames command: source PNGs and labelled contact sheet on Romanian paths', async () => {
    const args = ['frames', '--media', files.cfr, '--at', '0,1,2.5', '--project-root', s.projectRoot];
    for (const options of [[], ['--sheet']]) {
      const result = await s.cli([...args, ...options]);
      assert.equal(result.code, 0, result.stdout);
      const full = result.json.paged ? await readJson(result.json.paged.file) : result.json;
      assert.equal(full.files.length, 3);
      for (const entry of full.files) {
        assert.ok(entry.file.startsWith(s.ctx.root));
        await fs.access(entry.file);
        const actual = await child('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', entry.file]);
        assert.ok(JSON.parse(actual.stdout).streams[0].width <= 1280);
      }
      if (options.length) {
        const sheet = full.contactSheet;
        await fs.access(sheet.file);
        assert.equal(sheet.labelled, tools.filters.drawtext);
        assert.equal(sheet.width, 960);
        assert.equal(sheet.height, 180);
      }
    }
  });

  await t.test('inventory partial batches resume without re-encoding finished clips', async () => {
    const fake = await fakeGemini({ failMediaIds: ['m8'] });
    t.after(() => fake.close());
    const env = {
      ...s.env,
      ULTRAGEMINI_BACKEND: 'api',
      ULTRAGEMINI_API_BASE_URL: fake.url,
      ULTRAGEMINI_TEST_POLL_MS: '10',
    };
    const request = {
      projectRoot: s.projectRoot,
      kind: 'inventory',
      privacy: 'non-client',
      media: Array.from({ length: 9 }, (_, index) => ({
        id: `m${index}`,
        path: files.cfr,
        role: 'video',
        startSec: 0,
        endSec: 1,
      })),
    };
    const file = await s.save(request);
    const first = await run({ request: file, env });
    assert.equal(first.value.state, 'partial', JSON.stringify(first.value.error));
    assert.equal(first.value.result.clips.length, 8);
    for (let index = 1; index <= 2; index++) {
      await assert.rejects(() => fs.access(path.join(first.runDir, `batch-00${index}`, 'media')));
    }
    const second = await run({ request: file, env });
    assert.equal(second.value.state, 'partial');
    assert.deepEqual(
      second.value.provenance.cache.batches.map((entry) => entry.hit),
      [true, false],
    );
    await assert.rejects(() => fs.access(path.join(second.runDir, 'batch-001', 'prepared.json')));
    await assert.rejects(() => fs.access(path.join(second.runDir, 'batch-001', 'invariant-m0.json')));
    await fs.access(path.join(second.runDir, 'batch-002', 'invariant-m8.json'));
  });

  await t.test(
    'transcription uses measured tone evidence and flags hallucinated speech in measured silence',
    async () => {
      const fake = await fakeGemini({
        transcript: { text: 'tone', words: [{ text: 'tone', start_s: 0.1, end_s: 0.4 }] },
      });
      t.after(() => fake.close());
      const env = { ...s.env, ULTRAGEMINI_BACKEND: 'api', ULTRAGEMINI_API_BASE_URL: fake.url };
      const request = {
        projectRoot: s.projectRoot,
        kind: 'transcribe',
        privacy: 'non-client',
        media: [{ id: 'audio', path: files.audio, role: 'audio' }],
      };
      const response = await run({ request: await s.save(request), env });
      assert.equal(response.value.ok, true, JSON.stringify(response.value.error));
      assert.equal(response.value.result.outcome, 'words');
      assert.equal(response.value.result.words[0].inSilence, false);
      assert.equal(response.value.result.words[0].verification, 'unverified');
      const measured = await readJson(path.join(response.runDir, 'audio.json'));
      assert.ok(measured.truePeakDbfs > -50);
      const quiet = path.join(s.dir, 'measured silence.flac');
      const generated = await child('ffmpeg', [
        '-hide_banner',
        '-v',
        'error',
        '-nostdin',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=16000:cl=mono',
        '-t',
        '1',
        '-c:a',
        'flac',
        '-threads',
        '2',
        quiet,
      ]);
      assert.equal(generated.code, 0, generated.stderr);
      const silence = await run({
        request: await s.save({ ...request, media: [{ id: 'audio', path: quiet, role: 'audio' }] }),
        env,
      });
      assert.equal(silence.value.result.outcome, 'words');
      assert.equal(silence.value.result.words[0].inSilence, true);
      assert.ok(silence.value.warnings.some((warning) => warning.code === 'in_silence'));
    },
  );

  await t.test(
    'real smoke media, cuts transports, silence detection and journal reconciliation against fake',
    async () => {
      const fake = await fakeGemini();
      t.after(() => fake.close());
      const env = {
        ...s.env,
        ULTRAGEMINI_BACKEND: 'api',
        ULTRAGEMINI_API_BASE_URL: fake.url,
        ULTRAGEMINI_TEST_POLL_MS: '10',
      };
      const result = await cli(['doctor', '--smoke'], { env, cwd: s.projectRoot });
      assert.equal(result.code, 0, result.stdout);
      const full = result.json.paged ? await readJson(result.json.paged.file) : result.json;
      assert.equal(full.cases.length, 5);
      assert.equal(
        full.cases.find((item) => item.name === 'silent_transcription').detail.outcome,
        'no_speech_confirmed',
      );
      assert.equal(fake.state.files.size, 0);
    },
  );

  await t.test('low-resolution recipe is 854 long side and rejects a source changed before use', async () => {
    const p = await prep(files.cfr, { mediaResolution: 'low' });
    assert.equal(Math.max(...p.timeMap.clip.prepIdentity.geometry), 854);
    await fs.utimes(files.cfr, new Date(), new Date(Date.now() + 2000));
    await assert.rejects(() => assertPreparedSources(p.artifacts), { kind: 'source_changed' });
    await cleanupPrepared(s.ctx, p.runId, signal);
  });
});
