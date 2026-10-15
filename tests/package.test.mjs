// Adapted from ultracodex (Apache-2.0), Copyright 2026 KingGyuSuh and Narcis Ciobotariu.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT, walk } from './helpers.mjs';
import { RUNNER_VERSION } from '../plugins/ultragemini/scripts/lib/envelope.mjs';

test('versions, marketplace, private zero-dependency package and shipped licenses', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')),
    plugin = path.join(ROOT, 'plugins/ultragemini'),
    manifest = JSON.parse(await fs.readFile(path.join(plugin, '.claude-plugin/plugin.json'), 'utf8')),
    market = JSON.parse(await fs.readFile(path.join(ROOT, '.claude-plugin/marketplace.json'), 'utf8'));
  assert.equal(pkg.version, RUNNER_VERSION);
  assert.equal(manifest.version, RUNNER_VERSION);
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.scripts.test, 'node --test tests/');
  assert.equal(pkg.scripts.smoke, 'node tools/smoke.mjs');
  assert.equal(pkg.scripts['test:node18'], 'npx -y node@18 --test tests/');
  assert.ok(!pkg.dependencies && !pkg.devDependencies);
  assert.match(
    await fs.readFile(path.join(ROOT, 'CHANGELOG.md'), 'utf8'),
    new RegExp(`^## ${RUNNER_VERSION.replaceAll('.', '\\.')} \\(unreleased\\)`, 'm'),
  );
  assert.deepEqual(
    market.plugins.map((p) => [p.name, p.source]),
    [['ultragemini', './plugins/ultragemini']],
  );
  for (const name of ['LICENSE', 'NOTICE'])
    assert.deepEqual(await fs.readFile(path.join(ROOT, name)), await fs.readFile(path.join(plugin, name)));
});
test('shipped files have portable paths, argv-only children, and one HTTP boundary', async () => {
  for (const file of await walk(path.join(ROOT, 'plugins'))) {
    const text = await fs.readFile(file, 'utf8');
    assert.doesNotMatch(text, /[A-Z]:[\\/](?:Users|home)[\\/]|\/home\/\w+\//i, file);
    if (file.endsWith('.mjs')) {
      assert.doesNotMatch(text, /from ['"](?!node:|\.\.?\/)/, file);
      assert.doesNotMatch(text, /\bfetch\s*\(|from ['"]node:https?['"]|shell:\s*true|execSync\(/, file);
      if (path.basename(file) !== 'rest.mjs') assert.doesNotMatch(text, /fetchImpl\s*\(/, file);
    }
  }
});
