// ──────────────────────────────────────────────
// Aggregate /status
// ──────────────────────────────────────────────

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { claudeStatus } from './claude/status.js';
import { codexStatus } from './codex/status.js';
import { geminiStatus } from './gemini/status.js';
import { platformLabel } from './common/platform.js';
import { pluginRoot } from './common/runtime.js';
import { safetySnapshot } from './common/guard.js';
import { cachedUpdates } from './updates.js';

let cachedVersion = null;
export function pluginVersion() {
    if (cachedVersion) return cachedVersion;
    try {
        cachedVersion = JSON.parse(readFileSync(join(pluginRoot(), 'package.json'), 'utf8')).version || '0.0.0';
    } catch {
        cachedVersion = '0.0.0';
    }
    return cachedVersion;
}

let listenerInfo = { host: null, port: null, running: false };
export function setListenerInfo(info) {
    listenerInfo = { ...listenerInfo, ...info };
}

export function failedProviderStatus(provider, err) {
    const message = String(err?.message ?? err);
    return {
        provider,
        ok: false,
        available: false,
        message,
        backends: {
            subscription: { ready: null, message: `Status check failed: ${message}` },
            api: { ready: null },
        },
    };
}

export async function aggregateStatus({ deep = false } = {}) {
    const start = Date.now();
    const [claude, codex, gemini] = await Promise.all([
        claudeStatus().catch((e) => failedProviderStatus('claude', e)),
        codexStatus({ deep }).catch((e) => failedProviderStatus('codex', e)),
        geminiStatus({ deep }).catch((e) => failedProviderStatus('gemini', e)),
    ]);
    return {
        ok: !!(claude.ok || codex.ok || gemini.ok),
        plugin: 'subscriptions',
        version: pluginVersion(),
        platform: platformLabel(),
        node: process.versions.node,
        listener: listenerInfo,
        providers: { claude, codex, gemini },
        safety: safetySnapshot(),
        updates: cachedUpdates(),
        latencyMs: Date.now() - start,
    };
}
