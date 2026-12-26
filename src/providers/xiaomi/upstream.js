import { PluginHttpError, redactSecrets } from '../../shared/errors.js';
import { composeAbortSignal, isAbortOrTimeoutError } from '../../shared/http.js';

function normalizePath(pathValue) {
  const rawPath = typeof pathValue === 'string' ? pathValue.trim() : '';
  if (!rawPath) return '/';
  return rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
}

function statusToErrorType(status) {
  if (status === 401 || status === 403) return 'authentication_error';
  if (status === 429) return 'rate_limit_error';
  if (status === 400 || status === 404 || status === 409 || status === 421 || status === 422) {
    return 'invalid_request_error';
  }
  return 'upstream_error';
}

function createSubmissionUnknownError(status, message, cause) {
  return new PluginHttpError(status, message, {
    type: 'submission_unknown',
    code: 'submission_unknown',
    cause,
  });
}

function createUpstreamConnectionError({ timedOut, message, submissionUnknown, cause }) {
  if (submissionUnknown) {
    return createSubmissionUnknownError(timedOut ? 504 : 502, message, cause);
  }
  return new PluginHttpError(timedOut ? 504 : 502, message, {
    type: 'upstream_error',
    code: timedOut ? 'upstream_timeout' : 'upstream_connection_error',
    cause,
  });
}

function extractUpstreamErrorMessage(rawText, parsedBody, status) {
  const errorValue = parsedBody?.error;
  if (typeof errorValue === 'string' && errorValue.trim()) {
    return errorValue.trim();
  }
  if (errorValue && typeof errorValue === 'object' && typeof errorValue.message === 'string') {
    return errorValue.message.trim();
  }
  if (typeof parsedBody?.message === 'string' && parsedBody.message.trim()) {
    return parsedBody.message.trim();
  }
  const textSummary = typeof rawText === 'string' ? rawText.trim().slice(0, 500) : '';
  return textSummary || `HTTP ${status}`;
}

function safeErrorSummary(message, secrets) {
  const redacted = redactSecrets(message || 'Upstream request failed', secrets).trim();
  return redacted.length > 500 ? `${redacted.slice(0, 500)}...` : redacted;
}

export async function xiaomiFetchJson({
  baseUrl,
  path,
  method = 'GET',
  apiKey = '',
  headers = {},
  body,
  signal,
  timeoutMs = 120_000,
  requireStatus200 = false,
  submissionUnknown = false,
  secrets = [],
}) {
  const trimmedKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!trimmedKey) {
    throw new PluginHttpError(401, 'Missing Xiaomi API key', {
      type: 'authentication_error',
      code: 'missing_api_key',
    });
  }

  const effectiveSecrets = secrets.includes(trimmedKey) ? secrets : [...secrets, trimmedKey];
  const normalizedBaseUrl = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '';
  const targetUrl = `${normalizedBaseUrl}${normalizePath(path)}`;
  const outgoingHeaders = new Headers(headers);
  outgoingHeaders.delete('authorization');
  outgoingHeaders.set('authorization', `Bearer ${trimmedKey}`);
  const combinedSignal = composeAbortSignal(signal, timeoutMs);

  let response;
  try {
    response = await globalThis.fetch(targetUrl, {
      method,
      headers: outgoingHeaders,
      body,
      redirect: 'manual',
      signal: combinedSignal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    const timedOut = isAbortOrTimeoutError(error);
    const reason = safeErrorSummary(
      error instanceof Error ? error.message : String(error),
      effectiveSecrets,
    );
    throw createUpstreamConnectionError({
      timedOut,
      message: timedOut
        ? 'Xiaomi request timed out'
        : `Xiaomi request failed: ${reason}`,
      submissionUnknown,
      cause: error,
    });
  }

  if (response.status >= 300 && response.status < 400) {
    throw new PluginHttpError(502, `Xiaomi returned unexpected redirect HTTP ${response.status}`, {
      type: 'upstream_error',
      code: 'unexpected_redirect',
    });
  }

  let rawText;
  try {
    rawText = await response.text();
  } catch (error) {
    if (signal?.aborted) throw error;
    const timedOut = isAbortOrTimeoutError(error);
    const reason = safeErrorSummary(
      error instanceof Error ? error.message : String(error),
      effectiveSecrets,
    );
    throw createUpstreamConnectionError({
      timedOut,
      message: timedOut
        ? 'Xiaomi response body timed out'
        : `Xiaomi response body read failed: ${reason}`,
      submissionUnknown,
      cause: error,
    });
  }

  let parsedBody = null;
  try {
    parsedBody = JSON.parse(rawText);
  } catch {
    parsedBody = null;
  }

  const isSuccess = requireStatus200
    ? response.status === 200
    : response.status >= 200 && response.status < 300;

  if (!isSuccess) {
    const message = safeErrorSummary(
      extractUpstreamErrorMessage(rawText, parsedBody, response.status),
      effectiveSecrets,
    );
    if (response.status >= 500 && submissionUnknown) {
      throw createSubmissionUnknownError(502, `Xiaomi: ${message}`);
    }
    const mappedStatus =
      response.status >= 400 && response.status < 500 ? response.status : 502;
    throw new PluginHttpError(mappedStatus, `Xiaomi: ${message}`, {
      type: statusToErrorType(mappedStatus),
      code: `xiaomi_${response.status}`,
    });
  }

  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
    const message = 'Xiaomi returned an incomplete or invalid JSON response';
    if (submissionUnknown) {
      throw createSubmissionUnknownError(502, message);
    }
    throw new PluginHttpError(502, message, {
      type: 'upstream_error',
      code: 'invalid_response',
    });
  }

  return parsedBody;
}
