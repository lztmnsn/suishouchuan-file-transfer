/*
 * room-rejoin-scheduler.js — Milestone 2 单一去重重连调度器与服务端状态预检
 * 统一收编 network.js / room.js / ux-lifecycle.js 三处自动 room-join，
 * 杜绝并发重复入房触发 RATE_LIMITED，并与 GET /api/room-status 对齐时钟。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    var api = factory();
    root.RoomRejoinScheduler = api.RoomRejoinScheduler;
    root.RoomRejoinScheduler.shared = new api.RoomRejoinScheduler();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var ROOM_CODE_PATTERN = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/;

  function normalizeCode(raw) {
    var code = String(raw || '').trim().toUpperCase();
    return ROOM_CODE_PATTERN.test(code) ? code : '';
  }

  function stripRoomQuery(win) {
    var w = win || (typeof window !== 'undefined' ? window : null);
    if (!w || !w.location || !w.history || typeof w.history.replaceState !== 'function') return false;
    try {
      var u = new URL(w.location.href);
      if (!u.searchParams.has('room')) return false;
      u.searchParams.delete('room');
      var next = u.pathname + (u.search ? u.search : '') + u.hash;
      w.history.replaceState(null, '', next);
      return true;
    } catch (_) {
      return false;
    }
  }

  class RoomRejoinScheduler {
    constructor(opts) {
      opts = opts || {};
      this._dedupMs = Number(opts.dedupMs) > 0 ? Number(opts.dedupMs) : 2500;
      this._now = typeof opts.now === 'function' ? opts.now : function () { return Date.now(); };
      this._fetch = typeof opts.fetch === 'function'
        ? opts.fetch
        : (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
      this._onClearStorage = typeof opts.onClearStorage === 'function' ? opts.onClearStorage : null;
      this._lastSentByCode = new Map();
      this._disposedCodes = new Set();
      this._activeCode = '';
      this._clockOffsetMs = 0; // serverNow - clientNow
    }

    setClearStorageHandler(fn) {
      if (typeof fn === 'function') this._onClearStorage = fn;
    }

    syncServerClock(serverNow) {
      var ts = Number(serverNow);
      if (!Number.isFinite(ts) || ts <= 0) return;
      this._clockOffsetMs = Math.round(ts - this._now());
    }

    getClockOffsetMs() {
      return this._clockOffsetMs;
    }

    nowServer() {
      return this._now() + this._clockOffsetMs;
    }

    estimateRemainMs(expiresAt, serverNow) {
      if (typeof serverNow === 'number' && Number.isFinite(serverNow)) {
        this.syncServerClock(serverNow);
      }
      if (expiresAt === null || typeof expiresAt === 'undefined') return null;
      var exp = Number(expiresAt);
      if (!Number.isFinite(exp)) return null;
      return Math.max(0, exp - this.nowServer());
    }

    allowManualJoin(rawCode) {
      var code = normalizeCode(rawCode);
      if (!code) return;
      this._disposedCodes.delete(code);
      this._lastSentByCode.delete(code);
    }

    scheduleJoin(rawCode, source, dispatchFn) {
      var code = normalizeCode(rawCode);
      if (!code) {
        return { dispatched: false, reason: 'invalid_code' };
      }
      if (this._disposedCodes.has(code)) {
        return { dispatched: false, reason: 'disposed_code', code: code };
      }
      var now = this._now();
      var lastTs = this._lastSentByCode.get(code) || 0;
      if (lastTs > 0 && (now - lastTs) < this._dedupMs) {
        return { dispatched: false, reason: 'dedup_window', code: code, source: source || 'unknown' };
      }
      if (typeof dispatchFn !== 'function') {
        return { dispatched: false, reason: 'no_dispatch', code: code };
      }
      var ok = dispatchFn(code);
      if (ok === false) {
        return { dispatched: false, reason: 'transport_not_ready', code: code };
      }
      this._lastSentByCode.set(code, now);
      return { dispatched: true, code: code, source: source || 'unknown' };
    }

    onRoomJoined(rawCode, serverNow, win) {
      var code = normalizeCode(rawCode);
      if (code) {
        this._activeCode = code;
        this._disposedCodes.delete(code);
      }
      if (typeof serverNow === 'number') {
        this.syncServerClock(serverNow);
      }
      stripRoomQuery(win);
    }

    onRoomError(errorCode, rawCode, win) {
      var code = normalizeCode(rawCode || this._activeCode);
      if (errorCode === 'ROOM_NOT_FOUND') {
        if (code) {
          this._disposedCodes.add(code);
          this._lastSentByCode.delete(code);
        }
        if (this._activeCode === code) this._activeCode = '';
        stripRoomQuery(win);
        if (this._onClearStorage) {
          try { this._onClearStorage(code, 'ROOM_NOT_FOUND'); } catch (_) {}
        }
      }
    }

    async probeRoomStatus(rawCode) {
      var code = normalizeCode(rawCode);
      if (!code) {
        return { exists: false, code: '', peerCount: 0, expiresAt: null, serverNow: this.nowServer(), invalid: true };
      }
      if (!this._fetch) {
        return { exists: false, code: code, peerCount: 0, expiresAt: null, serverNow: this.nowServer(), error: 'no_fetch' };
      }
      try {
        var res = await this._fetch('/api/room-status?code=' + encodeURIComponent(code), {
          method: 'GET',
          cache: 'no-store',
          headers: { Accept: 'application/json' },
        });
        if (!res || !res.ok) {
          return { exists: false, code: code, peerCount: 0, expiresAt: null, serverNow: this.nowServer(), status: res ? res.status : 0 };
        }
        var data = await res.json();
        if (data && typeof data.serverNow === 'number') {
          this.syncServerClock(data.serverNow);
        }
        return data || { exists: false, code: code, peerCount: 0, expiresAt: null, serverNow: this.nowServer() };
      } catch (err) {
        return {
          exists: false,
          code: code,
          peerCount: 0,
          expiresAt: null,
          serverNow: this.nowServer(),
          error: err && err.message ? err.message : 'network_error',
        };
      }
    }
  }

  return { RoomRejoinScheduler: RoomRejoinScheduler, normalizeCode: normalizeCode, stripRoomQuery: stripRoomQuery };
});
