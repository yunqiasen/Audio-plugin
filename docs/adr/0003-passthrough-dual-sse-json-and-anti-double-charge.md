# 供应商 passthrough、Chat 双模响应与防重复扣费保护

Magpie 插件账号默认启用流式转发，在跨协议翻译或非 `passthrough` 模式下会把 `/v1/chat/completions` 的 `stream: false` 强改写为 `stream: true` 且要求返回 SSE（返回普通 JSON 会报 502），同时 Chat 路由在遇到 5xx/超时时会自动原地重试最多 2 次并等待重试窗口；此外，原 `TTS/noiz` CLI 在缺少声线时会自动下载公开参考音上传克隆。因此决定：`noiz` 供应商开启 `passthrough: true` 且所有 Chat 包装模型同时支持 SSE 与 JSON 响应；对非幂等计费 POST 遇到上游超时或 5xx 未知状态时，Chat 路由返回 `409`（`code: "submission_unknown"`）阻断盲重试；TTS 严格禁止静默回退到公开参考音克隆。

## Considered Options

- **仅返回普通 JSON、不输出 SSE**：直调 `/v1/chat/completions` 且开启 `passthrough: true` 时可行，但一旦请求经过 `/v1/messages`、`/v1/responses` 或开启脱敏触发 Magpie 翻译路径，Magpie 会以 502 `did not stream` 直接拒绝响应。
- **透传上游 `502`/`504` 给 Magpie Chat 路由**：会触发 Magpie 的 `retryable` 判定导致原地自动重试，对按次扣除较高 credits 的 `voice-design`、`text-to-music`、`cover` 提交造成重复扣费风险。
- **沿用本地 `TTS/noiz` CLI 的默认公开参考音克隆回退**：调用方漏传或错传 `voice` 时会在无感知情况下下载外部音频上传克隆并产生额外计费；改为内置 OpenAI 声线名默认映射表 + 非空未知值原样作 `voice_id` 透传 + 缺声线且无参考音时直接 400 拒绝。

## Consequences

- 直调 `/v1/chat/completions` 可透传自定义顶层字段并拿到标准 JSON，跨协议或流式调用也能无缝收到合规 SSE，不会触发 502。
- Chat 包装的非幂等提交在发生未知超时/5xx 时立刻以 `409`（`submission_unknown`）中止并提示先核对上游结果，避免自动重提扣费；多账号场景下 `/v1/audio/*` 路由本身遇到错误仍会被 Magpie 切往下一个账号，因此文档与使用说明需明确提示用户按需控制多账号启用数量。
