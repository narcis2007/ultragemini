// Adapted from ultracodex (Apache-2.0), Copyright 2026 KingGyuSuh and Narcis Ciobotariu.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './lib/runner.mjs';
import { home, localPath } from './lib/paths.mjs';
import { atomic } from './lib/files.mjs';
import { loadPolicy, initPolicy, keyId } from './lib/policy.mjs';
import { project, runRecord, cancelRun } from './lib/store.mjs';
import { doctor } from './lib/doctor.mjs';
import { gc, purge } from './lib/maintenance.mjs';
import { readLedger, totals } from './lib/ledger.mjs';
import { envelope } from './lib/envelope.mjs';
import { emit, addSecrets } from './lib/output.mjs';
import { requireThat, UGError } from './lib/errors.mjs';
import { frames } from './lib/frames.mjs';
import { prepCommand } from './lib/prep-command.mjs';
import { catalog } from './lib/catalog.mjs';
import { restClient } from './lib/rest.mjs';
import { records } from './lib/journal.mjs';
import { smoke } from './lib/smoke.mjs';

const help = [
  'run --request FILE [--run-id ID] [--plan-only]',
  'status ID [--project-root DIR]',
  'cancel ID [--project-root DIR]',
  'result ID [--project-root DIR]',
  'doctor [--catalog|--smoke] [--project-root DIR]',
  'policy init|show|check [--project-root DIR]',
  'ledger [--since DATE] [--project-root DIR]',
  'gc [--project-root DIR]',
  'purge --run ID|--cache KEY|--all-client [--cancel] [--project-root DIR]',
  'prep --request FILE [--project-root DIR]',
  'frames --media FILE --at T[,T...] [--sheet] [--project-root DIR]',
  '--help',
];
/** Parse a strict command-specific option grammar. */
export function parse(argv) {
  const [command = '--help', ...rest] = argv,
    options = { command, positionals: [] };
  const allowed = {
    run: ['request', 'run-id', 'plan-only'],
    status: ['project-root'],
    cancel: ['project-root'],
    result: ['project-root'],
    doctor: ['catalog', 'smoke', 'project-root'],
    policy: ['project-root'],
    ledger: ['since', 'project-root'],
    gc: ['project-root'],
    purge: ['run', 'cache', 'all-client', 'cancel', 'project-root'],
    '--help': [],
    help: [],
    prep: ['request', 'project-root'],
    frames: ['media', 'at', 'sheet', 'project-root'],
  }[command];
  requireThat(allowed, 'unknown command', 'usage', 2);
  const booleans = ['plan-only', 'catalog', 'smoke', 'all-client', 'cancel', 'sheet'];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--')) {
      options.positionals.push(token);
      continue;
    }
    const key = token.slice(2);
    requireThat(
      allowed.includes(key) && options[key] === undefined,
      'unknown or repeated option',
      'usage',
      2,
    );
    if (booleans.includes(key)) {
      options[key] = true;
    } else {
      requireThat(
        rest[i + 1] !== undefined && !rest[i + 1].startsWith('--'),
        'option requires a value',
        'usage',
        2,
      );
      options[key] = rest[++i];
    }
  }
  const count = options.positionals.length;
  requireThat(
    count === (['status', 'cancel', 'result', 'policy'].includes(command) ? 1 : 0),
    'unexpected or missing positional argument',
    'usage',
    2,
  );
  if (command === 'run' || command === 'prep') {
    requireThat(options.request, `${command} requires --request`, 'usage', 2);
  }
  if (command === 'frames') {
    requireThat(options.media && options.at, 'frames requires --media and --at', 'usage', 2);
  }
  if (command === 'policy') {
    requireThat(
      ['init', 'show', 'check'].includes(options.positionals[0]),
      'unknown policy command',
      'usage',
      2,
    );
  }
  if (command === 'purge') {
    requireThat(
      ['run', 'cache', 'all-client'].filter((k) => options[k]).length === 1 &&
        (!options.cancel || options.run),
      'purge requires exactly one target; --cancel needs --run',
      'usage',
      2,
    );
  }
  if (options['project-root']) {
    localPath(options['project-root']);
    requireThat(path.isAbsolute(options['project-root']), 'project root must be absolute', 'usage', 2);
  }
  for (const key of ['media', 'request']) {
    if (options[key]) {
      localPath(options[key]);
    }
  }
  if (options.since) {
    requireThat(
      /^\d{4}-\d\d-\d\d$/.test(options.since) &&
        Number.isFinite(Date.parse(options.since)) &&
        new Date(options.since).toISOString().slice(0, 10) === options.since,
      'since must be a UTC date',
      'usage',
      2,
    );
  }
  return options;
}
/** Dispatch a command, emitting one redacted bounded JSON line on every path. */
export async function main(argv = process.argv.slice(2)) {
  let root,
    response,
    exitCode = 0,
    output = {};
  addSecrets(process.env.ULTRAGEMINI_API_KEY);
  try {
    root = home();
    output = { root, write: (file, value) => atomic(root, file, value) };
    const o = parse(argv),
      projectRoot = path.resolve(o['project-root'] ?? process.cwd()),
      id = o.positionals[0];
    if (['help', '--help'].includes(o.command)) {
      response = {
        ok: true,
        commands: help,
        exitCodes: { ok: 0, failed: 1, usage: 2, policyOrPrivacy: 3, environment: 4, cancelled: 5 },
      };
    } else if (o.command === 'doctor' && o.smoke) {
      const r = await smoke({ projectRoot });
      response = r.value;
      exitCode = r.exitCode;
      output = { ...output, ...r };
    } else if (o.command === 'prep') {
      const r = await prepCommand({ request: o.request, projectRoot: o['project-root'] });
      response = r.value;
      exitCode = r.exitCode;
      output = { ...output, ...r };
    } else if (o.command === 'run') {
      const r = await run({ request: o.request, runId: o['run-id'], planOnly: o['plan-only'] });
      response = r.value;
      exitCode = r.exitCode;
      output = { ...output, ...r };
    } else if (o.command === 'policy' && id === 'init') {
      response = { ok: true, ...(await initPolicy(projectRoot)) };
    } else if (o.command === 'doctor') {
      response = o.catalog ? await catalog(await loadPolicy(projectRoot)) : await doctor(root, projectRoot);
      exitCode = response.ok ? 0 : o.catalog ? 1 : 4;
    } else {
      const policy = await loadPolicy(projectRoot);
      if (o.command === 'policy') {
        response = { ok: true, valid: true, policy };
      } else {
        const ctx = await project(root, policy);
        output.write = ctx.write;
        if (o.command === 'frames') {
          const r = await frames(ctx, { media: o.media, at: o.at, sheet: o.sheet, projectRoot });
          response = r.value;
          exitCode = r.exitCode;
          output = { ...output, ...r };
        } else if (o.command === 'status' || o.command === 'result') {
          const r = await runRecord(ctx, id, o.command === 'result' ? 'result.json' : 'status.json');
          response = o.command === 'result' ? r.value : { ok: true, status: r.value };
          if (o.command === 'result') {
            output.runDir = r.dir;
            exitCode = response.ok
              ? 0
              : response.state === 'cancelled'
                ? 5
                : response.state === 'refused'
                  ? 3
                  : 1;
          }
        } else if (o.command === 'cancel') {
          response = { ok: true, ...(await cancelRun(ctx, id)) };
        } else if (o.command === 'ledger') {
          const events = await readLedger(ctx);
          response = {
            ok: true,
            ...totals(events, { since: o.since }),
            events: events.filter((e) => !o.since || e.ts >= o.since).length,
          };
        } else if (o.command === 'gc') {
          const kid = await keyId(root, process.env[policy.provider.keyEnv]);
          const pending = (await records(ctx)).some((r) => r.state !== 'deleted' && r.keyId === kid);
          const client =
            pending && process.env.ULTRAGEMINI_BACKEND !== 'echo'
              ? restClient(policy, { deadline: Date.now() + 60000 })
              : undefined;
          response = { ok: true, ...(await gc(ctx, kid, { client })) };
        } else if (o.command === 'purge') {
          response = {
            ok: true,
            ...(await purge(ctx, {
              run: o.run,
              cache: o.cache,
              allClient: o['all-client'],
              cancel: o.cancel,
            })),
          };
        }
      }
    }
  } catch (e) {
    response = envelope({}, undefined, undefined, { error: e });
    exitCode = e.exitCode ?? 1;
  }
  try {
    await emit({ ultragemini: 1, runnerVersion: '0.1.0', ...response }, output);
  } catch (e) {
    await emit(
      envelope({}, undefined, undefined, { error: new UGError('storage', 'cannot publish output details') }),
    );
    exitCode = 1;
  }
  return exitCode;
}
// True when node started this file. Compares real paths: through a symlink or a Windows junction, argv[1] keeps the
// link's path while import.meta.url is the real one, and the script then did nothing and exited 0.
function isMainModule() {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isMainModule()) {
  process.exitCode = await main();
}
