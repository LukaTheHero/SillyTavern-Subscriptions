# Changelog

## 4.0.0

Complete v4 overhaul focused on **100% futureproof live model auto-discovery**, **account safety & anti-flagging hygiene**, **persistent multi-turn sessions**, and a **modern tabbed UI**.

Update: restart SillyTavern (pulls plugin code), run `npm install` inside `plugins/SillyTavern-Subscriptions` (brings in `@anthropic-ai/claude-agent-sdk` `0.3.358+` / Claude Code `2.1.358+`), update the UI extension in **Extensions → Manage extensions**, and restart + hard-refresh. Run `agy update` for Antigravity ACP persistent sessions & live quotas.

**Account Safety & Anti-Flagging Overhaul**
- **Antigravity moved to official persistent `agy acp --stdio`:** replaces per-turn throwaway `agy -p` subprocesses, dynamic 500 KB per-turn hidden `agent.md` dumps, and `excludeDefaultComponents: true` harness stripping. Maintains real multi-turn Antigravity sessions (`session/new` → incremental `session/prompt` → graceful `session/cancel` / `session/close`) using official `_meta.antigravity.systemPrompt.append`, with automatic fallback to legacy print mode if an older `agy` CLI lacks ACP.
- **Lorebook / World Info Paragraph Diffing (`SessionTracker`):** keeps the same live Antigravity ACP session or Codex `app-server` thread open when SillyTavern Lorebook / World Info entries trigger mid-chat, sending only newly activated context paragraphs instead of tearing down and re-dumping full history.
- **Account Safety Guard (`lib/common/guard.js`):** per-provider single-flight serialization queue, configurable human pacing (`Off` / `Gentle` default / `Careful` / `Strict`), refusal circuit breaker (no retries, 5 s cooldown, 45 s pause after 3 consecutive refusals in 2 min), rate-limit cooldown, background/quiet extension guard (`Queue & pace` or `Block on subscriptions`), and soft quota ceiling guard (`Warn` / `Pause 95%` / `Pause 90%`).
- **Claude OAuth & Transport Hygiene:** uses native Claude Code CLI credential management by default (no raw token extraction from `.credentials.json` unless opted into *Strict email isolation*), passive `rate_limit_event` quota capture instead of raw third-party HTTP polling of Anthropic's OAuth usage endpoint, removed the undocumented `CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK` bypass flag, capped transient 429 retries to 1 polite retry (no retry storms), and added coherent per-chat session IDs while keeping `~/.claude/projects/` untouched via an in-memory session store.
- **Codex Persistent Multi-Turn Threads:** reuses live `codex app-server` threads across turns and cleanly unsubscribes on rewind, error, or reset.

**Futureproof Auto-Discovery & Latest Models**
- **Claude live model auto-discovery:** zero-token discovery from `initializationResult().models` (cached 30 min in memory + disk) — supports **Opus 5.6**, **Fable 5.2**, **Sonnet 5.6**, **Haiku 5.5**, and future releases automatically. Upgraded bundled Agent SDK to `0.3.358` (Claude Code `2.1.358`).
- **Codex latest models & Desktop binary auto-detection:** live `model/list` supporting **GPT-6.3 Astra**, **GPT-6.2**, **GPT-6.1**, **GPT-6**; maps both `ultra` and `persistent` agentic efforts safely down to `max`; auto-detects **Codex Desktop** app binaries on Windows (Microsoft Store MSIX `WindowsApps\OpenAI.Codex_*`) and macOS (`/Applications/Codex.app`).
- **Gemini / Antigravity latest models, XHigh & Hosted Models:** live ACP catalog discovery supporting **Gemini 4 Neon / Carbon / Helium / Hydrogen** (`low`, `medium`, `high`, `xhigh`, `max` with graceful clamping on model switches), **Orchestrator**, native multimodal **image input**, streamed **reasoning/thoughts**, live **Antigravity quota meters** (`agy usage --json` covering both Gemini and Claude/GPT pools), and **Antigravity-hosted third-party models** exposed cleanly as `agy/*` (`agy/claude-opus-5-5-*`, `agy/claude-sonnet-5-5-*`) without colliding with Claude Max.
- **Built-in Update Checker & One-Click Claude SDK Updater:** cached npm registry check (`/updates`) + safe allowlisted `/updates/claude-sdk` endpoint so users can update the bundled Claude Agent SDK directly from the panel.

**Modern UI Overhaul**
- Rebuilt `index.js` & `style.css` into a clean 4-tab interface (**Overview** · **Providers** · **Safety** · **Advanced**) with accessible keyboard navigation, container-query responsive cards, theme-safe `color-mix()` surfaces, forced-colors / reduced-motion support, live quota meters for all 3 providers, live discovered model inspector, active session telemetry, and one-click Reset Sessions / Clear Cooldowns / Update Claude SDK controls.

---

## 3.1.0

Update: restart SillyTavern (it pulls the code), then run `npm install` inside
`plugins/SillyTavern-Subscriptions` once and restart again. The panel updates
through Extensions → Manage extensions. Gemini now needs agy 1.2.11+
(`agy update`); keep the Codex CLI current (`npm i -g @openai/codex@latest`).

**New**
- Claude Opus 5.5, Sonnet 5.5 and Sonnet 5 (bundled Claude Code CLI 2.1.285).
- Fable, Opus 4.7+ and Sonnet 5+ use their full 1M context without a separate "(1M context)" entry; old saved `[1m]` ids keep working.
- Codex verbosity setting (default medium). Codex effort "Auto" now sends the model's own default instead of inheriting the coding effort from your Codex config (which could be xhigh/ultra).
- Status panel shows the Claude CLI version, readiness per selected backend, per-model weekly caps and Extra Usage in real currency.

**Fixed**
- Stop / swipe / regenerate now really cancels the generation on all three providers (it used to run to the end and use quota).
- Impersonate, quiet prompts (Summarize, captions, /gen), group nudges and Author's Note depth no longer turn into "continue the last message".
- Continue shows the model its own message instead of a fake "No response requested." turn.
- Claude replies stop at SillyTavern's max response length (finish reason "length") instead of the CLI quietly generating up to four times as much.
- Claude no longer sees your account email or git status, runs from a plugin-owned folder, and never reads `@file` text in a chat from disk.
- Codex roleplay turns no longer get a shell or web search, and your AGENTS.md, skills and environment details stay out of the prompt.
- Gemini turns run a tool-less plugin agent: your GEMINI.md, skills, rules, hooks and MCP servers no longer reach the model.
- A refused or rerouted reply is always an error — no silent retry and no answer from another model (Claude, Codex and Gemini).
- "Subscription only" never bills a key: Claude checks the CLI's credential before every request (a stored Console key or another provider is refused), Codex refuses an API-key login or a relay base URL, Gemini refuses an agy set up for API-key billing, and Claude Auto no longer switches to the key just because one exists.
- The shared Custom API key field is never sent to the wrong vendor (an `sk-ant-` key never reaches OpenAI, and so on).
- Non-streaming errors now show the plugin's message in SillyTavern instead of just "Bad Request".
- Connect no longer overwrites your saved Custom API key.
- Panel settings survive JSON or list-style Include Body text.
- Prefill echo stripping works for `*action*` and `"dialogue"` prefills and no longer eats words after short prefills.
- Error classifiers no longer mistake numbers in messages for HTTP 429/401.
- The listener rejects DNS-rebinding requests, and needs a token if bound beyond localhost.
- SillyTavern shutdown no longer waits for running generations.
