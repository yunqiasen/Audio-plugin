import { PluginHttpError } from './errors.js';

const DATA_URL_PATTERN = /^data:([^;,\s]+)?(?:;charset=[^;,\s]+)?;base64,([A-Za-z0-9+/=\s]+)$/i;
const RAW_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const EXTENSION_BY_MIME = new Map([
  ['audio/wav', 'wav'],
  ['audio/x-wav', 'wav'],
  ['audio/mpeg', 'mp3'],
  ['audio/mp3', 'mp3'],
  ['audio/ogg', 'ogg'],
  ['audio/opus', 'opus'],
  ['audio/flac', 'flac'],
  ['audio/aac', 'aac'],
  ['audio/mp4', 'm4a'],
  ['audio/m4a', 'm4a'],
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
]);

export function decodeValidStandardBase64(candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length % 4 !== 0) {
    return null;
  }
  if (!RAW_BASE64_PATTERN.test(candidate)) {
    return null;
  }
  const decoded = Buffer.from(candidate, 'base64');
  if (decoded.length === 0 || decoded.toString('base64') !== candidate) {
    return null;
  }
  return decoded;
}

export function composeAbortSignal(parentSignal, timeoutMs) {
  const signals = [];
  if (parentSignal) {
    signals.push(parentSignal);
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    signals.push(AbortSignal.timeout(timeoutMs));
  }
  if (signals.length === 0) return undefined;
  if (signals.length === 1) return signals[0];
  return AbortSignal.any(signals);
}

export function isAbortOrTimeoutError(error) {
  if (!error || typeof error !== 'object') return false;
  const errorName = String(error.name || '');
  return errorName === 'TimeoutError' || errorName === 'AbortError';
}

export function resolveTimeoutMs(options, key, fallbackMs) {
  const overrides = options?.timeoutMs;
  if (typeof overrides === 'number' && Number.isFinite(overrides) && overrides > 0) {
    return overrides;
  }
  if (overrides && typeof overrides === 'object') {
    const scoped = overrides[key];
    if (typeof scoped === 'number' && Number.isFinite(scoped) && scoped > 0) {
      return scoped;
    }
  }
  return fallbackMs;
}

export function validateHttpUrl(rawUrl, fieldName, errorStatus = 400) {
  const errorType = errorStatus >= 500 ? 'upstream_error' : 'invalid_request_error';
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    throw new PluginHttpError(errorStatus, `${fieldName} must be a non-empty HTTP(S) URL`, {
      type: errorType,
      code: 'invalid_url',
    });
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PluginHttpError(errorStatus, `${fieldName} must be a valid HTTP(S) URL`, {
      type: errorType,
      code: 'invalid_url',
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new PluginHttpError(errorStatus, `${fieldName} only allows http or https URLs`, {
      type: errorType,
      code: 'invalid_url',
    });
  }
  return parsed;
}

export function inferFilenameFromUrl(parsedUrl, fallbackFilename) {
  const segments = parsedUrl.pathname.split('/').filter(Boolean);
  const lastSegment = segments.length > 0 ? segments[segments.length - 1] : '';
  if (lastSegment && /^[A-Za-z0-9._-]+$/.test(lastSegment)) {
    return lastSegment;
  }
  return fallbackFilename;
}

async function readBoundedResponseBytes(response, { maxBytes, fieldName, errorStatus, signal }) {
  const errorType = errorStatus >= 500 ? 'upstream_error' : 'invalid_request_error';
  try {
    if (!response.body || typeof response.body.getReader !== 'function') {
      const bytes = Buffer.from(await response.arrayBuffer());
      if (Number.isFinite(maxBytes) && maxBytes > 0 && bytes.length > maxBytes) {
        throw new PluginHttpError(errorStatus, `${fieldName} exceeds maximum size of ${maxBytes} bytes`, {
          type: errorType,
          code: 'file_too_large',
        });
      }
      return bytes;
    }

    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      totalBytes += chunk.length;
      if (Number.isFinite(maxBytes) && maxBytes > 0 && totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new PluginHttpError(errorStatus, `${fieldName} exceeds maximum size of ${maxBytes} bytes`, {
          type: errorType,
          code: 'file_too_large',
        });
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, totalBytes);
  } catch (error) {
    if (error instanceof PluginHttpError || signal?.aborted) {
      throw error;
    }
    const timedOut = isAbortOrTimeoutError(error);
    throw new PluginHttpError(timedOut ? 504 : 502, `Failed reading ${fieldName}`, {
      type: 'upstream_error',
      code: timedOut ? 'upstream_timeout' : 'media_download_failed',
      cause: error,
    });
  }
}

function checkAllowedMime(mimeType, allowedMimePrefixes, fieldName, errorStatus) {
  if (!Array.isArray(allowedMimePrefixes) || allowedMimePrefixes.length === 0) return;
  if (!mimeType || mimeType === 'application/octet-stream') return;
  const allowed = allowedMimePrefixes.some((prefix) => mimeType.startsWith(prefix));
  if (!allowed) {
    throw new PluginHttpError(errorStatus, `${fieldName} has unsupported MIME type "${mimeType}"`, {
      type: errorStatus >= 500 ? 'upstream_error' : 'invalid_request_error',
      code: 'unsupported_media_type',
    });
  }
}

export async function fetchRemoteMedia({
  url,
  fieldName = 'url',
  maxBytes,
  fallbackFilename = 'media.bin',
  fallbackMimeType = 'application/octet-stream',
  allowedMimePrefixes = null,
  validationErrorStatus = 400,
  signal,
  timeoutMs = 60_000,
}) {
  const parsedUrl = validateHttpUrl(url, fieldName, validationErrorStatus);
  const combinedSignal = composeAbortSignal(signal, timeoutMs);
  let response;
  try {
    response = await globalThis.fetch(parsedUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: combinedSignal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    const timedOut = isAbortOrTimeoutError(error);
    throw new PluginHttpError(timedOut ? 504 : 502, `Failed to download ${fieldName}`, {
      type: 'upstream_error',
      code: timedOut ? 'upstream_timeout' : 'media_download_failed',
      cause: error,
    });
  }

  if (response.status >= 300 && response.status < 400) {
    throw new PluginHttpError(502, `${fieldName} returned unexpected redirect HTTP ${response.status}`, {
      type: 'upstream_error',
      code: 'unexpected_redirect',
    });
  }
  if (!response.ok) {
    throw new PluginHttpError(502, `Failed to download ${fieldName}: HTTP ${response.status}`, {
      type: 'upstream_error',
      code: 'media_download_failed',
    });
  }

  const declaredLength = Number(response.headers.get('content-length') || '0');
  if (Number.isFinite(maxBytes) && maxBytes > 0 && declaredLength > maxBytes) {
    throw new PluginHttpError(validationErrorStatus, `${fieldName} exceeds maximum size of ${maxBytes} bytes`, {
      type: validationErrorStatus >= 500 ? 'upstream_error' : 'invalid_request_error',
      code: 'file_too_large',
    });
  }

  const rawContentType = String(response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
  checkAllowedMime(rawContentType, allowedMimePrefixes, fieldName, validationErrorStatus);

  const bytes = await readBoundedResponseBytes(response, {
    maxBytes,
    fieldName,
    errorStatus: validationErrorStatus,
    signal,
  });
  if (bytes.length === 0) {
    throw new PluginHttpError(validationErrorStatus, `${fieldName} downloaded empty content`, {
      type: validationErrorStatus >= 500 ? 'upstream_error' : 'invalid_request_error',
      code: 'empty_media',
    });
  }

  return {
    bytes,
    contentType: rawContentType || fallbackMimeType,
    filename: inferFilenameFromUrl(parsedUrl, fallbackFilename),
    durationHeader: response.headers.get('x-audio-duration'),
  };
}

export function decodeBase64Media({
  rawValue,
  fieldName = 'media',
  maxBytes,
  fallbackFilename = 'media.bin',
  fallbackMimeType = 'application/octet-stream',
  allowedMimePrefixes = null,
}) {
  const trimmed = typeof rawValue === 'string' ? rawValue.trim() : '';
  if (!trimmed) {
    throw new PluginHttpError(400, `${fieldName} must be a non-empty base64 string or data URL`, {
      type: 'invalid_request_error',
      code: 'invalid_base64',
    });
  }

  let mimeType = fallbackMimeType;
  let base64Body = trimmed;
  const dataUrlMatch = DATA_URL_PATTERN.exec(trimmed);
  if (dataUrlMatch) {
    mimeType = (dataUrlMatch[1] || fallbackMimeType).trim().toLowerCase();
    base64Body = dataUrlMatch[2].replace(/\s+/g, '');
    checkAllowedMime(mimeType, allowedMimePrefixes, fieldName, 400);
  } else {
    base64Body = trimmed.replace(/\s+/g, '');
  }

  const bytes = decodeValidStandardBase64(base64Body);
  if (!bytes) {
    throw new PluginHttpError(400, `${fieldName} contains invalid base64 data`, {
      type: 'invalid_request_error',
      code: 'invalid_base64',
    });
  }
  if (Number.isFinite(maxBytes) && maxBytes > 0 && bytes.length > maxBytes) {
    throw new PluginHttpError(400, `${fieldName} exceeds maximum size of ${maxBytes} bytes`, {
      type: 'invalid_request_error',
      code: 'file_too_large',
    });
  }

  const inferredExt = EXTENSION_BY_MIME.get(mimeType);
  const filename = inferredExt ? `upload.${inferredExt}` : fallbackFilename;
  return { bytes, contentType: mimeType, filename };
}
