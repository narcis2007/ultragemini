import { interactionUsage } from './usage.mjs';
import { classify } from './classify.mjs';
import { wait } from './rest.mjs';
import { UGError, requireThat } from './errors.mjs';

/** Serialize the Interactions transcription contract, which uses snake_case throughout. */
export function interactionBody({
  model = 'gemini-3.5-transcribe',
  language = 'ro-RO',
  data,
  uri,
  mimeType,
}) {
  requireThat(Boolean(data) !== Boolean(uri), 'audio requires exactly one transport');
  return {
    model,
    store: false,
    input: [{ type: 'audio', ...(uri ? { uri } : { data }), mime_type: mimeType }],
    generation_config: {
      transcription_config: {
        language_codes: [language],
        mode: { type: 'verbatim', timestamp_granularities: ['word'] },
      },
    },
  };
}

/** Parse completed visible output and word annotations, retaining normalized usage. */
export function parseInteraction(body) {
  const classification = classify({ body });
  if (classification) {
    throw new UGError(classification.kind, classification.message, 1, classification);
  }
  requireThat(body.status === 'completed', 'interaction is not completed', 'provider_output', 1);
  const blocks = (body.steps ?? [])
    .filter((step) => step.type === 'model_output')
    .flatMap((step) => step.content ?? [])
    .filter((block) => block.type === 'text');
  const offset = (value) => {
    const match = /^(\d+(?:\.\d+)?)s$/.exec(value ?? '');
    requireThat(match, 'invalid word offset', 'provider_output', 1);
    return Number(match[1]);
  };
  const words = blocks
    .flatMap((block) => (block.annotations ?? []).filter((a) => a.type === 'word_info'))
    .map((word) => ({
      text: word.text,
      startSec: offset(word.start_offset),
      endSec: offset(word.end_offset),
      ...(word.speaker ? { speaker: word.speaker } : {}),
    }));
  return { text: blocks.map((block) => block.text).join(''), words, usage: interactionUsage(body.usage) };
}

/** Submit and poll a transcription, retaining provider evidence for the runner's local postprocessing. */
export async function transcribe(client, options, signal, interval = 2000, sent) {
  if (options.uri) {
    client.pinned(options.uri);
  }
  let { body } = await client.request('/v1beta/interactions', {
    method: 'POST',
    body: interactionBody(options),
    signal,
    timeoutMs: Infinity,
    sent,
  });
  const acceptedId = String(body.id ?? '').replace(/^interactions\//, '');
  try {
    while (['queued', 'in_progress'].includes(body.status)) {
      const id = acceptedId;
      requireThat(/^[a-zA-Z0-9_-]{1,200}$/.test(id), 'invalid interaction id', 'provider_output', 1);
      const remaining = (client.deadline ?? Infinity) - Date.now();
      if (remaining <= 0) {
        throw new UGError('timeout', 'interaction deadline exceeded');
      }
      await wait(Math.min(interval, remaining), signal);
      try {
        ({ body } = await client.request('/v1beta/interactions/' + id, { signal, timeoutMs: Infinity }));
      } catch (error) {
        if (!error.retryable || signal?.aborted) {
          throw error;
        }
        const remaining = (client.deadline ?? Infinity) - Date.now();
        if (remaining <= 0) {
          throw new UGError('timeout', 'interaction deadline exceeded');
        }
        await wait(Math.min(error.retryAfterMs ?? interval, remaining), signal);
      }
    }
    return { ...parseInteraction(body), modelVersion: body.modelVersion ?? body.model, raw: body };
  } catch (error) {
    // Once accepted, an error from a read does not establish the generation's billing outcome.
    error.certainNoBill = false;
    error.retryable = false;
    if (body.status === 'completed' || body.status === 'failed') {
      error.usage = interactionUsage(body.usage);
      error.raw = body;
    }
    throw error;
  }
}
