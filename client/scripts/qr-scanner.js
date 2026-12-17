/*
 * 随手传（Suishouchuan）扫码加入房间模块
 * Modified by 网工2402第五组 on 2026-12-01
 * 依赖 jsQR v1.4.0（Apache-2.0，见 jsQR.min.js 与 LICENSE-jsQR.txt）
 * 功能：后置摄像头 5 fps 中心裁剪解码；相册/拍照兜底；关窗与切页立即释放摄像头
 */

const QR_SCAN_SIZE = 320;
const QR_ROOM_PATTERN = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/;

let _jsQrPromise = null;

/**
 * 按需加载 jsQR（约 257 KB）：首页不加载，只有用户点「扫码加入」时才拉取，
 * Promise 缓存保证只插入一次 script。
 */
function loadJsQrOnce() {
    if (typeof window.jsQR === 'function') return Promise.resolve(window.jsQR);
    if (_jsQrPromise) return _jsQrPromise;
    _jsQrPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'scripts/jsQR.min.js';
        script.async = true;
        script.onload = () => resolve(window.jsQR);
        script.onerror = () => {
            _jsQrPromise = null;
            reject(new Error('jsQR load failed'));
        };
        document.head.appendChild(script);
    });
    return _jsQrPromise;
}

class QrScanner {

    constructor() {
        this._stream = null;
        this._timer = null;
        this._video = null;
        this._canvas = null;
        this._ctx = null;
        this._active = false;
        this._bind();
    }

    _bind() {
        const btn = document.getElementById('btnScanQr');
        if (btn) {
            btn.addEventListener('click', () => {
                if (window.roomController && window.roomController._code) {
                    Events.fire('notify-user', '已在房间内，请先退出当前房间');
                    return;
                }
                if (window.roomController && typeof window.roomController.closeRoomModal === 'function') {
                    window.roomController.closeRoomModal();
                }
                this.open();
            });
        }
        const closeBtn = document.getElementById('btnScanQrClose');
        if (closeBtn) closeBtn.addEventListener('click', () => this.close());
        const fileInput = document.getElementById('qrFileInput');
        if (fileInput) {
            fileInput.addEventListener('change', (e) => this._onFileSelected(e));
        }
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) this.stopCamera();
        });
        window.addEventListener('pagehide', () => this.stopCamera());
    }

    open() {
        const modal = document.getElementById('qrScanModal');
        if (!modal) return;
        modal.setAttribute('show', 1);
        this._hint('将对方的房间二维码放入框内，自动识别');
        this._active = true;
        this._startCamera();
        loadJsQrOnce().catch(() => this._hint('扫码组件加载失败，请检查网络后重试（也可手动输入）'));
    }

    close() {
        this._active = false;
        this.stopCamera();
        const modal = document.getElementById('qrScanModal');
        if (modal) modal.removeAttribute('show');
    }

    async _startCamera() {
        this._video = document.getElementById('scanVideo');
        if (!this._video) return;
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            this._hint('当前浏览器不支持摄像头，请从相册选择二维码图片');
            return;
        }
        try {
            this._stream = await navigator.mediaDevices.getUserMedia({
                video: { facingMode: { ideal: 'environment' } },
                audio: false,
            });
            this._video.srcObject = this._stream;
            await this._video.play();
            this._canvas = document.createElement('canvas');
            this._canvas.width = QR_SCAN_SIZE;
            this._canvas.height = QR_SCAN_SIZE;
            this._ctx = this._canvas.getContext('2d', { willReadFrequently: true });
            clearInterval(this._timer);
            this._timer = setInterval(() => this._scanFrame(), 200);
        } catch (e) {
            if (!this._imageTried) {
                this._hint('无法打开摄像头，请允许摄像头权限，或从相册选择二维码图片');
            }
        }
    }

    /**
     * 统一释放摄像头：解码成功、关窗、切后台、pagehide 都走这里。
     */
    stopCamera() {
        clearInterval(this._timer);
        this._timer = null;
        if (this._stream) {
            this._stream.getTracks().forEach((track) => {
                try { track.stop(); } catch (e) {}
            });
            this._stream = null;
        }
        if (this._video) {
            try { this._video.srcObject = null; } catch (e) {}
        }
    }

    _hint(text) {
        const hint = document.getElementById('qrScanHint');
        if (hint) hint.textContent = text;
    }

    /**
     * 5 fps 采样：截取画面中心 75% 正方形并降采样到 320×320，再交给 jsQR。
     */
    _scanFrame() {
        if (!this._active || !this._video || !this._ctx) return;
        const vw = this._video.videoWidth;
        const vh = this._video.videoHeight;
        if (!vw || !vh) return;
        const side = Math.floor(Math.min(vw, vh) * 0.75);
        const sx = Math.floor((vw - side) / 2);
        const sy = Math.floor((vh - side) / 2);
        this._ctx.drawImage(this._video, sx, sy, side, side, 0, 0, QR_SCAN_SIZE, QR_SCAN_SIZE);
        const img = this._ctx.getImageData(0, 0, QR_SCAN_SIZE, QR_SCAN_SIZE);
        if (typeof window.jsQR !== 'function') return;
        const result = window.jsQR(img.data, QR_SCAN_SIZE, QR_SCAN_SIZE, { inversionAttempts: 'dontInvert' });
        if (result && result.data) this._applyScannedCode(result.data);
    }

    async _onFileSelected(e) {
        this._imageTried = true;
        const file = e.target.files && e.target.files[0];
        e.target.value = '';
        if (!file) return;
        try {
            await loadJsQrOnce();
            const image = await this._loadImage(file);
            const side = Math.min(image.width, image.height);
            const canvas = document.createElement('canvas');
            canvas.width = QR_SCAN_SIZE;
            canvas.height = QR_SCAN_SIZE;
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            const sx = (image.width - side) / 2;
            const sy = (image.height - side) / 2;
            ctx.drawImage(image, sx, sy, side, side, 0, 0, QR_SCAN_SIZE, QR_SCAN_SIZE);
            const img = ctx.getImageData(0, 0, QR_SCAN_SIZE, QR_SCAN_SIZE);
            const result = typeof window.jsQR === 'function'
                ? window.jsQR(img.data, QR_SCAN_SIZE, QR_SCAN_SIZE, { inversionAttempts: 'attemptBoth' })
                : null;
            if (result && result.data) {
                this._applyScannedCode(result.data);
            } else {
                this._hint('图片中没有识别到房间码，请重试或手动输入');
            }
        } catch (err) {
            this._hint('图片读取失败，请重试或手动输入');
        }
    }

    _loadImage(file) {
        if (typeof createImageBitmap === 'function') {
            return createImageBitmap(file);
        }
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = reject;
            img.src = URL.createObjectURL(file);
        });
    }

    _applyScannedCode(text) {
        const parsed = QrScanner.extractRoomCode(text);
        if (!parsed.ok) {
            this._hint(parsed.message);
            return;
        }
        this.close();
        Events.fire('notify-user', '已识别房间码 ' + parsed.code + '，正在加入…');
        if (window.roomController && typeof window.roomController.joinByCode === 'function') {
            window.roomController.joinByCode(parsed.code);
        } else if (window.serverConnection) {
            window.serverConnection.sendRoomJoin(parsed.code);
        }
    }

    /**
     * 从二维码文本提取 6 位房间码：支持 ?room=CODE 链接与裸码；
     * 出现 0/O/1/I/L 时给出明确提示（码表不含这些易混字符）。
     */
    static extractRoomCode(text) {
        let raw = String(text || '').trim();
        if (!raw) return { ok: false, message: '二维码内容为空' };
        if (/^https?:\/\//i.test(raw)) {
            try {
                raw = new URL(raw).searchParams.get('room') || '';
            } catch (e) {
                return { ok: false, message: '二维码链接无法解析' };
            }
        }
        const upper = raw.toUpperCase().replace(/[^0-9A-Z]/g, '');
        if (upper.length <= 6 && /[01OIL]/.test(upper)) {
            return { ok: false, message: '房间码不含 0/O/1/I/L，请核对后重试' };
        }
        const code = upper.slice(0, 6);
        if (!QR_ROOM_PATTERN.test(code)) {
            return { ok: false, message: '未识别到有效的 6 位房间码，请重试或手动输入' };
        }
        return { ok: true, code: code };
    }
}

window.QrScanner = QrScanner;
