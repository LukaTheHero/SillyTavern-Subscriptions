// ──────────────────────────────────────────────
// Codex provider — chat runner (persistent multi-turn threads + safety guard)
// ──────────────────────────────────────────────

import { readFileSync } from 'node:fs';
import { getAppServer, peekAppServer, codexLaunchSpec } from './app-server.js';
import { readCodexConfig, overflowProviderOf, readCodexAuthSummary, resolveCodexHome } from './config.js';
import { resolveCodexEffort, codexModelInfo, listCodexModels } from './models.js';
import { runOpenAiCompat } from '../common/openai-compat.js';
import { splitConversation, foldConversation, formatCurrentTurnForFold, imagePartsOf, TEXT_ONLY_PREAMBLE } from '../common/messages.js';
import { toOpenAiUsage } from '../common/sse.js';
import { bearerFromRequest } from '../claude/env.js';
import { isForeignKey } from '../common/keys.js';
import { runtimeDir } from '../common/runtime.js';
import { onAbort } from '../common/abort.js';
import { acquireSafetySlot } from '../common/guard.js';
import { SessionTracker } from '../common/session-tracker.js';

const TAG = '[subscriptions/codex]';
const IDLE_BEFORE_OUTPUT_MS = 10 * 60 * 1000;
const IDLE_MS = 120000;
const DEADLINE_MS = 15 * 60 * 1000;
const INTERRUPT_GRACE_MS = 3000;
const OPENAI_DEFAULT_BASE = 'https://api.openai.com/v1';
const VERBOSITIES = ['low', 'medium', 'high'];

const TOOL_ITEM_TYPES = new Set([
    'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch',
    'imageView', 'imageGeneration', 'collabAgentToolCall', 'subAgentActivity',
]);
const REFUSAL_CODES = new Set(['cyberPolicy', 'misalignmentPolicyViolation']);

const codexSessions = new SessionTracker({
    maxSessions: 6,
    idleTtlMs: 30 * 60 * 1000,
    onEvict: (s) => {
        const srv = s?.meta?.server ?? peekAppServer();
        if ((srv?.alive || srv?.ready) && s?.id) srv.request('thread/unsubscribe', { threadId: s.id }, { timeoutMs: 5000 }).catch(() => {});
    },
});

export function resetCodexSessions() {
    return codexSessions.clear();
}

export function codexSessionSummary() {
    return codexSessions.summary();
}

export function discoverCodexApiCredentials(req) {
    const pick = (...vals) => vals.find((v) => typeof v === 'string' && v.trim().length > 0)?.trim();
    const header = bearerFromRequest(req);
    const candidates = [
        ['api-key-field', isForeignKey('codex', header) ? undefined : header],
        ['ST_SUBSCRIPTIONS_CODEX_API_KEY', process.env.ST_SUBSCRIPTIONS_CODEX_API_KEY],
        ['OPENAI_API_KEY', process.env.OPENAI_API_KEY],
    ].map(([source, v]) => [source, typeof v === 'string' ? v.trim() : '']);
    const hit = candidates.find(([, v]) => v);
    if (!hit) return null;
    const [source, key] = hit;
    const baseUrl = pick(process.env.ST_SUBSCRIPTIONS_CODEX_BASE_URL, process.env.OPENAI_BASE_URL) || OPENAI_DEFAULT_BASE;
    return { key, baseUrl, source };
}

function defaultBaseInstructions() {
    return 'You are a conversational partner in a chat application. Follow the conversation and reply in character. ' + TEXT_ONLY_PREAMBLE;
}

function buildTurnInput(messages, { incrementalText = null } = {}) {
    const { currentMessage } = splitConversation(messages);
    const text = incrementalText ?? foldConversation(messages, { includeSystem: false });
    const input = [{ type: 'text', text }];
    for (const img of imagePartsOf(currentMessage?.content)) input.push({ type: 'image', url: img.url });
    return input;
}

export function codexVerbosity(settings) {
    const v = settings?.codex?.verbosity;
    return VERBOSITIES.includes(v) ? v : undefined;
}

export function codexUsage(tokenUsage) {
    const u = tokenUsage?.last ?? tokenUsage?.total;
    if (!u) return null;
    const cacheRead = u.cachedInputTokens ?? 0;
    const cacheCreate = u.cacheWriteInputTokens ?? 0;
    return toOpenAiUsage({
        input: Math.max(0, (u.inputTokens ?? 0) - cacheRead - cacheCreate),
        output: u.outputTokens ?? 0,
        cacheRead,
        cacheCreate,
        reasoning: u.reasoningOutputTokens ?? 0,
    });
}

export function codexTurnError(error) {
    const info = error?.codexErrorInfo;
    const code = typeof info === 'string' ? info : (info && typeof info === 'object' ? Object.keys(info)[0] ?? null : null);
    const base = String(error?.message ?? 'Codex error');
    const details = typeof error?.additionalDetails === 'string' && error.additionalDetails.trim() ? ` (${error.additionalDetails.trim()})` : '';
    if (REFUSAL_CODES.has(code)) {
        return Object.assign(new Error(`Codex refused this request (${code}): ${base}${details} — it was NOT retried or moved to another model.`), {
            httpStatus: 422, refusal: true, noRetry: true, codexErrorCode: code,
        });
    }
    const status = {
        usageLimitExceeded: 429, rateLimitExceeded: 429, sessionBudgetExceeded: 429,
        unauthorized: 401, contextWindowExceeded: 400, badRequest: 400,
    }[code] ?? 502;
    let hint = '';
    if (code === 'usageLimitExceeded') hint = ' — your ChatGPT plan\'s Codex usage window is used up; wait for the reset.';
    else if (code === 'unauthorized') hint = ' — run `codex login` on the SillyTavern host as the same user.';
    return Object.assign(new Error(`${base}${details}${hint}`), {
        httpStatus: status,
        rateLimited: status === 429,
        codexErrorCode: code,
    });
}

function errorType(err) {
    if (err?.httpStatus === 429) return 'rate_limit_error';
    return err?.httpStatus && err.httpStatus < 500 ? 'invalid_request_error' : 'server_error';
}

function subscriptionLoginError(type, home) {
    let message;
    if (type === 'apiKey' || type === 'apikey') {
        message = 'Codex is signed in with an API key, which bills per token — the "subscription" backend never uses a key. ' +
            'Run `codex login` with your ChatGPT account (on the SillyTavern host, as the same user), or choose the "api" backend explicitly.';
    } else if (type) {
        message = `Codex is signed in with a ${type} account, not a ChatGPT account — the "subscription" backend only uses a ChatGPT plan. ` +
            'Run `codex login` with your ChatGPT account, or choose the "api" backend explicitly.';
    } else {
        message = `Codex is not signed in with a ChatGPT account${home ? ` (Codex home ${home})` : ''}. Run \`codex login\` on the SillyTavern host as the same user, ` +
            'or point ST_SUBSCRIPTIONS_CODEX_HOME at a Codex home that is logged in.';
    }
    return Object.assign(new Error(message), { httpStatus: 400 });
}

async function readAccount(server) {
    let res;
    try {
        res = await server.request('account/read', { refreshToken: false }, { timeoutMs: 15000 });
    } catch (err) {
        console.warn(`${TAG} account/read unavailable: ${err instanceof Error ? err.message : err}`);
        return null;
    }
    const a = res?.account ?? null;
    server.lastAccount = { type: a?.type ?? null, planType: a?.planType ?? null, email: a?.email ?? null, at: Date.now() };
    return server.lastAccount;
}

export async function assertChatgptLogin(server) {
    const account = await readAccount(server);
    if (account) {
        if (account.type === 'chatgpt') return account;
        throw subscriptionLoginError(account.type, server.codexHome);
    }
    const auth = readCodexAuthSummary(server.codexHome ?? resolveCodexHome());
    if (auth.present && auth.mode === 'chatgpt') return { type: 'chatgpt', source: 'auth.json' };
    throw subscriptionLoginError(auth.present ? auth.mode : null, server.codexHome);
}

const OPENAI_HOSTS = new Set(['api.openai.com', 'chatgpt.com', 'chat.openai.com', 'chatgpt.openai.com']);

export function assertOpenAiEndpoints(effectiveConfig, codexHome) {
    for (const key of ['openai_base_url', 'chatgpt_base_url']) {
        const value = effectiveConfig?.[key];
        if (typeof value !== 'string' || !value.trim()) continue;
        let host = null;
        try { host = new URL(value.trim()).hostname.toLowerCase(); } catch { /* refuse below */ }
        if (host && OPENAI_HOSTS.has(host)) continue;
        throw Object.assign(new Error(
            `"Subscription only" will not send your ChatGPT login to ${host ?? value} (${key} in ${codexHome ?? 'the Codex home'}/config.toml). ` +
            'Remove that setting, point ST_SUBSCRIPTIONS_CODEX_HOME at a Codex home without it, or switch the Codex backend to Auto/API.',
        ), { httpStatus: 400, noRetry: true });
    }
}

function instructionSourcesError(sources) {
    return Object.assign(new Error(
        `Codex would add ${sources.join(', ')} (its global agent instructions) to every roleplay prompt, so this chat was refused. ` +
        'Give SillyTavern a dedicated Codex home: set ST_SUBSCRIPTIONS_CODEX_HOME to an empty folder and log in there once ' +
        '(`CODEX_HOME=<that folder> codex login`; PowerShell: `$env:CODEX_HOME="<that folder>"; codex login`), or empty/rename that file.',
    ), { httpStatus: 400 });
}

export async function runAppServerTurn({ server, messages, model, settings, writer, modelProvider, signal, timing = {} }) {
    const idleBeforeOutputMs = timing.idleBeforeOutputMs ?? IDLE_BEFORE_OUTPUT_MS;
    const idleMs = timing.idleMs ?? IDLE_MS;
    const deadlineMs = timing.deadlineMs ?? DEADLINE_MS;
    const interruptGraceMs = timing.interruptGraceMs ?? INTERRUPT_GRACE_MS;

    const { system, history, current, prefill, currentMessage } = splitConversation(messages);
    const baseInstructions = (system ? `${system}\n\n${TEXT_ONLY_PREAMBLE}` : defaultBaseInstructions());
    const info = codexModelInfo(model);
    const effort = resolveCodexEffort(model, settings.codex.effort ?? info.defaultEffort ?? 'medium');
    const summary = settings.showReasoning ? (settings.codex.reasoningSummary === 'none' ? 'none' : settings.codex.reasoningSummary) : 'none';
    const serviceTier = settings.codex.serviceTier && settings.codex.serviceTier !== 'standard' && info.tiers?.includes(settings.codex.serviceTier)
        ? settings.codex.serviceTier
        : undefined;
    const verbosity = codexVerbosity(settings) ?? 'medium';

    const continuityEnabled = settings.codex.sessionContinuity !== false && !settings.isBackground;
    const scope = `codex:${model}:${modelProvider ?? 'config'}:${verbosity}`;
    const hit = continuityEnabled ? codexSessions.match({ scope, systemText: system, history }) : { kind: 'miss' };
    const reusable = hit.kind === 'continue' && hit.session.meta?.server === server;

    let threadId = null;
    let continued = false;
    let incrementalText = null;

    if (signal?.aborted) return;
    if (!server.ready) throw Object.assign(new Error('The Codex app-server is restarting — try again in a moment.'), { httpStatus: 503 });

    if (reusable) {
        threadId = hit.session.id;
        continued = true;
        codexSessions.markBusy(threadId, true);
        const parts = [];
        if (hit.systemDelta) parts.push(`<updated_context>\n${hit.systemDelta}\n</updated_context>`);
        parts.push(...formatCurrentTurnForFold({ current, prefill, currentMessage }));
        incrementalText = parts.join('\n\n');
    } else {
        const threadParams = {
            model,
            cwd: runtimeDir('codex-cwd'),
            ephemeral: true,
            approvalPolicy: 'never',
            sandbox: 'read-only',
            baseInstructions,
            personality: 'none',
            developerInstructions: '',
            config: { model_verbosity: verbosity },
        };
        if (modelProvider) threadParams.modelProvider = modelProvider;

        const started = await server.request('thread/start', threadParams, { timeoutMs: 60000 });
        threadId = started?.thread?.id;
        if (!threadId) throw new Error('Codex app-server did not return a thread id');

        const sources = (Array.isArray(started.instructionSources) ? started.instructionSources.filter(Boolean) : [])
            .filter((p) => { try { return readFileSync(String(p), 'utf8').trim().length > 0; } catch { return true; } });
        server.lastInstructionSources = sources;
        if (sources.length) {
            server.request('thread/unsubscribe', { threadId }, { timeoutMs: 5000 }).catch(() => {});
            throw instructionSourcesError(sources);
        }
        if (started.model && String(started.model).toLowerCase() !== String(model).toLowerCase()) {
            server.request('thread/unsubscribe', { threadId }, { timeoutMs: 5000 }).catch(() => {});
            throw Object.assign(new Error(`Codex would serve ${started.model} instead of the requested ${model}; the plugin never substitutes models, so the chat was refused. Pick ${started.model} yourself if you want it.`), { httpStatus: 422, noRetry: true });
        }
        if (signal?.aborted) {
            server.request('thread/unsubscribe', { threadId }, { timeoutMs: 5000 }).catch(() => {});
            return;
        }
    }

    const releaseThread = () => {
        codexSessions.remove(threadId);
        server.request('thread/unsubscribe', { threadId }, { timeoutMs: 5000 }).catch(() => {});
    };

    console.log(`${TAG} ${model} via app-server${continued ? ' [continued thread]' : ' [new thread]'} (provider ${modelProvider ?? 'config'}, effort ${effort ?? 'default'}, summary ${summary}, verbosity ${verbosity})`);

    let turnId = null;
    let usage = null;
    let lastError = null;
    let done = false;
    let aborted = false;
    let sawText = false;
    let interruptWanted = false;
    let interruptSent = false;
    const phases = new Map();
    const streamedItems = new Set();
    let lastVisibleItem = null;
    let resolveDone;
    const finished = new Promise((r) => { resolveDone = r; });
    const finish = () => { if (!done) { done = true; resolveDone(); } };

    const sendInterrupt = () => {
        if (interruptSent || !turnId) return;
        interruptSent = true;
        server.request('turn/interrupt', { threadId, turnId }, { timeoutMs: 5000 }).catch(() => {});
    };
    const interrupt = () => {
        if (done) return;
        if (!interruptWanted) {
            interruptWanted = true;
            const t = setTimeout(finish, interruptGraceMs);
            t.unref?.();
        }
        sendInterrupt();
    };
    const fail = (err) => { lastError = lastError ?? err; interrupt(); };

    let idleTimer = null;
    const armIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        const ms = sawText ? idleMs : idleBeforeOutputMs;
        idleTimer = setTimeout(() => fail(Object.assign(new Error(sawText
            ? `Codex stopped streaming for ${Math.round(ms / 1000)}s in the middle of the reply`
            : `Codex produced no reply within ${Math.round(ms / 1000)}s`), { httpStatus: 504 })), ms);
        idleTimer.unref?.();
    };
    const deadline = setTimeout(() => fail(Object.assign(new Error(`Codex turn exceeded the ${Math.round(deadlineMs / 60000)} minute deadline`), { httpStatus: 504 })), deadlineMs);
    deadline.unref?.();

    const pushVisible = (itemId, text) => {
        sawText = true;
        const key = itemId ?? null;
        const sep = lastVisibleItem !== null && key !== null && key !== lastVisibleItem ? '\n\n' : '';
        if (key !== null) lastVisibleItem = key;
        if (writer.pushText(sep + text)) interrupt();
    };

    const offAbort = onAbort(signal, () => { aborted = true; interrupt(); finish(); });

    const unsubscribe = server.subscribeThread(threadId, (msg) => {
        if (done) return;
        const p = msg.params ?? {};
        switch (msg.method) {
            case 'turn/started':
                if (!turnId && p.turn?.id) {
                    turnId = p.turn.id;
                    if (interruptWanted) sendInterrupt();
                }
                break;
            case 'item/started': {
                const item = p.item ?? {};
                if (TOOL_ITEM_TYPES.has(item.type)) {
                    fail(Object.assign(new Error(`Codex tried to use a tool (${item.type}) in a roleplay chat; the reply was stopped. Tools are disabled for roleplay.`), { httpStatus: 502, noRetry: true }));
                } else if (item.type === 'agentMessage' && item.id) {
                    phases.set(item.id, item.phase ?? null);
                }
                break;
            }
            case 'item/agentMessage/delta':
                if (!p.delta) break;
                streamedItems.add(p.itemId);
                if (phases.get(p.itemId) === 'commentary') writer.pushReasoning(p.delta);
                else pushVisible(p.itemId, p.delta);
                break;
            case 'item/reasoning/summaryTextDelta':
            case 'item/reasoning/textDelta':
                writer.pushReasoning(p.delta);
                break;
            case 'item/reasoning/summaryPartAdded':
                if (writer.reasoning) writer.pushReasoning('\n\n');
                break;
            case 'item/completed': {
                const item = p.item ?? {};
                if (item.type === 'agentMessage' && item.text && !streamedItems.has(item.id) && !streamedItems.has(undefined)) {
                    const phase = item.phase ?? phases.get(item.id) ?? null;
                    if (phase === 'commentary') writer.pushReasoning(item.text);
                    else pushVisible(item.id ?? null, item.text);
                }
                if (item.type === 'reasoning' && !writer.reasoning && Array.isArray(item.summary) && item.summary.length) {
                    writer.pushReasoning(item.summary.join('\n\n'), { isDelta: false });
                }
                break;
            }
            case 'thread/tokenUsage/updated':
                usage = codexUsage(p.tokenUsage) ?? usage;
                break;
            case 'error': {
                const err = codexTurnError(p.error);
                if (err.refusal) fail(err);
                else if (p.willRetry) console.warn(`${TAG} transient: ${p.error?.message}`);
                else lastError = lastError ?? err;
                break;
            }
            case 'model/rerouted':
                fail(Object.assign(new Error(
                    `Codex rerouted this reply from ${p.fromModel} to ${p.toModel} (${p.reason}). The plugin never serves a substituted model, ` +
                    'so the reply was stopped — pick another model yourself if you want to continue.',
                ), { httpStatus: 422, refusal: true, noRetry: true }));
                break;
            case 'turn/completed': {
                const turn = p.turn ?? {};
                if (turn.status === 'failed' || turn.error) lastError = lastError ?? (turn.error ? codexTurnError(turn.error) : Object.assign(new Error('Codex turn failed'), { httpStatus: 502 }));
                finish();
                break;
            }
            case 'st/exit':
                lastError = lastError ?? Object.assign(new Error(p.error?.message ?? 'Codex app-server exited mid-turn'), { httpStatus: 502 });
                finish();
                break;
            default:
                break;
        }
        if (!done) armIdle();
    });

    let keepThread = false;
    try {
        armIdle();
        const turnParams = { threadId, input: buildTurnInput(messages, { incrementalText }) };
        if (effort) turnParams.effort = effort;
        turnParams.summary = summary;
        if (serviceTier) turnParams.serviceTier = serviceTier;
        if (!server.ready) throw Object.assign(new Error('The Codex app-server is restarting — try again in a moment.'), { httpStatus: 503 });
        const turn = await server.request('turn/start', turnParams, { timeoutMs: 60000 });
        if (!turnId && turn?.turn?.id) turnId = turn.turn.id;
        if (interruptWanted) sendInterrupt();
        await finished;
    } finally {
        if (idleTimer) clearTimeout(idleTimer);
        clearTimeout(deadline);
        unsubscribe();
        offAbort();
    }

    if (aborted) { releaseThread(); return; }
    if (lastError) {
        releaseThread();
        if (!writer.didYieldContent) throw lastError;
        console.warn(`${TAG} turn ended with error after partial output: ${lastError.message}`);
        writer.flushTail();
        writer.fail(lastError, { status: lastError.httpStatus ?? 502, type: errorType(lastError) });
        return;
    }
    writer.flushTail();
    if (continuityEnabled && !writer.stopMatched && writer.text.trim()) {
        const committedUser = currentMessage ?? { role: 'user', content: current };
        codexSessions.commit({
            id: threadId,
            scope,
            systemText: system,
            committedTurns: [...history, committedUser, { role: 'assistant', content: writer.text }],
            meta: { server },
        });
        keepThread = true;
    }
    if (!keepThread) releaseThread();
    writer.finish({ usage });
}

async function runViaDirectApi({ messages, model, settings, writer, creds, signal }) {
    const info = codexModelInfo(model);
    const extraBody = {};
    const effort = resolveCodexEffort(model, settings.codex.effort);
    if (effort) extraBody.reasoning_effort = effort;
    const verbosity = codexVerbosity(settings);
    if (verbosity) extraBody.verbosity = verbosity;
    if (settings.maxTokens) extraBody.max_completion_tokens = settings.maxTokens;
    if (settings.stops.length) extraBody.stop = settings.stops.slice(0, 4);
    if (signal?.aborted) return;
    console.log(`${TAG} ${model} via direct API (${creds.source}, ${creds.baseUrl}, effort ${effort ?? 'default'})`);
    await runOpenAiCompat({ baseUrl: creds.baseUrl, apiKey: creds.key, model: info.id, messages, extraBody, writer, signal, tag: TAG });
}

function cachedCodexQuota() {
    const rl = peekAppServer()?.lastRateLimits;
    if (!rl) return null;
    const windows = [];
    if (typeof rl.primary?.usedPercent === 'number') windows.push({ type: 'primary', utilization: rl.primary.usedPercent / 100 });
    if (typeof rl.secondary?.usedPercent === 'number') windows.push({ type: 'secondary', utilization: rl.secondary.usedPercent / 100 });
    return { windows };
}

export async function runCodexChat({ req, messages, model, settings, writer, signal }) {
    const backend = settings.codex.backend;
    const cliAvailable = !!codexLaunchSpec();
    const creds = discoverCodexApiCredentials(req);
    let slot = null;

    try {
        if (signal?.aborted) return;
        await listCodexModels({ live: cliAvailable }).catch(() => {});
        if (signal?.aborted) return;

        if (backend === 'api') {
            if (creds) return await runViaDirectApi({ messages, model, settings, writer, creds, signal });
            if (cliAvailable) {
                const server = await getAppServer();
                const prov = overflowProviderOf(readCodexConfig(server.codexHome));
                if (!prov) throw Object.assign(new Error('Codex backend "api" selected but no API key is set and config.toml defines no non-OpenAI model provider. Set OPENAI_API_KEY (+ OPENAI_BASE_URL for a compatible relay), or put the key in SillyTavern\'s Custom API key field.'), { httpStatus: 400 });
                return await runAppServerTurn({ server, messages, model, settings, writer, modelProvider: prov, signal });
            }
            throw Object.assign(new Error('Codex backend "api" needs an API key (none found) — set OPENAI_API_KEY (+ OPENAI_BASE_URL for a compatible relay), or paste the key into SillyTavern\'s Custom API key field.'), { httpStatus: 400 });
        }

        if (backend === 'subscription') {
            if (!cliAvailable) throw Object.assign(new Error('Codex CLI not found — install Codex Desktop or `npm i -g @openai/codex` and run `codex login` (or switch the Codex backend to "api").'), { httpStatus: 400 });
            slot = await acquireSafetySlot({
                provider: 'codex', backend, isBackground: settings.isBackground,
                requestSafety: settings.safety, quota: cachedCodexQuota(), signal,
            });
            const server = await getAppServer();
            await assertChatgptLogin(server);
            assertOpenAiEndpoints(server.effectiveConfig, server.codexHome);
            if (signal?.aborted) { slot.release(); return; }
            await runAppServerTurn({ server, messages, model, settings, writer, modelProvider: 'openai', signal });
            slot.release({ ok: true });
            return;
        }

        // auto
        if (cliAvailable) {
            const server = await getAppServer();
            const cfg = readCodexConfig(server.codexHome);
            const usesOverflow = cfg.modelProvider && cfg.modelProvider !== 'openai';
            if (!usesOverflow) {
                const account = await readAccount(server);
                const signedIn = account ? !!account.type : readCodexAuthSummary(server.codexHome).present;
                if (!signedIn) {
                    if (creds) return await runViaDirectApi({ messages, model, settings, writer, creds, signal });
                    throw Object.assign(new Error(`Codex CLI is installed but not logged in (Codex home ${server.codexHome}) and no API key is set. Run \`codex login\`, or set OPENAI_API_KEY.`), { httpStatus: 400 });
                }
            }
            slot = await acquireSafetySlot({
                provider: 'codex', backend: usesOverflow ? 'api' : 'auto', isBackground: settings.isBackground,
                requestSafety: settings.safety, quota: cachedCodexQuota(), signal,
            });
            if (signal?.aborted) { slot.release(); return; }
            await runAppServerTurn({ server, messages, model, settings, writer, modelProvider: null, signal });
            slot.release({ ok: true });
            return;
        }
        if (creds) return await runViaDirectApi({ messages, model, settings, writer, creds, signal });
        throw Object.assign(new Error('Neither the Codex CLI nor an API key is available. Install Codex (`npm i -g @openai/codex` + `codex login`) or set OPENAI_API_KEY.'), { httpStatus: 400 });
    } catch (err) {
        slot?.release({
            refusal: !!err?.refusal || err?.httpStatus === 422,
            rateLimited: !!err?.rateLimited || err?.httpStatus === 429,
        });
        if (signal?.aborted) return;
        console.error(`${TAG} request failed:`, err instanceof Error ? err.message : err);
        writer.fail(err, { status: err.httpStatus ?? 500, type: errorType(err) });
    }
}
