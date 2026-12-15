/**
 * m3-resume-store.js —— Milestone 3 零 OOM 采样文件指纹与 OPFS 跨进程断点元数据存储
 *
 * 设计要点：
 *   1. 对任意大小文件（含 4 GiB+）仅读取 首 64 KiB + 中 64 KiB + 尾 64 KiB（<= 192 KiB），
 *      结合 name / size / lastModified 计算 SHA-256 采样指纹，峰值内存 < 256 KiB。
 *   2. 安全上下文走 WebCrypto crypto.subtle.digest('SHA-256')；非安全局域网 HTTP 环境自动回退
 *      内置零依赖纯 JS FIPS 180-4 SHA-256，与 WebCrypto 输出 100% 逐位一致。
 *   3. 伴随 OPFS .part 文件维护同名 .meta.json，提供 24 小时断点保护与跨刷新/重启续传索引。
 */
(function (globalScope) {
    'use strict';

    const SAMPLE_CHUNK_BYTES = 64 * 1024; // 64 KiB per region (head / mid / tail)
    const FULL_READ_LIMIT = SAMPLE_CHUNK_BYTES * 3; // 192 KiB
    const RESUME_META_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
    const META_FILE_RE = /^ssc-rx-([a-z0-9]+)-(\d+)\.meta\.json$/;
    const PART_SUFFIX = '.part';
    const META_SUFFIX = '.meta.json';

    // 纯 JS FIPS 180-4 SHA-256（无外部依赖，与 WebCrypto 逐位一致）
    const SHA256_K = new Uint32Array([
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ]);

    function rotr(x, n) {
        return (x >>> n) | (x << (32 - n));
    }

    function sha256PureHex(bytes) {
        const msg = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        const len = msg.length;
        const bitLenHi = Math.floor((len * 8) / 0x100000000);
        const bitLenLo = (len * 8) >>> 0;
        const paddedLen = ((len + 9 + 63) >> 6) << 6;
        const buf = new Uint8Array(paddedLen);
        buf.set(msg, 0);
        buf[len] = 0x80;
        const dv = new DataView(buf.buffer);
        dv.setUint32(paddedLen - 8, bitLenHi, false);
        dv.setUint32(paddedLen - 4, bitLenLo, false);

        let h0 = 0x6a09e667;
        let h1 = 0xbb67ae85;
        let h2 = 0x3c6ef372;
        let h3 = 0xa54ff53a;
        let h4 = 0x510e527f;
        let h5 = 0x9b05688c;
        let h6 = 0x1f83d9ab;
        let h7 = 0x5be0cd19;

        const w = new Uint32Array(64);
        for (let off = 0; off < paddedLen; off += 64) {
            for (let i = 0; i < 16; i++) {
                w[i] = dv.getUint32(off + i * 4, false);
            }
            for (let i = 16; i < 64; i++) {
                const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
                const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
                w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
            }
            let a = h0, b = h1, c = h2, d = h3;
            let e = h4, f = h5, g = h6, h = h7;
            for (let i = 0; i < 64; i++) {
                const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
                const ch = (e & f) ^ ((~e) & g);
                const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
                const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
                const maj = (a & b) ^ (a & c) ^ (b & c);
                const temp2 = (S0 + maj) >>> 0;
                h = g; g = f; f = e;
                e = (d + temp1) >>> 0;
                d = c; c = b; b = a;
                a = (temp1 + temp2) >>> 0;
            }
            h0 = (h0 + a) >>> 0;
            h1 = (h1 + b) >>> 0;
            h2 = (h2 + c) >>> 0;
            h3 = (h3 + d) >>> 0;
            h4 = (h4 + e) >>> 0;
            h5 = (h5 + f) >>> 0;
            h6 = (h6 + g) >>> 0;
            h7 = (h7 + h) >>> 0;
        }
        const out = [h0, h1, h2, h3, h4, h5, h6, h7];
        let hex = '';
        for (let i = 0; i < out.length; i++) {
            hex += out[i].toString(16).padStart(8, '0');
        }
        return hex;
    }

    function encodeUtf8(str) {
        if (typeof TextEncoder !== 'undefined') {
            return new TextEncoder().encode(String(str));
        }
        const s = unescape(encodeURIComponent(String(str)));
        const out = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
        return out;
    }

    async function readBlobSliceBytes(blobLike, start, end) {
        const sliced = blobLike.slice(start, end);
        if (typeof sliced.arrayBuffer === 'function') {
            return new Uint8Array(await sliced.arrayBuffer());
        }
        if (typeof FileReader !== 'undefined') {
            return await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(new Uint8Array(reader.result));
                reader.onerror = () => reject(reader.error || new Error('SLICE_READ_FAILED'));
                reader.readAsArrayBuffer(sliced);
            });
        }
        throw new Error('SLICE_UNSUPPORTED');
    }

    function bytesToHex(ab) {
        const view = new Uint8Array(ab);
        let hex = '';
        for (let i = 0; i < view.length; i++) {
            hex += view[i].toString(16).padStart(2, '0');
        }
        return hex;
    }

    /**
     * 零 OOM 采样文件指纹：
     *   - size <= 192 KiB: 全量采样
     *   - size > 192 KiB: 首 64 KiB + 中 64 KiB + 尾 64 KiB
     *   - 混合元数据前缀: v1|<name>|<size>|<lastModified>|
     */
    async function computeSampledFingerprint(file, opts) {
        const cfg = opts || {};
        if (!file || typeof file.slice !== 'function') {
            throw new Error('INVALID_FILE_FOR_FINGERPRINT');
        }
        const name = String(file.name || '');
        const size = Math.max(0, Number(file.size) || 0);
        const lastModified = Number(file.lastModified) || 0;
        const chunkBytes = Math.max(1024, Number(cfg.sampleChunkBytes) || SAMPLE_CHUNK_BYTES);
        const fullLimit = chunkBytes * 3;

        const headerBytes = encodeUtf8(`v1|${name}|${size}|${lastModified}|`);
        const parts = [headerBytes];
        let sampledBytes = 0;

        if (size === 0) {
            // 空文件仅哈希头
        } else if (size <= fullLimit) {
            const full = await readBlobSliceBytes(file, 0, size);
            parts.push(full);
            sampledBytes += full.byteLength;
        } else {
            const head = await readBlobSliceBytes(file, 0, chunkBytes);
            const midStart = Math.floor((size - chunkBytes) / 2);
            const mid = await readBlobSliceBytes(file, midStart, midStart + chunkBytes);
            const tail = await readBlobSliceBytes(file, size - chunkBytes, size);
            parts.push(head, mid, tail);
            sampledBytes += head.byteLength + mid.byteLength + tail.byteLength;
        }

        let totalLen = 0;
        for (let i = 0; i < parts.length; i++) totalLen += parts[i].byteLength;
        const combined = new Uint8Array(totalLen);
        let pos = 0;
        for (let i = 0; i < parts.length; i++) {
            combined.set(parts[i], pos);
            pos += parts[i].byteLength;
        }

        const subtle = cfg.subtle !== undefined
            ? cfg.subtle
            : (globalScope.crypto && globalScope.crypto.subtle ? globalScope.crypto.subtle : null);

        let hex;
        let engine = 'pure-js';
        if (subtle && typeof subtle.digest === 'function' && !cfg.forcePureJs) {
            try {
                const digest = await subtle.digest('SHA-256', combined.buffer);
                hex = bytesToHex(digest);
                engine = 'webcrypto';
            } catch (_) {
                hex = sha256PureHex(combined);
                engine = 'pure-js';
            }
        } else {
            hex = sha256PureHex(combined);
        }

        return {
            fingerprint: 'sha256-sample:' + hex,
            hex,
            engine,
            sampledBytes,
            fileSize: size
        };
    }

    function tempPartToMetaName(tempFileName) {
        const s = String(tempFileName || '');
        if (!s.endsWith(PART_SUFFIX)) return '';
        return s.slice(0, -PART_SUFFIX.length) + META_SUFFIX;
    }

    function metaNameToTempPart(metaFileName) {
        const s = String(metaFileName || '');
        if (!s.endsWith(META_SUFFIX)) return '';
        return s.slice(0, -META_SUFFIX.length) + PART_SUFFIX;
    }

    function isMetaExpired(meta, nowMs, ttlMs) {
        if (!meta || typeof meta !== 'object') return true;
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const ttl = typeof ttlMs === 'number' && ttlMs > 0 ? ttlMs : RESUME_META_TTL_MS;
        const updatedAt = Number(meta.updatedAt || meta.createdAt || 0);
        if (!Number.isFinite(updatedAt) || updatedAt <= 0) return true;
        return (now - updatedAt) > ttl;
    }

    async function writeTextToDir(rootDir, fileName, text) {
        const handle = await rootDir.getFileHandle(fileName, { create: true });
        if (typeof handle.createWritable === 'function') {
            const w = await handle.createWritable({ keepExistingData: false });
            await w.write(text);
            await w.close();
            return true;
        }
        return false;
    }

    async function readJsonFromDir(rootDir, fileName) {
        try {
            const handle = await rootDir.getFileHandle(fileName, { create: false });
            const file = await handle.getFile();
            const text = typeof file.text === 'function'
                ? await file.text()
                : new TextDecoder().decode(await file.arrayBuffer());
            const parsed = JSON.parse(text);
            return parsed && typeof parsed === 'object' ? parsed : null;
        } catch (_) {
            return null;
        }
    }

    async function getPartFileSize(rootDir, tempFileName) {
        try {
            const handle = await rootDir.getFileHandle(tempFileName, { create: false });
            const file = await handle.getFile();
            return Math.max(0, Number(file.size) || 0);
        } catch (_) {
            return -1;
        }
    }

    /**
     * OPFS 伴随 .meta.json 持久化元数据存储
     */
    function createOpfsMetaStore(opts) {
        const cfg = opts || {};
        const ttlMs = typeof cfg.ttlMs === 'number' && cfg.ttlMs > 0 ? cfg.ttlMs : RESUME_META_TTL_MS;
        const getDirectory = typeof cfg.getDirectory === 'function'
            ? cfg.getDirectory
            : (() => {
                const storage = cfg.storage || (globalScope.navigator && globalScope.navigator.storage);
                if (!storage || typeof storage.getDirectory !== 'function') return null;
                return () => storage.getDirectory();
            })();

        async function resolveRoot() {
            if (!getDirectory) return null;
            try {
                return await getDirectory();
            } catch (_) {
                return null;
            }
        }

        async function saveMeta(entry) {
            if (!entry || !entry.tempFileName) return false;
            const metaName = tempPartToMetaName(entry.tempFileName);
            if (!metaName) return false;
            const root = await resolveRoot();
            if (!root) return false;
            const now = typeof entry.updatedAt === 'number' ? entry.updatedAt : Date.now();
            const payload = {
                version: 1,
                resumeKey: String(entry.resumeKey || ''),
                fileFingerprint: String(entry.fileFingerprint || ''),
                fileName: String(entry.fileName || ''),
                fileSize: Math.max(0, Number(entry.fileSize) || 0),
                mime: String(entry.mime || 'application/octet-stream'),
                persistedOffset: Math.max(0, Math.floor(Number(entry.persistedOffset) || 0)),
                tempFileName: String(entry.tempFileName),
                batchId: entry.batchId || null,
                itemId: entry.itemId || null,
                status: String(entry.status || 'in_progress'),
                createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : now,
                updatedAt: now
            };
            try {
                return await writeTextToDir(root, metaName, JSON.stringify(payload));
            } catch (_) {
                return false;
            }
        }

        async function loadMeta(tempFileName) {
            const metaName = tempPartToMetaName(tempFileName);
            if (!metaName) return null;
            const root = await resolveRoot();
            if (!root) return null;
            return await readJsonFromDir(root, metaName);
        }

        async function deleteMeta(tempFileName) {
            const metaName = tempPartToMetaName(tempFileName);
            if (!metaName) return false;
            const root = await resolveRoot();
            if (!root || typeof root.removeEntry !== 'function') return false;
            try {
                await root.removeEntry(metaName);
                return true;
            } catch (_) {
                return false;
            }
        }

        async function scanDirectoryMetas(nowMs) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            const root = await resolveRoot();
            const result = { valid: [], expired: [], broken: [] };
            if (!root || typeof root.entries !== 'function') return result;
            for await (const pair of root.entries()) {
                const name = pair[0];
                const handle = pair[1];
                if (!handle || handle.kind !== 'file') continue;
                if (!META_FILE_RE.test(name)) continue;
                const meta = await readJsonFromDir(root, name);
                const expectedPart = metaNameToTempPart(name);
                if (!meta || meta.tempFileName !== expectedPart || !meta.fileSize) {
                    result.broken.push({ metaName: name, tempFileName: expectedPart });
                    continue;
                }
                const partSize = await getPartFileSize(root, expectedPart);
                if (partSize < 0) {
                    result.broken.push({ metaName: name, tempFileName: expectedPart });
                    continue;
                }
                if (meta.status === 'completed' || isMetaExpired(meta, now, ttlMs)) {
                    result.expired.push({ metaName: name, tempFileName: expectedPart, meta, partSize });
                    continue;
                }
                const effectiveOffset = Math.min(
                    Math.max(0, Math.floor(Number(meta.persistedOffset) || 0)),
                    partSize,
                    Math.max(0, Number(meta.fileSize) || 0)
                );
                result.valid.push({
                    metaName: name,
                    tempFileName: expectedPart,
                    partSize,
                    effectiveOffset,
                    meta: Object.assign({}, meta, { persistedOffset: effectiveOffset })
                });
            }
            result.valid.sort((a, b) => (b.meta.updatedAt || 0) - (a.meta.updatedAt || 0));
            return result;
        }

        async function getProtectedTempFileNames(nowMs) {
            const scanned = await scanDirectoryMetas(nowMs);
            const protectedNames = new Set();
            for (let i = 0; i < scanned.valid.length; i++) {
                protectedNames.add(scanned.valid[i].tempFileName);
            }
            return { protectedNames, scanned };
        }

        async function findMatchingMeta(query) {
            if (!query) return null;
            const now = typeof query.now === 'number' ? query.now : Date.now();
            const qFp = String(query.fileFingerprint || '');
            const qKey = String(query.resumeKey || '');
            const qName = String(query.fileName || query.name || '');
            const qSize = Number(query.fileSize !== undefined ? query.fileSize : query.size) || 0;
            if (!qSize || (!qFp && !qKey)) return null;

            const scanned = await scanDirectoryMetas(now);
            for (let i = 0; i < scanned.valid.length; i++) {
                const item = scanned.valid[i];
                const m = item.meta;
                if (m.fileSize !== qSize) continue;
                if (qFp && m.fileFingerprint) {
                    if (m.fileFingerprint === qFp && item.effectiveOffset > 0 && item.effectiveOffset < qSize) {
                        return Object.assign({}, m, {
                            persistedOffset: item.effectiveOffset,
                            actualPartSize: item.partSize
                        });
                    }
                    continue;
                }
                if (qKey && m.resumeKey === qKey && (!qName || m.fileName === qName)) {
                    if (item.effectiveOffset > 0 && item.effectiveOffset < qSize) {
                        return Object.assign({}, m, {
                            persistedOffset: item.effectiveOffset,
                            actualPartSize: item.partSize
                        });
                    }
                }
            }
            return null;
        }

        async function purgeExpiredMetas(nowMs) {
            const root = await resolveRoot();
            if (!root || typeof root.removeEntry !== 'function') {
                return { removedMetas: 0, removedParts: 0, protectedNames: new Set() };
            }
            const { protectedNames, scanned } = await getProtectedTempFileNames(nowMs);
            let removedMetas = 0;
            let removedParts = 0;
            const toClean = scanned.expired.concat(scanned.broken);
            for (let i = 0; i < toClean.length; i++) {
                const it = toClean[i];
                try {
                    await root.removeEntry(it.metaName);
                    removedMetas++;
                } catch (_) { /* ignore */ }
                if (it.tempFileName && !protectedNames.has(it.tempFileName)) {
                    try {
                        await root.removeEntry(it.tempFileName);
                        removedParts++;
                    } catch (_) { /* ignore */ }
                }
            }
            return { removedMetas, removedParts, protectedNames };
        }

        return {
            ttlMs,
            saveMeta,
            loadMeta,
            deleteMeta,
            scanDirectoryMetas,
            getProtectedTempFileNames,
            findMatchingMeta,
            purgeExpiredMetas
        };
    }

    const api = {
        SAMPLE_CHUNK_BYTES,
        FULL_READ_LIMIT,
        RESUME_META_TTL_MS,
        META_FILE_RE,
        sha256PureHex,
        computeSampledFingerprint,
        tempPartToMetaName,
        metaNameToTempPart,
        isMetaExpired,
        createOpfsMetaStore
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    if (globalScope) {
        globalScope.M3ResumeStore = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
