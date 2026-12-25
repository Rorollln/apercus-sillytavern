'use strict';

// 启动归属核对/清理/轮换：分支矩阵与真实 secrets-binding 适配器集成。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { runStartupRelayReconcile } = require('../server/relay-startup.js');
const { createSecretBindingAdapter } = require('../server/secrets-binding.js');
const { parseBindingRecord, serializeBindingRecord } = require('../server/binding-store.js');
const { RELAY_BASE_BY_FACE, GATEWAY_CUSTOM_BASE_URL } = require('../server/relay-config.js');

const ANTHROPIC_BASE = RELAY_BASE_BY_FACE.anthropic;
const RESPONSES_BASE = RELAY_BASE_BY_FACE.responses;

function sha256(value) {
    return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function ownership(overrides = {}) {
    return {
        baseUrl: ANTHROPIC_BASE,
        face: 'anthropic',
        active: sha256('A'.repeat(43)),
        pending: null,
        history: [],
        ...overrides,
    };
}

function makeFake(options) {
    const defaultSettings = {
        readable: true,
        customUrl: ANTHROPIC_BASE,
        customModel: 'claude-x',
        postProcessingNone: true,
        customInjectionEmpty: true,
    };
    const state = {
        record: {
            loginCredential: 'cred_login_1',
            key: 'agw_gateway_key_1',
            username: 'alice',
            customKeys: [],
            authGeneration: 'gen-1',
            relayOwnership: ownership(),
        },
        ...options,
        settings: options && options.settings
            ? { ...defaultSettings, ...options.settings }
            : defaultSettings,
    };
    const events = {
        revokes: [],
        activations: [],
        writes: [],
        clearUrls: [],
        cleanups: [],
        pendingCleared: [],
        clearUrlError: false,
        writeFail: false,
        cleanupFail: false,
    };
    const adapter = {
        async readBindingState() {
            if (state.record === null) return { status: 'empty' };
            return { status: 'ok', record: state.record };
        },
        async readSettingsState() {
            return state.settings;
        },
        async clearRelayCustomUrl(directories, targets) {
            events.clearUrls.push(targets.slice());
            if (events.clearUrlError) throw new Error('settings write failed');
            if (state.settings.readable === true && targets.includes(state.settings.customUrl)) {
                state.settings = { ...state.settings, customUrl: '' };
            }
            return { ok: !events.clearUrlError, changed: true, matched: true, readable: true };
        },
        async cleanupPluginArtifacts(directories, record, opts) {
            events.cleanups.push({ record, opts });
            if (events.cleanupFail) return { ok: false, reason: 'cleanup_failed' };
            if (state.record && state.record.relayOwnership) {
                state.record = {
                    ...state.record,
                    relayOwnership: opts && opts.clearOwnership === false
                        ? state.record.relayOwnership
                        : null,
                };
            }
            return { ok: true, ownershipCleared: true };
        },
        async writeRelayCredential(directories, opts) {
            events.writes.push(opts);
            if (events.writeFail) return { ok: false, reason: 'store_failed', partial: true };
            const record = {
                ...state.record,
                relayOwnership: {
                    baseUrl: opts.targetBaseUrl,
                    face: opts.face,
                    active: sha256(opts.rawCredential),
                    pending: null,
                    history: [],
                },
            };
            state.record = record;
            return { ok: true, record, ownership: record.relayOwnership };
        },
        async clearRelayPendingOwnership() {
            events.pendingCleared.push(true);
            if (events.cleanupFail) return { ok: false, reason: 'store_failed' };
            if (state.record && state.record.relayOwnership) {
                const existing = state.record.relayOwnership;
                state.record = {
                    ...state.record,
                    relayOwnership: existing.active ? { ...existing, pending: null } : null,
                };
            }
            return { ok: true, cleared: true };
        },
    };
    const runtime = {
        isListening: () => state.listening !== false,
        getUsableFaces: () => (state.faces ? state.faces.slice() : ['anthropic', 'responses']),
        activate(params) {
            events.activations.push(params);
            return state.activateOk !== false;
        },
        revokeRoot(root) {
            events.revokes.push(root);
        },
    };
    return { state, events, adapter, runtime };
}

const DIRS = { root: '/u/alice' };

function fakeGatewayClient() {
    return {
        async fetchModels() {
            return {
                items: [{ name: 'claude-x', protocol_faces: ['anthropic', 'responses'] }],
            };
        },
    };
}

function runReconcile(options) {
    return runStartupRelayReconcile({
        gatewayClient: fakeGatewayClient(),
        ...options,
    });
}

test('startup skips cleanly on missing/listing failures and users without relay ownership', async () => {
    const { adapter, runtime, events } = makeFake({});
    assert.deepEqual(await runReconcile({
        adapter,
        runtime,
        listUserDirectories: async () => { throw new Error('users unavailable'); },
    }), { users: 0, rotated: 0, cleaned: 0, skipped: true, failed: 0 });
    assert.deepEqual(await runReconcile({
        adapter,
        runtime,
        listUserDirectories: async () => 'nope',
    }), { users: 0, rotated: 0, cleaned: 0, skipped: true, failed: 0 });

    const noRelay = makeFake({});
    noRelay.state.record = { ...noRelay.state.record, relayOwnership: null };
    const result = await runReconcile({
        adapter: noRelay.adapter,
        runtime: noRelay.runtime,
        listUserDirectories: async () => [DIRS, { root: '' }, null],
    });
    assert.equal(result.users, 1);
    assert.equal(result.rotated, 0);
    assert.equal(result.cleaned, 0);
    assert.equal(result.failed, 0);
    assert.equal(noRelay.events.writes.length, 0);
    assert.equal(events.revokes.length, 0);
});

test('startup with relay not listening fails closed: revoke, clear matching URL, clean artifacts', async () => {
    const { state, adapter, runtime, events } = makeFake({ listening: false });
    const result = await runReconcile({
        adapter,
        runtime,
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.failed, 1);
    assert.equal(result.rotated, 0);
    assert.deepEqual(events.revokes, ['/u/alice']);
    assert.deepEqual(events.clearUrls, [[ANTHROPIC_BASE]]);
    assert.equal(events.cleanups.length, 1);
    assert.equal(events.cleanups[0].opts.clearUrl, false);
    assert.equal(events.cleanups[0].opts.clearOwnership, true);
    assert.equal(events.writes.length, 0);
    assert.equal(events.activations.length, 0);
    assert.equal(state.record.relayOwnership, null);
});

test('startup with unreadable settings keeps relay ownership and cleans plugin artifacts without touching URL', async () => {
    for (const listening of [false, true]) {
        const { state, adapter, runtime, events } = makeFake({
            listening,
            settings: { readable: false },
        });
        const result = await runReconcile({
            adapter,
            runtime,
            listUserDirectories: async () => [DIRS],
        });
        assert.equal(result.failed, 1, `listening=${listening}`);
        assert.equal(events.clearUrls.length, 0);
        assert.equal(events.cleanups.length, 1);
        assert.equal(events.cleanups[0].opts.clearUrl, false);
        assert.equal(events.cleanups[0].opts.clearOwnership, false);
        assert.notEqual(state.record.relayOwnership, null,
            'unreadable settings must retain ownership for retry');
    }
});

test('startup unreadable settings retains ownership and cleans up on later retry (restart integration)', async () => {
    const rawOld = 'Q'.repeat(43);
    const store = {
        apercus_gateway: serializeBindingRecord({
            loginCredential: 'cred_login_1',
            key: 'agw_gateway_key_1',
            username: 'alice',
            customKeys: [],
            authGeneration: 'gen-1',
            relayOwnership: {
                baseUrl: ANTHROPIC_BASE,
                face: 'anthropic',
                active: sha256(rawOld),
                pending: null,
                history: [],
            },
        }),
        api_key_custom: [
            { id: 1, value: rawOld, label: 'relay', active: true },
        ],
    };
    class Manager {
        async readSecret(name) {
            const current = store[name];
            if (Array.isArray(current)) {
                const active = current.find((entry) => entry.active);
                return active ? active.value : '';
            }
            return Object.hasOwn(store, name) ? store[name] : null;
        }
        async writeSecret(name, value, label) {
            const id = (store._nextId || 100) + 1;
            store._nextId = id;
            if (Array.isArray(store[name])) {
                for (const entry of store[name]) entry.active = false;
                store[name].push({ id, value, label, active: true });
            } else {
                store[name] = value;
            }
            return id;
        }
        deleteSecret(name, id) {
            if (!Array.isArray(store[name])) return;
            const list = store[name];
            const index = id === undefined
                ? list.findIndex((entry) => entry.active)
                : list.findIndex((entry) => entry.id === id);
            if (index !== -1) list.splice(index, 1);
            if (list.length > 0 && !list.some((entry) => entry.active)) list[0].active = true;
            if (list.length === 0) delete store[name];
        }
        getAllSecrets() {
            const snapshot = {};
            for (const [name, value] of Object.entries(store)) {
                if (name.startsWith('_')) continue;
                snapshot[name] = Array.isArray(value)
                    ? value.map((entry) => ({ ...entry }))
                    : [{ id: 'legacy', value, label: 'legacy', active: true }];
            }
            return snapshot;
        }
    }
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agw-startup-retry-'));
    try {
        const settingsFile = path.join(root, 'settings.json');
        await fs.writeFile(settingsFile, '{bad json', 'utf8');
        const adapter = createSecretBindingAdapter({
            stRoot: 'irrelevant',
            secretManagerLoader: async () => Manager,
        });
        const runtime = {
            isListening: () => true,
            getUsableFaces: () => ['anthropic'],
            activate() { throw new Error('must not activate'); },
            revokeRoot() {},
        };
        let result = await runReconcile({
            adapter,
            runtime,
            listUserDirectories: async () => [{ root }],
        });
        assert.equal(result.failed, 1);
        assert.equal(store.api_key_custom, undefined, 'plugin secret is still cleaned');
        assert.notEqual(parseBindingRecord(store.apercus_gateway).relayOwnership, null,
            'unreadable settings retain relay_ownership');
        assert.equal(await fs.readFile(settingsFile, 'utf8'), '{bad json', 'unreadable settings untouched');

        // 模拟重启后 settings 恢复可读且指向第三方：重试清理归属，不触碰用户 URL。
        await fs.writeFile(settingsFile,
            JSON.stringify({ oai_settings: { custom_url: 'https://third-party.example/v1' } }), 'utf8');
        result = await runReconcile({
            adapter,
            runtime,
            listUserDirectories: async () => [{ root }],
        });
        assert.equal(result.cleaned, 1);
        assert.equal(parseBindingRecord(store.apercus_gateway).relayOwnership, null);
        const settingsAfter = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
        assert.equal(settingsAfter.oai_settings.custom_url, 'https://third-party.example/v1');
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('startup rotates pending target with requirePending and activates the new credential', async () => {
    const { state, adapter, runtime, events } = makeFake({
        record: {
            loginCredential: 'cred_login_1',
            key: 'agw_gateway_key_1',
            username: 'alice',
            customKeys: [],
            authGeneration: 'gen-1',
            relayOwnership: ownership({
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
            }),
        },
        settings: { readable: true, customUrl: RESPONSES_BASE },
    });
    const result = await runReconcile({
        adapter,
        runtime,
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.rotated, 1);
    assert.equal(result.failed, 0);
    assert.equal(events.writes.length, 1);
    const write = events.writes[0];
    assert.equal(write.face, 'responses');
    assert.equal(write.targetBaseUrl, RESPONSES_BASE);
    assert.equal(write.requirePending, true);
    assert.match(write.rawCredential, /^[A-Za-z0-9_-]{43}$/);
    assert.match(write.attemptId, /^[A-Za-z0-9_-]{22}$/,
        '启动轮换必须换新接入令牌以作废重启前的旧 attempt');
    assert.equal(events.activations.length, 1);
    assert.equal(events.activations[0].rawCredential, write.rawCredential);
    assert.equal(events.activations[0].face, 'responses');
    assert.equal(state.record.relayOwnership.active, sha256(write.rawCredential));
    assert.equal(state.record.relayOwnership.pending, null);
});

test('startup pending target for unavailable face fails closed', async () => {
    const { adapter, runtime, events } = makeFake({
        faces: ['anthropic'],
        record: {
            loginCredential: 'cred_login_1',
            key: 'agw_gateway_key_1',
            username: 'alice',
            customKeys: [],
            authGeneration: 'gen-1',
            relayOwnership: ownership({
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
            }),
        },
        settings: { readable: true, customUrl: RESPONSES_BASE },
    });
    const result = await runReconcile({
        adapter,
        runtime,
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.failed, 1);
    assert.equal(events.writes.length, 0);
    assert.equal(events.revokes.length >= 1, true);
    assert.deepEqual(events.clearUrls, [[RESPONSES_BASE]]);
});

test('startup clears stale prepare-only pending without touching settings or secrets', async () => {
    const { state, adapter, runtime, events } = makeFake({
        record: {
            loginCredential: 'cred_login_1',
            key: 'agw_gateway_key_1',
            username: 'alice',
            customKeys: [],
            authGeneration: 'gen-1',
            relayOwnership: ownership({
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
            }),
        },
        settings: { readable: true, customUrl: GATEWAY_CUSTOM_BASE_URL },
    });
    const result = await runReconcile({
        adapter,
        runtime,
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.skipped, 1);
    assert.equal(events.pendingCleared.length, 1);
    assert.equal(events.writes.length, 0);
    assert.equal(events.clearUrls.length, 0);
    assert.equal(events.cleanups.length, 0);
    assert.equal(state.record.relayOwnership, null);
});

test('startup cleans plugin Custom artifacts when stale prepare-only pending sits under an unsafe URL', async () => {
    for (const customUrl of ['https://third-party.example/v1', ANTHROPIC_BASE]) {
        const { state, adapter, runtime, events } = makeFake({
            record: {
                loginCredential: 'cred_login_1',
                key: 'agw_gateway_key_1',
                username: 'alice',
                customKeys: ['agw_gateway_key_1'],
                authGeneration: 'gen-1',
                relayOwnership: ownership({
                    baseUrl: null,
                    face: null,
                    active: null,
                    pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                }),
            },
            settings: { readable: true, customUrl },
        });
        const result = await runReconcile({
            adapter,
            runtime,
            listUserDirectories: async () => [DIRS],
        });
        assert.equal(result.cleaned, 1, customUrl);
        assert.equal(events.pendingCleared.length, 0, customUrl);
        assert.equal(events.cleanups.length, 1, customUrl);
        assert.equal(events.cleanups[0].opts.clearUrl, false, customUrl);
        assert.equal(events.cleanups[0].opts.clearOwnership, true, customUrl);
        assert.equal(state.record.relayOwnership, null, customUrl);
        assert.equal(state.settings.customUrl, customUrl, 'stale ownership cleanup must preserve current URL');
    }
});

test('startup rotates active mapping and clears stale pending when URL matches active', async () => {
    const { state, adapter, runtime, events } = makeFake({
        record: {
            loginCredential: 'cred_login_1',
            key: 'agw_gateway_key_1',
            username: 'alice',
            customKeys: [],
            authGeneration: 'gen-1',
            relayOwnership: ownership({
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
            }),
        },
        settings: { readable: true, customUrl: ANTHROPIC_BASE },
    });
    const result = await runReconcile({
        adapter,
        runtime,
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.rotated, 1);
    assert.equal(events.pendingCleared.length, 1);
    assert.equal(events.writes.length, 1);
    assert.equal(events.writes[0].face, 'anthropic');
    assert.equal(events.writes[0].requirePending, false);
    assert.equal(state.record.relayOwnership.face, 'anthropic');
    assert.equal(state.record.relayOwnership.pending, null);
});

test('startup active URL rotation preserves pending new_fingerprint until rotation cleanup', async () => {
    const pendingRaw = 'P'.repeat(43);
    const { state, adapter, runtime, events } = makeFake({
        record: {
            loginCredential: 'cred_login_1',
            key: 'agw_gateway_key_1',
            username: 'alice',
            customKeys: [],
            authGeneration: 'gen-1',
            relayOwnership: ownership({
                baseUrl: ANTHROPIC_BASE,
                face: 'anthropic',
                active: sha256('A'.repeat(43)),
                pending: {
                    targetBaseUrl: RESPONSES_BASE,
                    face: 'responses',
                    newFingerprint: sha256(pendingRaw),
                },
            }),
        },
        settings: { readable: true, customUrl: ANTHROPIC_BASE },
    });
    const result = await runReconcile({
        adapter,
        runtime,
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.rotated, 1);
    assert.equal(result.failed, 0);
    assert.equal(events.pendingCleared.length, 0, 'pending fingerprint must survive into rotation cleanup');
    assert.equal(events.writes.length, 1);
    assert.equal(events.writes[0].face, 'anthropic');
    assert.equal(events.writes[0].requirePending, false);
    assert.equal(state.record.relayOwnership.pending, null);
});

test('startup rotation fails closed when settings preconditions or model face fail', async () => {
    const badSettings = makeFake({
        settings: { readable: true, customUrl: ANTHROPIC_BASE, customInjectionEmpty: false },
    });
    let result = await runReconcile({
        adapter: badSettings.adapter,
        runtime: badSettings.runtime,
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.rotated, 0);
    assert.equal(result.failed, 1);
    assert.equal(badSettings.events.writes.length, 0);
    assert.equal(badSettings.events.cleanups.length, 1);

    const badModel = makeFake({});
    result = await runReconcile({
        adapter: badModel.adapter,
        runtime: badModel.runtime,
        gatewayClient: {
            async fetchModels() {
                return { items: [{ name: 'claude-x', protocol_faces: ['responses'] }] };
            },
        },
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.rotated, 0);
    assert.equal(result.failed, 1);
    assert.equal(badModel.events.writes.length, 0);
    assert.equal(badModel.events.activations.length, 0);
});

test('startup rotation rechecks settings after catalog lookup before writing', async () => {
    const { state, adapter, runtime, events } = makeFake({});
    const result = await runReconcile({
        adapter,
        runtime,
        gatewayClient: {
            async fetchModels() {
                // 模型目录查询异步期间另一标签页把 URL 改成第三方。
                state.settings = {
                    readable: true,
                    customUrl: 'https://third-party.example/v1',
                    customModel: 'claude-x',
                    postProcessingNone: true,
                    customInjectionEmpty: true,
                };
                return { items: [{ name: 'claude-x', protocol_faces: ['anthropic'] }] };
            },
        },
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.rotated, 0);
    assert.equal(result.failed, 1);
    assert.equal(events.writes.length, 0, 'must not write credential after settings drift');
    assert.equal(events.activations.length, 0);
    assert.equal(state.settings.customUrl, 'https://third-party.example/v1',
        'third-party URL must not be touched');
    assert.deepEqual(events.clearUrls, [[ANTHROPIC_BASE]]);
    assert.equal(events.cleanups.length, 1);
    assert.equal(events.cleanups[0].opts.clearOwnership, true);
    assert.equal(state.record.relayOwnership, null);
});

test('startup rotation rechecks settings after writing and cleans committed credential on drift', async () => {
    const { state, adapter, runtime, events } = makeFake({});
    const originalWrite = adapter.writeRelayCredential;
    adapter.writeRelayCredential = async (directories, opts) => {
        const written = await originalWrite(directories, opts);
        // 写入异步窗口内 settings 被改到第三方 URL。
        state.settings = {
            readable: true,
            customUrl: 'https://third-party.example/v1',
            customModel: 'claude-x',
            postProcessingNone: true,
            customInjectionEmpty: true,
        };
        return written;
    };
    const result = await runReconcile({
        adapter,
        runtime,
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.rotated, 0);
    assert.equal(result.failed, 1);
    assert.equal(events.writes.length, 1);
    assert.equal(events.activations.length, 0, 'must not activate after post-write drift');
    assert.equal(state.settings.customUrl, 'https://third-party.example/v1',
        'third-party URL must not be touched');
    assert.equal(events.cleanups.length, 1);
    assert.equal(events.cleanups[0].opts.clearOwnership, true);
    assert.equal(state.record.relayOwnership, null, 'committed credential ownership must be removed');
});

test('startup fail-closed keeps relay ownership when URL clear fails', async () => {
    const { state, adapter, runtime, events } = makeFake({ listening: false });
    events.clearUrlError = true;
    const result = await runReconcile({
        adapter,
        runtime,
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.failed, 1);
    assert.equal(events.clearUrls.length, 1);
    assert.equal(events.cleanups.length, 1);
    assert.equal(events.cleanups[0].opts.clearOwnership, false);
    assert.notEqual(state.record.relayOwnership, null, 'ownership retained for retry');
});

test('startup cleans stale ownership when URL matches no recorded target', async () => {
    const { state, adapter, runtime, events } = makeFake({
        settings: { readable: true, customUrl: 'https://third-party.example/v1' },
    });
    const result = await runReconcile({
        adapter,
        runtime,
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.cleaned, 1);
    assert.equal(events.cleanups.length, 1);
    assert.equal(events.cleanups[0].opts.clearUrl, false);
    assert.equal(events.cleanups[0].opts.clearOwnership, true);
    assert.equal(events.writes.length, 0);
    assert.equal(state.record.relayOwnership, null);
    assert.equal(state.settings.customUrl, 'https://third-party.example/v1');
});

test('startup stale ownership cleanup preserves another compiled-in relay target URL', async () => {
    const { state, adapter, runtime, events } = makeFake({
        record: {
            loginCredential: 'cred_login_1',
            key: 'agw_gateway_key_1',
            username: 'alice',
            customKeys: [],
            authGeneration: 'gen-1',
            relayOwnership: ownership({
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active: sha256('R'.repeat(43)),
                pending: null,
            }),
        },
        settings: { readable: true, customUrl: ANTHROPIC_BASE, customModel: 'claude-x' },
    });
    const result = await runReconcile({
        adapter,
        runtime,
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.cleaned, 1);
    assert.equal(events.clearUrls.length, 0, 'stale ownership must not clear fixed relay targets');
    assert.equal(events.cleanups.length, 1);
    assert.equal(events.cleanups[0].opts.clearUrl, false);
    assert.equal(events.cleanups[0].opts.clearOwnership, true);
    assert.equal(state.record.relayOwnership, null);
    assert.equal(state.settings.customUrl, ANTHROPIC_BASE);
});

test('startup rotation failure fails closed and keeps latest record for retry when cleanup fails', async () => {
    const { state, adapter, runtime, events } = makeFake({});
    events.writeFail = true;
    events.cleanupFail = true;
    const result = await runReconcile({
        adapter,
        runtime,
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.failed, 1);
    assert.equal(result.rotated, 0);
    assert.equal(events.revokes.length >= 1, true);
    assert.deepEqual(events.clearUrls, [[ANTHROPIC_BASE]]);
    assert.equal(events.cleanups.length, 1);
    assert.notEqual(state.record.relayOwnership, null, 'ownership retained for retry when cleanup fails');
});

test('startup reconcile integrates with the real secrets-binding adapter', async () => {
    const rawOld = 'O'.repeat(43);
    const store = {
        apercus_gateway: serializeBindingRecord({
            loginCredential: 'cred_login_1',
            key: 'agw_gateway_key_1',
            username: 'alice',
            customKeys: [],
            authGeneration: 'gen-1',
            relayOwnership: {
                baseUrl: ANTHROPIC_BASE,
                face: 'anthropic',
                active: sha256(rawOld),
                pending: null,
                history: [],
            },
        }),
        api_key_custom: [
            { id: 1, value: rawOld, label: 'old relay', active: true },
        ],
    };
    class Manager {
        constructor() {}
        async readSecret(name) {
            const current = store[name];
            if (Array.isArray(current)) {
                const active = current.find((entry) => entry.active);
                return active ? active.value : '';
            }
            return Object.hasOwn(store, name) ? store[name] : null;
        }
        async writeSecret(name, value, label) {
            const id = (store._nextId || 100) + 1;
            store._nextId = id;
            if (Array.isArray(store[name])) {
                for (const entry of store[name]) entry.active = false;
                store[name].push({ id, value, label, active: true });
            } else {
                store[name] = value;
            }
            return id;
        }
        deleteSecret(name, id) {
            if (!Array.isArray(store[name])) return;
            const list = store[name];
            const index = id === undefined
                ? list.findIndex((entry) => entry.active)
                : list.findIndex((entry) => entry.id === id);
            if (index !== -1) list.splice(index, 1);
            if (list.length > 0 && !list.some((entry) => entry.active)) list[0].active = true;
            if (list.length === 0) delete store[name];
        }
        getAllSecrets() {
            const snapshot = {};
            for (const [name, value] of Object.entries(store)) {
                if (name.startsWith('_')) continue;
                snapshot[name] = Array.isArray(value)
                    ? value.map((entry) => ({ ...entry }))
                    : [{ id: 'legacy', value, label: 'legacy', active: true }];
            }
            return snapshot;
        }
    }
    const adapter = createSecretBindingAdapter({
        stRoot: 'irrelevant',
        secretManagerLoader: async () => Manager,
        settingsStateReader: async () => ({
            readable: true,
            customUrl: ANTHROPIC_BASE,
            customModel: 'claude-x',
            postProcessingNone: true,
            customInjectionEmpty: true,
        }),
        settingsUrlClearer: async () => ({ ok: true, changed: false, matched: false, readable: true }),
    });
    const activated = [];
    const runtime = {
        isListening: () => true,
        getUsableFaces: () => ['anthropic'],
        activate(params) {
            activated.push(params);
            return true;
        },
        revokeRoot() {},
    };
    const result = await runReconcile({
        adapter,
        runtime,
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.rotated, 1);
    assert.equal(activated.length, 1);
    const rawNew = activated[0].rawCredential;
    assert.notEqual(rawNew, rawOld);
    const envelope = parseBindingRecord(store.apercus_gateway);
    assert.equal(envelope.relayOwnership.active, sha256(rawNew));
    assert.equal(envelope.relayOwnership.pending, null);
    assert.equal(store.api_key_custom.length, 1);
    assert.equal(store.api_key_custom[0].value, rawNew);
    assert.equal(store.api_key_custom[0].active, true);
});

test('startup rotates multiple users with bounded concurrent model catalog fetches', async () => {
    const dirsList = Array.from({ length: 8 }, (_, i) => ({ root: `/u/user${i}` }));
    const records = new Map(dirsList.map((dirs, i) => [dirs.root, {
        loginCredential: `cred_login_${i}`,
        key: `agw_key_${i}`,
        username: `user${i}`,
        customKeys: [],
        authGeneration: 'gen-1',
        relayOwnership: ownership(),
    }]));
    const adapter = {
        async readBindingState(dirs) {
            return { status: 'ok', record: records.get(dirs.root) };
        },
        async readSettingsState() {
            return {
                readable: true,
                customUrl: ANTHROPIC_BASE,
                customModel: 'claude-x',
                postProcessingNone: true,
                customInjectionEmpty: true,
            };
        },
        async writeRelayCredential(dirs, opts) {
            const current = records.get(dirs.root);
            const record = {
                ...current,
                relayOwnership: {
                    baseUrl: opts.targetBaseUrl,
                    face: opts.face,
                    active: sha256(opts.rawCredential),
                    pending: null,
                    history: [],
                },
            };
            records.set(dirs.root, record);
            return { ok: true, record, ownership: record.relayOwnership };
        },
    };
    let active = 0;
    let maxActive = 0;
    const gatewayClient = {
        async fetchModels() {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await new Promise((resolve) => setTimeout(resolve, 30));
            active -= 1;
            return { items: [{ name: 'claude-x', protocol_faces: ['anthropic'] }] };
        },
    };
    const runtime = {
        isListening: () => true,
        getUsableFaces: () => ['anthropic'],
        activate: () => true,
        revokeRoot() {},
    };
    const result = await runStartupRelayReconcile({
        adapter,
        runtime,
        gatewayClient,
        listUserDirectories: async () => dirsList,
    });
    assert.equal(result.rotated, 8);
    assert.ok(maxActive > 1, 'model catalog fetches must overlap across users');
    assert.ok(maxActive <= 4, 'startup catalog concurrency stays bounded');
});

test('startup per-root readiness resolves each root independently after its own reconcile', async () => {
    const dirsList = [{ root: '/u/alice' }, { root: '/u/bob' }];
    let releaseAlice;
    const aliceGate = new Promise((resolve) => { releaseAlice = resolve; });
    let aliceStartedResolve;
    const aliceStarted = new Promise((resolve) => { aliceStartedResolve = resolve; });
    const records = new Map(dirsList.map((dirs) => [dirs.root, {
        loginCredential: `cred_${dirs.root}`,
        key: `agw_${dirs.root}`,
        username: dirs.root,
        customKeys: [],
        authGeneration: 'gen-1',
        relayOwnership: ownership(),
    }]));
    const adapter = {
        async readBindingState(dirs) {
            return { status: 'ok', record: records.get(dirs.root) };
        },
        async readSettingsState() {
            return {
                readable: true,
                customUrl: ANTHROPIC_BASE,
                customModel: 'claude-x',
                postProcessingNone: true,
                customInjectionEmpty: true,
            };
        },
        async writeRelayCredential(dirs, opts) {
            const current = records.get(dirs.root);
            const record = {
                ...current,
                relayOwnership: {
                    baseUrl: opts.targetBaseUrl,
                    face: opts.face,
                    active: sha256(opts.rawCredential),
                    pending: null,
                    history: [],
                },
            };
            records.set(dirs.root, record);
            return { ok: true, record, ownership: record.relayOwnership };
        },
    };
    const gatewayClient = {
        async fetchModels(credential) {
            if (credential === 'cred_/u/alice') {
                aliceStartedResolve();
                await aliceGate;
            }
            return { items: [{ name: 'claude-x', protocol_faces: ['anthropic'] }] };
        },
    };
    const runtime = {
        isListening: () => true,
        getUsableFaces: () => ['anthropic'],
        activate: () => true,
        revokeRoot() {},
    };
    const perRootReady = new Map();
    const running = runStartupRelayReconcile({
        adapter,
        runtime,
        gatewayClient,
        listUserDirectories: async () => dirsList,
        perRootReady,
    });
    await aliceStarted;
    const aliceEntry = perRootReady.get('/u/alice');
    const bobEntry = perRootReady.get('/u/bob');
    assert.ok(aliceEntry && typeof aliceEntry.promise.then === 'function');
    assert.ok(bobEntry && typeof bobEntry.promise.then === 'function');

    let aliceReady = false;
    let bobReady = false;
    void aliceEntry.promise.then(() => { aliceReady = true; });
    void bobEntry.promise.then(() => { bobReady = true; });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(bobReady, true, 'bob resolves without waiting for alice catalog lookup');
    assert.equal(aliceReady, false, 'alice still waits for her own reconcile');
    releaseAlice();
    await running;
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(aliceReady, true);
    assert.equal(perRootReady.size, 2);
});

test('startup retries plugin artifact cleanup for a released chat attempt without relay ownership', async () => {
    const { state, events, adapter, runtime } = makeFake({
        settings: { customUrl: GATEWAY_CUSTOM_BASE_URL, customModel: 'model-a' },
    });
    state.record = {
        ...state.record,
        attemptId: 'attempt_A',
        releasedAttempts: ['attempt_A'],
        relayOwnership: null,
    };
    const result = await runReconcile({
        adapter,
        runtime,
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.rotated, 0);
    assert.equal(events.cleanups.length, 1);
    assert.equal(events.cleanups[0].opts.clearUrl, false);
    assert.equal(events.cleanups[0].opts.clearOwnership, true);
    assert.equal(events.writes.length, 0);
    assert.equal(events.activations.length, 0);
});

test('startup fails closed instead of rotating when current attempt is tombstoned', async () => {
    const { state, events, adapter, runtime } = makeFake({});
    state.record = {
        ...state.record,
        attemptId: 'attempt_A',
        releasedAttempts: ['attempt_A'],
    };
    const result = await runReconcile({
        adapter,
        runtime,
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.rotated, 0);
    assert.equal(result.failed, 1);
    assert.equal(events.writes.length, 0);
    assert.equal(events.activations.length, 0);
    assert.deepEqual(events.revokes, ['/u/alice']);
    assert.equal(state.settings.customUrl, '');
    assert.equal(state.record.relayOwnership, null);
});

test('startup rotation aborts without destructive cleanup when listener stops mid-catalog lookup', async () => {
    const { state, events, adapter, runtime } = makeFake({});
    let releaseModels;
    const gate = new Promise((resolve) => { releaseModels = resolve; });
    let lookupStartedResolve;
    const lookupStarted = new Promise((resolve) => { lookupStartedResolve = resolve; });
    const gatewayClient = {
        async fetchModels() {
            lookupStartedResolve();
            await gate;
            return { items: [{ name: 'claude-x', protocol_faces: ['anthropic'] }] };
        },
    };
    const running = runReconcile({
        adapter,
        runtime,
        gatewayClient,
        listUserDirectories: async () => [DIRS],
    });
    await lookupStarted;
    state.listening = false;
    releaseModels();
    const result = await running;
    assert.equal(result.rotated, 0);
    assert.equal(result.failed, 0);
    assert.equal(events.writes.length, 0);
    assert.equal(events.clearUrls.length, 0);
    assert.equal(events.cleanups.length, 0);
    assert.ok(state.record.relayOwnership, 'relay ownership preserved for next start');
});

test('startup rotation honors isStopped signal during catalog lookup', async () => {
    const { state, events, adapter, runtime } = makeFake({});
    let releaseModels;
    const gate = new Promise((resolve) => { releaseModels = resolve; });
    let lookupStartedResolve;
    const lookupStarted = new Promise((resolve) => { lookupStartedResolve = resolve; });
    let stopped = false;
    const gatewayClient = {
        async fetchModels() {
            lookupStartedResolve();
            await gate;
            return { items: [{ name: 'claude-x', protocol_faces: ['anthropic'] }] };
        },
    };
    const running = runStartupRelayReconcile({
        adapter,
        runtime,
        gatewayClient,
        listUserDirectories: async () => [DIRS],
        isStopped: () => stopped,
    });
    await lookupStarted;
    stopped = true;
    releaseModels();
    const result = await running;
    assert.equal(result.rotated, 0);
    assert.equal(result.failed, 0);
    assert.equal(events.writes.length, 0);
    assert.equal(events.clearUrls.length, 0);
    assert.equal(events.cleanups.length, 0);
    assert.ok(state.record.relayOwnership, 'relay ownership preserved for next start');
});

test('startup failClosed stops without cleanup when stopped during URL clear', async () => {
    const { state, events, adapter, runtime } = makeFake({ listening: false });
    let releaseClear;
    const gate = new Promise((resolve) => { releaseClear = resolve; });
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    adapter.clearRelayCustomUrl = async (directories, targets) => {
        events.clearUrls.push(targets.slice());
        startedResolve();
        await gate;
        state.settings = { ...state.settings, customUrl: '' };
        return { ok: true, changed: true, matched: true, readable: true };
    };
    let stopped = false;
    const running = runStartupRelayReconcile({
        adapter,
        runtime,
        gatewayClient: fakeGatewayClient(),
        listUserDirectories: async () => [DIRS],
        isStopped: () => stopped,
    });
    await started;
    stopped = true;
    releaseClear();
    const result = await running;
    assert.equal(result.failed, 1);
    assert.equal(result.cleaned, 0);
    assert.equal(events.clearUrls.length, 1);
    assert.equal(events.cleanups.length, 0, 'cleanup must not start after shutdown');
    assert.ok(state.record.relayOwnership, 'ownership preserved for next start');
});

test('startup failClosed passes shouldStop and skips cleanup after shutdown during cleanup', async () => {
    const { state, events, adapter, runtime } = makeFake({ listening: false });
    let releaseCleanup;
    const gate = new Promise((resolve) => { releaseCleanup = resolve; });
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    adapter.cleanupPluginArtifacts = async (directories, record, opts) => {
        events.cleanups.push({ record, opts });
        startedResolve();
        await gate;
        if (opts && typeof opts.shouldStop === 'function' && opts.shouldStop() === true) {
            return { ok: false, reason: 'stopped', ownershipCleared: false };
        }
        state.record = { ...state.record, relayOwnership: null };
        return { ok: true, ownershipCleared: true };
    };
    let stopped = false;
    const running = runStartupRelayReconcile({
        adapter,
        runtime,
        gatewayClient: fakeGatewayClient(),
        listUserDirectories: async () => [DIRS],
        isStopped: () => stopped,
    });
    await started;
    stopped = true;
    releaseCleanup();
    const result = await running;
    assert.equal(result.cleaned, 0);
    assert.equal(events.cleanups.length, 1);
    assert.equal(typeof events.cleanups[0].opts.shouldStop, 'function');
    assert.ok(state.record.relayOwnership, 'ownership preserved for next start');
});

test('startup model catalog lookup receives abort signal and cancels on shutdown', async () => {
    const { state, events, adapter, runtime } = makeFake({});
    let receivedOptions = null;
    let lookupStartedResolve;
    const lookupStarted = new Promise((resolve) => { lookupStartedResolve = resolve; });
    const gatewayClient = {
        fetchModels(credential, options) {
            receivedOptions = options;
            lookupStartedResolve();
            return new Promise((resolve, reject) => {
                if (options && options.signal) {
                    options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
                }
            });
        },
    };
    const controller = new AbortController();
    const running = runStartupRelayReconcile({
        adapter,
        runtime,
        gatewayClient,
        listUserDirectories: async () => [DIRS],
        signal: controller.signal,
        isStopped: () => controller.signal.aborted,
    });
    await lookupStarted;
    assert.equal(receivedOptions && receivedOptions.signal, controller.signal);
    controller.abort();
    const result = await running;
    assert.equal(result.rotated, 0);
    assert.equal(result.failed, 0);
    assert.equal(events.writes.length, 0);
    assert.equal(events.clearUrls.length, 0);
    assert.equal(events.cleanups.length, 0);
    assert.ok(state.record.relayOwnership, 'relay ownership preserved for next start');
});

test('startup rotation passes shouldStop to credential write and stops on shutdown', async () => {
    const { state, events, adapter, runtime } = makeFake({});
    const originalWrite = adapter.writeRelayCredential.bind(adapter);
    let releaseWrite;
    const gate = new Promise((resolve) => { releaseWrite = resolve; });
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    adapter.writeRelayCredential = async (directories, opts) => {
        events.writes.push(opts);
        startedResolve();
        await gate;
        if (opts && typeof opts.shouldStop === 'function' && opts.shouldStop() === true) {
            return { ok: false, reason: 'stopped', partial: false };
        }
        return originalWrite(directories, opts);
    };
    let stopped = false;
    const running = runStartupRelayReconcile({
        adapter,
        runtime,
        gatewayClient: fakeGatewayClient(),
        listUserDirectories: async () => [DIRS],
        isStopped: () => stopped,
    });
    await started;
    stopped = true;
    releaseWrite();
    const result = await running;
    assert.equal(result.rotated, 0);
    assert.equal(result.failed, 0);
    assert.equal(events.writes.length, 1);
    assert.equal(typeof events.writes[0].shouldStop, 'function');
    assert.equal(events.activations.length, 0);
    assert.ok(state.record.relayOwnership, 'existing relay ownership preserved for next start');
});

test('startup pending-only cleanup passes shouldStop and preserves pending on shutdown', async () => {
    const { state, events, adapter, runtime } = makeFake({
        settings: { customUrl: GATEWAY_CUSTOM_BASE_URL, customModel: 'model-a' },
    });
    state.record = {
        ...state.record,
        relayOwnership: {
            baseUrl: null,
            face: null,
            active: null,
            pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
            history: [],
        },
    };
    let releaseClear;
    const gate = new Promise((resolve) => { releaseClear = resolve; });
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    adapter.clearRelayPendingOwnership = async (directories, credential, attemptId, opts) => {
        events.pendingCleared.push({ opts });
        startedResolve();
        await gate;
        if (opts && typeof opts.shouldStop === 'function' && opts.shouldStop() === true) {
            return { ok: false, reason: 'stopped' };
        }
        return { ok: true, cleared: true };
    };
    let stopped = false;
    const running = runStartupRelayReconcile({
        adapter,
        runtime,
        gatewayClient: fakeGatewayClient(),
        listUserDirectories: async () => [DIRS],
        isStopped: () => stopped,
    });
    await started;
    stopped = true;
    releaseClear();
    const result = await running;
    assert.equal(result.failed, 0);
    assert.equal(result.cleaned, 0);
    assert.equal(events.pendingCleared.length, 1);
    assert.equal(typeof events.pendingCleared[0].opts.shouldStop, 'function');
    assert.ok(state.record.relayOwnership && state.record.relayOwnership.pending,
        'pending ownership preserved for next start');
});

test('startup failClosed preserves ownership when rereading binding fails after partial write', async () => {
    const { state, adapter, runtime, events } = makeFake({});
    const newFp = sha256('N'.repeat(43));
    const originalRead = adapter.readBindingState.bind(adapter);
    let readCount = 0;
    adapter.readBindingState = async (directories) => {
        readCount += 1;
        if (readCount >= 2) throw new Error('store read failed');
        return originalRead(directories);
    };
    adapter.writeRelayCredential = async (directories, opts) => {
        events.writes.push(opts);
        state.record = {
            ...state.record,
            relayOwnership: {
                ...state.record.relayOwnership,
                pending: {
                    targetBaseUrl: opts.targetBaseUrl,
                    face: opts.face,
                    newFingerprint: newFp,
                },
            },
        };
        return { ok: false, reason: 'readback_failed', partial: true };
    };
    const result = await runReconcile({
        adapter,
        runtime,
        listUserDirectories: async () => [DIRS],
    });
    assert.equal(result.failed, 1);
    assert.equal(result.rotated, 0);
    assert.equal(result.cleaned, 0);
    assert.equal(events.writes.length, 1);
    assert.equal(events.clearUrls.length, 1);
    assert.equal(events.cleanups.length, 1);
    assert.equal(events.cleanups[0].opts.clearOwnership, false);
    assert.ok(state.record.relayOwnership && state.record.relayOwnership.pending,
        'ownership must stay for next-start cleanup of the partially written credential');
    assert.equal(state.record.relayOwnership.pending.newFingerprint, newFp);
    assert.equal(state.settings.customUrl, '');
});
