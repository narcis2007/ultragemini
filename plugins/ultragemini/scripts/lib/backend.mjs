import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { requireThat, number, UGError } from './errors.mjs';
import { classify } from './classify.mjs';
import { generateUsage, interactionUsage } from './usage.mjs';
import { intent, records, transition } from './journal.mjs';
import { mediaFacts } from './probe.mjs';
import { prepare, cleanupPrepared } from './prep.mjs';

/** Test-only echo, or an explicitly unavailable production API implementation. */
export function backend(env = process.env) {
  const name = env.ULTRAGEMINI_BACKEND ?? 'api';
  requireThat(
    name === 'api' || (name === 'echo' && env.ULTRAGEMINI_TEST_MODE === '1'),
    'echo backend requires ULTRAGEMINI_TEST_MODE=1',
  );
  return name === 'echo' ? echo : api;
}
const api = {
  name: 'api',
  async prepare(request, ctx, runId, keyId, signal, sourceFacts) {
    return prepare(request, ctx, runId, signal, sourceFacts ?? (await mediaFacts(request, { signal })));
  },
  async generate() {
    throw new UGError('not_implemented', 'API backend arrives in milestone 3');
  },
  async cleanup(request, ctx, runId, signal) {
    return cleanupPrepared(ctx, runId, signal);
  },
};
/** Obtain real read-only source facts, or deterministic test-backend facts. */
export async function facts(request, { testMode = false, signal } = {}) {
  if (!testMode) {
    return mediaFacts(request, { signal });
  }
  const out = {};
  for (const m of request.media) {
    signal?.throwIfAborted();
    if (testMode) {
      out[m.id] = {
        durationSec: request.meta.echoMedia?.[m.id]?.durationSec ?? m.endSec ?? 10,
        width: 1920,
        height: 1080,
        decodeFactor: 0.3,
        ...request.meta.echoMedia?.[m.id],
      };
    }
    const f = out[m.id];
    number(f.durationSec, 0.001, Number.MAX_SAFE_INTEGER, 'media duration');
    requireThat(
      m.startSec < f.durationSec && (m.endSec ?? f.durationSec) <= f.durationSec,
      'window exceeds source',
    );
    m.endSec ??= f.durationSec;
    f.windowSec = m.endSec - m.startSec;
  }
  return out;
}
const echo = {
  name: 'echo',
  async prepare(request, ctx, runId, keyId, signal) {
    const sourceFacts = await facts(request, { testMode: true, signal }),
      timeMap = {};
    for (const m of request.media) {
      const handle = await fs.open(m.path, 'r');
      let sha;
      try {
        const before = await handle.stat();
        requireThat(
          before.size === m.size && before.mtimeMs === m.mtimeMs,
          'source changed before hashing',
          'source_changed',
          1,
        );
        const hash = createHash('sha256');
        for await (const data of handle.createReadStream({ autoClose: false, signal })) {
          hash.update(data);
        }
        sha = hash.digest('hex');
        const after = await handle.stat(),
          current = await fs.stat(m.path);
        requireThat(
          [after, current].every(
            (s) => s.size === before.size && s.mtimeMs === before.mtimeMs && s.ino === before.ino,
          ),
          'source changed while hashing',
          'source_changed',
          1,
        );
      } finally {
        await handle.close();
      }
      timeMap[m.id] = {
        sourceSha256: sha,
        windowStartSec: m.startSec,
        windowEndSec: m.endSec,
        slowdownFactor: 1,
        sourceStartOffsetSec: 0,
        proxyDurationSec: sourceFacts[m.id].windowSec,
        proxyVideoFps: 30,
        audioSampleRate: 48000,
        recipe: 'echo-v1',
        prepIdentity: {
          recipe: 'echo-v1',
          filters: 'identity',
          geometry: [1920, 1080],
          fps: 30,
          audio: '48000-mono',
          ffmpeg: 'test-only',
          encoders: ['echo'],
        },
        ...request.meta.echoTimeMap?.[m.id],
      };
      const t = timeMap[m.id];
      for (const k of ['windowStartSec', 'windowEndSec', 'proxyDurationSec']) {
        number(t[k], 0, Number.MAX_SAFE_INTEGER, k);
      }
      requireThat(
        t.windowStartSec === m.startSec &&
          t.windowEndSec === m.endSec &&
          t.proxyDurationSec > 0 &&
          t.slowdownFactor === 1,
        'invalid echo time map',
      );
    }
    return { timeMap, sourceFacts };
  },
  async generate(request, { signal, attempt, sent }) {
    const m = request.meta;
    for (const k of ['echoDelayMs', 'echoCleanupDelayMs', 'echoBackoffMs']) {
      if (m[k] !== undefined) {
        number(m[k], 0, 60000, k);
      }
    }
    signal.throwIfAborted();
    if (!m.echoBeforeSend) {
      sent();
    }
    try {
      await pause(m.echoDelayMs ?? 0, undefined, { signal });
    } catch {
      throw signal.reason;
    }
    signal.throwIfAborted();
    if (m.echoBeforeSend) {
      sent();
    }
    const failure = m.echoFailures?.[attempt - 1];
    if (failure) {
      const c = classify(failure);
      throw new UGError(c.kind, failure.message ?? c.message, c.kind === 'cancelled' ? 5 : 1, {
        ...c,
        certainNoBill: Number.isInteger(failure.status) && failure.status >= 400,
        details: m.echoDetailsChars
          ? 'x'.repeat(number(m.echoDetailsChars, 0, 1048576, 'echoDetailsChars', true))
          : undefined,
      });
    }
    let analysis = m.echoResult ?? {};
    if (m.echoResultChars) {
      analysis = { text: 'x'.repeat(number(m.echoResultChars, 1, 65536, 'echoResultChars', true)) };
    }
    requireThat(
      Buffer.byteLength(JSON.stringify(analysis)) <= 4 * 1024 * 1024,
      'provider response exceeds cap',
      'provider_output',
      1,
    );
    const raw = m.echoMissingUsage
      ? {}
      : (m.echoUsage ??
        (request.kind === 'transcribe'
          ? { total_input_tokens: 100, total_output_tokens: 10, total_thought_tokens: 0 }
          : {
              promptTokenCount: 100,
              candidatesTokenCount: 10,
              thoughtsTokenCount: 0,
              toolUsePromptTokenCount: 0,
            }));
    return {
      analysis,
      usage: request.kind === 'transcribe' ? interactionUsage(raw) : generateUsage(raw),
      modelVersion: 'echo-v1',
    };
  },
  async upload(request, ctx, runId, keyId) {
    if (request.meta.echoUpload) {
      const r = await intent(ctx, { runId, keyId, bytes: 1 });
      await transition(ctx, r.uploadId, 'created', 'files/echo');
    }
  },
  async cleanup(request, ctx, runId, signal) {
    signal.throwIfAborted();
    await pause(request.meta.echoCleanupDelayMs ?? 0, undefined, { signal });
    for (const r of await records(ctx)) {
      if (r.runId === runId && r.state !== 'deleted') {
        await transition(ctx, r.uploadId, 'deleted');
      }
    }
    return { freshController: !signal.aborted, completed: true };
  },
};
