import fs from 'node:fs/promises';
import path from 'node:path';
import { hashSource, assertSource } from './source.mjs';
import { contained, directory } from './paths.mjs';
import { runDir } from './store.mjs';
import { requireThat } from './errors.mjs';

/** Recognize the strictly test-only media passthrough. */
export function passthrough(env = process.env) {
  const mode = env.ULTRAGEMINI_PREP;
  requireThat(mode === undefined || mode === '' || mode === 'passthrough', 'unknown preparation mode');
  requireThat(
    mode !== 'passthrough' || env.ULTRAGEMINI_TEST_MODE === '1',
    'passthrough preparation requires test mode',
    'policy',
    3,
  );
  return mode === 'passthrough';
}

/** Hash small fixture bytes without requiring FFmpeg; identities are separate from real recipes. */
export async function identifyPassthrough(request, signal, sourceFacts) {
  const timeMap = {},
    sources = [];
  for (const media of request.media) {
    requireThat(media.size <= 32 * 1024 * 1024, 'test fixture exceeds passthrough bound');
    const hash = await hashSource(media.path, media, signal);
    sources.push({ sourcePath: media.path, snapshot: hash.snapshot });
    timeMap[media.id] = {
      sourceSha256: hash.sha256,
      windowStartSec: media.startSec,
      windowEndSec: media.endSec,
      slowdownFactor: 1,
      sourceStartOffsetSec: 0,
      proxyDurationSec: sourceFacts[media.id].windowSec,
      proxyVideoFps: 30,
      audioSampleRate: 16000,
      recipe: 'test-passthrough-v1',
      prepIdentity: { recipe: 'test-passthrough-v1', ffmpeg: 'none', fps: 30 },
    };
  }
  return { sources, timeMap, sourceFacts };
}

/** Copy fixture bytes into a contained private proxy so all REST transport paths are genuine. */
export async function encodePassthrough(request, ctx, runId, identified, signal) {
  const dir = await runDir(ctx, runId);
  const mediaDir = await directory(await contained(ctx.root, dir, 'media'));
  const artifacts = [];
  for (const [index, media] of request.media.entries()) {
    signal.throwIfAborted();
    const source = identified.sources[index];
    await assertSource(media.path, source.snapshot);
    const file = await contained(
      ctx.root,
      mediaDir,
      `proxy-${index}.${request.kind === 'transcribe' ? 'flac' : 'mp4'}`,
    );
    await fs.copyFile(media.path, file, fs.constants.COPYFILE_EXCL);
    await fs.chmod(file, 0o600);
    artifacts.push({
      id: media.id,
      file,
      bytes: media.size,
      mimeType: request.kind === 'transcribe' ? 'audio/flac' : 'video/mp4',
      ...source,
    });
  }
  const prepared = { timeMap: identified.timeMap, artifacts, warnings: [] };
  await ctx.write(path.join(dir, 'time-map.json'), prepared.timeMap);
  await ctx.write(path.join(dir, 'prepared.json'), prepared);
  return prepared;
}
