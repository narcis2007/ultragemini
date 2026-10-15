import { requireThat } from './errors.mjs';

/** Return the accounting clock; test overrides never change real deadlines or lease timers. */
export function accountingDate(env = process.env) {
  const value = env.ULTRAGEMINI_TEST_MODE === '1' ? env.ULTRAGEMINI_TEST_NOW : undefined;
  requireThat(value === undefined || Number.isFinite(Date.parse(value)), 'invalid test accounting date');
  return new Date(value === undefined ? Date.now() : value).toISOString();
}
