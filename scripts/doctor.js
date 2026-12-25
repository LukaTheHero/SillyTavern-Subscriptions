#!/usr/bin/env node
// `npm run doctor` — print what the plugin can see on this machine without
// starting SillyTavern: platform, Node, each CLI, logins, keys, live catalogs,
// quotas, and available updates.
// `npm run doctor -- --deep` also probes Codex app-server, Antigravity ACP,
// Claude live models, and npm updates.

import { aggregateStatus } from '../lib/status.js';
import { unifiedModelList } from '../lib/models.js';
import { stopAppServer } from '../lib/codex/app-server.js';
import { stopAcpServer } from '../lib/gemini/acp-server.js';
import { checkUpdates } from '../lib/updates.js';

const deep = process.argv.includes('--deep') || process.env.npm_config_deep === 'true';
const readyWord = (r) => (r === true ? 'ready' : (r === false ? 'NOT READY' : 'unconfirmed (checked on the first chat)'));
const tick = (r) => (r === true ? 'OK  ' : (r === false ? 'FAIL' : ' ?  '));

const API_ROLE = {
    claude: 'API backend; Auto uses it only when the plan window is exhausted',
    codex: 'API backend; Auto uses it only when the CLI is unavailable',
    gemini: 'API backend; Auto uses it only when agy is unavailable',
};

function backendLines(p, provider) {
    const b = p?.backends ?? {};
    const lines = [];
    lines.push(`     subscription (default): ${readyWord(b.subscription?.ready)}${b.subscription?.message ? ` — ${b.subscription.message}` : ''}`);
    if (b.api?.ready === true) lines.push(`     api key (${API_ROLE[provider]}): ${b.api.source ?? 'found'}${b.api.baseUrl ? ` → ${b.api.baseUrl}` : ''}`);
    else lines.push(`     api key: ${b.api?.message ?? 'none found in the environment'}`);
    return lines;
}

const usable = (p, r) => r === true || (r === null && p?.available !== false && p?.ok === true);

let anyReady = false;
try {
    const s = await aggregateStatus({ deep });
    console.log(`SillyTavern-Subscriptions v${s.version} — ${s.platform}, node ${s.node}`);
    console.log('');

    const c = s.providers.claude;
    const cReady = c.backends?.subscription?.ready ?? (c.ok ? true : false);
    console.log(`${tick(c.available ? cReady : false)} Claude (Anthropic Pro/Max)`);
    console.log(`     Agent SDK: ${c.sdk} ${c.sdkVersion ?? ''}`);
    console.log(`     Claude Code CLI: ${c.cli?.path ? `${c.cli.version ? `v${c.cli.version} ` : ''}(${c.cli.source})` : 'not found'}`);
    for (const l of backendLines(c, 'claude')) console.log(l);
    if (c.message) console.log(`     ! ${c.message}`);

    const x = s.providers.codex;
    const xReady = x.backends?.subscription?.ready ?? null;
    console.log(`${tick(x.available === false ? false : xReady)} Codex (ChatGPT Plus/Pro)`);
    console.log(`     CLI: ${x.cli?.found ? `${x.cli.path} v${x.cli.version ?? '?'} (${x.cli.source})` : 'not found'}`);
    if (x.home) console.log(`     home: ${x.home}`);
    for (const l of backendLines(x, 'codex')) console.log(l);
    if (x.login?.apiKeyLogin) console.log('     note: the CLI is logged in with an API key — "Subscription only" refuses it; Auto would bill it on every request');
    if (x.instructionSources?.length) console.log(`     ! Codex would inject ${x.instructionSources.join(', ')} — chats are refused until it is emptied or a dedicated ST_SUBSCRIPTIONS_CODEX_HOME is used`);
    if (x.config?.modelProvider && x.config.modelProvider !== 'openai') console.log(`     note: config.toml routes the CLI through provider "${x.config.modelProvider}" — Auto bills it on every request; Subscription ignores it`);
    if (x.rateLimits?.windows?.length) for (const w of x.rateLimits.windows) console.log(`     ${w.type}: ${Math.round((w.utilization ?? 0) * 100)}% used`);
    if (x.message) console.log(`     ! ${x.message}`);

    const g = s.providers.gemini;
    const gReady = g.backends?.subscription?.ready ?? null;
    console.log(`${tick(g.available === false ? false : gReady)} Gemini (Google Antigravity · ACP)`);
    console.log(`     CLI: ${g.cli?.found ? `${g.cli.path} v${g.cli.version ?? '?'} (${g.cli.source})` : 'not found'}`);
    if (g.tier?.name) console.log(`     tier: ${g.tier.name}`);
    if (g.billing) console.log(`     agy billing: ${g.billing}`);
    for (const l of backendLines(g, 'gemini')) console.log(l);
    if (g.quota?.windows?.length) {
        for (const w of g.quota.windows) console.log(`     ${w.label}: ${Math.round((w.utilization ?? 0) * 100)}% used`);
    }
    if (g.message) console.log(`     ! ${g.message}`);

    anyReady = [c.available && usable(c, cReady), usable(x, xReady), usable(g, gReady)].some(Boolean);

    console.log('');
    const list = await unifiedModelList({ live: deep });
    const counts = {};
    for (const m of list.data) counts[m.provider] = (counts[m.provider] ?? 0) + 1;
    console.log(`models advertised on /v1/models: ${JSON.stringify(counts)} (sources: ${JSON.stringify(list.sources)})`);

    if (deep) {
        const upd = await checkUpdates({ force: true }).catch(() => null);
        if (upd?.anyUpdateAvailable) {
            console.log('');
            if (upd.claudeSdk?.updateAvailable) console.log(`update available: @anthropic-ai/claude-agent-sdk ${upd.claudeSdk.installed} → ${upd.claudeSdk.latest}`);
            if (upd.codexCli?.updateAvailable) console.log(`update available: @openai/codex ${upd.codexCli.installed} → ${upd.codexCli.latest}`);
        }
    }

    console.log('');
    console.log(anyReady
        ? 'Next: start SillyTavern, open Extensions → Subscriptions → Connect.'
        : 'No subscription is ready yet — log in (claude auth login / codex login / agy) as the user that runs SillyTavern.');
} finally {
    stopAppServer();
    stopAcpServer();
}
process.exitCode = anyReady ? 0 : 1;
