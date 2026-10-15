import fs from 'node:fs/promises';
import path from 'node:path';
import { contained, identifier } from './paths.mjs';
import { lock, readText, parseJson } from './files.mjs';
import { requireThat, UGError } from './errors.mjs';
import { clean } from './output.mjs';
import { accountingDate } from './clock.mjs';
import { sumUsage, unknownUsage, zeroUsage } from './usage.mjs';

const types = ['reserve', 'settle', 'release', 'uncertain', 'cache_hit'];
const group = (e) => `${e.runId}:${e.invocationId ? e.invocationId + ':' : ''}${e.batch}:${e.attempt}`;
const invocationPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function validateEvent(e) {
  identifier(e.runId);
  requireThat(
    e.invocationId === undefined || invocationPattern.test(e.invocationId),
    'invalid invocation id',
  );
  requireThat(
    types.includes(e.type) &&
      Number.isFinite(e.usd) &&
      e.usd >= 0 &&
      Number.isSafeInteger(e.batch) &&
      e.batch >= 0 &&
      Number.isSafeInteger(e.attempt) &&
      e.attempt >= 0,
    'invalid ledger counters',
  );
  requireThat(
    e.eventId === `${group(e)}:${e.type}` &&
      typeof e.ts === 'string' &&
      Number.isFinite(Date.parse(e.ts)) &&
      typeof e.model === 'string' &&
      ['client', 'non-client'].includes(e.privacy),
    'invalid ledger identity',
  );
  if (e.usage) {
    requireThat(
      Object.keys(e.usage).every((k) =>
        ['inputTokens', 'outputTokens', 'thinkingTokens', 'toolTokens', 'cachedInputTokens'].includes(k),
      ) && Object.values(e.usage).every((n) => n === null || (Number.isSafeInteger(n) && n >= 0)),
      'invalid ledger usage',
    );
  }
}
/** Read the append-only journal; malformed accounting is never treated as zero spend. */
export async function readLedger(ctx, lockOptions) {
  return lock(ctx.root, path.join(ctx.dir, 'ledger.lock'), () => readUnlocked(ctx), lockOptions);
}
async function readUnlocked(ctx) {
  const file = await contained(ctx.root, ctx.dir, 'ledger.jsonl');
  let text;
  try {
    text = await readText(file, 64 * 1024 * 1024);
  } catch (e) {
    if (e.code === 'ENOENT') {
      return [];
    }
    throw e;
  }
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const event = parseJson(line, 'ledger record');
      validateEvent(event);
      return event;
    });
}
/** Calculate each reservation once, using its single terminal outcome. */
export function totals(events, { day, runId, invocationId, since } = {}) {
  const groups = new Map();
  for (const e of events) {
    if (e.type !== 'cache_hit') {
      const k = group(e),
        r = groups.get(k) ?? {};
      r[e.type] = e;
      groups.set(k, r);
    }
  }
  const out = { reservedUsd: 0, settledUsd: 0, uncertainUsd: 0, totalUsd: 0 };
  for (const r of groups.values()) {
    const e = r.settle ?? r.uncertain ?? r.release ?? r.reserve;
    const admitted = r.reserve?.ts ?? e?.ts;
    if (
      !e ||
      (runId && e.runId !== runId) ||
      (invocationId && e.invocationId !== invocationId) ||
      (day && admitted.slice(0, 10) !== day) ||
      (since && admitted < since)
    ) {
      continue;
    }
    if (e.type === 'settle') {
      out.settledUsd += e.usd;
    } else if (e.type === 'uncertain') {
      out.uncertainUsd += e.usd;
    } else if (e.type === 'reserve') {
      out.reservedUsd += e.usd;
    }
  }
  out.totalUsd = out.reservedUsd + out.settledUsd + out.uncertainUsd;
  return out;
}
async function append(ctx, event) {
  const file = await contained(ctx.root, ctx.dir, 'ledger.jsonl'),
    h = await fs.open(file, 'a', 0o600);
  try {
    await h.writeFile(JSON.stringify(clean(event)) + '\n');
    await h.sync();
  } finally {
    await h.close();
  }
}
/** Atomically admit or resolve an attempt; duplicate outcomes are idempotent. */
export async function ledgerEvent(
  ctx,
  raw,
  { perRun = Infinity, perDay = Infinity, lockOptions, beforeAppend } = {},
) {
  requireThat(types.includes(raw.type) && Number.isFinite(raw.usd) && raw.usd >= 0, 'invalid ledger event');
  return lock(
    ctx.root,
    path.join(ctx.dir, 'ledger.lock'),
    async () => {
      const events = await readUnlocked(ctx),
        event = {
          ts: accountingDate(ctx.env),
          runId: raw.runId,
          ...(raw.invocationId !== undefined ? { invocationId: raw.invocationId } : {}),
          batch: raw.batch ?? 0,
          attempt: raw.attempt ?? 0,
          type: raw.type,
          model: raw.model,
          privacy: raw.privacy,
          usd: raw.usd,
        };
      event.eventId = `${group(event)}:${event.type}`;
      if (raw.usage) {
        event.usage = Object.fromEntries(
          ['inputTokens', 'outputTokens', 'thinkingTokens', 'toolTokens', 'cachedInputTokens'].map((k) => [
            k,
            raw.usage[k] ?? null,
          ]),
        );
      }
      validateEvent(event);
      const existing = events.find((e) => e.eventId === event.eventId);
      if (existing) {
        return existing;
      }
      const related = events.filter((e) => group(e) === group(event));
      if (event.type === 'reserve') {
        requireThat(!related.length, 'attempt already exists');
        if (
          totals(events, { runId: raw.runId, invocationId: event.invocationId }).totalUsd + raw.usd >
            perRun + 1e-12 ||
          totals(events, { day: event.ts.slice(0, 10) }).totalUsd + raw.usd > perDay + 1e-12
        ) {
          throw new UGError('budget', 'reservation exceeds run or UTC daily budget', 3);
        }
      } else if (event.type !== 'cache_hit') {
        requireThat(
          related.some((e) => e.type === 'reserve'),
          'missing reservation',
        );
        const outcome = related.find((e) => ['settle', 'release', 'uncertain'].includes(e.type));
        if (outcome) {
          return outcome;
        }
      }
      await beforeAppend?.(event);
      await append(ctx, event);
      return event;
    },
    lockOptions,
  );
}
/** Resolve orphaned reservations as uncertain, exactly once. */
export async function recoverReservations(ctx, runId, invocationId) {
  const events = await readLedger(ctx);
  for (const e of openReservations(events).filter(
    (e) => e.runId === runId && (!invocationId || e.invocationId === invocationId),
  )) {
    await ledgerEvent(ctx, { ...e, type: 'uncertain', usage: unknownUsage() });
  }
}
/** Reconstruct settled usage without treating unresolved or uncertain delivered attempts as zero. */
export function ledgerUsage(events, runId, invocationId) {
  const values = events.filter(
    (e) => e.runId === runId && (!invocationId || e.invocationId === invocationId),
  );
  const attempts = values
    .filter((e) => ['settle', 'uncertain', 'release'].includes(e.type))
    .map((e) => {
      if (e.type === 'release') {
        return zeroUsage();
      }
      if (e.type === 'uncertain') {
        return unknownUsage();
      }
      const usage = unknownUsage();
      for (const key of [
        'inputTokens',
        'outputTokens',
        'thinkingTokens',
        'toolTokens',
        'cachedInputTokens',
      ]) {
        usage[key] = e.usage?.[key] ?? null;
      }
      return usage;
    });
  return sumUsage([...attempts, ...openReservations(values).map(() => unknownUsage())]);
}
/** Return only reservations without a terminal outcome, retaining batch and attempt identities. */
export function openReservations(events) {
  const resolved = new Set(
    events.filter((e) => ['settle', 'release', 'uncertain'].includes(e.type)).map(group),
  );
  return events.filter((e) => e.type === 'reserve' && !resolved.has(group(e)));
}
