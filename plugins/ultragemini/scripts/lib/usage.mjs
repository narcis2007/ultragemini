const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const counters = ['inputTokens', 'outputTokens', 'thinkingTokens', 'toolTokens', 'cachedInputTokens'];
const object = (raw) => (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {});
const optionalCount = (raw, key) => (Object.hasOwn(raw, key) ? count(raw[key]) : 0);

/** Normalize generateContent counters; thinking is included in billable output once. */
export function generateUsage(raw = {}) {
  raw = object(raw);
  const inputTokens = count(raw.promptTokenCount);
  if (inputTokens === null) {
    return finish(unknownUsage(), raw);
  }
  const candidates = optionalCount(raw, 'candidatesTokenCount');
  const thinkingTokens = optionalCount(raw, 'thoughtsTokenCount');
  const toolTokens = optionalCount(raw, 'toolUsePromptTokenCount');
  if (!consistent(raw, 'totalTokenCount', [inputTokens, candidates, thinkingTokens, toolTokens])) {
    return finish(unknownUsage(), raw);
  }
  return finish(
    {
      inputTokens,
      outputTokens:
        candidates === null || thinkingTokens === null ? null : count(candidates + thinkingTokens),
      thinkingTokens,
      toolTokens,
      cachedInputTokens: optionalCount(raw, 'cachedContentTokenCount'),
    },
    raw,
  );
}
/** Normalize Interactions counters, preserving the separate thought counter. */
export function interactionUsage(raw = {}) {
  raw = object(raw);
  const inputTokens = count(raw.total_input_tokens);
  const outputTokens = optionalCount(raw, 'total_output_tokens');
  const thinkingTokens = optionalCount(raw, 'total_thought_tokens');
  const toolTokens = optionalCount(raw, 'total_tool_use_tokens');
  if (
    inputTokens === null ||
    !consistent(raw, 'total_tokens', [inputTokens, outputTokens, thinkingTokens, toolTokens])
  ) {
    return finish(unknownUsage(), raw);
  }
  return finish(
    {
      inputTokens,
      outputTokens,
      thinkingTokens,
      toolTokens,
      cachedInputTokens: optionalCount(raw, 'total_cached_tokens'),
    },
    raw,
  );
}
function consistent(raw, key, values) {
  return (
    !Object.hasOwn(raw, key) ||
    (count(raw[key]) !== null &&
      !values.includes(null) &&
      raw[key] === count(values.reduce((a, b) => a + b, 0)))
  );
}
function finish(values, raw) {
  return { ...values, unknown: counters.filter((k) => values[k] === null), raw };
}
/** Explicit zero newly incurred usage, used only on cache hits or before attempts. */
export function zeroUsage() {
  return finish(Object.fromEntries(counters.map((key) => [key, 0])), {});
}
/** Usage cannot be established for a delivered attempt without counters. */
export function unknownUsage() {
  return finish(Object.fromEntries(counters.map((key) => [key, null])), {});
}
/** Sum attempts; an unknown contributing counter keeps the total unknown. */
export function sumUsage(values) {
  const out = zeroUsage();
  for (const k of counters) {
    out[k] = values.some((v) => v[k] === null || v[k] === undefined)
      ? null
      : count(values.reduce((s, v) => s + v[k], 0));
  }
  out.unknown = Object.keys(out).filter((k) => out[k] === null);
  out.raw = values.map((v) => v.raw);
  return out;
}
