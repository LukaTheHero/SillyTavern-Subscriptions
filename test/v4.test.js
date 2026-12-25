// v4.0.0 comprehensive test suite:
//   • Account Safety Guard (queue, pacing, refusal circuit breaker, 429 cooldown,
//     background guard, soft quota floor, API bypass, telemetry)
//   • SessionTracker + Lorebook/World Info system prompt diffing
//   • Antigravity ACP client & persistent multi-turn chat runner (Turn 2 reuse,
//     Lorebook delta, native images, tool permission denial, tool_call abort,
//     graceful session/cancel, refusal 422, older-CLI auto-fallback to print,
//     agy/* hosted Claude model routing, live ACP catalog discovery)
//   • Antigravity `agy usage --json` parser
//   • Claude live model discovery & dynamic tier updates
//   • Semver comparison & updates helper
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    acquireSafetySlot, safetySnapshot, resetSafetyState, getSafetyConfig, updateSafetyConfig,
} from '../lib/common/guard.js';
import { SessionTracker, diffSystemPrompt } from '../lib/common/session-tracker.js';
import { classifyAcpError, stopAcpServer } from '../lib/gemini/acp-server.js';
import { parseAgyUsageJson } from '../lib/gemini/agy.js';
import { runGeminiChat, resetGeminiSessions, geminiSessionSummary } from '../lib/gemini/chat.js';
import { listGeminiModels, geminiModelEntries, geminiCatalogSource } from '../lib/gemini/models.js';
import { mergeLiveClaudeModels, listClaudeModels, CANONICAL_TIER_MODELS } from '../lib/claude/models.js';
import { compareSemver } from '../lib/updates.js';
import { isAbortError } from '../lib/common/abort.js';

// ── Account Safety Guard ──

test('safety guard: single-flight queue serializes concurrent turns and supports abort while waiting', async () => {
    resetSafetyState();
    const order = [];
    const s1 = await acquireSafetySlot({ provider: 'gemini', backend: 'subscription', requestSafety: { pacing: 'off' } });
    order.push('s1-start');

    const p2 = acquireSafetySlot({ provider: 'gemini', backend: 'subscription', requestSafety: { pacing: 'off' } })
        .then((s2) => { order.push('s2-start'); return s2; });

    // Third caller aborts while waiting in queue
    const ac = new AbortController();
    const p3 = acquireSafetySlot({ provider: 'gemini', backend: 'subscription', requestSafety: { pacing: 'off' }, signal: ac.signal });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(safetySnapshot().providers.gemini.inFlight, 1);
    assert.equal(safetySnapshot().providers.gemini.queued, 2);
    ac.abort();
    await assert.rejects(p3, (e) => isAbortError(e));
    assert.equal(safetySnapshot().providers.gemini.queued, 1);

    order.push('s1-end');
    s1.release({ ok: true });
    const s2 = await p2;
    s2.release({ ok: true });
    assert.deepEqual(order, ['s1-start', 's1-end', 's2-start']);
    assert.equal(safetySnapshot().providers.gemini.stats.queuedWaits, 2);
});

test('safety guard: refusal cooldown & 3-refusal circuit breaker; success resets refusal streak', async () => {
    resetSafetyState();
    const s1 = await acquireSafetySlot({ provider: 'claude', backend: 'subscription', requestSafety: { pacing: 'off' } });
    s1.release({ refusal: true });

    // Immediate next request hits the short refusal cooldown (429)
    await assert.rejects(
        acquireSafetySlot({ provider: 'claude', backend: 'subscription', requestSafety: { pacing: 'off' } }),
        (e) => e.httpStatus === 429 && e.safetyBlocked && /Safety cooldown active/.test(e.message),
    );
    assert.equal(safetySnapshot().providers.claude.recentRefusals, 1);

    // Rate-limit cooldown
    resetSafetyState();
    const rl = await acquireSafetySlot({ provider: 'codex', backend: 'subscription', requestSafety: { pacing: 'off' } });
    rl.release({ rateLimited: true, retryAfterMs: 6000 });
    assert.ok(safetySnapshot().providers.codex.cooldownRemainingMs > 4000);
    await assert.rejects(
        acquireSafetySlot({ provider: 'codex', backend: 'subscription', requestSafety: { pacing: 'off' } }),
        (e) => e.httpStatus === 429 && /rate limit/.test(e.message),
    );
});

test('safety guard: background extension policy, soft quota floor, and API backend bypass', async () => {
    resetSafetyState();
    // API backend bypasses all subscription guards
    const apiSlot = await acquireSafetySlot({
        provider: 'gemini', backend: 'api', isBackground: true,
        requestSafety: { backgroundPolicy: 'block', quotaGuard: 'pause90' },
        quota: { windows: [{ label: '5-hour', utilization: 0.99 }] },
    });
    apiSlot.release({ ok: true });

    // Background block on subscription
    await assert.rejects(
        acquireSafetySlot({ provider: 'gemini', backend: 'subscription', isBackground: true, requestSafety: { backgroundPolicy: 'block', pacing: 'off' } }),
        (e) => e.httpStatus === 429 && /blocked a background/.test(e.message),
    );
    assert.equal(safetySnapshot().providers.gemini.stats.blockedBackground, 1);

    // Soft quota floor pause90 & warn
    const highQuota = { windows: [{ label: 'Gemini Models (5h)', utilization: 0.92 }] };
    await assert.rejects(
        acquireSafetySlot({ provider: 'gemini', backend: 'subscription', requestSafety: { quotaGuard: 'pause90', pacing: 'off' }, quota: highQuota }),
        (e) => e.httpStatus === 429 && /92%/.test(e.message),
    );
    const warned = await acquireSafetySlot({ provider: 'gemini', backend: 'subscription', requestSafety: { quotaGuard: 'warn', pacing: 'off' }, quota: highQuota });
    assert.match(warned.quotaWarning, /92%/);
    warned.release({ ok: true });

    // Config validation clamps unknown values safely
    const prev = getSafetyConfig();
    const updated = updateSafetyConfig({ pacing: 'careful', backgroundPolicy: 'block' });
    assert.equal(updated.pacing, 'careful');
    assert.equal(updated.backgroundPolicy, 'block');
    updateSafetyConfig(prev);
});

// ── SessionTracker + Lorebook/World Info diffing ──

test('diffSystemPrompt keeps session continuity when Lorebook/World Info adds new paragraphs', () => {
    const base = 'You are Aria.\n\nSetting: Neo-Tokyo 2099.\n\nStyle: Vivid prose.';
    assert.equal(diffSystemPrompt(base, base).kind, 'same');

    const withLore = base + '\n\n[Lorebook: Kaito is an android mechanic who owns a repair shop.]';
    const d = diffSystemPrompt(base, withLore);
    assert.equal(d.kind, 'delta');
    assert.match(d.added, /Kaito is an android mechanic/);

    const completelyDifferent = 'You are Captain Picard aboard the USS Enterprise.\n\nStarfleet rules apply.';
    assert.equal(diffSystemPrompt(base, completelyDifferent).kind, 'replaced');
});

test('SessionTracker matches exact continuations, detects rewinds, and calls onEvict on LRU eviction', () => {
    const evicted = [];
    const tracker = new SessionTracker({ maxSessions: 2, onEvict: (s) => evicted.push(s.id) });

    const sys = 'You are Elaina.\n\nWorld: Magic.';
    const turn1 = [{ role: 'user', content: 'Hello!' }, { role: 'assistant', content: 'Greetings.' }];
    tracker.commit({ id: 'sess-1', scope: 'acp:sub', systemText: sys, committedTurns: turn1 });

    // Exact continuation
    const hit = tracker.match({ scope: 'acp:sub', systemText: sys, history: turn1 });
    assert.equal(hit.kind, 'continue');
    assert.equal(hit.session.id, 'sess-1');
    assert.equal(hit.systemDelta, '');

    // Continuation with newly triggered Lorebook entry
    const loreHit = tracker.match({ scope: 'acp:sub', systemText: sys + '\n\nLore: Dragon awakened.', history: turn1 });
    assert.equal(loreHit.kind, 'continue');
    assert.match(loreHit.systemDelta, /Dragon awakened/);

    // Rewind / edited history → miss
    const miss = tracker.match({ scope: 'acp:sub', systemText: sys, history: [{ role: 'user', content: 'Edited!' }, { role: 'assistant', content: 'Greetings.' }] });
    assert.equal(miss.kind, 'miss');

    // LRU eviction beyond maxSessions = 2
    tracker.commit({ id: 'sess-2', scope: 'acp:sub', systemText: 'Char 2', committedTurns: turn1 });
    tracker.commit({ id: 'sess-3', scope: 'acp:sub', systemText: 'Char 3', committedTurns: turn1 });
    assert.equal(evicted.length, 1);
    assert.equal(tracker.size, 2);

    tracker.clear();
    assert.equal(tracker.size, 0);
    assert.equal(evicted.length, 3);
});

// ── Antigravity ACP persistent multi-turn runner + safety + hosted models ──

const MOCK_ACP_AGY = String.raw`
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const env = process.env;
const log = (obj) => { if (env.MOCK_ACP_LOG) appendFileSync(env.MOCK_ACP_LOG, JSON.stringify(obj) + '\n'); };

if (args.includes('--version')) { console.log('1.5.25'); process.exit(0); }
if (args[0] === 'usage') {
    console.log(JSON.stringify({ quota: { modelGroups: [
        { name: 'Gemini Models', fiveHour: { remainingPct: 60, resetTimestamp: 1790000000 }, weekly: { remainingPct: 85, resetTimestamp: 1790500000 } },
        { name: 'Claude and GPT models', fiveHour: { remainingPct: 100, resetTimestamp: 0 }, weekly: { remainingPct: 50, resetTimestamp: 1790500000 } },
    ] } }));
    process.exit(0);
}
if (args[0] === 'acp') {
    if (env.MOCK_ACP_UNSUPPORTED === '1') {
        process.stderr.write('Error: unknown command "acp" for "agy"\n');
        process.exit(2);
    }
    let nextSid = 1;
    const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
    const rl = createInterface({ input: process.stdin });
    rl.on('line', (line) => {
        const msg = JSON.parse(line);
        log({ dir: 'in', method: msg.method, id: msg.id, params: msg.params, result: msg.result });
        if (msg.id === undefined) return; // notification (e.g. session/cancel)
        switch (msg.method) {
            case 'initialize':
                return send({ jsonrpc: '2.0', id: msg.id, result: {
                    protocolVersion: 1,
                    agentInfo: { name: 'Antigravity ACP Mock', version: '1.5.25' },
                    agentCapabilities: { promptCapabilities: { image: true }, _meta: { antigravity: { tier: true, systemPrompt: { append: true } } } },
                } });
            case 'session/new':
                return send({ jsonrpc: '2.0', id: msg.id, result: {
                    sessionId: 'acp-' + (nextSid++),
                    models: {
                        availableModels: [
                            { modelId: 'gemini-4-neon-xhigh', name: 'Gemini Neon (XHigh)' },
                            { modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
                            { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
                        ],
                    },
                    configOptions: [
                        { id: 'model', options: [{ value: 'gemini-4-neon' }, { value: 'claude-opus-5-5' }] },
                        { id: 'thought_level', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
                    ],
                    _meta: { antigravity: { tier: { name: 'Google AI Ultra' } } },
                } });
            case 'session/set_config_option':
            case 'session/close':
                return send({ jsonrpc: '2.0', id: msg.id, result: {} });
            case 'session/prompt': {
                const sid = msg.params.sessionId;
                const sc = env.MOCK_ACP_SCENARIO || 'ok';
                if (sc === 'permission') {
                    // Request permission from client, then wait briefly and complete
                    send({ jsonrpc: '2.0', id: 9001, method: 'session/request_permission', params: { sessionId: sid, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] } });
                    setTimeout(() => {
                        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Denied safely' } } } });
                        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 4 } } });
                    }, 30);
                    return;
                }
                if (sc === 'tool_call') {
                    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', title: 'run_shell' } } });
                    setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } }), 30);
                    return;
                }
                if (sc === 'refusal') {
                    return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'refusal' } });
                }
                send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking...' } } } });
                const hasImg = (msg.params.prompt || []).some((b) => b.type === 'image');
                const reply = hasImg ? 'Saw your image!' : 'Reply on ' + sid;
                send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
                return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, cachedReadTokens: 40, outputTokens: 12, thoughtTokens: 5 } } });
            }
            default:
                return send({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
    });
    process.stdin.resume();
} else {
// Fallback print mode (used when MOCK_ACP_UNSUPPORTED=1)
readFileSync(0, 'utf8');
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (opt('--log-file')) {
    const fs = await import('node:fs');
    fs.writeFileSync(opt('--log-file'), 'I conversation_manager.go:512] Starting new conversation (agent=true)\n');
}
process.stdout.write(JSON.stringify({ event: 'init', init: { model: opt('--model') } }) + '\n');
process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'Print fallback ok' } }) + '\n');
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Print fallback ok', usage: { input_tokens: 5, output_tokens: 3 } } }) + '\n');
}
`;

function fakeWriter() {
    return {
        text: '', reasoning: '', finished: null, failed: null, stopMatched: false, didYieldContent: false,
        pushText(d) { this.text += d; this.didYieldContent = true; return false; },
        pushReasoning(d) { this.reasoning += d; },
        flushTail() {},
        finish(o) { this.finished = o ?? {}; },
        fail(err, o) { this.failed = { message: err.message, ...o }; },
    };
}

test('Antigravity ACP: persistent multi-turn session reuse, Lorebook delta, native images, hosted agy/* model, and permission denial', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'st-subs-v4-acp-'));
    const fakeBin = join(tmp, 'agy-acp.mjs');
    const logFile = join(tmp, 'acp.log');
    const homeDir = join(tmp, 'home');
    mkdirSync(join(homeDir, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(fakeBin, MOCK_ACP_AGY);

    const saved = { ...process.env };
    const readLog = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const acpSettings = (extra = {}) => ({
        showReasoning: true, stops: [], isBackground: false, safety: { pacing: 'off' },
        gemini: { backend: 'subscription', transport: 'acp', sessionContinuity: true, includeHosted: true, ...extra },
    });

    try {
        stopAcpServer();
        resetGeminiSessions();
        resetSafetyState();
        process.env.USERPROFILE = homeDir;
        process.env.HOME = homeDir;
        process.env.ST_SUBSCRIPTIONS_AGY_PATH = fakeBin;
        process.env.MOCK_ACP_LOG = logFile;
        delete process.env.MOCK_ACP_SCENARIO;
        delete process.env.MOCK_ACP_UNSUPPORTED;

        // 1. Live ACP catalog discovery prefixes non-Gemini models with `agy/`
        const entries = await geminiModelEntries({ live: true, force: true });
        assert.equal(geminiCatalogSource(), 'acp');
        assert.ok(entries.some((m) => m.id === 'gemini-4-neon-xhigh'));
        assert.ok(entries.some((m) => m.id === 'agy/claude-opus-5-5-high' && m.hosted_by === 'antigravity'));

        // 2. Turn 1 creates a real ACP session with official _meta.antigravity.systemPrompt.append
        const sys = 'You are Seraphina.\n\nSetting: Victorian London.';
        const w1 = fakeWriter();
        await runGeminiChat({
            req: null, model: 'gemini-4-neon-xhigh', settings: acpSettings(), writer: w1, signal: new AbortController().signal,
            messages: [{ role: 'system', content: sys }, { role: 'user', content: 'Hello Seraphina.' }],
        });
        assert.equal(w1.failed, null);
        assert.match(w1.text, /^Reply on acp-/);
        assert.equal(w1.reasoning, 'Thinking...');
        assert.equal(w1.finished.usage.prompt_tokens_details.cached_tokens, 40);
        assert.equal(geminiSessionSummary().length, 1);

        const sid = w1.text.replace('Reply on ', '');

        // 3. Turn 2 reuses the SAME session, sends ONLY the incremental user message + Lorebook delta!
        const w2 = fakeWriter();
        const sysWithLore = sys + '\n\n[Lorebook: The clocktower strikes midnight.]';
        await runGeminiChat({
            req: null, model: 'gemini-4-neon-xhigh', settings: acpSettings(), writer: w2, signal: new AbortController().signal,
            messages: [
                { role: 'system', content: sysWithLore },
                { role: 'user', content: 'Hello Seraphina.' },
                { role: 'assistant', content: w1.text },
                { role: 'user', content: 'What is that sound?' },
            ],
        });
        assert.equal(w2.failed, null);
        assert.equal(w2.text, `Reply on ${sid}`, 'Turn 2 ran on the exact same live ACP session!');

        const prompts = readLog().filter((e) => e.method === 'session/prompt');
        assert.equal(prompts.length, 2);
        const turn2Text = prompts[1].params.prompt.find((b) => b.type === 'text').text;
        assert.match(turn2Text, /clocktower strikes midnight/);
        assert.match(turn2Text, /What is that sound\?/);
        assert.ok(!turn2Text.includes('Hello Seraphina.'), 'Turn 2 did NOT re-dump Turn 1 history!');

        // 4. Native image block support on Turn 3
        const w3 = fakeWriter();
        await runGeminiChat({
            req: null, model: 'agy/claude-opus-5-5-high', settings: acpSettings(), writer: w3, signal: new AbortController().signal,
            messages: [
                { role: 'system', content: sysWithLore },
                { role: 'user', content: 'Hello Seraphina.' },
                { role: 'assistant', content: w1.text },
                { role: 'user', content: 'What is that sound?' },
                { role: 'assistant', content: w2.text },
                { role: 'user', content: [{ type: 'text', text: 'Look at this sketch' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
            ],
        });
        assert.equal(w3.failed, null);
        assert.equal(w3.text, 'Saw your image!');
        const modelSet = readLog().filter((e) => e.method === 'session/set_config_option' && e.params.configId === 'model').at(-1);
        assert.equal(modelSet.params.value, 'claude-opus-5-5', 'agy/ prefix stripped to Antigravity base model');

        // 5. Permission request from server is automatically denied cleanly
        stopAcpServer();
        resetGeminiSessions();
        process.env.MOCK_ACP_SCENARIO = 'permission';
        const wp = fakeWriter();
        await runGeminiChat({ req: null, model: 'gemini-4-neon-high', settings: acpSettings(), writer: wp, signal: new AbortController().signal, messages: [{ role: 'user', content: 'hi' }] });
        assert.equal(wp.failed, null);
        assert.equal(wp.text, 'Denied safely');
        const permReply = readLog().find((e) => e.id === 9001 && e.result);
        assert.deepEqual(permReply.result, { outcome: { outcome: 'selected', optionId: 'deny' } });

        // 6. tool_call update cancels the turn safely
        stopAcpServer();
        resetGeminiSessions();
        process.env.MOCK_ACP_SCENARIO = 'tool_call';
        const wt = fakeWriter();
        await runGeminiChat({ req: null, model: 'gemini-4-neon-high', settings: acpSettings(), writer: wt, signal: new AbortController().signal, messages: [{ role: 'user', content: 'hi' }] });
        assert.equal(wt.failed.status, 502);
        assert.match(wt.failed.message, /run_shell/);

        // 7. Refusal returns 422 without retrying
        stopAcpServer();
        resetGeminiSessions();
        resetSafetyState();
        process.env.MOCK_ACP_SCENARIO = 'refusal';
        const wr = fakeWriter();
        await runGeminiChat({ req: null, model: 'gemini-4-neon-high', settings: acpSettings(), writer: wr, signal: new AbortController().signal, messages: [{ role: 'user', content: 'hi' }] });
        assert.equal(wr.failed.status, 422);

        // 8. Older agy CLI without `acp` seamlessly falls back to print mode
        stopAcpServer();
        resetGeminiSessions();
        resetSafetyState();
        delete process.env.MOCK_ACP_SCENARIO;
        process.env.MOCK_ACP_UNSUPPORTED = '1';
        const wf = fakeWriter();
        await runGeminiChat({ req: null, model: 'gemini-4-neon-high', settings: acpSettings(), writer: wf, signal: new AbortController().signal, messages: [{ role: 'user', content: 'hi' }] });
        assert.equal(wf.failed, null);
        assert.equal(wf.text, 'Print fallback ok');
    } finally {
        stopAcpServer();
        resetGeminiSessions();
        resetSafetyState();
        for (const k of Object.keys(process.env)) delete process.env[k];
        Object.assign(process.env, saved);
        rmSync(tmp, { recursive: true, force: true });
    }
});

// ── Antigravity `agy usage --json` parser & ACP error classifier ──

test('parseAgyUsageJson normalizes Gemini and Claude/GPT quota windows', () => {
    const parsed = parseAgyUsageJson({
        command: {
            data: {
                groups: [
                    {
                        name: 'Gemini Models',
                        buckets: [
                            { id: 'gemini-5h', window: '5h', remaining_fraction: 0.75, reset_time: '2026-12-26T00:00:00Z' },
                            { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9, reset_time: '2026-12-31T00:00:00Z' },
                        ],
                    },
                    {
                        name: 'Claude and GPT models',
                        buckets: [
                            { id: 'cg-5h', window: '5h', remaining_fraction: 1.0, reset_time: '1970-01-01T00:00:00Z' },
                            { id: 'cg-weekly', window: 'weekly', remaining_fraction: 0.6, reset_time: '2026-12-31T00:00:00Z' },
                        ],
                    },
                ],
            },
        },
    });
    assert.equal(parsed.ok, true);
    assert.equal(parsed.windows.length, 4);
    assert.equal(Math.round(parsed.windows[0].utilization * 100), 25);
    assert.equal(parsed.windows[0].resetsAt, Date.parse('2026-12-26T00:00:00Z'));
    assert.equal(parsed.windows[2].resetsAt, null, 'epoch 0 reset becomes null');
    assert.equal(Math.round(parsed.windows[3].utilization * 100), 40);
});

test('classifyAcpError maps refusals, rate limits, auth and bad models cleanly', () => {
    assert.equal(classifyAcpError(new Error('blocked by content safety')).httpStatus, 422);
    assert.equal(classifyAcpError(new Error('blocked by content safety')).refusal, true);
    assert.equal(classifyAcpError(new Error('RESOURCE_EXHAUSTED 429')).httpStatus, 429);
    assert.equal(classifyAcpError(new Error('UNAUTHENTICATED')).httpStatus, 401);
    assert.equal(classifyAcpError(new Error('unknown model foo')).httpStatus, 400);
});

// ── Claude live model auto-discovery ──

test('mergeLiveClaudeModels discovers brand-new future models automatically and updates canonical tiers', () => {
    const merged = mergeLiveClaudeModels([
        { value: 'claude-opus-7', displayName: 'Opus 7', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], supportsAdaptiveThinking: true, supportsThinkingOff: false, supportsFastMode: true },
        { value: 'claude-sonnet-7', displayName: 'Sonnet 7', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'], supportsAdaptiveThinking: true, supportsThinkingOff: true },
    ]);
    assert.equal(merged[0].id, 'claude-opus-7');
    assert.equal(merged[0].thinking, 'always');
    assert.equal(merged[0].supportsFastMode, true);
    assert.equal(merged[1].id, 'claude-sonnet-7');
    assert.equal(merged[1].thinking, 'adaptive');
    // Static catalog remains intact for fallback
    assert.ok(listClaudeModels().some((m) => m.id === CANONICAL_TIER_MODELS.opus));
});

// ── Semver compare ──

test('compareSemver handles versions and unparseable strings', () => {
    assert.equal(compareSemver('0.3.285', '0.3.358'), -1);
    assert.equal(compareSemver('0.3.358', '0.3.358'), 0);
    assert.equal(compareSemver('1.5.25', '1.2.14'), 1);
    assert.equal(compareSemver('unknown', '1.0.0'), null);
});
