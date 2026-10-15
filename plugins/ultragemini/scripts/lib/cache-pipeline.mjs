import { cacheRead } from './cache.mjs';

/** Reuse validated analysis without invoking an injected encoder; production and unit tests share this boundary. */
export async function cachedOrEncode(ctx, request, key, validate, encoder) {
  const hit = request.cache === 'use' ? await cacheRead(ctx, key, request.privacy, validate) : null;
  return hit ? { hit } : { prepared: await encoder() };
}
