# Audio-plugin

Magpie 多供应商音频插件包，把上游音频 API 封装成 **OpenAI 兼容的 Magpie 原生协议模型**，不走 MCP。

目前包含两个供应商：**Noiz**（4 个免费模型）和 **Xiaomi MiMo**（3 个限时免费 TTS 模型）。所有模型通过 Magpie 网关统一调用，在 Magpie 界面登录各自供应商的 API Key 即可。

## 供应商与模型一览

| 供应商 ID | Magpie 模型 ID | Magpie 协议入口 | 上游 API | 功能 |
|---|---|---|---|---|
| `noiz` | `noiz/noiz-tts` | `POST /v1/audio/speech` | `POST https://noiz.ai/v1/text-to-speech` | 文字转语音、情绪、语速、语言、参考音克隆 |
| `noiz` | `noiz/noiz-transcribe` | `POST /v1/audio/transcriptions` | `POST https://noiz.ai/v1/speech-to-text` | 音频转文字（`text` / `json` / `verbose_json` / `srt` / `vtt`） |
| `noiz` | `noiz/noiz-emotion-enhance` | `POST /v1/chat/completions` | `POST https://noiz.ai/v1/emotion-enhance` | 文本情绪增强改写 |
| `noiz` | `noiz/noiz-voices` | `POST /v1/chat/completions` | `GET https://noiz.ai/v1/voices` | 查询账户与内置声音列表 |
| `xiaomi-plugin` | `xiaomi-plugin/xiaomi-tts` | `POST /v1/audio/speech` | `POST https://api.xiaomimimo.com/v1/chat/completions` (`mimo-v2.5-tts`) | 9 个预置音色朗读 |
| `xiaomi-plugin` | `xiaomi-plugin/xiaomi-tts-voicedesign` | `POST /v1/audio/speech` | 同上 (`mimo-v2.5-tts-voicedesign`) | 用文字描述设计音色并朗读 |
| `xiaomi-plugin` | `xiaomi-plugin/xiaomi-tts-voiceclone` | `POST /v1/audio/speech` | 同上 (`mimo-v2.5-tts-voiceclone`) | 用 WAV/MP3 参考音频克隆音色朗读 |

说明：

- **为什么没有 Noiz 的另外 6 个接口**：声音设计、音效、音乐、翻唱、歌词识别和游客 TTS 实测需要付费 credits（402）或已下线，因此只保留 4 个免费接口，详见 [ADR 0004](docs/adr/0004-free-models-only-after-credits-check.md)。
- **为什么 Xiaomi 供应商叫 `xiaomi-plugin`**：Magpie 已内置 `xiaomi` 供应商，用同名 ID 会产生覆盖冲突；这里统一放在 `xiaomi-plugin` 下，模型 ID 前缀为 `xiaomi-plugin/`，也兼容 `xiaomi/` 或上游模型名解析。详情见 [ADR 0005](docs/adr/0005-xiaomi-tts-provider.md)。
- **Xiaomi 为什么是 Speech 模型**：小米 TTS 本身走 `/chat/completions` 并返回 `audio.data`，插件把 Magpie 的 `/v1/audio/speech` 请求翻译为小米 Chat 消息（朗读文本放 `assistant`），再把返回的 base64 音频解码为音频响应，因此在 Magpie 里直接归类为 TTS/Speech 模型。

## 安装与登录

### 1. 在 Magpie 中安装插件

本仓库公开托管在 GitHub：`https://github.com/yunqiasen/Audio-plugin`。

```bash
magpie plugin add github:yunqiasen/Audio-plugin
```

也可以在 Magpie 界面的「扩展 / 插件 / 已安装」中通过 GitHub 地址安装或更新。插件入口为 `index.mjs`，导出 `NoizProvider` 和 `XiaomiProvider` 两个工厂函数。

### 2. 登录供应商 Key

在 Magpie 界面的供应商设置中选择 `Noiz` 或 `Xiaomi` 填入 API Key，或使用 CLI：

```bash
magpie plugin login noiz
magpie plugin login xiaomi-plugin
```

- **Noiz key**：支持原始字符串或 base64 形式，登录时会请求 `GET /voices` 测活。
- **Xiaomi key**（`sk-...`）：原样保存、不做 base64 转换，登录时请求 `GET /models` 测活。
- Key 只保存在 Magpie 自己的凭据文件中，不写入本仓库。

## 调用示例

Magpie 网关默认地址为 `http://127.0.0.1:3425/v1`，认证头为 `Authorization: Bearer <MAGPIE_KEY>`（本机默认 key 为 `magpie`）。

### Noiz TTS（预置声线或克隆）

```bash
curl http://127.0.0.1:3425/v1/audio/speech \
  -H "Authorization: Bearer magpie" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "noiz/noiz-tts",
    "input": "我在呢，别担心，今晚早点休息。",
    "voice": "77e15f2c",
    "preset": "comfort",
    "response_format": "mp3"
  }' -o speech.mp3
```

- `voice`：Noiz 的 `voice_id`，或使用别名映射（内置 `nova`、`shimmer`、`onyx`、`alloy`、`echo`、`fable`）。
- 参考音克隆：传 `reference_audio_base64`（本地音频转 base64 data URL）或 `reference_audio_url`。
- 支持 `speed`（`0.25`–`4.0`）、`duration`（`(0, 36]` 秒）、`target_lang`、`emo`（JSON 字符串）、`preset`（`goodnight`/`morning`/`comfort`/`celebrate`/`chat`）、`auto_emotion`、`similarity_enh`、`save_voice`、`quality_preset`。
- 必须提供 `voice` 或参考音之一；缺省时返回 `400 missing_voice`，不会下载默认公共参考音。
- 输出格式原生支持 `mp3`/`wav`；`pcm`、`opus`/`ogg`、`flac`、`aac` 由插件在本地用 `ffmpeg` 转码。

### Noiz 情绪增强与声音列表（Chat 协议）

```bash
curl http://127.0.0.1:3425/v1/chat/completions \
  -H "Authorization: Bearer magpie" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "noiz/noiz-emotion-enhance",
    "messages": [{"role": "user", "content": "今晚早点休息，明天继续加油"}],
    "stream": false
  }'
```

`noiz/noiz-voices` 同样在 user message 中放 JSON 字符串或自然语言关键词（如 `{"voice_type":"built-in","limit":10}`）。

### Noiz 语音转文字

```bash
curl http://127.0.0.1:3425/v1/audio/transcriptions \
  -H "Authorization: Bearer magpie" \
  -F "model=noiz/noiz-transcribe" \
  -F "file=@/path/to/audio.wav" \
  -F "response_format=verbose_json" \
  -F "language=zh"
```

支持扩展名：`wav`、`mp3`、`m4a`、`aac`、`flac`、`ogg`、`webm`；最大 50 MiB。`srt`/`vtt` 从上游时间戳导出，缺少有效时间戳时返回错误而不伪造。

### Xiaomi TTS

```bash
# 1. 预置音色（9 个：mimo_default、冰糖、茉莉、苏打、白桦、Mia、Chloe、Milo、Dean）
curl http://127.0.0.1:3425/v1/audio/speech \
  -H "Authorization: Bearer magpie" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "xiaomi-plugin/xiaomi-tts",
    "input": "今天阳光很好，出门记得带水。",
    "voice": "冰糖",
    "instructions": "语气轻快自然",
    "response_format": "wav"
  }' -o xiaomi-tts.wav

# 2. 音色设计（用文字描述音色，input 放要朗读的内容）
curl http://127.0.0.1:3425/v1/audio/speech \
  -H "Authorization: Bearer magpie" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "xiaomi-plugin/xiaomi-tts-voicedesign",
    "input": "欢迎来到今天的节目。",
    "voice_description": "温暖自然、吐字清晰的中文成年男性旁白",
    "response_format": "mp3"
  }' -o xiaomi-design.mp3

# 3. 音色克隆（参考音必须是 WAV 或 MP3，base64 字符串不超过 10 MB）
curl http://127.0.0.1:3425/v1/audio/speech \
  -H "Authorization: Bearer magpie" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "xiaomi-plugin/xiaomi-tts-voiceclone",
    "input": "这是克隆出来的声音。",
    "reference_audio_base64": "data:audio/wav;base64,....",
    "response_format": "mp3"
  }' -o xiaomi-clone.mp3
```

Xiaomi 参数规则：

- `response_format`：`mp3`、`wav`、`pcm`（小米 `pcm16`，24 kHz 单声道）原生返回；`opus`/`ogg`、`flac`、`aac` 本地转码（需安装 `ffmpeg`）。
- `speed`：小米不支持数值变速，仅接受缺省值或 `1`；语速需求请写入 `instructions`。其他值返回 `unsupported_speed`。
- 克隆参考音三种传入方式任选其一：`voice` 直接放 `data:audio/...;base64,...`、`reference_audio_base64`、`reference_audio_url`。不支持 MP3/WAV 以外格式或内置音色名。
- `xiaomi-tts-voicedesign` 支持 `optimize_text_preview: true`（此时可省略 `input`，由模型自动生成文本）。

## 本地开发与测试

要求 Node.js `>= 22`（零 npm 运行时依赖）：

```bash
npm test
```

也可以用 Magpie 自带的 Bun 运行时执行 `magpie-bun test tests/*.test.js`。所有测试使用本地模拟服务器，不访问真实云端 API。

可选配置（在 `plugin` 配置项中传入）：

- `baseUrl`：覆盖上游默认地址（Noiz 默认 `https://noiz.ai/v1`，Xiaomi 默认 `https://api.xiaomimimo.com/v1`）
- `voiceMap`：为 Noiz 扩展 `voice` 别名映射
- `ffmpegPath`：指定 ffmpeg 可执行文件路径
- `timeoutMs`：请求超时时间

## 错误处理与目录结构

- 上游 4xx 保留真实 HTTP 状态码；鉴权失败不会泄露 key（日志与响应中的 key 均做脱敏）。
- 超时、网络中断、5xx 或返回结构损坏标记为 `submission_unknown`，提醒 Magpie 请求可能已被上游受理，避免自动重试造成重复扣费。
- 目录结构：

```text
index.mjs                         # 导出 NoizProvider、XiaomiProvider
src/providers/noiz/               # Noiz 目录、登录、路由、TTS/ASR/Chat 适配
src/providers/xiaomi/             # Xiaomi 目录、登录、chat→speech 适配
src/shared/                       # 错误映射、媒体下载/base64、音频转码、SSE/JSON
tests/                            # 离线单元测试与假服务器
docs/adr/                         # 架构与免费模型取舍决策记录
```

更多设计决策见 `docs/adr/`，领域术语见 `CONTEXT.md`。配套的调用方 Skill 位于上级目录 `../TTS/Noiz/`（`noiz` 直连版与 `noiz-magpie-skill` Magpie 版）。
