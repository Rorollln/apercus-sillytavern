'use strict';

// 启动归属核对/清理/轮换（设计稿 §4.2/§4.3）。插件 init(router) 在 ST
// 开始监听前调用；逐用户按精确归属处理，不使用 req.user，也不自行猜路径。
// 所有异常在内部吞掉并 fail-closed（撤销映射、可读且匹配时清 URL、清理插件
// 条目），绝不抛出到 init 影响 chat 直连与插件路由挂载。

const crypto = require('node:crypto');
const {
    relayTargetUrls,
    settingsPreconditionsOk,
    GATEWAY_CUSTOM_BASE_URL,
} = require('./relay-config');
const { urlClearUnresolved } = require('./settings-store');

function validDirs(directories) {
    return directories && typeof directories === 'object'
        && typeof directories.root === 'string' && directories.root.length > 0;
}

function currentAttemptReleased(record) {
    if (!record || typeof record.attemptId !== 'string' || record.attemptId === '') return false;
    return Array.isArray(record.releasedAttempts) && record.releasedAttempts.includes(record.attemptId);
}

async function runStartupRelayReconcile(options) {
    const opts = options || {};
    const adapter = opts.adapter;
    const runtime = opts.runtime;
    const gatewayClient = opts.gatewayClient;
    const listUserDirectories = opts.listUserDirectories;
    const summary = { users: 0, rotated: 0, cleaned: 0, skipped: 0, failed: 0 };
    if (!adapter || !runtime || typeof listUserDirectories !== 'function') {
        return { ...summary, skipped: true };
    }
    let directoriesList;
    try {
        directoriesList = await listUserDirectories();
    } catch {
        return { ...summary, skipped: true };
    }
    if (!Array.isArray(directoriesList)) return { ...summary, skipped: true };
    const perRootReady = opts.perRootReady instanceof Map ? opts.perRootReady : null;
    const isStopped = typeof opts.isStopped === 'function' ? opts.isStopped : null;
    const externalSignal = opts.signal && typeof opts.signal.aborted === 'boolean'
        ? opts.signal
        : null;
    const stopped = () => {
        if (externalSignal && externalSignal.aborted) return true;
        if (!isStopped) return false;
        try { return isStopped() === true; } catch { return false; }
    };
    if (stopped()) return { ...summary, skipped: true };
    const rootResolvers = new Map();
    if (perRootReady) {
        for (const directories of directoriesList) {
            if (!validDirs(directories)) continue;
            const root = directories.root;
            if (perRootReady.has(root) || rootResolvers.has(root)) continue;
            let resolveReady;
            const promise = new Promise((resolve) => { resolveReady = resolve; });
            perRootReady.set(root, { promise });
            rootResolvers.set(root, resolveReady);
        }
    }

    async function latestRecord(directories, fallback) {
        try {
            const state = await adapter.readBindingState(directories);
            if (state && state.status === 'ok' && state.record) {
                return { record: state.record, fresh: true };
            }
        } catch { /* ignore */ }
        return { record: fallback, fresh: false };
    }

    async function failClosed(directories, record, settingsReadable) {
        if (stopped()) return;
        summary.failed += 1;
        try { runtime.revokeRoot(directories.root); } catch { /* ignore */ }
        const lookup = await latestRecord(directories, record);
        if (stopped()) return;
        const latest = lookup.record;
        // 重读失败时不能拿旧记录当最新归属：部分写入可能已把新指纹写进信封/
        // Custom，按旧记录清掉 relay_ownership 会让新凭据失去归属。保留归属
        // 供下次启动按持久化信封清理，本轮只清已知插件条目且不宣称已清理。
        const recordUnresolved = lookup.fresh !== true;
        const targets = relayTargetUrls(latest && latest.relayOwnership);
        let urlUnresolved = recordUnresolved;
        if (targets.length > 0) {
            if (settingsReadable !== true) {
                // settings 不可读时无法确认 URL 是否仍指向插件 relay：按未清处理，
                // 保留归属供下次启动/重试。
                urlUnresolved = true;
            } else {
                if (stopped()) return;
                try {
                    const urlResult = await adapter.clearRelayCustomUrl(directories, targets);
                    if (stopped()) return;
                    if (urlClearUnresolved(urlResult)) urlUnresolved = true;
                } catch { /* settings write failure must not skip secret cleanup */ urlUnresolved = true; }
                if (stopped()) return;
            }
        }
        if (latest && (latest.relayOwnership || currentAttemptReleased(latest))) {
            if (stopped()) return;
            try {
                // URL 仍精确指向插件 relay、清理失败或 settings 不可读时保留归属
                // 供下次重试；否则清掉 relay_ownership 后启动流程将失去重试依据。
                // 已释放 attempt 即使没有 relay_ownership（chat 接入）也要重试清理
                // 残留的插件网关 key，避免它被 ST 发往之后配置的第三方 URL。
                const cleaned = await adapter.cleanupPluginArtifacts(directories, latest, {
                    clearUrl: false,
                    clearOwnership: !urlUnresolved,
                    shouldStop: stopped,
                });
                if (stopped()) return;
                if (!urlUnresolved && cleaned && cleaned.ok === true) summary.cleaned += 1;
            } catch { /* leave ownership for retry */ }
        }
    }

    async function modelFaceVisible(record, settings, face) {
        if (!gatewayClient || typeof gatewayClient.fetchModels !== 'function') return false;
        if (!settings || typeof settings.customModel !== 'string'
            || settings.customModel.length === 0) return false;
        try {
            const payload = await gatewayClient.fetchModels(
                record.loginCredential,
                externalSignal ? { signal: externalSignal } : undefined,
            );
            if (!payload || !Array.isArray(payload.items)) return false;
            const item = payload.items.find((entry) => entry && entry.name === settings.customModel);
            return !!(item && Array.isArray(item.protocol_faces)
                && item.protocol_faces.includes(face));
        } catch {
            return false;
        }
    }

    async function rotate(directories, record, face, baseUrl, requirePending, expectedModel) {
        // exit()/stop() 期间不能继续写凭据或 fail-closed 清配置：保留持久化
        // 归属供下次启动重新轮换。
        const cancelled = () => stopped() || runtime.isListening() !== true;
        if (cancelled()) return false;
        async function settingsStillMatch() {
            let current;
            try {
                current = await adapter.readSettingsState(directories);
            } catch {
                current = null;
            }
            const readable = !!(current && current.readable === true);
            const ok = readable
                && settingsPreconditionsOk(current)
                && current.customUrl === baseUrl
                && current.customModel === expectedModel;
            return { ok, readable };
        }
        // 模型目录查询是异步的：期间另一标签页可能已把 URL/model/注入设置改走。
        // 写凭据前必须重新核对，不能把新凭据写到第三方或已失效配置下。
        const before = await settingsStillMatch();
        if (cancelled()) return false;
        if (!before.ok) {
            await failClosed(directories, record, before.readable);
            return false;
        }
        const rawCredential = crypto.randomBytes(32).toString('base64url');
        let written;
        try {
            written = await adapter.writeRelayCredential(directories, {
                rawCredential,
                face,
                targetBaseUrl: baseUrl,
                expectedLoginCredential: record.loginCredential,
                requirePending,
                // 启动轮换是新进程签发的新凭据：换成新的服务端接入令牌，避免
                // 重启前的迟到清理误删刚轮换出的凭据。
                attemptId: crypto.randomBytes(16).toString('base64url'),
                shouldStop: cancelled,
            });
        } catch {
            written = { ok: false };
        }
        if (cancelled()) return false;
        if (!written || written.ok !== true || !written.record) {
            await failClosed(directories, record, before.readable);
            return false;
        }
        const after = written.record;
        // 写入是异步的：写后再核对一次；漂移时按归属删除刚提交的插件凭据，
        // failClosed 只清精确匹配的 relay URL，不会碰第三方 URL。
        const post = await settingsStillMatch();
        if (cancelled()) return false;
        if (!post.ok) {
            await failClosed(directories, after, post.readable);
            return false;
        }
        const activated = runtime.activate({
            directories,
            rawCredential,
            face,
            baseUrl,
            loginCredential: after.loginCredential,
            authGeneration: after.authGeneration || '',
        });
        if (!activated) {
            if (cancelled()) return false;
            await failClosed(directories, after, post.readable);
            return false;
        }
        summary.rotated += 1;
        return true;
    }

    async function reconcileOne(directories) {
        if (!validDirs(directories)) return;
        summary.users += 1;
        try {
            if (stopped()) return;
            const state = await adapter.readBindingState(directories);
            if (stopped()) return;
            if (!state || state.status !== 'ok' || !state.record) return;
            let record = state.record;
            const released = currentAttemptReleased(record);
            if (!record.relayOwnership && !released) return;
            const settings = await adapter.readSettingsState(directories);
            if (stopped()) return;
            const settingsReadable = settings && settings.readable === true;
            const customUrl = settingsReadable ? settings.customUrl : null;
            if (released) {
                if (stopped()) return;
                await failClosed(directories, record, settingsReadable);
                return;
            }
            const listing = runtime.isListening() === true;
            const usable = listing && typeof runtime.getUsableFaces === 'function'
                ? runtime.getUsableFaces()
                : [];

            if (!listing) {
                if (stopped()) return;
                await failClosed(directories, record, settingsReadable);
                return;
            }
            const cancelled = () => stopped() || runtime.isListening() !== true;

            let ownership = record.relayOwnership;
            const matchesActive = !!(ownership.active && ownership.baseUrl
                && customUrl === ownership.baseUrl);
            const matchesPending = !!(ownership.pending
                && customUrl === ownership.pending.targetBaseUrl);

            // pending 且 URL 精确匹配 pending target：先清插件条目再新铸凭据。
            if (ownership.pending && matchesPending) {
                if (usable.includes(ownership.pending.face)
                    && settingsPreconditionsOk(settings)
                    && await modelFaceVisible(record, settings, ownership.pending.face)) {
                    if (cancelled()) return;
                    await rotate(
                        directories, record, ownership.pending.face,
                        ownership.pending.targetBaseUrl, true, settings.customModel,
                    );
                    return;
                }
                if (cancelled()) return;
                await failClosed(directories, record, settingsReadable);
                return;
            }

            // 仅 prepare 未持久化（pending 无 new_fingerprint 且 URL 不匹配）：
            // 清除 stale pending，不动设置/secret；若还保留 active 归属继续处理。
            // 仅当 settings 仍精确处于 chat 网关模式时才可安全保留 Custom 里的
            // 插件网关 key；URL 已指向第三方/空/其他值时必须落到后面的归属清理，
            // 否则 prepare 前留下的网关 key 会继续留在不安全 URL 下被 ST 外送。
            const chatGatewaySafe = settingsReadable && customUrl === GATEWAY_CUSTOM_BASE_URL;
            if (chatGatewaySafe && ownership.pending && !ownership.pending.newFingerprint
                && !matchesPending && !matchesActive) {
                let cleared;
                try {
                    cleared = await adapter.clearRelayPendingOwnership(
                        directories, record.loginCredential, undefined, { shouldStop: cancelled },
                    );
                } catch {
                    cleared = { ok: false };
                }
                if (cancelled()) return;
                if (!cleared || cleared.ok !== true) {
                    await failClosed(directories, record, settingsReadable);
                    return;
                }
                const lookup = await latestRecord(directories, record);
                if (cancelled()) return;
                if (lookup.fresh !== true) {
                    await failClosed(directories, record, settingsReadable);
                    return;
                }
                record = lookup.record;
                if (!record.relayOwnership) {
                    summary.skipped += 1;
                    return;
                }
                ownership = record.relayOwnership;
            }

            // active URL 匹配（含 active+pending 并存但 URL 指向 active）：仅无
            // new_fingerprint 的 prepare-only pending 可先清；已有 new_fingerprint
            // 时必须保留到轮换统一清理，否则残留 secret 会失去归属。
            if (ownership.pending && ownership.active && matchesActive
                && !ownership.pending.newFingerprint) {
                let cleared;
                try {
                    cleared = await adapter.clearRelayPendingOwnership(
                        directories, record.loginCredential, undefined, { shouldStop: cancelled },
                    );
                } catch {
                    cleared = { ok: false };
                }
                if (cancelled()) return;
                if (!cleared || cleared.ok !== true) {
                    await failClosed(directories, record, settingsReadable);
                    return;
                }
                const lookup = await latestRecord(directories, record);
                if (cancelled()) return;
                if (lookup.fresh !== true) {
                    await failClosed(directories, record, settingsReadable);
                    return;
                }
                record = lookup.record;
                if (!record.relayOwnership || !record.relayOwnership.active) {
                    await failClosed(directories, record, settingsReadable);
                    return;
                }
                ownership = record.relayOwnership;
            }

            if (ownership.active && ownership.baseUrl && customUrl === ownership.baseUrl) {
                if (usable.includes(ownership.face)
                    && settingsPreconditionsOk(settings)
                    && await modelFaceVisible(record, settings, ownership.face)) {
                    if (cancelled()) return;
                    await rotate(directories, record, ownership.face, ownership.baseUrl, false, settings.customModel);
                    return;
                }
                if (cancelled()) return;
                await failClosed(directories, record, settingsReadable);
                return;
            }

            // settings 不可读或 URL 不等于任何记录目标：不写/不碰 URL，按归属清理。
            if (ownership) {
                if (cancelled()) return;
                if (settingsReadable !== true) {
                    // settings 不可读时无法确认 URL 不指向插件 relay：交给 failClosed
                    // 保留归属并清理插件 secret。
                    await failClosed(directories, record, settingsReadable);
                    return;
                }
                let cleaned;
                try {
                    // URL 已不等于记录里的 active/pending 目标：可能是另一标签页
                    // 切到了另一个编译期 relay 面或第三方地址，stale 归属只能清
                    // 插件自有凭据与归属，不得按固定目标列表误清当前 URL。
                    cleaned = await adapter.cleanupPluginArtifacts(directories, record, {
                        clearUrl: false,
                        clearOwnership: true,
                        shouldStop: cancelled,
                    });
                } catch {
                    cleaned = null;
                }
                if (cancelled()) return;
                if (cleaned && cleaned.ok === true) summary.cleaned += 1;
                else await failClosed(directories, record, settingsReadable);
            }
        } catch {
            summary.failed += 1;
            try { runtime.revokeRoot(directories.root); } catch { /* ignore */ }
        }
    }

    // 启动轮换里的模型目录查询是唯一慢网络步骤：多用户并发有界执行，避免
    // 串行等待把 init 延迟放大为超时×用户数；每个用户目录/绑定独立。
    const STARTUP_CONCURRENCY = 4;
    let next = 0;
    async function worker() {
        while (next < directoriesList.length) {
            const directories = directoriesList[next];
            next += 1;
            try {
                await reconcileOne(directories);
            } finally {
                if (validDirs(directories)) {
                    const resolveReady = rootResolvers.get(directories.root);
                    if (typeof resolveReady === 'function') resolveReady();
                }
            }
        }
    }
    const workerCount = Math.min(STARTUP_CONCURRENCY, directoriesList.length);
    const workers = [];
    for (let i = 0; i < workerCount; i += 1) workers.push(worker());
    await Promise.all(workers);
    return summary;
}

module.exports = { runStartupRelayReconcile };
