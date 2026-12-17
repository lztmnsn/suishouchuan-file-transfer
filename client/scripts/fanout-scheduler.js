/*
 * 随手传（Suishouchuan）纯前端受控并发群发调度器（Milestone 9）
 * Modified by 网工2402第五组 on 2026-12-17
 * Based on Snapdrop (commit f88d46e, GPL-3.0 License)
 * 说明：默认最大 3 路并发接力发送，单目标完成/失败/离房/超时自动释放槽位并拉起下一目标，
 *       确保单台故障隔离与上行带宽/中继配额受控；纯逻辑模块可被浏览器与 Node 单测共用。
 */
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = factory();
    } else {
        root.FanoutScheduler = factory();
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const DEFAULT_MAX_CONCURRENT = 3;
    const DEFAULT_MAX_SELECT = 20;
    const DEFAULT_INACTIVITY_TIMEOUT_MS = 60000;

    const STATES = Object.freeze({
        QUEUED: 'queued',
        SENDING: 'sending',
        DONE: 'done',
        ERROR: 'error',
        CANCELLED: 'cancelled',
    });

    class FanoutScheduler {
        constructor(options) {
            const opts = options || {};
            const mc = Number(opts.maxConcurrent);
            this.maxConcurrent = Number.isFinite(mc) && mc >= 1 ? Math.floor(mc) : DEFAULT_MAX_CONCURRENT;
            const ms = Number(opts.maxSelect);
            this.maxSelect = Number.isFinite(ms) && ms >= 1 ? Math.floor(ms) : DEFAULT_MAX_SELECT;
            const to = Number(opts.inactivityTimeoutMs);
            this.inactivityTimeoutMs = Number.isFinite(to) && to >= 0 ? Math.floor(to) : DEFAULT_INACTIVITY_TIMEOUT_MS;
            this._dispatch = typeof opts.dispatch === 'function' ? opts.dispatch : function () {};
            this._onUpdate = typeof opts.onUpdate === 'function' ? opts.onUpdate : function () {};
            this._setTimer = typeof opts.setTimer === 'function' ? opts.setTimer : function (fn, msVal) { return setTimeout(fn, msVal); };
            this._clearTimer = typeof opts.clearTimer === 'function' ? opts.clearTimer : function (id) { clearTimeout(id); };

            this._runSeq = 0;
            this._runId = 0;
            this._items = [];
            this._itemMap = new Map();
            this._timers = new Map();
            this._meta = null;
            this._maxRunningObserved = 0;
        }

        start(peerIds, meta) {
            this.reset({ silent: true });
            const rawList = Array.isArray(peerIds) ? peerIds : [];
            const seen = new Set();
            const normalized = [];
            for (let i = 0; i < rawList.length; i++) {
                const id = String(rawList[i] || '').trim();
                if (!id || seen.has(id)) continue;
                seen.add(id);
                normalized.push(id);
            }
            this._runSeq += 1;
            this._runId = this._runSeq;
            this._meta = meta ? Object.assign({}, meta) : {};
            this._maxRunningObserved = 0;

            for (let i = 0; i < normalized.length; i++) {
                const item = {
                    peerId: normalized[i],
                    state: STATES.QUEUED,
                    reason: '',
                    startedAt: 0,
                    finishedAt: 0,
                };
                this._items.push(item);
                this._itemMap.set(item.peerId, item);
            }

            this._emitUpdate();
            this._pump();
            return this.getSnapshot();
        }

        isRunning() {
            for (let i = 0; i < this._items.length; i++) {
                const st = this._items[i].state;
                if (st === STATES.QUEUED || st === STATES.SENDING) return true;
            }
            return false;
        }

        isTargetSending(peerId) {
            const item = this._itemMap.get(String(peerId || ''));
            return !!(item && item.state === STATES.SENDING);
        }

        hasTarget(peerId) {
            return this._itemMap.has(String(peerId || ''));
        }

        touchTarget(peerId) {
            const id = String(peerId || '');
            const item = this._itemMap.get(id);
            if (!item || item.state !== STATES.SENDING) return false;
            this._armWatchdog(id, this._runId);
            return true;
        }

        markDone(peerId, reason) {
            return this._settleSending(peerId, STATES.DONE, reason || '');
        }

        markError(peerId, reason) {
            return this._settleSending(peerId, STATES.ERROR, reason || '发送失败');
        }

        onTargetLeft(peerId) {
            const id = String(peerId || '');
            const item = this._itemMap.get(id);
            if (!item) return false;
            if (item.state === STATES.SENDING) {
                return this._settleSending(id, STATES.ERROR, '对方已离线');
            }
            if (item.state === STATES.QUEUED) {
                item.state = STATES.CANCELLED;
                item.reason = '对方已离线';
                item.finishedAt = Date.now();
                this._emitUpdate();
                return true;
            }
            return false;
        }

        cancelRemaining() {
            let changed = 0;
            const now = Date.now();
            for (let i = 0; i < this._items.length; i++) {
                const item = this._items[i];
                if (item.state === STATES.QUEUED) {
                    item.state = STATES.CANCELLED;
                    item.reason = '已取消排队';
                    item.finishedAt = now;
                    changed += 1;
                }
            }
            if (changed > 0) {
                this._emitUpdate();
            }
            return changed;
        }

        reset(opts) {
            const silent = !!(opts && opts.silent);
            this._clearAllTimers();
            this._items = [];
            this._itemMap.clear();
            this._meta = null;
            this._maxRunningObserved = 0;
            if (!silent) {
                this._emitUpdate();
            }
        }

        getSnapshot() {
            let queued = 0;
            let sending = 0;
            let done = 0;
            let error = 0;
            let cancelled = 0;
            const items = [];
            for (let i = 0; i < this._items.length; i++) {
                const it = this._items[i];
                if (it.state === STATES.QUEUED) queued += 1;
                else if (it.state === STATES.SENDING) sending += 1;
                else if (it.state === STATES.DONE) done += 1;
                else if (it.state === STATES.ERROR) error += 1;
                else if (it.state === STATES.CANCELLED) cancelled += 1;
                items.push({
                    peerId: it.peerId,
                    state: it.state,
                    reason: it.reason,
                    startedAt: it.startedAt,
                    finishedAt: it.finishedAt,
                });
            }
            const total = items.length;
            const finished = done + error + cancelled;
            return {
                runId: this._runId,
                active: total > 0,
                running: queued > 0 || sending > 0,
                total: total,
                queued: queued,
                sending: sending,
                done: done,
                error: error,
                cancelled: cancelled,
                finished: finished,
                maxConcurrent: this.maxConcurrent,
                maxSelect: this.maxSelect,
                maxRunningObserved: this._maxRunningObserved,
                meta: this._meta ? Object.assign({}, this._meta) : null,
                items: items,
            };
        }

        _countSending() {
            let n = 0;
            for (let i = 0; i < this._items.length; i++) {
                if (this._items[i].state === STATES.SENDING) n += 1;
            }
            return n;
        }

        _settleSending(peerId, targetState, reason) {
            const id = String(peerId || '');
            const item = this._itemMap.get(id);
            if (!item || item.state !== STATES.SENDING) return false;
            this._clearWatchdog(id);
            item.state = targetState;
            item.reason = String(reason || '');
            item.finishedAt = Date.now();
            this._emitUpdate();
            this._pump();
            return true;
        }

        _pump() {
            const runId = this._runId;
            while (this._runId === runId && this._countSending() < this.maxConcurrent) {
                let nextItem = null;
                for (let i = 0; i < this._items.length; i++) {
                    if (this._items[i].state === STATES.QUEUED) {
                        nextItem = this._items[i];
                        break;
                    }
                }
                if (!nextItem) break;

                nextItem.state = STATES.SENDING;
                nextItem.startedAt = Date.now();
                const currentSending = this._countSending();
                if (currentSending > this._maxRunningObserved) {
                    this._maxRunningObserved = currentSending;
                }
                this._armWatchdog(nextItem.peerId, runId);
                this._emitUpdate();

                try {
                    const ret = this._dispatch(nextItem.peerId, {
                        runId: runId,
                        meta: this._meta,
                        scheduler: this,
                    });
                    if (ret === false && this._runId === runId && nextItem.state === STATES.SENDING) {
                        this._clearWatchdog(nextItem.peerId);
                        nextItem.state = STATES.ERROR;
                        nextItem.reason = '目标设备不可用';
                        nextItem.finishedAt = Date.now();
                        this._emitUpdate();
                    }
                } catch (err) {
                    if (this._runId === runId && nextItem.state === STATES.SENDING) {
                        this._clearWatchdog(nextItem.peerId);
                        nextItem.state = STATES.ERROR;
                        nextItem.reason = (err && err.message) ? err.message : '派发异常';
                        nextItem.finishedAt = Date.now();
                        this._emitUpdate();
                    }
                }
            }
        }

        _armWatchdog(peerId, runId) {
            this._clearWatchdog(peerId);
            if (this.inactivityTimeoutMs <= 0) return;
            const self = this;
            const timerId = this._setTimer(function () {
                self._timers.delete(peerId);
                if (self._runId !== runId) return;
                self.markError(peerId, '建连或发送超时，已自动跳过');
            }, this.inactivityTimeoutMs);
            this._timers.set(peerId, timerId);
        }

        _clearWatchdog(peerId) {
            const timerId = this._timers.get(peerId);
            if (timerId !== undefined) {
                this._clearTimer(timerId);
                this._timers.delete(peerId);
            }
        }

        _clearAllTimers() {
            const self = this;
            this._timers.forEach(function (timerId) {
                self._clearTimer(timerId);
            });
            this._timers.clear();
        }

        _emitUpdate() {
            try {
                this._onUpdate(this.getSnapshot());
            } catch (_) { /* 避免 UI 监听异常影响调度泵 */ }
        }
    }

    FanoutScheduler.STATES = STATES;
    FanoutScheduler.DEFAULT_MAX_CONCURRENT = DEFAULT_MAX_CONCURRENT;
    FanoutScheduler.DEFAULT_MAX_SELECT = DEFAULT_MAX_SELECT;
    FanoutScheduler.DEFAULT_INACTIVITY_TIMEOUT_MS = DEFAULT_INACTIVITY_TIMEOUT_MS;

    return FanoutScheduler;
});
