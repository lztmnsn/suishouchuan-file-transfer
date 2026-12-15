# 随手传（Suishouchuan）· v2.1.0

> 基于 WebRTC DataChannel + OPFS 流式落盘 + 自建 coturn 中继的跨端局域网 / 公网大教室文件传输系统（PWA）。

## 核心特性（v2.1.0）

- **百人大教室高并发架构**：口令房默认上限 `100` 人（支持环境变量弹性扩至 `300~500` 人），拆分为合法扫码宽松频控（`150 次/分`，永不误封校园网/4G CGNAT）与错误猜码 5 分钟冷却；内置 `ownerPeerId` 房主顺延状态机与 `150ms` `room-members` 广播防抖。
- **校园网 × 4G/5G 中继抗压**：大教室（`>10` 设备）采用延迟建壳（初始 `RTCPeerConnection = 0`），传输结束空闲 `100s` 温和关闭底层 PC 并主动发 TURN `Refresh(LIFETIME=0)` 释放中继配额；支持 `tls-first`（`turns:5349/TCP`）优先穿透。
- **大教室极简自适应 UI**：设备数 `<= 10` 保持 AirDrop 极简居中玻璃拟态；`> 10` 自动激活房主置顶与「房主」徽标、顶部单行实时搜索过滤、流式可滚动多列网格，并对单张卡片禁绝 `backdrop-filter` 保障移动端 60fps。
- **批量传输、4GB 流式落盘与跨进程断点续传**：7 态批量队列故障隔离、Dedicated Worker `OPFS SyncAccessHandle` 32 MiB 滑动信用背压、零 OOM 采样 SHA-256 指纹与 `.meta.json` 24 小时断点保护、96 KiB 并发文字让行红线。
- **跨端 PWA 体验**：纯白 4 模块静区二维码、`/api/room-status` 服务端真实存活探测与去重重连调度器、Service Worker `notificationclick` 通知闭环。

## 目录结构

- `server/`：Node.js 信令服务、房间状态机（`room-manager.js`）、HMAC Cookie 鉴权（`auth.js`）、滑动窗口限流（`rate-limiter.js`）、ICE/TURN 策略（`ice-policy.js`、`turn-auth.js`）
- `client/`：零构建原生 PWA 前端（`network.js`、`opfs-stream.js`、`opfs-worker.js`、`opfs-bridge.js`、`m3-batch-queue.js`、`m3-resume-store.js`、`room.js`、`ui.js`、`v2-ui-adapter.js`、`service-worker.js`）
- `deploy/`：Debian 12 生产配置模板（Nginx 防缓存与安全头、`coturn` 百人教室中继配额模板、systemd 单元、原子切版与回滚脚本）
- `tests/` & `scripts/`：纯单元测试、300 人并发压测、Playwright 响应式/大教室渲染门禁与双浏览器真实 WebRTC E2E 测试
- `docs/`：核心底层原理技术文档与脱敏上线/回滚清单

## 本地快速启动与测试

```bash
cd server
npm ci --omit=dev
STATIC_ROOT=../client node index.js
```

运行全量本地测试与洁净门禁（Node >= 20）：

```bash
node tests/verify-release-clean.js --source head
NODE_PATH=server/node_modules node tests/test-m7-large-room-unit.js
```

## 开源许可与致谢

本项目基于上游 [Snapdrop](https://github.com/RobinLinus/snapdrop) 进行深度架构重构与二次开发，遵循 **GNU General Public License v3.0 (GPL-3.0)** 协议开源（详见 `LICENSE`）。二维码编解码分别使用 MIT 协议的 `qrcode-generator` 与 Apache-2.0 协议的 `jsQR`（详见 `client/scripts/LICENSE-jsQR.txt`）。
