import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

async function walk(dir, runtime = false) {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, e.name);
    if (e.isDirectory()) await walk(file, runtime);
    else if (runtime && file.endsWith('.mjs')) {
      const lines = (await fs.readFile(file, 'utf8')).split(/\r?\n/);
      for (const [i, line] of lines.entries()) {
        if (line.length > 140) throw new Error(`${file}:${i + 1}: runtime line exceeds 140 characters`);
      }
      await syntax(file);
    } else if (file.endsWith('.mjs')) await syntax(file);
  }
}
async function syntax(file) {
  await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--check', file], { stdio: 'inherit', windowsHide: true });
    const timer = setTimeout(() => p.kill(), 10000);
    p.on('error', reject);
    p.on('close', (code) => {
      clearTimeout(timer);
      code === 0 ? resolve() : reject(new Error(`syntax check failed: ${file}`));
    });
  });
}
await walk('plugins', true);
await walk('tests');
await walk('media-tests');
