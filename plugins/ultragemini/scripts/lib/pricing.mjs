import { UGError } from './errors.mjs';
import { accountingDate } from './clock.mjs';
export const PRICE_TABLE_DATE = '2026-10-15';
export const PRICES = {
  'gemini-3.5-flash-lite': [{ from: '2026-10-15', input: 0.3, output: 2.5 }],
  'gemini-3.6-flash': [
    { from: '2026-10-15', through: '2026-12-31', input: 0.75, output: 3.75 },
    { from: '2027-01-01', input: 1.5, output: 7.5 },
  ],
  'gemini-3.8-flash': [
    { from: '2026-10-15', through: '2026-12-31', input: 0.75, output: 3.75 },
    { from: '2027-01-01', input: 1.5, output: 7.5 },
  ],
  'gemini-4-argon': [
    { from: '2026-10-15', through: '2026-11-30', input: 2, output: 10 },
    { from: '2026-12-01', input: 4, output: 20 },
  ],
  'gemini-3.5-transcribe': [{ from: '2026-10-15', input: 2, output: 12 }],
};
/** Select prices effective on the request's UTC date. */
export function price(model, date = accountingDate()) {
  const day = date.slice(0, 10),
    p = [...(Object.hasOwn(PRICES, model) ? PRICES[model] : [])]
      .reverse()
      .find((p) => p.from <= day && (!p.through || p.through >= day));
  if (!p) {
    throw new UGError('unknown_price', 'no effective price for model under budget', 2);
  }
  return p;
}
/** Estimate cost without treating absent counters as zero. */
export function estimate(model, usage, date) {
  const p = price(model, date);
  return usage.inputTokens === null || usage.outputTokens === null || usage.toolTokens === null
    ? null
    : ((usage.inputTokens + (usage.toolTokens ?? 0)) * p.input + usage.outputTokens * p.output) / 1e6;
}
