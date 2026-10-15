import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setup } from './helpers.mjs';
import { fakeGemini } from './fixtures/fake-gemini.mjs';
import { addSecrets, redact, diagnosticPath, compact } from '../plugins/ultragemini/scripts/lib/output.mjs';
import { validateRequest, readRequest } from '../plugins/ultragemini/scripts/lib/request.mjs';
import { validateValue } from '../plugins/ultragemini/scripts/lib/schema.mjs';
import { readJson } from '../plugins/ultragemini/scripts/lib/files.mjs';
import { readLedger } from '../plugins/ultragemini/scripts/lib/ledger.mjs';
import { smoke } from '../plugins/ultragemini/scripts/lib/smoke.mjs';
import { mapTimes } from '../plugins/ultragemini/scripts/lib/timebind.mjs';

const parserSecret = 'r5-parser-"\\~/cafe\u0301-private';
const malformed = '{' + JSON.stringify(parserSecret) + ': }';
const timeMap = { clip: { windowStartSec: 0, windowEndSec: 10, proxyDurationSec: 10 } };

test('malformed operator JSON never exposes parser excerpts in schema, request, storage or smoke errors', async (t) => {
  const s = await setup(t);
  addSecrets(parserSecret);
  const invalid = path.join(s.projectRoot, 'invalid.json');
  await fs.writeFile(invalid, malformed);
  await assert.rejects(validateRequest({ ...s.request, schema: undefined, schemaFile: invalid }), {
    kind: 'invalid_request',
    message: 'schemaFile is not valid JSON',
    exitCode: 2,
  });
  await assert.rejects(readRequest(invalid), {
    kind: 'invalid_request',
    message: 'request is unreadable, oversized or invalid JSON',
    exitCode: 2,
  });
  await assert.rejects(readJson(invalid), { name: 'SyntaxError', message: 'JSON file is not valid JSON' });
  await fs.writeFile(path.join(s.ctx.dir, 'ledger.jsonl'), malformed + '\n');
  await assert.rejects(readLedger(s.ctx), {
    name: 'SyntaxError',
    message: 'ledger record is not valid JSON',
  });
  await fs.writeFile(path.join(s.ctx.dir, 'ledger.jsonl'), '');
  const fake = await fakeGemini();
  t.after(() => fake.close());
  const speech = path.join(s.dir, 'speech');
  await fs.mkdir(speech);
  await fs.writeFile(path.join(speech, 'manifest.json'), malformed);
  await assert.rejects(
    smoke({
      projectRoot: s.projectRoot,
      env: { ...s.env, ULTRAGEMINI_API_BASE_URL: fake.url, ULTRAGEMINI_SMOKE_SPEECH_DIR: speech },
      mediaFactory: async (dir) => {
        const file = path.join(dir, 'synthetic.mp4');
        await fs.writeFile(file, 'unused synthetic bytes');
        return { file, silent: file };
      },
    }),
    { name: 'SyntaxError', message: 'smoke speech manifest is not valid JSON' },
  );
  assert.equal(fake.state.requests.length, 0);
  s.policy.provider.keyEnv = 'ULTRAGEMINI_R5_DIAGNOSTIC_KEY';
  await fs.writeFile(path.join(s.projectRoot, '.ultragemini', 'policy.json'), JSON.stringify(s.policy));
  const response = await s.cli(
    ['run', '--request', await s.save({ ...s.request, schema: undefined, schemaFile: invalid })],
    {
      env: { ...s.env, ULTRAGEMINI_R5_DIAGNOSTIC_KEY: parserSecret },
    },
  );
  assert.equal(response.code, 2, response.stdout);
  assert.equal(response.json.error.message, 'schemaFile is not valid JSON');
});

test('registered secrets redact original, NFC and NFD forms, including normalized schema-file names', async (t) => {
  const s = await setup(t);
  for (const [prefix, form] of [
    ['r5-compose', 'NFD'],
    ['r5-decompose', 'NFC'],
  ]) {
    const secret = `${prefix}-"\\cafe\u0301~/name`.normalize(form);
    addSecrets(secret, secret, [secret]);
    for (const normalized of [secret, secret.normalize('NFC'), secret.normalize('NFD')]) {
      assert.equal(redact(normalized), '[REDACTED]');
    }
  }
  const secret = 'r5-schema-cafe\u0301/"\\~name';
  addSecrets(secret);
  const file = path.join(s.projectRoot, 'normalized-schema.json');
  await fs.writeFile(file, JSON.stringify({ type: 'object', properties: { [secret]: { type: 'number' } } }));
  const request = await validateRequest({ ...s.request, schema: undefined, schemaFile: file });
  const [name] = Object.keys(request.schema.properties);
  assert.equal(name, secret.normalize('NFC'));
  assert.equal(redact(name), '[REDACTED]');
  const error = captured(() => validateValue({ [name]: 'invalid' }, request.schema));
  assert.equal(error.message, '[REDACTED_PATH]: expected number');
  const value = await compact({ details: error.details });
  assert.deepEqual(value.details, ['[REDACTED_PATH]: expected number']);
});

test('joined raw paths conceal secrets spanning object or array segments without changing ordinary pointers', async () => {
  addSecrets('left~/right', 'array~/0/right', '/prefix~/right');
  assert.equal(diagnosticPath(['left~', 'right']), '[REDACTED_PATH]');
  assert.equal(diagnosticPath(['array~', '0', 'right']), '[REDACTED_PATH]');
  assert.equal(diagnosticPath(['prefix~', 'right']), '[REDACTED_PATH]');
  assert.equal(diagnosticPath(['ordinary/~name', 'value']), '/ordinary~1~0name/value');
  assert.equal(diagnosticPath([]), '');
  const analysis = { 'left~': { right: { media_id: 'unknown' } } };
  const error = captured(() => mapTimes(analysis, [], timeMap));
  assert.equal(error.details.mediaReferences[0].path, '[REDACTED_PATH]');
  const schema = {
    type: 'object',
    properties: {
      'left~': {
        type: 'object',
        anyOf: [{ type: 'object' }, { type: 'null' }],
        properties: { right: { type: 'number' } },
      },
      'array~': {
        type: 'array',
        maxItems: 1,
        items: { type: 'object', properties: { right: { type: 'number' } } },
      },
    },
  };
  const invalid = { 'left~': { right: 'wrong' }, 'array~': [{ right: 'wrong' }] };
  const schemaError = captured(() => validateValue(invalid, schema));
  assert.deepEqual(schemaError.details, [
    '[REDACTED_PATH]: expected number',
    '[REDACTED_PATH]: expected number',
  ]);
  assert.deepEqual((await compact({ details: schemaError.details })).details, schemaError.details);
});

function captured(action) {
  try {
    action();
  } catch (error) {
    return error;
  }
  assert.fail('expected a diagnostic error');
}
