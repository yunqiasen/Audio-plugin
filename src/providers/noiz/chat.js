import { buildChatCompletionResponse, extractLastUserContent } from '../../shared/chat_response.js';
import { PluginHttpError } from '../../shared/errors.js';
import { resolveTimeoutMs } from '../../shared/http.js';
import { noizFetchJson } from './upstream.js';

function invalidRequestError(message, code = 'invalid_parameter') {
  return new PluginHttpError(400, message, {
    type: 'invalid_request_error',
    code,
  });
}

function tryParseJsonObject(rawText) {
  if (!rawText || !rawText.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(rawText);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function mergeParams(messageObj, topPayload, allowedKeys) {
  const merged = {};
  for (const key of allowedKeys) {
    if (topPayload && Object.hasOwn(topPayload, key) && topPayload[key] !== undefined) {
      merged[key] = topPayload[key];
    }
    if (messageObj && Object.hasOwn(messageObj, key) && messageObj[key] !== undefined) {
      merged[key] = messageObj[key];
    }
  }
  return merged;
}

function validateBoundedString(rawValue, fieldName, { minLength = 1, maxLength = Infinity, required = false } = {}) {
  if (rawValue === undefined || rawValue === null) {
    if (required) {
      throw invalidRequestError(`${fieldName} is required`, 'missing_parameter');
    }
    return '';
  }
  if (typeof rawValue !== 'string') {
    throw invalidRequestError(`${fieldName} must be a string`);
  }
  const trimmed = rawValue.trim();
  if (!trimmed) {
    throw invalidRequestError(`${fieldName} must be non-empty`);
  }
  if (trimmed.length < minLength || trimmed.length > maxLength) {
    throw invalidRequestError(`${fieldName} length must be between ${minLength} and ${maxLength} characters`);
  }
  return trimmed;
}

function validateOptionalInteger(rawValue, fieldName, { minValue, fallback }) {
  if (rawValue === undefined) return fallback;
  if (typeof rawValue !== 'number' || !Number.isInteger(rawValue) || rawValue < minValue) {
    throw invalidRequestError(`${fieldName} must be an integer >= ${minValue}`);
  }
  return rawValue;
}

async function handleEmotionEnhance({ modelId, payload, signal, baseUrl, apiKey, options, secrets }) {
  const extracted = extractLastUserContent(payload.messages);
  const jsonObj = tryParseJsonObject(extracted.text);
  const merged = mergeParams(jsonObj, payload, ['text']);
  const rawText = Object.hasOwn(merged, 'text') ? merged.text : extracted.text;
  const text = validateBoundedString(rawText, 'text', { minLength: 1, required: true });

  const timeoutMs = resolveTimeoutMs(options, 'chat', 120_000);
  const data = await noizFetchJson({
    baseUrl,
    path: '/emotion-enhance',
    method: 'POST',
    apiKey,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
    signal,
    timeoutMs,
    secrets,
  });
  const enhanced = typeof data.emotion_enhance === 'string' ? data.emotion_enhance.trim() : '';
  if (!enhanced) {
    throw new PluginHttpError(502, 'Noiz emotion-enhance returned empty text', {
      type: 'upstream_error',
      code: 'invalid_response',
    });
  }
  return buildChatCompletionResponse({
    model: modelId,
    content: enhanced,
    stream: payload.stream === true,
  });
}

const VOICES_PARAM_KEYS = ['keyword', 'voice_type', 'skip', 'limit'];

async function handleVoicesList({ modelId, payload, signal, baseUrl, apiKey, options, secrets }) {
  const extracted = extractLastUserContent(payload.messages);
  const jsonObj = tryParseJsonObject(extracted.text);
  const merged = mergeParams(jsonObj, payload, VOICES_PARAM_KEYS);

  const keyword = Object.hasOwn(merged, 'keyword')
    ? validateBoundedString(merged.keyword, 'keyword', { minLength: 1 })
    : (!jsonObj && extracted.text ? extracted.text : '');
  const voiceType = validateBoundedString(merged.voice_type, 'voice_type', { minLength: 1 });
  const skip = validateOptionalInteger(merged.skip, 'skip', { minValue: 0, fallback: 0 });
  const limit = validateOptionalInteger(merged.limit, 'limit', { minValue: 1, fallback: 20 });

  const query = new URLSearchParams();
  if (keyword) query.set('keyword', keyword);
  if (voiceType) query.set('voice_type', voiceType);
  query.set('skip', String(skip));
  query.set('limit', String(limit));

  const timeoutMs = resolveTimeoutMs(options, 'chat', 120_000);
  const data = await noizFetchJson({
    baseUrl,
    path: `/voices?${query.toString()}`,
    method: 'GET',
    apiKey,
    signal,
    timeoutMs,
    secrets,
  });

  if (
    typeof data.total_count !== 'number' ||
    !Number.isInteger(data.total_count) ||
    data.total_count < 0 ||
    !Array.isArray(data.voices)
  ) {
    throw new PluginHttpError(502, 'Noiz voices response missing valid total_count or voices list', {
      type: 'upstream_error',
      code: 'invalid_response',
    });
  }
  return buildChatCompletionResponse({
    model: modelId,
    content: { total_count: data.total_count, voices: data.voices },
    stream: payload.stream === true,
  });
}

const CHAT_MODEL_HANDLERS = new Map([
  ['noiz-emotion-enhance', handleEmotionEnhance],
  ['noiz-voices', handleVoicesList],
]);

export async function handleNoizChat(context) {
  const handler = CHAT_MODEL_HANDLERS.get(context.modelId);
  if (!handler) {
    throw new PluginHttpError(400, `Unknown chat model: ${context.modelId}`, {
      type: 'invalid_request_error',
      code: 'unknown_model',
    });
  }
  return handler(context);
}
