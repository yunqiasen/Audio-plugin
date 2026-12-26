export const XIAOMI_PROVIDER_ID = 'xiaomi-plugin';
export const XIAOMI_PROVIDER_NAME = 'Xiaomi';
export const XIAOMI_PROVIDER_NPM = '@ai-sdk/openai-compatible';
export const XIAOMI_DEFAULT_BASE_URL = 'https://api.xiaomimimo.com/v1';

export const XIAOMI_PRESET_VOICES = Object.freeze([
  'mimo_default',
  '冰糖',
  '茉莉',
  '苏打',
  '白桦',
  'Mia',
  'Chloe',
  'Milo',
  'Dean',
]);

export const XIAOMI_MODEL_DEFINITIONS = Object.freeze([
  {
    id: 'xiaomi-tts',
    upstreamModel: 'mimo-v2.5-tts',
    name: 'Xiaomi TTS',
    kind: 'speech',
    modalities: { input: ['text'], output: ['audio'] },
  },
  {
    id: 'xiaomi-tts-voicedesign',
    upstreamModel: 'mimo-v2.5-tts-voicedesign',
    name: 'Xiaomi TTS Voice Design',
    kind: 'speech',
    modalities: { input: ['text'], output: ['audio'] },
  },
  {
    id: 'xiaomi-tts-voiceclone',
    upstreamModel: 'mimo-v2.5-tts-voiceclone',
    name: 'Xiaomi TTS Voice Clone',
    kind: 'speech',
    modalities: { input: ['text'], output: ['audio'] },
  },
]);

export const XIAOMI_MODEL_MAP = new Map(
  XIAOMI_MODEL_DEFINITIONS.map((definition) => [definition.id, definition]),
);

const UPSTREAM_TO_LOCAL_MODEL_ID = new Map(
  XIAOMI_MODEL_DEFINITIONS.map((definition) => [definition.upstreamModel, definition.id]),
);

export function normalizeXiaomiModelId(rawModelId) {
  const trimmed = typeof rawModelId === 'string' ? rawModelId.trim() : '';
  if (!trimmed) return '';
  let withoutProviderPrefix = trimmed;
  for (const prefix of [XIAOMI_PROVIDER_ID, 'xiaomi']) {
    if (withoutProviderPrefix.startsWith(`${prefix}/`)) {
      withoutProviderPrefix = withoutProviderPrefix.slice(prefix.length + 1);
      break;
    }
  }
  return UPSTREAM_TO_LOCAL_MODEL_ID.get(withoutProviderPrefix) || withoutProviderPrefix;
}

export function normalizeXiaomiBaseUrl(rawUrl) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  const candidate = trimmed || XIAOMI_DEFAULT_BASE_URL;
  return candidate.replace(/\/+$/, '');
}

function buildModelEntries(baseUrl, buildEntry) {
  const resolvedBaseUrl = normalizeXiaomiBaseUrl(baseUrl);
  const models = {};
  for (const definition of XIAOMI_MODEL_DEFINITIONS) {
    const modalities = {
      input: [...definition.modalities.input],
      output: [...definition.modalities.output],
    };
    models[definition.id] = buildEntry(definition, modalities, resolvedBaseUrl);
  }
  return models;
}

export function buildXiaomiConfigModels(baseUrl) {
  return buildModelEntries(baseUrl, (definition, modalities, resolvedBaseUrl) => ({
    id: definition.id,
    name: definition.name,
    modalities,
    provider: {
      npm: XIAOMI_PROVIDER_NPM,
      api: resolvedBaseUrl,
    },
  }));
}

export function buildXiaomiListedModels(baseUrl) {
  return buildModelEntries(baseUrl, (definition, modalities, resolvedBaseUrl) => ({
    id: definition.id,
    providerID: XIAOMI_PROVIDER_ID,
    name: definition.name,
    api: {
      id: definition.id,
      url: resolvedBaseUrl,
      npm: XIAOMI_PROVIDER_NPM,
    },
    modalities,
  }));
}
