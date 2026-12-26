import {
  AUDIO_CONTENT_TYPES,
  isNativeNoizAudioFormat,
  normalizeSpeechFormat,
  transcodeWavBuffer,
} from '../../shared/audio_transcode.js';
import { PluginHttpError } from '../../shared/errors.js';
import { decodeBase64Media, fetchRemoteMedia, resolveTimeoutMs } from '../../shared/http.js';
import { DEFAULT_VOICE_MAP } from './catalog.js';
import {
  noizFetchJson,
  noizFetchRaw,
  readAudioResponseBytes,
  SUBMISSION_UNKNOWN_MODES,
} from './upstream.js';

const MAX_REF_AUDIO_BYTES = 50 * 1024 * 1024;

export const NOIZ_SPEECH_PRESETS = new Map([
  ['goodnight', { emo: { Joy: 0.2, Tenderness: 0.7 }, speed: 0.85 }],
  ['morning', { emo: { Joy: 0.6, Tenderness: 0.3 }, speed: 1.0 }],
  ['comfort', { emo: { Tenderness: 0.8, Sadness: 0.3 }, speed: 0.8 }],
  ['celebrate', { emo: { Joy: 0.9, Excitement: 0.7 }, speed: 1.1 }],
  ['chat', { emo: { Joy: 0.4, Tenderness: 0.2 }, speed: 1.0 }],
]);

function buildMergedVoiceMap(customVoiceMap) {
  const merged = new Map(Object.entries(DEFAULT_VOICE_MAP));
  if (customVoiceMap && typeof customVoiceMap === 'object' && !Array.isArray(customVoiceMap)) {
    for (const [alias, voiceId] of Object.entries(customVoiceMap)) {
      const normalizedAlias = String(alias).trim().toLowerCase();
      const normalizedId = typeof voiceId === 'string' ? voiceId.trim() : '';
      if (normalizedAlias && normalizedId) {
        merged.set(normalizedAlias, normalizedId);
      }
    }
  }
  return merged;
}

function resolveVoiceId(rawVoice, customVoiceMap) {
  if (rawVoice !== undefined && rawVoice !== null && typeof rawVoice !== 'string') {
    throw new PluginHttpError(400, 'voice must be a string', {
      type: 'invalid_request_error',
      code: 'invalid_voice',
    });
  }
  const trimmed = typeof rawVoice === 'string' ? rawVoice.trim() : '';
  if (!trimmed) return '';
  const voiceMap = buildMergedVoiceMap(customVoiceMap);
  return voiceMap.get(trimmed.toLowerCase()) || trimmed;
}

function requireNonEmptyText(rawInput, fieldName = 'input') {
  const text = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!text) {
    throw new PluginHttpError(400, `${fieldName} must be a non-empty string`, {
      type: 'invalid_request_error',
      code: 'invalid_input',
    });
  }
  return text;
}

function parseSpeed(rawSpeed, fallbackSpeed = 1.0) {
  if (rawSpeed === undefined || rawSpeed === null) {
    return fallbackSpeed;
  }
  if (typeof rawSpeed !== 'number' || !Number.isFinite(rawSpeed) || rawSpeed < 0.25 || rawSpeed > 4.0) {
    throw new PluginHttpError(400, 'speed must be a finite number between 0.25 and 4.0', {
      type: 'invalid_request_error',
      code: 'invalid_speed',
    });
  }
  return rawSpeed;
}

function parseOptionalDuration(rawDuration, { minExclusive = null, minInclusive = null, maxInclusive, fieldName = 'duration' }) {
  if (rawDuration === undefined || rawDuration === null) {
    return null;
  }
  if (typeof rawDuration !== 'number' || !Number.isFinite(rawDuration)) {
    throw new PluginHttpError(400, `${fieldName} must be a finite number`, {
      type: 'invalid_request_error',
      code: 'invalid_duration',
    });
  }
  const failsMin =
    (minExclusive !== null && !(rawDuration > minExclusive)) ||
    (minInclusive !== null && !(rawDuration >= minInclusive));
  if (failsMin || rawDuration > maxInclusive) {
    const rangeDesc = minExclusive !== null ? `(${minExclusive}, ${maxInclusive}]` : `[${minInclusive}, ${maxInclusive}]`;
    throw new PluginHttpError(400, `${fieldName} must be within ${rangeDesc} seconds`, {
      type: 'invalid_request_error',
      code: 'invalid_duration',
    });
  }
  return rawDuration;
}

function parseOptionalBoolean(rawValue, fieldName) {
  if (rawValue === undefined) return false;
  if (typeof rawValue !== 'boolean') {
    throw new PluginHttpError(400, `${fieldName} must be a boolean`, {
      type: 'invalid_request_error',
      code: 'invalid_parameter',
    });
  }
  return rawValue;
}

function parseOptionalNonEmptyString(rawValue, fieldName) {
  if (rawValue === undefined || rawValue === null) return '';
  if (typeof rawValue !== 'string') {
    throw new PluginHttpError(400, `${fieldName} must be a string`, {
      type: 'invalid_request_error',
      code: 'invalid_parameter',
    });
  }
  return rawValue.trim();
}

function serializeEmotion(rawEmotion, fallbackEmotion) {
  if (rawEmotion === undefined || rawEmotion === null || rawEmotion === '') {
    return fallbackEmotion ? JSON.stringify(fallbackEmotion) : '';
  }
  if (typeof rawEmotion === 'string') {
    return rawEmotion.trim();
  }
  if (typeof rawEmotion === 'object' && !Array.isArray(rawEmotion)) {
    return JSON.stringify(rawEmotion);
  }
  throw new PluginHttpError(400, 'emo must be a JSON string or plain object', {
    type: 'invalid_request_error',
    code: 'invalid_emotion',
  });
}

async function buildAudioOutputResponse({
  audioBytes,
  upstreamFormat,
  upstreamContentType,
  targetFormat,
  durationHeader,
  options,
  signal,
}) {
  let finalBytes = audioBytes;
  let responseContentType = AUDIO_CONTENT_TYPES[targetFormat];
  if (targetFormat !== upstreamFormat) {
    finalBytes = await transcodeWavBuffer({
      wavBytes: audioBytes,
      targetFormat,
      ffmpegPath: options?.ffmpegPath,
      signal,
    });
  } else if (typeof upstreamContentType === 'string' && upstreamContentType.startsWith('audio/')) {
    responseContentType = upstreamContentType;
  }
  const headers = new Headers({
    'content-type': responseContentType,
  });
  if (durationHeader) {
    headers.set('x-audio-duration', durationHeader);
  }
  return new Response(finalBytes, { status: 200, headers });
}

function resolveSpeechFormats(rawFormat) {
  const targetFormat = normalizeSpeechFormat(rawFormat);
  const upstreamFormat = isNativeNoizAudioFormat(targetFormat) ? targetFormat : 'wav';
  return { targetFormat, upstreamFormat };
}

async function acquireReferenceAudio(payload, { signal, timeoutMs }) {
  const hasRefUrlField = payload.reference_audio_url !== undefined;
  const hasRefBase64Field = payload.reference_audio_base64 !== undefined;
  if (hasRefUrlField && typeof payload.reference_audio_url !== 'string') {
    throw new PluginHttpError(400, 'reference_audio_url must be a string', {
      type: 'invalid_request_error',
      code: 'invalid_url',
    });
  }
  if (hasRefBase64Field && typeof payload.reference_audio_base64 !== 'string') {
    throw new PluginHttpError(400, 'reference_audio_base64 must be a string', {
      type: 'invalid_request_error',
      code: 'invalid_base64',
    });
  }
  const refUrl = hasRefUrlField ? payload.reference_audio_url.trim() : '';
  const refBase64 = hasRefBase64Field ? payload.reference_audio_base64.trim() : '';
  if (hasRefUrlField && !refUrl) {
    throw new PluginHttpError(400, 'reference_audio_url must be a non-empty URL', {
      type: 'invalid_request_error',
      code: 'invalid_url',
    });
  }
  if (hasRefBase64Field && !refBase64) {
    throw new PluginHttpError(400, 'reference_audio_base64 must be non-empty base64 data', {
      type: 'invalid_request_error',
      code: 'invalid_base64',
    });
  }
  if (refUrl && refBase64) {
    throw new PluginHttpError(400, 'reference_audio_url and reference_audio_base64 are mutually exclusive', {
      type: 'invalid_request_error',
      code: 'conflicting_reference_audio',
    });
  }
  if (refBase64) {
    return decodeBase64Media({
      rawValue: refBase64,
      fieldName: 'reference_audio_base64',
      maxBytes: MAX_REF_AUDIO_BYTES,
      fallbackFilename: 'reference.wav',
      fallbackMimeType: 'audio/wav',
      allowedMimePrefixes: ['audio/'],
    });
  }
  if (refUrl) {
    return fetchRemoteMedia({
      url: refUrl,
      fieldName: 'reference_audio_url',
      maxBytes: MAX_REF_AUDIO_BYTES,
      fallbackFilename: 'reference.wav',
      fallbackMimeType: 'audio/wav',
      allowedMimePrefixes: ['audio/'],
      signal,
      timeoutMs,
    });
  }
  return null;
}

async function handleStandardTts({ payload, signal, baseUrl, apiKey, options, secrets }) {
  let text = requireNonEmptyText(payload.input, 'input');
  const { targetFormat, upstreamFormat } = resolveSpeechFormats(payload.response_format);

  let presetConfig = null;
  if (payload.preset !== undefined && payload.preset !== null && payload.preset !== '') {
    if (typeof payload.preset !== 'string') {
      throw new PluginHttpError(400, 'preset must be a string', {
        type: 'invalid_request_error',
        code: 'invalid_preset',
      });
    }
    const presetName = payload.preset.trim().toLowerCase();
    presetConfig = NOIZ_SPEECH_PRESETS.get(presetName);
    if (!presetConfig) {
      throw new PluginHttpError(
        400,
        `Unsupported preset "${payload.preset}". Allowed: ${[...NOIZ_SPEECH_PRESETS.keys()].join(', ')}`,
        { type: 'invalid_request_error', code: 'invalid_preset' },
      );
    }
  }

  const speed = parseSpeed(payload.speed, presetConfig?.speed ?? 1.0);
  const duration = parseOptionalDuration(payload.duration, { minExclusive: 0, maxInclusive: 36 });
  const emotionValue = serializeEmotion(payload.emo, presetConfig?.emo ?? null);
  const targetLang = parseOptionalNonEmptyString(payload.target_lang, 'target_lang');
  const qualityPreset = parseOptionalNonEmptyString(payload.quality_preset, 'quality_preset');
  const similarityEnh = parseOptionalBoolean(payload.similarity_enh, 'similarity_enh');
  const saveVoice = parseOptionalBoolean(payload.save_voice, 'save_voice');
  const autoEmotion = parseOptionalBoolean(payload.auto_emotion, 'auto_emotion');

  const timeoutMs = resolveTimeoutMs(options, 'speech', 120_000);
  const referenceMedia = await acquireReferenceAudio(payload, { signal, timeoutMs });

  const voiceId = resolveVoiceId(payload.voice, options?.voiceMap);
  if (!voiceId && !referenceMedia) {
    throw new PluginHttpError(
      400,
      'voice is required unless reference_audio_url or reference_audio_base64 is provided',
      { type: 'invalid_request_error', code: 'missing_voice' },
    );
  }

  if (autoEmotion) {
    const enhanceData = await noizFetchJson({
      baseUrl,
      path: '/emotion-enhance',
      method: 'POST',
      apiKey,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
      signal,
      timeoutMs,
      submissionUnknownMode: SUBMISSION_UNKNOWN_MODES.GATEWAY,
      secrets,
    });
    const enhanced = typeof enhanceData.emotion_enhance === 'string' ? enhanceData.emotion_enhance.trim() : '';
    if (!enhanced) {
      throw new PluginHttpError(502, 'Noiz emotion-enhance returned empty text', {
        type: 'upstream_error',
        code: 'invalid_response',
      });
    }
    text = enhanced;
  }

  const fields = {
    text,
    output_format: upstreamFormat,
    speed: String(speed),
  };
  if (voiceId) fields.voice_id = voiceId;
  if (emotionValue) fields.emo = emotionValue;
  if (targetLang) fields.target_lang = targetLang;
  if (similarityEnh) fields.similarity_enh = 'true';
  if (saveVoice) fields.save_voice = 'true';
  if (duration !== null) fields.duration = String(duration);
  if (qualityPreset) fields.quality_preset = qualityPreset;

  let body;
  const headers = {};
  if (referenceMedia) {
    const form = new FormData();
    for (const [fieldKey, fieldValue] of Object.entries(fields)) {
      form.append(fieldKey, fieldValue);
    }
    form.append(
      'file',
      new Blob([referenceMedia.bytes], { type: referenceMedia.contentType }),
      referenceMedia.filename,
    );
    body = form;
  } else {
    body = buildUrlEncodedBody(fields);
    headers['content-type'] = 'application/x-www-form-urlencoded';
  }

  const response = await noizFetchRaw({
    baseUrl,
    path: '/text-to-speech',
    method: 'POST',
    apiKey,
    headers,
    body,
    signal,
    timeoutMs,
    submissionUnknownMode: SUBMISSION_UNKNOWN_MODES.GATEWAY,
    secrets,
  });
  const audio = await readAudioResponseBytes(response, {
    submissionUnknownMode: SUBMISSION_UNKNOWN_MODES.GATEWAY,
    secrets,
    signal,
  });
  return buildAudioOutputResponse({
    audioBytes: audio.bytes,
    upstreamFormat,
    upstreamContentType: audio.contentType,
    targetFormat,
    durationHeader: audio.durationHeader,
    options,
    signal,
  });
}

function buildUrlEncodedBody(fields) {
  const params = new URLSearchParams();
  for (const [fieldKey, fieldValue] of Object.entries(fields)) {
    params.append(fieldKey, fieldValue);
  }
  return params;
}

const SPEECH_MODEL_HANDLERS = new Map([
  ['noiz-tts', handleStandardTts],
]);

export async function handleNoizSpeech(context) {
  const handler = SPEECH_MODEL_HANDLERS.get(context.modelId);
  if (!handler) {
    throw new PluginHttpError(400, `Unknown speech model: ${context.modelId}`, {
      type: 'invalid_request_error',
      code: 'unknown_model',
    });
  }
  return handler(context);
}
