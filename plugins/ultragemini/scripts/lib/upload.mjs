import fs from 'node:fs/promises';
import { intent, transition, records } from './journal.mjs';
import { pages, wait, linkedSignal } from './rest.mjs';
import { UGError, requireThat } from './errors.mjs';

const chunkBytes = 8 * 1024 * 1024;
const namePattern = /^files\/[a-z0-9-]{1,40}$/;

/** Validate a File resource before any URI or name is used by a later request. */
export function validateFile(client, file, expectedBytes) {
  requireThat(file && namePattern.test(file.name), 'invalid remote file name', 'provider_output', 1);
  client.pinned(file.uri);
  if (expectedBytes !== undefined) {
    requireThat(Number(file.sizeBytes) === expectedBytes, 'uploaded size mismatch', 'upload_ambiguous', 1);
  }
  return file;
}

/** Upload with an intent before start, checked chunk offsets, and one fresh attempt after ambiguity. */
export async function uploadFile(client, ctx, runId, keyId, artifact, signal, admit, sent, onIntent) {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    await admit?.();
    const record = await intent(ctx, { runId, keyId, bytes: artifact.bytes });
    onIntent?.(record.uploadId);
    try {
      const start = await client.request('/upload/v1beta/files', {
        method: 'POST',
        signal,
        headers: {
          'X-Goog-Upload-Protocol': 'resumable',
          'X-Goog-Upload-Command': 'start',
          'X-Goog-Upload-Header-Content-Length': String(artifact.bytes),
          'X-Goog-Upload-Header-Content-Type': artifact.mimeType,
        },
        body: { file: { display_name: record.uploadId } },
      });
      const session = start.headers.get('x-goog-upload-url');
      const startStatus = start.headers.get('x-goog-upload-status');
      requireThat(
        startStatus === null || startStatus === 'active',
        'unexpected upload start status',
        'upload_ambiguous',
        1,
      );
      requireThat(session, 'upload session missing', 'upload_ambiguous', 1);
      client.pinned(session);
      const handle = await fs.open(artifact.file, 'r');
      let finalized;
      try {
        for (let offset = 0; offset < artifact.bytes;) {
          signal.throwIfAborted();
          const bytes = Math.min(chunkBytes, artifact.bytes - offset);
          const buffer = Buffer.alloc(bytes);
          const read = await handle.read(buffer, 0, bytes, offset);
          requireThat(read.bytesRead === bytes, 'proxy changed during upload', 'source_changed', 1);
          const final = offset + bytes === artifact.bytes;
          const response = await client.request('/upload/v1beta/files', {
            method: 'POST',
            session,
            signal,
            body: buffer,
            sent,
            headers: {
              'Content-Type': artifact.mimeType,
              'Content-Length': String(bytes),
              'X-Goog-Upload-Offset': String(offset),
              'X-Goog-Upload-Command': final ? 'upload, finalize' : 'upload',
            },
          });
          requireThat(
            response.headers.get('x-goog-upload-status') === (final ? 'final' : 'active'),
            'unexpected upload status',
            'upload_ambiguous',
            1,
          );
          const received = response.headers.get('x-goog-upload-size-received');
          requireThat(
            received === null || Number(received) === offset + bytes,
            'upload offset mismatch',
            'upload_ambiguous',
            1,
          );
          if (final) {
            finalized = validateFile(client, response.body.file, artifact.bytes);
          }
          offset += bytes;
        }
      } finally {
        await handle.close();
      }
      requireThat(finalized, 'empty upload is unsupported', 'upload_ambiguous', 1);
      await transition(ctx, record.uploadId, 'created', finalized.name);
      return { ...finalized, uploadId: record.uploadId, mediaId: artifact.id };
    } catch (error) {
      const current = (await records(ctx)).find((item) => item.uploadId === record.uploadId);
      if (current.state === 'intent') {
        await transition(ctx, record.uploadId, 'abandoned_reconcile');
      }
      if (signal.aborted) {
        throw signal.reason;
      }
      // Any interrupted write may have created an orphan. Only protocol ambiguity earns a fresh upload.
      if (
        error.certainNoBill ||
        !['upload_ambiguous', 'provider_output'].includes(error.kind) ||
        attempt === 1
      ) {
        throw error;
      }
    }
  }
}

/** Poll a File until ACTIVE, respecting both the run deadline and the processing bound. */
export async function activeFile(client, file, signal, interval = 2000) {
  const until = Math.min(Date.now() + 300000, client.deadline ?? Infinity);
  let current = file;
  while (current.state !== 'ACTIVE') {
    if (current.state === 'FAILED') {
      throw new UGError('file_processing', 'provider file processing failed');
    }
    if (Date.now() >= until) {
      throw new UGError('timeout', 'file processing deadline exceeded');
    }
    await wait(Math.min(interval, until - Date.now()), signal);
    const response = await client.request('/v1beta/' + file.name, { signal, resource: 'file' });
    current = validateFile(client, response.body);
    requireThat(current.name === file.name, 'file identity changed', 'provider_output', 1);
  }
  return { ...file, ...current };
}

/** Delete a journal-owned, validated resource; 403/404 both mean that it may no longer exist. */
export async function deleteFile(client, name, signal) {
  requireThat(namePattern.test(name), 'invalid remote file name', 'provider_output', 1);
  try {
    await client.request('/v1beta/' + name, { method: 'DELETE', signal, resource: 'file' });
  } catch (error) {
    if (![403, 404].includes(error.provider?.status)) {
      throw error;
    }
  }
}

/** Verify a journal-owned deletion for at most ten seconds, retaining every observed HTTP status. */
export async function waitForDeletion(client, name, { signal, interval = 1000, timeoutMs = 10000 } = {}) {
  requireThat(namePattern.test(name), 'invalid remote file name', 'provider_output', 1);
  const timeout = Math.max(1, Math.min(10000, timeoutMs, (client.deadline ?? Infinity) - Date.now()));
  const linked = linkedSignal(signal, timeout);
  const statuses = [];
  try {
    while (!linked.signal.aborted) {
      try {
        const response = await client.request('/v1beta/' + name, { signal: linked.signal, resource: 'file' });
        statuses.push(response.status);
      } catch (error) {
        if (error.provider?.status) {
          statuses.push(error.provider.status);
        }
        if ([403, 404].includes(error.provider?.status)) {
          return { gone: true, statuses };
        }
        if (!error.retryable || linked.signal.aborted) {
          break;
        }
      }
      await wait(interval, linked.signal);
    }
  } catch (error) {
    if (!linked.signal.aborted) {
      throw error;
    }
  } finally {
    linked.close();
  }
  signal?.throwIfAborted();
  return { gone: false, statuses };
}

/** Reconcile one inactive journal record using its remote name or stable display name. */
export async function reconcile(client, ctx, record, signal) {
  try {
    let matched = false;
    if (record.remoteName) {
      await deleteFile(client, record.remoteName, signal);
      matched = true;
    } else {
      const files = await pages(client, '/v1beta/files', 'files', 100, signal);
      for (const file of files) {
        if (file.displayName === record.displayName) {
          validateFile(client, file);
          await deleteFile(client, file.name, signal);
          matched = true;
        }
      }
    }
    const expired = Date.now() - Date.parse(record.createdAt) > 48 * 3600000;
    if (matched || expired) {
      await transition(ctx, record.uploadId, 'deleted', undefined, { deletedByExpiry: !matched && expired });
      return true;
    }
    if (record.state === 'intent') {
      await transition(ctx, record.uploadId, 'abandoned_reconcile');
    }
    return false;
  } catch (error) {
    if (record.state !== 'intent') {
      await transition(ctx, record.uploadId, 'delete_failed');
    }
    throw error;
  }
}
