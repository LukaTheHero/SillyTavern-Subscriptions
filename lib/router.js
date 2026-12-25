// ──────────────────────────────────────────────
// Provider routing — which subscription serves this model?
// ──────────────────────────────────────────────
//
// One endpoint, one model list. Every model id is self-describing, so the
// provider is inferred from it:
//   • agy/* or antigravity/*            → Google Antigravity (incl. hosted Claude/GPT models)
//   • claude* / *fable* / *mythos*      → Claude Pro/Max (Agent SDK)
//   • gpt-* / o[1-9]* / codex* / *astra* → ChatGPT/Codex (app-server)
//   • gemini* / google/* / models/gemini* → Google Antigravity (ACP / agy)
//
// The listener also mounts per-provider prefixes (/claude/v1, /codex/v1,
// /gemini/v1) whose model lists are filtered to one provider, and supports an
// explicit `subscriptions.provider` override for unknown custom relay ids.

import { PROVIDERS } from './settings.js';

export { PROVIDERS };

export const PROVIDER_LABELS = {
    claude: 'Claude (Anthropic Pro/Max)',
    codex: 'Codex (ChatGPT Plus/Pro)',
    gemini: 'Gemini (Google Antigravity)',
};

/** Infer the provider from a model id, or null when it is not recognisable. */
export function providerForModel(modelId) {
    const id = String(modelId ?? '').trim().toLowerCase();
    if (!id) return null;
    // Explicit Antigravity prefix wins even for Antigravity-hosted Claude/GPT models (e.g. agy/claude-opus-5-5-high).
    if (id.startsWith('agy/') || id.startsWith('antigravity/')) return 'gemini';
    if (id.startsWith('claude') || id.includes('fable') || id.includes('mythos') || /^(opus|sonnet|haiku|fable|mythos)(\[1m\])?$/.test(id)) return 'claude';
    if (id.startsWith('gemini') || id.startsWith('google/') || id.startsWith('models/gemini')) return 'gemini';
    if (/^(gpt-|o[1-9]|codex|chatgpt|astra)/.test(id) || id.includes('-astra') || id.startsWith('openai/')) return 'codex';
    return null;
}

/**
 * Decide the provider for a request.
 * @param {object} args
 * @param {string} args.model
 * @param {string|null} [args.pathProvider] provider from the URL prefix (/claude/v1 …)
 * @param {string|undefined} [args.settingsProvider] `subscriptions.provider` from the body
 * @returns {{ provider: string|null, reason: string }}
 */
export function resolveProvider({ model, pathProvider = null, settingsProvider }) {
    // Explicit `agy/` prefix always wins; otherwise pathProvider disambiguates bare Claude models under /gemini/v1.
    const id = String(model ?? '').trim().toLowerCase();
    if (pathProvider === 'gemini' && (id.startsWith('claude') || id.startsWith('gpt-'))) {
        return { provider: 'gemini', reason: 'path' };
    }
    const byModel = providerForModel(model);
    if (byModel) return { provider: byModel, reason: 'model' };
    if (settingsProvider && PROVIDERS.includes(settingsProvider)) return { provider: settingsProvider, reason: 'settings' };
    if (pathProvider && PROVIDERS.includes(pathProvider)) return { provider: pathProvider, reason: 'path' };
    return { provider: null, reason: 'unknown' };
}
