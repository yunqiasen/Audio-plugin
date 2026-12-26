import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSecrets } from '../src/shared/errors.js';

const MAGPIE_BIN = path.join(path.sep, 'Applications', 'Magpie.app', 'Contents', 'MacOS', 'magpie');
const SANDBOX_ADDR = '127.0.0.1:3499';
const SANDBOX_BASE = `http://${SANDBOX_ADDR}`;
const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX_PATH = [
  path.join(path.sep, 'opt', 'homebrew', 'bin'),
  path.join(path.sep, 'usr', 'local', 'bin'),
  path.join(path.sep, 'usr', 'bin'),
  path.join(path.sep, 'bin'),
].join(path.delimiter);
const FORBIDDEN_AGENT_ENV_KEYS = Object.freeze([
  'CODEX_HOME',
  'CODEX_SQLITE_HOME',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_TMPDIR',
  'COPILOT_HOME',
  'GEMINI_CLI_HOME',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
  'QODER_CONFIG_DIR',
]);

function resolveMagpieBunBinary() {
  const bunCacheRoot = path.join(os.homedir(), '.cache', 'magpie', 'bun');
  const entries = fsSync.readdirSync(bunCacheRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const versionDir of entries) {
    const candidate = path.join(bunCacheRoot, versionDir, 'magpie-bun');
    if (fsSync.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`No magpie-bun binary found under ${bunCacheRoot}`);
}

function buildIsolatedSandboxEnv(sandboxHome, magpieBunPath) {
  const isolatedEnv = {
    PATH: SANDBOX_PATH,
    HOME: sandboxHome,
    XDG_CONFIG_HOME: path.join(sandboxHome, '.config'),
    XDG_CACHE_HOME: path.join(sandboxHome, '.cache'),
    XDG_DATA_HOME: path.join(sandboxHome, '.local', 'share'),
    XDG_STATE_HOME: path.join(sandboxHome, '.local', 'state'),
    TMPDIR: path.join(sandboxHome, 'tmp'),
    MAGPIE_ADDR: SANDBOX_ADDR,
    MAGPIE_BUN: magpieBunPath,
  };
  for (const forbiddenKey of FORBIDDEN_AGENT_ENV_KEYS) {
    assert.equal(Object.hasOwn(isolatedEnv, forbiddenKey), false, `sandbox env must never carry ${forbiddenKey}`);
  }
  return isolatedEnv;
}

const TEST_RAW_KEY = '550e8400-e29b-41d4-a716-446655440000$sandbox@example.com';
const TEST_B64_KEY = Buffer.from(TEST_RAW_KEY, 'utf8').toString('base64');
const TEST_XIAOMI_KEY = 'sk-sandbox-xiaomi-key';
const FAKE_MP3_BYTES = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10]);
const FAKE_MP3_BASE64 = FAKE_MP3_BYTES.toString('base64');
const BINARY_UPLOAD_BYTES = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x11, 0x22, 0x33, 0x44, 0x99]);

async function startFakeNoizHttpServer() {
  const recordedRequests = [];
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks);
    const parsedUrl = new URL(request.url || '/', 'http://127.0.0.1');
    const entry = {
      method: request.method || 'GET',
      pathname: parsedUrl.pathname,
      searchParams: Object.fromEntries(parsedUrl.searchParams.entries()),
      headers: { ...request.headers },
      rawBody,
      textBody: rawBody.toString('utf8'),
    };
    recordedRequests.push(entry);

    const writeJson = (status, data) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(data));
    };

    if (entry.method === 'GET' && entry.pathname === '/v1/voices') {
      return writeJson(200, {
        code: 0,
        message: 'success',
        data: {
          total_count: 1,
          voices: [{ voice_id: '77e15f2c', display_name: 'Wanqing' }],
        },
      });
    }
    if (entry.method === 'GET' && entry.pathname === '/v1/models') {
      return writeJson(200, { object: 'list', data: [] });
    }
    if (entry.method === 'POST' && entry.pathname === '/v1/text-to-speech') {
      response.writeHead(200, {
        'content-type': 'audio/mpeg',
        'x-audio-duration': '1.88',
      });
      return response.end(FAKE_MP3_BYTES);
    }
    if (entry.method === 'POST' && entry.pathname === '/v1/speech-to-text') {
      return writeJson(200, {
        code: 0,
        message: 'success',
        data: {
          language: 'zh',
          transcript: '真实沙盒转写成功',
          duration: 2.0,
          segments: [{ text: '真实沙盒转写成功', start: 0.0, end: 2.0, spk: 0 }],
        },
      });
    }
    if (entry.method === 'POST' && entry.pathname === '/v1/emotion-enhance') {
      const body = JSON.parse(entry.textBody);
      return writeJson(200, {
        code: 0,
        message: 'success',
        data: { emotion_enhance: `[Happy:8]:${body.text}` },
      });
    }
    if (entry.method === 'POST' && entry.pathname === '/v1/chat/completions') {
      const body = JSON.parse(entry.textBody);
      if (String(body.model || '').startsWith('mimo-v2.5-tts')) {
        return writeJson(200, {
          id: 'chatcmpl-sandbox-xiaomi',
          object: 'chat.completion',
          model: body.model,
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: '',
                audio: { id: 'audio-sandbox', data: FAKE_MP3_BASE64 },
              },
            },
          ],
        });
      }
      return writeJson(400, { error: { message: `unexpected Xiaomi model ${body.model}` } });
    }
    return writeJson(404, { code: 404, message: `unhandled ${entry.method} ${entry.pathname}` });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    recordedRequests,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function runMagpieCli(args, { env, cwd }) {
  return execFileSync(MAGPIE_BIN, args, {
    env,
    cwd,
    encoding: 'utf8',
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function waitForGatewayReady(url, child, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Magpie sandbox process exited early (code=${child.exitCode}, signal=${child.signalCode})`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Magpie sandbox gateway did not become ready at ${url} within ${timeoutMs}ms`);
}

async function stopChildProcessGroup(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const killGroup = (signalName) => {
    try {
      process.kill(-child.pid, signalName);
    } catch {
      try {
        child.kill(signalName);
      } catch {}
    }
  };
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(escalateTimer);
      clearTimeout(finalTimer);
      resolve();
    };
    child.once('exit', finish);
    killGroup('SIGTERM');
    const escalateTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        killGroup('SIGKILL');
      }
    }, 3000);
    const finalTimer = setTimeout(finish, 5000);
  });
}

function parseSseChunks(sseText) {
  const dataLines = sseText.split('\n').filter((line) => line.startsWith('data: '));
  assert.equal(dataLines[dataLines.length - 1], 'data: [DONE]');
  const chunks = dataLines.slice(0, -1).map((line) => JSON.parse(line.slice(6)));
  let combined = '';
  let sawRole = false;
  let sawStop = false;
  for (const chunk of chunks) {
    assert.equal(chunk.object, 'chat.completion.chunk');
    const choice = chunk.choices?.[0];
    if (choice?.delta?.role === 'assistant') sawRole = true;
    if (typeof choice?.delta?.content === 'string') combined += choice.delta.content;
    if (choice?.finish_reason === 'stop') sawStop = true;
  }
  assert.equal(sawRole, true, 'SSE missing assistant role chunk');
  assert.equal(sawStop, true, 'SSE missing finish_reason=stop chunk');
  return combined;
}

async function runSandboxE2E() {
  let sandboxHome = null;
  let fakeServer = null;
  let serveChild = null;
  let serveLogs = '';
  let summary = null;
  const secrets = [TEST_RAW_KEY, TEST_B64_KEY, TEST_XIAOMI_KEY];

  const onSignal = () => {
    if (serveChild && serveChild.exitCode === null && serveChild.signalCode === null) {
      try {
        process.kill(-serveChild.pid, 'SIGKILL');
      } catch {}
    }
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const magpieBunPath = resolveMagpieBunBinary();
    sandboxHome = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-noiz-sandbox-'));
    const configDir = path.join(sandboxHome, '.config', 'magpie');
    for (const dirPath of [
      configDir,
      path.join(sandboxHome, '.cache'),
      path.join(sandboxHome, '.local', 'share'),
      path.join(sandboxHome, '.local', 'state'),
      path.join(sandboxHome, 'tmp'),
    ]) {
      await fs.mkdir(dirPath, { recursive: true });
    }

    fakeServer = await startFakeNoizHttpServer();
    const sandboxEnv = buildIsolatedSandboxEnv(sandboxHome, magpieBunPath);

    runMagpieCli(['plugin', 'add', PLUGIN_DIR], { env: sandboxEnv, cwd: sandboxHome });

    const pluginsJsonPath = path.join(configDir, 'plugins.json');
    const pluginsDoc = JSON.parse(await fs.readFile(pluginsJsonPath, 'utf8'));
    assert.equal(pluginsDoc.plugins.length, 1);
    pluginsDoc.plugins[0].options = { baseUrl: fakeServer.baseUrl };
    await fs.writeFile(pluginsJsonPath, JSON.stringify(pluginsDoc, null, 2), 'utf8');

    const pluginAuthPath = path.join(configDir, 'plugin-auth.json');
    await fs.writeFile(
      pluginAuthPath,
      JSON.stringify(
        {
          noiz: {
            type: 'api',
            key: TEST_B64_KEY,
            accountId: 'sandbox@example.com',
            metadata: { email: 'sandbox@example.com' },
          },
          'xiaomi-plugin': {
            type: 'api',
            key: TEST_XIAOMI_KEY,
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const pluginInspectRaw = runMagpieCli(['plugin', '--json'], { env: sandboxEnv, cwd: sandboxHome });
    const pluginInspect = JSON.parse(pluginInspectRaw);
    const loadedEntry = pluginInspect.loaded?.find((entry) => entry.spec === PLUGIN_DIR);
    assert.ok(loadedEntry, `plugin not loaded in magpie plugin --json: ${pluginInspectRaw}`);
    assert.equal(loadedEntry.error, undefined);
    assert.deepEqual([...loadedEntry.provides].sort(), ['noiz', 'xiaomi-plugin']);

    serveChild = spawn(MAGPIE_BIN, ['serve'], {
      env: sandboxEnv,
      cwd: sandboxHome,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const appendLog = (chunk) => {
      serveLogs = (serveLogs + chunk.toString('utf8')).slice(-8000);
    };
    serveChild.stdout.on('data', appendLog);
    serveChild.stderr.on('data', appendLog);
    let spawnError = null;
    serveChild.once('error', (err) => {
      spawnError = err;
    });

    await waitForGatewayReady(`${SANDBOX_BASE}/v1/models`, serveChild);
    if (spawnError) throw spawnError;

    const postServeInspect = JSON.parse(
      runMagpieCli(['plugin', '--json'], { env: sandboxEnv, cwd: sandboxHome }),
    );
    const noizProviderInfo = postServeInspect.providers?.find((entry) => entry.id === 'noiz');
    assert.ok(noizProviderInfo, `noiz provider missing after serve: ${JSON.stringify(postServeInspect)}`);
    assert.equal(noizProviderInfo.signedIn, true);
    const xiaomiProviderInfo = postServeInspect.providers?.find(
      (entry) => entry.id === 'xiaomi-plugin',
    );
    assert.ok(xiaomiProviderInfo, `xiaomi provider missing after serve: ${JSON.stringify(postServeInspect)}`);
    assert.equal(xiaomiProviderInfo.signedIn, true);

    const listByKind = async (kind) => {
      const resp = await fetch(`${SANDBOX_BASE}/v1/models?kind=${kind}`, {
        headers: { authorization: 'Bearer magpie' },
      });
      assert.equal(resp.status, 200, `/v1/models?kind=${kind} failed`);
      const body = await resp.json();
      return (body.data || []).map((item) => item.id).sort();
    };

    const speechModels = await listByKind('speech');
    const transcriptionModels = await listByKind('transcription');
    const chatModels = await listByKind('chat');
    assert.deepEqual(speechModels, [
      'noiz/noiz-tts',
      'xiaomi-plugin/xiaomi-tts',
      'xiaomi-plugin/xiaomi-tts-voiceclone',
      'xiaomi-plugin/xiaomi-tts-voicedesign',
    ]);
    assert.deepEqual(transcriptionModels, ['noiz/noiz-transcribe']);
    assert.deepEqual(chatModels, ['noiz/noiz-emotion-enhance', 'noiz/noiz-voices']);

    const ttsResp = await fetch(`${SANDBOX_BASE}/v1/audio/speech`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer magpie',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'noiz/noiz-tts',
        input: '沙盒测试语音',
        voice: 'nova',
        response_format: 'mp3',
        speed: 1.1,
        emo: { Joy: 0.7 },
        target_lang: 'zh',
      }),
    });
    assert.equal(ttsResp.status, 200, `TTS failed: ${await ttsResp.clone().text().catch(() => '')}`);
    assert.equal(ttsResp.headers.get('content-type'), 'audio/mpeg');
    assert.deepEqual(Buffer.from(await ttsResp.arrayBuffer()), FAKE_MP3_BYTES);
    const ttsUpstream = fakeServer.recordedRequests.find((req) => req.pathname === '/v1/text-to-speech');
    assert.ok(ttsUpstream);
    assert.equal(ttsUpstream.headers.authorization, TEST_B64_KEY);
    const ttsForm = new URLSearchParams(ttsUpstream.textBody);
    assert.equal(ttsForm.get('text'), '沙盒测试语音');
    assert.equal(ttsForm.get('speed'), '1.1');
    assert.equal(ttsForm.get('voice_id'), '77e15f2c');
    assert.equal(ttsForm.get('target_lang'), 'zh');
    assert.deepEqual(JSON.parse(ttsForm.get('emo')), { Joy: 0.7 });

    const xiaomiTtsResp = await fetch(`${SANDBOX_BASE}/v1/audio/speech`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer magpie',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'xiaomi-plugin/xiaomi-tts',
        input: '小米沙盒测试语音',
        voice: '冰糖',
        response_format: 'mp3',
      }),
    });
    assert.equal(
      xiaomiTtsResp.status,
      200,
      `Xiaomi TTS failed: ${await xiaomiTtsResp.clone().text().catch(() => '')}`,
    );
    assert.equal(xiaomiTtsResp.headers.get('content-type'), 'audio/mpeg');
    assert.deepEqual(Buffer.from(await xiaomiTtsResp.arrayBuffer()), FAKE_MP3_BYTES);
    const xiaomiUpstream = fakeServer.recordedRequests.find(
      (req) => req.pathname === '/v1/chat/completions',
    );
    assert.ok(xiaomiUpstream);
    assert.equal(xiaomiUpstream.headers.authorization, `Bearer ${TEST_XIAOMI_KEY}`);
    const xiaomiBody = JSON.parse(xiaomiUpstream.textBody);
    assert.equal(xiaomiBody.model, 'mimo-v2.5-tts');
    assert.deepEqual(xiaomiBody.messages, [{ role: 'assistant', content: '小米沙盒测试语音' }]);
    assert.deepEqual(xiaomiBody.audio, { format: 'mp3', voice: '冰糖' });

    const xiaomiCloneResp = await fetch(`${SANDBOX_BASE}/v1/audio/speech`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer magpie',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'xiaomi-plugin/xiaomi-tts-voiceclone',
        input: '克隆沙盒测试语音',
        voice: `data:audio/mpeg;base64,${FAKE_MP3_BASE64}`,
        response_format: 'mp3',
      }),
    });
    assert.equal(
      xiaomiCloneResp.status,
      200,
      `Xiaomi voiceclone failed: ${await xiaomiCloneResp.clone().text().catch(() => '')}`,
    );
    assert.deepEqual(Buffer.from(await xiaomiCloneResp.arrayBuffer()), FAKE_MP3_BYTES);
    const xiaomiCloneUpstream = fakeServer.recordedRequests
      .filter((req) => req.pathname === '/v1/chat/completions')
      .at(-1);
    assert.ok(xiaomiCloneUpstream);
    const xiaomiCloneBody = JSON.parse(xiaomiCloneUpstream.textBody);
    assert.equal(xiaomiCloneBody.model, 'mimo-v2.5-tts-voiceclone');
    assert.equal(
      xiaomiCloneBody.audio.voice,
      `data:audio/mpeg;base64,${FAKE_MP3_BASE64}`,
    );

    const xiaomiDesignResp = await fetch(`${SANDBOX_BASE}/v1/audio/speech`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer magpie',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'xiaomi-plugin/xiaomi-tts-voicedesign',
        input: '设计音色沙盒测试语音',
        voice_description: '一位温暖自然的中文男声',
        response_format: 'mp3',
      }),
    });
    assert.equal(
      xiaomiDesignResp.status,
      200,
      `Xiaomi voicedesign failed: ${await xiaomiDesignResp.clone().text().catch(() => '')}`,
    );
    assert.deepEqual(Buffer.from(await xiaomiDesignResp.arrayBuffer()), FAKE_MP3_BYTES);
    const xiaomiDesignUpstream = fakeServer.recordedRequests
      .filter((req) => req.pathname === '/v1/chat/completions')
      .at(-1);
    assert.ok(xiaomiDesignUpstream);
    const xiaomiDesignBody = JSON.parse(xiaomiDesignUpstream.textBody);
    assert.equal(xiaomiDesignBody.model, 'mimo-v2.5-tts-voicedesign');
    assert.deepEqual(xiaomiDesignBody.messages, [
      { role: 'user', content: '一位温暖自然的中文男声' },
      { role: 'assistant', content: '设计音色沙盒测试语音' },
    ]);
    assert.equal(xiaomiDesignBody.audio.voice, undefined);

    const sttForm = new FormData();
    sttForm.append('model', 'noiz/noiz-transcribe');
    sttForm.append('response_format', 'srt');
    sttForm.append('language', 'zh');
    sttForm.append('file', new Blob([BINARY_UPLOAD_BYTES], { type: 'audio/wav' }), 'sample.wav');
    const sttResp = await fetch(`${SANDBOX_BASE}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: { authorization: 'Bearer magpie' },
      body: sttForm,
    });
    assert.equal(sttResp.status, 200, `STT failed: ${await sttResp.clone().text().catch(() => '')}`);
    const srtBody = await sttResp.text();
    assert.equal(srtBody, '1\n00:00:00,000 --> 00:00:02,000\n[0] 真实沙盒转写成功\n\n');
    const sttUpstream = fakeServer.recordedRequests.find((req) => req.pathname === '/v1/speech-to-text');
    assert.ok(sttUpstream.rawBody.includes(BINARY_UPLOAD_BYTES), 'binary audio bytes corrupted across Go<->Bun host');

    const chatJsonResp = await fetch(`${SANDBOX_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer magpie',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'noiz/noiz-emotion-enhance',
        stream: false,
        messages: [{ role: 'user', content: '沙盒直连非流式' }],
      }),
    });
    assert.equal(chatJsonResp.status, 200, `Chat JSON failed: ${await chatJsonResp.clone().text().catch(() => '')}`);
    const chatJsonBody = await chatJsonResp.json();
    assert.equal(chatJsonBody.object, 'chat.completion');
    assert.equal(chatJsonBody.choices[0].finish_reason, 'stop');
    assert.equal(chatJsonBody.choices[0].message.content, '[Happy:8]:沙盒直连非流式');

    const chatSseResp = await fetch(`${SANDBOX_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer magpie',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'noiz/noiz-voices',
        stream: true,
        messages: [{ role: 'user', content: '' }],
      }),
    });
    assert.equal(chatSseResp.status, 200, `Chat SSE failed: ${await chatSseResp.clone().text().catch(() => '')}`);
    assert.match(chatSseResp.headers.get('content-type') || '', /^text\/event-stream/);
    const sseContent = parseSseChunks(await chatSseResp.text());
    assert.equal(JSON.parse(sseContent).total_count, 1);

    assert.equal(serveLogs.includes(TEST_RAW_KEY), false, 'raw key leaked in sandbox logs');
    assert.equal(serveLogs.includes(TEST_B64_KEY), false, 'base64 key leaked in sandbox logs');
    assert.equal(serveLogs.includes(TEST_XIAOMI_KEY), false, 'Xiaomi key leaked in sandbox logs');

    summary = {
      ok: true,
      sandboxAddr: SANDBOX_ADDR,
      speechModels: speechModels.length,
      transcriptionModels: transcriptionModels.length,
      chatModels: chatModels.length,
      upstreamRequests: fakeServer.recordedRequests.length,
    };
  } catch (error) {
    if (serveLogs) {
      console.error('--- Magpie sandbox logs ---\n' + redactSecrets(serveLogs.slice(-2000), secrets));
    }
    throw error;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await stopChildProcessGroup(serveChild);
    if (fakeServer) {
      await fakeServer.close();
    }
    if (sandboxHome) {
      await fs.rm(sandboxHome, { recursive: true, force: true });
    }
  }

  if (summary) {
    console.log(JSON.stringify(summary, null, 2));
  }
}

runSandboxE2E().catch((error) => {
  console.error(error);
  process.exit(1);
});
