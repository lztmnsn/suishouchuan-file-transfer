# 随手传（Suishouchuan）· v3.1.0

基于 **WebRTC DataChannel + OPFS 流式落盘 + 自建 coturn 中继** 的极简跨端局域网 / 公网百人大教室文件传输系统（PWA）。

## 核心特性（v3.1.0）

- **零重复极净交互架构**：
  - 未进房顶栏仅留 3 枚统一细线图标，首枚「扫一扫」直接唤起摄像头扫码器（含相册选图与 7 类降级兜底），跨网房间弹窗不再重复堆叠扫码按钮；
  - 进房后顶栏清零扫码与房间胶囊仅留 2 枚全局工具图标，主舞台直接展开 Apple Wallet 通行证质感「内联房间邀请卡」（纯白 4 模块静区二维码 + 6 位分格房号 + 完整分享链接 + 一键复制 + 退出），对端入房后自动经 CSS Grid `1fr -> 0fr` 零抖动收拢为设备网格上方紧凑信息条并支持原位手动展开；
  - 局域网发现 `>=1` 台同 Wi-Fi 设备时，在设备网格下方提供克制次级建房入口。
- **Porcelain & Obsidian 旗舰级双色审美 × 60fps 物理弹簧动效**：
  - 单源样式表 `client/styles/v3-apple.css`：浅色瓷白 `#F6F7FA` 配曜石墨黑主钮 `#14171F`，深色曜石 `#090B10` 配象牙白主钮 `#F4F6FA`，宝石钴靛仅作克制语义点缀，全套 26 组色彩 100% 通过 WCAG 2.1 AA/AAA 对比度校验；
  - 全站采用纯 GPU 合成物理弹簧曲线与三大无障碍媒体查询，大教室 `>10` 台设备严守单卡 `backdrop-filter: none !important` 性能红线。
- **百人大教室高并发与硬核传输引擎**：
  - 口令房默认 100 人（弹性 300–500 人）、独立合法扫码限流防误封、150ms 防抖合批广播、房主置顶与实时搜索、`>10` 设备延迟建壳（0 PC）+ 100s 空闲温和回收；
  - `>=64 MiB` OPFS Worker 同步写盘 + 32 MiB 滑动信用反压 + `>128 MiB` 防 OOM 硬闸 + 24h 跨刷新断点续传 + 96 KB 并发文字让行红线；
  - 微信/iOS 风格长按多选群发（单次最多 20 台、3 路并发接力）、2 选轻面板、智能单钮保存与三击版本号隐藏诊断暗门。

## 目录结构

- `server/`：Node.js 信令服务、房间状态机、HMAC Cookie 防伪造、双轨限流、TURN REST 临时凭据与 `tls-first` 策略
- `client/`：零打包原生 PWA 前端（含 `styles/v3-apple.css`、`scripts/v31-inline-room.js`、`scripts/opfs-*.js`、`scripts/fanout-scheduler.js`、`service-worker.js`）
- `deploy/`：Nginx 安全与防缓存配置、systemd 服务模板、coturn 840 端口配置、原子发布与回滚脚本
- `tests/` & `scripts/`：全量单元测试（含 `test-m12-v310-unit.js`、`verify-release-clean.js`）与 Playwright / WebRTC E2E 门禁
- `docs/`：核心底层原理与答辩应答手册、发布检查清单

## 本地快速启动与测试

```bash
cd server && npm ci --omit=dev
STATIC_ROOT=../client PORT=3000 node index.js
```

```bash
# 运行全部纯单元测试与洁净门禁
node tests/test-m12-v310-unit.js
node tests/verify-release-clean.js --source head
python scripts/run_p12_tests.py
```

## 开源许可与致谢

本项目基于上游开源项目 Snapdrop（commit `f88d46e`，GPL-3.0 License）二次开发，遵循 `LICENSE`（GNU General Public License v3.0）。
