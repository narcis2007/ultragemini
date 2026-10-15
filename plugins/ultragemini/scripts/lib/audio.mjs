import { child } from './doctor.mjs';
import { requireThat, number } from './errors.mjs';

/** Parse deterministic proxy-local silence intervals and the whole-window EBU true peak. */
export function audioMeasurements(stderr, durationSec) {
  const silences = [];
  let start;
  for (const match of stderr.matchAll(/silence_(start|end):\s*([-+\d.eE]+)/g)) {
    const value = Math.max(0, Math.min(durationSec, Number(match[2])));
    if (match[1] === 'start') {
      start = value;
    } else if (start !== undefined) {
      silences.push({ start_s: start, end_s: value });
      start = undefined;
    }
  }
  if (start !== undefined) {
    silences.push({ start_s: start, end_s: durationSec });
  }
  const peak = /True peak:\s*Peak:\s*(-inf|[-+\d.]+)\s*dBFS/i.exec(stderr)?.[1];
  requireThat(peak !== undefined, 'FFmpeg did not report true peak', 'media', 1);
  const truePeakDbfs = peak === '-inf' ? '-inf' : Number(peak);
  requireThat(truePeakDbfs === '-inf' || Number.isFinite(truePeakDbfs), 'invalid true peak', 'media', 1);
  return { truePeakDbfs, silences };
}

/** Measure speech-risk evidence locally; the synthetic seam is available only to the test passthrough. */
export async function measureAudio(file, durationSec, signal, synthetic) {
  if (synthetic) {
    const value = { truePeakDbfs: -10, silences: [], ...synthetic };
    requireThat(
      value.truePeakDbfs === '-inf' || Number.isFinite(value.truePeakDbfs),
      'invalid test true peak',
    );
    requireThat(Array.isArray(value.silences) && value.silences.length <= 2000, 'invalid test silences');
    for (const silence of value.silences) {
      number(silence.start_s, 0, durationSec, 'silence start');
      number(silence.end_s, silence.start_s, durationSec, 'silence end');
    }
    return value;
  }
  const result = await child(
    'ffmpeg',
    [
      '-hide_banner',
      '-nostdin',
      '-nostats',
      '-loglevel',
      'info',
      '-threads',
      '2',
      '-i',
      file,
      '-vn',
      '-af',
      'silencedetect=noise=-40dB:d=0.3,ebur128=peak=true:framelog=verbose',
      '-f',
      'null',
      '-',
    ],
    { signal, timeoutMs: 1800000, maxBytes: 1024 * 1024 },
  );
  requireThat(result.code === 0, 'FFmpeg audio measurement failed', 'media', 1);
  return audioMeasurements(result.stderr, durationSec);
}
