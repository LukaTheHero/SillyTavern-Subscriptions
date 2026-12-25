# SillyTavern-Subscriptions — Architecture & Design Notes (v4.0.0)

This plugin unifies **Claude Pro/Max**, **ChatGPT Plus/Pro (Codex)**, and **Google Antigravity (Gemini + hosted Claude)** behind one OpenAI-compatible proxy (`127.0.0.1:8901`) and one companion SillyTavern UI panel.

## 1. Unified Router & Request Settings Channel

The provider is inferred from the model id (`lib/router.js`):
- `agy/*` and `antigravity/*` → **Gemini / Antigravity** (lets Antigravity-hosted Claude/GPT models coexist cleanly with Anthropic Claude Max in unified `/v1/models`).
- `claude*`, `opus`, `sonnet`, `haiku`, `fable`, `mythos` → **Claude** (unless the request targets `/gemini/v1` explicitly for an Antigravity-hosted model).
- `gpt*`, `*astra*`, `o1*`–`o4*`, `codex*` → **Codex**.
- `gemini*`, `models/gemini*`, `google/gemini*` → **Gemini / Antigravity**.

Per-request settings ride through SillyTavern's `custom_include_body` YAML channel:

```yaml
subscriptions:
  show_reasoning: true
  safety: { single_flight, pacing, refusal_breaker, background_policy, quota_guard }
  claude: { backend, effort, thinking, thinking_budget, identity_mode, use_resume, fast_mode, isolate_account }
  codex:  { backend, effort, service_tier, reasoning_summary, verbosity, session_continuity }
  gemini: { backend, effort, transport, session_continuity, include_hosted }
```

Requests arriving **without** a `subscriptions` (or legacy `*_subscription`) block are tagged `isBackground: true` (Connection Manager / Summarize / Smart Memory / Trackers) so the Account Safety Guard can queue/pace or block them on subscription backends.

**Non-billing safety config:** Only safety hygiene settings persist in `.runtime/safety-config.json` (never billing backends — default backend for every provider is always `subscription`).

## 2. Account Safety & Traffic Hygiene Engine (`lib/common/guard.js`)

Automated anti-abuse detectors on consumer subscriptions look for non-human signatures: concurrent bursts, sub-second rapid loops, retry storms on refusals or 429s, throwaway single-turn session floods, and stripped client headers/prompts. Every subscription turn passes through `acquireSafetySlot()`:

1. **Single-flight serialization queue** per provider (abort-aware while waiting).
2. **Human pacing** (`off` / `gentle` default 1.5 s Claude/Codex, 2.5 s Antigravity / `careful` / `strict`).
3. **Refusal circuit breaker** — refusals are never retried or rerouted, apply a 5 s cooldown, and trigger a 45 s protective pause after 3 consecutive refusals in 2 minutes.
4. **Rate-limit cooldown** — pauses immediately on upstream 429s instead of retrying in loops.
5. **Background extension guard** — `paced` (default) or `block` on subscription backends.
6. **Soft quota ceiling guard** — `warn` at 85%+, or `pause95` / `pause90` before hammering 100% hard caps.

Pure `api` backend requests bypass subscription pacing/queueing cleanly.

## 3. Multi-Turn Session Continuity & Lorebook Diffing (`lib/common/session-tracker.js`)

SillyTavern sends the full `messages[]` history on every turn. `SessionTracker` fingerprints each prior turn with rolling SHA-256 prefix hashes and diffs the leading system prompt at the paragraph level (`diffSystemPrompt`):

- **Exact continuation:** Turn *N* extends Turn *N-1*'s exact prefix and ≥65% of prior system prompt blocks remain → reuses the **same live session**, sending ONLY Turn *N*'s user message (plus any newly activated Lorebook / World Info paragraphs wrapped in `<updated_context>...</updated_context>`).
- **Rewind / edit / new chat:** Prefix mismatch or system prompt rewrite (<65% retained) → opens a clean new session and evicts/closes stale ones on LRU (`maxSessions`) or 30 min idle TTL.

## 4. Provider Internals

### Gemini / Google Antigravity (`lib/gemini/`)
- **Primary transport — Official Persistent ACP Server (`acp-server.js`):**
  - Spawns one persistent `agy acp --stdio --include-default-customizations=false --sandbox` process speaking JSON-RPC 2.0.
  - Creates real multi-turn sessions via `session/new` with official `_meta.antigravity.systemPrompt.append` (preserving Antigravity's native harness instead of stripping it with `excludeDefaultComponents: true` or writing 500 KB dynamic per-turn `agent.md` files).
  - Selects model & effort via `session/set_config_option` (`model`, `thought_level`: `low|medium|high|xhigh|max`, clamped gracefully to live supported variants).
  - Streams both `agent_message_chunk` and `agent_thought_chunk`, supports native multimodal image blocks (`{ type: 'image', mimeType, data }`), cancels cleanly via `session/cancel`, and closes cleanly via `session/close`.
  - Defence in depth: every `session/request_permission` server request is immediately declined (`reject`/`cancelled`), and any non-inert `tool_call` update cancels the turn with HTTP 502.
  - Older `agy` CLIs that exit with `unknown command "acp"` automatically fall back to legacy print mode (`runViaPrintAgy`) with a warning recommending `agy update`.
- **Live catalog & quota:** `session/new` yields `models.availableModels`, `configOptions` (`thought_level`), and `_meta.antigravity.tier` (`Google AI Ultra`, etc.). Non-Gemini hosted models are prefixed with `agy/`. Live quota comes from `agy usage --json` (`parseAgyUsageJson`), covering both `Gemini Models` and `Claude and GPT models` 5-hour and weekly buckets.

### Claude (`lib/claude/`)
- **Agent SDK `>= 0.3.358`** (bundles Claude Code `2.1.358+`).
- **Live zero-token model discovery (`models.js`):** probes `initializationResult().models` (prompt held behind a gate and aborted before any message is sent), merges live models + tier defaults + effort/thinking/fast-mode flags ahead of the static baseline, caches 30 min in memory + `.runtime/claude-models-cache.json`, and refreshes automatically on every real chat turn.
- **Native OAuth hygiene (`auth.js`, `oauth.js`, `env.js`):**
  - `isolateAccount` defaults to `false` so the official Claude Code binary manages its own login store & OAuth refresh natively (no raw token extraction from `.credentials.json`). Users who explicitly want email-stripped isolation can opt in via the panel or `ST_SUBSCRIPTIONS_CLAUDE_ISOLATE_ACCOUNT=1`.
  - Pre-prompt **Billing Guard** (`assertSubscriptionAuth`) inspects both `apiKeySource` and `tokenSource` + `apiProvider` before releasing the prompt stream so a Console key or third-party provider is never billed on `subscription`.
  - Quota defaults to passive `rate_limit_event` capture from the SDK stream (no out-of-band third-party HTTP polling of `api.anthropic.com/api/oauth/usage` unless `ST_SUBSCRIPTIONS_CLAUDE_POLL_USAGE=1`).
  - Removed undocumented `CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK=1`; capped transient non-quota 429 retries to 1 polite retry; coherent session IDs via `SessionTracker` backed by in-memory `ResumeSessionStore` so `~/.claude/projects/` is untouched.

### Codex / ChatGPT (`lib/codex/`)
- **Persistent `codex app-server`** (JSON-RPC 2.0 over stdio) with live `model/list`, `account/read`, `account/rateLimits/read`, and full `-c` roleplay isolation (`config/read` verified fail-closed).
- **Codex Desktop auto-detection (`findCodexDesktopBinary`):** automatically locates the bundled `codex.exe` inside Windows Store MSIX (`WindowsApps\OpenAI.Codex_*\app\resources\codex.exe`, with `Get-AppxPackage` fallback) and macOS `/Applications/Codex.app/Contents/Resources/codex` when no global npm `codex` is on `PATH`.
- **Persistent multi-turn thread reuse:** keeps live ephemeral threads open across matching continuations in `SessionTracker` (sending only incremental turns + Lorebook deltas) and cleanly calls `thread/unsubscribe` (never `thread/delete`) on rewind, error, stop truncation, eviction, or manual reset.
- **Effort safety:** `ultra` and `persistent` (agentic multi-agent / long-horizon modes) are always mapped down to `max` (or highest supported level).

## 5. Update Checker & Safe Claude SDK Updater (`lib/updates.js`)

Cached 6-hour check against the public npm registry for `@anthropic-ai/claude-agent-sdk` and `@openai/codex` (fails silently offline). `/updates/claude-sdk` runs `npm install @anthropic-ai/claude-agent-sdk@latest --no-audit --no-fund` inside the plugin root with fixed allowlisted arguments and single-flight locking, never interpolating user input.
