import { readFile } from 'node:fs/promises';
import { validateSchema } from './schema.mjs';
import { validateBindings, segments } from './timebind.mjs';
import { strict, requireThat, choice, number } from './errors.mjs';
import { MODELS } from './models.mjs';

const files = { 'watch-basic': 'watch', cuts: 'cuts', inventory: 'inventory', critique: 'critique' };
const root = new URL('../../presets/', import.meta.url);

/** Verify that bindings address numeric schema leaves and string media-id leaves, including ancestor pointers. */
export function validateBindingSchema(schema, bindings) {
  const at = (node, parts) => {
    if (node?.anyOf) {
      return node.anyOf.flatMap((option) => at(option, parts));
    }
    if (!node || node.type === 'null') {
      return [];
    }
    if (!parts.length) {
      return [node];
    }
    const [head, ...rest] = parts;
    return at(head === '*' && node.type === 'array' ? node.items : node.properties?.[head], rest);
  };
  for (const binding of bindings) {
    const leaves = at(schema, segments(binding.path));
    requireThat(
      leaves.length && leaves.every((s) => ['number', 'integer'].includes(s.type)),
      'binding must resolve to a numeric schema field',
    );
    if (binding.media.pointer) {
      const ids = at(schema, segments(binding.media.pointer));
      requireThat(ids.length && ids.every((s) => s.type === 'string'), 'binding id must resolve to a string');
    }
  }
}

/** Load and validate a packaged preset without caching mutable objects across runs. */
export async function loadPreset(name) {
  requireThat(Object.hasOwn(files, name), 'unknown preset');
  const value = JSON.parse(await readFile(new URL(files[name] + '.json', root), 'utf8'));
  strict(value, ['version', 'kind', 'prompt', 'schema', 'timeBindings', 'defaults'], 'preset');
  requireThat(/^\d+\.\d+\.\d+$/.test(value.version), 'invalid preset version');
  requireThat(
    value.kind === (name === 'cuts' || name === 'watch-basic' ? 'watch' : name),
    'preset kind mismatch',
  );
  requireThat(
    typeof value.prompt === 'string' && Buffer.byteLength(value.prompt) <= 32768,
    'invalid preset prompt',
  );
  validateSchema(value.schema);
  validateBindings(value.timeBindings, ['$first'], value.schema);
  validateBindingSchema(value.schema, value.timeBindings);
  const defaults = value.defaults;
  strict(defaults, ['model', 'fps', 'mediaResolution', 'thinking', 'maxOutputTokens'], 'preset defaults');
  requireThat(MODELS[defaults.model]?.kinds.includes(value.kind), 'unsupported preset model');
  number(defaults.fps, 0.1, 10, 'preset fps');
  choice(defaults.mediaResolution, ['low', 'medium', 'high'], 'preset resolution');
  choice(defaults.thinking, MODELS[defaults.model].thinking, 'preset thinking');
  number(defaults.maxOutputTokens, 256, 32768, 'preset output', true);
  return value;
}

/** Resolve packaged prompt/schema/bindings and replace the critique rubric when explicitly supplied. */
export async function resolvePreset(request, packaged) {
  if (!request.preset) {
    return request;
  }
  const preset = packaged ?? (await loadPreset(request.preset));
  const task = request.task;
  request.presetVersion = preset.version;
  request.schema = preset.schema;
  request.timeBindings = preset.timeBindings.map((binding) => ({
    ...binding,
    media: binding.media.fixed === '$first' ? { fixed: request.media[0].id } : binding.media,
  }));
  request.task = preset.prompt;
  if (request.kind === 'critique') {
    request.rubric ??= await readFile(new URL('critique-rubric.md', root), 'utf8');
    request.task += '\n\n<RUBRIC>\n' + request.rubric + '\n</RUBRIC>';
  }
  if (task.trim()) {
    request.task += '\n\n<ADDITIONAL_INSTRUCTIONS>\n' + task + '\n</ADDITIONAL_INSTRUCTIONS>';
  }
  validateBindings(
    request.timeBindings,
    request.media.map((media) => media.id),
    request.schema,
  );
  validateBindingSchema(request.schema, request.timeBindings);
  return request;
}
