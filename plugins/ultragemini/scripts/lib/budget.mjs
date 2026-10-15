import { estimate, price } from './pricing.mjs';
import { ledgerEvent, readLedger, totals } from './ledger.mjs';

/** Bound an attempt's input plus output reserve using the effective dated prices. */
export function reservation(request, inputTokens, minutes, date) {
  price(request.model, date);
  return request.kind === 'transcribe'
    ? minutes * 0.005 * 3
    : estimate(request.model, { inputTokens, outputTokens: request.maxOutputTokens, toolTokens: 0 }, date);
}
/** Reserve before sending; settle, release or retain uncertain cost after sending. */
export function budget(ctx, request, runId, date = new Date().toISOString()) {
  const base = { runId, model: request.model, privacy: request.privacy, batch: 0 };
  return {
    reserve: (attempt, usd) =>
      ledgerEvent(
        ctx,
        { ...base, attempt, type: 'reserve', usd },
        {
          perRun: Math.min(request.maxCostUsd ?? Infinity, ctx.policy.budgets.perRunUsd),
          perDay: ctx.policy.budgets.perDayUsd,
        },
      ),
    outcome: (attempt, type, usd, usage) => ledgerEvent(ctx, { ...base, attempt, type, usd, usage }),
    snapshot: async () => totals(await readLedger(ctx), { runId }),
    cost: (usage) => estimate(request.model, usage, date),
  };
}
