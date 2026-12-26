# 只保留免费可用的 4 个模型，移除需 credits 或已失效的 6 个模型

2026-12-26 对一个真实 Noiz 账户逐一实测后确认：`/v1/text-to-speech`、`/v1/speech-to-text`、`/v1/emotion-enhance`、`/v1/voices` 返回 200 可用；而 `/v1/text-to-sound`、`/v1/voice-design`、`/v1/text-to-music`、`/v1/text-to-music/cover`、`/v1/text-to-music/cover/recognize-lyrics` 均返回 402（Noiz 原文 `your balance is 0 (short by 900/2700)`，且账号未绑定支付方式），`/v1/guest/text-to-speech` 返回 404（上游端点已不可用）。Noiz 公开 API 没有余额查询端点，官方 OpenAPI 明确「网站的 monthly free quota 与 daily preview 不可用于 API」；用户决定不绑定支付方式、只用免费能力，因此 `noiz` 供应商只暴露 4 个免费模型：`noiz-tts`（Speech）、`noiz-transcribe`（Transcription）、`noiz-emotion-enhance` 与 `noiz-voices`（Chat），并删除其余 6 个模型的声明、处理代码与测试。

## Considered Options

- **保留 10 个模型但让不可用的 6 个继续 402/404**：Magpie 的供应商测试会不断报红叉，用户也会误以为功能可用，界面噪音大且无实际价值。
- **保留代码但默认隐藏、留开关以后开启**：当前没有可预见的 credits 充值或支付方式绑定计划，属于 YAGNI 的投机抽象；若以后需要，可从规格与历史记录中恢复实现。

## Consequences

- `noiz` 供应商的模型目录从 10 个缩减为 4 个；`docs/adr/0002` 中关于 10 个模型与两步异步 Chat 契约的部分被本决策取代（仅作历史参考）。
- `src/providers/noiz/chat.js` 中不再需要的 409 `submission_unknown` 专用分支与 `SUBMISSION_UNKNOWN_MODES.CONFLICT_409` 一并移除；TTS/ASR 的未知提交状态仍按 `GATEWAY` 模式返回 `submission_unknown`。
- 若未来该账号充值 credits 或绑定支付方式，可重新引入 `noiz-sfx`、`noiz-voice-design`、`noiz-music`、`noiz-music-cover`、`noiz-lyrics-transcribe` 五个模型；`noiz-tts-guest` 需等上游游客端点恢复后再评估。
