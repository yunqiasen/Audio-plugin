import {
  AUDIO_CONTENT_TYPES,
  normalizeSpeechFormat,
  transcodeWavBuffer,
} from '../../shared/audio_transcode.js';
import { PluginHttpError } from '../../shared/errors.js';
import {
  decodeBase64Media,
  decodeValidStandardBase64,
  fetchRemoteMedia,
  resolveTimeoutMs,
} from '../../shared/http.js';
import { XIAOMI_MODEL_MAP, XIAOMI_PRESET_VOICES } from './catalog.js';
import { xiaomiFetchJson } from './upstream.js';

const MAX_REF_AUDIO_BASE64_CHARS = 10 * 1024 * 1024;
const MAX_REF_AUDIO_RAW_BYTES = (MAX_REF_AUDIO_BASE64_CHARS / 4) * 3;
const SUPPORTED_REFERENCE_MIME_TYPES = Object.freeze([
  'audio/wav',
  'audio/x-wav',
  'audio/mpeg',
  'audio/mp3',
]);
const NATIVE_UPSTREAM_FORMAT = new Map([
  ['mp3', 'mp3'],
  ['wav', 'wav'],
  ['pcm', 'pcm16'],
]);
const PRESET_VOICE_BY_LOWER = new Map([
  ['default', 'mimo_default'],
  ['mimo_default', 'mimo_default'],
  ['默认', 'mimo_default'],
  ...XIAOMI_PRESET_VOICES.map((voice) => [voice.toLowerCase(), voice]),
]);

function invalidRequestError(message, code = 'invalid_parameter') {
  return new PluginHttpError(400, message, {
    type: 'invalid_request_error',
    code,
  });
}

function invalidUpstreamResponseError(message) {
  return new PluginHttpError(502, message, {
    type: 'submission_unknown',
    code: 'submission_unknown',
  });
}

function parseOptionalString(rawValue, fieldName) {
  if (rawValue === undefined || rawValue === null) return '';
  if (typeof rawValue !== 'string') {
    throw invalidRequestError(`${fieldName} must be a string`);
  }
  return rawValue.trim();
}

function parseOptionalBoolean(rawValue, fieldName) {
  if (rawValue === undefined || rawValue === null) return false;
  if (typeof rawValue !== 'boolean') {
    throw invalidRequestError(`${fieldName} must be a boolean`);
  }
  return rawValue;
}

function parseInputText(rawInput, { allowEmpty = false } = {}) {
  if (rawInput === undefined || rawInput === null) {
    if (allowEmpty) return '';
    throw invalidRequestError('input must be a non-empty string', 'invalid_input');
  }
  if (typeof rawInput !== 'string') {
    throw invalidRequestError('input must be a string', 'invalid_input');
  }
  const input = rawInput.trim();
  if (!input && !allowEmpty) {
    throw invalidRequestError('input must be a non-empty string', 'invalid_input');
  }
  return input;
}

function validateSpeed(rawSpeed) {
  if (rawSpeed === undefined || rawSpeed === null) return;
  if (typeof rawSpeed !== 'number' || !Number.isFinite(rawSpeed) || rawSpeed <= 0) {
    throw invalidRequestError('speed must be a finite positive number', 'invalid_speed');
  }
  if (Math.abs(rawSpeed - 1) > 1e-9) {
    throw new PluginHttpError(
      400,
      'Xiaomi TTS does not support numeric speed control; use instructions to describe the desired speaking rate',
      { type: 'invalid_request_error', code: 'unsupported_speed' },
    );
  }
}

function resolvePresetVoice(rawVoice) {
  if (rawVoice === undefined || rawVoice === null) return 'mimo_default';
  if (typeof rawVoice !== 'string') {
    throw invalidRequestError('voice must be a string', 'invalid_voice');
  }
  const trimmed = rawVoice.trim();
  if (!trimmed) return 'mimo_default';
  const normalized = PRESET_VOICE_BY_LOWER.get(trimmed.toLowerCase());
  if (!normalized) {
    throw invalidRequestError(
      `Unsupported Xiaomi voice "${trimmed}". Allowed: ${XIAOMI_PRESET_VOICES.join(', ')}`,
      'invalid_voice',
    );
  }
  return normalized;
}

function resolveStyleInstructions(payload) {
  return parseOptionalString(payload.instructions, 'instructions');
}

function resolveVoiceDesignPrompt(payload) {
  const voiceDescription = parseOptionalString(payload.voice_description, 'voice_description');
  const instructions = parseOptionalString(payload.instructions, 'instructions');
  let voiceText = '';
  if (payload.voice !== undefined && payload.voice !== null) {
    if (typeof payload.voice !== 'string') {
      throw invalidRequestError('voice must be a string', 'invalid_voice');
    }
    voiceText = payload.voice.trim();
  }

  const parts = [];
  if (voiceDescription) parts.push(voiceDescription);
  if (instructions) parts.push(instructions);
  if (parts.length === 0 && voiceText) parts.push(voiceText);
  const prompt = parts.join('\n').trim();
  if (!prompt) {
    throw invalidRequestError(
      'voice_description, instructions, or voice must describe the desired voice',
      'missing_voice_description',
    );
  }
  return prompt;
}

function resolveSpeechFormats(rawFormat) {
  const normalizedFormat =
    typeof rawFormat === 'string' && rawFormat.trim().toLowerCase() === 'pcm16'
      ? 'pcm'
      : rawFormat;
  const targetFormat = normalizeSpeechFormat(normalizedFormat);
  const upstreamFormat = NATIVE_UPSTREAM_FORMAT.get(targetFormat) || 'wav';
  return {
    targetFormat,
    upstreamFormat,
    needsTranscode: !NATIVE_UPSTREAM_FORMAT.has(targetFormat),
  };
}

function detectReferenceAudioFormat(bytes) {
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return 'wav';
  }
  if (bytes.length >= 3 && bytes.subarray(0, 3).toString('ascii') === 'ID3') {
    return 'mp3';
  }
  if (
    bytes.length >= 2 &&
    bytes[0] === 0xff &&
    (bytes[1] & 0xe0) === 0xe0 &&
    (bytes[1] & 0x06) !== 0
  ) {
    return 'mp3';
  }
  return null;
}

function normalizeDeclaredReferenceMime(rawMime) {
  const mime = String(rawMime || '').split(';', 1)[0].trim().toLowerCase();
  if (!mime || mime === 'application/octet-stream') return null;
  if (mime === 'audio/wav' || mime === 'audio/x-wav') return 'wav';
  if (mime === 'audio/mpeg' || mime === 'audio/mp3') return 'mp3';
  throw new PluginHttpError(400, `reference audio has unsupported MIME type "${mime}"`, {
    type: 'invalid_request_error',
    code: 'unsupported_media_type',
  });
}

function buildReferenceDataUrl(bytes, declaredMime) {
  if (bytes.length > MAX_REF_AUDIO_RAW_BYTES) {
    throw invalidRequestError(
      `reference audio exceeds the 10 MB base64 limit`,
      'file_too_large',
    );
  }
  const detectedFormat = detectReferenceAudioFormat(bytes);
  if (!detectedFormat) {
    throw invalidRequestError(
      'reference audio must be a valid WAV or MP3 file',
      'invalid_reference_audio',
    );
  }
  const declaredFormat = normalizeDeclaredReferenceMime(declaredMime);
  if (declaredFormat && declaredFormat !== detectedFormat) {
    throw invalidRequestError(
      `reference audio MIME type does not match its ${detectedFormat.toUpperCase()} content`,
      'unsupported_media_type',
    );
  }
  const base64 = bytes.toString('base64');
  if (base64.length > MAX_REF_AUDIO_BASE64_CHARS) {
    throw invalidRequestError(
      `reference audio exceeds the 10 MB base64 limit`,
      'file_too_large',
    );
  }
  const mime = detectedFormat === 'wav' ? 'audio/wav' : 'audio/mpeg';
  return `data:${mime};base64,${base64}`;
}

function decodeReferenceAudioBase64(rawValue, fieldName) {
  const media = decodeBase64Media({
    rawValue,
    fieldName,
    maxBytes: MAX_REF_AUDIO_RAW_BYTES,
    fallbackFilename: 'reference.audio',
    fallbackMimeType: 'application/octet-stream',
    allowedMimePrefixes: SUPPORTED_REFERENCE_MIME_TYPES,
  });
  return buildReferenceDataUrl(media.bytes, media.contentType);
}

async function acquireReferenceAudio(payload, { signal, timeoutMs }) {
  const voiceValue = payload.voice;
  if (voiceValue !== undefined && voiceValue !== null && typeof voiceValue !== 'string') {
    throw invalidRequestError('voice must be a string', 'invalid_voice');
  }
  const trimmedVoice = typeof voiceValue === 'string' ? voiceValue.trim() : '';
  const voiceIsDataUrl = trimmedVoice.toLowerCase().startsWith('data:');

  const hasRefUrlField = payload.reference_audio_url !== undefined;
  const hasRefBase64Field = payload.reference_audio_base64 !== undefined;
  if (hasRefUrlField && typeof payload.reference_audio_url !== 'string') {
    throw invalidRequestError('reference_audio_url must be a string', 'invalid_url');
  }
  if (hasRefBase64Field && typeof payload.reference_audio_base64 !== 'string') {
    throw invalidRequestError('reference_audio_base64 must be a string', 'invalid_base64');
  }
  const refUrl = hasRefUrlField ? payload.reference_audio_url.trim() : '';
  const refBase64 = hasRefBase64Field ? payload.reference_audio_base64.trim() : '';
  if (hasRefUrlField && !refUrl) {
    throw invalidRequestError('reference_audio_url must be a non-empty URL', 'invalid_url');
  }
  if (hasRefBase64Field && !refBase64) {
    throw invalidRequestError(
      'reference_audio_base64 must be non-empty base64 data',
      'invalid_base64',
    );
  }

  const referenceSources = [
    voiceIsDataUrl ? 'voice data URL' : '',
    refUrl ? 'reference_audio_url' : '',
    refBase64 ? 'reference_audio_base64' : '',
  ].filter(Boolean);
  if (referenceSources.length > 1) {
    throw invalidRequestError(
      `${referenceSources.join(' and ')} are mutually exclusive`,
      'conflicting_reference_audio',
    );
  }
  if (voiceIsDataUrl) {
    return decodeReferenceAudioBase64(trimmedVoice, 'voice');
  }
  if (refBase64) {
    return decodeReferenceAudioBase64(refBase64, 'reference_audio_base64');
  }
  if (refUrl) {
    const media = await fetchRemoteMedia({
      url: refUrl,
      fieldName: 'reference_audio_url',
      maxBytes: MAX_REF_AUDIO_RAW_BYTES,
      fallbackFilename: 'reference.audio',
      fallbackMimeType: 'application/octet-stream',
      allowedMimePrefixes: SUPPORTED_REFERENCE_MIME_TYPES,
      signal,
      timeoutMs,
    });
    return buildReferenceDataUrl(media.bytes, media.contentType);
  }
  throw invalidRequestError(
    'voiceclone requires a WAV/MP3 data URL in voice, or reference_audio_base64 / reference_audio_url',
    'missing_reference_audio',
  );
}

function buildStyleMessages({ input, instructions }) {
  const messages = [];
  if (instructions) {
    messages.push({ role: 'user', content: instructions });
  }
  messages.push({ role: 'assistant', content: input });
  return messages;
}

async function requestXiaomiAudio({
  definition,
  messages,
  audio,
  targetFormat,
  needsTranscode,
  signal,
  baseUrl,
  apiKey,
  options,
  secrets,
}) {
  const timeoutMs = resolveTimeoutMs(options, 'speech', 120_000);
  const payload = await xiaomiFetchJson({
    baseUrl,
    path: '/chat/completions',
    method: 'POST',
    apiKey,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: definition.upstreamModel,
      messages,
      audio,
    }),
    signal,
    timeoutMs,
    submissionUnknown: true,
    secrets,
  });

  const rawAudioBase64 = payload?.choices?.[0]?.message?.audio?.data;
  const audioBase64 =
    typeof rawAudioBase64 === 'string' ? rawAudioBase64.replace(/\s+/g, '') : '';
  if (!audioBase64) {
    throw invalidUpstreamResponseError('Xiaomi response missing audio.data');
  }
  const audioBytes = decodeValidStandardBase64(audioBase64);
  if (!audioBytes) {
    throw invalidUpstreamResponseError('Xiaomi response audio.data is not valid base64');
  }

  const finalBytes = needsTranscode
    ? await transcodeWavBuffer({
        wavBytes: audioBytes,
        targetFormat,
        ffmpegPath: options?.ffmpegPath,
        signal,
      })
    : audioBytes;

  return new Response(finalBytes, {
    status: 200,
    headers: {
      'content-type': AUDIO_CONTENT_TYPES[targetFormat],
    },
  });
}

async function handlePresetTts(context) {
  const { definition, payload, ...requestContext } = context;
  const input = parseInputText(payload.input);
  const voice = resolvePresetVoice(payload.voice);
  const instructions = resolveStyleInstructions(payload);
  const formats = resolveSpeechFormats(payload.response_format);
  return requestXiaomiAudio({
    ...requestContext,
    definition,
    targetFormat: formats.targetFormat,
    needsTranscode: formats.needsTranscode,
    messages: buildStyleMessages({ input, instructions }),
    audio: {
      format: formats.upstreamFormat,
      voice,
    },
  });
}

async function handleVoiceDesign(context) {
  const { definition, payload, optimizeTextPreview, ...requestContext } = context;
  const input = parseInputText(payload.input, { allowEmpty: optimizeTextPreview });
  const voiceDescription = resolveVoiceDesignPrompt(payload);
  const formats = resolveSpeechFormats(payload.response_format);
  const messages = [{ role: 'user', content: voiceDescription }];
  if (input) {
    messages.push({ role: 'assistant', content: input });
  }
  const audio = {
    format: formats.upstreamFormat,
  };
  if (optimizeTextPreview) {
    audio.optimize_text_preview = true;
  }
  return requestXiaomiAudio({
    ...requestContext,
    definition,
    targetFormat: formats.targetFormat,
    needsTranscode: formats.needsTranscode,
    messages,
    audio,
  });
}

async function handleVoiceClone(context) {
  const { definition, payload, ...requestContext } = context;
  const input = parseInputText(payload.input);
  const instructions = resolveStyleInstructions(payload);
  const formats = resolveSpeechFormats(payload.response_format);
  const timeoutMs = resolveTimeoutMs(requestContext.options, 'speech', 120_000);
  const referenceDataUrl = await acquireReferenceAudio(payload, {
    signal: requestContext.signal,
    timeoutMs,
  });
  return requestXiaomiAudio({
    ...requestContext,
    definition,
    targetFormat: formats.targetFormat,
    needsTranscode: formats.needsTranscode,
    messages: buildStyleMessages({ input, instructions }),
    audio: {
      format: formats.upstreamFormat,
      voice: referenceDataUrl,
    },
  });
}

const SPEECH_MODEL_HANDLERS = new Map([
  ['xiaomi-tts', handlePresetTts],
  ['xiaomi-tts-voicedesign', handleVoiceDesign],
  ['xiaomi-tts-voiceclone', handleVoiceClone],
]);

export async function handleXiaomiSpeech(context) {
  const definition = XIAOMI_MODEL_MAP.get(context.modelId);
  const handler = SPEECH_MODEL_HANDLERS.get(context.modelId);
  if (!definition || definition.kind !== 'speech' || !handler) {
    throw invalidRequestError(`Unknown speech model: ${context.modelId}`, 'unknown_model');
  }

  validateSpeed(context.payload.speed);
  const optimizeTextPreview = parseOptionalBoolean(
    context.payload.optimize_text_preview,
    'optimize_text_preview',
  );
  if (optimizeTextPreview && context.modelId !== 'xiaomi-tts-voicedesign') {
    throw invalidRequestError(
      'optimize_text_preview is only supported by xiaomi-tts-voicedesign',
      'unsupported_parameter',
    );
  }

  return handler({
    ...context,
    definition,
    optimizeTextPreview,
  });
}
