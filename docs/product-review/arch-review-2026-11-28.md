# cc-deck 架构师审视报告（2026-11-28）

> 审视席：deck-arch（DEV-35，Stage 1-C）。基线：dev `a017d22d`（0.7.1-test.35），工作树只读。
> 方法：目录结构 + 关键文件深读 + git log 热点定位（60 天 churn）+ 夜审三台账交叉，不全量贪读。
> 姊妹单：产品经理审视（deck-pm，Stage 1-B）——本报告 §六的产品方向标注暂按仓库自证的产品面推断，B 报告落地后由 leader 对齐互引。
> **增量补记（同日 09:5x）**：用户口径修正——cc-deck 是个人做的**开源项目**、跨设备已是现有能力，§七按此重标权重；事实性发现（§一/§二/§三证据面）未动。

## 〇、一句话健康度

**工程纪律与事故学习能力是真资产（每个文件头都是事故复盘），但核心拓扑是「单进程巨石 + 双壳 + 双存储 + 三端各制」，三大结构性病灶已经用四轮重复故障（R1 saga）、两次生产事故（relay 60h 死寂、sqlite ABI 降级）和一整族同步闸脚本支付了利息——闸越修越多本身是症状：构造性对齐问题不可能靠验证性闸门根治。**

三大结构性发现（详见 §二、§三）：

1. **`relay/src/session-manager.ts` 13,760 行上帝模块**——60 天 214 笔提交的全仓最高 churn 文件，同时托管会话域、派单队列、值守喂活、org 常驻、resume 熔断、context 看门狗、安全层、activity 状态舱。夜审定性的「共性病灶族」（多写手竞态/SESSION_MERGE 时序/同毫秒平局）全部以它为宿主。
2. **分发面 = 构造性多副本对齐**——relay.mjs 一份构建复制进 3 个发布形态、web-console 源码复制进 4 个落点、原生闭包汇集 2 份、版本号 7+ 落点由 2 个写者回写。为此长出了 check-bundle-sync / matrix-guard / abi-gate 三重闸 / 版本拼盘探测器（ws-server.ts:516-522）——每个闸都在为一个本可不存在的对齐问题站岗。
3. **三客户端各自实现领域规则**——同一句「updated_at 何时推进」在 web 主壳（session-domain.js）、桥副本（bridge-core.js，IIFE 互不 import 同口径复制）、expo（store.ts）各写一份。R1 空闲跳序四现 saga 的本质就是这条规则藏在 6+ 个写手里；relay/web 两面已收编单点，**expo 面至今没有同值守卫**（store.ts:2705-2706 任何正数直接赋值）。

---

## 一、架构图景

### 1.1 模块拓扑（实测，2026-11-28 树）

```mermaid
flowchart TB
subgraph 客户端三端
  WEB[web-console 005 新壳<br/>index-005.html 191 行 + js/ 七域 37k 行<br/>主路径 / ]
  LEGACY[legacy 壳 index.html<br/>13,376 行单文件巨石<br/>仍随包分发]
  EXPO[expo-app 26k 行<br/>store.ts 3,979 / protocol.ts 1,148]
end
subgraph 桌面壳
  TAURI[desktop-tauri App 壳<br/>#66 监督线程：壳活才管 relay]
  RES[resources/relay.mjs + node_modules 闭包<br/>= 构建产物副本]
end
subgraph relay 进程（单点核心）
  SM[session-manager.ts 13,760 行<br/>会话域+派单+值守+org+看门狗]
  WS[ws-server.ts 2,226 行<br/>39+ API 路由 + 双壳伺服]
  BR[bridge.ts 4,623 行<br/>外部会话桥：orphan-adopt/dead-sweep]
  PAT[patrol.ts 1,016 行<br/>30min 全巡 + 5min 轻探针]
  BUS[event-bus.ts<br/>全局 seq + 500 环形缓冲]
  ST[storage/ 18 件 6.2k 行<br/>三档读模式 + 七导入器 + 直写灰度]
  AGENTS[agent-*.ts ×7 引擎适配<br/>claude/codex/qwen/codebuddy/trae/zcode…]
end
subgraph 数据层
  EVT[events.ndjson<br/>append-only 事件流=会话真相源]
  JSON[org.json / dispatch 台账 /<br/>notifications 等 JSON 写面]
  SQLITE[cc-deck.sqlite3<br/>WAL + busy_timeout 5s]
end
subgraph 哨兵与分发
  SENT[relay-sentinel.sh launchd 复活哨<br/>三条铁律·未安装]
  SWAP[swap-nova.sh fork+setsid 换装]
  PATS[patrol-standalone.sh 独立哨]
  CI[CI 三工作流<br/>relay 66 矩阵 + desktop/android]
  PLUGIN[cc-plugins/ 插件分发树<br/>= 提交进 git 的构建产物]
end
WEB & LEGACY & EXPO -->|WS 帧协议| WS
TAURI -->|孵化| SM
RES --> TAURI
SM --- SM
WS --- SM
BR --> SM
PAT --> SM
SM --> BUS
BUS --> EVT
JSON -->|七导入器 checkpoint 快进| SQLITE
SM -->|session 直写 shadow 灰度| SQLITE
EVT -->|水合 replay| SM
SENT -->|open -a 壳| TAURI
SWAP --> TAURI
CI --> PLUGIN
PLUGIN -->|build-plugin.mjs 复制| RES
```

### 1.2 数据流（写路径现状）

- **会话域**：一切状态变更收口 `SessionManager.emitUpdated` → EventBus 分配全局 seq → append `events.ndjson`（真相源）→ 同帧经 `session-write.ts` 影子直写 sqlite（**灰度缺省仍 shadow**，session-write.ts:41-47）；重启水合从 events 重放（CCR_BOOT_FROM 缺省 events）。
- **org/派单/通知等七域**：JSON 文件仍是写面（org.ts append 台账等）→ `write-dispatch.ts:18-38` setImmediate deferred `ensureStore` 导入面落库（checkpoint 快进，同 tick 去抖）。
- **读面**：缺省 sqlite 档表直读（2026-10-06 SQLITE-FLIP 翻转）；`CCR_STORAGE_READ_MODE=json` 回退档；shadow 档旁路比对（read-mode.ts 头注三铁律）。
- **端上**：WS 帧广播 + SNAPSHOT/resume 快路径（落后 >460 帧退化全量，event-bus.ts:1-4）。

### 1.3 进程生命周期（监督栈五层，每层都是一次事故的产物）

| 层 | 机制 | 边界 | 状态 |
|---|---|---|---|
| 壳内监督 | Tauri #66 线程孵化内嵌 relay | 壳活才有效（2026-11-24 事故缺口） | 生产在跑 |
| 换装安全 | swap-nova.sh（fork+setsid 双叉脱组 + verdict 判定文件 + 退出码语义） | :108-159 复活段独立会话，杀树杀不到 | 已落地待真机演练 |
| 复活哨 | relay-sentinel.sh（launchd；绝不 spawn relay 只 open -a；App 活着不动作；pause 旗静默） | 三条铁律防双跑 | **plist 已备未加载（拍板项）** |
| 巡检哨 | patrol.ts（relay 内置 30min 全巡+5min 轻探针）+ patrol-standalone.sh（独立 osascript 外发） | 升级通道与 relay 死亡解耦 | 已落地 |
| 磁盘哨 | disk-watchdog.sh（launchd） | — | plist 已备未加载 |

---

## 二、边界与耦合评估（逐处代码佐证）

### 2.1 session-manager：无层的巨石 ⚠ 最重

- **规模与churn**：13,760 行；60 天 214 笔（全仓第一）；grep `updated_at` 79 处。内部分区标记（:614 SDK 看门狗 / :719 值守喂活 / :3301 统一安全层 / :3841 activity 状态舱 / :5116 org Leader 常驻 / :5960 resume 熔断 / :6451 喂活闭环 / :11080 续接披露 / :13185 context 看门狗 / :13297 会话流看门狗）说明**模块边界在注释里早已成立，只是从未物理化**。
- **耦合实锤**：`dispatchWorker`（:10219）单个方法签名带 20+ 个可选参数（queue_replay/retry_of/redispatch_of/exclude_sessions/target_sid/review_only/no_pr…）——派单域、审查域、板卡域、重试域全部穿过同一个方法面。
- **后果**：夜审「共性病灶族」的定义本身（defect-ledger DL-P1-7：「一个根因藏了至少 6 个写手」）就是巨石病的临床描述。

### 2.2 storage：双态收口未完成，但方向正确

- 优点先记：三档读开关 + 影子比对引擎（read-mode.ts 头注三铁律）+ busy_timeout 5s 把跨进程 BUSY 变等待（sqlite.ts:105-109）+ BEGIN IMMEDIATE 消除升级死锁（:125-128）+ 驱动可失败动态加载让降级不炸进程（sqlite.ts:49-68）——**这是全仓工程质量最高的模块**。
- 未完成面：`CCR_SESSION_WRITE_MODE` 缺省 shadow（session-write.ts:41-47 注释自认「终态翻 db 的灰度序」四步只走了第一步）；七域写面仍在 JSON + 导入器追赶（write-dispatch.ts deferred ensureStore）；「库即写源」只对 dispatch 域成立（write-dispatch.ts:4-5 注释）。
- **ABI 环境耦合是结构性的**：原生闭包拷自当前构建机（build-plugin.mjs:108-114 明示「不跨平台」），Windows 必须 CI 现场重拉，本地出 Windows 包必炸。11-24 生产事故（ABI 115↔127 恒降级 json）后加了本地三重闸（build-plugin.mjs:142-184）+ CI 三重闸——闸治的是「坏包流出」，没治「node 档位漂移即可重演」这个类。

### 2.3 分发面：构造性多副本

| 副本族 | 份数 | 证据 | 对齐手段 |
|---|---|---|---|
| relay.mjs bundle | 3（cc-plugins/scripts、desktop-tauri/resources、CI 产物） | build-plugin.mjs:100 单点复制 | check-bundle-sync.sh 两两一致+同参重建 |
| web-console 静态面 | 4（cc-plugins 副本 / Nova App Resources / relay-service / CF 线上） | CLAUDE.md 环境备忘 #237 | deploy-web.sh 单口 + 禁手工 cp 纪律 |
| 原生闭包 | 2（插件 scripts/node_modules、桌面 resources/node_modules） | build-plugin.mjs:126-127 | abi-gate ③ 逐字节比对 |
| 版本号 | 7+ 落点（plugin.json/marketplace/tauri pkg/双壳 CONSOLE_VERSION/expo 双处/build.gradle） | version.mjs targets + build-plugin.mjs:33-54 | pre-commit 钩子 + 双写者幂等互证 |
| 测试矩阵 | 3 处登记（package.json 158 键、relay.yml:50 matrix、relay.yml:114 anchored） | relay.yml:117 错误信息里记着 46→65 的九次手动抬锚 | matrix-guard 双向差集 + 键数下限 |

**判定**：VERSION 收敛（2026-10-10 A1）是正确的一步，但「事实源唯一」不等于「构造唯一」——所有副本仍是**构建后复制**而非**同一产物的引用**。五族对齐全靠闸门与纪律，闸门本身又成为需要测试的资产（check-bundle-sync 232 行）。

### 2.4 三端客户端：规则复制的温床

- web 主壳与桥副本：`touchUpdatedAt` 守卫「IIFE 互不 import，同口径复制」两份（updated-at-writers.md:9-10 自述）。
- expo：`store.ts:2705-2706` `if (typeof pu === "number" && pu > 0) s.updated_at = pu;`——**缺同值/回拨不洗律**，即 web 三律只过了第一律（缺载不推进）。S3 终审已备案（晨报 §六 P3），本席升格为架构问题：这是「同一领域规则第三份手抄」的活标本。
- 协议层：expo protocol.ts 1,148 行自持帧消费；web 端 Frames 总线另制。跨端契约靠 ws-server 下发口径 + 回归测试锚维持，无共享类型包（relay types.ts 1,649 行是唯一近似的契约源，但未打包给端上消费）。

### 2.5 web-console：拆分完成一半 + 双壳共存

- 005 新壳已完成 W-SPLIT-WEB 拆分（design-split-web.md：14,160 行单文件 → 191 行壳 + js/ 七域 + css/ 双文件），主路径已切 005（ws-server.ts:642-651）。
- **legacy 壳 index.html 13,376 行仍随包分发、仍伺服、仍占 bundle**——双壳共存是 2026-10-07 用户拍板的过渡态，版本拼盘探测器（ws-server.ts:516-522）就是为它长出来的。拆分后 js/ 仍是 IIFE + window 命名空间（约 8 个全局挂点），无模块系统。
- index.html 内联 E2E 加密、语法高亮关键词表（:8601 一行 3k+ 字符的 SYN_CLIKE_KW）等与域逻辑混排。

### 2.6 测试与 CI

- 自包含设计纪律好：假工厂/mkdtemp 沙盒/桩脚本，矩阵 66 键全绿可复现。
- 病灶一：**矩阵三重登记**（§2.3 表）——每加一个测试要同步改三处并手动抬键数下限。
- 病灶二：时敏 flake 可挡发版——patrol-escalate A1 `sleep(120)` vs 500ms 窗仅 4.2× 余量（S3 晨报 §六，修法已审未落）。
- 病灶三：预存红基线 22 项 + 环境性红（test:cloud 夜间签名、org-defects TMPDIR 族）——红基线积压的直接利息是「矩阵红了不敢信」，终审被迫逐条比对签名。
- 病灶四：relay/scripts/ 混居 308 个 test-* 文件 + 20+ 个 probe-* 一次性探针 + 构建脚本——测试不在 tests/ 目录是全仓独此一家（relay/tests/ 只有 fixtures）。

### 2.7 仓库卫生（P2 级）

根目录 HANDOFF-*.md ×5、CLAIM-276.md、screenshot.png；docs/ 36 个子目录含 attic/legacy；`.artifacts-persist-cdx`/`.pmwake-cdx` 两份全仓快照（已 ignore，各 27 子目录）留在工作树里。不致命，但首因印象与检索成本持续付息。

---

## 三、技术债分级清单

> 口径：P0=结构性、已在生产付息或直接制约产品方向；P1=持续付息的规模税；P2=卫生级。成本为人日粗估（含测试与回归）。

### P0（3 项）

| 编号 | 债 | 证据 | 不还的利息 | 成本 |
|---|---|---|---|---|
| TD-P0-1 | session-manager 上帝模块 | §2.1；214 commits/60d | 每个并发修复都是高风险手术（R1 四现才拔净）；review 面随行数线性膨胀；新引擎/新域只能继续往里塞 | 15-20（分四期，§五 R1） |
| TD-P0-2 | 原生 ABI 环境耦合 + 双态收口未完成 | §2.2；生产当前即降级态 | node 档位漂移即重演 11-24 事故（闸只拦坏包不拦类）；双写面双真相源长期并存，每次数据面功能都要回答「写哪边」 | 6-8（ABI 治理）+ 8-10（收口完成，§五 R3） |
| TD-P0-3 | 三端领域规则手抄 | §2.4；expo store.ts:2706 | 跨端修一处漏两处=R 系列反复反馈的制造机；协议契约无共享类型，端上消费全靠手感对齐 | 短期 1（expo 补守卫）；根治 10-15（§五 R4） |

### P1（4 项）

| 编号 | 债 | 证据 | 不还的利息 | 成本 |
|---|---|---|---|---|
| TD-P1-1 | 分发面五族副本对齐 | §2.3 | 每次发版过五道闸；闸脚本本身要维护要测试；拼盘/漂移事故随通道数线性增长 | 8-12（§五 R2） |
| TD-P1-2 | 测试矩阵三重登记 + 时敏 flake + 红基线 22 | §2.6 | 加测试的边际成本高企；flake 随机挡发版 tag；「红=不可信」腐蚀 CI 门的价值 | 3-5（§五 R5） |
| TD-P1-3 | legacy 壳 13.4k 行随包分发 | §2.5 | 双倍 UI 维护面 + bundle 体积 + 拼盘探测器常驻；005 已是主路径，legacy 只剩对照价值 | 2-3（§五 R6，含用户拍板） |
| TD-P1-4 | relay/scripts 混居 328+ 脚本 | §2.6 病灶四 | 检索/复用成本；probe 一次性件无退役机制，只增不减 | 2（§五 R7） |

### P2（3 项）

| 编号 | 债 | 证据 | 不还的利息 | 成本 |
|---|---|---|---|---|
| TD-P2-1 | ws-server 路由 if-链 39+ 条无路由表 | ws-server.ts:627-1589 | 新路由插入序敏感；中间件（鉴权/限流）无处安放，只能每路由手抄 | 3-4 |
| TD-P2-2 | 仓库根/文档卫生 | §2.7 | 首因印象（对外开源门面）；检索税 | 0.5 |
| TD-P2-3 | js/ 七域 IIFE 无模块系统 | design-split-web.md 自述 8 个 window 全局 | 域间依赖隐式经全局，下一步演进（TS 化/共享域包）的前置障碍 | 并入 R4 不单列 |

---

## 四、风险清单

| # | 风险 | 类别 | 现有缓解 | 残余面 |
|---|---|---|---|---|
| R-1 | relay 单进程 = 全部功能的单点 | 单点 | 五层监督栈（§1.3） | **sentinel/disk-watchdog plist 未加载**——当前壳死=8787 死寂复演窗口仍在（拍板项挂账中） |
| R-2 | events.ndjson append 失败被静默吞（event-bus.ts:47-49 catch 空体「落盘失败不影响在线广播」） | 数据丢失 | 无 | 审计帧/真相源帧可能无声丢失，重启水合即缺；至少应计数+告警进 patrol |
| R-3 | sqlite 长期降级态无外部可见性 | 降级态 | 读面自动降级 json 非阻断 + warn 一次 | 11-24 起生产降级多日才被夜审视出；降级态应进 /health 与 patrol 面 |
| R-4 | 跨进程 sqlite 写争用（云桥导入追赶 vs org 重灌） | 竞态 | busy_timeout 5s + org-write-tx + BEGIN IMMEDIATE（sqlite.ts:105-128） | 5s 窗满仍退化为进程级弃守互斥（txDegraded），该路径的观测面薄 |
| R-5 | 端上 updated_at 回洗（expo 面） | 竞态/体验 | web+relay 已单点收编 | expo store.ts:2706 无守卫——R1 第五现的候补现场 |
| R-6 | 同毫秒平局族（deliver-session 已加守卫 `9b311fa9`） | 时序 | 单点守卫 | 同族排序面（board 投影/通知归并）无系统性同毫秒策略，逐处补丁 |
| R-7 | 构建机=node 档位假设（ABI 127） | 环境耦合 | 三重闸 ×2（本地+CI） | 闸拦流出不拦根因；nvm 切档后所有本地链路行为漂移 |
| R-8 | 代理双间歇（直连被墙/FlClash 7890 时死） | 环境耦合 | wrangler-remote.sh 双路回落 | git push / gh / CF 操作的可用性绑定本机代理形态，无人值守批的隐性断点 |
| R-9 | events.ndjson 无限增长（水合 observe 27MB 已被 session-write.ts 头注点名） | 容量 | checkpoint 快进 | 无归档/截断机制；重启水合成本随时长增长 |

---

## 五、重构提案（问题→方案→影响面→成本→收益→分期）

> 每项都对应上表债编号；无明确收益的纯洁癖重构不提（如「上 monorepo 工具链」「全面 TS 化 web」现阶段都不提）。

### R1｜session-manager 分域拆解（TD-P0-1）

- **问题**：§2.1。模块边界已在注释分区里成立，物理上从未拆分。
- **方案**：按既有分区标记分四期物理搬移，SessionManager 保留为门面（facade）转发，公共状态经显式 context 对象传递，不动对外行为：① 派单域（dispatchWorker/队列/重试，:10167-10400 段）→ dispatch/ 子目录（与既有 storage/、lifecycle/ 同构）；② 值守喂活+org Leader 常驻（:5116/:6451/:719）→ duty/ ；③ 看门狗族（:614/:5960/:13185/:13297）→ watchdogs/；④ 安全层（:3301）+ activity 舱（:3841）各自成件。**每期独立可合并**，behavior-parity 基线（scripts/check-behavior-parity.sh，164 件快照）就是为这种拆分量身做的闸。
- **影响面**：relay/src 内部纯搬移；ws-server/bridge/patrol 经门面不受扰；测试零改（parity 保障）。
- **成本**：15-20 人日（四期各 4-5）。
- **收益**：churn 热点分解为可独占文件（并行 worker 不再互相冲突——worktree 纪律的实际收益放大器）；并发病灶的宿主消失；review 面恢复人类尺度。
- **分期**：Stage 2 起每批夹带一期，四批完成；①先行（派单域是下一步产品方向的最热面）。

### R2｜出包构造单源化（TD-P1-1）

- **问题**：§2.3 五族副本靠闸对齐。
- **方案**：分三步走，不推翻现有流程：① **bundle 产物出 git**——cc-plugins/plugins/cc-deck/ 从跟踪改为 CI/发布时构建（git 历史保留可追溯），check-bundle-sync 退役为发布期自检；② **产物晋升制**——构建一次产出带 SHA 清单的 artifact 目录，Nova/插件/桌面三形态从同一目录引用复制（现在是「各自复制+事后比对」，改「一母本+N 引用+装载时校验 SHA」）；③ 版本写者合一——version.mjs 与 build-plugin.mjs 的回写逻辑合并为一个 `write-landing-points(ver)`。
- **影响面**：发版流程（/release 冲突面）、desktop.yml、deploy-web.sh；插件本地安装路径不变。
- **成本**：8-12 人日。
- **收益**：消灭「拼盘」「漂移」事故类（不是降低概率，是消灭类）；仓库 diff 噪音大降（cc-plugins 副本族占 60 天 churn 前 10 名里的 4 席）；发版心智负担从五道闸降为一次构建。
- **分期**：①独立成单先行（2-3 人日，收益立现）；②③随 Stage 2 发版批。

### R3｜存储收口完成 + ABI 治理（TD-P0-2）

- **问题**：§2.2。#292 cutover 四步灰度只走完第一步（读面翻转），session 写面仍 shadow；ABI 是环境耦合类。
- **方案**：存储收口按已定义的灰度序走完（session-write.ts:41-47 注释自规划）：auto 对账零差异段 → SESSION_IMPORT=off → WRITE_MODE=db → BOOT_FROM=db；完成后导入器降格为「迁移工具」，events.ndjson 定格为纯审计流（同时解 R-9：审计流可按期归档，不再背水合职责）。ABI 治理：① 把「node 档位」写进产物元数据（构建时烙 `process.versions.node`+ABI 进 manifest，运行时自比对报警）；② 评估 node:sqlite（Node 22 内建）替代 better-sqlite3——消掉原生二进制即消掉整个 ABI 事故类与双闭包汇集（需 API 面评估，better-sqlite3 同步特性 node:sqlite 已具备大半）。
- **影响面**：storage/、session-manager 水合路径、CI desktop.yml（ABI 闸可简化）、出包链。
- **成本**：收口 8-10（含冷备份与回退演练）；ABI 元数据 1-2；node:sqlite 评估 2 + 若可行迁移 5-8。
- **收益**：单一写面单一真相源（「写哪边」问题永久消失）；水合成本与 events 归档解耦；ABI 类事故釜底抽薪（若 node:sqlite 成立）。
- **分期**：收口走 Stage 2 常规批（每步 env 显式+验收，流程已自证）；node:sqlite 先评估后拍板。

### R4｜expo 补守卫（立即）+ 共享域规则包（根治）（TD-P0-3）

- **问题**：§2.4。expo 面缺 updated_at 同值守卫；三端规则手抄是 R 系列制造机。
- **方案**：立即件：expo store.ts:2705-2706 按 web 三律补守卫（缺载不推进已有、补同值/回拨不洗），加对齐 web 的负向锚测试。根治件：抽 `@ccdeck/domain` TS 包（先只装 updated_at/帧时序/状态翻转这类「三端必须同答案」的纯函数），expo 直接消费；web 因 IIFE 形态暂以「包内单文件构建产物 + 源码锚测试」方式接入（不强制 web 改模块系统）。
- **影响面**：expo store/protocol；web 两个 IIFE 文件（以构建脚本注入，不改运行形态）。
- **成本**：立即件 1 人日；根治 10-15。
- **收益**：R1 第五现候补现场拆除；「修一处漏两处」类缺陷的类消灭；protocol.ts/types.ts 的契约漂移获得共享类型地基。
- **分期**：立即件随 Stage 2 第一批（性价比全单最高）；根治排 R1 ③ 之后（域包需要先看清拆分后的边界）。

### R5｜测试矩阵注册化 + flake 治理（TD-P1-2）

- **问题**：§2.6。三重登记、时敏 flake、红基线 22。
- **方案**：① 矩阵单源——package.json script 名带 `:ci` 后缀或独立 tests/ci.json 清单，workflow 与 matrix-guard 都从它生成（消灭 :50/:114 两份手抄与键数抬锚）；② patrol-escalate A1 按已审定修法落地（窗 500→2000ms+睡眠 120→400，或假钟注入）；③ 红基线 22 项逐条定罪：真缺陷入单、环境性打 quarantine 标签隔离出矩阵、假红修根——目标「CI 红=必有人管」。
- **影响面**：relay.yml、package.json、2-3 个测试文件。
- **成本**：3-5 人日。
- **收益**：加测试边际成本回落；发版 tag 不再被 flake 随机拦截；CI 门恢复「红了必信」的严肃性（这是整个流程纪律体系的信用基础）。
- **分期**：Stage 2 第一批（② 是出包链上的活雷，1 小时级）。

### R6｜legacy 壳退役（TD-P1-3）

- **问题**：§2.5。13.4k 行巨石仍随包分发。
- **方案**：005 主路径已切换且经装机回归后，用户拍板退役 legacy：ws-server 摘除伺服路由 → build-plugin 摘拷贝 → 删文件（git 历史在）。保留 git 历史即保留回退能力（应急可回 tag）。
- **影响面**：ws-server 路由、build-plugin、bundle 体积（-1.2MB 级）。
- **成本**：2-3 人日（含一轮双壳功能对照清单核验）。
- **收益**：UI 维护面减半；版本拼盘探测器与其事故类一起退役；bundle 瘦身。
- **分期**：装机回归轮（S1-A）通过后提拍板。

### R7｜scripts/ 分层（TD-P1-4）

- **问题**：328+ 脚本混居，probe 一次性件无退役机制。
- **方案**：relay/scripts 拆 tests/（test-* 全量迁入，package.json 脚本路径批量改）、probes/（probe-* 归档区，加 README 声明退役口径）、构建件留原地；根目录 HANDOFF/CLAIM 归 docs/handoffs（CLAUDE.md 已有此约定）。
- **影响面**：纯移动 + package.json 路径；CI 矩阵经 R5① 单源化后不受扰动。
- **成本**：2 人日。
- **收益**：检索成本；「测试在 tests/」的普适心智恢复；一次性件有了坟场。
- **分期**：随 R5 之后一批做（矩阵单源先行防 CI 断）。

**明确不做的**（防「为重构而重构」）：上 monorepo 工具链（单仓三端现状无痛）、web 全面 TS 化（R4 根治件已覆盖收益主体）、微服务化拆 relay（单进程单点是当前产品形态的合理选择，监督栈已补）。

---

## 六、与产品方向的衔接

> 产品方向暂按仓库自证的产品面推断（deck-pm B 报告落地后对齐）：**P-多引擎扩展**（agent-* ×7 + engine-install/registry/rollouts）、**P-团队编排**（org/dispatch/review-seat/patrol/板卡）、**P-多端触达**（web 双壳/expo/wear/mobile/云桥 23 设备）、**P-可靠发版**（三通道 + 插件市场分发）。

| 提案 | 支撑的方向 | 制约关系（不做会怎样） |
|---|---|---|
| R1 session-manager 拆解 | P-多引擎、P-团队编排 | 每接一个新引擎/新编排角色都往 13.7k 行里加面；多 worker 并行开发冲突面持续扩大 |
| R2 构造单源化 | P-可靠发版 | 通道越多副本族越大，拼盘事故随分发面线性增长；开源后外部贡献者更难守对齐纪律 |
| R3 存储收口 + ABI 治理 | P-多端触达（数据可靠性）、P-可靠发版 | 双真相源拖累任何「数据一致性」类功能（对账/回流/看板真值）；ABI 类事故每个新装机环境都是抽签 |
| R4 共享域规则包 | P-多端触达 | 三端体验一致性只能靠人肉同步，R 系列反复反馈继续制造用户信任损耗 |
| R5 测试矩阵治理 | P-可靠发版 | flake 挡 tag + 红不可信 → 发版节奏被随机税拖慢，整个「CI 门」纪律体系的信用被腐蚀 |
| R6 legacy 退役 | P-多端触达（web 主面） | UI 迭代每改一处要考虑双壳两份实现（或明确烂尾 legacy 面） |
| R7 scripts 分层 | 全部（维护基建） | 边际成本税，不直接制约单一方向 |

**优先级建议**（供 leader 拆单）：Stage 2 第一批 = R4 立即件（expo 守卫，1 人日）+ R5②（flake 活雷，小时级）+ R2①（bundle 出 git，2-3 人日）——三件都是小成本高确定性；R1①/R3 收口作为 Stage 2 主线分批推进；R6 待装机回归拍板。

---

## 七、开源 + 跨设备前提下的权重修订（同日增量补记）

> 触发：用户口径修正（leader 09:5x 转达）——「我说个人产品，是指是我**个人做的开源项目**，不一定是单机的，**至少当前已经支持跨设备了**」。撤销 01:43 补充指令里「单人单机可靠好用、高可用/规模化不是目标」的配权口径；「无生产环境、本机随便试错」的**开发纪律不变**（那是说怎么捣鼓都行），与产品定位是两回事。
> 本节只重标权重：§三的利息计量与 §五的优先级/分期按修正前提修订。事实性发现（§一拓扑、§二边界耦合、竞态病灶定位）与规模和部署形态无关，一概不动。

### 7.1 逐项修订

**① R3（存储收口 + ABI 治理）：从「治本选项」升为接近必选。**

- 利息重计：个人项目里 ABI 耦合是「我自己知道别切 nvm 档」的零成本纪律；开源项目里是**每个外部部署者的抽签**——原生闭包明示「不跨平台」（build-plugin.mjs:108-114），Windows 用户本地出包必炸；node 档位一漂移就是 11-24 那类恒降级事故（TD-P0-2），外部用户撞同一堵墙且没有事故复盘上下文，产物是 issue 而不是修复。三重闸拦的是坏包流出，拦不住外部环境差异本身。
- 修订动作：ABI 元数据烙印（manifest 记 `process.versions.node`+ABI、运行时自比对报警，原估 1-2 人日）从 nice-to-have 升为**收口前置必做**；node:sqlite 评估从「先评估后拍板」升为**限期拍板项**——2 人日评估照旧，但必须出书面结论（可行即排期迁移；不可行则留下「为何继续背 better-sqlite3」的决策记录，供外部部署者查阅）；存储收口四步灰度维持 Stage 2 主线不变（本就与规模无关）。
- 新增进评估面：**安装/部署/文档门槛**（外部用户视角的依赖声明、一键安装、README）——原报告未覆盖，主体转产品审视单（B）交叉；架构侧只背其中 ABI/原生闭包这一段。

**② relay 可用性族（哨兵/保活/死亡自愈）：从「个人可容忍」升为一等可用性。**

- 利息重计：relay 是多端骨干（云桥 23 设备回连是实锤），expo/桥/web-console 都是一等公民端——**一台 relay 死 = 全端瘫痪**，且用户未必在 relay 那台机器旁边。60h 死寂事故的受害者面从「我一个人重启就行」变为「N 个端全部失联」；R-1 的残余面（sentinel/disk-watchdog plist 已备未加载，§1.3）从「挂账可忍」变为「当前即裸奔」。
- 修订动作：sentinel/disk-watchdog plist 加载从挂账拍板升为**近期动作项**（近零成本：plist 在位，纯用户拍板 + 一条 launchctl，不涉代码）；五层监督栈完整性升格为发版前置检查面；patrol-standalone 与 relay 死亡解耦的外发设计维持并强化——跨设备前提反向验证了「relay 死了也要有人喊」这个方向本来就对。
- 边界不变：仍不做微服务化/集群拆分（§五「明确不做的」维持）——单进程 + **装满的**监督栈对开源单机部署形态仍是合理形态；修订只要求监督栈装满，不要求换形态。

**③ 三端手抄（R4）：原报告已是 P0，不翻案、再加码。**

- 澄清：TD-P0-3/R4 在原报告即定 P0（§三表），立即件（expo 补守卫）已在 Stage 2 第一批——前提修正不需要 P1→P0 的升级动作，它**确认**了这个定级。
- 加码两处：根治件（`@ccdeck/domain` 共享域包）原分期「排 R1③ 之后」改为**可与 R1 并行启动**——域包只装「三端必须同答案」的纯函数，本不依赖 R1 拆分后的边界，原先后约束过慎；types.ts 契约未打包给端上（§2.4）的利息从「自己的手感税」升为「外部贡献者的接入门槛」。

**④ R1（巨石拆解）等纯结构项：与规模/部署形态无关，优先级不变。**R5/R6/R7 同理不动。唯二微升：R2（分发单源化）——§六表里「开源后外部贡献者更难守对齐纪律」原是预判，现在是现实约束，R2①（bundle 出 git）在第一批的排序理由更足；TD-P2-2（仓库卫生）从「首因印象」升为「外部用户第一接触面」，仍 0.5 人日，性价比更高。

### 7.2 结论是否翻案

- **不翻案**：三大结构性发现、P0×3/P1×4/P2×3 分级、病灶的事实定位全部维持——它们与「几个人用、几台设备」无关。
- **翻的是利息计量与分期**：R3-ABI 治理升接近必选（node:sqlite 限期拍板）；R4 根治件提前至可与 R1 并行；sentinel/disk-watchdog plist 加载升近期动作项。
- **Stage 2 第一批建议更新**：原三件（R4 立即件 / R5② flake / R2① bundle 出 git）维持，**追加第四件：sentinel + disk-watchdog plist 加载拍板**——近零成本，直接封掉「壳死 = 全端瘫痪」的当前裸奔窗口。

---

## 附：本报告证据索引

- 规模/churn：`wc -l`（session-manager.ts 13,760 / index.html 13,376 / relay src 合计 58,812）；`git log --since=2026-09-28 --name-only` churn 榜。
- 数据层：relay/src/storage/sqlite.ts:49-68,96,102-109,125-128；read-mode.ts 头注；session-write.ts:41-47；write-dispatch.ts:18-38；build-plugin.mjs:108-114,142-184。
- 并发：event-bus.ts（seq/环形/appendLine catch 空体）；session-manager.ts:2120-2667（touchIfChanged 过口样本）；expo-app/src/store.ts:2705-2706；docs/night-audit/updated-at-writers.md（写手全量清单）。
- 生命周期：scripts/swap-nova.sh:108-159；scripts/relay-sentinel.sh:1-40；relay/src/patrol.ts:1-30。
- 分发/CI：relay/scripts/build-plugin.mjs:100,126-127,33-54；.github/workflows/relay.yml:50,114,117；scripts/version.mjs targets。
- 前序台账：docs/night-audit/{defect-ledger,night-report-2026-11-28,updated-at-writers}.md（本报告不重复其逐条缺陷，只收结构性结论）。

*deck-arch · 2026-11-28 · 只读审计，零代码改动*
