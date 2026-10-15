import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { presetResult } from './preset-results.mjs';

export const SENTINEL = 'ultragemini-test-key';
const models = [
  'gemini-3.8-flash',
  'gemini-4-argon',
  'gemini-3.5-transcribe',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
];
const usage = {
  promptTokenCount: 100,
  candidatesTokenCount: 10,
  thoughtsTokenCount: 5,
  toolUsePromptTokenCount: 0,
  totalTokenCount: 115,
};
const interactionUsage = { total_input_tokens: 100, total_output_tokens: 10, total_thought_tokens: 0 };

function keys(value, allowed, required = []) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key)) ||
    required.some((key) => !Object.hasOwn(value, key))
  )
    throw new Error('unknown or missing fields');
}
function contents(value, checkFile = () => {}) {
  if (!Array.isArray(value) || value.length !== 1) throw new Error('invalid contents');
  keys(value[0], ['role', 'parts'], ['role', 'parts']);
  if (value[0].role !== 'user') throw new Error('role');
  for (const part of value[0].parts) {
    keys(part, ['text', 'inlineData', 'fileData', 'videoMetadata']);
    if (part.inlineData) keys(part.inlineData, ['mimeType', 'data'], ['mimeType', 'data']);
    if (part.fileData) {
      keys(part.fileData, ['mimeType', 'fileUri'], ['mimeType', 'fileUri']);
      checkFile(part.fileData.fileUri);
    }
    if (part.videoMetadata) {
      keys(part.videoMetadata, ['fps'], ['fps']);
      if ((!part.inlineData && !part.fileData) || !Number.isFinite(part.videoMetadata.fps)) {
        throw new Error('video metadata placement');
      }
    }
    if (
      Number(Boolean(part.text)) + Number(Boolean(part.inlineData)) + Number(Boolean(part.fileData)) !==
      1
    ) {
      throw new Error('invalid part');
    }
  }
}

/** Strict loopback-only fake, exported for tests and also runnable as a standalone process. */
export async function fakeGemini(options = {}) {
  const state = {
    requests: [],
    files: new Map(),
    deletedFiles: new Map(),
    mediaBytes: new Map(),
    sessions: new Map(),
    attempts: new Map(),
    redirects: 0,
    deletes: [],
    interactions: new Map(),
    interactionSequence: 0,
    uploadStarts: 0,
    activeGenerations: 0,
    maxGenerations: 0,
  };
  let origin;
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    const send = (status, body = {}, headers = {}) => {
      if (res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    const error = (status, message, statusName, details = [], headers = {}) =>
      send(status, { error: { code: status, message, status: statusName, details } }, headers);
    const protocol = (name) => options.directive === name || options.directives?.includes(name);
    try {
      if (url.hostname !== '127.0.0.1') throw new Error('host');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const binary = url.pathname.startsWith('/session/');
      const body = binary ? null : bytes.length ? JSON.parse(bytes.toString()) : {};
      state.requests.push({
        method: req.method,
        path: binary ? '/session' : url.pathname,
        query: Object.fromEntries(url.searchParams),
        keyInHeader: req.headers['x-goog-api-key'] === SENTINEL,
        keyInUrl: req.url.includes(SENTINEL) || url.searchParams.has('key'),
        bytes: bytes.length,
        ...(body?.store !== undefined ? { store: body.store } : {}),
        ...(body?.generation_config
          ? { languages: body.generation_config.transcription_config?.language_codes }
          : {}),
        ...(body?.contents
          ? {
              text: body.contents[0]?.parts
                ?.filter((p) => p.text)
                .map((p) => p.text)
                .join('\n'),
              parts: body.contents[0]?.parts.map((p) => ({
                keys: Object.keys(p),
                ...(p.inlineData
                  ? { mimeType: p.inlineData.mimeType, dataBytes: p.inlineData.data.length }
                  : {}),
                ...(p.fileData ? { mimeType: p.fileData.mimeType } : {}),
              })),
            }
          : {}),
      });
      if (url.searchParams.has('key') || req.url.includes(SENTINEL)) return error(400, 'key in URL');
      if (req.headers['x-goog-api-key'] !== SENTINEL)
        return error(401, 'missing sentinel', 'UNAUTHENTICATED');
      if (
        url.pathname.endsWith(':generateContent') ||
        (url.pathname === '/v1beta/interactions' && req.method === 'POST')
      ) {
        state.activeGenerations++;
        state.maxGenerations = Math.max(state.maxGenerations, state.activeGenerations);
        let finished = false;
        const finish = () => {
          if (!finished) {
            finished = true;
            state.activeGenerations--;
          }
        };
        res.once('finish', finish);
        res.once('close', finish);
      }
      await options.beforeRequest?.({ req, url, body, state });
      const checkFile = (uri) => {
        const resource = new URL(uri);
        const name = resource.pathname.replace(/^\/v1beta\//, '');
        if (resource.origin !== origin || state.files.get(name)?.state !== 'ACTIVE') {
          throw new Error('file must be ACTIVE on pinned origin');
        }
      };
      if (url.pathname === '/redirect-target') {
        state.redirects++;
        return send(200, {});
      }
      if (url.pathname === '/upload/v1beta/files') {
        if (req.method !== 'POST') throw new Error('method');
        keys(body, ['file'], ['file']);
        keys(body.file, ['display_name'], ['display_name']);
        if (
          req.headers['x-goog-upload-protocol'] !== 'resumable' ||
          req.headers['x-goog-upload-command'] !== 'start' ||
          !req.headers['x-goog-upload-header-content-length'] ||
          !req.headers['x-goog-upload-header-content-type'] ||
          req.headers['content-type'] !== 'application/json'
        )
          throw new Error('upload headers');
        if (options.uploadStartRedirect) return send(307, {}, { location: origin + '/redirect-target' });
        const id = String(++state.uploadStarts);
        state.sessions.set(id, {
          offset: 0,
          size: Number(req.headers['x-goog-upload-header-content-length']),
          displayName: body.file.display_name,
          mimeType: req.headers['x-goog-upload-header-content-type'],
          chunks: [],
        });
        const target = protocol('FAKE_FOREIGN_SESSION')
          ? 'http://example.invalid/session'
          : `${origin}/session/${id}?upload_id=secret-session-${id}`;
        return send(
          200,
          {},
          {
            'x-goog-upload-url': target,
            ...(options.uploadStartStatus === null
              ? {}
              : {
                  'x-goog-upload-status': options.uploadStartStatus ?? 'active',
                }),
          },
        );
      }
      if (binary) {
        if (req.method !== 'POST') throw new Error('method');
        const session = state.sessions.get(url.pathname.split('/').pop());
        if (
          !session ||
          Number(req.headers['x-goog-upload-offset']) !== session.offset ||
          !['upload', 'upload, finalize'].includes(req.headers['x-goog-upload-command'])
        ) {
          throw new Error('upload offset or command');
        }
        session.offset += bytes.length;
        session.chunks.push(bytes);
        if (session.offset > session.size) throw new Error('upload overflow');
        const final = req.headers['x-goog-upload-command'] === 'upload, finalize';
        if (!final)
          return send(
            200,
            {},
            { 'x-goog-upload-status': 'active', 'x-goog-upload-size-received': String(session.offset) },
          );
        if (session.offset !== session.size) throw new Error('size mismatch');
        const name = 'files/fake-' + state.files.size + '-' + state.uploadStarts;
        const file = {
          name,
          uri: `${origin}/v1beta/${name}`,
          displayName: session.displayName,
          mimeType: session.mimeType,
          sizeBytes: String(session.size),
          state: 'PROCESSING',
        };
        state.files.set(name, file);
        state.mediaBytes.set(name, Buffer.concat(session.chunks));
        session.chunks = [];
        if (protocol('FAKE_UPLOAD_HANG')) return;
        const ambiguous = protocol('FAKE_AMBIGUOUS_FINALIZE') && state.uploadStarts === 1;
        const fault = state.uploadStarts === 1 ? options.uploadFault : undefined;
        return send(
          200,
          { file: fault === 'size' ? { ...file, sizeBytes: '0' } : file },
          {
            ...(fault !== 'status' ? { 'x-goog-upload-status': ambiguous ? 'active' : 'final' } : {}),
            'x-goog-upload-size-received': String(fault === 'offset' ? session.offset + 1 : session.offset),
          },
        );
      }
      if (url.pathname === '/v1beta/files') {
        if (req.method !== 'GET') throw new Error('method');
        if ([...url.searchParams.keys()].some((key) => !['pageSize', 'pageToken'].includes(key))) {
          throw new Error('query fields');
        }
        const all = [...state.files.values()];
        const start = Number(url.searchParams.get('pageToken') ?? 0);
        const size = Math.min(Number(url.searchParams.get('pageSize')), options.pageSize ?? 100);
        return send(200, {
          files: all.slice(start, start + size),
          ...(start + size < all.length ? { nextPageToken: String(start + size) } : {}),
        });
      }
      if (url.pathname.startsWith('/v1beta/files/')) {
        if (!['GET', 'DELETE'].includes(req.method)) throw new Error('method');
        const name = url.pathname.slice('/v1beta/'.length);
        const file = state.files.get(name);
        if (!file) {
          const deleted = state.deletedFiles.get(name);
          if (req.method === 'GET' && deleted?.polls > 0) {
            deleted.polls--;
            return send(200, deleted.file);
          }
          const status = options.missingFileStatus ?? 404;
          return error(status, 'file may not exist', status === 403 ? 'PERMISSION_DENIED' : 'NOT_FOUND');
        }
        if (req.method === 'DELETE') {
          if (protocol('FAKE_DELETE_FAILED')) return error(503, 'delete failed', 'UNAVAILABLE');
          state.files.delete(name);
          state.mediaBytes.delete(name);
          state.deletes.push(name);
          state.deletedFiles.set(name, { file, polls: options.deletionVisibilityPolls ?? 0 });
          if (options.deleteStatus) {
            return error(
              options.deleteStatus,
              'file may not exist',
              options.deleteStatus === 403 ? 'PERMISSION_DENIED' : 'NOT_FOUND',
            );
          }
          return send(200);
        }
        if (!protocol('FAKE_PROCESSING')) file.state = protocol('FAKE_FILE_FAILED') ? 'FAILED' : 'ACTIVE';
        return send(200, file);
      }
      if (url.pathname === '/v1beta/models') {
        if (req.method !== 'GET') throw new Error('method');
        await pause(options.controlDelayMs ?? 0);
        const all = models
          .filter((id) => id !== options.missingModel)
          .map((id) => ({
            name: 'models/' + id,
            outputTokenLimit: id === 'gemini-4-argon' ? 32768 : 65536,
            supportedGenerationMethods: ['generateContent', 'countTokens'],
          }));
        const start = Number(url.searchParams.get('pageToken') ?? 0);
        const size = options.pageSize ?? 2;
        return send(200, {
          models: all.slice(start, start + size),
          ...(start + size < all.length ? { nextPageToken: String(start + size) } : {}),
        });
      }
      if (url.pathname.endsWith(':countTokens')) {
        if (req.method !== 'POST') throw new Error('method');
        keys(body, ['contents'], ['contents']);
        contents(body.contents, checkFile);
        await pause(options.countDelayMs ?? 0);
        if (options.countStatus)
          return error(
            options.countStatus,
            options.countDaily ? 'daily quota exceeded' : 'count failure',
            'UNAVAILABLE',
          );
        return send(200, { totalTokens: options.totalTokens ?? 100 });
      }
      if (url.pathname.endsWith(':generateContent')) {
        if (req.method !== 'POST') throw new Error('method');
        keys(body, ['store', 'contents', 'generationConfig'], ['store', 'contents', 'generationConfig']);
        if (body.store !== false) throw new Error('store must be false');
        contents(body.contents, checkFile);
        keys(
          body.generationConfig,
          ['responseMimeType', 'responseJsonSchema', 'mediaResolution', 'maxOutputTokens', 'thinkingConfig'],
          ['responseMimeType', 'responseJsonSchema', 'maxOutputTokens'],
        );
        if (body.generationConfig.thinkingConfig) {
          keys(body.generationConfig.thinkingConfig, ['thinkingLevel'], ['thinkingLevel']);
        }
        const prompt = body.contents[0].parts
          .filter((p) => p.text)
          .map((p) => p.text)
          .join('\n');
        const ids = body.contents[0].parts
          .filter((part) => part.text?.startsWith('Media id: '))
          .map((part) => part.text.slice('Media id: '.length));
        if (options.failMediaIds?.some((id) => ids.includes(id)))
          return error(400, 'fixture batch failure', 'INVALID_ARGUMENT');
        const has = (name) => prompt.includes(name);
        const attempt = (state.attempts.get(prompt) ?? 0) + 1;
        state.attempts.set(prompt, attempt);
        await pause(options.generateDelayMs ?? 0);
        if (has('FAKE_REDIRECT')) return send(307, {}, { location: origin + '/redirect-target' });
        if (has('FAKE_HANG')) return;
        if (has('FAKE_429_DAILY')) return error(429, 'daily quota exceeded', 'RESOURCE_EXHAUSTED');
        if (has('FAKE_402')) return error(402, 'billing disabled', 'FAILED_PRECONDITION');
        if (has('FAKE_429') && attempt === 1)
          return error(
            429,
            'per minute',
            'RESOURCE_EXHAUSTED',
            has('FAKE_RETRYINFO')
              ? [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '0.05s' }]
              : [],
            has('FAKE_RETRYINFO') ? {} : { 'retry-after': '0.05' },
          );
        if (has('FAKE_503') && (attempt === 1 || has('FAKE_ALWAYS')))
          return error(503, 'unavailable', 'UNAVAILABLE', [], {
            'retry-after': has('FAKE_LONG_BACKOFF') ? '60' : '0.05',
          });
        if (has('FAKE_BLOCK_PROMPT'))
          return send(200, { promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: usage });
        const finishReason = has('FAKE_SAFETY')
          ? 'SAFETY'
          : has('FAKE_MAX_TOKENS')
            ? 'MAX_TOKENS'
            : has('FAKE_UNKNOWN_FINISH')
              ? 'SURPRISE'
              : 'STOP';
        let text = JSON.stringify(
          typeof options.result === 'function'
            ? options.result({ body, ids, prompt, attempt })
            : (options.result ?? presetResult(body, ids, prompt)),
        );
        if (has('FAKE_BADJSON')) text = '{badjson';
        if (has('FAKE_TIMES_OUT_OF_WINDOW')) text = JSON.stringify({ at: 99999 });
        if (has('FAKE_EMPTY') && (attempt === 1 || has('FAKE_ALWAYS'))) text = '';
        const parts = has('FAKE_THOUGHT_PARTS')
          ? [{ text: 'private thinking', thought: true }, { text: text.slice(0, 3) }, { text: text.slice(3) }]
          : [{ text }];
        return send(200, {
          candidates: [{ content: { role: 'model', parts }, finishReason }],
          ...(!has('FAKE_MISSING_USAGE') ? { usageMetadata: options.usage ?? usage } : {}),
          modelVersion: 'fake-gemini-v1',
        });
      }
      if (url.pathname.startsWith('/v1beta/interactions')) {
        if (!['GET', 'POST'].includes(req.method)) throw new Error('method');
        const ordinal = req.method === 'POST' ? ++state.interactionSequence : null;
        await pause(
          req.method === 'POST'
            ? (options.interactionPostDelayMs ?? 0)
            : (options.interactionGetDelayMs ?? 0),
        );
        if (req.method === 'POST') {
          keys(
            body,
            ['model', 'store', 'input', 'generation_config'],
            ['model', 'store', 'input', 'generation_config'],
          );
          if (body.store !== false) throw new Error('store must be false');
          for (const input of body.input) {
            keys(input, ['type', 'data', 'uri', 'mime_type'], ['type', 'mime_type']);
            if (input.type !== 'audio' || Boolean(input.data) === Boolean(input.uri))
              throw new Error('audio input');
            if (input.uri) checkFile(input.uri);
          }
          keys(body.generation_config, ['transcription_config'], ['transcription_config']);
          const config = body.generation_config.transcription_config;
          keys(config, ['language_codes', 'mode'], ['language_codes', 'mode']);
          keys(config.mode, ['type', 'timestamp_granularities'], ['type', 'timestamp_granularities']);
          if (
            config.mode.type !== 'verbatim' ||
            JSON.stringify(config.mode.timestamp_granularities) !== '["word"]'
          ) {
            throw new Error('transcription mode');
          }
        }
        if (req.method === 'GET') {
          const id = url.pathname.slice('/v1beta/interactions/'.length);
          if (!state.interactions.has(id) || protocol('FAKE_INTERACTION_POLL_404')) {
            return error(404, 'interaction not found', 'NOT_FOUND');
          }
          const polls = state.requests.filter((r) => r.path === url.pathname && r.method === 'GET').length;
          if (protocol('FAKE_INTERACTION_POLL_503') && polls <= (options.pollFailures ?? 2)) {
            return error(503, 'poll unavailable', 'UNAVAILABLE', [], { 'retry-after': '0' });
          }
          if (protocol('FAKE_INTERACTION_HANG')) return send(200, { id, status: 'queued' });
          return send(200, state.interactions.get(id));
        }
        const id = `fake-interaction-${ordinal}`;
        let transcript =
          typeof options.transcript === 'function'
            ? options.transcript({ body, ordinal })
            : options.transcript;
        if (transcript === undefined && req.method === 'POST') {
          const input = body.input[0];
          const bytes = input.data
            ? Buffer.from(input.data, 'base64')
            : state.mediaBytes.get(new URL(input.uri).pathname.replace(/^\/v1beta\//, ''));
          let silent = bytes?.toString('utf8').startsWith('UG_SILENT');
          if (bytes?.subarray(0, 4).toString() === 'fLaC' && bytes.length >= 42) {
            const packed = bytes.readBigUInt64BE(18);
            const samples = Number(packed & ((1n << 36n) - 1n));
            const channels = Number((packed >> 41n) & 7n) + 1;
            const bits = Number((packed >> 36n) & 31n) + 1;
            const length = samples * channels * Math.ceil(bits / 8);
            if (length <= 128 * 1024 * 1024) {
              const hash = createHash('md5'),
                zeros = Buffer.alloc(1024 * 1024);
              for (let offset = 0; offset < length; offset += zeros.length) {
                hash.update(zeros.subarray(0, Math.min(zeros.length, length - offset)));
              }
              silent = hash.digest().equals(bytes.subarray(26, 42));
            }
          }
          transcript = silent ? { text: '', words: [] } : undefined;
        }
        const result = {
          id,
          status: options.interactionStatus ?? (protocol('FAKE_INTERACTION_FAILED') ? 'failed' : 'completed'),
          steps: [
            {
              type: 'model_output',
              content: [
                {
                  type: 'text',
                  text: transcript?.text ?? 'Hello world',
                  annotations: transcript
                    ? transcript.words.map((word) => ({
                        type: 'word_info',
                        text: word.text,
                        start_offset: `${word.start_s}s`,
                        end_offset: `${word.end_s}s`,
                      }))
                    : [
                        { type: 'word_info', text: 'Hello', start_offset: '0.100s', end_offset: '0.450s' },
                        { type: 'word_info', text: 'world', start_offset: '0.500s', end_offset: '0.850s' },
                      ],
                },
              ],
            },
          ],
          usage: options.interactionUsage ?? interactionUsage,
        };
        state.interactions.set(id, result);
        if (
          ['FAKE_INTERACTION_PENDING', 'FAKE_INTERACTION_POLL_503', 'FAKE_INTERACTION_POLL_404'].some(
            protocol,
          )
        ) {
          return send(200, { id, status: 'in_progress' });
        }
        if (protocol('FAKE_INTERACTION_HANG')) return send(200, { id, status: 'queued' });
        return send(200, result);
      }
      return error(404, 'unknown route', 'NOT_FOUND');
    } catch (err) {
      return error(400, 'strict fake: ' + err.message, 'INVALID_ARGUMENT');
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = 'http://127.0.0.1:' + server.address().port;
  return {
    url: origin,
    state,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const fake = await fakeGemini({ directive: process.env.ULTRAGEMINI_FAKE_DIRECTIVE });
  process.stdout.write(JSON.stringify({ url: fake.url }) + '\n');
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.on(signal, async () => {
      await fake.close();
      process.exit(0);
    });
}
