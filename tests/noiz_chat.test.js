import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pluginModule from '../index.mjs';
import { withFakeNoizFetch } from './helpers/fake_noiz_server.js';

function noizSuccess(data) {
  return { status: 200, json: { code: 0, message: 'success', data } };
}

async function createNoizChatClient(baseUrl, storedKey = 'chat-secret-key') {
  const providerHooks = await pluginModule.NoizProvider({}, { baseUrl });
  return providerHooks.auth.loader(async () => ({ type: 'api', key: storedKey }));
}

async function postChat(loaded, baseUrl, body) {
  return loaded.fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: new Headers({ 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
}

function parseSseContent(sseText) {
  const lines = sseText.split('\n').filter((line) => line.startsWith('data: '));
  assert.equal(lines[lines.length - 1], 'data: [DONE]');
  const chunks = lines.slice(0, -1).map((line) => JSON.parse(line.slice(6)));
  let combined = '';
  for (const chunk of chunks) {
    assert.equal(chunk.object, 'chat.completion.chunk');
    const deltaContent = chunk.choices?.[0]?.delta?.content;
    if (typeof deltaContent === 'string') {
      combined += deltaContent;
    }
  }
  return { chunks, content: combined };
}

test('noiz-emotion-enhance supports plaintext, JSON, and top-level passthrough in both JSON and SSE modes', async () => {
  await withFakeNoizFetch((record) => {
    assert.equal(record.method, 'POST');
    assert.equal(record.pathname, '/v1/emotion-enhance');
    const parsed = JSON.parse(record.textBody);
    return noizSuccess({ emotion_enhance: `[Happy:7]:${parsed.text}` });
  }, async ({ baseUrl, requests }) => {
    const noizClient = await createNoizChatClient(baseUrl);

    const jsonResp = await postChat(noizClient, baseUrl, {
      model: 'noiz-emotion-enhance',
      stream: false,
      messages: [{ role: 'user', content: '你好呀' }],
    });
    assert.equal(jsonResp.status, 200);
    const completion = await jsonResp.json();
    assert.equal(completion.object, 'chat.completion');
    assert.equal(completion.model, 'noiz-emotion-enhance');
    assert.equal(completion.choices[0].message.role, 'assistant');
    assert.equal(completion.choices[0].message.content, '[Happy:7]:你好呀');
    assert.equal(completion.choices[0].finish_reason, 'stop');

    const sseResp = await postChat(noizClient, baseUrl, {
      model: 'noiz-emotion-enhance',
      stream: true,
      messages: [{ role: 'user', content: JSON.stringify({ text: '太棒了' }) }],
    });
    assert.equal(sseResp.status, 200);
    assert.match(sseResp.headers.get('content-type'), /^text\/event-stream/);
    const sseParsed = parseSseContent(await sseResp.text());
    assert.equal(sseParsed.content, '[Happy:7]:太棒了');

    const topLevelResp = await postChat(noizClient, baseUrl, {
      model: 'noiz-emotion-enhance',
      text: '顶层透传文本',
      messages: [{ role: 'user', content: '' }],
    });
    assert.equal(topLevelResp.status, 200);
    assert.equal((await topLevelResp.json()).choices[0].message.content, '[Happy:7]:顶层透传文本');

    const emptyErr = await postChat(noizClient, baseUrl, {
      model: 'noiz-emotion-enhance',
      messages: [{ role: 'user', content: '   ' }],
    });
    assert.equal(emptyErr.status, 400);
    assert.equal(requests.length, 3);
  });
});

test('noiz-voices supports JSON, top-level passthrough, plaintext keyword, default pagination, SSE, and validation', async () => {
  await withFakeNoizFetch((record) => {
    assert.equal(record.method, 'GET');
    assert.equal(record.pathname, '/v1/voices');
    return noizSuccess({
      total_count: 1,
      voices: [{ voice_id: '77e15f2c', display_name: '婉青' }],
    });
  }, async ({ baseUrl, requests }) => {
    const noizClient = await createNoizChatClient(baseUrl);

    const badSkip = await postChat(noizClient, baseUrl, {
      model: 'noiz-voices',
      messages: [{ role: 'user', content: JSON.stringify({ skip: -1 }) }],
    });
    assert.equal(badSkip.status, 400);

    const badLimit = await postChat(noizClient, baseUrl, {
      model: 'noiz-voices',
      messages: [{ role: 'user', content: JSON.stringify({ limit: 0 }) }],
    });
    assert.equal(badLimit.status, 400);
    assert.equal(requests.length, 0);

    const voicesResp = await postChat(noizClient, baseUrl, {
      model: 'noiz-voices',
      messages: [{ role: 'user', content: JSON.stringify({ keyword: 'narrator', voice_type: 'built-in', skip: 5, limit: 10 }) }],
    });
    assert.equal(voicesResp.status, 200);
    assert.deepEqual(JSON.parse((await voicesResp.json()).choices[0].message.content), {
      total_count: 1,
      voices: [{ voice_id: '77e15f2c', display_name: '婉青' }],
    });
    assert.deepEqual(requests[0].searchParams, {
      keyword: 'narrator',
      voice_type: 'built-in',
      skip: '5',
      limit: '10',
    });

    const defaultVoicesResp = await postChat(noizClient, baseUrl, {
      model: 'noiz-voices',
      stream: true,
      messages: [{ role: 'user', content: '' }],
    });
    assert.equal(defaultVoicesResp.status, 200);
    assert.equal(JSON.parse(parseSseContent(await defaultVoicesResp.text()).content).total_count, 1);
    assert.deepEqual(requests[1].searchParams, { skip: '0', limit: '20' });

    const topLevelVoiceType = await postChat(noizClient, baseUrl, {
      model: 'noiz-voices',
      voice_type: 'built-in',
      messages: [{ role: 'user', content: 'whisper' }],
    });
    assert.equal(topLevelVoiceType.status, 200);
    assert.deepEqual(requests[2].searchParams, {
      keyword: 'whisper',
      voice_type: 'built-in',
      skip: '0',
      limit: '20',
    });
  });
});
