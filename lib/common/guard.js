// ──────────────────────────────────────────────
// Account Safety & Traffic Hygiene Guard
// ──────────────────────────────────────────────
//
// Protects consumer subscriptions against patterns that automated anti-abuse
// systems mistake for scrapers, bots, or proxy farms:
//   1. Single-flight serialization queue per provider on subscription backends
//      (prevents parallel bursts from SillyTavern extensions or rapid swipes).
//   2. Gentle human-like pacing between consecutive subscription completions
//      (configurable: off / gentle / careful / strict).
//   3. Refusal circuit breaker: never retries refusals, enforces a short
//      cooldown after any refusal, and pauses briefly after repeated
//      consecutive refusals so rapid swiping cannot look like safety probing.
//   4. Rate-limit cooldown: stops immediately on 429 / quota limits instead of
//      hammering retries.
//   5. Background / quiet extension guard: detects requests arriving without
//      the panel's settings block (Connection Manager / Summarize / Smart-Memory
//      / Trackers) and either queues them politely or blocks them on
//      subscription backends when configured.
//   6. Soft quota ceiling guard: warns or optionally pauses before slamming
//      repeatedly into 100% hard limits.
//
// IMPORTANT: Safety settings NEVER opt anyone into API-key billing. They live
// in a small local JSON file under .runtime/ so background requests (which do
// not carry custom_include_body) still respect the user's safety policy.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { runtimeDir } from './runtime.js';
import { envFlag, envString } from './platform.js';
import { abortError, onAbort } from './abort.js';

const TAG = '[subscriptions/safety]';

export const PACING_MODES = ['off', 'gentle', 'careful', 'strict'];
export const BACKGROUND_POLICIES = ['paced', 'block'];
export const QUOTA_GUARD_MODES = ['off', 'warn', 'pause95', 'pause90'];

/** Minimum spacing (ms) between consecutive subscription requests per pacing preset. */
export const PACING_MS = Object.freeze({
    off: { claude: 0, codex: 0, gemini: 0 },
    gentle: { claude: 1500, codex: 1500, gemini: 2500 },
    careful: { claude: 3000, codex: 3000, gemini: 4500 },
    strict: { claude: 5000, codex: 5000, gemini: 7500 },
});

const REFUSAL_COOLDOWN_MS = 5000;
const REFUSAL_BURST_WINDOW_MS = 2 * 60 * 1000;
const REFUSAL_BURST_LIMIT = 3;
const REFUSAL_BURST_PAUSE_MS = 45 * 1000;
const RATE_LIMIT_COOLDOWN_MS = 20 * 1000;

export const DEFAULT_SAFETY_CONFIG = Object.freeze({
    singleFlight: true,
    pacing: 'gentle',
    refusalBreaker: true,
    backgroundPolicy: 'paced',
    quotaGuard: 'warn',
});

function configPath() {
    return join(runtimeDir(), 'safety-config.json');
}

function normalizeSafetyConfig(raw = {}) {
    const o = raw && typeof raw === 'object' ? raw : {};
    return {
        singleFlight: typeof o.singleFlight === 'boolean' ? o.singleFlight : DEFAULT_SAFETY_CONFIG.singleFlight,
        pacing: PACING_MODES.includes(o.pacing) ? o.pacing : DEFAULT_SAFETY_CONFIG.pacing,
        refusalBreaker: typeof o.refusalBreaker === 'boolean' ? o.refusalBreaker : DEFAULT_SAFETY_CONFIG.refusalBreaker,
        backgroundPolicy: BACKGROUND_POLICIES.includes(o.backgroundPolicy) ? o.backgroundPolicy : DEFAULT_SAFETY_CONFIG.backgroundPolicy,
        quotaGuard: QUOTA_GUARD_MODES.includes(o.quotaGuard) ? o.quotaGuard : DEFAULT_SAFETY_CONFIG.quotaGuard,
    };
}

let persistedConfig = null;

function loadSafetyConfig() {
    if (persistedConfig) return persistedConfig;
    let fileCfg = {};
    try {
        const p = configPath();
        if (existsSync(p)) fileCfg = JSON.parse(readFileSync(p, 'utf8'));
    } catch { /* ignore unreadable config */ }
    const cfg = normalizeSafetyConfig(fileCfg);
    // Env overrides win over defaults when explicitly set.
    if (process.env.ST_SUBSCRIPTIONS_BLOCK_BACKGROUND !== undefined) {
        cfg.backgroundPolicy = envFlag('ST_SUBSCRIPTIONS_BLOCK_BACKGROUND', false) ? 'block' : 'paced';
    }
    const envPacing = envString('ST_SUBSCRIPTIONS_PACING', '');
    if (PACING_MODES.includes(envPacing)) cfg.pacing = envPacing;
    persistedConfig = cfg;
    return cfg;
}

export function getSafetyConfig() {
    return { ...loadSafetyConfig() };
}

export function updateSafetyConfig(patch = {}) {
    const next = normalizeSafetyConfig({ ...loadSafetyConfig(), ...(patch && typeof patch === 'object' ? patch : {}) });
    persistedConfig = next;
    try {
        writeFileSync(configPath(), JSON.stringify(next, null, 2) + '\n', 'utf8');
    } catch (err) {
        console.warn(`${TAG} could not save safety-config.json: ${err instanceof Error ? err.message : err}`);
    }
    return { ...next };
}

/** Merge per-request safety overrides (from the panel) with the saved server policy. */
export function effectiveSafetyConfig(requestSafety) {
    const base = loadSafetyConfig();
    if (!requestSafety || typeof requestSafety !== 'object') return base;
    return normalizeSafetyConfig({ ...base, ...requestSafety });
}

function makeProviderState() {
    return {
        inFlight: 0,
        queue: [],
        lastCompletedAt: 0,
        cooldownUntil: 0,
        cooldownReason: null,
        refusalTimestamps: [],
        stats: {
            totalRequests: 0,
            queuedWaits: 0,
            pacingWaits: 0,
            blockedBackground: 0,
            refusals: 0,
            refusalBreaks: 0,
            rateLimitCooldowns: 0,
            quotaBlocks: 0,
        },
    };
}

const providers = {
    claude: makeProviderState(),
    codex: makeProviderState(),
    gemini: makeProviderState(),
};

function stateOf(provider) {
    if (!providers[provider]) providers[provider] = makeProviderState();
    return providers[provider];
}

/** Sleep that resolves early (rejecting with AbortError) if `signal` aborts. */
function sleepAbortable(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { off(); resolve(); }, ms);
        timer.unref?.();
        const off = onAbort(signal, () => {
            clearTimeout(timer);
            reject(abortError());
        });
    });
}

function highestUtilization(quota) {
    const windows = quota?.windows ?? [];
    let max = 0;
    let label = null;
    for (const w of windows) {
        if (typeof w?.utilization === 'number' && Number.isFinite(w.utilization) && w.utilization > max) {
            max = w.utilization;
            label = w.label || w.type || 'quota window';
        }
    }
    return { max, label };
}

/**
 * Acquire a safety slot for a provider request.
 * Only enforces queue/pacing/cooldowns on `subscription` (and `auto` before
 * API fallback). Pure `api` requests pass through without subscription limits.
 *
 * @param {object} args
 * @param {'claude'|'codex'|'gemini'} args.provider
 * @param {'subscription'|'auto'|'api'} args.backend
 * @param {boolean} [args.isBackground=false]
 * @param {object} [args.requestSafety] per-request safety overrides from panel
 * @param {object|null} [args.quota] cached quota snapshot ({ windows: [...] })
 * @param {AbortSignal} [args.signal]
 * @returns {Promise<{ release: (outcome?: { refusal?: boolean, rateLimited?: boolean, retryAfterMs?: number, ok?: boolean }) => void, waitedMs: number, quotaWarning?: string }>}
 */
export async function acquireSafetySlot({ provider, backend, isBackground = false, requestSafety = null, quota = null, signal } = {}) {
    if (backend === 'api') {
        return { release: () => {}, waitedMs: 0 };
    }

    const st = stateOf(provider);
    const cfg = effectiveSafetyConfig(requestSafety);
    st.stats.totalRequests++;

    // 1. Background extension guard
    if (isBackground && cfg.backgroundPolicy === 'block') {
        st.stats.blockedBackground++;
        throw Object.assign(new Error(
            `Safety guard blocked a background/extension request on your ${provider} subscription. ` +
            'Only direct chat messages are allowed while "Background requests: Block on subscriptions" is enabled ' +
            '(change this in Extensions → Subscriptions → Safety, or point background extensions at an API backend).',
        ), { httpStatus: 429, safetyBlocked: true, noRetry: true });
    }

    // 2. Active cooldown (refusal circuit breaker or rate-limit backoff)
    const now = Date.now();
    if (st.cooldownUntil > now) {
        const secs = Math.max(1, Math.ceil((st.cooldownUntil - now) / 1000));
        throw Object.assign(new Error(
            `Safety cooldown active for ${provider} (${secs}s remaining): ${st.cooldownReason || 'protecting your subscription from rapid retries'}. Wait a moment before sending again.`,
        ), { httpStatus: 429, safetyBlocked: true, noRetry: true });
    }

    // 3. Soft quota floor guard
    let quotaWarning;
    if (quota && cfg.quotaGuard !== 'off') {
        const { max, label } = highestUtilization(quota);
        const pct = Math.round(max * 100);
        const pauseThreshold = cfg.quotaGuard === 'pause90' ? 0.90 : (cfg.quotaGuard === 'pause95' ? 0.95 : null);
        if (pauseThreshold && max >= pauseThreshold) {
            st.stats.quotaBlocks++;
            throw Object.assign(new Error(
                `Quota guard paused ${provider} subscription requests (${label} is at ${pct}%, limit set to ${Math.round(pauseThreshold * 100)}%). ` +
                'Wait for the window to reset, raise the threshold in Subscriptions → Safety, or switch to API mode.',
            ), { httpStatus: 429, safetyBlocked: true, noRetry: true });
        }
        if (max >= 0.85) {
            quotaWarning = `${provider} ${label} is at ${pct}%`;
        }
    }

    // 4. Single-flight serialization queue
    const waitStart = Date.now();
    if (cfg.singleFlight && st.inFlight > 0) {
        st.stats.queuedWaits++;
        await new Promise((resolve, reject) => {
            if (signal?.aborted) { reject(abortError()); return; }
            const entry = {
                resolve: () => { off(); resolve(); },
                reject: (err) => { off(); reject(err); },
            };
            const off = onAbort(signal, () => {
                const idx = st.queue.indexOf(entry);
                if (idx >= 0) st.queue.splice(idx, 1);
                reject(abortError());
            });
            st.queue.push(entry);
        });
    }
    st.inFlight++;

    // Re-check cooldown after waiting in queue (the prior turn may have hit a refusal or 429).
    let released = false;
    const drain = () => {
        if (released) return;
        released = true;
        st.inFlight = Math.max(0, st.inFlight - 1);
        const next = st.queue.shift();
        if (next) next.resolve();
    };

    try {
        const afterQueue = Date.now();
        if (st.cooldownUntil > afterQueue) {
            const secs = Math.max(1, Math.ceil((st.cooldownUntil - afterQueue) / 1000));
            throw Object.assign(new Error(
                `Safety cooldown active for ${provider} (${secs}s remaining): ${st.cooldownReason || 'previous request triggered a protective pause'}.`,
            ), { httpStatus: 429, safetyBlocked: true, noRetry: true });
        }

        // 5. Gentle human-like pacing between consecutive turns
        const minGap = PACING_MS[cfg.pacing]?.[provider] ?? 0;
        if (minGap > 0 && st.lastCompletedAt > 0) {
            const remaining = minGap - (Date.now() - st.lastCompletedAt);
            if (remaining > 0) {
                st.stats.pacingWaits++;
                await sleepAbortable(remaining, signal);
            }
        }
    } catch (err) {
        drain();
        throw err;
    }

    const waitedMs = Date.now() - waitStart;
    return {
        waitedMs,
        quotaWarning,
        release(outcome = {}) {
            if (released) return;
            const endAt = Date.now();
            st.lastCompletedAt = endAt;
            if (outcome.ok) {
                st.refusalTimestamps = [];
            } else if (outcome.refusal && cfg.refusalBreaker) {
                st.stats.refusals++;
                st.refusalTimestamps = st.refusalTimestamps.filter((t) => endAt - t < REFUSAL_BURST_WINDOW_MS);
                st.refusalTimestamps.push(endAt);
                if (st.refusalTimestamps.length >= REFUSAL_BURST_LIMIT) {
                    st.stats.refusalBreaks++;
                    st.cooldownUntil = endAt + REFUSAL_BURST_PAUSE_MS;
                    st.cooldownReason = `${st.refusalTimestamps.length} consecutive safety refusals — short pause to prevent automated abuse flags (reword your prompt before retrying)`;
                    console.warn(`${TAG} ${provider}: refusal circuit breaker tripped (${Math.round(REFUSAL_BURST_PAUSE_MS / 1000)}s pause)`);
                } else {
                    st.cooldownUntil = Math.max(st.cooldownUntil, endAt + REFUSAL_COOLDOWN_MS);
                    st.cooldownReason = 'short cooldown after a safety refusal (avoid mashing regenerate)';
                }
            } else if (outcome.rateLimited) {
                st.stats.rateLimitCooldowns++;
                const delay = Math.min(120_000, Math.max(5000, outcome.retryAfterMs || RATE_LIMIT_COOLDOWN_MS));
                st.cooldownUntil = Math.max(st.cooldownUntil, endAt + delay);
                st.cooldownReason = 'upstream rate limit hit — cooling down to avoid retry storms';
            }
            drain();
        },
    };
}

/** Live safety telemetry for /status and /safety. */
export function safetySnapshot() {
    const now = Date.now();
    const out = {};
    for (const [name, st] of Object.entries(providers)) {
        out[name] = {
            inFlight: st.inFlight,
            queued: st.queue.length,
            cooldownRemainingMs: Math.max(0, st.cooldownUntil - now),
            cooldownReason: st.cooldownUntil > now ? st.cooldownReason : null,
            recentRefusals: st.refusalTimestamps.filter((t) => now - t < REFUSAL_BURST_WINDOW_MS).length,
            stats: { ...st.stats },
        };
    }
    return { config: getSafetyConfig(), providers: out };
}

/** Reset runtime safety state (cooldowns, stats) — for tests and user manual clear. */
export function resetSafetyState({ clearConfig = false } = {}) {
    for (const key of Object.keys(providers)) providers[key] = makeProviderState();
    if (clearConfig) persistedConfig = null;
}
