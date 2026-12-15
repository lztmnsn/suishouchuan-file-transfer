/*
 * 随手传（Suishouchuan）运行统计与日志模块
 * Modified by 网工2402第五组 on 2026-11-30
 * Based on Snapdrop (commit f88d46e, GPL-3.0 License)
 * Changes: 新增模块，结构化 JSON 日志、看板计数与 5 分钟快照落盘（FR-24、FR-36）
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

class Metrics {
    /**
     * @param {object} config 运行配置
     */
    constructor(config) {
        this._config = config;
        this._startedAt = Date.now();
        this._totals = {
            wsConnections: 0,
            roomsCreated: 0,
            roomJoins: 0,
            iceConfigIssued: 0,
            blockedMalformedMsg: 0,
            blockedAuthSpoof: 0,
            blockedRateLimit: 0,
            transfersCancelled: 0,
        };
        this._hourly = []; // 最近 24 个小时桶
        this._lastPersist = 0;
        this._persistTimer = setInterval(() => this.persist(), this._config.statsIntervalMs);
        if (this._persistTimer.unref) this._persistTimer.unref();
        this._logQueue = [];
    }

    /**
     * 计数加一。
     */
    inc(name, n) {
        if (this._totals[name] === undefined) this._totals[name] = 0;
        this._totals[name] += (n || 1);
    }

    /**
     * 结构化日志：每行一个 JSON，字段固定为时间、级别、事件。
     * 不记录文件名、文字内容与完整来源地址（NF-19）。
     */
    log(level, event, fields) {
        const record = Object.assign({
            ts: new Date().toISOString(),
            level,
            event,
        }, fields || {});
        if (this._config.logToStdout) {
            // 控制台输出走 stdout，由 journald 收集
            process.stdout.write(JSON.stringify(record) + '\n');
        } else {
            this._logQueue.push(record);
            if (this._logQueue.length > 500) this._logQueue.shift();
        }
        this._tickHour(record);
    }

    _tickHour(record) {
        const hour = record.ts.slice(0, 13);
        let bucket = this._hourly[this._hourly.length - 1];
        if (!bucket || bucket.hour !== hour) {
            bucket = { hour, connections: 0, rooms: 0, blocked: 0 };
            this._hourly.push(bucket);
            if (this._hourly.length > 24) this._hourly.shift();
        }
        if (record.event === 'ws-connect') bucket.connections++;
        if (record.event === 'room-created') bucket.rooms++;
        if (typeof record.event === 'string' && record.event.indexOf('blocked') === 0) bucket.blocked++;
    }

    /**
     * 运行看板数据。
     */
    snapshot() {
        const mem = process.memoryUsage();
        return {
            version: this._config.version,
            startedAt: new Date(this._startedAt).toISOString(),
            uptimeSec: Math.floor((Date.now() - this._startedAt) / 1000),
            realtime: {
                onlinePeers: 0,
                lanRooms: 0,
                codeRooms: 0,
                memoryRssMB: Math.round(mem.rss / 1048576 * 10) / 10,
                heapUsedMB: Math.round(mem.heapUsed / 1048576 * 10) / 10,
            },
            totals: Object.assign({}, this._totals),
            hourlyBuckets: this._hourly.slice(-24),
        };
    }

    /**
     * 每 5 分钟把统计快照写入磁盘，服务重启后仍可追溯历史总量。
     */
    persist() {
        try {
            const dir = path.dirname(this._config.statsFile);
            fs.mkdirSync(dir, { recursive: true });
            const data = this.snapshot();
            fs.writeFileSync(this._config.statsFile, JSON.stringify(data, null, 2));
            this._lastPersist = Date.now();
        } catch (err) {
            this.log('warn', 'stats-persist-failed', { message: String(err.message).slice(0, 120) });
        }
    }

    /**
     * 进程内存（MB），供健康检查使用。
     */
    static rssMB() {
        return Math.round(process.memoryUsage().rss / 1048576 * 10) / 10;
    }
}

module.exports = { Metrics };
