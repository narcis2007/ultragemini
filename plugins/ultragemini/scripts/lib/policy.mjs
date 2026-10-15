import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { strict, string, number, choice, requireThat, UGError } from './errors.mjs';
import { readJson, atomic, lock } from './files.mjs';
import { directory, contained, localPath } from './paths.mjs';
import { addSecrets } from './output.mjs';

/** Safe initial policy; authorization must be supplied by the operator. */
export function template() {
  return {
    version: 1,
    projectId: 'new-project',
    provider: {
      kind: 'gemini-developer-api',
      keyEnv: 'ULTRAGEMINI_API_KEY',
      googleProject: 'operator-declared name',
      billing: 'operator-verified-paid',
    },
    clientFootage: { allowed: false, basis: '', approvedBy: '', approvedAt: '' },
    retention: { runsDays: 7, clientRunsDays: 2, cacheDays: 30, clientCacheDays: 7 },
    budgets: { perRunUsd: 1, perDayUsd: 5 },
  };
}
/** Validate the policy, rejecting every unknown field. */
export function validatePolicy(p) {
  try {
    strict(p, ['version', 'projectId', 'provider', 'clientFootage', 'retention', 'budgets'], 'policy');
    requireThat(
      p.version === 1 && typeof p.projectId === 'string' && /^[a-z0-9][a-z0-9-]{2,40}$/.test(p.projectId),
      'invalid version or projectId',
    );
    strict(p.provider, ['kind', 'keyEnv', 'googleProject', 'billing'], 'provider');
    requireThat(
      p.provider.kind === 'gemini-developer-api' &&
        typeof p.provider.keyEnv === 'string' &&
        /^[A-Z][A-Z0-9_]{2,63}$/.test(p.provider.keyEnv) &&
        !['GEMINI_API_KEY', 'GOOGLE_API_KEY'].includes(p.provider.keyEnv),
      'invalid provider or dedicated keyEnv',
    );
    string(p.provider.googleProject, 100, 'googleProject');
    choice(p.provider.billing, ['operator-verified-paid', 'free-quota'], 'billing');
    strict(p.clientFootage, ['allowed', 'basis', 'approvedBy', 'approvedAt'], 'clientFootage');
    requireThat(typeof p.clientFootage.allowed === 'boolean', 'allowed must be boolean');
    string(p.clientFootage.basis, 500, 'basis');
    string(p.clientFootage.approvedBy, 100, 'approvedBy');
    string(p.clientFootage.approvedAt, 40, 'approvedAt');
    const at = p.clientFootage.approvedAt;
    requireThat(
      !at ||
        (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(at) &&
          Number.isFinite(Date.parse(at)) &&
          new Date(at.slice(0, 10)).toISOString().slice(0, 10) === at.slice(0, 10)),
      'approvedAt must be ISO time',
    );
    strict(p.retention, ['runsDays', 'clientRunsDays', 'cacheDays', 'clientCacheDays'], 'retention');
    for (const k of ['runsDays', 'cacheDays', 'clientRunsDays', 'clientCacheDays']) {
      number(p.retention[k], 1, k.startsWith('client') ? 30 : 365, k, true);
    }
    strict(p.budgets, ['perRunUsd', 'perDayUsd'], 'budgets');
    number(p.budgets.perRunUsd, 0.01, 50, 'perRunUsd');
    number(p.budgets.perDayUsd, 0.01, 500, 'perDayUsd');
    return p;
  } catch (e) {
    throw new UGError('policy', e.message, 3);
  }
}
/** Load only the configured credential and register it for redaction. */
export async function loadPolicy(projectRoot, env = process.env) {
  localPath(projectRoot);
  try {
    const p = await readJson(path.join(projectRoot, '.ultragemini', 'policy.json'), false, 16384);
    if (p?.provider?.keyEnv && typeof p.provider.keyEnv === 'string') {
      addSecrets(env[p.provider.keyEnv]);
    }
    return validatePolicy(p);
  } catch (e) {
    if (e.kind === 'policy') {
      throw e;
    }
    throw new UGError('policy', 'project policy missing or unreadable; run policy init', 3);
  }
}
/** Refuse unauthorized client data before any backend operation. */
export function privacyGate(p, privacy) {
  const c = p.clientFootage;
  if (privacy === 'client' && !(c.allowed && c.basis.trim() && c.approvedBy.trim() && c.approvedAt)) {
    throw new UGError('privacy', 'client footage requires recorded authorization', 3);
  }
}
/** Create the template without overwriting an existing operator policy. */
export async function initPolicy(projectRoot) {
  localPath(projectRoot);
  const dir = path.join(projectRoot, '.ultragemini');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'policy.json'),
    h = await fs.open(file, 'wx', 0o600).catch((e) => {
      throw new UGError('policy', e.code === 'EEXIST' ? 'policy already exists' : 'cannot create policy', 3);
    });
  try {
    await h.writeFile(JSON.stringify(template(), null, 2) + '\n');
    await h.sync();
  } finally {
    await h.close();
  }
  return { file, policy: template() };
}
/** Fingerprint a key using a private per-install salt; no key fragment is retained. */
export async function keyId(root, key) {
  if (!key) {
    return null;
  }
  await directory(root);
  const file = await contained(root, 'salt');
  return lock(root, await contained(root, 'salt.lock'), async () => {
    let salt = await fs.readFile(file, 'utf8').catch((e) => {
      if (e.code !== 'ENOENT') {
        throw e;
      }
      return null;
    });
    if (!salt) {
      salt = randomBytes(32).toString('hex');
      await atomic(root, file, salt, false);
    }
    return createHash('sha256')
      .update(salt + key)
      .digest('hex')
      .slice(0, 16);
  });
}
/** Validate a future test-origin override without making a network call. */
export function providerOrigin(p, env = process.env) {
  const origin = 'https://generativelanguage.googleapis.com';
  if (env.ULTRAGEMINI_TEST_MODE !== '1' || !env.ULTRAGEMINI_API_BASE_URL) {
    return origin;
  }
  let u;
  try {
    u = new URL(env.ULTRAGEMINI_API_BASE_URL);
  } catch {
    throw new UGError('policy', 'invalid test origin', 3);
  }
  requireThat(
    u.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) &&
      !u.username &&
      !u.password &&
      u.pathname === '/' &&
      !u.search &&
      !u.hash &&
      env[p.provider.keyEnv] === 'ultragemini-test-key',
    'test origin requires loopback HTTP and sentinel key',
    'policy',
    3,
  );
  return u.origin;
}
