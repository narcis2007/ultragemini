import { requireThat, strict, choice, UGError } from './errors.mjs';
import { diagnosticPath } from './output.mjs';

/** Parse an RFC6901-style pointer, with array wildcard support. */
export function segments(pointer) {
  requireThat(
    typeof pointer === 'string' &&
      pointer.startsWith('/') &&
      pointer.length <= 512 &&
      !/~(?![01])/u.test(pointer),
    'invalid time pointer',
  );
  const parts = pointer
    .slice(1)
    .split('/')
    .map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~'));
  requireThat(
    parts.length <= 16 && parts.every((s) => s && !['__proto__', 'constructor', 'prototype'].includes(s)),
    'unsafe time pointer',
  );
  return parts;
}
/** Validate associations and reject overlapping mappings. */
export function validateBindings(bindings, ids, schema) {
  requireThat(Array.isArray(bindings) && bindings.length <= 400, 'invalid timeBindings');
  const paths = [];
  for (const b of bindings) {
    strict(b, ['path', 'kind', 'media'], 'binding');
    const p = segments(b.path);
    validateIndexes(schema, p);
    choice(b.kind, ['point', 'rangeStart', 'rangeEnd', 'duration'], 'binding kind');
    requireThat(
      !paths.some((q) => q.length === p.length && q.every((s, i) => s === p[i] || s === '*' || p[i] === '*')),
      'overlapping time bindings',
    );
    paths.push(p);
    strict(b.media, ['fixed', 'pointer'], 'binding media');
    requireThat(Object.keys(b.media).length === 1, 'exactly one media association required');
    if (b.media.fixed !== undefined) {
      requireThat(ids.includes(b.media.fixed), 'unknown binding media id');
    } else {
      const q = segments(b.media.pointer);
      validateIndexes(schema, q);
      const last = p.lastIndexOf('*');
      requireThat(
        q.lastIndexOf('*') <= last &&
          (q.lastIndexOf('*') >= 0 || last === -1) &&
          q.slice(0, q.lastIndexOf('*') + 1).every((s, i) => s === p[i]),
        'pointer must share wildcard prefix',
      );
    }
  }
  return bindings;
}
function validateIndexes(schema, parts) {
  if (!schema || !parts.length) {
    return;
  }
  if (schema.anyOf) {
    for (const option of schema.anyOf) {
      validateIndexes(option, parts);
    }
  }
  const [head, ...rest] = parts;
  requireThat(
    schema.type !== 'array' || !/^\d+$/.test(head),
    'use wildcards, not numeric array indexes in bindings',
  );
  validateIndexes(head === '*' && schema.type === 'array' ? schema.items : schema.properties?.[head], rest);
}
/** Preserve local constraints while allowing proxy coordinates at explicitly bound time fields. */
export function localResponseSchema(schema, bindings = []) {
  const out = JSON.parse(JSON.stringify(schema));
  const descend = (s, parts) => {
    if (!s) {
      return;
    }
    if (s.anyOf) {
      for (const option of s.anyOf) {
        descend(option, parts);
      }
    }
    if (!parts.length) {
      delete s.minimum;
      delete s.maximum;
      return;
    }
    const [head, ...rest] = parts;
    descend(head === '*' ? s.items : s.properties?.[head], rest);
  };
  for (const b of bindings) {
    descend(out, segments(b.path));
  }
  return out;
}
/** Send lean constraints with request-scoped media ids; enforce array bounds locally. */
export function providerSchema(schema, bindings = [], mediaIds = []) {
  const out = localResponseSchema(schema, bindings);
  const constrain = (node, parts) => {
    if (!node) {
      return;
    }
    if (!parts.length) {
      node.enum = [...mediaIds];
      return;
    }
    for (const option of node.anyOf ?? []) {
      constrain(option, parts);
    }
    const [head, ...rest] = parts;
    constrain(head === '*' ? node.items : node.properties?.[head], rest);
  };
  const strip = (node) => {
    delete node.minItems;
    delete node.maxItems;
    for (const [name, child] of Object.entries(node.properties ?? {})) {
      if (mediaIds.length && mediaReferenceNames.includes(name)) {
        constrain(child, []);
      }
      strip(child);
    }
    if (node.items) {
      strip(node.items);
    }
    for (const option of node.anyOf ?? []) {
      strip(option);
    }
  };
  strip(out);
  if (mediaIds.length) {
    for (const binding of bindings) {
      if (binding.media.pointer) {
        constrain(out, segments(binding.media.pointer));
      }
    }
  }
  return out;
}
function matches(root, parts, trail = [], wild = []) {
  if (!parts.length) {
    return [{ trail, wild }];
  }
  const [part, ...rest] = parts;
  if (part === '*') {
    return Array.isArray(root)
      ? root.flatMap((x, i) => matches(x, rest, [...trail, String(i)], [...wild, String(i)]))
      : [];
  }
  return root !== null && typeof root === 'object' && Object.hasOwn(root, part)
    ? matches(root[part], rest, [...trail, part], wild)
    : [];
}
const get = (value, parts) =>
  parts.reduce(
    (v, k) => (v !== null && typeof v === 'object' && Object.hasOwn(v, k) ? v[k] : undefined),
    value,
  );
const tolerance = (m) =>
  Math.max(m.proxyVideoFps ? 1 / m.proxyVideoFps : 0, m.audioSampleRate ? 1024 / m.audioSampleRate : 0, 0.02);
const mediaReferenceNames = ['clip_id', 'media_id', 'mediaId'];
const fail = (message, details) => {
  throw new UGError('semantic_invalid', message, 1, details ? { details } : {});
};
/** Check declared times and associations; map a clone once, or revalidate source times. */
export function mapTimes(
  analysis,
  bindings,
  timeMap,
  { mapped = false, kind, ids = Object.keys(timeMap) } = {},
) {
  const out = JSON.parse(JSON.stringify(analysis)),
    warnings = [],
    ranges = new Map(),
    visited = new Set();
  for (const id of ids) {
    const m = timeMap[id];
    if (
      !m ||
      !['windowStartSec', 'windowEndSec', 'proxyDurationSec'].every((k) => Number.isFinite(m[k])) ||
      m.windowStartSec < 0 ||
      m.windowEndSec <= m.windowStartSec ||
      m.proxyDurationSec <= 0
    ) {
      fail('invalid time map bounds');
    }
    if (
      (m.proxyVideoFps !== undefined && (!Number.isFinite(m.proxyVideoFps) || m.proxyVideoFps <= 0)) ||
      (m.audioSampleRate !== undefined && (!Number.isFinite(m.audioSampleRate) || m.audioSampleRate <= 0))
    ) {
      fail('invalid time map sampling');
    }
  }
  const invalidReferences = new Map();
  const checkReference = (trail) => {
    const mediaId = get(out, trail);
    if (!ids.includes(mediaId)) {
      const path = diagnosticPath(trail);
      invalidReferences.set(JSON.stringify(trail), { path, mediaId });
    }
  };
  const visit = (value, trail = []) => {
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        const path = [...trail, key];
        if (mediaReferenceNames.includes(key)) {
          checkReference(path);
        }
        visit(child, path);
      }
    }
  };
  visit(out);
  for (const b of bindings) {
    if (b.media.pointer) {
      for (const { trail } of matches(out, segments(b.media.pointer))) {
        checkReference(trail);
      }
    }
  }
  if (invalidReferences.size) {
    fail('unknown media reference', { mediaReferences: [...invalidReferences.values()] });
  }
  for (const b of bindings) {
    for (const { trail, wild } of matches(out, segments(b.path))) {
      const key = JSON.stringify(trail);
      if (visited.has(key)) {
        fail('time field mapped twice');
      }
      visited.add(key);
      const v = get(out, trail);
      if (v === null || v === undefined) {
        continue;
      }
      let wi = 0;
      const id =
          b.media.fixed ??
          get(
            out,
            segments(b.media.pointer).map((s) => (s === '*' ? wild[wi++] : s)),
          ),
        m = timeMap[id];
      if (!ids.includes(id) || !m) {
        fail('unknown media id');
      }
      if (!Number.isFinite(v)) {
        fail('time must be finite');
      }
      if (m.slowdownFactor !== undefined && m.slowdownFactor !== 1) {
        fail('unsupported slowdown factor');
      }
      const tol = tolerance(m),
        lo = mapped && b.kind !== 'duration' ? m.windowStartSec : 0,
        hi = b.kind === 'duration' ? m.proxyDurationSec : mapped ? m.windowEndSec : m.proxyDurationSec;
      if (v < lo - tol || v > hi + tol) {
        fail('time outside requested window');
      }
      const clamped = Math.max(lo, Math.min(hi, v));
      let result = clamped + (mapped || b.kind === 'duration' ? 0 : m.windowStartSec);
      if (b.kind !== 'duration' && (result < m.windowStartSec - tol || result > m.windowEndSec + tol)) {
        fail('mapped time outside source window');
      }
      const sourceBounded =
        b.kind === 'duration' ? result : Math.max(m.windowStartSec, Math.min(m.windowEndSec, result));
      if (v !== clamped || sourceBounded !== result) {
        warnings.push({ code: 'time_clamped', detail: diagnosticPath(segments(b.path)) });
      }
      result = sourceBounded;
      get(out, trail.slice(0, -1))[trail.at(-1)] = result;
      if (b.kind === 'rangeStart' || b.kind === 'rangeEnd') {
        const rkey = JSON.stringify(trail.slice(0, -1)),
          r = ranges.get(rkey) ?? {};
        r[b.kind] = result;
        r[b.kind + 'Raw'] = v;
        ranges.set(rkey, r);
      }
    }
  }
  for (const r of ranges.values()) {
    if (
      r.rangeStart !== undefined &&
      r.rangeEnd !== undefined &&
      (r.rangeStart > r.rangeEnd || r.rangeStartRaw > r.rangeEndRaw)
    ) {
      fail('range start exceeds end');
    }
  }
  if (kind === 'inventory') {
    const records = out.clips ?? out.inventory ?? (Array.isArray(out) ? out : null);
    if (!Array.isArray(records)) {
      fail('inventory records missing');
    }
    const actual = records.map((r) => r.id ?? r.clip_id);
    if (
      new Set(actual).size !== actual.length ||
      actual.length !== ids.length ||
      !actual.every((id) => ids.includes(id))
    ) {
      fail('inventory coverage or duplicate ids');
    }
  }
  if (kind === 'transcribe' && Array.isArray(out.words)) {
    let prior = -Infinity;
    for (const w of out.words) {
      const start = w.start_s ?? w.startSec ?? w.start;
      if (!Number.isFinite(start) || start < prior - 0.05) {
        fail('decreasing word starts');
      }
      prior = start;
    }
  }
  return { analysis: out, warnings };
}
