import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PluginHttpError } from './errors.js';

const SPEECH_FORMAT_REGISTRY = new Map([
  ['mp3', { contentType: 'audio/mpeg', nativeNoiz: true, transcode: null }],
  ['wav', { contentType: 'audio/wav', nativeNoiz: true, transcode: null }],
  [
    'opus',
    {
      contentType: 'audio/opus',
      nativeNoiz: false,
      transcode: { outputFilename: 'output.opus', args: ['-c:a', 'libopus', '-f', 'ogg'] },
    },
  ],
  [
    'flac',
    {
      contentType: 'audio/flac',
      nativeNoiz: false,
      transcode: { outputFilename: 'output.flac', args: ['-c:a', 'flac', '-f', 'flac'] },
    },
  ],
  [
    'aac',
    {
      contentType: 'audio/aac',
      nativeNoiz: false,
      transcode: { outputFilename: 'output.aac', args: ['-c:a', 'aac', '-f', 'adts'] },
    },
  ],
  [
    'pcm',
    {
      contentType: 'audio/pcm',
      nativeNoiz: false,
      transcode: {
        outputFilename: 'output.pcm',
        args: ['-f', 's16le', '-acodec', 'pcm_s16le', '-ar', '24000', '-ac', '1'],
      },
    },
  ],
]);

export const AUDIO_CONTENT_TYPES = Object.freeze(
  Object.fromEntries([...SPEECH_FORMAT_REGISTRY.entries()].map(([formatName, entry]) => [formatName, entry.contentType])),
);

export function normalizeSpeechFormat(rawFormat) {
  if (rawFormat === undefined || rawFormat === null || rawFormat === '') {
    return 'mp3';
  }
  if (typeof rawFormat !== 'string') {
    throw new PluginHttpError(400, 'response_format must be a string', {
      type: 'invalid_request_error',
      code: 'invalid_format',
    });
  }
  const lowered = rawFormat.trim().toLowerCase();
  const normalized = lowered === 'ogg' ? 'opus' : lowered;
  if (!SPEECH_FORMAT_REGISTRY.has(normalized)) {
    throw new PluginHttpError(
      400,
      `Unsupported response_format "${rawFormat}". Allowed: mp3, wav, opus, ogg, flac, aac, pcm`,
      { type: 'invalid_request_error', code: 'invalid_format' },
    );
  }
  return normalized;
}

export function isNativeNoizAudioFormat(format) {
  return SPEECH_FORMAT_REGISTRY.get(format)?.nativeNoiz === true;
}

export async function transcodeWavBuffer({
  wavBytes,
  targetFormat,
  ffmpegPath = 'ffmpeg',
  signal,
}) {
  const spec = SPEECH_FORMAT_REGISTRY.get(targetFormat)?.transcode;
  if (!spec) {
    throw new PluginHttpError(400, `Cannot transcode to unsupported format "${targetFormat}"`, {
      type: 'invalid_request_error',
      code: 'invalid_format',
    });
  }

  const binaryPath = typeof ffmpegPath === 'string' && ffmpegPath.trim() ? ffmpegPath.trim() : 'ffmpeg';
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magpie-media-transcode-'));
  const inputPath = path.join(tempDir, 'input.wav');
  const outputPath = path.join(tempDir, spec.outputFilename);

  try {
    await fs.writeFile(inputPath, wavBytes);
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath, ...spec.args, outputPath];

    await new Promise((resolve, reject) => {
      let stderrText = '';
      const child = spawn(binaryPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });

      const onAbort = () => {
        child.kill('SIGKILL');
      };
      if (signal) {
        if (signal.aborted) {
          child.kill('SIGKILL');
          reject(signal.reason || new DOMException('Aborted', 'AbortError'));
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      child.stderr.on('data', (chunk) => {
        if (stderrText.length < 1024) {
          stderrText += chunk.toString('utf8');
        }
      });

      child.once('error', (spawnError) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        if (spawnError?.code === 'ENOENT') {
          reject(
            new PluginHttpError(
              501,
              `ffmpeg is required to transcode audio to "${targetFormat}". Install ffmpeg or request mp3/wav.`,
              { type: 'api_error', code: 'ffmpeg_not_found', cause: spawnError },
            ),
          );
          return;
        }
        reject(
          new PluginHttpError(502, `Failed to start ffmpeg: ${spawnError.message}`, {
            type: 'api_error',
            code: 'transcode_failed',
            cause: spawnError,
          }),
        );
      });

      child.once('close', (exitCode) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        if (signal?.aborted) {
          reject(signal.reason || new DOMException('Aborted', 'AbortError'));
          return;
        }
        if (exitCode !== 0) {
          reject(
            new PluginHttpError(
              502,
              `ffmpeg failed converting to ${targetFormat}: ${stderrText.trim() || `exit code ${exitCode}`}`,
              { type: 'api_error', code: 'transcode_failed' },
            ),
          );
          return;
        }
        resolve();
      });
    });

    let outputBytes;
    try {
      outputBytes = await fs.readFile(outputPath);
    } catch (readError) {
      throw new PluginHttpError(502, `ffmpeg produced no output file for ${targetFormat}`, {
        type: 'api_error',
        code: 'transcode_failed',
        cause: readError,
      });
    }
    if (outputBytes.length === 0) {
      throw new PluginHttpError(502, `ffmpeg produced empty output for ${targetFormat}`, {
        type: 'api_error',
        code: 'transcode_failed',
      });
    }
    return outputBytes;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}
