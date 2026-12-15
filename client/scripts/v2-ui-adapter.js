/*
 * v2-ui-adapter.js — P12 Milestone 2 前端 UI 极简适配层、多任务悬浮胶囊与跨端通知中心
 * 为 Milestone 3 批量状态机与 OPFS 跨进程续传预留 batchId / itemState / resumeMeta 字段。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    var api = factory();
    root.MultiTransferTracker = api.MultiTransferTracker;
    root.V2NotificationCenter = api.V2NotificationCenter;
    root.v2TransferTracker = new api.MultiTransferTracker();
    root.v2NotificationCenter = new api.V2NotificationCenter();
    if (typeof document !== 'undefined') {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function () { api.mountV2Ui(root); });
      } else {
        api.mountV2Ui(root);
      }
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function formatBytesLocal(bytes) {
    if (typeof window !== 'undefined' && window.PathUtils && typeof window.PathUtils.formatBytes === 'function') {
      return window.PathUtils.formatBytes(bytes);
    }
    var n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }

  function formatRateLocal(bps) {
    if (typeof window !== 'undefined' && window.PathUtils && typeof window.PathUtils.formatRate === 'function') {
      return window.PathUtils.formatRate(bps);
    }
    return formatBytesLocal(bps) + '/s';
  }

  class MultiTransferTracker {
    constructor() {
      this._tasks = new Map();
      this._listeners = new Set();
    }

    onChange(fn) {
      if (typeof fn === 'function') this._listeners.add(fn);
      return () => this._listeners.delete(fn);
    }

    _emit() {
      var snap = this.listTasks();
      this._listeners.forEach(function (fn) {
        try { fn(snap); } catch (_) {}
      });
    }

    _resolveKey(detail) {
      if (detail && detail.transferId) return String(detail.transferId);
      var dir = detail && (detail.receiving || detail.state === 'receiving') ? 'rx' : 'tx';
      return String((detail && detail.peerId) || 'unknown') + ':' + dir;
    }

    upsertState(detail) {
      if (!detail || !detail.peerId) return null;
      var key = this._resolveKey(detail);
      var existing = this._tasks.get(key);
      var now = Date.now();

      if (detail.state === 'sending' || detail.state === 'receiving') {
        var task = Object.assign({
          key: key,
          transferId: detail.transferId || key,
          peerId: detail.peerId,
          direction: detail.state === 'receiving' ? 'receiving' : 'sending',
          name: detail.name || (existing ? existing.name : '文件'),
          size: Number(detail.size) || (existing ? existing.size : 0),
          sent: 0,
          total: Number(detail.size) || (existing ? existing.total : 0),
          bps: 0,
          etaSec: 0,
          progress: 0,
          state: 'active',
          retryable: false,
          reason: '',
          updatedAt: now,
          // Milestone 3 批量状态机与 OPFS 跨进程续传预留字段
          batchId: detail.batchId || null,
          itemIndex: typeof detail.itemIndex === 'number' ? detail.itemIndex : 0,
          batchTotal: typeof detail.batchTotal === 'number' ? detail.batchTotal : 1,
          itemState: 'active',
          resumeMeta: {
            resumeKey: detail.resumeKey || null,
            fileFingerprint: detail.fileFingerprint || null,
            persistedOffset: 0,
            opfsTempName: null,
          },
        }, detail.resumeMeta ? { resumeMeta: Object.assign({ resumeKey: null, fileFingerprint: null, persistedOffset: 0, opfsTempName: null }, detail.resumeMeta) } : {});
        this._tasks.set(key, task);
        this._emit();
        return task;
      }

      if (detail.state === 'idle') {
        var matched = false;
        this._tasks.forEach((t, k) => {
          if (t.peerId !== detail.peerId) return;
          if (detail.transferId && t.transferId !== detail.transferId) return;
          matched = true;
          if (detail.retryable) {
            t.state = 'failed';
            t.itemState = 'failed';
            t.retryable = true;
            t.reason = detail.reason || '传输已中断';
            t.updatedAt = now;
          } else {
            this._tasks.delete(k);
          }
        });
        if (!matched && detail.retryable) {
          this._tasks.set(key, {
            key: key,
            transferId: detail.transferId || key,
            peerId: detail.peerId,
            direction: 'sending',
            name: detail.name || '上次文件',
            size: 0,
            sent: 0,
            total: 0,
            bps: 0,
            etaSec: 0,
            progress: 0,
            state: 'failed',
            retryable: true,
            reason: detail.reason || '传输已中断',
            updatedAt: now,
            batchId: null,
            itemIndex: 0,
            batchTotal: 1,
            itemState: 'failed',
            resumeMeta: { resumeKey: null, fileFingerprint: null, persistedOffset: 0, opfsTempName: null },
          });
        }
        this._emit();
        return null;
      }
      return existing || null;
    }

    updateProgress(detail) {
      if (!detail || !detail.peerId) return null;
      var key = this._resolveKey(detail);
      var task = this._tasks.get(key);
      if (!task) {
        // 按 peerId 匹配已存在的活跃任务
        this._tasks.forEach((t) => {
          if (!task && t.peerId === detail.peerId && t.state === 'active') task = t;
        });
      }
      if (!task) {
        task = this.upsertState({
          peerId: detail.peerId,
          transferId: detail.transferId,
          state: detail.receiving ? 'receiving' : 'sending',
          name: detail.name || '文件',
          size: detail.total || 0,
        });
      }
      var total = Number(detail.total) || task.total || 0;
      var sent = Number(detail.sent) || 0;
      task.sent = sent;
      task.total = total;
      task.bps = Number(detail.bps) || 0;
      task.etaSec = Number(detail.etaSec) || 0;
      task.progress = total > 0 ? Math.min(1, Math.max(0, sent / total)) : 0;
      task.resumeMeta.persistedOffset = sent;
      task.updatedAt = Date.now();
      this._emit();
      return task;
    }

    resetPeer(peerId, reason, retryable) {
      if (!peerId) return;
      var now = Date.now();
      this._tasks.forEach((t, k) => {
        if (t.peerId !== peerId) return;
        if (retryable) {
          t.state = 'failed';
          t.itemState = 'failed';
          t.retryable = true;
          t.reason = reason || '传输已中断';
          t.updatedAt = now;
        } else {
          this._tasks.delete(k);
        }
      });
      this._emit();
    }

    dismissTask(key) {
      if (this._tasks.delete(key)) this._emit();
    }

    getActiveCount() {
      var n = 0;
      this._tasks.forEach(function (t) {
        if (t.state === 'active') n += 1;
      });
      return n;
    }

    listTasks() {
      return Array.from(this._tasks.values()).sort(function (a, b) { return b.updatedAt - a.updatedAt; });
    }
  }

  class V2NotificationCenter {
    constructor() {
      this._origTitle = typeof document !== 'undefined' ? (document.title || '随手传') : '随手传';
      this._flashTimer = null;
      this._activeTags = new Set();
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') {
            this.clearDeliveredOnForeground();
          }
        });
      }
    }

    isIOS() {
      if (typeof navigator === 'undefined') return false;
      return /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
    }

    isAndroid() {
      if (typeof navigator === 'undefined') return false;
      return /Android/i.test(navigator.userAgent);
    }

    isStandalone() {
      if (typeof window === 'undefined') return false;
      var media = window.matchMedia && window.matchMedia('(display-mode: standalone)').matches;
      return Boolean(media || window.navigator.standalone === true);
    }

    getPermissionState() {
      if (this.isIOS() && !this.isStandalone()) return 'ios_browser';
      if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
      return Notification.permission;
    }

    async _getSwRegistration() {
      if (typeof window !== 'undefined' && window.serviceWorker && typeof window.serviceWorker.showNotification === 'function') {
        return window.serviceWorker;
      }
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && navigator.serviceWorker && navigator.serviceWorker.ready) {
        try {
          var reg = await Promise.race([
            navigator.serviceWorker.ready,
            new Promise(function (resolve) { setTimeout(function () { resolve(null); }, 1200); }),
          ]);
          if (reg && typeof reg.showNotification === 'function') {
            if (typeof window !== 'undefined') window.serviceWorker = reg;
            return reg;
          }
        } catch (_) {}
      }
      return null;
    }

    async requestPermission() {
      if (this.isIOS() && !this.isStandalone()) {
        this._fireToast('iOS 浏览器请点底部分享按钮 →「添加到主屏幕」以开启系统通知；当前已启用站内提示与提示音');
        return 'ios_browser';
      }
      if (typeof window === 'undefined' || !('Notification' in window)) {
        this._fireToast('当前浏览器不支持系统通知，已自动启用站内提示与提示音');
        return 'unsupported';
      }
      try {
        var perm = await Notification.requestPermission();
        if (perm === 'granted') {
          await this.notify('随手传通知已开启', '收到文件或消息时将第一时间提醒你', { tag: 'suishouchuan-ready', forceSystem: true });
        } else {
          this._fireToast('系统通知未开启，将使用站内提示与提示音提醒');
        }
        return perm;
      } catch (_) {
        this._fireToast('系统通知请求失败，将使用站内提示提醒');
        return 'denied';
      }
    }

    _fireToast(msg) {
      if (typeof Events !== 'undefined' && typeof Events.fire === 'function') {
        Events.fire('notify-user', msg);
      }
    }

    _playChime() {
      try {
        if (typeof window !== 'undefined' && window.blop && typeof window.blop.play === 'function') {
          var p = window.blop.play();
          if (p && typeof p.catch === 'function') p.catch(function () {});
        }
      } catch (_) {}
    }

    _startTitleFlash(label) {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') return;
      this.stopTitleFlash();
      var on = false;
      this._flashTimer = setInterval(() => {
        on = !on;
        document.title = on ? ('【' + label + '】' + this._origTitle) : this._origTitle;
      }, 900);
    }

    stopTitleFlash() {
      if (this._flashTimer) {
        clearInterval(this._flashTimer);
        this._flashTimer = null;
      }
      if (typeof document !== 'undefined') {
        document.title = this._origTitle;
      }
    }

    async clearDeliveredOnForeground() {
      this.stopTitleFlash();
      var reg = await this._getSwRegistration();
      if (!reg || typeof reg.getNotifications !== 'function') return;
      var tags = Array.from(this._activeTags);
      this._activeTags.clear();
      try {
        var list = await reg.getNotifications();
        (list || []).forEach(function (n) {
          if (!tags.length || !n.tag || tags.indexOf(n.tag) >= 0) {
            try { n.close(); } catch (_) {}
          }
        });
      } catch (_) {}
    }

    async notify(title, body, opts) {
      opts = opts || {};
      var tag = opts.tag || 'suishouchuan-general';
      var summary = body ? (title + ' · ' + body) : title;
      this._fireToast(summary);
      this._playChime();
      this._startTitleFlash(title);

      var perm = this.getPermissionState();
      if (perm !== 'granted') {
        return { delivered: 'fallback_toast', permission: perm };
      }

      var notifOpts = {
        body: body || '',
        tag: tag,
        renotify: true,
        icon: '/images/favicon-96x96.png',
        badge: '/images/favicon-96x96.png',
      };

      var reg = await this._getSwRegistration();
      if (reg) {
        try {
          await reg.showNotification(title, notifOpts);
          this._activeTags.add(tag);
          return { delivered: 'sw', tag: tag };
        } catch (_) {}
      }

      // 仅桌面非 Android 环境安全回退至构造器 Notification
      if (!this.isAndroid() && typeof Notification === 'function') {
        try {
          var n = new Notification(title, notifOpts);
          n.onclick = function () {
            try { window.focus(); } catch (_) {}
            try { n.close(); } catch (_) {}
          };
          return { delivered: 'window', tag: tag };
        } catch (_) {}
      }
      return { delivered: 'fallback_toast', tag: tag };
    }

    async sendTestNotification() {
      var perm = this.getPermissionState();
      if (perm === 'default') {
        return this.requestPermission();
      }
      if (perm === 'ios_browser') {
        this._fireToast('测试提示已触发！iOS 浏览器请点分享 →「添加到主屏幕」以启用系统级横幅通知');
        this._playChime();
        return { delivered: 'ios_guide' };
      }
      return this.notify('随手传 · 测试通知', '站内提示、提示音与跨端通知通道运行正常', {
        tag: 'suishouchuan-test',
        forceSystem: true,
      });
    }
  }

  function mountV2Ui(win) {
    var doc = win.document;
    if (!doc || doc.body.dataset.v2Mounted === '1') return;
    doc.body.dataset.v2Mounted = '1';

    var tracker = win.v2TransferTracker;
    var notifyCenter = win.v2NotificationCenter;

    // 1. 极简顶栏组装：品牌标识 + 队列入口 + 「更多」菜单
    var header = doc.querySelector('body > header.row-reverse');
    if (header) {
      var brand = doc.createElement('div');
      brand.className = 'v2-brand';
      brand.innerHTML = '<span class="v2-brand-dot" aria-hidden="true"></span><span>随手传</span>';

      var actions = doc.createElement('div');
      actions.className = 'v2-header-actions';

      var hubBtn = doc.getElementById('btnTransferHub');
      if (hubBtn) {
        hubBtn.classList.add('v2-icon-btn');
        actions.appendChild(hubBtn);
      }

      var moreBtn = doc.createElement('button');
      moreBtn.type = 'button';
      moreBtn.id = 'btnMoreMenu';
      moreBtn.className = 'v2-icon-btn';
      moreBtn.setAttribute('aria-haspopup', 'menu');
      moreBtn.setAttribute('aria-expanded', 'false');
      moreBtn.textContent = '更多';
      actions.appendChild(moreBtn);

      header.insertBefore(brand, header.firstChild);
      header.appendChild(actions);

      var menu = doc.createElement('div');
      menu.id = 'v2MoreMenu';
      menu.setAttribute('role', 'menu');
      menu.hidden = true;
      menu.innerHTML =
        '<button type="button" class="v2-menu-item" id="v2MenuTheme"><span>切换外观</span><span class="v2-menu-sub" id="v2MenuThemeSub">浅色/深色</span></button>' +
        '<button type="button" class="v2-menu-item" id="v2MenuNotifyPerm"><span>系统通知</span><span class="v2-menu-sub" id="v2MenuNotifySub">检查中</span></button>' +
        '<button type="button" class="v2-menu-item" id="v2MenuNotifyTest"><span>发送测试通知</span><span class="v2-menu-sub">即时验证</span></button>' +
        '<div class="v2-menu-sep"></div>' +
        '<button type="button" class="v2-menu-item" id="v2MenuConnInsight"><span>连接透视</span><span class="v2-menu-sub">路径 / 四态切换</span></button>' +
        '<button type="button" class="v2-menu-item" id="v2MenuAbout"><span>关于随手传</span><span class="v2-menu-sub">版本信息</span></button>';
      doc.body.appendChild(menu);

      var syncMenuLabels = function () {
        var isDark = doc.documentElement.dataset.theme === 'dark' ||
          (!doc.documentElement.dataset.theme && win.matchMedia && win.matchMedia('(prefers-color-scheme: dark)').matches);
        var thSub = doc.getElementById('v2MenuThemeSub');
        if (thSub) thSub.textContent = isDark ? '当前深色' : '当前浅色';
        var ntSub = doc.getElementById('v2MenuNotifySub');
        if (ntSub) {
          var st = notifyCenter.getPermissionState();
          ntSub.textContent = st === 'granted' ? '已开启' : (st === 'ios_browser' ? '需添加主屏' : (st === 'denied' ? '已拒绝' : '未开启'));
        }
      };

      var closeMenu = function () {
        menu.hidden = true;
        moreBtn.setAttribute('aria-expanded', 'false');
      };

      moreBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        var nextHidden = !menu.hidden;
        menu.hidden = nextHidden;
        moreBtn.setAttribute('aria-expanded', nextHidden ? 'false' : 'true');
        if (!nextHidden) syncMenuLabels();
      });

      doc.addEventListener('click', function (e) {
        if (!menu.hidden && !menu.contains(e.target) && e.target !== moreBtn) {
          closeMenu();
        }
      });

      doc.getElementById('v2MenuTheme').addEventListener('click', function () {
        var origBtn = doc.getElementById('btnThemeToggle');
        if (origBtn) {
          origBtn.click();
        } else {
          var cur = doc.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
          doc.documentElement.dataset.theme = cur;
        }
        syncMenuLabels();
        closeMenu();
      });

      doc.getElementById('v2MenuNotifyPerm').addEventListener('click', function () {
        closeMenu();
        notifyCenter.requestPermission().then(syncMenuLabels);
      });

      doc.getElementById('v2MenuNotifyTest').addEventListener('click', function () {
        closeMenu();
        notifyCenter.sendTestNotification();
      });

      doc.getElementById('v2MenuConnInsight').addEventListener('click', function () {
        closeMenu();
        openConnInsight();
      });

      doc.getElementById('v2MenuAbout').addEventListener('click', function () {
        closeMenu();
        win.location.hash = '#about';
      });
    }

    // 2. 二维码纯白卡片衬底增强（兼容 ux-conn-card.js，深浅主题均保持 #ffffff 纯白底）
    var ensureQrCardWhite = function () {
      var qrDialog = doc.getElementById('qrDialog');
      var qrImg = doc.getElementById('qrImage');
      if (!qrDialog || !qrImg) return;
      if (!qrImg.closest('.v2-qr-white-box')) {
        var parentFrame = qrImg.closest('.ux-share-qr-frame');
        if (parentFrame) {
          parentFrame.classList.add('v2-qr-white-box');
        } else {
          var box = doc.createElement('div');
          box.className = 'v2-qr-white-box';
          qrImg.parentNode.insertBefore(box, qrImg);
          box.appendChild(qrImg);
        }
      }
      var codeText = doc.getElementById('qrCodeText');
      if (codeText && !codeText.dataset.v2CopyBound) {
        codeText.dataset.v2CopyBound = '1';
        codeText.title = '点击复制房间码';
        codeText.addEventListener('click', function () {
          if (win.roomController && typeof win.roomController._copyRoomCode === 'function') {
            win.roomController._copyRoomCode(codeText);
          }
        });
      }
    };
    var bindQrEnhance = function () {
      ensureQrCardWhite();
      var qrDlg = doc.getElementById('qrDialog');
      if (qrDlg && !qrDlg.dataset.v2QrObserved && typeof MutationObserver === 'function') {
        qrDlg.dataset.v2QrObserved = '1';
        new MutationObserver(ensureQrCardWhite).observe(qrDlg, { attributes: true, childList: true, subtree: true });
      }
    };
    setTimeout(bindQrEnhance, 0);

    // 3. 多任务并发悬浮胶囊（#v2TransferDock）
    var dock = doc.createElement('section');
    dock.id = 'v2TransferDock';
    dock.setAttribute('aria-label', '并发传输进度');
    dock.hidden = true;
    dock.innerHTML =
      '<div class="v2-dock-header" id="v2DockHeader"><span id="v2DockTitle">正在传输</span><span id="v2DockToggle">收起</span></div>' +
      '<div class="v2-dock-list" id="v2DockList"></div>';
    doc.body.appendChild(dock);

    var dockCollapsed = false;
    var dockList = doc.getElementById('v2DockList');
    var dockTitle = doc.getElementById('v2DockTitle');
    var dockToggle = doc.getElementById('v2DockToggle');
    doc.getElementById('v2DockHeader').addEventListener('click', function () {
      dockCollapsed = !dockCollapsed;
      dockList.hidden = dockCollapsed;
      dockToggle.textContent = dockCollapsed ? '展开' : '收起';
    });

    var batchSnapshots = new Map(); // peerId -> snapshot
    var expandedBatches = new Set(); // batchId

    var stateLabelMap = {
      queued: '排队中',
      active: '传输中',
      paused: '已暂停',
      skipped: '已跳过',
      completed: '已完成',
      failed: '失败',
      cancelled: '已取消'
    };

    var renderBatchCard = function (batch) {
      var expanded = expandedBatches.has(batch.batchId);
      var card = doc.createElement('div');
      card.className = 'v2-task-card v2-batch-card' + (expanded ? ' is-expanded' : '');
      card.dataset.batchId = batch.batchId;

      var top = doc.createElement('div');
      top.className = 'v2-task-top';

      var title = doc.createElement('span');
      title.className = 'v2-task-title';
      title.textContent = '批量传输 ' + batch.completedCount + '/' + batch.totalCount + ' · ' + batch.progressPct + '%';

      var toggleBtn = doc.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'v2-batch-toggle';
      toggleBtn.textContent = expanded ? '收起' : '展开';
      toggleBtn.addEventListener('click', function () {
        if (expandedBatches.has(batch.batchId)) expandedBatches.delete(batch.batchId);
        else expandedBatches.add(batch.batchId);
        renderDock(tracker.listTasks());
      });

      top.appendChild(title);
      top.appendChild(toggleBtn);
      card.appendChild(top);

      var meta = doc.createElement('div');
      meta.className = 'v2-task-meta';
      var doneMb = (batch.transferredBytes / (1024 * 1024)).toFixed(1);
      var totMb = (batch.totalBytes / (1024 * 1024)).toFixed(1);
      meta.textContent = doneMb + ' / ' + totMb + ' MB' + (batch.failedCount ? (' · ' + batch.failedCount + ' 项待重试') : '');
      card.appendChild(meta);

      var bar = doc.createElement('div');
      bar.className = 'v2-task-track';
      var fill = doc.createElement('div');
      fill.className = 'v2-task-fill';
      fill.style.width = batch.progressPct + '%';
      bar.appendChild(fill);
      card.appendChild(bar);

      if (expanded) {
        var list = doc.createElement('div');
        list.className = 'v2-batch-items';
        batch.items.forEach(function (it) {
          var row = doc.createElement('div');
          row.className = 'v2-batch-item is-' + it.state;
          row.dataset.itemId = it.itemId;

          var info = doc.createElement('div');
          info.className = 'v2-batch-item-info';
          var nm = doc.createElement('span');
          nm.className = 'v2-batch-item-name';
          nm.textContent = it.name;
          var st = doc.createElement('span');
          st.className = 'v2-batch-item-state';
          st.textContent = stateLabelMap[it.state] || it.state;
          info.appendChild(nm);
          info.appendChild(st);
          row.appendChild(info);

          var ops = doc.createElement('div');
          ops.className = 'v2-batch-item-ops';
          var fireAction = function (action) {
            var ev = (typeof Events !== 'undefined' && Events) ? Events : win.Events;
            if (ev && typeof ev.fire === 'function') {
              ev.fire('batch-item-action', {
                peerId: batch.peerId,
                batchId: batch.batchId,
                itemId: it.itemId,
                action: action
              });
            }
          };
          if (it.canPause) {
            var bp = doc.createElement('button');
            bp.type = 'button';
            bp.className = 'v2-item-btn';
            bp.dataset.action = 'pause';
            bp.textContent = '暂停';
            bp.addEventListener('click', function () { fireAction('pause'); });
            ops.appendChild(bp);
          }
          if (it.canResume) {
            var br = doc.createElement('button');
            br.type = 'button';
            br.className = 'v2-item-btn is-primary';
            br.dataset.action = 'resume';
            br.textContent = '继续';
            br.addEventListener('click', function () { fireAction('resume'); });
            ops.appendChild(br);
          }
          if (it.canSkip) {
            var bs = doc.createElement('button');
            bs.type = 'button';
            bs.className = 'v2-item-btn';
            bs.dataset.action = 'skip';
            bs.textContent = '跳过';
            bs.addEventListener('click', function () { fireAction('skip'); });
            ops.appendChild(bs);
          }
          if (it.canRetry && it.state !== 'paused') {
            var bt = doc.createElement('button');
            bt.type = 'button';
            bt.className = 'v2-item-btn is-primary';
            bt.dataset.action = 'retry';
            bt.textContent = '重试';
            bt.addEventListener('click', function () { fireAction('retry'); });
            ops.appendChild(bt);
          }
          row.appendChild(ops);
          list.appendChild(row);
        });
        card.appendChild(list);
      }
      return card;
    };

    var renderDock = function (tasks) {
      var legacyBar = doc.getElementById('transferBar');
      var activeBatches = [];
      batchSnapshots.forEach(function (snap) {
        if (snap && Array.isArray(snap.batches)) {
          snap.batches.forEach(function (b) {
            if (b.totalCount > 1 && (b.hasPending || b.failedCount > 0)) {
              activeBatches.push(b);
            }
          });
        }
      });
      var batchIdsCovered = new Set(activeBatches.map(function (b) { return b.batchId; }));
      var visibleTasks = (tasks || []).filter(function (t) { return !t.batchId || !batchIdsCovered.has(t.batchId); });
      if (!visibleTasks.length && !activeBatches.length) {
        dock.hidden = true;
        return;
      }
      dock.hidden = false;
      if (legacyBar) legacyBar.hidden = true;
      var activeCount = visibleTasks.filter(function (t) { return t.state === 'active'; }).length +
        activeBatches.filter(function (b) { return b.activeCount > 0; }).length;
      var totalItemCount = visibleTasks.length + activeBatches.length;
      dockTitle.textContent = activeCount > 0 ? ('正在传输 · ' + activeCount + ' 个并发任务') : ('传输状态 · ' + totalItemCount + ' 项');
      dockList.innerHTML = '';
      activeBatches.forEach(function (batch) {
        dockList.appendChild(renderBatchCard(batch));
      });
      tasks = visibleTasks;
      tasks.forEach(function (t) {
        var card = doc.createElement('div');
        card.className = 'v2-task-card';
        card.dataset.transferId = t.transferId;
        card.dataset.peerId = t.peerId;
        var pct = Math.round((t.progress || 0) * 100);
        var dirText = t.direction === 'receiving' ? '接收' : '发送';
        var rateText = t.state === 'failed'
          ? (t.reason || '传输已中断')
          : (formatBytesLocal(t.sent) + ' / ' + formatBytesLocal(t.total) + ' · ' + (t.bps >= 1024 ? formatRateLocal(t.bps) : '计算中…') + (t.etaSec ? (' · 约 ' + t.etaSec + 's') : ''));

        var top = doc.createElement('div');
        top.className = 'v2-task-top';
        var titleSpan = doc.createElement('span');
        titleSpan.className = 'v2-task-title';
        titleSpan.textContent = dirText + ' · ' + t.name;
        top.appendChild(titleSpan);

        var actBtn = doc.createElement('button');
        actBtn.type = 'button';
        actBtn.className = 'v2-task-btn';
        if (t.state === 'failed' && t.retryable) {
          actBtn.textContent = '重试';
          actBtn.addEventListener('click', function () {
            var p = win.peersManager && win.peersManager.peers && win.peersManager.peers[t.peerId];
            if (p && typeof p.retryLastFile === 'function') p.retryLastFile();
          });
        } else if (t.state === 'active' && t.direction === 'sending') {
          actBtn.textContent = '取消';
          actBtn.addEventListener('click', function () {
            var p = win.peersManager && win.peersManager.peers && win.peersManager.peers[t.peerId];
            if (p && typeof p.cancelTransfer === 'function') p.cancelTransfer();
            else tracker.dismissTask(t.key);
          });
        } else {
          actBtn.textContent = pct + '%';
          actBtn.disabled = true;
        }
        top.appendChild(actBtn);

        var meta = doc.createElement('div');
        meta.className = 'v2-task-meta';
        meta.textContent = rateText;

        var track = doc.createElement('div');
        track.className = 'v2-task-track';
        var fill = doc.createElement('div');
        fill.className = 'v2-task-fill';
        fill.style.width = pct + '%';
        track.appendChild(fill);

        card.appendChild(top);
        card.appendChild(meta);
        card.appendChild(track);
        dockList.appendChild(card);
      });
    };

    tracker.onChange(renderDock);

    if (typeof Events !== 'undefined' && typeof Events.on === 'function') {
      Events.on('batch-queue-updated', function (e) {
        var d = e && e.detail;
        if (d && d.peerId && d.snapshot) {
          batchSnapshots.set(d.peerId, d.snapshot);
          renderDock(tracker.listTasks());
        }
      });
      Events.on('transfer-state', function (e) { tracker.upsertState(e.detail); });
      Events.on('transfer-progress', function (e) { tracker.updateProgress(e.detail); });
      Events.on('transfer-reset', function (e) {
        if (e.detail) tracker.resetPeer(e.detail.peerId, e.detail.reason, !!e.detail.retryable);
      });
      Events.on('peer-left', function (e) {
        if (e.detail) tracker.resetPeer(e.detail, '对方已离网', false);
      });
      Events.on('conn-mode-change', function (e) {
        if (!e.detail || !e.detail.peerId) return;
        var el = doc.getElementById(e.detail.peerId);
        if (el) el.dataset.pathMode = e.detail.mode || 'auto';
      });
    }

    // 4. 二级「连接透视」抽屉（优先联动 #connInsightModal，兜底 #v2ConnInsightDrawer 保障始终可用）
    var insightDrawer = doc.createElement('div');
    insightDrawer.id = 'v2ConnInsightDrawer';
    insightDrawer.hidden = true;
    insightDrawer.innerHTML =
      '<div class="v2-insight-panel" role="dialog" aria-modal="true" aria-label="连接透视">' +
      '  <div class="v2-insight-head"><h3 class="v2-insight-title">连接透视与通道切换</h3><button type="button" class="v2-icon-btn" id="v2CloseInsight">关闭</button></div>' +
      '  <div id="v2InsightBody"></div>' +
      '</div>';
    doc.body.appendChild(insightDrawer);

    var closeInsight = function () { insightDrawer.hidden = true; };
    doc.getElementById('v2CloseInsight').addEventListener('click', closeInsight);
    insightDrawer.addEventListener('click', function (e) {
      if (e.target === insightDrawer) closeInsight();
    });
    doc.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !insightDrawer.hidden) closeInsight();
    });

    var renderFallbackInsight = function () {
      var body = doc.getElementById('v2InsightBody');
      if (!body) return;
      var peers = Array.from(doc.querySelectorAll('x-peer'));
      body.innerHTML = '';
      if (!peers.length) {
        var empty = doc.createElement('div');
        empty.className = 'v2-insight-peer-meta';
        empty.textContent = '当前暂无已发现设备。连接同一局域网或加入房间码后，可在此查看实时路径、RTT 与四态手动切换。';
        body.appendChild(empty);
        return;
      }
      var modes = [
        { key: 'auto', label: '自动' },
        { key: 'lan', label: '局域网' },
        { key: 'wan', label: '公网直连' },
        { key: 'relay', label: '服务器中转' },
      ];
      peers.forEach(function (el) {
        var box = doc.createElement('div');
        box.className = 'v2-insight-peer';
        var name = (el.querySelector('.name') && el.querySelector('.name').textContent) || el.id;
        var pathText = (el.dataset && el.dataset.pathText) || '待建立通道';
        var devMeta = (el.dataset && el.dataset.deviceName) || '';
        var curMode = (el.dataset && el.dataset.pathMode) || 'auto';

        var title = doc.createElement('div');
        title.className = 'v2-insight-peer-name';
        title.textContent = name;
        var meta = doc.createElement('div');
        meta.className = 'v2-insight-peer-meta';
        meta.textContent = '当前路径：' + pathText + (devMeta ? (' · ' + devMeta) : '');

        var grp = doc.createElement('div');
        grp.className = 'v2-mode-group';
        modes.forEach(function (m) {
          var btn = doc.createElement('button');
          btn.type = 'button';
          btn.className = 'v2-mode-btn' + (curMode === m.key ? ' is-active' : '');
          btn.dataset.mode = m.key;
          btn.textContent = m.label;
          btn.addEventListener('click', function () {
            el.dataset.pathMode = m.key;
            if (typeof Events !== 'undefined' && typeof Events.fire === 'function') {
              Events.fire('conn-mode-change', { peerId: el.id, mode: m.key });
              Events.fire('notify-user', name + ' 已切换为「' + m.label + '」模式');
            }
            renderFallbackInsight();
          });
          grp.appendChild(btn);
        });

        box.appendChild(title);
        box.appendChild(meta);
        box.appendChild(grp);
        body.appendChild(box);
      });
    };

    var openConnInsight = function () {
      var firstPeer = doc.querySelector('x-peer');
      if (firstPeer && typeof Events !== 'undefined' && typeof Events.fire === 'function') {
        Events.fire('ux-open-conn-card', { peerId: firstPeer.id });
      }
      setTimeout(function () {
        var nativeModal = doc.getElementById('connInsightModal');
        var nativeVisible = nativeModal && !nativeModal.hidden && (
          nativeModal.hasAttribute('show') ||
          nativeModal.classList.contains('is-open') ||
          nativeModal.classList.contains('open') ||
          (win.getComputedStyle(nativeModal).display !== 'none' && win.getComputedStyle(nativeModal).visibility !== 'hidden' && Number(win.getComputedStyle(nativeModal).opacity || '1') > 0)
        );
        if (!nativeVisible) {
          renderFallbackInsight();
          insightDrawer.hidden = false;
        }
      }, 40);
    };
    win.v2OpenConnInsight = openConnInsight;
  }

  return {
    MultiTransferTracker: MultiTransferTracker,
    V2NotificationCenter: V2NotificationCenter,
    mountV2Ui: mountV2Ui,
  };
});
