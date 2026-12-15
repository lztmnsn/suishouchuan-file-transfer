'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const TEXT_EXTS = new Set([
    '.js', '.mjs', '.cjs', '.json', '.html', '.css',
    '.md', '.txt', '.yml', '.yaml', '.sh', '.ps1', '.py'
]);

function parseArgs(argv) {
    const opts = {
        source: 'worktree',
        expectVersion: '',
        staleVersion: 'v1.0.6-rc4',
        denyLiterals: [],
    };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--source' && argv[i + 1]) {
            opts.source = argv[++i];
        } else if (arg === '--expect-version' && argv[i + 1]) {
            opts.expectVersion = argv[++i];
        } else if (arg === '--stale-version' && argv[i + 1]) {
            opts.staleVersion = argv[++i];
        } else if (arg === '--deny' && argv[i + 1]) {
            opts.denyLiterals.push(argv[++i]);
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    if (opts.source !== 'worktree' && opts.source !== 'head') {
        throw new Error(`Invalid --source: ${opts.source}`);
    }
    return opts;
}

function detectConfigVersion(scanRoot) {
    const cfgPath = path.join(scanRoot, 'server/config.js');
    if (!fs.existsSync(cfgPath)) {
        throw new Error('VERSION_AUTODETECT_FAILED missing server/config.js');
    }
    const text = fs.readFileSync(cfgPath, 'utf8');
    const m = text.match(/version\s*:\s*[^,\r\n]*['"](v\d+\.\d+\.\d+(?:-[A-Za-z0-9._-]+)?)['"]/);
    if (!m || !m[1]) {
        throw new Error('VERSION_AUTODETECT_FAILED cannot parse version in server/config.js');
    }
    return m[1];
}

function runCmd(cmd, args, options = {}) {
    const res = spawnSync(cmd, args, {
        encoding: options.binary ? undefined : 'utf8',
        maxBuffer: 128 * 1024 * 1024,
        ...options,
    });
    if (res.error) {
        throw res.error;
    }
    return res;
}

function collectFilesRecursive(rootDir, relDir = '', out = []) {
    const absDir = path.join(rootDir, relDir);
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            collectFilesRecursive(rootDir, relPath, out);
        } else if (entry.isFile()) {
            out.push(relPath);
        }
    }
    return out;
}

function collectWorktreeFiles(repoRoot) {
    const res = runCmd('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: repoRoot });
    if (res.status !== 0) {
        throw new Error(`git ls-files failed: ${res.stderr}`);
    }
    return res.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith('evidence/') && fs.existsSync(path.join(repoRoot, s)));
}

function extractHeadArchive(repoRoot) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suishouchuan-release-'));
    const gitRes = runCmd('git', ['archive', '--format=tar', 'HEAD'], { cwd: repoRoot, binary: true });
    if (gitRes.status !== 0) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        throw new Error(`git archive HEAD failed: ${(gitRes.stderr || '').toString('utf8')}`);
    }
    const tarRes = runCmd('tar', ['-xf', '-', '-C', tmpDir], { input: gitRes.stdout, binary: true });
    if (tarRes.status !== 0) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        throw new Error(`tar extract failed: ${(tarRes.stderr || '').toString('utf8')}`);
    }
    return tmpDir;
}

function checkVersionTriad(scanRoot, expectVersion, staleVersion, problems) {
    const triadFiles = [
        'server/config.js',
        'client/index.html',
        'client/service-worker.js',
    ];
    for (const rel of triadFiles) {
        const abs = path.join(scanRoot, rel);
        if (!fs.existsSync(abs)) {
            problems.push(`MISSING_TRIAD_FILE ${rel}`);
            continue;
        }
        const text = fs.readFileSync(abs, 'utf8');
        if (!text.includes(expectVersion)) {
            problems.push(`VERSION_MISSING ${rel} expect=${expectVersion}`);
        }
        if (staleVersion && staleVersion !== expectVersion && text.includes(staleVersion)) {
            problems.push(`STALE_VERSION_FOUND ${rel} stale=${staleVersion}`);
        }
    }
}

function scanSensitiveContent(scanRoot, relFiles, denyLiterals, problems) {
    const builtinRules = [
        { name: 'win_abs_path', re: /(?:^|[\s"'`(])[A-Za-z]:\\[^\\\s"'`<>|]+\\/ },
        { name: 'private_key', re: new RegExp('-----BEGIN ' + '(?:RSA |EC |OPENSSH )?' + 'PRIVATE KEY-----') },
        { name: 'api_key_sk', re: new RegExp('\\b' + 's' + 'k-[A-Za-z0-9_-]{20,}\\b') },
    ];
    const lowerDenies = denyLiterals.map((s) => s.toLowerCase()).filter(Boolean);
    let scannedCount = 0;

    for (const rel of relFiles) {
        const ext = path.extname(rel).toLowerCase();
        if (!TEXT_EXTS.has(ext) || rel === 'package-lock.json') continue;
        const abs = path.join(scanRoot, rel);
        const text = fs.readFileSync(abs, 'utf8');
        const lines = text.split(/\r?\n/);
        scannedCount += 1;

        for (let idx = 0; idx < lines.length; idx += 1) {
            const line = lines[idx];
            for (const rule of builtinRules) {
                if (rule.re.test(line)) {
                    problems.push(`SENSITIVE_${rule.name.toUpperCase()} ${rel}:${idx + 1}`);
                }
            }
            if (rel !== 'tests/verify-release-clean.js') {
                const lowerLine = line.toLowerCase();
                for (const lit of lowerDenies) {
                    if (lowerLine.includes(lit)) {
                        problems.push(`DENY_LITERAL(${lit}) ${rel}:${idx + 1}`);
                    }
                }
            }
        }
    }
    return scannedCount;
}

function checkJsSyntax(scanRoot, relFiles, problems) {
    const targets = relFiles.filter(
        (rel) => (rel.startsWith('server/') || rel.startsWith('client/')) && rel.endsWith('.js')
    );
    for (const rel of targets) {
        const res = runCmd(process.execPath, ['--check', path.join(scanRoot, rel)]);
        if (res.status !== 0) {
            problems.push(`JS_SYNTAX_ERROR ${rel}: ${(res.stderr || '').trim()}`);
        }
    }
    return targets.length;
}

function smokeLoadServerModules(scanRoot, repoRoot, problems) {
    const script = [
        "const cfg = require('./server/config');",
        "const dn = require('./server/device-name');",
        "const rm = require('./server/room-manager');",
        "const ip = require('./server/ice-policy');",
        "if (!cfg || !cfg.version) throw new Error('missing config.version');",
        "if (typeof dn.resolveUniqueDisplayName !== 'function') throw new Error('missing device-name export');",
        "if (!rm) throw new Error('missing room-manager export');",
        "if (typeof ip.applyIceTransportPolicy !== 'function') throw new Error('missing ice-policy export');",
        "console.log('SERVER_MODULE_LOAD_OK version=' + cfg.version);",
    ].join(' ');
    const env = {
        ...process.env,
        NODE_PATH: path.join(repoRoot, 'node_modules'),
    };
    const res = runCmd(process.execPath, ['-e', script], { cwd: scanRoot, env });
    if (res.status !== 0) {
        problems.push(`SERVER_MODULE_LOAD_FAIL: ${(res.stderr || res.stdout || '').trim()}`);
    }
}

function main() {
    const opts = parseArgs(process.argv.slice(2));
    const repoRoot = path.resolve(__dirname, '..');
    const problems = [];
    let tmpDir = '';

    try {
        const scanRoot = opts.source === 'head' ? (tmpDir = extractHeadArchive(repoRoot)) : repoRoot;
        const relFiles = opts.source === 'head'
            ? collectFilesRecursive(scanRoot)
            : collectWorktreeFiles(repoRoot);
        const expectVersion = opts.expectVersion || detectConfigVersion(scanRoot);

        checkVersionTriad(scanRoot, expectVersion, opts.staleVersion, problems);
        const scannedCount = scanSensitiveContent(scanRoot, relFiles, opts.denyLiterals, problems);
        const jsChecked = checkJsSyntax(scanRoot, relFiles, problems);
        smokeLoadServerModules(scanRoot, repoRoot, problems);

        if (problems.length > 0) {
            console.error(`RELEASE_CLEAN_GATE_FAIL count=${problems.length}`);
            for (const p of problems) {
                console.error(`  - ${p}`);
            }
            process.exitCode = 1;
            return;
        }
        console.log(
            `RELEASE_CLEAN_GATE_PASS source=${opts.source} version=${expectVersion} files_scanned=${scannedCount} js_checked=${jsChecked}`
        );
    } finally {
        if (tmpDir) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    }
}

main();
