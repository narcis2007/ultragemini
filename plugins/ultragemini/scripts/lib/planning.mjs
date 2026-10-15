import { MODELS } from './models.mjs';
import { reservation } from './budget.mjs';
import { requireThat } from './errors.mjs';
import { inputEstimate } from './estimate.mjs';
import { makeBatches } from './batch.mjs';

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
      'inventory item exceeds 10 minutes; pass startSec and endSec windows',
      'too_long',
      2,
    );
  }
  const groups = request.kind === 'inventory' ? makeBatches(request, facts) : [request.media];
  const estimates = groups.map((media) => inputEstimate({ ...request, media }, facts));
  const tokens = estimates.reduce((sum, count) => sum + count, 0);
  requireThat(
    estimates.every((count) => count + (request.maxOutputTokens ?? 0) <= 0.8 * MODELS[request.model].context),
    'input exceeds model context capacity',
    'too_large',
    2,
  );
  const batches = groups.length;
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
  const high = groups.reduce(
    (sum, media, index) =>
      sum +
      reservation(
        request,
        estimates[index],
        media.reduce((n, item) => n + facts[item.id].windowSec, 0) / 60,
        date,
      ),
    0,
  );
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
