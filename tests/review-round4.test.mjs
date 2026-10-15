import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setup, walk } from './helpers.mjs';
import { mapTimes } from '../plugins/ultragemini/scripts/lib/timebind.mjs';
import { validateValue } from '../plugins/ultragemini/scripts/lib/schema.mjs';
import { addSecrets, compact } from '../plugins/ultragemini/scripts/lib/output.mjs';

const secret = 'r4-private/key~suffix';
const otherSecret = 'r4-other/key~suffix';
const uploadUrl = 'https://uploads.invalid/resumable/session?upload_id=r4-session~marker/part';
const safeAncestor = '/[REDACTED_UPLOAD_URL]/[REDACTED]';
const escape = (value) => value.replaceAll('~', '~0').replaceAll('/', '~1');
const timeMap = { clip: { windowStartSec: 0, windowEndSec: 10, proxyDurationSec: 10.02, proxyVideoFps: 30 } };
const nested = (leaf) => ({ [uploadUrl]: { [secret]: leaf } });
const schemaFor = (leaf) => ({
  type: 'object',
  properties: { [uploadUrl]: { type: 'object', properties: { [secret]: leaf } } },
});

function failure(action, kind) {
  try {
    action();
  } catch (error) {
    assert.equal(error.kind, kind);
    return error;
  }
  assert.fail(`expected ${kind}`);
}
function assertNoNames(text) {
  for (const name of [secret, otherSecret, uploadUrl]) {
    assert.ok(!text.includes(name), 'literal sensitive name leaked');
    assert.ok(!text.includes(escape(name)), 'pointer-escaped sensitive name leaked');
  }
}

test('invalid media diagnostic paths redact names before escaping and keep distinct offending locations', async () => {
  addSecrets(secret, otherSecret);
  const value = {
    [uploadUrl]: {
      [secret]: { media_id: 'unknown-first' },
      [otherSecret]: { media_id: 'unknown-second' },
    },
  };
  const error = failure(() => mapTimes(value, [], timeMap), 'semantic_invalid');
  const expected = [
    { path: safeAncestor + '/media_id', mediaId: 'unknown-first' },
    { path: safeAncestor + '/media_id', mediaId: 'unknown-second' },
  ];
  assert.deepEqual(error.details.mediaReferences, expected);
  const emitted = await compact({ ultragemini: 1, ok: false, details: error.details });
  assert.deepEqual(emitted.details.mediaReferences, expected);
  assertNoNames(JSON.stringify(emitted));
  const ordinary = failure(
    () => mapTimes({ 'normal/~name': { media_id: 'unknown' } }, [], timeMap),
    'semantic_invalid',
  );
  assert.equal(ordinary.details.mediaReferences[0].path, '/normal~1~0name/media_id');
});

test('CLI detail.json contains markers for URL and credential ancestor names', async (t) => {
  const s = await setup(t);
  s.policy.provider.keyEnv = 'ULTRAGEMINI_R4_DIAGNOSTIC_KEY';
  await fs.writeFile(path.join(s.projectRoot, '.ultragemini', 'policy.json'), JSON.stringify(s.policy));
  const request = {
    ...s.request,
    cache: 'off',
    schema: schemaFor({ type: 'object', properties: { media_id: { type: 'string' } } }),
    meta: { echoResult: nested({ media_id: 'invented' }) },
  };
  for (const kind of ['semantic_invalid', 'schema_mismatch']) {
    const raw =
      kind === 'semantic_invalid'
        ? request
        : {
            ...request,
            meta: { echoResult: nested({ media_id: 42 }) },
          };
    const response = await s.cli(['run', '--request', await s.save(raw)], {
      env: { ...s.env, ULTRAGEMINI_R4_DIAGNOSTIC_KEY: secret },
    });
    assert.equal(response.code, 1, response.stdout);
    assert.equal(response.json.error.kind, kind);
    const text = await fs.readFile(response.json.detailFile, 'utf8');
    if (kind === 'semantic_invalid') {
      assert.deepEqual(JSON.parse(text).details.mediaReferences, [
        { path: safeAncestor + '/media_id', mediaId: 'invented' },
      ]);
    } else {
      const message = safeAncestor + '/media_id: expected string';
      assert.equal(response.json.error.message, message);
      assert.deepEqual(JSON.parse(text).details, [message]);
    }
    assertNoNames(response.stdout + response.stderr + text);
  }
  for (const file of await walk(s.storage)) assertNoNames(await fs.readFile(file, 'utf8'));
});

test('clamping warnings and schema diagnostics sanitize each segment before formatting', async () => {
  addSecrets(secret);
  const binding = {
    path: `/${escape(uploadUrl)}/${escape(secret)}/t`,
    kind: 'point',
    media: { fixed: 'clip' },
  };
  const mapped = mapTimes(nested({ t: 10.02 }), [binding], timeMap);
  assert.deepEqual(mapped.warnings, [{ code: 'time_clamped', detail: safeAncestor + '/t' }]);
  assertNoNames(JSON.stringify((await compact({ warnings: mapped.warnings })).warnings));
  const schema = schemaFor({ type: 'object', properties: { t: { type: 'number' } } });
  const error = failure(() => validateValue(nested({ t: 'invalid' }), schema), 'schema_mismatch');
  assert.equal(error.message, safeAncestor + '/t: expected number');
  assert.deepEqual(error.details, [error.message]);
  const missing = failure(
    () =>
      validateValue(
        {},
        {
          type: 'object',
          properties: { [secret]: { type: 'string' } },
          required: [secret],
        },
      ),
    'schema_mismatch',
  );
  assert.equal(missing.message, ': missing [REDACTED]');
  assertNoNames(JSON.stringify({ error: error.message, details: error.details, missing: missing.details }));
});
