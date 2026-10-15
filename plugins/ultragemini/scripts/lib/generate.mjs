import fs from 'node:fs/promises';
import { providerSchema } from './timebind.mjs';
import { MODELS } from './models.mjs';
import { generateUsage } from './usage.mjs';
import { classify } from './classify.mjs';
import { UGError, requireThat } from './errors.mjs';

/** Serialize the supported generateContent contract; video metadata is a sibling of media data. */
export function generateBody(request, contents) {
  const generationConfig = {
    responseMimeType: 'application/json',
    responseJsonSchema: providerSchema(
      request.schema,
      request.timeBindings,
      request.media?.map((media) => media.id),
    ),
    mediaResolution: 'MEDIA_RESOLUTION_' + request.mediaResolution.toUpperCase(),
    maxOutputTokens: request.maxOutputTokens,
  };
  if (MODELS[request.model].thinking?.length) {
    generationConfig.thinkingConfig = { thinkingLevel: request.thinking };
  }
  return { store: false, contents, generationConfig };
}
/** Summarize only request structure and generation settings, without prompt or media content. */
export function requestShape(body) {
  const { responseJsonSchema, ...settings } = body.generationConfig;
  const keywords = { maxItems: 0, minItems: 0, enum: 0, anyOf: 0, additionalProperties: 0 };
  const count = (node) => {
    for (const key of Object.keys(keywords)) {
      if (Object.hasOwn(node, key)) {
        keywords[key]++;
      }
    }
    for (const child of Object.values(node.properties ?? {})) {
      count(child);
    }
    if (node.items) {
      count(node.items);
    }
    for (const option of node.anyOf ?? []) {
      count(option);
    }
  };
  count(responseJsonSchema);
  return {
    topLevelKeys: Object.keys(body),
    generationConfig: settings,
    schemaKeywordCounts: keywords,
    parts: body.contents.flatMap((content) => content.parts.map((part) => Object.keys(part))),
  };
}

/** Assemble ordered media parts followed by the task, with either inline bytes or remote URIs. */
export async function contentsFor(request, artifacts, remote) {
  const parts = [];
  for (const [index, media] of request.media.entries()) {
    const artifact = artifacts[index];
    parts.push({ text: `Media id: ${media.id}` });
    const part = remote
      ? { fileData: { fileUri: remote[index].uri, mimeType: artifact.mimeType } }
      : {
          inlineData: {
            mimeType: artifact.mimeType,
            data: (await fs.readFile(artifact.file)).toString('base64'),
          },
        };
    if (media.role === 'video') {
      part.videoMetadata = { fps: request.fps };
    }
    parts.push(part);
  }
  parts.push({ text: request.task });
  return [{ role: 'user', parts }];
}

/** Extract visible text and usage before interpreting finish reasons or JSON. */
export function parseGenerate(body) {
  const text = (body.candidates?.[0]?.content?.parts ?? [])
    .filter((part) => part.thought !== true && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
  const classification = classify({ body, text, status: 200 });
  let error = classification
    ? new UGError(classification.kind, classification.message, 1, classification)
    : null;
  let analysis;
  if (!error) {
    try {
      analysis = JSON.parse(text);
    } catch {
      error = new UGError('parse', 'provider text is not valid JSON');
    }
  }
  return {
    analysis,
    error,
    usage: generateUsage(body.usageMetadata),
    modelVersion: body.modelVersion,
    raw: body,
  };
}

/** Call countTokens using exactly the same contents as generation. */
export async function countTokens(client, request, contents, signal, sent) {
  const response = await client.request(`/v1beta/models/${request.model}:countTokens`, {
    method: 'POST',
    body: { contents },
    signal,
    sent,
    timeoutMs: Infinity,
  });
  const count = response.body.totalTokens;
  requireThat(Number.isSafeInteger(count) && count >= 0, 'invalid token count', 'provider_output', 1);
  requireThat(
    count + request.maxOutputTokens <= MODELS[request.model].context * 0.8,
    'counted input exceeds model context capacity',
    'too_large',
    2,
  );
  return count;
}
