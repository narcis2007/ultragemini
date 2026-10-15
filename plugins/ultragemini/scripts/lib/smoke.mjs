import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { loadPolicy } from './policy.mjs';
import { home, localPath } from './paths.mjs';
import { project } from './store.mjs';
import { readLedger, totals } from './ledger.mjs';
import { records } from './journal.mjs';
import { restClient, pages } from './rest.mjs';
import { run } from './runner.mjs';
import { validateRequest } from './request.mjs';
import { facts } from './backend.mjs';
import { plan } from './planning.mjs';
import { child } from './doctor.mjs';
import { labelFont } from './frames.mjs';
import { normalizeTranscript } from './transcript.mjs';
import { requireThat, strict } from './errors.mjs';
import { readText, parseJson } from './files.mjs';
import { hashSource } from './source.mjs';
import { accountingDate } from './clock.mjs';
import { waitForDeletion } from './upload.mjs';

const fold = (text) =>
  normalizeTranscript(text)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];

/** Resolve npm smoke's project from an explicit argument, npm's invoking directory, or the process cwd. */
export function smokeProjectRoot(argv = process.argv, env = process.env, cwd = process.cwd()) {
  return localPath(argv[2] ?? env.INIT_CWD ?? cwd);
}

/** Generate the measured seven-second visual fixture and a silent clip, without committed media. */
export async function smokeMedia(dir) {
  const font = await labelFont();
  requireThat(font, 'smoke needs an installed font for drawtext', 'environment', 4);
  const escaped = font.replaceAll('\\', '/').replaceAll(':', '\\:').replaceAll("'", "'\\''");
  const file = path.join(dir, 'synthetic.mp4'),
    silent = path.join(dir, 'silent.mp4');
  const filters = [
    "drawbox=color=red:t=fill:enable='lt(t,2)'",
    "drawbox=color=blue:t=fill:enable='gte(t,2)*lt(t,4.5)'",
    ...[
      ['UNU', 'lt(t,2)'],
      ['DOI', 'gte(t,2)*lt(t,4.5)'],
      ['TEST', 'gte(t,4.5)'],
    ].map(
      ([text, enable]) =>
        `drawtext=fontfile='${escaped}':text='${text}':fontsize=44:` +
        `fontcolor=white:x=(w-tw)/2:y=(h-th)/2:enable='${enable}'`,
    ),
  ].join(',');
  const common = ['-hide_banner', '-v', 'error', '-nostdin', '-y', '-filter_threads', '2'];
  const result = await child(
    'ffmpeg',
    [
      ...common,
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=320x568:r=30:d=7',
      '-f',
      'lavfi',
      '-i',
      'aevalsrc=sin(2*PI*if(lt(t\\,4.5)\\,440\\,880)*t):s=16000:d=7',
      '-vf',
      filters,
      '-c:v',
      'libx264',
      '-threads',
      '2',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ac',
      '1',
      '-b:a',
      '96k',
      '-shortest',
      file,
    ],
    { timeoutMs: 60000 },
  );
  requireThat(result.code === 0, 'smoke synthetic fixture generation failed', 'environment', 4);
  const quiet = await child(
    'ffmpeg',
    [
      ...common,
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=320x568:r=30:d=1',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=16000:cl=mono',
      '-t',
      '1',
      '-c:v',
      'libx264',
      '-threads',
      '2',
      '-preset',
      'ultrafast',
      '-c:a',
      'aac',
      '-shortest',
      silent,
    ],
    { timeoutMs: 60000 },
  );
  requireThat(quiet.code === 0, 'smoke silent fixture generation failed', 'environment', 4);
  return { file, silent };
}

/** Run the same bounded smoke cases from the CLI and npm, with a loopback-only fixture seam for core tests. */
export async function smoke({ projectRoot = process.cwd(), env = process.env, mediaFactory } = {}) {
  localPath(projectRoot);
  const root = home(env);
  if (env.ULTRAGEMINI_SMOKE_SPEECH_DIR) {
    localPath(env.ULTRAGEMINI_SMOKE_SPEECH_DIR);
  }
  const policy = await loadPolicy(projectRoot);
  const client = restClient(policy, { env, deadline: Date.now() + 600000 });
  requireThat(!mediaFactory || env.ULTRAGEMINI_TEST_MODE === '1', 'smoke fixture injection is test-only');
  const ctx = await project(root, policy, env);
  const before = await readLedger(ctx);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ug smoke ț-'));
  const cases = [],
    envelopes = [],
    models = new Set();
  try {
    const media = await (mediaFactory ?? smokeMedia)(dir);
    const base = { projectRoot, privacy: 'non-client', cache: 'off' };
    const cuts = {
      ...base,
      kind: 'watch',
      preset: 'cuts',
      media: [{ id: 'clip', path: media.file, role: 'video' }],
      ...(media.meta ? { meta: media.meta } : {}),
    };
    const silent = {
      ...base,
      kind: 'transcribe',
      media: [{ id: 'audio', path: media.silent, role: 'video' }],
      ...(media.silentMeta ? { meta: media.silentMeta } : {}),
    };
    let speech, manifest;
    if (env.ULTRAGEMINI_SMOKE_SPEECH_DIR) {
      const speechDir = path.resolve(env.ULTRAGEMINI_SMOKE_SPEECH_DIR);
      manifest = parseJson(
        await readText(path.join(speechDir, 'manifest.json'), 65536),
        'smoke speech manifest',
      );
      strict(manifest, ['transcript', 'sha256', 'license', 'source', 'language'], 'smoke speech manifest');
      const file = path.join(speechDir, 'speech.wav');
      requireThat(
        typeof manifest.transcript === 'string' &&
          fold(manifest.transcript).length > 0 &&
          typeof manifest.license === 'string' &&
          manifest.license.length > 0 &&
          typeof manifest.source === 'string' &&
          manifest.source.length > 0 &&
          /^[a-f0-9]{64}$/.test(manifest.sha256),
        'invalid smoke speech manifest',
        'invalid_request',
        2,
      );
      const source = await hashSource(file);
      requireThat(source.sha256 === manifest.sha256, 'smoke speech sha256 mismatch', 'source_changed', 2);
      speech = {
        ...base,
        kind: 'transcribe',
        language: manifest.language ?? 'ro-RO',
        media: [{ id: 'speech', path: file, role: 'audio' }],
      };
    }
    let plannedUsd = 0;
    for (const raw of [cuts, cuts, silent, ...(speech ? [speech] : [])]) {
      const r = await validateRequest(raw);
      const f = await facts(r, {
        testMode: env.ULTRAGEMINI_TEST_MODE === '1' && env.ULTRAGEMINI_PREP === 'passthrough',
      });
      plannedUsd += plan(r, f, accountingDate(env)).estimatedCostUsd.high;
    }
    requireThat(plannedUsd <= 1, 'smoke planned total exceeds $1.00', 'budget', 3);
    let sequence = 0;
    const invoke = async (raw, transport) => {
      const request = path.join(dir, `request-${++sequence}.json`);
      await fs.writeFile(request, JSON.stringify(raw), { mode: 0o600 });
      const response = await run({ request, env: { ...env, ULTRAGEMINI_TRANSPORT: transport ?? 'auto' } });
      envelopes.push(response.value);
      models.add(response.value.provenance.model);
      return response.value;
    };
    for (const transport of ['auto', 'files']) {
      const value = await invoke(cuts, transport);
      const found = value.result?.cuts?.map((cut) => cut.t_s) ?? [];
      let ok = value.ok && [2, 4.5].every((time) => found.some((cut) => Math.abs(cut - time) <= 0.3));
      const deletionChecks = [];
      if (transport === 'files') {
        const uploads = (await records(ctx)).filter(
          (record) => record.runId === value.runId && record.remoteName,
        );
        ok &&= uploads.length > 0;
        for (const upload of uploads) {
          const check = await waitForDeletion(client, upload.remoteName, {
            interval: env.ULTRAGEMINI_TEST_MODE === '1' ? Number(env.ULTRAGEMINI_TEST_POLL_MS ?? 1000) : 1000,
          });
          deletionChecks.push({ name: upload.remoteName, ...check });
          ok &&= check.gone;
        }
      }
      cases.push({
        name: transport === 'auto' ? 'cuts_inline' : 'cuts_files',
        ok,
        detail: {
          ...(value.error ? { error: value.error.message } : {}),
          cuts: found,
          cleanup: value.provenance.cleanup,
          ...(transport === 'files' ? { deletionChecks } : {}),
        },
      });
    }
    if (speech) {
      const value = await invoke(speech);
      const expected = fold(manifest.transcript),
        actual = fold(value.result?.text ?? '');
      let cursor = 0;
      for (const word of actual) {
        if (word === expected[cursor]) {
          cursor++;
        }
      }
      cases.push({
        name: 'positive_speech',
        ok: value.ok && cursor === expected.length,
        detail: { matched: cursor, expected: expected.length, language: speech.language },
      });
    } else {
      cases.push({
        name: 'positive_speech',
        ok: true,
        skipped: true,
        detail: 'skipped: ULTRAGEMINI_SMOKE_SPEECH_DIR is absent',
      });
    }
    const quiet = await invoke(silent);
    cases.push({
      name: 'silent_transcription',
      ok: quiet.ok && quiet.result?.outcome === 'no_speech_confirmed',
      detail: quiet.result ?? quiet.error,
    });
    const smokeRuns = new Set(envelopes.map((value) => value.runId));
    const uploads = (await records(ctx)).filter((record) => smokeRuns.has(record.runId));
    const files = await pages(client, '/v1beta/files', 'files', 100);
    cases.push({
      name: 'upload_cleanup',
      ok:
        uploads.every((record) => record.state === 'deleted') &&
        !files.some((file) => uploads.some((record) => record.displayName === file.displayName)),
      detail: {
        uploads: uploads.length,
        deleted: uploads.filter((record) => record.state === 'deleted').length,
      },
    });
    const after = await readLedger(ctx),
      delta = after.slice(before.length);
    const cost = envelopes.reduce(
      (sum, value) => sum + value.provenance.costUsd.estimated + value.provenance.costUsd.uncertain,
      0,
    );
    const ok = cases.every((item) => item.ok);
    return {
      value: {
        ultragemini: 1,
        runnerVersion: '0.1.0',
        ok,
        cases,
        models: [...models],
        plannedUsd,
        totalCostUsd: cost,
        ledgerDelta: { events: delta.length, ...totals(delta) },
      },
      exitCode: ok ? 0 : 1,
      root,
      write: ctx.write,
    };
  } finally {
    // Only this newly created flat directory is owned here; never remove the supplied speech directory.
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      requireThat(entry.isFile() && !entry.isSymbolicLink(), 'unexpected smoke temp entry', 'storage', 1);
      await fs.unlink(path.join(dir, entry.name));
    }
    await fs.rmdir(dir);
  }
}
