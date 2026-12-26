import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pluginModule from '../index.mjs';
import { withFakeNoizFetch } from './helpers/fake_noiz_server.js';

test('XiaomiProvider registers exactly the three Xiaomi speech models and preserves existing config', async () => {
  const hooks = await pluginModule.XiaomiProvider({}, { baseUrl: 'http://127.0.0.1:45124/v1/' });
  assert.equal(hooks.tool, undefined);

  const configTarget = {};
  await hooks.config(configTarget);

  const provider = configTarget.provider?.['xiaomi-plugin'];
  assert.ok(provider);
  assert.equal(provider.name, 'Xiaomi');
  assert.equal(provider.npm, '@ai-sdk/openai-compatible');
  assert.equal(provider.api, 'http://127.0.0.1:45124/v1');
  assert.equal(provider.passthrough, true);

  const expectedModels = {
    'xiaomi-tts': { input: ['text'], output: ['audio'] },
    'xiaomi-tts-voicedesign': { input: ['text'], output: ['audio'] },
    'xiaomi-tts-voiceclone': { input: ['text'], output: ['audio'] },
  };

  assert.deepEqual(Object.keys(provider.models).sort(), Object.keys(expectedModels).sort());
  for (const [modelId, expectedModalities] of Object.entries(expectedModels)) {
    assert.deepEqual(provider.models[modelId].modalities, expectedModalities);
    assert.equal(provider.models[modelId].provider.api, 'http://127.0.0.1:45124/v1');
  }

  assert.equal(hooks.provider.id, 'xiaomi-plugin');
  const listedModels = await hooks.provider.models(provider, { auth: { type: 'api', key: 'sk-test' } });
  assert.deepEqual(Object.keys(listedModels).sort(), Object.keys(expectedModels).sort());
  for (const [modelId, expectedModalities] of Object.entries(expectedModels)) {
    assert.deepEqual(listedModels[modelId].modalities, expectedModalities);
    assert.equal(listedModels[modelId].providerID, 'xiaomi-plugin');
  }

  const presetConfig = {
    provider: {
      'xiaomi-plugin': {
        customOption: 'keep-me',
        models: {
          'xiaomi-tts': {
            id: 'xiaomi-tts',
            name: 'Custom Xiaomi TTS',
            modalities: { input: ['text'], output: ['audio'] },
          },
        },
      },
    },
  };
  await hooks.config(presetConfig);
  assert.equal(presetConfig.provider['xiaomi-plugin'].customOption, 'keep-me');
  assert.equal(presetConfig.provider['xiaomi-plugin'].models['xiaomi-tts'].name, 'Custom Xiaomi TTS');
  assert.equal(Object.keys(presetConfig.provider['xiaomi-plugin'].models).length, 3);
});

test('Xiaomi auth verifies the raw API key with GET /models and stores it without base64 normalization', async () => {
  await withFakeNoizFetch((record) => {
    if (record.method === 'GET' && record.pathname === '/v1/models') {
      return { status: 200, json: { object: 'list', data: [] } };
    }
    return { status: 404, json: { error: { message: 'not found' } } };
  }, async ({ baseUrl, requests }) => {
    const hooks = await pluginModule.XiaomiProvider({}, { baseUrl });
    assert.equal(hooks.auth.provider, 'xiaomi-plugin');
    assert.notEqual(hooks.auth.single, true);
    assert.equal(hooks.auth.methods.length, 1);

    const method = hooks.auth.methods[0];
    assert.equal(method.type, 'api');
    assert.equal(method.prompts.length, 1);
    assert.equal(method.prompts[0].type, 'password');

    const rawKey = 'sk-xiaomi-raw-key-12345';
    const result = await method.authorize({ apiKey: `  ${rawKey}  ` }, {});
    assert.deepEqual(result, { type: 'success', key: rawKey });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].pathname, '/v1/models');
    assert.equal(requests[0].headers.authorization, `Bearer ${rawKey}`);
    assert.equal(requests[0].redirect, 'manual');
  });
});

test('Xiaomi auth rejects empty, invalid, redirecting, and network-failing keys without leaking them', async () => {
  let mode = 'unauthorized';
  await withFakeNoizFetch(() => {
    if (mode === 'redirect') {
      return { status: 302, headers: { location: 'https://evil.example/steal' } };
    }
    if (mode === 'http201') {
      return { status: 201, json: { object: 'list', data: [] } };
    }
    if (mode === 'network') {
      throw new Error('connect ECONNREFUSED using sk-secret-xiaomi-key-987654');
    }
    return {
      status: 401,
      json: { error: { message: 'unauthorized key sk-secret-xiaomi-key-987654' } },
    };
  }, async ({ baseUrl, requests }) => {
    const hooks = await pluginModule.XiaomiProvider({}, { baseUrl });
    const method = hooks.auth.methods[0];

    const emptyResult = await method.authorize({ apiKey: '   ' }, {});
    assert.equal(emptyResult.type, 'failed');
    assert.equal(requests.length, 0);

    const secretKey = 'sk-secret-xiaomi-key-987654';
    const unauthorized = await method.authorize({ apiKey: secretKey }, {});
    assert.equal(unauthorized.type, 'failed');
    assert.equal(unauthorized.error.includes(secretKey), false);

    mode = 'http201';
    const non200 = await method.authorize({ apiKey: secretKey }, {});
    assert.equal(non200.type, 'failed');

    mode = 'redirect';
    const redirected = await method.authorize({ apiKey: secretKey }, {});
    assert.equal(redirected.type, 'failed');
    assert.equal(redirected.error.includes(secretKey), false);

    mode = 'network';
    const networkFailed = await method.authorize({ apiKey: secretKey }, {});
    assert.equal(networkFailed.type, 'failed');
    assert.equal(networkFailed.error.includes(secretKey), false);
  });
});

test('Xiaomi auth rejects a 200 /models response without a data array', async () => {
  await withFakeNoizFetch(() => ({
    status: 200,
    json: { error: { message: 'not a model list' } },
  }), async ({ baseUrl }) => {
    const hooks = await pluginModule.XiaomiProvider({}, { baseUrl });
    const result = await hooks.auth.methods[0].authorize({ apiKey: 'sk-test-key' }, {});
    assert.equal(result.type, 'failed');
    assert.match(result.error, /返回格式异常/);
  });
});

test('Xiaomi loader returns baseURL + custom fetch and rejects unsupported paths, methods, models, and JSON', async () => {
  await withFakeNoizFetch(() => {
    throw new Error('upstream should not be called');
  }, async ({ baseUrl, requests }) => {
    const rawKey = 'sk-stored-xiaomi-key';
    const hooks = await pluginModule.XiaomiProvider({}, { baseUrl });
    const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: ` ${rawKey} ` }));

    assert.equal(loaded.baseURL, baseUrl);
    assert.equal(loaded.apiKey, rawKey);
    assert.equal(typeof loaded.fetch, 'function');

    const unsupportedPath = await loaded.fetch(`${baseUrl}/embeddings`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'xiaomi-tts', input: 'hi' }),
    });
    assert.equal(unsupportedPath.status, 404);
    assert.equal((await unsupportedPath.json()).error.code, 'unsupported_path');

    const chatPath = await loaded.fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'xiaomi-tts', messages: [] }),
    });
    assert.equal(chatPath.status, 404);
    assert.equal((await chatPath.json()).error.code, 'unsupported_path');

    const badMethod = await loaded.fetch(`${baseUrl}/audio/speech`, { method: 'GET' });
    assert.equal(badMethod.status, 405);
    assert.equal((await badMethod.json()).error.code, 'method_not_allowed');

    const unknownModel = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'xiaomi-unknown', input: 'hello' }),
    });
    assert.equal(unknownModel.status, 400);
    assert.equal((await unknownModel.json()).error.code, 'unknown_model');

    const badJson = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: '{',
    });
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error.code, 'invalid_json');

    assert.equal(requests.length, 0);
  });
});
