// Adapted from ultracodex (Apache-2.0), Copyright 2026 KingGyuSuh and Narcis Ciobotariu.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { template } from '../plugins/ultragemini/scripts/lib/policy.mjs';
import { home } from '../plugins/ultragemini/scripts/lib/paths.mjs';
import { project } from '../plugins/ultragemini/scripts/lib/store.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CLI = path.join(ROOT, 'plugins/ultragemini/scripts/gemini-node.mjs');
export const simpleSchema = {
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
  additionalProperties: false,
};
export async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ug m1 țest-')),
    storage = path.join(dir, 'home'),
    projectRoot = path.join(dir, 'proiect ș ț');
  await fs.mkdir(projectRoot, { recursive: true });
  await fs.writeFile(path.join(projectRoot, 'clip ț.mp4'), 'offline source');
  const policy = template();
  await fs.mkdir(path.join(projectRoot, '.ultragemini'));
  await fs.writeFile(path.join(projectRoot, '.ultragemini/policy.json'), JSON.stringify(policy));
  const env = {
    ...process.env,
    ULTRAGEMINI_HOME: storage,
    ULTRAGEMINI_TEST_MODE: '1',
    ULTRAGEMINI_TEST_NOW: '2026-10-15T12:00:00Z',
    ULTRAGEMINI_BACKEND: 'echo',
    ULTRAGEMINI_API_KEY: 'ultragemini-test-key',
    ULTRAGEMINI_API_BASE_URL: '',
  };
  const request = {
    kind: 'watch',
    task: 'Describe footage',
    schema: simpleSchema,
    media: [{ id: 'clip', path: 'clip ț.mp4', role: 'video', endSec: 10 }],
    privacy: 'non-client',
    projectRoot,
    meta: { echoResult: { answer: 'yes' } },
  };
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  let sequence = 0;
  const save = async (r = request) => {
    const f = path.join(dir, `request-${sequence++}.json`);
    await fs.writeFile(f, JSON.stringify(r));
    return f;
  };
  const ctx = await project(home(env), policy, env);
  return {
    dir,
    storage,
    projectRoot,
    env,
    request,
    policy,
    ctx,
    save,
    cli: (args, extra = {}) => cli(args, { env, cwd: projectRoot, ...extra }),
    run: async (r = request, args = []) =>
      cli(['run', '--request', await save(r), ...args], { env, cwd: projectRoot }),
  };
}
export function start(args, { env, cwd, timeoutMs = 30000 } = {}) {
  const childEnv = testEnvironment(env);
  const child = spawn(process.execPath, [CLI, ...args], {
    env: childEnv,
    cwd,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '',
    stderr = '';
  child.stdout.on('data', (b) => (stdout += b));
  child.stderr.on('data', (b) => (stderr += b));
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('CLI timed out'));
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        const lines = stdout.trimEnd().split(/\r?\n/);
        assert.equal(lines.length, 1, stdout);
        assert.ok(lines[0].length < 8000);
        assert.ok(stderr.length <= 2000);
        const json = JSON.parse(lines[0]);
        assert.equal(json.ultragemini, 1);
        resolve({ code, json, stdout, stderr });
      } catch (e) {
        reject(e);
      }
    });
  });
  return { child, done };
}
export async function cli(args, options) {
  return start(args, options).done;
}
export function testEnvironment(env = process.env) {
  const safe = { ...env };
  for (const name of ['ULTRAGEMINI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) delete safe[name];
  safe.ULTRAGEMINI_API_KEY = 'ultragemini-test-key';
  return safe;
}
export async function eventually(fn, timeout = 15000) {
  const until = Date.now() + timeout;
  let last;
  do {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await pause(30);
  } while (Date.now() < until);
  throw last ?? new Error('condition did not become true');
}
export async function walk(dir) {
  const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(file)));
    else out.push(file);
  }
  return out;
}
