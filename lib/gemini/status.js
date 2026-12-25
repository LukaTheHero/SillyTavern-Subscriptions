// ──────────────────────────────────────────────
// Gemini / Antigravity provider status — ACP server, agy CLI, tier, quota, keys
// ──────────────────────────────────────────────

import { existsSync } from 'node:fs';

import { agyLaunchSpec, agyVersion, readAntigravitySettings, antigravitySettingsPath, agyBilling, isolationSupport, agyUsage, cachedAgyQuota, CHAT_AGENT_NAME, MIN_ISOLATION_VERSION } from './agy.js';
import { peekAcpServer, getAcpServer } from './acp-server.js';
import { discoverGeminiApiCredentials, geminiSessionSummary } from './chat.js';
import { geminiCatalogSource, geminiCatalog } from './models.js';

const ROUTING_LABELS = {
    'google-sign-in': 'Google sign-in (subscription)',
    'gemini-api-key': 'Gemini API key (pay per token)',
    'api-key via custom base URL': 'API key via custom base URL (pay per token)',
};

export async function geminiStatus({ deep = false } = {}) {
    const start = Date.now();
    const launch = agyLaunchSpec();
    const version = await agyVersion(launch);
    const settings = readAntigravitySettings();
    const api = discoverGeminiApiCredentials(null, { settings });
    const billing = agyBilling(settings);
    const isolation = launch ? isolationSupport(version) : { ok: null };

    let acp = peekAcpServer();
    if (deep && launch && !billing.subscriptionBlocked && !acp?.ready) {
        try {
            acp = await getAcpServer({ allowApiKey: false });
            if (!acp.tier) await acp.probeCatalog().catch(() => {});
        } catch { /* reported via acp.lastStartError */ }
    }
    const quota = deep && launch ? await agyUsage({ launch }).catch(() => cachedAgyQuota()) : cachedAgyQuota();

    let subscription;
    if (!launch) subscription = { ready: false, message: 'Antigravity CLI (agy) not found: install it (https://antigravity.google/cli) and run `agy` once to sign in.' };
    else if (billing.subscriptionBlocked) subscription = { ready: false, message: billing.reason };
    else if (isolation.ok === false) subscription = { ready: false, message: isolation.message };
    else if (acp?.tier?.name || quota?.ok) subscription = { ready: true, message: `${acp?.tier?.name || 'Google sign-in'} · ACP persistent` };
    else subscription = { ready: null, message: 'agy found on Google sign-in; refresh (deep) or send a chat to verify sign-in.' };

    const apiBackend = api
        ? { ready: true, source: api.source, baseUrl: api.baseUrl }
        : { ready: null, message: 'No Gemini key in the environment or agy settings; one pasted into SillyTavern\'s Custom API key field is only seen per request.' };

    const available = !!launch || !!api;
    const ok = !!launch && subscription.ready !== false;
    let message;
    if (!available) message = 'Antigravity CLI (agy) not found and no Gemini API key set: install agy (https://antigravity.google/cli) and run it once to sign in, or set GEMINI_API_KEY.';
    else if (!ok) message = subscription.message;

    return {
        provider: 'gemini',
        ok,
        available,
        billing: billing.billing,
        transport: 'acp',
        tier: acp?.tier ?? null,
        acp: {
            running: !!acp?.alive,
            version: acp?.info?.version ?? null,
            imagesSupported: !!acp?.capabilities?.promptCapabilities?.image,
            lastError: acp?.lastStartError ?? null,
        },
        sessions: geminiSessionSummary(),
        backends: { subscription, api: apiBackend },
        cli: launch
            ? {
                found: true,
                path: launch.path,
                source: launch.source,
                version,
                isolation: { agent: CHAT_AGENT_NAME, minVersion: MIN_ISOLATION_VERSION, supported: isolation.ok },
            }
            : { found: false },
        settings: {
            present: !!settings,
            path: existsSync(antigravitySettingsPath()) ? 'present' : 'missing',
            model: settings?.model ?? null,
            modelProvider: billing.modelProvider,
            baseUrl: billing.baseUrl ?? billing.settingsBaseUrl,
            billing: billing.billing,
            overflowOn: billing.subscriptionBlocked,
            routing: ROUTING_LABELS[billing.billing] ?? billing.billing,
        },
        api: api ? { available: true, source: api.source, baseUrl: api.baseUrl } : { available: false },
        catalogSource: geminiCatalogSource(),
        thoughtLevels: geminiCatalog().thoughtLevels,
        quota,
        message,
        latencyMs: Date.now() - start,
    };
}
