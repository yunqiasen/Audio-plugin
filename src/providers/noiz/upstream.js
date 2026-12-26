import { PluginHttpError, redactSecrets } from '../../shared/errors.js';
import { composeAbortSignal, decodeValidStandardBase64, isAbortOrTimeoutError } from '../../shared/http.js';

const UUID_EMAIL_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\$([^$\s@]+@[^$\s@]+\.[^$\s@]+)$/i;
const BUSINESS_CODE_TO_HTTP_STATUS = new Map([
  [400, 400],
  [401, 401],
  [402, 402],
  [404, 404],
  [429, 429],
]);
export const SUBMISSION_UNKNOWN_MODES = Object.freeze({
  GATEWAY: 'gateway',
});

function createSubmissionUnknownError(status, message, cause) {
  return new PluginHttpError(status, message, {
    type: 'submission_unknown',
    code: 'submission_unknown',
    cause,
  });
}

function resolveUnknownStatus(submissionUnknownMode, fallbackStatus) {
  if (submissionUnknownMode === SUBMISSION_UNKNOWN_MODES.GATEWAY) return fallbackStatus;
  return null;
}

function createUpstreamFailure({ submissionUnknownMode, fallbackStatus, message, fallbackCode, cause }) {
  const unknownStatus = resolveUnknownStatus(submissionUnknownMode, fallbackStatus);
  if (unknownStatus) {
    return createSubmissionUnknownError(
      unknownStatus,
      `${message}; submission status is unknown and was not retried`,
      cause,
    );
  }
  return new PluginHttpError(fallbackStatus, message, {
    type: 'upstream_error',
    code: fallbackCode,
    cause,
  });
}

function throwIfServerUnknown(statusCode, message, submissionUnknownMode) {
  if (statusCode < 500) return;
  const unknownStatus = resolveUnknownStatus(submissionUnknownMode, 502);
  if (unknownStatus) {
    throw createSubmissionUnknownError(
      unknownStatus,
      `${message}; submission status is unknown and was not retried`,
    );
  }
}

export function normalizeNoizApiKey(rawValue) {
  const trimmed = typeof rawValue === 'string' ? rawValue.trim() : '';
  if (!trimmed) return '';
  if (decodeValidStandardBase64(trimmed)) {
    return trimmed;
  }
  return Buffer.from(trimmed, 'utf8').toString('base64');
}

export function extractEmailFromKey(normalizedKey) {
  if (!normalizedKey) return '';
  try {
    const decoded = Buffer.from(normalizedKey, 'base64').toString('utf8');
    const match = UUID_EMAIL_KEY_PATTERN.exec(decoded);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

export function mapNoizBusinessCodeToHttpStatus(businessCode) {
  return BUSINESS_CODE_TO_HTTP_STATUS.get(businessCode) ?? 502;
}

export function isJsonContentType(contentType) {
  const normalized = String(contentType || '').split(';', 1)[0].trim().toLowerCase();
  return normalized === 'application/json' || normalized.endsWith('+json');
}

export function parseNoizJsonEnvelope(
  rawText,
  { httpStatus = 200, requireStatus200 = false, submissionUnknownMode = null, secrets = [] } = {},
) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw createUpstreamFailure({
      submissionUnknownMode,
      fallbackStatus: 502,
      message: 'Noiz returned an incomplete or invalid JSON response',
      fallbackCode: 'invalid_response',
    });
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createUpstreamFailure({
      submissionUnknownMode,
      fallbackStatus: 502,
      message: 'Noiz returned unexpected JSON payload',
      fallbackCode: 'invalid_response',
    });
  }

  if (typeof parsed.code === 'number' && parsed.code !== 0) {
    const mappedStatus = mapNoizBusinessCodeToHttpStatus(parsed.code);
    const message = redactSecrets(parsed.message || `Noiz business error ${parsed.code}`, secrets);
    throwIfServerUnknown(parsed.code, message, submissionUnknownMode);
    throw new PluginHttpError(mappedStatus, message, {
      type: mappedStatus === 401 ? 'authentication_error' : mappedStatus === 429 ? 'rate_limit_error' : 'upstream_error',
      code: `noiz_${parsed.code}`,
    });
  }

  const invalidHttpStatus = requireStatus200 ? httpStatus !== 200 : httpStatus < 200 || httpStatus >= 300;
  if (invalidHttpStatus) {
    const message = redactSecrets(parsed.message || `Noiz HTTP ${httpStatus}`, secrets);
    throwIfServerUnknown(httpStatus, message, submissionUnknownMode);
    throw new PluginHttpError(httpStatus >= 400 ? httpStatus : 502, message, {
      type: 'upstream_error',
      code: `http_${httpStatus}`,
    });
  }

  if (parsed.code !== 0 || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
    throw createUpstreamFailure({
      submissionUnknownMode,
      fallbackStatus: 502,
      message: 'Noiz response missing valid data envelope',
      fallbackCode: 'invalid_response',
    });
  }

  return parsed.data;
}

export async function noizFetchRaw({
  baseUrl,
  path,
  method = 'GET',
  apiKey = '',
  omitAuth = false,
  headers = {},
  body,
  signal,
  timeoutMs = 120_000,
  submissionUnknownMode = null,
  secrets = [],
}) {
  const targetUrl = `${baseUrl}${path}`;
  const outgoingHeaders = new Headers(headers);
  outgoingHeaders.delete('authorization');
  if (!omitAuth) {
    const normalizedKey = normalizeNoizApiKey(apiKey);
    if (!normalizedKey) {
      throw new PluginHttpError(401, 'Missing Noiz API key', {
        type: 'authentication_error',
        code: 'missing_api_key',
      });
    }
    outgoingHeaders.set('authorization', normalizedKey);
  }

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
    if (signal?.aborted) {
      throw error;
    }
    const timedOut = isAbortOrTimeoutError(error);
    const safeReason = redactSecrets(error instanceof Error ? error.message : String(error), secrets);
    throw createUpstreamFailure({
      submissionUnknownMode,
      fallbackStatus: timedOut ? 504 : 502,
      message: timedOut ? 'Noiz request timed out' : `Noiz request failed: ${safeReason}`,
      fallbackCode: timedOut ? 'upstream_timeout' : 'upstream_connection_error',
      cause: error,
    });
  }

  if (response.status >= 300 && response.status < 400) {
    throw new PluginHttpError(502, `Noiz returned unexpected redirect HTTP ${response.status}`, {
      type: 'upstream_error',
      code: 'unexpected_redirect',
    });
  }

  return response;
}

export async function readResponseTextSafe(response, { submissionUnknownMode = null, secrets = [], signal } = {}) {
  let rawText;
  try {
    rawText = await response.text();
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    const timedOut = isAbortOrTimeoutError(error);
    const safeReason = redactSecrets(error instanceof Error ? error.message : String(error), secrets);
    throw createUpstreamFailure({
      submissionUnknownMode,
      fallbackStatus: timedOut ? 504 : 502,
      message: timedOut ? 'Noiz response body timed out' : `Noiz response body read failed: ${safeReason}`,
      fallbackCode: timedOut ? 'upstream_timeout' : 'invalid_response',
      cause: error,
    });
  }
  return rawText;
}

export async function noizFetchJson(params) {
  const { requireStatus200 = false, submissionUnknownMode = null, secrets = [], signal } = params;
  const response = await noizFetchRaw(params);
  const rawText = await readResponseTextSafe(response, { submissionUnknownMode, secrets, signal });

  throwIfServerUnknown(response.status, `Noiz server error HTTP ${response.status}`, submissionUnknownMode);

  if (!isJsonContentType(response.headers.get('content-type'))) {
    if (response.status >= 400) {
      const summary = redactSecrets(rawText.slice(0, 200).trim(), secrets);
      throw new PluginHttpError(
        response.status,
        summary || `Noiz HTTP ${response.status}`,
        {
          type: 'upstream_error',
          code: `http_${response.status}`,
        },
      );
    }
    throw createUpstreamFailure({
      submissionUnknownMode,
      fallbackStatus: 502,
      message: 'Noiz returned non-JSON response',
      fallbackCode: 'invalid_response',
    });
  }

  return parseNoizJsonEnvelope(rawText, {
    httpStatus: response.status,
    requireStatus200,
    submissionUnknownMode,
    secrets,
  });
}

export async function readAudioResponseBytes(response, { submissionUnknownMode = null, secrets = [], signal } = {}) {
  const contentType = String(response.headers.get('content-type') || '');
  if (isJsonContentType(contentType)) {
    const rawText = await readResponseTextSafe(response, { submissionUnknownMode, secrets, signal });
    parseNoizJsonEnvelope(rawText, {
      httpStatus: response.status,
      submissionUnknownMode,
      secrets,
    });
    throw createUpstreamFailure({
      submissionUnknownMode,
      fallbackStatus: 502,
      message: 'Noiz returned JSON where audio bytes were expected',
      fallbackCode: 'invalid_response',
    });
  }

  throwIfServerUnknown(response.status, `Noiz server error HTTP ${response.status}`, submissionUnknownMode);

  if (response.status < 200 || response.status >= 300) {
    const errorText = await readResponseTextSafe(response, { secrets, signal }).catch(() => '');
    const summary = redactSecrets(errorText.slice(0, 200).trim(), secrets);
    throw new PluginHttpError(response.status, summary || `Noiz HTTP ${response.status}`, {
      type: 'upstream_error',
      code: `http_${response.status}`,
    });
  }

  const normalizedMime = contentType.split(';', 1)[0].trim().toLowerCase();
  const isAudioPayload =
    normalizedMime === '' ||
    normalizedMime.startsWith('audio/') ||
    normalizedMime === 'application/octet-stream';
  if (!isAudioPayload) {
    throw createUpstreamFailure({
      submissionUnknownMode,
      fallbackStatus: 502,
      message: `Noiz returned unexpected content-type "${normalizedMime}" instead of audio`,
      fallbackCode: 'invalid_response',
    });
  }

  let bytes;
  try {
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (signal?.aborted) throw error;
    const timedOut = isAbortOrTimeoutError(error);
    const safeReason = redactSecrets(error instanceof Error ? error.message : String(error), secrets);
    throw createUpstreamFailure({
      submissionUnknownMode,
      fallbackStatus: timedOut ? 504 : 502,
      message: timedOut ? 'Noiz audio stream timed out' : `Noiz audio read failed: ${safeReason}`,
      fallbackCode: timedOut ? 'upstream_timeout' : 'invalid_response',
      cause: error,
    });
  }

  if (bytes.length === 0) {
    throw createUpstreamFailure({
      submissionUnknownMode,
      fallbackStatus: 502,
      message: 'Noiz returned empty audio response',
      fallbackCode: 'invalid_response',
    });
  }

  return {
    bytes,
    contentType: normalizedMime,
    durationHeader: response.headers.get('x-audio-duration'),
  };
}
