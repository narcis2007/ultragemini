import fs from 'node:fs/promises';
import path from 'node:path';
import { contained } from './paths.mjs';
import { requireThat } from './errors.mjs';

const states = new Set(['done', 'partial', 'failed', 'refused', 'cancelled', 'timeout', 'abandoned']);

/** Put bounded recovery metadata before bulk fields, within the existing result JSON format. */
export async function writeResult(ctx, dir, value, invocationId) {
  const { provenance, ...rest } = value;
  await ctx.write(path.join(dir, 'result.json'), {
    state: value.state,
    ok: value.ok,
    runId: value.runId,
    kind: value.kind,
    invocationId,
    provenance: { retainedPreparation: provenance?.retainedPreparation ?? false, ...provenance },
    ...rest,
  });
}

/** Read at most 128 KiB of completion metadata; never parse or retain bulk result values. */
export async function resultMetadata(ctx, dir) {
  const file = await contained(ctx.root, dir, 'result.json');
  let handle;
  try {
    handle = await fs.open(file, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
  try {
    requireThat((await handle.stat()).isFile(), 'result must be a regular file', 'storage', 1);
    const buffer = Buffer.alloc(128 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const out = prefixMetadata(buffer.subarray(0, bytesRead).toString('utf8'));
    if (!states.has(out.state)) {
      return {};
    }
    return out;
  } finally {
    await handle.close();
  }
}

function prefixMetadata(text) {
  const out = {},
    stop = Symbol('prefix end');
  let pos = 0;
  const space = () => {
    while (/\s/u.test(text[pos] ?? '') && pos < text.length) {
      pos++;
    }
  };
  const quoted = (decode) => {
    const start = pos++;
    while (pos < text.length) {
      if (text[pos++] === '"') {
        return decode ? JSON.parse(text.slice(start, pos)) : undefined;
      }
      if (text[pos - 1] === '\\') {
        pos++;
      }
    }
    throw stop;
  };
  const value = (trail, depth = 0) => {
    space();
    if (pos >= text.length || depth > 32) {
      throw stop;
    }
    const selected = [
      'state',
      'ok',
      'runId',
      'kind',
      'invocationId',
      'provenance.retainedPreparation',
    ].includes(trail);
    const token = text[pos];
    if (token === '{' || token === '[') {
      const object = token === '{',
        end = object ? '}' : ']';
      pos++;
      space();
      while (text[pos] !== end) {
        let key;
        if (object) {
          if (text[pos] !== '"') {
            throw stop;
          }
          key = quoted(depth < 2);
          space();
          if (text[pos++] !== ':') {
            throw stop;
          }
        }
        value(depth < 2 && object ? (trail ? trail + '.' : '') + key : '', depth + 1);
        space();
        if (text[pos] !== ',') {
          break;
        }
        pos++;
        space();
      }
      if (text[pos++] !== end) {
        throw stop;
      }
    } else {
      const start = pos;
      let scalar;
      if (token === '"') {
        scalar = quoted(selected);
      } else {
        while (pos < text.length && !/[\s,}\]]/u.test(text[pos])) {
          pos++;
        }
        scalar = selected ? JSON.parse(text.slice(start, pos)) : undefined;
      }
      if (selected) {
        out[trail === 'provenance.retainedPreparation' ? 'retainedPreparation' : trail] = scalar;
      }
    }
  };
  try {
    value('');
  } catch {
    // A large string or object may end outside the prefix; metadata before it remains usable.
  }
  return out;
}
