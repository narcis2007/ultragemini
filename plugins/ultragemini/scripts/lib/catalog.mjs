import { MODELS } from './models.mjs';
import { pages, restClient } from './rest.mjs';

/** Inspect public model capabilities and Files permission without sending media or prompts. */
export async function catalog(policy, options = {}) {
  const client = restClient(policy, options);
  const models = await pages(client, '/v1beta/models', 'models', 1000);
  const required = ['gemini-3.8-flash', 'gemini-4-argon', 'gemini-3.5-transcribe'];
  const checks = Object.entries(MODELS).map(([id, expected]) => {
    const model = models.find((m) => m.name === 'models/' + id);
    return {
      id,
      required: required.includes(id),
      present: Boolean(model),
      supported: Boolean(
        model &&
        (expected.endpoint === 'interactions' ||
          model.supportedGenerationMethods?.includes('generateContent')),
      ),
      outputTokenLimit: model?.outputTokenLimit,
      expectedOutputTokenLimit: expected.maxOutput,
      limitMismatch: Boolean(
        model && expected.maxOutput !== null && model.outputTokenLimit !== expected.maxOutput,
      ),
    };
  });
  await client.request('/v1beta/files', { query: new URLSearchParams({ pageSize: '1' }) });
  const ok = checks.filter((item) => item.required).every((item) => item.present && item.supported);
  return {
    ok,
    models: checks,
    filesReadable: true,
    modelCallMade: false,
    ...(!ok
      ? { error: { kind: 'model', retryable: false, message: 'required models are unavailable' } }
      : {}),
  };
}
