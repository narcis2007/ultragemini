// The runner must also run when it is started through a symlink or a Windows junction (argv[1] is then the link's path,
// import.meta.url the real one). Before, it did nothing and exited 0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from './helpers.mjs';

test('gemini-node.mjs runs through a link', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ug-link-')),
    link = path.join(dir, 'repo'),
    script = 'plugins/ultragemini/scripts/gemini-node.mjs';
  await fs.symlink(ROOT, link, 'junction');
  try {
    const run = (root) => spawnSync(process.execPath, [path.join(root, script), '--help'], { encoding: 'utf8', timeout: 30_000 });
    const direct = run(ROOT),
      linked = run(link);
    assert.notEqual(direct.stdout.trim(), '');
    assert.equal(linked.stdout, direct.stdout);
    assert.equal(linked.status, direct.status);
  } finally {
    await fs.unlink(link);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
