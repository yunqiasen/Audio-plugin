export const NOIZ_PROVIDER_ID = 'noiz';
export const NOIZ_PROVIDER_NAME = 'Noiz';
export const NOIZ_PROVIDER_NPM = '@ai-sdk/openai-compatible';
export const NOIZ_DEFAULT_BASE_URL = 'https://noiz.ai/v1';

export const DEFAULT_VOICE_MAP = Object.freeze({
  nova: '77e15f2c',
  shimmer: 'b4775100',
  onyx: 'ac09aeb4',
  alloy: '87cb2405',
  echo: '3b9f1e27',
  fable: '0e4ab6ec',
});

export const NOIZ_MODEL_DEFINITIONS = Object.freeze([
  {
    id: 'noiz-tts',
    name: 'Noiz TTS',
    kind: 'speech',
    modalities: { input: ['text'], output: ['audio'] },
  },
  {
    id: 'noiz-transcribe',
    name: 'Noiz Transcribe',
    kind: 'transcription',
    modalities: { input: ['audio'], output: [] },
  },
  {
    id: 'noiz-emotion-enhance',
    name: 'Noiz Emotion Enhance',
    kind: 'chat',
    modalities: { input: ['text'], output: ['text'] },
  },
  {
    id: 'noiz-voices',
    name: 'Noiz Voices',
    kind: 'chat',
    modalities: { input: ['text'], output: ['text'] },
  },
]);

export const NOIZ_MODEL_MAP = new Map(
  NOIZ_MODEL_DEFINITIONS.map((definition) => [definition.id, definition]),
);

export function normalizeNoizModelId(rawModelId) {
  const trimmed = typeof rawModelId === 'string' ? rawModelId.trim() : '';
  if (!trimmed) return '';
  if (trimmed.startsWith(`${NOIZ_PROVIDER_ID}/`)) {
    return trimmed.slice(NOIZ_PROVIDER_ID.length + 1);
  }
  return trimmed;
}

export function normalizeBaseUrl(rawUrl) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  const candidate = trimmed || NOIZ_DEFAULT_BASE_URL;
  return candidate.replace(/\/+$/, '');
}

function buildModelEntries(baseUrl, buildEntry) {
  const resolvedBaseUrl = normalizeBaseUrl(baseUrl);
  const models = {};
  for (const definition of NOIZ_MODEL_DEFINITIONS) {
    const modalities = {
      input: [...definition.modalities.input],
      output: [...definition.modalities.output],
    };
    models[definition.id] = buildEntry(definition, modalities, resolvedBaseUrl);
  }
  return models;
}

export function buildConfigModels(baseUrl) {
  return buildModelEntries(baseUrl, (definition, modalities, resolvedBaseUrl) => ({
    id: definition.id,
    name: definition.name,
    modalities,
    provider: {
      npm: NOIZ_PROVIDER_NPM,
      api: resolvedBaseUrl,
    },
  }));
}

export function buildListedModels(baseUrl) {
  return buildModelEntries(baseUrl, (definition, modalities, resolvedBaseUrl) => ({
    id: definition.id,
    providerID: NOIZ_PROVIDER_ID,
    name: definition.name,
    api: {
      id: definition.id,
      url: resolvedBaseUrl,
      npm: NOIZ_PROVIDER_NPM,
    },
    modalities,
  }));
}
