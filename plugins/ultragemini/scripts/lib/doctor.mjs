import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { directory, contained } from './paths.mjs';
import { loadPolicy } from './policy.mjs';
import { UGError } from './errors.mjs';

/** Parse exact capability names across FFmpeg's two-, three- and six-flag listings. */
export function parseCapabilities(text, names) {
  const available = new Set(
    text
      .split(/\r?\n/)
      .map((line) => /^\s*[A-Z.]{2,6}\s+(\S+)/.exec(line)?.[1])
      .filter(Boolean),
  );
  return Object.fromEntries(names.map((name) => [name, available.has(name)]));
}

/** Run a bounded argv-only child, with a deadline and bounded captured output. */
export function child(command, args, { timeoutMs = 10000, maxBytes = 1048576, signal } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const proc = spawn(command, args, {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH,
        Path: process.env.Path,
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR,
      },
      signal,
    });
    let stdout = '',
      stderr = '',
      bytes = 0,
      failure;
    const timer = setTimeout(() => {
      failure = new UGError('environment', 'tool timed out', 4);
      proc.kill();
    }, timeoutMs);
    const collect = (which, data) => {
      bytes += data.length;
      if (bytes > maxBytes) {
        failure = new UGError('environment', 'tool output exceeded limit', 4);
        proc.kill();
        return;
      }
      if (which === 'stdout') {
        stdout += data.toString();
      } else {
        stderr += data.toString();
      }
    };
    proc.stdout.on('data', (b) => collect('stdout', b));
    proc.stderr.on('data', (b) => collect('stderr', b));
    proc.on('error', () => {
      failure = signal?.aborted ? signal.reason : new UGError('environment', `${command} unavailable`, 4);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (signal?.aborted) {
        reject(signal.reason);
      } else if (failure) {
        reject(failure);
      } else {
        resolve({ code, stdout, stderr });
      }
    });
  });
}
/** Offline capability report. Missing FFmpeg is a reported environment condition. */
export async function doctor(root, projectRoot) {
  const checks = {
    node: { version: process.version, ok: Number(process.versions.node.split('.')[0]) >= 18 },
    ffmpeg: { present: false },
    ffprobe: { present: false },
    homeWritable: false,
    policy: { found: false, valid: false },
    keyPresent: false,
  };
  try {
    const p = await loadPolicy(projectRoot);
    checks.policy = { found: true, valid: true };
    checks.keyPresent = Boolean(process.env[p.provider.keyEnv]);
  } catch (e) {
    checks.policy.problem = e.message;
    try {
      await fs.access(path.join(projectRoot, '.ultragemini', 'policy.json'));
      checks.policy.found = true;
    } catch {}
  }
  try {
    await directory(root);
    const probe = await contained(root, `.doctor-${process.pid}`),
      h = await fs.open(probe, 'wx', 0o600);
    await h.close();
    await fs.unlink(probe);
    checks.homeWritable = true;
  } catch {}
  const capabilities = {
    decoders: ['hevc', 'h264', 'aac'],
    encoders: ['libx264', 'aac'],
    filters: ['zscale', 'tonemap', 'scale', 'setpts', 'aresample', 'silencedetect', 'drawtext'],
  };
  try {
    const version = await child('ffmpeg', ['-hide_banner', '-version']);
    checks.ffmpeg = {
      present: version.code === 0,
      version: version.stdout.split(/\r?\n/)[0],
      capabilities: {},
    };
    for (const [group, names] of Object.entries(capabilities)) {
      const r = await child('ffmpeg', ['-hide_banner', '-' + group]);
      checks.ffmpeg.capabilities[group] = parseCapabilities(r.stdout + '\n' + r.stderr, names);
    }
  } catch (e) {
    checks.ffmpeg.problem = e.message;
  }
  try {
    const r = await child('ffprobe', ['-hide_banner', '-version']);
    checks.ffprobe = { present: r.code === 0, version: r.stdout.split(/\r?\n/)[0] };
  } catch (e) {
    checks.ffprobe.problem = e.message;
  }
  const ok =
    checks.node.ok &&
    checks.homeWritable &&
    checks.ffprobe.present &&
    checks.ffmpeg.present &&
    Object.values(checks.ffmpeg.capabilities ?? {}).every((group) => Object.values(group).every(Boolean));
  return {
    ok,
    checks,
    modelCallMade: false,
    ...(!ok
      ? {
          error: {
            kind: 'environment',
            retryable: false,
            message: 'one or more offline requirements are missing',
          },
        }
      : {}),
  };
}
