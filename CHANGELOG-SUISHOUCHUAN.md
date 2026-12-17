# 随手传改造记录（CHANGELOG）

本仓库基于 Snapdrop 二次开发，遵守 GPL-3.0 许可证。原项目版权与许可证见 LICENSE 与 README.md。

## 基线说明

- 基线仓库：https://github.com/RobinLinus/snapdrop
- 基线提交：f88d46e（2024-08-31，最后一次代码提交；2026-09 的两个提交仅修改 README 与域名）
- 需求分析报告 V0.5 中记录的「b8b78cc（2025-02-10）」经核对在仓库中不存在；
  按报告附录 B 的代码行数（服务端 245 非空行、客户端三脚本 1031 非空行）核对，
  与 f88d46e 完全一致，故以 f88d46e 作为实际基线。

## v3.1.0（2026-12-18）

- **交互逻辑零重复彻底重构**：
  - 未进房顶栏右上角仅保留 3 枚统一图标，首枚重构为最简「扫一扫」（`#btnScanQr`），点击直接唤起 `#qrScanModal` 摄像头扫码器（支持遮罩点击与 `Escape` 退出并释放摄像头）；跨网房间弹窗 `#v3RoomModal` 移除重复的扫码按钮；
  - 进房后顶栏右上角彻底移除「扫一扫」、房间胶囊与退出按钮，仅保留「传输记录」+「昼/夜切换」2 枚全局工具图标；
  - 主舞台新增 Apple Wallet 通行证质感「内联房间邀请卡」（`#v3InlineRoomCard` + `client/scripts/v31-inline-room.js`）：等待对端态零二次点击直接呈现纯白 4 模块静区二维码（`createDataURL(8, 32)`）、等宽分格 6 位房间码、完整分享链接、一键复制与退出按钮；对端入房后自动经 CSS Grid `1fr -> 0fr` 零抖动收拢为设备网格上方紧凑信息条，支持原位平滑展开/收起并在心跳同步期间保持手动展开态；
  - 局域网发现 `>=1` 台同 Wi-Fi 设备时，在设备网格下方提供克制次级入口「创建或加入跨网房间 ›」。
- **Porcelain & Obsidian 8.5–9 分旗舰级审美与 60fps 动效重写**：
  - 从第 1 行推倒重写单源 `client/styles/v3-apple.css`：浅色采用温润瓷白 `#F6F7FA` + 曜石墨黑主钮 `#14171F` + 宝石钴靛点缀 `#2D5BFF`，深色采用曜石画布 `#090B10` + 象牙白主钮 `#F4F6FA` + 星光钴蓝 `#6388FF`，全套 26 组色彩 100% 满足 WCAG 2.1 AA/AAA 对比度；
  - 全站采用纯 GPU 合成物理弹簧曲线（`--ease-spring` / `--ease-sheet` / `--ease-pop`）、柔和有机呼吸光环与完整三大无障碍媒体查询，大教室 `>10` 台设备继续严守单卡 `backdrop-filter: none !important` 性能红线；
  - 同步升级三处版本号至 `v3.1.0`（SW `suishouchuan-v3.1.0`）、新增 `tests/test-m12-v310-unit.js` 并升级全量门禁与 E2E。

## v3.0.1（2026-12-17）

### 苹果级真机审美精修与全站二级弹层类名清零
- **传输中心抽屉全面重塑（`transfer-hub.js` + `v3-apple.css`）**：修正 `.ux-hub-header` 失配并补齐全部 40 项抽屉与高清灯箱类名；标题精简为 `传输记录`，32px 圆形 `×` 严锁右上方；彻底去除 `仅驻留当前页面内存` 与 `48.00 MB (0/12 项 · >16 MB 自动不驻留)` 等技术黑话，底栏收敛为 `临时缓存 0 B` + `清理缓存` / `清空记录`；修复高清图片灯箱未加 `.open` 导致的不可见隐患。
- **顶栏 3 枚 SF Symbols 线框图标 100% 风格统一**：局域网态右上角将孤立实心蓝药丸升级为与传输记录、昼夜切换完全一致的 19px / 1.85px 线宽、38×38px 圆形线框图标；入房态仍保持 100% 互斥（彻底隐藏跨网房间图标与创建/加入/扫码），并新增空态轻引导链接 `创建或加入跨网房间 ›`。
- **空态排版与动效精修**：精简副标题为 `同 Wi-Fi 自动发现，跨网可点右上角` 并启用 `text-wrap: balance` 根治 iPhone 16 孤字换行；柔化 AirDrop 同心圆涟漪光晕，去除靶心感；当 `.v3-ripple` 存在时跳过旧全屏波浪 Canvas 瞬闪。
- **全二级弹层与大教室细节清零**：补齐隐藏诊断弹窗 `#connInsightModal` 全部 `.ux-conn-metrics` / `.ux-metric-box` 样式并修复 0 设备时三击 `v3.0.1` 唤醒待机诊断；修复 `#renameDialog` 计数胶囊与长提示碰撞及预设芯片 `.active` 高亮；修复 `#uxQrFallbackDesc` ID 断链与弹窗内 `#rejoinBanner` 浮条定位；修复大教室 `data-is-owner="true"` 房主徽标不显示缺陷；移动端 `#v2TransferDock` 上移避让页脚且维持 `z-index: 9`。
- **全量工程门禁收官**：三处版本号（`server/config.js`、`client/index.html`、`client/service-worker.js` `suishouchuan-v3.0.1`）同源；升级 `verify_p12.ps1`、`run_p12_tests.py`、`test_m2_playwright.py`（桌面 `1280×800` + iPhone 16 `393×852` 浅/深双色全主/二级视图）与 `test_m4_webrtc_e2e.py`（72 MiB OPFS Worker 跨刷新续传 + 并发文字 `<1s` + 3 端长按多选群发 SHA-256）。

## v3.0.0（2026-12-17）

### 苹果级极简架构推倒重塑
- **单一设计系统样式表**：彻底推倒 7 层历史冲突 CSS，收敛为唯一单文件 `client/styles/v3-apple.css`（原生浅/深双色 Apple HIG 视觉令牌）。
- **唯一单行 56px 顶栏与房内 100% 互斥**：废除双层割裂顶栏与 `#btnMoreMenu` 五项菜单；入房后 100% 隐藏创建/加入/扫码入口，顶栏仅展示房间胶囊（点击弹纯白 4 格静区二维码卡）与轻量退出确认。
- **交互全面极简化**：以微信/iOS 风格长按（PointerEvents 450ms）及悬停勾选圈替代常驻「多选群发」条；设备操作面板收口为 `发送文件` / `发送文字` 2 选轻面板；收件弹窗合并为唯一智能「保存」主按钮（`<64 MiB` 一键下载，`>=64 MiB` 桌面端优先 `showSaveFilePicker` 直存释放 OPFS 临时文件）+ `忽略`；连接诊断收编为三击页脚版本号或 `?debug=1` 唤醒的只读暗门。

## v2.1.0（2026-12-15）· 百人大教室高并发架构、中继抗压与大房间 UI 升级

- **百人展示 / 数百人弹性扩容与精准防误封限流**：
  - 口令房默认上限由 `8` 升至 `100`（`MAX_ROOM_PEERS=100`，弹性支持环境变量扩至 `300~500` 人稳定在线），同步放宽 `LAN_ROOM_MAX_PEERS=120`、`MAX_CONCURRENT_PER_IP=150`、`ROOM_STATUS_RATE_PER_MIN=180`。
  - 拆分入房限流器：扫描合法存在房间走 `JOIN_SUCCESS_RATE_PER_MIN=150` 宽松频控（永不触发 5 分钟冷却），仅不存在房号（`ROOM_NOT_FOUND`）计入 `10 次/分` 防猜码爆破冷却，消除校园网/运营商 CGNAT 百人同秒扫码误封。
  - 落地房主身份模型（`ownerPeerId` / `isOwner`）：建房者为初始房主、宽限期内断线重连保权、显式离开或超时自动顺延给最早存活成员。
  - 引入 `room-members` 广播防抖（默认 `ROOM_BROADCAST_DEBOUNCE_MS=150`，支持设为 `0` 精确单测），消除百人涌入 `O(N^2)` 广播毛刺。
- **校园网 × 4G/5G 中继抗压与前端 `RTCPeerConnection` 资源治理**：
  - `>10` 台设备大房间入房启用延迟建壳（初始 `RTCPeerConnection` 数为 `0`，免疫 Chromium 500 上限与 iOS Safari 文件描述符限制）。
  - 传输彻底结束连续空闲 `100s` 后温和关闭底层 `RTCPeerConnection` 与 `DataChannel`（主动发送 TURN `Refresh(LIFETIME=0)` 释放 `coturn` allocation），保留在线卡片与断点保护，下次发送/收信秒级按需重建。
  - 统一 `deploy/turnserver.conf` 与示例模板为百人教室配置（`user-quota=100`、`total-quota=300`、`49160-49999`、`max-allocate-lifetime=600`）。
- **大教室极简自适应 UI（严格阈值 `> 10`）**：
  - 设备数 `<= 10` 100% 保留 `v2.0.0` AirDrop 居中极简观感；`> 10` 自动展开顶部单行搜索过滤栏、房主固定置顶与「房主」徽标、可滚动紧凑多列网格，并显式禁用卡片 `backdrop-filter` 避免移动端 GPU 掉帧。
- **门禁与测试升级**：新增 `tests/test-m7-large-room-unit.js`（含 300 人真实并发压测与 RSS < 200MB 断言）及 Playwright 8/15/80 台大教室桌面/移动端验收门禁。

## v2.0.0（2026-12-15）

### 核心升级（Milestone 1–4 完整收官）
- **AirDrop 极简自适应玻璃拟态 UI 与连接透视抽屉（M2/M4）**：
  - 移除 `PeerUI` 首屏裸露的传输模式下拉框与底层协议延迟标签，收敛至操作面板与连接透视抽屉；
  - 顶栏低频入口收口至「更多」菜单，二维码升级为 4 模块静区（`createDataURL(8, 32)`）与深色隔离纯白卡片；
  - M4 视觉精修：修正 `#v2TransferDock` 层级（`z-index: 9` 严格低于模态框）与浅色模式 `.v2-batch-item` 对比度令牌，统一 `#qrDialog` 关闭按钮样式。
- **高可用房间状态机与跨端 PWA 通知闭环（M2/M4）**：
  - 新增 `GET /api/room-status` 无损存活查询接口，修复双人退单人永不过期缺陷，前端收编为单一去重重连调度器 `RoomRejoinScheduler` 并在入房后自动剥离 URL `?room=`；
  - 根治 `Notifications` 4 处跨端 Bug，在 `service-worker.js` 落地 `notificationclick` 聚焦逻辑，修正 `manifest.json` 为 `standalone` 并配置前端 `{ updateViaCache: 'none' }`；
  - 升级 `deploy/nginx-suishouchuan.conf`，新增 `/service-worker.js` 与 `/manifest.json` 防缓存头并显式保留安全响应头。
- **传输引擎 V2：批量 7 态队列、4 GiB 防 OOM 流式落盘与跨进程断点续传（M3/M4）**：
  - 新增批量多文件 7 态队列、单文件故障隔离与右下角折叠胶囊项级控制（暂停/继续/跳过/重试）；
  - 升级 OPFS 渐进配额策略、`> 128 MiB` 防 OOM 硬闸、桌面 `showSaveFilePicker` 直存与「释放临时缓存」按钮，拆除大文件 `readAsDataURL` 内存炸弹；
  - 落地零 OOM 采样 SHA-256 指纹 + `.meta.json` 24 小时保护的跨刷新断点续传；保留 96 KB 并发文字背压红线与 `tls-first` 中继策略；
  - M4 修复发送端暂停时接收端暂存复位（`Bug-R1`）与自动下载模式批量多文件连续出队（`Bug-R2`）。
- **双浏览器真实 WebRTC E2E 与全量离线门禁（M4）**：
  - 新增 `scripts/test_m4_webrtc_e2e.py`（真实双 Context WebRTC 建连、批量跳过、72 MiB OPFS Worker 跨刷新续传 SHA-256 逐字节一致、并发文字 `< 1s`、0 报错）与 `tests/test-m4-bugfix-unit.js`；
  - 同步升级《随手传核心底层原理与答辩应答手册.md》并新增脱敏上线/回滚清单 `docs/v2.0.0-release-checklist.md`。

## v1.0.6-rc5（2026-12-02）

### 新增与修复

- 设备名简化与自定义（UI-054）：默认名改为「手机 N / 电脑 N」最小空闲序号，入房/跨房同名自动顺延（如「测试机 → 测试机 2」）；点击本机设备名弹窗改名，自定义名写入 localStorage，刷新后经 WebSocket 查询参数 preferredName 保持；留空恢复默认；同房对端实时收到 peer-renamed 并刷新设备卡片
- 返回上次房间（UI-055/056）：进入 6 位房间时记录 `{code, savedAt}`（30 分钟 TTL），重开根路径展示「上次房间」横幅并可一键重进；主动退房或房间不存在时立即清空缓存并通过 history.replaceState 剥离 URL `?room=`；超过 30 分钟自动清理且不展示横幅
- 进度圈清零（UI-057）：传输结束/取消/重试时设备卡片进度圈双端归零，连续第二轮传输正常激活
- 收文件自动关二维码（UI-058）：接收端收到文件时自动关闭二维码对话框并提示一次，关闭态不误弹提示
- 点房间码复制（UI-053）：房间码文本可点击复制纯 6 位码，复制成功显示勾选反馈，剪贴板拒绝时降级 execCommand
- 版本三处同步：server/config.js、client/index.html（appVersion）、client/service-worker.js（CACHE_NAME）统一为 v1.0.6-rc5

## v1.0.6-rc4（2026-12-01）

### 新增与修复

- 文字优先：独立控制通道 ctrl-channel（negotiated id 100）+ 自适应背压（64KB/0.35）+ 300ms 让行；冷启动自动建连，文件传输中发文字实测 100–320ms
- 切后台恢复：传输条常驻提示、Screen Wake Lock 回前台重锁、双看门狗后台暂停与 15 秒宽限、断链对称重建、一键重试
- 服务端同 peerId 重连修复（旧连接不再误踢新连接）、房间宽限清理、跨 IP 重连旧 LAN 补发 peer-left；心跳 2s→15s
- ICE 候选本地/远端队列分离；礼让方 failed 后连接壳重建；指纹变更被动重建
- 图片预览：魔数缩略图（≤320px、≤14KB、1s 超时）、inferMime 排除 SVG、接收端双重白名单、损坏图占位、ObjectURL 生命周期修正
- 并发互传收发状态隔离、取消不再误报失败、离线/离房自动收起重试按钮

## v1.0.6-rc3（2026-12-01）

### 修复

- 路径判定（BR-06）：排除运营商 CGNAT 100.64/10 与高延迟 10.x，局域网需 host+host 且私网同 /24 且 RTT ≤25ms，4G 不再误显示「局域网直连」
- 设备卡片文字截断：状态/设备名改为单行省略，英文 `Transferring...` 改中文「传输中…」
- 接收完成进度条卡在 1.2/1.3 MB：完成瞬间补齐 100% 并复位传输条

### 新增

- 四态连接方式切换（自动 / 局域网 / 公网直连 / 服务器中转）：双端同步重建，8 秒不可达自动回退自动模式；切换时取消在途传输
- 首次连接路径提示：局域网提示最快，跨网提示可切换
- 分片自适应 32 KB（按 `sctp.maxMessageSize` 折半，受限浏览器自动降级）

## v1.0.6-rc2（2026-12-01）

### 修复

- 并发建通道时双 DataChannel 互相自杀：本地通道打 `_isLocal` 标记，按 impolite 方通道唯一胜出裁决；礼让方回滚前解绑并关闭本地旧通道；发送端改用通道等待队列，杜绝旧通道实例死等与重复 Offer

## v1.0.6-rc1（2026-12-01）

### 修复

- 跨网房间码双向传输：房间成员列表接入 PeersManager 差量同步，引入 RFC 8829 完美协商、发送前主动建通道与 ICE 候选缓冲，修复「创建者→加入者可用、反向无反应」与「收方无任何提示」
- 房间切换差量同步：退出房间时移除远端设备、保留同网设备，杜绝幽灵图标
- 房内成员数实时广播（room-members），创建者界面同步显示 2/8
- 发送端建连预通知（transfer-notify）：接收端在数据通道打通前即显示「对方正在建立连接，准备发送…」

### 新增

- 网页「扫码加入房间」：后置摄像头 5 fps 中心裁剪解码（jsQR v1.4.0，Apache-2.0，本地托管），支持相册/拍照图片兜底，关窗与切页立即释放摄像头

## v1.0.5-rc1（2026-11-30）

### 新增

- pagehide/beforeunload 主动关闭全部 RTCPeerConnection 与 WS，立即回收 TURN 分配（G-01）
- `?record=1` 真机传输记录器：每次传输导出 1 条汇总行 CSV（bytes/totalBytes/elapsedMs/avgKbps/status）
- Screen Wake Lock：传输期间保持屏幕常亮，降低真机息屏断传
- `?demo=1` 答辩投影高对比二维码（360px 二维码 + 48px 房间码）
- iOS Safari 大文件防 OOM：FileDigester 每累计 4 MB 压实为单个 Blob

### 安全与测试

- tests/lib-turn-probe.js：纯 Node RFC 5766 单分配 TURN 探针，替代 turnutils_uclient（零泄漏）
- 安全 turn 模式改为单分配探针：正对照、127.0.0.1 403、过期 401、Refresh(0) 释放
- coturn 目标配置：user-quota=12、bps-capacity=72000000（72M÷2M=36 与 total-quota 对齐）
- Service Worker 注册增加全量守卫与 `.catch()`，禁 SW/隐私模式下静默降级

## v1.0.4（2026-11-30）

### 修复

- 速率显示：重写为 1 秒定时采样 + 5 秒滑动窗口，收发双端一致；首 1.5 秒与低速时显示「计算中…」，预计剩余时间无效时不再显示夸张数字（D-04、A-04）
- 30 MB 中转：分区标记只报进度不阻塞，全程由 bufferedAmount 背压控制并刷新看门狗（D-09）

### 安全加固

- SSH 关闭密码登录（sshd_config.d 硬化文件，PermitRootLogin prohibit-password）
- coturn 配额按字节/秒单位校正：max-bps=5 Mbps、bps-capacity=15 Mbps、user-quota=6、total-quota=36、max-allocate-lifetime=600
- /probe/ 目录迁出发布目录至 /var/lib/suishouchuan/probe，Nginx 仅放行本机与服务器公网地址
- 安全测试拆分为 --mode http（外部经 Nginx）与 --mode turn（服务器）双模式

### 其他

- 基线提交号全仓库统一为 f88d46e（2024-08-31），附需求报告 V0.5 的 b8b78cc 勘误
- 新增 docs/id-mapping.md 编号映射表、deploy/probe-suishouchuan.sh 巡检脚本、tests/check-gpl.sh 与 test-ratemeter-unit.js

## v1.0.0（2026-11-30）

### 新增

- 服务端拆分为 config、auth、room-manager、rate-limiter、turn-auth、metrics、index 七个模块
- 6 位房间码：31 字符表、8 设备上限、30 分钟无人加入作废（FR-09 至 FR-11）
- 自建 STUN/TURN 动态下发与 1 小时临时凭据、48 分钟自动续期（FR-12 至 FR-15）
- 连接路径判定：基于 getStats 的局域网直连、公网直连、服务器中转三态显示（FR-16、BR-06）
- 运行看板 /status.html 与 /api/metrics（FR-24）
- 健康检查 /health、结构化 JSON 日志、运行统计 5 分钟快照（FR-24、FR-36、FR-37）
- 设备身份 HMAC-SHA256 签名 Cookie（FR-25，修复 D-03、D-04）
- 异常消息五层防护：帧限长、类型守卫、动作白名单、房间表查找、发送状态检查（FR-27，修复 D-01）
- 三级限流：20 连接/IP、5 建房/分、30 消息/秒、猜码冷却（FR-35，修复 D-13）
- 中文界面、微信/QQ 引导、全本地资源（FR-21）
- 二维码扫码入房（本地 qrcode-generator，O-02）
- 传输状态机、16 KB 分片、缓冲背压、取消与看门狗（FR-31 至 FR-33，修复 D-09、D-10、D-11）
- 5 秒断线重连与切后台恢复（FR-06，修复 D-05）
- 原子发布与回滚脚本、systemd 守护（FR-34、FR-40）

### 修改

- server/index.js：由单文件重构为模块化入口，HTTP 与 WebSocket 合并监听
- client/index.html、styles.css、scripts/network.js、scripts/ui.js：全量中文化与功能改造
- client/manifest.json、service-worker.js：中文名称、带版本缓存与更新提示（FR-30，修复 D-07）
- server/package.json：升级 ws 至 8.x、ua-parser-js 至 1.x（FR-29，修复 D-06）
