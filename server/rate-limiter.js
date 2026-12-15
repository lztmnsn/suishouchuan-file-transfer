/*
 * 随手传（Suishouchuan）限流模块
 * Modified by 网工2402第五组 on 2026-11-30
 * Based on Snapdrop (commit f88d46e, GPL-3.0 License)
 * Changes: 新增模块，滑动窗口限流，修复基线缺陷 D-13
 */

/**
 * 基于时间戳数组的滑动窗口限流器。
 * 每个键只保留窗口期内的命中记录，定期清理空键，避免长时间运行内存增长。
 */
class SlidingWindowLimiter {
    /**
     * @param {number} limit 窗口内允许的次数
     * @param {number} windowMs 窗口长度，默认 60 秒
     */
    constructor(limit, windowMs) {
        this.limit = limit;
        this.windowMs = windowMs || 60 * 1000;
        this.hits = new Map();
    }

    /**
     * 尝试消费一次配额。
     * 返回 { ok: true, remaining } 或 { ok: false, retryAfterSec }。
     */
    allow(key, now) {
        const ts = now || Date.now();
        const cutoff = ts - this.windowMs;
        let arr = this.hits.get(key);
        if (!arr) {
            arr = [];
            this.hits.set(key, arr);
        }
        while (arr.length > 0 && arr[0] <= cutoff) arr.shift();
        if (arr.length >= this.limit) {
            const retryAfterSec = Math.max(1, Math.ceil((arr[0] + this.windowMs - ts) / 1000));
            return { ok: false, retryAfterSec, remaining: 0 };
        }
        arr.push(ts);
        return { ok: true, remaining: this.limit - arr.length };
    }

    /**
     * 清理窗口外的记录与空键。
     */
    gc(now) {
        const ts = now || Date.now();
        const cutoff = ts - this.windowMs;
        for (const [key, arr] of this.hits.entries()) {
            while (arr.length > 0 && arr[0] <= cutoff) arr.shift();
            if (arr.length === 0) this.hits.delete(key);
        }
    }

    /**
     * 当前键在窗口内的计数。
     */
    count(key, now) {
        const ts = now || Date.now();
        const cutoff = ts - this.windowMs;
        const arr = this.hits.get(key) || [];
        let n = 0;
        for (const t of arr) if (t > cutoff) n++;
        return n;
    }
}

module.exports = { SlidingWindowLimiter };
