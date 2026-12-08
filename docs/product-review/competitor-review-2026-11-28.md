# 竞品借鉴调研报告（multica / orca / t3 code 等）——选择性借鉴清单

> DEV-37 · 2026-11-28 · 调研席 deck-research · 供 deck-pm 审视与 Stage 2 落地拆单
> 用户指令源：2026-11-28「这个产品的有些功能或者 ui 界面或者操作逻辑，可以适当的选择性借鉴一下 multica、orca、t3 code 等类似软件」
> 口径补充（2026-11-28 01:54，leader 转达）：cc-deck 为个人开源项目且**已支持跨设备**（relay 多端骨干+expo 手机端+web-console+手表）——三张表统一加「多端/跨设备协同」轴，借鉴清单单列跨设备体验组（§6.D），对照基准=「比 cc-deck 现状强在哪」。

---

## 0. 调研口径与证据等级

| 产品 | 认定 | 证据面 | 等级 |
|---|---|---|---|
| **multica** | 本机桌面 app + CLI v0.6.2（Go，daemon 架构），多智能体任务平台 | 本机实跑：CLI 全量 help、平台契约文档（8 域 reference）、agent/daemon 实态、本人即运行在其 runtime 内 | **A（实跑）**；桌面 UI 截屏未获取（cua 快照超时，见 §9） |
| **orca** | Orca — The Agent Development Environment，Stably AI（YC W22），`stablyai/orca`，MIT，143k★ | 本机实装 `/Applications/Orca.app`（com.stablyai.orca v1.4.266，bundle 内含 Computer Use 子 app + agent-browser 二进制）+ 官网 orca.dev + GitHub 全量 docs（61 篇）浅克隆 | **A（本机实装 + 官方文档）**；未实跑 GUI |
| **t3 code** | T3 Code（Orchestrator V2），T3 Tools, Inc.（Theo Browne），`pingdotgg/t3code`，MIT，82k★ | 官网 t3.codes + GitHub 40+ 篇 docs + 两篇第三方深度评测（2026-11-25） | **B（官方文档 + 评测，未实跑）** |
| 生态浅扫 | Vibe Kanban（28.8k★）/ opcode 原 Claudia（22.5k★，同 Tauri 栈）/ Conductor（闭源，已并入 Meta） | GitHub 实测 star/提交时间 + 官网/changelog | **C（浅层画像）** |

同名排查记录：orca 排除 Orca Slicer（3D 打印）/ GNOME Orca（读屏器）/ Plotly orca；t3 排除 T3 Stack（create-t3-app，同主人不同产品）。均认定无歧义。

---

## 1. cc-deck 现状基线（对照锚）

借鉴判定全部对照以下实态（v0.7.1-test.35）：

- **定位**：个人单机多会话驾驶舱——手机/网页/桌面/手表四端遥控本机 Claude Code 会话：远程审批、断线恢复、上下文水位、输出物归集（README）。
- **多端现状（§6.D 对照基准）**：跨设备是已有能力面——relay 多端骨干 + expo 手机端（Android）+ web-console/PWA + 桌面端 + Wear OS 手表；README 成文「四端一致……一端操作三端同步」，能力矩阵含手表轻震直达/任务清单同步；任务完成主动推手机（App 通知+`/api/notify` 任意脚本可推，Android 专属；iOS 暂为页面内提醒，Web Push 在 Roadmap）。跨设备条目的借鉴判定一律=「比这套现状强在哪」，不从零抄功能。
- **在途大件**：矩阵式团队模式（v8-team-matrix 设计定稿）——Leader 分诊立项、编制+git worktree+任务板、记忆三层、经验回流。
- **已知系统性根因簇**（defect-ledger §六，借鉴的主要靶子）：
  1. **防线建了没通电**——boardrecon 对账上线即 observe 干跑、patrol 全红 3.5 天零人工告警、PM streak 告警投进只有 relay 活着才可见的面板、feedback-ledger 建而不用（~122 个 test 版本零入账）；
  2. **修现象不修注册面**——空闲跳序四刀每刀拔一个写手、引擎每批修一个词表。
- **UI 实况**（ui-ledger）：会话 4 tab / 团队 5 tab（看板六泳道）/ 设置 6 子页；四态徽标（运行/等待/出错/完成）；已知拖尾——徽标三风格并存（P2-3）、chip 三套混用（P2-7）、会话头部信息密度高（P3-1）、浅色档对比弱家族。
- **流程机制**：审查闸口（review-gate 钩子拦完成）、验收单（23 张 pending 仅 1 回流，机制与用户行为错配）、/acceptance /release /dispatch /harvest 命令族。

---

## 2. multica（本机实跑）

**一句话画像**：多机多智能体的「任务操作系统」——issue 板为单一事实源，agent 定义绑定到具体机器 runtime，status 变更是服务端副作用，唤醒（wakeup）是一等公民，人只在被点名时进场。

### 2.1 功能面

| 维度 | 做法（实跑证据） |
|---|---|
| 核心模型 | workspace → issue（含 parent/stage 子任务树）→ agent（绑定 runtime=具体机器，`max_concurrent_tasks`、permission_mode、custom env/secrets、MCP config、skills 绑定）；本机 `multica agent list` 实见 home-mac 等 agent 绑定 runtime + 并发上限 |
| 编排 | **squad**（leader 路由对象）：派单/mention/autopilot 全部路由到 leader，不自动 fan-out；leader briefing 注入 roster（含各成员 skills 清单，按能力派单）；`squad activity` 记录 leader 每次评估决策 |
| 任务/审查流 | status 即副作用：`in_review` 是交付验收态、`done` 唤醒父单、`backlog` 停机坪；PR 按 key 自动挂链（title/branch/closing keyword），`issue pull-requests` 返回链接表+CI 快照（checks_conclusion） |
| **唤醒体系**（最差异化） | `issue wakeup` 四类：**事件**（task.completed/comment.created…带 actor 过滤）、**条件**（`--until-status/--until-pr checks|merged|conflicts/--until-children-done/--until-issue/--until-property`——平台每 ~30s 替你验事实，成立才唤醒）、**定时**（at/every/cron+timezone）、check-in（定时巡检无事可报则 `wakeup checkin` 静默收场不发评论）；自带 runaway 保护（loop 三连暂停/rate 12 跑每小时）与 `--expires-in` 兜底 |
| 回归闭环 | 失败任务自动回滚 issue 到 todo；wakeup 自触发保护（自己的评论/变更不唤醒自己）；stage barrier 关闭时唤醒父单 assignee 并列明下一 stage |
| 通知 | issue 评论即唯一回执通道；mention 是带副作用的派发（agent mention 入队新 run）；跨端（桌面 app/CLI/web）看同一板 |
| **多端/跨设备协同** | 官方口径：跨端（桌面 app/CLI/web）看同一板；agent 绑定 runtime（=具体机器）天然多机；wakeup 规则/issue 状态存服务端——**设备离线不失效，多端只是视图**。实际做到（A 级实证）：本机 CLI+daemon+桌面工作区同板实时（本调研即跑在其 runtime 内）；`agent list` 实见跨机绑定（home-mac=家里 Mac mini / 公司 Win 各绑各的 runtime，同一板派单）；web 端未实测（如实）。 |

### 2.2 UI 面（据平台契约文档，截屏未获取）

| 维度 | 做法 |
|---|---|
| 布局骨架 | issue 板（状态列）+ issue 详情页（描述/评论线程/侧栏）；侧栏承载 wakeup 规则、自定义属性、PR 链接——「配置长在单据上」 |
| 评论系统 | 线程化（root+reply）、已解决线程折叠、`--since` 增量读；图表以 fenced html/mermaid **就地渲染**（带 Preview/Source 切换与标题栏，>480px 折叠「Show all」），附件一律卡片化进查看器 |
| 主题 | 双主题 CSS 变量体系（--background/--foreground/--muted/--chart-1..5/--font-sans），内嵌 HTML 可选跟随宿主主题 |
| 状态可视化 | 状态列即工作流（七值 lifecycle 类别 + 自定义状态）；timeline 视图记录全部动作审计 |
| **多端/跨设备协同** | 同一份 board/issue 数据全端同构：状态列/评论线程/侧栏（wakeup 规则、PR 链接、自定义属性）长在单据上，换端不丢配置；主题 CSS 变量体系全端一套。证据等级：契约文档级（截屏未获取，§9-1）。 |

### 2.3 操作逻辑

| 维度 | 做法 |
|---|---|
| 上手 | `multica setup`（CLI 鉴权+起 daemon）→ 建 agent（绑机器）→ 派 issue；agent 侧零安装感知（runtime 注入完整工作流 brief + 平台 skill） |
| 常用操作 | 全 CLI 可达且 `--output json` 结构化；评论读法有军规（先 roots scan 再 expand，防一次拉爆） |
| 失败态 | 每个机制配「为什么没发生」的排障路径（autopilot 六步排查链、wakeup last_error 自动重试、PR 挂不上先查集成侧再考虑改标题）；写入前「先读后写」不变量 |
| 引导 | 契约文档把「错误→正确」对照写成文档节（Incorrect to correct）——把常犯错误编进产品文档 |
| **多端/跨设备协同** | CLI 全量可达且 `--output json` 结构化=任何终端/脚本等价入口；评论/mention/审批操作面跨端同权（手机上派单与桌面等价）。实证：CLI 实跑；移动端操作未实测（如实）。 |

---

## 3. orca（Stably AI）

**一句话画像**：跑 agent 舰队的桌面 ADE——每任务一个 git worktree + 一个 CLI agent 并排并行，结构化编排层（Run/Task/Dispatch）事件驱动唤醒，「worktree 即沙箱」全自主跑法人只在 Needs you 时介入。

### 3.1 功能面

| 维度 | 做法（来源：orca.dev docs + 本机 bundle） |
|---|---|
| 核心模型 | project → worktree（每任务一个，独立分支/文件/agent）→ 会话（Chat UI 或裸终端可互换）；35+ CLI agent 支持（含 ZCode/GLM）；host 分组（Local/SSH/Remote Server） |
| 编排 | coordinator 模式（实验）：**Run**（durable 命名空间+收件箱）/ **Task**（状态机 pending→ready→dispatched→completed/failed/blocked）/ **Dispatch**（一次派发尝试）/ **Message**（status/dispatch/worker_done/escalation/question/heartbeat）/ **Decision gate**（阻塞式提问，首答定局，改判报 answer_conflict） |
| **事件驱动唤醒** | 「After starting workers, end your turn. Orca wakes the coordinator when a worker reports, asks, or stops.」——派完即睡，回报唤醒，零轮询 |
| worker 契约 | `worker_done` 恰好一次且必带 taskId+dispatchId（防陈旧重试错配）；`failed`（没法完成）与 `succeeded`（完成了哪怕有 bug，发现写 body）语义切分；`worker-stop` 要进程死亡证明否则 `stop_unknown` 退出 1；circuit breaker |
| 审查流 | **Annotate AI Diff**：行级 Markdown 评论 → 批量 **Send to agent** 一轮回传（官方理由：逐条发会让 agent 来回摆，批量保反馈一致性）；评论跨编辑跟随 diff 位移，未 resolve 自动进下一批；failing checks 与 PR review comments 回传 agent 修 |
| 通知闭环 | 四层：OSC title 序列+hooks 检测 working→idle 迁移→系统通知（「知道 agent 是真完成还是暂停」）→ header bell + Dock 徽标 + **Agents feed**（跨 worktree 线程化时间流，running 置顶）→ escalation 进「Needs you」琥珀队列 → 手机推送 |
| 其他 | Automations（cron/RRULE+时区+`--precheck` 前置检查，失败记 skipped_precheck 不静默吞）；Bots（Slack/Linear/GitHub 接活）；Usage 追踪 8 家含 GLM Coding Plan，80% 警告 chip；`orca serve` 常驻（合盖续跑） |
| **多端/跨设备协同** | 官方口径：host 分组（Local/SSH/Remote Server）单 app 管多机；needs-you/escalation 手机推送；`orca serve` 常驻后台（合盖续跑，桌面壳退场任务不断）；六态 glyph 官方明示全端（含手机）一致。实际做到：本机实装 bundle 验证存在（v1.4.266）+docs 61 篇成文；**GUI 未实跑——多机/推送的实际成熟度未实证**（如实，§9-3）。 |

### 3.2 UI 面

| 维度 | 做法 |
|---|---|
| 布局 | 左 sidebar（project→worktree 树，host 分组，**Sleeping workspaces 默认隐藏**但每项目强制保留入口）→ tab 条（+ 号是 omnibox 一框搜 tabs/files/URLs/agents）→ **pane 分屏系统**（拖到边缘分屏可嵌套，**pinned boundaries** 边界钉死不随窗口缩放漂移，按 worktree 持久化）→ 右侧会话历史 → 状态栏（用量/账号/host） |
| 信息密度 | Sleeping 隐藏让位活跃任务；jump palette 空查询排序 **needs-you 优先→done→idle**（「list stays actionable」）；feed 条目带响应预览不开会话即可扫读；See more 每次放 20 条 |
| **状态可视化** | **六态 glyph 全 UI 统一**（tab/sidebar 行/看板卡/手机端一致）：Spinner=working｜琥珀?=等你｜祖母绿点=done｜红点=blocked｜灰点=idle｜无=纯 shell；看板卡 **「tint means look here」**——Needs You 染琥珀、Done 染绿、其余中性，染色只留给「需要你看」 |
| 主题 | 亮暗双主题+完整语义 token（surface/fg 成对、sidebar 家族独立防外溢、diff 三级 tint）；全局 color-mix 规则保新 tint 亮暗自动同步（styleguide/color.md 有成文规范） |
| 看板 | Agent Dashboard 四列 **Needs You / Working / Done / Idle**（Idle 默认隐藏齿轮开）；卡片三段 header/preview/footer（含 PR review 态）；subagent 在父卡下展开子行 |
| **多端/跨设备协同** | 状态语言跨端一致是**成文规范**：六态 glyph 在 tab/看板/手机端一套到底；styleguide/color.md 的 color-mix 规则保新 tint 亮暗/跨端自动同步。实际：规范文档实读；像素级跨端一致性未实测。 |

### 3.3 操作逻辑

| 维度 | 做法 |
|---|---|
| 上手 | 官方自称 first-session 是「docs 里最重要的一页」：五分钟 Add Repo→+ 建 worktree→选 agent→复制同一 prompt 三 worktree 赛马→Cmd-J 跳转→diff→Annotate→ship；**docs 内置「从 Conductor 迁移」专页**（竞品迁移做成获客渠道） |
| 快捷键 | **Cmd-J Jump Palette**：跨 worktree/host/tab 一框跳，能按 PR 标题/#123 匹配，**查无结果时输入文本变成「Create worktree」行——搜索即创建**；Cmd-P 文件；全键位可改落 ~/.orca/keybindings.json |
| 失败态 | Troubleshooting 按症状给可执行动作；失败态就地呈现（in-tab 错误+Retry）；**orchestration 每个不确定态都退出非零并附恢复动作**（「inspect worker-show before acting again」）；automation precheck 失败进 run history 不静默 |
| **多端/跨设备协同** | Cmd-J palette 按 host/worktree 跨机跳转——多机在操作面是一等公民；手机推送→回 app 的接续路径 docs 未见细述（**未获取到**）。 |

---

## 4. t3 code（T3 Tools / Theo Browne）

**一句话画像**：「coding agents 的开源控制平面」——单 Electron server 拥有 provider 进程/Git/checkpoint/durable state，四端客户端遥控，「线程=收件箱」心智，事件溯源内核（command→event→projection 单事务提交），把「掉帧当 bug」。

### 4.1 功能面

| 维度 | 做法 |
|---|---|
| 核心模型 | Environment（机器）→ Project → Workspace（主 checkout 或 worktree）→ Thread（持久任务会话）→ Turn（一次交互+checkpoint）；10 provider + ACP Registry |
| 编排 | **T3 派遣子代理**：agent 调 `delegate_task` 可指定另一 provider/模型、独立 worktree、甚至另一台链路上的机器；子代理有自己 composer，**审批卡片浮到父线程**，全部完成后父线程自动唤醒收结果；`@opus:opencode` 语法指名委派模型 |
| 内核 | **Orchestrator V2 事件溯源**：command→event→projection 单事务提交，EffectWorker 事后执行副作用——崩溃恢复=重放 projection（docs/internals/01_architecture.md） |
| 审查流 | 每 turn 隐式 Git checkpoint，任意历史消息 **「Edit from here」**（回文件+对话/只回对话）；内置 Git/PR 全流程（diff 审查、一键 commit/push/PR、Issues 页、stacked PR、merge queue、viewed 双向同步）；**PR Review Guides**（agent 生成阅读顺序导览，重点决策标「Look closely」） |
| **PR Watch** | server 每 2 分钟轮询链接 PR：CI 失败/通过、收到 review/评论、merge conflict → **唤醒线程**；检查期间线程停 Working 区不自动 settle |
| 通知闭环 | 手机推送（iOS **Live Activity**/Android 常驻进度条）必须走 T3 Connect；Snooze 线程后台照跑、遇审批/提问/报错**提前弹回**；7 天不活跃或 PR merge 后自动 settle；webhook 离线缓冲 24h |
| 换轨 | portable handoff：默认 16000 token 预算历史切片，新 agent 可用 thread-reading 工具按需回取被省略的旧 turn；同 prompt 多模型 shift 点选即 fork 多线程多 worktree |
| **多端/跨设备协同** | 官方口径：四端客户端遥控同一 server（provider 进程/Git/checkpoint/durable state 均在 server，客户端轻）；手机推送走 T3 Connect（iOS Live Activity/Android 常驻进度条）；webhook 离线缓冲 24h 弱网兜底。实际做到：B 级证据（docs+两篇第三方评测，评测实跑印证移动端存在）；四端逐端能力清单与 Live Activity 实效**未实测**（如实，§9-2）。 |

### 4.2 UI 面

| 维度 | 做法 |
|---|---|
| 布局 | 桌面三栏：左=搜索+过滤器+**线程收件箱**（项目色徽标/分支 chip/状态徽标/相对时间/provider 图标；底部折叠 Settled 区）｜中=会话时间线（「Worked for 2m 14s」可折叠活动头、diff 卡片带文件树）｜右=上下文面板（主机/分支/Commit-push-PR 一键/Changes 计数）；**Composer 一条杠**：模型/力度/权限/workspace/分支全在一栏，placeholder 自带语法提示（@ files, $ skills, / commands） |
| 信息密度 | **Working 区**（默认开）：正在跑/等子代理/等 PR 的未 pin 线程自动折叠进 Working 区，完成后自动回 Active 顶部；Settle/Snooze/Archive 三级 + 拖拽批量 settle；**动效默认 0ms**；Boring sidebar（按项目折叠分组）二选一 |
| 主题 | 每主题配 light/dark 两套并绑定；自定义主题调色板+导入 VS Code 主题+**Custom CSS**（data-slot 选择器）；**极简格式只要 canvas+accent 两色即生成全套 token**；Environment themes：server 端发布主题一键切所有已连客户端 |
| 状态可视化 | 线程行四态徽标+Working/Queued/Needs you 分区；Usage 页池化额度条+重置倒计时+均速线，线程详情可内嵌 Usage limits 与 Context window 实时条 |
| **多端/跨设备协同** | Environment themes：server 端发布主题**一键切所有已连客户端**（主题配置全端同步的官方做法）；移动端进度以 Live Activity/常驻通知承载（官方口径）。实际：未实测。 |

### 4.3 操作逻辑

| 维度 | 做法 |
|---|---|
| 上手 | Welcome 页**自动扫描已装 agent**（ready 排最上）；**自动导入存量会话**（扫 Claude Code/Codex 目录，近 30 天 ≥3 会话的仓库预勾选，best-effort 导入对话）——换栈成本刻意压零 |
| 快捷键 | **mod+K 全局搜索索引线程标题/项目/分支/prompt/最终回复**（「三周前的决策也能挖出来」）；拾取器系列 mod+shift+M/E/A/X/G/H；keybindings.json 全量重映射+when 条件 |
| 失败态 | **`npx t3 triage`：拉起 Claude/Codex 对着本地日志和版本号自己诊断产品故障**；workflow 失败代码步 5/20/80 分钟自动重试、agent 步 pause 待手动 Resume；配额重置自动恢复；push 强确认且无「always allow」 |
| **多端/跨设备协同** | portable handoff 是**跨 agent 换轨**而非跨设备接续（如实区分，勿混读）；跨设备接续语义=Snooze 后台照跑+审批/提问/报错**提前弹回**；弱网多端兜底=webhook 离线缓冲 24h。实际：未实跑。 |

---

## 5. 生态浅扫（3 个公认同类，C 级证据）

| 产品 | 一句话 | 对 cc-deck 最值得记的一个点 |
|---|---|---|
| **Vibe Kanban**（28.8k★，公司关停转社区维护，转全本地） | 编码 agent 的看板：kanban 派单→workspace 执行→diff 审查→PR 合并 | **行内 diff 评论直接回传 agent 形成反馈闭环**；商业模式淘汰后用户真正留下的是「全本地单机」形态——与 cc-deck 定位撞型，其交互模型参考价值最高 |
| **opcode**（原 Claudia，22.5k★，同 Tauri 栈，维护刚复活） | Claude Code 的桌面工具箱：直读 ~/.claude/projects 做会话浏览器 | **「会话即版本」checkpoint 时间线**（分支式 timeline、一键回滚、fork 会话）；同技术栈实现细节可参考，但需警惕其维护连续性（主分支曾空窗 11 个月） |
| **Conductor**（闭源，已并入 Meta，changelog 三天连发） | agent 编排 Mac app→云端 microVM 团队 | **形式化的委派/集成语义**：workspace=委派单元、branch/PR=集成单元（含 archive 生命周期）+**建议式下一步动作**（系统推荐下一个该点的按钮：Create PR→fix checks→merge）；每回合自动私有 Git ref checkpoint（不污染分支历史） |

横向判断（生态扫描 agent 结论，我认可）：**交互模型优先参考 Vibe Kanban，流程/状态语义参考 Conductor，工程实现细节参考 opcode**；Crystal 已死、Claude Squad 是终端形态，不作主参照。

---

## 6. 选择性借鉴清单

> 每条：来源+做法 → cc-deck 现状（台账引用）→ 价值 → 成本粗估（S/M/L，S≈1-2 天 / M≈3-7 天 / L≈>1 周）→ 建议。
> 分级理由锚定 defect-ledger 两大根因簇与 ui-ledger 拖尾项。
> **计数锚**：本章共 23 条——**借 13 / 改造着借 7 / 暂不借 2 / 不借 1**（U4「借方法不借形式」明确按改造着借计；§6.D 为 2026-11-28 01:54 口径补充新增的跨设备体验组）。

### 6.A 功能组

**F1. 条件唤醒（multica `--until-*` condition wakeup）——「平台替你验事实，事实成立才叫人」**
- 做法：唤醒规则存服务端，平台每 ~30s 检查谓词（status 到位/PR checks 完成/子单全关/另一单 done），成立才起 run；配 `--expires-in` 兜底与 runaway 保护。
- cc-deck 现状：**防线不通电根因簇的直接对照**——patrol 全红 3.5 天零触达（DL-P1-5）、验收单 23 张 pending 无人回流（DL-P1-3）、装机-验收断点靠人（DL-P2-5 F8）。cc-deck 的巡检/回归/待收全是「自己轮询自己看」，检测与触达同生死。
- 价值：**高**（把「检测→人看到」的最后一跳从被监控对象自身存活中解耦）。成本：**M**（relay 侧新增 wakeup 规则存储+谓词检查器+触发通道，走云桥/系统通知外发——外发通道本身是 DL-P1-5 建议项，可同批做）。
- 建议：**借**。S2 首选，与「patrol 外发升级」合并成一张单（同一通道两用）。

**F2. 派完即睡 + 回报唤醒（orca orchestration）**
- 做法：coordinator 派完 worker 即结束回合；worker `worker_done`/提问/停止才唤醒 coordinator；`worker_done` 恰好一次且带 taskId+dispatchId 防陈旧重试；`failed` 与 `succeeded` 语义切分。
- cc-deck 现状：PM 值守链 738 轮 duty 全 sleep 14 天（DL-P0-3）——值守=空转轮询的代价实锤；v8 团队矩阵已设计 Leader 派单，但「Leader 派完后干什么」未见成文语义。
- 价值：**高**（省 token/电/复杂度，且天然消除「值守空转」类故障形态）。成本：**M**（v8 编排层补 worker 回报事件源+唤醒路由；DISPATCHFIX 已落数据面真活性单源，可接）。
- 建议：**改造着借**——v8 落地时把「派完即睡、回报唤醒、done 带双 ID、failed/succeeded 分家」写进编排层语义，不做空转值守。

**F3. PR/外部事实 Watch 唤醒（t3 PR Watch + multica `--until-pr`）**
- 做法：t3 每 2 分钟轮询链接 PR，CI 失败/收到 review/冲突→唤醒对应线程，解决后回收件箱；multica 用服务端 condition 实现同语义。
- cc-deck 现状：发版广播单点丢失（F6）、transient 通知离线不补发（F5）、派单无定向追加通道（L-1024-3）——外部事实变化无人消费是家族缺口。
- 价值：**中高**。成本：**M**。
- 建议：**借**（作为 F1 的谓词族扩展：`until_pr_checks` / `until_issue_status` 等，同一 wakeup 基建复用）。

**F4. 行级 diff 评论批量回传（orca Annotate AI Diff + Vibe Kanban 行内评论）**
- 做法：审查者在 diff 上写行级 Markdown 评论，攒一批一键 Send to agent；评论跟随 diff 位移、未 resolve 自动进下一批；官方理由=批量保反馈一致性（逐条发 agent 来回摆）。
- cc-deck 现状：审查闸口已强制（review-gate），但回执形态是 `artifacts/review-*.md` 自由文本——审查发现→返修指令的映射靠人读；R4 看板卡终态 ≥6 现的「审查单返修单卡终态缺口」与此同域。
- 价值：**高**（审查闭环是 cc-deck 三大主链之一，现有形态信息损耗大）。成本：**L**（web-console 增 diff 行级评论 UI+批量化派发协议+评论锚点跟随；依赖 git diff 渲染基建）。
- 建议：**借但排后**——S2 先落 F1/F2（通电流），此件作 S3 候选；可先做最小版（审查回执模板结构化：文件:行号:问题:建议 四段式，relay 解析成会话注入指令）。

**F5. 每 turn 隐式 checkpoint + 任意点回退（t3 Edit from here / Conductor 私有 ref / opcode timeline）**
- 做法：每回合前自动存工作区快照（t3 git checkpoint；Conductor 私有 Git ref 不污染分支）；任意历史消息一键回退（回文件+对话/只回对话）。
- cc-deck 现状：会话断线原地恢复是王牌（权限模式镜像），但**没有「回到 20 分钟前那个 turn」**；恢复死循环 DL-P1-1 的「降级路径不自动走」也缺快照支点。
- 价值：**中**（驾驶舱定位下是增强项非主线）。成本：**L**（托管会话注入回合边界钩子+worktree 快照管理）。
- 建议：**暂不借**（列入 backlog 观望）：与「随身遥控」主线相关性弱，且 relay 侧欠账（P0 族）未清前不动大件。

**F6. 首启自动扫描 + 存量会话导入（t3 welcome 页）**
- 做法：首启扫描已装 agent（ready 排最上）+扫描 Claude Code 会话目录，近 30 天活跃仓库预勾选导入——换栈成本压零。
- cc-deck 现状：装法 A 新会话自动接入，但**已运行的会话要重开才接入**（README 明示）；装法 B 终端会话不自动接入（需另装插件）。「装机后服务未起」家族（R15 两现）说明首启体验是薄弱面。
- 价值：**中高**（获客/迁移第一印象）。成本：**M**（读 ~/.claude/projects 转录做只读导入，标注 best-effort）。
- 建议：**改造着借**：cc-deck 的接入模型是 hook 注入（比 t3 直读目录强——能注入能审批），不宜改架构；借的是「首启自检+存量扫描」的 onboarding 叙事：首启健康检查（relay 活/sidecar 起/依赖 ABI 对——直击 DL-P0-1 换装杀 relay 家族）+ 已有会话只读预览列表（提示重开接入）。

**F7. 用量池化 + 80% 警告（orca Usage / t3 Usage 页）**
- 做法：跨 provider 聚合剩余额度条+重置倒计时，80% 时 UI 警告 chip；t3 连线程详情内嵌实时条。
- cc-deck 现状：有上下文水位（ctx 百分比四级色条），**无账号额度面**；429 额度治理是备案项（L-1029-5/6）。
- 价值：**中**。成本：**S-M**（GLM/Claude 订阅额度查询 API 或解析 CLI 输出）。
- 建议：**借**（小件快赢）：水位条视觉语言复用到额度条，80% 阈值进通知链（复用 F1 通道）。

**F8. `triage` 自诊（t3：拉起 agent 对着本地日志诊断产品自身故障）**
- cc-deck 现状：排障靠 night-audit 台账+人工；embedded-relay.log 裸错无堆栈（DL-P0-1 证据链里的排查痛点）。
- 价值：**中**。成本：**S**（一个 `/cc-deck-doctor` 命令：聚合 relay 日志尾+版本+健康检查喂给本机 Claude 会话出诊断）。
- 建议：**借**（dogfooding 自洽，与 cc-deck 气质天然合）。

### 6.B UI 组

**U1. 六态 glyph 全端统一 +「tint means look here」染色纪律（orca）**
- 做法：六态 glyph（working/等你/done/blocked/idle/纯 shell）在 tab/列表/看板/手机端一套到底；看板卡只有 Needs you 染琥珀、Done 染绿，其余中性——**颜色只留给「需要你看」**。
- cc-deck 现状：四态徽标已有，但徽标三风格并存（P2-3，DEV-30 修半）、chip 三套混用（P2-7 维持现状留专项）、l02 侧栏运行徽章未随胶囊统一——状态可视化的「词汇表」不统一是台账实锤。
- 价值：**高**（低成本根治一类 P2 拖尾）。成本：**S**（定一页 glyph 规范+全局 token 化替换）。
- 建议：**借**：出一页「状态词汇表」设计规范（glyph 形×染色语义×出现位置矩阵），后续所有状态类 UI 过闸必查。

**U2. 收件箱心智 + Working 区自动折叠（t3）**
- 做法：侧栏=收件箱；正在跑/等外部的未 pin 线程自动折叠进 Working 区，完成自动回 Active 顶部；排序 needs-you 优先。
- cc-deck 现状：会话列表按更新时间排序（空闲跳序四现 saga R1 的战场——排序语义本身是痛点源头）；「哪些等你拍板」已有「等你拍板」胶囊但埋在卡面二级行。
- 价值：**高**（把列表从「哪些在跑」改叙为「哪些需要我」，直击信息密度 P3-1 与跳序痛点）。成本：**M**（排序权重改造+Working 折叠组+密度档联动）。
- 建议：**借**：会话列表加「等你优先」排序档（等待审批/提问的卡置顶+染琥珀），Working 折叠作为密度档扩展。**不动默认排序**（用户对现排序有肌肉记忆，R1 刚修完四现，别再翻地皮）。

**U3. Sleeping 隐藏 + 项目入口保留（orca sidebar）**
- cc-deck 现状：空闲会话自动置灰（阈值可配）——已是同类思想；但无「隐藏让位」。
- 价值：**中**。成本：**S**。
- 建议：**改造着借**：置灰之外加「闲置 N 小时收进折叠组」，列表尾一行汇总（count+展开）；比 orca 更保守（默认收起而非隐藏）。

**U4. 主题 token 纪律 + 极简两色生成（t3/orca）**
- 做法：t3 自定义主题只要 canvas+accent 两色即生成全套 token；orca 全局 color-mix 规则保 tint 亮暗自动同步，有成文 color styleguide。
- cc-deck 现状：tokens.css 349 行体系已在（B1② 双写军规 81 处恒等）；浅色档对比弱是反复出现的家族（P1-4/P3-1/s0-general）。
- 价值：**中**。成本：**S**（立 color-mix 同步规则+浅色档对比巡检脚本）。
- 建议：**借方法不借形式**（本章计法：按改造着借计）：给 tokens.css 加「衍生色必须 color-mix 自语义 token」的 lint（B1② 军规的机器化），浅色档对比做一次专项标定。

**U5. Composer 一条杠（t3）**
- cc-deck 现状：composer 底行已有胶囊群（模型/权限）+图标基线问题（P2-9 已查证几何齐）。
- 价值：**中低**。成本：**M**。建议：**暂不借**（现状已接近，收益边际）。

### 6.C 交互逻辑组

**I1. 搜索即创建（orca Cmd-J）**
- 做法：jump palette 查无结果时，输入文本变成「Create worktree」行；能按 PR 标题/#123 匹配。
- cc-deck 现状：全局搜索有（t 系列截图实证），搜索与「新建会话」是两个入口。
- 价值：**中高**（高频动作步数 2→1）。成本：**S**。
- 建议：**借**：会话搜索空结果时落一行「用“<query>”新建托管会话」（预填首条消息）。

**I2.「错误→正确」对照写进产品文档（multica 契约文档体例）**
- cc-deck 现状：文档体量大（docs/ 40+ 件）但错误示范罕见；worker 反复犯同类流程错（§7.1 注释伪叙事、越线两类流程偏差）。
- 价值：**中**（对 agent worker 的文档即提示词）。成本：**S**。
- 建议：**借**：派单模板/CONTRIBUTING 增「Incorrect to correct」节，把流程偏差高发点写成对照。

**I3. 每 turn 活动头「Worked for 2m 14s」可折叠（t3）**
- cc-deck 现状：过程/思考/工作区三胶囊已有（P1-4 是其浅色对比问题）；无耗时汇总头。
- 价值：**中**。成本：**S**。建议：**借**（回合边界+耗时是派单对账的天然凭据，与 duty 台账互补）。

**I4. 破坏性操作 5 秒 Undo（t3）+ 删除带撤销（cc-deck 已有网页版）**
- cc-deck 现状：网页删除带撤销已在；`--force` 类工具无备份覆盖是备案项（A-4）。
- 价值：**中低**。成本：**S**。建议：**借**（补齐桌面端+CLI 危险操作的 undo/备份语义，收编 A-4）。

### 6.D 跨设备体验组（2026-11-28 01:54 口径补充新增）

> 对照基准：cc-deck 跨设备是**已有能力面**（§1 多端现状：relay 多端骨干+expo 手机端+web-console+手表），本组判定一律问「比这套现状强在哪」，价值据此定档——不从零抄功能。
> 先亮 cc-deck 已领先的面：**断线原地恢复+远程按键审批**是四端能力的王牌，三同类均无同级物（orca/t3 是本地 IDE/控制平面形态；multica 走权限模式预设，非交互审批）——此面不借人。
> 多端横评一句话：**multica**=服务端权威状态、设备只是视图（A 级实证）；**orca**=多机管理+手机推送+合盖续跑的故事全在 docs（bundle 已验、GUI 未跑，成熟度未实证）；**t3**=四端+Live Activity+主题一键全端（官方口径+评测印证，未实测）。

**D1. 服务端权威状态 + 设备离线不失效（multica）**
- 做法：board 状态、wakeup 规则、PR 挂链全存服务端；任何端只是视图，端离线/换端不影响事实检查与触达（`agent list` 实证跨机 runtime 同板）。
- 比 cc-deck 现状强在哪：relay 骨干长在被监控本机上——机器睡眠/离机，检测与触达同死（「防线不通电」根因簇的跨设备形态）；multica 把「验事实」放在不依赖你任何端在线的地方。
- 判断：**改造着借**——cc-deck 已有自建云桥（Cloudflare/Node 双形态，N9 已论证不必换），把 wakeup 规则与谓词检查挂云桥侧即得同语义。成本：**并入 T1 实施口径，不另立件**（M）。

**D2. 触达分层：什么才配打断你（orca）**
- 做法：hooks 只在 working→idle **迁移**时发系统通知（防流水轰炸）；header bell/Dock 徽标/Agents feed 是不打断的扫读面；只有 escalation/Needs you 才推手机。
- 比 cc-deck 现状强在哪：cc-deck 已有推送通道（任务完成 App 通知+`/api/notify` 任意脚本可推，Android 专属），但「什么才配推手机」的**分级语义未见成文**——完成/告警/巡检全红是否同级触达，无规范。
- 判断：**改造着借**——出一页触达分级规范（复用 T4 词汇表：琥珀=推手机、绿=只进列表、红=全端强提醒），推送按级路由；iOS 锁屏推送缺口走既有 Roadmap（Web Push）。成本：**S-M**。

**D3. 进行中会话的 ambient 常驻呈现（t3 Live Activity）**
- 做法：iOS Live Activity/Android 常驻进度条——不开 app，锁屏/灵动岛上可见「正在跑/到哪了」。
- 比 cc-deck 现状强在哪：cc-deck 是「通知来了再看」（手表轻震直达）；Roadmap 已列「手表 Tiles（不开 App 直接看状态）」——t3 印证同方向并给形态参考：**进度常驻可瞥**，优于事件驱动通知。
- 判断：**改造着借**（与既有 Roadmap 同向，非新开方向）：expo 手机端「进行中会话常驻卡片」（Live Activity）+手表 Tiles，数据源=现成状态/水位流。成本：**S-M**（已列 §8 备选）。

**D4. 主题配置一次、全端生效（t3 Environment themes）**
- 做法：server 端发布主题，一键切所有已连客户端。
- 比 cc-deck 现状强在哪：cc-deck「一端操作三端同步」覆盖操作面，但主题偏好是否随端同步未见成文——换端各设一次的摩擦真实存在。
- 判断：**借**（小件快赢）：relay 存主题偏好、端接入即同步。成本：**S**。

**D5. 状态词汇表跨端一套（orca 六态 glyph 含手机端）**
- 做法：六态 glyph 官方明示 tab/看板/手机同一套，「tint means look here」跨端成立；color-mix 规则保新 tint 跨端亮暗自动同步。
- 比 cc-deck 现状强在哪：徽标三风格并存（P2-3）+chip 混用（P2-7）本就欠统一——桌面内尚无规范，手机/手表/web 与桌面是否同一套状态语言更无成文约束。
- 判断：**借**——并入 U1/T4 实施口径：状态词汇表规范**显式覆盖手机/手表/web 三端**，跨端一致性写进验收项。成本：随 T4（S），不另立件。

**D6. 多机/远端设备管理（orca host 分组 / multica runtime 绑定 / t3 Environment）**
- 做法：orca 单 app 管 Local/SSH/Remote 多机（host 分组）；multica agent 绑 runtime=机器（服务端身份体系）；t3 Environment 抽象机器。
- 与 cc-deck 现状关系：cc-deck 定位**个人单机**驾驶舱；v8 团队矩阵是同机多 agent 编排——多机管理超出当前产品半径，做进去就是第二个产品（同 N5 逻辑）。
- 判断：**不借（现阶段）**。若未来做多机，优先借 orca 的 host 分组心智（纯 UI 分组、不动架构）；不学 multica runtime 绑定（整套服务端身份体系，迁移 L 且与单机定位冲突）。

---

## 7. 「不借」清单（与定位不匹配，明确说不）

| # | 不借项 | 来源 | 理由 |
|---|---|---|---|
| N1 | 云端 microVM 沙盒团队 / 多人实时协作 | Conductor | cc-deck 卖点恰是「本机/局域网/自建桥，不经第三方」；上云方向与安全模型相悖 |
| N2 | 对外工单入口（Slack/Linear/Gmail Bots） | orca | 个人单机驾驶舱不做团队对外接活面；v8 团队模式是「对内编排」不是「对外接单」 |
| N3 | 企业件（managed policy/组策略、1Password 集成、guest links） | t3 | 单用户个人产品无组织管理诉求 |
| N4 | durable TypeScript Workflows 流水线 | t3 | 官方自标 Labs/beta；对个人驾驶舱过重，且与 v8 编排层重复投资 |
| N5 | Computer Use / Design Mode / 移动模拟器 / 内置浏览器串流 | orca | orca 是 ADE（开发环境），cc-deck 是驾驶舱（监控/审批/派单）——产品半径不同，做进去就是第二个产品 |
| N6 | SaaS 多租户成员权限体系（workspace 成员/owner/admin/协作者分级） | multica | cc-deck 单机单人，LAN token 即全部信任模型；引入分级权限=复杂度无收益 |
| N7 | 「零代理直读 ~/.claude」架构 | opcode | cc-deck 的 relay+hook 注入是远程审批/按键注入的能力根基，拆掉=自废武功；其会话浏览器形态可作为只读降级模式的参考，架构不借 |
| N8 | 35+/10+ provider 全家桶接入矩阵 | orca/t3 | cc-deck 引擎接入已是家族病高发区（R5 ≥5 批）；应收敛对版测试网（DL-P1-8 建议的 CI 冒烟），而不是扩面 |
| N9 | T3 Connect 式中心化云中继订阅 | t3 | cc-deck 已有云桥（可自建 Cloudflare/Node 双形态，端到端密文）且架构更优；不重复造 |
| N10 | 远程服务/组织级看板后端 | Vibe Kanban（反面教材） | 其远程服务随公司关停下线、被迫转全本地——验证了 cc-deck「本地优先+自建桥」路线的正确性，别走回头路 |

---

## 8. 高价值 Top5（S2 候选，提请 leader 拍板）

| # | 条目 | 来源+做法 | cc-deck 现状 | 价值 | 成本 |
|---|---|---|---|---|---|
| **T1** | **条件唤醒基建**（F1+F3+D1 合并） | multica：`--until-status/--until-pr/--until-children-done` 服务端谓词检查+事实成立才唤醒+expires 兜底；D1 口径：规则挂云桥侧、端离线不失效 | 防线不通电根因簇（patrol 只见不报/验收单死账/装机断点靠人）；检测与触达同生死 | **高** | **M**（relay 侧 wakeup 存储+谓词器+外发通道，与 DL-P1-5 建议项同批） |
| **T2** | **派完即睡+回报唤醒编排语义**（F2） | orca：worker_done 恰好一次带双 ID、failed/succeeded 分家、escalation 指名、不确定态必附恢复动作 | PM 值守 738 轮全 sleep（DL-P0-3）；v8 团队矩阵开发中，语义缺口正好补 | **高** | **M**（并入 v8 编排层设计，不另起炉灶） |
| **T3** | **收件箱心智+等你优先**（U2+U3） | t3：Working 区自动折叠/needs-you 优先排序；orca：Sleeping 隐藏+入口保留 | 会话列表排序语义是 R1 四现战场；「等你拍板」埋二级行；信息密度 P3-1 | **高** | **M**（排序权重+折叠组+密度档联动；不动默认档） |
| **T4** | **状态词汇表：六态 glyph+染色纪律**（U1+D5） | orca：一套 glyph 全端到底+「tint means look here」；D5 口径：规范显式覆盖手机/手表/web 三端 | 徽标三风格并存（P2-3）、chip 混用（P2-7）、l02 拖尾——状态可视化无规范 | **高** | **S**（一页规范+token 化替换） |
| **T5** | **批量行级审查评论回传**（F4 最小版） | orca Annotate AI Diff/Vibe Kanban 行内评论：行级评论攒批一键回传 agent | 审查回执=自由 markdown，审查→返修映射靠人读；R4 家族同域 | **中高** | **S 起步**（先做结构化回执模板：文件:行:问题:建议→relay 解析注入；完整 diff 行级 UI 列 S3） |

**备选**（第 6-8 位，供 leader 换选）：F6 首启自检+存量扫描（直击 R15 装机家族，M）；F7 用量池化+80% 警告（S-M 快赢）；D3 进行中会话 ambient 常驻卡片（Live Activity/手表 Tiles，S-M，§6.D）。

**排序依据**：T1/T2 打「防线不通电」与「值守空转」两大根因簇（defect-ledger §六核心结论）；T3/T4 打 UI 拖尾与最高频操作面；T5 打审查主链效率。T4 最便宜可先行，T1 依赖外发通道（与 DL-P1-5 合并反而省）。

---

## 9. 局限与未获取项（如实）

1. **multica 桌面 UI 截屏未获取**——cua computer-use 快照调用超时挂死（30 分钟无响应，已放弃重试免再阻塞）。UI 面表格以平台契约文档（8 域 reference，含主题变量/侧栏/图表渲染等 UI 语义）+CLI 实态作证，置信度可接受但缺像素级布局证据。
2. **t3 code 未实跑**（未装 app）——全部来自官方 docs+两篇第三方深度评测（其一 83k 字覆盖至 2026-11-25 版本）。
3. **orca 未实跑 GUI**——本机实装但未启动（单次使用记录，useCount=1）；功能/UI 证据来自官网 docs+GitHub 全量文档浅克隆（保留在 /tmp/orca-repo/orca，456MB，重启即失）。
4. **Vibe Kanban/opcode/Conductor 为 C 级浅层**——Conductor 闭源无实测，定价未获取。
5. star 数口径：orca 143k/t3 82k 取自官网横幅与 shields.io（2026-11-28）；vibe 28.8k/opcode 22.5k 为 GitHub 页面实测。
6. 调研 agent 报告 GLM 系 MCP（web-reader/zread）本次因套餐到期不可用，改走 WebSearch+代理 curl，信息获取未受阻（原始链接均在各节）。
7. **多端/跨设备轴证据等级不均**（各行就地已标，此处汇总）：multica=A 级（CLI/daemon/桌面工作区实跑+`agent list` 跨机 runtime 绑定实证；web 端未实测）；orca=官方口径成文（bundle 实装验证存在）但 GUI/多机/推送成熟度未实证；t3=官方口径+第三方评测印证，全部未实测；「未获取到」处已逐点写明（如 orca 手机推送→回 app 接续路径）。

## 附：主要来源索引

- multica：本机 `multica --help` 全量/`agent list`/daemon 实态（v0.6.2）；平台契约 references（issues/squads/autopilots/mentions 等 8 域，本工作区 .claude/skills/multica-platform/）
- orca：orca.dev/docs（61 篇）、github.com/stablyai/orca（README+docs/styleguide/color.md）、YC 公司页、本机 /Applications/Orca.app bundle 实勘
- t3：t3.codes、github.com/pingdotgg/t3code（docs/README.md 40+ 篇含 internals/01_architecture.md）、flaviocopes.com/t3-code（2026-11-25 深度评测）、dev.to 四工具对比
- 生态：github.com/BloopAI/vibe-kanban + vibekanban.com/blog/shutdown、github.com/winfunc/opcode + crystl.dev/compare/claude-code-guis、conductor.build（docs/changelog）
- cc-deck 对照：README.md（v0.7.1-test.35）、docs/night-audit/ui-ledger.md（DEV-29/DEV-30 台账）、docs/night-audit/defect-ledger.md（DEV-20 台账）
