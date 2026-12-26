import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pluginModule from '../index.mjs';
import { withFakeNoizFetch } from './helpers/fake_noiz_server.js';

const FAKE_MP3 = Buffer.from([
  0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x64, 0x00,
]);
const FAKE_PCM = Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]);

function buildSilentWavBuffer(durationSec = 0.05, sampleRate = 48000, channels = 2) {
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

function xiaomiAudioResponse(bytes) {
  return {
    status: 200,
    json: {
      id: 'chatcmpl-test',
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: '',
            audio: {
              id: 'audio-test',
              data: bytes.toString('base64'),
            },
          },
        },
      ],
    },
  };
}

async function createLoadedXiaomiFetch(options = {}, storedKey = 'sk-speech-secret') {
  const hooks = await pluginModule.XiaomiProvider({}, options);
  return hooks.auth.loader(async () => ({ type: 'api', key: storedKey }));
}

async function postSpeech(loaded, baseUrl, body) {
  return loaded.fetch(`${baseUrl}/audio/speech`, {
    method: 'POST',
    headers: new Headers({ 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
}

test('xiaomi-tts maps standard speech fields to Xiaomi chat completions and decodes audio data', async () => {
  const storedKey = 'sk-speech-secret';
  await withFakeNoizFetch((record) => {
    assert.equal(record.method, 'POST');
    assert.equal(record.pathname, '/v1/chat/completions');
    assert.equal(record.headers.authorization, `Bearer ${storedKey}`);
    assert.equal(record.redirect, 'manual');
    const body = JSON.parse(record.textBody);
    if (body.audio.format === 'wav') {
      return xiaomiAudioResponse(buildSilentWavBuffer());
    }
    return xiaomiAudioResponse(FAKE_MP3);
  }, async ({ baseUrl, requests }) => {
    const loaded = await createLoadedXiaomiFetch({ baseUrl }, storedKey);

    const response = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi-plugin/xiaomi-tts',
      input: ' 你好，欢迎使用小米语音  ',
      voice: '冰糖',
      instructions: '温柔一点',
      response_format: 'mp3',
      speed: 1,
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'audio/mpeg');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), FAKE_MP3);

    let body = JSON.parse(requests[0].textBody);
    assert.equal(body.model, 'mimo-v2.5-tts');
    assert.deepEqual(body.messages, [
      { role: 'user', content: '温柔一点' },
      { role: 'assistant', content: '你好，欢迎使用小米语音' },
    ]);
    assert.deepEqual(body.audio, { format: 'mp3', voice: '冰糖' });

    const defaultVoiceResponse = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi-tts',
      input: '默认音色',
      response_format: 'wav',
    });
    assert.equal(defaultVoiceResponse.status, 200);
    assert.equal(defaultVoiceResponse.headers.get('content-type'), 'audio/wav');
    body = JSON.parse(requests[1].textBody);
    assert.deepEqual(body.messages, [{ role: 'assistant', content: '默认音色' }]);
    assert.deepEqual(body.audio, { format: 'wav', voice: 'mimo_default' });

    const aliasResponse = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi/mimo-v2.5-tts',
      input: '别名模型和音色',
      voice: 'mia',
    });
    assert.equal(aliasResponse.status, 200);
    body = JSON.parse(requests[2].textBody);
    assert.equal(body.model, 'mimo-v2.5-tts');
    assert.equal(body.audio.voice, 'Mia');
    assert.equal(body.audio.format, 'mp3');
  });
});

test('xiaomi-tts validates input, preset voice, speed, and optimize_text_preview before upstream calls', async () => {
  await withFakeNoizFetch(() => {
    throw new Error('upstream should not be called');
  }, async ({ baseUrl, requests }) => {
    const loaded = await createLoadedXiaomiFetch({ baseUrl });

    const invalidCases = [
      { model: 'xiaomi-tts' },
      { model: 'xiaomi-tts', input: '   ' },
      { model: 'xiaomi-tts', input: 123 },
      { model: 'xiaomi-tts', input: 'hi', voice: 'alloy' },
      { model: 'xiaomi-tts', input: 'hi', voice: 123 },
      { model: 'xiaomi-tts', input: 'hi', speed: true },
      { model: 'xiaomi-tts', input: 'hi', speed: 1.2 },
      { model: 'xiaomi-tts', input: 'hi', optimize_text_preview: 'yes' },
      { model: 'xiaomi-tts', input: 'hi', optimize_text_preview: true },
      { model: 'xiaomi-tts', input: 'hi', response_format: 'wma' },
    ];

    for (const body of invalidCases) {
      const response = await postSpeech(loaded, baseUrl, body);
      assert.equal(response.status, 400, JSON.stringify(body));
    }
    assert.equal(requests.length, 0);
  });
});

test('xiaomi-tts returns native mp3/wav/pcm and transcodes opus/ogg/flac/aac from wav', async () => {
  const silentWav = buildSilentWavBuffer();
  await withFakeNoizFetch((record) => {
    const body = JSON.parse(record.textBody);
    if (body.audio.format === 'mp3') return xiaomiAudioResponse(FAKE_MP3);
    if (body.audio.format === 'pcm16') return xiaomiAudioResponse(FAKE_PCM);
    return xiaomiAudioResponse(silentWav);
  }, async ({ baseUrl, requests }) => {
    const loaded = await createLoadedXiaomiFetch({ baseUrl });

    const mp3 = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi-tts',
      input: 'mp3',
      voice: '冰糖',
      response_format: 'mp3',
    });
    assert.equal(mp3.status, 200);
    assert.equal(mp3.headers.get('content-type'), 'audio/mpeg');
    assert.deepEqual(Buffer.from(await mp3.arrayBuffer()), FAKE_MP3);

    const wav = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi-tts',
      input: 'wav',
      voice: '冰糖',
      response_format: 'wav',
    });
    assert.equal(wav.status, 200);
    assert.equal(wav.headers.get('content-type'), 'audio/wav');
    assert.deepEqual(Buffer.from(await wav.arrayBuffer()), silentWav);

    const pcm = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi-tts',
      input: 'pcm',
      voice: '冰糖',
      response_format: 'pcm',
    });
    assert.equal(pcm.status, 200);
    assert.equal(pcm.headers.get('content-type'), 'audio/pcm');
    assert.deepEqual(Buffer.from(await pcm.arrayBuffer()), FAKE_PCM);

    const pcm16 = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi-tts',
      input: 'pcm16',
      voice: '冰糖',
      response_format: 'pcm16',
    });
    assert.equal(pcm16.status, 200);
    assert.equal(pcm16.headers.get('content-type'), 'audio/pcm');
    assert.deepEqual(Buffer.from(await pcm16.arrayBuffer()), FAKE_PCM);

    const ogg = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi-tts',
      input: 'ogg',
      voice: '冰糖',
      response_format: 'ogg',
    });
    assert.equal(ogg.status, 200);
    assert.equal(ogg.headers.get('content-type'), 'audio/opus');
    assert.equal(Buffer.from(await ogg.arrayBuffer()).subarray(0, 4).toString('ascii'), 'OggS');

    const flac = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi-tts',
      input: 'flac',
      voice: '冰糖',
      response_format: 'flac',
    });
    assert.equal(flac.status, 200);
    assert.equal(flac.headers.get('content-type'), 'audio/flac');
    assert.equal(Buffer.from(await flac.arrayBuffer()).subarray(0, 4).toString('ascii'), 'fLaC');

    const aac = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi-tts',
      input: 'aac',
      voice: '冰糖',
      response_format: 'aac',
    });
    assert.equal(aac.status, 200);
    assert.equal(aac.headers.get('content-type'), 'audio/aac');
    const aacBytes = Buffer.from(await aac.arrayBuffer());
    assert.equal(aacBytes[0], 0xff);
    assert.equal(aacBytes[1] & 0xf0, 0xf0);

    const upstreamFormats = requests.map((request) => JSON.parse(request.textBody).audio.format);
    assert.deepEqual(upstreamFormats, ['mp3', 'wav', 'pcm16', 'pcm16', 'wav', 'wav', 'wav']);

    const missingFfmpegLoaded = await createLoadedXiaomiFetch({
      baseUrl,
      ffmpegPath: '/nonexistent/path/to/ffmpeg',
    });
    const missingFfmpeg = await postSpeech(missingFfmpegLoaded, baseUrl, {
      model: 'xiaomi-tts',
      input: 'opus without ffmpeg',
      voice: '冰糖',
      response_format: 'opus',
    });
    assert.equal(missingFfmpeg.status, 501);
    assert.equal((await missingFfmpeg.json()).error.code, 'ffmpeg_not_found');
  });
});

test('xiaomi-tts-voicedesign maps a description to user content and supports optimize_text_preview', async () => {
  const silentWav = buildSilentWavBuffer();
  await withFakeNoizFetch((record) => {
    const body = JSON.parse(record.textBody);
    return body.audio.format === 'wav'
      ? xiaomiAudioResponse(silentWav)
      : xiaomiAudioResponse(FAKE_MP3);
  }, async ({ baseUrl, requests }) => {
    const loaded = await createLoadedXiaomiFetch({ baseUrl });

    const response = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi-tts-voicedesign',
      input: '大家好',
      voice_description: '温暖自然的成年男性旁白',
      instructions: '语速稍慢',
      response_format: 'mp3',
    });
    assert.equal(response.status, 200);
    let body = JSON.parse(requests[0].textBody);
    assert.equal(body.model, 'mimo-v2.5-tts-voicedesign');
    assert.deepEqual(body.messages, [
      { role: 'user', content: '温暖自然的成年男性旁白\n语速稍慢' },
      { role: 'assistant', content: '大家好' },
    ]);
    assert.deepEqual(body.audio, { format: 'mp3' });

    const voiceFallback = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi-tts-voicedesign',
      input: '测试',
      voice: '元气少女',
    });
    assert.equal(voiceFallback.status, 200);
    body = JSON.parse(requests[1].textBody);
    assert.deepEqual(body.messages, [
      { role: 'user', content: '元气少女' },
      { role: 'assistant', content: '测试' },
    ]);
    assert.equal(body.audio.voice, undefined);

    const optimizeOnly = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi-tts-voicedesign',
      voice_description: '纪录片旁白',
      optimize_text_preview: true,
      response_format: 'wav',
    });
    assert.equal(optimizeOnly.status, 200);
    body = JSON.parse(requests[2].textBody);
    assert.deepEqual(body.messages, [{ role: 'user', content: '纪录片旁白' }]);
    assert.deepEqual(body.audio, { format: 'wav', optimize_text_preview: true });

    const missingDescription = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi-tts-voicedesign',
      input: '没有描述',
    });
    assert.equal(missingDescription.status, 400);
    assert.equal((await missingDescription.json()).error.code, 'missing_voice_description');

    const missingInput = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi-tts-voicedesign',
      voice_description: '没有文本',
    });
    assert.equal(missingInput.status, 400);
    assert.equal((await missingInput.json()).error.code, 'invalid_input');
  });
});

test('xiaomi-tts-voiceclone accepts data URL, raw base64, and URL references and sends a canonical data URL', async () => {
  const silentWav = buildSilentWavBuffer();
  await withFakeNoizFetch((record) => {
    if (record.method === 'GET' && record.pathname === '/ref.mp3') {
      assert.equal(record.headers.authorization, undefined);
      return { status: 200, headers: { 'content-type': 'audio/mpeg' }, body: FAKE_MP3 };
    }
    return xiaomiAudioResponse(FAKE_MP3);
  }, async ({ baseUrl, requests }) => {
    const loaded = await createLoadedXiaomiFetch({ baseUrl });

    const fromVoice = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi-tts-voiceclone',
      input: '克隆声音测试',
      voice: `data:audio/mp3;base64,${FAKE_MP3.toString('base64')}`,
      instructions: '用温柔的语气',
    });
    assert.equal(fromVoice.status, 200);
    let body = JSON.parse(requests[0].textBody);
    assert.equal(body.model, 'mimo-v2.5-tts-voiceclone');
    assert.deepEqual(body.messages, [
      { role: 'user', content: '用温柔的语气' },
      { role: 'assistant', content: '克隆声音测试' },
    ]);
    assert.deepEqual(body.audio, {
      format: 'mp3',
      voice: `data:audio/mpeg;base64,${FAKE_MP3.toString('base64')}`,
    });

    const fromBase64 = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi-tts-voiceclone',
      input: '原始 base64',
      voice: 'alloy',
      reference_audio_base64: silentWav.toString('base64'),
      response_format: 'wav',
    });
    assert.equal(fromBase64.status, 200);
    body = JSON.parse(requests[1].textBody);
    assert.equal(body.audio.voice, `data:audio/wav;base64,${silentWav.toString('base64')}`);
    assert.equal(body.audio.format, 'wav');

    const fromUrl = await postSpeech(loaded, baseUrl, {
      model: 'xiaomi-tts-voiceclone',
      input: 'URL 参考音频',
      reference_audio_url: 'https://media.example.test/ref.mp3',
    });
    assert.equal(fromUrl.status, 200);
    assert.equal(requests[2].method, 'GET');
    assert.equal(requests[2].url, 'https://media.example.test/ref.mp3');
    body = JSON.parse(requests[3].textBody);
    assert.equal(body.audio.voice, `data:audio/mpeg;base64,${FAKE_MP3.toString('base64')}`);
  });
});

test('xiaomi-tts-voiceclone rejects missing, conflicting, invalid, mismatched, and oversized references', async () => {
  await withFakeNoizFetch(() => {
    throw new Error('upstream should not be called');
  }, async ({ baseUrl, requests }) => {
    const loaded = await createLoadedXiaomiFetch({ baseUrl });
    const wav = buildSilentWavBuffer();

    const cases = [
      {
        model: 'xiaomi-tts-voiceclone',
        input: 'missing',
      },
      {
        model: 'xiaomi-tts-voiceclone',
        input: 'conflict',
        reference_audio_url: 'https://media.example.test/ref.mp3',
        reference_audio_base64: wav.toString('base64'),
      },
      {
        model: 'xiaomi-tts-voiceclone',
        input: 'conflict voice',
        voice: `data:audio/wav;base64,${wav.toString('base64')}`,
        reference_audio_base64: wav.toString('base64'),
      },
      {
        model: 'xiaomi-tts-voiceclone',
        input: 'wrong mime',
        reference_audio_base64: 'data:text/plain;base64,aGVsbG8=',
      },
      {
        model: 'xiaomi-tts-voiceclone',
        input: 'not audio',
        reference_audio_base64: Buffer.from('not audio').toString('base64'),
      },
      {
        model: 'xiaomi-tts-voiceclone',
        input: 'mismatch',
        reference_audio_base64: `data:audio/wav;base64,${FAKE_MP3.toString('base64')}`,
      },
      {
        model: 'xiaomi-tts-voiceclone',
        input: 'oversized',
        reference_audio_base64: 'A'.repeat(10 * 1024 * 1024 + 4),
      },
    ];

    for (const body of cases) {
      const response = await postSpeech(loaded, baseUrl, body);
      assert.equal(response.status, 400, JSON.stringify(body).slice(0, 120));
    }
    assert.equal(requests.length, 0);
  });
});

test('xiaomi speech maps upstream 4xx/5xx, timeout, network, and malformed responses without leaking keys', async () => {
  let mode = 'quota402';
  const storedKey = 'sk-error-secret-987654';
  await withFakeNoizFetch(() => {
    if (mode === 'quota402') {
      return {
        status: 402,
        json: { error: { code: '402', message: `Insufficient account balance ${storedKey}` } },
      };
    }
    if (mode === 'unauthorized401') {
      return { status: 401, json: { error: { message: `bad key ${storedKey}` } } };
    }
    if (mode === 'bad400') {
      return { status: 400, json: { error: { message: 'invalid voice' } } };
    }
    if (mode === 'rate429') {
      return { status: 429, json: { error: { message: 'rate limited' } } };
    }
    if (mode === 'server503') {
      return { status: 503, json: { error: { message: 'service unavailable' } } };
    }
    if (mode === 'timeout') {
      const timeoutError = new Error('The operation timed out');
      timeoutError.name = 'TimeoutError';
      throw timeoutError;
    }
    if (mode === 'network') {
      throw new Error(`connect failed for ${storedKey}`);
    }
    if (mode === 'malformed') {
      return { status: 200, body: 'not json' };
    }
    if (mode === 'missingAudio') {
      return { status: 200, json: { choices: [] } };
    }
    return { status: 200, json: { choices: [{ message: { audio: { data: '!!!' } } }] } };
  }, async ({ baseUrl, requests }) => {
    const loaded = await createLoadedXiaomiFetch({ baseUrl }, storedKey);
    const body = { model: 'xiaomi-tts', input: '错误测试', voice: '冰糖' };

    mode = 'quota402';
    let response = await postSpeech(loaded, baseUrl, body);
    assert.equal(response.status, 402);
    let json = await response.json();
    assert.equal(json.error.code, 'xiaomi_402');
    assert.equal(json.error.message.includes(storedKey), false);

    mode = 'unauthorized401';
    response = await postSpeech(loaded, baseUrl, body);
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.type, 'authentication_error');

    mode = 'bad400';
    response = await postSpeech(loaded, baseUrl, body);
    assert.equal(response.status, 400);

    mode = 'rate429';
    response = await postSpeech(loaded, baseUrl, body);
    assert.equal(response.status, 429);
    assert.equal((await response.json()).error.type, 'rate_limit_error');

    mode = 'server503';
    response = await postSpeech(loaded, baseUrl, body);
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, 'submission_unknown');

    mode = 'timeout';
    response = await postSpeech(loaded, baseUrl, body);
    assert.equal(response.status, 504);
    assert.equal((await response.json()).error.code, 'submission_unknown');

    mode = 'network';
    response = await postSpeech(loaded, baseUrl, body);
    assert.equal(response.status, 502);
    json = await response.json();
    assert.equal(json.error.code, 'submission_unknown');
    assert.equal(json.error.message.includes(storedKey), false);

    mode = 'malformed';
    response = await postSpeech(loaded, baseUrl, body);
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, 'submission_unknown');

    mode = 'missingAudio';
    response = await postSpeech(loaded, baseUrl, body);
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, 'submission_unknown');

    mode = 'invalidAudio';
    response = await postSpeech(loaded, baseUrl, body);
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, 'submission_unknown');

    assert.equal(requests.length, 10);
  });
});
