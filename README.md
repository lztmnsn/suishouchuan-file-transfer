# 随手传（Suishouchuan）· v3.0.1

基于 **WebRTC DataChannel + OPFS Worker 流式落盘 + 自建 coturn 中继** 的跨端局域网 / 公网文件传输系统（PWA）。

## 核心特性（v3.0.1）

- **苹果级极简界面（单文件设计系统 `client/styles/v3-apple.css`）**：推倒 7 层历史叠加样式，收敛为唯一 1 行 56px 顶栏与浅/深双色 Apple HIG 视觉令牌；局域网态顶栏统一 3 枚 SF Symbols 线框图标（跨网房间 / 传输记录 / 昼夜切换），空态配柔和 AirDrop 同心圆涟漪与轻引导链接。
- **房内 100% 状态互斥与纯白 4 格静区二维码**：进入跨网房间后 100% 隐藏创建/加入/扫码入口，顶栏切换为房间胶囊（点开弹出深色模式隔离纯白 4 模块静区二维码卡）与轻量退出确认；支持摄像头 5fps 扫码与相册/手动输码三路降级。
- **微信/iOS 风格长按多选群发（3 路受控并发）**：长按设备卡 `~450ms` 或桌面悬停勾选进入多选模式，支持单次最多 20 台设备、底层 3 路并发接力发送文件与群发文字；轻点设备卡仅呈现 `发送文件` / `发送文字` 2 选轻面板。
- **4GB 级大文件流式落盘与 24h 跨刷新断点续传**：`>=64 MiB` 自动启用 OPFS Dedicated Worker `SyncAccessHandle` 写盘 + `32 MiB` 滑动信用反压 + `>128 MiB` 防 OOM 硬闸；收件弹窗合并为唯一智能「保存」主按钮（`<64 MiB` 一键下载，`>=64 MiB` 桌面端优先 `showSaveFilePicker` 直存并即时释放 OPFS 临时文件）；支持零 OOM 采样 SHA-256 指纹与 `.meta.json` 跨刷新断点续传，同时保留 `96 KB` 背压红线保障大文件传输期间并发文字 `<1s` 送达。
- **百人大教室高并发架构与隐藏诊断暗门**：口令房默认 100 人（弹性支持 300 人并发，实测 Node RSS `<91 MB`），合法扫码与猜错码双轨防爆破限流、150ms 防抖广播、房主自动顺延；`>10` 台设备自动切换延迟建壳（0 预建 `RTCPeerConnection`）+ 100s 空闲回收 + 房主置顶与 Spotlight 搜索；三击页脚版本号 `v3.0.1` 或访问 `?debug=1` 可打开只读网络与 ICE 路径诊断面板。

## 目录结构

```text
server/                 Node.js 信令服务、房间状态机、双轨限流、HMAC Cookie 鉴权、TURN/ICE 策略
client/                 零构建原生 PWA 前端（index.html, service-worker.js, styles/v3-apple.css, scripts/）
  scripts/network.js            WebRTC DataChannel 引擎、96KB 并发文字让行、12s/5s 中转回退、100s 空闲回收
  scripts/opfs-*.js             OPFS Dedicated Worker 同步写盘、32MB 滑动信用与零侵入桥接
  scripts/m3-*.js               7 态故障隔离批量队列、零 OOM 采样 SHA-256 与 24h 断点索引
  scripts/fanout-scheduler.js   3 路受控并发多选群发调度器（含 ux-fanout.js 长按交互）
  scripts/room*.js              6 位无歧义房间码、4 模块静区二维码与 /api/room-status 防抖重连调度
  scripts/transfer-hub.js       传输记录抽屉、高清图片灯箱与临时缓存清理
deploy/                 Nginx 防缓存与安全头配置、coturn 840 端口扩容模板、systemd 原子发布与自动回滚脚本
tests/ & scripts/       16 项纯单元测试、协议/压测/安全回归、双端 Playwright 视觉门禁与多浏览器真实 WebRTC E2E
docs/                   核心底层原理与答辩应答手册、上线与回滚清单
```

## 本地快速启动与全量测试

```bash
# 1. 安装服务端依赖并启动（默认 3000 端口，托管 client/ 静态页面）
cd server && npm ci --omit=dev
STATIC_ROOT=../client PORT=3000 node index.js

# 2. 运行洁净度与语法门禁
node tests/verify-release-clean.js --source head

# 3. 运行全量单元与服务端协议回归测试
python scripts/run_p12_tests.py

# 4. 运行桌面 1280x800 + iPhone 16 393x852 全主/二级视图视觉门禁与真实 WebRTC E2E
python scripts/test_m2_playwright.py
python scripts/test_m4_webrtc_e2e.py
python scripts/verify_v3_fast.py
```

## 开源许可与致谢

本项目基于开源项目 **Snapdrop**（commit `f88d46e`，GPL-3.0 License）二次开发，延续 **GNU General Public License v3.0** 协议开源；前端二维码生成使用 `qrcode-generator`（MIT License），扫码解码使用 `jsQR`（Apache-2.0 License）。
