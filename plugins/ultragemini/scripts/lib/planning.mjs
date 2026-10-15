import { MODELS } from './models.mjs';
import { reservation } from './budget.mjs';
import { requireThat } from './errors.mjs';

/** Compute bounded deadlines, workload limits and conservative token/cost estimates. */
export function plan(request, facts, date) {
  const seconds = Object.values(facts).reduce((s, f) => s + f.windowSec, 0),
    minutes = seconds / 60;
  requireThat(
    minutes <= (request.kind === 'inventory' ? 600 : request.kind === 'transcribe' ? 28 : 60),
    'media duration exceeds kind limit',
    'too_long',
    2,
  );
  if (request.kind === 'inventory') {
    requireThat(
      Object.values(facts).every((f) => f.windowSec <= 600),
      'inventory item exceeds 10 minutes; use windows',
      'too_long',
      2,
    );
  }
  const tokens = Math.ceil(
    seconds *
      ((request.kind === 'transcribe' ? 0 : request.mediaResolution === 'high' ? 300 : 100) *
        (request.fps ?? 1) +
        32) +
      (Buffer.byteLength(request.task) +
        Buffer.byteLength(JSON.stringify(request.schema ?? {})) +
        Buffer.byteLength(request.rubric ?? '')) /
        3,
  );
  requireThat(
    tokens + (request.maxOutputTokens ?? 0) <= 0.8 * MODELS[request.model].context,
    'input exceeds model context capacity',
    'too_large',
    2,
  );
  const batches =
    request.kind === 'inventory'
      ? Math.max(1, Math.ceil(request.media.length / 8), Math.ceil(minutes / 6))
      : 1;
  const base = { watch: 120, critique: 180, inventory: 120 * batches, transcribe: 90 }[request.kind],
    prep =
      10 +
      request.media.reduce(
        (s, m) => s + (5 * m.size) / 1024 ** 3 + facts[m.id].windowSec * facts[m.id].decodeFactor,
        0,
      );
  const computed = Math.max(
      60,
      Math.min(1800, Math.ceil(base + prep + minutes * (request.kind === 'transcribe' ? 20 : 30))),
    ),
    deadlineSec = request.timeoutSec ?? computed,
    warnings = [];
  if (deadlineSec < computed) {
    warnings.push({ code: 'deadline_tight', detail: 'requested timeout is below computed deadline' });
  }
  const high = reservation(request, tokens, minutes, date);
  return {
    deadlineSec,
    cleanupSec: 60,
    foreground: deadlineSec + 90 <= 540,
    batches,
    estimatedCostUsd: { low: 0, high },
    warnings,
    inputTokens: tokens,
    minutes,
  };
}
