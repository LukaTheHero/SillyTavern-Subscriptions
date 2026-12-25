// ──────────────────────────────────────────────
// Futureproof SDK & CLI Update Checker + Safe Claude SDK Updater
// ──────────────────────────────────────────────
//
// SillyTavern pulls plugin git updates on startup, but never runs `npm install`,
// and global CLIs (agy, codex) update on their own schedules. This module
// checks the npm registry (cached 6h, never fails offline) so the GUI can
// surface available updates and let the user upgrade the bundled Claude Agent
// SDK in one click (without passing any user input into command arguments).

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { detectSdkVersion, detectBundledCliVersion } from './claude/sdk-loader.js';
import { codexLaunchSpec } from './codex/app-server.js';
import { codexVersion } from './codex/status.js';
import { agyLaunchSpec, agyVersion } from './gemini/agy.js';
import { pluginRoot } from './common/runtime.js';
import { IS_WINDOWS } from './common/platform.js';

const execFileAsync = promisify(execFile);
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

let cache = { at: 0, data: null };
let inflightCheck = null;
let inflightUpdate = null;

/** Compare dotted numeric versions: -1 (a < b), 0, 1 (a > b); null if unparsable. */
export function compareSemver(a, b) {
    const pa = String(a ?? '').match(/(\d+)\.(\d+)\.(\d+)/);
    const pb = String(b ?? '').match(/(\d+)\.(\d+)\.(\d+)/);
    if (!pa || !pb) return null;
    for (let i = 1; i <= 3; i++) {
        const d = Number(pa[i]) - Number(pb[i]);
        if (d) return d < 0 ? -1 : 1;
    }
    return 0;
}

async function fetchNpmLatest(pkg) {
    try {
        const url = `https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`;
        const res = await fetch(url, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) return null;
        const j = await res.json();
        return { version: typeof j?.version === 'string' ? j.version : null, claudeCodeVersion: j?.claudeCodeVersion ?? null };
    } catch {
        return null;
    }
}

async function runCheck() {
    const claudeInstalled = detectSdkVersion();
    const claudeCliInstalled = detectBundledCliVersion();
    const [codexInstalled, agyInstalled, npmClaude, npmCodex] = await Promise.all([
        codexVersion(codexLaunchSpec()).catch(() => null),
        agyVersion(agyLaunchSpec()).catch(() => null),
        fetchNpmLatest('@anthropic-ai/claude-agent-sdk'),
        fetchNpmLatest('@openai/codex'),
    ]);

    const claudeLatest = npmClaude?.version ?? null;
    const codexLatest = npmCodex?.version ?? null;

    const claudeOutdated = !!(claudeInstalled && claudeLatest && compareSemver(claudeInstalled, claudeLatest) === -1);
    const codexOutdated = !!(codexInstalled && codexLatest && compareSemver(codexInstalled, codexLatest) === -1);

    const data = {
        checkedAt: Date.now(),
        claudeSdk: {
            installed: claudeInstalled === 'unknown' ? null : claudeInstalled,
            bundledCli: claudeCliInstalled === 'unknown' ? null : claudeCliInstalled,
            latest: claudeLatest,
            latestBundledCli: npmClaude?.claudeCodeVersion ?? null,
            updateAvailable: claudeOutdated,
            canAutoUpdate: true,
        },
        codexCli: {
            installed: codexInstalled,
            latest: codexLatest,
            updateAvailable: codexOutdated,
            command: 'npm i -g @openai/codex@latest',
        },
        agyCli: {
            installed: agyInstalled,
            command: 'agy update',
        },
        anyUpdateAvailable: claudeOutdated || codexOutdated,
    };
    cache = { at: Date.now(), data };
    return data;
}

export async function checkUpdates({ force = false } = {}) {
    if (!force && cache.data && Date.now() - cache.at < CACHE_TTL_MS) return cache.data;
    inflightCheck ??= runCheck().finally(() => { inflightCheck = null; });
    return inflightCheck;
}

export function cachedUpdates() {
    return cache.data;
}

/**
 * Upgrade `@anthropic-ai/claude-agent-sdk` inside this plugin directory.
 * Fixed allowlisted arguments only; single-flight protected.
 */
export async function updateClaudeSdk() {
    if (inflightUpdate) return inflightUpdate;
    inflightUpdate = (async () => {
        const from = detectSdkVersion();
        const cwd = pluginRoot();
        const npmBin = IS_WINDOWS ? 'npm.cmd' : 'npm';
        try {
            const { stdout, stderr } = await execFileAsync(
                npmBin,
                ['install', '@anthropic-ai/claude-agent-sdk@latest', '--no-audit', '--no-fund'],
                { cwd, timeout: 180_000, windowsHide: true, shell: IS_WINDOWS },
            );
            // Re-read installed version directly from disk (avoiding module cache).
            const { readFileSync } = await import('node:fs');
            const { join } = await import('node:path');
            let to = from;
            try {
                to = JSON.parse(readFileSync(join(cwd, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json'), 'utf8')).version ?? from;
            } catch { /* ignore */ }
            cache = { at: 0, data: null };
            return {
                ok: true,
                from,
                to,
                restartRequired: true,
                message: to !== from
                    ? `Updated @anthropic-ai/claude-agent-sdk from ${from} to ${to}. Restart SillyTavern to activate the new Claude CLI & models.`
                    : `Claude Agent SDK is already at ${to}. Restart SillyTavern if you recently updated.`,
                output: String(stdout || stderr || '').trim().slice(-400),
            };
        } catch (err) {
            return {
                ok: false,
                from,
                message: `SDK update failed: ${err instanceof Error ? err.message : String(err)}. Run \`npm install @anthropic-ai/claude-agent-sdk@latest\` inside plugins/SillyTavern-Subscriptions.`,
            };
        }
    })().finally(() => { inflightUpdate = null; });
    return inflightUpdate;
}
