import { createHash } from 'node:crypto';
import { contained, identifier, CACHE_KEY } from './paths.mjs';
import { readJson } from './files.mjs';

/** Canonical JSON: sorted keys and NFC strings; array order is significant. */
export function canonical(value) {
  if (typeof value === 'string') {
    return JSON.stringify(value.normalize('NFC'));
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonical).join(',') + ']';
  }
  if (value && typeof value === 'object') {
    return (
      '{' +
      Object.keys(value)
        .filter((k) => value[k] !== undefined)
        .sort()
        .map((k) => JSON.stringify(k.normalize('NFC')) + ':' + canonical(value[k]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}
/** Cache only resolved analysis inputs; invocation label, meta and paths are excluded. */
export function cacheIdentity(r, projectId, origin, timeMap) {
  return {
    runnerVersion: '0.1.0',
    presetVersion: r.presetVersion ?? null,
    schemaSubsetVersion: 1,
    postprocessingVersion: r.kind === 'transcribe' ? 2 : 1,
    origin,
    projectId,
    privacy: r.privacy,
    kind: r.kind,
    preset: r.preset,
    model: r.model,
    generation: {
      fps: r.fps,
      mediaResolution: r.mediaResolution,
      thinkingLevel: r.thinking,
      maxOutputTokens: r.maxOutputTokens,
    },
    language: r.language,
    glossary: r.glossary ?? [],
    prompt: r.task,
    schema: r.schema,
    rubric: r.rubric ?? '',
    timeBindings: r.timeBindings,
    media: r.media.map((m) => ({
      id: m.id,
      role: m.role,
      window: [m.startSec, m.endSec],
      sha256: timeMap[m.id].sourceSha256,
      prepRecipeId: timeMap[m.id].recipe,
      prepIdentity: timeMap[m.id].prepIdentity,
    })),
  };
}
/** Hash a canonical effective identity. */
export function cacheKey(identity) {
  return createHash('sha256').update(canonical(identity)).digest('hex');
}
/** Read a live cache entry; a corrupt or obsolete value is a miss. */
export async function cacheRead(ctx, key, privacy, validate) {
  const file = await contained(ctx.root, ctx.dir, 'cache', identifier(key, CACHE_KEY) + '.json');
  let entry;
  try {
    entry = await readJson(file, true);
    if (
      !entry ||
      entry.key !== key ||
      entry.privacy !== privacy ||
      Date.parse(entry.expiresAt) <= Date.now() ||
      !Number.isFinite(Date.parse(entry.expiresAt))
    ) {
      return null;
    }
    await validate(entry.analysis, entry);
    return entry;
  } catch (e) {
    if (e.kind === 'path') {
      throw e;
    }
    return null;
  }
}
/** Publish a successful validated analysis, never an envelope. */
export async function cacheWrite(ctx, key, { request, runId, analysis, usage, modelVersion, timeMap }) {
  const days = ctx.policy.retention[request.privacy === 'client' ? 'clientCacheDays' : 'cacheDays'],
    now = Date.now();
  await ctx.write(await contained(ctx.root, ctx.dir, 'cache', identifier(key, CACHE_KEY) + '.json'), {
    key,
    privacy: request.privacy,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + days * 86400000).toISOString(),
    sourceRunId: runId,
    modelVersion,
    usage,
    prepIdentity: request.media.map((m) => timeMap[m.id].prepIdentity),
    timeMap,
    analysis,
  });
}
