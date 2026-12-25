// ──────────────────────────────────────────────
// Gemini / Antigravity model catalog (100% live-discoverable)
// ──────────────────────────────────────────────
//
// Live discovery order:
//   1. `agy acp` `session/new` (`models.availableModels` + `configOptions`)
//      — gives exact model ids, display names, base models, and supported
//      thought levels (`low`, `medium`, `high`, `xhigh`, `max`, or any future
//      levels Antigravity adds).
//   2. `agy models` CLI output fallback.
//   3. Up-to-date static snapshot fallback when `agy` is unavailable/offline.
//
// Antigravity also hosts third-party models (e.g. Claude Opus/Sonnet 5.5) under
// your Antigravity quota. To prevent collisions with Anthropic Claude Max in
// the unified `/v1/models` list, non-Gemini Antigravity models are exposed with
// an explicit `agy/` prefix (`agy/claude-opus-5-5-high` → "Antigravity · Claude
// Opus 5.5 (High)"), which router.js routes directly back to Antigravity.

import { agyLaunchSpec, agyListModels } from './agy.js';
import { getAcpServer, peekAcpServer } from './acp-server.js';

const TAG = '[subscriptions/gemini]';
const CACHE_TTL_MS = 30 * 60 * 1000;
const FAILURE_BACKOFF_MS = 5 * 60 * 1000;
const AGY_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;

export const STATIC_GEMINI_MODELS = [
    { id: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
    { id: 'gemini-4-neon-xhigh', name: 'Gemini Neon (XHigh)' },
    { id: 'gemini-4-neon-medium', name: 'Gemini Neon (Medium)' },
    { id: 'gemini-4-neon-low', name: 'Gemini Neon (Low)' },
    { id: 'gemini-4-carbon-high', name: 'Gemini Carbon (High)' },
    { id: 'gemini-4-carbon-medium', name: 'Gemini Carbon (Medium)' },
    { id: 'gemini-4-carbon-low', name: 'Gemini Carbon (Low)' },
    { id: 'gemini-helium-high', name: 'Gemini Helium (High)' },
    { id: 'gemini-helium-xhigh', name: 'Gemini Helium (XHigh)' },
    { id: 'gemini-helium-medium', name: 'Gemini Helium (Medium)' },
    { id: 'gemini-helium-low', name: 'Gemini Helium (Low)' },
    { id: 'gemini-4-hydrogen-high', name: 'Gemini Hydrogen (High)' },
    { id: 'gemini-4-hydrogen-xhigh', name: 'Gemini Hydrogen (XHigh)' },
    { id: 'gemini-4-hydrogen-medium', name: 'Gemini Hydrogen (Medium)' },
    { id: 'gemini-4-hydrogen-low', name: 'Gemini Hydrogen (Low)' },
    { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
];

let cache = { at: 0, failedAt: 0, source: 'static', models: STATIC_GEMINI_MODELS, thoughtLevels: ['low', 'medium', 'high', 'xhigh'] };
let inflight = null;

function extractThoughtLevels(configOptions) {
    const opt = (configOptions ?? []).find((c) => c?.id === 'thought_level' || c?.category === 'thought_level');
    const vals = (opt?.options ?? []).map((o) => String(o?.value ?? '').toLowerCase()).filter(Boolean);
    return vals.length ? vals : null;
}

function normalizeAcpModels(availableModels) {
    const out = [];
    for (const m of availableModels ?? []) {
        const id = String(m?.modelId ?? m?.id ?? '').trim();
        if (!id) continue;
        out.push({ id, name: String(m?.name ?? id).trim() });
    }
    return out;
}

async function refreshCatalog() {
    // 1. Prefer existing ACP server catalog, or lightweight ACP probe if alive/available.
    try {
        const existing = peekAcpServer();
        let acpCatalog = existing?.catalog;
        if (!acpCatalog?.availableModels?.length && agyLaunchSpec()) {
            const acp = existing?.ready ? existing : await getAcpServer({ allowApiKey: false });
            const probed = await acp.probeCatalog();
            acpCatalog = probed?.catalog;
        }
        const models = normalizeAcpModels(acpCatalog?.availableModels);
        if (models.length) {
            const thoughtLevels = extractThoughtLevels(acpCatalog?.configOptions) ?? cache.thoughtLevels;
            cache = { at: Date.now(), failedAt: 0, source: 'acp', models, thoughtLevels };
            return models;
        }
    } catch (err) {
        console.warn(`${TAG} ACP model discovery unavailable (${err instanceof Error ? err.message : err}); trying \`agy models\``);
    }

    // 2. Fallback: `agy models` CLI
    try {
        const models = await agyListModels();
        if (models?.length) {
            cache = { at: Date.now(), failedAt: 0, source: 'agy', models, thoughtLevels: cache.thoughtLevels };
            return models;
        }
        console.warn(`${TAG} agy models returned nothing; keeping the ${cache.source} list`);
    } catch (err) {
        console.warn(`${TAG} live model list unavailable (keeping the ${cache.source} list): ${err instanceof Error ? err.message : err}`);
    }
    cache = { ...cache, failedAt: Date.now() };
    return cache.models;
}

/**
 * @param {object} [opts]
 * @param {boolean} [opts.live=true]
 * @param {boolean} [opts.force=false]
 */
export async function listGeminiModels({ live = true, force = false } = {}) {
    const now = Date.now();
    const isLive = cache.source === 'acp' || cache.source === 'agy';
    const fresh = (isLive && now - cache.at < CACHE_TTL_MS) || (cache.failedAt && now - cache.failedAt < FAILURE_BACKOFF_MS);
    if (!force && fresh) return cache.models;
    if (!live || !agyLaunchSpec()) return cache.models;
    inflight ??= refreshCatalog().finally(() => { inflight = null; });
    return inflight;
}

export function geminiCatalogSource() {
    return cache.source;
}

export function geminiCatalog() {
    return { source: cache.source, models: cache.models, thoughtLevels: cache.thoughtLevels };
}

/** Effort encoded in the id (gemini-4-neon-xhigh → xhigh). */
export function effortFromModelId(id) {
    const m = String(id ?? '').toLowerCase().match(EFFORT_SUFFIX_RE);
    return m ? m[1] : null;
}

/** Strip the effort suffix (gemini-4-neon-xhigh → gemini-4-neon). */
export function baseGeminiModel(id) {
    return String(id ?? '').replace(EFFORT_SUFFIX_RE, '');
}

/** Strip router-style prefixes (agy/, antigravity/, google/, models/) for agy. */
export function agyModelId(id) {
    return String(id ?? '').trim().replace(/^(?:agy\/|antigravity\/|google\/|models\/)+/i, '');
}

function isNonGeminiHosted(id) {
    const bare = agyModelId(id).toLowerCase();
    return !bare.startsWith('gemini');
}

function badModel(message) {
    return Object.assign(new Error(message), { httpStatus: 400 });
}

const EFFORT_RANK = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Clamp an effort to the nearest supported level in `available` (prefer stepping down). */
function clampToAvailable(effort, available) {
    if (!effort || !available?.length) return effort;
    if (available.includes(effort)) return effort;
    const want = EFFORT_RANK.indexOf(effort);
    if (want < 0) return undefined;
    const sorted = available.filter((e) => EFFORT_RANK.includes(e)).sort((a, b) => EFFORT_RANK.indexOf(a) - EFFORT_RANK.indexOf(b));
    if (!sorted.length) return available[0];
    const lower = sorted.filter((e) => EFFORT_RANK.indexOf(e) <= want);
    return lower.at(-1) ?? sorted[0];
}

/**
 * Resolve a request's model + effort for ACP, print-mode agy, and direct API.
 *   baseModel   bare model id without effort suffix (for ACP `configId: 'model'`)
 *   effort      effective thought_level (low|medium|high|xhigh|max, clamped when live catalog knows variants)
 *   agyModel    full variant id for print-mode `--model`
 *   agyEffort   explicit `--effort` flag when print-mode uses bare model id
 *   apiModel    id for direct OpenAI-compatible Gemini API
 */
export function resolveGeminiModel(requested, effortOverride, catalog, { forAgy = true } = {}) {
    const sent = String(requested ?? '').trim();
    const raw = agyModelId(sent);
    const inherent = effortFromModelId(raw);
    const base = baseGeminiModel(raw);

    const isLive = catalog && (catalog.source === 'acp' || catalog.source === 'agy') && Array.isArray(catalog.models);
    const liveIds = isLive ? catalog.models.map((m) => agyModelId(m.id)) : null;
    const variants = liveIds ? liveIds.filter((id) => baseGeminiModel(id).toLowerCase() === base.toLowerCase() && effortFromModelId(id)) : [];
    const availableEfforts = variants.map(effortFromModelId).filter(Boolean);

    let effectiveEffort = effortOverride ?? inherent ?? undefined;
    let agyModel = raw;
    let agyEffort;

    if (effortOverride && effortOverride !== inherent) {
        const wanted = `${base}-${effortOverride}`;
        if (liveIds?.some((id) => id.toLowerCase() === wanted.toLowerCase())) {
            agyModel = liveIds.find((id) => id.toLowerCase() === wanted.toLowerCase());
            effectiveEffort = effortOverride;
        } else if (availableEfforts.length) {
            // Gracefully clamp instead of failing when a user switches models with xhigh/max selected.
            const clamped = clampToAvailable(effortOverride, availableEfforts);
            effectiveEffort = clamped;
            agyModel = clamped ? `${base}-${clamped}` : raw;
        } else {
            agyModel = base;
            agyEffort = effortOverride;
            effectiveEffort = effortOverride;
        }
    } else if (effectiveEffort && availableEfforts.length && !availableEfforts.includes(effectiveEffort)) {
        effectiveEffort = clampToAvailable(effectiveEffort, availableEfforts);
    }

    if (forAgy && !AGY_MODEL_ID_RE.test(agyModel)) {
        throw badModel(`Invalid Antigravity/Gemini model id ${JSON.stringify(sent.slice(0, 80))}.`);
    }

    const apiModel = baseGeminiModel(sent.replace(/^(?:agy\/|antigravity\/)/i, '')) || base;
    return { requested: sent, baseModel: base, agyModel, agyEffort, apiModel, effort: effectiveEffort };
}

/**
 * OpenAI-style model entries. Non-Gemini Antigravity-hosted models (e.g.
 * claude-opus-5-5-high) receive an `agy/` prefix so they never collide with
 * Anthropic Claude Max in the unified model list.
 */
export async function geminiModelEntries(opts = {}) {
    const models = await listGeminiModels(opts);
    const includeHosted = opts.includeHosted !== false;
    const entries = [];
    for (const m of models) {
        const hosted = isNonGeminiHosted(m.id);
        if (hosted && !includeHosted) continue;
        const id = hosted ? `agy/${agyModelId(m.id)}` : m.id;
        const displayName = hosted ? `Antigravity · ${m.name}` : m.name;
        const effort = effortFromModelId(m.id);
        entries.push({
            id,
            object: 'model',
            created: 0,
            owned_by: hosted ? 'antigravity' : 'google',
            display_name: displayName,
            context_window: 1048576,
            provider: 'gemini',
            ...(hosted ? { hosted_by: 'antigravity' } : {}),
            ...(effort ? { default_effort: effort } : {}),
            reasoning_efforts: cache.thoughtLevels,
        });
    }
    return entries;
}
