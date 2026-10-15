// Adapted from ultracodex (Apache-2.0), Copyright 2026 KingGyuSuh and Narcis Ciobotariu.
import fs from 'node:fs/promises';
import path from 'node:path';
import { strict, string, choice, number, requireThat, UGError } from './errors.mjs';
import { readText } from './files.mjs';
import { validateSchema } from './schema.mjs';
import { validateBindings } from './timebind.mjs';
import { MODELS, defaults } from './models.mjs';
import { loadPreset, resolvePreset } from './presets.mjs';
import { localPath } from './paths.mjs';

const fields = [
  'kind',
  'preset',
  'task',
  'taskFile',
  'schema',
  'schemaFile',
  'timeBindings',
  'media',
  'model',
  'fps',
  'mediaResolution',
  'thinking',
  'maxOutputTokens',
  'language',
  'glossary',
  'rubricFile',
  'privacy',
  'projectRoot',
  'cache',
  'maxCostUsd',
  'timeoutSec',
  'label',
  'meta',
];
const normalize = (text) => text.normalize('NFC').replace(/\r\n?/g, '\n');
/** Screen structure and every operator path without touching the filesystem. */
export function requestStructure(raw, cwd = process.cwd()) {
  strict(raw, fields, 'request');
  choice(raw.kind, ['watch', 'inventory', 'critique', 'transcribe'], 'kind');
  const privacy = raw.privacy ?? 'client';
  choice(privacy, ['client', 'non-client'], 'privacy');
  localPath(raw.projectRoot ?? cwd);
  if (raw.projectRoot !== undefined) {
    requireThat(path.isAbsolute(raw.projectRoot), 'projectRoot must be absolute');
  }
  for (const name of ['taskFile', 'schemaFile', 'rubricFile']) {
    if (raw[name] !== undefined) {
      localPath(raw[name]);
    }
  }
  requireThat(Array.isArray(raw.media), 'media must be an array');
  for (const media of raw.media) {
    strict(media, ['path', 'id', 'role', 'startSec', 'endSec'], 'media');
    localPath(media.path);
  }
  return { privacy };
}
/** Enforce the source-size limit using read-only filesystem facts. */
export function validateSourceStats(st) {
  requireThat(st.isFile() && st.size <= 8 * 1024 ** 3, 'media must be regular and at most 8 GiB');
}
/** Validate raw request fields and resolve local text files, without probing media. */
export async function validateRequest(raw, options = {}) {
  try {
    return await resolveRequest(raw, options);
  } catch (e) {
    if (e instanceof UGError) {
      throw e;
    }
    throw new UGError('invalid_request', 'request references an unreadable file or invalid path', 2);
  }
}
async function resolveRequest(raw, { cwd = process.cwd() } = {}) {
  requestStructure(raw, cwd);
  strict(raw, fields, 'request');
  choice(raw.kind, ['watch', 'inventory', 'critique', 'transcribe'], 'kind');
  if (raw.projectRoot !== undefined) {
    requireThat(
      typeof raw.projectRoot === 'string' && path.isAbsolute(raw.projectRoot),
      'projectRoot must be absolute',
    );
  }
  const projectRoot = path.resolve(raw.projectRoot ?? cwd);
  requireThat((await fs.stat(projectRoot)).isDirectory(), 'projectRoot must be a directory');
  const kind = raw.kind,
    allowedPreset = {
      watch: ['cuts', 'watch-basic'],
      inventory: ['inventory'],
      critique: ['critique'],
      transcribe: [],
    }[kind];
  if (raw.preset !== undefined) {
    choice(raw.preset, allowedPreset, 'preset');
  }
  const preset =
    raw.preset ?? (kind === 'inventory' ? 'inventory' : kind === 'critique' ? 'critique' : undefined);
  requireThat(!(raw.task !== undefined && raw.taskFile !== undefined), 'task and taskFile are exclusive');
  requireThat(
    !(raw.schema !== undefined && raw.schemaFile !== undefined),
    'schema and schemaFile are exclusive',
  );
  requireThat(
    !(preset && (raw.schema !== undefined || raw.schemaFile !== undefined || raw.timeBindings !== undefined)),
    'preset cannot have custom schema or bindings',
  );
  if (kind === 'transcribe') {
    for (const f of [
      'preset',
      'task',
      'taskFile',
      'schema',
      'schemaFile',
      'timeBindings',
      'fps',
      'mediaResolution',
      'thinking',
      'maxOutputTokens',
    ]) {
      requireThat(raw[f] === undefined, `${f} is unsupported for transcribe`);
    }
  }
  if (kind === 'inventory') {
    for (const f of ['thinking', 'rubricFile']) {
      requireThat(raw[f] === undefined, `${f} is unsupported for inventory`);
    }
  }
  if (kind !== 'transcribe') {
    for (const f of ['language', 'glossary']) {
      requireThat(raw[f] === undefined, `${f} is only for transcribe`);
    }
  }
  if (kind !== 'critique') {
    requireThat(raw.rubricFile === undefined, 'rubricFile is only for critique');
  }
  const file = async (name, max) =>
    normalize(await readText(path.resolve(projectRoot, string(raw[name], 32768, name, true)), max));
  let task =
    raw.taskFile !== undefined
      ? await file('taskFile', 262144)
      : raw.task === undefined
        ? ''
        : normalize(string(raw.task, 32768, 'task'));
  requireThat(
    Buffer.byteLength(task) <= (preset ? 4096 : raw.taskFile !== undefined ? 262144 : 32768),
    'task exceeds byte bound',
  );
  let schema = raw.schema;
  if (raw.schemaFile !== undefined) {
    const text = await file('schemaFile', 65536);
    try {
      schema = JSON.parse(text);
    } catch {
      throw new UGError('invalid_request', 'schemaFile is not valid JSON', 2);
    }
  }
  if (schema !== undefined) {
    validateSchema(schema);
  }
  if (kind === 'watch' && !preset) {
    requireThat(task.trim() && schema !== undefined, 'watch needs preset or task and schema');
  }
  const packaged = preset ? await loadPreset(preset) : null;
  const d = packaged && !raw.model ? packaged.defaults : defaults(kind, preset, raw.model);
  requireThat(
    Object.hasOwn(MODELS, d.model) && MODELS[d.model].kinds.includes(kind),
    'unsupported model or kind',
  );
  const r = {
    ...d,
    ...raw,
    projectRoot,
    task,
    schema,
    preset,
    privacy: raw.privacy ?? 'client',
    cache: raw.cache ?? 'use',
    label: raw.label ?? '',
    meta: raw.meta ?? {},
    timeBindings: raw.timeBindings ?? [],
  };
  for (const f of ['taskFile', 'schemaFile', 'rubricFile']) {
    delete r[f];
  }
  choice(r.privacy, ['client', 'non-client'], 'privacy');
  choice(r.cache, ['use', 'refresh', 'off'], 'cache');
  if (kind !== 'transcribe') {
    number(r.fps, 0.1, 10, 'fps');
    choice(r.mediaResolution, ['low', 'medium', 'high'], 'mediaResolution');
    choice(r.thinking, MODELS[r.model].thinking, 'thinking');
    number(r.maxOutputTokens, 256, 32768, 'maxOutputTokens', true);
  } else {
    delete r.fps;
    delete r.mediaResolution;
    delete r.thinking;
    delete r.maxOutputTokens;
    r.language = raw.language ?? 'ro-RO';
    choice(r.language, ['ro-RO', 'en-US'], 'language');
  }
  if (raw.maxCostUsd !== undefined) {
    number(raw.maxCostUsd, 0.001, 20, 'maxCostUsd');
  }
  if (raw.timeoutSec !== undefined) {
    number(raw.timeoutSec, 30, 1800, 'timeoutSec');
  }
  string(r.label, 64, 'label');
  strict(r.meta, Object.keys(r.meta ?? {}), 'meta');
  requireThat(Buffer.byteLength(JSON.stringify(r.meta)) <= 4096, 'meta exceeds 4 KiB');
  if (raw.glossary !== undefined) {
    requireThat(Array.isArray(raw.glossary) && raw.glossary.length <= 200, 'glossary exceeds 200');
    for (const pair of raw.glossary) {
      strict(pair, ['from', 'to'], 'alias');
      string(pair.from, 64, 'from', true);
      string(pair.to, 64, 'to', true);
      requireThat(pair.from.trim().split(/\s+/u).length <= 4, 'glossary from must contain 1-4 words');
      requireThat(
        pair.from
          .trim()
          .split(/\s+/u)
          .every((word) => /[\p{L}\p{N}]/u.test(word)),
        'glossary aliases must contain words',
      );
    }
  }
  if (raw.rubricFile !== undefined) {
    r.rubric = await file('rubricFile', 65536);
    requireThat(Buffer.byteLength(r.rubric) <= 65536, 'rubric exceeds 64 KiB');
  }
  requireThat(
    Array.isArray(raw.media) &&
      raw.media.length >= 1 &&
      raw.media.length <= (kind === 'inventory' ? 200 : kind === 'watch' ? 8 : 1),
    'invalid media count',
  );
  const ids = new Set();
  r.media = [];
  for (const m of raw.media) {
    strict(m, ['path', 'id', 'role', 'startSec', 'endSec'], 'media');
    requireThat(
      typeof m.id === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(m.id) && !ids.has(m.id),
      'invalid or duplicate media id',
    );
    ids.add(m.id);
    choice(m.role, ['video', 'audio'], 'role');
    if (['inventory', 'critique'].includes(kind)) {
      requireThat(m.role === 'video', 'kind requires video');
    }
    string(m.path, 32768, 'media path', true);
    const source = path.resolve(projectRoot, m.path),
      st = await fs.stat(source);
    validateSourceStats(st);
    for (const k of ['startSec', 'endSec']) {
      if (m[k] !== undefined) {
        number(m[k], 0, Number.MAX_SAFE_INTEGER, k);
      }
    }
    requireThat(m.endSec === undefined || m.endSec > (m.startSec ?? 0), 'endSec must exceed startSec');
    r.media.push({
      ...m,
      path: source,
      startSec: m.startSec ?? 0,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ino: st.ino,
    });
  }
  validateBindings(r.timeBindings, [...ids], r.schema);
  if (kind === 'transcribe') {
    r.timeBindings = ['words', 'silences', 'corrections'].flatMap((field) =>
      ['start_s', 'end_s'].map((name, i) => ({
        path: `/${field}/*/${name}`,
        kind: i ? 'rangeEnd' : 'rangeStart',
        media: { fixed: r.media[0].id },
      })),
    );
  } else if (preset) {
    await resolvePreset(r, packaged);
  }
  return r;
}
/** Read and parse a bounded request file. */
export async function readRequest(file) {
  localPath(file);
  try {
    return JSON.parse(await readText(file, 524288));
  } catch {
    throw new UGError('invalid_request', 'request is unreadable, oversized or invalid JSON', 2);
  }
}
