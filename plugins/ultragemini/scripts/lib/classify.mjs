/** Classify synthetic provider signals without performing I/O. */
export function classify(s = {}) {
  let kind = 'provider_output',
    retryable = false,
    maxRetries;
  const body = s.body ?? {},
    err = body.error ?? {},
    code = s.code ?? err.status ?? err.code,
    status = s.status,
    finish = s.finishReason ?? body.candidates?.[0]?.finishReason,
    interaction = s.interactionStatus ?? body.status;
  if (s.kind) {
    kind = s.kind;
  } else if (s.cancelled) {
    kind = 'cancelled';
  } else if (s.timeout || s.name === 'TimeoutError') {
    kind = 'timeout';
  } else if (s.name === 'AbortError') {
    kind = 'cancelled';
  } else if (s.network) {
    kind = 'network';
    retryable = true;
  } else if (['rate_limit_exceeded', 'service_unavailable', 'deadline_exceeded'].includes(code)) {
    kind = { rate_limit_exceeded: 'rate_limit', service_unavailable: 'server', deadline_exceeded: 'timeout' }[
      code
    ];
    retryable = true;
  } else if (code === 'quota_exceeded') {
    kind = 'quota';
  } else if (status === 400) {
    kind =
      code === 'API_KEY_INVALID' || JSON.stringify(err.details ?? []).includes('API_KEY_INVALID')
        ? 'auth'
        : 'invalid_request';
  } else if ([401, 403].includes(status)) {
    kind = 'auth';
  } else if (status === 402) {
    kind = 'billing';
  } else if (status === 404) {
    kind = s.resource === 'file' ? 'file_not_found' : 'model';
  } else if ([408, 500, 502, 503, 504].includes(status)) {
    kind = 'server';
    retryable = true;
  } else if (status === 429) {
    const details = err.details ?? s.details;
    const daily =
      Array.isArray(details) &&
      details.some(
        (d) =>
          d &&
          String(d['@type']).endsWith('QuotaFailure') &&
          Array.isArray(d.violations) &&
          d.violations.some(
            (v) => /day|daily|project/i.test(JSON.stringify(v)) && !/per.?minute/i.test(JSON.stringify(v)),
          ),
      );
    kind = daily || /daily|per.?day/i.test(err.message ?? s.message ?? '') ? 'quota' : 'rate_limit';
    retryable = kind === 'rate_limit';
  } else if (body.promptFeedback?.blockReason || s.blockReason) {
    kind = 'blocked';
  } else if (['failed', 'cancelled', 'incomplete', 'requires_action'].includes(interaction)) {
    kind = 'provider_output';
  } else if (['queued', 'in_progress'].includes(interaction)) {
    kind = 'timeout';
  } else if (
    ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION', 'IMAGE_SAFETY'].includes(finish)
  ) {
    kind = 'blocked';
  } else if (['MAX_TOKENS', 'CONTINUATION'].includes(finish)) {
    kind = 'truncated';
  } else if (
    [
      'MALFORMED_RESPONSE',
      'MALFORMED_FUNCTION_CALL',
      'MISSING_THOUGHT_SIGNATURE',
      'LANGUAGE',
      'OTHER',
    ].includes(finish)
  ) {
    kind = 'provider_output';
  } else if (finish === 'STOP') {
    if (!(
      s.text ??
      body.candidates?.[0]?.content?.parts
        ?.filter((p) => !p.thought)
        .map((p) => p.text ?? '')
        .join('')
    )) {
      kind = 'empty_output';
      retryable = true;
      maxRetries = 1;
    } else {
      return null;
    }
  } else if (finish) {
    kind = 'unknown_finish';
  } else if (interaction === 'completed') {
    return null;
  } else if (s.fileState === 'FAILED') {
    kind = 'file_processing';
  }
  return {
    kind,
    retryable,
    ...(maxRetries ? { maxRetries } : {}),
    message: kind.replaceAll('_', ' '),
    provider: {
      ...(status ? { status } : {}),
      ...(code ? { code } : {}),
      ...(finish ? { finishReason: finish } : {}),
      ...(interaction ? { status: interaction } : {}),
    },
  };
}
