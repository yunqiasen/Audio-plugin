import path from 'node:path';
import { PluginHttpError } from '../../shared/errors.js';
import { resolveTimeoutMs } from '../../shared/http.js';
import { noizFetchJson, SUBMISSION_UNKNOWN_MODES } from './upstream.js';

const STT_MAX_BYTES = 50 * 1024 * 1024;
const STT_ALLOWED_EXTENSIONS = new Set(['.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg', '.webm']);
const LANGUAGE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MAX_SEGMENT_SECONDS = 600;

function extractFormString(formData, fieldName) {
  const entry = formData.get(fieldName);
  if (entry === null || entry === undefined) return '';
  if (typeof entry !== 'string') {
    throw new PluginHttpError(400, `${fieldName} must be a text field`, {
      type: 'invalid_request_error',
      code: 'invalid_parameter',
    });
  }
  return entry.trim();
}

function validateUploadedAudioFile(fileEntry, { maxBytes, allowedExtensions, fieldName = 'file' }) {
  if (!fileEntry || typeof fileEntry === 'string' || typeof fileEntry.arrayBuffer !== 'function') {
    throw new PluginHttpError(400, `${fieldName} must be an uploaded audio file`, {
      type: 'invalid_request_error',
      code: 'missing_file',
    });
  }
  if (!Number.isFinite(fileEntry.size) || fileEntry.size <= 0) {
    throw new PluginHttpError(400, `${fieldName} must be non-empty`, {
      type: 'invalid_request_error',
      code: 'empty_file',
    });
  }
  if (fileEntry.size > maxBytes) {
    throw new PluginHttpError(400, `${fieldName} exceeds maximum size of ${maxBytes} bytes`, {
      type: 'invalid_request_error',
      code: 'file_too_large',
    });
  }
  const filename = typeof fileEntry.name === 'string' && fileEntry.name.trim() ? fileEntry.name.trim() : '';
  const extension = filename ? path.extname(filename).toLowerCase() : '';
  if (!extension || !allowedExtensions.has(extension)) {
    throw new PluginHttpError(
      400,
      `Unsupported audio extension "${extension || '(none)'}". Allowed: ${[...allowedExtensions].join(', ')}`,
      { type: 'invalid_request_error', code: 'unsupported_format' },
    );
  }
  return { fileEntry, filename };
}

function parseResponseFormat(formData, allowedSet) {
  const raw = extractFormString(formData, 'response_format');
  const normalized = raw ? raw.toLowerCase() : 'json';
  if (!allowedSet.has(normalized)) {
    throw new PluginHttpError(
      400,
      `Unsupported response_format "${raw}". Allowed: ${[...allowedSet].join(', ')}`,
      { type: 'invalid_request_error', code: 'invalid_format' },
    );
  }
  return normalized;
}

function secondsToMillisecondsHalfUp(seconds) {
  const fixed = seconds.toFixed(9);
  const [wholePart, fractionPart = ''] = fixed.split('.');
  const paddedFraction = fractionPart.padEnd(4, '0');
  const baseMillis = Number(wholePart) * 1000 + Number(paddedFraction.slice(0, 3));
  const fourthDigit = Number(paddedFraction[3]);
  return fourthDigit >= 5 ? baseMillis + 1 : baseMillis;
}

function formatTimestamp(totalMilliseconds, millisecondSeparator) {
  const milliseconds = totalMilliseconds % 1000;
  const totalSeconds = Math.floor(totalMilliseconds / 1000);
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  return (
    `${String(hours).padStart(2, '0')}:` +
    `${String(minutes).padStart(2, '0')}:` +
    `${String(seconds).padStart(2, '0')}${millisecondSeparator}` +
    `${String(milliseconds).padStart(3, '0')}`
  );
}

function formatSubtitles(segments, { format }) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new PluginHttpError(502, `Noiz transcription lacks valid segments; cannot export ${format.toUpperCase()}`, {
      type: 'upstream_error',
      code: 'missing_timestamps',
    });
  }
  const separator = format === 'vtt' ? '.' : ',';
  const cues = [];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment || typeof segment !== 'object' || typeof segment.text !== 'string' || !segment.text.trim()) {
      throw new PluginHttpError(502, 'Noiz transcription segment text is invalid', {
        type: 'upstream_error',
        code: 'missing_timestamps',
      });
    }
    const { start, end } = segment;
    if (
      typeof start !== 'number' ||
      typeof end !== 'number' ||
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      end > MAX_SEGMENT_SECONDS ||
      !(start < end)
    ) {
      throw new PluginHttpError(502, 'Noiz transcription segment timestamps are missing or out of range', {
        type: 'upstream_error',
        code: 'missing_timestamps',
      });
    }
    const startMs = secondsToMillisecondsHalfUp(start);
    const endMs = secondsToMillisecondsHalfUp(end);
    if (startMs >= endMs) {
      throw new PluginHttpError(502, 'Noiz transcription segment precision is below 1ms', {
        type: 'upstream_error',
        code: 'missing_timestamps',
      });
    }
    const speakerPrefix = segment.spk !== undefined && segment.spk !== null ? `[${segment.spk}] ` : '';
    const timingLine = `${formatTimestamp(startMs, separator)} --> ${formatTimestamp(endMs, separator)}`;
    const textLine = `${speakerPrefix}${segment.text}`;
    if (format === 'srt') {
      cues.push(`${index + 1}\n${timingLine}\n${textLine}\n\n`);
    } else {
      cues.push(`${timingLine}\n${textLine}\n\n`);
    }
  }
  return format === 'vtt' ? `WEBVTT\n\n${cues.join('')}` : cues.join('');
}

async function buildMultipartWithAudioFile(fieldName, fileEntry, filename, fallbackMimeType) {
  const upstreamForm = new FormData();
  const fileBytes = Buffer.from(await fileEntry.arrayBuffer());
  upstreamForm.append(
    fieldName,
    new Blob([fileBytes], { type: fileEntry.type || fallbackMimeType }),
    filename,
  );
  return upstreamForm;
}

function normalizeVerboseSegment(segment, index) {
  const normalized = {
    id: segment?.id ?? index,
    start: segment?.start,
    end: segment?.end,
    text: segment?.text,
  };
  if (segment?.spk !== undefined && segment?.spk !== null) {
    normalized.spk = segment.spk;
  }
  const speakerValue =
    segment?.speaker !== undefined && segment?.speaker !== null
      ? segment.speaker
      : normalized.spk;
  if (speakerValue !== undefined && speakerValue !== null) {
    normalized.speaker = speakerValue;
  }
  return normalized;
}

const STT_FORMATTERS = new Map([
  ['json', ({ data }) => Response.json({ text: data.transcript })],
  [
    'text',
    ({ data }) =>
      new Response(data.transcript, {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      }),
  ],
  [
    'srt',
    ({ data }) =>
      new Response(formatSubtitles(data.segments, { format: 'srt' }), {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      }),
  ],
  [
    'vtt',
    ({ data }) =>
      new Response(formatSubtitles(data.segments, { format: 'vtt' }), {
        status: 200,
        headers: { 'content-type': 'text/vtt; charset=utf-8' },
      }),
  ],
  [
    'verbose_json',
    ({ data, language }) =>
      Response.json({
        task: 'transcribe',
        language: data.language ?? language ?? '',
        duration: data.duration ?? null,
        text: data.transcript,
        segments: Array.isArray(data.segments) ? data.segments.map(normalizeVerboseSegment) : [],
      }),
  ],
]);

async function handleStandardTranscribe({ formData, signal, baseUrl, apiKey, options, secrets }) {
  const { fileEntry, filename } = validateUploadedAudioFile(formData.get('file'), {
    maxBytes: STT_MAX_BYTES,
    allowedExtensions: STT_ALLOWED_EXTENSIONS,
    fieldName: 'file',
  });
  const language = extractFormString(formData, 'language');
  if (language && !LANGUAGE_PATTERN.test(language)) {
    throw new PluginHttpError(400, `language must match ${LANGUAGE_PATTERN.source}`, {
      type: 'invalid_request_error',
      code: 'invalid_language',
    });
  }
  const responseFormat = parseResponseFormat(formData, STT_FORMATTERS);

  const upstreamForm = await buildMultipartWithAudioFile('file', fileEntry, filename, 'application/octet-stream');
  if (language) {
    upstreamForm.append('language', language);
  }

  const timeoutMs = resolveTimeoutMs(options, 'transcription', 170_000);
  const data = await noizFetchJson({
    baseUrl,
    path: '/speech-to-text',
    method: 'POST',
    apiKey,
    body: upstreamForm,
    signal,
    timeoutMs,
    submissionUnknownMode: SUBMISSION_UNKNOWN_MODES.GATEWAY,
    secrets,
  });

  if (typeof data.transcript !== 'string') {
    throw new PluginHttpError(502, 'Noiz speech-to-text returned invalid transcript field', {
      type: 'upstream_error',
      code: 'invalid_response',
    });
  }

  return STT_FORMATTERS.get(responseFormat)({ data, language });
}

const TRANSCRIPTION_MODEL_HANDLERS = new Map([
  ['noiz-transcribe', handleStandardTranscribe],
]);

export async function handleNoizTranscription(context) {
  const handler = TRANSCRIPTION_MODEL_HANDLERS.get(context.modelId);
  if (!handler) {
    throw new PluginHttpError(400, `Unknown transcription model: ${context.modelId}`, {
      type: 'invalid_request_error',
      code: 'unknown_model',
    });
  }
  return handler(context);
}
