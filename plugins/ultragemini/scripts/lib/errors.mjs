/** A classified runner error with its public exit code. */
export class UGError extends Error {
  constructor(kind, message, exitCode = 1, extra = {}) {
    super(message);
    this.name = 'UGError';
    this.kind = kind;
    this.exitCode = exitCode;
    this.retryable = false;
    Object.assign(this, extra);
  }
}
/** Refuse an invalid condition. */
export function requireThat(ok, message, kind = 'invalid_request', exit = 2) {
  if (!ok) {
    throw new UGError(kind, message, exit);
  }
}
/** Require a plain JSON object and reject unknown keys. */
export function strict(value, keys, name = 'object') {
  requireThat(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    `${name} must be an object`,
  );
  requireThat(
    Object.keys(value).every((k) => keys.includes(k)),
    `${name} has unknown fields`,
  );
}
/** Validate a finite number in an inclusive interval. */
export function number(value, lo, hi, name, integer = false) {
  requireThat(
    Number.isFinite(value) && value >= lo && value <= hi && (!integer || Number.isInteger(value)),
    `${name} must be ${lo}..${hi}`,
  );
  return value;
}
/** Validate a bounded string. */
export function string(value, max, name, nonempty = false) {
  requireThat(
    typeof value === 'string' && value.length <= max && (!nonempty || value.trim().length > 0),
    `${name} must be a string of at most ${max} characters`,
  );
  return value;
}
/** Validate an enum. */
export function choice(value, values, name) {
  requireThat(values.includes(value), `${name} must be one of ${values.join(', ')}`);
  return value;
}
