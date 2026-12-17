/*
 * 随手传（Suishouchuan）V3.0 极简主题切换与桌面拖拽落区
 * - 废除嘈杂的全屏波浪 Canvas，空态涟漪由纯 CSS AirDrop 动效负责
 * - 保留一键昼/夜切换、桌面拖拽直发（单台设备全屏秒发）
 */
(function () {
    'use strict';

    const THEME_KEY = 'suishouchuan_theme';
    const SUN_PATH = 'M12 3v2m0 14v2m9-9h-2M5 12H3m15.364 6.364-1.414-1.414M7.05 7.05 5.636 5.636m12.728 0-1.414 1.414M7.05 16.95l-1.414 1.414M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z';
    const MOON_PATH = 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z';

    function getEffectiveTheme() {
        const attr = document.documentElement.dataset.theme;
        if (attr === 'dark' || attr === 'light') return attr;
        try {
            if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
                return 'dark';
            }
        } catch (e) { /* ignore */ }
        return 'light';
    }

    function applyTheme(theme) {
        if (theme === 'dark' || theme === 'light') {
            document.documentElement.dataset.theme = theme;
        } else {
            delete document.documentElement.dataset.theme;
        }
        const effective = getEffectiveTheme();
        const meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute('content', effective === 'dark' ? '#000000' : '#F5F5F7');
        const pathEl = document.getElementById('themeIconPath');
        if (pathEl) pathEl.setAttribute('d', effective === 'dark' ? SUN_PATH : MOON_PATH);
        const btn = document.getElementById('btnThemeToggle');
        if (btn) btn.title = effective === 'dark' ? '切换浅色外观' : '切换深色外观';
    }

    function initTheme() {
        let saved = null;
        try { saved = localStorage.getItem(THEME_KEY); } catch (e) { /* ignore */ }
        applyTheme(saved === 'dark' || saved === 'light' ? saved : null);

        const btn = document.getElementById('btnThemeToggle');
        if (btn) {
            btn.addEventListener('click', () => {
                const next = getEffectiveTheme() === 'dark' ? 'light' : 'dark';
                try { localStorage.setItem(THEME_KEY, next); } catch (e) { /* ignore */ }
                applyTheme(next);
            });
        }

        try {
            const mq = window.matchMedia('(prefers-color-scheme: dark)');
            mq.addEventListener('change', () => {
                if (!document.documentElement.dataset.theme) applyTheme(null);
            });
        } catch (e) { /* ignore */ }
    }

    function removeLegacyWaveCanvas() {
        if (typeof window.animateBackground === 'function') {
            try { window.animateBackground(false); } catch (e) { /* ignore */ }
        }
        window.animateBackground = function () {};
        window.onresize = null;
        document.querySelectorAll('body > canvas').forEach((node) => {
            node.width = 1;
            node.height = 1;
            node.remove();
        });
    }

    function initDropOverlay() {
        const overlay = document.getElementById('dropOverlay');
        if (!overlay) return;
        let dragDepth = 0;

        function hasFiles(e) {
            return !!(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'));
        }

        window.addEventListener('dragenter', (e) => {
            if (!hasFiles(e)) return;
            e.preventDefault();
            dragDepth += 1;
            overlay.classList.add('active');
        });

        window.addEventListener('dragover', (e) => {
            if (!hasFiles(e)) return;
            e.preventDefault();
        });

        window.addEventListener('dragleave', (e) => {
            if (dragDepth <= 0) return;
            dragDepth -= 1;
            if (dragDepth === 0) overlay.classList.remove('active');
        });

        window.addEventListener('drop', (e) => {
            dragDepth = 0;
            overlay.classList.remove('active');
            if (!hasFiles(e)) return;
            const hitPeer = e.target && e.target.closest('x-peer');
            if (hitPeer) return; // 由 PeerUI 自身处理
            e.preventDefault();
            const peers = Array.from(document.querySelectorAll('x-peers x-peer:not(.v2-peer-filtered-out)'));
            const files = e.dataTransfer.files;
            if (!files || !files.length) return;
            if (peers.length === 1) {
                Events.fire('files-selected', { files: files, to: peers[0].id });
            } else if (peers.length > 1) {
                Events.fire('notify-user', '请将文件拖到具体设备卡片上发送');
            } else {
                Events.fire('notify-user', '当前没有在线设备');
            }
        });
    }

    function init() {
        initTheme();
        initDropOverlay();
        removeLegacyWaveCanvas();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
    window.addEventListener('load', () => {
        setTimeout(removeLegacyWaveCanvas, 0);
    });
})();
