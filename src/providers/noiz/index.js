import {
  buildConfigModels,
  buildListedModels,
  NOIZ_MODEL_MAP,
  NOIZ_PROVIDER_ID,
  NOIZ_PROVIDER_NAME,
  NOIZ_PROVIDER_NPM,
  normalizeBaseUrl,
  normalizeNoizModelId,
} from './catalog.js';
import { openAiErrorResponse, PluginHttpError, toErrorResponse } from '../../shared/errors.js';
import { createNoizAuth } from './auth.js';
import { handleNoizChat } from './chat.js';
import { handleNoizSpeech } from './speech.js';
import { handleNoizTranscription } from './transcription.js';

async function parseJsonRequestBody(request) {
  const rawText = await request.text();
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new PluginHttpError(400, 'Request body must be a valid JSON object', {
      type: 'invalid_request_error',
      code: 'invalid_json',
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PluginHttpError(400, 'Request body must be a JSON object', {
      type: 'invalid_request_error',
      code: 'invalid_json',
    });
  }
  return parsed;
}

async function parseMultipartRequestBody(request) {
  try {
    return await request.formData();
  } catch {
    throw new PluginHttpError(400, 'Request body must be valid multipart/form-data', {
      type: 'invalid_request_error',
      code: 'invalid_multipart',
    });
  }
}

function requireKnownModel(rawModelId, expectedKind) {
  const modelId = normalizeNoizModelId(rawModelId);
  const definition = NOIZ_MODEL_MAP.get(modelId);
  if (!definition || definition.kind !== expectedKind) {
    throw new PluginHttpError(400, `Unknown ${expectedKind} model for Noiz: ${modelId || '(empty)'}`, {
      type: 'invalid_request_error',
      code: 'unknown_model',
    });
  }
  return definition;
}

async function parseJsonModelInput(request) {
  const payload = await parseJsonRequestBody(request);
  return { model: payload.model, parsedInput: { payload } };
}

const ROUTE_TABLE = Object.freeze([
  {
    suffix: '/audio/speech',
    kind: 'speech',
    parseInput: parseJsonModelInput,
    handler: handleNoizSpeech,
  },
  {
    suffix: '/audio/transcriptions',
    kind: 'transcription',
    parseInput: async (request) => {
      const formData = await parseMultipartRequestBody(request);
      const rawModel = formData.get('model');
      return { model: typeof rawModel === 'string' ? rawModel : '', parsedInput: { formData } };
    },
    handler: handleNoizTranscription,
  },
  {
    suffix: '/chat/completions',
    kind: 'chat',
    parseInput: parseJsonModelInput,
    handler: handleNoizChat,
  },
]);

function createNoizFetcher({ baseUrl, apiKey, options }) {
  const secrets = apiKey ? [apiKey] : [];

  return async function noizFetch(input, init = {}) {
    try {
      const request = input instanceof Request ? input : new Request(input, init);
      const pathname = new URL(request.url).pathname;
      const matchedRoute = ROUTE_TABLE.find((route) => pathname.endsWith(route.suffix));
      if (!matchedRoute) {
        return openAiErrorResponse(404, `Unsupported Noiz gateway path: ${pathname}`, {
          type: 'invalid_request_error',
          code: 'unsupported_path',
          secrets,
        });
      }

      if (request.method !== 'POST') {
        throw new PluginHttpError(405, `POST is required for ${matchedRoute.suffix}`, {
          type: 'invalid_request_error',
          code: 'method_not_allowed',
        });
      }

      const { model, parsedInput } = await matchedRoute.parseInput(request);
      const modelDef = requireKnownModel(model, matchedRoute.kind);
      return await matchedRoute.handler({
        modelId: modelDef.id,
        request,
        signal: init?.signal ?? request.signal,
        baseUrl,
        apiKey,
        options,
        secrets,
        ...parsedInput,
      });
    } catch (error) {
      return toErrorResponse(error, secrets);
    }
  };
}

export function createNoizProvider() {
  return async function NoizProvider(input, options = {}) {
    const baseUrl = normalizeBaseUrl(options?.baseUrl);

    return {
      async config(configuration) {
        configuration.provider ??= {};
        const existing = configuration.provider[NOIZ_PROVIDER_ID];
        configuration.provider[NOIZ_PROVIDER_ID] = {
          ...(existing && typeof existing === 'object' ? existing : {}),
          name: NOIZ_PROVIDER_NAME,
          npm: NOIZ_PROVIDER_NPM,
          api: baseUrl,
          passthrough: existing?.passthrough ?? true,
          models: {
            ...buildConfigModels(baseUrl),
            ...(existing?.models && typeof existing.models === 'object' ? existing.models : {}),
          },
        };
      },
      auth: createNoizAuth({
        baseUrl,
        options,
        createFetcher: createNoizFetcher,
      }),
      provider: {
        id: NOIZ_PROVIDER_ID,
        async models() {
          return buildListedModels(baseUrl);
        },
      },
    };
  };
}
