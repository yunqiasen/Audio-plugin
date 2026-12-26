# Xiaomi 供应商只暴露 3 个免费 TTS 模型，并把 chat/completions 翻译为 speech 路由

小米 MiMo 的 3 个 TTS 模型（`mimo-v2.5-tts`、`mimo-v2.5-tts-voicedesign`、`mimo-v2.5-tts-voiceclone`）都通过 `/v1/chat/completions` 提供，返回的音频位于 `choices[0].message.audio.data`；Magpie 的 Speech 目录则要求模型声明为音频输出，并通过 `/v1/audio/speech` 调用。实测当前账号余额为 0，`mimo-v2.5-asr` 与文本模型会返回 402；3 个 TTS 模型限时免费，因此决定只接入这 3 个模型。

## 决策

- 新增 `XiaomiProvider`，在 `xiaomi-plugin` 供应商下暴露 3 个 Speech 模型。Magpie 已内置 `xiaomi` 供应商，使用同名 ID 会触发 `<id>-plugin` 命名空间并覆盖内置配置，因此显式使用 `xiaomi-plugin` 避免冲突：

  | Magpie 模型 | 小米上游模型 | 功能 |
  | --- | --- | --- |
  | `xiaomi-tts` | `mimo-v2.5-tts` | 9 个预置音色朗读 |
  | `xiaomi-tts-voicedesign` | `mimo-v2.5-tts-voicedesign` | 用文字描述设计音色并朗读 |
  | `xiaomi-tts-voiceclone` | `mimo-v2.5-tts-voiceclone` | 用 WAV/MP3 参考音频克隆音色并朗读 |

- 鉴权只保存小米 API Key，以 `Authorization: Bearer <key>` 调用 `GET /models` 测活，不做 Noiz 的 base64 规范化。
- `/v1/audio/speech` 的标准字段按以下方式翻译：
  - `input` 放入 `messages` 的 `assistant` 消息；`instructions` 放入可选 `user` 消息，用于风格、语气或语速描述。
  - `xiaomi-tts` 的 `voice` 映射到小米预置音色，缺省为 `mimo_default`。
  - `xiaomi-tts-voicedesign` 用 `voice_description`、`instructions` 或 `voice` 提供音色描述；不发送 `audio.voice`。
  - `xiaomi-tts-voiceclone` 接受 `voice` 中的 `data:audio/{mpeg|mp3|wav};base64,...`，也接受 `reference_audio_base64`（裸 base64 或 data URL）与 `reference_audio_url`，统一校验 WAV/MP3、魔数、MIME 和 10 MB base64 上限后写入 `audio.voice`。
  - `response_format` 映射到小米 `audio.format`：`mp3`、`wav`、`pcm`（同时接受 `pcm16` 别名）原生返回；`opus`/`ogg`、`flac`、`aac` 先请求 `wav` 再用 ffmpeg 转码；`pcm` 使用小米 `pcm16`（24 kHz、单声道、16-bit PCM）。
  - `optimize_text_preview` 仅对 `xiaomi-tts-voicedesign` 开放；开启时可省略 `input`，由模型自动生成播报文本。
- 小米 TTS 不提供数值变速，`speed` 只接受缺省值或 `1`；其他值返回 `unsupported_speed`，避免静默忽略调用方意图。
- 上游 4xx 保留真实状态码；请求超时、网络中断、5xx 或成功响应结构损坏统一返回 `submission_unknown`，防止 Magpie 对已受理的生成请求自动重试。

## Considered Options

- **把 Xiaomi 作为普通 Chat 供应商接入**：模型会出现在 Chat 目录，无法被 `/v1/audio/speech` 识别，违背“供应商路线配置好直接调用标准 TTS API”的目标。
- **额外暴露 `mimo-v2.5-asr` 或文本模型**：当前账号余额为 0，这些模型会返回 402；用户明确只保留可用的免费 TTS 能力。
- **要求调用方手工拼好小米 Chat 请求**：会把 chat/completions 的消息结构和音频 base64 协议泄漏给 Magpie 客户端，且 voiceclone 的 data URL 约束无法统一校验。

## Consequences

- Magpie 中 `xiaomi-plugin` 供应商只出现 3 个 Speech 模型，不暴露 Chat、Transcription 或 MCP 工具；内置 `xiaomi` 供应商不受影响。
- `voiceclone` 的参考音频既可直接放在 `voice` 的 data URL 中，也可走 `reference_audio_base64` 或 `reference_audio_url`；缺少参考音频时直接返回 400，不静默回退到预置音色。
- 仅支持小米文档列出的 WAV/MP3 参考音频；参考音频的 base64 编码字符串不得超过 10 MB。
- 非原生输出格式依赖运行 Magpie 的机器上有 `ffmpeg`；缺少时返回 501 `ffmpeg_not_found`。
