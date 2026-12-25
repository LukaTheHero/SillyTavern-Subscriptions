// ──────────────────────────────────────────────
// Subscriptions v4 — Modern UI Extension for SillyTavern
// ──────────────────────────────────────────────
//
// Pure helpers are exported for unit tests (test/ui.test.js). The browser boot
// only runs when SillyTavern's global API is present. Zero relative imports so
// this file works unchanged from any SillyTavern install folder.
//
// v4 Overhaul:
//   • Clean tabbed layout (Overview · Providers · Safety · Advanced) with
//     accessible keyboard navigation, native <button> and <details> disclosures,
//     container-query responsive cards, and high-contrast theme safety.
//   • Live quota meters for ALL THREE providers (Claude + Codex + Antigravity).
//   • Live auto-discovered model inspector & one-click Claude SDK updater.
//   • Dedicated Account Safety & Guardrails tab (single-flight queue, human
//     pacing, refusal circuit breaker, background extension guard, soft quota
//     ceiling, active persistent session telemetry & Reset Sessions).
//   • Full support for latest models & capabilities: Claude Opus 5.6 / Fable
//     5.2 / Sonnet 5.6 / Haiku 5.5, Codex GPT-6.3 Astra (plus Codex Desktop
//     auto-detection), Gemini 4 Neon / Carbon / Hydrogen / Helium with xhigh &
//     max effort, Antigravity ACP persistent multi-turn sessions, and
//     Antigravity-hosted Claude models (`agy/*`).

export const UI_VERSION = '4.0.0';
export const SETTINGS_VERSION = 4;
export const DEFAULT_BASE = 'http://127.0.0.1:8901';

const MODULE = 'subscriptions';
const PLUGIN_ROUTE = '/api/plugins/subscriptions';
const TAG = '[subscriptions]';
const SELF_URL = import.meta.url;

export const PROVIDER_KEYS = ['claude', 'codex', 'gemini'];
export const SCOPES = ['all', 'claude', 'codex', 'gemini'];
export const BACKENDS = ['subscription', 'auto', 'api'];
export const CLAUDE_EFFORTS = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];
export const CLAUDE_THINKING = ['adaptive', 'on', 'off'];
export const CODEX_EFFORTS = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];
export const CODEX_TIERS = ['standard', 'priority', 'ultrafast'];
export const CODEX_SUMMARIES = ['auto', 'concise', 'detailed', 'none'];
export const CODEX_VERBOSITY = ['default', 'low', 'medium', 'high'];
export const GEMINI_EFFORTS = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];
export const GEMINI_TRANSPORTS = ['acp', 'print'];

export const PACING_MODES = ['off', 'gentle', 'careful', 'strict'];
export const BACKGROUND_POLICIES = ['paced', 'block'];
export const QUOTA_GUARD_MODES = ['off', 'warn', 'pause95', 'pause90'];

export const NOTICE_IDS = ['customKeyPlaceholder', 'fastModeCost', 'v4SafetyUpgrade'];

export const defaultSettings = {
    enabled: true,
    endpointBase: DEFAULT_BASE,
    scope: 'all',
    showReasoning: true,
    claude: {
        backend: 'subscription',
        effort: 'auto',
        thinking: 'adaptive',
        identityMode: false,
        useResume: true,
        fastMode: false,
        isolateAccount: false,
    },
    codex: {
        backend: 'subscription',
        effort: 'auto',
        serviceTier: 'standard',
        reasoningSummary: 'auto',
        verbosity: 'default',
        sessionContinuity: true,
    },
    gemini: {
        backend: 'subscription',
        effort: 'auto',
        transport: 'acp',
        sessionContinuity: true,
        includeHosted: true,
    },
    safety: {
        singleFlight: true,
        pacing: 'gentle',
        refusalBreaker: true,
        backgroundPolicy: 'paced',
        quotaGuard: 'warn',
    },
    notices: [],
    settingsVersion: SETTINGS_VERSION,
};

// ── Small pure helpers ──

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const oneOf = (list, value, fallback) => (list.includes(value) ? value : fallback);
const asBool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
const clone = (v) => JSON.parse(JSON.stringify(v));
const str = (v) => (typeof v === 'string' && v.trim() ? v : undefined);
const triState = (v) => (v === true ? true : (v === false ? false : null));

function addNotice(s, id) {
    if (!s.notices.includes(id)) s.notices.push(id);
}

/** Numeric dotted-version compare: 1 when a > b, -1 when a < b, 0 when equal or unparseable. */
export function compareVersions(a, b) {
    const pa = String(a ?? '').split('.').map((n) => parseInt(n, 10));
    const pb = String(b ?? '').split('.').map((n) => parseInt(n, 10));
    if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) return 0;
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const x = pa[i] ?? 0;
        const y = pb[i] ?? 0;
        if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
}

// ── Settings: load, validate, migrate ──

export function migrateLegacy(target, root) {
    const claude = root?.claude_max;
    if (isPlainObject(claude)) {
        if (CLAUDE_EFFORTS.includes(claude.effort)) target.claude.effort = claude.effort;
        if (CLAUDE_THINKING.includes(claude.thinking)) target.claude.thinking = claude.thinking;
        if (typeof claude.showReasoning === 'boolean') target.showReasoning = claude.showReasoning;
        if (typeof claude.identityMode === 'boolean') target.claude.identityMode = claude.identityMode;
        if (typeof claude.useResume === 'boolean') target.claude.useResume = claude.useResume;
        if (claude.fastMode === true) {
            target.claude.fastMode = true;
            addNotice(target, 'fastModeCost');
        }
    }
    const codex = root?.codex_max;
    if (isPlainObject(codex)) {
        if (codex.effort === 'ultra' || codex.effort === 'persistent') target.codex.effort = 'max';
        else if (CODEX_EFFORTS.includes(codex.effort)) target.codex.effort = codex.effort;
        if (codex.backend === 'api') target.codex.backend = 'api';
    }
    const gemini = root?.gemini_antigravity;
    if (isPlainObject(gemini)) {
        if (GEMINI_EFFORTS.includes(gemini.effort)) target.gemini.effort = gemini.effort;
        if (gemini.backend === 'api') target.gemini.backend = 'api';
    }
}

export function normalizeUrl(url) {
    return String(url ?? '').trim().replace(/\/+$/, '');
}

export function parseEndpointBase(value) {
    const raw = normalizeUrl(value).replace(/\/(claude|codex|gemini)?\/?v1$/i, '');
    if (!raw) return DEFAULT_BASE;
    let u;
    try { u = new URL(raw); } catch { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password || u.search || u.hash) return null;
    return raw;
}

export function normalizeSettings(s) {
    for (const p of [...PROVIDER_KEYS, 'safety']) {
        if (!isPlainObject(s[p])) s[p] = clone(defaultSettings[p]);
    }
    s.enabled = asBool(s.enabled, true);
    s.showReasoning = asBool(s.showReasoning, true);
    s.scope = oneOf(SCOPES, s.scope, 'all');
    s.endpointBase = parseEndpointBase(s.endpointBase) ?? DEFAULT_BASE;

    const c = s.claude;
    c.backend = oneOf(BACKENDS, c.backend, 'subscription');
    c.effort = oneOf(CLAUDE_EFFORTS, c.effort, 'auto');
    c.thinking = oneOf(CLAUDE_THINKING, c.thinking, 'adaptive');
    c.identityMode = asBool(c.identityMode, false);
    c.useResume = asBool(c.useResume, true);
    c.fastMode = asBool(c.fastMode, false);
    c.isolateAccount = asBool(c.isolateAccount, false);

    const x = s.codex;
    x.backend = oneOf(BACKENDS, x.backend, 'subscription');
    if (x.effort === 'ultra' || x.effort === 'persistent') x.effort = 'max';
    x.effort = oneOf(CODEX_EFFORTS, x.effort, 'auto');
    x.serviceTier = oneOf(CODEX_TIERS, x.serviceTier, 'standard');
    x.reasoningSummary = oneOf(CODEX_SUMMARIES, x.reasoningSummary, 'auto');
    x.verbosity = oneOf(CODEX_VERBOSITY, x.verbosity, 'default');
    x.sessionContinuity = asBool(x.sessionContinuity, true);

    const g = s.gemini;
    g.backend = oneOf(BACKENDS, g.backend, 'subscription');
    g.effort = oneOf(GEMINI_EFFORTS, g.effort, 'auto');
    g.transport = oneOf(GEMINI_TRANSPORTS, g.transport, 'acp');
    g.sessionContinuity = asBool(g.sessionContinuity, true);
    g.includeHosted = asBool(g.includeHosted, true);

    const sf = s.safety;
    sf.singleFlight = asBool(sf.singleFlight, true);
    sf.pacing = oneOf(PACING_MODES, sf.pacing, 'gentle');
    sf.refusalBreaker = asBool(sf.refusalBreaker, true);
    sf.backgroundPolicy = oneOf(BACKGROUND_POLICIES, sf.backgroundPolicy, 'paced');
    sf.quotaGuard = oneOf(QUOTA_GUARD_MODES, sf.quotaGuard, 'warn');

    s.notices = Array.isArray(s.notices) ? [...new Set(s.notices.filter((n) => NOTICE_IDS.includes(n)))] : [];
    const v = Number(s.settingsVersion);
    s.settingsVersion = Number.isInteger(v) && v > 0 ? v : 1;
    return s;
}

export function upgradeSettings(s) {
    if (s.settingsVersion < 2) {
        for (const p of PROVIDER_KEYS) if (s[p].backend === 'auto') s[p].backend = 'subscription';
    }
    if (s.settingsVersion < 3) {
        addNotice(s, 'customKeyPlaceholder');
        if (s.claude.fastMode) addNotice(s, 'fastModeCost');
    }
    if (s.settingsVersion < 4) {
        addNotice(s, 'v4SafetyUpgrade');
    }
    s.settingsVersion = Math.max(s.settingsVersion, SETTINGS_VERSION);
    return s;
}

export function loadSettings(root) {
    let s = root[MODULE];
    if (!isPlainObject(s)) {
        s = clone(defaultSettings);
        root[MODULE] = s;
        migrateLegacy(s, root);
    }
    normalizeSettings(s);
    upgradeSettings(s);
    return s;
}

// ── Endpoint helpers ──

export function endpointFor(settings) {
    const base = normalizeUrl(settings.endpointBase) || DEFAULT_BASE;
    return settings.scope && settings.scope !== 'all' ? `${base}/${settings.scope}/v1` : `${base}/v1`;
}

export function isOurEndpoint(customUrl, settings) {
    const a = normalizeUrl(customUrl).toLowerCase();
    const base = (normalizeUrl(settings.endpointBase) || DEFAULT_BASE).toLowerCase();
    return a !== '' && (a === base || a.startsWith(base + '/'));
}

// ── One-click connect ──

export function connect(settings, $ = globalThis.jQuery ?? globalThis.$, toast = globalThis.toastr) {
    try {
        const endpoint = endpointFor(settings);
        if ($('#main_api').val() !== 'openai') $('#main_api').val('openai').trigger('change');
        const wasCustom = $('#chat_completion_source').val() === 'custom';
        $('#custom_api_url_text').val(endpoint).trigger('input');
        if (wasCustom) $('#api_button_openai').trigger('click');
        else $('#chat_completion_source').val('custom').trigger('change');
        toast?.success?.(`Connecting to ${endpoint} — loading live model list…`, 'Subscriptions');
    } catch (err) {
        console.error(`${TAG} connect failed`, err);
        toast?.error?.(String(err), 'Subscriptions');
    }
}

// ── Per-request injection ──

export function buildSubscriptionsBlock(s, data = {}) {
    const c = isPlainObject(s?.claude) ? s.claude : {};
    const x = isPlainObject(s?.codex) ? s.codex : {};
    const g = isPlainObject(s?.gemini) ? s.gemini : {};
    const sf = isPlainObject(s?.safety) ? s.safety : {};
    const claudeEffort = oneOf(CLAUDE_EFFORTS, c.effort, 'auto');
    const codexEffort = oneOf(CODEX_EFFORTS, (x.effort === 'ultra' || x.effort === 'persistent') ? 'max' : x.effort, 'auto');
    const verbosity = oneOf(CODEX_VERBOSITY, x.verbosity, 'default');
    const geminiEffort = oneOf(GEMINI_EFFORTS, g.effort, 'auto');
    return {
        show_reasoning: s?.showReasoning !== false && data?.include_reasoning !== false,
        safety: {
            single_flight: sf.singleFlight !== false,
            pacing: oneOf(PACING_MODES, sf.pacing, 'gentle'),
            refusal_breaker: sf.refusalBreaker !== false,
            background_policy: oneOf(BACKGROUND_POLICIES, sf.backgroundPolicy, 'paced'),
            quota_guard: oneOf(QUOTA_GUARD_MODES, sf.quotaGuard, 'warn'),
        },
        claude: {
            backend: oneOf(BACKENDS, c.backend, 'subscription'),
            ...(claudeEffort !== 'auto' ? { effort: claudeEffort } : {}),
            thinking: oneOf(CLAUDE_THINKING, c.thinking, 'adaptive'),
            identity_mode: c.identityMode === true,
            use_resume: c.useResume !== false,
            fast_mode: c.fastMode === true,
            ...(c.isolateAccount === true ? { isolate_account: true } : {}),
        },
        codex: {
            backend: oneOf(BACKENDS, x.backend, 'subscription'),
            ...(codexEffort !== 'auto' ? { effort: codexEffort } : {}),
            service_tier: oneOf(CODEX_TIERS, x.serviceTier, 'standard'),
            reasoning_summary: oneOf(CODEX_SUMMARIES, x.reasoningSummary, 'auto'),
            ...(verbosity !== 'default' ? { verbosity } : {}),
            session_continuity: x.sessionContinuity !== false,
        },
        gemini: {
            backend: oneOf(BACKENDS, g.backend, 'subscription'),
            ...(geminiEffort !== 'auto' ? { effort: geminiEffort } : {}),
            transport: oneOf(GEMINI_TRANSPORTS, g.transport, 'acp'),
            session_continuity: g.sessionContinuity !== false,
            include_hosted: g.includeHosted !== false,
        },
    };
}

export const STALE_KEYS = ['subscriptions', 'claude_subscription', 'codex_subscription', 'gemini_subscription'];

export function stripBlocks(text) {
    let out = String(text ?? '');
    for (const key of STALE_KEYS) {
        out = out.replace(new RegExp(`^${key}:[\\s\\S]*?(?=^\\S|\\s*$(?![\\s\\S]))`, 'm'), '');
    }
    return out.replace(/\n{3,}/g, '\n\n').trim();
}

function scrubStale(o) {
    if (isPlainObject(o)) for (const key of STALE_KEYS) delete o[key];
    return o;
}

export function mergeIncludeBody(text, block, yaml) {
    const src = String(text ?? '').trim();
    if (yaml && typeof yaml.parse === 'function' && typeof yaml.stringify === 'function') {
        try {
            const doc = src ? yaml.parse(src, { uniqueKeys: false, logLevel: 'error' }) : null;
            let out;
            if (Array.isArray(doc)) {
                doc.forEach(scrubStale);
                doc.push({ subscriptions: block });
                out = doc;
            } else if (isPlainObject(doc)) {
                scrubStale(doc);
                doc.subscriptions = block;
                out = doc;
            } else {
                out = { subscriptions: block };
            }
            return String(yaml.stringify(out, { lineWidth: 0 })).trim();
        } catch { /* fall through */ }
    }
    const cleaned = stripBlocks(src);
    return (cleaned ? cleaned + '\n' : '') + 'subscriptions: ' + JSON.stringify(block);
}

// ── Status interpretation ──

export const BACKEND_SHORT = { subscription: 'subscription', auto: 'auto', api: 'API' };

function claudeRuntime(c) {
    if (typeof c?.available === 'boolean') return c.available;
    return c?.sdk === 'loaded' && !!c?.cli?.path;
}

export function codexRelay(c) {
    const mp = c?.config?.modelProvider;
    return typeof mp === 'string' && mp && mp !== 'openai' ? mp : null;
}

export function geminiRelay(c) {
    const s = c?.settings ?? {};
    if (typeof s.overflowOn === 'boolean') return s.overflowOn ? (s.baseUrl || s.modelProvider || 'relay') : null;
    if (typeof s.modelProvider === 'string' && s.modelProvider && s.modelProvider !== 'google') return s.modelProvider;
    if (typeof s.baseUrl === 'string' && s.baseUrl) return s.baseUrl;
    return null;
}

export function subscriptionInfo(provider, c) {
    const b = c?.backends?.subscription;
    if (isPlainObject(b)) return { ready: triState(b.ready), message: str(b.message) };
    if (provider === 'claude') {
        if (!claudeRuntime(c)) return { ready: false };
        const present = c?.credential?.present;
        return { ready: present === true ? true : (present === 'unknown' ? null : false) };
    }
    if (provider === 'codex') return { ready: !!(c?.cli?.found && c?.login?.loggedIn) };
    return { ready: !!c?.cli?.found && !geminiRelay(c) };
}

export function apiInfo(c) {
    const b = c?.backends?.api;
    if (isPlainObject(b)) return { ready: triState(b.ready), source: str(b.source), baseUrl: str(b.baseUrl), message: str(b.message) };
    if (c?.api?.available) return { ready: true, source: str(c.api.source), baseUrl: str(c.api.baseUrl) };
    return { ready: null };
}

const KEY_NOT_VISIBLE = 'Status cannot see a key kept only in SillyTavern\'s Custom API key field — the first chat will tell.';

function subscriptionProblem(provider, c, sub) {
    if (provider === 'claude') {
        if (!claudeRuntime(c)) return ['err', 'unavailable', str(c?.message) ?? 'Agent SDK or bundled Claude CLI missing — run `npm install` in plugins/SillyTavern-Subscriptions.'];
        return ['warn', 'needs login', sub.message ?? 'Run `claude auth login` on the SillyTavern host.'];
    }
    if (provider === 'codex') {
        if (!c?.cli?.found) return ['err', 'CLI not found', sub.message ?? 'Install Codex Desktop or `npm i -g @openai/codex` and run `codex login`.'];
        return ['warn', 'needs ChatGPT login', sub.message ?? 'Run `codex login` with your ChatGPT account.'];
    }
    if (!c?.cli?.found) return ['err', 'agy not found', sub.message ?? 'Install Antigravity CLI (agy) and sign in by running it once.'];
    if (geminiRelay(c)) {
        return ['err', 'relay configured', sub.message ?? 'agy settings.json routes to an API key or relay, which Subscription refuses.'];
    }
    return ['warn', 'not ready', sub.message];
}

export function providerReadiness(provider, c, backend) {
    const b = BACKENDS.includes(backend) ? backend : 'subscription';
    const result = (tone, state, detail) => ({ tone, state, text: `${state} · ${BACKEND_SHORT[b]}`, detail: detail || undefined });
    if (!isPlainObject(c)) return result('err', 'unavailable', 'No status for this provider.');
    const sub = subscriptionInfo(provider, c);
    const api = apiInfo(c);
    const notReady = () => result(...subscriptionProblem(provider, c, sub));
    const viaKey = () => {
        if (api.ready === true) return result('ok', b === 'api' ? 'ready' : 'ready (API key)', api.source ? `API key from ${api.source}` : undefined);
        if (api.ready === false) return result('warn', 'no API key', api.message);
        return result('unknown', 'key not visible', api.message ?? KEY_NOT_VISIBLE);
    };

    if (b === 'api') {
        if (provider === 'claude' && !claudeRuntime(c)) return notReady();
        return viaKey();
    }
    if (b === 'auto' && provider === 'codex') {
        if (sub.ready === true || (c.cli?.found && c.login?.loggedIn)) return result('ok', 'ready');
        const relay = codexRelay(c);
        if (c.cli?.found && relay) return result('ok', 'ready', `Auto runs Codex CLI with provider "${relay}".`);
        if (c.cli?.found && c.login?.apiKeyLogin) return result('ok', 'ready (API key)', 'Auto runs Codex CLI with its API-key login, which bills per token.');
        return api.ready === false ? notReady() : viaKey();
    }
    if (b === 'auto' && provider === 'gemini') {
        if (c.cli?.found && geminiRelay(c)) return result('ok', 'ready', 'Auto runs agy as configured.');
        if (c.cli?.found && sub.ready === false) return notReady();
        if (c.cli?.found) return sub.ready === null
            ? result('unknown', 'sign-in unchecked', sub.message ?? 'Whether agy is signed in shows on deep refresh or first chat.')
            : result('ok', 'ready');
        return api.ready === false ? notReady() : viaKey();
    }
    if (sub.ready === true) return result('ok', 'ready', b === 'auto' && api.ready === true ? 'API key armed for overflow only.' : undefined);
    if (sub.ready === null) return result('unknown', provider === 'gemini' ? 'sign-in unchecked' : 'login unverified', sub.message ?? 'Login checked on deep refresh or first chat.');
    return notReady();
}

export function shouldDeepProbe(settings, status) {
    if (settings?.scope !== 'all' && settings?.scope !== 'codex') return false;
    const c = status?.providers?.codex;
    if (!isPlainObject(c)) return true;
    if (c.appServer?.running) return true;
    if (!c.cli?.found) return false;
    const sub = subscriptionInfo('codex', c).ready;
    if (sub === true || sub === null || c.login?.loggedIn) return true;
    return !!codexRelay(c) && settings?.codex?.backend !== 'subscription';
}

// ── Quota formatting ──

const WINDOW_LABELS = {
    five_hour: '5-hour window',
    seven_day: '7-day (all models)',
    seven_day_opus: '7-day (Opus)',
    seven_day_sonnet: '7-day (Sonnet)',
    seven_day_fable: '7-day (Fable)',
    seven_day_oauth_apps: '7-day (apps)',
    seven_day_overage_included: '7-day incl. overage',
    cinder_cove: 'one-time credit',
    primary: '5-hour window',
    secondary: 'Weekly window',
};

function prettyModelName(slug) {
    return String(slug)
        .replace(/(\d)_(?=\d)/g, '$1.')
        .split('_')
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
}

export function windowLabel(w) {
    const type = String(w?.type ?? '');
    if (Object.prototype.hasOwnProperty.call(WINDOW_LABELS, type)) return WINDOW_LABELS[type];
    if (str(w?.label)) return w.label.trim();
    const m = type.match(/^seven_day_([a-z0-9_]+)$/i);
    if (m) return `7-day (${prettyModelName(m[1])})`;
    return type || 'window';
}

export function formatMoney(amount, currency = 'USD') {
    const n = Number(amount);
    if (amount === null || amount === undefined || !Number.isFinite(n)) return '–';
    const code = typeof currency === 'string' && /^[A-Za-z]{3}$/.test(currency) ? currency.toUpperCase() : null;
    if (code) {
        try {
            return new Intl.NumberFormat(undefined, { style: 'currency', currency: code, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
        } catch { /* fall through */ }
    }
    return `${n.toFixed(2)}${str(currency) ? ` ${currency}` : ''}`;
}

export function extraUsageText(extra) {
    const currency = extra?.currency ?? 'USD';
    const used = formatMoney(extra?.usedCredits ?? 0, currency);
    const limit = Number(extra?.monthlyLimit);
    return Number.isFinite(limit) && limit > 0 ? `${used} of ${formatMoney(limit, currency)} this month` : `${used} used this month`;
}

// ── Duplicate-copy guard ──

export function duplicateDecision(existing, selfVersion) {
    if (!existing) return { action: 'boot', warn: false };
    if (!isPlainObject(existing)) return { action: 'dormant', warn: true };
    const cmp = compareVersions(selfVersion, existing.version);
    if (cmp > 0 && typeof existing.dispose === 'function') return { action: 'takeover', warn: true };
    return { action: 'dormant', warn: cmp !== 0 || String(existing.version) !== String(selfVersion) };
}

export function extensionFolder(url) {
    try {
        return new URL(url).pathname.replace(/\/[^/]*$/, '') || String(url);
    } catch {
        return String(url ?? 'unknown location');
    }
}

// ══════════════════════════════════════════════
// Browser side
// ══════════════════════════════════════════════

const TONE_ICON = { ok: '✓', warn: '⚠', err: '✕', unknown: '•' };

function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
}

function btn(cls, text, { ariaLabel, title, type = 'button' } = {}) {
    const b = document.createElement('button');
    b.type = type;
    b.className = `st-subs-btn ${cls ?? ''}`.trim();
    if (text !== undefined) b.textContent = text;
    if (ariaLabel) b.setAttribute('aria-label', ariaLabel);
    if (title) b.title = title;
    return b;
}

function badgeEl(tone, text, detail) {
    const span = el('span', `st-subs-badge ${tone ?? ''}`.trim());
    const icon = el('span', null, TONE_ICON[tone] ?? '•');
    icon.setAttribute('aria-hidden', 'true');
    span.append(icon, el('span', null, text));
    if (detail) span.title = detail;
    return span;
}

function kvRow(label, valueText, tone) {
    const r = el('div', 'st-subs-kv');
    r.append(el('span', null, label));
    r.append(el('span', ['ok', 'warn', 'err'].includes(tone) ? `st-subs-tag-${tone}` : null, valueText));
    return r;
}

function formatResetShort(ts) {
    if (!ts) return '';
    const diffMs = ts - Date.now();
    if (diffMs <= 0) return '';
    const mins = Math.round(diffMs / 60000);
    if (mins < 60) return ` · ${mins}m`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return ` · ${hrs}h${mins % 60 ? ` ${mins % 60}m` : ''}`;
    const days = Math.floor(hrs / 24);
    return ` · ${days}d ${hrs % 24}h`;
}

function renderQuotaBars(windows) {
    const list = el('div', 'st-subs-quota-list');
    for (const w of windows ?? []) {
        const pct = typeof w.utilization === 'number' && Number.isFinite(w.utilization) ? Math.round(w.utilization * 100) : null;
        const label = windowLabel(w);
        const r = el('div', 'st-subs-quota-row');
        const lbl = el('span', 'st-subs-quota-label', label);
        lbl.title = label;
        const bar = el('div', 'st-subs-quota-bar');
        bar.setAttribute('role', 'meter');
        bar.setAttribute('aria-label', label);
        bar.setAttribute('aria-valuemin', '0');
        bar.setAttribute('aria-valuemax', '100');
        if (pct !== null) bar.setAttribute('aria-valuenow', String(Math.min(100, pct)));
        const fill = el('div', 'st-subs-quota-fill');
        fill.style.width = `${Math.min(100, pct ?? 0)}%`;
        if ((pct ?? 0) >= 90) fill.classList.add('critical');
        else if ((pct ?? 0) >= 70) fill.classList.add('warning');
        bar.append(fill);
        const val = el('span', 'st-subs-quota-val', pct !== null ? `${pct}%${formatResetShort(w.resetsAt)}` : '–');
        if (w.resetsAt) val.title = `Resets ${new Date(w.resetsAt).toLocaleString()}`;
        r.append(lbl, bar, val);
        list.append(r);
    }
    return list;
}

function errorText(err) {
    return err instanceof Error ? err.message : String(err);
}

function timeoutSignal(ms) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), ms);
    return ac.signal;
}

function stRequestHeaders() {
    try {
        const ctx = globalThis.SillyTavern?.getContext?.();
        if (typeof ctx?.getRequestHeaders === 'function') return ctx.getRequestHeaders();
    } catch { /* ignore */ }
    return { 'Content-Type': 'application/json' };
}

/** Same-origin plugin route first, direct listener fallback. */
async function pluginFetch(routePath, listenerPath, settings, { method = 'GET', body = undefined, timeoutMs = 20000 } = {}) {
    const hasBody = body !== undefined;
    let first;
    try {
        const headers = method === 'POST' ? stRequestHeaders() : {};
        const res = await fetch(`${PLUGIN_ROUTE}${routePath}`, {
            method,
            headers: hasBody ? { 'Content-Type': 'application/json', ...headers } : headers,
            body: hasBody ? JSON.stringify(body) : undefined,
            signal: timeoutSignal(timeoutMs),
        });
        if (res.ok) return await res.json();
        first = `plugin route HTTP ${res.status}`;
    } catch (err) {
        first = `plugin route: ${errorText(err)}`;
    }
    const base = normalizeUrl(settings.endpointBase) || DEFAULT_BASE;
    try {
        const res = await fetch(`${base}${listenerPath}`, {
            method,
            headers: hasBody ? { 'Content-Type': 'application/json' } : {},
            body: hasBody ? JSON.stringify(body) : undefined,
            signal: timeoutSignal(timeoutMs),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
    } catch (err) {
        throw new Error(`${first}; listener ${base}: ${errorText(err)}`);
    }
}

// ── Form field builders ──

function makeSelectField(labelText, id, values, current, onChange, { labels = {}, help = null } = {}) {
    const wrap = el('div', 'st-subs-field');
    const label = el('label', 'st-subs-label', labelText);
    label.htmlFor = id;
    const select = document.createElement('select');
    select.id = id;
    select.classList.add('text_pole');
    for (const v of values) {
        const opt = document.createElement('option');
        opt.value = v;
        opt.textContent = labels[v] ?? v;
        if (v === current) opt.selected = true;
        select.append(opt);
    }
    select.addEventListener('change', () => onChange(select.value));
    wrap.append(label, select);
    if (help) {
        const h = el('small', 'st-subs-help', help);
        h.id = `${id}_help`;
        select.setAttribute('aria-describedby', h.id);
        wrap.append(h);
    }
    return { wrap, select };
}

function makeCheckField(labelText, id, checked, onChange, help = null) {
    const wrap = el('div', 'st-subs-field');
    const lbl = el('label', 'st-subs-check');
    lbl.htmlFor = id;
    const box = document.createElement('input');
    box.id = id;
    box.type = 'checkbox';
    box.checked = checked;
    box.addEventListener('change', () => onChange(box.checked));
    lbl.append(box, el('span', null, labelText));
    wrap.append(lbl);
    if (help) {
        const h = el('small', 'st-subs-help', help);
        h.id = `${id}_help`;
        box.setAttribute('aria-describedby', h.id);
        wrap.append(h);
    }
    return { wrap, box };
}

function makeAccordion(title, { badgeId = null, open = false } = {}) {
    const details = el('details', 'st-subs-details');
    if (open) details.open = true;
    const summary = el('summary');
    summary.append(el('span', null, title));
    if (badgeId) {
        const b = badgeEl('unknown', '…');
        b.id = badgeId;
        b.classList.add('st-subs-summary-badge');
        summary.append(b);
    }
    const body = el('div', 'st-subs-details-body');
    details.append(summary, body);
    return { details, body };
}

const NOTICE_TEXT = {
    customKeyPlaceholder:
        'Connect no longer touches SillyTavern\'s Custom API key field. If an older version left a placeholder key there, re-select your real key in SillyTavern\'s API key manager.',
    fastModeCost:
        'Claude Fast mode is ON — it draws Extra Usage credits billed separately from your plan. Turn it off under Providers → Claude if unintended.',
    v4SafetyUpgrade:
        'v4 Safety & Architecture Upgrade: Antigravity now runs over official persistent ACP multi-turn sessions (eliminating throwaway per-turn conversations & agent dumps), all three providers live-discover new models automatically, and Account Safety guardrails (single-flight queue, gentle pacing, refusal circuit breaker) are active.',
};

const CLAUDE_BACKEND_LABELS = {
    subscription: 'Subscription only (Claude Pro/Max) — default',
    auto: 'Auto (subscription first; API key on exhaustion)',
    api: 'API key only (pay per token)',
};

const CODEX_BACKEND_LABELS = {
    subscription: 'Subscription only (ChatGPT login) — default',
    auto: 'Auto (follow Codex CLI config, else API key)',
    api: 'API key only (pay per token)',
};

const GEMINI_BACKEND_LABELS = {
    subscription: 'Subscription only (Antigravity sign-in) — default',
    auto: 'Auto (Antigravity as configured, else API key)',
    api: 'API key only (pay per token)',
};

function otherCopyFolder() {
    for (const s of document.querySelectorAll('script[src]')) {
        if (s.src !== SELF_URL && /\/scripts\/extensions\/[^?#]*subscriptions[^/?#]*\/index\.js(?:[?#]|$)/i.test(s.src)) return extensionFolder(s.src);
    }
    return null;
}

function boot() {
    const existing = window.__stSubscriptionsUiLoaded;
    const decision = duplicateDecision(existing, UI_VERSION);
    const toast = globalThis.toastr;
    const here = extensionFolder(SELF_URL);

    if (decision.action === 'dormant') {
        const folder = isPlainObject(existing) ? null : otherCopyFolder();
        const other = isPlainObject(existing)
            ? `v${existing.version ?? '?'} at ${extensionFolder(existing.url)}`
            : `an older copy (before 3.1.0)${folder ? ` at ${folder}` : ''}`;
        console.log(`${TAG} another copy of the Subscriptions panel is already active (${other}) — this one (v${UI_VERSION} at ${here}) stays dormant`);
        if (decision.warn) {
            toast?.warning?.(
                `Two copies of the Subscriptions panel are installed: ${other} is active, and v${UI_VERSION} at ${here} is not. Remove the duplicate in Extensions → Manage extensions and reload.`,
                'Subscriptions', { timeOut: 20000 },
            );
        }
        return;
    }
    if (decision.action === 'takeover') {
        try {
            existing.dispose();
        } catch (err) {
            console.error(`${TAG} could not deactivate older copy — staying dormant`, err);
            return;
        }
        console.warn(`${TAG} replaced older copy v${existing.version} with v${UI_VERSION} at ${here}`);
    }

    const self = { version: UI_VERSION, url: SELF_URL, dispose: null };
    window.__stSubscriptionsUiLoaded = self;

    const ctx = globalThis.SillyTavern.getContext();
    const { eventSource, eventTypes, extensionSettings, saveSettingsDebounced } = ctx;
    if (!eventTypes?.CHAT_COMPLETION_SETTINGS_READY || typeof eventSource?.on !== 'function') {
        toast?.error?.('This SillyTavern version is too old for Subscriptions (1.12.0+ required).', 'Subscriptions');
        return;
    }

    const getSettings = () => loadSettings(extensionSettings);
    const yamlLib = () => globalThis.SillyTavern?.libs?.yaml;

    let disposed = false;
    let statusGen = 0;
    let statusBusy = false;
    let lastStatus = null;
    let lastQuota = null;
    let lastModels = null;
    let lastUpdates = null;

    function onSettingsReady(data) {
        try {
            if (disposed) return;
            const settings = getSettings();
            if (!settings.enabled) return;
            if (!data || data.chat_completion_source !== 'custom') return;
            if (!isOurEndpoint(data.custom_url, settings)) return;
            data.custom_include_body = mergeIncludeBody(data.custom_include_body, buildSubscriptionsBlock(settings, data), yamlLib());
        } catch (err) {
            console.error(`${TAG} failed to inject settings`, err);
        }
    }

    // Push safety guardrail changes to server so background requests honour them too.
    function syncSafetyToServer(settings) {
        pluginFetch('/safety', '/safety', settings, {
            method: 'POST',
            body: settings.safety,
            timeoutMs: 8000,
        }).then((res) => {
            if (res && lastStatus) {
                lastStatus.safety = { config: res.config ?? settings.safety, providers: res.providers ?? lastStatus.safety?.providers };
                renderSafetyTelemetry();
            }
        }).catch(() => { /* server offline — per-request block still carries it */ });
    }

    // ── DOM hooks populated in addExtensionSettings ──
    let ui = {};

    function updateProviderBadges(settings) {
        if (!lastStatus) return;
        for (const p of PROVIDER_KEYS) {
            const r = providerReadiness(p, lastStatus.providers?.[p], settings[p].backend);
            const target = document.getElementById(`st_subs_badge_${p}`);
            if (target) {
                target.className = `st-subs-badge st-subs-summary-badge ${r.tone}`;
                target.replaceChildren(
                    Object.assign(el('span', null, TONE_ICON[r.tone] ?? '•'), { ariaHidden: 'true' }),
                    el('span', null, r.text),
                );
                target.title = r.detail ?? '';
            }
        }
    }

    function renderOverviewCards() {
        if (!ui.cardsBox) return;
        const settings = getSettings();
        if (!lastStatus) {
            ui.cardsBox.replaceChildren(el('div', 'st-subs-card', 'Click Refresh to check Claude, Codex, and Antigravity.'));
            return;
        }
        const frag = document.createDocumentFragment();
        const defs = [
            { key: 'claude', title: 'Claude', sub: 'Anthropic Pro/Max' },
            { key: 'codex', title: 'Codex', sub: 'ChatGPT Plus/Pro' },
            { key: 'gemini', title: 'Gemini', sub: 'Google Antigravity' },
        ];
        for (const { key, title, sub } of defs) {
            const c = lastStatus.providers?.[key] ?? {};
            const r = providerReadiness(key, c, settings[key].backend);
            const card = el('div', 'st-subs-card');
            const head = el('div', 'st-subs-card-head');
            head.append(el('span', 'st-subs-card-title', title), badgeEl(r.tone, r.state, r.detail));
            card.append(head);

            const meta = el('div', 'st-subs-card-meta');
            meta.append(el('span', 'st-subs-pill', BACKEND_SHORT[settings[key].backend] ?? settings[key].backend));
            if (key === 'claude') {
                if (c.sdkVersion) meta.append(el('span', 'st-subs-pill', `SDK ${c.sdkVersion}`));
                if (c.cli?.version) meta.append(el('span', 'st-subs-pill', `CLI ${c.cli.version}`));
                if (c.credential?.subscriptionType && c.credential.subscriptionType !== 'unknown') meta.append(el('span', 'st-subs-pill', c.credential.subscriptionType));
            } else if (key === 'codex') {
                if (c.cli?.version) meta.append(el('span', 'st-subs-pill', `v${c.cli.version}`));
                if (c.cli?.source === 'codex-desktop') meta.append(el('span', 'st-subs-pill', 'Desktop App'));
                if (c.account?.planType) meta.append(el('span', 'st-subs-pill', c.account.planType));
            } else {
                if (c.cli?.version) meta.append(el('span', 'st-subs-pill', `agy ${c.cli.version}`));
                meta.append(el('span', 'st-subs-pill', settings.gemini.transport === 'print' ? 'Print' : 'ACP'));
                if (c.tier?.name) meta.append(el('span', 'st-subs-pill', c.tier.name));
            }
            const sessCount = Array.isArray(c.sessions) ? c.sessions.length : 0;
            if (sessCount > 0) meta.append(el('span', 'st-subs-pill', `${sessCount} active chat${sessCount > 1 ? 's' : ''}`));
            card.append(meta);

            // Live quota meters per provider
            const q = lastQuota?.[key] ?? (key === 'codex' ? c.rateLimits : (key === 'gemini' ? c.quota : null));
            if (q?.windows?.length) {
                card.append(renderQuotaBars(q.windows));
            } else if (key === 'claude' && q?.passiveOnly) {
                card.append(el('small', 'st-subs-help', 'Quota appears live after your first Claude reply.'));
            }
            if (key === 'claude' && q?.extraUsage?.isEnabled) {
                card.append(kvRow('Extra Usage', extraUsageText(q.extraUsage)));
            }
            if (c.message && r.tone !== 'ok') {
                card.append(el('small', 'st-subs-help', c.message));
            }
            if (!c.message && r.detail && r.tone !== 'ok') {
                card.append(el('small', 'st-subs-help', r.detail));
            }
            frag.append(card);
        }
        ui.cardsBox.replaceChildren(frag);
    }

    function renderUpdatesStrip() {
        if (!ui.updatesBox) return;
        const u = lastUpdates;
        if (!u) {
            ui.updatesBox.replaceChildren();
            return;
        }
        const items = [];
        if (u.claudeSdk?.updateAvailable) {
            const box = el('div', 'st-subs-notice info');
            box.append(el('div', null, `Claude Agent SDK update available: v${u.claudeSdk.installed ?? '?'} → v${u.claudeSdk.latest} (brings newer Claude CLI & models).`));
            const actions = el('div', 'st-subs-notice-actions');
            const updBtn = btn('st-subs-btn-sm', 'Update Claude SDK');
            updBtn.addEventListener('click', async () => {
                updBtn.disabled = true;
                updBtn.textContent = 'Updating…';
                try {
                    const res = await pluginFetch('/updates/claude-sdk', '/updates/claude-sdk', getSettings(), { method: 'POST', timeoutMs: 180_000 });
                    toast?.[res.ok ? 'success' : 'error']?.(res.message || 'Done', 'Subscriptions');
                    if (res.ok) {
                        lastUpdates = null;
                        renderUpdatesStrip();
                    }
                } catch (err) {
                    toast?.error?.(`Update failed: ${errorText(err)}`, 'Subscriptions');
                } finally {
                    updBtn.disabled = false;
                    updBtn.textContent = 'Update Claude SDK';
                }
            });
            actions.append(updBtn);
            box.append(actions);
            items.push(box);
        }
        if (u.codexCli?.updateAvailable) {
            items.push(el('div', 'st-subs-notice info', `Codex CLI update available: v${u.codexCli.installed ?? '?'} → v${u.codexCli.latest}. Run \`${u.codexCli.command}\` (or update Codex Desktop).`));
        }
        ui.updatesBox.replaceChildren(...items);
    }

    function renderModelsList() {
        if (!ui.modelsGrid || !ui.modelsCount) return;
        const list = lastModels?.data ?? [];
        const sources = lastModels?.sources ?? {};
        ui.modelsCount.textContent = list.length ? `${list.length} discovered` : 'none';
        if (!list.length) {
            ui.modelsGrid.replaceChildren(el('small', 'st-subs-help', 'Refresh to inspect live discovered models.'));
            return;
        }
        const frag = document.createDocumentFragment();
        const srcLine = Object.entries(sources).map(([k, v]) => `${k}: ${v}`).join(' · ');
        if (srcLine) frag.append(el('small', 'st-subs-help', `Catalog sources — ${srcLine}`));
        for (const m of list) {
            const r = el('div', 'st-subs-model-row');
            const idEl = el('span', 'st-subs-model-id', m.id);
            idEl.title = m.display_name ? `${m.display_name} (${m.id})` : m.id;
            const meta = [m.provider];
            if (m.context_window) meta.push(`${Math.round(m.context_window / 1000)}k`);
            if (m.hosted_by) meta.push(m.hosted_by);
            r.append(idEl, el('span', 'st-subs-pill', meta.join(' · ')));
            frag.append(r);
        }
        ui.modelsGrid.replaceChildren(frag);
    }

    function renderSafetyTelemetry() {
        if (!ui.safetyStats) return;
        const sf = lastStatus?.safety;
        if (!sf) {
            ui.safetyStats.replaceChildren(el('small', 'st-subs-help', 'Refresh status to view live queue, pacing, and session telemetry.'));
            return;
        }
        const frag = document.createDocumentFragment();
        const pStatus = lastStatus?.providers ?? {};
        const totalSessions = PROVIDER_KEYS.reduce((n, k) => n + (pStatus[k]?.sessions?.length ?? 0), 0);
        frag.append(kvRow('Active persistent chats', String(totalSessions), totalSessions > 0 ? 'ok' : undefined));
        for (const k of PROVIDER_KEYS) {
            const st = sf.providers?.[k];
            if (!st) continue;
            const parts = [];
            if (st.inFlight) parts.push(`${st.inFlight} running`);
            if (st.queued) parts.push(`${st.queued} queued`);
            if (st.cooldownRemainingMs > 0) parts.push(`cooldown ${Math.ceil(st.cooldownRemainingMs / 1000)}s`);
            if (st.stats?.pacingWaits) parts.push(`${st.stats.pacingWaits} paced`);
            if (st.stats?.blockedBackground) parts.push(`${st.stats.blockedBackground} bg blocked`);
            if (st.stats?.refusals) parts.push(`${st.stats.refusals} refusal(s)`);
            const summary = parts.length ? parts.join(' · ') : 'idle · protected';
            const tone = st.cooldownRemainingMs > 0 ? 'warn' : (st.inFlight ? 'ok' : undefined);
            frag.append(kvRow(k.charAt(0).toUpperCase() + k.slice(1), summary, tone));
        }
        ui.safetyStats.replaceChildren(frag);
    }

    function renderServerInfo() {
        if (!ui.serverInfo) return;
        if (!lastStatus) {
            ui.serverInfo.replaceChildren(el('small', 'st-subs-help', 'Not checked yet.'));
            return;
        }
        const up = !!lastStatus.listener?.running;
        ui.serverInfo.replaceChildren(
            kvRow('Plugin / Panel', `v${lastStatus.version ?? '?'} / v${UI_VERSION}`, up ? 'ok' : 'err'),
            kvRow('Runtime', `${lastStatus.platform ?? '?'} · Node ${lastStatus.node ?? '?'}`),
            kvRow('Listener', up ? `${lastStatus.listener.host}:${lastStatus.listener.port}` : 'DOWN', up ? 'ok' : 'err'),
        );
    }

    function renderHeroPill() {
        if (!ui.heroPill) return;
        if (!lastStatus) {
            ui.heroPill.replaceWith(ui.heroPill = badgeEl('unknown', 'Ready to check'));
            return;
        }
        const up = !!lastStatus.listener?.running;
        const readyCount = PROVIDER_KEYS.filter((p) => providerReadiness(p, lastStatus.providers?.[p], getSettings()[p].backend).tone === 'ok').length;
        const next = up
            ? badgeEl(readyCount > 0 ? 'ok' : 'warn', `${readyCount}/3 ready · v${lastStatus.version ?? UI_VERSION}`)
            : badgeEl('err', 'Listener offline');
        ui.heroPill.replaceWith(next);
        ui.heroPill = next;
    }

    function rerenderAll() {
        const settings = getSettings();
        renderHeroPill();
        updateProviderBadges(settings);
        renderOverviewCards();
        renderUpdatesStrip();
        renderModelsList();
        renderSafetyTelemetry();
        renderServerInfo();
    }

    function setRefreshBusy(busy) {
        statusBusy = busy;
        if (!ui.refreshBtn) return;
        ui.refreshBtn.disabled = busy;
        ui.refreshBtn.setAttribute('aria-disabled', busy ? 'true' : 'false');
        ui.refreshBtn.querySelector('i')?.classList.toggle('fa-spin', busy);
    }

    async function refreshAll({ deep = false, forceModels = false } = {}) {
        if (disposed) return;
        const gen = ++statusGen;
        const settings = getSettings();
        const query = deep ? '?deep=1' : '';
        setRefreshBusy(true);
        try {
            const [status, quota, models, updates] = await Promise.all([
                pluginFetch(`/status${query}`, `/status${query}`, settings, { timeoutMs: deep ? 35000 : 15000 }),
                pluginFetch(`/quota${query}`, `/v1/usage/quota${query}`, settings, { timeoutMs: 20000 }).catch((err) => ({ fetchError: errorText(err) })),
                pluginFetch(`/models${forceModels ? '?refresh=1' : ''}`, `/v1/models${forceModels ? '?refresh=1' : ''}`, settings, { timeoutMs: 25000 }).catch(() => null),
                pluginFetch('/updates', '/updates', settings, { timeoutMs: 10000 }).catch(() => null),
            ]);
            if (gen !== statusGen || disposed) return;
            lastStatus = status;
            lastQuota = quota;
            if (models) lastModels = models;
            if (updates?.ok) lastUpdates = updates;
            rerenderAll();
        } catch (err) {
            if (gen !== statusGen || disposed) return;
            lastStatus = null;
            if (ui.cardsBox) {
                ui.cardsBox.replaceChildren(el('div', 'st-subs-notice', `Offline (${errorText(err)}). Make sure the server plugin is installed and SillyTavern was restarted.`));
            }
            const next = badgeEl('err', 'Offline', errorText(err));
            if (ui.heroPill) { ui.heroPill.replaceWith(next); ui.heroPill = next; }
        } finally {
            if (gen === statusGen) setRefreshBusy(false);
        }
    }

    function addExtensionSettings(settings) {
        const container = document.getElementById('extensions_settings') ?? document.body;
        const drawer = el('div', 'inline-drawer st-subs-root');
        container.append(drawer);

        const toggle = el('div', 'inline-drawer-toggle inline-drawer-header');
        toggle.append(el('b', null, 'Subscriptions (Claude · Codex · Gemini)'));
        toggle.append(el('div', 'inline-drawer-icon fa-solid fa-circle-chevron-down down'));
        const content = el('div', 'inline-drawer-content');
        drawer.append(toggle, content);
        toggle.addEventListener('click', () => {
            if (!lastStatus && !statusBusy) refreshAll({ deep: false });
        }, { once: true });

        const body = el('div', 'st-subs-body');
        content.append(body);

        // Legacy panels notice
        const legacy = [];
        if (window.__claudeMaxUiLoaded) legacy.push('Claude Max');
        if (window.__codexMaxUiLoaded) legacy.push('Codex Max');
        if (window.__geminiAntigravityUiLoaded) legacy.push('Gemini Antigravity');
        if (legacy.length) {
            body.append(el('div', 'st-subs-notice', `Old panel(s) still loaded: ${legacy.join(', ')}. Remove them in Extensions → Manage extensions.`));
        }

        // Dismissible notices
        const notices = el('div', 'st-subs-notices');
        body.append(notices);
        const renderNotices = () => {
            notices.replaceChildren();
            for (const id of settings.notices) {
                const n = el('div', `st-subs-notice ${id === 'v4SafetyUpgrade' ? 'info' : ''}`.trim());
                n.setAttribute('role', 'note');
                n.append(el('div', null, NOTICE_TEXT[id]));
                const actions = el('div', 'st-subs-notice-actions');
                const dismiss = btn('st-subs-btn-sm', 'Got it', { ariaLabel: 'Dismiss notice' });
                dismiss.addEventListener('click', () => {
                    settings.notices = settings.notices.filter((x) => x !== id);
                    saveSettingsDebounced();
                    renderNotices();
                });
                actions.append(dismiss);
                n.append(actions);
                notices.append(n);
            }
        };
        renderNotices();

        // ── Top Hero Bar ──
        const hero = el('div', 'st-subs-hero');
        const heroTop = el('div', 'st-subs-hero-row');
        const connectBtn = btn('st-subs-btn-primary', 'Connect');
        connectBtn.addEventListener('click', () => connect(getSettings()));
        const refreshBtn = btn('st-subs-btn-icon', undefined, { ariaLabel: 'Refresh status and quotas', title: 'Deep refresh status, live quotas, and models' });
        refreshBtn.append(el('i', 'fa-solid fa-rotate'));
        refreshBtn.addEventListener('click', () => {
            if (statusBusy) return;
            refreshAll({ deep: true, forceModels: false });
        });
        ui.refreshBtn = refreshBtn;
        heroTop.append(connectBtn, refreshBtn);

        const scopeGroup = el('div', 'st-subs-scope-group');
        scopeGroup.setAttribute('role', 'group');
        scopeGroup.setAttribute('aria-label', 'Model list scope');
        const scopeLabels = { all: 'All', claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };
        const scopeButtons = [];
        const updateScopeButtons = () => {
            for (const { value, button } of scopeButtons) {
                button.setAttribute('aria-pressed', settings.scope === value ? 'true' : 'false');
            }
            endpointCode.textContent = endpointFor(settings);
        };
        for (const sc of SCOPES) {
            const b = el('button', 'st-subs-scope-btn', scopeLabels[sc]);
            b.type = 'button';
            b.setAttribute('aria-pressed', settings.scope === sc ? 'true' : 'false');
            b.addEventListener('click', () => {
                settings.scope = sc;
                saveSettingsDebounced();
                updateScopeButtons();
            });
            scopeButtons.push({ value: sc, button: b });
            scopeGroup.append(b);
        }

        const endpointLine = el('div', 'st-subs-endpoint-line');
        const endpointCode = el('span', 'st-subs-endpoint-code', endpointFor(settings));
        ui.heroPill = badgeEl('unknown', `v${UI_VERSION}`);
        endpointLine.append(endpointCode, ui.heroPill);

        hero.append(heroTop, scopeGroup, endpointLine);
        body.append(hero);

        // ── Accessible Tab Bar + Panels (MWG Tabs pattern) ──
        const tablist = el('div', 'st-subs-tablist');
        tablist.setAttribute('role', 'tablist');
        tablist.setAttribute('aria-label', 'Subscriptions sections');
        body.append(tablist);

        const tabDefs = [
            { id: 'overview', label: 'Overview' },
            { id: 'providers', label: 'Providers' },
            { id: 'safety', label: 'Safety' },
            { id: 'advanced', label: 'Advanced' },
        ];
        const tabs = [];
        const panels = new Map();

        const selectTab = (id, { focus = false } = {}) => {
            for (const t of tabs) {
                const active = t.id === id;
                t.btn.setAttribute('aria-selected', active ? 'true' : 'false');
                t.btn.tabIndex = active ? 0 : -1;
                const p = panels.get(t.id);
                if (p) {
                    if (active) p.removeAttribute('hidden');
                    else p.setAttribute('hidden', 'until-found');
                }
                if (active && focus) t.btn.focus();
            }
        };

        for (const def of tabDefs) {
            const tabBtn = el('button', 'st-subs-tab', def.label);
            tabBtn.type = 'button';
            tabBtn.id = `st_subs_tab_${def.id}`;
            tabBtn.setAttribute('role', 'tab');
            const isFirst = def.id === 'overview';
            tabBtn.setAttribute('aria-selected', isFirst ? 'true' : 'false');
            tabBtn.tabIndex = isFirst ? 0 : -1;
            tabBtn.addEventListener('click', () => selectTab(def.id));
            tabBtn.addEventListener('keydown', (e) => {
                const idx = tabs.findIndex((x) => x.id === def.id);
                if (e.key === 'ArrowRight') { e.preventDefault(); selectTab(tabs[(idx + 1) % tabs.length].id, { focus: true }); }
                else if (e.key === 'ArrowLeft') { e.preventDefault(); selectTab(tabs[(idx - 1 + tabs.length) % tabs.length].id, { focus: true }); }
                else if (e.key === 'Home') { e.preventDefault(); selectTab(tabs[0].id, { focus: true }); }
                else if (e.key === 'End') { e.preventDefault(); selectTab(tabs[tabs.length - 1].id, { focus: true }); }
            });
            tablist.append(tabBtn);
            tabs.push({ id: def.id, btn: tabBtn });

            const panel = el('div', 'st-subs-tabpanel');
            panel.setAttribute('role', 'tabpanel');
            panel.setAttribute('aria-labelledby', tabBtn.id);
            if (!isFirst) panel.setAttribute('hidden', 'until-found');
            panel.addEventListener('beforematch', () => selectTab(def.id));
            const inner = el('div', 'st-subs-panel-inner');
            panel.append(inner);
            body.append(panel);
            panels.set(def.id, panel);
            ui[`panel_${def.id}`] = inner;
        }

        // ── TAB 1: Overview ──
        {
            const p = ui.panel_overview;
            ui.updatesBox = el('div', 'st-subs-notices');
            ui.cardsBox = el('div', 'st-subs-cards');
            ui.cardsBox.setAttribute('aria-live', 'polite');
            ui.cardsBox.append(el('div', 'st-subs-card', 'Checking subscription status…'));

            const modelsAcc = makeAccordion('Live discovered models');
            ui.modelsCount = el('span', 'st-subs-pill st-subs-summary-badge', '…');
            modelsAcc.details.querySelector('summary').append(ui.modelsCount);
            const refreshModelsBtn = btn('st-subs-btn-sm', 'Force refresh live models');
            refreshModelsBtn.addEventListener('click', () => refreshAll({ deep: true, forceModels: true }));
            ui.modelsGrid = el('div', 'st-subs-models-grid');
            modelsAcc.body.append(refreshModelsBtn, ui.modelsGrid);

            p.append(ui.updatesBox, ui.cardsBox, modelsAcc.details);
        }

        // ── TAB 2: Providers ──
        {
            const p = ui.panel_providers;
            const onBackendChange = () => { saveSettingsDebounced(); rerenderAll(); };

            // Claude
            const claudeAcc = makeAccordion('Claude — Anthropic Pro/Max', { badgeId: 'st_subs_badge_claude', open: true });
            claudeAcc.body.append(
                makeSelectField('Backend', 'stSubsClaudeBackend', BACKENDS, settings.claude.backend, (v) => { settings.claude.backend = oneOf(BACKENDS, v, 'subscription'); onBackendChange(); }, {
                    labels: CLAUDE_BACKEND_LABELS,
                    help: 'Subscription uses your official Claude Code login natively; Auto overflows to API key only when your window hits limit.',
                }).wrap,
                makeSelectField('Reasoning effort', 'stSubsClaudeEffort', CLAUDE_EFFORTS, settings.claude.effort, (v) => { settings.claude.effort = oneOf(CLAUDE_EFFORTS, v, 'auto'); saveSettingsDebounced(); }, {
                    labels: { auto: 'Auto (model default)', xhigh: 'xhigh (deeper)', max: 'max (deepest)' },
                    help: 'Unsupported levels step down automatically based on live model metadata.',
                }).wrap,
                makeSelectField('Thinking mode', 'stSubsClaudeThinking', CLAUDE_THINKING, settings.claude.thinking, (v) => { settings.claude.thinking = oneOf(CLAUDE_THINKING, v, 'adaptive'); saveSettingsDebounced(); }, {
                    labels: { adaptive: 'Adaptive (recommended)', on: 'On (fixed budget on 4.x)', off: 'Off (where supported)' },
                }).wrap,
                makeCheckField('Multi-turn session resume (real roles + prompt caching)', 'stSubsClaudeResume', settings.claude.useResume, (v) => { settings.claude.useResume = v; saveSettingsDebounced(); }).wrap,
                makeCheckField('Identity mode (tell Claude its exact model name)', 'stSubsClaudeIdentity', settings.claude.identityMode, (v) => { settings.claude.identityMode = v; saveSettingsDebounced(); }).wrap,
                makeCheckField('Fast mode (draws Extra Usage credits where supported)', 'stSubsClaudeFast', settings.claude.fastMode, (v) => {
                    settings.claude.fastMode = v;
                    if (!v && settings.notices.includes('fastModeCost')) {
                        settings.notices = settings.notices.filter((x) => x !== 'fastModeCost');
                        renderNotices();
                    }
                    saveSettingsDebounced();
                }).wrap,
                makeCheckField('Strict email isolation (opt-in — passes token to isolated config dir)', 'stSubsClaudeIsolate', settings.claude.isolateAccount, (v) => { settings.claude.isolateAccount = v; saveSettingsDebounced(); }, 'OFF (recommended) lets the official Claude CLI handle its own OAuth lifecycle natively.').wrap,
            );

            // Codex
            const codexAcc = makeAccordion('Codex — ChatGPT Plus/Pro', { badgeId: 'st_subs_badge_codex' });
            codexAcc.body.append(
                makeSelectField('Backend', 'stSubsCodexBackend', BACKENDS, settings.codex.backend, (v) => { settings.codex.backend = oneOf(BACKENDS, v, 'subscription'); onBackendChange(); }, {
                    labels: CODEX_BACKEND_LABELS,
                    help: 'Auto-detects both global Codex CLI and the Codex Desktop app binary.',
                }).wrap,
                makeSelectField('Reasoning effort', 'stSubsCodexEffort', CODEX_EFFORTS, settings.codex.effort, (v) => { settings.codex.effort = oneOf(CODEX_EFFORTS, v, 'auto'); saveSettingsDebounced(); }, {
                    labels: { auto: 'Auto (model default)', xhigh: 'xhigh (deeper)', max: 'max (deepest)' },
                    help: 'Auto uses the model default rather than your coding config.toml effort. Agentic ultra/persistent modes map to max.',
                }).wrap,
                makeSelectField('Service tier', 'stSubsCodexTier', CODEX_TIERS, settings.codex.serviceTier, (v) => { settings.codex.serviceTier = oneOf(CODEX_TIERS, v, 'standard'); saveSettingsDebounced(); }, {
                    labels: { standard: 'Standard', priority: 'Fast (priority)', ultrafast: 'Ultrafast (where offered)' },
                }).wrap,
                makeSelectField('Reasoning summary', 'stSubsCodexSummary', CODEX_SUMMARIES, settings.codex.reasoningSummary, (v) => { settings.codex.reasoningSummary = oneOf(CODEX_SUMMARIES, v, 'auto'); saveSettingsDebounced(); }, {
                    labels: { auto: 'Auto', concise: 'Concise', detailed: 'Detailed', none: 'None' },
                }).wrap,
                makeSelectField('Verbosity', 'stSubsCodexVerbosity', CODEX_VERBOSITY, settings.codex.verbosity, (v) => { settings.codex.verbosity = oneOf(CODEX_VERBOSITY, v, 'default'); saveSettingsDebounced(); }, {
                    labels: { default: 'Default (medium)', low: 'Low (terse)', medium: 'Medium', high: 'High (longer)' },
                }).wrap,
                makeCheckField('Persistent multi-turn thread reuse (recommended)', 'stSubsCodexContinuity', settings.codex.sessionContinuity, (v) => { settings.codex.sessionContinuity = v; saveSettingsDebounced(); }, 'Reuses the same live Codex thread across turns of a chat instead of re-sending full transcripts.').wrap,
            );

            // Gemini / Antigravity
            const geminiAcc = makeAccordion('Gemini — Google Antigravity', { badgeId: 'st_subs_badge_gemini' });
            geminiAcc.body.append(
                makeSelectField('Backend', 'stSubsGeminiBackend', BACKENDS, settings.gemini.backend, (v) => { settings.gemini.backend = oneOf(BACKENDS, v, 'subscription'); onBackendChange(); }, {
                    labels: GEMINI_BACKEND_LABELS,
                }).wrap,
                makeSelectField('Transport', 'stSubsGeminiTransport', GEMINI_TRANSPORTS, settings.gemini.transport, (v) => { settings.gemini.transport = oneOf(GEMINI_TRANSPORTS, v, 'acp'); saveSettingsDebounced(); rerenderAll(); }, {
                    labels: { acp: 'Official ACP persistent server (recommended — safer, images, caching)', print: 'Legacy print mode (stateless fallback)' },
                    help: 'ACP keeps ONE real multi-turn Antigravity conversation per chat using official Agent Client Protocol.',
                }).wrap,
                makeSelectField('Reasoning effort', 'stSubsGeminiEffort', GEMINI_EFFORTS, settings.gemini.effort, (v) => { settings.gemini.effort = oneOf(GEMINI_EFFORTS, v, 'auto'); saveSettingsDebounced(); }, {
                    labels: { auto: 'Auto (from model name)', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh (Extra)', max: 'Max' },
                    help: 'Supports Neon/Hydrogen/Helium XHigh & auto-clamps when a model offers fewer levels.',
                }).wrap,
                makeCheckField('Persistent multi-turn ACP sessions (recommended)', 'stSubsGeminiContinuity', settings.gemini.sessionContinuity, (v) => { settings.gemini.sessionContinuity = v; saveSettingsDebounced(); }, 'Sends only your new message on Turn 2+ (plus Lorebook deltas) instead of dumping the entire chat every turn.').wrap,
                makeCheckField('Expose Antigravity-hosted Claude/GPT models (agy/*)', 'stSubsGeminiHosted', settings.gemini.includeHosted, (v) => { settings.gemini.includeHosted = v; saveSettingsDebounced(); }).wrap,
            );

            p.append(claudeAcc.details, codexAcc.details, geminiAcc.details);
        }

        // ── TAB 3: Safety & Guardrails ──
        {
            const p = ui.panel_safety;
            const onSafetyChange = () => { saveSettingsDebounced(); syncSafetyToServer(settings); };

            const guardCard = el('div', 'st-subs-card');
            guardCard.append(
                el('div', 'st-subs-card-title', 'Account Protection & Traffic Hygiene'),
                makeCheckField('Single-flight request queue per provider (recommended)', 'stSubsSingleFlight', settings.safety.singleFlight, (v) => { settings.safety.singleFlight = v; onSafetyChange(); }, 'Prevents parallel request bursts when extensions or rapid swipes fire at once.').wrap,
                makeSelectField('Human-like pacing between turns', 'stSubsPacing', PACING_MODES, settings.safety.pacing, (v) => { settings.safety.pacing = oneOf(PACING_MODES, v, 'gentle'); onSafetyChange(); }, {
                    labels: {
                        off: 'Off (not recommended on subscriptions)',
                        gentle: 'Gentle (1.5s Claude/Codex · 2.5s Antigravity) — recommended',
                        careful: 'Careful (3s · 4.5s Antigravity)',
                        strict: 'Strict (5s · 7.5s Antigravity)',
                    },
                    help: 'Adds natural breathing room between consecutive subscription turns so bursts never look automated.',
                }).wrap,
                makeCheckField('Refusal circuit breaker (recommended)', 'stSubsRefusalBreaker', settings.safety.refusalBreaker, (v) => { settings.safety.refusalBreaker = v; onSafetyChange(); }, 'Never auto-retries refusals; adds a short pause after 3 consecutive refusals so rapid swiping doesn\'t look like safety probing.').wrap,
                makeSelectField('Background / extension requests', 'stSubsBgPolicy', BACKGROUND_POLICIES, settings.safety.backgroundPolicy, (v) => { settings.safety.backgroundPolicy = oneOf(BACKGROUND_POLICIES, v, 'paced'); onSafetyChange(); }, {
                    labels: {
                        paced: 'Allow (serialized & paced behind chat)',
                        block: 'Block on subscriptions (direct chat only — safest)',
                    },
                    help: 'Controls quiet requests from Summarize, Smart-Memory, Trackers, and Connection Manager profiles.',
                }).wrap,
                makeSelectField('Soft quota ceiling', 'stSubsQuotaGuard', QUOTA_GUARD_MODES, settings.safety.quotaGuard, (v) => { settings.safety.quotaGuard = oneOf(QUOTA_GUARD_MODES, v, 'warn'); onSafetyChange(); }, {
                    labels: {
                        warn: 'Warn above 85% (default)',
                        pause95: 'Pause subscription turns at 95%',
                        pause90: 'Pause subscription turns at 90%',
                        off: 'Off',
                    },
                }).wrap,
            );

            const teleCard = el('div', 'st-subs-card');
            teleCard.append(el('div', 'st-subs-card-title', 'Live Safety & Session Telemetry'));
            ui.safetyStats = el('div', 'st-subs-panel-inner');
            ui.safetyStats.append(el('small', 'st-subs-help', 'Refresh status to view telemetry.'));
            const actions = el('div', 'st-subs-actions-row');
            const resetSessBtn = btn('st-subs-btn-sm', 'Reset cached sessions');
            resetSessBtn.addEventListener('click', async () => {
                try {
                    const res = await pluginFetch('/sessions/reset', '/sessions/reset', getSettings(), { method: 'POST', body: { provider: 'all' } });
                    const total = Object.values(res?.cleared ?? {}).reduce((a, b) => a + (Number(b) || 0), 0);
                    toast?.info?.(`Closed ${total} cached session(s). Next turn will start fresh.`, 'Subscriptions');
                    refreshAll({ deep: false });
                } catch (err) {
                    toast?.error?.(`Failed to reset sessions: ${errorText(err)}`, 'Subscriptions');
                }
            });
            const clearCdBtn = btn('st-subs-btn-sm', 'Clear cooldowns');
            clearCdBtn.addEventListener('click', async () => {
                try {
                    await pluginFetch('/safety', '/safety', getSettings(), { method: 'POST', body: { ...getSettings().safety, clearCooldowns: true } });
                    toast?.info?.('Cleared active provider cooldowns.', 'Subscriptions');
                    refreshAll({ deep: false });
                } catch (err) {
                    toast?.error?.(errorText(err), 'Subscriptions');
                }
            });
            actions.append(resetSessBtn, clearCdBtn);
            teleCard.append(ui.safetyStats, actions);

            const honestNote = el('div', 'st-subs-notice info',
                'Account note: v4 uses unmodified official CLIs/protocols (Antigravity ACP, Codex app-server, Claude Agent SDK), persistent multi-turn sessions, and local traffic pacing to avoid proxy-like red flags. ' +
                'Still, consumer subscriptions carry provider ToS limits — for 100% zero-risk heavy roleplay, use the API key backend.');

            p.append(guardCard, teleCard, honestNote);
        }

        // ── TAB 4: Advanced ──
        {
            const p = ui.panel_advanced;
            const advCard = el('div', 'st-subs-card');

            const endpointField = el('div', 'st-subs-field');
            const endpointLabel = el('label', 'st-subs-label', 'Listener base URL');
            endpointLabel.htmlFor = 'stSubsEndpoint';
            const endpointInput = document.createElement('input');
            endpointInput.type = 'url';
            endpointInput.id = 'stSubsEndpoint';
            endpointInput.classList.add('text_pole');
            endpointInput.value = settings.endpointBase;
            endpointInput.setAttribute('autocorrect', 'off');
            endpointInput.setAttribute('autocapitalize', 'none');
            endpointInput.setAttribute('spellcheck', 'false');
            endpointInput.setAttribute('aria-describedby', 'stSubsEndpointHelp');
            const endpointHelp = el('small', 'st-subs-help', 'Origin only (http://127.0.0.1:8901); /v1 or /<provider>/v1 is added automatically.');
            endpointHelp.id = 'stSubsEndpointHelp';
            // MWG Forms: clear error while typing; validate on blur.
            endpointInput.addEventListener('input', () => {
                const parsed = parseEndpointBase(endpointInput.value);
                if (parsed !== null) {
                    endpointInput.classList.remove('st-subs-invalid');
                    endpointInput.setAttribute('aria-invalid', 'false');
                    settings.endpointBase = parsed;
                    saveSettingsDebounced();
                    endpointCode.textContent = endpointFor(settings);
                }
            });
            endpointInput.addEventListener('blur', () => {
                const parsed = parseEndpointBase(endpointInput.value);
                const invalid = parsed === null;
                endpointInput.classList.toggle('st-subs-invalid', invalid);
                endpointInput.setAttribute('aria-invalid', invalid ? 'true' : 'false');
            });
            endpointField.append(endpointLabel, endpointInput, endpointHelp);

            advCard.append(
                makeCheckField('Enabled (inject panel settings into proxy requests)', 'stSubsEnabled', settings.enabled, (v) => { settings.enabled = v; saveSettingsDebounced(); }).wrap,
                makeCheckField('Show reasoning (stream thoughts into SillyTavern\'s reasoning box)', 'stSubsShowReasoning', settings.showReasoning, (v) => { settings.showReasoning = v; saveSettingsDebounced(); }, 'Also turn on "Request model reasoning" in ST\'s AI Response Configuration.').wrap,
                endpointField,
            );

            const diagCard = el('div', 'st-subs-card');
            diagCard.append(el('div', 'st-subs-card-title', 'Server & Diagnostics'));
            ui.serverInfo = el('div', 'st-subs-panel-inner');
            ui.serverInfo.append(el('small', 'st-subs-help', 'Not checked yet.'));
            const diagActions = el('div', 'st-subs-actions-row');
            const copyDiagBtn = btn('st-subs-btn-sm', 'Copy safe diagnostics');
            copyDiagBtn.addEventListener('click', async () => {
                const payload = JSON.stringify({ status: lastStatus, quota: lastQuota, updates: lastUpdates, uiVersion: UI_VERSION }, null, 2);
                try {
                    await navigator.clipboard.writeText(payload);
                    toast?.success?.('Copied redacted diagnostics to clipboard.', 'Subscriptions');
                } catch {
                    toast?.warning?.('Clipboard write blocked by browser.', 'Subscriptions');
                }
            });
            const checkUpdBtn = btn('st-subs-btn-sm', 'Check CLI/SDK updates');
            checkUpdBtn.addEventListener('click', async () => {
                try {
                    const upd = await pluginFetch('/updates?force=1', '/updates?force=1', getSettings());
                    if (upd?.ok) {
                        lastUpdates = upd;
                        renderUpdatesStrip();
                        toast?.info?.(upd.anyUpdateAvailable ? 'Update available — see Overview tab.' : 'All detected SDKs/CLIs look up to date.', 'Subscriptions');
                    }
                } catch (err) {
                    toast?.error?.(errorText(err), 'Subscriptions');
                }
            });
            diagActions.append(checkUpdBtn, copyDiagBtn);
            diagCard.append(ui.serverInfo, diagActions);

            p.append(
                advCard,
                diagCard,
                el('small', 'st-subs-help', 'Leave SillyTavern\'s native Reasoning Effort dropdown on Auto — per-provider effort here replaces it. Temperature/Top-P apply on Gemini API mode only.'),
            );
        }

        return drawer;
    }

    const before = JSON.stringify(extensionSettings[MODULE] ?? null);
    const settings = getSettings();
    if (JSON.stringify(settings) !== before) saveSettingsDebounced();

    const drawer = addExtensionSettings(settings);
    eventSource.on(eventTypes.CHAT_COMPLETION_SETTINGS_READY, onSettingsReady);

    self.dispose = () => {
        disposed = true;
        try { eventSource.removeListener?.(eventTypes.CHAT_COMPLETION_SETTINGS_READY, onSettingsReady); } catch { /* ignore */ }
        drawer.remove();
    };
    console.log(`${TAG} UI extension v${UI_VERSION} loaded from ${here}`);
}

if (typeof window !== 'undefined' && typeof globalThis.SillyTavern?.getContext === 'function') {
    try {
        boot();
    } catch (err) {
        console.error(`${TAG} UI extension failed to start`, err);
    }
}
