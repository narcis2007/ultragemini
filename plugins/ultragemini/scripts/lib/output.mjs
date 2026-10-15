import path from 'node:path';
import { randomUUID } from 'node:crypto';

const secrets = new Set();
let orderedSecrets = [];
let secretsChanged = false;
/** Register a secret before reading or persisting user-controlled data. */
export function addSecrets(...values) {
  for (const value of values.flat()) {
    if (typeof value === 'string' && value) {
      for (const form of [value, value.normalize('NFC'), value.normalize('NFD')]) {
        if (!secrets.has(form)) {
          secrets.add(form);
          secretsChanged = true;
        }
      }
    }
  }
}
/** Redact credentials and resumable-session URLs from every output channel. */
export function redact(text) {
  if (secretsChanged) {
    orderedSecrets = [...secrets].sort((a, b) => b.length - a.length);
    secretsChanged = false;
  }
  let result = String(text);
  for (const secret of orderedSecrets) {
    if (result.includes(secret)) {
      result = result.split(secret).join('[REDACTED]');
    }
  }
  return result.replace(/https?:\/\/[^\s"<>\\]*(?:upload|resumable)[^\s"<>\\]*/gi, '[REDACTED_UPLOAD_URL]');
}
/** Hide sensitive raw paths; otherwise redact each segment before RFC6901 escaping. */
export function diagnosticPath(parts) {
  const raw = parts.length ? '/' + parts.join('/') : '';
  if (redact(raw) !== raw) {
    return '[REDACTED_PATH]';
  }
  return parts.map((part) => '/' + redact(part).replaceAll('~', '~0').replaceAll('/', '~1')).join('');
}
/** Redact JSON keys and values without corrupting JSON escapes. */
export function clean(value) {
  if (typeof value === 'string') {
    return redact(value);
  }
  if (Array.isArray(value)) {
    return value.map(clean);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [redact(k), clean(v)]));
  }
  return value;
}
/** Write at most 2,000 stderr characters over the whole process. */
let stderrChars = 0;
export function diagnostic(value) {
  const text = redact(value).slice(0, Math.max(0, 1999 - stderrChars));
  if (text) {
    process.stderr.write(text + '\n');
    stderrChars += text.length + 1;
  }
}
/** Compact every state, preserving the full redacted envelope in a contained file. */
export async function compact(envelope, { root, runDir, write } = {}) {
  const full = clean(envelope),
    serialized = JSON.stringify(full);
  if (serialized.length < 7999) {
    return full;
  }
  const file = path.join(runDir ?? path.join(root, 'output'), `${runDir ? 'result' : randomUUID()}.json`);
  await write(file, full);
  const small = Object.fromEntries(
    ['ultragemini', 'runnerVersion', 'ok', 'state', 'runId', 'kind']
      .filter((k) => full[k] !== undefined)
      .map((k) => [k, full[k]]),
  );
  if (full.error) {
    small.error = {
      kind: full.error.kind,
      retryable: full.error.retryable,
      message: full.error.message?.slice(0, 500),
    };
  }
  return { ...small, paged: { file, chars: serialized.length }, ...(!full.ok ? { detailFile: file } : {}) };
}
/** Emit exactly one bounded JSON line. */
export async function emit(envelope, options) {
  process.stdout.write(JSON.stringify(await compact(envelope, options)) + '\n');
}
