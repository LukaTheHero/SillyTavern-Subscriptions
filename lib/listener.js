// ──────────────────────────────────────────────
// Standalone HTTP listener (separate from SillyTavern's Express app)
// ──────────────────────────────────────────────
//
// Routes (chat & models also available under /claude, /codex and /gemini prefixes):
//   GET  /status                 aggregate health + safety + sessions (?deep=1)
//   GET  /v1/models              unified live model list (?refresh=1)
//   GET  /v1/usage/quota         Claude + Codex + Antigravity/Gemini quota
//   GET  /safety                 safety guard config & telemetry
//   POST /safety                 update non-billing safety guardrails
//   POST /sessions/reset         reset cached multi-turn sessions
//   GET  /updates                check SDK & CLI updates (?force=1)
//   POST /updates/claude-sdk     upgrade @anthropic-ai/claude-agent-sdk
//   POST /v1/chat/completions    chat (SSE + JSON) — routed by model id
//   POST /v1/embeddings          always 501

import express from 'express';
import { timingSafeEqual } from 'node:crypto';

import { extractRequestSettings } from './settings.js';
import { resolveProvider, PROVIDERS, PROVIDER_LABELS } from './router.js';
import { CompletionWriter } from './common/completion.js';
import { partitionConversation } from './common/messages.js';
import { unifiedModelList } from './models.js';
import { aggregateStatus, setListenerInfo } from './status.js';
import { runClaudeChat, resetClaudeSessions } from './claude/chat.js';
import { runCodexChat, resetCodexSessions } from './codex/chat.js';
import { runGeminiChat, resetGeminiSessions } from './gemini/chat.js';
import { claudeQuota } from './claude/oauth.js';
import { codexRateLimits, codexStatus } from './codex/status.js';
import { claudeStatus } from './claude/status.js';
import { geminiStatus } from './gemini/status.js';
import { agyUsage } from './gemini/agy.js';
import { isAbortError } from './common/abort.js';
import { safetySnapshot, updateSafetyConfig, resetSafetyState } from './common/guard.js';
import { checkUpdates, updateClaudeSdk } from './updates.js';

const TAG = '[subscriptions]';
const SHUTDOWN_GRACE_MS = 2000;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,127}$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

let serverInstance = null;
const inflight = new Set();

function allowCors(req, res, next) {
    const origin = req.headers.origin;
    if (origin && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Subscriptions-Token');
    next();
}

function safe(fn) {
    return (req, res, next) => {
        Promise.resolve(fn(req, res, next)).catch((err) => {
            console.error(`${TAG} route ${req.method} ${req.path} failed:`, err);
            if (res.headersSent) { try { res.end(); } catch { /* socket gone */ } return; }
            res.status(500).json({ error: { message: err instanceof Error ? err.message : String(err), type: 'server_error' } });
        });
    };
}

const isTrue = (v) => /^(1|true|yes)$/i.test(String(v ?? ''));
const isDeep = (req) => isTrue(req.query?.deep);

const RUNNERS = { claude: runClaudeChat, codex: runCodexChat, gemini: runGeminiChat };
const STATUS = { claude: claudeStatus, codex: (o) => codexStatus(o), gemini: (o) => geminiStatus(o) };

// ── Access control ──

export function isLoopbackHost(host) {
    const h = String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    return LOOPBACK_HOSTS.has(h) || /^127(?:\.\d{1,3}){3}$/.test(h);
}

function hostHeaderName(value) {
    const v = String(value ?? '').trim().toLowerCase();
    if (!v) return '';
    if (v.startsWith('[')) return v.slice(1, v.indexOf(']') > 0 ? v.indexOf(']') : undefined);
    const colon = v.lastIndexOf(':');
    return colon > -1 && v.indexOf(':') === colon ? v.slice(0, colon) : v;
}

function allowedExtraHosts() {
    return String(process.env.ST_SUBSCRIPTIONS_ALLOWED_HOSTS ?? '')
        .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function tokenMatches(sent, expected) {
    const a = Buffer.from(String(sent ?? ''));
    const b = Buffer.from(String(expected ?? ''));
    return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

export function accessGuard({ bindHost, token }) {
    const loopbackBind = isLoopbackHost(bindHost);
    const extra = allowedExtraHosts();
    return (req, res, next) => {
        if (req.method === 'OPTIONS') return next();
        if (loopbackBind) {
            const name = hostHeaderName(req.headers.host);
            if (name && !isLoopbackHost(name) && !extra.includes(name)) {
                return res.status(403).json({ error: { message: `Host "${name}" is not allowed (loopback only; add it to ST_SUBSCRIPTIONS_ALLOWED_HOSTS if intended).`, type: 'forbidden' } });
            }
            return next();
        }
        if (!tokenMatches(req.headers['x-subscriptions-token'], token)) {
            return res.status(401).json({ error: { message: 'Missing or wrong X-Subscriptions-Token header.', type: 'unauthorized' } });
        }
        return next();
    };
}

// ── Chat ──

export async function handleChatCompletions(req, res, pathProvider = null) {
    const body = req.body || {};
    const messages = body.messages;
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!Array.isArray(messages) || messages.length === 0 || !model) {
        return res.status(400).json({ error: { message: 'messages[] (non-empty) and model are required', type: 'invalid_request_error' } });
    }
    if (!MODEL_ID_RE.test(model)) {
        return res.status(400).json({ error: { message: `Invalid model id ${JSON.stringify(model.slice(0, 80))}`, type: 'invalid_request_error' } });
    }

    const settings = extractRequestSettings(body);
    const { provider, reason } = resolveProvider({ model, pathProvider, settingsProvider: settings.provider });
    if (!provider) {
        return res.status(400).json({
            error: {
                message: `Cannot tell which subscription serves model "${model}". Use a model id from /v1/models ` +
                    '(claude-*, gpt-*/o*, gemini-*, agy/*), connect through a provider prefix (/claude/v1, /codex/v1, /gemini/v1), ' +
                    'or send subscriptions.provider in the request body.',
                type: 'invalid_request_error',
            },
        });
    }

    const ac = new AbortController();
    const onResClose = () => { if (!res.writableFinished) ac.abort(); };
    res.on('close', onResClose);
    if (res.destroyed || req.socket?.destroyed) ac.abort();
    inflight.add(ac);

    const writer = new CompletionWriter({
        res,
        stream: body.stream === true,
        model,
        stops: settings.stops,
        showReasoning: settings.showReasoning,
        idPrefix: `chatcmpl-${provider}`,
    });
    const { prefill } = partitionConversation(messages);
    if (prefill) writer.setPrefill(prefill);
    if (writer.stream && typeof writer.startHeartbeat === 'function') writer.startHeartbeat();
    if (reason !== 'model') console.log(`${TAG} provider ${provider} chosen by ${reason} for model ${model}`);

    try {
        await RUNNERS[provider]({ req, res, messages, model, settings, writer, signal: ac.signal });
    } catch (err) {
        if (ac.signal.aborted && isAbortError(err)) {
            // Client left or plugin stopping
        } else {
            console.error(`${TAG} unhandled ${provider} error:`, err);
        }
        try { writer.fail(err instanceof Error ? err : new Error(String(err)), { status: err?.httpStatus ?? 500 }); } catch { /* socket gone */ }
    } finally {
        res.off('close', onResClose);
        inflight.delete(ac);
        if (!res.writableEnded && ac.signal.aborted) { try { res.end(); } catch { /* ignore */ } }
    }
}

export function rejectEmbeddings(_req, res) {
    return res.status(501).json({
        error: {
            message: 'The Subscriptions proxy does not support embeddings. Configure a separate embedding source (OpenAI, Google, or local).',
            type: 'not_supported',
        },
    });
}

export async function handleStatus(req, res) {
    res.json(await aggregateStatus({ deep: isDeep(req) }));
}

export async function handleQuota(req, res) {
    const deep = isDeep(req);
    const [claude, codex, gemini] = await Promise.all([
        claudeQuota().catch((e) => ({ ok: false, message: String(e?.message ?? e) })),
        codexRateLimits({ startServer: deep }).catch(() => null),
        agyUsage({ force: deep }).catch(() => null),
    ]);
    res.json({ ok: true, claude, codex, gemini, fetchedAt: Date.now() });
}

export async function handleModels(req, res, only = null) {
    try {
        const force = isTrue(req.query?.refresh) || isTrue(req.query?.force);
        const includeHosted = req.query?.include_hosted === undefined ? true : isTrue(req.query?.include_hosted);
        const list = await unifiedModelList({ only, force, includeHosted });
        res.json(list);
    } catch (err) {
        res.status(500).json({ error: { message: err instanceof Error ? err.message : String(err), type: 'server_error' } });
    }
}

export async function handleGetSafety(_req, res) {
    res.json({ ok: true, ...safetySnapshot() });
}

export async function handlePostSafety(req, res) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (body.clearCooldowns === true) resetSafetyState();
    const config = updateSafetyConfig(body);
    res.json({ ok: true, config, ...safetySnapshot() });
}

export async function handleResetSessions(req, res) {
    const provider = String(req.body?.provider ?? req.query?.provider ?? 'all').toLowerCase();
    const cleared = {};
    if (provider === 'all' || provider === 'claude') cleared.claude = resetClaudeSessions();
    if (provider === 'all' || provider === 'codex') cleared.codex = resetCodexSessions();
    if (provider === 'all' || provider === 'gemini') cleared.gemini = resetGeminiSessions();
    res.json({ ok: true, cleared });
}

export async function handleUpdates(req, res) {
    const force = isTrue(req.query?.force) || isTrue(req.query?.refresh);
    res.json({ ok: true, ...(await checkUpdates({ force })) });
}

export async function handleUpdateClaudeSdk(_req, res) {
    const result = await updateClaudeSdk();
    res.status(result.ok ? 200 : 500).json(result);
}

function jsonErrors(err, req, res, _next) {
    if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
    let status = err?.status || err?.statusCode || 500;
    let message = err instanceof Error ? err.message : String(err);
    if (err?.type === 'entity.too.large') { status = 413; message = 'Request body too large.'; }
    else if (err?.type === 'entity.parse.failed') { status = 400; message = 'Request body is not valid JSON.'; }
    if (status >= 500) console.error(`${TAG} ${req.method} ${req.path} failed:`, err);
    res.status(status).json({ error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error' } });
}

export function buildApp({ bindHost = '127.0.0.1', token } = {}) {
    const app = express();
    app.disable('x-powered-by');
    app.use(accessGuard({ bindHost, token }));
    app.use(express.json({ limit: '100mb' }));

    app.get('/', allowCors, (_req, res) => res.json({
        plugin: 'subscriptions',
        providers: PROVIDERS.map((p) => ({ id: p, label: PROVIDER_LABELS[p], endpoint: `/${p}/v1` })),
        endpoints: ['/status', '/v1/models', '/v1/usage/quota', '/safety', '/sessions/reset', '/updates', '/v1/chat/completions'],
    }));
    app.get('/status', allowCors, safe(handleStatus));
    app.get('/v1/models', allowCors, safe((req, res) => handleModels(req, res, null)));
    app.get('/v1/usage/quota', allowCors, safe(handleQuota));
    app.get('/safety', allowCors, safe(handleGetSafety));
    app.post('/safety', allowCors, safe(handlePostSafety));
    app.post('/sessions/reset', allowCors, safe(handleResetSessions));
    app.get('/updates', allowCors, safe(handleUpdates));
    app.post('/updates/claude-sdk', allowCors, safe(handleUpdateClaudeSdk));
    app.options(
        ['/status', '/v1/models', '/v1/usage/quota', '/safety', '/sessions/reset', '/updates', '/updates/claude-sdk', '/:provider(claude|codex|gemini)/status', '/:provider(claude|codex|gemini)/v1/models'],
        allowCors,
        (_req, res) => res.sendStatus(204),
    );
    app.post('/v1/chat/completions', safe((req, res) => handleChatCompletions(req, res, null)));
    app.post('/v1/embeddings', rejectEmbeddings);

    app.get('/:provider(claude|codex|gemini)/status', allowCors, safe(async (req, res) => {
        res.json(await STATUS[req.params.provider]({ deep: isDeep(req) }));
    }));
    app.get('/:provider(claude|codex|gemini)/v1/models', allowCors, safe((req, res) => handleModels(req, res, req.params.provider)));
    app.post('/:provider(claude|codex|gemini)/v1/chat/completions', safe((req, res) => handleChatCompletions(req, res, req.params.provider)));
    app.post('/:provider(claude|codex|gemini)/v1/embeddings', rejectEmbeddings);

    app.use(jsonErrors);
    return app;
}

export function startStandaloneListener({ port, host }) {
    if (serverInstance) return Promise.resolve(serverInstance);
    const token = String(process.env.ST_SUBSCRIPTIONS_TOKEN ?? '').trim();
    if (!isLoopbackHost(host) && !token) {
        const err = new Error(
            `refusing to listen on ${host}: a non-loopback listener would let anyone who can reach it spend your subscriptions. ` +
            'Set ST_SUBSCRIPTIONS_TOKEN (and send it as the X-Subscriptions-Token header via "Include Headers"), or keep ST_SUBSCRIPTIONS_HOST at 127.0.0.1.',
        );
        console.error(`${TAG} ${err.message}`);
        return Promise.reject(err);
    }
    const app = buildApp({ bindHost: host, token });
    return new Promise((resolve, reject) => {
        const server = app.listen(port, host, () => {
            serverInstance = server;
            setListenerInfo({ host, port, running: true });
            console.log(`${TAG} standalone listener: http://${host}:${port}/v1 (per-provider: /claude/v1, /codex/v1, /gemini/v1)`);
            resolve(server);
        });
        server.on('error', (err) => {
            if (err && err.code === 'EADDRINUSE') {
                console.error(
                    `${TAG} port ${port} is already in use. If the old SillyTavern-ClaudeSubscription plugin is still installed in plugins/, ` +
                    'remove it (this plugin replaces it). Otherwise set ST_SUBSCRIPTIONS_PORT to a free port and update the Endpoint in the Subscriptions panel.',
                );
            } else {
                console.error(`${TAG} listener error:`, err);
            }
            reject(err);
        });
    });
}

export function stopStandaloneListener() {
    if (!serverInstance) return Promise.resolve();
    const server = serverInstance;
    serverInstance = null;
    for (const ac of inflight) ac.abort();
    return new Promise((resolve) => {
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            setListenerInfo({ running: false });
            resolve();
        };
        server.close(finish);
        server.closeIdleConnections?.();
        const force = setTimeout(() => server.closeAllConnections?.(), SHUTDOWN_GRACE_MS);
        const hard = setTimeout(finish, SHUTDOWN_GRACE_MS + 1000);
        force.unref?.();
        hard.unref?.();
    });
}
