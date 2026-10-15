/** Conservatively estimate media plus effective prompt/schema bytes without making a provider call. */
export function inputEstimate(request, facts) {
  const seconds = request.media.reduce((sum, media) => sum + facts[media.id].windowSec, 0);
  return Math.ceil(
    seconds *
      ((request.kind === 'transcribe' ? 0 : request.mediaResolution === 'high' ? 300 : 100) *
        (request.fps ?? 1) +
        32) +
      (Buffer.byteLength(request.task) +
        Buffer.byteLength(JSON.stringify(request.schema ?? {})) +
        Buffer.byteLength(request.rubric ?? '')) /
        3,
  );
}
