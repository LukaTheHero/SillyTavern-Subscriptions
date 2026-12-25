// ──────────────────────────────────────────────
// Google Antigravity ACP Server client (JSON-RPC 2.0 over stdio)
// ──────────────────────────────────────────────
//
// `agy acp --stdio` is Antigravity's official Agent Client Protocol server —
// the same protocol editors and IDEs speak to Antigravity. Using it gives us:
//   • ONE persistent process instead of cold-spawning headless `agy -p` on
//     every single message;
//   • REAL multi-turn sessions (`session/new` → incremental `session/prompt` →
//     `session/close` / `session/fork`), eliminating 1-turn throwaway
//     conversation spam and redundant full-history Turn-1 token dumps;
//   • Official `_meta.antigravity.systemPrompt.append` instead of stripping
//     Antigravity's default harness (`excludeDefaultComponents: true`) or
//     writing dynamic 500 KB per-turn hidden agent.md files;
//   • Live model & effort discovery directly from `session/new` (`models`,
//     `configOptions`, `_meta.antigravity.tier`);
//   • Native multimodal image prompts (`promptCapabilities.image: true`);
//   • Graceful `session/cancel` instead of hard-killing the process tree;
//   • Strict client-side tool denial (`mode: default`, `--sandbox`,
//     `mcpServers: []`, `--include-default-customizations=false`, and every
//     `session/request_permission` immediately declined).

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';

import { agyLaunchSpec, buildAgyEnv, chatWorkspace } from './agy.js';
import { pluginVersion } from '../status.js';
import { envFlag, envInt } from '../common/platform.js';
import { onAbort, abortError } from '../common/abort.js';

const TAG = '[subscriptions/gemini-acp]';
const INIT_TIMEOUT_MS = envInt('ST_SUBSCRIPTIONS_AGY_ACP_INIT_TIMEOUT_MS', 15_000) || 15_000;
const REQUEST_TIMEOUT_MS = 45_000;
const PROMPT_FIRST_OUTPUT_MS = 240_000;
const PROMPT_IDLE_MS = 120_000;
const PROMPT_DEADLINE_MS = 10 * 60 * 1000;
const CANCEL_GRACE_MS = 3000;

/** Classify ACP JSON-RPC error messages into HTTP statuses + refusal/rate-limit flags. */
export function classifyAcpError(err) {
    const raw = err instanceof Error ? err.message : String(err ?? 'Antigravity ACP error');
    const dataMsg = typeof err?.data === 'string' ? err.data : (err?.data?.message ?? err?.data?.details ?? '');
    const full = dataMsg ? `${raw} (${dataMsg})` : raw;
    const lower = full.toLowerCase();

    if (/blocked by content safety|safety filter|prohibited content|recitation|safety refusal|content policy/.test(lower)) {
        return Object.assign(new Error(`Antigravity refused this request: ${full} — it was NOT retried or moved to another model.`), {
            httpStatus: 422, refusal: true, noRetry: true,
        });
    }
    if (/resource_exhausted|quota|rate[ _-]?limit|429|too many requests/.test(lower)) {
        return Object.assign(new Error(`Antigravity rate/quota limit reached: ${full}`), {
            httpStatus: 429, rateLimited: true, noRetry: true,
        });
    }
    if (/unauthenticated|not logged in|login required|401|auth/.test(lower)) {
        return Object.assign(new Error(`Antigravity sign-in required: ${full}. Run \`agy\` once on the SillyTavern host to sign in.`), {
            httpStatus: 401, noRetry: true,
        });
    }
    if (/permission_denied|403|suspended|disabled/.test(lower)) {
        return Object.assign(new Error(`Antigravity access denied (403): ${full}`), {
            httpStatus: 403, noRetry: true,
        });
    }
    if (/invalid.*model|unknown model|not recognized/.test(lower)) {
        return Object.assign(new Error(`Antigravity model error: ${full}`), {
            httpStatus: 400, noRetry: true,
        });
    }
    return Object.assign(new Error(`Antigravity ACP error: ${full}`), { httpStatus: 502 });
}

export class AntigravityAcpServer extends EventEmitter {
    #proc = null;
    #nextId = 1;
    #pending = new Map();
    #starting = null;
    #sessionListeners = new Map();
    #stderrTail = '';
    #allowApiKey = false;

    info = null;
    capabilities = null;
    authMethods = [];
    tier = null;
    catalog = null; // { availableModels, configOptions, fetchedAt }
    launch = null;
    lastStartError = null;

    get alive() {
        return !!this.#proc && this.#proc.exitCode === null && !this.#proc.killed;
    }

    get ready() {
        return this.alive && !!this.info && !this.#starting;
    }

    get allowApiKey() {
        return this.#allowApiKey;
    }

    /** Ensure the ACP server is running with the requested `allowApiKey` mode. */
    async start({ allowApiKey = false } = {}) {
        if (this.ready && this.#allowApiKey === allowApiKey) return this;
        if (this.alive && this.#allowApiKey !== allowApiKey) {
            this.stop();
        }
        if (this.#starting) {
            const inst = await this.#starting;
            if (this.#allowApiKey === allowApiKey) return inst;
            this.stop();
        }
        this.#allowApiKey = allowApiKey;
        this.#starting = this.#doStart(allowApiKey)
            .then((v) => { this.lastStartError = null; return v; })
            .catch((err) => { this.lastStartError = err instanceof Error ? err.message : String(err); throw err; })
            .finally(() => { this.#starting = null; });
        return this.#starting;
    }

    async #doStart(allowApiKey) {
        const launch = agyLaunchSpec();
        if (!launch) {
            throw Object.assign(new Error('Antigravity CLI (agy) not found. Install it from https://antigravity.google/cli and run `agy` once to sign in.'), { httpStatus: 400 });
        }
        this.launch = launch;
        const cwd = chatWorkspace();
        const args = [...launch.args, 'acp', '--stdio', '--include-default-customizations=false'];
        if (envFlag('ST_SUBSCRIPTIONS_AGY_SANDBOX', true)) args.push('--sandbox');

        const proc = spawn(launch.command, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            cwd,
            env: buildAgyEnv({ allowApiKey }),
            windowsHide: true,
            shell: false,
        });
        this.#proc = proc;
        this.info = null;
        this.capabilities = null;
        this.#stderrTail = '';

        proc.stdin.on('error', (err) => console.warn(`${TAG} stdin error: ${err.message}`));
        proc.stdout.on('error', () => { /* handled by exit */ });
        proc.stderr.on('error', () => { /* ignore */ });
        proc.stderr.on('data', (d) => {
            const s = String(d).replace(/\x1b\[[0-9;]*m/g, '');
            this.#stderrTail = (this.#stderrTail + s).slice(-4000);
        });
        createInterface({ input: proc.stdout }).on('line', (line) => this.#onLine(line));
        proc.on('exit', (code, signal) => {
            if (this.#proc !== proc) return;
            const tail = this.#stderrTail.trim().slice(-300);
            const err = new Error(`Antigravity ACP server exited (code ${code}, signal ${signal})${tail ? ': ' + tail : ''}`);
            if (!this.info && (/unknown command|unrecognized.*acp|invalid command|not.*supported|no such command/i.test(tail) || (code === 2 && !tail))) {
                err.acpUnsupported = true;
            }
            this.#failAll(err);
            this.#proc = null;
            this.info = null;
            this.emit('exit', code);
        });
        proc.on('error', (err) => {
            if (this.#proc !== proc) return;
            this.#failAll(err);
            this.#proc = null;
            this.info = null;
        });

        let init;
        try {
            init = await this.request('initialize', {
                protocolVersion: 1,
                clientInfo: { name: 'sillytavern-subscriptions', version: pluginVersion() },
                clientCapabilities: {},
            }, { timeoutMs: INIT_TIMEOUT_MS });
        } catch (err) {
            this.stop();
            throw err;
        }
        this.info = init?.agentInfo ?? { name: 'Antigravity ACP Server', version: null };
        this.capabilities = init?.agentCapabilities ?? {};
        this.authMethods = Array.isArray(init?.authMethods) ? init.authMethods : [];
        console.log(`${TAG} ready (${this.info.name ?? 'acp'} v${this.info.version ?? '?'}, cli ${launch.source})`);
        return this;
    }

    #failAll(err) {
        for (const p of this.#pending.values()) p.reject(err);
        this.#pending.clear();
        for (const [sessionId, fns] of this.#sessionListeners) {
            for (const fn of fns) fn({ sessionId, update: { sessionUpdate: 'st/exit', error: err } });
        }
        this.#sessionListeners.clear();
    }

    #onLine(line) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        let msg;
        try { msg = JSON.parse(trimmed); } catch { return; }

        // Response to one of our requests
        if (msg.id !== undefined && msg.method === undefined) {
            const p = this.#pending.get(msg.id);
            if (!p) return;
            this.#pending.delete(msg.id);
            if (msg.error) {
                const err = new Error(msg.error.message ?? 'ACP error');
                err.code = msg.error.code;
                err.data = msg.error.data;
                p.reject(err);
            } else {
                p.resolve(msg.result);
            }
            return;
        }

        // Server → client request (e.g. tool permission): ALWAYS refuse tools cleanly.
        if (msg.method && msg.id !== undefined) {
            this.#answerServerRequest(msg);
            return;
        }

        // Notification (session/update etc.)
        if (msg.method === 'session/update' && msg.params) {
            const sid = msg.params.sessionId;
            const update = msg.params.update ?? msg.params;
            if (update?.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
                this.#recordCatalog({ configOptions: update.configOptions });
            }
            if (sid && this.#sessionListeners.has(sid)) {
                for (const fn of this.#sessionListeners.get(sid)) fn(msg.params);
            }
            this.emit('update', msg.params);
        }
    }

    /** Refuse any tool execution / permission prompts so roleplay turns can never touch the host. */
    #answerServerRequest(msg) {
        if (msg.method === 'session/request_permission') {
            const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
            const rejectOpt = options.find((o) => /reject|deny|cancel/i.test(String(o?.kind ?? o?.optionId ?? '')));
            const outcome = rejectOpt?.optionId
                ? { outcome: 'selected', optionId: rejectOpt.optionId }
                : { outcome: 'cancelled' };
            this.#safeWrite({ jsonrpc: '2.0', id: msg.id, result: { outcome } });
            return;
        }
        this.#safeWrite({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `${msg.method} is not supported in chat mode` } });
    }

    #recordCatalog({ availableModels, configOptions, tier } = {}) {
        if (tier && typeof tier === 'object') this.tier = tier;
        const prev = this.catalog ?? { availableModels: [], configOptions: [], fetchedAt: 0 };
        this.catalog = {
            availableModels: Array.isArray(availableModels) && availableModels.length ? availableModels : prev.availableModels,
            configOptions: Array.isArray(configOptions) && configOptions.length ? configOptions : prev.configOptions,
            fetchedAt: Date.now(),
        };
    }

    #write(obj) {
        if (!this.alive) throw new Error('Antigravity ACP server is not running');
        this.#proc.stdin.write(JSON.stringify(obj) + '\n');
    }

    #safeWrite(obj) {
        try { this.#write(obj); } catch { /* process exited */ }
    }

    request(method, params, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
        const id = this.#nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#pending.delete(id);
                reject(new Error(`Antigravity ACP request ${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
            }, timeoutMs);
            timer.unref?.();
            this.#pending.set(id, {
                resolve: (v) => { clearTimeout(timer); resolve(v); },
                reject: (e) => { clearTimeout(timer); reject(e); },
            });
            try {
                this.#write({ jsonrpc: '2.0', id, method, params: params ?? {} });
            } catch (err) {
                clearTimeout(timer);
                this.#pending.delete(id);
                reject(err);
            }
        });
    }

    notify(method, params) {
        this.#safeWrite({ jsonrpc: '2.0', method, params: params ?? {} });
    }

    subscribeSession(sessionId, fn) {
        if (!this.#sessionListeners.has(sessionId)) this.#sessionListeners.set(sessionId, new Set());
        this.#sessionListeners.get(sessionId).add(fn);
        return () => {
            const set = this.#sessionListeners.get(sessionId);
            if (!set) return;
            set.delete(fn);
            if (set.size === 0) this.#sessionListeners.delete(sessionId);
        };
    }

    /** Create a new Antigravity ACP session (uses official _meta.antigravity.systemPrompt.append). */
    async newSession({ cwd = chatWorkspace(), systemAppend } = {}) {
        const params = { cwd, mcpServers: [] };
        if (typeof systemAppend === 'string' && systemAppend.trim()) {
            params._meta = { antigravity: { systemPrompt: { append: systemAppend } } };
        }
        const res = await this.request('session/new', params, { timeoutMs: REQUEST_TIMEOUT_MS });
        this.#recordCatalog({
            availableModels: res?.models?.availableModels,
            configOptions: res?.configOptions,
            tier: res?._meta?.antigravity?.tier,
        });
        return res;
    }

    /** Lightweight zero-token catalog & tier discovery via a brief session/new + session/close. */
    async probeCatalog() {
        const res = await this.newSession({});
        if (res?.sessionId) this.closeSession(res.sessionId).catch(() => {});
        return { catalog: this.catalog, tier: this.tier };
    }

    async setConfigOption(sessionId, configId, value) {
        const res = await this.request('session/set_config_option', { sessionId, configId, value }, { timeoutMs: REQUEST_TIMEOUT_MS });
        if (Array.isArray(res?.configOptions)) this.#recordCatalog({ configOptions: res.configOptions });
        return res;
    }

    async forkSession(sessionId, cwd = chatWorkspace()) {
        return this.request('session/fork', { sessionId, cwd }, { timeoutMs: REQUEST_TIMEOUT_MS });
    }

    cancelSession(sessionId) {
        if (!sessionId || !this.alive) return;
        this.notify('session/cancel', { sessionId });
    }

    async closeSession(sessionId) {
        if (!sessionId || !this.alive) return;
        try {
            await this.request('session/close', { sessionId }, { timeoutMs: 8000 });
        } catch { /* already closed or server exiting */ }
    }

    /**
     * Run a single turn on an existing ACP session with streaming text/thought
     * callbacks, stop-sequence cancellation, idle watchdogs, and AbortSignal.
     */
    async promptTurn({ sessionId, prompt, onText, onReasoning, signal, timing = {} }) {
        const firstOutputMs = timing.firstOutputMs ?? PROMPT_FIRST_OUTPUT_MS;
        const idleMs = timing.idleMs ?? PROMPT_IDLE_MS;
        const deadlineMs = timing.deadlineMs ?? PROMPT_DEADLINE_MS;

        if (signal?.aborted) throw abortError();
        let textStarted = false;
        let cancelled = false;
        let stopTriggered = false;
        let toolAborted = null;
        let latestUsage = null;
        let fullText = '';

        const cancelOnce = () => {
            if (cancelled) return;
            cancelled = true;
            this.cancelSession(sessionId);
        };

        let idleTimer = null;
        let timeoutErr = null;
        const armIdle = () => {
            if (idleTimer) clearTimeout(idleTimer);
            const ms = textStarted ? idleMs : firstOutputMs;
            idleTimer = setTimeout(() => {
                timeoutErr = Object.assign(
                    new Error(textStarted
                        ? `Antigravity stopped streaming for ${Math.round(ms / 1000)}s mid-reply`
                        : `Antigravity produced no reply within ${Math.round(ms / 1000)}s`),
                    { httpStatus: 504 },
                );
                cancelOnce();
            }, ms);
            idleTimer.unref?.();
        };
        const deadline = setTimeout(() => {
            timeoutErr = Object.assign(new Error(`Antigravity turn exceeded the ${Math.round(deadlineMs / 60000)} minute deadline`), { httpStatus: 504 });
            cancelOnce();
        }, deadlineMs);
        deadline.unref?.();

        const offAbort = onAbort(signal, () => cancelOnce());
        const unsubscribe = this.subscribeSession(sessionId, (params) => {
            const u = params?.update ?? params;
            const kind = u?.sessionUpdate;
            if (!kind) return;
            armIdle();

            if (kind === 'agent_message_chunk') {
                const text = u?.content?.type === 'text' ? u.content.text : (typeof u?.text === 'string' ? u.text : '');
                if (text) {
                    textStarted = true;
                    fullText += text;
                    if (onText && onText(text)) {
                        stopTriggered = true;
                        cancelOnce();
                    }
                }
            } else if (kind === 'agent_thought_chunk' || kind === 'thought_chunk') {
                const text = u?.content?.type === 'text' ? u.content.text : (typeof u?.text === 'string' ? u.text : '');
                if (text && onReasoning) onReasoning(text);
            } else if (kind === 'usage_update') {
                latestUsage = u;
            } else if (kind === 'tool_call') {
                // Defence in depth: tools are not used in roleplay chats.
                const name = u?.title || u?.name || u?.toolName || 'tool';
                if (!/^(list_resources|read_resource|manage_task|finish)$/i.test(String(name))) {
                    toolAborted = Object.assign(new Error(`Antigravity attempted to invoke a tool (${name}) in a chat turn; the turn was cancelled safely.`), {
                        httpStatus: 502, noRetry: true,
                    });
                    cancelOnce();
                }
            }
        });

        try {
            armIdle();
            const promptPromise = this.request('session/prompt', { sessionId, prompt }, { timeoutMs: deadlineMs + 5000 });
            // Wait for session/prompt response, or a short grace period once cancelled.
            const res = await new Promise((resolve, reject) => {
                let done = false;
                let grace = null;
                const finish = (err, val) => {
                    if (done) return;
                    done = true;
                    if (grace) clearTimeout(grace);
                    if (err) reject(err); else resolve(val);
                };
                const watchCancel = () => {
                    if (done || grace) return;
                    grace = setTimeout(() => finish(null, { stopReason: 'cancelled', usage: null }), CANCEL_GRACE_MS);
                    grace.unref?.();
                };
                const offGrace = onAbort(signal, watchCancel);
                promptPromise.then(
                    (v) => { offGrace(); finish(null, v); },
                    (e) => { offGrace(); finish(e); },
                );
            });

            if (signal?.aborted) throw abortError();
            if (toolAborted) throw toolAborted;
            if (timeoutErr) throw timeoutErr;
            if (res?.stopReason === 'refusal') {
                throw Object.assign(new Error('Antigravity declined this request (safety filter) — it was NOT retried or moved to another model.'), {
                    httpStatus: 422, refusal: true, noRetry: true,
                });
            }
            return {
                text: fullText,
                stopReason: stopTriggered ? 'stop' : (res?.stopReason ?? 'end_turn'),
                usage: res?.usage ?? latestUsage ?? null,
            };
        } catch (err) {
            if (signal?.aborted) throw abortError();
            if (toolAborted) throw toolAborted;
            if (timeoutErr) throw timeoutErr;
            if (stopTriggered) return { text: fullText, stopReason: 'stop', usage: latestUsage };
            if (err?.refusal || err?.httpStatus) throw err;
            throw classifyAcpError(err);
        } finally {
            if (idleTimer) clearTimeout(idleTimer);
            clearTimeout(deadline);
            unsubscribe();
            offAbort();
        }
    }

    stop() {
        const proc = this.#proc;
        this.#failAll(new Error('Antigravity ACP server stopped'));
        this.#proc = null;
        this.info = null;
        if (proc && proc.exitCode === null) {
            try { proc.stdin.end(); } catch { /* ignore */ }
            const t = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } }, 1500);
            t.unref?.();
        }
    }
}

let singleton = null;

export async function getAcpServer(opts = {}) {
    if (!singleton) singleton = new AntigravityAcpServer();
    await singleton.start(opts);
    return singleton;
}

export function peekAcpServer() {
    return singleton;
}

export function stopAcpServer() {
    singleton?.stop();
}
