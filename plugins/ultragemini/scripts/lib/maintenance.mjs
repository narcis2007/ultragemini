import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { contained, remove, identifier, RUN_ID, CACHE_KEY } from './paths.mjs';
import { readJson, lock, atomic } from './files.mjs';
import { runDir, liveLease, cancelRun } from './store.mjs';
import { records, transition } from './journal.mjs';
import { recoverReservations, readLedger, totals, openReservations, ledgerUsage } from './ledger.mjs';
import { envelope } from './envelope.mjs';
import { requireThat, UGError } from './errors.mjs';
import { cleanupPrepared } from './prep.mjs';
import { reconcile } from './upload.mjs';
import { linkedSignal } from './rest.mjs';
import { resultMetadata } from './completion.mjs';

/** Snapshot leases and the cache keys protected by all active runs. */
export async function active(ctx, { deadline = Infinity } = {}) {
  const runs = [],
    keys = new Set(),
    base = await contained(ctx.root, ctx.dir, 'runs');
  for (const id of await fs.readdir(base)) {
    requireThat(Date.now() < deadline, 'maintenance deadline exceeded', 'maintenance_timeout', 1);
    if (RUN_ID.test(id)) {
      const dir = await runDir(ctx, id),
        status = await readJson(await contained(ctx.root, dir, 'status.json'), true, 128 * 1024);
      const live = liveLease(status);
      runs.push({ id, dir, status, live });
      if (live) {
        for (const key of status?.cacheKeysInUse ?? []) {
          keys.add(key);
        }
      }
    }
  }
  return { runs, keys };
}
/** Recover dead owners, reconcile same-key remote files, and expire inactive local artifacts. */
export async function gc(ctx, keyId, { limitMs = Infinity, client, signal, afterSnapshot } = {}) {
  const start = Date.now(),
    report = { recovered: [], repaired: [], removed: [], pending: [], skippedKeys: [] };
  return lock(
    ctx.root,
    await contained(ctx.root, ctx.dir, 'gc.lock'),
    async () => {
      const snapshot = await active(ctx, { deadline: start + limitMs });
      await afterSnapshot?.();
      const cleanupScratch = async (r) => {
        // A malformed result cannot authorize keeping prepared client media indefinitely.
        if (r.status && (!r.status.retainedPreparation || r.malformedResult)) {
          await cleanupPrepared(ctx, r.id, new AbortController().signal);
        }
      };
      for (const r of snapshot.runs) {
        if (Date.now() - start >= limitMs) {
          break;
        }
        if (r.live) {
          continue;
        }
        if (!r.status?.state && r.status) {
          const repair = async (metadata) => {
            if (metadata.state && (!metadata.runId || metadata.runId === r.id)) {
              Object.assign(r.status, metadata, { phase: 'cleanup', cacheKeysInUse: [] });
              r.status.budget = totals(await readLedger(ctx), {
                runId: r.id,
                invocationId: r.status.invocationId,
              });
              await ctx.write(path.join(r.dir, 'status.json'), r.status);
              report.repaired.push(r.id);
            } else {
              r.malformedResult = true;
              report.deferred = true;
            }
          };
          const existing = await resultMetadata(ctx, r.dir);
          if (existing) {
            await repair(existing);
            await cleanupScratch(r);
            continue;
          }
          await recoverReservations(ctx, r.id, r.status.invocationId);
          const request = (await readJson(await contained(ctx.root, r.dir, 'request.json'), true)) ?? {};
          const events = await readLedger(ctx);
          const result = envelope(request, r.id, ctx.policy, {
            invocationId: r.status.invocationId,
            cost: totals(events, { runId: r.id, invocationId: r.status.invocationId }),
            usage: ledgerUsage(events, r.id, r.status.invocationId),
            attempts: events.filter(
              (e) =>
                e.runId === r.id &&
                e.type === 'reserve' &&
                (!r.status.invocationId || e.invocationId === r.status.invocationId),
            ).length,
            error: new UGError('abandoned', 'owner exited without cleanup'),
          });
          result.state = 'abandoned';
          const published = await atomic(ctx.root, path.join(r.dir, 'result.json'), result, true, {
            exclusive: true,
          });
          if (!published) {
            await repair((await resultMetadata(ctx, r.dir)) ?? {});
            await cleanupScratch(r);
            continue;
          }
          r.status.state = 'abandoned';
          r.status.phase = 'cleanup';
          await ctx.write(path.join(r.dir, 'status.json'), r.status);
          report.recovered.push(r.id);
        }
        // Local scratch ownership comes from the run id, never from paths in a persisted manifest.
        await cleanupScratch(r);
      }
      // Reservations outlive run directories (purge, retention, or an interrupted cleanup).
      const reserved = new Set(openReservations(await readLedger(ctx)).map((e) => e.runId));
      for (const id of reserved) {
        if (Date.now() - start >= limitMs) {
          break;
        }
        const status = await currentStatus(ctx, id);
        if (status !== undefined && !liveLease(status)) {
          await recoverReservations(ctx, id);
        }
      }
      for (const r of await records(ctx)) {
        if (Date.now() - start >= limitMs) {
          break;
        }
        const status = await currentStatus(ctx, r.runId);
        if (
          liveLease(status) ||
          (!status && Date.now() - Date.parse(r.updatedAt) < 120000) ||
          status === undefined
        ) {
          continue;
        }
        if (r.state !== 'deleted') {
          if (client && r.keyId === keyId) {
            const linked = linkedSignal(signal, Math.max(1, Math.min(60000, limitMs - (Date.now() - start))));
            try {
              if (await reconcile(client, ctx, r, linked.signal)) {
                report.removed.push(r.uploadId);
                continue;
              }
            } catch {
              // The journal remains authoritative and retriable after a bounded reconciliation failure.
            } finally {
              linked.close();
            }
          }
          report.pending.push({
            uploadId: r.uploadId,
            runId: r.runId,
            keyMatches: r.keyId === keyId,
            action: r.keyId === keyId ? 'remote_cleanup_pending' : 'configure_original_key',
          });
          if (!client && r.keyId === keyId && ['intent', 'created'].includes(r.state)) {
            await transition(ctx, r.uploadId, 'abandoned_reconcile');
          }
        } else if (r.keyId === keyId && Date.now() - Date.parse(r.updatedAt) > 30 * 86400000) {
          const file = await contained(ctx.root, ctx.dir, 'journal', r.uploadId + '.json');
          await remove(ctx.root, file);
          report.removed.push(r.uploadId);
        }
      }
      for (const r of snapshot.runs) {
        if (!r.live && (r.status?.state || r.malformedResult) && Date.now() - start < limitMs) {
          const days = ctx.policy.retention[r.status.privacy === 'client' ? 'clientRunsDays' : 'runsDays'];
          if (Date.now() - Date.parse(r.status?.startedAt ?? '') > days * 86400000) {
            await remove(ctx.root, r.dir);
            report.removed.push(r.id);
          }
        }
      }
      const dir = await contained(ctx.root, ctx.dir, 'cache');
      for (const name of await fs.readdir(dir)) {
        if (/^[0-9a-f]{64}\.json$/.test(name) && Date.now() - start < limitMs) {
          const key = name.slice(0, -5);
          if (snapshot.keys.has(key)) {
            report.skippedKeys.push(key);
            continue;
          }
          const file = await contained(ctx.root, dir, name),
            entry = await readJson(file);
          if (Date.parse(entry.expiresAt) <= Date.now()) {
            await remove(ctx.root, file);
            report.removed.push(key);
          }
        }
      }
      return report;
    },
    { timeoutMs: Math.min(10000, limitMs) },
  ).catch((error) => {
    if (Number.isFinite(limitMs) && ['storage_busy', 'maintenance_timeout'].includes(error.kind)) {
      return { ...report, deferred: true };
    }
    throw error;
  });
}
/** Target only validated generated paths; live runs and their cache entries are protected. */
export async function purge(ctx, { run, cache, allClient, cancel = false }) {
  const report = { removed: [], skipped: [], pending: [] };
  let snapshot = await active(ctx);
  if (run) {
    identifier(run);
    const r = snapshot.runs.find((r) => r.id === run);
    requireThat(r, 'unknown run');
    if (r.live && cancel) {
      await cancelRun(ctx, run);
      const until = Date.now() + 90000;
      do {
        await pause(100);
        snapshot = await active(ctx);
      } while (snapshot.runs.find((r) => r.id === run)?.live && Date.now() < until);
    }
    requireThat(!snapshot.runs.find((r) => r.id === run)?.live, 'cannot purge live run', 'run_live', 3);
  }
  for (const r of await records(ctx)) {
    if (r.state !== 'deleted' && (allClient || r.runId === run)) {
      report.pending.push({ uploadId: r.uploadId, runId: r.runId });
    }
  }
  for (const r of snapshot.runs) {
    if (r.id === run || (allClient && r.status?.privacy === 'client')) {
      if (r.live) {
        report.skipped.push(r.id);
        continue;
      }
      await recoverReservations(ctx, r.id);
      await remove(ctx.root, r.dir);
      report.removed.push(r.id);
    }
  }
  if (cache) {
    identifier(cache, CACHE_KEY);
  }
  const dir = await contained(ctx.root, ctx.dir, 'cache');
  for (const name of await fs.readdir(dir)) {
    if (/^[0-9a-f]{64}\.json$/.test(name)) {
      const key = name.slice(0, -5),
        file = await contained(ctx.root, dir, name),
        entry = await readJson(file);
      if (key === cache || (allClient && entry.privacy === 'client')) {
        if (snapshot.keys.has(key)) {
          report.skipped.push(key);
          continue;
        }
        await remove(ctx.root, file);
        report.removed.push(key);
      }
    }
  }
  return report;
}

async function currentStatus(ctx, id) {
  try {
    return await readJson(await contained(ctx.root, await runDir(ctx, id), 'status.json'), true, 128 * 1024);
  } catch {
    // Unreadable leases are protected. Missing leases get a journal-age safety margin instead.
    return undefined;
  }
}
