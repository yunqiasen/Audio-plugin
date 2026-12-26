import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pluginModule from '../index.mjs';
import { withFakeNoizFetch } from './helpers/fake_noiz_server.js';

async function createLoadedNoizFetch(options = {}, storedKey = 'raw-speech-key-123') {
  const hooks = await pluginModule.NoizProvider({}, options);
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: storedKey }));
  return loaded;
}

async function postSpeech(loaded, baseUrl, body, extraHeaders = {}) {
  return loaded.fetch(`${baseUrl}/audio/speech`, {
    method: 'POST',
    headers: new Headers({ 'content-type': 'application/json', ...extraHeaders }),
    body: JSON.stringify(body),
  });
}

test('noiz-tts maps standard fields, default/custom voiceMap, verbatim voice_id, strips Bearer, and passes mp3/wav + X-Audio-Duration directly', async () => {
  const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const storedKey = 'speech-secret-key';
  const expectedAuth = Buffer.from(storedKey, 'utf8').toString('base64');

  await withFakeNoizFetch((record) => {
    assert.equal(record.method, 'POST');
    assert.equal(record.pathname, '/v1/text-to-speech');
    assert.equal(record.headers.authorization, expectedAuth);
    assert.equal(record.redirect, 'manual');
    return {
      status: 200,
      headers: {
        'content-type': 'audio/mpeg',
        'x-audio-duration': '2.45',
      },
      body: fakeMp3,
    };
  }, async ({ baseUrl, requests }) => {
    const loaded = await createLoadedNoizFetch({
      baseUrl,
      voiceMap: { mynarrator: 'custom_voice_88' },
      ffmpegPath: '/nonexistent/ffmpeg-should-not-run',
    }, storedKey);

    const response = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({
        'content-type': 'application/json',
        authorization: `Bearer ${expectedAuth}`,
      }),
      body: JSON.stringify({
        model: 'noiz-tts',
        input: '你好，欢迎使用 Noiz',
        voice: 'nova',
        response_format: 'mp3',
        speed: 1.2,
      }),
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'audio/mpeg');
    assert.equal(response.headers.get('x-audio-duration'), '2.45');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fakeMp3);

    const formFields = new URLSearchParams(requests[0].textBody);
    assert.equal(formFields.get('text'), '你好，欢迎使用 Noiz');
    assert.equal(formFields.get('voice_id'), '77e15f2c');
    assert.equal(formFields.get('output_format'), 'mp3');
    assert.equal(formFields.get('speed'), '1.2');

    const customAliasResponse = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'noiz-tts', input: 'hi', voice: 'MyNarrator' }),
    });
    assert.equal(customAliasResponse.status, 200);
    assert.equal(new URLSearchParams(requests[1].textBody).get('voice_id'), 'custom_voice_88');

    const rawVoiceResponse = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'noiz-tts', input: 'hi', voice: 'deadbeef' }),
    });
    assert.equal(rawVoiceResponse.status, 200);
    assert.equal(new URLSearchParams(requests[2].textBody).get('voice_id'), 'deadbeef');
  });
});

test('noiz-tts rejects missing voice without reference audio (never downloads public reference audio) and validates speed/duration', async () => {
  await withFakeNoizFetch(() => {
    throw new Error('upstream should not be called');
  }, async ({ baseUrl, requests }) => {
    const loaded = await createLoadedNoizFetch({ baseUrl });

    const missingVoice = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'noiz-tts', input: 'hello' }),
    });
    assert.equal(missingVoice.status, 400);
    assert.equal((await missingVoice.json()).error.code, 'missing_voice');

    const badSpeed = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'noiz-tts', input: 'hello', voice: 'alloy', speed: 5 }),
    });
    assert.equal(badSpeed.status, 400);

    const badDuration = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'noiz-tts', input: 'hello', voice: 'alloy', duration: 40 }),
    });
    assert.equal(badDuration.status, 400);

    assert.equal(requests.length, 0);
  });
});

test('noiz-tts forwards extended fields, preset with explicit override, auto_emotion, and reference_audio cloning (base64 + URL)', async () => {
  const wavBytes = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1');
  const refBytes = Buffer.from('FAKE_REF_AUDIO_BYTES');

  await withFakeNoizFetch(async (record) => {
    if (record.url === 'https://media.example.test/ref.wav') {
      return { status: 200, headers: { 'content-type': 'audio/wav' }, body: refBytes };
    }
    if (record.pathname === '/v1/emotion-enhance') {
      const body = JSON.parse(record.textBody);
      return {
        status: 200,
        json: { code: 0, message: 'success', data: { emotion_enhance: `[Happy]:${body.text}` } },
      };
    }
    if (record.pathname === '/v1/text-to-speech') {
      return { status: 200, headers: { 'content-type': 'audio/wav' }, body: wavBytes };
    }
    return { status: 404, json: { code: 404, message: 'not found' } };
  }, async ({ baseUrl, requests }) => {
    const loaded = await createLoadedNoizFetch({ baseUrl });

    const extendedResponse = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        model: 'noiz-tts',
        input: '今天真开心',
        voice: 'shimmer',
        response_format: 'wav',
        preset: 'goodnight',
        speed: 1.05,
        auto_emotion: true,
        target_lang: 'zh',
        similarity_enh: true,
        save_voice: true,
        duration: 5.5,
        quality_preset: 'high',
      }),
    });
    assert.equal(extendedResponse.status, 200);
    assert.equal(requests[0].pathname, '/v1/emotion-enhance');
    assert.equal(requests[1].pathname, '/v1/text-to-speech');
    const params = new URLSearchParams(requests[1].textBody);
    assert.equal(params.get('text'), '[Happy]:今天真开心');
    assert.equal(params.get('speed'), '1.05');
    assert.deepEqual(JSON.parse(params.get('emo')), { Joy: 0.2, Tenderness: 0.7 });
    assert.equal(params.get('target_lang'), 'zh');
    assert.equal(params.get('similarity_enh'), 'true');
    assert.equal(params.get('save_voice'), 'true');
    assert.equal(params.get('duration'), '5.5');
    assert.equal(params.get('quality_preset'), 'high');

    const cloneBase64Response = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        model: 'noiz-tts',
        input: '克隆声音测试',
        response_format: 'wav',
        reference_audio_base64: `data:audio/wav;base64,${refBytes.toString('base64')}`,
      }),
    });
    assert.equal(cloneBase64Response.status, 200);
    const cloneForm = await requests[2].request.formData();
    assert.equal(cloneForm.get('voice_id'), null);
    const uploadedFile = cloneForm.get('file');
    assert.ok(uploadedFile instanceof Blob);
    assert.deepEqual(Buffer.from(await uploadedFile.arrayBuffer()), refBytes);

    const cloneUrlResponse = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        model: 'noiz-tts',
        input: 'URL 克隆测试',
        response_format: 'wav',
        reference_audio_url: 'https://media.example.test/ref.wav',
      }),
    });
    assert.equal(cloneUrlResponse.status, 200);
    assert.equal(requests[3].url, 'https://media.example.test/ref.wav');
    assert.equal(requests[3].headers.authorization, undefined);
    const urlCloneForm = await requests[4].request.formData();
    assert.deepEqual(Buffer.from(await urlCloneForm.get('file').arrayBuffer()), refBytes);

    const bothRefsResponse = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        model: 'noiz-tts',
        input: '冲突',
        reference_audio_url: 'https://media.example.test/ref.wav',
        reference_audio_base64: refBytes.toString('base64'),
      }),
    });
    assert.equal(bothRefsResponse.status, 400);
  });
});

test('noiz-tts translates HTTP 200 business error envelope and marks upstream timeout/5xx as submission_unknown without retrying', async () => {
  let mode = 'quota402';
  await withFakeNoizFetch(() => {
    if (mode === 'quota402') {
      return { status: 200, json: { code: 402, message: 'credits exhausted' } };
    }
    if (mode === 'timeout') {
      const timeoutError = new Error('The operation timed out');
      timeoutError.name = 'TimeoutError';
      throw timeoutError;
    }
    return { status: 503, body: 'service unavailable' };
  }, async ({ baseUrl, requests }) => {
    const loaded = await createLoadedNoizFetch({ baseUrl });

    const quotaResponse = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'noiz-tts', input: 'hi', voice: 'nova' }),
    });
    assert.equal(quotaResponse.status, 402);
    assert.equal((await quotaResponse.json()).error.code, 'noiz_402');

    mode = 'timeout';
    const timeoutResponse = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'noiz-tts', input: 'hi', voice: 'nova' }),
    });
    assert.equal(timeoutResponse.status, 504);
    assert.equal((await timeoutResponse.json()).error.code, 'submission_unknown');

    mode = 'server503';
    const serverErrorResponse = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'noiz-tts', input: 'hi', voice: 'nova' }),
    });
    assert.equal(serverErrorResponse.status, 502);
    assert.equal((await serverErrorResponse.json()).error.code, 'submission_unknown');
    assert.equal(requests.length, 3);
  });
});

function buildSilentWavBuffer(durationSec = 0.1, sampleRate = 48000, channels = 2) {
  const sampleCount = Math.round(durationSec * sampleRate);
  const bytesPerFrame = channels * 2;
  const dataBytes = sampleCount * bytesPerFrame;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * bytesPerFrame, 28);
  buffer.writeUInt16LE(bytesPerFrame, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);
  return buffer;
}

test('noiz-tts transcodes pcm, opus/ogg, flac, and aac on demand via ffmpeg and reports clear 501 when ffmpeg is missing', async () => {
  const silentWav = buildSilentWavBuffer(0.1, 48000, 2);
  await withFakeNoizFetch(() => ({
    status: 200,
    headers: { 'content-type': 'audio/wav' },
    body: silentWav,
  }), async ({ baseUrl, requests }) => {
    const loaded = await createLoadedNoizFetch({ baseUrl });

    const pcmResponse = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'noiz-tts', input: 'pcm test', voice: 'nova', response_format: 'pcm' }),
    });
    assert.equal(pcmResponse.status, 200);
    assert.equal(pcmResponse.headers.get('content-type'), 'audio/pcm');
    assert.equal(new URLSearchParams(requests[0].textBody).get('output_format'), 'wav');
    assert.equal((await pcmResponse.arrayBuffer()).byteLength, 4800);

    const oggResponse = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'noiz-tts', input: 'ogg test', voice: 'nova', response_format: 'ogg' }),
    });
    assert.equal(oggResponse.status, 200);
    assert.equal(oggResponse.headers.get('content-type'), 'audio/opus');
    assert.equal(Buffer.from(await oggResponse.arrayBuffer()).subarray(0, 4).toString('ascii'), 'OggS');

    const flacResponse = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'noiz-tts', input: 'flac test', voice: 'nova', response_format: 'flac' }),
    });
    assert.equal(flacResponse.status, 200);
    assert.equal(flacResponse.headers.get('content-type'), 'audio/flac');
    assert.equal(Buffer.from(await flacResponse.arrayBuffer()).subarray(0, 4).toString('ascii'), 'fLaC');

    const aacResponse = await loaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'noiz-tts', input: 'aac test', voice: 'nova', response_format: 'aac' }),
    });
    assert.equal(aacResponse.status, 200);
    assert.equal(aacResponse.headers.get('content-type'), 'audio/aac');
    const aacBytes = Buffer.from(await aacResponse.arrayBuffer());
    assert.equal(aacBytes[0], 0xff);
    assert.equal(aacBytes[1] & 0xf0, 0xf0);

    const missingFfmpegLoaded = await createLoadedNoizFetch({
      baseUrl,
      ffmpegPath: '/nonexistent/path/to/ffmpeg',
    });
    const missingFfmpegResponse = await missingFfmpegLoaded.fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ model: 'noiz-tts', input: 'fail', voice: 'nova', response_format: 'pcm' }),
    });
    assert.equal(missingFfmpegResponse.status, 501);
    assert.equal((await missingFfmpegResponse.json()).error.code, 'ffmpeg_not_found');
  });
});

test('speech routes defend against prototype keys, non-number speed/duration, non-audio MIME, and auto_emotion validation order', async () => {
  let upstreamMode = 'html';
  await withFakeNoizFetch((record) => {
    if (record.pathname === '/v1/emotion-enhance') {
      return { status: 503, body: 'down' };
    }
    if (upstreamMode === 'xwav') {
      return { status: 200, headers: { 'content-type': 'audio/x-wav' }, body: buildSilentWavBuffer(0.05) };
    }
    return { status: 200, headers: { 'content-type': 'text/html' }, body: '<html>error</html>' };
  }, async ({ baseUrl, requests }) => {
    const loaded = await createLoadedNoizFetch({ baseUrl });

    assert.equal((await postSpeech(loaded, baseUrl, { model: 'noiz-tts', input: 'hi', voice: 'nova', preset: 'constructor' })).status, 400);
    assert.equal((await postSpeech(loaded, baseUrl, { model: 'noiz-tts', input: 'hi', voice: 'nova', speed: true })).status, 400);
    assert.equal((await postSpeech(loaded, baseUrl, { model: 'noiz-tts', input: 'hi', voice: 'nova', duration: true })).status, 400);
    assert.equal((await postSpeech(loaded, baseUrl, { model: 'noiz-tts', input: 'hi', voice: 'nova', auto_emotion: true, reference_audio_base64: 'data:text/plain;base64,aGVsbG8=' })).status, 400);
    assert.equal(requests.length, 0);

    const enhance503 = await postSpeech(loaded, baseUrl, { model: 'noiz-tts', input: 'hi', voice: 'nova', auto_emotion: true });
    assert.equal(enhance503.status, 502);
    assert.equal((await enhance503.json()).error.code, 'submission_unknown');

    const htmlInsteadOfAudio = await postSpeech(loaded, baseUrl, { model: 'noiz-tts', input: 'hi', voice: 'nova', response_format: 'wav' });
    assert.equal(htmlInsteadOfAudio.status, 502);
    assert.equal((await htmlInsteadOfAudio.json()).error.code, 'submission_unknown');

    upstreamMode = 'xwav';
    const protoVoiceResp = await postSpeech(loaded, baseUrl, { model: 'noiz-tts', input: 'hi', voice: 'toString', response_format: 'wav' });
    assert.equal(protoVoiceResp.status, 200);
    assert.equal(protoVoiceResp.headers.get('content-type'), 'audio/x-wav');
    assert.equal(new URLSearchParams(requests[requests.length - 1].textBody).get('voice_id'), 'toString');
  });
});
