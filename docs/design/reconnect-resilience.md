# 跨网跨设备断联＋重连慢／需重启——根因诊断＋修复施工图（DEV-74）

> 诊断席：deck-arch（只读取证，未改任何生产代码/数据）｜取证明：2026-11-29 晚（家 Mac 生产机）
> 审计基线：origin/dev `cb6448b9`（worktree `deck-arch/dev-74-reconnect`）
> 证据源：`~/.cc-deck/data/link-quality.ndjson`（3813 行，7 天窗 711 条）、`~/.cc-deck/data/embedded-relay.log`（UTC 时戳，local=UTC+8）、`~/.cc-deck/data/cloud-peers.json`、`ps`/`launchctl` 实况、五端源码。

---

## 0. 结论先行

用户症状「跨网跨设备偶尔突然断联、重连特别慢、有时必须重启软件（含手机端）」**不是单一 bug，是四条独立根因的叠加**，全部有代码位＋日志实证：

| # | 根因 | 端 | 分级 | 「必须重启」贡献 |
|---|---|---|---|---|
| R1 | 手机端**零网络切换事件驱动**——无 NetInfo 监听，跨网（WiFi↔蜂窝）只能靠 55s 无下行看门狗发现 | 手机 | **P0** | 「重连特别慢」主源（前台跨网 ≈57s 黑屏期） |
| R2 | 手机端**后台死亡无唤醒通道**——App 被 ROM 杀/冻后无任何外力可唤（无推送）；实测 `ph-6b87748b5843ee6b`（DEV-52 真机）last_seen **2026-10-10，断联 50 天未自愈** | 手机 | **P0** | 「必须重启软件」手机侧主源 |
| R3 | 桌面端**内嵌 relay 随壳生死**（G7 活现场）——本机 launchd 服务未注册，relay 跑在 Nova 壳进程树里（ps 实证 PID 783），退壳=relay 消失 | 桌面 | **P0** | 「必须重启软件」桌面侧主源（退壳→手机永久「电脑端离线」） |
| R4 | relay↔桥**判死检测窗 48–60s 且被事件循环滞胀无限拉长**——今夜实测 pong missing **918s/390s/203s** 才触发 terminate；滞胀源=同机重负载（构建/agent）＋每次重连的 SNAPSHOT 补发洪峰自放大 | relay | P1 | 「突然断联」的桥腿节律源（7 天 151 次桥断，~21 次/天） |
| R5 | relay 侧**设备活性无看门狗**——手机 TCP 被边缘静默回收后无 ROUTE_MISS 反馈，`phones[dev].active` 恒 true，下行推进 lastSeq 进黑洞直到手机下次 hello | relay/桥 | P1 | 「显示在线但消息不到」的静默丢失面 |
| R6 | 手机 `markUnpaired` 单次 pair_nack 即终态＋10min 静默（桥抖动期误判面） | 手机 | P2 | 边缘贡献 |
| R7 | 云桥 identity/token **过期无刷新路径**（dtok/acct 过期→401 循环，仅 CCR_TENANT=1 且带 invite 才重登） | 桥/identity | P2 | 特定部署形态才触达 |
| R8 | web 端无 `online` 事件监听（有 visibilitychange，无网络恢复事件） | web | P2 | 次要（可刷新自愈） |

**好消息**：链路的「重连执行器」本身已经过多轮硬化（fastRetry 800ms、resumeOnOpen 自动补发、last_seq 增量续传、S4 uncertain 回执重投、park/退避防乒乓），实测桥断恢复 p50=2.45s / p95=6.46s。**慢的不是「连」，是「发现断了」和「没人在听」**——施工图全部打在这两点上。

---

## 1. 取证（断联时间窗 ↔ 事件对齐）

### 1.1 遥测账本（link-quality.ndjson，7 天窗）

| 指标 | 值 | 读法 |
|---|---|---|
| 桥腿（relay↔CF）drop | **151 次**（~21/天） | `src=bridge,kind=drop`；断因 148 次 ws-close、3 次 boot-guard-15s |
| 桥腿 reconnect | 147 次 | 几乎每次都恢复 |
| 恢复 downtime | **p50 2454ms / p90 5037ms / p95 6456ms / max 36757ms** | 「重连执行器」健康；max 36.8s=退避叠加滞胀 |
| drop 前 connectedMs 分布 | 900-1200s 段 31 次（峰）；0-60s 21 次 | 双峰：节律性断（15-20min 型）＋风暴型（20s 连断） |
| web 云腿 drop | 35 次 | 同链路共振 |
| **手机腿（src=rn）** | **7 天 0 条** | 手机端遥测上报（store.ts:3394 `COMMAND_TELEMETRY_LINK`）从未到达——装机版要么 7 天没连上过，要么装的是遥测功能之前的旧包。**手机侧断联目前是诊断盲区** |

### 1.2 今夜风暴窗（embedded-relay.log，UTC↔local+8）

`15:11:07`（local 23:11）起 16 分钟内 6 次断连循环（与遥测 23:11-23:27 窗逐条对齐）：

```
15:11:07 heartbeat timeout (pong missing 918s > 24s×2) → terminate → 1s 重连 → auto-resume 1 device
15:11:18 route miss → park(miss×3) → 5s 后 hello 解除
15:15:11 heartbeat timeout (pong missing 203s) → …同循环
15:17:32 app heartbeat dead (3x hb unacked) → …
15:19:25 heartbeat timeout (pong missing 108s) → …
15:26:41 heartbeat timeout (pong missing 390s) → … 22s/19s 级连断 ×3（风暴尾）
15:27:18 route retry after miss (32s backoff, parks=2)
```

- `pong missing 918s`＝协议层判死分支只在**事件循环滞胀恢复后**才触发（cloud-client.ts:439 的前置条件 `now-lastPingAt>24s` 只有 ping 停发才成立——纯网络死由 456-466 行应用层 hb 承载，60s）。918s=本机 node loop 被压死 15 分钟（同机跑 clang 构建/多 agent）。
- 每轮 terminate→重连→`resumeOnOpen` 向在册设备补发 SNAPSHOT/replay（cloud-client.ts:339-347、610-738），~400KB×N 的同步 JSON 序列化进一步滞胀 loop——**断连与负载互为放大器**（DL-P1-6 已治 park 乒乓，未治序列化滞胀源）。
- 风暴尾 22:54/22:55/23:26/23:27 的 12-23s 级连断＝滞胀期 connect 成功→下一拍看门狗再掐的循环形态。

### 1.3 手机失联实证（cloud-peers.json，local 时间）

```
ph-6b87748b5843ee6b（DEV-52 真机） last_seen 2026-10-10 20:00   ← 50 天
ph-c78c9afa3875f2f6               last_seen 2026-11-02 15:37
ph-9ba39cfc6a307e7e（352356 新身份）last_seen 2026-11-27 14:37   ← 最近一次手机到达
```

last_seen 仅 hello/ping 推进（cloud-identity.ts:118-126，60s 节流写穿、跨重启保留）——若手机云 ws 活着，15s 心跳必然持续刷新。`ph-6b8774` 停在 10-10 说明其 App 侧连接已死 50 天且无任何自愈路径触达（awaitWake 的桥 ws 也死了或 App 本身被杀/被冻）。同机 `launchctl print online.humumu.ccdeck.relay` **无输出**＝服务未注册，relay 由 Nova 壳内嵌托管（`ps`：`/Applications/CC Deck Nova.app/.../relay.mjs`，今日 18:20 随壳拉起）。

---

## 2. 链路状态机逐段定性

### 2.1 手机端（expo-app/src/store.ts）——「必须重启」的 stale state 清单

| 状态 | 入口 | 出口 | 洞 |
|---|---|---|---|
| 前台在线→网络切换 | onclose 或 55s 无下行（:1763） | connDead→fastRetry 800ms→重连 | **R1：无 NetInfo 事件，切换后干等 55s** |
| 后台冻结→复活 | AppState active（:567）→resumeProbe 800ms 判死（:1911-1924） | 判死即零延迟重连（:1921-1922） | 已硬化（#85/#114 系列）；**App 被杀则无出口（R2）** |
| awaitWake（桥通/relay 离线） | ROUTE_MISS（:1650-1665） | relay-online 广播同连接补 hello（:1669-1686）；40 拍≈10min 强断兜底（:1781） | relay 换 keypair 后 rd 不匹配→只能等 10min 兜底（窄） |
| unpaired 终态 | 单条 pair_nack（:1703-1713） | 10min 静默重试（:1741-1745）＋回前台立即重验（:629-638） | **R6：桥抖动期单帧误判即 10min**（后台态） |
| 云桥开门挂死 | — | 6s openTimer（:1571-1582） | 已修（#85） |
| keysSoon 竞速 | AsyncStorage 挂死 | 5s 超时回落（:1367-1372） | 已修（#85） |

**结论：手机端前台/回前台路径已被历代补丁堆到相当健壮，真正的结构性缺口是「网络变化零事件驱动」（R1）和「进程死亡零唤醒」（R2）。**

### 2.2 云桥（CF RouterDO / Node 双形态）

- 路由表纯内存，同 dev 新连顶替旧连（router.ts:76-81，4000 replaced）；CF DO 休眠唤醒按附件重建（worker.ts:821-835，首个事件触发 rehydrate）——设计自洽。
- `relay-online` 广播只在 rl- register 且 old≠connId 时播（router.ts:95-103）——relay 回线手机秒会合，已闭环。
- **洞（R5）**：CF 休眠 API 无服务端活性踢除——手机 TCP 被边缘静默回收后，路由位仍在、relay 下行 `ws.send` 入黑洞不回 ROUTE_MISS，`st.active` 恒 true、lastSeq 照推（cloud-client.ts:1150）。Node 形态有 30s×20 轮=10min 容忍踢除（cloud-bridge/src/index.ts:38-45），CF 形态完全没有对称面。**只能靠客户端 hello/ping 复活或 relay 侧活性账兜底。**
- identity 生命周期（R7）：dtok/acct 过期→升级 401→close→重试循环；仅 `CCR_TENANT=1` 且 env 带 invite 才走 login_req 重签（cloud-client.ts:270-287）。acct token 无刷新路径。

### 2.3 relay 侧（relay/src/cloud-client.ts + 桌面壳）

- 桥断检测：协议层 ping 10s/判死 24s×N（滞胀专用，:429-447）＋应用层 hb 20s×3=60s（真死专用，:448-466）＋bootGuard 15s（:314-320）。**检测延迟=正常 60s / 滞胀=滞胀时长（无界，实测 918s）**（R4）。
- 恢复执行：close→1s 起步退避封顶 15s（:304/:406）→open→resumeOnOpen 按设备 lastSeq 自动补发（:339-347）＋grant ack 补发（:351-359）＋tenant/xmsg 握手。**执行器健康（p50 2.45s）。**
- 桌面壳：supervisor 1.5s 拍、暴毙退避 2-32s（main.rs:1296-1355）——但 `kill_embedded_relay` 置 WANT=false（:1357-1364），**退壳即整体下线**（R3，G7 活现场：本机未注册 launchd 服务）。

### 2.4 web 端（web-console/js/settings-domain.js）

- LAN 腿：RETRY 500ms 起步抖动 ±20%、封顶 15s、8s 握手看门狗、token 探针自愈（:2428/:2587-2606）。
- 云腿：3s/30s 退避、8s 握手降级 HTTP 长轮询、通道看门狗（#259/#268 僵尸收尸）。已硬化。
- 洞（R8）：有 `visibilitychange`（:2367/:4472 旧壳）无 `online` 网络恢复事件——网络回来后仍按退避时刻表等。

---

## 3. 修复施工图（件件可派）

> 排产建议：**W1 全部＋W2 的 B1 先行**（用户明示队列最前）。件号即派单号锚。

### W1（P0 波——「重连慢」与「必须重启」的两大主源）

**A1｜手机网络切换事件驱动重连（R1 根修）** · expo-app · ~0.5d
- 改动：引 `expo-network`（或 NetInfo）；store 构造器注册监听（store.ts:560 ctor 处）：`isConnected` 翻真或 `type` 变化时——reconnecting/offline 态立即 `connConnect`（清退避 timer）；online 态跑 `connResumeProbe`（复用既有 800ms 判死+零延迟重连链，:1872-1925）。断网翻假时不动作（让既有退避接管）。
- 验收锚：Android 真机 WiFi↔蜂窝互切 10 次，前台恢复全部 ≤5s（旧口径 ~57s）；单测：mock 网络事件驱动状态机（fastRetry 路径覆盖）。
- 防回归锚：e2e 脚本 `adb shell svc data enable/disable` 循环下 30min 无永久 offline。

**A2｜桌面服务化落地（R3/G7 根修）** · desktop-tauri · ~1.5d（设计已备）
- 改动：按 `docs/design/relay-service-switch-design.md` §1.2 MVP 四件——G1 label 变体化（main.rs:967）、G2 env 集同源抽 `relay_variant_env()`（:765-774 vs :1028-1038）、G4 文案两处（:835/:1122）、status 补 `label` 字段；＋完整版第 7 项 C-b 退出挽留（退壳时 enabled=false 且有活跃 ws 客户端→一次性引导弹窗）。
- 验收锚：退壳后手机不断线（awaitWake 不出现，桥上 rl- 持续在线 ≥1h）；开机 5min 内 relay 端口就绪；双变体同机 label/端口/数据目录三隔离（既有单测面扩）。
- 注：本件是产品动作（用户侧开开关）＋壳侧补丁合体；出验收单走 `/acceptance`。

**A3｜手机被杀后的保底自愈（R2 缓解面）** · expo-app · ~0.5-1d
- 改动：①FGS onStartCommand 重启路径挂 `store.connect()`（进程被拉起即全源重连）；②加 15min 周期 WorkManager 心跳探测（全源 offline/unpaired 时才发起，避免耗电争议）；③设置页「电池豁限」引导常驻（部分国产 ROM 冻 FGS 需人工豁免，代码无法绕过——写进文案）。
- 验收锚：adb 强杀 App→15min 内自动回线（未冻场景）；冻场景弹豁免引导。
- 卡点披露（写进用户承诺线）：**ROM 级冻结/杀进程的根治=厂商推送通道（FCM/厂商 SDK），成本高＋隐私面变化，本波不做**——A3 把「永远连不上」降级为「≤15min 自愈或一次性设置」。

### W2（P1 波——桥腿节律与静默丢失）

**B1｜relay 侧设备活性看门狗（R5 根修）** · relay/src/cloud-client.ts · ~0.5d
- 改动：`phones` 表增 per-dev `lastSeenAt`（hello/ping/任何上行帧刷新）；5s tick（复用 hbTimer 节拍）扫：active 且 >90s 无上行→置 inactive＋按 routeRetryDelayMs 退避补发一发 resume（复用 ROUTE_MISS 既有补发器 :827-846，miss 反馈缺席时主动探测）。桥闪断窗（resumeOnOpen 已接管）不误伤——90s 窗＞桥重连 p95 6.5s 一个量级。
- 验收锚：单测（fake timers：90s 无上行→inactive；hello 即复位）；真机杀 App 后 relay 侧 ≤2min 停止向黑洞推进 lastSeq；今夜风暴窗形态不新增 park（parks 计数不涨）。

**B2｜resume 序列化让路＋滞胀收敛（R4 缓解面）** · relay/src/cloud-client.ts · ~1d
- 改动：①`resumePhone/resumeWan` 的 replay 循环每 25 帧 `setImmediate` 让路（:618/:1284）；②SNAPSHOT payload 探测复用同一次序列化结果（当前 probe 与实发各序列化一遍，:636-654）；③`monitorEventLoopDelay` 直方图行进 embedded-relay.log（60s 一拍，>100ms 段计数）——滞胀从「推断」变「实测」。
- 验收锚：压测（重连风暴模拟×同机满载）下 loop-lag P95 下降≥30%；重连 downtime p95 不劣化。
- 卡点披露：**单进程事件循环的滞胀无法根治**——relay 与用户桌面同机，重负载（构建/多 agent）必然挤占。根治=服务化后仍同机，只有「独占机器/降低补发成本」两路；本件把自放大环剪断，剩余滞胀如实记账。

**B3｜手机遥测盲区收口（取证基建）** · expo-app+relay · ~0.5d
- 改动：装机版确认 `COMMAND_TELEMETRY_LINK` 上报链路（store.ts:3394-3412 已在源码，装机包版本待核）；版本对齐后 `link-quality.ndjson` 应出现 `src=rn` 行；relay 侧 /api/telemetry/link 调试口加 7 天窗手机腿摘要（现 summary 面向 bridge/web）。
- 验收锚：真机连一次后 ndjson 有 rn 行；断网/切网事件可从账本回放。

### W3（P2 波——边缘态）

**C1｜web `online` 事件即时重连（R8）** · web-console/js/settings-domain.js · ~0.2d：`window.addEventListener("online")` → 对 reconnecting/offline ctx 立即 connect（LAN/云两链）。验收：拔插网线场景恢复 ≤2s（旧口径≤15s 退避尾）。
**C2｜unpaired 误判复核（R6）** · expo-app store.ts:1703-1713 · ~0.3d：连续 2 条 pair_nack（30s 窗）才 markUnpaired；单条仅降「疑似」态继续退避。验收：桥抖动注入测试下单 nack 不再终态。
**C3｜identity 过期自愈披露（R7）** · relay/cloud-client.ts:270-287 · ~0.3d：dtok 过期→close code 401 识别→主动 clearTenantCred＋（有 invite 时）立即重登，无 invite 打人话日志（现只有静默 401 循环）。验收：单测覆盖过期凭证路径。

### 与在途单冲突面

- **W2-7（客户端接入首帧渲染）**：A1/B3 动 `expo-app/src/store.ts` 连接域（ctor/conn* 函数），W2-7 动首帧渲染链（ListScreen/快照消费）——同文件不同域，建议错峰合入或 rebase 序 W2-7 先（渲染链改动面更贴 UI）。
- **DL-P1-6 系（已落地）**：B1/B2 建立在 park/routeRetryDelayMs 语义上（cloud-client.ts:17-23/:200-209），同文件后续件——按波次串行，不并行派。
- **test.11 出包被 CI 红（1111 记录）**：A* 件出包依赖该通道恢复，排产时对齐。

---

## 4. 目标口径（写给用户的承诺线）

| 场景 | 承诺 | 依托 | 状态 |
|---|---|---|---|
| 手机前台跨网切换（WiFi↔蜂窝） | **≤5s 无感恢复** | A1 | W1 后达标 |
| 桥闪断（CF 抖动/部署） | ≤3s（实测 p50 2.45s） | 已达标（resumeOnOpen+fastRetry） | ✅ 现状 |
| relay 重启/换装 | 手机 ≤10s 会合（relay-online 广播） | 已达标 | ✅ 现状 |
| 桌面退壳 | **不断线**（服务常驻） | A2 | W1 后达标 |
| 手机 App 被杀 | ≤15min 自动回线；ROM 冻结=一次性电池豁免设置 | A3 | **达不到「秒级」**——根治需厂商推送通道（成本/隐私另议），如实披露 |
| 桥腿重负载滞胀断连 | 检测窗 60s 级＋断连频率显著下降 | B1/B2 | **无法归零**——单进程与桌面同机的结构性约束，根治=独立部署（另立提案） |

统一底线（件件生效后）：**任何网络类断联场景不需要重启任何软件**——手机侧所有 stale state 均有定时或事件出口（awaitWake 10min 兜底/unpaired 10min/后台复活 800ms），桌面侧退壳不再杀 relay。

---

## 5. 附：关键代码锚索引

- 手机 55s 判死/15s 心跳：`expo-app/src/store.ts:1754-1792`；fastRetry/scheduleReconnect：`:1930-1962`；回前台分诊：`:597-665`；resumeProbe 800ms：`:1872-1925`；awaitWake：`:1650-1686`；unpaired：`:1722-1750`
- relay 桥客户端：判死双轨 `relay/src/cloud-client.ts:429-467`；退避 `:304/:406`；bootGuard `:314-320`；resumeOnOpen `:339-347`；ROUTE_MISS/park/补发 `:768-851`；onEnv lastSeq 推进 `:1139-1159`；SNAPSHOT 夹紧 `:626-654`
- 桥路由：顶替/relay-online `cloud-bridge/src/router.ts:71-104`；ROUTE_MISS `:205-209`；CF DO 休眠重建 `cloudflare/src/worker.ts:784-835`；容量/限流 `:597/:842-846`
- Node 桥心跳容忍：`cloud-bridge/src/index.ts:38-45`
- LAN 服务端容忍：`relay/src/ws-server.ts:362-368`
- 桌面 supervisor/退壳：`desktop-tauri/src-tauri/src/main.rs:1296-1364`
- web 重连：`web-console/js/settings-domain.js:2428/:2587-2606/:2619`；通道看门狗 `startChannelWatchdog`
- 设计前置：`docs/design/relay-service-switch-design.md`（形态 A/C-b）；`docs/design/team-mode-design.md`（last_seq 补发语义）
