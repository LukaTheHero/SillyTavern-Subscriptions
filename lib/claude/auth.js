// ──────────────────────────────────────────────
// Claude backend selection: subscription vs API key
// ──────────────────────────────────────────────
//
// backend = subscription  → the Claude login (claude auth login / setup-token),
//                           bills the Pro/Max plan. Never an API key.
// backend = api           → an API key (or bearer token for an Anthropic-
//                           compatible relay) plus optional base URL.
// backend = auto          → the subscription, always first. The key is used
//                           for a request only when the subscription window
//                           is exhausted, or rate limiting persists.
//
// v4 Hygiene Change:
//   By default (`isolateAccount = false`), the official Claude Code CLI uses
//   its own native credential store & built-in OAuth refresh cleanly — NO raw
//   access token extraction from .credentials.json and NO direct non-CLI HTTP
//   calls to Anthropic's OAuth endpoints. Before any prompt is released,
//   chat.js STILL runs the Billing Guard on `initializationResult().account`
//   so a Console API key is never billed in `subscription` mode.
//
//   Users who explicitly want account email stripped from the prompt can opt
//   in via `claude.isolateAccount = true` (or `ST_SUBSCRIPTIONS_CLAUDE_ISOLATE_ACCOUNT=1`).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

import { bearerFromRequest, isAnthropicApiKey } from './env.js';
import { apiModeConfigDir, subscriptionConfigDir } from './session-store.js';
import { subscriptionAccessToken } from './oauth.js';
import { envFlag } from '../common/platform.js';
import { isForeignKey } from '../common/keys.js';

function settingsEnvBlock() {
    try {
        const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
        const s = JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8'));
        return s?.env && typeof s.env === 'object' ? s.env : {};
    } catch {
        return {};
    }
}

const trimmed = (v) => (typeof v === 'string' ? v.trim() : '');

/** Find API credentials without spending them. Returns null when none exist. */
export function discoverApiCredentials(req) {
    const envBlock = settingsEnvBlock();
    const candidates = [
        ['api-key-field', isForeignKey('claude', bearerFromRequest(req)) ? '' : bearerFromRequest(req)],
        ['ST_SUBSCRIPTIONS_CLAUDE_API_KEY', process.env.ST_SUBSCRIPTIONS_CLAUDE_API_KEY],
        ['process-env', process.env.ANTHROPIC_AUTH_TOKEN],
        ['process-env', process.env.ANTHROPIC_API_KEY],
        ['claude-settings.json', envBlock.ANTHROPIC_AUTH_TOKEN],
        ['claude-settings.json', envBlock.ANTHROPIC_API_KEY],
    ].map(([source, value]) => [source, trimmed(value)]);
    const hit = candidates.find(([, value]) => value);
    if (!hit) return null;
    const [source, key] = hit;
    const anthropicKey = isAnthropicApiKey(key);

    let baseUrl = trimmed(process.env.ST_SUBSCRIPTIONS_CLAUDE_BASE_URL);
    if (!baseUrl) {
        if (source === 'claude-settings.json') {
            baseUrl = trimmed(envBlock.ANTHROPIC_BASE_URL) || trimmed(process.env.ANTHROPIC_BASE_URL);
        } else if (anthropicKey) {
            baseUrl = trimmed(process.env.ANTHROPIC_BASE_URL);
        } else {
            baseUrl = trimmed(process.env.ANTHROPIC_BASE_URL) || trimmed(envBlock.ANTHROPIC_BASE_URL);
        }
    }

    return {
        mode: 'api',
        baseUrl: baseUrl || undefined,
        apiKey: anthropicKey ? key : undefined,
        authToken: anthropicKey ? undefined : key,
        configDir: apiModeConfigDir(),
        source,
    };
}

/**
 * @param {'auto'|'subscription'|'api'} backend
 * @returns {{ auth: object, fallback: object|null, chosen: string }}
 */
export function chooseClaudeAuth(backend, req) {
    if (backend === 'api') {
        const api = discoverApiCredentials(req);
        if (!api) {
            const err = new Error(
                'Claude backend "api" selected but no API key was found. Put the key in SillyTavern\'s Custom API key ' +
                'field, or set ST_SUBSCRIPTIONS_CLAUDE_API_KEY (+ ST_SUBSCRIPTIONS_CLAUDE_BASE_URL for an Anthropic-compatible ' +
                'relay) or ANTHROPIC_API_KEY in SillyTavern\'s environment.',
            );
            err.httpStatus = 400;
            throw err;
        }
        return { auth: api, fallback: null, chosen: `api (${api.source})` };
    }
    if (backend === 'auto') {
        const api = discoverApiCredentials(req);
        return { auth: { mode: 'subscription' }, fallback: api, chosen: api ? `subscription (api overflow armed: ${api.source})` : 'subscription' };
    }
    return { auth: { mode: 'subscription' }, fallback: null, chosen: 'subscription' };
}

/**
 * Complete a subscription auth plan.
 * Native CLI auth (`isolated: false`) is the v4 default so the official binary
 * manages its own OAuth storage & refresh natively without external token
 * extraction. Pass `{ isolateAccount: true }` (or set
 * `ST_SUBSCRIPTIONS_CLAUDE_ISOLATE_ACCOUNT=1`) to opt into email-stripping
 * config-dir isolation.
 */
export async function prepareSubscriptionAuth({ isolateAccount } = {}) {
    const wantIsolation = typeof isolateAccount === 'boolean'
        ? isolateAccount
        : envFlag('ST_SUBSCRIPTIONS_CLAUDE_ISOLATE_ACCOUNT', false);
    if (!wantIsolation) return { mode: 'subscription', isolated: false };

    let result;
    try {
        result = await subscriptionAccessToken();
    } catch (err) {
        result = { reason: err instanceof Error ? err.message : String(err) };
    }
    if (result?.login?.accessToken) {
        return { mode: 'subscription', isolated: true, oauthToken: result.login.accessToken, configDir: subscriptionConfigDir(), tokenSource: result.login.source };
    }
    throw isolationError(result?.reason);
}

function isolationError(reason) {
    const why = {
        'keychain-expired': 'the login token in the macOS Keychain has expired (the plugin does not write the Keychain)',
        expired: 'the login token has expired and could not be refreshed',
        unreadable: 'no Claude login could be read (not logged in, or stored where the plugin cannot read it)',
    }[reason] ?? `the login could not be read (${reason ?? 'unknown'})`;
    const err = new Error(
        `Claude account-isolation login unavailable: ${why}. ` +
        'Fix: turn off "Strict email isolation" in Subscriptions → Providers → Claude (recommended — uses Claude Code\'s native login cleanly), ' +
        'or run `claude auth login` on the SillyTavern host (headless: `claude setup-token` → CLAUDE_CODE_OAUTH_TOKEN).',
    );
    err.httpStatus = 401;
    err.noRetry = true;
    err.sdkErrorText = 'isolation-login-unavailable';
    return err;
}

/** Non-secret description of the API credential situation for /status. */
export function apiCredentialSummary() {
    const api = discoverApiCredentials(null);
    if (!api) return { available: false };
    return { available: true, source: api.source, baseUrl: api.baseUrl ?? 'https://api.anthropic.com', kind: api.apiKey ? 'anthropic-key' : 'bearer-token' };
}
