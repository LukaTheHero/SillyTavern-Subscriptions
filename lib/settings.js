// ──────────────────────────────────────────────
// Per-request settings extraction
// ──────────────────────────────────────────────
//
// The companion UI extension injects a `subscriptions` object into the request
// body via SillyTavern's `custom_include_body` channel — the only per-request
// path ST's backend forwards unconditionally for Custom sources. Layout:
//
//   subscriptions:
//     provider: claude | codex | gemini      (optional — normally inferred from the model id)
//     show_reasoning: true
//     safety: { single_flight, pacing, refusal_breaker, background_policy, quota_guard }
//     claude: { backend, effort, thinking, thinking_budget, identity_mode, use_resume, fast_mode, isolate_account }
//     codex:  { backend, effort, service_tier, reasoning_summary, verbosity, session_continuity }
//     gemini: { backend, effort, transport, session_continuity, include_hosted }
//
// Requests arriving WITHOUT any subscriptions / legacy namespace are flagged
// `isBackground: true` (SillyTavern Connection Manager / extension quiet calls
// like Summarize, Smart-Memory, Trackers) so the safety guard can pace or
// optionally block them on subscriptions.

import { extractStops } from './common/stops.js';
import { PACING_MODES, BACKGROUND_POLICIES, QUOTA_GUARD_MODES } from './common/guard.js';

export const PROVIDERS = ['claude', 'codex', 'gemini'];

export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const CLAUDE_THINKING = ['off', 'adaptive', 'on'];
// 'ultra' and 'persistent' stay accepted for compatibility; the Codex runner maps them down to 'max'.
export const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
export const CODEX_SUMMARIES = ['auto', 'concise', 'detailed', 'none'];
export const CODEX_SERVICE_TIERS = ['standard', 'priority', 'ultrafast'];
export const CODEX_VERBOSITY = ['low', 'medium', 'high'];
export const GEMINI_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const GEMINI_TRANSPORTS = ['acp', 'print'];

const oneOf = (list, value, fallback) => (list.includes(value) ? value : fallback);
const lower = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v);
const bool = (...candidates) => {
    for (const c of candidates) if (typeof c === 'boolean') return c;
    return undefined;
};
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

/** Legacy backend vocabularies → the unified one. Default: subscription. */
function normalizeBackend(value) {
    const v = String(value ?? '').toLowerCase();
    if (!v) return 'subscription'; // nothing sent → the subscription, never a key
    if (v === 'auto') return 'auto';
    if (['subscription', 'cli', 'agy', 'acp', 'codex', 'sdk', 'oauth'].includes(v)) return 'subscription';
    if (['api', 'direct', 'key'].includes(v)) return 'api';
    return 'subscription'; // unknown values never opt anyone into billing
}

/**
 * @param {object} body OpenAI chat completions request body
 */
export function extractRequestSettings(body) {
    body = body ?? {};
    const hasPanelBlock = !!(
        (body.subscriptions && typeof body.subscriptions === 'object') ||
        (body.claude_subscription && typeof body.claude_subscription === 'object') ||
        (body.codex_subscription && typeof body.codex_subscription === 'object') ||
        (body.gemini_subscription && typeof body.gemini_subscription === 'object')
    );

    const ns = obj(body.subscriptions);
    const legacyClaude = obj(body.claude_subscription);
    const legacyCodex = obj(body.codex_subscription);
    const legacyGemini = obj(body.gemini_subscription);

    const claudeNs = { ...legacyClaude, ...obj(ns.claude) };
    const codexNs = { ...legacyCodex, ...obj(ns.codex) };
    const geminiNs = { ...legacyGemini, ...obj(ns.gemini) };
    const safetyNs = obj(ns.safety);

    const genericEffort = typeof body.reasoning_effort === 'string'
        ? body.reasoning_effort
        : (typeof body.reasoning?.effort === 'string' ? body.reasoning.effort : undefined);

    const showReasoning = bool(ns.show_reasoning, claudeNs.show_reasoning, codexNs.show_reasoning, geminiNs.show_reasoning) ?? true;

    const maxTokens = Number.isFinite(body.max_tokens) && body.max_tokens > 0
        ? Math.floor(body.max_tokens)
        : (Number.isFinite(body.max_completion_tokens) && body.max_completion_tokens > 0
            ? Math.floor(body.max_completion_tokens)
            : undefined);

    const temperature = Number.isFinite(body.temperature) ? body.temperature : undefined;
    const topP = Number.isFinite(body.top_p) ? body.top_p : undefined;

    const thinkingBudget = Number.isFinite(claudeNs.thinking_budget) && claudeNs.thinking_budget > 0
        ? Math.floor(claudeNs.thinking_budget)
        : undefined;

    // Optional per-request safety overrides (merged with server's persisted safety policy).
    const safety = {};
    if (typeof safetyNs.single_flight === 'boolean') safety.singleFlight = safetyNs.single_flight;
    if (PACING_MODES.includes(lower(safetyNs.pacing))) safety.pacing = lower(safetyNs.pacing);
    if (typeof safetyNs.refusal_breaker === 'boolean') safety.refusalBreaker = safetyNs.refusal_breaker;
    if (BACKGROUND_POLICIES.includes(lower(safetyNs.background_policy))) safety.backgroundPolicy = lower(safetyNs.background_policy);
    if (QUOTA_GUARD_MODES.includes(lower(safetyNs.quota_guard))) safety.quotaGuard = lower(safetyNs.quota_guard);

    return {
        provider: PROVIDERS.includes(String(ns.provider ?? '').toLowerCase()) ? String(ns.provider).toLowerCase() : undefined,
        isBackground: !hasPanelBlock,
        showReasoning,
        reasoningEffort: genericEffort,
        maxTokens,
        stops: extractStops(body),
        temperature,
        topP,
        safety: Object.keys(safety).length ? safety : null,
        claude: {
            backend: normalizeBackend(claudeNs.backend),
            effort: oneOf(CLAUDE_EFFORTS, claudeNs.effort, undefined) ?? oneOf(CLAUDE_EFFORTS, genericEffort, undefined),
            thinking: oneOf(CLAUDE_THINKING, claudeNs.thinking, 'adaptive'),
            thinkingBudget,
            identityMode: claudeNs.identity_mode === true,
            useResume: claudeNs.use_resume !== false,
            // Extra Usage credits — opt-in through the panel's namespace only.
            fastMode: bool(claudeNs.fast_mode, claudeNs.fastMode) ?? false,
            // Opt-in email-stripping account isolation (default false in v4 for clean native CLI auth).
            isolateAccount: bool(claudeNs.isolate_account, claudeNs.isolateAccount),
        },
        codex: {
            backend: normalizeBackend(codexNs.backend),
            effort: oneOf(CODEX_EFFORTS, codexNs.effort, undefined) ?? oneOf(CODEX_EFFORTS, genericEffort, undefined),
            serviceTier: oneOf(CODEX_SERVICE_TIERS, codexNs.service_tier, 'standard'),
            reasoningSummary: oneOf(CODEX_SUMMARIES, codexNs.reasoning_summary, 'auto'),
            verbosity: oneOf(CODEX_VERBOSITY, lower(codexNs.verbosity), undefined) ?? oneOf(CODEX_VERBOSITY, lower(body.verbosity), undefined),
            sessionContinuity: codexNs.session_continuity !== false,
        },
        gemini: {
            backend: normalizeBackend(geminiNs.backend),
            effort: oneOf(GEMINI_EFFORTS, geminiNs.effort, undefined) ?? oneOf(GEMINI_EFFORTS, genericEffort, undefined),
            transport: oneOf(GEMINI_TRANSPORTS, lower(geminiNs.transport), 'acp'),
            sessionContinuity: geminiNs.session_continuity !== false,
            includeHosted: geminiNs.include_hosted !== false,
        },
    };
}
