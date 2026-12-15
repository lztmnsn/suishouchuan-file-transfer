/*
 * Phase 2B-2B（板块 15E-2）OPFS 零侵入桥接真实源码单测（8 例）：
 * 在 Node vm 沙箱按真实加载顺序载入全部 6 份前端源码：
 *   1) client/scripts/opfs-worker.js（独立 Worker vm 上下文）
 *   2) client/scripts/rtc-stats.js（提供真实 PathUtils.RateMeter / formatBytes）
 *   3) client/scripts/network.js
 *   4) client/scripts/ui.js
 *   5) client/scripts/opfs-stream.js
 *   6) client/scripts/opfs-bridge.js
 * 严禁跨 vm realm 使用 assert.deepStrictEqual（统一逐字段 assert.strictEqual / assert.ok）。
 */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function sha256Hex(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(pred, timeoutMs, intervalMs) {
    const deadline = Date.now() + (timeoutMs || 5000);
    const step = intervalMs || 5;
    while (Date.now() <= deadline) {
        if (pred()) return true;
        await sleep(step);
    }
    return false;
}

function makeDeterministicBuffer(byteLength, seed) {
    const ab = new ArrayBuffer(byteLength);
    const words = Math.floor(byteLength / 4);
    const u32 = new Uint32Array(ab, 0, words);
    const u8 = new Uint8Array(ab);
    let x = (seed >>> 0) || 0x13579bdf;
    for (let i = 0; i < words; i += 1) {
        x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
        u32[i] = x;
    }
    for (let i = words * 4; i < byteLength; i += 1) {
        x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
        u8[i] = x & 0xff;
    }
    return Buffer.from(ab);
}

function makeFakeFile(name, rawBuf, opts) {
    const cfg = opts || {};
    return {
        name: name || 'sample.bin',
        size: rawBuf.length,
        lastModified: cfg.lastModified || 1700000000000,
        type: cfg.type || 'application/octet-stream',
        slice(start, end) {
            const s = Math.max(0, start || 0);
            const e = Math.min(rawBuf.length, end == null ? rawBuf.length : end);
            const sub = rawBuf.subarray(s, e);
            return {
                async arrayBuffer() {
                    const out = new Uint8Array(sub.length);
                    out.set(sub);
                    return out.buffer;
                },
            };
        },
    };
}

/**
 * 内存虚拟 OPFS 目录：支持 O(1) 均摊扩容、SyncAccessHandle 独占锁、createWritable 降级、
 * QuotaExceededError 注入与真实 Blob 返回。
 */
function makeFakeOpfsRoot(initialOpts) {
    const state = {
        supportSyncHandle: initialOpts && initialOpts.supportSyncHandle !== undefined
            ? initialOpts.supportSyncHandle
            : true,
        supportWritable: initialOpts && initialOpts.supportWritable !== undefined
            ? initialOpts.supportWritable
            : true,
        failWriteAfterBytes: initialOpts && initialOpts.failWriteAfterBytes != null
            ? initialOpts.failWriteAfterBytes
            : null,
    };
    const files = new Map(); // name -> { buf: Buffer, size: number, locked: boolean }
    const stats = { syncWrites: 0, writableWrites: 0, flushes: 0, removes: 0 };

    function ensureEntry(name, create) {
        if (!files.has(name)) {
            if (!create) {
                const err = new Error('NotFoundError: ' + name);
                err.name = 'NotFoundError';
                throw err;
            }
            files.set(name, { buf: Buffer.alloc(0), size: 0, locked: false });
        }
        return files.get(name);
    }

    function ensureCapacity(entry, need) {
        if (need <= entry.buf.length) return;
        let nextCap = Math.max(65536, entry.buf.length);
        while (nextCap < need) nextCap *= 2;
        const grown = Buffer.allocUnsafe(nextCap);
        if (entry.size > 0) entry.buf.copy(grown, 0, 0, entry.size);
        if (nextCap > entry.size) grown.fill(0, entry.size, nextCap);
        entry.buf = grown;
    }

    function writeAt(entry, dataView, offset) {
        const src = Buffer.from(dataView.buffer, dataView.byteOffset, dataView.byteLength);
        const end = offset + src.length;
        if (state.failWriteAfterBytes != null && end > state.failWriteAfterBytes) {
            const err = new Error('Simulated disk full');
            err.name = 'QuotaExceededError';
            throw err;
        }
        ensureCapacity(entry, end);
        src.copy(entry.buf, offset);
        if (end > entry.size) entry.size = end;
        return src.length;
    }

    const rootDir = {
        state,
        files,
        stats,
        async getFileHandle(name, hOpts) {
            const create = !!(hOpts && hOpts.create);
            const entry = ensureEntry(name, create);
            const handle = {
                name,
                async getFile() {
                    if (entry.locked) {
                        const err = new Error('NoModificationAllowedError: handle still locked');
                        err.name = 'NoModificationAllowedError';
                        throw err;
                    }
                    const fileBlob = new Blob(
                        [entry.buf.subarray(0, entry.size)],
                        { type: 'application/octet-stream' }
                    );
                    fileBlob.name = name;
                    return fileBlob;
                },
            };

            if (state.supportSyncHandle) {
                handle.createSyncAccessHandle = async () => {
                    if (entry.locked) throw new Error('Already locked');
                    entry.locked = true;
                    return {
                        getSize: () => entry.size,
                        write(view, wOpts) {
                            stats.syncWrites += 1;
                            const at = (wOpts && typeof wOpts.at === 'number') ? wOpts.at : entry.size;
                            return writeAt(entry, view, at);
                        },
                        truncate(size) {
                            const n = Math.max(0, Math.floor(Number(size) || 0));
                            if (n > entry.size) {
                                ensureCapacity(entry, n);
                                entry.buf.fill(0, entry.size, n);
                            }
                            entry.size = n;
                        },
                        flush() {
                            stats.flushes += 1;
                        },
                        close() {
                            entry.locked = false;
                        },
                    };
                };
            }

            if (state.supportWritable) {
                handle.createWritable = async (wOpts) => {
                    if (entry.locked) throw new Error('Already locked');
                    entry.locked = true;
                    if (!wOpts || !wOpts.keepExistingData) entry.size = 0;
                    let cursor = entry.size;
                    return {
                        async write(payload) {
                            stats.writableWrites += 1;
                            if (payload && payload.type === 'write') {
                                const pos = typeof payload.position === 'number' ? payload.position : cursor;
                                const written = writeAt(entry, payload.data, pos);
                                cursor = pos + written;
                            } else {
                                const written = writeAt(entry, payload, cursor);
                                cursor += written;
                            }
                        },
                        async truncate(size) {
                            const n = Math.max(0, Math.floor(Number(size) || 0));
                            if (n > entry.size) {
                                ensureCapacity(entry, n);
                                entry.buf.fill(0, entry.size, n);
                            }
                            entry.size = n;
                            cursor = n;
                        },
                        async close() {
                            entry.locked = false;
                        },
                        async abort() {
                            entry.locked = false;
                        },
                    };
                };
            }

            return handle;
        },
        async removeEntry(name) {
            if (!files.has(name)) {
                const err = new Error('NotFoundError');
                err.name = 'NotFoundError';
                throw err;
            }
            files.delete(name);
            stats.removes += 1;
        },
        async *keys() {
            for (const k of Array.from(files.keys())) {
                yield k;
            }
        },
    };
    return rootDir;
}

/**
 * 极简 DOM 元素：严格按「捕获期优先于冒泡期」派发事件，确保 #download 捕获监听先于 Dialog [close] 执行。
 */
function matchesSimpleSelector(el, sel) {
    const parts = String(sel || '').split(',').map((s) => s.trim()).filter(Boolean);
    for (const part of parts) {
        let rest = part;
        let ok = true;
        const attrRe = /\[([^\]]+)\]/g;
        let m;
        while ((m = attrRe.exec(part)) !== null) {
            const attrName = m[1].split('=')[0].trim();
            if (!el.hasAttribute(attrName)) {
                ok = false;
                break;
            }
        }
        if (!ok) continue;
        rest = rest.replace(/\[[^\]]+\]/g, '');

        const idIdx = rest.indexOf('#');
        if (idIdx >= 0) {
            const before = rest.slice(0, idIdx);
            const after = rest.slice(idIdx + 1).split('.')[0];
            if (before && el.tagName.toLowerCase() !== before.toLowerCase()) continue;
            if (el.id !== after) continue;
            const clsParts = rest.slice(idIdx + 1).split('.').slice(1);
            if (clsParts.every((c) => el.classList.contains(c))) return true;
            continue;
        }

        if (rest.startsWith('.')) {
            const clsParts = rest.slice(1).split('.').filter(Boolean);
            if (clsParts.every((c) => el.classList.contains(c))) return true;
            continue;
        }

        if (!rest) return true;
        const dotIdx = rest.indexOf('.');
        if (dotIdx >= 0) {
            const tag = rest.slice(0, dotIdx);
            const clsParts = rest.slice(dotIdx + 1).split('.').filter(Boolean);
            if (el.tagName.toLowerCase() === tag.toLowerCase() && clsParts.every((c) => el.classList.contains(c))) {
                return true;
            }
        } else if (el.tagName.toLowerCase() === rest.toLowerCase()) {
            return true;
        }
    }
    return false;
}

class FakeElement {
    constructor(tagName, opts) {
        const cfg = opts || {};
        this.tagName = String(tagName || 'div').toUpperCase();
        this.id = cfg.id || '';
        this.className = cfg.className || '';
        this.textContent = cfg.textContent || '';
        this.innerHTML = '';
        this.href = cfg.href || '';
        this.download = cfg.download !== undefined ? cfg.download : (this.tagName === 'A' ? '' : undefined);
        this.src = cfg.src || '';
        this.title = cfg.title || '';
        this.type = cfg.type || '';
        this.value = cfg.value || '';
        this.checked = !!cfg.checked;
        this.disabled = !!cfg.disabled;
        this.hidden = !!cfg.hidden;
        this.width = 0;
        this.height = 0;
        this.style = Object.assign({}, cfg.style || {});
        this.dataset = {};
        this.attributes = {};
        this.children = [];
        this.parentNode = null;
        this._listeners = new Map();

        const self = this;
        const classSet = new Set(String(this.className).split(/\s+/).filter(Boolean));
        this.classList = {
            add(...names) {
                for (const n of names) if (n) classSet.add(String(n));
                self.className = Array.from(classSet).join(' ');
            },
            remove(...names) {
                for (const n of names) classSet.delete(String(n));
                self.className = Array.from(classSet).join(' ');
            },
            toggle(name, force) {
                if (force === true) classSet.add(String(name));
                else if (force === false) classSet.delete(String(name));
                else if (classSet.has(String(name))) classSet.delete(String(name));
                else classSet.add(String(name));
                self.className = Array.from(classSet).join(' ');
            },
            contains(name) {
                return classSet.has(String(name));
            },
        };

        if (cfg.attrs) {
            for (const k of Object.keys(cfg.attrs)) {
                this.setAttribute(k, cfg.attrs[k]);
            }
        }
    }

    setAttribute(name, value) {
        const key = String(name);
        const val = value === undefined ? '' : String(value);
        this.attributes[key] = { name: key, value: val };
        if (key === 'id') this.id = val;
        if (key === 'href') this.href = val;
        if (key === 'download') this.download = val;
        if (key === 'hidden') this.hidden = true;
    }

    removeAttribute(name) {
        const key = String(name);
        delete this.attributes[key];
        if (key === 'hidden') this.hidden = false;
    }

    getAttribute(name) {
        const key = String(name);
        return Object.prototype.hasOwnProperty.call(this.attributes, key)
            ? this.attributes[key].value
            : null;
    }

    hasAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attributes, String(name));
    }

    appendChild(child) {
        if (child) {
            child.parentNode = this;
            this.children.push(child);
        }
        return child;
    }

    removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) {
            this.children.splice(idx, 1);
            child.parentNode = null;
        }
        return child;
    }

    remove() {
        if (this.parentNode) this.parentNode.removeChild(this);
    }

    _walkDescendants(out) {
        for (const ch of this.children) {
            out.push(ch);
            ch._walkDescendants(out);
        }
    }

    querySelectorAll(sel) {
        const all = [];
        this._walkDescendants(all);
        return all.filter((el) => matchesSimpleSelector(el, sel));
    }

    querySelector(sel) {
        const list = this.querySelectorAll(sel);
        return list.length > 0 ? list[0] : null;
    }

    addEventListener(type, fn, opts) {
        if (typeof fn !== 'function') return;
        const capture = opts === true || !!(opts && opts.capture);
        const once = !!(opts && opts.once);
        if (!this._listeners.has(type)) this._listeners.set(type, []);
        const list = this._listeners.get(type);
        const dup = list.some((it) => it.fn === fn && it.capture === capture);
        if (!dup) list.push({ fn, capture, once });
    }

    removeEventListener(type, fn, opts) {
        const capture = opts === true || !!(opts && opts.capture);
        const list = this._listeners.get(type);
        if (!list) return;
        const idx = list.findIndex((it) => it.fn === fn && it.capture === capture);
        if (idx >= 0) list.splice(idx, 1);
    }

    dispatchEvent(ev) {
        const event = ev && typeof ev === 'object' ? ev : { type: String(ev) };
        if (!event.target) event.target = this;
        event.currentTarget = this;
        if (typeof event.preventDefault !== 'function') event.preventDefault = () => {};
        if (typeof event.stopPropagation !== 'function') event.stopPropagation = () => {};
        const list = (this._listeners.get(event.type) || []).slice();
        const ordered = list.filter((it) => it.capture).concat(list.filter((it) => !it.capture));
        for (const item of ordered) {
            if (item.once) this.removeEventListener(event.type, item.fn, item.capture);
            item.fn.call(this, event);
        }
        return true;
    }

    click() {
        this.dispatchEvent({ type: 'click', target: this });
    }

    focus() {}
    blur() {}
    select() {}
    play() { return Promise.resolve(); }
    pause() {}

    getContext() {
        return {
            clearRect() {},
            beginPath() {},
            arc() {},
            stroke() {},
            fill() {},
            scale() {},
            save() {},
            restore() {},
            drawImage() {},
            fillRect() {},
            moveTo() {},
            lineTo() {},
            closePath() {},
            setTransform() {},
        };
    }

    getBoundingClientRect() {
        return { top: 0, left: 0, right: 100, bottom: 100, width: 100, height: 100 };
    }
}

function createFakeDom() {
    const byId = new Map();
    function reg(el) {
        if (el.id) byId.set(el.id, el);
        return el;
    }

    const body = new FakeElement('body');
    const docEl = new FakeElement('html');

    const peersEl = new FakeElement('x-peers');
    const noPeersEl = reg(new FakeElement('x-no-peers', { id: 'emptyStateCard' }));
    body.appendChild(peersEl);
    body.appendChild(noPeersEl);

    function buildReceiveDialogNodes() {
        const receiveDialogEl = reg(new FakeElement('x-dialog', { id: 'receiveDialog' }));
        const fileNameEl = reg(new FakeElement('div', { id: 'fileName' }));
        const fileSizeEl = reg(new FakeElement('div', { id: 'fileSize' }));
        const previewEl = new FakeElement('div', { className: 'preview', style: { visibility: 'hidden' } });
        const imgPreviewEl = reg(new FakeElement('img', { id: 'img-preview' }));
        const previewFallbackEl = reg(new FakeElement('div', { id: 'preview-fallback', hidden: true }));
        previewEl.appendChild(imgPreviewEl);
        previewEl.appendChild(previewFallbackEl);
        const autoDownloadEl = reg(new FakeElement('input', { id: 'autoDownload', type: 'checkbox', checked: true }));
        const downloadEl = reg(new FakeElement('a', {
            id: 'download',
            download: '',
            href: '',
            attrs: { close: '' },
        }));
        const ignoreBtnEl = reg(new FakeElement('button', {
            id: 'ignoreReceiveBtn',
            attrs: { close: '' },
        }));
        receiveDialogEl.appendChild(fileNameEl);
        receiveDialogEl.appendChild(fileSizeEl);
        receiveDialogEl.appendChild(previewEl);
        receiveDialogEl.appendChild(autoDownloadEl);
        receiveDialogEl.appendChild(downloadEl);
        receiveDialogEl.appendChild(ignoreBtnEl);
        return { receiveDialogEl, downloadEl, ignoreBtnEl, autoDownloadEl, fileNameEl, fileSizeEl };
    }

    const initReceive = buildReceiveDialogNodes();
    body.appendChild(initReceive.receiveDialogEl);

    const sendTextDialogEl = reg(new FakeElement('x-dialog', { id: 'sendTextDialog' }));
    const sendTextForm = new FakeElement('form');
    sendTextForm.appendChild(reg(new FakeElement('div', { id: 'textInput' })));
    sendTextDialogEl.appendChild(sendTextForm);
    body.appendChild(sendTextDialogEl);

    const receiveTextDialogEl = reg(new FakeElement('x-dialog', { id: 'receiveTextDialog' }));
    receiveTextDialogEl.appendChild(reg(new FakeElement('div', { id: 'text' })));
    receiveTextDialogEl.appendChild(reg(new FakeElement('button', { id: 'copy', attrs: { close: '' } })));
    body.appendChild(receiveTextDialogEl);

    const simpleIds = [
        'toast', 'notification', 'browserHint', 'displayName', 'blop',
        'transferBar', 'transferName', 'transferRate', 'transferProgressFill',
        'btnCancelTransfer', 'btnRetryTransfer', 'transferForegroundHint',
    ];
    for (const id of simpleIds) {
        body.appendChild(reg(new FakeElement('div', { id })));
    }

    const docListeners = new Map();
    const fakeDocument = {
        hidden: false,
        visibilityState: 'visible',
        title: '随手传',
        body,
        documentElement: docEl,
        activeElement: body,
        getElementById(id) {
            return byId.get(String(id)) || null;
        },
        querySelector(sel) {
            return body.querySelector(sel);
        },
        querySelectorAll(sel) {
            return body.querySelectorAll(sel);
        },
        createElement(tag) {
            return new FakeElement(tag);
        },
        addEventListener(type, fn) {
            if (!docListeners.has(type)) docListeners.set(type, []);
            docListeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const list = docListeners.get(type) || [];
            const idx = list.indexOf(fn);
            if (idx >= 0) list.splice(idx, 1);
        },
    };

    const domApi = {
        document: fakeDocument,
        receiveDialogEl: initReceive.receiveDialogEl,
        downloadEl: initReceive.downloadEl,
        ignoreBtnEl: initReceive.ignoreBtnEl,
        autoDownloadEl: initReceive.autoDownloadEl,
        fileNameEl: initReceive.fileNameEl,
        fileSizeEl: initReceive.fileSizeEl,
        mountFreshReceiveDialog() {
            if (domApi.receiveDialogEl) domApi.receiveDialogEl.remove();
            const next = buildReceiveDialogNodes();
            body.appendChild(next.receiveDialogEl);
            domApi.receiveDialogEl = next.receiveDialogEl;
            domApi.downloadEl = next.downloadEl;
            domApi.ignoreBtnEl = next.ignoreBtnEl;
            domApi.autoDownloadEl = next.autoDownloadEl;
            domApi.fileNameEl = next.fileNameEl;
            domApi.fileSizeEl = next.fileSizeEl;
            return next;
        },
    };
    return domApi;
}

function loadBridgeRuntime(opts) {
    const cfg = opts || {};
    const rootDir = makeFakeOpfsRoot(cfg.opfsOpts || {});
    if (Array.isArray(cfg.seedFiles)) {
        for (const name of cfg.seedFiles) {
            rootDir.files.set(name, { buf: Buffer.alloc(16), size: 16, locked: false });
        }
    }

    const storageState = {
        quota: cfg.quota != null ? cfg.quota : 2 * 1024 * 1024 * 1024,
        usage: cfg.usage != null ? cfg.usage : 16 * 1024 * 1024,
        estimateDelayTicks: 0,
    };

    const fakeStorage = {
        async getDirectory() {
            return rootDir;
        },
        async estimate() {
            for (let i = 0; i < storageState.estimateDelayTicks; i += 1) {
                await Promise.resolve();
            }
            return { quota: storageState.quota, usage: storageState.usage };
        },
    };

    const dom = createFakeDom();
    const winListeners = new Map();
    const createdUrls = [];
    const revokedUrls = [];
    let urlSeq = 0;

    class FakeCustomEvent {
        constructor(type, evOpts) {
            this.type = type;
            this.detail = evOpts && evOpts.detail;
        }
    }

    class FakeEvent {
        constructor(type) {
            this.type = type;
        }
    }

    class FakeURL extends URL {
        static createObjectURL(blob) {
            const u = 'blob:https://localhost/bridge-unit-' + (++urlSeq);
            createdUrls.push({ url: u, blob });
            return u;
        }
        static revokeObjectURL(u) {
            revokedUrls.push(String(u));
        }
    }

    class DummyWebSocket {
        constructor(url) {
            this.url = url;
            this.readyState = 0;
            this.CONNECTING = 0;
            this.OPEN = 1;
            this.CLOSING = 2;
            this.CLOSED = 3;
        }
        send() {}
        close() { this.readyState = 3; }
        addEventListener() {}
        removeEventListener() {}
    }
    DummyWebSocket.CONNECTING = 0;
    DummyWebSocket.OPEN = 1;
    DummyWebSocket.CLOSING = 2;
    DummyWebSocket.CLOSED = 3;

    const fakeLocalStorage = {
        _map: new Map(),
        getItem(k) { return this._map.has(k) ? this._map.get(k) : null; },
        setItem(k, v) { this._map.set(k, String(v)); },
        removeItem(k) { this._map.delete(k); },
    };

    const fakeLocation = {
        host: 'localhost:3105',
        hostname: 'localhost',
        protocol: 'https:',
        origin: 'https://localhost:3105',
        pathname: '/',
        href: 'https://localhost:3105/',
        search: '',
    };

    const fakeNavigator = {
        userAgent: 'opfs-bridge-unit-node',
        onLine: true,
        storage: fakeStorage,
    };

    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        requestAnimationFrame: () => 0,
        cancelAnimationFrame: () => {},
        Promise,
        Uint8Array,
        ArrayBuffer,
        DataView,
        Blob,
        URL: FakeURL,
        webkitURL: FakeURL,
        URLSearchParams,
        CustomEvent: FakeCustomEvent,
        Event: FakeEvent,
        WebSocket: DummyWebSocket,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ iceServers: [] }) }),
        btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
        atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
        isSecureContext: true,
        innerWidth: 1280,
        innerHeight: 800,
        devicePixelRatio: 1,
        navigator: fakeNavigator,
        location: fakeLocation,
        localStorage: fakeLocalStorage,
        history: { replaceState() {}, pushState() {} },
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        document: dom.document,
        blop: dom.document.getElementById('blop'),
        blur() {},
        focus() {},
        IceConfigManager: {
            async fetch() {},
        },
        addEventListener(type, fn) {
            if (!winListeners.has(type)) winListeners.set(type, []);
            winListeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const list = winListeners.get(type) || [];
            const idx = list.indexOf(fn);
            if (idx >= 0) list.splice(idx, 1);
        },
        dispatchEvent(ev) {
            const list = (winListeners.get(ev.type) || []).slice();
            for (const fn of list) {
                fn(ev);
            }
            return true;
        },
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;

    let createOpfsWorkerHandler = null;

    class FakeWorker {
        constructor(url) {
            this.url = String(url || '');
            this.onmessage = null;
            this.onerror = null;
            this.terminated = false;
            this._repliedIds = new Set();
            const self = this;
            this._emit = (resp) => {
                if (self.terminated || resp == null) return;
                if (resp && resp.id !== undefined) {
                    if (self._repliedIds.has(resp.id)) return;
                    self._repliedIds.add(resp.id);
                }
                if (typeof self.onmessage === 'function') {
                    self.onmessage({ data: resp });
                }
            };
            this._handler = createOpfsWorkerHandler({
                storage: fakeStorage,
                navigator: { storage: fakeStorage },
                getDirectory: () => fakeStorage.getDirectory(),
                postMessage: (resp) => self._emit(resp),
            });
        }
        postMessage(msg) {
            if (this.terminated) return;
            const self = this;
            const fn = typeof self._handler === 'function'
                ? self._handler
                : (self._handler && typeof self._handler.handleMessage === 'function'
                    ? (m) => self._handler.handleMessage(m)
                    : null);
            if (!fn) {
                if (typeof self.onerror === 'function') {
                    self.onerror({ message: 'INVALID_OPFS_WORKER_HANDLER' });
                }
                return;
            }
            Promise.resolve()
                .then(() => fn(msg))
                .then((resp) => {
                    if (resp !== undefined) self._emit(resp);
                })
                .catch((err) => {
                    if (!self.terminated && typeof self.onerror === 'function') {
                        self.onerror({ message: err && err.message ? err.message : String(err) });
                    }
                });
        }
        terminate() {
            this.terminated = true;
        }
    }
    sandbox.Worker = FakeWorker;

    vm.createContext(sandbox);

    const scriptsDir = path.join(__dirname, '..', 'client', 'scripts');
    const workerCode = fs.readFileSync(path.join(scriptsDir, 'opfs-worker.js'), 'utf8');
    const workerModule = { exports: {} };
    const workerSandbox = {
        console,
        setTimeout,
        clearTimeout,
        Promise,
        Uint8Array,
        ArrayBuffer,
        DataView,
        Blob,
        navigator: fakeNavigator,
        module: workerModule,
        exports: workerModule.exports,
    };
    workerSandbox.self = workerSandbox;
    workerSandbox.globalThis = workerSandbox;
    vm.runInNewContext(workerCode, workerSandbox, { filename: 'client/scripts/opfs-worker.js' });
    createOpfsWorkerHandler =
        (workerModule.exports && workerModule.exports.createOpfsWorkerHandler) ||
        workerSandbox.__createOpfsWorkerHandler ||
        workerSandbox.createOpfsWorkerHandler ||
        null;

    const filesToLoad = [
        {
            file: 'rtc-stats.js',
            tail: '\n;if (globalThis.IceConfigManager) { globalThis.IceConfigManager.fetch = async () => []; }',
        },
        {
            file: 'network.js',
            tail: '\n;globalThis.__net = { ServerConnection, Peer, RTCPeer, FileChunker, FileDigester, Events };',
        },
        {
            file: 'ui.js',
            tail: '\n;globalThis.__ui = { Dialog, ReceiveDialog };',
        },
        {
            file: 'opfs-stream.js',
            tail: '',
        },
        {
            file: 'opfs-bridge.js',
            tail: '',
        },
    ];

    for (const item of filesToLoad) {
        const fullPath = path.join(scriptsDir, item.file);
        const code = fs.readFileSync(fullPath, 'utf8');
        vm.runInContext(code + item.tail, sandbox, { filename: 'client/scripts/' + item.file });
    }

    assert.ok(sandbox.__net && sandbox.__net.Peer && sandbox.__net.RTCPeer, '未能加载真实 network.js');
    assert.ok(sandbox.__ui && sandbox.__ui.ReceiveDialog, '未能加载真实 ui.js');
    assert.strictEqual(typeof createOpfsWorkerHandler, 'function', '未能加载真实 opfs-worker.js');
    assert.ok(sandbox.OpfsStream && sandbox.OpfsStream.OpfsFileDigester, '未能加载真实 opfs-stream.js');
    assert.ok(sandbox.OpfsBridge && typeof sandbox.OpfsBridge.getDiagnostics === 'function', '未能加载真实 opfs-bridge.js');

    return {
        window: sandbox,
        net: sandbox.__net,
        ui: sandbox.__ui,
        OpfsStream: sandbox.OpfsStream,
        OpfsBridge: sandbox.OpfsBridge,
        rootDir,
        storageState,
        dom,
        createdUrls,
        revokedUrls,
    };
}

function makeFakeChannel(label, onSend) {
    const listeners = new Map();
    return {
        label: label || 'data-channel',
        readyState: 'open',
        bufferedAmount: 0,
        bufferedAmountLowThreshold: 0,
        binaryType: 'arraybuffer',
        _onSend: typeof onSend === 'function' ? onSend : null,
        send(data) {
            if (this.readyState !== 'open') {
                throw new Error('InvalidStateError: channel not open');
            }
            if (typeof this._onSend === 'function') {
                this._onSend(data);
            }
        },
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const list = listeners.get(type) || [];
            const idx = list.indexOf(fn);
            if (idx >= 0) list.splice(idx, 1);
        },
        close() {
            this.readyState = 'closed';
            for (const fn of (listeners.get('close') || []).slice()) {
                try { fn(); } catch (_) {}
            }
        },
    };
}

function makeFakeServer() {
    return {
        sent: [],
        send(msg) { this.sent.push(msg); return true; },
        clearPendingSignals() {},
        probeAlive: async () => true,
        waitForOpen: async () => true,
    };
}

/**
 * 构建基于真实 Peer 的双向 FIFO 内存回环，完整走通真实 _sendFile / _sendChunk(this._channel.send) / _onMessage / _sendControlJSON 链路。
 */
function makeLoopbackPair(env, opts) {
    const cfg = opts || {};
    const Peer = env.net.Peer;
    const server = makeFakeServer();
    const sender = new Peer(server, cfg.senderId || 'peer-sender');
    const receiver = new Peer(server, cfg.receiverId || 'peer-receiver');

    const state = {
        senderCh: null,
        recvCh: null,
        senderControls: [],
        recvControls: [],
        onSenderToRecv: cfg.onSenderToRecv || null,
        onRecvToSender: cfg.onRecvToSender || null,
        switchChannels: null,
    };

    sender._ctrlChannel = makeFakeChannel('ctrl-s');
    receiver._ctrlChannel = makeFakeChannel('ctrl-r');

    sender._waitForChannelOpenStaged = async () => state.senderCh;
    sender._waitForChannelOpen = async () => state.senderCh;
    sender._startWatchdog = () => {};
    sender._startSendMeters = () => {};
    receiver._startReceiveMeters = () => {};
    sender._notifyTransfer = () => {};
    receiver._notifyTransfer = () => {};

    function makeFifoPump(deliverFn) {
        const queue = [];
        let draining = false;
        return function push(item) {
            queue.push(item);
            if (draining) return;
            draining = true;
            Promise.resolve().then(() => {
                while (queue.length > 0) {
                    const next = queue.shift();
                    deliverFn(next);
                }
                draining = false;
            });
        };
    }

    const toRecv = makeFifoPump((msg) => {
        if (state.onSenderToRecv && state.onSenderToRecv(msg, receiver, state.recvCh) === false) {
            return;
        }
        receiver._onMessage(msg, state.recvCh);
    });

    const toSender = makeFifoPump((msg) => {
        if (state.onRecvToSender && state.onRecvToSender(msg, sender, state.senderCh) === false) {
            return;
        }
        sender._onMessage(msg, state.senderCh);
    });

    function switchChannels(sendLabel, recvLabel) {
        state.senderCh = makeFakeChannel(sendLabel || 'dc-s', (data) => toRecv(data));
        state.recvCh = makeFakeChannel(recvLabel || 'dc-r', (data) => toSender(data));
        sender._channel = state.senderCh;
        receiver._channel = state.recvCh;
    }

    state.switchChannels = switchChannels;
    switchChannels('dc-s1', 'dc-r1');

    sender._send = (data) => { toRecv(data); };
    sender._sendControlJSON = (payload) => {
        state.senderControls.push(payload);
        toRecv(JSON.stringify(payload));
        return true;
    };

    receiver._send = (data) => { toSender(data); };
    receiver._sendControlJSON = (payload) => {
        state.recvControls.push(payload);
        toSender(JSON.stringify(payload));
        return true;
    };

    return { sender, receiver, server, state };
}

function assertDiagSchema(diag) {
    assert.strictEqual(typeof diag.installed, 'boolean');
    assert.strictEqual(typeof diag.sessionId, 'string');
    assert.strictEqual(typeof diag.thresholdBytes, 'number');
    assert.strictEqual(typeof diag.opfsActivations, 'number');
    assert.strictEqual(typeof diag.opfsCompleted, 'number');
    assert.strictEqual(typeof diag.memoryFallbacks, 'number');
    assert.strictEqual(typeof diag.belowThresholdCount, 'number');
    assert.strictEqual(typeof diag.lastReceiveMode, 'string');
    assert.strictEqual(typeof diag.lastStorageMode, 'string');
    assert.strictEqual(typeof diag.lastFallbackReason, 'string');
    assert.strictEqual(typeof diag.lastTempFileName, 'string');
    assert.strictEqual(typeof diag.flowCreditSent, 'number');
    assert.strictEqual(typeof diag.flowCreditReceived, 'number');
    assert.strictEqual(typeof diag.creditWaits, 'number');
    assert.strictEqual(typeof diag.lastGrantedOffset, 'number');
    assert.strictEqual(typeof diag.lastPersistedOffset, 'number');
    assert.strictEqual(typeof diag.resumeFreezes, 'number');
    assert.strictEqual(typeof diag.resumeUnfreezes, 'number');
    assert.strictEqual(typeof diag.tempFilesRetainedForSave, 'number');
    assert.strictEqual(typeof diag.tempFilesReleasedOnIgnore, 'number');
    assert.strictEqual(typeof diag.writeErrors, 'number');
    assert.strictEqual(typeof diag.lastError, 'string');
    assert.ok(diag.orphanCleanup && typeof diag.orphanCleanup === 'object');
    assert.strictEqual(typeof diag.orphanCleanup.ran, 'boolean');
    assert.strictEqual(typeof diag.orphanCleanup.scanned, 'number');
    assert.strictEqual(typeof diag.orphanCleanup.removed, 'number');
    assert.strictEqual(typeof diag.orphanCleanup.skipped, 'number');
    assert.strictEqual(typeof diag.orphanCleanup.errors, 'number');
}

async function runTests() {
    const env = loadBridgeRuntime({
        seedFiles: [
            'ssc-rx-oldsess1-1.part',
            'ssc-rx-oldsess2-2.part',
            'keep-user-file.dat',
        ],
    });
    const { Events, Peer, RTCPeer, FileDigester } = env.net;
    const { ReceiveDialog } = env.ui;

    const raw64Size = 64 * 1024 * 1024 + 1024;
    const raw64 = makeDeterministicBuffer(raw64Size, 0x20261206);
    const raw64Sha = sha256Hex(raw64);
    let cases = 0;

    // Case 1: 启动孤儿文件清理、23 项诊断字段契约与 <64MiB 小文件零退化走内存链路
    {
        const cleanupOk = await waitUntil(() => env.window.__opfsBridgeDiag.orphanCleanup.ran === true, 3000);
        assert.strictEqual(cleanupOk, true, '启动孤儿文件清理未在超时内完成');

        const bootDiag = env.window.__opfsBridgeDiag;
        assertDiagSchema(bootDiag);
        assert.strictEqual(bootDiag.installed, true);
        assert.ok(bootDiag.sessionId.length > 0);
        assert.strictEqual(bootDiag.thresholdBytes, env.OpfsStream.OPFS_THRESHOLD_BYTES);
        assert.strictEqual(bootDiag.orphanCleanup.ran, true);
        assert.ok(bootDiag.orphanCleanup.scanned >= 2, '应至少扫描到 2 个孤儿临时文件');
        assert.strictEqual(bootDiag.orphanCleanup.removed, 2);
        assert.strictEqual(bootDiag.orphanCleanup.errors, 0);
        assert.strictEqual(
            bootDiag.orphanCleanup.removed + bootDiag.orphanCleanup.skipped + bootDiag.orphanCleanup.errors,
            bootDiag.orphanCleanup.scanned,
            '孤儿文件清理统计总账必须守恒'
        );
        assert.strictEqual(env.rootDir.files.has('ssc-rx-oldsess1-1.part'), false);
        assert.strictEqual(env.rootDir.files.has('ssc-rx-oldsess2-2.part'), false);
        assert.strictEqual(env.rootDir.files.has('keep-user-file.dat'), true);

        const rawSmall = makeDeterministicBuffer(512 * 1024 + 37, 0x101);
        const smallFile = makeFakeFile('small-512k.bin', rawSmall);
        const { sender } = makeLoopbackPair(env);
        let received = null;
        const onRecv = (ev) => { received = ev.detail; };
        Events.on('file-received', onRecv);
        try {
            await sender._sendFile(smallFile);
            const got = await waitUntil(() => received !== null && !sender._busy, 3000);
            assert.strictEqual(got, true, '小文件未完成回环接收');
        } finally {
            Events.off('file-received', onRecv);
        }

        const gotBuf = Buffer.from(await received.blob.arrayBuffer());
        assert.strictEqual(sha256Hex(gotBuf), sha256Hex(rawSmall), '小文件 SHA-256 必须一致');
        assert.strictEqual(received.opfsTempName, undefined, '小文件不得创建 OPFS 临时文件');

        const d1 = env.window.__opfsBridgeDiag;
        assert.strictEqual(d1.belowThresholdCount, 1);
        assert.strictEqual(d1.opfsActivations, 0);
        assert.strictEqual(d1.opfsCompleted, 0);
        assert.strictEqual(d1.flowCreditSent, 0);
        assert.strictEqual(d1.flowCreditReceived, 0);
        assert.ok(d1.lastReceiveMode === 'memory' || d1.lastReceiveMode === 'none');
        assert.strictEqual(env.rootDir.files.size, 1, '小文件不得写入 OPFS 目录');
        cases += 1;
    }

    // Case 2: >=64MiB OPFS Worker 流式落盘、PendingOpfsDigester 首片重放、4MiB 步进 flow-credit 与 SHA-256
    {
        env.rootDir.files.clear();
        env.OpfsBridge.resetDiagnostics();
        env.storageState.estimateDelayTicks = 3; // 制造异步预检窗口，验证首片缓冲重放

        const file64 = makeFakeFile('movie-64m.bin', raw64);
        const { sender, state } = makeLoopbackPair(env);
        let received = null;
        const onRecv = (ev) => { received = ev.detail; };
        Events.on('file-received', onRecv);
        try {
            await sender._sendFile(file64);
            const ok = await waitUntil(() => received !== null && !sender._busy, 15000);
            assert.strictEqual(ok, true, '64MiB OPFS Worker 回环传输未完成');
        } finally {
            Events.off('file-received', onRecv);
            env.storageState.estimateDelayTicks = 0;
        }

        assert.strictEqual(received.size, raw64Size);
        assert.strictEqual(received.blob.size, raw64Size);
        assert.strictEqual(received.storageMode, 'worker');
        assert.strictEqual(typeof received.releaseTempFile, 'function');
        assert.ok(/^ssc-rx-[A-Za-z0-9_-]+-\d+\.part$/.test(received.opfsTempName));
        assert.ok(env.rootDir.stats.syncWrites > 0, '应命中 Worker SyncAccessHandle 写盘');

        const gotBuf = Buffer.from(await received.blob.arrayBuffer());
        assert.strictEqual(sha256Hex(gotBuf), raw64Sha, '64MiB OPFS Worker 传输 SHA-256 必须逐字节一致');

        const credits = state.recvControls.filter((m) => m && m.type === 'flow-credit');
        assert.ok(credits.length >= 2, '应发送多次 flow-credit 授信，实际=' + credits.length);
        assert.strictEqual(credits[0].persistedOffset, 0);
        assert.strictEqual(credits[0].grantedOffset, 32 * 1024 * 1024);
        assert.ok(credits[0].transferId && credits.every((c) => c.transferId === credits[0].transferId));

        const d2 = env.window.__opfsBridgeDiag;
        assert.strictEqual(d2.opfsActivations, 1);
        assert.strictEqual(d2.opfsCompleted, 1);
        assert.strictEqual(d2.lastReceiveMode, 'opfs');
        assert.strictEqual(d2.lastStorageMode, 'worker');
        assert.strictEqual(d2.lastTempFileName, received.opfsTempName);
        assert.strictEqual(d2.flowCreditSent, credits.length);
        assert.strictEqual(d2.flowCreditReceived, credits.length);
        assert.strictEqual(d2.lastPersistedOffset, raw64Size);
        assert.strictEqual(d2.lastGrantedOffset, raw64Size);

        await received.releaseTempFile();
        assert.strictEqual(env.rootDir.files.size, 0, 'releaseTempFile 应清理 OPFS 临时文件');
        cases += 1;
    }

    // Case 3: INSECURE_CONTEXT 与 QUOTA_INSUFFICIENT 回退原生 FileDigester 且首片不丢失
    {
        env.OpfsBridge.resetDiagnostics();
        const recvPeer = new Peer(makeFakeServer(), 'peer-fallback');
        recvPeer._startReceiveMeters = () => {};
        recvPeer._sendControlJSON = () => true;
        recvPeer._send = () => {};
        const ch = makeFakeChannel('dc-fb');
        const chunkA = makeDeterministicBuffer(64 * 1024, 0x301);
        const chunkB = makeDeterministicBuffer(64 * 1024, 0x302);

        // 3a: 非安全上下文回退
        env.window.isSecureContext = false;
        try {
            const h1 = {
                type: 'header',
                name: 'insecure.bin',
                mime: 'application/octet-stream',
                size: raw64Size,
                thumb: '',
                transferId: 'tid-fb-insec',
                resumeOffset: 0,
                resumeKey: recvPeer._makeResumeKey({ name: 'insecure.bin', size: raw64Size, lastModified: 1 }),
            };
            recvPeer._onMessage(JSON.stringify(h1), ch);
            recvPeer._onMessage(chunkA.buffer.slice(0), ch);
            recvPeer._onMessage(chunkB.buffer.slice(0), ch);
            const fell1 = await waitUntil(() => env.window.__opfsBridgeDiag.memoryFallbacks === 1, 2000);
            assert.strictEqual(fell1, true, 'INSECURE_CONTEXT 应回退内存链路');

            const d3a = env.window.__opfsBridgeDiag;
            assert.strictEqual(d3a.lastFallbackReason, 'INSECURE_CONTEXT');
            assert.strictEqual(d3a.lastReceiveMode, 'memory');
            assert.ok(recvPeer._digester instanceof FileDigester, '回退后必须换为原生 FileDigester');
            assert.strictEqual(recvPeer._digester.bytesReceived, 128 * 1024, '首片缓冲应无损重放到原生 FileDigester');
            recvPeer._resetTransfer('已取消传输', { retryable: false });
        } finally {
            env.window.isSecureContext = true;
        }

        // 3b: 磁盘配额不足回退
        const prevQuota = env.storageState.quota;
        env.storageState.quota = 48 * 1024 * 1024;
        env.storageState.usage = 16 * 1024 * 1024;
        try {
            const h2 = {
                type: 'header',
                name: 'lowquota.bin',
                mime: 'application/octet-stream',
                size: raw64Size,
                thumb: '',
                transferId: 'tid-fb-quota',
                resumeOffset: 0,
                resumeKey: recvPeer._makeResumeKey({ name: 'lowquota.bin', size: raw64Size, lastModified: 2 }),
            };
            recvPeer._onMessage(JSON.stringify(h2), ch);
            recvPeer._onMessage(chunkA.buffer.slice(0), ch);
            recvPeer._onMessage(chunkB.buffer.slice(0), ch);
            const fell2 = await waitUntil(() => env.window.__opfsBridgeDiag.memoryFallbacks === 2, 2000);
            assert.strictEqual(fell2, true, 'QUOTA_INSUFFICIENT 应回退内存链路');

            const d3b = env.window.__opfsBridgeDiag;
            assert.strictEqual(d3b.lastFallbackReason, 'QUOTA_INSUFFICIENT');
            assert.strictEqual(d3b.lastReceiveMode, 'memory');
            assert.ok(recvPeer._digester instanceof FileDigester);
            assert.strictEqual(recvPeer._digester.bytesReceived, 128 * 1024);
            recvPeer._resetTransfer('已取消传输', { retryable: false });
        } finally {
            env.storageState.quota = prevQuota;
            env.storageState.usage = 16 * 1024 * 1024;
        }
        cases += 1;
    }

    // Case 4: 发送端滑动信用反压拦截/唤醒、进展计时刷新、错配 transferId 过滤与旧对端直通兼容
    {
        env.OpfsBridge.resetDiagnostics();
        const raw256 = makeDeterministicBuffer(256 * 1024, 0x404);
        const raw256Sha = sha256Hex(raw256);

        // 4a: 旧对端不发送任何 flow-credit，发送端直通完成
        {
            const sender = new Peer(makeFakeServer(), 'peer-legacy-send');
            const parts = [];
            let gotBytes = 0;
            const handleOutgoing = (data) => {
                if (typeof data === 'string') return;
                const u8 = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
                parts.push(Buffer.from(u8));
                gotBytes += u8.byteLength;
                if (gotBytes >= raw256.length) {
                    Promise.resolve().then(() => {
                        sender._onMessage(JSON.stringify({ type: 'transfer-complete' }), ch);
                    });
                }
            };
            const ch = makeFakeChannel('dc-legacy', handleOutgoing);
            sender._channel = ch;
            sender._waitForChannelOpenStaged = async () => ch;
            sender._waitForChannelOpen = async () => ch;
            sender._startWatchdog = () => {};
            sender._startSendMeters = () => {};
            sender._notifyTransfer = () => {};
            sender._send = handleOutgoing;
            sender._sendControlJSON = (payload) => {
                if (payload && payload.type === 'resume-query') {
                    Promise.resolve().then(() => {
                        sender._onMessage(JSON.stringify({
                            type: 'resume-ack',
                            transferId: payload.transferId,
                            offset: 0,
                        }), ch);
                    });
                }
                return true;
            };

            await sender._sendFile(makeFakeFile('legacy-256k.bin', raw256));
            const done4a = await waitUntil(() => !sender._busy && gotBytes === raw256.length, 2000);
            assert.strictEqual(done4a, true, '旧对端无 flow-credit 应直通完成');
            assert.strictEqual(sha256Hex(Buffer.concat(parts)), raw256Sha);
            assert.strictEqual(env.window.__opfsBridgeDiag.creditWaits, 0);
            assert.strictEqual(env.window.__opfsBridgeDiag.flowCreditReceived, 0);
        }

        // 4b: 激活信用窗口至 128KiB，触发反压阻塞后由新授信唤醒并刷新进展计时
        {
            env.OpfsBridge.resetDiagnostics();
            const sender = new Peer(makeFakeServer(), 'peer-credit-send');
            let activeTid = '';
            const parts = [];
            let gotBytes = 0;

            const handleOutgoing = (data) => {
                if (typeof data === 'string') {
                    const parsed = JSON.parse(data);
                    if (parsed.type === 'header') {
                        activeTid = parsed.transferId;
                        // 错配 transferId 必须被丢弃
                        sender._onMessage(JSON.stringify({
                            type: 'flow-credit',
                            transferId: 'stale-tid-mismatch',
                            grantedOffset: 64 * 1024,
                            persistedOffset: 0,
                        }), ch);
                        // 有效初始授信仅放行 128 KiB
                        sender._onMessage(JSON.stringify({
                            type: 'flow-credit',
                            transferId: activeTid,
                            grantedOffset: 128 * 1024,
                            persistedOffset: 0,
                        }), ch);
                    }
                    return;
                }
                const u8 = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
                parts.push(Buffer.from(u8));
                gotBytes += u8.byteLength;
            };

            const ch = makeFakeChannel('dc-credit', handleOutgoing);
            sender._channel = ch;
            sender._waitForChannelOpenStaged = async () => ch;
            sender._waitForChannelOpen = async () => ch;
            sender._startWatchdog = () => {};
            sender._startSendMeters = () => {};
            sender._notifyTransfer = () => {};
            sender._send = handleOutgoing;
            sender._sendControlJSON = (payload) => {
                if (payload && payload.type === 'resume-query') {
                    Promise.resolve().then(() => {
                        sender._onMessage(JSON.stringify({
                            type: 'resume-ack',
                            transferId: payload.transferId,
                            offset: 0,
                        }), ch);
                    });
                }
                return true;
            };

            const sendPromise = sender._sendFile(makeFakeFile('credit-256k.bin', raw256));
            const blocked = await waitUntil(() => env.window.__opfsBridgeDiag.creditWaits >= 1, 2000);
            assert.strictEqual(blocked, true, '超信用窗口必须进入 waitForCredit 反压');
            await sleep(30);
            assert.strictEqual(gotBytes, 128 * 1024, '未追加授信前不得超发 128KiB 窗口');
            assert.strictEqual(env.window.__opfsBridgeDiag.flowCreditReceived, 1, '错配 transferId 不应计入授信');

            sender._stallWarned = true;
            sender._lastProgressAt = 1000;
            sender._onMessage(JSON.stringify({
                type: 'flow-credit',
                transferId: activeTid,
                grantedOffset: 256 * 1024,
                persistedOffset: 64 * 1024,
            }), ch);

            assert.strictEqual(sender._stallWarned, false, 'persistedOffset 推进必须清除 _stallWarned');
            assert.ok(sender._lastProgressAt > 1000, 'persistedOffset 推进必须刷新 _lastProgressAt');

            const drained = await waitUntil(() => gotBytes === raw256.length, 2000);
            assert.strictEqual(drained, true, '新授信下发后必须立刻唤醒继续发送');
            sender._onMessage(JSON.stringify({ type: 'transfer-complete' }), ch);
            await sendPromise;
            await waitUntil(() => !sender._busy, 2000);

            assert.strictEqual(sha256Hex(Buffer.concat(parts)), raw256Sha);
            const d4 = env.window.__opfsBridgeDiag;
            assert.strictEqual(d4.flowCreditReceived, 2);
            assert.strictEqual(d4.lastGrantedOffset, 256 * 1024);
            assert.strictEqual(d4.lastPersistedOffset, 64 * 1024);
        }
        cases += 1;
    }

    // Case 5: OPFS 断点续传（freezeForResume 精确裁齐 8MiB、ResumingOpfsGate 同步接片重放、新 transferId flow-credit 与 SHA-256）
    {
        env.rootDir.files.clear();
        env.OpfsBridge.resetDiagnostics();
        const file64 = makeFakeFile('resume-64m.bin', raw64, { lastModified: 1700000123456 });
        const cutBytes = 10 * 1024 * 1024; // 8MiB 已刷盘 + 2MiB 未刷盘尾部
        let leg1Delivered = 0;
        let leg1Cut = false;
        let leg1Tid = '';
        let leg2Tid = '';
        let holdResumeHeader = false;
        let heldHeader2 = null;
        let gateWasMounted = false;
        let stashedDigesterRef = null;
        let resolveLeg1Cut = null;
        const leg1CutPromise = new Promise((r) => { resolveLeg1Cut = r; });

        const { sender, receiver, state } = makeLoopbackPair(env, {
            onSenderToRecv(msg, recvPeer, recvCh) {
                if (typeof msg === 'string') {
                    const parsed = JSON.parse(msg);
                    if (parsed.type === 'header') {
                        if (!leg1Tid) leg1Tid = parsed.transferId;
                        else leg2Tid = parsed.transferId;
                        if (holdResumeHeader && Number(parsed.resumeOffset) > 0) {
                            heldHeader2 = msg;
                            return false;
                        }
                    }
                    return true;
                }
                if (leg1Cut) return false;
                if (heldHeader2 !== null) {
                    // 同步背靠背送入续传 header 与首片，严格压测 ResumingOpfsGate
                    const h = heldHeader2;
                    heldHeader2 = null;
                    holdResumeHeader = false;
                    recvPeer._onMessage(h, recvCh);
                    gateWasMounted = recvPeer._digester !== stashedDigesterRef;
                    recvPeer._onMessage(msg, recvCh);
                    return false;
                }
                const byteLen = msg.byteLength || 0;
                if (leg1Delivered < cutBytes && !leg2Tid) {
                    leg1Delivered += byteLen;
                    if (leg1Delivered >= cutBytes) {
                        leg1Cut = true;
                        recvPeer._onMessage(msg, recvCh);
                        if (resolveLeg1Cut) resolveLeg1Cut();
                        return false;
                    }
                }
                return true;
            },
        });

        let received = null;
        const onRecv = (ev) => { received = ev.detail; };
        Events.on('file-received', onRecv);

        try {
            // 第一段传输：喂满 10MiB 后模拟通道中断
            const leg1Send = sender._sendFile(file64);
            await leg1CutPromise;

            const promoted = await waitUntil(
                () => receiver._digester instanceof env.OpfsStream.OpfsFileDigester,
                3000
            );
            assert.strictEqual(promoted, true, '第一段传输应进入 OpfsFileDigester');
            stashedDigesterRef = receiver._digester;
            await stashedDigesterRef.waitIdle();
            assert.strictEqual(stashedDigesterRef.persistedBytes, 8 * 1024 * 1024);
            assert.strictEqual(stashedDigesterRef.bytesReceived, 10 * 1024 * 1024);

            sender._resetTransfer('模拟中途断链', { retryable: true });
            await leg1Send.catch(() => {});
            await waitUntil(() => !sender._busy, 2000);

            // 第二段传输：切换新通道并保留发送回调、触发 _onResumeQuery -> freezeForResume -> ResumingOpfsGate 续传
            state.switchChannels('dc-s2', 'dc-r2');
            const prevControlCount = state.recvControls.length;
            leg1Cut = false;
            holdResumeHeader = true;

            await sender._sendFile(file64);
            const finished = await waitUntil(() => received !== null && !sender._busy, 15000);
            assert.strictEqual(finished, true, 'OPFS 断点续传未能完传');

            const leg2Controls = state.recvControls.slice(prevControlCount);
            const ack = leg2Controls.find((m) => m && m.type === 'resume-ack');
            assert.ok(ack, '第二段续传必须收到 resume-ack');
            assert.strictEqual(ack.offset, 8 * 1024 * 1024, 'resume-ack 必须精确返回已落盘 8MiB 而非 10MiB');

            assert.strictEqual(gateWasMounted, true, '续传首片到达前必须同步挂载 ResumingOpfsGate');
            assert.ok(leg2Tid && leg2Tid !== leg1Tid, '续传必须生成新 transferId');

            const leg2Credits = leg2Controls.filter((m) => m && m.type === 'flow-credit');
            assert.ok(leg2Credits.length >= 2, '续传后必须按新 transferId 持续推送 flow-credit');
            assert.strictEqual(leg2Credits[0].persistedOffset, 8 * 1024 * 1024);
            assert.strictEqual(leg2Credits[0].grantedOffset, 40 * 1024 * 1024);
            assert.strictEqual(
                leg2Credits.every((c) => c.transferId === leg2Tid),
                true,
                '续传后的全部 flow-credit 必须携带新 transferId'
            );

            const gotBuf = Buffer.from(await received.blob.arrayBuffer());
            assert.strictEqual(sha256Hex(gotBuf), raw64Sha, 'OPFS 断点续传合并结果 SHA-256 必须逐字节一致');

            const d5 = env.window.__opfsBridgeDiag;
            assert.strictEqual(d5.resumeFreezes, 1);
            assert.strictEqual(d5.resumeUnfreezes, 1);
            assert.strictEqual(d5.opfsActivations, 2);
            assert.strictEqual(d5.opfsCompleted, 1);

            await received.releaseTempFile();
            assert.strictEqual(env.rootDir.files.size, 0);
        } finally {
            Events.off('file-received', onRecv);
        }
        cases += 1;
    }

    // Case 6: 写盘途中 QuotaExceededError 优雅复位 + SyncAccessHandle 不可用降级 createWritable 轨道
    {
        // 6a: 磁盘满报错
        env.rootDir.files.clear();
        env.OpfsBridge.resetDiagnostics();
        env.rootDir.state.failWriteAfterBytes = 5 * 1024 * 1024;

        const recvPeer = new Peer(makeFakeServer(), 'peer-diskfull');
        recvPeer._startReceiveMeters = () => {};
        recvPeer._sendControlJSON = () => true;
        recvPeer._send = () => {};
        const ch = makeFakeChannel('dc-diskfull');
        const stateEvents = [];
        const resetEvents = [];
        const notifyEvents = [];
        const onState = (ev) => stateEvents.push(ev.detail);
        const onReset = (ev) => resetEvents.push(ev.detail);
        const onNotify = (ev) => notifyEvents.push(ev.detail);
        Events.on('transfer-state', onState);
        Events.on('transfer-reset', onReset);
        Events.on('notify-user', onNotify);

        try {
            recvPeer._onMessage(JSON.stringify({
                type: 'header',
                name: 'diskfull.bin',
                mime: 'application/octet-stream',
                size: raw64Size,
                thumb: '',
                transferId: 'tid-diskfull',
                resumeOffset: 0,
                resumeKey: recvPeer._makeResumeKey({ name: 'diskfull.bin', size: raw64Size, lastModified: 3 }),
            }), ch);
            const promoted = await waitUntil(
                () => recvPeer._digester instanceof env.OpfsStream.OpfsFileDigester,
                2000
            );
            assert.strictEqual(promoted, true);

            const chunk1m = makeDeterministicBuffer(1024 * 1024, 0x601);
            for (let i = 0; i < 8; i += 1) {
                recvPeer._onMessage(chunk1m.buffer.slice(0), ch);
            }
            const errCaught = await waitUntil(
                () => env.window.__opfsBridgeDiag.writeErrors >= 1 && env.rootDir.files.size === 0,
                3000
            );
            assert.strictEqual(errCaught, true, 'QuotaExceededError 必须记录 writeErrors 并清理半成品临时文件');

            const d6a = env.window.__opfsBridgeDiag;
            assert.strictEqual(d6a.writeErrors, 1);
            assert.ok(d6a.lastError.length > 0, '必须记录 lastError 错误信息');
            assert.strictEqual(env.rootDir.files.size, 0, '写盘失败必须立即清理半成品临时文件');
            assert.strictEqual(recvPeer._digester, null);
            assert.strictEqual(recvPeer._recvCreditTracker == null, true);
            const nonRetryable = stateEvents.some((e) => e && e.retryable === false)
                || resetEvents.some((e) => e && e.retryable === false);
            assert.strictEqual(nonRetryable, true, '磁盘满复位必须标注 retryable=false');
            assert.ok(notifyEvents.length >= 1, '磁盘满应向用户提示');
        } finally {
            Events.off('transfer-state', onState);
            Events.off('transfer-reset', onReset);
            Events.off('notify-user', onNotify);
            env.rootDir.state.failWriteAfterBytes = null;
        }

        // 6b: Worker 不支持 SyncAccessHandle 时自动降级主线程 createWritable 并逐字节一致
        env.rootDir.files.clear();
        env.OpfsBridge.resetDiagnostics();
        env.rootDir.state.supportSyncHandle = false;
        env.rootDir.state.supportWritable = true;

        const { sender } = makeLoopbackPair(env);
        let received = null;
        const onRecv = (ev) => { received = ev.detail; };
        Events.on('file-received', onRecv);
        try {
            await sender._sendFile(makeFakeFile('writable-64m.bin', raw64));
            const ok = await waitUntil(() => received !== null && !sender._busy, 15000);
            assert.strictEqual(ok, true, 'createWritable 降级轨道未能完传');

            assert.strictEqual(received.storageMode, 'writable');
            assert.ok(env.rootDir.stats.writableWrites > 0);
            const gotBuf = Buffer.from(await received.blob.arrayBuffer());
            assert.strictEqual(sha256Hex(gotBuf), raw64Sha, 'createWritable 轨道 SHA-256 必须逐字节一致');

            const d6b = env.window.__opfsBridgeDiag;
            assert.strictEqual(d6b.lastStorageMode, 'writable');
            assert.strictEqual(d6b.lastReceiveMode, 'opfs');
            assert.strictEqual(d6b.opfsCompleted, 1);

            await received.releaseTempFile();
            assert.strictEqual(env.rootDir.files.size, 0);
        } finally {
            Events.off('file-received', onRecv);
            env.rootDir.state.supportSyncHandle = true;
        }
        cases += 1;
    }

    // Case 7: ReceiveDialog 完传临时文件分流（保存保留、忽略即删、捕获监听仅绑一次）+ 中途取消即删
    {
        env.rootDir.files.clear();
        env.OpfsBridge.resetDiagnostics();
        env.dom.mountFreshReceiveDialog();
        env.dom.autoDownloadEl.checked = true;
        const dialog = new ReceiveDialog();

        function makeOpfsProxyFile(tempName, displayName) {
            const payload = makeDeterministicBuffer(4096, 0x701);
            env.rootDir.files.set(tempName, { buf: payload, size: payload.length, locked: false });
            const blob = new Blob([payload], { type: 'application/octet-stream' });
            blob.name = displayName;
            return {
                name: displayName,
                mime: 'application/octet-stream',
                size: payload.length,
                blob,
                thumb: '',
                storageMode: 'worker',
                opfsTempName: tempName,
                async releaseTempFile() {
                    if (env.rootDir.files.has(tempName)) {
                        await env.rootDir.removeEntry(tempName);
                    }
                },
            };
        }

        // 7a: 点击 #download 保存 -> 绝不调用 releaseTempFile，保留临时文件供浏览器读盘
        const fSave1 = makeOpfsProxyFile('ssc-rx-save1-1.part', 'saved-1.bin');
        dialog._displayFile(fSave1);
        env.dom.downloadEl.click();
        await sleep(20);
        assert.strictEqual(env.rootDir.files.has('ssc-rx-save1-1.part'), true, '点击保存后不得删除 OPFS 临时文件');
        assert.strictEqual(env.window.__opfsBridgeDiag.tempFilesRetainedForSave, 1);
        assert.strictEqual(env.window.__opfsBridgeDiag.tempFilesReleasedOnIgnore, 0);

        // 7b: 点击忽略按钮 -> 立即调用 releaseTempFile 删除临时文件
        const fIgnore = makeOpfsProxyFile('ssc-rx-ign1-2.part', 'ignored.bin');
        dialog._displayFile(fIgnore);
        env.dom.ignoreBtnEl.click();
        await sleep(20);
        assert.strictEqual(env.rootDir.files.has('ssc-rx-ign1-2.part'), false, '点击忽略必须立即删除 OPFS 临时文件');
        assert.strictEqual(env.window.__opfsBridgeDiag.tempFilesRetainedForSave, 1);
        assert.strictEqual(env.window.__opfsBridgeDiag.tempFilesReleasedOnIgnore, 1);

        // 7c: 同一 ReceiveDialog 再次点击保存 -> 计数仅 +1，验证捕获监听仅绑定一次且标志复位
        const fSave2 = makeOpfsProxyFile('ssc-rx-save2-3.part', 'saved-2.bin');
        dialog._displayFile(fSave2);
        env.dom.downloadEl.click();
        await sleep(20);
        assert.strictEqual(env.rootDir.files.has('ssc-rx-save2-3.part'), true);
        assert.strictEqual(env.window.__opfsBridgeDiag.tempFilesRetainedForSave, 2);
        assert.strictEqual(env.window.__opfsBridgeDiag.tempFilesReleasedOnIgnore, 1);

        // 7d: 传输中途取消/复位立即删除在写临时文件
        env.rootDir.files.clear();
        const recvPeer = new Peer(makeFakeServer(), 'peer-cancel');
        recvPeer._startReceiveMeters = () => {};
        recvPeer._sendControlJSON = () => true;
        recvPeer._send = () => {};
        const ch = makeFakeChannel('dc-cancel');
        recvPeer._onMessage(JSON.stringify({
            type: 'header',
            name: 'cancel-mid.bin',
            mime: 'application/octet-stream',
            size: raw64Size,
            thumb: '',
            transferId: 'tid-cancel-mid',
            resumeOffset: 0,
            resumeKey: recvPeer._makeResumeKey({ name: 'cancel-mid.bin', size: raw64Size, lastModified: 4 }),
        }), ch);
        const promoted = await waitUntil(() => recvPeer._digester instanceof env.OpfsStream.OpfsFileDigester, 2000);
        assert.strictEqual(promoted, true);
        const digesterRef = recvPeer._digester;
        const block4m = makeDeterministicBuffer(4 * 1024 * 1024, 0x709);
        recvPeer._onMessage(block4m.buffer.slice(0), ch);
        await digesterRef.waitIdle();
        assert.strictEqual(env.rootDir.files.size, 1, '取消前应已创建临时文件');
        recvPeer._resetTransfer('已取消传输', { retryable: false });
        await digesterRef.waitIdle();
        const removedOnCancel = await waitUntil(() => env.rootDir.files.size === 0, 2000);
        assert.strictEqual(removedOnCancel, true, '中途取消必须立即删除在写 OPFS 临时文件');
        cases += 1;
    }

    // Case 8: _resetTransfer / _finishTransfer / RTCPeer.prototype.close 信用控制器 abort 与引用清理
    {
        function attachActiveCredit(peer) {
            const ctrl = env.OpfsStream.createSendCreditController({
                windowBytes: 4 * 1024 * 1024,
                waitTimeoutMs: 5000,
            });
            ctrl.onCredit(4 * 1024 * 1024, 0);
            peer._sendCreditCtrl = ctrl;
            peer._recvCreditTracker = env.OpfsStream.createReceiveCreditTracker({
                windowBytes: 32 * 1024 * 1024,
                stepBytes: 4 * 1024 * 1024,
                totalSize: raw64Size,
            });
            return ctrl.waitForCredit(8 * 1024 * 1024, 5000);
        }

        // 8a: Peer.prototype._resetTransfer
        const p1 = new Peer(makeFakeServer(), 'peer-life-reset');
        const wait1 = attachActiveCredit(p1);
        p1._resetTransfer('测试复位');
        assert.strictEqual(await wait1, false, '_resetTransfer 必须立刻 abort 阻塞中的信用等待者');
        assert.strictEqual(p1._sendCreditCtrl == null, true);
        assert.strictEqual(p1._recvCreditTracker == null, true);

        // 8b: Peer.prototype._finishTransfer
        const p2 = new Peer(makeFakeServer(), 'peer-life-finish');
        const wait2 = attachActiveCredit(p2);
        p2._finishTransfer();
        assert.strictEqual(await wait2, false, '_finishTransfer 必须立刻 abort 信用控制器');
        assert.strictEqual(p2._sendCreditCtrl == null, true);
        assert.strictEqual(p2._recvCreditTracker == null, true);

        // 8c: RTCPeer.prototype.close（传空 peerId 触发 Peer 构造初始化但不建 RTCPeerConnection）
        const p3 = new RTCPeer(makeFakeServer(), '');
        p3._peerId = 'peer-life-close';
        p3._destroyed = false;
        const wait3 = attachActiveCredit(p3);
        p3.close();
        assert.strictEqual(await wait3, false, 'RTCPeer.prototype.close 必须立刻 abort 信用控制器');
        assert.strictEqual(p3._sendCreditCtrl == null, true);
        assert.strictEqual(p3._recvCreditTracker == null, true);
        cases += 1;
    }

    console.log('OPFS_BRIDGE_UNIT_PASS cases=' + cases);
}

runTests().then(() => {
    process.exit(0);
}).catch((err) => {
    console.error('OPFS_BRIDGE_UNIT_FAIL: ' + (err && err.stack ? err.stack : err));
    process.exit(1);
});
