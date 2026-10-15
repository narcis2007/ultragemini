import fs from 'node:fs/promises';
import path from 'node:path';
import { project, claim } from '../../plugins/ultragemini/scripts/lib/store.mjs';
import { loadPolicy } from '../../plugins/ultragemini/scripts/lib/policy.mjs';
import { home } from '../../plugins/ultragemini/scripts/lib/paths.mjs';
import { ledgerEvent } from '../../plugins/ultragemini/scripts/lib/ledger.mjs';
import { writeResult } from '../../plugins/ultragemini/scripts/lib/completion.mjs';
const [root, id, kind] = process.argv.slice(2);
const ctx = await project(home(), await loadPolicy(root));
const record = await claim(ctx, id, { kind: 'watch', privacy: 'non-client' });
const invocationId = record.status.invocationId;
if (kind !== 'prep') {
  const base = {
    runId: id,
    invocationId,
    batch: 0,
    attempt: 1,
    model: 'gemini-3.8-flash',
    privacy: 'non-client',
  };
  await ledgerEvent(ctx, { ...base, type: 'reserve', usd: 0.1 });
  await ledgerEvent(ctx, {
    ...base,
    type: 'settle',
    usd: 0.01,
    usage: { inputTokens: 100, outputTokens: 10, thinkingTokens: 0, toolTokens: 0 },
  });
} else {
  await fs.mkdir(path.join(record.dir, 'media'), { mode: 0o700 });
  await fs.writeFile(path.join(record.dir, 'media', 'proxy.mp4'), 'retained preparation', { mode: 0o600 });
}
await writeResult(
  ctx,
  record.dir,
  {
    ultragemini: 1,
    runId: id,
    kind: 'watch',
    ok: true,
    state: 'done',
    // Large enough that reading the complete result through readJson's 8 MiB bound would fail.
    result: { text: 'x'.repeat(9 * 1024 * 1024), decoy: '\"state\":\"abandoned\"' },
    provenance: { retainedPreparation: kind === 'prep' },
  },
  invocationId,
);
process.send('result_published');
// The parent can release the terminal status write, or force-kill us at this exact publication boundary.
await new Promise((resolve) => process.once('message', resolve));
await ctx.write(path.join(record.dir, 'status.json'), { ...record.status, state: 'done', phase: 'cleanup' });
process.disconnect();
