# CC Deck 系统总览（ARCHITECTURE.md）

> 本文是**仓库级总图**：组件地图（仓库里有什么、各在哪、谁起谁）、关键数据流（东西怎么流）、部署面清单（跑在哪几台机器/云面上）、新人上手路径（从 clone 到跑通）。运行时协议细节（WS 帧 / 状态机 / 云桥加密 / 持久化清单）见 [docs/architecture/architecture.md](docs/architecture/architecture.md)，任务流转链逐跳审计见 [docs/pipeline-audit.md](docs/pipeline-audit.md)，V2 编排层设计见 [docs/architecture/v2-system-design.md](docs/architecture/v2-system-design.md)——四文互补，本文不重复展开。
>
> 维护口径：顶层组件增删、数据流改道、部署面变化时同步本文（与 [docs/README.md](docs/README.md) 索引同步改）。部署面含时点性快照值（PID / 版本号），标 ⭕ 处为 2026-12-09 只读取证实录，漂移以现场实读为准。

## 1. 全景图

```mermaid
flowchart TB
    subgraph SRC["源码（单主干 dev，见 CLAUDE.md 分支纪律）"]
        R["relay/ —— 核心服务源码（协议唯一源 types.ts）"]
        W["web-console/ —— 网页控制台（单文件应用）"]
        APPS["expo-app/ · wear-app/ · mobile/<br/>手机 · 手表 · 分发页"]
        D["desktop-tauri/（Nova 现役）· desktop/（Electron 过渡）"]
        CLOUD["cloud-bridge/ · cloudflare/<br/>云桥双形态"]
        SUP["scripts/ · deploy/ · bench/ · .github/workflows/"]
    end
    VER(("VERSION<br/>唯一版本源"))
    BP["relay/scripts/build-plugin.mjs<br/>七族产物（不入 git）"]
    PLUGIN["cc-plugins/ 插件<br/>/cc-deck 命令起 relay"]
    RELAY["relay 常驻 :8787<br/>daemon / Nova 内嵌 / 服务化"]
    NOVA["CC Deck Nova 桌面壳"]
    CLI["Claude Code CLI 会话<br/>外部（hooks 桥接）/ 托管（SDK 拉起）"]
    CLIENTS["📱 App · 🌐 网页/PWA · ⌚ 手表"]
    BRIDGE["云桥（零知识密文路由）<br/>ECS Node :8790 / CF Worker"]
    CI["GitHub Actions<br/>relay · android · desktop · cf-dl-deploy · bench"]
    DIST["分发面<br/>GH Release · KV+ECS 更新清单 · CF Pages 下载口"]

    VER --> BP
    R --> BP
    BP --> PLUGIN --> RELAY
    W -->|"静态托管"| RELAY
    D --> NOVA
    NOVA -->|"spawn / 让位"| RELAY
    CLI -->|"hooks 回环上报"| RELAY
    RELAY -->|"WS 直连（token）"| CLIENTS
    RELAY -->|"出站 WSS 端到端加密"| BRIDGE
    BRIDGE --> CLIENTS
    CI --> DIST
    SUP -.->|"发布链 / 守卫"| CI
```

一句话：**PC 侧 relay 是唯一中枢**；四类客户端（Android App / 网页 PWA / 桌面 Nova / Wear OS 手表）经 LAN 直连或云桥接入；Claude Code 会话分外部会话（用户自开终端，hooks 桥接）与托管会话（relay 经 Agent SDK 拉起，多引擎适配）两条接入路径。开发在单主干 `dev` 上进行，`main` 是发版快照门面（详见 CLAUDE.md「分支与提交纪律」）。

## 2. 组件地图

### 2.1 运行组件（会真正跑起来的）

| 组件 | 目录锚 | 是什么 | 谁起它 |
|---|---|---|---|
| **relay** | `relay/` | PC 端常驻中枢（Node ≥ 20，TypeScript，默认 :8787 / `CCR_PORT`）。对外：`GET /ws`（客户端 WS）、`POST /bridge/hook`（CLI 钩子）、`/api/*`（CLI 工具与脚本集成）、静态托管网页控制台与 `/m` 分发页。内部：SessionManager 状态机（≤20 会话）、EventBus（seq 事件流 → `events.ndjson`）、Bridge（外部会话路由 / 远程审批挂起 / 注入队列）、injector（Windows 按键注入，源码 `relay/bin/inject.cs`）、agent-adapter（`@anthropic-ai/claude-agent-sdk` 托管会话）＋多引擎适配层（`agent-codex / agent-qwen / agent-codebuddy / agent-trae / agent-zcode / agent-jsonl`，设计见 [specs/006](specs/006-engine-adapters-spec.md)）、团队模式（`org.ts / projects.ts / routing.ts / board-*.ts`，sqlite 存储 `relay/src/storage/`）、patrol 巡检、cron 定时任务、cloud-client 云桥出站。协议唯一权威定义源：`relay/src/types.ts` | 插件 `/cc-deck` 命令（daemon）；Nova 桌面壳（内嵌 spawn + supervisor 补拉）；`npm run dev`（开发前台）；系统服务化开关（形态 A，见 `docs/design/relay-service-switch-design.md`） |
| **web-console** | `web-console/` | 网页控制台（单文件应用，无构建步骤）。双壳：`index-005.html` 现役（`/` 与 `/app2` 同文件，`ws-server.ts` W-P0-FIX 双壳收口）；`index.html` 旧壳冻结退役、留仓一个版本周期（文件头注释）。四方消费：relay 静态托管（LAN）、CF Worker assets（云端）、Nova 壳 Resources、cc-plugins 插件副本 | relay / CF Worker 静态服务，无独立进程 |
| **CC Deck Nova**（桌面客户端） | `desktop-tauri/` | Tauri 2 桌面壳（Windows NSIS + macOS dmg）。启动探测 relay 端口：有外部 relay 则让位直连，无则 spawn 内嵌 relay（supervisor 1.5s 轮询补拉，`src-tauri/src/main.rs`）；设置卡「开机自启（系统服务）」写 launchd plist。plain「CC Deck」通道已退役（W-NOVAONLY：`desktop.yml` tag 门，无 `-nova` 后缀 fail-fast） | 用户启动；换装走 `scripts/swap-nova.sh` |
| desktop（Electron 壳） | `desktop/` | 旧桌面壳，过渡期保留（README 仓库布局口径），不在 Nova 单通道出包链上 | 用户手动 |
| **手机 App** | `expo-app/` | Android 应用（Expo 57 / React Native 0.86），兼手表网关（蓝牙 RFCOMM 中继 wear-app，手表免联网免录入）。更新链：双镜像清单检查、断点续传、安装包完整性校验；版本说明消费 `src/updates.ts` 的 `VERSION_NOTES` | 用户安装（APK：GitHub Release / CF 下载口 / relay `/m`） |
| **手表客户端** | `wear-app/` | Wear OS 端（Kotlin + wear-compose）：手机蓝牙中继 / WS 直连 / 云桥远程三形态接入，精简客户端（快照+审批，不注入） | 用户安装 |
| mobile 分发页 | `mobile/` | APK 分发页 + PWA 资产，由 relay `/m` 静态托管（旧主屏图标兼容） | relay |
| **云桥 · Node 形态** | `cloud-bridge/` | 无状态密文路由（Node + ws，Docker 就绪，默认 :8790）：帧 `{to, data}` 按设备 id 点对点转发，多租户（`tenant.ts`）+ 告警通道（`alert.ts`） | Docker / systemd，部署面见 `deploy/cc-cloud-bridge/` |
| **云桥 · CF Worker 形态** | `cloudflare/` | Cloudflare Worker + Durable Object（RouterDO）路由密文帧；`[assets]` 直出 web-console（云端网页版）；KV 承载安装包 `/dl/`、更新清单、文档预览 `/view/`、验收单云回流提交。自定义域 `cc.humumu.online` / `cc-deck.humumu.online`（`wrangler.toml`） | wrangler deploy |
| **cc-plugins 插件** | `cc-plugins/plugins/cc-deck/` | 装法 A 载体。tracked 源件：`bin/` CLI 八件（acceptance / deliver / dispatch / dispatch-report / leader-board / leader-dispatch / leader-harvest / wt-lock.py）、`commands/` 斜杠命令（`/cc-deck` 等）、hooks、`plugin.json`。**七族构建产物不入 git**（`scripts/relay.mjs` bundle、`scripts/hook.mjs`、`scripts/node_modules/` 原生闭包、`web-console/`、`mobile/`、`docs/system-design/`、`bin/inject.cs` 副本），由 `relay/scripts/build-plugin.mjs` 单口生成——新 clone 先构建再装（R2①/DEV-44，README「快速开始」） | Claude Code 插件机制加载 |

### 2.2 构建与发布链组件

| 组件 | 目录锚 | 职责 |
|---|---|---|
| 版本单源 | 根 `VERSION` | 唯一版本事实源。`node scripts/version.mjs --write` 同步七落点；`relay/scripts/build-plugin.mjs` 构建时回写四线（plugin.json / marketplace.json / desktop-tauri/package.json / web-console 双壳版本烙印）；pre-commit 钩子（`git config core.hooksPath scripts/hooks`，新 clone 需执行一次）+ `scripts/check-bundle-sync.sh` 双闸拦截漂移 |
| 仓根脚本族 | `scripts/` | 发版与运维：`release-test.sh`（test 包出链八步，顺序锁死）、`build-test-apk.sh` / `build-test-desktop.sh` / `publish-test-apk.sh`、`deploy-web.sh`（web-console 单源四面同步＋逐面验证锚）、`check-bundle-sync.sh` / `check-deploy-complete.sh` / `check-release-supply.sh` 守卫、`verify-receipt-claims.mjs`（worker 回执机器核验）、`wrangler-remote.sh`（CF 远端双路直连/代理）、`swap-nova.sh`（Nova 安全换装）、`sync-leader-cli.sh`（CLI 分发源同步闸） |
| CLI 侧钩子族 | `scripts/hooks/` | `turn-report.mjs`（回合收口外报，见 §3.2）、`task-stop.mjs`（Stop 收工拦截）、`task-lib.mjs`（任务店读取）、`pre-commit` / `pre-push`——随插件分发 |
| 仓外部署件正本 | `deploy/` | `ecs-cc-apk/`（ECS :8888 APK 文件服务：`serve.py` + systemd unit，KV 之外的直连兜底镜像）；`cc-cloud-bridge/`（ECS 云桥部署）；`mac-relay-launchd/`（launchd 服务化 enable/disable 备用通道）。正本入库、副本部署、md5 对账（ECS 副本失踪三周无人知的事故治根，见 `deploy/ecs-cc-apk/README.md`） |
| 基准 harness | `bench/` | relay 热路径微基准（7 套件 25 基准，tsx 直跑），`baselines/` 机读 JSON + 人读 MD；主报告 `docs/perf-baseline-2026-12-09.md` |

### 2.3 CI（.github/workflows/，五件）

| workflow | 触发 | 职责 |
|---|---|---|
| `relay.yml` | push dev/main + PR | 测试面。矩阵唯一事实源 `relay/tests/ci.json`（matrix=CI 阻塞自包含键 / quarantine=红基线定罪 / watch=本地 `sweep:watch` 盯守，三层键两两互斥，`check-ci-layers.mjs` 闸）；跑测试前同装 cloud-bridge 依赖（9 个测试文件进程内 import 其源码） |
| `android.yml` | `v*` tag | assembleRelease APK → 挂 GitHub Release（正式 tag）/ Actions artifacts（test 通道） |
| `desktop.yml` | `v*` tag | Nova NSIS（win）+ dmg（mac）。出包前**强制重建内嵌 relay bundle**（W-RELAYFRESHCI + freshness 硬闸，治「tag 出包 ≠ 源码状态」）；Nova-only tag 门 |
| `cf-dl-deploy.yml` | `v*` tag | 发布链自动化（PR #393）：镜像同 tag 出包工件到 CF Pages 下载口 `cc-deck-dl.pages.dev`，七步见 §3.4 |
| `bench.yml` | 手动 | Linux 容器同源基线档（跨机对比用） |

### 2.4 归档与门面

- `docs/`：重量级产物归档（架构图纸 / 设计 / 调研 / 运维 / 发版说明），索引与归档规则见 `docs/README.md`；`specs/`（仓库根）：000-019＋08x 编号设计施工档案，原地保留。
- 根部门面与纪律件：`README.md`（产品门面）、`CONTRIBUTING.md`（版本纪律＋流程纪律）、`CLAUDE.md`（开发 Leader 铁律＋分支纪律——多会话协作口径）、`.claude-plugin/marketplace.json`（插件市场清单）。
- `web-console-legacy/`、`artifacts/`、`shots/`、`dev218-evidence/`：历史留档与取证快照，现状保留。

### 2.5 「谁起谁」链

- **终端流**：Claude Code →（marketplace `cc-deck-plugins`）加载插件 → `/cc-deck` 命令 → relay daemon 起在 `~/.cc-deck/data` → 静态托管网页控制台；用户自开的 CLI 会话经 hooks（settings.json 注册 `bridge-hook.mjs`）回环上报 relay；`/cc-deck-stop` 停止。
- **图形流**：Nova 壳启动 → 探测 relay 端口 →（无服务）spawn 内嵌 relay /（有服务）让位直连；壳退出后 relay 随之退场（除非开系统服务开关）。
- **移动流**：App / 网页 LAN 直连（token）；外出自动切云桥（relay cloud-client 出站 WSS ↔ 桥 ↔ 手机同形态出站）；手表经手机蓝牙中继或直连。

## 3. 关键数据流（5 条）

### 3.1 会话事件：采集 → 事件流 → 三端广播

外部会话（用户自开终端）：CLI 触发六类 hook 事件（UserPromptSubmit / PreToolUse / PostToolUse / Notification / Stop / SessionEnd）→ `relay/hooks/bridge-hook.mjs` → `POST /bridge/hook`（bridge.json 记端口+token；多候选 dataDir 回退防 403 丢事件）→ Bridge 分发 / 远程审批挂起（门控工具同步等决定）→ SessionManager 状态机（WORKING / WAITING / DONE / ERROR）→ EventBus（seq 单调递增）→ `events.ndjson` 落盘 ＋ WS 广播（SNAPSHOT / 增量 / `last_seq` 断线补发）→ 手机 / 网页 / 手表。反向控制：`COMMAND_EXT_INPUT` → 注入队列 → injector 向 cli_pid 按键注入。托管会话（面板新建）：`COMMAND_CREATE` → agent-adapter（SDK streaming-input）→ 同一条状态机；其他引擎走 `agent-*` 适配层。转录事实源：`~/.claude/projects/*/*.jsonl`（CLI 写、relay 读）。逐帧细节见 architecture.md §2-4。

### 3.2 回合收口外报与断电补账（turn-report / turn-spool / drain；DEV-216 / DEV-219）

「CLI 说自己停了」的第一方信号链，五层栈的层 3（事件外报）＋层 4（断电补账），全栈见 pipeline-audit.md §11：

```
CLI Stop 钩子（scripts/hooks/turn-report.mjs，Stop 数组第一位；task-stop.mjs 复用同入口）
  → POST /api/turn-report（幂等 = 转录尾 uuid，无 uuid 退化 mtime+size 指纹；relay 侧 sid+60s 去重双保险）
      ├─ 成功 → PM 收到 = 重跑 feedPM ＋ 三账对账（runLedgerRecon）；worker 收到 = worker_done 边沿喂活
      └─ 失败 → 静默落 turn-spool/<sid>.jsonl（append-only，绝不阻断 Stop 主路径）
                写点：托管 worker 由 childEnv 下发 CCR_TURN_SPOOL_DIR=resolve(<dataDir>/turn-spool)
                （DEV-219 案 B——写点随实例走）；env 缺席（外部会话）回落 ~/.cc-deck/data/turn-spool 家缺省
  → relay 启动后周期 drainTurnSpool 读 cfg.dataDir/turn-spool（DEV-216 读侧；W-DRAINFIX 排水周期兜底注册）
    ——外报失败的 turn 窗在 relay 复活后回放补账
```

测试锚：`test:dev216-turnspool` / `test:dev219-turnspool-env`（relay/package.json）。

### 3.3 团队派单与 worker 生命周期（矩阵式团队模式）

用户一句话需求 → PM 会话分诊（CLAUDE.md 铁律；入单 `~/.claude/tasks/<sid>/<n>.json`）→ 派单 `POST /api/org action=dispatch`（或 WS `COMMAND_ORG_ACTION`）→ `dispatchWorker`（session-manager.ts）**ACK 前同步完成**：形状校验 →（WS 面带 task 载荷时）编排链（board upsert → 依赖/gate 检查 → blocked 零 spawn）→ 认领（空位按技能/角色匹配最久 idle，或 DONE 熟手 pickVeteran）→ 注入三分支（新 spawn / 直注 sendMessage / 换流）；全忙 → `dispatch-queue.json` FIFO（cap 200、boot 回灌、drainReentrant 防重入）→ 台账 `data/org/dispatch-log.ndjson`（dispatch_id ↔ session_id，append-only）。worker：git worktree 磁盘隔离开发 → 回执（git 提交 ＋ 输出物 `/api/deliver` 登记 deliverables.json）→ `DISPATCH_DONE` / turn-report 喂活 / patrol 巡检（light 5min / full 30min）→ PM 收割（squash 回 dev）→ 三可视面投影（board.json 看板 / 会话任务 tab / 通知中心——同一生命周期的三个投影）。旁路纠错：五层栈＋回执闸（verify-receipt-claims.mjs）＋派单后探活＋死会话 member-retire。逐跳损失点与数据层七账本盘点见 pipeline-audit.md §2 / §12。

### 3.4 出包发布链（VERSION → tag → CI → 双镜像清单 → CF 下载口）

```
bump VERSION → version.mjs --write（七落点）→ build-plugin.mjs（bundle＋四线回写＋七族产物）
→ deploy-web.sh（web-console 四面同步＋验证锚）→ 守卫（check-bundle-sync / feedback-ledger-check / CLI 分发源同步）
→ git commit（dev）→ tag v<X.Y.Z>-test.N-nova → push
→ android.yml ＋ desktop.yml 同 tag 出包（出包 job 强制重建内嵌 bundle＋freshness 闸）
→ 产物：GitHub Release（正式 tag）/ Actions artifacts（test 通道，不建 Release）
→ publish-test-apk.sh 等 CI 完成 → latest-test.json 双镜像（KV cc.humumu.online 主面＋ECS :8888 直连兜底，
   kv-put-verified.sh 回读配对闸）
→ cf-dl-deploy.yml 七步：①解析目标 tag ②轮询等待 android/desktop 同 tag run 成功（非 success 即红，半成品不上口）
   ③下载 artifacts ④组站点目录（android/win/mac 三类，artifact 名为分类锚）⑤生成 manifest.json（逐文件
   size＋sha256）＋index.html＋404.html ⑥wrangler pages deploy → cc-deck-dl.pages.dev（branch=main 生产域）
   ⑦健康检查（manifest 可达＋Content-Type＋tag 匹配＋抽检工件 HEAD）
```

通道模型与护栏全图见 `docs/operations/release-system-design.md` ＋ CLAUDE.md「发版流程」：test（从分支打 tag，验证通过才 squash 回 dev）→ snapshot（`-snap.N`，产物只在 Actions run）→ 正式（干净 tag → GitHub Release ＋ latest.json ＋ `main` 快进）。无 GitHub 网络的机器（装机窗 Windows 机 / 手机）从 CF 下载口直连拿包。

### 3.5 跨网中继与验收单回流

- **云桥链路**：relay `cloud-client`（`cloud-identity` Curve25519 密钥对）出站 WSS——端到端密文信封 `{n,c}`（tweetnacl）→ 桥双形态（ECS Node `ws://…:8790` / CF Worker `wss://cc.humumu.online/cloud`，DO 按公钥派生的设备 id（`rl-`relay / `ph-`手机 / `wb-`网页 / `wt-`手表）点对点转发，零知识不落盘）→ 手机 / 网页同形态出站连接；配对凭 8 位一次性码（默认 5 分钟）；网页被拦环境自动降级 HTTP 长轮询（`/cloud-poll`）。
- **验收单回流腿**（主链外唯一用户直接参与的腿）：`bin/acceptance` 出单（`data/acceptances/<id>.json`）→ 双链接（LAN 直提 ＋ KV 云链接 per-sheet key）→ 用户手机/网页填报 → CF Worker 校验提交入 KV（配额防烧穿闸）→ relay `startAcceptanceCloudPoll` 60s 轮询拉回 → `settleAcceptanceResult` 归因（cwd → gid 演进中，#198）→ 回填通知 ＋ 看板卡 done 联动。损失点台账见 pipeline-audit.md §10。

## 4. 部署面清单（2026-12-09 快照）

| 面 | 位置 | 运行物 | 锚 / 取证 |
|---|---|---|---|
| **Windows 开发机**（winhome / ME-PRO） | 主 checkout（dev 工作区）＋多 worktree 并行；`~/.cc-deck/` 插件数据面 | 开发 / 出包指挥位；CC Deck Nova win 版已装 0.7.1-test.41-nova（#356 真验回流中） | 分支与 worktree 纪律见 CLAUDE.md；装机实况见 `docs/operations/r2-install-window-runbook-2026-12.md` §1。Windows 安装包只能 CI 出（NSIS 需 windows runner） |
| **macOS 生产机** ①开发 clone ⭕ | `~/dev/cc-deck` | git 工作区（快照时落后 origin/dev 数笔，常态漂移） | SSH 只读 ls / git log |
| **macOS 生产机** ②生产 relay ⭕ | CC Deck Nova.app 常驻（壳监督） | `node /Applications/CC Deck Nova.app/Contents/Resources/resources/relay.mjs`，:8787；取证时 PID 19708，`/health` 全绿 0.7.1-test.41（relay/console 双壳同版），storage readMode=sqlite | SSH 只读 ps ＋ curl /health；观察轮 `docs/perf-baseline-2026-12-09.md` §5.4（生产 relay 72h RSS 观察即此实例） |
| **macOS 生产机** ③部署位副本 | `~/.cc-deck/relay-service/`（relay.mjs ＋ web-console ＋ bin ＋ node_modules） | `deploy-web.sh` 面③同步目标（launchd 服务化已退役，换装走 `scripts/swap-nova.sh`；服务化产品化开关设计待拍板：`docs/design/relay-service-switch-design.md`——其口径：app bundle 引用为唯一正解，数据目录副本属待收敛遗产） | deploy-web.sh 头注；SSH 只读 ls |
| **macOS 数据面** | `~/.cc-deck/data/` | events.ndjson、cc-deck.sqlite3（＋wal/shm）、chain-audit.jsonl、turn-spool/、acceptances/、deliverables.json……全清单见 architecture.md §6 | SSH 只读 ls |
| **云端 · CF Worker** | `cc.humumu.online` / `cc-deck.humumu.online` | 云桥 `/cloud` ＋ `/cloud-poll` ＋ `/health`；网页托管（assets=web-console）；KV：更新清单 latest*.json、安装包 `/dl/`、文档预览 `/view/`、验收单云回流 | `cloudflare/wrangler.toml` ＋ `src/worker.ts` |
| **云端 · CF Pages 下载口** | `cc-deck-dl.pages.dev` | 最新 tag 出包工件整站镜像 ＋ manifest.json（不积历史，历史版本以 GitHub Releases 为档案） | `.github/workflows/cf-dl-deploy.yml`（PR #393） |
| **云端 · 阿里云 ECS** | `8.133.211.170` | 云桥 Node :8790 ⭕（TCP open；部署件 `deploy/cc-cloud-bridge/`）＋ APK 文件服务 :8888 ⭕（systemd `cc-apk.service`，`latest-test.json` HTTP 200；正本 `deploy/ecs-cc-apk/`） | README「进阶」；ECS 面 README |
| **CI 面** | GitHub Actions | §2.3 五 workflow；secrets：`CLOUDFLARE_API_TOKEN`（cf-dl-deploy 部署）＋ `TAURI_SIGNING_PRIVATE_KEY(_PASSWORD)`（桌面更新签名，仅经 `env:` 进 Build 步，脚本体零打印）；android.yml 零 secrets（默认 github.token 建 Release） | 安全面审计 `docs/security-audit-2026-12-09.md` CI 节 |

## 5. 新人上手路径

### 5.1 从 clone 到跑通第一轮测试

```bash
git clone https://github.com/humumu130/cc-deck.git && cd cc-deck
cd relay && npm ci          # Node ≥ 20
npm run test:bus            # 最小自包含套件：EventBus seq / 环形缓冲 / 断线补发
npm run test:sessions       # 双会话并发全生命周期
npx tsc --noEmit            # 类型面（cloud-bridge 依赖未装会假红，见下）
```

- **测试面分层**：CI 阻塞矩阵唯一源 = `relay/tests/ci.json`（matrix = 自包含键；quarantine = 红基线定罪台账；watch = 本地 `npm run sweep:watch` 盯守层）——新测试键入层规则见该文件 `$comment`，三层键两两互斥有机器闸。
- **cloud-bridge 依赖**：9 个测试文件进程内 import cloud-bridge 源码，跑全量测试面前先 `cd cloud-bridge && npm install`（README「更多方式」注；CI relay.yml 已同装）。
- **容器法**（Windows 上跑不动 sh 假脚本套件 / 要 Linux 同源口径时）：`docker run --rm -v "$(pwd):/repo" -w /repo node:22 bash -lc 'cd relay && npm ci && npm run test:bus'`——先例与口径见 `bench/README.md`「Linux 容器同源跑法」；跨机绝对值不可比（perf-baseline §环境口径）。
- **跑起来看**：`npm run dev`（前台）→ 本机浏览器开 `127.0.0.1:8787` 自动发现直连；全流程冒烟 `npx tsx scripts/smoke-e2e.ts <token>`。
- **装成插件用**：`node scripts/build-plugin.mjs`（七族产物不入 git，新 clone 必跑）→ `claude plugin marketplace add "$(pwd)/cc-plugins"` → `claude plugin install cc-deck@cc-deck-plugins` → 重启 Claude Code → `/cc-deck`。
- **版本纪律**：只改 `VERSION` ＋ `node scripts/version.mjs --write`；pre-commit 钩子需 `git config core.hooksPath scripts/hooks`（新 clone 执行一次）。流程红线（注释如实记账 / 任务书红线 / 动手前对账）见 CONTRIBUTING.md。
- 其他端：`cd expo-app && npx expo run:android`（手机）；`cd wear-app && ./gradlew assembleDebug`（手表）；`cd desktop-tauri && npx tauri build`（桌面，本地打仅限自查，交付一律 CI 产物）。

### 5.2 关键文档索引

| 主题 | 文档 |
|---|---|
| 文档总索引与归档规则 | `docs/README.md` |
| 运行时架构（模块图 / 时序 / 持久化 / 可靠性） | `docs/architecture/architecture.md` |
| V2 系统设计（Agent 无关编排层 / Adapter 六能力） | `docs/architecture/v2-system-design.md` ＋存储契约 `docs/v2-m10-freeze.md`、`docs/v2-dual-read-cutover.md` |
| 团队模式组织形态 | `docs/v8-team-matrix.html` ＋三图 `docs/architecture/v8-team-diagrams.html` |
| 任务链逐跳审计（损失点活账本） | `docs/pipeline-audit.md` |
| 发版体系 | `docs/operations/release-system-design.md` ＋ CLAUDE.md「发版流程」 |
| 核验分级 / 流程硬化 | `docs/operations/flow-hardening.md` |
| 依赖规格 | `docs/operations/dependency-policy.md` ＋ `docs/dependency-audit-2026-12-09.md` |
| 性能基线 | `docs/perf-baseline-2026-12-09.md` ＋ `bench/README.md` |
| 安全面 | `docs/security-audit-2026-12-09.md` ＋ `docs/ci-speed-audit-2026-12-09.md` |
| 运维 runbook（装机窗） | `docs/operations/r2-install-window-runbook-2026-12.md` |
| 分支 / 提交 / 协作纪律 | CLAUDE.md「分支与提交纪律」「开发 Leader 铁律」 |
| 贡献流程 | CONTRIBUTING.md |

## 6. 快照声明与待核项

- 部署面 §4 为 2026-12-09 快照：PID、版本号、分支位置均为取证时点值，会漂移；标 ⭕ 处当日 SSH / HTTP 只读取证，未做任何改动。
- 待核项（以对应设计文档/现场实读为准）：`desktop/`（Electron 壳）退役时间表（README：过渡期保留）；relay 系统服务化产品化开关拍板状态（`docs/design/relay-service-switch-design.md` 待拍板）；`web-console/index.html` 旧壳删除窗口（冻结留仓一个版本周期）；Mac `~/.cc-deck/relay-service/` 数据目录副本的收敛进度（设计口径：app bundle 引用为唯一正解）。
