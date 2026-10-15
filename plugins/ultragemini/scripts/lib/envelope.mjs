import { zeroUsage } from './usage.mjs';
import { redact } from './output.mjs';
export const RUNNER_VERSION = '0.1.0';
/** Build a new invocation envelope; cached envelopes are never reused. */
export function envelope(
  r = {},
  runId,
  policy,
  {
    result,
    invocationId,
    timeMap = {},
    usage = zeroUsage(),
    cachedUsage = null,
    cost = { settledUsd: 0, uncertainUsd: 0 },
    cache = { hit: false },
    attempts = 0,
    started = Date.now(),
    warnings = [],
    modelVersion,
    error,
    mediaTransports = {},
  } = {},
) {
  const cancelled = error?.kind === 'cancelled',
    refused = error?.exitCode === 3;
  return {
    ultragemini: 1,
    runnerVersion: RUNNER_VERSION,
    ...(runId ? { runId } : {}),
    ...(invocationId ? { invocationId } : {}),
    label: r.label ?? '',
    meta: r.meta ?? {},
    kind: r.kind,
    preset: r.preset,
    ok: !error,
    state: error
      ? cancelled
        ? 'cancelled'
        : refused
          ? 'refused'
          : error.kind === 'timeout'
            ? 'timeout'
            : 'failed'
      : 'done',
    ...(error
      ? {
          error: {
            kind: error.kind ?? 'execution',
            retryable: error.retryable ?? false,
            message: redact(error.message).slice(0, 500),
            provider: error.provider ?? {},
          },
        }
      : { result }),
    warnings,
    timeMap,
    provenance: {
      model: r.model,
      modelVersion,
      fps: r.fps,
      mediaResolution: r.mediaResolution,
      thinking: r.thinking,
      samplingIntervalSec: r.fps ? 1 / r.fps : null,
      timestampResolutionSec: r.kind === 'transcribe' ? 0.1 : 1,
      accuracy: 'unverified',
      media: (r.media ?? []).map((m) => ({
        id: m.id,
        sha256: timeMap[m.id]?.sourceSha256,
        window: [m.startSec, m.endSec],
        recipe: timeMap[m.id]?.recipe,
        preparedSha256: timeMap[m.id]?.preparedSha256,
        proxyDurationSec: timeMap[m.id]?.proxyDurationSec,
        geometry: timeMap[m.id]?.measuredGeometry,
        videoTimeBase: timeMap[m.id]?.videoTimeBase,
        audioTimeBase: timeMap[m.id]?.audioTimeBase,
        transport: cache.hit ? null : (mediaTransports[m.id] ?? null),
        ...(!cache.hit && mediaTransports[m.id] === 'file' ? { remoteDeleted: false } : {}),
      })),
      cache,
      attempts,
      durationMs: Date.now() - started,
      policy: { projectId: policy?.projectId, privacy: r.privacy, billing: 'operator-declared' },
      usage,
      cachedUsage,
      costUsd: {
        estimated: cost.settledUsd,
        uncertain: cost.uncertainUsd,
        priceTable: '2026-10-15',
        note: 'estimate, not a billing limit',
      },
    },
  };
}
