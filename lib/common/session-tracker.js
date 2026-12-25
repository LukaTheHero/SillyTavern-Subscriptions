// ──────────────────────────────────────────────
// Multi-turn Session Continuity Tracker
// ──────────────────────────────────────────────
//
// SillyTavern is stateless on the wire: every OpenAI chat-completions request
// sends the entire `messages[]` array from Turn 1 to Turn N. Naive subscription
// proxies spawn a brand-new CLI session and re-dump 100% of history on every
// single message — multiplying token usage by 10–50×, destroying prompt cache
// hits, and creating dozens of throwaway 1-turn conversations per hour.
//
// SessionTracker fingerprints the conversation prefix (`history[]`) and system
// prompt so persistent backends (Antigravity ACP, Codex app-server, Claude
// coherent session IDs) can:
//   • CONTINUE the exact same live session with ONLY the new user message
//     whenever Turn N extends Turn N-1 cleanly;
//   • DIFF dynamic system-prompt additions (SillyTavern World Info / Lorebook
//     entries activating mid-chat) and deliver only the newly activated
//     paragraphs without tearing down the session;
//   • DETECT rewinds/swipes/edits cleanly and evict/close stale sessions.

import { createHash } from 'node:crypto';
import { contentToText } from './messages.js';

const DEFAULT_MAX_SESSIONS = 8;
const DEFAULT_IDLE_TTL_MS = 30 * 60 * 1000;

function sha(text) {
    return createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 24);
}

/** Stable, whitespace-normalised fingerprint of one conversation turn. */
export function hashTurn(turn) {
    const role = String(turn?.role ?? '');
    const text = contentToText(turn?.content).trim().replace(/\r\n/g, '\n');
    const images = Array.isArray(turn?.content)
        ? turn.content.filter((p) => p?.type === 'image_url').map((p) => sha(p.image_url?.url ?? '')).join(',')
        : '';
    return sha(`${role}\x1f${text}\x1f${images}`);
}

/** Rolling hash sequence for `turns`: hashes[i] = fingerprint of turns[0..i]. */
export function prefixHashes(turns) {
    const out = [];
    let acc = 'root';
    for (const t of turns ?? []) {
        acc = sha(`${acc}\x1e${hashTurn(t)}`);
        out.push(acc);
    }
    return out;
}

/** Split system text into trimmed non-empty blocks for World Info diffing. */
function systemBlocks(text) {
    return String(text ?? '')
        .replace(/\r\n/g, '\n')
        .split(/\n{2,}/)
        .map((b) => b.trim())
        .filter(Boolean);
}

/**
 * Compare a previous system prompt against the current one.
 *  - 'same'      → identical (after trimming / CRLF normalisation)
 *  - 'delta'     → >= 65% of prior blocks remain; returns newly added blocks
 *                  (typical when a SillyTavern Lorebook / World Info entry
 *                  activates or Author's Note updates)
 *  - 'replaced'  → major rewrite / new character card; caller should open a
 *                  fresh session
 */
export function diffSystemPrompt(prevText, nextText) {
    const a = String(prevText ?? '').trim().replace(/\r\n/g, '\n');
    const b = String(nextText ?? '').trim().replace(/\r\n/g, '\n');
    if (a === b) return { kind: 'same', added: '' };
    if (!a || !b) return { kind: 'replaced', added: '' };

    const prevBlocks = systemBlocks(a);
    const nextBlocks = systemBlocks(b);
    const prevSet = new Set(prevBlocks);
    const nextSet = new Set(nextBlocks);

    let retained = 0;
    for (const blk of prevBlocks) if (nextSet.has(blk)) retained++;
    const retentionRatio = prevBlocks.length ? retained / prevBlocks.length : 0;
    if (retentionRatio < 0.65) return { kind: 'replaced', added: '' };

    const addedBlocks = nextBlocks.filter((blk) => !prevSet.has(blk));
    return { kind: 'delta', added: addedBlocks.join('\n\n') };
}

export class SessionTracker {
    #sessions = new Map(); // id → session record
    #maxSessions;
    #idleTtlMs;
    #onEvict;

    /**
     * @param {object} [opts]
     * @param {number} [opts.maxSessions=8]
     * @param {number} [opts.idleTtlMs=1800000]
     * @param {(session: object) => void} [opts.onEvict]
     */
    constructor({ maxSessions = DEFAULT_MAX_SESSIONS, idleTtlMs = DEFAULT_IDLE_TTL_MS, onEvict = null } = {}) {
        this.#maxSessions = maxSessions;
        this.#idleTtlMs = idleTtlMs;
        this.#onEvict = onEvict;
    }

    get size() {
        this.prune();
        return this.#sessions.size;
    }

    /** Remove idle sessions past TTL. */
    prune(now = Date.now()) {
        for (const [id, s] of this.#sessions) {
            if (now - s.lastUsedAt > this.#idleTtlMs) {
                this.#sessions.delete(id);
                try { this.#onEvict?.(s); } catch { /* best effort */ }
            }
        }
    }

    /**
     * Look up a live session that matches the incoming conversation history.
     *
     * @param {object} args
     * @param {string} args.scope key grouping compatible sessions (e.g. model + provider/backend)
     * @param {string|undefined} args.systemText current leading system prompt
     * @param {object[]} args.history prior turns (everything before the current turn)
     * @returns {{ kind: 'continue', session: object, systemDelta: string }
     *         | { kind: 'miss' }}
     */
    match({ scope, systemText, history }) {
        this.prune();
        const hist = Array.isArray(history) ? history : [];
        if (hist.length === 0) return { kind: 'miss' };
        const hashes = prefixHashes(hist);
        const targetHash = hashes[hashes.length - 1];

        let best = null;
        for (const s of this.#sessions.values()) {
            if (s.scope !== scope) continue;
            if (s.busy) continue;
            if (s.committedCount !== hist.length || s.committedHash !== targetHash) continue;
            const sysDiff = diffSystemPrompt(s.systemText, systemText);
            if (sysDiff.kind === 'replaced') continue;
            if (!best || s.lastUsedAt > best.session.lastUsedAt) {
                best = { kind: 'continue', session: s, systemDelta: sysDiff.added };
            }
        }
        return best ?? { kind: 'miss' };
    }

    /**
     * Register or update a session after a turn completes successfully.
     * `committedTurns` = [...history, currentUserTurn, { role: 'assistant', content: replyText }].
     */
    commit({ id, scope, systemText, committedTurns, meta = {} }) {
        this.prune();
        const hashes = prefixHashes(committedTurns);
        const existing = this.#sessions.get(id);
        const record = {
            id,
            scope,
            systemText: String(systemText ?? ''),
            committedCount: committedTurns.length,
            committedHash: hashes[hashes.length - 1] ?? null,
            turns: (existing?.turns ?? 0) + 1,
            createdAt: existing?.createdAt ?? Date.now(),
            lastUsedAt: Date.now(),
            busy: false,
            meta: { ...(existing?.meta ?? {}), ...meta },
        };
        // Move to newest position (Map iterates in insertion order).
        this.#sessions.delete(id);
        this.#sessions.set(id, record);

        while (this.#sessions.size > this.#maxSessions) {
            const oldestKey = this.#sessions.keys().next().value;
            const oldest = this.#sessions.get(oldestKey);
            this.#sessions.delete(oldestKey);
            try { this.#onEvict?.(oldest); } catch { /* best effort */ }
        }
        return record;
    }

    markBusy(id, busy) {
        const s = this.#sessions.get(id);
        if (s) s.busy = !!busy;
    }

    remove(id) {
        const s = this.#sessions.get(id);
        if (!s) return null;
        this.#sessions.delete(id);
        try { this.#onEvict?.(s); } catch { /* best effort */ }
        return s;
    }

    clear() {
        const all = [...this.#sessions.values()];
        this.#sessions.clear();
        for (const s of all) {
            try { this.#onEvict?.(s); } catch { /* best effort */ }
        }
        return all.length;
    }

    summary() {
        this.prune();
        return [...this.#sessions.values()].map((s) => ({
            id: s.id,
            scope: s.scope,
            turns: s.turns,
            committedMessages: s.committedCount,
            idleSeconds: Math.round((Date.now() - s.lastUsedAt) / 1000),
            busy: s.busy,
        }));
    }
}
