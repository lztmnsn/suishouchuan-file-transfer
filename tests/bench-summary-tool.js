'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

function parseArgs(argv) {
    const args = { _: [] };
    for (let i = 0; i < argv.length; i += 1) {
        const token = argv[i];
        if (token.startsWith('--')) {
            const key = token.slice(2);
            const next = argv[i + 1];
            if (!next || next.startsWith('--')) {
                args[key] = true;
            } else {
                args[key] = next;
                i += 1;
            }
        } else {
            args._.push(token);
        }
    }
    return args;
}

function toBool(val, label) {
    if (val === true || val === 'true' || val === '1') return true;
    if (val === false || val === 'false' || val === '0') return false;
    throw new Error(`Invalid boolean for --${label}: ${val}`);
}

function toNumber(val, label) {
    const num = Number(val);
    if (!Number.isFinite(num)) {
        throw new Error(`Invalid number for --${label}: ${val}`);
    }
    return num;
}

function atomicWriteJson(filePath, data) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, filePath);
}

function loadOrCreate(filePath, version = 'v1.0.6-rc5') {
    if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (!Array.isArray(parsed.runs)) parsed.runs = [];
        return parsed;
    }
    return {
        schemaVersion: 1,
        project: 'suishouchuan',
        version,
        updatedAt: new Date().toISOString(),
        runs: [],
        summary: {},
    };
}

function recomputeSummary(doc) {
    const runs = doc.runs || [];
    let passedRuns = 0;
    let failedRuns = 0;
    let currentStreak = 0;
    let maxConsecutivePass = 0;
    let maxTextRttMs = 0;
    let allSha256Matched = runs.length > 0;
    let allProgressReset = runs.length > 0;
    let totalConsoleErrors = 0;
    const sizes = new Set();
    const modes = new Set();

    for (const r of runs) {
        if (r.passed) {
            passedRuns += 1;
            currentStreak += 1;
            if (currentStreak > maxConsecutivePass) maxConsecutivePass = currentStreak;
            sizes.add(r.sizeMb);
            modes.add(r.mode);
        } else {
            failedRuns += 1;
            currentStreak = 0;
        }
        if (typeof r.textRttMs === 'number' && r.textRttMs > maxTextRttMs) {
            maxTextRttMs = r.textRttMs;
        }
        if (r.sha256Match !== true) allSha256Matched = false;
        if (r.progressReset !== true) allProgressReset = false;
        totalConsoleErrors += Number(r.consoleErrors || 0);
    }

    doc.updatedAt = new Date().toISOString();
    doc.summary = {
        totalRuns: runs.length,
        passedRuns,
        failedRuns,
        maxConsecutivePass,
        coveredSizesMb: Array.from(sizes).sort((a, b) => a - b),
        coveredModes: Array.from(modes).sort(),
        maxTextRttMs,
        allSha256Matched,
        allProgressReset,
        totalConsoleErrors,
    };
    return doc;
}

function cmdInit(filePath, version) {
    const doc = loadOrCreate(filePath, version);
    if (version) doc.version = version;
    recomputeSummary(doc);
    atomicWriteJson(filePath, doc);
    console.log(`BENCH_INIT_OK path=${filePath} version=${doc.version} runs=${doc.runs.length}`);
}

function cmdRecord(filePath, args) {
    const version = String(args.version || 'v1.0.6-rc5');
    const scenario = String(args.scenario || '').trim();
    const mode = String(args.mode || '').trim();
    if (!scenario) throw new Error('Missing --scenario');
    if (!['local', 'lan', 'wan', 'relay'].includes(mode)) {
        throw new Error(`Invalid --mode: ${mode}`);
    }

    const entry = {
        scenario,
        version,
        mode,
        sizeMb: toNumber(args['size-mb'], 'size-mb'),
        elapsedSec: toNumber(args['elapsed-sec'], 'elapsed-sec'),
        throughputMbps: toNumber(args['throughput-mbps'], 'throughput-mbps'),
        textRttMs: toNumber(args['text-rtt-ms'], 'text-rtt-ms'),
        sha256Match: toBool(args['sha256-match'], 'sha256-match'),
        progressReset: toBool(args['progress-reset'], 'progress-reset'),
        consoleErrors: toNumber(args['console-errors'], 'console-errors'),
        runIndex: toNumber(args['run-index'], 'run-index'),
        passed: toBool(args.passed, 'passed'),
        note: String(args.note || ''),
        recordedAt: new Date().toISOString(),
    };

    const doc = loadOrCreate(filePath, version);
    doc.version = version;
    const keyMatch = (r) =>
        r.scenario === entry.scenario &&
        r.mode === entry.mode &&
        r.sizeMb === entry.sizeMb &&
        r.runIndex === entry.runIndex;
    const idx = doc.runs.findIndex(keyMatch);
    if (idx >= 0) {
        doc.runs[idx] = entry;
    } else {
        doc.runs.push(entry);
    }
    recomputeSummary(doc);
    atomicWriteJson(filePath, doc);
    console.log(
        `BENCH_RECORD_OK scenario=${entry.scenario} mode=${entry.mode} sizeMb=${entry.sizeMb} passed=${entry.passed} totalRuns=${doc.summary.totalRuns}`
    );
}

function validateDoc(doc, { requireSizes = [20, 50, 100], requireMode = '', minConsecutive = 3 } = {}) {
    recomputeSummary(doc);
    const problems = [];
    const runs = doc.runs || [];
    if (runs.length === 0) {
        problems.push('NO_RUNS_RECORDED');
    }
    for (const sz of requireSizes) {
        const ok = runs.some((r) => r.passed && r.sizeMb === sz);
        if (!ok) problems.push(`MISSING_PASSING_SIZE_${sz}MB`);
    }
    if (requireMode) {
        const okMode = runs.some((r) => r.passed && r.mode === requireMode);
        if (!okMode) problems.push(`MISSING_PASSING_MODE_${requireMode}`);
    }
    if (doc.summary.maxConsecutivePass < minConsecutive) {
        problems.push(`CONSECUTIVE_PASS_LT_${minConsecutive} actual=${doc.summary.maxConsecutivePass}`);
    }
    for (const r of runs) {
        if (!r.passed) problems.push(`RUN_FAILED ${r.scenario}`);
        if (r.sha256Match !== true) problems.push(`SHA256_MISMATCH ${r.scenario}`);
        if (r.progressReset !== true) problems.push(`PROGRESS_NOT_RESET ${r.scenario}`);
        if (Number(r.consoleErrors || 0) !== 0) problems.push(`CONSOLE_ERRORS ${r.scenario} count=${r.consoleErrors}`);
        if (Number(r.textRttMs) >= 1000) problems.push(`TEXT_RTT_GE_1000MS ${r.scenario} rtt=${r.textRttMs}`);
    }
    return problems;
}

function cmdValidate(filePath, args) {
    if (!fs.existsSync(filePath)) {
        console.error(`BENCH_VALIDATE_FAIL missing_file=${filePath}`);
        process.exitCode = 1;
        return;
    }
    const doc = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const requireSizes = args['require-sizes']
        ? String(args['require-sizes']).split(',').map((s) => Number(s.trim())).filter(Number.isFinite)
        : [20, 50, 100];
    const requireMode = typeof args['require-mode'] === 'string' ? args['require-mode'].trim() : '';
    const minConsecutive = args['min-consecutive'] ? toNumber(args['min-consecutive'], 'min-consecutive') : 3;

    const problems = validateDoc(doc, { requireSizes, requireMode, minConsecutive });
    if (problems.length > 0) {
        console.error(`BENCH_VALIDATE_FAIL count=${problems.length}`);
        for (const p of problems) console.error(`  - ${p}`);
        process.exitCode = 1;
        return;
    }
    console.log(
        `BENCH_VALIDATE_PASS version=${doc.version} runs=${doc.summary.totalRuns} sizes=${doc.summary.coveredSizesMb.join(',')} modes=${doc.summary.coveredModes.join(',')} maxTextRttMs=${doc.summary.maxTextRttMs}`
    );
}

function runSelfTest() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suishouchuan-bench-'));
    const f = path.join(tmpDir, 'bench_summary.json');
    try {
        cmdInit(f, 'v1.0.6-rc5');
        for (const [idx, sz] of [[1, 20], [2, 50], [3, 100]]) {
            cmdRecord(f, {
                version: 'v1.0.6-rc5',
                scenario: `local_${sz}mb`,
                mode: 'local',
                'size-mb': String(sz),
                'elapsed-sec': String((sz * 0.1).toFixed(2)),
                'throughput-mbps': '80.0',
                'text-rtt-ms': '45',
                'sha256-match': 'true',
                'progress-reset': 'true',
                'console-errors': '0',
                'run-index': String(idx),
                passed: 'true',
            });
        }
        const okDoc = JSON.parse(fs.readFileSync(f, 'utf8'));
        assert.deepStrictEqual(validateDoc(okDoc, { requireSizes: [20, 50, 100], minConsecutive: 3 }), []);
        assert.ok(validateDoc(okDoc, { requireSizes: [20, 50, 100], requireMode: 'relay', minConsecutive: 3 }).includes('MISSING_PASSING_MODE_relay'));

        cmdRecord(f, {
            version: 'v1.0.6-rc5',
            scenario: 'local_100mb',
            mode: 'local',
            'size-mb': '100',
            'elapsed-sec': '12.0',
            'throughput-mbps': '66.7',
            'text-rtt-ms': '1250',
            'sha256-match': 'true',
            'progress-reset': 'true',
            'console-errors': '0',
            'run-index': '3',
            passed: 'true',
        });
        const badDoc = JSON.parse(fs.readFileSync(f, 'utf8'));
        const badProblems = validateDoc(badDoc, { requireSizes: [20, 50, 100], minConsecutive: 3 });
        assert.ok(badProblems.some((p) => p.startsWith('TEXT_RTT_GE_1000MS')));
        console.log('BENCH_SUMMARY_TOOL_PASS');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args['self-test']) {
        runSelfTest();
        return;
    }
    if (typeof args.init === 'string') {
        cmdInit(args.init, typeof args.version === 'string' ? args.version : 'v1.0.6-rc5');
        return;
    }
    if (typeof args.record === 'string') {
        cmdRecord(args.record, args);
        return;
    }
    if (typeof args.validate === 'string') {
        cmdValidate(args.validate, args);
        return;
    }
    throw new Error('Usage: --self-test | --init <file> | --record <file> ... | --validate <file>');
}

main();
