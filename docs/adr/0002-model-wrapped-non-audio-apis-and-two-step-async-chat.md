# 非标准音频 API 通过协议封装模型与两步异步契约暴露

Noiz 除了标准的 TTS 与 ASR 外，还提供音效生成（`text-to-sound`）、歌词识别（`cover/recognize-lyrics`）、情绪增强（`emotion-enhance`）、声音设计（`voice-design`）、异步歌曲生成（`text-to-music`）、翻唱（`text-to-music/cover`）及声线列表查询（`voices`），而 Magpie 网关仅提供 `/v1/audio/speech`、`/v1/audio/transcriptions` 与 `/v1/chat/completions` 等标准端点且对音频检索路由强制 3 分钟超时。因此决定将 Noiz 全部 10 个能力挂在同一个 `noiz` 供应商下，按语义归入 Speech、Transcription 与 Chat 三类模型，其中耗时的音乐与翻唱能力采用 Chat 两步非阻塞 JSON 契约，声音设计默认返回精简预览摘要。

## Considered Options

- **拆分为 `noiz`（音频）与 `noiz-studio`（扩展 Chat）两个供应商**：可以减少日常聊天列表里的专用模型，但用户需要为同一套 Noiz 密钥在两个供应商下分别登录维护，心智负担更重；改为统一归入 `noiz`，不常用模型可由用户在各客户端侧按需隐藏。
- **把 `noiz-music` / `noiz-music-cover` 塞进 `/v1/audio/speech` 并服务端阻塞轮询**：歌曲与翻唱每次产出两个变体且耗时常达数分钟，会频繁撞上 Magpie 3 分钟转发超时并在客户端断连时引发重复扣费；两步非阻塞 JSON（先提交拿 `ids`/`task_id`，再查状态拿 `audio_url` 与进度）彻底规避超时与多变体单响应冲突。
- **`noiz-voice-design` 默认内联全部 base64 试听音频**：多段试听音频编码后可达数 MB，直接塞入 Chat 文本极易撑爆客户端上下文；默认只返回 `voice_id`、`features` 及每段试听的格式与字节大小，仅在显式传 `include_audio: true` 时返回原始 base64。

## Consequences

- ~~`noiz` 供应商暴露恰好 10 个模型~~（已被 `0004-free-models-only-after-credits-check.md` 取代：实测账号 credits 余额 0 且无支付方式，仅保留 `noiz-tts`、`noiz-transcribe`、`noiz-emotion-enhance`、`noiz-voices` 4 个免费可用模型）。
- 插件供应商无法在 Magpie GUI 中手动标注模型类型，因此模型命名与 `modalities` 声明必须严格遵守 Magpie 分类规则，否则会误入或漏出对应模型目录。
