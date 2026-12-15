/*
 * 随手传（Suishouchuan）OPT-3B 传输中心抽屉、中断续推重试、高清图片灯箱与批量保存控制器
 * 职责：
 *   1. 纯事件总线挂载（零修改 network.js / ui.js / room.js），委托 UxTransferModel 管理队列与 16MB/48MB 内存安全预算；
 *   2. 严格管理自身 ObjectURL 生命周期：抽屉关闭/灯箱切换/驱逐/页面卸载即刻 revoke，绝不触碰 ReceiveDialog 的 #download.href；
 *   3. 断链续推重试防重复回声、SVG 严禁预览且保存强降级 application/octet-stream、批量保存去重节流与大文件跳过提示；
 *   4. 暴露 window.__uxTransferHub 供多视口门禁验收与外部面板联动。
 */
(function (globalScope) {
    'use strict';

    const STATUS_LABELS = {
        queued: '排队中',
        active: '传输中',
        done: '已完成',
        failed: '可重试',
        cancelled: '已取消',
    };

    const CATEGORY_LABELS = {
        image: '图',
        video: '视',
        audio: '音',
        doc: '文',
        archive: '压',
        other: '件',
    };

    const SAVE_URL_REVOKE_DELAY_MS = 3000;

    function notifyUser(msg) {
        if (typeof Events !== 'undefined' && Events && typeof Events.fire === 'function') {
            Events.fire('notify-user', msg);
        }
    }

    function resolvePeerName(peerId) {
        if (!peerId) return '';
        const el = document.getElementById(String(peerId));
        if (!el) return '';
        const n = el.querySelector('.name');
        return n ? String(n.textContent || '').trim() : '';
    }

    function isPeerOnline(peerId) {
        if (!peerId) return false;
        const pid = String(peerId);
        if (document.getElementById(pid)) return true;
        const pm = globalScope.__peersManager || globalScope.peersManager;
        return !!(pm && pm.peers && pm.peers[pid]);
    }

    function isSvgDataUrl(src) {
        return /^data:image\/svg/i.test(String(src || '').trim());
    }

    function boot() {
        if (globalScope.__uxTransferHubReady) return;
        const Model = globalScope.UxTransferModel;
        if (!Model || typeof Model.createTransferStore !== 'function') return;

        const btnTrigger = document.getElementById('btnTransferHub');
        const badgeEl = document.getElementById('transferHubBadge');

        let drawerOpen = false;
        let lightboxOpen = false;
        let currentFilter = 'all';
        let lastFocusedEl = null;
        let lightboxReturnFocusEl = null;
        let galleryIds = [];
        let galleryIndex = 0;
        let lightboxItemId = null;
        let lightboxUrlState = null; // { itemId, url, owned }
        let lightboxSeq = 0;
        let lastBatchStats = {
            count: 0,
            skippedLarge: 0,
            skippedEvicted: 0,
            fileNames: [],
            downloadMimes: [],
            notice: '',
        };
        const thumbUrlMap = new Map();
        const pendingSaveUrls = new Set();
        const batchSaveTimers = new Set();
        const saveTimers = new Set();

        function revokeThumbUrl(itemId) {
            const u = thumbUrlMap.get(itemId);
            if (!u) return;
            thumbUrlMap.delete(itemId);
            try { URL.revokeObjectURL(u); } catch (_) {}
        }

        function revokeAllThumbUrls() {
            thumbUrlMap.forEach(u => {
                try { URL.revokeObjectURL(u); } catch (_) {}
            });
            thumbUrlMap.clear();
        }

        function releaseLightboxUrl() {
            const cur = lightboxUrlState;
            lightboxUrlState = null;
            if (cur && cur.owned && cur.url) {
                try { URL.revokeObjectURL(cur.url); } catch (_) {}
            }
        }

        function clearBatchSaveTimers() {
            batchSaveTimers.forEach(t => clearTimeout(t));
            batchSaveTimers.clear();
        }

        function releaseAllTransientUrls() {
            revokeAllThumbUrls();
            releaseLightboxUrl();
            clearBatchSaveTimers();
            saveTimers.forEach(t => clearTimeout(t));
            saveTimers.clear();
            pendingSaveUrls.forEach(u => {
                try { URL.revokeObjectURL(u); } catch (_) {}
            });
            pendingSaveUrls.clear();
        }

        const store = Model.createTransferStore({
            onEvictBlob: (item) => {
                if (!item) return;
                revokeThumbUrl(item.id);
                if (lightboxUrlState && lightboxUrlState.itemId === item.id) {
                    releaseLightboxUrl();
                    if (lightboxOpen) closeLightbox();
                }
            },
        });

        // 注入传输中心抽屉 DOM（z-index: 16 / 17）
        const backdrop = document.createElement('div');
        backdrop.id = 'transferHubBackdrop';
        backdrop.className = 'ux-hub-backdrop';
        backdrop.hidden = true;
        backdrop.innerHTML = [
            '<aside id="transferHubDrawer" class="ux-hub-drawer" role="dialog" aria-modal="true" aria-labelledby="transferHubTitle">',
            '  <div class="ux-hub-handle" aria-hidden="true"></div>',
            '  <div class="ux-hub-header">',
            '    <div class="ux-hub-title-wrap">',
            '      <h3 id="transferHubTitle" class="ux-hub-title">传输中心</h3>',
            '      <div id="transferHubSub" class="ux-hub-sub">暂无传输任务</div>',
            '    </div>',
            '    <button type="button" id="btnCloseTransferHub" class="ux-sheet-close" aria-label="关闭传输中心">×</button>',
            '  </div>',
            '  <div class="ux-hub-tabs" role="tablist" aria-label="传输队列筛选">',
            '    <button type="button" class="ux-hub-tab active" data-filter="all" role="tab" aria-selected="true">全部</button>',
            '    <button type="button" class="ux-hub-tab" data-filter="active" role="tab" aria-selected="false">进行中</button>',
            '    <button type="button" class="ux-hub-tab" data-filter="failed" role="tab" aria-selected="false">待重试</button>',
            '    <button type="button" class="ux-hub-tab" data-filter="received" role="tab" aria-selected="false">已接收</button>',
            '  </div>',
            '  <div id="transferHubActions" class="ux-hub-actions" hidden>',
            '    <button type="button" id="btnHubRetryAll" class="ux-hub-act-btn warn" hidden>一键重试</button>',
            '    <button type="button" id="btnHubBatchSave" class="ux-hub-act-btn primary" hidden>批量保存</button>',
            '    <button type="button" id="btnHubClearFinished" class="ux-hub-act-btn" hidden>清空已完成</button>',
            '  </div>',
            '  <div id="transferHubList" class="ux-hub-list"></div>',
            '  <div id="transferHubBudget" class="ux-hub-budget">',
            '    <div class="ux-hub-budget-head">',
            '      <span id="transferHubBudgetText">缓存 0 B / 48.00 MB（0/12 项 · >16 MB 自动不驻留）</span>',
            '      <span class="ux-hub-budget-ops"><button type="button" id="btnHubReleaseOpfs" class="ux-hub-budget-clear" title="清理已完成大文件占用的浏览器临时缓存">释放临时缓存</button><button type="button" id="btnHubClearAll" class="ux-hub-budget-clear" hidden>清空全部</button></span>',
            '    </div>',
            '    <div class="ux-hub-budget-bar"><div id="transferHubBudgetFill" class="ux-hub-budget-fill"></div></div>',
            '  </div>',
            '</aside>',
        ].join('\n');
        document.body.appendChild(backdrop);

        // 注入高清图片预览灯箱 DOM（z-index: 19）
        const lightbox = document.createElement('div');
        lightbox.id = 'uxLightboxModal';
        lightbox.className = 'ux-lightbox-backdrop';
        lightbox.setAttribute('role', 'dialog');
        lightbox.setAttribute('aria-modal', 'true');
        lightbox.setAttribute('aria-label', '图片高清预览');
        lightbox.hidden = true;
        lightbox.innerHTML = [
            '<div class="ux-lightbox-bar">',
            '  <div class="ux-lightbox-caption">',
            '    <div id="uxLightboxName" class="ux-lightbox-name">图片预览</div>',
            '    <div id="uxLightboxMeta" class="ux-lightbox-meta"></div>',
            '  </div>',
            '  <div class="ux-lightbox-controls">',
            '    <button type="button" id="btnLightboxZoom" class="ux-lb-btn">放大</button>',
            '    <button type="button" id="btnLightboxSave" class="ux-lb-btn" hidden>保存</button>',
            '    <button type="button" id="btnLightboxClose" class="ux-lb-btn" aria-label="关闭预览">关闭</button>',
            '  </div>',
            '</div>',
            '<div id="uxLightboxStage" class="ux-lightbox-stage">',
            '  <button type="button" id="btnLightboxPrev" class="ux-lightbox-nav prev" aria-label="上一张" hidden>‹</button>',
            '  <img id="uxLightboxImg" class="ux-lightbox-img" alt="">',
            '  <div id="uxLightboxFallback" class="ux-lightbox-fallback" hidden></div>',
            '  <button type="button" id="btnLightboxNext" class="ux-lightbox-nav next" aria-label="下一张" hidden>›</button>',
            '</div>',
        ].join('\n');
        document.body.appendChild(lightbox);

        const subEl = backdrop.querySelector('#transferHubSub');
        const actionsEl = backdrop.querySelector('#transferHubActions');
        const btnRetryAll = backdrop.querySelector('#btnHubRetryAll');
        const btnBatchSave = backdrop.querySelector('#btnHubBatchSave');
        const btnClearFinished = backdrop.querySelector('#btnHubClearFinished');
        const btnReleaseOpfs = backdrop.querySelector('#btnHubReleaseOpfs');
        if (btnReleaseOpfs) {
            btnReleaseOpfs.addEventListener('click', async () => {
                if (!window.OpfsBridge || typeof window.OpfsBridge.releaseCachedTempFiles !== 'function') {
                    notifyUser('当前无待释放的大文件临时缓存');
                    return;
                }
                btnReleaseOpfs.disabled = true;
                try {
                    const res = await window.OpfsBridge.releaseCachedTempFiles();
                    const quota = typeof window.OpfsBridge.getStorageQuotaSummary === 'function'
                        ? await window.OpfsBridge.getStorageQuotaSummary()
                        : null;
                    const availGb = quota ? (quota.available / (1024 * 1024 * 1024)).toFixed(2) + ' GB 可用' : '';
                    const msg = res.released > 0
                        ? `已释放 ${res.released} 个临时缓存文件${availGb ? '（' + availGb + '）' : ''}`
                        : `暂无已完成的临时缓存可释放${availGb ? '（' + availGb + '）' : ''}`;
                    notifyUser(msg);
                } finally {
                    btnReleaseOpfs.disabled = false;
                }
            });
        }
        const btnClearAll = backdrop.querySelector('#btnHubClearAll');
        const btnCloseDrawer = backdrop.querySelector('#btnCloseTransferHub');
        const listEl = backdrop.querySelector('#transferHubList');
        const budgetTextEl = backdrop.querySelector('#transferHubBudgetText');
        const budgetFillEl = backdrop.querySelector('#transferHubBudgetFill');
        const tabBtns = Array.from(backdrop.querySelectorAll('.ux-hub-tab'));

        const lbNameEl = lightbox.querySelector('#uxLightboxName');
        const lbMetaEl = lightbox.querySelector('#uxLightboxMeta');
        const lbImgEl = lightbox.querySelector('#uxLightboxImg');
        const lbFallbackEl = lightbox.querySelector('#uxLightboxFallback');
        const lbStageEl = lightbox.querySelector('#uxLightboxStage');
        const btnLbZoom = lightbox.querySelector('#btnLightboxZoom');
        const btnLbSave = lightbox.querySelector('#btnLightboxSave');
        const btnLbClose = lightbox.querySelector('#btnLightboxClose');
        const btnLbPrev = lightbox.querySelector('#btnLightboxPrev');
        const btnLbNext = lightbox.querySelector('#btnLightboxNext');

        function triggerBlobDownload(blob, fileName, isSvg) {
            if (!blob) return false;
            // SVG 强制降级 application/octet-stream，阻止浏览器作为可执行文档打开
            const dlBlob = isSvg ? new Blob([blob], { type: 'application/octet-stream' }) : blob;
            const url = URL.createObjectURL(dlBlob);
            pendingSaveUrls.add(url);
            const a = document.createElement('a');
            a.href = url;
            a.download = fileName || 'file';
            a.style.display = 'none';
            document.body.appendChild(a);
            try {
                a.click();
            } finally {
                a.remove();
            }
            const timer = setTimeout(() => {
                saveTimers.delete(timer);
                pendingSaveUrls.delete(url);
                try { URL.revokeObjectURL(url); } catch (_) {}
            }, SAVE_URL_REVOKE_DELAY_MS);
            saveTimers.add(timer);
            return true;
        }

        function syncTrigger(snap) {
            if (!btnTrigger) return;
            let hubState = 'idle';
            if (snap.hasActive) hubState = 'active';
            else if (snap.counts.retryableSend > 0) hubState = 'failed';
            else if (snap.counts.savableReceived > 0) hubState = 'received';
            btnTrigger.dataset.hubState = hubState;
            btnTrigger.setAttribute('aria-expanded', drawerOpen ? 'true' : 'false');
            if (badgeEl) {
                const count = snap.badgeCount;
                if (count > 0) {
                    badgeEl.textContent = count > 99 ? '99+' : String(count);
                    badgeEl.hidden = false;
                } else {
                    badgeEl.textContent = '0';
                    badgeEl.hidden = true;
                }
            }
        }

        function filterItems(items) {
            if (currentFilter === 'active') return items.filter(it => it.status === 'active' || it.status === 'queued');
            if (currentFilter === 'failed') return items.filter(it => it.status === 'failed');
            if (currentFilter === 'received') return items.filter(it => it.direction === 'receive');
            return items;
        }

        function getThumbSrc(item) {
            if (!item.canPreview || item.isSvg) return '';
            if (item.thumb) return item.thumb;
            const raw = store.getItem(item.id);
            if (!raw || !raw.blobRetained || !raw.blob) return '';
            let u = thumbUrlMap.get(item.id);
            if (!u) {
                u = URL.createObjectURL(raw.blob);
                thumbUrlMap.set(item.id, u);
            }
            return u;
        }

        function buildItemRow(item) {
            const row = document.createElement('div');
            row.className = 'ux-hub-item';
            row.dataset.itemId = item.id;
            row.dataset.status = item.status;
            row.dataset.direction = item.direction;

            // 左侧缩略图或分类徽标（SVG 严禁 img 渲染）
            const thumbSrc = getThumbSrc(item);
            if (item.canPreview && thumbSrc) {
                const thumbBtn = document.createElement('button');
                thumbBtn.type = 'button';
                thumbBtn.className = 'ux-hub-thumb-wrap';
                thumbBtn.dataset.action = 'preview';
                thumbBtn.dataset.itemId = item.id;
                thumbBtn.title = '点击高清预览';
                const img = document.createElement('img');
                img.alt = '';
                img.src = thumbSrc;
                img.onerror = () => {
                    img.remove();
                    thumbBtn.textContent = '图';
                };
                thumbBtn.appendChild(img);
                row.appendChild(thumbBtn);
            } else {
                const iconBox = document.createElement('div');
                iconBox.className = 'ux-hub-thumb-wrap';
                iconBox.textContent = item.isSvg ? 'SVG' : (CATEGORY_LABELS[item.category] || '件');
                row.appendChild(iconBox);
            }

            // 中间文件信息与进度
            const body = document.createElement('div');
            body.className = 'ux-hub-item-body';

            const nameEl = document.createElement('div');
            nameEl.className = 'ux-hub-item-name';
            nameEl.textContent = item.name;
            nameEl.title = item.name;
            body.appendChild(nameEl);

            const metaEl = document.createElement('div');
            metaEl.className = 'ux-hub-item-meta';

            const dirSpan = document.createElement('span');
            dirSpan.textContent = (item.direction === 'send' ? '发送' : '接收') + (item.peerName ? ' · ' + item.peerName : '');
            metaEl.appendChild(dirSpan);

            const sizeSpan = document.createElement('span');
            sizeSpan.textContent = item.sizeText;
            metaEl.appendChild(sizeSpan);

            const statusPill = document.createElement('span');
            statusPill.className = 'ux-hub-pill status-' + item.status;
            statusPill.dataset.role = 'status-pill';
            if (item.status === 'active') {
                statusPill.textContent = (item.direction === 'send' ? '发送中 ' : '接收中 ') + item.percent + '%';
            } else if (item.status === 'failed') {
                statusPill.textContent = item.canRetry ? '中断可重试' : '已中断';
            } else {
                statusPill.textContent = STATUS_LABELS[item.status] || item.status;
            }
            metaEl.appendChild(statusPill);
            body.appendChild(metaEl);

            if (item.status === 'active') {
                const rateNote = document.createElement('div');
                rateNote.className = 'ux-hub-item-note';
                rateNote.dataset.role = 'rate-note';
                rateNote.textContent = [item.rateText, item.etaText].filter(Boolean).join(' · ') || '准备传输…';
                body.appendChild(rateNote);

                const bar = document.createElement('div');
                bar.className = 'ux-hub-progress';
                const fill = document.createElement('div');
                fill.className = 'ux-hub-progress-fill';
                fill.dataset.role = 'progress-fill';
                fill.style.width = item.percent + '%';
                bar.appendChild(fill);
                body.appendChild(bar);
            } else if (item.reason) {
                const errNote = document.createElement('div');
                errNote.className = 'ux-hub-item-note ' + (item.status === 'failed' ? 'is-err' : '');
                errNote.textContent = item.reason;
                body.appendChild(errNote);
            } else if (item.direction === 'receive' && item.status === 'done' && !item.blobRetained) {
                const limitNote = document.createElement('div');
                limitNote.className = 'ux-hub-item-note is-warn';
                limitNote.textContent = item.retainReason === 'over_size_limit'
                    ? '>16 MB 大文件未驻留内存，请通过原接收弹窗保存'
                    : '较早文件已按 48 MB 内存上限自动释放';
                body.appendChild(limitNote);
            }
            row.appendChild(body);

            // 右侧操作按钮
            const ops = document.createElement('div');
            ops.className = 'ux-hub-item-ops';

            if (item.canPreview) {
                const btnPrev = document.createElement('button');
                btnPrev.type = 'button';
                btnPrev.className = 'ux-hub-mini-btn';
                btnPrev.dataset.action = 'preview';
                btnPrev.dataset.itemId = item.id;
                btnPrev.textContent = '预览';
                ops.appendChild(btnPrev);
            }
            if (item.canSave) {
                const btnSave = document.createElement('button');
                btnSave.type = 'button';
                btnSave.className = 'ux-hub-mini-btn primary';
                btnSave.dataset.action = 'save';
                btnSave.dataset.itemId = item.id;
                btnSave.textContent = '保存';
                ops.appendChild(btnSave);
            }
            if (item.canRetry) {
                const btnRetry = document.createElement('button');
                btnRetry.type = 'button';
                btnRetry.className = 'ux-hub-mini-btn primary';
                btnRetry.dataset.action = 'retry';
                btnRetry.dataset.itemId = item.id;
                btnRetry.textContent = '重试';
                ops.appendChild(btnRetry);
            }
            if (item.status === 'active' && item.direction === 'send') {
                const btnCancel = document.createElement('button');
                btnCancel.type = 'button';
                btnCancel.className = 'ux-hub-mini-btn danger';
                btnCancel.dataset.action = 'cancel';
                btnCancel.dataset.itemId = item.id;
                btnCancel.textContent = '取消';
                ops.appendChild(btnCancel);
            }
            if (item.status !== 'active') {
                const btnRm = document.createElement('button');
                btnRm.type = 'button';
                btnRm.className = 'ux-hub-mini-btn icon-x';
                btnRm.dataset.action = 'remove';
                btnRm.dataset.itemId = item.id;
                btnRm.setAttribute('aria-label', '移除记录');
                btnRm.textContent = '×';
                ops.appendChild(btnRm);
            }
            row.appendChild(ops);
            return row;
        }

        function renderDrawer() {
            const snap = store.getSnapshot();
            syncTrigger(snap);
            if (!drawerOpen) return;

            const c = snap.counts;
            const summaryParts = [];
            if (c.active > 0) summaryParts.push('进行中 ' + c.active);
            if (c.queued > 0) summaryParts.push('排队 ' + c.queued);
            if (c.retryableSend > 0) summaryParts.push('待重试 ' + c.retryableSend);
            if (c.savableReceived > 0) summaryParts.push('可保存 ' + c.savableReceived);
            if (!summaryParts.length && c.done > 0) summaryParts.push('已完成 ' + c.done);
            subEl.textContent = summaryParts.length ? summaryParts.join(' · ') : '暂无传输任务（仅驻留当前页面内存）';

            btnRetryAll.hidden = c.retryableSend <= 0;
            btnRetryAll.textContent = '一键重试 (' + c.retryableSend + ')';
            btnBatchSave.hidden = c.savableReceived <= 0;
            btnBatchSave.textContent = '批量保存 (' + c.savableReceived + ')';
            const finishedCount = c.done + c.failed + c.cancelled;
            btnClearFinished.hidden = finishedCount <= 0;
            actionsEl.hidden = btnRetryAll.hidden && btnBatchSave.hidden && btnClearFinished.hidden;
            btnClearAll.hidden = c.total <= 0;

            const b = snap.budget;
            const ratio = b.maxRetainedTotalBytes > 0 ? Math.min(100, Math.round(b.usedBytes / b.maxRetainedTotalBytes * 100)) : 0;
            budgetTextEl.textContent = '缓存 ' + Model.formatBytes(b.usedBytes) + ' / ' + Model.formatBytes(b.maxRetainedTotalBytes)
                + '（' + b.usedCount + '/' + b.maxRetainedItems + ' 项 · >16 MB 不驻留）';
            budgetFillEl.style.width = ratio + '%';

            tabBtns.forEach(btn => {
                const active = btn.dataset.filter === currentFilter;
                btn.classList.toggle('active', active);
                btn.setAttribute('aria-selected', active ? 'true' : 'false');
            });

            // 回收不再显示的缩略图 ObjectURL
            const filtered = filterItems(snap.items);
            const visibleIds = new Set(filtered.map(it => it.id));
            Array.from(thumbUrlMap.keys()).forEach(id => {
                if (!visibleIds.has(id)) revokeThumbUrl(id);
            });

            listEl.innerHTML = '';
            if (!filtered.length) {
                const empty = document.createElement('div');
                empty.className = 'ux-hub-empty';
                empty.textContent = c.total === 0
                    ? '暂无传输记录。发送或接收文件后，可在此查看多文件队列、失败一键续推、图片高清预览与批量保存。'
                    : '当前筛选下没有匹配记录。';
                listEl.appendChild(empty);
                return;
            }
            const frag = document.createDocumentFragment();
            filtered.forEach(it => frag.appendChild(buildItemRow(it)));
            listEl.appendChild(frag);
        }

        function patchActiveProgressInPlace(item) {
            if (!drawerOpen || !item) return;
            const row = listEl.querySelector('[data-item-id="' + item.id + '"]');
            if (!row) return;
            const percent = Math.round((item.progress || 0) * 100);
            const pill = row.querySelector('[data-role="status-pill"]');
            if (pill) pill.textContent = (item.direction === 'send' ? '发送中 ' : '接收中 ') + percent + '%';
            const fill = row.querySelector('[data-role="progress-fill"]');
            if (fill) fill.style.width = percent + '%';
            const note = row.querySelector('[data-role="rate-note"]');
            if (note) {
                const rate = Model.formatRate(item.bps);
                const eta = Model.formatEta(item.etaSec);
                note.textContent = [rate, eta].filter(Boolean).join(' · ') || '准备传输…';
            }
        }

        function openDrawer() {
            if (drawerOpen) {
                renderDrawer();
                return;
            }
            lastFocusedEl = document.activeElement;
            drawerOpen = true;
            backdrop.hidden = false;
            renderDrawer();
            requestAnimationFrame(() => {
                if (drawerOpen) backdrop.classList.add('open');
            });
            if (btnCloseDrawer && typeof btnCloseDrawer.focus === 'function') {
                btnCloseDrawer.focus({ preventScroll: true });
            }
        }

        function closeDrawer() {
            if (!drawerOpen) return;
            drawerOpen = false;
            backdrop.classList.remove('open');
            backdrop.hidden = true;
            revokeAllThumbUrls();
            listEl.innerHTML = '';
            syncTrigger(store.getSnapshot());
            if (lastFocusedEl && lastFocusedEl.isConnected && typeof lastFocusedEl.focus === 'function') {
                lastFocusedEl.focus({ preventScroll: true });
            }
            lastFocusedEl = null;
        }

        function toggleDrawer() {
            if (drawerOpen) closeDrawer();
            else openDrawer();
        }

        function renderLightboxCurrent() {
            releaseLightboxUrl();
            const seq = ++lightboxSeq;
            lbImgEl.classList.remove('zoomed');
            btnLbZoom.textContent = '放大';
            lbFallbackEl.hidden = true;
            lbImgEl.hidden = false;

            const itemId = galleryIds[galleryIndex];
            const raw = itemId ? store.getItem(itemId) : null;
            if (!raw || raw.isSvg || !raw.previewable) {
                closeLightbox();
                return false;
            }
            lightboxItemId = raw.id;
            lbNameEl.textContent = raw.name;
            const posText = galleryIds.length > 1 ? (' · ' + (galleryIndex + 1) + ' / ' + galleryIds.length) : '';
            const hasBlob = !!(raw.blobRetained && raw.blob);
            lbMetaEl.textContent = Model.formatBytes(raw.size)
                + (hasBlob ? ' · 原图预览' : ' · 缩略图预览（>16 MB 原图未驻留内存）')
                + posText;

            let src = '';
            if (hasBlob) {
                src = URL.createObjectURL(raw.blob);
                lightboxUrlState = { itemId: raw.id, url: src, owned: true };
            } else if (raw.thumb) {
                src = raw.thumb;
                lightboxUrlState = { itemId: raw.id, url: '', owned: false };
            } else {
                closeLightbox();
                return false;
            }

            btnLbSave.hidden = !hasBlob;
            btnLbPrev.hidden = galleryIds.length <= 1;
            btnLbNext.hidden = galleryIds.length <= 1;

            const showFail = () => {
                if (seq !== lightboxSeq) return;
                lbImgEl.hidden = true;
                lbFallbackEl.hidden = false;
                lbFallbackEl.textContent = '当前浏览器无法解码此图片（' + raw.mime + '），请保存后用系统相册打开';
            };
            lbImgEl.onerror = showFail;
            lbImgEl.src = src;
            if (typeof lbImgEl.decode === 'function') {
                lbImgEl.decode().catch(showFail);
            }
            return true;
        }

        function openLightbox(itemId) {
            const snap = store.getSnapshot();
            const previewItems = snap.items.filter(it => it.canPreview && !it.isSvg);
            const target = previewItems.find(it => it.id === itemId);
            if (!target) return false;
            if (!lightboxOpen) lightboxReturnFocusEl = document.activeElement;
            galleryIds = previewItems.map(it => it.id);
            galleryIndex = galleryIds.indexOf(target.id);
            if (galleryIndex < 0) galleryIndex = 0;
            lightboxOpen = true;
            lightbox.hidden = false;
            const ok = renderLightboxCurrent();
            if (ok && btnLbClose && typeof btnLbClose.focus === 'function') {
                btnLbClose.focus({ preventScroll: true });
            }
            return ok;
        }

        function openStandalonePreview(name, sizeText, src) {
            if (!src || Model.isSvgFile(name, '') || isSvgDataUrl(src)) return false;
            releaseLightboxUrl();
            const seq = ++lightboxSeq;
            if (!lightboxOpen) lightboxReturnFocusEl = document.activeElement;
            lightboxItemId = null;
            galleryIds = [];
            galleryIndex = 0;
            lightboxOpen = true;
            lightbox.hidden = false;
            // owned=false：绝不释放 ReceiveDialog 持有的 URL
            lightboxUrlState = { itemId: '', url: '', owned: false };
            lbNameEl.textContent = name || '图片预览';
            lbMetaEl.textContent = sizeText ? (sizeText + ' · 快捷预览') : '快捷预览';
            lbImgEl.classList.remove('zoomed');
            btnLbZoom.textContent = '放大';
            lbFallbackEl.hidden = true;
            lbImgEl.hidden = false;
            btnLbSave.hidden = true;
            btnLbPrev.hidden = true;
            btnLbNext.hidden = true;
            const showFail = () => {
                if (seq !== lightboxSeq) return;
                lbImgEl.hidden = true;
                lbFallbackEl.hidden = false;
                lbFallbackEl.textContent = '当前浏览器无法解码此图片，请点击保存后用系统相册打开';
            };
            lbImgEl.onerror = showFail;
            lbImgEl.src = src;
            if (typeof lbImgEl.decode === 'function') {
                lbImgEl.decode().catch(showFail);
            }
            if (btnLbClose && typeof btnLbClose.focus === 'function') {
                btnLbClose.focus({ preventScroll: true });
            }
            return true;
        }

        function closeLightbox() {
            if (!lightboxOpen) return;
            lightboxSeq += 1;
            lightboxOpen = false;
            lightbox.hidden = true;
            lbImgEl.onerror = null;
            lbImgEl.removeAttribute('src');
            lbImgEl.classList.remove('zoomed');
            btnLbZoom.textContent = '放大';
            lbFallbackEl.hidden = true;
            lightboxItemId = null;
            galleryIds = [];
            galleryIndex = 0;
            releaseLightboxUrl();
            const returnEl = lightboxReturnFocusEl;
            lightboxReturnFocusEl = null;
            if (returnEl && returnEl.isConnected && typeof returnEl.focus === 'function') {
                returnEl.focus({ preventScroll: true });
            } else if (drawerOpen && btnCloseDrawer && typeof btnCloseDrawer.focus === 'function') {
                btnCloseDrawer.focus({ preventScroll: true });
            }
        }

        function stepLightbox(delta) {
            if (!lightboxOpen || galleryIds.length <= 1) return;
            galleryIndex = (galleryIndex + delta + galleryIds.length) % galleryIds.length;
            renderLightboxCurrent();
        }

        function toggleLightboxZoom() {
            if (!lightboxOpen || lbImgEl.hidden) return;
            const zoomed = lbImgEl.classList.toggle('zoomed');
            btnLbZoom.textContent = zoomed ? '还原' : '放大';
        }

        function saveSingleItem(itemId) {
            const raw = store.getItem(itemId);
            if (!raw || !raw.blobRetained || !raw.blob) {
                notifyUser(
                    raw && raw.retainReason === 'over_size_limit'
                        ? '超过 16 MB 的大文件未驻留内存，请通过原接收弹窗保存'
                        : '该文件缓存已释放，无法保存'
                );
                return false;
            }
            return triggerBlobDownload(raw.blob, Model.sanitizeFileName(raw.name), raw.isSvg);
        }

        function runBatchSave(itemIds) {
            const plan = store.buildBatchSavePlan(itemIds);
            lastBatchStats = {
                count: plan.savableCount,
                skippedLarge: plan.skippedLargeCount,
                skippedEvicted: plan.skippedEvictedCount,
                fileNames: plan.entries.map(e => e.fileName),
                downloadMimes: plan.entries.map(e => e.downloadMime),
                notice: plan.notice,
            };
            if (plan.savableCount <= 0) {
                notifyUser(plan.notice || '当前没有可批量保存的已接收文件');
                return plan;
            }

            clearBatchSaveTimers();
            plan.entries.forEach(entry => {
                if (entry.delayMs <= 0) {
                    triggerBlobDownload(entry.blob, entry.fileName, entry.isSvg);
                    return;
                }
                const t = setTimeout(() => {
                    batchSaveTimers.delete(t);
                    const cur = store.getItem(entry.itemId);
                    if (!cur || !cur.blobRetained || !cur.blob) return;
                    triggerBlobDownload(cur.blob, entry.fileName, entry.isSvg);
                }, entry.delayMs);
                batchSaveTimers.add(t);
            });

            let msg = '已开始保存 ' + plan.savableCount + ' 个文件';
            if (plan.notice) msg += '（' + plan.notice + '）';
            notifyUser(msg);
            return plan;
        }

        function retryItems(filter) {
            const snap = store.getSnapshot();
            let candidates = [];
            if (typeof filter === 'string') {
                const byId = snap.items.find(it => it.id === filter);
                candidates = byId ? [byId] : snap.items.filter(it => it.peerId === filter);
            } else if (Array.isArray(filter)) {
                const idSet = new Set(filter);
                candidates = snap.items.filter(it => idSet.has(it.id));
            } else {
                candidates = snap.items;
            }

            const retryable = candidates.filter(it => it.canRetry);
            if (!retryable.length) {
                notifyUser('当前没有可重试的发送任务');
                return [];
            }

            const onlineIds = retryable.filter(it => isPeerOnline(it.peerId)).map(it => it.id);
            if (!onlineIds.length) {
                notifyUser('目标设备已离线，无法重试');
                return [];
            }

            const plans = store.takeRetryFiles(onlineIds);
            if (!plans.length) return [];

            renderDrawer();
            let totalFiles = 0;
            plans.forEach(plan => {
                totalFiles += plan.files.length;
                if (typeof Events !== 'undefined' && Events && typeof Events.fire === 'function') {
                    Events.fire('files-selected', { files: plan.files, to: plan.peerId });
                }
            });
            notifyUser('已重新加入发送队列（' + totalFiles + ' 个文件）');
            renderDrawer();
            return plans;
        }

        function cancelSendItem(itemId) {
            const raw = store.getItem(itemId);
            if (!raw || raw.direction !== 'send' || raw.status !== 'active') return false;
            const pm = globalScope.__peersManager || globalScope.peersManager;
            const peer = pm && pm.peers && pm.peers[raw.peerId];
            if (peer && typeof peer.cancelTransfer === 'function') {
                peer.cancelTransfer();
                return true;
            }
            const transferBar = document.getElementById('transferBar');
            const btnNativeCancel = document.getElementById('btnCancelTransfer');
            if (btnNativeCancel && (!transferBar || !transferBar.hidden)) {
                btnNativeCancel.click();
                return true;
            }
            if (typeof Events !== 'undefined' && Events && typeof Events.fire === 'function') {
                Events.fire('cancel-transfer', { peerId: raw.peerId });
            }
            return true;
        }

        // ===== DOM 交互绑定 =====
        if (btnTrigger) {
            btnTrigger.addEventListener('click', () => toggleDrawer());
        }

        const transferInfoEl = document.querySelector('#transferBar .transfer-info');
        if (transferInfoEl) {
            transferInfoEl.addEventListener('click', () => openDrawer());
        }

        const receiveImgPreview = document.querySelector('#receiveDialog #img-preview');
        if (receiveImgPreview) {
            receiveImgPreview.addEventListener('click', () => {
                const src = receiveImgPreview.getAttribute('src') || '';
                if (!src || isSvgDataUrl(src)) return;
                const nameEl = document.getElementById('fileName');
                const sizeEl = document.getElementById('fileSize');
                const name = nameEl ? String(nameEl.textContent || '').trim() : '';
                const sizeText = sizeEl ? String(sizeEl.textContent || '').trim() : '';
                if (Model.isSvgFile(name, '')) return;
                const snap = store.getSnapshot();
                const match = snap.items.find(it =>
                    it.direction === 'receive' && it.status === 'done'
                    && it.canPreview && !it.isSvg && it.name === name
                );
                if (match) openLightbox(match.id);
                else openStandalonePreview(name, sizeText, src);
            });
        }

        backdrop.addEventListener('click', (e) => {
            if (e.target === backdrop) closeDrawer();
        });
        btnCloseDrawer.addEventListener('click', () => closeDrawer());

        tabBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                const f = btn.dataset.filter || 'all';
                if (f === currentFilter) return;
                currentFilter = f;
                renderDrawer();
            });
        });

        btnRetryAll.addEventListener('click', () => retryItems());
        btnBatchSave.addEventListener('click', () => runBatchSave());
        btnClearFinished.addEventListener('click', () => {
            const removed = store.clearFinished();
            renderDrawer();
            if (removed > 0) notifyUser('已清空 ' + removed + ' 条已完成记录');
        });
        btnClearAll.addEventListener('click', () => {
            const removed = store.clearAll();
            releaseAllTransientUrls();
            if (lightboxOpen) closeLightbox();
            renderDrawer();
            if (removed > 0) notifyUser('已清空全部记录并释放缓存');
        });

        listEl.addEventListener('click', (e) => {
            const btn = e.target && e.target.closest ? e.target.closest('[data-action]') : null;
            if (!btn) return;
            const action = btn.dataset.action;
            const itemId = btn.dataset.itemId;
            if (!itemId) return;
            if (action === 'preview') {
                openLightbox(itemId);
            } else if (action === 'save') {
                saveSingleItem(itemId);
            } else if (action === 'retry') {
                retryItems(itemId);
            } else if (action === 'cancel') {
                cancelSendItem(itemId);
            } else if (action === 'remove') {
                store.removeItem(itemId);
                revokeThumbUrl(itemId);
                renderDrawer();
            }
        });

        btnLbZoom.addEventListener('click', () => toggleLightboxZoom());
        btnLbSave.addEventListener('click', () => {
            if (lightboxItemId) saveSingleItem(lightboxItemId);
        });
        btnLbClose.addEventListener('click', () => closeLightbox());
        btnLbPrev.addEventListener('click', () => stepLightbox(-1));
        btnLbNext.addEventListener('click', () => stepLightbox(1));
        lbImgEl.addEventListener('click', () => toggleLightboxZoom());
        lightbox.addEventListener('click', (e) => {
            if (e.target === lightbox || e.target === lbStageEl) closeLightbox();
        });

        // 捕获阶段处理键盘，确保 Escape 分层关闭（先灯箱，后抽屉）
        document.addEventListener('keydown', (e) => {
            if (lightboxOpen) {
                if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    closeLightbox();
                } else if (e.key === 'ArrowLeft') {
                    e.preventDefault();
                    stepLightbox(-1);
                } else if (e.key === 'ArrowRight') {
                    e.preventDefault();
                    stepLightbox(1);
                }
                return;
            }
            if (drawerOpen && e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeDrawer();
            }
        }, true);

        // 页面非 bfcache 离开时彻底回收全部 ObjectURL（不使用 unload 避免权限策略报错）
        window.addEventListener('pagehide', (e) => {
            if (!e || !e.persisted) releaseAllTransientUrls();
        });

        // ===== 事件总线挂载（零改 network.js / ui.js / room.js） =====
        if (typeof Events !== 'undefined' && Events && typeof Events.on === 'function') {
            Events.on('files-selected', (e) => {
                const d = e && e.detail;
                if (!d || !d.files) return;
                const peerId = d.to || d.peerId;
                if (!peerId) return;
                store.enqueueSendBatch({
                    peerId: String(peerId),
                    peerName: resolvePeerName(peerId),
                    files: d.files,
                });
                renderDrawer();
            });

            Events.on('transfer-state', (e) => {
                const d = e && e.detail;
                if (!d || !d.peerId || !d.state) return;
                store.onTransferState({
                    peerId: d.peerId,
                    peerName: d.peerName || resolvePeerName(d.peerId),
                    state: d.state,
                    name: d.name,
                    size: d.size,
                    mime: d.mime,
                    transferId: d.transferId,
                    reason: d.reason,
                    retryable: d.retryable,
                });
                renderDrawer();
            });

            Events.on('transfer-progress', (e) => {
                const d = e && e.detail;
                if (!d || !d.peerId) return;
                const item = store.onTransferProgress(d);
                if (item && drawerOpen) {
                    const row = listEl.querySelector('[data-item-id="' + item.id + '"]');
                    if (row) patchActiveProgressInPlace(item);
                    else renderDrawer();
                }
            });

            Events.on('transfer-reset', (e) => {
                const d = e && e.detail;
                if (!d || !d.peerId) return;
                store.onTransferReset(d);
                renderDrawer();
            });

            Events.on('file-received', (e) => {
                const d = e && e.detail;
                if (!d) return;
                store.onFileReceived(d);
                renderDrawer();
            });

            Events.on('peer-left', (e) => {
                const d = e && e.detail;
                const pid = typeof d === 'string' ? d : (d && (d.peerId || d.id));
                if (!pid) return;
                store.onPeerLeft(String(pid));
                renderDrawer();
            });

            Events.on('peer-renamed', (e) => {
                const d = e && e.detail;
                const pid = d && (d.peerId || d.id);
                const name = d && (d.displayName || d.deviceName || (d.name && (d.name.displayName || d.name.deviceName)));
                if (pid && name) {
                    store.updatePeerName(String(pid), String(name));
                    renderDrawer();
                }
            });
        }

        syncTrigger(store.getSnapshot());

        globalScope.__uxTransferHub = {
            get isOpen() { return drawerOpen; },
            get isLightboxOpen() { return lightboxOpen; },
            get currentFilter() { return currentFilter; },
            get activeObjectUrls() {
                return thumbUrlMap.size
                    + (lightboxUrlState && lightboxUrlState.owned ? 1 : 0)
                    + pendingSaveUrls.size;
            },
            getSnapshot: () => store.getSnapshot(),
            getLastBatchStats: () => Object.assign({}, lastBatchStats, {
                fileNames: lastBatchStats.fileNames.slice(),
                downloadMimes: lastBatchStats.downloadMimes.slice(),
            }),
            open: openDrawer,
            close: closeDrawer,
            toggle: toggleDrawer,
            setFilter: (f) => {
                if (f === 'all' || f === 'active' || f === 'failed' || f === 'received') {
                    currentFilter = f;
                    renderDrawer();
                }
            },
            openLightbox,
            closeLightbox,
            retryItems,
            runBatchSave,
            clearFinished: () => {
                const n = store.clearFinished();
                renderDrawer();
                return n;
            },
            clearAll: () => {
                const n = store.clearAll();
                releaseAllTransientUrls();
                if (lightboxOpen) closeLightbox();
                renderDrawer();
                return n;
            },
        };
        globalScope.__uxTransferHubReady = true;
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
        boot();
    }
})(window);
