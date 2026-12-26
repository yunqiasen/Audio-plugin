import {
  buildXiaomiConfigModels,
  buildXiaomiListedModels,
  normalizeXiaomiBaseUrl,
  normalizeXiaomiModelId,
  XIAOMI_MODEL_MAP,
  XIAOMI_PROVIDER_ID,
  XIAOMI_PROVIDER_NAME,
  XIAOMI_PROVIDER_NPM,
} from './catalog.js';
import { openAiErrorResponse, PluginHttpError, toErrorResponse } from '../../shared/errors.js';
import { createXiaomiAuth } from './auth.js';
import { handleXiaomiSpeech } from './speech.js';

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

function requireKnownSpeechModel(rawModelId) {
  const modelId = normalizeXiaomiModelId(rawModelId);
  const definition = XIAOMI_MODEL_MAP.get(modelId);
  if (!definition || definition.kind !== 'speech') {
    throw new PluginHttpError(
      400,
      `Unknown speech model for Xiaomi: ${modelId || '(empty)'}`,
      {
        type: 'invalid_request_error',
        code: 'unknown_model',
      },
    );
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
    parseInput: parseJsonModelInput,
    handler: handleXiaomiSpeech,
  },
]);

function createXiaomiFetcher({ baseUrl, apiKey, options }) {
  const secrets = apiKey ? [apiKey] : [];

  return async function xiaomiFetch(input, init = {}) {
    try {
      const request = input instanceof Request ? input : new Request(input, init);
      const pathname = new URL(request.url).pathname;
      const matchedRoute = ROUTE_TABLE.find((route) => pathname.endsWith(route.suffix));
      if (!matchedRoute) {
        return openAiErrorResponse(404, `Unsupported Xiaomi gateway path: ${pathname}`, {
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
      const modelDef = requireKnownSpeechModel(model);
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

export function createXiaomiProvider() {
  return async function XiaomiProvider(input, options = {}) {
    const baseUrl = normalizeXiaomiBaseUrl(options?.baseUrl);

    return {
      async config(configuration) {
        configuration.provider ??= {};
        const existing = configuration.provider[XIAOMI_PROVIDER_ID];
        configuration.provider[XIAOMI_PROVIDER_ID] = {
          ...(existing && typeof existing === 'object' ? existing : {}),
          name: XIAOMI_PROVIDER_NAME,
          npm: XIAOMI_PROVIDER_NPM,
          api: baseUrl,
          passthrough: existing?.passthrough ?? true,
          models: {
            ...buildXiaomiConfigModels(baseUrl),
            ...(existing?.models && typeof existing.models === 'object' ? existing.models : {}),
          },
        };
      },
      auth: createXiaomiAuth({
        baseUrl,
        options,
        createFetcher: createXiaomiFetcher,
      }),
      provider: {
        id: XIAOMI_PROVIDER_ID,
        async models() {
          return buildXiaomiListedModels(baseUrl);
        },
      },
    };
  };
}
