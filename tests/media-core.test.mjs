import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setup, walk } from './helpers.mjs';
import { probeFacts, ratio } from '../plugins/ultragemini/scripts/lib/probe.mjs';
import {
  recipe,
  freeSpace,
  preparedBounds,
  preparedEstimate,
  invariant,
} from '../plugins/ultragemini/scripts/lib/prep.mjs';
import { hashSource, assertSource } from '../plugins/ultragemini/scripts/lib/source.mjs';
import { frameTimes } from '../plugins/ultragemini/scripts/lib/frames.mjs';
import { child } from '../plugins/ultragemini/scripts/lib/doctor.mjs';

const raw = {
  format: { start_time: '5', duration: '9', format_name: 'mov' },
  streams: [
    {
      index: 0,
      codec_type: 'video',
      codec_name: 'h264',
      start_time: '5',
      duration: '4',
      time_base: '1/15360',
      width: 320,
      height: 180,
      sample_aspect_ratio: '2:1',
      avg_frame_rate: '30/1',
      r_frame_rate: '30/1',
      pix_fmt: 'yuv420p',
      side_data_list: [{ rotation: 90 }],
    },
    {
      index: 1,
      codec_type: 'audio',
      codec_name: 'aac',
      start_time: '5.2',
      duration: '3.8',
      time_base: '1/48000',
      sample_rate: '48000',
      channels: 1,
    },
  ],
};

test('probe normalization records origin, offsets, rotation, SAR, rates, VFR, HDR and duration', () => {
  const f = probeFacts(raw, [5, 5.033333, 5.1]);
  assert.equal(f.durationSec, 4);
  assert.equal(f.sourceStartOffsetSec, 5);
  assert.ok(Math.abs(f.audio.offsetSec - 0.2) < 1e-9);
  assert.equal(f.video.timeBase, '1/15360');
  assert.equal(f.video.rotation, 90);
  assert.equal(f.video.sampleAspectRatio, '2:1');
  assert.equal(f.vfr, true);
  assert.equal(f.hasAudio, true);
  assert.ok(Math.abs(f.displayAspectRatio - 180 / 640) < 1e-9);
  assert.equal(ratio('0/0'), null);
  assert.equal(ratio('4:3'), 4 / 3);
  for (const color_transfer of ['smpte2084', 'arib-std-b67']) {
    assert.equal(probeFacts({ ...raw, streams: [{ ...raw.streams[0], color_transfer }] }).hdr, true);
  }
  assert.equal(probeFacts({ ...raw, streams: [{ ...raw.streams[0], avg_frame_rate: '24/1' }] }).vfr, true);
  assert.throws(() => probeFacts({ streams: [], format: {} }));
});

test('deterministic recipes preserve PTS and bind exact geometry, audio and HDR requirements', () => {
  const facts = probeFacts(raw);
  const tools = { filters: { zscale: true, tonemap: true } };
  const high = recipe({ kind: 'watch', mediaResolution: 'high' }, facts, tools);
  assert.equal(Math.max(...high.geometry), 1280);
  assert.equal(high.crf, 23);
  assert.ok(high.geometry.every((n) => n % 2 === 0));
  assert.ok(high.filters.includes('setsar=1'));
  assert.ok(!high.filters.includes('setpts'));
  assert.equal(high.audioFilters, 'aresample=async=1:first_pts=0');
  assert.equal(high.audio.bitrate, 96000);
  const low = recipe({ kind: 'watch', mediaResolution: 'low' }, facts, tools);
  assert.equal(Math.max(...low.geometry), 854);
  assert.equal(low.crf, 28);
  const audio = recipe({ kind: 'transcribe' }, facts, tools);
  assert.equal(audio.id, 'audio-v1');
  assert.equal(audio.audio.sampleRate, 16000);
  assert.equal(audio.filters, 'aresample=first_pts=0');
  assert.throws(
    () => recipe({ kind: 'watch' }, { ...facts, hdr: true }, { filters: {} }),
    (error) => error.kind === 'environment' && error.message.includes('hdr_unsupported'),
  );
  assert.ok(recipe({ kind: 'watch' }, { ...facts, hdr: true }, tools).filters.includes('tonemap=hable'));
  assert.ok(preparedEstimate(high, 4) > 0);
});

test('proxy sizes and free-space checks enforce exact decimal GB and Node 18 fallback', async () => {
  preparedBounds(2_000_000_000, 6_000_000_000);
  assert.throws(() => preparedBounds(2_000_000_001, 6_000_000_000), { kind: 'too_large' });
  assert.throws(() => preparedBounds(2_000_000_000, 6_000_000_001), { kind: 'too_large' });
  const needed = 2 * 1000 + 1024 ** 3;
  assert.deepEqual(await freeSpace('.', 1000, async () => ({ bavail: needed, bsize: 1 })), []);
  await assert.rejects(() => freeSpace('.', 1000, async () => ({ bavail: needed - 1, bsize: 1 })), {
    kind: 'environment',
  });
  assert.equal((await freeSpace('.', 1000, null))[0].code, 'free_space_unknown');
  assert.equal(
    (
      await freeSpace('.', 1000, async () => {
        throw Object.assign(new Error(), { code: 'ENOSYS' });
      })
    )[0].code,
    'free_space_unknown',
  );
});

test('proxy invariant reports timing and geometry failures with measured values', () => {
  const source = { displayAspectRatio: 16 / 9 };
  const spec = { fps: 30, geometry: [1280, 720], audio: { codec: 'aac', sampleRate: 48000 } };
  const proxy = {
    displayAspectRatio: 16 / 9,
    durationSec: 4.02,
    video: { codec: 'h264', width: 1280, height: 720, sampleAspectRatio: '1:1', startTimeSec: 0.02 },
    audio: { codec: 'aac', channels: 1, sampleRate: 48000, startTimeSec: 0 },
  };
  assert.equal(invariant(source, proxy, spec, 4).ok, true);
  assert.equal(invariant(source, { ...proxy, durationSec: 4.1 }, spec, 4).ok, false);
  assert.equal(invariant(source, { ...proxy, displayAspectRatio: 1 }, spec, 4).ok, false);
  assert.equal(
    invariant(source, { ...proxy, audio: { ...proxy.audio, startTimeSec: 0.2 } }, spec, 4).ok,
    false,
  );
  assert.ok(invariant(source, proxy, spec, 4).toleranceSec < 0.05);
});

test('source hashing rejects mutations and replacement by inode, with abort support', async (t) => {
  const s = await setup(t);
  const file = path.join(s.projectRoot, 'clip ț.mp4');
  const original = await hashSource(file);
  assert.match(original.sha256, /^[0-9a-f]{64}$/);
  await assertSource(file, original.snapshot);
  await fs.writeFile(file, 'changed');
  await assert.rejects(() => assertSource(file, original.snapshot), { kind: 'source_changed' });
  await assert.rejects(() => hashSource(file, original.snapshot), { kind: 'source_changed' });
  const snapshot = await hashSource(file);
  await fs.rename(file, file + '.old');
  await fs.writeFile(file, 'changed');
  await assert.rejects(() => assertSource(file, snapshot.snapshot), { kind: 'source_changed' });
  const controller = new AbortController();
  controller.abort(new Error('stop'));
  await assert.rejects(() => hashSource(file, undefined, controller.signal), /stop/);
});

test('frame timestamp grammar rejects empty, oversized, nonfinite and out-of-window values', () => {
  assert.deepEqual(frameTimes('0,1.25,3.999', 4), [0, 1.25, 3.999]);
  for (const at of ['', '0,', '-1', '4', '5', 'NaN', 'Infinity', '0.2;rm', Array(25).fill('1').join(',')]) {
    assert.throws(() => frameTimes(at, 4));
  }
});

test('bounded child helper joins cancellation/timeout before returning and caps child output', async () => {
  await assert.rejects(() => child(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeoutMs: 30 }), {
    kind: 'environment',
  });
  const controller = new AbortController();
  const promise = child(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { signal: controller.signal });
  controller.abort(new Error('cancel-child'));
  await assert.rejects(() => promise, /cancel-child/);
  await assert.rejects(
    () => child(process.execPath, ['-e', 'process.stdout.write("x".repeat(10000))'], { maxBytes: 100 }),
    { kind: 'environment' },
  );
});

test('all shipped runtime lines obey the 140-character readability gate', async () => {
  for (const file of await walk('plugins/ultragemini/scripts')) {
    if (!file.endsWith('.mjs')) continue;
    const lines = (await fs.readFile(file, 'utf8')).split(/\r?\n/);
    for (const [i, line] of lines.entries()) assert.ok(line.length <= 140, `${file}:${i + 1}`);
  }
});
