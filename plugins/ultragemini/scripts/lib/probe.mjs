import path from 'node:path';
import { child } from './doctor.mjs';
import { requireThat, UGError } from './errors.mjs';

const finite = (value) => value !== undefined && value !== 'N/A' && Number.isFinite(Number(value));
const numeric = (value, fallback = null) => (finite(value) ? Number(value) : fallback);

/** Decode ffprobe rational fields, including its colon-separated aspect ratios. */
export function ratio(value, fallback = null) {
  if (typeof value !== 'string') {
    return fallback;
  }
  const parts = value.split(/[/:]/).map(Number);
  return parts.length === 2 && parts.every(Number.isFinite) && parts[1] !== 0
    ? parts[0] / parts[1]
    : fallback;
}

function taggedDuration(value) {
  const match = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(value ?? '');
  return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : null;
}

/** Normalize bounded ffprobe JSON to the source timeline defined in Appendix A10. */
export function probeFacts(raw, frameTimes = []) {
  const origin = numeric(raw.format?.start_time, 0);
  const streams = (raw.streams ?? []).map((s) => {
    const start = numeric(s.start_time, origin);
    const sideData = s.side_data_list ?? [];
    const rotation = numeric(
      sideData.find((d) => d.rotation !== undefined)?.rotation,
      numeric(s.tags?.rotate, 0),
    );
    return {
      index: s.index,
      type: s.codec_type,
      codec: s.codec_name,
      startTimeSec: start,
      offsetSec: start - origin,
      durationSec: numeric(s.duration),
      taggedEndSec: taggedDuration(s.tags?.DURATION),
      timeBase: s.time_base ?? null,
      avgFrameRate: s.avg_frame_rate ?? null,
      rFrameRate: s.r_frame_rate ?? null,
      fps: ratio(s.avg_frame_rate, ratio(s.r_frame_rate)),
      rotation: ((rotation % 360) + 360) % 360,
      sideData,
      width: numeric(s.width),
      height: numeric(s.height),
      sampleAspectRatio: s.sample_aspect_ratio ?? null,
      displayAspectRatio: s.display_aspect_ratio ?? null,
      pixelFormat: s.pix_fmt ?? null,
      colorTransfer: s.color_transfer ?? null,
      colorPrimaries: s.color_primaries ?? null,
      colorSpace: s.color_space ?? null,
      sampleRate: numeric(s.sample_rate),
      channels: numeric(s.channels),
    };
  });
  const video = streams.find((s) => s.type === 'video');
  const audio = streams.find((s) => s.type === 'audio');
  const relevant = streams.filter((s) => s === video || s === audio);
  const ends = relevant
    .map((s) =>
      s.durationSec === null
        ? s.taggedEndSec === null
          ? null
          : s.taggedEndSec - origin
        : s.offsetSec + s.durationSec,
    )
    .filter((v) => v !== null && v > 0);
  const durationSec = ends.length ? Math.max(...ends) : numeric(raw.format?.duration);
  requireThat(durationSec > 0 && Number.isFinite(durationSec), 'media has no finite duration', 'media', 2);
  requireThat(video || audio, 'media contains no video or audio', 'media', 2);
  const intervals = frameTimes
    .slice(1)
    .map((t, i) => t - frameTimes[i])
    .filter((v) => v > 0);
  const vfr = Boolean(
    video &&
    (Math.abs(ratio(video.avgFrameRate, 0) - ratio(video.rFrameRate, 0)) > 0.001 ||
      (intervals.length > 1 && Math.max(...intervals) - Math.min(...intervals) > 0.001)),
  );
  const rotated = video && Math.round(video.rotation / 90) % 2 === 1;
  const unrotatedDar = video
    ? ratio(video.displayAspectRatio, (video.width / video.height) * ratio(video.sampleAspectRatio, 1))
    : null;
  const hdr = ['smpte2084', 'arib-std-b67'].includes(video?.colorTransfer);
  const pixels = (video?.width ?? 0) * (video?.height ?? 0);
  return {
    format: {
      name: raw.format?.format_name,
      startTimeSec: origin,
      durationSec: numeric(raw.format?.duration),
    },
    sourceStartOffsetSec: origin,
    durationSec,
    streams,
    video,
    audio,
    hasAudio: Boolean(audio),
    hdr,
    vfr,
    displayAspectRatio: rotated ? 1 / unrotatedDar : unrotatedDar,
    width: rotated ? video.height : video?.width,
    height: rotated ? video.width : video?.height,
    decodeFactor:
      pixels > 3840 * 2160 || (video?.codec === 'hevc' && video.pixelFormat?.includes('10'))
        ? 3
        : pixels > 1920 * 1080
          ? 1
          : 0.3,
    sampledFrameTimesSec: frameTimes,
  };
}

async function probeJson(args, options) {
  const r = await child(
    'ffprobe',
    [
      '-v',
      'error',
      '-threads',
      '2',
      '-protocol_whitelist',
      'file,pipe',
      ...args,
      '-of',
      'json',
      options.file,
    ],
    { timeoutMs: options.timeoutMs ?? 20000, maxBytes: 1024 * 1024, signal: options.signal },
  );
  if (r.code !== 0) {
    throw new UGError('media', 'ffprobe could not read the media', 2);
  }
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new UGError('media', 'ffprobe returned invalid JSON', 2);
  }
}

/** Probe local media with bounded output and a bounded first-video-frame sample for VFR detection. */
export async function probe(file, { signal, timeoutMs, sampleFrames = true } = {}) {
  const options = { file: path.resolve(file), signal, timeoutMs };
  const raw = await probeJson(['-show_format', '-show_streams'], options);
  let times = [];
  if (sampleFrames && raw.streams?.some((s) => s.codec_type === 'video')) {
    const frames = await probeJson(
      [
        '-select_streams',
        'v:0',
        '-read_intervals',
        '%+#120',
        '-show_frames',
        '-show_entries',
        'frame=best_effort_timestamp_time',
      ],
      options,
    );
    times = (frames.frames ?? []).map((f) => numeric(f.best_effort_timestamp_time)).filter((t) => t !== null);
  }
  return probeFacts(raw, times);
}

/** Resolve request windows from real source facts; no output files are created. */
export async function mediaFacts(request, { signal } = {}) {
  const out = {};
  for (const media of request.media) {
    signal?.throwIfAborted();
    const facts = await probe(media.path, { signal });
    requireThat(media.role !== 'video' || facts.video, 'video role requires a video stream', 'media', 2);
    requireThat(media.role !== 'audio' || facts.audio, 'audio role requires an audio stream', 'media', 2);
    const end = media.endSec ?? facts.durationSec;
    requireThat(media.startSec < end && end <= facts.durationSec + 1e-6, 'window exceeds source duration');
    media.endSec = Math.min(end, facts.durationSec);
    out[media.id] = { ...facts, windowSec: media.endSec - media.startSec };
  }
  return out;
}
