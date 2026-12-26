import crypto from 'node:crypto';
import { PluginHttpError } from './errors.js';

export function extractLastUserContent(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new PluginHttpError(400, 'messages must be a non-empty array', {
      type: 'invalid_request_error',
      code: 'invalid_messages',
    });
  }
  const lastUserMessage = messages.findLast((entry) => entry && typeof entry === 'object' && entry.role === 'user');
  if (!lastUserMessage) {
    throw new PluginHttpError(400, 'messages must contain at least one user message', {
      type: 'invalid_request_error',
      code: 'missing_user_message',
    });
  }

  const textParts = [];
  const imageUrls = [];
  const inputAudios = [];
  const { content } = lastUserMessage;

  if (typeof content === 'string') {
    textParts.push(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string') {
        textParts.push(part.text);
      } else if (part.type === 'image_url') {
        const urlValue = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
        if (typeof urlValue !== 'string' || !urlValue.trim()) {
          throw new PluginHttpError(400, 'image_url part must contain a non-empty url', {
            type: 'invalid_request_error',
            code: 'invalid_image_url',
          });
        }
        imageUrls.push(urlValue.trim());
      } else if (part.type === 'input_audio') {
        if (!part.input_audio || typeof part.input_audio !== 'object') {
          throw new PluginHttpError(400, 'input_audio part must be an object with data and format', {
            type: 'invalid_request_error',
            code: 'invalid_input_audio',
          });
        }
        const audioData = typeof part.input_audio.data === 'string' ? part.input_audio.data.trim() : '';
        const audioFormat = typeof part.input_audio.format === 'string' ? part.input_audio.format.trim().toLowerCase() : '';
        if (!audioData) {
          throw new PluginHttpError(400, 'input_audio.data must be a non-empty base64 string', {
            type: 'invalid_request_error',
            code: 'invalid_input_audio',
          });
        }
        inputAudios.push({ data: audioData, format: audioFormat || 'wav' });
      }
    }
  } else if (content !== null && content !== undefined) {
    throw new PluginHttpError(400, 'user message content must be a string or content-part array', {
      type: 'invalid_request_error',
      code: 'invalid_messages',
    });
  }

  return {
    text: textParts.join('\n').trim(),
    imageUrls,
    inputAudios,
  };
}

export function buildChatCompletionResponse({ model, content, stream = false }) {
  const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  const textContent = typeof content === 'string' ? content : JSON.stringify(content);

  if (stream === true) {
    const buildChunk = (delta, finishReason) => ({
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    });
    const chunks = [
      buildChunk({ role: 'assistant' }, null),
      buildChunk({ content: textContent }, null),
      buildChunk({}, 'stop'),
    ];
    const ssePayload = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
    return new Response(ssePayload, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      },
    });
  }

  return Response.json({
    id: completionId,
    object: 'chat.completion',
    created,
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: textContent },
        finish_reason: 'stop',
      },
    ],
  });
}
