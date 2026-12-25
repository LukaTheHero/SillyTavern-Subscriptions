// ──────────────────────────────────────────────
// Unified /v1/models — 100% live-discoverable across all three providers
// ──────────────────────────────────────────────

import { claudeModelEntries, claudeCatalogSource } from './claude/models.js';
import { claudeCliSummary } from './claude/sdk-loader.js';
import { codexModelEntries, codexCatalogSource } from './codex/models.js';
import { codexLaunchSpec } from './codex/app-server.js';
import { discoverCodexApiCredentials } from './codex/chat.js';
import { geminiModelEntries, geminiCatalogSource } from './gemini/models.js';
import { agyLaunchSpec } from './gemini/agy.js';
import { discoverGeminiApiCredentials } from './gemini/chat.js';
import { envFlag } from './common/platform.js';

const TAG = '[subscriptions]';

/** Cheap usability checks (no subprocesses, no network). */
export function providerUsability() {
    return {
        claude: !!claudeCliSummary({ withVersion: false }).path,
        codex: !!codexLaunchSpec() || !!discoverCodexApiCredentials(null),
        gemini: !!agyLaunchSpec() || !!discoverGeminiApiCredentials(null),
    };
}

/**
 * @param {object} [opts]
 * @param {'claude'|'codex'|'gemini'|null} [opts.only] restrict to one provider (path prefix)
 * @param {boolean} [opts.live=true] allow live catalog refreshes (spawns/probes CLIs)
 * @param {boolean} [opts.force=false] bypass caches and force fresh live discovery
 * @param {boolean} [opts.includeHosted=true] include Antigravity-hosted non-Gemini models (`agy/*`)
 */
export async function unifiedModelList({ only = null, live = true, force = false, includeHosted = true } = {}) {
    const usable = providerUsability();
    const forceAll = envFlag('ST_SUBSCRIPTIONS_LIST_ALL_MODELS', false);
    const want = (p) => (only ? only === p : (forceAll || usable[p]));

    const tasks = [];
    if (want('claude')) {
        tasks.push(
            claudeModelEntries({ live: live && usable.claude, force })
                .catch((err) => { console.warn(`${TAG} claude model list failed: ${err instanceof Error ? err.message : err}`); return []; }),
        );
    }
    if (want('codex')) {
        tasks.push(
            codexModelEntries({ live: live && !!codexLaunchSpec(), force })
                .catch((err) => { console.warn(`${TAG} codex model list failed: ${err instanceof Error ? err.message : err}`); return []; }),
        );
    }
    if (want('gemini')) {
        tasks.push(
            geminiModelEntries({ live: live && !!agyLaunchSpec(), force, includeHosted })
                .catch((err) => { console.warn(`${TAG} gemini model list failed: ${err instanceof Error ? err.message : err}`); return []; }),
        );
    }

    const parts = await Promise.all(tasks);
    const data = parts.flat();

    return {
        object: 'list',
        data,
        providers: usable,
        sources: {
            claude: claudeCatalogSource(),
            codex: codexCatalogSource(),
            gemini: geminiCatalogSource(),
        },
    };
}
