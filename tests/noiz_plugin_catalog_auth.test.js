import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pluginModule from '../index.mjs';
import { withFakeNoizFetch } from './helpers/fake_noiz_server.js';

test('entry exports only provider factory functions and non-function _internal', () => {
  const exportedFunctions = Object.entries(pluginModule).filter(
    ([, exportedValue]) => typeof exportedValue === 'function',
  );
  assert.deepEqual(
    exportedFunctions.map(([exportName]) => exportName),
    ['NoizProvider', 'XiaomiProvider'],
  );
  assert.equal(typeof pluginModule._internal, 'object');
  assert.notEqual(pluginModule._internal, null);
});

test('NoizProvider config and provider.models register exact 4 models with Magpie modalities and passthrough', async () => {
  const hooks = await pluginModule.NoizProvider({}, { baseUrl: 'http://127.0.0.1:45123/v1' });
  assert.equal(hooks.tool, undefined);

  const configTarget = {};
  await hooks.config(configTarget);

  const provider = configTarget.provider?.noiz;
  assert.ok(provider);
  assert.equal(provider.name, 'Noiz');
  assert.equal(provider.npm, '@ai-sdk/openai-compatible');
  assert.equal(provider.api, 'http://127.0.0.1:45123/v1');
  assert.equal(provider.passthrough, true);

  const expectedModels = {
    'noiz-tts': { input: ['text'], output: ['audio'] },
    'noiz-transcribe': { input: ['audio'], output: [] },
    'noiz-emotion-enhance': { input: ['text'], output: ['text'] },
    'noiz-voices': { input: ['text'], output: ['text'] },
  };

  assert.deepEqual(Object.keys(provider.models).sort(), Object.keys(expectedModels).sort());
  for (const [modelId, expectedModalities] of Object.entries(expectedModels)) {
    assert.deepEqual(provider.models[modelId].modalities, expectedModalities, `modalities mismatch for ${modelId}`);
  }

  assert.equal(hooks.provider.id, 'noiz');
  const listedModels = await hooks.provider.models(provider, { auth: { type: 'api', key: 'dGVzdA==' } });
  assert.deepEqual(Object.keys(listedModels).sort(), Object.keys(expectedModels).sort());
  for (const [modelId, expectedModalities] of Object.entries(expectedModels)) {
    assert.deepEqual(listedModels[modelId].modalities, expectedModalities);
  }

  const presetConfig = {
    provider: {
      noiz: {
        customOption: 'keep-me',
        models: {
          'noiz-tts': { id: 'noiz-tts', name: 'Custom Override', modalities: { input: ['text'], output: ['audio'] } },
        },
      },
    },
  };
  await hooks.config(presetConfig);
  assert.equal(presetConfig.provider.noiz.customOption, 'keep-me');
  assert.equal(presetConfig.provider.noiz.models['noiz-tts'].name, 'Custom Override');
  assert.equal(Object.keys(presetConfig.provider.noiz.models).length, 4);
});

test('auth method uses single password prompt and authorize normalizes plaintext key, verifies via GET /voices, and extracts UUID$email', async () => {
  await withFakeNoizFetch((record) => {
    if (record.method === 'GET' && record.pathname === '/v1/voices') {
      return {
        json: {
          code: 0,
          message: 'success',
          data: { total_count: 1, voices: [{ voice_id: '77e15f2c', display_name: 'Wanqing' }] },
        },
      };
    }
    return { status: 404, json: { code: 404, message: 'not found' } };
  }, async ({ baseUrl, requests }) => {
    const hooks = await pluginModule.NoizProvider({}, { baseUrl });
    assert.equal(hooks.auth.provider, 'noiz');
    assert.notEqual(hooks.auth.single, true);
    assert.equal(hooks.auth.methods.length, 1);

    const method = hooks.auth.methods[0];
    assert.equal(method.type, 'api');
    assert.equal(method.prompts.length, 1);
    assert.equal(method.prompts[0].type, 'password');
    assert.equal(typeof method.authorize, 'function');

    const plaintextKey = '550e8400-e29b-41d4-a716-446655440000$alice@example.com';
    const expectedBase64 = Buffer.from(plaintextKey, 'utf8').toString('base64');
    const authResult = await method.authorize({ apiKey: `  ${plaintextKey}  ` }, {});

    assert.equal(authResult.type, 'success');
    assert.equal(authResult.key, expectedBase64);
    assert.equal(authResult.accountId, 'alice@example.com');
    assert.equal(authResult.metadata.email, 'alice@example.com');

    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].pathname, '/v1/voices');
    assert.deepEqual(requests[0].searchParams, { skip: '0', limit: '1' });
    assert.equal(requests[0].headers.authorization, expectedBase64);
    assert.equal(requests[0].redirect, 'manual');

    const alreadyBase64Result = await method.authorize({ apiKey: expectedBase64 }, {});
    assert.equal(alreadyBase64Result.type, 'success');
    assert.equal(alreadyBase64Result.key, expectedBase64);
    assert.equal(alreadyBase64Result.accountId, 'alice@example.com');

    const nonUuidEmailKey = 'not-a-uuid$bob@example.com';
    const nonUuidResult = await method.authorize({ apiKey: nonUuidEmailKey }, {});
    assert.equal(nonUuidResult.type, 'success');
    assert.equal(nonUuidResult.accountId, undefined);

    for (const malformed of ['YQ=', 'dGVzdA=', 'YQ', 'abc']) {
      const encodedExpected = Buffer.from(malformed, 'utf8').toString('base64');
      const result = await method.authorize({ apiKey: malformed }, {});
      assert.equal(result.type, 'success');
      assert.equal(result.key, encodedExpected, `expected plaintext base64 encoding for ${malformed}`);
    }
  });
});

test('auth authorize rejects invalid key, non-200 HTTP, redirects, network errors, and short/long secrets without leaking key', async () => {
  let responseMode = 'business401';
  await withFakeNoizFetch(() => {
    if (responseMode === 'redirect') {
      return { status: 302, headers: { location: 'https://evil.example/steal' } };
    }
    if (responseMode === 'http201') {
      return { status: 201, json: { code: 0, message: 'created', data: {} } };
    }
    if (responseMode === 'network') {
      throw new Error('connect ECONNREFUSED using secret-raw-token-987654321 and xy');
    }
    return {
      status: 200,
      json: { code: 401, message: 'unauthorized key xy' },
    };
  }, async ({ baseUrl, requests }) => {
    const hooks = await pluginModule.NoizProvider({}, { baseUrl });
    const method = hooks.auth.methods[0];

    const emptyResult = await method.authorize({ apiKey: '   ' }, {});
    assert.equal(emptyResult.type, 'failed');
    assert.equal(requests.length, 0);

    const shortKey = 'xy';
    const shortRejected = await method.authorize({ apiKey: shortKey }, {});
    assert.equal(shortRejected.type, 'failed');
    assert.equal(shortRejected.error.includes(shortKey), false);

    const secretPlaintext = 'secret-raw-token-987654321';
    const secretBase64 = Buffer.from(secretPlaintext, 'utf8').toString('base64');

    responseMode = 'http201';
    const non200 = await method.authorize({ apiKey: secretPlaintext }, {});
    assert.equal(non200.type, 'failed');

    responseMode = 'redirect';
    const redirected = await method.authorize({ apiKey: secretPlaintext }, {});
    assert.equal(redirected.type, 'failed');
    assert.equal(redirected.error.includes(secretPlaintext), false);
    assert.equal(redirected.error.includes(secretBase64), false);

    responseMode = 'network';
    const networkFailed = await method.authorize({ apiKey: secretPlaintext }, {});
    assert.equal(networkFailed.type, 'failed');
    assert.equal(networkFailed.error.includes(secretPlaintext), false);
    assert.equal(networkFailed.error.includes(secretBase64), false);
  });
});

test('auth.loader normalizes stored key, returns baseURL + custom fetch, and returns OpenAI 404/400 for unsupported path or unknown model', async () => {
  await withFakeNoizFetch(() => ({
    status: 200,
    json: { code: 0, message: 'success', data: {} },
  }), async ({ baseUrl, requests }) => {
    const plaintextKey = 'raw-user-key-12345';
    const expectedBase64 = Buffer.from(plaintextKey, 'utf8').toString('base64');

    const hooks = await pluginModule.NoizProvider({}, { baseUrl });
    const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: plaintextKey }));

    assert.equal(loaded.baseURL, baseUrl);
    assert.equal(loaded.apiKey, expectedBase64);
    assert.equal(typeof loaded.fetch, 'function');

    const unknownPathResponse = await loaded.fetch(`${baseUrl}/embeddings`, {
      method: 'POST',
      headers: new Headers({
        'content-type': 'application/json',
        authorization: `Bearer ${expectedBase64}`,
      }),
      body: JSON.stringify({ model: 'noiz-tts', input: 'hi' }),
    });
    assert.equal(unknownPathResponse.status, 404);
    const unknownPathJson = await unknownPathResponse.json();
    assert.equal(unknownPathJson.error.type, 'invalid_request_error');

    const unknownSpeechModelResponse = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'noiz-unknown', input: 'hello', voice: 'nova' }),
    });
    assert.equal(unknownSpeechModelResponse.status, 400);
    assert.equal((await unknownSpeechModelResponse.json()).error.code, 'unknown_model');

    const badMultipartResponse = await loaded.fetch(`${baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'noiz-transcribe' }),
    });
    assert.equal(badMultipartResponse.status, 400);
    assert.equal((await badMultipartResponse.json()).error.code, 'invalid_multipart');

    const form = new FormData();
    form.append('model', 'noiz-wrong-asr');
    const unknownTranscribeReq = new Request(`${baseUrl}/audio/transcriptions`, { method: 'POST', body: form });
    const unknownTranscribeResponse = await loaded.fetch(unknownTranscribeReq);
    assert.equal(unknownTranscribeResponse.status, 400);
    assert.equal((await unknownTranscribeResponse.json()).error.code, 'unknown_model');

    const unknownChatModelResponse = await loaded.fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        model: 'noiz-unknown-chat',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(unknownChatModelResponse.status, 400);
    assert.equal((await unknownChatModelResponse.json()).error.code, 'unknown_model');

    const badMethodResponse = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'GET',
    });
    assert.equal(badMethodResponse.status, 405);
    assert.equal(requests.length, 0);
  });
});

test('upstream HTTP 200 business error codes 400/401/402/404/429/500 map to real HTTP statuses without leaking key', async () => {
  const cases = [
    [400, 400],
    [401, 401],
    [402, 402],
    [403, 502],
    [404, 404],
    [429, 429],
    [500, 502],
  ];
  const secretKey = 'super-secret-key-value';
  const normalized = Buffer.from(secretKey, 'utf8').toString('base64');

  for (const [businessCode, expectedStatus] of cases) {
    await withFakeNoizFetch(() => ({
      status: 200,
      json: { code: businessCode, message: `upstream failure with ${normalized}` },
    }), async ({ baseUrl, requests }) => {
      let caught;
      try {
        await pluginModule._internal.noizFetchJson({
          baseUrl,
          path: '/voices',
          method: 'GET',
          apiKey: secretKey,
          secrets: [secretKey, normalized],
        });
      } catch (error) {
        caught = error;
      }
      assert.ok(caught, `expected error for business code ${businessCode}`);
      assert.equal(caught.status, expectedStatus);
      assert.equal(caught.message.includes(normalized), false);
      assert.equal(requests[0].headers.authorization, normalized);
    });
  }
});
