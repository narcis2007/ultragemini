import { restClient } from './rest.mjs';
import { generateBody, contentsFor, parseGenerate, countTokens } from './generate.mjs';
import { uploadFile, activeFile, deleteFile, reconcile } from './upload.mjs';
import { identify, encode, cleanupPrepared, assertPreparedSources } from './prep.mjs';
import { passthrough, identifyPassthrough, encodePassthrough } from './passthrough.mjs';
import { records, transition } from './journal.mjs';
import { requireThat } from './errors.mjs';

/** Build an invocation-scoped API backend; credentials and upload sessions never enter persisted state. */
export function apiBackend(env = process.env) {
  const bypass = passthrough(env);
  let client, contents, foregroundSignal;
  const remote = [];
  const mediaTransports = {};
  return {
    name: 'api',
    synthetic: bypass,
    mediaTransports,
    identify: (r, ctx, id, key, signal, sourceFacts) =>
      bypass ? identifyPassthrough(r, signal, sourceFacts) : identify(r, ctx, id, signal, sourceFacts),
    encode: (r, ctx, id, key, signal, identified) =>
      bypass ? encodePassthrough(r, ctx, id, identified, signal) : encode(r, ctx, id, signal, identified),
    async count(r, ctx, id, keyId, signal, prepared, deadline, warnings, estimate, phase, admit) {
      foregroundSignal = signal;
      client = restClient(ctx.policy, { env, deadline });
      const transport = env.ULTRAGEMINI_TRANSPORT ?? 'auto';
      requireThat(['auto', 'files'].includes(transport), 'transport must be auto or files');
      await assertPreparedSources(prepared.artifacts);
      let inline = transport === 'auto' && prepared.artifacts.reduce((n, a) => n + a.bytes, 0) <= 14000000;
      if (inline) {
        contents = await contentsFor(r, prepared.artifacts);
        inline = Buffer.byteLength(JSON.stringify(generateBody(r, contents))) < 19000000;
      }
      if (!inline) {
        await phase('upload');
        for (const artifact of prepared.artifacts) {
          await assertPreparedSources(prepared.artifacts);
          const file = await uploadFile(client, ctx, id, keyId, artifact, signal, admit, () => {
            mediaTransports[artifact.id] = 'file';
          });
          remote.push(file);
          await phase('process');
          const interval =
            env.ULTRAGEMINI_TEST_MODE === '1' ? Number(env.ULTRAGEMINI_TEST_POLL_MS ?? 2000) : 2000;
          await activeFile(client, file, signal, interval);
        }
        contents = await contentsFor(r, prepared.artifacts, remote);
      }
      await phase('count');
      await admit?.();
      try {
        return await countTokens(client, r, contents, signal, () => {
          if (inline) {
            for (const media of r.media) {
              mediaTransports[media.id] = 'inline';
            }
          }
        });
      } catch (error) {
        if (signal.aborted || ['auth', 'billing', 'model', 'quota', 'too_large'].includes(error.kind)) {
          throw error;
        }
        warnings.push({ code: 'count_estimated', detail: 'countTokens failed; conservative estimate used' });
        return estimate;
      }
    },
    async generate(r, { signal, sent }) {
      const response = await client.request(`/v1beta/models/${r.model}:generateContent`, {
        method: 'POST',
        body: generateBody(r, contents),
        signal,
        sent,
        timeoutMs: Infinity,
      });
      return parseGenerate(response.body);
    },
    async cleanup(r, ctx, id, signal) {
      const deleted = {};
      let completed = true;
      if (client) {
        // Cleanup has its own deadline, independent of the expired foreground run.
        const cleanupClient = restClient(ctx.policy, { env, deadline: Date.now() + 60000 });
        for (const record of await records(ctx)) {
          if (record.runId !== id || record.state === 'deleted') {
            continue;
          }
          if (!record.remoteName) {
            if (foregroundSignal?.aborted || !contents) {
              try {
                if (!(await reconcile(cleanupClient, ctx, record, signal))) {
                  completed = false;
                }
              } catch {
                completed = false;
              }
            } else {
              completed = false;
            }
            continue;
          }
          try {
            await deleteFile(cleanupClient, record.remoteName, signal);
            await transition(ctx, record.uploadId, 'deleted');
            const file = remote.find((f) => f.uploadId === record.uploadId);
            if (file) {
              deleted[file.mediaId] = true;
            }
          } catch {
            await transition(ctx, record.uploadId, 'delete_failed');
            const file = remote.find((f) => f.uploadId === record.uploadId);
            if (file) {
              deleted[file.mediaId] = false;
            }
            completed = false;
          }
        }
      }
      // Local deletion must still happen if the remote cleanup deadline has just expired.
      await cleanupPrepared(ctx, id);
      return { freshController: !signal.aborted, completed, remoteDeleted: deleted };
    },
  };
}
