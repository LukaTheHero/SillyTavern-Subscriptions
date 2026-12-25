// ──────────────────────────────────────────────
// Codex / ChatGPT model catalog (live via `model/list`)
// ──────────────────────────────────────────────
//
// The set of models a ChatGPT account may use changes frequently, so the list
// is LIVE: `model/list` from the app-server (the same list Codex shows in its
// own picker), falling back to `models_cache.json`, and only then to a static
// snapshot. Effort levels and service tiers come from the same source.
//
// `ultra` and `persistent` activate autonomous multi-agent / long-horizon
// coding loops in Codex — both are mapped down to `max` (or `xhigh`) for
// chat/roleplay and hidden from the picker.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { peekAppServer, getAppServer, codexLaunchSpec } from './app-server.js';
import { resolveCodexHome } from './config.js';

const TAG = '[subscriptions/codex]';
const CACHE_TTL_MS = 10 * 60 * 1000;
const AGENTIC_ONLY_EFFORTS = new Set(['ultra', 'persistent']);

export const STATIC_CODEX_MODELS = [
    { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'], defaultEffort: 'low', tiers: ['priority'], context: 272000 },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low', tiers: ['priority'], context: 272000 },
    { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'medium', tiers: ['priority'], context: 272000 },
    { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low', tiers: ['priority'], context: 272000 },
    { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low', tiers: ['priority'], context: 272000 },
    { id: 'gpt-6-astra', name: 'GPT-6-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low', tiers: ['priority'], context: 272000 },
    { id: 'gpt-6-sol', name: 'GPT-6-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'medium', tiers: ['priority'], context: 272000 },
    { id: 'gpt-6-luna', name: 'GPT-6-Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium', tiers: ['priority'], context: 272000 },
    { id: 'gpt-5.6-luna', name: 'GPT-5.6-Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium', tiers: ['priority'], context: 272000 },
];

let cache = { at: 0, source: 'static', models: STATIC_CODEX_MODELS };

function fromAppServerList(data) {
    const out = [];
    for (const m of data ?? []) {
        if (!m || m.hidden) continue;
        const id = m.model || m.id;
        if (!id) continue;
        out.push({
            id,
            name: m.displayName || id,
            efforts: (m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort).filter(Boolean),
            defaultEffort: m.defaultReasoningEffort || 'medium',
            tiers: (m.serviceTiers ?? []).map((t) => t.id).filter(Boolean),
            context: m.contextWindow || m.context_window || 272000,
            isDefault: !!m.isDefault,
        });
    }
    return out;
}

function fromModelsCache(home) {
    try {
        const raw = JSON.parse(readFileSync(join(home, 'models_cache.json'), 'utf8'));
        const out = [];
        for (const m of raw.models ?? []) {
            if (!m?.slug || m.visibility === 'hide') continue;
            out.push({
                id: m.slug,
                name: m.display_name || m.slug,
                efforts: (m.supported_reasoning_levels ?? []).map((l) => l.effort).filter(Boolean),
                defaultEffort: m.default_reasoning_level || 'medium',
                tiers: (m.service_tiers ?? []).map((t) => t.id).filter(Boolean),
                context: m.context_window || 272000,
            });
        }
        return out.length ? out : null;
    } catch {
        return null;
    }
}

export async function listCodexModels({ live = true, force = false } = {}) {
    if (!force && Date.now() - cache.at < CACHE_TTL_MS && cache.source !== 'static') return cache.models;

    if (live && codexLaunchSpec()) {
        try {
            const server = peekAppServer()?.ready ? peekAppServer() : await getAppServer();
            const res = await server.request('model/list', { includeHidden: false }, { timeoutMs: 20000 });
            const models = fromAppServerList(res?.data ?? res?.models ?? []);
            if (models.length) {
                cache = { at: Date.now(), source: 'app-server', models };
                return models;
            }
        } catch (err) {
            console.warn(`${TAG} live model list unavailable: ${err instanceof Error ? err.message : err}`);
        }
    }

    const cached = fromModelsCache(peekAppServer()?.codexHome ?? resolveCodexHome());
    if (cached) {
        cache = { at: Date.now(), source: 'models_cache.json', models: cached };
        return cached;
    }
    cache = { at: Date.now(), source: 'static', models: STATIC_CODEX_MODELS };
    return STATIC_CODEX_MODELS;
}

export function codexCatalogSource() {
    return cache.source;
}

export function codexModelInfo(id) {
    const raw = String(id ?? '').trim();
    const found = cache.models.find((m) => m.id.toLowerCase() === raw.toLowerCase())
        ?? STATIC_CODEX_MODELS.find((m) => m.id.toLowerCase() === raw.toLowerCase());
    if (found) return found;
    return { id: raw, name: raw, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium', tiers: [], context: 272000, unknown: true };
}

const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];

export function clampEffort(model, effort) {
    if (!effort) return undefined;
    const want = EFFORT_ORDER.indexOf(effort);
    if (want < 0) return undefined;
    const info = codexModelInfo(model);
    if (!info.efforts?.length || info.efforts.includes(effort)) return effort;
    const ranked = info.efforts.filter((e) => EFFORT_ORDER.includes(e))
        .sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
    if (!ranked.length) return undefined;
    const lower = ranked.filter((e) => EFFORT_ORDER.indexOf(e) <= want);
    return lower.at(-1) ?? ranked[0];
}

/** Map agentic-only efforts ('ultra', 'persistent') down to 'max' (clamped to model support). */
export function resolveCodexEffort(model, effort) {
    return clampEffort(model, AGENTIC_ONLY_EFFORTS.has(effort) ? 'max' : effort);
}

export async function codexModelEntries(opts) {
    const models = await listCodexModels(opts);
    return models.map((m) => ({
        id: m.id,
        object: 'model',
        created: 0,
        owned_by: 'openai',
        display_name: m.name,
        context_window: m.context,
        provider: 'codex',
        reasoning_efforts: (m.efforts ?? []).filter((e) => !AGENTIC_ONLY_EFFORTS.has(e)),
        default_effort: AGENTIC_ONLY_EFFORTS.has(m.defaultEffort) ? (m.efforts?.includes('max') ? 'max' : 'xhigh') : m.defaultEffort,
        service_tiers: m.tiers,
    }));
}
