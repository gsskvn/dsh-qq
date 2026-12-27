# Changelog

All notable changes to `@gsskvn/dsh-qq` are documented in this file.

## 0.1.1 — 2026-12-27

### Added
- **In-Panel Credentials Management**: Added an encrypted **QQ 机器人账号凭据（AppID / AppSecret）** form card inside Control Center → 「状态与凭据」 backed by CSRF-hardened `GET/POST /plugins/dsh-qq/api/credentials` endpoints (total 16 routes: `9 GET` + `7 POST`).
  - Writes directly to DSH's encrypted `credentials` store via optional `@deepseek-ai/dsh-credentials` wrapping (zero plaintext in config files or logs).
  - Supports partial updates, masked status display, password visibility toggle, two-step clear confirmation, unconfigured top callout banner, read-only connectivity probe, and live auto-reconnect without restarting DSH.
- **DSH 0.4.x & Node 24 Compatibility**:
  - Widened `engines.dsh` to `>=0.3.0-rc.1 <0.5.0-0` to support both DSH 0.3.x and DSH 0.4.x.
  - Expanded GitHub Actions CI matrix to Node `[22, 24]` and verified **114/114** passing tests on DSH `0.4.0-rc.1`'s bundled Node `v24.22.3`.
  - Updated README, SPEC, banner, and interactive GitHub Pages showcase (including the new 「状态与凭据」 tab).

## 0.1.0 — 2026-12-27

Initial public release of `@gsskvn/dsh-qq`, a clean-room, zero-dependency QQ Official Bot plugin for **DeepSeek Harness (DSH 0.3.x)**.

### Core Architecture
- Multi-instance singleton hub (`ctx.qq`) with per-AppID WebSocket mutex and fail-soft extension hooks (`registerFeature`, `registerCommand`, `registerInboundTransformer`, `registerOutboundFilter`, `registerTtsProvider`, `registerStorageProvider`, `registerRestartProvider`, `registerDashboardSection`, and `push`).
- Explicit instance modes with differentiated prompt & memory tones: `companion`（陪伴）, `mirror`（活会话镜像 / borrowed live web session）, and `assistant`（工作助手）.
- Isolated DSH credential namespaces (`DSH_QQ_<INSTANCE>_APP_ID` / `_APP_SECRET`) with live reload on `credentials/updated`.
- Decoupled safe session IDs (`qq-<instance>-<hash12>-g<gen>`) and two-level `TurnRegistry` turn-ID binding so overlapping QQ turns never hijack web turns or cross-route replies.
- Strict Cordis 4 compatibility (`getService` safe lookup, Standard Schema v1 `Config`, optional services kept out of top-level `inject`).

### Control Center UI
- Monochrome outline sidebar icon and multi-surface UI mounting (`sidebar.panellist`, `main`, `settings.section`, `plugins.bundle.config`) using only `slots` and `locale`.
- **7 tabs**:
  - **功能开关**（18 hot-applied toggles & sliders persisted to `_功能开关.json`, including `kaomojiEnabled`, `kaomojiChance`, and `stickerChance` with a single-roll mutually exclusive scheduler and live ratio preview bar）
  - **人设设定**（per-instance toggle, `companion` / `assistant` / `mirror` role selector, starter templates, live char/byte counter, hot-applied `_人设设定.json`, default OFF）
  - **状态与凭据**（live status & read-only probe）
  - **记忆浏览**（with manual append-only backup button）
  - **体检诊断**
  - **图库与白名单**
  - **快捷工具**（0-quota HTML5 `<audio>` voice preview + quick message/file push）
- 14 CSRF-hardened HTTP API endpoints (`8 GET` + `6 POST`) enforcing same-origin/loopback and `application/json` checks.

### Privacy & Memory
- Built-in **Privacy Mode** switch (`/隐私 [开|关]`) separating per-user private memories (`_私聊记忆.md` / `_私聊记忆_<sha256_12>.md`) from group/channel contexts.
- Unified or per-chat `AGENTS.md`, owner-only `_共享记忆.md` with gender-neutral mode-aware anti-leak headers, append-only `_记忆归档/` snapshots, and `injectMainInPrompt: false` support to prevent duplicate injection.
- Hard guardrails protecting borrowed live web sessions (`contextRotateKb = 0`, `processingTimeoutMs = 0`, locked memory toggles).

### Multimodal, Voice & Files
- Zero third-party npm runtime dependencies: GIF87a/89a LZW frame decoding and Edge-TTS WebSocket client are built in; cloud TTS API keys and external meme-pack directories are optional configurations.
- SSRF-hardened image/file intake (HTTPS-only allowlisted Tencent media suffixes, IP/redirect blocking, magic-byte sniffing, Windows reserved filename sanitization) with native DSH `attachments.saveImages` storage.
- Forwarded chat record parsing (`message_type === 102` and `[群聊的聊天记录]`), cross-turn quote snapshots, and sticker/meme libraries (`qq_meme` + `qq_send_file` multi-root symlink/hardlink-guarded tool).
- 4-tier fail-soft TTS fallback chain (`minimax → xiaomi → local → edge`), inbound ASR, and mandatory plain-text fallback whenever voice is skipped or fails.
- Optional NetEase Cloud Music link parser with LRC stripping, translation, and hot comments.

### Security, Ops & Testing
- Fail-closed ACL with sliding-window rate limiting, QQ inline approval keyboard bridge, host-intercepted slash commands, and safe old-session disk cleanup.
- Configurable `ops.logs.sayLogFile` (default `_回复记录.jsonl`, sanitized via `basename`).
- Unified outbound sanitizer stripping internal tags, unclosed memory tags, self-talk drafts, internal codes, markdown decorations, and optional kaomoji filtering without touching normal parentheses, code, or math.
- Zero-dependency offline diagnostics CLI (`scripts/doctor.mjs`), privacy scanner (`scripts/check-privacy.mjs`), GitHub Actions CI, and **110 passing behavioral unit/integration tests**.
