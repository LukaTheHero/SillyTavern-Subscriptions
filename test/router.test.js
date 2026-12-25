import test from 'node:test';
import assert from 'node:assert/strict';

import { providerForModel, resolveProvider } from '../lib/router.js';

test('providerForModel recognises each family including v4 Antigravity-hosted models', () => {
    assert.equal(providerForModel('claude-opus-5-6'), 'claude');
    assert.equal(providerForModel('claude-fable-5-2'), 'claude');
    assert.equal(providerForModel('claude-opus-5[1m]'), 'claude');
    assert.equal(providerForModel('fable[1m]'), 'claude');
    assert.equal(providerForModel('gpt-6.3-astra'), 'codex');
    assert.equal(providerForModel('gpt-6-astra'), 'codex');
    assert.equal(providerForModel('gpt-5.5'), 'codex');
    assert.equal(providerForModel('o3'), 'codex');
    assert.equal(providerForModel('codex-auto-review'), 'codex');
    assert.equal(providerForModel('gemini-4-neon-xhigh'), 'gemini');
    assert.equal(providerForModel('gemini-3.8-flash-high'), 'gemini');
    assert.equal(providerForModel('models/gemini-3.1-pro'), 'gemini');
    assert.equal(providerForModel('agy/claude-opus-5-5-high'), 'gemini');
    assert.equal(providerForModel('antigravity/claude-sonnet-5-5-low'), 'gemini');
    assert.equal(providerForModel('llama-3'), null);
    assert.equal(providerForModel(''), null);
});

test('resolveProvider precedence: model > settings > path (with /gemini/v1 override for hosted models)', () => {
    assert.deepEqual(resolveProvider({ model: 'gpt-6.3-astra', pathProvider: 'claude', settingsProvider: 'gemini' }), { provider: 'codex', reason: 'model' });
    assert.deepEqual(resolveProvider({ model: 'agy/claude-opus-5-5-high', pathProvider: 'claude' }), { provider: 'gemini', reason: 'model' });
    assert.deepEqual(resolveProvider({ model: 'claude-opus-5-5-high', pathProvider: 'gemini' }), { provider: 'gemini', reason: 'path' });
    assert.deepEqual(resolveProvider({ model: 'mystery', pathProvider: 'claude', settingsProvider: 'gemini' }), { provider: 'gemini', reason: 'settings' });
    assert.deepEqual(resolveProvider({ model: 'mystery', pathProvider: 'claude' }), { provider: 'claude', reason: 'path' });
    assert.deepEqual(resolveProvider({ model: 'mystery' }), { provider: null, reason: 'unknown' });
});

test('router re-exports PROVIDERS and drops the unused isProvider helper', async () => {
    const mod = await import('../lib/router.js');
    assert.deepEqual(mod.PROVIDERS, ['claude', 'codex', 'gemini']);
    assert.equal('isProvider' in mod, false);
});
