# 随手传（Suishouchuan）v2.0.0 —— 基于 WebRTC + OPFS 的跨端免安装即时传输系统

> **线上体验地址**：[https://177-201-224-153.sslip.io](https://177-201-224-153.sslip.io)  
> **仓库说明**：本 Private 仓库面向课程答辩与代码审阅，完整呈现 `v2.0.0` 生产运行源码、架构文档与离线自动化验收套件。

---

## 1. 项目简介

**随手传**是一款面向局域网与公网跨设备场景的零安装 Web 传输系统（PWA）：

- **局域网零配置发现**：同网设备打开浏览器即可按出口网段自动发现并经 WebRTC `host` 候选 P2P 直连，服务端与中继零文件流量。
- **公网 6 位房间码与扫码互联**：支持 6 位防混淆码（去除 `0/O/1/I/L`）跨网建房、4 模块纯白静区二维码与摄像头/相册扫码加入，默认采用 `tls-first`（STUN 直连优先 + `turns:5349` 兜底）规避公网 UDP 丢包与端口耗尽。
- **V2.0 工程级可靠性与 4GB 流式引擎**：支持 7 态故障隔离批量队列、OPFS Dedicated Worker 零阻塞落盘、采样 SHA-256 跨进程断点续传，以及 96 KB 背压红线保障大文件高速传输期间并发文字延迟 `< 1s`。

---

## 2. 系统架构全景图

```mermaid
flowchart TB
    subgraph ClientA["发送端浏览器（PWA · Chrome / Safari / Edge）"]
        UI_A["极简玻璃拟态 UI & 多任务折叠胶囊<br/>v2-ui-adapter.js / ux-v2-airdrop.css"]
        Q_A["7 态批量隔离队列 & 采样指纹<br/>m3-batch-queue.js / m3-resume-store.js"]
        RTC_A["WebRTC RTCPeer<br/>data-channel (32KB/96KB背压) + ctrl-channel (id=100)"]
        UI_A --> Q_A --> RTC_A
    end

    subgraph ClientB["接收端浏览器（PWA · Chrome / Safari / Edge）"]
        RTC_B["WebRTC RTCPeer & 32MiB 信用滑窗<br/>network.js / opfs-bridge.js"]
        OPFS_W["OPFS Dedicated Worker<br/>opfs-worker.js (SyncAccessHandle)"]
        META_B["OPFS 磁盘分片 .part + .meta.json (24h 保护)<br/>opfs-stream.js / m3-resume-store.js"]
        UI_B["ReceiveDialog / 桌面直存 / 跨端通知<br/>ui.js / service-worker.js"]
        RTC_B --> OPFS_W --> META_B --> UI_B
    end

    subgraph Server["信令与边缘接入层（Nginx + Node.js）"]
        NGX["Nginx TLS 反向代理<br/>SW/Manifest 防缓存 + 安全响应头 + X-Real-IP"]
        SIG["Node.js 信令与房间状态机<br/>index.js / room-manager.js / auth.js / ice-policy.js"]
        NGX --> SIG
    end

    subgraph Relay["中继与 NAT 穿透层（coturn）"]
        TURN["STUN 3478 + TURNS TLS 5349<br/>HMAC-SHA1 短期临时凭据 (tls-first)"]
    end

    RTC_A <-->|"WSS 信令 / SDP / ICE 候选 / /api/room-status"| NGX
    RTC_B <-->|"WSS 信令 / SDP / ICE 候选 / /api/ice-config"| NGX
    RTC_A <==>|"优先局域网 host / 公网 srflx P2P 直连"| RTC_B
    RTC_A -.->|"对称 NAT / 建连超时自动升阶中转"| TURN
    TURN -.->|"TURNS 5349/TCP 加密中继"| RTC_B
```

---

## 3. V2.0 核心工程亮点

| 维度 | 核心能力与源码落地 |
|---|---|
| **极简自适应玻璃拟态 UI** | 移除首屏设备卡片上的协议下拉框与冗余参数，按 AirDrop 视觉语言重构顶栏与设备雷达；提供二级「连接透视」抽屉展示脱敏连接路径（局域网/公网/中转）、RTT 与四态手动模式切换。 |
| **4 模块标准纯白二维码** | `RoomController.showQr()` 输出 `createDataURL(8, 32)`（满足 ISO/IEC 18004 标准的 4 模块静区），并在深浅双主题下强制纯白隔离衬底（`.v2-qr-white-box`）与防重复分享交互。 |
| **房间状态机与防雪崩重连** | 修复双人退单人永不过期与关页误毁房冲突；新增只读探活接口 `GET /api/room-status`（独立限流不扣入房冷却）与前端单一去重调度器 `RoomRejoinScheduler`（2.5s 防重入、`ROOM_NOT_FOUND` 立即止损、服务端时钟对齐）。 |
| **7 态批量队列与故障隔离** | 落地 `queued / active / paused / completed / failed / skipped / cancelled` 7 态批量管理器，单文件异常或跳过不清空剩余队列；支持极简折叠胶囊展开项级「暂停 / 恢复 / 跳过 / 重试」。 |
| **4GB OPFS 流式落盘与跨进程续传** | 采用渐进配额公式 `size + clamp(5%, 4MiB, 64MiB)`、Dedicated Worker `SyncAccessHandle` 零拷贝写盘、`> 128 MiB` 防 OOM 硬闸拦截内存回退、`QuotaExceededError` 优雅暂停留断点、桌面 `showSaveFilePicker` 直存与释放缓存；基于首/中/尾各 64 KiB 采样 SHA-256（含非安全上下文纯 JS 降级）+ `.meta.json` 24h 保护实现跨刷新断点续传。 |
| **96 KB 并发文字低延迟红线** | 保留 `ctrl-channel`（id=100）独立控制通道、`\_drainHighWater()` 96 KB 初始背压水位与 300ms 文字让行，在 72 MiB 大文件高速传输期间实测并发文字端到端延迟 `< 1s`。 |
| **跨端 PWA 通知与防缓存闭环** | 修正 Android `new Notification()` 限制为 `ServiceWorkerRegistration.showNotification()`，在 `service-worker.js` 实现 `notificationclick` 聚焦窗口（`includeUncontrolled: true`），补齐 iOS standalone 模式引导与 Nginx SW/manifest 防缓存响应头。 |

---

## 4. 核心源码导览（点击直达）

### 服务端（Node.js · `server/`）

| 文件路径 | 核心职责与看点 |
|---|---|
| [`server/index.js`](server/index.js) | HTTP/WSS 入口、`/health` / `/api/room-status` / `/api/ice-config`、五层异常消息白名单防护、三级滑动窗口限流与双层心跳踢除 |
| [`server/room-manager.js`](server/room-manager.js) | 局域网自动分组与 6 位口令房状态机、双人退单人恢复 TTL、15s 断链成员宽限与 120s 空房保留、跨房严格隔离 |
| [`server/auth.js`](server/auth.js) | HMAC-SHA256 `peerid` Cookie 签发与 `timingSafeEqual` 恒时验签、仅回环反代采信 `X-Real-IP` 防伪造 |
| [`server/ice-policy.js`](server/ice-policy.js) | `tls-first` / `tcp-only` / `udp-only` / `all` 传输策略过滤，规避公网 UDP 丢包与端口耗尽 |
| [`server/turn-auth.js`](server/turn-auth.js) | coturn REST API 规范短期临时凭据签发（`expiry:peerId` + HMAC-SHA1） |

### 客户端（原生 ES6 PWA · `client/`）

| 文件路径 | 核心职责与看点 |
|---|---|
| [`client/scripts/network.js`](client/scripts/network.js) | `ServerConnection` 指数退避重连、`Peer` 批量队列与 96 KB 背压/`_waitForDrain`、`RTCPeer` RFC 8829 完美协商、唯一胜出通道裁决与分阶段中转升阶 |
| [`client/scripts/rtc-stats.js`](client/scripts/rtc-stats.js) | `pc.getStats()` 路径分类（`lan` / `wan` / `relay`、排除 CGNAT `100.64.0.0/10`）、滑动速率计与屏幕唤醒锁 |
| [`client/scripts/opfs-stream.js`](client/scripts/opfs-stream.js) | 64 MiB 起步 OPFS 流式落盘引擎、渐进配额预检、32 MiB 信用滑窗、`QuotaExceededError` 优雅暂停与 24h 断点保护 |
| [`client/scripts/opfs-worker.js`](client/scripts/opfs-worker.js) | Dedicated Worker 同步 `createSyncAccessHandle()` 零拷贝写盘（支持 `reset: false` 跨进程续写） |
| [`client/scripts/opfs-bridge.js`](client/scripts/opfs-bridge.js) | 零侵入原型桥接、`PendingOpfsDigester` 首片竞态闸门、`> 128 MiB` 防 OOM 硬闸与跨刷新 `.meta.json` 自动对接 |
| [`client/scripts/m3-batch-queue.js`](client/scripts/m3-batch-queue.js) | 7 态批量文件队列状态机与项级故障隔离（暂停 / 恢复 / 跳过 / 重试） |
| [`client/scripts/m3-resume-store.js`](client/scripts/m3-resume-store.js) | 零 OOM 首/中/尾 64 KiB 采样 SHA-256（含纯 JS FIPS 180-4 降级）与 OPFS `.meta.json` 持久化索引 |
| [`client/scripts/room.js`](client/scripts/room.js) & [`client/scripts/room-rejoin-scheduler.js`](client/scripts/room-rejoin-scheduler.js) | 房间码生命周期、4 模块二维码生成、单一去重重连调度器与 `/api/room-status` 探活 |
| [`client/scripts/v2-ui-adapter.js`](client/scripts/v2-ui-adapter.js) & [`client/styles/ux-v2-airdrop.css`](client/styles/ux-v2-airdrop.css) | 极简玻璃拟态 UI 挂载、多端并发悬浮胶囊、二级「连接透视」抽屉与跨端通知中心 |
| [`client/service-worker.js`](client/service-worker.js) & [`client/scripts/ui.js`](client/scripts/ui.js) | PWA 离线缓存（Network-First + 动态接口绕过）、`notificationclick` 聚焦窗口、桌面直存与自动下载队列保护 |

### 延伸技术文档

- [底层原理与答辩应答手册](docs/随手传核心底层原理与答辩应答手册.md)（含浏览器通知、ICE/STUN/TURN、QR Reed-Solomon、局域网发现与 V2.0 架构闭环）
- [V2.0.0 版本变更记录](CHANGELOG-SUISHOUCHUAN.md)
- [V2.0.0 生产发布与回滚核对清单](docs/v2.0.0-release-checklist.md)

---

## 5. 本地快速启动与自动化验证

### 5.1 本地启动（需要 Node.js ≥ 20）

```bash
cd server
npm ci --omit=dev
STATIC_ROOT=../client PORT=3000 node index.js
```

启动后访问 `http://127.0.0.1:3000` 即可体验；健康检查接口位于 `http://127.0.0.1:3000/health`。

### 5.2 运行离线自动化测试与洁净门禁

```bash
# 1. 发布洁净度、三处版本同源与全量 JS 语法门禁
node tests/verify-release-clean.js --source head

# 2. 核心单元与韧性回归测试（无需外网）
node tests/test-m2-resilience-unit.js
node tests/test-m3-engine-unit.js
node tests/test-m4-bugfix-unit.js
node tests/test-opfs-stream-unit.js
node tests/test-opfs-bridge-unit.js
node tests/test-transfer-resilience-unit.js

# 3. 一键运行全量离线测试套件（需 Python 3.10+）
python scripts/run_p12_tests.py
```

---

## 6. 开源协议与上游致谢

- 本项目遵循 **GNU General Public License v3.0（GPL-3.0）** 开源协议，完整协议正文见根目录 [`LICENSE`](LICENSE)。
- 致谢上游开源项目 [Snapdrop](https://github.com/RobinLinus/snapdrop)（GPL-3.0）提供初代浏览器局域网传文件灵感与基础原型；本项目在其基线上对服务端状态机、鉴权限流、ICE/TURNS 中继策略、OPFS 4GB 流式引擎、批量隔离队列、跨进程断点续传、跨端 PWA 通知及极简玻璃拟态界面进行了深度重构与 V2.0 工程升级。
- 第三方前端组件许可：
  - `client/scripts/qrcode.min.js`：MIT License（Kazuhiko Arase）
  - `client/scripts/jsQR.min.js`：Apache-2.0 License，许可原文见 [`client/scripts/LICENSE-jsQR.txt`](client/scripts/LICENSE-jsQR.txt)
