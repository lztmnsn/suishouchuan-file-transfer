/*
 * UI-057 进度圈清零单测：用 vm 沙箱直接加载真实 client/scripts/ui.js 的 PeerUI，
 * 覆盖完成补发 1.0、断连 reset、迟到进度不回画、第二轮恢复、未 begin 直达、乱序压力、双 peer 隔离。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

function createFakeEl(tag) {
    const attrs = new Map();
    const classes = new Set();
    const props = new Map();
    const el = {
        tagName: String(tag || 'div').toUpperCase(),
        id: '', innerHTML: '', textContent: '', title: '', hidden: false, ui: null,
        classList: {
            add: c => classes.add(c),
            remove: c => classes.delete(c),
            contains: c => classes.has(c),
            toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
        },
        style: {
            setProperty: (k, v) => props.set(k, v),
            getPropertyValue: k => props.get(k) || '',
            cssText: '',
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: k => attrs.delete(k),
        getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
        hasAttribute: k => attrs.has(k),
        querySelector: sel => createFakeEl(sel),
        querySelectorAll: () => [],
        addEventListener: () => {},
        appendChild: () => {},
        remove: () => {},
        focus: () => {},
        select: () => {},
        _attrs: attrs,
        _props: props,
    };
    return el;
}

function loadRealPeerUI() {
    const listeners = new Map();
    const events = {
        on: (ev, fn) => {
            if (!listeners.has(ev)) listeners.set(ev, []);
            listeners.get(ev).push(fn);
        },
        fire: (ev, detail) => (listeners.get(ev) || []).forEach(fn => fn({ detail })),
    };
    const doc = {
        getElementById: () => createFakeEl(),
        body: Object.assign(createFakeEl(), { querySelector: () => createFakeEl(), querySelectorAll: () => [] }),
        createElement: tag => createFakeEl(tag),
        addEventListener: () => {},
        querySelector: () => createFakeEl(),
        querySelectorAll: () => [],
    };
    const _timers = new Set();
    const safeSetTimeout = (fn, ms, ...args) => {
        const t = setTimeout(fn, ms, ...args);
        if (t && typeof t.unref === 'function') t.unref();
        _timers.add(t);
        return t;
    };
    const safeSetInterval = (fn, ms, ...args) => {
        const t = setInterval(fn, ms, ...args);
        if (t && typeof t.unref === 'function') t.unref();
        _timers.add(t);
        return t;
    };
    const sandbox = {
        console,
        setTimeout: safeSetTimeout, clearTimeout, setInterval: safeSetInterval, clearInterval,
        requestAnimationFrame: () => 0,
        cancelAnimationFrame: () => 0,
        navigator: { userAgent: '' },
        ServerConnection: function ServerConnection() {},
        PeersManager: function PeersManager() { this.addPeer = () => {}; this.removePeer = () => {}; },
        QrScanner: function QrScanner() {},
        document: doc,
        window: {
            location: { host: 'localhost', protocol: 'http:', href: 'http://localhost/' },
            MSStream: false,
            isSecureContext: true,
            addEventListener: () => {},
        },
        Events: events,
    };
    sandbox.window.document = doc;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    const code = fs.readFileSync(path.join(__dirname, '..', 'client', 'scripts', 'ui.js'), 'utf8');
    vm.runInContext(code + '\n;globalThis.__PeerUI = (typeof PeerUI !== "undefined") ? PeerUI : null;',
        sandbox, { filename: 'client/scripts/ui.js' });
    assert.ok(sandbox.__PeerUI, '未能从真实 ui.js 加载 PeerUI');
    return sandbox.__PeerUI;
}

const PeerUI = loadRealPeerUI();

function newPeer(id) {
    return new PeerUI({ id: id || 'p1', name: { displayName: '手机 1', deviceName: 'x' }, rtcSupported: true });
}

const p = newPeer('p1');

// 1) 0.92 → 1.0 → 迟到 0.98 不回画
p.beginTransferVisual();
p.setProgress(0.92);
assert.strictEqual(p.$el.hasAttribute('transfer'), true, '图1中途应显示进度圈');
p.setProgress(1);
assert.strictEqual(p.$el.hasAttribute('transfer'), false, '图1完成应移除 transfer');
assert.strictEqual(p.$progress.style.getPropertyValue('--progress'), 'rotate(0deg)', '图1完成应复位圆环');
assert.strictEqual(p.$progress.classList.contains('over50'), false, '图1完成应移除 over50');
p.setProgress(0.98);
assert.strictEqual(p.$el.hasAttribute('transfer'), false, '迟到进度不得把圈画回');

// 2) 第二轮 begin → 0.3 → 1.0
p.beginTransferVisual();
p.setProgress(0.3);
assert.strictEqual(p.$el.hasAttribute('transfer'), true, '图2应重新显示进度圈');
p.setProgress(1);
assert.strictEqual(p.$el.hasAttribute('transfer'), false, '图2完成应移除 transfer');
assert.strictEqual(p.$progress.classList.contains('over50'), false, '图2完成应移除 over50');

// 3) 单包小文件直达 1.0 不残留
p.beginTransferVisual();
p.setProgress(1);
assert.strictEqual(p.$el.hasAttribute('transfer'), false, '单包完成不得残留');

// 4) 0.4 → reset → 新一轮 0.5 → 1.0
p.beginTransferVisual();
p.setProgress(0.4);
p.setProgress(0, { reset: true });
assert.strictEqual(p.$el.hasAttribute('transfer'), false, 'reset 应移除 transfer');
assert.strictEqual(p.$progress.classList.contains('over50'), false, 'reset 应移除 over50');
assert.strictEqual(p.$progress.style.getPropertyValue('--progress'), 'rotate(0deg)', 'reset 应复位圆环');
p.beginTransferVisual();
p.setProgress(0.5);
assert.strictEqual(p.$el.hasAttribute('transfer'), true, 'reset 后新一轮应恢复显示');
p.setProgress(1);
assert.strictEqual(p.$el.hasAttribute('transfer'), false, '新一轮完成应移除 transfer');

// 5) 首轮未 begin 直接来 0.5 不被误吞
const q = newPeer('p2');
q.setProgress(0.5);
assert.strictEqual(q.$el.hasAttribute('transfer'), true, '未 begin 的首次进度也应显示');

// 6) 连续 20 次乱序压力无残留
const r = newPeer('p3');
r.beginTransferVisual();
for (let i = 0; i < 20; i += 1) {
    r.setProgress(i % 2 === 0 ? 0.97 : 0.12);
}
r.setProgress(1);
assert.strictEqual(r.$el.hasAttribute('transfer'), false, '压力序列结束不得残留');
r.setProgress(0.99);
assert.strictEqual(r.$el.hasAttribute('transfer'), false, '压力序列迟到进度不得回画');

// 7) 另一 peer 的完成/复位不影响本 peer
const s1 = newPeer('p4');
const s2 = newPeer('p5');
s1.beginTransferVisual();
s1.setProgress(0.6);
s2.setProgress(1);
s2.setProgress(0, { reset: true });
assert.strictEqual(s1.$el.hasAttribute('transfer'), true, '另一 peer 的完成不得清掉本 peer 的圈');

console.log('PROGRESS_RESET_UNIT_PASS (real ui.js loaded)');
