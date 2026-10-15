import { setTimeout as pause } from 'node:timers/promises';
import { providerOrigin } from './policy.mjs';
import { classify } from './classify.mjs';
import { addSecrets, redact } from './output.mjs';
import { UGError, requireThat } from './errors.mjs';

const cap = 4 * 1024 * 1024;
const establishment = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|CERT|TLS|CONNECT_TIMEOUT/;

/** Link a parent signal and a bounded timeout without AbortSignal.any. */
export function linkedSignal(parent, timeoutMs) {
  const controller = new AbortController();
  const abort = () => controller.abort(parent.reason);
  if (parent?.aborted) {
    abort();
  } else {
    parent?.addEventListener('abort', abort, { once: true });
  }
  const timer = setTimeout(
    () => controller.abort(new UGError('timeout', 'HTTP deadline exceeded')),
    timeoutMs,
  );
  return {
    signal: controller.signal,
    close() {
      clearTimeout(timer);
      parent?.removeEventListener('abort', abort);
    },
  };
}

/** Sleep cooperatively, preserving the classified abort reason. */
export async function wait(ms, signal) {
  try {
    await pause(ms, undefined, { signal });
  } catch (error) {
    throw signal?.aborted ? signal.reason : error;
  }
}

/** Prefer Retry-After, then the structured Google RetryInfo duration. */
export function retryDelay(headers, body, now = Date.now()) {
  const value = headers.get('retry-after');
  if (value !== null) {
    const delay = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
    if (Number.isFinite(delay)) {
      return Math.max(0, delay);
    }
  }
  const details = body?.error?.details;
  const info = Array.isArray(details)
    ? details.find((item) => String(item?.['@type']).endsWith('RetryInfo'))
    : null;
  const duration = /^(\d+(?:\.\d+)?)s$/.exec(info?.retryDelay ?? '');
  return duration ? Number(duration[1]) * 1000 : undefined;
}

/** Create a short redacted provider summary; never expose arbitrary error bodies. */
export function providerError(body, status, resource) {
  const classification = classify({ body, status, resource });
  const details = body?.error?.details;
  const reason = Array.isArray(details) ? details.find((item) => item?.reason)?.reason : undefined;
  const provider = {
    ...classification.provider,
    ...(reason ? { reason: redact(String(reason)).slice(0, 100) } : {}),
    message: redact(String(body?.error?.message ?? classification.message)).slice(0, 500),
  };
  return new UGError(classification.kind, classification.message, 1, { ...classification, provider });
}

/** Central pinned-origin HTTP client. All provider calls, including upload sessions, use this boundary. */
export function restClient(
  policy,
  { env = process.env, deadline = Date.now() + 60000, fetchImpl = fetch } = {},
) {
  const key = env[policy.provider.keyEnv];
  requireThat(key, `missing key in ${policy.provider.keyEnv}`, 'environment', 4);
  addSecrets(key);
  const origin = providerOrigin(policy, env);
  requireThat(
    env.ULTRAGEMINI_TEST_MODE !== '1' ||
      ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname),
    'test mode requires an explicit loopback provider origin',
    'policy',
    3,
  );
  const pinned = (value) => {
    let url, pathname;
    try {
      url = new URL(value);
      pathname = decodeURIComponent(url.pathname);
    } catch {
      throw new UGError('provider_output', 'invalid provider URI');
    }
    requireThat(
      url.origin === origin &&
        !url.username &&
        !url.password &&
        !url.hash &&
        ![...url.searchParams.keys()].some((name) => name.toLowerCase() === 'key') &&
        ![url.href, pathname, ...url.searchParams.values()].some((value) => value.includes(key)),
      'provider URI has an unexpected origin',
      'provider_output',
      1,
    );
    return url.href;
  };
  return {
    origin,
    deadline,
    pinned,
    /** Make a bounded request; timeoutMs: Infinity uses only the remaining run deadline. */
    async request(
      route,
      { method = 'GET', body, headers = {}, signal, session, sent, resource, query, timeoutMs = 120000 } = {},
    ) {
      requireThat(
        /^\/(?:v1beta\/(?:models|files|interactions)(?:\/[a-zA-Z0-9._:-]+)?|upload\/v1beta\/files)$/.test(
          route,
        ),
        'invalid provider route',
        'provider_output',
        1,
      );
      const remaining = deadline - Date.now();
      requireThat(
        !query || [...query.keys()].every((key) => ['pageSize', 'pageToken'].includes(key)),
        'invalid provider query',
        'provider_output',
        1,
      );
      if (remaining <= 0) {
        throw new UGError('timeout', 'run deadline exceeded');
      }
      const testTimeout =
        env.ULTRAGEMINI_TEST_MODE === '1' ? Number(env.ULTRAGEMINI_TEST_HTTP_MS ?? Infinity) : Infinity;
      const testControlTimeout =
        env.ULTRAGEMINI_TEST_MODE === '1' && Number.isFinite(timeoutMs)
          ? Number(env.ULTRAGEMINI_TEST_CONTROL_HTTP_MS ?? Infinity)
          : Infinity;
      const linked = linkedSignal(
        signal,
        Math.max(1, Math.min(remaining, timeoutMs, testTimeout, testControlTimeout)),
      );
      try {
        linked.signal.throwIfAborted();
        const url = session ? pinned(session) : new URL(route, origin);
        if (query && !session) {
          url.search = query.toString();
        }
        const requestHeaders = { ...headers, 'x-goog-api-key': key };
        let payload = body;
        if (body !== undefined && !Buffer.isBuffer(body)) {
          payload = JSON.stringify(body);
          requestHeaders['content-type'] = 'application/json';
        }
        sent?.();
        const response = await fetchImpl(pinned(String(url)), {
          method,
          headers: requestHeaders,
          body: payload,
          redirect: 'error',
          signal: linked.signal,
        });
        const sessionUrl = response.headers.get('x-goog-upload-url');
        if (sessionUrl) {
          addSecrets(sessionUrl);
        }
        const reader = response.body?.getReader();
        const chunks = [];
        let bytes = 0;
        if (reader) {
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) {
                break;
              }
              bytes += value.byteLength;
              if (bytes > cap) {
                await reader.cancel();
                throw new UGError('provider_output', 'provider response exceeds 4 MiB');
              }
              chunks.push(Buffer.from(value));
            }
          } finally {
            reader.releaseLock();
          }
        }
        const text = Buffer.concat(chunks).toString('utf8');
        let json,
          malformed = false;
        try {
          json = text ? JSON.parse(text) : {};
        } catch {
          malformed = true;
          json = { error: { message: 'provider returned invalid JSON' } };
        }
        if (!response.ok) {
          const error = providerError(json, response.status, resource);
          error.certainNoBill = !malformed && Boolean(json?.error);
          error.retryAfterMs = retryDelay(response.headers, json);
          error.raw = json;
          throw error;
        }
        if (malformed) {
          throw new UGError('provider_output', 'provider returned invalid JSON');
        }
        requireThat(
          json && typeof json === 'object' && !Array.isArray(json),
          'provider returned an invalid response object',
          'provider_output',
          1,
        );
        return { body: json, headers: response.headers, status: response.status };
      } catch (error) {
        if (linked.signal.aborted) {
          throw linked.signal.reason;
        }
        if (error instanceof UGError) {
          throw error;
        }
        if (/redirect/i.test(String(error.cause?.message ?? error.cause?.code ?? ''))) {
          throw new UGError('provider_output', 'provider redirect refused', 1, { certainNoBill: true });
        }
        const code = String(error.cause?.code ?? error.code ?? '');
        const classification = classify({ network: true });
        throw new UGError(classification.kind, 'provider connection failed', 1, {
          ...classification,
          certainNoBill: establishment.test(code),
        });
      } finally {
        linked.close();
      }
    },
  };
}

/** Bounded page traversal with opaque tokens sent only as escaped query values. */
export async function pages(client, route, field, pageSize, signal, maxPages = 100) {
  const items = [];
  let token;
  for (let page = 0; page < maxPages; page++) {
    const query = new URLSearchParams({ pageSize: String(pageSize) });
    if (token) {
      query.set('pageToken', token);
    }
    const response = await client.request(route, { headers: {}, signal, query });
    requireThat(Array.isArray(response.body[field] ?? []), 'invalid provider list', 'provider_output', 1);
    items.push(...(response.body[field] ?? []));
    token = response.body.nextPageToken;
    if (!token) {
      return items;
    }
    requireThat(
      typeof token === 'string' && token.length <= 4096,
      'invalid page token',
      'provider_output',
      1,
    );
  }
  throw new UGError('provider_output', 'provider pagination exceeded limit');
}
