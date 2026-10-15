import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  generateBody,
  contentsFor,
  parseGenerate,
  countTokens,
} from '../plugins/ultragemini/scripts/lib/generate.mjs';
import { interactionBody, parseInteraction } from '../plugins/ultragemini/scripts/lib/interactions.mjs';
import { validateFile, activeFile, uploadFile } from '../plugins/ultragemini/scripts/lib/upload.mjs';
import { restClient, pages, providerError } from '../plugins/ultragemini/scripts/lib/rest.mjs';
import { validateRequest } from '../plugins/ultragemini/scripts/lib/request.mjs';
import { setup } from './helpers.mjs';

const fixture = async (name) =>
  JSON.parse(await fs.readFile(new URL(`./fixtures/contract/${name}.json`, import.meta.url)));

test('documented generateContent request keys/nesting and visible response text/usage', async (t) => {
  const s = await setup(t);
  const contract = await fixture('generate-content');
  const request = await validateRequest(s.request, { testMode: true });
  const file = request.media[0].path;
  await fs.writeFile(file, 'a');
  const contents = await contentsFor(request, [{ file, mimeType: 'video/mp4' }]);
  assert.deepEqual(generateBody(request, contents), contract.request);
  const bounded = { type: 'array', minItems: 1, maxItems: 2000, items: { type: 'string' } };
  const body = generateBody({ ...request, schema: bounded }, contents);
  assert.deepEqual(body, {
    ...contract.request,
    generationConfig: {
      ...contract.request.generationConfig,
      responseJsonSchema: { type: 'array', items: { type: 'string' } },
    },
  });
  assert.equal(bounded.maxItems, 2000);
  const parsed = parseGenerate(contract.response);
  assert.equal(parsed.error, null);
  assert.deepEqual(parsed.analysis, { answer: 'yes' });
  assert.equal(parsed.usage.outputTokens, 505);
});

test('documented countTokens, upload finalize, bare file GET/list and models list shapes', async (t) => {
  const s = await setup(t);
  const tokens = await fixture('count-tokens');
  let seen;
  const client = {
    request: async (route, options) => {
      seen = options.body;
      return { body: tokens.response };
    },
  };
  assert.equal(
    await countTokens(client, { model: 'gemini-3.8-flash', maxOutputTokens: 8192 }, tokens.request.contents),
    10,
  );
  assert.deepEqual(seen, tokens.request);
  const files = await fixture('files');
  const pinned = {
    pinned: (url) => assert.equal(new URL(url).origin, 'https://generativelanguage.googleapis.com'),
  };
  assert.equal(validateFile(pinned, files.finalize.file, 1).state, 'PROCESSING');
  const source = path.join(s.projectRoot, s.request.media[0].path);
  await fs.writeFile(source, 'a');
  let startBody;
  const uploadClient = {
    ...pinned,
    request: async (route, options) => {
      if (!options.session) {
        startBody = options.body;
        assert.equal(options.headers['X-Goog-Upload-Protocol'], 'resumable');
        assert.equal(options.headers['X-Goog-Upload-Header-Content-Length'], '1');
        return {
          body: {},
          headers: new Headers({
            'x-goog-upload-status': 'active',
            'x-goog-upload-url': 'https://generativelanguage.googleapis.com/session-placeholder',
          }),
        };
      }
      assert.equal(options.headers['X-Goog-Upload-Command'], 'upload, finalize');
      assert.equal(options.headers['X-Goog-Upload-Offset'], '0');
      return { body: files.finalize, headers: new Headers({ 'x-goog-upload-status': 'final' }) };
    },
  };
  await uploadFile(
    uploadClient,
    s.ctx,
    'contract-upload1',
    '0123456789abcdef',
    { id: 'clip', file: source, bytes: 1, mimeType: 'video/mp4' },
    new AbortController().signal,
  );
  startBody.file.display_name = 'example-upload';
  assert.deepEqual(startBody, files.start);
  const got = await activeFile(
    { ...pinned, request: async () => ({ body: files.get }) },
    files.finalize.file,
    undefined,
    0,
  );
  assert.equal(got.state, 'ACTIVE');
  for (const [field, response] of [
    ['files', files.list],
    ['models', (await fixture('models')).response],
  ]) {
    let page = 0;
    const paged = {
      request: async (route, options) => {
        assert.equal(options.query.get('pageSize'), '100');
        if (page++) assert.equal(options.query.get('pageToken'), 'next-page-placeholder');
        return { body: page === 1 ? response : { [field]: [] } };
      },
    };
    assert.equal((await pages(paged, '/v1beta/' + field, field, 100)).length, 1);
  }
});

test('documented Interactions snake_case request, word_info annotations and both error body shapes', async () => {
  const contract = await fixture('interactions');
  assert.deepEqual(
    interactionBody({ language: 'en-US', uri: 'YOUR_FILE_URI', mimeType: 'audio/mp3' }),
    contract.request,
  );
  const parsed = parseInteraction(contract.response);
  assert.equal(parsed.text, 'Hello world');
  assert.equal(parsed.words[1].endSec, 0.85);
  const errors = await fixture('errors');
  assert.equal(providerError(errors.generate, 400).kind, 'auth');
  assert.equal(providerError(errors.interaction, 400).kind, 'invalid_request');
  assert.equal(providerError(errors.generate, 400).provider.reason, 'API_KEY_INVALID');
});
