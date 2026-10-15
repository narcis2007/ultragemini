import { requireThat, strict, number, UGError } from './errors.mjs';
import { diagnosticPath, redact } from './output.mjs';

const keywords = [
  'type',
  'properties',
  'required',
  'items',
  'enum',
  'description',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  'additionalProperties',
  'anyOf',
];
const types = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'];
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const stable = (v) =>
  Array.isArray(v)
    ? v.map(stable)
    : object(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, stable(v[k])]),
        )
      : v;
const same = (a, b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));
/** Enforce subset v1 and its structural resource bounds. */
export function validateSchema(schema) {
  requireThat(Buffer.byteLength(JSON.stringify(schema)) <= 65536, 'schema exceeds 64 KiB');
  let nodes = 0;
  const visit = (s, depth) => {
    requireThat(depth <= 8 && ++nodes <= 400, 'schema depth or nodes exceeded');
    strict(s, keywords, 'schema');
    requireThat(s.type === undefined ? s.anyOf !== undefined : types.includes(s.type), 'invalid schema type');
    if (s.anyOf !== undefined) {
      requireThat(
        Array.isArray(s.anyOf) &&
          s.anyOf.length === 2 &&
          same(s.anyOf[1], { type: 'null' }) &&
          s.anyOf[0]?.type !== 'null',
        'anyOf must be [schema, null]',
      );
      s.anyOf.forEach((x) => visit(x, depth + 1));
    }
    if (s.properties !== undefined) {
      requireThat(s.type === 'object' && object(s.properties), 'properties requires object');
      Object.values(s.properties).forEach((x) => visit(x, depth + 1));
    }
    if (s.required !== undefined) {
      requireThat(
        s.type === 'object' &&
          Array.isArray(s.required) &&
          new Set(s.required).size === s.required.length &&
          s.required.every((k) => typeof k === 'string' && Object.hasOwn(s.properties ?? {}, k)),
        'invalid required properties',
      );
    }
    if (s.additionalProperties !== undefined) {
      requireThat(
        s.type === 'object' && s.additionalProperties === false,
        'only additionalProperties:false is supported',
      );
    }
    if (s.type === 'array') {
      requireThat(s.items !== undefined && s.maxItems !== undefined, 'every array needs items and maxItems');
      visit(s.items, depth + 1);
    } else {
      requireThat(
        s.items === undefined && s.minItems === undefined && s.maxItems === undefined,
        'array keywords require array',
      );
    }
    for (const k of ['minItems', 'maxItems']) {
      if (s[k] !== undefined) {
        number(s[k], 0, 2000, k, true);
      }
    }
    requireThat(s.minItems === undefined || s.minItems <= s.maxItems, 'minItems exceeds maxItems');
    for (const k of ['minimum', 'maximum']) {
      if (s[k] !== undefined) {
        requireThat(
          ['number', 'integer'].includes(s.type) && Number.isFinite(s[k]),
          'numeric constraint requires numeric type',
        );
      }
    }
    requireThat(
      s.minimum === undefined || s.maximum === undefined || s.minimum <= s.maximum,
      'minimum exceeds maximum',
    );
    if (s.description !== undefined) {
      requireThat(typeof s.description === 'string', 'description must be string');
    }
    if (s.enum !== undefined) {
      requireThat(
        Array.isArray(s.enum) &&
          s.enum.length > 0 &&
          s.enum.length <= 100 &&
          new Set(s.enum.map((v) => JSON.stringify(stable(v)))).size === s.enum.length,
        'invalid enum',
      );
    }
  };
  visit(schema, 1);
  return schema;
}
/** Bound arbitrary JSON before walking a schema or model result. */
export function validateInstance(value) {
  let nodes = 0;
  const visit = (v, depth) => {
    requireThat(
      depth <= 16 && ++nodes <= 100000,
      'JSON instance depth or nodes exceeded',
      'schema_mismatch',
      1,
    );
    if (typeof v === 'string') {
      requireThat(Buffer.byteLength(v) <= 65536, 'JSON string exceeds 64 KiB', 'schema_mismatch', 1);
    }
    if (typeof v === 'number') {
      requireThat(Number.isFinite(v), 'non-finite number', 'schema_mismatch', 1);
    }
    if (v && typeof v === 'object') {
      for (const child of Object.values(v)) {
        visit(child, depth + 1);
      }
    }
  };
  visit(value, 0);
}
/** Validate an instance against exactly the supported subset. */
export function validateValue(value, schema) {
  validateInstance(value);
  const errors = [];
  const visit = (v, s, trail) => {
    const report = (message) => errors.push(`${diagnosticPath(trail)}: ${message}`);
    if (
      s.anyOf &&
      !s.anyOf.some((x) => {
        const before = errors.length;
        visit(v, x, trail);
        const ok = errors.length === before;
        errors.length = before;
        return ok;
      })
    ) {
      report('no anyOf match');
    }
    if (
      s.type &&
      !(s.type === 'null'
        ? v === null
        : s.type === 'array'
          ? Array.isArray(v)
          : s.type === 'object'
            ? object(v)
            : s.type === 'integer'
              ? Number.isInteger(v)
              : s.type === 'number'
                ? Number.isFinite(v)
                : typeof v === s.type)
    ) {
      report(`expected ${s.type}`);
      return;
    }
    if (s.enum && !s.enum.some((x) => same(x, v))) {
      report('enum mismatch');
    }
    if (object(v)) {
      for (const k of s.required ?? []) {
        if (!Object.hasOwn(v, k)) {
          report(`missing ${redact(k)}`);
        }
      }
      for (const [k, child] of Object.entries(v)) {
        if (Object.hasOwn(s.properties ?? {}, k)) {
          visit(child, s.properties[k], [...trail, k]);
        } else if (s.additionalProperties === false) {
          report('unexpected property');
        }
      }
    }
    if (Array.isArray(v)) {
      if (v.length < (s.minItems ?? 0) || v.length > (s.maxItems ?? Infinity)) {
        report('array length');
      }
      if (s.items) {
        v.forEach((x, i) => visit(x, s.items, [...trail, String(i)]));
      }
    }
    if (typeof v === 'number' && (v < (s.minimum ?? -Infinity) || v > (s.maximum ?? Infinity))) {
      report('numeric bounds');
    }
  };
  visit(value, schema, []);
  if (errors.length) {
    throw new UGError('schema_mismatch', errors[0], 1, { details: errors.slice(0, 100) });
  }
  return value;
}
