import path from 'node:path';
import assert from 'node:assert/strict';
import { child } from '../plugins/ultragemini/scripts/lib/doctor.mjs';

/** Run a small deterministic FFmpeg fixture job with bounded threads and output. */
export async function ffmpeg(args) {
  const r = await child(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-filter_threads',
      '2',
      '-filter_complex_threads',
      '2',
      ...args,
    ],
    { timeoutMs: 60000, maxBytes: 1024 * 1024 },
  );
  assert.equal(r.code, 0, r.stderr);
}

/** Fixtures stay below six seconds and 1280 pixels; nothing is saved in the repository. */
export async function fixtures(dir) {
  const files = Object.fromEntries(
    ['cfr', 'vfr', 'pts', 'rotated', 'sar', 'hdr', 'offset', 'av', 'audio'].map((name) => [
      name,
      path.join(dir, `${name} ă î ș ț.${name === 'audio' ? 'flac' : 'mp4'}`),
    ]),
  );
  const video = ['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=4'];
  const encode = ['-c:v', 'libx264', '-threads', '2', '-bf', '0', '-pix_fmt', 'yuv420p'];
  await ffmpeg([...video, ...encode, files.cfr]);
  await ffmpeg([
    ...video,
    '-vf',
    "select='lt(t,2)+not(mod(n,3))+eq(n,119)'",
    '-fps_mode',
    'vfr',
    ...encode,
    files.vfr,
  ]);
  await ffmpeg([...video, '-output_ts_offset', '5', ...encode, files.pts]);
  await ffmpeg([
    '-display_rotation',
    '90',
    '-i',
    files.cfr,
    '-map',
    '0:v:0',
    '-c',
    'copy',
    files.rotated,
  ]);
  await ffmpeg([...video, '-vf', 'setsar=2/1', ...encode, files.sar]);
  await ffmpeg([
    ...video,
    '-vf',
    'format=yuv420p10le',
    '-c:v',
    'libx264',
    '-threads',
    '2',
    '-bf',
    '0',
    '-pix_fmt',
    'yuv420p10le',
    '-x264-params',
    'colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc',
    '-color_trc',
    'smpte2084',
    '-color_primaries',
    'bt2020',
    '-colorspace',
    'bt2020nc',
    files.hdr,
  ]);
  const flash = [
    '-f',
    'lavfi',
    '-i',
    "color=c=black:s=320x180:r=30:d=4,drawbox=w=iw:h=ih:color=white:t=fill:enable='between(t,3,3.1)'",
  ];
  const beep = (start, duration) =>
    `aevalsrc=exprs='if(between(t,${start},${start + 0.1}),0.5*sin(2*PI*1000*t),0)':s=48000:d=${duration}`;
  await ffmpeg([
    ...flash,
    '-f',
    'lavfi',
    '-i',
    beep(3, 4),
    ...encode,
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    '-ar',
    '48000',
    '-t',
    '4',
    files.av,
  ]);
  await ffmpeg([
    ...flash,
    '-itsoffset',
    '0.4',
    '-f',
    'lavfi',
    '-i',
    beep(2.6, 3.6),
    ...encode,
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    '-ar',
    '48000',
    '-t',
    '4',
    files.offset,
  ]);
  await ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=1000:sample_rate=48000:duration=4',
    '-c:a',
    'flac',
    '-threads',
    '2',
    files.audio,
  ]);
  return files;
}

/** Read the first bright-frame presentation time using deterministic luma analysis. */
export async function flashTime(file) {
  const r = await child(
    'ffmpeg',
    [
      '-hide_banner',
      '-v',
      'info',
      '-nostdin',
      '-threads',
      '2',
      '-i',
      file,
      '-map',
      '0:v:0',
      '-vf',
      'scale=32:32,signalstats,metadata=print:key=lavfi.signalstats.YAVG',
      '-an',
      '-f',
      'null',
      '-',
    ],
    { timeoutMs: 30000, maxBytes: 1024 * 1024 },
  );
  assert.equal(r.code, 0, r.stderr);
  let time;
  for (const line of r.stderr.split(/\r?\n/)) {
    const pts = /pts_time:([\d.-]+)/.exec(line);
    if (pts) time = Number(pts[1]);
    const luma = /lavfi.signalstats.YAVG=([\d.]+)/.exec(line);
    if (luma && Number(luma[1]) > 200) return time;
  }
  throw new Error('flash was not detected');
}

/** Read beep onset using silence ending at the first audible samples. */
export async function beepTime(file) {
  const r = await child(
    'ffmpeg',
    [
      '-hide_banner',
      '-v',
      'info',
      '-nostdin',
      '-threads',
      '2',
      '-i',
      file,
      '-map',
      '0:a:0',
      '-af',
      'silencedetect=noise=-30dB:d=0.05',
      '-vn',
      '-f',
      'null',
      '-',
    ],
    { timeoutMs: 30000, maxBytes: 1024 * 1024 },
  );
  assert.equal(r.code, 0, r.stderr);
  const match = /silence_end: ([\d.]+)/.exec(r.stderr);
  assert.ok(match, r.stderr);
  return Number(match[1]);
}

/** Compare grabs by deterministic luma statistics, avoiding model-based assertions. */
export async function imageMean(file) {
  const r = await child(
    'ffmpeg',
    [
      '-hide_banner',
      '-v',
      'info',
      '-nostdin',
      '-threads',
      '2',
      '-i',
      file,
      '-vf',
      'scale=32:32,signalstats,metadata=print:key=lavfi.signalstats.YAVG',
      '-frames:v',
      '1',
      '-f',
      'null',
      '-',
    ],
    { timeoutMs: 10000, maxBytes: 1024 * 1024 },
  );
  assert.equal(r.code, 0, r.stderr);
  const value = /lavfi.signalstats.YAVG=([\d.]+)/.exec(r.stderr);
  assert.ok(value, r.stderr);
  return Number(value[1]);
}
