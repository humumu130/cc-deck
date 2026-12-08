# session-src 二期备案设计：hook 按开关恢复上报＋orca 无特征会话确定性识别

> 状态：**备案（backlog，待晋升令）** ｜ 单号 DEV-264 ｜ issue [#358](https://github.com/humumu130/cc-deck/issues/358)
> 来源：DEV-254 night-arch 反方审查回执（2026-12-08，裁定①附条件＋F2）残项
> 立档：2026-12-09（夜班轮派发，纯文档 PR，不改产品代码）
> 晋升条件：用户发话进二期时由 leader 拆单派发；晋升前本单不动（issue #358 口径）

## 〇、文档定位与证据口径

一期（DEV-254 relay 核心＝PR #316 已并；DEV-255 web 层＝PR #319/#321/#322 已并）落地了「会话收纳来源开关」的分类＋双键＋三闸＋隐藏集。本件为二期**备案**：复盘一期现状、界定两项残项的二期接口面与设计取舍、列明风险与未决决策点，供晋升拆单时直接取用。

**证据纪律**：本文全部现状描述取自仓内代码实读（引用一律 `文件:行号`，行号锚定 dev@44945998）；一期设计全文在 `~/.cc-deck/artifacts/design-session-source-switch.md`、审查回执全文在 `~/.cc-deck/artifacts/review-dev254-session-src-relay-arch.md`（Mac 侧 artifacts，不入库），本文不转述其未在仓内代码坐实的内容。二期接口凡未实现的，一律标注「**草案**」——不存在已实现的二期接口。

## 一、一期现状复盘（代码实读）

### 1.1 分类与开关（单点纯函数）

- 分类结果三桶：`"orca" | "multica" | "cli"`（`relay/src/client-source.ts:13`），orca/multica＝第三方客户端，cli＝终端 CLI 兜底桶。
- **hook 路径分类** `classifyClientHint(hint)`（`relay/src/client-source.ts:20-22`）：只认 `"orca"`/`"multica"` 两个显式签名值，undefined/垃圾/旧 hook 缺字段一律归 `"cli"`（R1 宁漏关不误伤：未知不进第三方桶）。
- **扫描路径分类** `classifyClientByCwd(cwd)`（`relay/src/client-source.ts:32-43`）：只认 multica 确定性前缀——`~/multica_workspaces` stem（含 `_<host>` suffixed 族）与 `/tmp|/private/tmp/multica-task-*`；**orca 无确定性 cwd 特征，此处恒归 `"cli"`**（`relay/src/client-source.ts:29` 注释明示 R1 备案盲区、二期进程亲代链增强）。
- 采集闸 `shouldCollectExternalSession(source, sw)`（`relay/src/client-source.ts:62-64`）：第三方看 `collectClientSessions`，cli 看 `collectCliSessions`，两键正交。
- 双键注册：plugin-config 第十三/十四键（`relay/src/plugin-config.ts:50-51`），**缺省 `collectClientSessions=false`**（1207 23:07 用户需求变更：第三方开箱即不收纳）/`collectCliSessions=true`（`relay/src/plugin-config.ts:68`）。事实源文件＝`~/.cc-deck/config.json`（`pluginConfigPath()`，`relay/src/plugin-config.ts:62-64`，`CCR_CONFIG_FILE` 仅测试注入）。

### 1.2 hook 零接触（残项①的改动对象）

- env 签名识别 `clientHintFromEnv(env)`（`relay/hooks/bridge-hook.mjs:388-394`）：扫进程 env 里 `ORCA_`/`MULTICA_` 前缀键，命中返回 `"orca"`/`"multica"`，皆无返回 undefined。
- **无条件早退**（`relay/hooks/bridge-hook.mjs:222-230`）：`main()` 顶部 `if (clientHintFromEnv()) return;`——第三方 env 签名命中即完全早退：零 POST、不进 PreToolUse 审批流、不注 SessionStart 广播、零写盘（diag/去重标记/健康账全不碰）。**不读任何配置**；时序上早于读 stdin（bridge-hook.mjs:232-239）也早于读 bridge.json（bridge-hook.mjs:249-256）。
- wire 协议对称残留：POST body 的 `client_hint` 字段仍在构造式里（`relay/hooks/bridge-hook.mjs:284-287`），但因早退在前，新 hook 实际永不设置——注释明示保留是为版本偏斜窗内旧 hook 兼容，relay 闸才是语义权威。
- hook 级保真面（早退牺牲的能力，二期要恢复的）：实时事件流与状态翻转（UserPromptSubmit/Pre/PostToolUse/Stop/SessionEnd 等）；远程审批（PreToolUse 最长 600s 等待 decision 回传，bridge-hook.mjs:290-301、349-364）；SessionStart 广播注入 additionalContext（bridge-hook.mjs:366-378）；cli_pid 祖先定位＋缓存（按键注入用，bridge-hook.mjs:125-219）。

### 1.3 relay 三采集闸（一期已就位，二期①的承接面）

| 闸 | 位置 | 分类函数 | 判定时机 |
|---|---|---|---|
| ① hook 桥接口 | `relay/src/bridge.ts:1281-1290`（handleEvent 入口） | `classifyClientHint(ev.client_hint)` | 每事件现读 plugin-config；拒收＝不建卡不记事件（连 PreToolUse 审批也不进），events.ndjson 零行 |
| ② 孤儿扫描 | `relay/src/bridge.ts:883-887` | `classifyClientByCwd(cwd)` | 建卡前判；已注册 ext 的补挂分支在闸前不受影响 |
| ③ 引擎档案 | `relay/src/bridge.ts:617-623` | `classifyClientByCwd(profile.cwd)` | 建卡前判（首次发现）；已建卡照常更新 |

- 闸①通过后，hook 路径建卡即带 `client_source`（`relay/src/bridge.ts:2930` onPrompt、`relay/src/bridge.ts:3819` onPreToolUse，均 `classifyClientHint(ev.client_hint)`）。
- 扫描口建卡同样带 `client_source`（孤儿 `relay/src/bridge.ts:914`、引擎 `relay/src/bridge.ts:648`）；扫描卡以只读态接入（`relay/src/bridge.ts:916` setExternalStatus "扫描接入（只读）"）。
- 引擎扫描覆盖 codex/trae/qwen-code（`relay/src/engine-rollouts.ts:46-49`）——这些引擎不加载 cc-deck hook，分类完全依赖 cwd 启发，是残项②的主要人群。
- `client_source` 建卡一次判定定终身（`relay/src/session-manager.ts:2648`；schema `relay/src/types.ts:283-287`），随 SESSION_CREATED 首帧流经 events.ndjson，重启回放还原（`relay/src/history.ts:282-284`；旧帧缺字段＝undefined 归 CLI，一期 R4 备案）。

### 1.4 下发面与消费面

- SNAPSHOT 双出口同源：`collect:{clients,cli}`＋`client_hidden_session_ids`（schema `relay/src/types.ts:614-624`；LAN 组装 `relay/src/ws-server.ts:1945-1949`；云桥 `relay/src/cloud-client.ts:982-987`）。取值单口 `collectSwitches()`/`clientHiddenSessionIds()`（`relay/src/session-manager.ts:1299-1320`）——隐藏集**现算派生不持久化**，开关态即唯一事实源，翻开自动恢复；R2 纪律止步下发面（sessions 照常全量不滤）。
- 开关翻转即广播 SETTINGS_UPDATED（`relay/src/ws-server.ts:2205-2213`，载荷走 settingsState 单口 `relay/src/session-manager.ts:1293-1297`）；三采集闸每事件/每拍现读 config.json，**广播只是通知面不是生效面**。
- web 消费：设置卡双开关＋帧跟随（`web-console/js/settings-domain.js:1385-1429、1569-1577、1601-1622`）；列表隐藏/归档组（`web-console/js/session-domain.js:110-111、846-847、1525-1557`）；手机透传同口径（`web-console/js/mobile.js:621-681`）。
- 披露副文案（一期 F2 兜底，`web-console/js/settings-domain.js:1436`）：「开＝恢复收纳：multica 完整恢复，orca 类无目录特征会话为扫描口只读降级（无实时态/远程审批/注入）」。
- 契约锁测试：`test:clientsrc` 七段（`relay/tests/test-clientsrc.ts:1-22`，S2 闸正反/S5 回放/S6 hook 真进程 e2e/S7 真服务器集成）＋ `test:session-src-web`（`relay/package.json:30-31`）。

### 1.5 残项行为学（二期要修的两件事的精确现状）

**残项①（hook 不读开关）**：用户把 collectClientSessions 翻开后，relay 三闸已开，但 hook 对第三方 env 签名仍无条件零接触——第三方会话的实时态/远程审批/注入/广播注入全部不回。开回收纳后的实际回收路径只剩扫描口：

- multica 会话：cwd 确定性命中 → 扫描口以**正确归桶**的第三方只读卡回收（闸②③放行，client_source=multica，开关再关时正确进隐藏集）。
- orca 会话（无 cwd 特征）：扫描口 `classifyClientByCwd` 恒归 cli → 以 **cli 只读卡**降级回收（受 `collectCliSessions` 治理而非 `collectClientSessions`）——即残项②。

**残项②（orca 不可识别，审查 F2）**：扫描口 cwd 与终端 CLI 不可区分，orca 无特征会话一律进 cli 桶，后果三件：

1. **误桶可见**：`collectClientSessions=false`（缺省）时 orca 会话仍以 cli 卡进列表（collectCliSessions 缺省 true）——开关对这部分会话是「降级开关非死开关」（DEV-255 副文案已披露此语义）。
2. **反向死角**：`collectCliSessions=false` 且 `collectClientSessions=true` 时，orca 无特征会话在扫描口按 cli 桶被**拒收**——用户开了第三方收纳却收不到，语义倒挂。
3. **隐藏集漏派生**：orca 卡 client_source=cli 不满足第三方谓词（`relay/src/session-manager.ts:1317` isThirdPartyClientSource），关第三方时不会进 `client_hidden_session_ids`。

## 二、残项①：hook 按 collectClientSessions 恢复上报（接口面草案）

### 2.1 目标行为

- **开关关（缺省）**：行为与一期完全一致——env 签名命中即零接触早退（零 POST、零写盘、早于读 stdin）。一期的用户令「hooks 也不要影响那些会话」收窄为「开关关时零接触」（语义迁移见 §5 R-A，需晋升时追认）。
- **开关开**：hook 照常走完上报链——读 stdin、读 bridge.json、去重、cli_pid 定位、POST。`client_hint` 字段**无需新增接线**：body 构造式里 `...(client_hint ? { client_hint } : {})` 已在（bridge-hook.mjs:284-287），早退一旦取消即自然恢复发送。

### 2.2 relay 侧零改动论证（关键结论）

恢复上报**不需要动 relay**，管线已在一期备好：

- 闸①每事件现读 config（`relay/src/bridge.ts:1289` readPluginConfig()），开关翻开后续事件即时放行，无需重启（注释明示「开关翻开后续事件照常进（ensureExternal 存在分支恢复，存量卡无感续跑）」，bridge.ts:1285-1286）。
- `classifyClientHint` 认 `"orca"`/`"multica"`（bridge.ts:1288），建卡定桶在 bridge.ts:2930/3819 已接线。
- wire 字段 schema 已定义（`relay/src/types.ts:1575` BridgeEvent.client_hint）。

因此残项①的改动面＝**仅 hook 单文件**（bridge-hook.mjs 的早退判据从「env 签名命中」改为「env 签名命中且开关关」）＋测试扩展。

### 2.3 开关读取路径：两案取舍（决策问题 D1）

**A 案（推荐）：hook 直读 `~/.cc-deck/config.json`**

- 优点：与 relay 同一事实源文件（pluginConfigPath 单点，plugin-config.ts:62-64），零 relay 改动、零新增写盘面；开关翻转对下一事件即时生效（hook 每事件一进程，无长驻缓存问题）；读失败/文件缺失＝按缺省 false 处理→维持零接触（故障安全方向与用户原令一致）。
- 代价/边界：①每第三方事件多一次小文件 readFileSync（与既有 bridge.json 每事件一读同量级，仅 env 签名命中的会话才付）；②测试隔离需往 hook 子进程注入 HOME/CCR_CONFIG_FILE（S6 e2e 已有 env 注入范式，test-clientsrc.ts:50-52）；③dev/插件双 relay 换班时 config.json 单路径无候选歧义（比 bridge.json 三候选更简单）。

**B 案：relay 把开关写进 bridge.json（如 `{port, token, collect_clients}`）**

- 优点：贴近 issue #358 行文「bridge.json 本就每事件一读，同款范式」；hook 侧读的点与端口/token 同域同信任模型。
- 代价：①bridge.json 从「listen 成功后单写一次」（`relay/src/index.ts:527-531`）变双写点——翻转处理器（ws-server.ts:2205-2213）需追加 read-modify-write，与 relay 重启换班存在竞态窗（写失败＝开关陈旧，只能等下次重启自愈）；②三候选目录（bridge-hook.mjs:22-24）各自的 bridge.json 开关值可能短暂不一致；③多一次跨模块契约（relay 写、hook 读）。
- 版本偏斜两案同形：新 hook＋旧 relay——A 案读不到键按 false（零接触，安全）；B 案 bridge.json 无键同按 false。旧 hook＋新 relay：均无行为变化。

**推荐 A**：单一事实源、零新增写盘面、故障安全方向正确。issue 行文的括号注释更像「读开关的每事件成本与 bridge.json 同款」的范式说明而非文件选型；若 leader 意图确是 B，晋升时拍板改判即可（D1）。

### 2.4 时序边界（晋升拆单的验收素材）

- **开关关→开，会话仍活**：下一事件到达即建卡（可能 mid-session 起卡）；此前的回合事件丢失，文本面由转录回读兜底（hook 事件带 transcript_path，bridge.ts:1351-1353）。
- **开关关期间已终结的会话**：hook 事件永不再来，只能靠扫描口收编（Claude 转录 cutoff 内/引擎档案）——orca 类继续踩残项②。
- **开关开→关**：闸①即时拒收（events 零行）；已建卡按源进隐藏集（现算派生，session-manager.ts:1306-1320），翻开恢复——一期既有语义不变。
- **CCR_RELAY_CHILD 早退在前**（bridge-hook.mjs:14）：relay 自孵化会话不参与本判，不受影响。

## 三、残项②：orca 无目录特征会话确定性识别——进程亲代链（接口面草案）

### 3.1 既有基建盘点（证据）

- **relay 侧进程快照已在输出 ppid，但被丢弃**：`captureCliProcesses` 跑 `ps -axo pid=,ppid=,lstart=,command=`（`relay/src/engine-rollouts.ts:446`），正则第 2 捕获组就是 ppid（engine-rollouts.ts:449），但 `PsEntry` 只有 `{pid, startedAt, command}`（engine-rollouts.ts:431-435、453）——补 ppid 字段零额外进程开销。
- **win32 盲区**：`captureCliProcesses` 在 win32 恒 null（engine-rollouts.ts:444）；relay 侧 cwd→pid 补定位 `reconcilePidsFromCwd`（bridge.ts:1222-1273）依赖 `processCwd`（lsof，engine-rollouts.ts:421-429）同为 macOS/Linux 专属。
- **hook 侧亲代链走查已存在但用途不同**：`walkAncestorsWindows`（PowerShell CIM，6 层上限，bridge-hook.mjs:140-151）/`walkAncestorsUnix`（ps ppid 循环，bridge-hook.mjs:153-167）——跳过 shell 层取第一个非 shell 进程＝CLI 宿主 pid，目的是 cli_pid 定位而非来源识别；未向上继续走到工作台进程。
- **活进程匹配基建**：引擎档案口每拍带进程表（`matchEngineProcess`，engine-rollouts.ts:478-505，threadId/cwd/startedAt 三信号打分）；lstart 已解析（`parseProcessStart`）可作 pid 复用防护。

### 3.2 接口面草案

- **新纯函数**（单点、表驱动、测试直锁——classifyClientByCwd 同款范式）：`classifyClientByProcess(ancestors)` ∈ client-source.ts。输入＝活 CLI 进程的祖先链（进程名/命令行），判据＝工作台宿主确定性签名表（orca/multica 宿主进程特征）。**R1 纪律不变**：只认确定性签名，链断/未命中/歧义＝维持 cwd 判定（即 cli），宁漏关不误伤。
- **接入点＝两扫描口的建卡前判**（与 classifyClientByCwd 同位）：引擎档案口（bridge.ts:622，活进程经 matchEngineProcess 已在手）；孤儿扫描口（bridge.ts:887，需借 reconcilePidsFromCwd 同款 cwd→pid 匹配取链）。仅在「cwd 判定为 cli 且存在活进程」时追加亲代链探测——multica cwd 命中与无进程证据的卡零扰动。
- **签名表来源**（决策问题 D4）：需先做一次**宿主进程普查**（orca/multica 工作台在 ps/CIM 里的进程名与命令行形态）才能定表——这是二期拆单的前置调研步，本文不臆造具体签名。表建议硬编码进 client-source.ts 并随版本维护（与 multica cwd 前缀同治理面），不进用户可编辑配置。
- **平台策略**（决策问题 D5）：macOS/Linux 先行（ps 快照免费带 ppid）；Windows relay 侧无廉价进程枚举原语（PowerShell CIM sweep 有成本），可暂缓或仅靠残项①的 hook 路径覆盖（hook 在 Windows 有 CIM 走查基建）。

### 3.3 风险（亲代链特有）

- **pid 复用**：祖辈 pid 可能已被复用——用 lstart 等值校验（startedAt 已在 PsEntry）。
- **重挂孤儿**：工作台退出后 CLI 被 reparent 到 launchd/init（pid 1），链断→回落 cli——与 R1 一致，可接受（会话结束后本就无需改桶）。
- **假阳性代价不对称**：签名过宽（如认 `node`/`electron` 泛名）会把真终端 CLI 误归第三方→用户真正要盯的会话被隐藏（R1 明令防范的恰恰是这个）。签名表必须收敛到工作台特异名。

## 四、二期接口面总览（契约增量一览）

| 面 | 残项①改动 | 残项②改动 |
|---|---|---|
| hook（bridge-hook.mjs） | 早退判据改「签名命中＋开关关」；开关读取路径按 D1 定；client_hint 零新增接线 | 无（可选：Windows 侧 hook 报告祖先链，D5 定） |
| relay 闸/分类 | **零改动**（闸①/classifyClientHint/建卡接线均已在一期就位） | client-source.ts 新增 classifyClientByProcess；PsEntry 补 ppid（engine-rollouts.ts:431-435）；两扫描口接入 |
| wire/schema | **零改动**（client_hint 已定义 types.ts:1575） | 无新帧无新键（client_source 取值面不变） |
| 下发面（SNAPSHOT/隐藏集） | 零改动 | 零改动（识别改善自动纠正隐藏集派生） |
| web/expo | 副文案更新（settings-domain.js:1436，含 orca 语义升级）＋发版说明 | 同左 |
| 测试 | test-clientsrc S6 扩展（开关开→POST 带 client_hint；关→零接触回归）＋开关读失败语义 | S1 表驱动扩展 classifyClientByProcess；S3 扫描口带进程表正反 |

## 五、风险与未决点

- **R-A 语义迁移需追认**：一期用户令「hooks 也不要影响那些会话」在一期被实现为无条件零接触；二期①把同意基础改为「开关开＝显式 opt-in hook 参与（含远程审批与注入）」。issue #358 已按此口径立残项，但晋升拆单时应向用户重申确认（D2）。
- **R-B 版本偏斜新窗**：二期 hook＋一期 relay＋开关开→orca/multica 事件照流但旧闸语义不变（一期 relay 认 client_hint，行为正确）；二期 hook＋**pre-DEV-254** relay→事件按普通 CLI 会话建卡（client_hint 被忽略）。hook 与 relay 同插件同发（build-plugin 单口分发）实际窗口极小，与一期 R3 同性质记档即可。
- **R-C 副文案与代码的现张力**：现行文案「multica 完整恢复」实际指**收纳**恢复完整（正确归桶＋转录可见）；multica 扫描卡同样无实时态/远程审批/注入（hook 也对 MULTICA_ env 零接触）。二期①落地后 multica/orca 的 hook 保真回归，「完整恢复」才在强意义上成立——文案随二期同批更新（D6），避免届时文案反而 understate。
- **R-D Windows relay 侧进程盲区**：见 §3.2 平台策略（D5）。
- **R-E 签名表需实证普查**：无普查不定表（本文不臆造 orca/multica 宿主进程名）。
- **R-F 开关读失败语义**：文件缺失/损坏＝按 false（零接触）——故障安全方向，A/B 案一致，需测试钉死。
- **R-G（一期 R4 沿袭）**：events 压缩挤出 CREATED 帧→重启收养的旧卡无 client_source 归 CLI；二期②只在「有活进程」时可改判，纯回放路径不覆盖。维持一期备案不修口径。
- **存量误桶卡**：升级前已建卡的 orca-as-cli 卡 client_source 定身（session-manager.ts:2648 一期纪律），二期②不自动重判存量——是否加一次性活进程重判，见 D3。

## 六、显式决策问题清单（晋升时拍板）

| # | 问题 | 选项与建议 |
|---|---|---|
| D1 | hook 读开关的路径 | A 直读 config.json（**推荐**：单一事实源、零 relay 写盘面）vs B bridge.json 扩键（issue 行文括号注释倾向，但引入双写点与三候选歧义） |
| D2 | 语义迁移追认 | 「开关开＝hook 参与第三方会话（含审批/注入）」是否作为二期验收单向用户重申确认 |
| D3 | 存量误桶卡重判 | 维持定终身（零风险）vs 升级时一次性活进程重判（有界：仅活进程匹配命中者改桶） |
| D4 | 宿主签名表治理 | 硬编码 client-source.ts＋版本维护（**建议**，multica cwd 前缀同治理面）vs 用户可配置清单 |
| D5 | Windows relay 侧策略 | 暂缓（macOS/Linux 先行，**建议**——产出机器为主 Mac；Windows 由残项① hook 路径覆盖）vs PowerShell CIM sweep |
| D6 | 副文案升级口径 | 二期落地后「multica 完整恢复」措辞随 orca 识别改善一并重写（含「开＝恢复收纳」语义是否再简化） |

## 七、晋升拆单时的验收锚（草案）

1. hook e2e（S6 扩展）：开关关＝零接触零写盘回归不变；开关开＝POST 带 client_hint、PreToolUse decision 回传生效、SessionStart context 注入生效；开关读失败＝按关处理。
2. relay 回归：test:clientsrc 全段＋test:session-src-web＋session-slim＋bridge 主套无新红；闸①对开关翻转的即时性（现读 config）保持。
3. 残项②（若同批）：classifyClientByProcess 表驱动测试（命中→orca/multica；链断/泛名/未命中→cli）；两扫描口接入后 multica cwd 路径与无进程路径零扰动。
4. 文案：settings-domain.js:1436 副文案＋当期 VERSION_NOTES 军规内更新。
5. 真机验证分级：本批属 L2/L3 混合面（web 文案＋hook 壳层行为），按核验分级硬规则真机关单，未真机验证不得标 completed。
