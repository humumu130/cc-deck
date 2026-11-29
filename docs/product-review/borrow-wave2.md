# 竞品借鉴第二波选型卡：23 条落地对账 ＋ 实施批选型 ＋ 面板样式对标

> DEV-68 · 2026-11-29 · deck-research（调研席纸面单）· 基线 dev `276e06e5`（0.7.1-test.38）
> 用户口径（2026-11-29）：「成熟团队、成熟开源产品那么多人维护，肯定有很多过人之处，应该借鉴学习过来——**包括面板上的样式**」。
> 上游：`docs/product-review/competitor-review-2026-11-28.md`（DEV-37，§6 共 23 条）。本卡三件：①23 条全量落地对账 ②第二波实施批选型（6-8 件）③面板样式对标卡。
> 纯纸面零代码；leader 过目后巡检按 §4 排产建议派实施波次。

## 证据等级（本卡新增部分）

| 证据 | 等级 | 说明 |
|---|---|---|
| cc-deck 落地态 | **A** | dev `276e06e5` 代码/git 实读＋Multica 单据回执（DEV-40/43/45/50/51/54/59/61 等）＋ui-ledger §7-§10 |
| **orca 面板样式数值** | **A-（新获取）** | 本机 `/Applications/Orca.app`（v1.4.266）**生产构建实读**：`app.asar.unpacked/out/renderer/assets/` 渲染层 bundle 的 Tailwind 类与 CSS token 逐条摘录（§3）。非截屏，但为出厂真值——比文档更硬 |
| t3 面板样式 | **B** | 仍为官方 docs＋评测口径（DEV-37 §9-2 未变），无数值细节，§3 引用处均标「官方口径」 |
| multica 桌面 UI | 契约文档 | DEV-37 §9-1 截屏未获取，本波不重试（cua 快照超时前科），涉及时以契约文档为证 |

---

## 1. 任务一：23 条全量落地对账（§6 逐条）

> 状态图例：✅ 已落 ｜ 🟡 半落（含「设计已落树、实施挂起」）｜ ❌ 未落 ｜ ⏸ 暂不借（原判定维持）｜ 🚫 不借。
> 总账：**✅3 ｜ 🟡8 ｜ ❌9 ｜ ⏸2 ｜ 🚫1 ＝ 23**。Top5 已落 4（T1/T3 部分/T4 全/T2 设计），与派单背景对账一致；未落大头=T5 与 S 快赢族，正是第二波弹药。

### 6.A 功能组（8 条）

| 条 | 原判定 | 落地态 | 落点（单/commit/证据） | 残差与说明 |
|---|---|---|---|---|
| F1 条件唤醒 | 借（T1） | ✅ | **DEV-43**（#171 `9ebc25f2`：规则表＋谓词器＋expires 兜底＋云桥直推＋哨兵 plist＋独立告警通道实弹）→ **DEV-51**（#175 `eb663083` tick/arm 竞争修）→ **DEV-54**（#176 `84b84976` 装配解耦，CCR_WAKEUP 唯一开关）→ **DEV-56** 装机真机验证（test.38 换装轮 W2 新腿） | 在途：**DEV-52**（in_progress）fire/expire 外发必达重试。谓词族现三种：`session_status`/`board_entry_status`/`notification_pending`（`relay/src/wakeup.ts:26-29`）——外部事实谓词未扩（见 F3） |
| F2 派完即睡＋回报唤醒 | 改造着借（T2） | 🟡 设计落树 | **DEV-59** 纸面设计 `docs/design/v8-orchestration-semantics.md`（`ba6c2c89`）：睡眠=relay 态零回合、期望账=armed 规则集、worker_done 双 ID、唤醒分级三档 | 实施挂 v8 编排层（设计 §6 分期拆单）。前驱已就位：W-DISPATCHFIX 真活性单源＋**DEV-50**（#172 `8f0d24bf`）liveness 端上消费（含 `MERGE_KEYS` 丢键陷阱修复） |
| F3 PR/外部事实 Watch | 借（T1 扩展） | ❌ | 无 PR 谓词（`wakeup.ts` 谓词枚举实证） | 依赖 gh/CI 事实源接入，依赖重；第二波不排（§2 排产留 v8 后） |
| F4 行级 diff 评论批量回传 | 借但排后（T5） | ❌ | 审查回执仍为自由 markdown（review-gate 钩子流程未变） | **T5 最小版进第二波**（W2-6：回执结构化四段式） |
| F5 每 turn checkpoint＋回退 | 暂不借 | ⏸ | 无（backlog 观望，原判定维持） | 与主线相关性弱的判断未变 |
| F6 首启自检＋存量扫描 | 改造着借 | ❌ | 无首启健康检查面；装机断供家族现由 **DEV-67**（in_progress）修出包链侧 | 第二波候补第 8 位（§2.3）：装机叙事强，但宜先看 DEV-67 收口再定形态 |
| F7 用量池化＋80% 警告 | 借（S-M 快赢） | ❌ | 面板仅有 ctx 上下文水位（`context_usage` 四级色条），无账号额度面 | **第二波首选 W2-1**：2026-11-29 凌晨 5h 上限断服实锤（DEV-66 额度纪律节） |
| F8 triage 自诊 | 借（S） | ❌ | `scripts/` 仅 `diag-blank-webkit.mjs`，无 `/cc-deck-doctor` | **第二波 W2-5** |

### 6.B UI 组（5 条）

| 条 | 原判定 | 落地态 | 落点 | 残差与说明 |
|---|---|---|---|---|
| U1 六态 glyph＋tint 纪律 | 借（T4） | ✅ | **DEV-40**（#169 `324f477a`）：`docs/design/status-vocabulary.md` 立规范＋全局 `.tag.st-*` 胶囊族＋三端乱面收敛（ui-ledger §9 全清单）；**DEV-61**（#179 `ed3439f4`）词表计数口径补注；**DEV-50** liveness 三值映射注记（词表 §七） | 残差一项：**expo 状态色值无机器锚**（ui-ledger §9 新发现——theme.ts 与 web tokens 同相断言测试缺）→ 已并入 W2-2 顺带件 |
| U2 收件箱心智＋等你优先 | 借（T3） | 🟡 半落 | 件1 等你优先排序**早已落**：W-AWAITUSER 批（`b7979176`）——`session-domain.js:1979-1986` `awaitingUser` 比较器压过置顶＋任务侧三源聚合（`team-domain.js:1301+`）；**DEV-45** 只读核验确认＋转派。件3 密度三档持久化在位（`settings-domain.js:183-189`） | 件2 Working 折叠组**不借了**：与 2026-10 三次用户拍板冲突（项目分组折叠「太乱」铺平／状态分组取消交筛选档／团队组退役「默认折叠反而藏卡」，DEV-45 回执核证 `session-domain.js:2003-2069`）。原报告「借」判定**改判：不借**（用户否决优先于竞品做法） |
| U3 Sleeping 隐藏＋入口保留 | 改造着借 | 🟡 半落 | 空闲置灰（阈值可配）＋尾部退休折叠组（W-RETIRED，默认收起）已是保守形态 | 「闲置 N 小时收折叠组」不再推进——同 U2 件2 用户否决面；现形态够用 |
| U4 token 纪律＋浅色标定 | 借方法不借形式 | 🟡 半落 | color-mix 纪律机器化**已深**：B1② 双写军规（DEV-30）→ **DEV-41**（#174 `ea9e3f85`）全量 @supports 化（159 块/201 条 modern 声明＋B1③b/B1④ 新锚，ui-ledger §10） | **浅色档对比专项标定未做**（P1-4/P3-1 浅色半项修过但家族反复）→ **第二波 W2-2** |
| U5 Composer 一条杠 | 暂不借 | ⏸ | P2-9 查证几何已齐（ui-ledger §2），原判定维持 | — |

### 6.C 交互逻辑组（4 条）

| 条 | 原判定 | 落地态 | 落点 | 残差与说明 |
|---|---|---|---|---|
| I1 搜索即创建 | 借（S） | ❌ | 会话列表搜索为内联过滤（`index-005.html:55` `.search-wrap`），与「新建会话」create-pop（`session-domain.js:4961`）两入口 | **第二波 W2-3**。orca 侧证据升级：生产 bundle 实见 `Create worktree from <query>` 空态行（§3.4） |
| I2 「错误→正确」对照进文档 | 借（S） | ❌ | `CONTRIBUTING.md` 无对照节；§7.1 流程偏差栏是内部台账非产品文档 | **第二波 W2-5 顺带件**（与 doctor 同批写文档面） |
| I3 回合耗时头 | 借（S） | 🟡 半落 | 卡面已有：运行中实时秒表（`srow-sec` `data-work-sec`，session-domain.js:1502）＋等待卡 elapsed（:3582）＋dock 终态 `duration_ms`（:2814） | 缺消息时间线**回合收口头**（「Worked for 2m 14s」可折叠）→ **第二波 W2-4**（数据源 `turn_started_at`/`duration_ms` 均已在 MERGE_KEYS） |
| I4 破坏性操作 Undo | 借（S） | 🟡 半落 | 通知面板 × 撤销/恢复钮已在（W-INBOX-V1 刀3，`notify.js:303/311`） | A-4 备案（`--force` 类工具无备份覆盖）未收编——低优先维持，不占第二波名额 |

### 6.D 跨设备组（6 条）

| 条 | 原判定 | 落地态 | 落点 | 残差与说明 |
|---|---|---|---|---|
| D1 服务端权威状态 | 改造着借（并入 T1） | 🟡 | 随 F1 落：wakeup 规则/谓词/expires 全存 relay＋云桥侧，端离线不失效（DEV-43 语义） | 「必达」补全随 DEV-52 收口后即闭环 |
| D2 触达分层 | 改造着借 | 🟡 | 独立告警通道实弹＋escalate 面已有（`patrol.ts:549` stale-escalate 绕 push 直写通知账）；v8 设计 P5 三档（wake/notify/escalate）设计层已立 | 「什么才配推手机」的产品规范未成文——随 v8 编排层落地一并收口，不单独立件 |
| D3 ambient 常驻呈现 | 改造着借（Roadmap 同向） | ❌ | 无（手表 Tiles 仍在 Roadmap） | 依赖 expo Live Activity/手表原生面，M 级依赖重，第二波不排 |
| D4 主题配置全端生效 | 借（S） | ❌ | relay 无主题偏好键（`session-manager.ts` grep `theme` 零命中） | **第二波 W2-7** |
| D5 状态词汇表跨端一套 | 借（并入 T4） | ✅ | 随 U1 落：词表 §三 显式三端矩阵（web/expo/手机）＋亮档端上自调条款＋wear 接入口径 | — |
| D6 多机/远端设备管理 | 不借（现阶段） | 🚫 | 无（原判定维持） | 若未来做多机借 orca host 分组心智，仍不学 multica runtime 绑定 |

### 对账新发现（给 leader 的三句话）

1. **「借」的执行率不错的部分恰好是依赖重的 M 件**（T1/T2/T4 全动了），**S 快赢族反而一个没落**（I1/I3 终态/F7/F8/D4 全 ❌）——第一波排产明显偏向根因簇大件，快赢欠账是第二波的主要空间。
2. **一条改判**：U2 件2（状态折叠组）从「借」改「不借」——三次用户拍板在案，竞品做法让位于用户否决（DEV-45 已核证，本卡正式落账）。
3. **DEV-45 的教训已机制化**：派单前提滞后（件1 派单前已落）催生的「动手前先读现状」纪律，建议后续派单模板固化一行「先对账 dev 现状再动手」（与 I2 对照文档同批落）。

---

## 2. 任务二：第二波实施批选型（7 件＋1 候补）

> 排序权重（派单令原文）：**面板样式/用户可感 ＞ S 成本快赢 ＞ 依赖重的 M/L**。
> 每件四要素：来源做法 → 我们的改法（面板位置/组件级） → 成本/风险 → ui-ledger P2/P3 合并面。

### W2-1 用量池化＋80% 警告（F7）——用户可感度最高，第二波头牌

- **来源做法**：orca Usage（跨 provider 聚合剩余额度条＋80% 警告 chip）/ t3 Usage 页（池化额度条＋重置倒计时＋线程详情内嵌实时条）。
- **我们的改法**：① relay 侧新增额度采集（GLM/Claude 订阅额度 API 或解析 CLI 输出，定时刷新入快照）；② **面板位置＝会话头部 `head-sub` 行右端**加额度微条（复用 ctx 水位条视觉语言＋宽度档），80% 起染警告色；③ 80%/100% 两阈值进 DEV-43 告警通道（80%=waiting 橙系「需要你看」，100% 断服=error 红——严守词表纪律④「红只给错误」，断服是真错误态合规）。设置→通用加开关与阈值配置。
- **成本/风险**：**S-M**。风险：额度 API 稳定性/多 provider 归一；刷新频率别打爆 API（对齐 patrol 节拍思路）。
- **合并面**：无直接 ui-ledger 拖尾项；**直接解 DEV-66 额度纪律痛点**（2026-11-29 凌晨 5h 上限断服）。cc-widget v2（DEV-63/64/65 额度悬浮球线）已有额度取数先例，取数逻辑可共享不重复造。

### W2-2 浅色档对比专项标定＋衍生色 lint（U4 残差）

- **来源做法**：orca 全局 color-mix 规则保新 tint 亮暗自动同步（成文 color styleguide）；t3 极简两色生成全套 token。
- **我们的改法**：① tokens.css 亮档全 token × 各底面对比度一次审计（目标值分档：正文 ≥4.5:1、辅助 ≥3:1），修到达标并留锚；② 补「衍生色必须 color-mix 自语义 token」lint（B1② 军规的机器化延伸，@supports 化后基础已在）；③ 顺带件两枚：expo 状态色值锚测试（ui-ledger §9 新发现：theme.ts 与 web tokens 同相断言）＋s0-general 区块标题层级观感（§7.1 待后续批）。
- **成本/风险**：**S-M**。风险：全局 token 改动触双主题回归（test:fc/blankset 锚在，可控）。
- **合并面**：P1-4（已修但家族反复）、P3-1 浅色半项、s0-general——三处同根「浅色弱家族」一次收口。

### W2-3 搜索即创建（I1）

- **来源做法**：orca Cmd-J palette 查无结果时输入文本变「Create worktree」行（**本波 bundle 实证**：`WorktreeJumpPalette` 组件空态文案族 `Create worktree from <query>`）。
- **我们的改法**：会话列表 `.search-wrap` 过滤结果为空时，列表区落一行「用 “<query>” 新建托管会话」——点击即开 create-pop 且 prompt 预填 query（`session-domain.js:4961` 现有弹层复用，`data-create-field='prompt'` 既有预填通道 `:4930`）。移动台同口径。
- **成本/风险**：**S**，纯端上面零数据链路。风险：空态判定与筛选档交互（筛选开+搜索空时给不给创建行——建议给，query 即意图）。
- **合并面**：无冲突；高频动作步数 2→1。

### W2-4 回合耗时头（I3 终态件）

- **来源做法**：t3 会话时间线「Worked for 2m 14s」可折叠活动头（官方口径）。
- **我们的改法**：消息时间线回合收口处（用户消息与下一条用户消息之间的 assistant 段落边界）插可折叠单行头「回合 N · 2m 14s · 收口态」——数据源 `turn_started_at`/`duration_ms` 均已在 MERGE_KEYS（`session-domain.js:930`）；折叠态默认一行，展开可看本回合工具数/输出物计数（数据已在 `todos`/`artifacts` 键）。
- **成本/风险**：**S**。风险：时间线渲染插行对滚动性能的影响（条目虚拟化在即无碍）；默认折叠别抢视觉（对齐 P3-1 密度痛点方向——收纳不添乱）。
- **合并面**：**P3-1 信息密度专项**（会话头部水位点串拆行/收纳）同域可并一批做。

### W2-5 `/cc-deck-doctor` 自诊＋流程对照文档（F8＋I2）

- **来源做法**：t3 `npx t3 triage` 拉起 agent 对本地日志和版本号自诊产品故障；multica 契约文档「Incorrect to correct」体例。
- **我们的改法**：① `relay/scripts/` 加 doctor 入口：聚合 embedded-relay.log 尾＋VERSION＋四落点版本一致性（version.mjs --check 既有）＋健康三查（relay 活/sidecar 起/依赖 ABI 对——直击 DL-P0-1 换装杀 relay 家族的排查痛点），拼成 prompt 喂本机 Claude 会话出诊断；② 同批在 CONTRIBUTING.md 增「错误→正确」对照节：把 §7.1 两类流程偏差（注释伪叙事/越线）＋DEV-45 教训（派单前先对账 dev 现状）写成对照样例。
- **成本/风险**：**S**，dogfooding 自洽。风险：无（只读聚合＋文档）。
- **合并面**：DL-P0-1 证据链痛点；DEV-67 出包链自检同向不同文件面，可并行。

### W2-6 审查回执结构化四段式（T5 最小版）

- **来源做法**：orca Annotate AI Diff 行级评论攒批一键回传（官方理由：批量保反馈一致性）；Vibe Kanban 行内评论直回 agent。
- **我们的改法**：审查回执模板定结构化四段式——`文件:行号:问题:建议` 逐条成行（回执 markdown 内 fenced block 或表格）；relay/派单链（dispatch→harvest 收口）解析该块生成返修指令注入对应会话（走既有注入通道）。审查→返修的映射从「人读自由文本」变「机械可解析」。
- **成本/风险**：**S-M**。风险：模板约束力（审查者不按格式写时降级为原文注入，不阻断）；与 review-gate 钩子的回执路径对齐。
- **合并面**：R4 看板卡终态「审查单返修单卡终态缺口」同域先行一步；完整 diff 行级 UI 仍列 S3 不动。

### W2-7 主题偏好全端同步（D4）

- **来源做法**：t3 Environment themes——server 端发布主题一键切所有已连客户端（官方口径）。
- **我们的改法**：relay settings 增主题偏好键（web/mobile/expo 接入/设置变更时上报＋快照下发同步）；设置→外观改主题时提示「已同步到已连接端」。注意与「app 内深色档不随系统翻转」的既有行为（ui-ledger §8）边界——同步的是**用户显式选择**，不是跟随系统。
- **成本/风险**：**S**。风险：各端主题应用时机（接入首帧闪烁——先读快照再渲染可避）。
- **合并面**：无冲突；「一端操作三端同步」叙事补全主题这最后一角。

### 候补第 8 位：F6 首启自检＋存量会话只读扫描（M）

装机叙事最响（直击 R15「装机后服务未起」家族），但依赖装机链形态——**建议 DEV-67（latest-test.json 清单收进出包链）收口后再定形**：若出包链自检位立住了，首启自检挂同一套健康检查即可少造一半。暂列候补不占名额。

### 明确不进第二波（防巡检误排）

F3（PR watch，依赖外部事实源基建）、D3（Live Activity/手表 Tiles，原生依赖重）、F5（checkpoint，暂不借维持）、I4 残差（A-4 备案，低优先）、U2 件2/U3 折叠组（用户三次否决，见 §1 改判）。

---

## 3. 任务三：面板样式对标卡（orca 生产 bundle 实测 vs cc-deck 现状）

> 面域：会话卡／看板／侧栏／composer。orca 数值全部出自本机 v1.4.266 渲染层 bundle 实读（Tailwind 类＋CSS token，**非截屏非文档**）；cc-deck 数值出自 `web-console/css/{base,tokens}.css` 与 `session-domain.js` 实读（dev `276e06e5`）。t3 仅官方口径无数值，单列不混标。

### 3.1 密度与字阶

| 维度 | orca（bundle 实读） | cc-deck（代码实读） | 差距判断 |
|---|---|---|---|
| 行/卡内边距 | 行 `px-2 py-1.5`（8/6px），紧凑行 `px-1.5 py-1.5`；看板 sheet 内 `px-2.5 py-2` | `.queue-card` `padding:7px 10px`；密度三档 `--srow-pad-block` 6/10/13px（base.css:2837-2839） | 同量级；我们有密度档是优势（orca 无用户档） |
| 标题/副题字阶 | 标题 `text-[12px] font-medium leading-4`，副题 `text-[11px] leading-4 text-muted-foreground`，计数 `text-[10px] tabular-nums`，侧栏条目 `text-[13px] tracking-tight` | 标题 `--srow-name-size` 14/15/16px（650 字重，行高 18px），副题 `--srow-sub-size` 11/11.5/12.5px（行高 16px），徽章 10/10.5/11.5px | **orca 字阶更紧（12/11/10）且靠「字重＋色」分层，不靠字号差**；我们 15 vs 11.5 的字号差大、行高 18/16 更松——同屏信息量我们约少 1/3 |
| 行内元素噪音 | 侧栏/看板行内基本只有「标题＋右缘计数」，操作全收 hover/右键 | `.srow-r1` 同排常驻：图钉（恒占 18px）＋时间＋⋯＋删除四钮（session-domain.js:1502） | **最值钱差距①**：我们标题行有效宽度被四钮挤压（P3-1 密度痛点的另一半根因） |

### 3.2 色彩语义

| 维度 | orca | cc-deck | 差距判断 |
|---|---|---|---|
| 中性面 | 全中性灰阶：侧栏面 `--worktree-sidebar` 亮 `#f5f5f5`/暗 `#2a2a2a`，前景 `#0a0a0a`/`#f0f0f0`，**侧栏族独立于主面防外溢**（bundle token 实读） | 暗面蓝调三列梯度（`--surface1 #0B1220`→`--surface2 #131F31`，#201 用户定版） | 蓝调是定版品牌语言**不劝改**；「侧栏独立色族防外溢」的隔离手法可记档备用 |
| 层级手法 | **单 fg token＋多档 alpha**：`foreground/55` `/60` `/70`、hover `foreground/8`——一层 token 派生全层级 | 近义灰 token 多个（`--dim`/`--faint`/`--card-sub #A9B6C9`/`#808080`…）各自定义 | **可借手法**：alpha 派生减少近义 token 面积（亮暗自动同步红利）——但 B1② 改动面大，列观察项不急 |
| 状态色 | 看板计数点三相：working `bg-yellow-500`/done `bg-emerald-500`/idle `bg-neutral-500/50`，attention 用图标非色点 | 六态词汇表（DEV-40 已立）：黄/橙/绿/红/灰＋tint 纪律 | **我们更完备**（六态 vs 三相＋成文词表）——此面不借人，反向是强项 |
| 边框 | 中性＋alpha：`border-border/55`、暗 `#ffffff12`；sheet 分隔=inset 1px | `--card-border` 蓝 `rgba(71,101,132,.48)`；亮 `#E0E0E0` | 量级相近；alpha 边框在密集列表更安静（微差） |

### 3.3 卡面层级与浮起语言

| 维度 | orca | cc-deck | 差距判断 |
|---|---|---|---|
| 卡浮起 | 行面基本无影：hover=8% alpha 染（无位移无影变）；拖拽预览才 `inset 1px ring＋10px 24px foreground/12`；sheet 动效 `cubic-bezier(.16,1,.3,1) .3s` | 会话列表已平色化（#193 微信定版：hover=`--q-row-hov` 无位移无影，base.css:2852）；**残差**：`mobile-card:hover` 仍有 `translateY(-1px)＋shadow-hover`（:2672）、通用 `.queue-card:hover`（team 面用，:609）仍是三联动 | **最值钱差距②**：平色语言在会话列表收过一轮，mobile/team 卡没跟上——同产品两套卡浮起语言 |
| 半径 | `rounded-md` 6px 一档走天下 | `--radius` 10/7/14 三档 | orca 更锐；我们三档有体系，中性 |
| 数字排版 | 计数/时间全 `tabular-nums` | 仅 `mobile-summary b` 等零星 tabular | **最值钱差距③（最便宜）**：计数/时间戳未统一 tabular-nums，列表刷新时数字抖动 |
| 看板 | 四桶 attention/working/done/idle，counts>0 才显示、idle 藏设置后；卡三段 header/preview/footer | 团队看板六泳道＋五段比例条＋图例行（P2-10 已在位） | 结构同代；我们泳道更细（v8 编制需要），不照搬四桶 |

### 3.4 t3 面板（官方口径，无数值——仅记两条可借叙事）

- **Composer 一条杠**：模型/力度/权限/workspace/分支全在一栏＋placeholder 自带语法提示（`@ files, $ skills, / commands`）——placeholder 即引导的做法比我们的 placeholder 纯文案强，可在 composer placeholder 上加一行语法提示（S- 成本，未入选本波，记档）。
- **动效默认 0ms**：t3 把「动效关」作为默认档——印证我们 #193 平色化方向，不新增动作。

### 3.5 样式专项件（挑 4 处最值钱差距，入第二波排产）

| # | 专项 | 改法（组件级） | 成本 | 前置/风险 |
|---|---|---|---|---|
| **S-1 会话卡标题行降噪** | 对标 orca「行内只有标题＋计数」 | `.srow-r1` 四钮让位：时间戳降档到 r2 尾（或 hover 才显）；⋯/删除收进 hover 浮层；图钉保持恒占位（1123 误触 P0 刚修，不动它的占位语义只动视觉重量） | S-M | **需用户过目**——用户对列表区有 #193/#201 多轮定版，先出对照截图再动 |
| **S-2 mobile/team 卡平色收尾** | 对标会话列表已落的 #193 口径 | `mobile-card:hover` 与通用 `.queue-card:hover`（team 面消费）对齐平色：去 translateY、影减档为 1px 线或 quiet hover 染 | S | 低风险——同产品内对齐既有定版，不是新语言 |
| **S-3 tabular-nums 全局收口** | 对标 orca 计数全 tabular | 计数/时间戳类（srow-time、nrow-time、board 计数、work-sec、额度条数字）统一 `font-variant-numeric: tabular-nums`（token 或 utility 一行） | **S-** | 无风险纯增益，最适合随任意 UI 批顺手带走 |
| **S-4 浅色档对比标定** | （与 W2-2 同件，样式视角并入） | 见 W2-2 | S-M | 见 W2-2 |

（第五候选「alpha 派生层级」记观察项不立项：收益真实但 B1② 改动面大，等下一次 tokens.css 大动时顺势做。）

---

## 4. 排产建议（给 leader／巡检）

- **批 A（纯 S 快赢，一个 fixer 批次可带走）**：W2-3 搜索即创建 ＋ W2-4 回合耗时头 ＋ W2-7 主题同步 ＋ S-3 tabular-nums ＋ W2-5 doctor/文档。同文件面几乎零交叠（分属 session-domain 渲染/时间线/settings/scripts）。
- **批 B（用户可感 S-M）**：W2-1 用量池化（头牌，relay+双端）＋ W2-2 浅色标定（tokens.css 全局——**宜独占窗口**，与任何 UI 单冲突面大，排期错峰）。
- **批 C（流程件）**：W2-6 审查回执四段式（与 dispatch/harvest 链对齐，单独一单）。
- **样式专项**：S-2/S-3 随批 A/B 顺手；**S-1 必须先出对照截图过用户再动**（列表区定版密集）。
- **冲突面警示**：DEV-67 在改 `release-test.sh` 出包链——W2 各件不触该文件可并行；W2-2 触 tokens.css 全局，排期上避开一切 UI 在途单。
- **验收口径提醒**：W2-1/W2-3/W2-4 为 L2 web UI 项——按仓库核验分级硬规则须真机/截图对照；W2-7 跨端项（L4）未真机验证不得标 completed。

## 5. 本卡局限（如实）

1. orca 证据为**生产 bundle 静态实读**（Tailwind 类/token 真值），非运行时截屏——布局实感（留白节奏/视觉重量）仍缺像素级截图佐证；GUI 实启本波未做（cua 快照超时前科＋纸面单预算，如 leader 需要截图取证可另派）。
2. t3 全部为官方 docs 口径（DEV-37 §9-2 未变），§3.4 两件无数值。
3. multica 桌面 UI 仍以契约文档为证（§9-1 未变）。
4. 23 条对账的「落地」判定以 dev `276e06e5` 为基线；DEV-52/62/67 在途，收口后本卡 §1 对应行需巡检顺手刷新。
