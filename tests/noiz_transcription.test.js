import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pluginModule from '../index.mjs';
import { withFakeNoizFetch } from './helpers/fake_noiz_server.js';

async function createLoadedNoizFetch(baseUrl, storedKey = 'transcribe-secret-key') {
  const hooks = await pluginModule.NoizProvider({}, { baseUrl });
  return hooks.auth.loader(async () => ({ type: 'api', key: storedKey }));
}

async function buildBinaryMultipartInit(url, fields) {
  const form = new FormData();
  for (const [fieldName, fieldValue] of Object.entries(fields)) {
    if (fieldValue && typeof fieldValue === 'object' && fieldValue.bytes) {
      form.append(
        fieldName,
        new Blob([fieldValue.bytes], { type: fieldValue.type || 'application/octet-stream' }),
        fieldValue.filename,
      );
    } else if (fieldValue !== undefined) {
      form.append(fieldName, String(fieldValue));
    }
  }
  const req = new Request(url, { method: 'POST', body: form });
  const rawBuffer = Buffer.from(await req.arrayBuffer());
  return {
    method: 'POST',
    headers: new Headers({
      'content-type': req.headers.get('content-type'),
      authorization: 'Bearer should-be-stripped',
    }),
    body: rawBuffer,
  };
}

function noizSuccess(data) {
  return { status: 200, json: { code: 0, message: 'success', data } };
}

test('noiz-transcribe parses binary Buffer & string multipart and outputs json, verbose_json, text, srt (half-up), and vtt', async () => {
  const binaryAudio = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x10, 0x20, 0x99, 0xaa, 0xbb]);
  const storedKey = 'stt-key-001';
  const expectedAuth = Buffer.from(storedKey, 'utf8').toString('base64');

  await withFakeNoizFetch(async (record) => {
    assert.equal(record.method, 'POST');
    assert.equal(record.pathname, '/v1/speech-to-text');
    assert.equal(record.headers.authorization, expectedAuth);
    assert.equal(record.redirect, 'manual');
    const upstreamForm = await record.formData();
    const uploadedFile = upstreamForm.get('file');
    assert.ok(uploadedFile instanceof Blob);
    return noizSuccess({
      language: 'zh',
      transcript: '你好世界。再见。',
      duration: 3.5,
      segments: [
        { id: 10, text: '你好世界。', start: 0.5004, end: 0.5005, spk: 0 },
        { text: '再见。', start: 1.5, end: 3.5, speaker: 'host' },
      ],
    });
  }, async ({ baseUrl, requests }) => {
    const loaded = await createLoadedNoizFetch(baseUrl, storedKey);
    const endpoint = `${baseUrl}/audio/transcriptions`;

    const jsonResp = await loaded.fetch(
      endpoint,
      await buildBinaryMultipartInit(endpoint, {
        model: 'noiz-transcribe',
        language: 'zh',
        file: { bytes: binaryAudio, filename: 'clip.wav', type: 'audio/wav' },
      }),
    );
    assert.equal(jsonResp.status, 200);
    assert.deepEqual(await jsonResp.json(), { text: '你好世界。再见。' });
    const firstForm = await requests[0].formData();
    assert.equal(firstForm.get('language'), 'zh');
    assert.deepEqual(Buffer.from(await firstForm.get('file').arrayBuffer()), binaryAudio);

    const verboseResp = await loaded.fetch(
      endpoint,
      await buildBinaryMultipartInit(endpoint, {
        model: 'noiz-transcribe',
        response_format: 'verbose_json',
        file: { bytes: binaryAudio, filename: 'clip.mp3', type: 'audio/mpeg' },
      }),
    );
    assert.equal(verboseResp.status, 200);
    const verboseJson = await verboseResp.json();
    assert.equal(verboseJson.task, 'transcribe');
    assert.equal(verboseJson.language, 'zh');
    assert.equal(verboseJson.duration, 3.5);
    assert.equal(verboseJson.text, '你好世界。再见。');
    assert.equal(verboseJson.segments.length, 2);
    assert.equal(verboseJson.segments[0].id, 10);
    assert.equal(verboseJson.segments[0].start, 0.5004);
    assert.equal(verboseJson.segments[0].end, 0.5005);
    assert.equal(verboseJson.segments[0].spk, 0);
    assert.equal(verboseJson.segments[0].speaker, 0);
    assert.equal(verboseJson.segments[1].id, 1);
    assert.equal(verboseJson.segments[1].speaker, 'host');
    assert.equal(verboseJson.segments[1].spk, undefined);

    const textResp = await loaded.fetch(
      endpoint,
      await buildBinaryMultipartInit(endpoint, {
        model: 'noiz-transcribe',
        response_format: 'text',
        file: { bytes: binaryAudio, filename: 'clip.m4a', type: 'audio/mp4' },
      }),
    );
    assert.equal(textResp.status, 200);
    assert.match(textResp.headers.get('content-type'), /^text\/plain/);
    assert.equal(await textResp.text(), '你好世界。再见。');

    const srtResp = await loaded.fetch(
      endpoint,
      await buildBinaryMultipartInit(endpoint, {
        model: 'noiz-transcribe',
        response_format: 'srt',
        file: { bytes: binaryAudio, filename: 'clip.ogg', type: 'audio/ogg' },
      }),
    );
    assert.equal(srtResp.status, 200);
    assert.equal(
      await srtResp.text(),
      '1\n00:00:00,500 --> 00:00:00,501\n[0] 你好世界。\n\n2\n00:00:01,500 --> 00:00:03,500\n再见。\n\n',
    );

    const vttResp = await loaded.fetch(
      endpoint,
      await buildBinaryMultipartInit(endpoint, {
        model: 'noiz-transcribe',
        response_format: 'vtt',
        file: { bytes: binaryAudio, filename: 'clip.webm', type: 'audio/webm' },
      }),
    );
    assert.equal(vttResp.status, 200);
    assert.match(vttResp.headers.get('content-type'), /^text\/vtt/);
    assert.equal(
      await vttResp.text(),
      'WEBVTT\n\n00:00:00.500 --> 00:00:00.501\n[0] 你好世界。\n\n00:00:01.500 --> 00:00:03.500\n再见。\n\n',
    );

    const utf8Init = await buildBinaryMultipartInit(endpoint, {
      model: 'noiz-transcribe',
      file: { bytes: Buffer.from('ASCII_AUDIO_TEXT', 'utf8'), filename: 'ascii.wav', type: 'audio/wav' },
    });
    const stringBodyResp = await loaded.fetch(endpoint, {
      ...utf8Init,
      body: utf8Init.body.toString('utf8'),
    });
    assert.equal(stringBodyResp.status, 200);
  });
});

test('noiz-transcribe validates file presence/extension/size/language/format and rejects invalid or blank subtitle segments', async () => {
  const audioBytes = Buffer.from([0x01, 0x02, 0x03]);
  const invalidSegmentCases = [
    [],
    [{ text: '   ', start: 0, end: 1 }],
    [{ text: 'neg', start: -0.1, end: 1 }],
    [{ text: 'over', start: 1, end: 601 }],
    [{ text: 'non-mono', start: 2, end: 2 }],
  ];
  let caseIndex = 0;
  await withFakeNoizFetch(() => {
    const segments = invalidSegmentCases[caseIndex++];
    return noizSuccess({ transcript: '纯文本', segments });
  }, async ({ baseUrl, requests }) => {
    const loaded = await createLoadedNoizFetch(baseUrl);
    const endpoint = `${baseUrl}/audio/transcriptions`;

    const noFile = await loaded.fetch(endpoint, await buildBinaryMultipartInit(endpoint, { model: 'noiz-transcribe' }));
    assert.equal(noFile.status, 400);

    const emptyFile = await loaded.fetch(
      endpoint,
      await buildBinaryMultipartInit(endpoint, {
        model: 'noiz-transcribe',
        file: { bytes: Buffer.alloc(0), filename: 'empty.wav' },
      }),
    );
    assert.equal(emptyFile.status, 400);

    const badExt = await loaded.fetch(
      endpoint,
      await buildBinaryMultipartInit(endpoint, {
        model: 'noiz-transcribe',
        file: { bytes: audioBytes, filename: 'notes.txt' },
      }),
    );
    assert.equal(badExt.status, 400);

    const badLang = await loaded.fetch(
      endpoint,
      await buildBinaryMultipartInit(endpoint, {
        model: 'noiz-transcribe',
        language: '123 invalid!',
        file: { bytes: audioBytes, filename: 'ok.wav' },
      }),
    );
    assert.equal(badLang.status, 400);

    const badFormat = await loaded.fetch(
      endpoint,
      await buildBinaryMultipartInit(endpoint, {
        model: 'noiz-transcribe',
        response_format: 'xml',
        file: { bytes: audioBytes, filename: 'ok.wav' },
      }),
    );
    assert.equal(badFormat.status, 400);
    const oversized = await loaded.fetch(
      endpoint,
      await buildBinaryMultipartInit(endpoint, {
        model: 'noiz-transcribe',
        file: { bytes: Buffer.alloc(50 * 1024 * 1024 + 1), filename: 'huge.wav' },
      }),
    );
    assert.equal(oversized.status, 400);
    assert.equal((await oversized.json()).error.code, 'file_too_large');
    assert.equal(requests.length, 0);

    for (let index = 0; index < invalidSegmentCases.length; index += 1) {
      const badSrt = await loaded.fetch(
        endpoint,
        await buildBinaryMultipartInit(endpoint, {
          model: 'noiz-transcribe',
          response_format: 'srt',
          file: { bytes: audioBytes, filename: 'ok.wav' },
        }),
      );
      assert.equal(badSrt.status, 502);
      assert.equal((await badSrt.json()).error.code, 'missing_timestamps');
    }
  });
});


