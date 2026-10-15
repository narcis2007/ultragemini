import fs from 'node:fs/promises';
import path from 'node:path';
import { child, parseCapabilities } from './doctor.mjs';
import { probe, ratio } from './probe.mjs';
import { hashSource, assertSource } from './source.mjs';
import { runDir } from './store.mjs';
import { directory, contained, remove } from './paths.mjs';
import { requireThat, UGError } from './errors.mjs';

export const PROXY_LIMIT = 2_000_000_000;
export const RUN_PROXY_LIMIT = 6_000_000_000;
const GIB = 1024 ** 3;
const HDR_FILTER = [
  'zscale=t=linear:npl=100',
  'format=gbrpf32le',
  'zscale=p=bt709',
  'tonemap=hable:desat=0',
  'zscale=t=bt709:m=bt709:r=tv',
  'format=yuv420p',
].join(',');

/** Inspect installed FFmpeg capabilities once per preparation, with no global mutable cache. */
export async function prepTools(signal) {
  const v = await child('ffmpeg', ['-hide_banner', '-version'], { signal });
  const f = await child('ffmpeg', ['-hide_banner', '-filters'], { signal });
  requireThat(v.code === 0 && f.code === 0, 'FFmpeg unavailable', 'environment', 4);
  return {
    version: v.stdout.split(/\r?\n/)[0],
    filters: parseCapabilities(f.stdout + f.stderr, ['zscale', 'tonemap', 'drawtext']),
  };
}

/** Resolve deterministic square-pixel geometry and filters; no PTS reset is used. */
export function recipe(request, facts, tools) {
  const audioOnly = request.kind === 'transcribe' || request.mediaRole === 'audio';
  if (audioOnly) {
    requireThat(facts.audio, 'audio recipe requires an audio stream', 'media', 2);
    return {
      id: 'audio-v1',
      extension: 'flac',
      filters: 'aresample=first_pts=0',
      geometry: null,
      fps: null,
      audio: { sampleRate: 16000, channels: 1, codec: 'flac' },
      encoders: ['flac'],
    };
  }
  requireThat(facts.video, 'video recipe requires a video stream', 'media', 2);
  if (facts.hdr && !(tools.filters.zscale && tools.filters.tonemap)) {
    throw new UGError('environment', 'hdr_unsupported: FFmpeg requires zscale and tonemap', 4);
  }
  const longSide = request.mediaResolution === 'high' ? 1280 : 854;
  const dar = facts.displayAspectRatio;
  requireThat(Number.isFinite(dar) && dar > 0, 'invalid source display aspect ratio', 'media', 2);
  const even = (value) => Math.max(2, Math.round(value / 2) * 2);
  const geometry = dar >= 1 ? [longSide, even(longSide / dar)] : [even(longSide * dar), longSide];
  const fps = Math.min(facts.video.fps || 30, 30);
  const filters = [
    ...(facts.hdr ? [HDR_FILTER] : []),
    "scale='trunc(iw*sar/2)*2':'trunc(ih/2)*2'",
    'setsar=1',
    `scale=${geometry[0]}:${geometry[1]}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
    'setsar=1',
    `fps=${fps}:start_time=0`,
    'format=yuv420p',
  ].join(',');
  return {
    id: 'video-v1',
    extension: 'mp4',
    filters,
    geometry,
    fps,
    crf: request.mediaResolution === 'high' ? 23 : 28,
    audio: facts.audio ? { sampleRate: 48000, channels: 1, codec: 'aac', bitrate: 96000 } : null,
    audioFilters: facts.audio ? 'aresample=async=1:first_pts=0' : null,
    encoders: facts.audio ? ['libx264', 'aac'] : ['libx264'],
  };
}

/** Estimate scratch needs conservatively from uncompressed frames/audio, capped at allowed output sizes. */
export function preparedEstimate(spec, seconds) {
  const rawPerSec = spec.geometry ? spec.geometry[0] * spec.geometry[1] * 1.5 * spec.fps + 96000 : 16000 * 2;
  return Math.min(PROXY_LIMIT, Math.ceil(rawPerSec * seconds + 1024 * 1024));
}

/** Require twice the estimated prepared bytes plus 1 GiB; Node <18.15 reports a warning. */
export async function freeSpace(dir, estimatedBytes, statfs = fs.statfs) {
  if (typeof statfs !== 'function') {
    return [{ code: 'free_space_unknown', detail: 'statfs unavailable; scratch free space was not checked' }];
  }
  let st;
  try {
    st = await statfs(dir);
  } catch (e) {
    if (!['ENOSYS', 'ENOTSUP', 'ENOSUP'].includes(e.code)) {
      throw e;
    }
    return [{ code: 'free_space_unknown', detail: 'filesystem does not support free-space checks' }];
  }
  requireThat(
    Number(st.bavail) * Number(st.bsize) >= 2 * estimatedBytes + GIB,
    'scratch volume has insufficient free space',
    'environment',
    4,
  );
  return [];
}

/** Check actual prepared byte bounds after every item. */
export function preparedBounds(bytes, total) {
  requireThat(
    bytes <= PROXY_LIMIT && total <= RUN_PROXY_LIMIT,
    'prepared media exceeds item or run byte limit',
    'too_large',
    2,
  );
}

/** Measure timeline, geometry and encoding assertions using proxy facts. */
export function invariant(source, proxy, spec, windowSec) {
  const tolerance = Math.max(
    spec.fps ? 1 / spec.fps : 0,
    spec.audio ? 1024 / spec.audio.sampleRate : 0,
    0.02,
  );
  const starts = [proxy.video, proxy.audio].filter(Boolean).map((s) => s.startTimeSec);
  const aspectError = spec.geometry ? Math.abs(proxy.displayAspectRatio / source.displayAspectRatio - 1) : 0;
  const measured = {
    windowSec,
    durationSec: proxy.durationSec,
    durationErrorSec: Math.abs(proxy.durationSec - windowSec),
    streamStartsSec: starts,
    toleranceSec: tolerance,
    aspectRelativeError: aspectError,
    audioVideoStartDeltaSec: starts.length > 1 ? Math.abs(starts[0] - starts[1]) : 0,
    geometry: proxy.video ? [proxy.video.width, proxy.video.height] : null,
    sampleAspectRatio: proxy.video?.sampleAspectRatio ?? null,
  };
  const videoOk =
    !spec.geometry ||
    (proxy.video?.codec === 'h264' &&
      proxy.video.width % 2 === 0 &&
      proxy.video.height % 2 === 0 &&
      Math.max(proxy.video.width, proxy.video.height) === Math.max(...spec.geometry) &&
      ratio(proxy.video.sampleAspectRatio) === 1 &&
      aspectError <= 0.01);
  const audioOk =
    !spec.audio ||
    (proxy.audio?.codec === spec.audio.codec &&
      proxy.audio.sampleRate === spec.audio.sampleRate &&
      proxy.audio.channels === 1);
  return {
    ok:
      videoOk &&
      audioOk &&
      measured.durationErrorSec <= tolerance + 1e-6 &&
      starts.every((t) => Math.abs(t) <= tolerance + 1e-6) &&
      measured.audioVideoStartDeltaSec <= tolerance + 1e-6,
    ...measured,
  };
}

/** Build argv for accurate input seeking with stream alignment preserved. */
export function prepArgs(media, source, spec, output) {
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
    '-filter_threads',
    '2',
    '-protocol_whitelist',
    'file,pipe',
    '-threads',
    '2',
    '-ss',
    String(media.startSec),
    '-i',
    media.path,
    '-t',
    String(media.endSec - media.startSec),
  ];
  if (spec.geometry) {
    args.push(
      '-map',
      `0:${source.video.index}`,
      '-vf',
      spec.filters,
      '-c:v',
      'libx264',
      '-crf',
      String(spec.crf),
      '-preset',
      'fast',
      '-bf',
      '0',
      '-threads',
      '2',
      '-pix_fmt',
      'yuv420p',
    );
    if (spec.audio) {
      args.push(
        '-map',
        `0:${source.audio.index}`,
        '-af',
        spec.audioFilters,
        '-c:a',
        'aac',
        '-b:a',
        '96k',
        '-ar',
        '48000',
        '-ac',
        '1',
      );
    } else {
      args.push('-an');
    }
    args.push('-movflags', '+faststart');
  } else {
    args.push(
      '-map',
      `0:${source.audio.index}`,
      '-vn',
      '-af',
      spec.filters,
      '-c:a',
      'flac',
      '-ar',
      '16000',
      '-ac',
      '1',
      '-threads',
      '2',
    );
  }
  args.push('-map_metadata', '-1', '-avoid_negative_ts', 'make_zero', '-fs', String(PROXY_LIMIT + 1), output);
  return args;
}

/** Resolve the exact deterministic recipe identity before encoding any source bytes. */
export function prepIdentity(spec, tools) {
  return {
    recipe: spec.id,
    filters: spec.filters,
    audioFilters: spec.audioFilters ?? null,
    geometry: spec.geometry,
    fps: spec.fps,
    audio: spec.audio,
    ffmpeg: tools.version,
    encoders: spec.encoders,
    crf: spec.crf ?? null,
  };
}

/** Probe facts are supplied by the planner; identify hashes sources and resolves recipes without encoding. */
export async function identify(request, ctx, runId, signal, sourceFacts) {
  const tools = await prepTools(signal);
  const specs = request.media.map((m) => recipe({ ...request, mediaRole: m.role }, sourceFacts[m.id], tools));
  const timeMap = {};
  const sources = [];
  for (const [i, media] of request.media.entries()) {
    const hashed = await hashSource(media.path, media, signal);
    sources.push({ sourcePath: media.path, snapshot: hashed.snapshot });
    const source = sourceFacts[media.id];
    timeMap[media.id] = {
      sourceSha256: hashed.sha256,
      windowStartSec: media.startSec,
      windowEndSec: media.endSec,
      slowdownFactor: 1,
      sourceStartOffsetSec: source.sourceStartOffsetSec,
      streamOffsetsSec: source.streams.map((s) => ({ index: s.index, type: s.type, offsetSec: s.offsetSec })),
      proxyDurationSec: source.windowSec,
      proxyVideoFps: specs[i].fps ?? undefined,
      audioSampleRate: specs[i].audio?.sampleRate,
      recipe: specs[i].id,
      prepIdentity: prepIdentity(specs[i], tools),
    };
  }
  return { timeMap, sourceFacts, specs, sources, tools };
}

/** Encode only on a cache miss. Measured proxy facts never change the deterministic cache identity. */
export async function encode(request, ctx, runId, signal, identified) {
  const dir = await runDir(ctx, runId);
  const mediaDir = await directory(ctx.root, dir, 'media');
  const { specs, sourceFacts, sources } = identified;
  const timeMap = JSON.parse(JSON.stringify(identified.timeMap));
  const estimated = specs.reduce(
    (sum, spec, i) => sum + preparedEstimate(spec, sourceFacts[request.media[i].id].windowSec),
    0,
  );
  const warnings = await freeSpace(mediaDir, Math.min(estimated, RUN_PROXY_LIMIT));
  const artifacts = [];
  let total = 0;
  for (const [index, media] of request.media.entries()) {
    signal?.throwIfAborted();
    const source = sourceFacts[media.id];
    const spec = specs[index];
    await assertSource(media.path, sources[index].snapshot);
    const file = await contained(ctx.root, mediaDir, `${media.id}.${spec.extension}`);
    const handle = await fs.open(file, 'wx', 0o600);
    await handle.close();
    const result = await child('ffmpeg', prepArgs(media, source, spec, file), {
      signal,
      timeoutMs: 1800000,
      maxBytes: 1024 * 1024,
    });
    await assertSource(media.path, sources[index].snapshot);
    requireThat(result.code === 0, 'FFmpeg preparation failed', 'media', 1);
    const bytes = (await fs.stat(file)).size;
    total += bytes;
    preparedBounds(bytes, total);
    const proxy = await probe(file, { signal });
    const measured = invariant(source, proxy, spec, source.windowSec);
    await ctx.write(path.join(dir, `invariant-${media.id}.json`), measured);
    if (!measured.ok) {
      throw new UGError('prep_invariant', 'proxy failed media invariants', 1, { details: measured });
    }
    timeMap[media.id] = {
      ...timeMap[media.id],
      proxyDurationSec: proxy.durationSec,
      proxyVideoFps: spec.fps ?? undefined,
      audioSampleRate: proxy.audio?.sampleRate,
      videoTimeBase: proxy.video?.timeBase ?? null,
      audioTimeBase: proxy.audio?.timeBase ?? null,
      measuredGeometry: measured.geometry,
      preparedSha256: (await hashSource(file, undefined, signal)).sha256,
    };
    artifacts.push({
      id: media.id,
      file,
      bytes,
      mimeType: spec.geometry ? 'video/mp4' : 'audio/flac',
      sourcePath: media.path,
      snapshot: sources[index].snapshot,
    });
    await ctx.write(path.join(dir, 'time-map.json'), timeMap);
  }
  await ctx.write(path.join(dir, 'prepared.json'), artifacts);
  await assertPreparedSources(artifacts);
  return { timeMap, sourceFacts, artifacts, warnings };
}

/** Convenience API for callers that explicitly want identification and encoding together. */
export async function prepare(request, ctx, runId, signal, sourceFacts) {
  return encode(request, ctx, runId, signal, await identify(request, ctx, runId, signal, sourceFacts));
}

/** Recheck sources immediately before any prepared bytes would be used. */
export async function assertPreparedSources(artifacts) {
  for (const artifact of artifacts) {
    await assertSource(artifact.sourcePath, artifact.snapshot);
  }
}

/** Remove only the generated scratch directory; never consume persisted source paths as deletion targets. */
export async function cleanupPrepared(ctx, runId, signal) {
  signal?.throwIfAborted();
  const dir = await runDir(ctx, runId);
  await remove(ctx.root, await contained(ctx.root, dir, 'media'));
  if (!ctx.artifactDir) {
    // Recovery derives scratch paths from our bounded directory names, never from a persisted manifest.
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') {
        return [];
      }
      throw error;
    });
    for (const entry of entries) {
      const match = /^batch-(\d{3})$/.exec(entry.name);
      if (!match || Number(match[1]) < 1 || Number(match[1]) > 200) {
        continue;
      }
      requireThat(!entry.isSymbolicLink(), 'refusing batch scratch symlink', 'path', 2);
      if (entry.isDirectory()) {
        signal?.throwIfAborted();
        await remove(ctx.root, await contained(ctx.root, dir, entry.name, 'media'));
      }
    }
  }
  return { completed: true, freshController: !signal?.aborted };
}
