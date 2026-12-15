/*
 * 随手传（Suishouchuan）设备名分配纯逻辑模块
 * Modified by 网工2402第五组 on 2026-12-02
 * Based on Snapdrop (commit f88d46e, GPL-3.0 License)
 * Changes: 新增模块，负责设备名清洗、设备类型分类、最小空闲序号分配与冲突顺延
 */

'use strict';

const MAX_NAME_CODEPOINTS = 20;
const MOBILE_UA_RE = /Android|iPhone|iPad|iPod|Mobile|HarmonyOS|MicroMessenger|Windows Phone|BlackBerry/i;
const UNSAFE_CHARS_RE = /[\u0000-\u001F\u007F​-‏‪-‮⁦-⁩﻿<>"'`]/g;

function sanitizeDisplayName(raw) {
    if (typeof raw !== 'string') return '';
    const cleaned = raw
        .replace(UNSAFE_CHARS_RE, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!cleaned) return '';
    return Array.from(cleaned).slice(0, MAX_NAME_CODEPOINTS).join('').trim();
}

function classifyDeviceBase(userAgent) {
    return MOBILE_UA_RE.test(String(userAgent || '')) ? '手机' : '电脑';
}

function _buildUsedSet(usedNames) {
    const set = new Set();
    if (!usedNames) return set;
    for (const name of usedNames) {
        if (typeof name === 'string' && name.trim()) {
            set.add(name.trim().toLowerCase());
        }
    }
    return set;
}

function allocateSmallestIndexedName(base, usedNames, startIndex = 1) {
    const used = _buildUsedSet(usedNames);
    let n = startIndex;
    while (used.has(`${base} ${n}`.toLowerCase())) {
        n += 1;
    }
    return `${base} ${n}`;
}

function resolveUniqueDisplayName({ preferredName = '', userAgent = '', deviceBase = '', usedNames = [] } = {}) {
    const used = _buildUsedSet(usedNames);
    const cleanPreferred = sanitizeDisplayName(preferredName);
    if (cleanPreferred) {
        if (!used.has(cleanPreferred.toLowerCase())) {
            return cleanPreferred;
        }
        return allocateSmallestIndexedName(cleanPreferred, used, 2);
    }
    const base = deviceBase || classifyDeviceBase(userAgent);
    return allocateSmallestIndexedName(base, used, 1);
}

module.exports = {
    MAX_NAME_CODEPOINTS,
    sanitizeDisplayName,
    classifyDeviceBase,
    allocateSmallestIndexedName,
    resolveUniqueDisplayName,
};
