// ──────────────────────────────────────────────
// Claude provider — chat orchestrator (Agent SDK v0.3.358+)
// ──────────────────────────────────────────────
//
// v4 upgrades:
//   • Live model discovery: every `initializationResult().models` refreshes
//     the live Claude catalog automatically (Opus 5.6, Fable 5.2, Sonnet 5.6,
//     Haiku 5.5, and every future release).
//   • Native CLI auth by default (no raw OAuth token extraction / external
//     refresh requests unless the user explicitly opts into email isolation),
//     still protected by the pre-prompt Billing Guard on `account` (`apiKeySource`
//     + `tokenSource` + `apiProvider`).
//   • Account Safety Guard: single-flight serialization queue, gentle human
//     pacing, refusal circuit breaker, zero retry storms, background guard,
//     and soft quota floor guard.
//   • Coherent session IDs via SessionTracker: continuing a SillyTavern chat
//     reuses the same logical session UUID (with in-memory ResumeSessionStore
//     so ~/.claude/projects/ is never polluted).

import { randomUUID } from 'node:crypto';
import { parse as parsePath } from 'node:path';
import { tmpdir } from 'node:os';

import { loadSdk, resolveClaudeExecutable, recordCliVersion, claudeCliSummary } from './sdk-loader.js';
import {
    parseClaudeModel, clampClaudeEffort, canonicalClaudeModelId, ingestLiveClaudeModels,
    isExtendedContextKnownUnavailable, recordExtendedContextUnavailable,
} from './models.js';
import { buildSubprocessEnv } from './env.js';
import { buildSystemPrompt } from './system-prompt.js';
import { assembleEntries, splitHistoryForResume, currentToSdkUserMessage, singleMessageStream, SDK_VERSION } from './jsonl-entries.js';
import { ResumeSessionStore, sweepPluginTranscripts, sweepStaleResumeDirs, runtimeDir } from './session-store.js';
import { chooseClaudeAuth, prepareSubscriptionAuth } from './auth.js';
import {
    isExpiredTokenError, isRateLimitError, isExtraUsageRequiredError, isStaleSessionError, isQuotaExhaustedError,
    isCliTooOldError, isSafeguardError, refreshOAuthToken, recordRateLimitEvent, latestRateLimit,
} from './oauth.js';
import { extractSystemText, foldConversation, splitConversation } from '../common/messages.js';
import { toOpenAiUsage } from '../common/sse.js';
import { envFlag, envInt } from '../common/platform.js';
import { onAbort } from '../common/abort.js';
import { acquireSafetySlot } from '../common/guard.js';
import { SessionTracker } from '../common/session-tracker.js';

const TAG = '[subscriptions/claude]';
// v4 hygiene: at most 1 polite retry on transient non-quota 429 (no retry storms).
const MAX_RATE_LIMIT_RETRIES = 1;
const FIRST_OUTPUT_IDLE_MS = 10 * 60 * 1000;
const BETWEEN_OUTPUT_IDLE_MS = 2 * 60 * 1000;
const SYNTHETIC_MODEL = '<synthetic>';
const SESSION_TITLE = 'SillyTavern';

const claudeSessions = new SessionTracker({ maxSessions: 8, idleTtlMs: 30 * 60 * 1000 });

export function resetClaudeSessions() {
    return claudeSessions.clear();
}

export function claudeSessionSummary() {
    return claudeSessions.summary();
}

function neutralCwd() {
    try {
        return runtimeDir('SillyTavern-chat');
    } catch {
        return parsePath(tmpdir()).root || '/';
    }
}

function buildSdkOptions({ modelInfo, oneMActive, settings, systemText, abortController, env, resume }) {
    const c = settings.claude;
    const options = {
        abortController,
        model: oneMActive ? modelInfo.sdkModel : modelInfo.baseId,
        systemPrompt: buildSystemPrompt(systemText, c.identityMode, modelInfo),
        includePartialMessages: true,
        env,
        cwd: neutralCwd(),
        title: SESSION_TITLE,

        // Roleplay isolation — nothing from the host machine may leak.
        tools: [],
        skills: [],
        settingSources: [],
        mcpServers: {},
        strictMcpConfig: true,
        verbatimPrompts: true,
        permissionMode: 'dontAsk',
        maxTurns: envInt('ST_SUBSCRIPTIONS_CLAUDE_MAX_TURNS', 1) || 1,
    };

    const exe = resolveClaudeExecutable();
    if (exe) options.pathToClaudeCodeExecutable = exe.path;

    const display = settings.showReasoning ? 'summarized' : 'omitted';
    if (modelInfo.thinking === 'always') {
        options.thinking = { type: 'adaptive', display };
    } else if (c.thinking === 'off') {
        options.thinking = { type: 'disabled' };
    } else if (c.thinking === 'on' && (modelInfo.thinking === 'budget' || modelInfo.thinking === 'hybrid')) {
        options.thinking = c.thinkingBudget
            ? { type: 'enabled', budgetTokens: Math.max(1024, c.thinkingBudget), display }
            : { type: 'enabled', display };
    } else {
        options.thinking = { type: 'adaptive', display };
    }

    const effort = clampClaudeEffort(modelInfo, c.effort);
    if (effort) options.effort = effort;

    if (c.fastMode) options.settings = { fastMode: true };

    if (resume) {
        options.resume = resume.sessionId;
        options.sessionStore = resume.store;
    } else {
        options.persistSession = false;
    }
    return options;
}

function buildQueryConfig({ messages, modelInfo, oneMActive, settings, useResume, abortController, env, sessionId }) {
    const systemText = extractSystemText(messages);
    const opts = { modelInfo, oneMActive, settings, systemText, abortController, env };

    if (useResume && envFlag('ST_SUBSCRIPTIONS_CLAUDE_USE_RESUME', true)) {
        try {
            const sid = sessionId || randomUUID();
            const split = splitHistoryForResume(messages);
            const meta = { sessionId: sid, cwd: neutralCwd(), version: SDK_VERSION, gitBranch: '', permissionMode: 'dontAsk' };
            const entries = assembleEntries(split.history, meta, modelInfo.baseId);
            const prompt = singleMessageStream(currentToSdkUserMessage(split.current));
            if (entries.length > 0) {
                const resume = { sessionId: sid, store: new ResumeSessionStore(sid, entries) };
                return { prompt, options: buildSdkOptions({ ...opts, resume }), path: 'resume', shape: split.shape, sessionId: sid };
            }
            return { prompt, options: buildSdkOptions({ ...opts, resume: null }), path: 'stream-input', shape: split.shape, sessionId: sid };
        } catch (err) {
            console.warn(`${TAG} resume path unavailable, folding transcript:`, err instanceof Error ? err.message : err);
        }
    }

    const prompt = singleMessageStream({ type: 'user', message: { role: 'user', content: foldConversation(messages, { includeSystem: false }) }, parent_tool_use_id: null });
    return { prompt, options: buildSdkOptions({ ...opts, resume: null }), path: 'fold', shape: 'fold', sessionId: sessionId || randomUUID() };
}

/**
 * Billing guard for the subscription backend: checks both `apiKeySource` and
 * SDK 0.3.358's `tokenSource`, plus `apiProvider`, before releasing the prompt.
 */
export function assertSubscriptionAuth(account) {
    if (!account || typeof account !== 'object') return;
    const keySource = account.apiKeySource ?? account.tokenSource;
    const provider = account.apiProvider;
    const keyOk = keySource === undefined || keySource === null || ['none', 'oauth', 'claudeai', 'subscription'].includes(String(keySource).toLowerCase());
    const providerOk = provider === undefined || provider === null || provider === 'firstParty';
    if (keyOk && providerOk) return;
    const what = !providerOk ? `the ${provider} provider` : `an API key (${keySource})`;
    const err = new Error(
        `Billing guard: the Claude CLI would have used ${what} instead of your Claude subscription login, ` +
        'so the request was not sent. Remove that credential from the SillyTavern host (or pick the "API key" backend ' +
        'if you meant to pay per token), then retry.',
    );
    err.sdkErrorText = 'billing-guard';
    err.noRetry = true;
    err.httpStatus = 400;
    throw err;
}

function gatedPrompt(prompt, gate) {
    return (async function* held() {
        await gate;
        yield* prompt;
    })();
}

export function assertServedModel(requestedBaseId, servedModel) {
    const served = String(servedModel ?? '').trim();
    if (!served || served === SYNTHETIC_MODEL) return;
    const got = canonicalClaudeModelId(served);
    const want = canonicalClaudeModelId(requestedBaseId);
    if (!got.startsWith('claude-') || !want.startsWith('claude-') || got === want) return;
    const err = new Error(
        `Model substitution refused: you requested ${requestedBaseId} but the reply came from ${servedModel}. ` +
        'The model may be unavailable on your plan right now — pick another model explicitly instead of being ' +
        'silently switched. (served-model guard)',
    );
    err.sdkErrorText = 'served-model-guard';
    err.noRetry = true;
    throw err;
}

function refusalError(text, category, model) {
    const who = model || 'The model';
    const err = new Error(text || `${who} declined this request (safety classifier${category ? `: ${category}` : ''}).`);
    err.sdkErrorText = `refusal ${text ?? ''}`;
    err.refusal = true;
    err.noRetry = true;
    err.httpStatus = 422;
    return err;
}

function blocksText(blocks) {
    return (blocks ?? []).filter((b) => b.type === 'text' && b.text).map((b) => b.text).join(' ');
}

async function* runQuery({ sdk, prompt, options, requestedBaseId, modelName, checkSubscription = false }) {
    const abort = options.abortController;
    let idleTimer = null;
    let outputStarted = false;
    const arm = () => {
        if (idleTimer) clearTimeout(idleTimer);
        const ms = outputStarted ? BETWEEN_OUTPUT_IDLE_MS : FIRST_OUTPUT_IDLE_MS;
        idleTimer = setTimeout(() => {
            console.warn(`${TAG} no progress from the CLI for ${Math.round(ms / 1000)}s — aborting query`);
            abort.idleAbort = ms;
            abort.abort();
        }, ms);
        idleTimer.unref?.();
    };

    const textStreamed = new Set();
    const thinkingStreamed = new Set();
    const blockTypes = new Map();
    let currentId = null;
    let usage = null;

    arm();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    try {
        const handle = sdk.query({ prompt: gatedPrompt(prompt, gate), options });
        if (typeof handle.initializationResult === 'function') {
            let init;
            try {
                init = await handle.initializationResult();
            } catch (err) {
                abort.abort();
                throw err;
            }
            // Refresh live Claude model catalog for free from every real session init!
            if (Array.isArray(init?.models) && init.models.length) {
                ingestLiveClaudeModels(init.models);
            }
            if (checkSubscription) {
                try {
                    assertSubscriptionAuth(init?.account);
                } catch (err) {
                    abort.abort();
                    throw err;
                }
            }
        }
        release();
        for await (const message of handle) {
            arm();
            if (message.parent_tool_use_id) continue;

            if (message.type === 'system') {
                if (message.subtype === 'init') {
                    recordCliVersion(message.claude_code_version);
                    if (checkSubscription) assertSubscriptionAuth({ apiKeySource: message.apiKeySource, tokenSource: message.tokenSource });
                    assertServedModel(requestedBaseId, message.model);
                    if (message.fast_mode_state && message.fast_mode_state !== 'off') {
                        console.log(`${TAG} fast mode: ${message.fast_mode_state}`);
                    } else if (options.settings?.fastMode && message.fast_mode_disabled_reason) {
                        console.log(`${TAG} fast mode requested but off (${message.fast_mode_disabled_reason})`);
                    }
                } else if (message.subtype === 'model_refusal_no_fallback' || message.subtype === 'model_refusal_fallback') {
                    throw refusalError(message.content, message.api_refusal_category, modelName);
                }
                continue;
            }

            if (message.type === 'rate_limit_event') {
                recordRateLimitEvent(message.rate_limit_info);
                continue;
            }

            if (message.type === 'stream_event') {
                const event = message.event;
                if (event?.type === 'message_start') {
                    assertServedModel(requestedBaseId, event.message?.model);
                    currentId = event.message?.id ?? null;
                    blockTypes.clear();
                } else if (event?.type === 'content_block_start') {
                    blockTypes.set(event.index, event.content_block?.type);
                } else if (event?.type === 'content_block_delta' && event.delta) {
                    const blockType = blockTypes.get(event.index);
                    if (event.delta.type === 'text_delta' && event.delta.text && (blockType === undefined || blockType === 'text')) {
                        outputStarted = true;
                        if (currentId) textStreamed.add(currentId);
                        yield { kind: 'text', text: event.delta.text };
                    } else if (event.delta.type === 'thinking_delta' && event.delta.thinking) {
                        outputStarted = true;
                        if (currentId) thinkingStreamed.add(currentId);
                        yield { kind: 'reasoning', text: event.delta.thinking };
                    }
                } else if (event?.type === 'message_delta') {
                    if (event.usage) usage = { ...(usage ?? {}), ...event.usage };
                    const stop = event.delta?.stop_reason;
                    if (stop === 'max_tokens') {
                        yield { kind: 'length', usage };
                        return;
                    }
                    if (stop === 'refusal') throw refusalError(null, event.delta?.stop_details?.category, modelName);
                }
                continue;
            }

            if (message.type === 'assistant') {
                const msg = message.message ?? {};
                if (msg.model === SYNTHETIC_MODEL || message.error) {
                    const text = blocksText(msg.content);
                    if (message.error === 'max_output_tokens') { yield { kind: 'length', usage }; return; }
                    if (msg.stop_reason === 'refusal' || isSafeguardError(text)) throw refusalError(text, msg.stop_details?.category, modelName);
                    const err = new Error(text || `assistant error: ${message.error ?? 'unknown'}`);
                    err.sdkErrorText = `${message.error ?? ''} ${text}`;
                    err.assistantError = message.error ?? null;
                    throw err;
                }
                assertServedModel(requestedBaseId, msg.model);
                if (msg.stop_reason === 'refusal') throw refusalError(blocksText(msg.content), msg.stop_details?.category, modelName);
                for (const block of msg.content ?? []) {
                    if (block.type === 'thinking' && block.thinking && !thinkingStreamed.has(msg.id)) {
                        yield { kind: 'reasoning-block', text: block.thinking };
                    }
                }
                if (!textStreamed.has(msg.id)) {
                    const text = blocksText(msg.content);
                    if (text) { outputStarted = true; if (msg.id) textStreamed.add(msg.id); yield { kind: 'text', text }; }
                }
                continue;
            }

            if (message.type === 'result') {
                if (message.subtype === 'success' && !message.is_error) {
                    if (message.stop_reason === 'max_tokens') { yield { kind: 'length', usage: message.usage ?? usage }; return; }
                    yield { kind: 'done', usage: message.usage ?? usage };
                    return;
                }
                const detail = [message.result, ...(message.errors ?? [])].filter(Boolean).join('; ');
                if (message.stop_reason === 'refusal' || isSafeguardError(detail)) throw refusalError(detail, null, modelName);
                const err = new Error(`Claude request failed (${message.subtype})${detail ? ' — ' + detail : ''}`);
                err.sdkErrorText = `${message.subtype} ${detail}`;
                throw err;
            }
        }
        yield { kind: 'done', usage };
    } finally {
        if (idleTimer) clearTimeout(idleTimer);
    }
}

function mapUsage(usage) {
    if (!usage) return null;
    return toOpenAiUsage({
        input: usage.input_tokens ?? 0,
        output: usage.output_tokens ?? 0,
        cacheRead: usage.cache_read_input_tokens ?? 0,
        cacheCreate: usage.cache_creation_input_tokens ?? 0,
        reasoning: usage.output_tokens_details?.thinking_tokens ?? 0,
    });
}

function friendlyHint(err, text) {
    if (err?.refusal || isSafeguardError(text)) {
        return ' — the request was NOT retried or moved to another model. Reword or regenerate, go back a message, or pick another model yourself.';
    }
    if (isCliTooOldError(text)) {
        const cli = claudeCliSummary({ withVersion: false });
        if (cli.source && !cli.source.startsWith('sdk-bundle')) {
            return ` — the Claude CLI in use (${cli.source}: ${cli.path}) is too old for this model: update it (\`claude update\` or reinstall), or unset ST_SUBSCRIPTIONS_CLAUDE_PATH to use the one bundled with the plugin.`;
        }
        return ' — the Claude Code CLI bundled with the plugin\'s Agent SDK is too old for this model: click "Update Claude SDK" in the Subscriptions panel (or run `npm install` inside plugins/SillyTavern-Subscriptions) and restart SillyTavern.';
    }
    if (isExpiredTokenError(text)) return ' — run `claude auth login` on the SillyTavern host (same OS user), then retry.';
    if (isExtraUsageRequiredError(text)) return ' — 1M context needs usage credits on your plan; pick the model without "(1M context)".';
    if (isQuotaExhaustedError(text)) return ' — subscription window exhausted; wait for the reset, or set the Claude backend to "Auto"/"API" with an API key for pay-per-token overflow.';
    return '';
}

export async function runClaudeChat({ req, messages, model, settings, writer, signal }) {
    const modelInfo = parseClaudeModel(model);
    sweepStaleResumeDirs(neutralCwd());

    let sdk;
    try {
        sdk = await loadSdk();
    } catch (err) {
        writer.fail(err, { status: 500, type: 'sdk_unavailable' });
        return;
    }

    let plan;
    try {
        plan = chooseClaudeAuth(settings.claude.backend, req);
    } catch (err) {
        writer.fail(err, { status: err.httpStatus ?? 400, type: 'invalid_request_error' });
        return;
    }
    let auth;
    try {
        auth = plan.auth.mode === 'subscription'
            ? await prepareSubscriptionAuth({ isolateAccount: settings.claude.isolateAccount })
            : plan.auth;
    } catch (err) {
        writer.fail(err, { status: err.httpStatus ?? 401, type: 'authentication_error' });
        return;
    }

    let slot = null;
    try {
        slot = await acquireSafetySlot({
            provider: 'claude',
            backend: settings.claude.backend,
            isBackground: settings.isBackground,
            requestSafety: settings.safety,
            quota: latestRateLimit(),
            signal,
        });
    } catch (err) {
        if (signal?.aborted) return;
        writer.fail(err, { status: err.httpStatus ?? 429, type: err.httpStatus === 429 ? 'rate_limit_error' : 'invalid_request_error' });
        return;
    }

    let overflowArmed = plan.fallback;
    const c = settings.claude;
    const { system, history, current, currentMessage } = splitConversation(messages);
    const sessionScope = `claude:${modelInfo.baseId}`;
    const matched = (!settings.isBackground && c.useResume)
        ? claudeSessions.match({ scope: sessionScope, systemText: system, history })
        : { kind: 'miss' };
    const coherentSessionId = matched.kind === 'continue' ? matched.session.id : randomUUID();

    const notes = [];
    if (modelInfo.baseId !== modelInfo.requested) notes.push(`→ ${modelInfo.baseId}`);
    if (auth.isolated) notes.push('account-isolated');
    if (matched.kind === 'continue') notes.push('continued-session');
    if (c.thinking === 'off' && modelInfo.thinking === 'always') notes.push('always thinks (Off ignored)');
    const effort = clampClaudeEffort(modelInfo, c.effort);
    if (c.effort && effort !== c.effort) notes.push(`effort ${c.effort}→${effort ?? 'n/a'}`);
    console.log(`${TAG} ${modelInfo.requested} via ${plan.chosen}${notes.length ? ` (${notes.join(', ')})` : ''}`);

    let abortController = null;
    let clientGone = false;
    const offAbort = onAbort(signal, () => { clientGone = true; abortController?.abort(); });

    let oneMActive = modelInfo.oneM && !isExtendedContextKnownUnavailable();
    let useResume = c.useResume;
    let triedTokenRecovery = false;
    let rateLimitRetries = 0;
    let usage = null;
    let finishReason = 'stop';

    try {
        // eslint-disable-next-line no-constant-condition
        while (true) {
            if (clientGone) { slot.release(); return; }
            abortController = new AbortController();
            const env = buildSubprocessEnv({
                envPins: modelInfo.envPins, maxTokens: settings.maxTokens, auth, fastMode: c.fastMode,
                forceBudgetThinking: c.thinking === 'on' && modelInfo.thinking === 'hybrid',
            });
            const cfg = buildQueryConfig({ messages, modelInfo, oneMActive, settings, useResume, abortController, env, sessionId: coherentSessionId });
            writer.resetScanner(settings.stops);
            finishReason = 'stop';

            try {
                for await (const ev of runQuery({ sdk, prompt: cfg.prompt, options: cfg.options, requestedBaseId: modelInfo.baseId, modelName: modelInfo.name ?? modelInfo.baseId, checkSubscription: auth.mode === 'subscription' })) {
                    if (ev.kind === 'text') {
                        if (writer.pushText(ev.text)) { abortController.abort(); break; }
                    } else if (ev.kind === 'reasoning') {
                        writer.pushReasoning(ev.text);
                    } else if (ev.kind === 'reasoning-block') {
                        writer.pushReasoning(ev.text, { isDelta: false });
                    } else if (ev.kind === 'length') {
                        finishReason = 'length';
                        usage = ev.usage ?? usage;
                        abortController.abort();
                        break;
                    } else if (ev.kind === 'done') {
                        usage = ev.usage;
                    }
                }
                if (clientGone) { slot.release(); return; }
                writer.flushTail();
                break;
            } catch (err) {
                if (clientGone) { slot.release(); return; }
                if (abortController.idleAbort) {
                    const e = new Error(`Claude produced no progress for ${Math.round(abortController.idleAbort / 1000)} seconds — the request was aborted.`);
                    e.noRetry = true;
                    throw e;
                }
                const errText = err?.sdkErrorText ?? (err instanceof Error ? err.message : String(err));
                if (err?.noRetry || err?.refusal || isSafeguardError(errText)) throw err;

                if (!writer.didYieldContent) {
                    if (oneMActive && isExtraUsageRequiredError(errText)) {
                        console.warn(`${TAG} 1M context needs usage credits on this plan — retrying on the base model, cooldown 1h`);
                        recordExtendedContextUnavailable();
                        oneMActive = false;
                        continue;
                    }
                    // Only attempt out-of-band refresh when isolated token mode is active;
                    // native CLI mode manages its own refresh.
                    if (auth.mode === 'subscription' && auth.isolated && isExpiredTokenError(errText) && !triedTokenRecovery) {
                        triedTokenRecovery = true;
                        console.warn(`${TAG} isolated token rejected — attempting OAuth refresh + one retry`);
                        if (await refreshOAuthToken()) {
                            auth = await prepareSubscriptionAuth({ isolateAccount: true });
                            continue;
                        }
                    }
                    if (isRateLimitError(errText) && !isQuotaExhaustedError(errText) && rateLimitRetries < MAX_RATE_LIMIT_RETRIES) {
                        rateLimitRetries += 1;
                        const delay = 2500;
                        console.warn(`${TAG} transient rate limit — retry ${rateLimitRetries}/${MAX_RATE_LIMIT_RETRIES} in ${delay}ms`);
                        await new Promise((r) => setTimeout(r, delay));
                        continue;
                    }
                    if (auth.mode === 'subscription' && overflowArmed && (isQuotaExhaustedError(errText) || isRateLimitError(errText))) {
                        console.warn(`${TAG} subscription limit hit — switching this request to the API-key backend (${overflowArmed.source})`);
                        auth = overflowArmed;
                        overflowArmed = null;
                        oneMActive = false;
                        continue;
                    }
                    if (isStaleSessionError(errText) && cfg.path === 'resume') {
                        console.warn(`${TAG} stale resume session — retrying via transcript fold`);
                        useResume = false;
                        continue;
                    }
                }
                throw err;
            }
        }
    } catch (err) {
        if (clientGone) { slot.release(); return; }
        const text = err instanceof Error ? err.message : String(err);
        const errText = err?.sdkErrorText ?? text;
        const isRef = !!err?.refusal || isSafeguardError(errText);
        const isRl = isRateLimitError(errText) || isQuotaExhaustedError(errText);
        slot.release({ refusal: isRef, rateLimited: isRl });
        console.error(`${TAG} query failed:`, text);
        writer.flushTail();
        writer.fail(new Error(`${text}${friendlyHint(err, errText)}`), { status: err?.httpStatus ?? (isRl ? 429 : 502) });
        return;
    } finally {
        offAbort();
        sweepPluginTranscripts();
    }

    if (!settings.isBackground && !writer.stopMatched && writer.text.trim()) {
        const committedUser = currentMessage ?? { role: 'user', content: current };
        claudeSessions.commit({
            id: coherentSessionId,
            scope: sessionScope,
            systemText: system,
            committedTurns: [...history, committedUser, { role: 'assistant', content: writer.text }],
        });
    }
    slot.release({ ok: true });
    writer.finish({ usage: mapUsage(usage), finishReason: writer.stopMatched ? 'stop' : finishReason });
}
