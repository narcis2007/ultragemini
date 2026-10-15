import { contained, directory } from './paths.mjs';
import { clean } from './output.mjs';

/** Persist bounded failed diagnostics only for non-client runs, never request bodies or successes. */
export async function failedResponse(ctx, dir, privacy, attempt, raw) {
  if (privacy === 'client' || !raw) {
    return;
  }
  let value = clean(raw);
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > 1024 * 1024 - 100) {
    value = { truncated: true, excerpt: text.slice(0, 128 * 1024) };
  }
  const target = await directory(await contained(ctx.root, dir, `attempt-${attempt}`));
  await ctx.write(await contained(ctx.root, target, 'response.json'), value);
}
