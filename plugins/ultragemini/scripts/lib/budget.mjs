import { estimate, price } from './pricing.mjs';
import { ledgerEvent, readLedger, totals } from './ledger.mjs';
import { UGError } from './errors.mjs';
import { accountingDate } from './clock.mjs';

/** Bound an attempt's input plus output reserve using the effective dated prices. */
export function reservation(request, inputTokens, minutes, date) {
  price(request.model, date);
  return request.kind === 'transcribe'
    ? minutes * 0.005 * 3
    : estimate(request.model, { inputTokens, outputTokens: request.maxOutputTokens, toolTokens: 0 }, date);
}
/** Reserve before sending; settle, release or retain uncertain cost after sending. */
export function budget(ctx, request, runId, date = accountingDate(ctx.env), batch = 0) {
  const invocationId = ctx.invocationId;
  const base = { runId, invocationId, model: request.model, privacy: request.privacy, batch };
  return {
    async fit(usd) {
      const events = await readLedger(ctx);
      const run = totals(events, { runId, invocationId }).totalUsd;
      const day = totals(events, { day: accountingDate(ctx.env).slice(0, 10) }).totalUsd;
      if (
        run + usd > Math.min(request.maxCostUsd ?? Infinity, ctx.policy.budgets.perRunUsd) + 1e-12 ||
        day + usd > ctx.policy.budgets.perDayUsd + 1e-12
      ) {
        throw new UGError('budget', 'planning estimate exceeds run or UTC daily budget', 3);
      }
    },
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
    snapshot: async () => totals(await readLedger(ctx), { runId, invocationId }),
    cost: (usage) =>
      estimate(
        request.model,
        request.kind === 'transcribe'
          ? {
              ...usage,
              outputTokens:
                usage.outputTokens === null || usage.thinkingTokens === null
                  ? null
                  : usage.outputTokens + usage.thinkingTokens,
            }
          : usage,
        date,
      ),
  };
}
