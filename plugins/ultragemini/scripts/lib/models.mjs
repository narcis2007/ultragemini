export const MODEL_TABLE_DATE = '2026-10-15';
const vision = (kinds, thinking, maxOutput = 65536, defaultThinking = 'medium') => ({
  endpoint: 'generateContent',
  kinds,
  context: 1048576,
  maxOutput,
  defaultOutput: 8192,
  thinking,
  defaultThinking,
});
export const MODELS = {
  'gemini-3.5-flash-lite': vision(['watch', 'inventory'], ['minimal', 'low', 'medium', 'high'], 65536, 'low'),
  'gemini-3.6-flash': vision(['watch', 'inventory', 'critique'], ['low', 'medium', 'high']),
  'gemini-3.8-flash': vision(['watch', 'inventory', 'critique'], ['low', 'medium', 'high']),
  'gemini-4-argon': vision(['watch', 'critique'], ['low', 'medium', 'high'], 32768, 'high'),
  'gemini-3.5-transcribe': {
    endpoint: 'interactions',
    kinds: ['transcribe'],
    context: 98304,
    maxOutput: null,
    defaultOutput: null,
    thinking: [],
    defaultThinking: null,
  },
};
/** Resolve generation defaults from kind, preset and model. */
export function defaults(kind, preset, model) {
  const id =
      model ??
      (kind === 'transcribe'
        ? 'gemini-3.5-transcribe'
        : kind === 'critique'
          ? 'gemini-4-argon'
          : 'gemini-3.8-flash'),
    m = MODELS[id];
  return {
    model: id,
    fps: kind === 'critique' || preset === 'cuts' ? 4 : 1,
    mediaResolution: kind === 'critique' || preset === 'cuts' ? 'high' : 'low',
    thinking: preset === 'cuts' ? 'low' : m?.defaultThinking,
    maxOutputTokens: kind === 'inventory' && id === 'gemini-3.8-flash' ? 16384 : m?.defaultOutput,
  };
}
