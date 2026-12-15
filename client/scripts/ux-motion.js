/*
 * 随手传（Suishouchuan）OPT-1 视觉动效与交互引擎
 * 职责：
 *   1. 四态联动高分屏背景波浪画布（idle / connected / transferring / complete），
 *      连接后保持连续动画（UI-089），后台节能暂停，适配 prefers-reduced-motion；
 *   2. 暗/亮主题切换与持久化（自动跟随系统 + 手动切换按钮）；
 *   3. #transferForegroundHint 多视口零遮挡动态几何定位与移动端操作提示校准；
 *   4. 全屏文件拖拽磁吸高亮落区（单设备支持任意区域松手即发，不与 x-peer 重复触发）。
 */
(function () {
    'use strict';

    const THEME_KEY = 'suishouchuan_theme';
    const mediaDark = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    const mediaReduced = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

    function isDarkTheme() {
        const forced = document.documentElement.dataset.theme;
        if (forced === 'dark') return true;
        if (forced === 'light') return false;
        return !!(mediaDark && mediaDark.matches);
    }

    function applyTheme(mode, persist) {
        const root = document.documentElement;
        if (mode === 'dark' || mode === 'light') {
            root.dataset.theme = mode;
            if (persist) {
                try { localStorage.setItem(THEME_KEY, mode); } catch (e) {}
            }
        } else {
            delete root.dataset.theme;
            if (persist) {
                try { localStorage.removeItem(THEME_KEY); } catch (e) {}
            }
        }
        const dark = isDarkTheme();
        const metaTheme = document.querySelector('meta[name="theme-color"]');
        if (metaTheme) metaTheme.setAttribute('content', dark ? '#0b1120' : '#2563eb');
        const btn = document.getElementById('btnThemeToggle');
        if (btn) {
            const useEl = btn.querySelector('svg use');
            if (useEl) useEl.setAttribute('xlink:href', dark ? '#theme-sun' : '#theme-moon');
            const label = dark ? '切换为浅色主题' : '切换为深色主题';
            btn.title = label;
            btn.setAttribute('aria-label', label);
            btn.dataset.activeTheme = dark ? 'dark' : 'light';
        }
    }

    function initThemeToggle() {
        let saved = null;
        try { saved = localStorage.getItem(THEME_KEY); } catch (e) {}
        if (saved === 'dark' || saved === 'light') {
            applyTheme(saved, false);
        } else {
            applyTheme(null, false);
        }
        const btn = document.getElementById('btnThemeToggle');
        if (btn) {
            btn.addEventListener('click', () => {
                applyTheme(isDarkTheme() ? 'light' : 'dark', true);
            });
        }
        if (mediaDark && typeof mediaDark.addEventListener === 'function') {
            mediaDark.addEventListener('change', () => {
                if (!document.documentElement.dataset.theme) {
                    applyTheme(null, false);
                }
            });
        }
    }

    /* ===== 2. 四态高分屏波浪背景引擎 ===== */

    const PALETTES = {
        light: {
            idle: { r: 59, g: 130, b: 246, alpha: 0.14, glow: 0.11, speed: 0.45 },
            connected: { r: 14, g: 165, b: 233, alpha: 0.18, glow: 0.15, speed: 0.65 },
            transferring: { r: 6, g: 182, b: 212, alpha: 0.25, glow: 0.2, speed: 1.35 },
            complete: { r: 16, g: 185, b: 129, alpha: 0.24, glow: 0.18, speed: 0.9 },
        },
        dark: {
            idle: { r: 96, g: 165, b: 250, alpha: 0.16, glow: 0.14, speed: 0.45 },
            connected: { r: 56, g: 189, b: 248, alpha: 0.22, glow: 0.19, speed: 0.65 },
            transferring: { r: 34, g: 211, b: 238, alpha: 0.29, glow: 0.24, speed: 1.35 },
            complete: { r: 52, g: 211, b: 153, alpha: 0.28, glow: 0.22, speed: 0.9 },
        },
    };

    class WaveEngine {
        constructor() {
            this.canvas = null;
            this.ctx = null;
            this.w = 0;
            this.h = 0;
            this.dpr = 1;
            this.x0 = 0;
            this.y0 = 0;
            this.dw = 90;
            this.step = 0;
            this.arcAngle = 0;
            this.rafId = 0;
            this.running = false;
            this.frameCount = 0;
            this.state = 'idle';
            this.speedBoost = 0;
            this.targetBoost = 0;
            this.completeTimer = null;
            this.pulses = [];
            this.cur = { r: 59, g: 130, b: 246, alpha: 0.14, glow: 0.11, speed: 0.45 };
        }

        mount() {
            // 停用并清理 ui.js 的旧灰阶画布，避免双 rAF 叠加
            if (typeof window.animateBackground === 'function') {
                try { window.animateBackground(false); } catch (e) {}
            }
            document.querySelectorAll('body > canvas').forEach(node => {
                if (node.id !== 'uxWaveCanvas') {
                    node.width = 1;
                    node.height = 1;
                    node.remove();
                }
            });
            window.onresize = null;

            let canvas = document.getElementById('uxWaveCanvas');
            if (!canvas) {
                canvas = document.createElement('canvas');
                canvas.id = 'uxWaveCanvas';
                canvas.setAttribute('aria-hidden', 'true');
                document.body.insertBefore(canvas, document.body.firstChild);
            }
            this.canvas = canvas;
            this.ctx = canvas.getContext('2d');

            // 兼容外部调用 animateBackground（遵循 UI-089：不因参数 false 停止连后波浪）
            window.animateBackground = (on) => {
                if (on !== false && !this.running) this.start();
            };

            this.resize();
            window.addEventListener('resize', () => this.resize());
            window.addEventListener('orientationchange', () => setTimeout(() => this.resize(), 120));
            document.addEventListener('visibilitychange', () => {
                if (document.hidden) {
                    this.pause();
                } else {
                    this.start();
                }
            });
            if (mediaReduced && typeof mediaReduced.addEventListener === 'function') {
                mediaReduced.addEventListener('change', () => {
                    if (this.isReducedMotion()) {
                        this.pause();
                        this.drawFrame(0);
                    } else {
                        this.start();
                    }
                });
            }

            this.syncPeerState();
            this.start();
        }

        isReducedMotion() {
            return !!(mediaReduced && mediaReduced.matches);
        }

        resize() {
            if (!this.canvas || !this.ctx) return;
            this.w = Math.max(1, window.innerWidth);
            this.h = Math.max(1, window.innerHeight);
            this.dpr = Math.min(window.devicePixelRatio || 1, 2);
            this.canvas.width = Math.round(this.w * this.dpr);
            this.canvas.height = Math.round(this.h * this.dpr);
            this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

            const logo = document.querySelector('footer .logo');
            if (logo) {
                const rect = logo.getBoundingClientRect();
                if (rect.width > 0 && rect.height > 0) {
                    this.x0 = rect.left + rect.width / 2;
                    this.y0 = rect.top + rect.height / 2;
                } else {
                    this.x0 = this.w / 2;
                    this.y0 = this.h - (this.h > 800 ? 116 : (this.h > 380 ? 96 : 64));
                }
            } else {
                this.x0 = this.w / 2;
                this.y0 = this.h - 96;
            }
            this.dw = Math.max(this.w, this.h, 960) / 11.5;
            if (this.isReducedMotion()) {
                this.drawFrame(0);
            }
        }

        setState(nextState) {
            if (nextState !== 'complete' && this.completeTimer) {
                clearTimeout(this.completeTimer);
                this.completeTimer = null;
            }
            this.state = nextState;
            if (nextState !== 'transferring') {
                this.targetBoost = 0;
            }
            if (nextState === 'complete') {
                this.spawnPulse('complete');
                setTimeout(() => this.spawnPulse('complete'), 260);
                this.completeTimer = setTimeout(() => {
                    this.completeTimer = null;
                    if (this.state === 'complete') {
                        this.syncPeerState();
                    }
                }, 1450);
            }
            if (this.isReducedMotion()) {
                this.drawFrame(0);
            }
        }

        syncPeerState() {
            if (this.state === 'transferring') return;
            const count = document.querySelectorAll('x-peer').length;
            this.state = count > 0 ? 'connected' : 'idle';
            if (this.isReducedMotion()) this.drawFrame(0);
        }

        setThroughput(bps) {
            const mbps = Math.max(0, Number(bps || 0)) / (1024 * 1024);
            this.targetBoost = Math.min(1.0, mbps / 12);
        }

        spawnPulse(kind) {
            if (this.isReducedMotion()) return;
            this.pulses.push({
                radius: 26,
                maxRadius: Math.max(this.w, this.h) * 0.92,
                speed: kind === 'complete' ? 5.2 : 3.6,
                kind: kind || 'join',
            });
            if (this.pulses.length > 5) this.pulses.shift();
        }

        start() {
            if (this.isReducedMotion()) {
                this.running = false;
                this.drawFrame(0);
                return;
            }
            if (this.running || document.hidden) return;
            this.running = true;
            const tick = () => {
                if (!this.running || document.hidden || this.isReducedMotion()) {
                    this.running = false;
                    return;
                }
                this.drawFrame(1);
                this.frameCount += 1;
                this.rafId = requestAnimationFrame(tick);
            };
            this.rafId = requestAnimationFrame(tick);
        }

        pause() {
            this.running = false;
            if (this.rafId) {
                cancelAnimationFrame(this.rafId);
                this.rafId = 0;
            }
        }

        drawFrame(advance) {
            const ctx = this.ctx;
            if (!ctx) return;

            const themeKey = isDarkTheme() ? 'dark' : 'light';
            const target = PALETTES[themeKey][this.state] || PALETTES[themeKey].idle;
            const k = advance ? 0.06 : 1;
            this.cur.r += (target.r - this.cur.r) * k;
            this.cur.g += (target.g - this.cur.g) * k;
            this.cur.b += (target.b - this.cur.b) * k;
            this.cur.alpha += (target.alpha - this.cur.alpha) * k;
            this.cur.glow += (target.glow - this.cur.glow) * k;
            this.cur.speed += (target.speed - this.cur.speed) * k;
            this.speedBoost += (this.targetBoost - this.speedBoost) * 0.08;

            const r = Math.round(this.cur.r);
            const g = Math.round(this.cur.g);
            const b = Math.round(this.cur.b);
            const maxSpan = Math.max(this.w, this.h) * 1.05;

            ctx.clearRect(0, 0, this.w, this.h);

            // 1) 柔和极光中心光晕
            const glowRadius = Math.min(this.w, this.h) * 0.62;
            const grad = ctx.createRadialGradient(this.x0, this.y0, 8, this.x0, this.y0, glowRadius);
            grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${this.cur.glow.toFixed(3)})`);
            grad.addColorStop(0.55, `rgba(${r}, ${g}, ${b}, ${(this.cur.glow * 0.35).toFixed(3)})`);
            grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
            ctx.fillStyle = grad;
            ctx.fillRect(0, 0, this.w, this.h);

            // 2) 同心扩展声呐波纹
            const ringCount = 9;
            const offset = this.step % this.dw;
            for (let i = 0; i < ringCount; i += 1) {
                const radius = this.dw * i + offset;
                if (radius <= 2) continue;
                const fade = Math.max(0, 1 - radius / maxSpan);
                const alpha = this.cur.alpha * fade * (0.45 + 0.55 * fade);
                if (alpha <= 0.004) continue;
                ctx.beginPath();
                ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
                ctx.lineWidth = this.state === 'transferring' ? 2.1 : 1.65;
                ctx.arc(this.x0, this.y0, radius, 0, Math.PI * 2);
                ctx.stroke();

                // 传输态：在中段圆环叠加流动能量弧段
                if (this.state === 'transferring' && i >= 1 && i <= 4) {
                    const segStart = this.arcAngle * (i % 2 === 0 ? 1 : -0.85) + i * 1.4;
                    ctx.beginPath();
                    ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${(alpha * 2.1).toFixed(3)})`;
                    ctx.lineWidth = 2.8;
                    ctx.arc(this.x0, this.y0, radius, segStart, segStart + 0.55);
                    ctx.stroke();
                }
            }

            // 3) 建连光环 / 完成庆贺冲击涟漪
            if (this.pulses.length > 0) {
                const nextPulses = [];
                for (let i = 0; i < this.pulses.length; i += 1) {
                    const p = this.pulses[i];
                    const progress = p.radius / p.maxRadius;
                    const alpha = Math.max(0, (1 - progress) * (p.kind === 'complete' ? 0.52 : 0.36));
                    if (alpha > 0.008) {
                        const color = p.kind === 'complete' ? '16, 185, 129' : '56, 189, 248';
                        ctx.beginPath();
                        ctx.strokeStyle = `rgba(${color}, ${alpha.toFixed(3)})`;
                        ctx.lineWidth = p.kind === 'complete' ? 3.2 : 2.4;
                        ctx.arc(this.x0, this.y0, p.radius, 0, Math.PI * 2);
                        ctx.stroke();
                    }
                    if (advance) p.radius += p.speed;
                    if (p.radius < p.maxRadius) nextPulses.push(p);
                }
                this.pulses = nextPulses;
            }

            if (advance) {
                const delta = this.cur.speed + (this.state === 'transferring' ? this.speedBoost * 0.95 : 0);
                this.step = (this.step + delta) % (this.dw * 1000);
                this.arcAngle += 0.018 + this.speedBoost * 0.02;
            }
        }
    }

    /* ===== 3. #transferForegroundHint 多视口零遮挡动态布局引擎 ===== */

    function visibleRect(el) {
        if (!el || el.hidden) return null;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return null;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return r;
    }

    function positionForegroundHint() {
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        const roomRect = visibleRect(document.getElementById('roomBar'));
        const rejoinRect = visibleRect(document.getElementById('rejoinBanner'));
        const browserHintRect = visibleRect(document.getElementById('browserHint'));
        let topSafeBottom = 16;
        [roomRect, rejoinRect, browserHintRect].forEach(r => {
            if (r) topSafeBottom = Math.max(topSafeBottom, r.bottom);
        });

        // 校准移动端 x-instructions，避免与折行 .room-bar 重叠
        const inst = document.querySelector('x-instructions');
        if (inst) {
            if (vw <= 640) {
                inst.style.top = Math.round(topSafeBottom + 10) + 'px';
            } else {
                inst.style.top = '';
            }
        }

        const hint = document.getElementById('transferForegroundHint');
        if (!hint || hint.hidden) return;

        const barRect = visibleRect(document.getElementById('transferBar'));
        const barTop = barRect ? barRect.top : vh - 16;

        const peerNodes = Array.from(document.querySelectorAll('x-peer'));
        let peersTop = vh * 0.42;
        let peersBottom = vh * 0.58;
        const peerRects = peerNodes.map(visibleRect).filter(Boolean);
        if (peerRects.length > 0) {
            peersTop = Math.min(...peerRects.map(r => r.top));
            peersBottom = Math.max(...peerRects.map(r => r.bottom));
        }

        const hintRect = hint.getBoundingClientRect();
        const hintH = Math.max(32, Math.ceil(hintRect.height || 40));

        // 优先放置：设备图标正下方与底部传输条之间的安全居中带（视觉居中且零遮挡设备图标）
        const belowMin = Math.ceil(peersBottom + 12);
        const belowMax = Math.floor(barTop - hintH - 12);
        let chosenTop = null;
        let placement = 'below-peers';

        if (belowMin <= belowMax) {
            const slack = belowMax - belowMin;
            chosenTop = Math.min(belowMax, Math.round(belowMin + Math.min(26, slack * 0.35)));
        } else {
            // 次选（多排设备或超短横屏）：顶部房间栏下方与设备图标上方之间的安全间隙
            const aboveMin = Math.ceil(topSafeBottom + 10);
            const aboveMax = Math.floor(peersTop - hintH - 12);
            if (aboveMin <= aboveMax) {
                chosenTop = Math.round((aboveMin + aboveMax) / 2);
                placement = 'above-peers';
            } else {
                // 极端兜底：严格限制在顶部栏与底部条内部
                const safeMin = Math.max(8, Math.ceil(topSafeBottom + 6));
                const safeMax = Math.max(safeMin, Math.floor(barTop - hintH - 8));
                chosenTop = Math.min(safeMax, Math.max(safeMin, Math.round(vh * 0.5 - hintH / 2)));
                placement = 'clamped';
            }
        }

        hint.style.top = chosenTop + 'px';
        hint.dataset.placement = placement;
    }

    let layoutTimer = 0;
    function scheduleHintLayout() {
        if (layoutTimer) cancelAnimationFrame(layoutTimer);
        layoutTimer = requestAnimationFrame(() => {
            layoutTimer = 0;
            positionForegroundHint();
        });
    }

    /* ===== 4. 全屏文件拖拽磁吸落区 ===== */

    function initMagneticDropOverlay() {
        const overlay = document.getElementById('dropOverlay');
        const titleEl = document.getElementById('dropOverlayTitle');
        const subEl = document.getElementById('dropOverlaySub');
        if (!overlay) return;

        let dragDepth = 0;

        function hasFilePayload(e) {
            const dt = e && e.dataTransfer;
            if (!dt) return false;
            if (dt.types && Array.from(dt.types).includes('Files')) return true;
            return !!(dt.files && dt.files.length > 0);
        }

        function refreshOverlayCopy() {
            const peers = Array.from(document.querySelectorAll('x-peer'));
            if (peers.length === 0) {
                if (titleEl) titleEl.textContent = '暂无可接收设备';
                if (subEl) subEl.textContent = '请在另一台设备打开随手传或加入同一房间';
            } else if (peers.length === 1) {
                const nameNode = peers[0].querySelector('.name');
                const peerName = (nameNode && nameNode.textContent.trim()) || '在线设备';
                if (titleEl) titleEl.textContent = '松开鼠标，立即发送到「' + peerName + '」';
                if (subEl) subEl.textContent = '支持多文件同时拖入页面任意位置';
            } else {
                if (titleEl) titleEl.textContent = '请将文件拖放到目标设备图标上';
                if (subEl) subEl.textContent = '当前共有 ' + peers.length + ' 台在线设备';
            }
        }

        function showOverlay() {
            refreshOverlayCopy();
            overlay.classList.add('active');
            document.body.classList.add('ux-dragging');
        }

        function hideOverlay() {
            dragDepth = 0;
            overlay.classList.remove('active');
            document.body.classList.remove('ux-dragging');
        }

        window.addEventListener('dragenter', e => {
            if (!hasFilePayload(e)) return;
            dragDepth += 1;
            showOverlay();
        });

        window.addEventListener('dragover', e => {
            if (!hasFilePayload(e)) return;
            e.preventDefault();
            if (!overlay.classList.contains('active')) showOverlay();
        });

        window.addEventListener('dragleave', e => {
            if (dragDepth > 0) dragDepth -= 1;
            if (dragDepth <= 0 || (e.clientX <= 0 && e.clientY <= 0)) {
                hideOverlay();
            }
        });

        window.addEventListener('dragend', hideOverlay);
        window.addEventListener('blur', hideOverlay);

        window.addEventListener('drop', e => {
            const hitPeer = e.target && typeof e.target.closest === 'function' && e.target.closest('x-peer');
            const files = e.dataTransfer && e.dataTransfer.files;
            hideOverlay();
            if (hitPeer) return; // 已由 PeerUI._onDrop 处理，避免重复发送
            if (!files || !files.length) return;
            e.preventDefault();
            const peers = document.querySelectorAll('x-peer');
            if (peers.length === 1 && typeof Events !== 'undefined') {
                Events.fire('files-selected', {
                    files: files,
                    to: peers[0].id,
                });
            } else if (peers.length > 1 && typeof Events !== 'undefined') {
                Events.fire('notify-user', '当前有多台设备，请把文件直接拖到目标设备图标上');
            } else if (typeof Events !== 'undefined') {
                Events.fire('notify-user', '当前没有在线设备，请先在另一台设备打开随手传');
            }
        });
    }

    /* ===== 5. 统一启动与事件总线联动 ===== */

    const engine = new WaveEngine();

    function bindEvents() {
        if (typeof Events === 'undefined') return;

        Events.on('peer-joined', () => {
            setTimeout(() => {
                if (engine.state !== 'transferring') engine.setState('connected');
                engine.spawnPulse('join');
                scheduleHintLayout();
            }, 0);
        });

        ['peers', 'room-peers-sync', 'peer-left'].forEach(evName => {
            Events.on(evName, () => {
                setTimeout(() => {
                    engine.syncPeerState();
                    scheduleHintLayout();
                }, 0);
            });
        });

        Events.on('transfer-state', e => {
            const detail = (e && e.detail) || {};
            if (detail.state === 'sending' || detail.state === 'receiving') {
                document.body.dataset.transferActive = '1';
                engine.setState('transferring');
                scheduleHintLayout();
                setTimeout(scheduleHintLayout, 120);
            } else if (detail.state === 'idle') {
                const wasTransferring = engine.state === 'transferring';
                delete document.body.dataset.transferActive;
                if (wasTransferring && !detail.retryable) {
                    engine.setState('complete');
                } else {
                    engine.syncPeerState();
                }
                scheduleHintLayout();
            }
        });

        Events.on('transfer-progress', e => {
            const detail = (e && e.detail) || {};
            if (engine.state !== 'transferring') engine.setState('transferring');
            engine.setThroughput(detail.bps || 0);
        });

        Events.on('file-received', () => {
            engine.setState('complete');
        });

        Events.on('transfer-reset', () => {
            delete document.body.dataset.transferActive;
            engine.syncPeerState();
            scheduleHintLayout();
        });
    }

    function observeLayout() {
        if (typeof MutationObserver === 'undefined') return;
        const observer = new MutationObserver(() => scheduleHintLayout());
        const hint = document.getElementById('transferForegroundHint');
        const bar = document.getElementById('transferBar');
        const peers = document.querySelector('x-peers');
        const roomBar = document.getElementById('roomBar');
        if (hint) observer.observe(hint, { attributes: true, attributeFilter: ['hidden'] });
        if (bar) observer.observe(bar, { attributes: true, attributeFilter: ['hidden'] });
        if (peers) observer.observe(peers, { childList: true });
        if (roomBar) observer.observe(roomBar, { childList: true, subtree: true });
        window.addEventListener('resize', scheduleHintLayout);
        window.addEventListener('orientationchange', () => setTimeout(scheduleHintLayout, 140));
    }

    window.__uxMotion = {
        get state() { return engine.state; },
        get running() { return engine.running; },
        get frameCount() { return engine.frameCount; },
        get reducedMotion() { return engine.isReducedMotion(); },
        get theme() { return isDarkTheme() ? 'dark' : 'light'; },
        repositionHint: positionForegroundHint,
    };

    initThemeToggle();
    bindEvents();

    function bootAfterUiLoad() {
        // 排在 ui.js 的 load 监听器之后执行，稳妥接管背景画布
        setTimeout(() => {
            engine.mount();
            initMagneticDropOverlay();
            observeLayout();
            scheduleHintLayout();
        }, 0);
    }

    if (document.readyState === 'complete') {
        bootAfterUiLoad();
    } else {
        window.addEventListener('load', bootAfterUiLoad);
    }
})();
