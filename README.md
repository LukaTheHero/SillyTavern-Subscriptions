# SillyTavern — Subscriptions (Claude Max · Codex · Gemini)

Use the AI subscriptions you already pay for inside SillyTavern — **Claude Pro/Max**, **ChatGPT Plus/Pro (Codex)**, and **Google Antigravity (Gemini + hosted Claude)** — through one server plugin and one modern tabbed panel, instead of paying per token. Each provider also has an opt-in pay-per-token **API** backend (your own vendor key or any compatible endpoint via a base URL) when a subscription window runs out.

v4.0.0 is a full architectural, model-discovery, account-safety, and UI overhaul:

- **100% Live Auto-Discovery on All 3 Providers** — new models released by Anthropic, OpenAI, or Google appear automatically without waiting for a plugin release.
- **Persistent Multi-Turn Sessions & Account Safety Guardrails** — Antigravity now runs over the official persistent **`agy acp --stdio`** protocol (and Codex reuses live `app-server` threads) so SillyTavern chats behave like normal interactive chats instead of throwaway per-turn headless CLI bursts, backed by a single-flight queue, gentle human pacing, refusal circuit breaker, background-extension guard, and soft quota ceiling.
- **Modern 4-Tab Panel** (`Overview` · `Providers` · `Safety` · `Advanced`) with live quota meters for **all three providers** (Claude, Codex, and Antigravity), live discovered model inspector, active session telemetry, and a one-click Claude SDK updater.

<p align="center">
  <img src="docs/images/panel-1.png" width="49%" alt="The Subscriptions panel in SillyTavern">
  <img src="docs/images/panel-2.png" width="49%" alt="Status and quota view across Claude, Codex and Antigravity">
</p>

## Quick start

1. **Server plugin** — from your SillyTavern folder (the one containing `server.js`):

   ```bash
   node plugins.js install https://github.com/LukaTheHero/SillyTavern-Subscriptions
   cd plugins/SillyTavern-Subscriptions
   npm install
   ```

2. **UI Panel** — in SillyTavern, go to **Extensions → Install extension** and paste the same URL (gives you built-in Update / Delete buttons). The extension dialog only installs the UI half — step 1 is still required for the server plugin.
3. **Sign in** to whichever providers you use, as the same OS user that runs SillyTavern:
   - Claude: `claude auth login`
   - Codex: `codex login` (or sign in via Codex Desktop — auto-detected on Windows & macOS)
   - Antigravity / Gemini: run `agy` once and complete browser sign-in
4. **Restart SillyTavern**, hard-refresh (`Ctrl+F5`), open **Extensions → Subscriptions**, click **Connect**, pick a model, and chat.

**Updating from 3.x → 4.0.0:**
SillyTavern pulls plugin git updates on restart, but never runs `npm install`. After updating:
1. Run `npm install` inside `plugins/SillyTavern-Subscriptions` (updates the bundled Claude Agent SDK to `0.3.358+` / Claude Code `2.1.358+` for Opus 5.6, Fable 5.2, Sonnet 5.6, and Haiku 5.5 — or click **Update Claude SDK** inside the v4 panel after restarting).
2. Update your CLIs if needed: `agy update` (recommended for official `agy acp` persistent sessions, live quota, and Gemini 4 XHigh) and `npm i -g @openai/codex@latest` (or update Codex Desktop).
3. Update the UI extension in **Extensions → Manage extensions**, restart SillyTavern, and hard-refresh.

Details and full changelog: [CHANGELOG.md](CHANGELOG.md). Architecture notes: [docs/DESIGN.md](docs/DESIGN.md).

## What's new in v4.0.0

- **Zero-hardcode live model discovery across all 3 providers:**
  - **Claude:** Zero-token live discovery from the installed Agent SDK (`initializationResult().models`), automatically supporting **Opus 5.6**, **Fable 5.2**, **Sonnet 5.6**, **Haiku 5.5**, and future releases with their real effort levels, thinking capabilities, and fast-mode eligibility.
  - **Codex / ChatGPT:** Live `model/list` via `codex app-server` — supports **GPT-6.3 Astra**, **GPT-6.2 Astra/Sol**, **GPT-6.1 Terra/Sol**, **GPT-6**, and future models, automatically mapping agentic-only efforts (`ultra`, `persistent`) safely down to `max`. Also auto-detects the **Codex Desktop** app binary on Windows (Microsoft Store MSIX) and macOS (`/Applications/Codex.app`) even when `codex` is not installed globally via npm.
  - **Gemini / Google Antigravity:** Live discovery from `agy acp` (with `agy models` fallback) — supports **Gemini 4 Neon**, **Carbon**, **Helium**, **Hydrogen**, **Orchestrator**, `low` / `medium` / `high` / `xhigh` / `max` thought levels (gracefully clamped when switching models), plus **Antigravity-hosted third-party models** (`agy/claude-opus-5-5-*`, `agy/claude-sonnet-5-5-*`) cleanly prefixed with `agy/` so they never collide with your Claude Max subscription.
- **Official Persistent Sessions (Massive Safety & Cache Upgrade):**
  - **Antigravity ACP (`agy acp --stdio`):** Replaces per-turn throwaway `agy -p` subprocesses and 500 KB dynamic `agent.md` dumps. Keeps one persistent Antigravity server and reuses the **same live Antigravity conversation** across turns (`session/new` → incremental `session/prompt` → graceful `session/cancel` / `session/close`), using official `_meta.antigravity.systemPrompt.append`, native **Lorebook / World Info paragraph diffing** (so activating a Lorebook entry injects only the new paragraph without restarting the session), **native image input** (`promptCapabilities.image`), **live reasoning/thought streaming**, and **live Antigravity quota meters** (`agy usage --json`). Older `agy` builds without ACP automatically fall back to legacy print mode cleanly.
  - **Codex Persistent Threads:** Reuses the same live `codex app-server` thread across turns (sending only the incremental user turn + Lorebook deltas) and cleanly unsubscribes on rewind, error, or reset.
  - **Claude Coherent Session Hygiene:** Uses native Claude Code OAuth storage & refresh by default (no raw token extraction from `.credentials.json`, no external third-party HTTP polling of Anthropic's OAuth usage endpoint, and removed undocumented `CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK` bypass flag), while keeping the pre-prompt **Billing Guard**, coherent per-chat session IDs, and an in-memory session store so `~/.claude/projects/` is never polluted.
- **Account Safety & Traffic Hygiene Engine (`Safety` tab):**
  - **Single-flight serialization queue** per provider on subscriptions (prevents parallel request bursts from extensions or rapid swipes).
  - **Configurable human pacing** (`Off` / `Gentle` default / `Careful` / `Strict`) spacing consecutive subscription turns naturally.
  - **Refusal circuit breaker** — refusals are never retried or rerouted, enforce a short cooldown, and pause for 45 s after 3 consecutive refusals in 2 minutes so rapid regeneration never looks like automated safety probing.
  - **Rate-limit cooldown** — respects upstream 429s immediately instead of hammering retries.
  - **Background / quiet extension guard** — detects SillyTavern background extension traffic (Connection Manager, Summarize, Smart Memory, Trackers) and lets you either **queue & pace** them or **block them on subscriptions** entirely.
  - **Soft quota ceiling guard** — warn at 85%+, or optionally pause automatically at 90% or 95% before slamming repeatedly into hard 100% limits.
- **Subscription-only by default & Roleplay Isolation:**
  - Nothing but your subscription logins is ever billed unless you explicitly choose *Auto* or *API key only*.
  - Tools, MCP servers, host skills/rules, and silent model substitutions remain disabled / blocked on every provider.

> **Important honesty note on consumer subscriptions:** v4 removes the synthetic proxy signatures (throwaway per-turn sessions, hidden system-prompt stripping, raw OAuth polling, retry storms, and concurrent bursts) that trigger automated anti-abuse classifiers. However, using any consumer subscription outside its first-party UI is always subject to the provider's Terms of Service. If you want zero ToS risk, use each provider's **API** backend with a pay-per-token API key.

## Prerequisites

On the machine running SillyTavern (same OS user as `server.js`):

| Provider | Install | Sign in |
| --- | --- | --- |
| Claude | Bundled inside the plugin's `@anthropic-ai/claude-agent-sdk` | `claude auth login` (macOS / headless: `claude setup-token` → `CLAUDE_CODE_OAUTH_TOKEN`). No global `claude`? Use `node_modules/@anthropic-ai/claude-agent-sdk-<platform>-<arch>/claude auth login` |
| Codex | **Codex Desktop** app (Windows Store / macOS) *or* `npm i -g @openai/codex@latest` | Sign in to Codex Desktop, or run `codex login` with your ChatGPT account |
| Gemini / Antigravity | Antigravity CLI from https://antigravity.google/cli (`agy update` for ACP + live quota) | Run `agy` once and complete Google sign-in |

You only need the providers you actually use. SillyTavern `config.yaml` must have `enableServerPlugins: true`.

## Install

The repository contains both the **server plugin** and the **"Subscriptions" UI extension** (`manifest.json` at the repo root).

1. **Server plugin** (in your SillyTavern directory):
   ```bash
   node plugins.js install https://github.com/LukaTheHero/SillyTavern-Subscriptions
   cd plugins/SillyTavern-Subscriptions
   npm install
   ```
   (Linux/macOS/Termux: `bash plugins/SillyTavern-Subscriptions/install.sh` runs `npm install` and prints a doctor report.)
2. **UI Panel** — in SillyTavern: **Extensions → Install extension**, paste:
   ```
   https://github.com/LukaTheHero/SillyTavern-Subscriptions
   ```
   (If skipped, the server plugin auto-installs a copy into `third-party/SillyTavern-Subscriptions-UI` and automatically retires it if you later install via the dialog.)
3. **Migrating from legacy separate plugins:** remove `plugins/SillyTavern-ClaudeSubscription` (same port `8901`) and remove the old separate UI panels in **Manage extensions**. Settings migrate automatically on first load.

Restart SillyTavern and hard-refresh (`Ctrl+F5`).

## Panel reference

| Tab | Controls | Notes |
| --- | --- | --- |
| **Overview** | Connect / Scope / Show reasoning / Live Status & Quotas / Live Models / Updates | One-click Connect sets Custom (OpenAI-compatible) URL without touching your saved Custom API key. Live quota bars cover **Claude**, **Codex**, and **Antigravity** (both Gemini and Claude/GPT pools). Expand **Live discovered models** to inspect all auto-detected models, or click **Update Claude SDK** when an update banner appears. |
| **Providers → Claude** | Backend, Effort (`low…max`), Thinking (`adaptive/on/off`), Session resume, Identity mode, Fast mode (Extra Usage), Strict email isolation | Default backend is **Subscription only** with native CLI OAuth hygiene (`Strict email isolation` is opt-in). |
| **Providers → Codex** | Backend, Effort (`low…max`), Verbosity, Service tier, Reasoning summary, Persistent multi-turn threads | Auto effort uses each model's own default (never coding `config.toml` settings). `ultra` and `persistent` are mapped safely down to `max`. |
| **Providers → Gemini / Antigravity** | Backend, Effort (`low…max` including `xhigh`), Transport (`ACP persistent` default / `Legacy print`), Persistent multi-turn sessions, Include Antigravity-hosted models (`agy/*`) | ACP streams thoughts + supports native images + preserves persistent sessions seamlessly across SillyTavern turns and Lorebook triggers. |
| **Safety** | Single-flight queue, Pacing (`Off`/`Gentle`/`Careful`/`Strict`), Refusal circuit breaker, Background/extension requests (`Queue & pace` / `Block on subscriptions`), Soft quota guard (`Off`/`Warn`/`Pause 95%`/`Pause 90%`), Live telemetry, **Reset active sessions**, **Clear safety cooldowns** | Policy persists locally in `.runtime/safety-config.json` so background requests without the panel block still obey your safety policy (never alters billing backends). |
| **Advanced** | Listener base URL, Enable toggle, Reset settings, Deep diagnostics | Change listener base URL if you override `ST_SUBSCRIPTIONS_PORT`. |

Leave SillyTavern's built-in **Reasoning Effort** dropdown on *Auto* so the Subscriptions panel controls effort cleanly. Enable **Request model reasoning** in SillyTavern's AI Response Configuration to see streamed thoughts in ST's native reasoning box.

## Endpoints

| Method | URL | Purpose |
| --- | --- | --- |
| `GET` | `http://127.0.0.1:8901/status` (`?deep=1`) | Health, active sessions, ACP/app-server state, safety telemetry |
| `GET` | `http://127.0.0.1:8901/v1/models` (`?refresh=1`) | Unified live model list across usable providers |
| `GET` | `http://127.0.0.1:8901/{claude,codex,gemini}/v1/models` | Single-provider model list |
| `GET` | `http://127.0.0.1:8901/v1/usage/quota` | Live quotas for Claude, Codex, and Antigravity |
| `GET/POST` | `http://127.0.0.1:8901/safety` | Read or update Account Safety Guard policy & telemetry |
| `POST` | `http://127.0.0.1:8901/sessions/reset` | Close & clear active persistent sessions (`{ provider?: ... }`) |
| `GET` | `http://127.0.0.1:8901/updates` | Cached npm/CLI update status (`?force=1`) |
| `POST` | `http://127.0.0.1:8901/updates/claude-sdk` | Safe allowlisted `@anthropic-ai/claude-agent-sdk@latest` updater |
| `POST` | `http://127.0.0.1:8901/v1/chat/completions` | OpenAI-compatible streaming/non-streaming chat, auto-routed by model id |
| `POST` | `http://127.0.0.1:8901/{provider}/v1/chat/completions` | Chat with explicit provider scope |

Same-origin equivalents (`/status`, `/quota`, `/models`, `/safety`, `/updates`, `/sessions/reset`, `/updates/claude-sdk`) are also mounted under `/api/plugins/subscriptions/*` so accessing SillyTavern from a phone or LAN browser works seamlessly.

**Access control:** The listener validates `Host` against loopback (`localhost`, `127.0.0.1`, `[::1]`) to block DNS-rebinding attacks. If you bind beyond loopback, `ST_SUBSCRIPTIONS_TOKEN` is mandatory (`X-Subscriptions-Token` header).

## Environment overrides

| Variable | Default | Purpose |
| --- | --- | --- |
| `ST_SUBSCRIPTIONS_PORT` / `_HOST` | `8901` / `127.0.0.1` | Standalone listener address |
| `ST_SUBSCRIPTIONS_TOKEN` | – | Required when `_HOST` is non-loopback |
| `ST_SUBSCRIPTIONS_ALLOWED_HOSTS` | – | Extra accepted `Host` names on loopback (comma-separated) |
| `ST_SUBSCRIPTIONS_NO_UI_INSTALL` | – | `1` skips UI auto-install |
| `ST_SUBSCRIPTIONS_LIST_ALL_MODELS` | – | `1` lists every provider's models even when unavailable here |
| `ST_SUBSCRIPTIONS_PACING` | `gentle` | Safety pacing override (`off`, `gentle`, `careful`, `strict`) |
| `ST_SUBSCRIPTIONS_BLOCK_BACKGROUND` | `0` | `1` blocks background extension requests on subscriptions |
| `ST_SUBSCRIPTIONS_CLAUDE_PATH` | – | Explicit `claude` binary path |
| `ST_SUBSCRIPTIONS_CLAUDE_USE_RESUME` | `1` | `0` forces transcript folding |
| `ST_SUBSCRIPTIONS_CLAUDE_MAX_TURNS` | `1` | SDK `maxTurns` override |
| `ST_SUBSCRIPTIONS_CLAUDE_ISOLATE_ACCOUNT` | `0` | `1` opts into strict email-stripping token isolation |
| `ST_SUBSCRIPTIONS_CLAUDE_POLL_USAGE` | `0` | `1` opts into legacy direct HTTP usage polling (default uses passive `rate_limit_event`) |
| `ST_SUBSCRIPTIONS_CLAUDE_API_KEY` / `_BASE_URL` | – | Claude API backend credentials |
| `ST_SUBSCRIPTIONS_CODEX_PATH` | – | Explicit `codex` executable (otherwise finds PATH, npm, or Codex Desktop automatically) |
| `ST_SUBSCRIPTIONS_CODEX_HOME` | CLI default | Custom `CODEX_HOME` directory |
| `ST_SUBSCRIPTIONS_CODEX_API_KEY` / `_BASE_URL` | – | Codex API backend credentials |
| `ST_SUBSCRIPTIONS_AGY_PATH` | – | Explicit `agy` executable |
| `ST_SUBSCRIPTIONS_AGY_SANDBOX` | `1` | `0` runs `agy` without `--sandbox` |
| `ST_SUBSCRIPTIONS_AGY_ACP_INIT_TIMEOUT_MS` | `15000` | ACP server startup timeout |
| `ST_SUBSCRIPTIONS_AGY_TIMEOUT_MS` / `_FIRST_OUTPUT_MS` / `_IDLE_MS` | `600000` / `240000` / `120000` | Legacy print-mode `agy` watchdogs |
| `ST_SUBSCRIPTIONS_GEMINI_API_KEY` / `_BASE_URL` | – | Gemini API backend credentials |

Vendor variables (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GEMINI_BASE_URL`) are also detected automatically for the **API** backends.

## Troubleshooting

- **`npm run doctor`** (or **`npm run doctor -- --deep`**) inside `plugins/SillyTavern-Subscriptions` prints full diagnostics for all three providers, live model discovery sources, ACP/app-server health, quotas, and safety policy.
- **Safety cooldown active / Background request blocked** — check **Extensions → Subscriptions → Safety** to adjust pacing, allow queued background requests, or click **Clear safety cooldowns**.
- **Claude CLI too old for a new model** — open the Subscriptions panel and click **Update Claude SDK** (or run `npm install` in `plugins/SillyTavern-Subscriptions`), then restart SillyTavern.
- **Antigravity falling back to print mode** — run `agy update` so your Antigravity CLI supports `agy acp --stdio` persistent sessions, native image input, thought streaming, and live quota.
- **Codex `AGENTS.md` refusal** — Codex injects global `~/.codex/AGENTS.md` unconditionally. Point `ST_SUBSCRIPTIONS_CODEX_HOME` at a clean dedicated folder and run `CODEX_HOME=<dir> codex login` once, or clear that file.
- **Termux (Android)** — Claude Code does not ship an Android binary; use `proot-distro` (Debian/Ubuntu) for full 3-provider support.

## Development

```bash
npm test                                  # 210 unit tests
npm run doctor -- --deep                  # live local environment diagnostics
node test/integration.js                  # standalone listener test on :8911
LIVE=1 PORT=8911 node test/integration.js # + live smoke chat per ready provider
```

## License

[GNU AGPL v3.0 or later](LICENSE).
