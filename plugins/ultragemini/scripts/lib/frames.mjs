import fs from 'node:fs/promises';
import path from 'node:path';
import { child } from './doctor.mjs';
import { probe } from './probe.mjs';
import { sourceSnapshot, assertSource } from './source.mjs';
import { prepTools, freeSpace } from './prep.mjs';
import { contained, directory, remove, localPath } from './paths.mjs';
import { claim, monitor, newRunId } from './store.mjs';
import { requireThat, UGError } from './errors.mjs';
import { diagnostic } from './output.mjs';
import { writeResult } from './completion.mjs';

/** Parse 1–24 finite source timestamps. EOF itself is outside the frame presentation interval. */
export function frameTimes(value, durationSec) {
  requireThat(typeof value === 'string', 'frames requires --at T[,T...]', 'usage', 2);
  const values = value.split(',');
  requireThat(
    values.length >= 1 && values.length <= 24 && values.every((v) => /^\d+(?:\.\d+)?$/.test(v)),
    'frames needs 1–24 nonnegative timestamps',
    'usage',
    2,
  );
  const times = values.map(Number);
  requireThat(
    times.every((t) => Number.isFinite(t) && t < durationSec),
    'frame timestamps must be before the source duration',
    'invalid_request',
    2,
  );
  return times;
}

/** Accurate-seek one source frame; square-pixel PNGs have a bounded long side of 1280 pixels. */
export async function grabFrame(source, time, output, { signal, filter = '' } = {}) {
  localPath(source);
  const filters = [
    "scale='trunc(iw*sar/2)*2':'trunc(ih/2)*2'",
    'setsar=1',
    'scale=1280:1280:force_original_aspect_ratio=decrease:force_divisible_by=2',
    'setsar=1',
    ...(filter ? [filter] : []),
  ];
  const r = await child(
    'ffmpeg',
    [
      '-hide_banner',
      '-v',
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
      String(time),
      '-i',
      source,
      '-map',
      '0:v:0',
      '-frames:v',
      '1',
      '-vf',
      filters.join(','),
      '-c:v',
      'png',
      '-threads',
      '2',
      '-update',
      '1',
      output,
    ],
    { signal, timeoutMs: 60000, maxBytes: 1024 * 1024 },
  );
  requireThat(r.code === 0, 'FFmpeg frame extraction failed', 'media', 1);
  requireThat((await fs.stat(output)).size > 0, 'no frame at requested timestamp', 'media', 2);
}

async function privateFile(ctx, dir, name) {
  const file = await contained(ctx.root, dir, name);
  const h = await fs.open(file, 'wx', 0o600);
  await h.close();
  return file;
}

function escapeFilter(value) {
  return value.replaceAll('\\', '/').replaceAll(':', '\\:').replaceAll("'", "'\\''");
}

/** Find an installed font for explicit, portable FFmpeg drawtext arguments. */
export async function labelFont() {
  // No configured user string reaches the filter. An explicit font also works without Fontconfig on Windows.
  const candidates =
    process.platform === 'win32'
      ? [path.join(process.env.WINDIR ?? path.parse(process.execPath).root, 'Fonts', 'arial.ttf')]
      : ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/System/Library/Fonts/Helvetica.ttc'];
  for (const file of candidates) {
    try {
      await fs.access(file);
      return file;
    } catch {}
  }
  return null;
}

/** Build a bounded contact sheet; retry without labels when drawtext is absent or fails. */
export async function createContactSheet(ctx, dir, files, times, tools, signal, { fontFile } = {}) {
  const font = fontFile ?? (await labelFont());
  const canLabel = tools.filters.drawtext;
  const inputs = files.flatMap((file) => ['-threads', '2', '-protocol_whitelist', 'file,pipe', '-i', file]);
  const columns = Math.min(4, files.length);
  const rows = Math.ceil(files.length / columns);
  const build = (labels) => {
    const graph = files.map((_, i) => {
      const draw = labels
        ? `,drawtext=${font ? `fontfile='${escapeFilter(font)}':` : ''}` +
          `text='${times[i].toFixed(3)} s':fontsize=18:fontcolor=white:box=1:boxcolor=black@0.8:x=6:y=h-th-6`
        : '';
      return (
        `[${i}:v]scale=320:180:force_original_aspect_ratio=decrease,` +
        `pad=320:180:(ow-iw)/2:(oh-ih)/2${draw}[tile${i}]`
      );
    });
    const positions = files.map((_, i) => `${(i % columns) * 320}_${Math.floor(i / columns) * 180}`);
    if (files.length === 1) {
      graph.push('[tile0]null[out]');
    } else {
      graph.push(
        files.map((_, i) => `[tile${i}]`).join('') +
          `xstack=inputs=${files.length}:layout=${positions.join('|')}:fill=black[out]`,
      );
    }
    return graph.join(';');
  };
  const output = await privateFile(ctx, dir, 'contact-sheet.png');
  const render = (labels) =>
    child(
      'ffmpeg',
      [
        '-hide_banner',
        '-v',
        'error',
        '-nostdin',
        '-y',
        '-filter_complex_threads',
        '2',
        ...inputs,
        '-filter_complex',
        build(labels),
        '-map',
        '[out]',
        '-frames:v',
        '1',
        '-c:v',
        'png',
        '-threads',
        '2',
        '-update',
        '1',
        output,
      ],
      { signal, timeoutMs: 60000, maxBytes: 1024 * 1024 },
    );
  let result = await render(canLabel);
  let labelled = canLabel && result.code === 0;
  if (result.code !== 0 && canLabel) {
    result = await render(false);
  }
  requireThat(result.code === 0, 'contact sheet generation failed', 'media', 1);
  return { file: output, labelled, width: columns * 320, height: rows * 180 };
}

/** Persist an offline frame run so frames share normal run retention, leases and targeted deletion. */
export async function frames(ctx, { media, at, sheet: makeSheet, projectRoot }) {
  localPath(media);
  localPath(projectRoot);
  requireThat(typeof media === 'string' && media.length > 0, 'frames requires --media FILE', 'usage', 2);
  const source = path.resolve(projectRoot, media);
  const snapshot = await sourceSnapshot(source);
  const sourceFacts = await probe(source);
  requireThat(sourceFacts.video, 'frames requires a video stream', 'media', 2);
  const times = frameTimes(at, sourceFacts.durationSec);
  const request = { kind: 'frames', privacy: 'client' };
  const runId = newRunId();
  const record = await claim(ctx, runId, request);
  diagnostic(`runId: ${runId}`);
  const controller = new AbortController();
  const watcher = monitor(ctx, record, controller);
  const timer = setTimeout(
    () => controller.abort(new UGError('timeout', 'frames deadline exceeded')),
    600000,
  );
  const warnings = [];
  let value;
  let failure;
  try {
    await watcher.update({ phase: 'prepare' });
    const dir = await directory(ctx.root, record.dir, 'frames');
    warnings.push(...(await freeSpace(dir, times.length * 1280 * 1280 * 4 * 2)));
    const files = [];
    for (const [index, time] of times.entries()) {
      controller.signal.throwIfAborted();
      await assertSource(source, snapshot);
      const output = await privateFile(ctx, dir, `frame-${String(index + 1).padStart(2, '0')}.png`);
      await grabFrame(source, time, output, { signal: controller.signal });
      files.push(output);
    }
    let contactSheet;
    if (makeSheet) {
      contactSheet = await createContactSheet(
        ctx,
        dir,
        files,
        times,
        await prepTools(controller.signal),
        controller.signal,
      );
      if (!contactSheet.labelled) {
        warnings.push({
          code: 'frame_labels_unavailable',
          detail: 'contact sheet has no labels; drawtext is missing or failed',
        });
      }
    }
    await assertSource(source, snapshot);
    controller.signal.throwIfAborted();
    value = {
      ultragemini: 1,
      runnerVersion: '0.1.0',
      ok: true,
      state: 'done',
      runId,
      kind: 'frames',
      files: files.map((file, i) => ({ file, sourceTimeSec: times[i] })),
      contactSheet,
      warnings,
      provenance: { policy: { projectId: ctx.policy.projectId, privacy: 'client' }, source: sourceFacts },
    };
  } catch (error) {
    failure = controller.signal.aborted ? controller.signal.reason : error;
    await remove(ctx.root, await contained(ctx.root, record.dir, 'frames'));
    value = {
      ultragemini: 1,
      runnerVersion: '0.1.0',
      ok: false,
      state: failure.kind === 'cancelled' ? 'cancelled' : failure.kind === 'timeout' ? 'timeout' : 'failed',
      runId,
      kind: 'frames',
      error: { kind: failure.kind ?? 'media', message: failure.message, retryable: false },
      provenance: { policy: { projectId: ctx.policy.projectId, privacy: 'client' } },
      warnings,
    };
  } finally {
    clearTimeout(timer);
    await watcher.stop();
  }
  await writeResult(ctx, record.dir, value, record.status.invocationId);
  await ctx.write(path.join(record.dir, 'status.json'), {
    ...record.status,
    phase: 'cleanup',
    state: value.state,
  });
  return { value, exitCode: failure?.exitCode ?? (failure ? 1 : 0), runDir: record.dir, write: ctx.write };
}
