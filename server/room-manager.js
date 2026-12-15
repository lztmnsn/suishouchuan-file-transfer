/*
 * 随手传（Suishouchuan）房间管理模块
 * Modified by 网工2402第五组 on 2026-11-30
 * Based on Snapdrop (commit f88d46e, GPL-3.0 License)
 * Changes: 新增模块，统一管理同网房间与 6 位房间码房间（FR-09 至 FR-11、BR-01、BR-02）
 */

const crypto = require('crypto');
const { resolveUniqueDisplayName } = require('./device-name');

// 去除易混字符 0、O、1、I、L 后的 31 个字符
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 6;
const CODE_PATTERN = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/;

class RoomManager {
    /**
     * @param {object} opts 运行参数（房间上限、有效期等）
     * @param {object} hooks { send(peer, message), onEvent(name, data) }
     */
    constructor(opts, hooks) {
        this._opts = opts;
        this._send = hooks.send;
        this._onEvent = hooks.onEvent || function () {};
        this.rooms = new Map(); // key -> RoomRecord
        this.peers = new Map(); // peerId -> Peer
        this._graceTimers = new Map(); // `${codeKey}:${peerId}` -> timer（同 id 重连 / 意外断链成员宽限）
        this._emptyRoomTimers = new Map(); // `${codeKey}` -> timer（意外断链后空口令房保留）
        this._cleanupTimer = setInterval(() => this.cleanup(), 60 * 1000);
        if (this._cleanupTimer.unref) this._cleanupTimer.unref();
    
        this._memberBroadcastTimers = new Map();
        const rawDebounce = opts && opts.roomBroadcastDebounceMs;
        this._broadcastDebounceMs = (rawDebounce !== undefined && Number.isFinite(Number(rawDebounce)) && Number(rawDebounce) >= 0)
            ? Number(rawDebounce)
            : 0;
    }

    /**
     * 新设备上线：加入同网房间，并下发可见设备列表。
     */
    addPeer(peer) {
        this.peers.set(peer.id, peer);
        return this._joinLanRoom(peer);
    }

    /**
     * 取消某设备在某个房间的宽限清理定时器（重连回房/正常离房时调用）。
     */
    _cancelGrace(roomKey, peerId) {
        const key = roomKey + ':' + peerId;
        const timer = this._graceTimers.get(key);
        if (timer) {
            clearTimeout(timer);
            this._graceTimers.delete(key);
        }
    }

    /**
     * 检查某个口令房内是否仍有处于宽限期的待重连成员。
     */
    _hasPendingMemberGrace(roomKey) {
        const prefix = roomKey + ':';
        for (const key of this._graceTimers.keys()) {
            if (key.startsWith(prefix)) return true;
        }
        return false;
    }

    /**
     * 取消空口令房保留定时器（成员回房或显式销毁时调用）。
     */
    _cancelEmptyRoomTimer(roomKey) {
        const timer = this._emptyRoomTimers.get(roomKey);
        if (timer) {
            clearTimeout(timer);
            this._emptyRoomTimers.delete(roomKey);
        }
    }

    /**
     * 挂起空口令房保留定时器（默认 120 秒），防止双端短时断网触发 ROOM_NOT_FOUND。
     */
    _scheduleEmptyRoomRetention(room, ttlMs) {
        if (!room || room.type !== 'code' || !(ttlMs > 0)) return;
        const roomKey = room.key;
        this._cancelEmptyRoomTimer(roomKey);
        room.emptyRetentionUntil = Date.now() + ttlMs;
        const timer = setTimeout(() => {
            this._emptyRoomTimers.delete(roomKey);
            const cur = this.rooms.get(roomKey);
            if (!cur) return;
            cur.emptyRetentionUntil = 0;
            if (cur.peers.size === 0 && !this._hasPendingMemberGrace(roomKey)) {
                this.rooms.delete(roomKey);
                this._onEvent('room-expired', { code: cur.code });
            }
        }, ttlMs);
        if (timer.unref) timer.unref();
        this._emptyRoomTimers.set(roomKey, timer);
    }

    /**
     * 静默移除（同 peerId 重连替换用）：不立即广播 peer-left / room-members。
     * code 房挂 graceMs 宽限定时器：新连接在宽限内回房则静默；
     * 若新连接是页面刷新、不再回房，宽限期后补广播，避免幽灵设备（A-03）。
     */
    detachPeer(peer, opts) {
        opts = opts || {};
        const lanKey = peer.lanKey;
        const lan = this.rooms.get(lanKey);
        if (lan && lan.peers.get(peer.id) === peer) {
            lan.peers.delete(peer.id);
            // 跨 IP 重连（Wi-Fi 切 4G）：旧同网房间必须收到 peer-left，避免幽灵设备（S-06）
            if (opts.newIp && lanKey !== 'lan:' + opts.newIp) {
                this._broadcast(lan, { type: 'peer-left', peerId: peer.id }, peer.id);
            }
            if (lan.peers.size === 0) this.rooms.delete(lan.key);
        }
        const prevCodeKey = peer.codeKey;
        peer.lanKey = '';
        peer.codeKey = null;
        if (prevCodeKey) {
            const room = this.rooms.get(prevCodeKey);
            if (room && room.peers.get(peer.id) === peer) {
                room.peers.delete(peer.id);
                const graceMs = opts.graceMs || 0;
                if (graceMs > 0) {
                    const key = prevCodeKey + ':' + peer.id;
                    const oldTimer = this._graceTimers.get(key);
                    if (oldTimer) clearTimeout(oldTimer);
                    room.graceUntil = Math.max(room.graceUntil || 0, Date.now() + graceMs);
                    const timer = setTimeout(() => {
                        this._graceTimers.delete(key);
                        const cur = this.rooms.get(prevCodeKey);
                        if (!cur || cur.peers.has(peer.id)) return;
                        if (!this._hasPendingMemberGrace(prevCodeKey)) cur.graceUntil = 0;
                        this._broadcast(cur, { type: 'peer-left', peerId: peer.id }, peer.id);
                        /* M2_DETACH_CUR_TTL */
                        if (cur.peers.size === 1 && cur.expiresAt === null) {
                            cur.expiresAt = Date.now() + this._opts.roomTtlMs;
                        }
                        if (cur.ownerPeerId === peer.id && !cur.peers.has(peer.id)) {
                    this._electNextOwner(cur);
                }
                this._scheduleRoomMembersBroadcast(cur);
                        if (cur.peers.size === 0 && !this._hasPendingMemberGrace(prevCodeKey) &&
                            !this._emptyRoomTimers.has(prevCodeKey)) {
                            this.rooms.delete(prevCodeKey);
                        }
                    }, graceMs);
                    if (timer.unref) timer.unref();
                    this._graceTimers.set(key, timer);
                }
            }
        }
        if (this.peers.get(peer.id) === peer) this.peers.delete(peer.id);
    }

    /**
     * 设备下线：离开所有房间并通知相关设备。
     * 若传入 opts.memberGraceMs > 0（意外断链），口令房走成员宽限并按 opts.emptyRoomTtlMs 保留空房；
     * 显式 disconnect 或不传宽限参数时保持立即离房与广播语义。
     */
    removePeer(peer, opts) {
        // 对象同一性校验：同 id 的新连接不得被旧对象误删（A-03）
        if (this.peers.get(peer.id) !== peer) return;
        opts = opts || {};
        const memberGraceMs = Number(opts.memberGraceMs) || 0;
        const emptyRoomTtlMs = Number(opts.emptyRoomTtlMs) || 0;
        const prevCodeKey = peer.codeKey;
        const codeRoom = prevCodeKey ? this.rooms.get(prevCodeKey) : null;

        if (codeRoom && codeRoom.peers.get(peer.id) === peer && memberGraceMs > 0) {
            peer.codeKey = null;
            codeRoom.peers.delete(peer.id);
            const key = prevCodeKey + ':' + peer.id;
            this._cancelGrace(prevCodeKey, peer.id);
            codeRoom.graceUntil = Math.max(codeRoom.graceUntil || 0, Date.now() + memberGraceMs);
            if (codeRoom.peers.size === 0 && emptyRoomTtlMs > 0) {
                this._scheduleEmptyRoomRetention(codeRoom, emptyRoomTtlMs);
            }
            const timer = setTimeout(() => {
                this._graceTimers.delete(key);
                const cur = this.rooms.get(prevCodeKey);
                if (!cur || cur.peers.has(peer.id)) return;
                if (!this._hasPendingMemberGrace(prevCodeKey)) cur.graceUntil = 0;
                this._broadcast(cur, { type: 'peer-left', peerId: peer.id }, peer.id);
                /* M2_REMOVE_CUR_TTL */
                if (cur.peers.size === 1 && cur.expiresAt === null) {
                    cur.expiresAt = Date.now() + this._opts.roomTtlMs;
                }
                if (cur.ownerPeerId === peer.id && !cur.peers.has(peer.id)) {
                    this._electNextOwner(cur);
                }
                this._scheduleRoomMembersBroadcast(cur);
                if (cur.peers.size === 0 && !this._hasPendingMemberGrace(prevCodeKey) &&
                    !this._emptyRoomTimers.has(prevCodeKey)) {
                    this.rooms.delete(prevCodeKey);
                    this._onEvent('room-expired', { code: cur.code });
                }
            }, memberGraceMs);
            if (timer.unref) timer.unref();
            this._graceTimers.set(key, timer);

            const lan = this.rooms.get(peer.lanKey);
            if (lan && lan.peers.get(peer.id) === peer) {
                lan.peers.delete(peer.id);
                for (const other of lan.peers.values()) {
                    if (other.id === peer.id || codeRoom.peers.has(other.id)) continue;
                    this._send(other, { type: 'peer-left', peerId: peer.id });
                }
                if (lan.peers.size === 0) this.rooms.delete(lan.key);
            }
            this.peers.delete(peer.id);
            return;
        }

        this._leaveCodeRoom(peer, 'offline', emptyRoomTtlMs > 0 ? { emptyRoomTtlMs } : undefined);
        const room = this.rooms.get(peer.lanKey);
        if (room && room.peers.get(peer.id) === peer) {
            room.peers.delete(peer.id);
            this._broadcast(room, { type: 'peer-left', peerId: peer.id }, peer.id);
            if (room.peers.size === 0) this.rooms.delete(room.key);
        }
        this.peers.delete(peer.id);
    }

    /**
     * 加入同网房间。房间键按来源地址划分，设备只能看到同一出口地址的设备。
     */
    _joinLanRoom(peer) {
        const key = 'lan:' + peer.ip;
        let room = this.rooms.get(key);
        if (!room) {
            room = {
                key,
                type: 'lan',
                code: null,
                createdAt: Date.now(),
                expiresAt: null,
                peers: new Map(),
            };
            this.rooms.set(key, room);
        }
        if (room.peers.size >= this._opts.lanRoomMaxPeers) {
            this._send(peer, { type: 'error', code: 'LAN_ROOM_FULL' });
            return { nameChanged: false };
        }
        peer.lanKey = key;
        // 先按同网房现有成员分配最小空闲序号，再广播，避免对端先看到重复名
        const assigned = this.assignDisplayName(room, peer);
        this._broadcast(room, { type: 'peer-joined', peer: this._peerInfo(peer, 'lan'), source: 'lan' }, peer.id);
        room.peers.set(peer.id, peer);
        this._sendPeerList(peer);
        return { nameChanged: !!assigned.changed, displayName: peer.name.displayName };
    }

    /**
     * 创建 6 位房间码房间，创建者自动进入。
     * 同一设备同一时刻只能有一个房间码房间（BR-01）。
     */
    
    // M7_LARGE_ROOM_HELPERS: 合法房号只读判断、房主顺延与 room-members 广播防抖
    hasActiveCodeRoom(rawCode) {
        const code = String(rawCode || '').trim().toUpperCase();
        if (!CODE_PATTERN.test(code)) return false;
        const room = this.rooms.get('code:' + code);
        if (!room) return false;
        if (room.expiresAt && room.expiresAt <= Date.now()) return false;
        return true;
    }

    _electNextOwner(room) {
        if (!room || room.type !== 'code') return null;
        if (room.peers.size === 0) {
            room.ownerPeerId = null;
            return null;
        }
        const first = room.peers.keys().next();
        room.ownerPeerId = first && !first.done ? first.value : null;
        return room.ownerPeerId;
    }

    _cancelRoomMembersBroadcast(roomKey) {
        const t = this._memberBroadcastTimers.get(roomKey);
        if (t) {
            clearTimeout(t);
            this._memberBroadcastTimers.delete(roomKey);
        }
    }

    _flushRoomMembersBroadcast(room) {
        if (!room) return;
        this._memberBroadcastTimers.delete(room.key);
        if (this.rooms.get(room.key) !== room) return;
        this._broadcast(room, {
            type: 'room-members',
            code: room.code,
            memberCount: room.peers.size,
            maxPeers: this._opts.maxRoomPeers,
            expiresAt: room.expiresAt,
            ownerPeerId: room.ownerPeerId || null,
            serverNow: Date.now()
        });
    }

    _scheduleRoomMembersBroadcast(room) {
        if (!room || room.type !== 'code') return;
        if (this._broadcastDebounceMs <= 0) {
            this._flushRoomMembersBroadcast(room);
            return;
        }
        if (this._memberBroadcastTimers.has(room.key)) return;
        const timer = setTimeout(() => {
            this._flushRoomMembersBroadcast(room);
        }, this._broadcastDebounceMs);
        if (timer.unref) timer.unref();
        this._memberBroadcastTimers.set(room.key, timer);
    }

    createCodeRoom(peer) {
        this.leaveCodeRoom(peer, 'switch', { skipLanReassign: true });
        let code = '';
        for (let attempt = 0; attempt < 32; attempt++) {
            code = this._randomCode();
            if (!this.rooms.has('code:' + code)) break;
            code = '';
        }
        if (!code) return { ok: false, error: 'CODE_EXHAUSTED' };

        const now = Date.now();
        const room = {
            key: 'code:' + code,
            type: 'code',
            code,
            createdAt: now,
            // 创建后 30 分钟内无人加入即作废；有人加入后改为随最后一人离开删除
            expiresAt: now + this._opts.roomTtlMs,
            peers: new Map(),
            ownerPeerId: peer.id,
        };
        this.rooms.set(room.key, room);
        peer.codeKey = room.key;
        const assigned = this.assignDisplayName(room, peer);
        room.peers.set(peer.id, peer);
        this._onEvent('room-created', { code });
        this._send(peer, {
            type: 'room-joined',
            code,
            expiresAt: room.expiresAt,
            serverNow: now, /* M2_CREATE_SERVER_NOW */
            memberCount: 1,
            maxPeers: this._opts.maxRoomPeers,
            ownerPeerId: room.ownerPeerId,
            peers: this.getVisiblePeers(peer),
        });
        return { ok: true, room, nameChanged: !!assigned.changed };
    }

    /**
     * 通过房间码加入房间。
     * 返回 { ok: true } 或 { ok: false, error }。
     */
    joinCodeRoom(peer, rawCode) {
        const code = String(rawCode || '').trim().toUpperCase();
        if (!CODE_PATTERN.test(code)) return { ok: false, error: 'ROOM_NOT_FOUND' };
        const room = this.rooms.get('code:' + code);
        if (!room) return { ok: false, error: 'ROOM_NOT_FOUND' };
        if (room.expiresAt !== null && Date.now() >= room.expiresAt) {
            this.rooms.delete(room.key);
            return { ok: false, error: 'ROOM_NOT_FOUND' };
        }
        // 重连回房：取消该设备的宽限清理，避免宽限期到点误广播 peer-left（S-06）
        this._cancelGrace(room.key, peer.id);
        this._cancelEmptyRoomTimer(room.key);
        room.emptyRetentionUntil = 0;
        if (!this._hasPendingMemberGrace(room.key)) room.graceUntil = 0;
        if (room.peers.size >= this._opts.maxRoomPeers && !room.peers.has(peer.id)) {
            return { ok: false, error: 'ROOM_FULL' };
        }
        if (peer.codeKey === room.key) {
            this._send(peer, {
                type: 'room-joined',
                code,
                expiresAt: room.expiresAt,
                serverNow: Date.now(), /* M2_JOIN_SERVER_NOW */
                memberCount: room.peers.size,
                maxPeers: this._opts.maxRoomPeers,
            ownerPeerId: room.ownerPeerId || null,
                peers: this.getVisiblePeers(peer),
            });
            return { ok: true, room };
        }

        this.leaveCodeRoom(peer, 'switch', { skipLanReassign: true });
        peer.codeKey = room.key;
        const assigned = this.assignDisplayName(room, peer);
        room.peers.set(peer.id, peer);
        if (!room.ownerPeerId) room.ownerPeerId = peer.id;
        if (room.peers.size >= 2) {
            room.expiresAt = null;
        } else if (room.expiresAt === null) {
            room.expiresAt = Date.now() + this._opts.roomTtlMs;
        }

        this._broadcast(room, { type: 'peer-joined', peer: this._peerInfo(peer, 'code'), source: 'code',
            ownerPeerId: room.ownerPeerId || null }, peer.id);
        this._send(peer, {
            type: 'room-joined',
            code,
            expiresAt: room.expiresAt,
                serverNow: Date.now(), /* M2_JOIN_SERVER_NOW */
            memberCount: room.peers.size,
            maxPeers: this._opts.maxRoomPeers,
            ownerPeerId: room.ownerPeerId || null,
            peers: this.getVisiblePeers(peer),
        });
        // 成员数变化广播给房内所有人，保证创建者界面同步显示 2/8
        this._scheduleRoomMembersBroadcast(room);
        this._onEvent('room-joined', { code });
        // 跨房同名顺延后，同网房内已认识本机的设备也要收到改名通知
        if (assigned.changed && peer.lanKey) {
            this._broadcastRenamed(peer, this.rooms.get(peer.lanKey));
        }
        return { ok: true, room, nameChanged: !!assigned.changed };
    }

    /**
     * 离开房间码房间，回到同网房间。
     * @returns {{left: boolean, nameChanged: boolean}}
     */
    leaveCodeRoom(peer, reason, opts) {
        return this._leaveCodeRoom(peer, reason || 'user', opts || {});
    }

    _leaveCodeRoom(peer, reason, opts) {
        const skipLanReassign = !!(opts && opts.skipLanReassign) || reason === 'offline';
        if (!peer.codeKey) return { left: false, nameChanged: false };
        const room = this.rooms.get(peer.codeKey);
        peer.codeKey = null;
        if (!room) return { left: false, nameChanged: false };
        // 同 id 新对象已在房间时，旧对象离开不得误删/误广播（A-03）
        if (room.peers.get(peer.id) !== peer) return { left: false, nameChanged: false };
        this._cancelGrace(room.key, peer.id);
        if (!this._hasPendingMemberGrace(room.key)) room.graceUntil = 0;
        room.peers.delete(peer.id);
        if (room.ownerPeerId === peer.id) this._electNextOwner(room);
        /* M2_LEAVE_RESTORE_TTL */
        if (room.peers.size === 1 && room.expiresAt === null) {
            room.expiresAt = Date.now() + this._opts.roomTtlMs;
        }
        this._broadcast(room, { type: 'peer-left', peerId: peer.id }, peer.id);
        this._scheduleRoomMembersBroadcast(room);
        if (room.peers.size === 0) {
            const explicitEmptyTtl = (opts && Number(opts.emptyRoomTtlMs) > 0) ? Number(opts.emptyRoomTtlMs) : 0;
            if (this._hasPendingMemberGrace(room.key)) {
                const emptyTtl = this._opts.emptyCodeRoomTtlMs || 120000;
                if (!this._emptyRoomTimers.has(room.key)) {
                    this._scheduleEmptyRoomRetention(room, emptyTtl);
                }
            } else if (explicitEmptyTtl > 0) {
                this._scheduleEmptyRoomRetention(room, explicitEmptyTtl);
            } else {
                this._cancelEmptyRoomTimer(room.key);
                room.emptyRetentionUntil = 0;
                this._cancelRoomMembersBroadcast(room.key);
            this.rooms.delete(room.key);
            }
        }
        // 退回同网房间时重算显示名：跨房同名顺延可能已改过本机名
        let assigned = { changed: false };
        let lanRoom = null;
        if (!skipLanReassign && peer.lanKey) {
            lanRoom = this.rooms.get(peer.lanKey);
            if (lanRoom) assigned = this.assignDisplayName(lanRoom, peer);
        }
        // room-left 直接附带切回局域网后的可见设备，客户端做差量同步
        this._send(peer, { type: 'room-left', reason, peers: this.getVisiblePeers(peer) });
        if (assigned.changed) this._broadcastRenamed(peer, lanRoom);
        return { left: true, nameChanged: !!assigned.changed };
    }

    /**
     * 设备可见的对端列表：同网设备加房间码设备，按来源标注。
     */
    getVisiblePeers(peer) {
        const out = new Map();
        const lan = this.rooms.get(peer.lanKey);
        if (lan) {
            for (const other of lan.peers.values()) {
                if (other.id === peer.id) continue;
                out.set(other.id, this._peerInfo(other, 'lan'));
            }
        }
        if (peer.codeKey) {
            const room = this.rooms.get(peer.codeKey);
            if (room) {
                for (const other of room.peers.values()) {
                    if (other.id === peer.id || out.has(other.id)) continue;
                    out.set(other.id, this._peerInfo(other, 'code'));
                }
            }
        }
        return Array.from(out.values());
    }

    /**
     * 汇总与本设备相关房间（目标房 + 同网房 + 当前口令房）内其他成员的显示名。
     * 保证同一个显示名在设备所有可见范围内唯一。
     */
    _collectUsedNames(peer, extraRoom) {
        const out = [];
        const seen = new Set();
        const collect = (room) => {
            if (!room) return;
            for (const other of room.peers.values()) {
                if (other.id === peer.id || seen.has(other.id)) continue;
                const name = other.name && other.name.displayName;
                if (name) {
                    seen.add(other.id);
                    out.push(name);
                }
            }
        };
        collect(extraRoom);
        collect(this.rooms.get(peer.lanKey));
        if (peer.codeKey) collect(this.rooms.get(peer.codeKey));
        return out;
    }

    /**
     * 进房/退房时按目标房间约束分配显示名（最小空闲序号 + 同名顺延）。
     * @returns {{changed: boolean, displayName: string}}
     */
    assignDisplayName(room, peer) {
        const usedNames = this._collectUsedNames(peer, room);
        const nextName = resolveUniqueDisplayName({
            preferredName: peer.preferredName,
            deviceBase: peer.deviceBase,
            usedNames,
        });
        const prevName = peer.name.displayName;
        const changed = prevName !== nextName;
        peer.name.displayName = nextName;
        return { changed, displayName: nextName };
    }

    /**
     * 在线改名：在本机所在全部房间的共同约束下重新分配显示名。
     * @returns {{changed: boolean, displayName: string}}
     */
    reassignDisplayName(peer) {
        const usedNames = this._collectUsedNames(peer, null);
        const nextName = resolveUniqueDisplayName({
            preferredName: peer.preferredName,
            deviceBase: peer.deviceBase,
            usedNames,
        });
        const prevName = peer.name.displayName;
        const changed = prevName !== nextName;
        peer.name.displayName = nextName;
        return { changed, displayName: nextName };
    }

    _broadcastRenamed(peer, room) {
        if (!room || room.peers.size === 0) return;
        this._broadcast(room, { type: 'peer-renamed', peerId: peer.id, name: peer.name }, peer.id);
    }

    /**
     * 改名后向本机所在全部房间广播（同网房 + 口令房）。
     */
    broadcastRename(peer) {
        const lan = this.rooms.get(peer.lanKey);
        if (lan) this._broadcastRenamed(peer, lan);
        if (peer.codeKey) {
            const codeRoom = this.rooms.get(peer.codeKey);
            if (codeRoom && codeRoom !== lan) this._broadcastRenamed(peer, codeRoom);
        }
    }

    /**
     * 在当前房间内查找收件人：先查同网房间，再查房间码房间。
     * 不在同一房间的设备收不到消息（BR-02）。
     */
    findRecipient(sender, toId) {
        const lan = this.rooms.get(sender.lanKey);
        if (lan && lan.peers.has(toId)) return lan.peers.get(toId);
        if (sender.codeKey) {
            const room = this.rooms.get(sender.codeKey);
            if (room && room.peers.has(toId)) return room.peers.get(toId);
        }
        return null;
    }

    /**
     * 向指定设备推送最新的可见设备列表。
     */
    _sendPeerList(peer) {
        this._send(peer, { type: 'peers', peers: this.getVisiblePeers(peer) });
    }

    /**
     * 房间内广播，可排除某个设备。
     */
    _broadcast(room, message, exceptId) {
        for (const peer of room.peers.values()) {
            if (peer.id === exceptId) continue;
            this._send(peer, message);
        }
    }

    _peerInfo(peer, source, room) {
        let isOwner = false;
        if (source === 'code') {
            const targetRoom = room || (peer.codeKey ? this.rooms.get(peer.codeKey) : null);
            isOwner = Boolean(targetRoom && targetRoom.ownerPeerId === peer.id);
        }
        return {
            id: peer.id,
            name: peer.name,
            rtcSupported: peer.rtcSupported,
            source: source || 'lan',
            isOwner
        };
    }

    _randomCode() {
        let code = '';
        for (let i = 0; i < CODE_LENGTH; i++) {
            code += CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
        }
        return code;
    }

    /**
     * 定时清理：过期房间码房间回到同网房间，空房间删除。
     */
    cleanup() {
        const now = Date.now();
        for (const [key, room] of this.rooms.entries()) {
            // 同 id 重连宽限期内不清理，避免把刚断开的单人房直接删掉（S-06）
            if (now < (room.graceUntil || 0) || now < (room.emptyRetentionUntil || 0) ||
                this._hasPendingMemberGrace(key) || this._emptyRoomTimers.has(key)) {
                continue;
            }
            if (room.type === 'code' && room.expiresAt !== null && now >= room.expiresAt) {
                // 30 分钟内无人加入：通知仍在房间内的设备并关闭
                for (const peer of Array.from(room.peers.values())) {
                    peer.codeKey = null;
                    const lan = peer.lanKey ? this.rooms.get(peer.lanKey) : null;
                    const assigned = lan ? this.assignDisplayName(lan, peer) : { changed: false };
                    this._send(peer, { type: 'room-left', reason: 'expired', peers: this.getVisiblePeers(peer) });
                    if (assigned.changed) this._broadcastRenamed(peer, lan);
                }
                this.rooms.delete(key);
                this._onEvent('room-expired', { code: room.code });
            } else if (room.peers.size === 0) {
                this.rooms.delete(key);
            }
        }
    }

    /**
     * 运行看板统计用的实时计数。
     */
    stats() {
        let lanRooms = 0;
        let codeRooms = 0;
        for (const room of this.rooms.values()) {
            if (room.type === 'lan' && room.peers.size > 0) lanRooms++;
            if (room.type === 'code' && room.peers.size > 0) codeRooms++;
        }
        return { lanRooms, codeRooms, onlinePeers: this.peers.size };
    }

    destroy() {
        clearInterval(this._cleanupTimer);
        for (const timer of this._graceTimers.values()) clearTimeout(timer);
        this._graceTimers.clear();
        for (const timer of this._emptyRoomTimers.values()) clearTimeout(timer);
        this._emptyRoomTimers.clear();
    
        for (const t of this._memberBroadcastTimers.values()) clearTimeout(t);
        this._memberBroadcastTimers.clear();
    }

    getRoomStatus(rawCode) {
        const now = Date.now();
        const code = String(rawCode || '').trim().toUpperCase();
        if (!CODE_PATTERN.test(code)) {
            return { exists: false, code, peerCount: 0, expiresAt: null, maxPeers: this._opts.maxRoomPeers, ownerPeerId: null, serverNow: now, invalid: true };
        }
        const room = this.rooms.get('code:' + code);
        if (!room) {
            return { exists: false, code, peerCount: 0, expiresAt: null, maxPeers: this._opts.maxRoomPeers, ownerPeerId: null, serverNow: now };
        }
        const retentionUntil = room.emptyRetentionUntil > 0 ? room.emptyRetentionUntil : null;
        if (room.peers.size === 0 && retentionUntil && now >= retentionUntil) {
            return { exists: false, code, peerCount: 0, expiresAt: null, maxPeers: this._opts.maxRoomPeers, ownerPeerId: null, serverNow: now };
        }
        if (room.peers.size > 0 && room.expiresAt !== null && now >= room.expiresAt) {
            return { exists: false, code, peerCount: 0, expiresAt: null, maxPeers: this._opts.maxRoomPeers, ownerPeerId: null, serverNow: now };
        }
        const effectiveExpires = room.peers.size === 0 ? (retentionUntil || room.expiresAt) : room.expiresAt;
        return {
            exists: true,
            code: room.code || code,
            peerCount: room.peers.size,
            expiresAt: effectiveExpires !== undefined ? effectiveExpires : null,
            maxPeers: this._opts.maxRoomPeers, ownerPeerId: room.ownerPeerId || null, serverNow: now,
        };
    }
}

module.exports = { RoomManager, CODE_ALPHABET, CODE_LENGTH, CODE_PATTERN };
