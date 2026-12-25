// ──────────────────────────────────────────────
// Gemini / Antigravity provider — chat runner
// ──────────────────────────────────────────────
//
// backend = subscription → Official persistent `agy acp --stdio` server on
//                          your Google sign-in (with multi-turn session
//                          continuity via SessionTracker — Turn 2..N send
//                          ONLY the new user turn on the SAME live session,
//                          with native prompt caching, image support, graceful
//                          session/cancel, and zero throwaway per-turn agent
//                          files). Falls back to print-mode `agy` only if
//                          explicitly requested or on older CLIs without ACP.
// backend = api          → Direct OpenAI-compatible HTTP with a Gemini API key
//                          (Google's endpoint or a custom base URL).
// backend = auto         → Antigravity ACP/CLI as configured, else API key.
//
// Every subscription turn goes through the Account Safety Guard (single-flight
// queue, human pacing, refusal circuit breaker, background-extension guard,
// soft quota guard).

import { isForeignKey } from '../common/keys.js';
import {
    agyLaunchSpec, runAgy, readAntigravitySettings, agyBilling, cachedAgyQuota,
    AGY_MAX_STDIN_BYTES, AGY_MAX_TOTAL_BYTES, CHAT_AGENT_MD, CHAT_AGENT_NAME, buildChatAgentMd,
} from './agy.js';
import { getAcpServer, peekAcpServer } from './acp-server.js';
import { resolveGeminiModel, listGeminiModels, geminiCatalog, agyModelId } from './models.js';
import { runOpenAiCompat } from '../common/openai-compat.js';
import {
    foldConversation, splitConversation, formatHistoryTurnForFold, formatCurrentTurnForFold, imagePartsOf, TEXT_ONLY_PREAMBLE,
} from '../common/messages.js';
import { toOpenAiUsage } from '../common/sse.js';
import { abortError } from '../common/abort.js';
import { bearerFromRequest } from '../claude/env.js';
import { acquireSafetySlot } from '../common/guard.js';
import { SessionTracker } from '../common/session-tracker.js';

const TAG = '[subscriptions/gemini]';
const GOOGLE_OPENAI_COMPAT_BASE = 'https://generativelanguage.googleapis.com/v1beta/openai';
const GOOGLE_HOST = 'generativelanguage.googleapis.com';
const utf8Bytes = (s) => Buffer.byteLength(String(s ?? ''), 'utf8');

const geminiSessions = new SessionTracker({
    maxSessions: 6,
    idleTtlMs: 30 * 60 * 1000,
    onEvict: (s) => {
        const acp = peekAcpServer();
        if (acp?.alive && s?.id) acp.closeSession(s.id).catch(() => {});
    },
});

export function resetGeminiSessions() {
    return geminiSessions.clear();
}

export function geminiSessionSummary() {
    return geminiSessions.summary();
}

function splitUtf8Tail(text, maxTailBytes) {
    const str = String(text ?? '');
    if (maxTailBytes <= 0) return { head: str, tail: '' };
    if (utf8Bytes(str) <= maxTailBytes) return { head: '', tail: str };
    const buf = Buffer.from(str, 'utf8');
    let start = buf.length - maxTailBytes;
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
    const nl = buf.indexOf(0x0a, start);
    if (nl !== -1 && nl - start <= 2048 && nl + 1 < buf.length) start = nl + 1;
    return {
        head: buf.subarray(0, start).toString('utf8').trimEnd(),
        tail: buf.subarray(start).toString('utf8'),
    };
}

function sliceUtf8Head(text, maxHeadBytes) {
    const str = String(text ?? '');
    if (maxHeadBytes <= 0) return '';
    if (utf8Bytes(str) <= maxHeadBytes) return str;
    const buf = Buffer.from(str, 'utf8');
    let end = maxHeadBytes;
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
    return buf.subarray(0, end).toString('utf8');
}

/**
 * Legacy print-mode folder kept for fallback compatibility (`transport: 'print'`).
 */
export function foldConversationForAgy(messages, opts = {}) {
    const {
        userLabel = 'User',
        assistantLabel = 'Assistant',
        maxStdinBytes = AGY_MAX_STDIN_BYTES,
        maxTotalBytes = AGY_MAX_TOTAL_BYTES,
    } = opts;
    const fullFolded = foldConversation(messages, { includeSystem: true, userLabel, assistantLabel });
    if (utf8Bytes(fullFolded) <= maxStdinBytes && utf8Bytes(CHAT_AGENT_MD) + utf8Bytes(fullFolded) <= maxTotalBytes) {
        return { prompt: fullFolded, agentSections: [], spilledToAgent: false, droppedHistoryTurns: 0 };
    }

    const { system, history, current, prefill, currentMessage } = splitConversation(messages);
    const lines = [];
    for (const m of history) {
        const formatted = formatHistoryTurnForFold(m, { userLabel, assistantLabel });
        if (formatted) lines.push(formatted);
    }

    const currentParts = formatCurrentTurnForFold({ current, prefill, currentMessage, userLabel, assistantLabel });
    const currentBlock = currentParts.join('\n\n');

    let sysText = system ? String(system) : '';
    let currentOverflow = '';
    let stdinCurrent = currentBlock;
    let earlierLines = [];
    let recentLines = [];

    if (utf8Bytes(currentBlock) > maxStdinBytes) {
        const split = splitUtf8Tail(currentBlock, maxStdinBytes);
        currentOverflow = split.head;
        stdinCurrent = split.tail;
        earlierLines = [...lines];
    } else {
        const wrapperBytes = utf8Bytes('<conversation_history>\n\n</conversation_history>\n\n');
        const historyBudget = maxStdinBytes - utf8Bytes(stdinCurrent) - wrapperBytes;
        let recentBytes = 0;
        let splitIdx = lines.length;
        if (historyBudget > 0) {
            for (let i = lines.length - 1; i >= 0; i--) {
                const lineBytes = utf8Bytes(lines[i]);
                const sepBytes = recentBytes > 0 ? 2 : 0;
                if (recentBytes + sepBytes + lineBytes <= historyBudget) {
                    recentBytes += sepBytes + lineBytes;
                    splitIdx = i;
                } else {
                    break;
                }
            }
        }
        earlierLines = lines.slice(0, splitIdx);
        recentLines = lines.slice(splitIdx);
    }

    const buildPrompt = (recent) => (recent.length
        ? `<conversation_history>\n${recent.join('\n\n')}\n</conversation_history>\n\n${stdinCurrent}`
        : stdinCurrent);

    const buildSections = (sys, earlier, curOver) => {
        const out = [];
        if (sys && sys.trim()) out.push({ heading: 'System_Instructions', content: sys });
        if (earlier.length) out.push({ heading: 'Earlier_Conversation_History', content: earlier.join('\n\n') });
        if (curOver && curOver.trim()) out.push({ heading: 'Current_Turn_Context', content: curOver });
        return out;
    };

    const sampleName = `${CHAT_AGENT_NAME}-000000-0000000000000-0000`;
    const totalSize = (sys, earlier, recent, curOver) => {
        const sections = buildSections(sys, earlier, curOver);
        const agentMd = buildChatAgentMd({ name: sampleName, sections });
        return utf8Bytes(agentMd) + utf8Bytes(buildPrompt(recent));
    };

    let droppedHistoryTurns = 0;
    while (earlierLines.length > 0 && totalSize(sysText, earlierLines, recentLines, currentOverflow) > maxTotalBytes) {
        earlierLines.shift();
        droppedHistoryTurns++;
    }
    while (recentLines.length > 0 && totalSize(sysText, earlierLines, recentLines, currentOverflow) > maxTotalBytes) {
        recentLines.shift();
        droppedHistoryTurns++;
    }
    while (currentOverflow && totalSize(sysText, earlierLines, recentLines, currentOverflow) > maxTotalBytes) {
        const excess = totalSize(sysText, earlierLines, recentLines, currentOverflow) - maxTotalBytes;
        const target = Math.max(0, utf8Bytes(currentOverflow) - excess - 32);
        currentOverflow = target > 0 ? splitUtf8Tail(currentOverflow, target).tail : '';
    }
    while (sysText && totalSize(sysText, earlierLines, recentLines, currentOverflow) > maxTotalBytes) {
        const excess = totalSize(sysText, earlierLines, recentLines, currentOverflow) - maxTotalBytes;
        const target = Math.max(0, utf8Bytes(sysText) - excess - 32);
        sysText = target > 0 ? sliceUtf8Head(sysText, target) : '';
    }

    const prompt = buildPrompt(recentLines);
    const agentSections = buildSections(sysText, earlierLines, currentOverflow);
    return {
        prompt,
        agentSections,
        spilledToAgent: agentSections.length > 0,
        droppedHistoryTurns,
    };
}

/** Keys that clearly belong to another vendor (SillyTavern's Custom API key field is shared). */
export function isOtherVendorKey(key) {
    return isForeignKey('gemini', key);
}

/**
 * Key + base URL for the direct API backend.
 */
export function discoverGeminiApiCredentials(req, { settings = readAntigravitySettings(), env = process.env } = {}) {
    const pick = (v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);
    const header = pick(bearerFromRequest(req));
    const candidates = [
        [header && !isOtherVendorKey(header) ? header : null, 'api-key-field'],
        [pick(env.ST_SUBSCRIPTIONS_GEMINI_API_KEY), 'ST_SUBSCRIPTIONS_GEMINI_API_KEY'],
        [pick(env.GEMINI_API_KEY), 'GEMINI_API_KEY'],
        [pick(env.GOOGLE_API_KEY), 'GOOGLE_API_KEY'],
        [pick(settings?.env?.GEMINI_API_KEY), 'antigravity-settings'],
    ];
    const hit = candidates.find(([key]) => key);
    if (!hit) return null;
    const [key, source] = hit;
    let baseUrl = pick(env.ST_SUBSCRIPTIONS_GEMINI_BASE_URL);
    if (!baseUrl) {
        if (source === 'antigravity-settings') baseUrl = pick(settings?.env?.GOOGLE_GEMINI_BASE_URL);
        else if (source === 'GEMINI_API_KEY' || source === 'GOOGLE_API_KEY') baseUrl = pick(env.GOOGLE_GEMINI_BASE_URL);
    }
    return { key, baseUrl: baseUrl || GOOGLE_OPENAI_COMPAT_BASE, source };
}

function mapAgyUsage(u) {
    if (!u) return null;
    const input = u.inputTokens ?? u.input_tokens ?? 0;
    const output = u.outputTokens ?? u.output_tokens ?? 0;
    const cacheRead = u.cachedReadTokens ?? u.cache_read_tokens ?? 0;
    const cacheCreate = u.cachedWriteTokens ?? u.cache_write_tokens ?? 0;
    const reasoning = u.thoughtTokens ?? u.thinking_tokens ?? 0;
    return toOpenAiUsage({
        input: Math.max(0, input - cacheRead - cacheCreate),
        output,
        cacheRead,
        cacheCreate,
        reasoning,
    });
}

const hasImage = (m) => Array.isArray(m?.content) && m.content.some((p) => p?.type === 'image_url');

function errorType(err) {
    if (err?.httpStatus === 429) return 'rate_limit_error';
    return err?.httpStatus && err.httpStatus < 500 ? 'invalid_request_error' : 'server_error';
}

/** Build ACP prompt content blocks (text + native base64 images). */
function buildAcpPromptBlocks(text, currentMessage) {
    const blocks = [];
    for (const img of imagePartsOf(currentMessage?.content)) {
        if (img.mediaType && img.data) {
            blocks.push({ type: 'image', mimeType: img.mediaType, data: img.data });
        }
    }
    blocks.push({ type: 'text', text });
    return blocks;
}

/**
 * Primary v4 subscription path: Official Persistent Antigravity ACP Server.
 * Maintains a real multi-turn Antigravity conversation per SillyTavern chat.
 */
async function runViaAcp({ messages, model, settings, writer, signal, allowApiKey }) {
    const acp = await getAcpServer({ allowApiKey });
    await listGeminiModels({ live: false });
    const resolved = resolveGeminiModel(model, settings.gemini.effort, geminiCatalog());
    const { system, history, current, prefill, currentMessage } = splitConversation(messages);

    const continuityEnabled = settings.gemini.sessionContinuity !== false && !settings.isBackground;
    const sessionScope = `acp:${allowApiKey ? 'key' : 'sub'}`;
    const hit = continuityEnabled ? geminiSessions.match({ scope: sessionScope, systemText: system, history }) : { kind: 'miss' };

    let sessionId;
    let continued = false;
    let prevModel = null;
    let prevEffort = null;
    let promptText;

    if (hit.kind === 'continue') {
        sessionId = hit.session.id;
        continued = true;
        prevModel = hit.session.meta?.model ?? null;
        prevEffort = hit.session.meta?.effort ?? null;
        geminiSessions.markBusy(sessionId, true);

        const parts = [];
        if (hit.systemDelta) {
            parts.push(`<updated_context>\n${hit.systemDelta}\n</updated_context>`);
        }
        parts.push(...formatCurrentTurnForFold({ current, prefill, currentMessage }));
        promptText = parts.join('\n\n');
    } else {
        const systemAppend = system ? `${system}\n\n${TEXT_ONLY_PREAMBLE}` : TEXT_ONLY_PREAMBLE;
        const created = await acp.newSession({ systemAppend });
        sessionId = created?.sessionId;
        if (!sessionId) throw Object.assign(new Error('Antigravity ACP server did not return a session id'), { httpStatus: 502 });
        promptText = foldConversation(messages, { includeSystem: false });
    }

    let ok = false;
    try {
        if (resolved.baseModel && resolved.baseModel !== prevModel) {
            await acp.setConfigOption(sessionId, 'model', resolved.baseModel);
        }
        if (resolved.effort && resolved.effort !== prevEffort) {
            await acp.setConfigOption(sessionId, 'thought_level', resolved.effort).catch((err) => {
                // Models without configurable thought_level (e.g. Orchestrator) may reject it — continue gracefully.
                console.warn(`${TAG} thought_level=${resolved.effort} skipped for ${resolved.baseModel}: ${err instanceof Error ? err.message : err}`);
            });
        }

        const blocks = buildAcpPromptBlocks(promptText, currentMessage);
        console.log(`${TAG} ${resolved.baseModel}${resolved.effort ? ` (${resolved.effort})` : ''} via ACP${continued ? ' [continued session]' : ' [new session]'}${allowApiKey ? ' (agy key mode)' : ''}`);

        const result = await acp.promptTurn({
            sessionId,
            prompt: blocks,
            signal,
            onText: (delta) => writer.pushText(delta),
            onReasoning: settings.showReasoning ? (delta) => writer.pushReasoning(delta) : undefined,
        });
        if (signal?.aborted) throw abortError();
        writer.flushTail();
        ok = true;

        // Commit turn into SessionTracker when the full reply completed cleanly (no stop truncation / background one-shot).
        if (continuityEnabled && !writer.stopMatched && writer.text.trim()) {
            const committedUser = currentMessage ?? { role: 'user', content: current };
            const committedTurns = [...history, committedUser, { role: 'assistant', content: writer.text }];
            geminiSessions.commit({
                id: sessionId,
                scope: sessionScope,
                systemText: system,
                committedTurns,
                meta: { model: resolved.baseModel, effort: resolved.effort },
            });
        } else {
            geminiSessions.remove(sessionId);
            acp.closeSession(sessionId).catch(() => {});
        }

        writer.finish({ usage: mapAgyUsage(result?.usage) });
    } finally {
        if (!ok) {
            // Never reuse a session whose turn failed, timed out, or was cancelled mid-flight.
            geminiSessions.remove(sessionId);
            acp.closeSession(sessionId).catch(() => {});
        }
    }
}

async function runViaPrintAgy({ messages, model, settings, writer, signal, allowApiKey }) {
    const { currentMessage } = splitConversation(messages);
    if (hasImage(currentMessage)) {
        throw Object.assign(new Error('Images are not supported in legacy agy print mode. Use the default ACP transport or API backend.'), { httpStatus: 400 });
    }
    const omitted = (messages ?? []).filter(hasImage).length;
    if (omitted) console.warn(`${TAG} legacy print mode takes text only: ${omitted} earlier message(s) with images sent as "[image omitted]"`);

    await listGeminiModels({ live: false });
    const resolved = resolveGeminiModel(model, settings.gemini.effort, geminiCatalog());
    const { prompt, agentSections, spilledToAgent, droppedHistoryTurns } = foldConversationForAgy(messages);
    if (droppedHistoryTurns > 0) {
        console.warn(`${TAG} conversation exceeded agy's print context ceiling; dropped ${droppedHistoryTurns} oldest turn(s)`);
    }
    const effortNote = resolved.agyEffort ? ` --effort ${resolved.agyEffort}` : (resolved.effort ? ` (effort ${resolved.effort})` : '');
    const spillNote = spilledToAgent ? ' (partitioned)' : '';
    console.log(`${TAG} ${resolved.agyModel}${effortNote} via legacy print mode${allowApiKey ? ' (agy API-key mode)' : ''}${spillNote}`);

    const result = await runAgy({
        prompt,
        agentSections,
        model: resolved.agyModel,
        effort: resolved.agyEffort,
        allowApiKey,
        signal,
        onText: (delta) => writer.pushText(delta),
        onReasoning: settings.showReasoning ? (delta) => writer.pushReasoning(delta) : undefined,
    });
    if (signal?.aborted) throw abortError();
    writer.flushTail();
    writer.finish({ usage: mapAgyUsage(result?.usage) });
}

async function runViaDirectApi({ messages, model, settings, writer, signal, creds }) {
    const resolved = resolveGeminiModel(model, settings.gemini.effort, undefined, { forAgy: false });
    const extraBody = {};
    if (resolved.effort) extraBody.reasoning_effort = resolved.effort;
    if (settings.maxTokens) extraBody.max_tokens = settings.maxTokens;
    if (settings.temperature !== undefined) extraBody.temperature = settings.temperature;
    if (settings.topP !== undefined) extraBody.top_p = settings.topP;
    if (settings.stops.length) extraBody.stop = settings.stops.slice(0, 4);
    let host = creds.baseUrl;
    try { host = new URL(creds.baseUrl).host; } catch { /* not a URL */ }
    const apiModel = host === GOOGLE_HOST ? agyModelId(resolved.apiModel) : resolved.apiModel;
    console.log(`${TAG} ${apiModel} via direct API (${creds.source} → ${host}${resolved.effort ? `, effort ${resolved.effort}` : ''})`);
    await runOpenAiCompat({ baseUrl: creds.baseUrl, apiKey: creds.key, model: apiModel, messages, extraBody, writer, signal, tag: TAG });
}

export async function runGeminiChat({ req, messages, model, settings, writer, signal }) {
    const backend = settings.gemini.backend;
    const cliAvailable = !!agyLaunchSpec();
    let slot = null;
    try {
        if (backend === 'api') {
            const creds = discoverGeminiApiCredentials(req);
            if (!creds) throw Object.assign(new Error('Gemini backend "API" selected but no key found: set GEMINI_API_KEY (plus GOOGLE_GEMINI_BASE_URL for a compatible endpoint), or paste the key into SillyTavern\'s Custom API key field (plus ST_SUBSCRIPTIONS_GEMINI_BASE_URL for a non-Google endpoint).'), { httpStatus: 400 });
            return await runViaDirectApi({ messages, model, settings, writer, signal, creds });
        }

        const usePrint = settings.gemini.transport === 'print';
        const runLocal = async (allowApiKey) => {
            if (usePrint) return runViaPrintAgy({ messages, model, settings, writer, signal, allowApiKey });
            try {
                return await runViaAcp({ messages, model, settings, writer, signal, allowApiKey });
            } catch (err) {
                if (err?.acpUnsupported && !writer.didYieldContent && !signal?.aborted) {
                    console.warn(`${TAG} installed agy CLI does not support ACP (run \`agy update\` for persistent sessions); falling back to print mode`);
                    return runViaPrintAgy({ messages, model, settings, writer, signal, allowApiKey });
                }
                throw err;
            }
        };

        if (backend === 'subscription') {
            if (!cliAvailable) throw Object.assign(new Error('Antigravity CLI (agy) not found: install it from https://antigravity.google/cli and sign in by running `agy` once, or switch the Gemini backend to "API".'), { httpStatus: 400 });
            const billing = agyBilling();
            if (billing.subscriptionBlocked) throw Object.assign(new Error(billing.reason), { httpStatus: 400 });
            slot = await acquireSafetySlot({
                provider: 'gemini', backend, isBackground: settings.isBackground,
                requestSafety: settings.safety, quota: cachedAgyQuota(), signal,
            });
            await runLocal(false);
            slot.release({ ok: true });
            return;
        }

        // auto: agy as it is configured; API backend only without agy.
        if (cliAvailable) {
            const billing = agyBilling();
            slot = await acquireSafetySlot({
                provider: 'gemini', backend: billing.apiKeyMode ? 'api' : 'auto', isBackground: settings.isBackground,
                requestSafety: settings.safety, quota: cachedAgyQuota(), signal,
            });
            await runLocal(billing.apiKeyMode);
            slot.release({ ok: true });
            return;
        }
        const creds = discoverGeminiApiCredentials(req);
        if (creds) return await runViaDirectApi({ messages, model, settings, writer, signal, creds });
        throw Object.assign(new Error('Neither the Antigravity CLI (agy) nor a Gemini API key is available. Install agy and sign in, or set GEMINI_API_KEY.'), { httpStatus: 400 });
    } catch (err) {
        slot?.release({
            refusal: !!err?.refusal || err?.httpStatus === 422,
            rateLimited: !!err?.rateLimited || err?.httpStatus === 429,
        });
        if (signal?.aborted) return;
        console.error(`${TAG} request failed:`, err instanceof Error ? err.message : err);
        writer.fail(err, { status: err?.httpStatus ?? 500, type: errorType(err) });
    }
}
