/*
 * 随手传（Suishouchuan）OPFS Dedicated Worker 同步写盘器（Phase 2B-2A / A1）
 * 职责：
 *   1. 在独立 Worker 线程使用 FileSystemSyncAccessHandle 顺序/随机偏移写入 OPFS；
 *   2. 同时兼容 Safari/iOS WebKit（不支持主线程 createWritable）与 Chrome/Edge/Firefox；
 *   3. 严格控制句柄生命周期：finalize 先 flush 再 close 释放独占锁，主线程方可安全 getFile()；
 *   4. abort/异常时关闭句柄并清理未完成临时文件，不留磁盘垃圾。
 */
(function (globalScope) {
    'use strict';

    function createOpfsWorkerHandler(env) {
        const storage = env && env.storage ? env.storage : null;
        let rootDir = null;
        let currentFileName = '';
        let accessHandle = null;
        let writtenSize = 0;

        async function closeHandleSafely() {
            const h = accessHandle;
            accessHandle = null;
            if (!h) return;
            try {
                if (typeof h.flush === 'function') h.flush();
            } catch (_) {}
            try {
                if (typeof h.close === 'function') h.close();
            } catch (_) {}
        }

        async function removeTempFileSafely(name) {
            if (!rootDir || !name || typeof rootDir.removeEntry !== 'function') return;
            try {
                await rootDir.removeEntry(name);
            } catch (_) {
                // NotFoundError 或已被移除时忽略
            }
        }

        async function handleMessage(msg) {
            const req = msg && typeof msg === 'object' ? msg : {};
            const id = req.id;
            const type = req.type;

            try {
                if (type === 'init') {
                    const fileName = String(req.fileName || '').trim();
                    if (!fileName || fileName.indexOf('/') >= 0 || fileName.indexOf('\\') >= 0) {
                        return { id, ok: false, code: 'INVALID_FILENAME', error: '非法临时文件名' };
                    }
                    if (!storage || typeof storage.getDirectory !== 'function') {
                        return { id, ok: false, code: 'OPFS_UNAVAILABLE', error: '当前 Worker 环境不支持 OPFS' };
                    }
                    await closeHandleSafely();
                    rootDir = await storage.getDirectory();
                    const fileHandle = await rootDir.getFileHandle(fileName, { create: true });
                    if (typeof fileHandle.createSyncAccessHandle !== 'function') {
                        return {
                            id,
                            ok: false,
                            code: 'SYNC_HANDLE_UNSUPPORTED',
                            error: '当前浏览器不支持 createSyncAccessHandle',
                        };
                    }
                    accessHandle = await fileHandle.createSyncAccessHandle();
                    currentFileName = fileName;
                    writtenSize = typeof accessHandle.getSize === 'function' ? Number(accessHandle.getSize()) || 0 : 0;
                    if (req.reset && writtenSize > 0 && typeof accessHandle.truncate === 'function') {
                        accessHandle.truncate(0);
                        writtenSize = 0;
                    }
                    return { id, ok: true, size: writtenSize, fileName: currentFileName };
                }

                if (type === 'write') {
                    if (!accessHandle) {
                        return { id, ok: false, code: 'NOT_INITIALIZED', error: '写入句柄尚未初始化' };
                    }
                    const offset = Number(req.offset);
                    if (!Number.isFinite(offset) || offset < 0) {
                        return { id, ok: false, code: 'INVALID_OFFSET', error: '无效写入偏移量' };
                    }
                    const raw = req.buffer;
                    let view = null;
                    if (raw instanceof Uint8Array) {
                        view = raw;
                    } else if (ArrayBuffer.isView(raw)) {
                        view = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
                    } else if (raw instanceof ArrayBuffer) {
                        view = new Uint8Array(raw);
                    } else {
                        return { id, ok: false, code: 'INVALID_BUFFER', error: '无效二进制写入缓冲' };
                    }
                    if (view.byteLength === 0) {
                        return { id, ok: true, written: 0, offset, size: writtenSize };
                    }
                    const written = Number(accessHandle.write(view, { at: offset }));
                    if (written !== view.byteLength) {
                        return {
                            id,
                            ok: false,
                            code: 'SHORT_WRITE',
                            error: '写入字节不完整：expect=' + view.byteLength + ' got=' + written,
                        };
                    }
                    const endOffset = offset + written;
                    if (endOffset > writtenSize) writtenSize = endOffset;
                    return { id, ok: true, written, offset: endOffset, size: writtenSize };
                }

                if (type === 'truncate') {
                    if (!accessHandle) {
                        return { id, ok: false, code: 'NOT_INITIALIZED', error: '写入句柄尚未初始化' };
                    }
                    const targetSize = Math.max(0, Math.floor(Number(req.size) || 0));
                    if (typeof accessHandle.truncate === 'function') {
                        accessHandle.truncate(targetSize);
                    }
                    if (typeof accessHandle.flush === 'function') {
                        accessHandle.flush();
                    }
                    writtenSize = typeof accessHandle.getSize === 'function'
                        ? Number(accessHandle.getSize()) || targetSize
                        : targetSize;
                    return { id, ok: true, size: writtenSize };
                }

                if (type === 'flush') {
                    if (!accessHandle) {
                        return { id, ok: false, code: 'NOT_INITIALIZED', error: '写入句柄尚未初始化' };
                    }
                    if (typeof accessHandle.flush === 'function') {
                        accessHandle.flush();
                    }
                    writtenSize = typeof accessHandle.getSize === 'function'
                        ? Number(accessHandle.getSize()) || writtenSize
                        : writtenSize;
                    return { id, ok: true, size: writtenSize };
                }

                if (type === 'finalize') {
                    if (!accessHandle) {
                        return { id, ok: false, code: 'NOT_INITIALIZED', error: '写入句柄尚未初始化' };
                    }
                    if (typeof accessHandle.flush === 'function') {
                        accessHandle.flush();
                    }
                    const finalSize = typeof accessHandle.getSize === 'function'
                        ? Number(accessHandle.getSize()) || writtenSize
                        : writtenSize;
                    const h = accessHandle;
                    accessHandle = null;
                    h.close();
                    return { id, ok: true, size: finalSize, fileName: currentFileName };
                }

                if (type === 'abort') {
                    const nameToRemove = currentFileName;
                    const removeFile = req.removeFile !== false;
                    await closeHandleSafely();
                    currentFileName = '';
                    writtenSize = 0;
                    if (removeFile && nameToRemove) {
                        await removeTempFileSafely(nameToRemove);
                    }
                    return { id, ok: true, removed: !!(removeFile && nameToRemove) };
                }

                return { id, ok: false, code: 'UNKNOWN_CMD', error: '未知 Worker 指令：' + String(type) };
            } catch (err) {
                const name = err && err.name ? String(err.name) : 'WorkerError';
                const message = err && err.message ? String(err.message) : String(err);
                return { id, ok: false, code: name, error: message };
            }
        }

        return { handleMessage };
    }

    if (typeof globalScope !== 'undefined') {
        globalScope.__createOpfsWorkerHandler = createOpfsWorkerHandler;
    }

    // 真实 Dedicated Worker 上下文自动挂载 onmessage 监听
    if (
        typeof globalScope !== 'undefined' &&
        typeof globalScope.postMessage === 'function' &&
        typeof globalScope.document === 'undefined'
    ) {
        const handler = createOpfsWorkerHandler({
            storage: globalScope.navigator && globalScope.navigator.storage
                ? globalScope.navigator.storage
                : null,
        });
        globalScope.onmessage = function (ev) {
            const req = ev && ev.data ? ev.data : {};
            handler.handleMessage(req).then(function (resp) {
                globalScope.postMessage(resp);
            });
        };
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { createOpfsWorkerHandler };
    }
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this));
