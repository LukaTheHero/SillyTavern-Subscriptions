// ──────────────────────────────────────────────
// Claude model catalog — live auto-discovery + request parsing
// ──────────────────────────────────────────────
//
// In v4, Claude's model catalog is LIVE-DISCOVERED directly from the installed
// Claude Code CLI via the Agent SDK's zero-token `initializationResult().models`
// (no messages sent, zero quota spent). Whenever Anthropic ships a new model
// (Opus 5.6, Fable 5.2, Sonnet 5.6, Haiku 5.5, or future 6.x releases), the
// plugin automatically discovers its canonical id, display name, supported
// effort levels, adaptive thinking, thinking-off support, and fast-mode
// eligibility — without hardcoding or waiting for a plugin release.
//
// The static table below is only the offline/fallback baseline and historical
// model reference (so older models like Opus 5.5 / 4.8 / 4.6 remain selectable
// alongside the live tier defaults).

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadSdk, resolveClaudeExecutable, claudeCliSummary, recordCliVersion } from './sdk-loader.js';
import { runtimeDir } from '../common/runtime.js';

const TAG = '[subscriptions/claude]';
const CACHE_TTL_MS = 30 * 60 * 1000;
const FAILURE_BACKOFF_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 15_000;

const TIER_ENV = {
    fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL',
    opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
    sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
    haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
};

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const ALL_EFFORTS = EFFORT_LEVELS;
const NO_XHIGH = ['low', 'medium', 'high', 'max'];

const M = 1_000_000;
const K200 = 200_000;

// Dynamic tier defaults — updated automatically whenever live discovery runs.
export const CANONICAL_TIER_MODELS = {
    fable: 'claude-fable-5-2',
    opus: 'claude-opus-5-6',
    sonnet: 'claude-sonnet-5-6',
    haiku: 'claude-haiku-5-5',
};

/** Static baseline + historical models (live discovered models are merged ahead of these). */
export const CLAUDE_MODELS = [
    { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', tier: 'opus', context: M, native1m: true, thinking: 'always', efforts: ALL_EFFORTS, defaultEffort: 'medium' },
    { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', tier: 'fable', context: M, native1m: true, thinking: 'always', efforts: ALL_EFFORTS, defaultEffort: 'high', supportsFastMode: true },
    { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', tier: 'sonnet', context: M, native1m: true, thinking: 'always', efforts: ALL_EFFORTS, defaultEffort: 'medium' },
    { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', tier: 'haiku', context: M, native1m: true, thinking: 'always', efforts: ALL_EFFORTS, defaultEffort: 'medium' },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', tier: 'opus', context: M, native1m: true, thinking: 'always', efforts: ALL_EFFORTS, defaultEffort: 'medium' },
    { id: 'claude-fable-5-1', name: 'Claude Fable 5.1', tier: 'fable', context: M, native1m: true, thinking: 'always', efforts: ALL_EFFORTS, defaultEffort: 'high' },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', tier: 'sonnet', context: M, native1m: true, thinking: 'always', efforts: ALL_EFFORTS, defaultEffort: 'medium' },
    { id: 'claude-opus-5', name: 'Claude Opus 5', tier: 'opus', context: M, native1m: true, thinking: 'adaptive', efforts: ALL_EFFORTS, defaultEffort: 'high' },
    { id: 'claude-fable-5', name: 'Claude Fable 5', tier: 'fable', context: M, native1m: true, thinking: 'always', efforts: ALL_EFFORTS, defaultEffort: 'high' },
    { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', tier: 'sonnet', context: M, native1m: true, thinking: 'adaptive', efforts: ALL_EFFORTS, defaultEffort: 'high' },
    { id: 'claude-opus-4-8', name: 'Claude Opus 4.8', tier: 'opus', context: M, native1m: true, thinking: 'adaptive', efforts: ALL_EFFORTS, defaultEffort: 'high' },
    { id: 'claude-opus-4-7', name: 'Claude Opus 4.7', tier: 'opus', context: M, native1m: true, thinking: 'adaptive', efforts: ALL_EFFORTS, defaultEffort: 'xhigh' },
    { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', tier: 'opus', context: K200, oneMVariant: true, thinking: 'hybrid', efforts: NO_XHIGH, defaultEffort: 'high' },
    { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', tier: 'sonnet', context: K200, oneMVariant: true, thinking: 'hybrid', efforts: NO_XHIGH, defaultEffort: 'high' },
    { id: 'claude-opus-4-5', name: 'Claude Opus 4.5', tier: 'opus', context: K200, thinking: 'budget', efforts: [], defaultEffort: null },
    { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', tier: 'sonnet', context: K200, thinking: 'budget', efforts: [], defaultEffort: null },
    { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', tier: 'haiku', context: K200, thinking: 'budget', efforts: [], defaultEffort: null },
];

const ONE_M_SUFFIX = '[1m]';
const BARE_ALIAS_RE = /^(opus|sonnet|haiku|fable|mythos)$/;

let liveCache = { at: 0, failedAt: 0, source: 'static', models: CLAUDE_MODELS };
let inflightDiscover = null;

function diskCachePath() {
    try { return join(runtimeDir(), 'claude-models-cache.json'); } catch { return null; }
}

/** Pretty-print a Claude model id when live metadata only gives a bare alias displayName ("Opus"). */
function prettyClaudeName(id, info) {
    const desc = String(info?.description ?? '');
    const m = desc.match(/^([A-Za-z]+\s+\d+(?:\.\d+)?)\b/);
    if (m) return `Claude ${m[1]}`;
    const raw = String(id).replace(/^claude-/i, '');
    const parts = raw.split('-');
    if (parts.length >= 2) {
        const family = parts[0].charAt(0).toUpperCase() + parts[0].slice(1);
        const ver = parts.slice(1).join('.');
        return `Claude ${family} ${ver}`;
    }
    return info?.displayName ? `Claude ${info.displayName}` : id;
}

/** Convert SDK `ModelInfo[]` from `initializationResult().models` into merged catalog entries. */
export function mergeLiveClaudeModels(sdkModels) {
    if (!Array.isArray(sdkModels) || sdkModels.length === 0) return null;
    const byId = new Map();
    const discoveredOrder = [];

    for (const m of sdkModels) {
        if (!m || typeof m !== 'object') continue;
        const val = String(m.value ?? '').trim();
        const resolved = String(m.resolvedModel ?? '').trim();
        const canonical = resolved || val;
        if (!canonical || canonical === 'default') continue;

        const id = canonicalClaudeModelId(canonical);
        const tier = guessTier(id);
        if (['opus', 'fable', 'sonnet', 'haiku'].includes(val.toLowerCase()) && id.startsWith('claude-')) {
            CANONICAL_TIER_MODELS[val.toLowerCase()] = id;
        }
        if (byId.has(id)) continue;

        const base = CLAUDE_MODELS.find((x) => x.id === id);
        let thinking = base?.thinking ?? guessThinking(id);
        if (m.supportsThinkingOff === false) thinking = 'always';
        else if (m.supportsThinkingOff === true && m.supportsAdaptiveThinking === true) thinking = 'adaptive';
        else if (m.supportsAdaptiveThinking === true && thinking === 'budget') thinking = 'adaptive';

        const efforts = Array.isArray(m.supportedEffortLevels) && m.supportedEffortLevels.length
            ? m.supportedEffortLevels.filter((e) => EFFORT_LEVELS.includes(e))
            : (m.supportsEffort === false ? [] : (base?.efforts ?? ALL_EFFORTS));

        const entry = {
            id,
            name: base?.name ?? prettyClaudeName(id, m),
            tier,
            context: base?.context ?? M,
            native1m: base ? !!base.native1m : true,
            ...(base?.oneMVariant ? { oneMVariant: true } : {}),
            thinking,
            efforts,
            defaultEffort: base?.defaultEffort ?? (efforts.includes('medium') ? 'medium' : (efforts[0] ?? null)),
            supportsFastMode: typeof m.supportsFastMode === 'boolean' ? m.supportsFastMode : !!base?.supportsFastMode,
            liveDiscovered: true,
        };
        byId.set(id, entry);
        discoveredOrder.push(entry);
    }

    if (discoveredOrder.length === 0) return null;

    // Append static/historical models not already covered by the live tier rows.
    for (const s of CLAUDE_MODELS) {
        if (!byId.has(s.id)) {
            byId.set(s.id, s);
            discoveredOrder.push(s);
        }
    }
    return discoveredOrder;
}

function loadDiskCache() {
    try {
        const p = diskCachePath();
        if (!p || !existsSync(p)) return null;
        const parsed = JSON.parse(readFileSync(p, 'utf8'));
        if (Array.isArray(parsed?.models) && parsed.models.length && typeof parsed.at === 'number') {
            if (parsed.tiers && typeof parsed.tiers === 'object') Object.assign(CANONICAL_TIER_MODELS, parsed.tiers);
            return parsed;
        }
    } catch { /* ignore */ }
    return null;
}

function saveDiskCache(models) {
    try {
        const p = diskCachePath();
        if (!p) return;
        writeFileSync(p, JSON.stringify({ at: Date.now(), tiers: CANONICAL_TIER_MODELS, models }, null, 2), 'utf8');
    } catch { /* best effort */ }
}

/** Zero-token live probe of `initializationResult().models` via the official Agent SDK. */
async function probeSdkModels() {
    const cli = claudeCliSummary({ withVersion: false });
    if (!cli.path) return null;
    const sdk = await loadSdk();
    const ac = new AbortController();
    let release;
    const gate = new Promise((r) => { release = r; });
    async function* heldPrompt() {
        await gate;
        yield { type: 'user', message: { role: 'user', content: '' }, parent_tool_use_id: null };
    }

    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
        if (v === undefined) continue;
        if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_AGENT_SDK_|CLAUDECODE|OTEL_)/i.test(k)) continue;
        env[k] = v;
    }
    env.DISABLE_AUTOUPDATER = '1';

    const options = {
        abortController: ac,
        env,
        cwd: runtimeDir('SillyTavern-chat'),
        tools: [],
        skills: [],
        settingSources: [],
        mcpServers: {},
        strictMcpConfig: true,
        permissionMode: 'dontAsk',
        persistSession: false,
        maxTurns: 1,
    };
    const exe = resolveClaudeExecutable();
    if (exe) options.pathToClaudeCodeExecutable = exe.path;

    let timer = null;
    try {
        const handle = sdk.query({ prompt: heldPrompt(), options });
        if (typeof handle?.initializationResult !== 'function') return null;
        const init = await Promise.race([
            handle.initializationResult(),
            new Promise((_, rej) => {
                timer = setTimeout(() => rej(new Error('Claude model probe timed out')), PROBE_TIMEOUT_MS);
                timer.unref?.();
            }),
        ]);
        if (init?.claude_code_version) recordCliVersion(init.claude_code_version);
        const merged = mergeLiveClaudeModels(init?.models);
        if (merged) {
            liveCache = { at: Date.now(), failedAt: 0, source: 'sdk-live', models: merged };
            saveDiskCache(merged);
            return merged;
        }
        return null;
    } catch (err) {
        console.warn(`${TAG} live Claude model discovery unavailable (using ${liveCache.source}): ${err instanceof Error ? err.message : err}`);
        liveCache = { ...liveCache, failedAt: Date.now() };
        return null;
    } finally {
        if (timer) clearTimeout(timer);
        ac.abort();
        release?.();
    }
}

/**
 * Live-discover Claude models from the installed Agent SDK / CLI.
 * Zero API messages sent; cached 30 min in memory + on disk.
 */
export async function discoverClaudeModels({ live = true, force = false } = {}) {
    if (!force && liveCache.source === 'static') {
        const disk = loadDiskCache();
        if (disk && Date.now() - disk.at < CACHE_TTL_MS) {
            liveCache = { at: disk.at, failedAt: 0, source: 'sdk-cache', models: disk.models };
        }
    }
    const now = Date.now();
    const isLive = liveCache.source === 'sdk-live' || liveCache.source === 'sdk-cache';
    const fresh = (isLive && now - liveCache.at < CACHE_TTL_MS) || (liveCache.failedAt && now - liveCache.failedAt < FAILURE_BACKOFF_MS);
    if (!force && fresh) return liveCache.models;
    if (!live) return liveCache.models;
    inflightDiscover ??= probeSdkModels().finally(() => { inflightDiscover = null; });
    await inflightDiscover;
    return liveCache.models;
}

/** Record live models discovered during an actual chat turn's `initializationResult()`. */
export function ingestLiveClaudeModels(sdkModels) {
    const merged = mergeLiveClaudeModels(sdkModels);
    if (!merged) return;
    liveCache = { at: Date.now(), failedAt: 0, source: 'sdk-live', models: merged };
    saveDiskCache(merged);
}

export function claudeCatalogSource() {
    return liveCache.source;
}

export function activeClaudeModels() {
    return liveCache.models;
}

function catalogEntry(baseId) {
    const raw = String(baseId).toLowerCase();
    const normalized = raw.replace(/\./g, '-');
    return liveCache.models.find((m) => m.id === raw || m.id === normalized)
        || CLAUDE_MODELS.find((m) => m.id === raw || m.id === normalized)
        || null;
}

/** Tier guess for model IDs not yet in any catalog (forward compatibility). */
function guessTier(id) {
    const s = String(id).toLowerCase();
    if (s.includes('fable') || s.includes('mythos')) return 'fable';
    if (s.includes('opus')) return 'opus';
    if (s.includes('haiku')) return 'haiku';
    return 'sonnet';
}

/** Thinking family for ids outside the catalog (future models default to adaptive/always). */
function guessThinking(id) {
    const s = String(id).toLowerCase();
    if (s.includes('fable') || s.includes('mythos')) return 'always';
    if (/claude-(?:opus|sonnet|haiku)-(?:5-[5-9]|[6-9]|\d{2,})/.test(s)) return 'always';
    if (/claude-opus-(?:4-(?:[7-9]|\d{2,})|[5-9]|\d{2,})/.test(s)) return 'adaptive';
    if (/claude-sonnet-(?:[5-9]|\d{2,})/.test(s)) return 'adaptive';
    if (/claude-haiku-(?:[5-9]|\d{2,})/.test(s)) return 'adaptive';
    return 'budget';
}

/** Always-thinking or adaptive-native family (no fixed thinking budgets). */
export function isAdaptiveOnlyModel(id) {
    const s = String(id).toLowerCase().replace(/\[1m\]$/, '');
    const entry = catalogEntry(s);
    const family = entry ? entry.thinking : guessThinking(s);
    return family === 'always' || family === 'adaptive';
}

/** Canonical form of a served/requested model id: no [1m], date stamp or -fast suffix. */
export function canonicalClaudeModelId(id) {
    return String(id ?? '')
        .trim()
        .toLowerCase()
        .replace(/\[1m\]$/, '')
        .replace(/\./g, '-')
        .replace(/-fast$/, '')
        .replace(/-\d{8}(?:-v\d+(?::\d+)?)?$/, '');
}

/**
 * Parse the model string from the request into everything the SDK call needs.
 */
export function parseClaudeModel(requested) {
    const raw = String(requested).trim();
    const lower = raw.toLowerCase();
    const wants1m = lower.endsWith(ONE_M_SUFFIX);
    let rawBaseId = wants1m ? raw.slice(0, -ONE_M_SUFFIX.length) : raw;
    const bare = rawBaseId.toLowerCase().match(BARE_ALIAS_RE);
    if (bare) {
        const tierKey = bare[1] === 'mythos' ? 'fable' : bare[1];
        rawBaseId = CANONICAL_TIER_MODELS[tierKey];
    }

    const entry = catalogEntry(rawBaseId);
    const baseId = entry ? entry.id : (/^claude-/i.test(rawBaseId) ? rawBaseId.toLowerCase().replace(/\./g, '-') : rawBaseId);
    const tier = entry ? entry.tier : guessTier(baseId);
    const thinking = entry ? entry.thinking : guessThinking(baseId);

    const envPins = {};
    for (const [t, envVar] of Object.entries(TIER_ENV)) envPins[envVar] = CANONICAL_TIER_MODELS[t];
    envPins[TIER_ENV[tier]] = baseId;

    const oneM = wants1m && (entry ? !!entry.oneMVariant : true);
    const sdkModel = oneM ? `${tier}${ONE_M_SUFFIX}` : baseId;
    const context = entry ? (oneM ? M : entry.context) : (oneM ? M : K200);

    return {
        requested: raw,
        baseId,
        name: entry ? entry.name : null,
        tier,
        oneM,
        sdkModel,
        envPins,
        thinking,
        adaptiveOnly: thinking === 'always' || thinking === 'adaptive',
        efforts: entry ? entry.efforts : ALL_EFFORTS,
        supportsFastMode: !!entry?.supportsFastMode,
        known: !!entry,
        context,
    };
}

/** Clamp a requested effort to what the model accepts. */
export function clampClaudeEffort(modelInfo, effort) {
    if (!effort) return undefined;
    const allowed = modelInfo?.efforts ?? ALL_EFFORTS;
    if (!allowed.length) return undefined;
    if (allowed.includes(effort)) return effort;
    const want = EFFORT_LEVELS.indexOf(effort);
    for (let i = want; i >= 0; i--) if (allowed.includes(EFFORT_LEVELS[i])) return EFFORT_LEVELS[i];
    return allowed[0];
}

// ── Extra Usage / 1M cooldown (probe pattern) ──

const EXTRA_USAGE_RETRY_MS = 60 * 60 * 1000;
let extraUsageUnavailableAt = 0;

export function recordExtendedContextUnavailable() {
    extraUsageUnavailableAt = Date.now();
}

export function isExtendedContextKnownUnavailable() {
    return extraUsageUnavailableAt > 0 && Date.now() - extraUsageUnavailableAt < EXTRA_USAGE_RETRY_MS;
}

export function resetExtendedContextUnavailable() {
    extraUsageUnavailableAt = 0;
}

function formatModels(models) {
    const data = [];
    for (const m of models) {
        const common = {
            object: 'model',
            created: 0,
            owned_by: 'anthropic',
            provider: 'claude',
            thinking: m.thinking,
            reasoning_efforts: m.efforts,
            default_effort: m.defaultEffort,
            supports_fast_mode: !!m.supportsFastMode,
            live: !!m.liveDiscovered,
        };
        data.push({ id: m.id, display_name: m.name, context_window: m.context, ...common });
        if (m.oneMVariant) {
            data.push({ id: `${m.id}${ONE_M_SUFFIX}`, display_name: `${m.name} (1M context)`, context_window: M, ...common });
        }
    }
    return data;
}

/** Synchronous model list from the current live/cached/static catalog. */
export function listClaudeModels() {
    return formatModels(liveCache.models);
}

/** Async model list that performs live discovery when stale. */
export async function claudeModelEntries({ live = true, force = false } = {}) {
    const models = await discoverClaudeModels({ live, force });
    return formatModels(models);
}
