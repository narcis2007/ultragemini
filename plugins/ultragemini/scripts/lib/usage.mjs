const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
/** Normalize generateContent counters; thinking is included in billable output once. */
export function generateUsage(raw = {}) {
  raw = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const inputTokens = count(raw.promptTokenCount),
    candidates = count(raw.candidatesTokenCount),
    thinkingTokens = count(raw.thoughtsTokenCount),
    toolTokens = count(raw.toolUsePromptTokenCount);
  return finish(
    {
      inputTokens,
      outputTokens: candidates === null || thinkingTokens === null ? null : candidates + thinkingTokens,
      thinkingTokens,
      toolTokens,
    },
    raw,
  );
}
/** Normalize Interactions counters, preserving the separate thought counter. */
export function interactionUsage(raw = {}) {
  raw = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return finish(
    {
      inputTokens: count(raw.total_input_tokens),
      outputTokens: count(raw.total_output_tokens),
      thinkingTokens: count(raw.total_thought_tokens),
      toolTokens: 0,
    },
    raw,
  );
}
function finish(values, raw) {
  return { ...values, unknown: Object.keys(values).filter((k) => values[k] === null), raw };
}
/** Explicit zero newly incurred usage, used only on cache hits or before attempts. */
export function zeroUsage() {
  return finish({ inputTokens: 0, outputTokens: 0, thinkingTokens: 0, toolTokens: 0 }, {});
}
/** Usage cannot be established for a delivered attempt without counters. */
export function unknownUsage() {
  return finish({ inputTokens: null, outputTokens: null, thinkingTokens: null, toolTokens: null }, {});
}
/** Sum attempts; an unknown contributing counter keeps the total unknown. */
export function sumUsage(values) {
  const out = zeroUsage();
  for (const k of ['inputTokens', 'outputTokens', 'thinkingTokens', 'toolTokens']) {
    out[k] = values.some((v) => v[k] === null) ? null : values.reduce((s, v) => s + v[k], 0);
  }
  out.unknown = Object.keys(out).filter((k) => out[k] === null);
  out.raw = values.map((v) => v.raw);
  return out;
}
