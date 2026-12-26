export class PluginHttpError extends Error {
  constructor(status, message, { type = 'api_error', code = 'api_error', cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PluginHttpError';
    this.status = status;
    this.type = type;
    this.code = code;
  }
}

export function redactSecrets(text, secrets = []) {
  let sanitized = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret !== 'string') continue;
    const trimmed = secret.trim();
    if (!trimmed) continue;
    sanitized = sanitized.split(trimmed).join('[REDACTED]');
  }
  return sanitized;
}

export function openAiErrorResponse(status, message, { type = 'api_error', code = 'api_error', secrets = [] } = {}) {
  const safeMessage = redactSecrets(message || 'Request failed', secrets);
  return new Response(
    JSON.stringify({
      error: {
        message: safeMessage,
        type,
        code,
      },
    }),
    {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
      },
    },
  );
}

export function toErrorResponse(error, secrets = []) {
  if (error instanceof PluginHttpError) {
    return openAiErrorResponse(error.status, error.message, {
      type: error.type,
      code: error.code,
      secrets,
    });
  }
  const message = error instanceof Error ? error.message : String(error ?? 'Internal plugin error');
  return openAiErrorResponse(502, message, {
    type: 'upstream_error',
    code: 'upstream_error',
    secrets,
  });
}
