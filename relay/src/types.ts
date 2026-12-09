// 协议唯一定义源：Relay <-> 客户端（Web 调试台 / Android / 手表经手机网关）
// 与 design/技术方案评审.md §5 对应

import type { UploadBlob } from "./uploads.js";
import type { AcceptanceSummary } from "./acceptance.js";
import type { AllowRule } from "./allow-rules.js";
import type { ProjectGroup, ProjectBoard, OrgConfirm, BoardEntry, LessonEntry, BoardEntryStatus } from "./projects.js";
import type { ExperienceEntry } from "./experience.js"; // W-EXPP2：类型-only 引用（experience.ts 不反向 import 本件，无环）
import type { RuleEntry } from "./team-rules.js"; // W-RULES2：类型-only 引用（team-rules.ts 不反向 import 本件，无环）
import type { PendingUserAction } from "./pending-user-actions.js"; // [W-AWAITUSER]：类型-only 引用（该件运行时反向引 types，无环纪律同上）

// ---------- 事件信封 ----------

export interface Envelope<T extends string = string, P = unknown> {
  seq: number;          // 全局单调递增
  session_id: string;   // 会话 ID（Relay 生成，非 SDK session_id）
  ts: number;           // Date.now()
  type: T;
  payload: P;
  // #79 定向瞬态帧：仅 emitTransient 携带（to=请求方连接 id，如 web-3 / cloud-devX），
  // 广播层按它过滤接收者——大流量分块（ARTIFACT_CHUNK）只发给发起拉取的客户端，
  // 不殃及同 relay 的其他在线端。常规事件恒 undefined（全广播）
  to?: string;
}

// ---------- 会话状态 ----------

// #27 会话引擎（V2 Agent 无关编排）：编排核心只依赖 AgentLike 抽象契约，
// engine 标记驱动 spawn 工厂分叉（session-manager newAgent）与 resume 锚语义
// （claude=SDK session_id / codex=thread_id）。扩展第三引擎时在此扩枚举——
// 接入纪律②：契约从「编排需要什么」出发，不从「某个 Agent 有什么」
export type SessionEngine = "claude" | "codex" | "trae" | "qwen-code" | "codebuddy" | "zcode";

export interface EngineSelection {
  engine?: SessionEngine;
  model?: string;
  provider?: string;
}

export type SessionStatus =
  | "WORKING"   // 推导中/执行工具
  | "WAITING"   // canUseTool 挂起，等用户确认
  | "ERROR"
  | "DONE";

export interface FileChangeStats {
  files_changed: number;
  lines_added: number;
  lines_deleted: number;
}

// 托管会话 token 用量（SDK result 消息携带；外部会话无数据）
export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

export type ActivityKind = "tool_use" | "tool_result" | "assistant_text" | "system";

export interface ActivityCapabilities {
  native_status: boolean;
  operation_summary: boolean;
  native_elapsed: boolean;
  approval: boolean;
}

export interface StatusDockState {
  state: SessionStatus;
  task_summary?: {
    text: string;
    source: "todo" | "dispatch" | "board" | "session";
    updated_at: number;
  };
  activity?: {
    kind: ActivityKind;
    text: string;
    tool?: string;
    observed_at: number;
    occurred_at?: number;
  };
  elapsed_ms?: number;
  capabilities: ActivityCapabilities;
  updated_at: number;
}

/** P81-2：每引擎权限能力只读摘要（SNAPSHOT source_capabilities.permission 载荷——
 * P75 引擎选择器数据源）。modes=该 capability_state 下保证按请求档生效的归一档集
 *（evaluatePermission 不会降级的档）；纯静态投影（081 §7.1「真实反映当前代码」）。 */
export interface PermissionCapabilitySummary {
  engine: SessionEngine;
  capability_state: "confirmed" | "unverified" | "unsupported";
  modes: string[];
}

export interface SourceCapabilities {
  models?: boolean;
  activity?: boolean;
  notifications?: boolean;
  commands?: string[];
  /** P81-2 权限能力摘要：六注册引擎逐个只读投影（ws-server/cloud-client 两出口同发，
   * #117 教训）；端上以字段存在性判断能力（旧 relay 不发=选择器降级隐藏摘要）。 */
  permission?: PermissionCapabilitySummary[];
  /**
   * #75 引擎目录（PM-75 提案 §4.3 契约钉死，75-R relay 半）：源级引擎选择器数据源，
   * 六枚举全覆盖投影（不另建事实源）。旧 relay 不发=选择器降级「默认 Claude+Codex 兼容
   * 开关」；旧客户端忽略未知键零感知（既有索引签名宽容语义）。
   */
  engine_catalog?: EngineCatalogEntry[];
  /**
   * M13-2 v2 投影协议能力位（v2 投影信号字段，三端消费定案）：true = 本 relay 的
   * PROJECTS_UPDATED/BOARD_UPDATED 携带 entity_refs+delta 增量形状（D18②），端上
   * 可启用五态渲染与 delta merge 分支。语义边界：此位表达「支持 v2 投影协议」，
   * 不等于「板值域已迁五态」（D18① 三态→五态一次性迁移独立单落）——端上渲染按值
   * 自适应（按值分组+非空泳道才渲染，v2-system-design :100），三态值只占
   * backlog/claimed/done 不会出假五泳道。旧 relay 不发 source_capabilities 整体
   * （undefined=能力降级，expo 既有判定）/ 旧客户端忽略未知键，双向兼容。
   * 随 SNAPSHOT 下发：LAN/phone 两出口同发（#117），WAN 手表极简集不带（M13-1 闸）。
   */
  projection_v2?: boolean;
  // P81-2：值域收容 permission 摘要（未知键宽容索引保留——旧客户端忽略未知键语义不变）
  [key: string]: boolean | string[] | PermissionCapabilitySummary[] | EngineCatalogEntry[] | undefined;
}

/**
 * #75 引擎目录条目（PM-75 提案 §4.3 契约钉死——75-W web 半按此形状先行开发，改形状须
 * 三端同步）。六枚举全覆盖：
 *   ready        可选（preflight 过/自证可用）
 *   unavailable  不可选（CLI 未装/校验未过——preflight.fail+reason）
 *   needs_auth   不可选但已装（CLI 在场、账号未登录——#102 批 A 新态：黄点+auth_hint
 *                登录指引；preflight 仍 pass——CLI 存在性维度独立，两维正交）
 *   unsupported  不可选（枚举占位未接入编排，如 zcode——灰显给原因）
 *   unknown      状态未知（投影兜底，理论上不出现——六枚举全有确定分支）
 * capabilities 三键是 catalog 静态投影（源级能力，非会话级运行时配置——codex 的
 * remoteDecisionChannel 会话位不在此反映，备案）。models=该引擎源级可用清单，没有
 * 清单的引擎恒空数组（端上显示「使用引擎默认」——严禁拿 Claude 的 SNAPSHOT.models
 * 冒充他引擎清单，提案 §5.2 红线）。auth_hint 仅 needs_auth 态携带（旧客户端忽略
 * 未知键零感知——#102 批 A）。
 */
export interface EngineCatalogEntry {
  id: SessionEngine;
  label: string;
  state: "ready" | "unavailable" | "needs_auth" | "unsupported" | "unknown";
  capabilities: { resume: boolean; approval: boolean; artifacts: boolean };
  preflight: { state: "pass" | "fail" | "unknown"; reason: string };
  models: string[];
  default_for_roles: string[];
  /** #102 批 A：state=needs_auth 时的登录指引（动词开头、含具体命令——目录黄点 hover/菜单灰置小字共用） */
  auth_hint?: string;
}

export interface NotificationSourceContext {
  domain: string;
  entityId: string;
  sessionId?: string;
  segment?: string;
  alertId: string;
  returnPath: string;
}

export type NotificationKind = "org-confirm" | "waiting" | "dispatch" | "acceptance" | "system";
export type NotificationGroup = "action" | "attention" | "activity";
export type NotificationSeverity = "info" | "working" | "waiting" | "error" | "done";

/** W2-1 用量额度帧（DEV-71，quota-watch.ts 采集）：SNAPSHOT.usage_quota 与
 * QUOTA_UPDATED 瞬态帧同构。全数值面——厂商 key 只在 relay 内存拼请求头，绝不入
 * 帧/日志/报告。kind=none（无额度 API 的供应商，含 Claude 官方订阅）时 pct 全
 * null，端上「无数据不渲染」（ctx 水位同口径）。 */
export interface UsageQuotaPayload {
  kind: "glm" | "deepseek" | "none";
  provider: string;          // 当前供应商名（providers/.route.json）
  enabled: boolean;          // 总开关回显（设置页 toggle 数据源；payload 非 null 即 true）
  pct5h: number | null;      // 5h 窗口已用百分比（0-100）
  pctWeek: number | null;    // 周窗口已用百分比
  reset5hMs: number | null;  // 5h 窗重置时刻（epoch ms）
  balance: number | null;    // 余额类供应商（deepseek）
  currency?: string;
  error: string | null;      // 最近一次取数错误（百分比仍为上次成功值）
  fetchedAt: number;         // 最近成功取数时刻（epoch ms）
  warnPct: number;           // 警告阈值（端上分档渲染用回显）
  stopPct: number;           // 断服阈值
}

export interface NotificationItem {
  key: string;
  kind: NotificationKind;
  group: NotificationGroup;
  severity: NotificationSeverity;
  title: string;
  body: string;
  sourceContext: NotificationSourceContext;
  actionable: boolean;
  created_at: number;
  resolved_at?: number;
  handled_at?: number;
  /** W-INBOX-V1 刀1（收件箱 snooze 锚）：「稍后」到点回箱的 relay 侧持久锚——
   * 毫秒时戳，now<snoozed_until 期间端上收件箱过滤该行（不计数不出组）；
   * 到点自然回箱（端上 wake timer 重渲）。handled/dismissed/resolved 收口时清除
   * （账已终态，锚无意义）。旧端不识别该字段零影响。 */
  snoozed_until?: number;
}

export const SNAPSHOT_SCHEMA_VERSION = 1 as const;

// 任务清单（CLI TodoWrite 工具的最新快照；手表/手机进度展示用）
export interface TodoItem {
  id?: number;               // CLI 任务库数字任务号（转录 #NNN 跳转定位用；TodoWrite 旧清单无号）
  content: string;
  status: "pending" | "in_progress" | "completed";
  active_form?: string;
  updated_at?: number;    // 任务文件 mtime（毫秒）：手机端"近3天"展示窗口用
  // W-TASKFLOW（2026-10-12 唯一事实源强制）：看板镜像条目标记——relay 内存合成
  //（board-mirror.ts 单向投影：org 看板=团队任务唯一事实源，PM 会话清单=镜像视图）。
  // 磁盘 CLI 任务存储（~/.claude/tasks/）不产这两个字段，出现即镜像；旧端忽略未知
  // 字段零影响。禁止反向写：镜像只随看板重合成，任何会话清单改动不回写看板。
  source?: "board";
  board_ref?: { gid: string; entry_id: string };
}

// 定时任务（CLI 会话目录 .claude/scheduled_tasks.json 的宽容解析快照；
// Claude Code 版本间字段可能变化，cron.ts 解析层隔离 schema 不确定性）
export interface CronTask {
  id: string;
  name: string;           // 缺失时由 prompt 截断兜底
  prompt: string;
  schedule: string;       // 人读描述优先，缺失退 cron 表达式
  next_run_at?: number;   // 毫秒时间戳（能解析时才有）
  paused?: boolean;       // true = 暂停/禁用
  recurring?: boolean;    // false = 一次性任务（跑完自删）
}

// #35 会话输出物：Write/Edit/MultiEdit/NotebookEdit 四类工具的文件产出清单。
// 口径只捕"入参必有 file_path"的确定性工具（Bash 重定向产物启发式误报多，不入）；
// 主键 = 归一化绝对路径（大小写不敏感比较、展示保留原文）
export type ArtifactOp = "create" | "edit";

export interface ArtifactItem {
  path: string;        // 绝对路径（相对入参以会话 cwd 补全）
  op: ArtifactOp;      // 本会话内新建过 → "create"（后继 Edit 不降级）；否则 "edit"
  tools: string[];     // 出现过的工具名（Write/Edit/MultiEdit/NotebookEdit 并集）
  adds: number;        // 累计 + 行
  dels: number;        // 累计 − 行
  first_at: number;    // 首次出现（ms）
  last_at: number;     // 最后一次写（ms；排序键）
  size?: number;       // 最近一次 stat 的字节数（捕获时顺手 stat；缺省不显）
  exists?: boolean;    // 最近一次 stat 是否存在；false → 下发前过滤（#224 面板=磁盘现状，已删不出现）；state 内部保留供文件重建时合并复用
  origin?: "cwd" | "outside";  // 相对会话 cwd 的位置（UI 决定相对/绝对展示与角标）
}

export interface SessionState {
  session_id: string;
  relay_session_id: string;   // SDK/CLI 侧 session_id（用于 resume）
  cwd: string;
  initial_prompt: string;
  title: string;              // 人类可读标题（deriveTitle(initial_prompt)）
  title_locked?: boolean;     // true = 用户手动命名，自动命名（CC name/smart）不再覆盖
  model: string;
  status: SessionStatus;
  action_summary: string;     // 最近动作摘要，如 "修改 src/auth.ts"
  started_at: number;
  updated_at: number;
  activity?: StatusDockState;
  activity_capabilities?: ActivityCapabilities;
  waiting_request?: WaitingPayload;   // status===WAITING 时必有
  waiting_started_at?: number;        // 当前 WAITING 实例起点（与 request_id 一一对应）
  stats: FileChangeStats;
  last_error?: string;
  done_reason?: string;
  duration_ms?: number;
  pm_standby?: boolean;       // #287 PM 常驻化：快照派生（dutyTarget 且 DONE）——值守 PM 待命态，端上替代 DONE 假死
  historical?: boolean;       // true = Relay 重启前遗留的历史会话，不可操作
  /** #36 重启自愈：重启中断前 WORKING 的托管会话标记（history.ts 分类时装、
   * resumeInterruptedByReboot 消费后即清——boot 瞬态，不持久化不入 SNAPSHOT） */
  pre_reboot_status?: "WORKING";
  // W-INJECT：historical 的来源标记。#50 idle 归档（12h 无活动刻意沉底降权）置位——
  // 存活自愈（reviveAliveExternals）见到它不翻案（旧终端挂着是用户已知状态），hook 回归
  // （ensureExternal）或手动恢复才清。缺省 = 重启收养/误标来源，活 pid 即可翻案
  idle_archived?: boolean;
  external?: boolean;         // true = 用户自开 CLI 会话（hooks 桥接），仅单向可见 + 远程审批
  remote_mode?: boolean;      // external 会话的远程审批开关（默认关）
  cli_pid?: number;           // external 会话的 CLI 进程 pid（终端按键注入用）
  // #390 P2②：cli_pid 的进程启动时间锚（epoch ms，setExternalCliPid 记录边捕获，
  // procStartTime 同源）。映像校验的残余假阳窗根治：回收 pid 落到另一 node 进程时
  // 映像同款仍判活（resume 被堵死）；启动时间不符=pid 已易主，按死处理。undefined=
  // 旧记录无锚（升级前状态）回落映像级判定。随 pid 帧落盘+回放还原（history.ts）。
  cli_pid_started_at?: number;
  // DEV-254 收纳来源开关：建卡时一次判定定终身（"orca"/"multica"=第三方客户端，
  // "cli"=终端 CLI 兜底桶——R1 未知归 CLI）。随 SESSION_CREATED 首帧流经事件流，
  // 重启回放还原（history.ts reduceHistory）；隐藏集派生判据（isThirdPartyClientSource）。
  // 与 relay_source（#134 机器维度）语义正交，不共享字段
  client_source?: string;
  turn_started_at?: number;   // 当前 WORKING 回合起点（状态行计时用）；#291 起随终态（DONE/ERROR）清算——「WORKING ⟔ 活跃 turn」直报判活的主判据
  // M3 结构化输出帧（multica 卷三，2026-10-29 批）：已完成回合计数（onUsage 递增，
  // SESSION_USAGE 帧同源）。仅 Claude 路径接线——未接线引擎缺省 undefined（端上按
  // 引擎标 not-wired，宽容口径）。SNAPSHOT/SESSION_UPDATED 直通。
  turn_count?: number;
  // #291 帧分类判活（心跳≠工作）：最近一次工具活动帧（tool_use/tool_result）时刻。
  // 0 = 建卡以来从未有过工具活动（「已接单·待开工」形态的负空间——hook 心跳/消息
  // 注入/状态回显都不刷此字段）；正数 = 最近工具帧 ts（端上配 10min 新鲜窗判真活）。
  // undefined = 老 relay 未下发/回放未恢复——端上降级按干活中处理（不误伤），SNAPSHOT
  // 全量下发（cloneState），增量面不携带（端上收 SESSION_LOG 工具帧本地刷新）
  last_tool_use_at?: number;
  // W-DISPATCHFIX（1120 治本单·验收③）活性真态：status∈{WORKING,WAITING} 时随
  // SNAPSHOT/SESSION_HEARTBEAT 下发的显示级真活性——进程存在性（cli_pid kill-0）+
  // 帧龄（events.ndjson 尾扫）复合判定（会话 jsonl 活动的代理面）。alive=进程活或
  // 帧龄 ≤5min（CCR_WORKER_STALL_DISPLAY_MIN）或 SDK 流活；between-turns=回合间隙
  // 守位（帧龄 ≤30min，SEATALIVE 刀1 语义）；dead=停摆（进程死/无流且帧龄超显示窗
  // ——「WORKING 假态」的照妖镜：1119 夜 worker 01:32 死、板面示在审 80min 盲区
  // 根治）。非 WORKING/WAITING 会话不带键（空闲是合法态无需活性）；旧端忽略零影响。
  liveness?: "alive" | "between-turns" | "dead";
  usage?: TokenUsage;         // 会话累计 token 用量（统计页口径）
  context_usage?: number;     // 当前上下文水位 tokens（最后一条 assistant 的 usage：input+缓存读+缓存写；水位条数据源）
  context_limit?: number;     // 上下文窗口上限（contextLimitOf 按模型算出后随 state 持久下发，SNAPSHOT 也带上）
  todos?: TodoItem[];         // 最近一次 TodoWrite 的任务清单
  subagents?: SubagentInfo[]; // external 会话的子 Agent 派生/结束追踪（手机端工作状态展示）
  permission_mode?: ManagedPermissionMode; // 托管会话当前权限模式
  pending_inputs?: PendingInput[]; // external 会话已发送未处理的注入消息（客户端显示在工作指示器下方，处理/回合结束时晋升为正式消息）
  cron_tasks?: CronTask[];   // 会话目录的定时任务快照（30s 轮询，变化才下发；[] = 已清空）
  artifacts?: ArtifactItem[]; // #35 会话输出物清单（内存态；外部会话重启走 transcript 回放重建）
  artifacts_truncated?: boolean; // #35 输出物超 200 条被截断保最新（汇总行提示用）
  compacting?: boolean;      // #363 true = CLI 正在压缩上下文（PreCompact hook 置位，Compacting conversation…）；下一事件/转录增长/8min 兜底清位
  auth_hint?: string;        // #102 批 A：引擎登录态中途失效（运行时兜底 pattern 命中）——存在即 needs_auth 态，值为登录指引；随 SNAPSHOT/UPDATE 下发，回合成功自动清
  relay_source?: string;     // #134（W-SRC2）：本源显示名——SNAPSHOT 下发面注入（withRelaySource，ws-server/cloud-client 两出口），存储态不写；端上 per-session 源标签根修数据源
  // W-CTXFIX B3（2026-10-10）：压缩前任务状态摘要（context-watchdog.ts 看门狗在水位
  // ≥85% 时向会话发摘要指令、捕获该回合 assistant 输出固化于此）。CLI auto-compact
  // 发生后由此注回下一回合首帧（只注一次，运行态标志不落 state）。随 SESSION_UPDATED
  // /SNAPSHOT 下发，回放还原——重启后保留可查（web-console 会话详情折叠块展示）
  pre_compact_summary?: string;
  // #49 置顶会话：pinned = 用户置顶（写穿 data/pinned-sessions.json，跨重启保留）。
  // saved = 休眠标记：relay 重启后置顶会话只登记不拉起（agent 为空、可见不可操作），
  // 端上渲染「已保存」卡片，点击发 COMMAND_RESUME_SESSION 按需 resume 拉起；
  // 恢复成功即清除，失败保留（卡片标「恢复失败」，可重试）
  pinned?: boolean;
  saved?: boolean;
  // #26 M2 项目组派单：worker 会话归属的项目组 id（dispatch spawn 时写入）与承接
  // 档位（咨询 Leader 无此二字段）。§2.5 单聊分流的落地面 = 列表卡按 project_gid
  // 出组徽标 + 项目组详情回执流（消息级视觉分组/话题折叠为设计稿未落项——端上
  // 实际分组键是数据源 src，非 project_gid，勿据此注释推断端上行为）
  project_gid?: string;
  dispatch_tier?: string;
  // 雇员会话（#17 独立家目录）：Leader/派单 worker/随手办 spawn 时置 true，
  // 用户自建会话不置。启用 CCR_EMPLOYEE_CONFIG_DIR 时，雇员的 CLI 子进程带
  // CLAUDE_CONFIG_DIR 指到独立家——transcript/任务清单/全局配置与用户默认家
  //（~/.claude）物理隔离，用户的会话列表与终端 resume 列表不再出现工作会话。
  // 读取路径（transcriptHasAssistant / 任务清单轮询）按此标记选家；未启用开关
  // 时标记仅作身份标识，路径行为与从前逐字节一致
  employee?: boolean;
  // #17 第二批：创建时实际落定的家（spawn 注入的 CLAUDE_CONFIG_DIR 值）。
  // resume/读取按「创建时的家」而非当前配置推导——开关翻转只影响新会话，
  // 存量按记录走（无记录 = 关态/pre-#17 创建，即默认家），切换天然无损。
  // 随 SESSION_CREATED 首帧流经事件流，回放还原；Leader 锚同字段
  employee_home?: string;
  // #27 引擎标记（V2 Agent 无关编排）：undefined = claude（存量/绝大多数部署，
  // 行为逐字节不变）；"codex" = CodexAgentSession（codex exec 一回合一进程，
  // resume 锚 = codex thread_id）。随 SESSION_CREATED 首帧流经事件流，回放还原
  engine?: SessionEngine;
  engine_provider?: string;
  engine_role?: string;
  // #26 M3 两层联动（§6.2 组挂起→成员会话全 parked）：成员会话随组挂起休眠时
  // 记来源组 id——进程已停、可点开可发消息（消息路径 resumeAgent 天然复活）；
  // 组复活清除。路由表记录不受影响（档案永存，复活后查表拉原班）
  org_parked?: string;
  /** v8-M2-S2「派完即睡」驻留标记（正交维度——不动 status/编制/归属，设计 v8-orchestration-semantics §2.1）：
   * cause=receipt-close＝worker 收口即睡（四 outcome 收口且无他单在途——进程自然退、真活性如实显 dead，不占并发帽）；
   * cause=no-expectation-30min＝Leader S1 驻留且期望账空持续 30min 退休边（halt 进程只留账）。
   * 退出＝任何拉起边（resumeAgent/派单复用/用户消息）清标＝醒；与 org_parked 可并存（组挂起语义覆盖时由 retireSession 清）。 */
  sleep_s2?: { since: number; cause: "receipt-close" | "no-expectation-30min" };
  // 最近一次任务完成汇报（#254）：TASK_DONE 是瞬态事件，客户端断线/进程被杀时收不到；
  // 记入会话状态仅随 SNAPSHOT 下发（SESSION_UPDATED 增量帧不携带），端上按 ts 去重后恢复
  // 未读汇报。remaining_count 为数字（剩余条数）——TASK_DONE 事件的 remaining 是 TodoItem[]，
  // 同名异型故改名区分。2h TTL：pollTaskStore 超龄清扫，过期不再随快照携带
  last_task_done?: { done: string[]; remaining_count: number; ts: number };
}

// external 会话子 Agent 工作状态（Agent/Task 工具派生）
export interface SubagentInfo {
  id: string;            // tool_use id（call_…；hook 未携带时 relay 合成 ag-N，之后用 transcript 真实 id 升级）
  desc: string;          // input.description（缺失退 prompt 摘要）
  kind: string;          // input.subagent_type（默认 general）
  bg: boolean;           // run_in_background
  started_at: number;
  ended_at?: number;     // 缺失 = 运行中；非 bg 由 PostToolUse 收尾，bg 由 transcript 的 <task-notification> 收尾
  // #103 活性（HUD 风格）：该子 Agent 最近一次工具调用摘要（如 "Bash · npm test"），
  // 由 relay 轮询子 Agent 自有 transcript 尾部得出；子 Agent 结束后定格为最后动作，
  // 随条目 TTL 一同清扫。旧端无此字段——缺省不渲染即可
  act?: string;
  act_at?: number;       // 活性采样时间戳（端上可判断新鲜度）
}

// external 会话排队注入消息（EXT_INPUT 回显）。text=客户端展示短文本（带图消息为
// 「正文 [图片×N]」，不含临时路径）；body=实际注入 CLI 的全文（带图时合成
// 「正文+路径查看指令」）。晋升、看门狗、防抢发守门等一切与 CLI 侧回流的文本
// （UserPromptSubmit prompt / enqueue 台账 / 输入框快照）对账，必须用 body——
// CLI 看到的只有 body，拿 text 去比对必失配（2026-09-19 实测：看门狗 skip-absent
// 误判×3 后暂停补发，带图消息滞留输入框一分钟以上）
export interface PendingInput {
  text: string;
  ts: number;
  body?: string;
  // FB14：随消息图片的落盘引用（img-* basename）。晋升写正式消息日志时随行透传，
  // 气泡才有缩略可渲；对账（pBody）不受影响
  refs?: string[];
}

// 托管会话权限模式四档（#217 起 bypassPermissions 也接受：创建时勾选「跳过权限确认」
// 的会话可切回，SDK 硬约束——非 skip 启动的会话切跳过会被拒，报错译制见 COMMAND_PERM）
export type ManagedPermissionMode = "default" | "acceptEdits" | "plan" | "bypassPermissions";

// 时间线历史条目（持久化 & 快照下发用）
export interface LogEntry {
  ts: number;
  kind: SessionLogPayload["kind"];
  text: string;
  tool?: string;
  full?: string;   // 原文（text 被截断时才有；上限 FULL_TEXT_CAP）
  id?: string;     // 流式块 id：同 id 的 SESSION_LOG 客户端按原地替换（流式更新）
  streaming?: boolean; // true = 该文本块仍在生成中
  detail?: string; // P2 转录：工具完整入参/输出（等宽展开）
  diff?: string[]; // P2 转录：Edit/Write 的 +/- diff 行（着色渲染）
  occurred_at?: number; // 引擎/bridge 明确提供的原生产生时间；缺失时沿用 ts
  // FB14 气泡附图：随消息发送图片的落盘文件名引用（uploads.ts img-* 命名，仅 basename
  // 防路径泄漏）。引用而非 base64——LogEntry 随 SNAPSHOT 每次重连全量重发，内联大图
  // 会把快照/事件流撑爆；端上经 COMMAND_ARTIFACT_FETCH 按需拉取（img 引用分支）。
  // tmp 目录 7 天清扫（index.ts sweepTmpImages），过期引用拉取 404，端上隐藏缩略即可
  images?: string[];
}

// ---------- 事件 payload（Relay -> 客户端） ----------

export interface SessionCreatedPayload {
  cwd: string;
  initial_prompt: string;
  title: string;
  model: string;
  external?: boolean;
  last_tool_use_at?: number; // #291：新 relay 建卡帧恒带 0（增量面判活不降级）；老端忽略
  engine?: SessionEngine;     // #27 非 claude 引擎随首帧下发（端上徽标数据源）
  provider?: string;
  client_source?: string;     // DEV-254：收纳来源（orca/multica/cli）——随首帧流经事件流，重启回放还原（engine 同款纪律）
}

export interface SessionUpdatedPayload {
  status: SessionStatus;
  action_summary: string;
  stats: FileChangeStats;
  remote_mode?: boolean;       // external 会话切换远程审批时携带
  title?: string;              // 标题升级（外部会话首个 prompt 到达时 / 用户改名）
  title_locked?: boolean;      // 用户命名标记（true 时自动命名跳过）
  model?: string;              // 模型名变化时携带（外部会话从 transcript 提取）
  engine?: SessionEngine;
  provider?: string;
  turn_started_at?: number;    // 回合起点变化时携带
  usage?: TokenUsage;          // token 用量变化时携带
  todos?: TodoItem[];          // 任务清单变化时携带
  subagents?: SubagentInfo[];  // 子 Agent 工作状态变化时携带（[] = 清空；运行中条目秒数由客户端本地计时）
  relay_session_id?: string;   // SDK 侧会话 id（重启重放后仍可 resume 的凭证）
  permission_mode?: ManagedPermissionMode; // 权限模式变化时携带
  pending_inputs?: PendingInput[]; // 排队注入消息增减时携带（[] = 清空）
  cron_tasks?: CronTask[];    // 定时任务变化时携带（[] = 清空）
  artifacts?: ArtifactItem[]; // #35 输出物清单变化时携带（整表替换；[] = 清空）
  artifacts_truncated?: boolean; // #35 截断标记（与 artifacts 同帧或 SNAPSHOT 携带）
  pinned?: boolean;           // #49 置顶状态变化时携带（true/false 都显式下发，端上直改）
  saved?: boolean;            // #49 休眠标记变化时携带（恢复成功清位 / unpin 摘除）
  // 恒随增量帧携带（null = 已清）：审批弹窗死锁根治的权威自愈通道——CLI 侧放弃/
  // 跳过某次权限请求时（如 WAITING 中用户又发了新消息），status 与 waiting_request
  // 可能短暂脱钩，端上卡片按钮只看 waiting_request、详情弹窗只看 status，任一帧
  // 带上权威值即可让两端收敛一致（旧 relay 不发此字段，端上有 status 兜底清理）
  waiting_request?: WaitingPayload | null;
  waiting_started_at?: number;
  updated_at?: number;          // #157 事件对应的活动时刻：水合帧（重启回放）≠ envelope
                               // 发出时刻，端上最后活跃时间以此为准；旧客户端忽略不受影响
}

export interface SessionHeartbeatPayload {
  elapsed_ms: number;
  action_summary: string;
  // W-DISPATCHFIX（1120 治本单·验收③）：心跳帧捎带活性真态（心跳本身是 relay 侧
  // 定时器、与子进程健康无关——「心跳在跳」从来不是活证据）。WORKING/WAITING 会话
  // 每拍携带；dead=停摆（端上灯色/板面成员列消费——批E 接渲染，数据面本批到位）。
  liveness?: "alive" | "between-turns" | "dead";
  // DEV-31 心跳补键（DEV-22 审查 :13129 实锤）：携带既有值、消费面不据它推进
  //（#157 帧完整性——防缺载兜底回落信封 ts；先例：liveness / SessionUpdatedPayload）。
  updated_at?: number;
}

// 任务完成汇报（#204）：权威任务轮询 diff 出"本次完成"时下发，
// 驱动手机/网页悬浮汇报框与系统通知。done 按 content 匹配前后快照得出
export interface TaskDonePayload {
  done: string[];          // 本次完成的任务内容（一轮可完成多条）
  remaining: TodoItem[];   // 完成后仍未完任务（[] = 全部完成）
  ts: number;              // 汇报产生时刻（与 SessionState.last_task_done.ts 同值，端上据此去重/恢复）
}

export interface WaitingPayload {
  request_id: string;
  tool_name: string;
  input_summary: string;
  suggestions: string[];
  /** W-ASKFIX ③：下发时刻（端上 90s TTL 置灰判定——超时 CLI 已放本地选择器，晚答走
   * askFallback 注入仍可达，但 CLI 已死/会话终态时=真死卡，置灰禁点防「点了没反应」） */
  received_at?: number;
  questions?: AskQuestion[]; // AskUserQuestion 结构化问题（存在时客户端渲染选项点选作答）
  decidable?: boolean;   // false = 仅通知（外部会话 CLI 本地在等，远程无法决定）；默认 true
  // #212 允许并记住：存在 = 该请求可记忆（非危险形态），客户端展示「记住」入口；
  // pattern/label 由 relay 侧 suggestPattern 算好，端上零解析成本。作答走
  // COMMAND_CONTINUE + remember_scope，由 relay 落规则（allow-rules.ts）
  remember?: { pattern: string; label: string };
}

// AskUserQuestion 工具的问题结构（SDK input.questions 防御性清洗后）
export interface AskOption {
  label: string;
  description?: string;
}

export interface AskQuestion {
  header: string;
  question: string;
  multi?: boolean;        // multiSelect
  options: AskOption[];
}

export interface WaitingResolvedPayload {
  // answer = AskUserQuestion 作答；timeout = 远程审批超时，回退 CLI 本地流程；
  // superseded = CLI 已自行越过该权限门（新输入打断/回合结束），请求作废——relay
  // 清扫孤儿 pending 时补发，让各端收起残留的审批面板；answered = 外部会话 PC 本地已作答
  decision: "allow" | "deny" | "timeout" | "answer" | "superseded" | "answered";
  by: string;                 // 哪个客户端做的决定（调试用）
}

export interface SessionErrorPayload {
  message: string;            // 可读摘要，不含原始堆栈全量
}

export interface SessionDonePayload {
  terminal_reason: string;    // SDK result 的 terminal_reason 或 "interrupted"
  duration_ms: number;
  stats: FileChangeStats;
}

export interface SnapshotPayload {
  sessions: SessionState[];
  logs: Record<string, LogEntry[]>;   // session_id -> 时间线（重启用历史补齐；#408 预算截断：每会话最近 K 条 + 总字节上限）
  server_time: number;
  schema_version?: number;
  // #408 大帧根治截断标记：session_id -> 被裁掉的更早条数（未截断的会话不出现）。
  // LogEntry 无独立 seq（seq 在 Envelope 层，日志条目本身不存），无法给出可续传的
  // earliest_seq 序号，改用"被省略条数"表达截断；旧客户端忽略未知字段，新客户端
  // 可据此提示"仅显示最近 N 条"
  logs_truncated?: Record<string, number>;
  // relay 本机平台（process.platform，#8）：手机端新建会话表单自适应路径文案与
  // 盘符拦截依据（0.5.3 起客户端已在读，此前 relay 漏组装恒空串）
  platform?: string;
  models?: string[];
  homedir?: string;
  deliverables?: boolean;
  acceptances?: AcceptanceSummary[];
  relay_dev?: string;
  relay_name?: string;
  boards?: ProjectBoard[];
  notifications?: NotificationItem[];
  // [W-AWAITUSER] 待拍板三源聚合清单（pending-user-actions.ts 单口构建；空数组也
  // 下发=能力位——端上以字段存在性判断能力，缺席=旧 relay 降级隐藏聚合面）
  pending_user_actions?: PendingUserAction[];
  /** W-AGGREGATE-V2 刀1：目录（normDir）→归一 git remote origin——PCS 多 clone 簇归一信号（旧端忽略零影响） */
  dir_origins?: Record<string, string>;
  source_capabilities?: SourceCapabilities;
  // #212 允许并记住：已记规则全量（设置页「记住的规则」列表数据源；随快照而非
  // HTTP API 下发——云桥手机无 HTTP 直连通道，WS 快照三端通吃）
  allow_rules?: AllowRule[];
  // #26 M2 组织：项目组索引 + 待决确认单（LAN ws-server 与 cloud-client 两处快照
  // 同步组装，#117 教训；空数组也下发——端上以字段存在性判断能力，与 allow_rules
  // 同口径。板不随快照（一板一文件按需拉：COMMAND_PROJECT_DETAIL）
  projects?: ProjectGroup[];
  org_confirms?: OrgConfirm[];
  // W-EXPP2 经验库（设计 §6.2「P2 接 SNAPSHOT 新域」）：全量条目锚定帧（离线端兜底
  // + delta 域锚定依据——端上以字段存在性判断能力，projects 同口径；空数组也下发）。
  // LAN ws-server 与 cloud-client 两处快照组装同步携带（#117 教训）。体积账：软上限
  // 200 active + retired 归档阈值 500 内 ≈ 数百条 ×~0.5KB ≈ 最坏 ~300KB（实测典型
  // 几十条 ≈ 数十 KB），瞬态低频帧可控；量级失控升级路径 = 设计 §6.1 迁 sqlite +
  // P3 云桥同步再议
  experience?: ExperienceEntry[];
  // W-EXPP2 经验库总开关随快照下发（deliverables 键同款口径：恒布尔、旧客户端忽略
  // 未知键，端上据此显隐/置灰入口）。开关翻转不另发帧（/api/plugin-config 无广播
  // 面），端上下次快照收敛——低频运维操作可接受
  experience_enabled?: boolean;
  // W-RULES2 团队铁律库（team-rules P1 store 的面板域）：全量条目锚定帧 + 总开关
  //（experience 同款口径：空数组也下发、端上以字段存在性判断能力、旧客户端忽略
  // 未知键；LAN ws-server 与 cloud-client 两处快照组装同步携带，#117 教训）。
  // 体积账：数值纪律 active 团队≤6/项目≤4/角色≤4 条 + 零 GC 归档累计（真实团队
  // 个位数/年）≈ 最坏几十条 ×~0.4KB ≈ 数十 KB，瞬态低频帧可控（experience 同判）。
  rules?: RuleEntry[];
  rules_enabled?: boolean;
  // #17 第二批：雇员独立家开关状态（设置页数据源；空对象也下发——端上以字段
  // 存在性判断能力）。locked=true（env 显式设置）时端上开关只读
  settings?: EmployeeHomeSettingsPayload;
  // W-MODE 协作模式（设置-团队域开关数据源；恒字符串下发——旧客户端忽略未知键，
  // 端上以字段存在性判断能力，deliverables 同口径）。no-leader 时锚卡已被
  // snapshot() 过滤，端上无需再删
  collab_mode?: "leader" | "no-leader";
  // [W-RETIRED] 已退休成员会话 id 名单（空数组也下发=能力位；缺席=旧 relay，端上
  // 零过滤兼容）。SNAPSHOT 双出口（LAN ws-server + 云桥 cloud-client）同源同发；
  // 增量面走 RETIRED_SESSIONS_UPDATED 瞬态帧。会话数据照常全量下发（sessions 不滤）
  // ——名单只影响端上渲染分组（默认隐藏沉「已退休成员」归档组），历史可查
  retired_session_ids?: string[];
  // [W-SEAT-SEMANTICS] 离席成员富化名单（retired_session_ids 的成因增强版；空数组
  // 也下发=能力位；缺席=旧 relay 回落 retired_session_ids 泛词）。cause 三源见
  // RetiredEntry；since=成因事件时刻（ledger 记账时刻）。与瞬态帧 RETIRED_SESSIONS_
  // UPDATED.retired_entries 同源同构
  retired_entries?: RetiredEntry[];
  // W-DESIGNHUB 系统设计图纸清单（docs/system-design/ 扫描产物）：空数组/缺键 =
  // 入口隐藏（旧 relay 与缺 docs 部署自动降级）。移动端暂缓，云通道快照不带
  design_docs?: DesignDocItem[];
  /** W2-1 用量额度（DEV-71）：订阅额度快照（quota-watch 采集）。null/缺席=总闸关或
   * 旧 relay——端上额度微条/设置卡降级隐藏（能力位语义，deliverables 同口径）；
   * kind=none 时也下发（pct 全 null，端上按无数据渲染）。 */
  usage_quota?: UsageQuotaPayload | null;
  /** DEV-254 收纳来源开关态（SNAPSHOT 双出口同源：ws-server 直连 + cloud-client 云
   * 快照；settingsState/collectSwitches 单口取值）。clients=第三方客户端总闸
   * （orca/multica），cli=终端 CLI。缺省 clients=false（1207 用户令：第三方开箱即
   * 不收纳）/cli=true；旧客户端忽略未知键 */
  collect?: { clients: boolean; cli: boolean };
  /** DEV-254 第三方隐藏集（现算派生不持久化——开关态即唯一事实源，翻开自动恢复）：
   * collectClientSessions=false 时存量 external && client_source∈{orca,multica} 的
   * session_id 全集，端上挪归档分组渲染（W-RETIRED 同款形态，平行载荷不混字段）。
   * R2 纪律：止步下发面——sessions 照常全量不滤，mgr.snapshot() 内部消费面零扰动。
   * WAN 手表极简集不带（retired_session_ids 同款） */
  client_hidden_session_ids?: string[];
}

// COLLAB_MODE_UPDATED / SNAPSHOT.collab_mode 载荷
export interface CollabModePayload {
  mode: "leader" | "no-leader";
  /** 当前 Leader 锚卡 relay 会话 id（端上删卡依据；无锚=空串） */
  leader_session_id: string;
  /** 切回 leader 时携带完整锚卡状态（端上 upsert 重建；no-leader 时无此键 */
  leader_session?: SessionState;
}

// #102 批 B 引擎登录引导（AUTH_REQUIRED 瞬态载荷；与 engine-login.ts flowProjection
// 同构）。flow_id = 登录流程 id（登录 pane 非会话——任务书原字段名 session_id 在此
// 语义化为 flow_id，端上「我已完成登录」按钮按 engine 定位流程即可，回执备注偏离）。
// state 推进：starting（pane 起流）→ pending（面板就绪，url/qr_text 增量推）→
// ready（探针转绿，端上卡片转绿+本地 engine_catalog patch ready）/ timeout / error /
// cancelled（终态，流程对象 relay 侧保留 5min 供 status 查询）。
// mode 引导卡形态：qr=URL 渲染二维码（codebuddy device-flow/trae，扫码或点链接
// 授权）；browser=本机浏览器回调型（codex：CLI 自开浏览器，URL 兜底显示，手机端
// 显示「请在 Mac 前完成浏览器授权」）；hint=纯指引（无 profile 引擎兜底）。
export interface AuthRequiredPayload {
  flow_id: string;
  engine: SessionEngine;
  state: "starting" | "pending" | "ready" | "timeout" | "error" | "cancelled";
  mode: "qr" | "browser" | "hint";
  /** 授权 URL（relay 登录 pane 面板提取；qr 模式端上渲染二维码+链接 fallback） */
  url?: string;
  /** 终端二维码字符画（部分 CLI 直接印；原样透传，端上等宽渲染兜底） */
  qr_text?: string;
  /** 登录指引（批 A auth_hint 同源文案——hint-only 降级显示） */
  hint: string;
  ts: number;
}

// SNAPSHOT.settings / SETTINGS_UPDATED 载荷
// W-DESIGNHUB 系统设计图纸清单项（design-docs.ts 产出 / SNAPSHOT.design_docs 元素）
export interface DesignDocItem {
  /** 浏览地址（relay 相对根）：/design/<相对路径>（段已 encodeURIComponent） */
  path: string;
  /** 一级子目录名（分组标题）；根目录文件 = "全局" */
  group: string;
  /** 图纸 <title>（archify 中文标题）；解析失败回落文件名 */
  title: string;
  /** 目录+文件名分词（小写）：项目域按项目组 name/锚点分词取交集 */
  tags: string[];
}

export interface EmployeeHomeSettingsPayload {
  employee_home: boolean;   // 开关生效态
  value: string | null;     // 实际家路径（关闭时 null；auto 已展开为绝对路径）
  source: "env" | "file" | "default"; // env=环境变量锁定（UI 只读）
  theme?: "dark" | "light" | null;    // W2-7 主题偏好（borrow-wave2 D4）：null=未表态（各端本地默认）；只携带用户显式选择
  collect_clients?: boolean;         // DEV-254：第三方客户端收纳开关（SNAPSHOT.collect.clients 同源；SETTINGS_UPDATED/ack 随 settingsState 携带）
  collect_cli?: boolean;             // DEV-254：终端 CLI 收纳开关（同上）
}

// 时间线条目（M1 调试台用；压缩/截断后的一行文本，不推原始日志流）
export interface SessionLogPayload {
  kind: "assistant_text" | "thinking" | "tool_use" | "tool_result" | "system" | "user_message";
  text: string;
  tool?: string;
  detail?: string;
  diff?: string[];
  occurred_at?: number;
}

export interface SessionActivityPayload {
  session_id: string;
  state: SessionStatus;
  activity_kind: ActivityKind;
  text: string;
  tool?: string;
  observed_at: number;
  occurred_at?: number;
  capabilities: ActivityCapabilities;
  seq_local: number;
}

// M3 结构化输出帧（multica 深研卷三方案 A / synthesis M3，2026-10-29 批）：回合 usage
// 升格一等结构化事件。mech3 契词表：source=result（SDK 回合 result 消息）|message_delta
//（流尾增量，预留）|usage_update|token_count（codex 侧预留）。scope=turn 本批接线
//（onUsage 每回合一帧）；scope=call（per-call 水位，onContext 口径）类型预留不发射。
// 仅 Claude SDK 路径接线——jsonl/codex 未接线不发帧，端上按引擎标 not-wired（宽容）。
export interface SessionUsagePayload {
  scope: "turn" | "call";
  /** 发射时会话 model（裸名存储口径——显示链 effective 档换算另算，B1 注释） */
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  /** 本会话第 N 完成回合（onUsage 递增；SessionState.turn_count 同源） */
  turn: number;
  source: "result" | "message_delta" | "usage_update" | "token_count";
  ts: number;
}

export interface NotificationsUpdatedPayload {
  items: NotificationItem[];
}

// [W-AWAITUSER] 待拍板聚合清单增量帧（瞬态，NOTIFICATIONS_UPDATED 同款全量替换
// 语义）——三源任一变化（确认卡产生/决议、会话入等/翻走、验收单登记/回填）即发
export interface PendingUserActionsUpdatedPayload {
  items: PendingUserAction[]; // 与 SNAPSHOT.pending_user_actions 同源（单口全量）
}

export type EventType =
  | "SESSION_CREATED"
  | "BOOT_PHASE" // bootfast2-r1 P1-3：boot 相位翻转帧（loading→ready 全端广播——banner 复位）
  | "REVIEW_SEAT_UPDATED" // W-REVIEWSEAT（1105）：评审池配置变更帧（设置页热刷新——enabled/size/override/池现状双载）
  // W-CMDIMPL ③（#216）：发版编排事件（PROGRESS 段落级节流进持久流；DONE/FAILED 终态）
  | "RELEASE_PROGRESS"
  | "RELEASE_DONE"
  | "RELEASE_FAILED"
  | "SESSION_UPDATED"
  | "SESSION_HEARTBEAT"
  | "SESSION_WAITING"
  | "SESSION_WAITING_RESOLVED"
  | "SESSION_ERROR"
  | "SESSION_DONE"
  | "SESSION_LOG"
  | "SESSION_LOG_PATCH" // W-STREAMDELTA：流块删除补丁（终态收敛——外部终端流块随回合结束撤除，正文以转录终条为准）
  | "SESSION_USAGE" /* M3 结构化输出帧（multica 卷三方案 A）：回合 token/轮次/模型一等事件（正常 seq 落盘，回放自然收录） */
  | "SESSION_ACTIVITY"
  | "TASK_DONE"
  | "SESSION_DELETED"
  | "SESSIONS_RECONCILE" /* #265 增量续传对账帧（瞬态）：在线会话 id 全集，端上清快照外陈旧卡 */
  | "SNAPSHOT"
  | "PAIR_REQUEST"
  | "PAIR_RESOLVED"
  | "PAIRED_DEVICE"
  | "ACCT_RELAYS"
  | "USER_NOTE"
  | "ACCEPTANCES_UPDATED"
  | "ALLOW_RULES_UPDATED"
  | "PROJECTS_UPDATED"
  | "BOARD_UPDATED"
  | "ORG_CONFIRM_UPDATED"
  | "EXPERIENCE_UPDATED"
  | "RULES_UPDATED"
  | "DISPATCH_DONE"
  | "NOTIFY_CHAIN_AUDIT" /* #92 W-NOTIFY2 E：派发/回执链审计帧（pm-wake/dispatch-reroute/stale-escalate/dispatch-close/gate-release/recon-autoclose 六动作+failure-escalate 连败升级——#205 补 gate-release、#263 补 recon-autoclose、#92 W-NOTIFY2 E 补 failure-escalate，落盘可检索） */
  | "SETTINGS_UPDATED"
  | "RELAY_NAME_UPDATED" /* #272 源名称改名（瞬态）：relay-name 写盘成功边广播，LAN+cloud 全扇出 */
  | "NOTIFICATIONS_UPDATED"
  | "PENDING_USER_ACTIONS_UPDATED" /* [W-AWAITUSER] 待拍板聚合清单变更（瞬态：seq:0 不落 ndjson）：三源任一变化即全量重发；离线端由 SNAPSHOT.pending_user_actions 兜底 */
  | "COLLAB_MODE_UPDATED"
  | "QUOTA_UPDATED" /* W2-1 用量额度帧（瞬态，DEV-71）：quota-watch 每拍采集后广播——端上额度微条/设置卡热刷新；断线端由 SNAPSHOT.usage_quota 兜底 */
  | "RETIRED_SESSIONS_UPDATED" /* [W-RETIRED] 退休成员会话名单（瞬态）：编制面写点后 delta 广播——端上会话列表默认隐藏/归档分组 */
  | "AUTH_REQUIRED"
  | "WATCHDOG"
  | "ARTIFACT_CHUNK";

export type EventPayloadMap = {
  SESSION_CREATED: SessionCreatedPayload;
  SESSION_UPDATED: SessionUpdatedPayload;
  SESSION_HEARTBEAT: SessionHeartbeatPayload;
  SESSION_WAITING: WaitingPayload;
  SESSION_WAITING_RESOLVED: WaitingResolvedPayload;
  SESSION_ERROR: SessionErrorPayload;
  SESSION_DONE: SessionDonePayload;
  SESSION_LOG: SessionLogPayload;
  SESSION_USAGE: SessionUsagePayload; // M3 结构化输出帧（multica 卷三方案 A）
  SESSION_ACTIVITY: SessionActivityPayload;
  TASK_DONE: TaskDonePayload;
  SESSION_DELETED: SessionDeletedPayload;
  // #265 陈旧卡根治（瞬态：seq:0 不落 ndjson、重连每次现算重发）——增量续传
  // （last_seq 快路径）只补事件不建权威清单，relay 侧已消失且无 SESSION_DELETED
  // 事件的会话在客户端永久滞留。此帧携带在线会话 id 全集，端上对账：快照外会话
  // 就地清卡。session_ids 与 SNAPSHOT.sessions 同源同构（snapshot() 收口，含
  // no-leader 锚卡过滤）；relay_source 同 withRelaySource 口径供聚合视角按源对账
  SESSIONS_RECONCILE: SessionsReconcilePayload;
  // [W-RETIRED]（瞬态：seq:0 不落 ndjson；LAN 直播 + 云桥 onEnv 转发）——
  // retired_session_ids 与 SNAPSHOT.retired_session_ids 同源同构（retiredMemberSids()
  // 现算全量）。编制面写点（member-retire/member-add/trim/组状态迁移）收口在
  // emitOrgState 尾部 delta 检测：名单不变零帧，变化即广播；断线端重连 SNAPSHOT 兜底
  RETIRED_SESSIONS_UPDATED: RetiredSessionsPayload;
  SNAPSHOT: SnapshotPayload;
  PAIR_REQUEST: PairRequestPayload;
  PAIR_RESOLVED: PairResolvedPayload;
  PAIRED_DEVICE: PairedDevicePayload;
  ACCT_RELAYS: { relays: { dev: string; name: string }[] }; // W-ACCOUNT：同账号 relay 增量（SNAPSHOT acct_relays 同源）
  USER_NOTE: UserNotePayload;
  // #184 验收单状态推送（瞬态：seq:0 不落 ndjson；LAN 直播 + 云桥 onEnv 转发）——
  // payload.acceptances 与 SNAPSHOT.acceptances 同源同构（listAcceptances() 全量）
  ACCEPTANCES_UPDATED: AcceptancesUpdatedPayload;
  // #212 记住规则变更推送（瞬态，同上语义）：删规则后广播最新全量，在线端设置页
  // 实时收敛；离线端由 SNAPSHOT.allow_rules 兜底
  ALLOW_RULES_UPDATED: AllowRulesUpdatedPayload;
  // [W-AWAITUSER] 待拍板聚合清单（瞬态，ACCEPTANCES_UPDATED 同款语义）：items 与
  // SNAPSHOT.pending_user_actions 同源同构（pendingUserActionsList() 全量）
  PENDING_USER_ACTIONS_UPDATED: PendingUserActionsUpdatedPayload;
  // #26 M2 组织变更（瞬态，同 ACCEPTANCES_UPDATED 语义）：立项/状态迁移/升降级/
  // 派单入编后广播全量索引；离线端由 SNAPSHOT.projects 兜底
  PROJECTS_UPDATED: ProjectsUpdatedPayload;
  // #26 M2 任务板变更（瞬态）：派单承接/收口联动搬卡/Leader 板操作后带该组全量板
  BOARD_UPDATED: BoardUpdatedPayload;
  // #26 M2 确认单变更（瞬态）：新单入队/决议后广播待决队列；离线端由
  // SNAPSHOT.org_confirms 兜底
  ORG_CONFIRM_UPDATED: OrgConfirmUpdatedPayload;
  // W-EXPP2 经验库变更（瞬态）：exp-* 动作/申报入库/GC 轮后广播；离线端由
  // SNAPSHOT.experience 兜底。帧双载（entries 全量+delta 差分并存）沿 PROJECTS_UPDATED
  // 同构（M13-REV P3-6 广播架构定案——经验域虽无旧端，形状从众不立第三种判例）
  EXPERIENCE_UPDATED: ExperienceUpdatedPayload;
  // W-RULES2 团队规则库变更（瞬态）：rule-append(direct)/rule-retire/rule-supersede/
  // exp-promote/确认卡 rule-append ✓ 落库后广播；离线端由 SNAPSHOT.rules 兜底。提案出
  // 卡不广播（零写入，卡面走 ORG_CONFIRM_UPDATED 既有通道）。帧双载同构先例见下
  RULES_UPDATED: RulesUpdatedPayload;
  // #40 M4 派单完成回调（瞬态）：收口时广播，端上弹通知；见 DispatchDonePayload
  DISPATCH_DONE: DispatchDonePayload;
  NOTIFY_CHAIN_AUDIT: { action: string; detail: string; ts: number };
  // #17 第二批 雇员独立家开关变更（瞬态）：切换后广播最新状态；离线端由
  // SNAPSHOT.settings 兜底
  SETTINGS_UPDATED: EmployeeHomeSettingsPayload;
  // #272 源名称改名（瞬态）：payload=生效名（清空改名时即回落后的 hostname）
  RELAY_NAME_UPDATED: { relay_name: string };
  NOTIFICATIONS_UPDATED: NotificationsUpdatedPayload;
  // W-MODE 协作模式切换（瞬态）：orgAction collab-mode set 成功边广播；离线端由
  // SNAPSHOT.collab_mode 兜底（SETTINGS_UPDATED 同款收敛模型）
  COLLAB_MODE_UPDATED: CollabModePayload;
  // W2-1 用量额度（DEV-71）：每拍采集后全端广播（SNAPSHOT.usage_quota 兜底）
  QUOTA_UPDATED: UsageQuotaPayload;
  // #102 批 B 引擎登录引导（瞬态：seq:0 不落 ndjson 不补发）：登录 pane 起流/提取
  // 到授权 URL/登录态转 ready/超时取消时广播；端上引导卡渲染二维码（把饭喂到嘴里
  // ——用户 1014 定调）。离线端重连后 COMMAND_ENGINE_LOGIN status 查当前态兜底
  AUTH_REQUIRED: AuthRequiredPayload;
  // #7 SDK 会话流看门狗观测（落 events.ndjson 供复盘误杀率；客户端不消费，
  // 未知事件类型各端 switch 自然跳过）
  WATCHDOG: WatchdogPayload;
  // #79 输出物远程拉取（瞬态：不落 ndjson 不进缓冲，见 ArtifactChunkPayload）
  ARTIFACT_CHUNK: ArtifactChunkPayload;
};

// #79 输出物远程访问（2026-09-19 用户拍板：不放云存储，走 E2E 实时传输）：
// 客户端发 COMMAND_ARTIFACT_FETCH 拉取会话已登记输出物 → relay 校验授权锚点
// （path 必须命中该会话 state.artifacts，防任意读）后分块回发。与 PAIRED_DEVICE
// 同款瞬态语义（seq:0、不进 EventBus 缓冲、不落 events.ndjson、断线不补发）——
// 单次 20MB 拉取 = 40 帧 ×~683KB base64，进缓冲会冲掉 500 帧环、落盘会把
// events.ndjson 灌成数十 MB；客户端缺帧/超时自行用新 command_id 重拉。
// 帧形态：数据块 {ref, seq, total, b64}（ref = 拉取命令的 command_id，客户端
// 生成故先于 ACK 已知，帧序无关紧要）；尾帧 {ref, done:true} 或 {ref, error}
export interface ArtifactChunkPayload {
  ref: string;
  seq?: number;   // 0 起序
  total?: number; // 总块数
  b64?: string;   // ≤512KB 明文的 base64
  done?: boolean; // 成功尾帧
  error?: string; // 失败尾帧
}

// #7 看门狗动作观测：stall_detected=超窗起疑 →（cpu_active=树在烧 CPU 误杀排除/
// zombie_confirmed=两轮采样整树空闲）→ recover_start/ok/fail=杀树重拉 → gave_up=防风暴上限
// recover_twin_block（#390 P2①）=恢复被孪生守卫拦（同 sid 活进程在，让位不记失败账）
export interface WatchdogPayload {
  action: "stall_detected" | "cpu_active" | "zombie_confirmed" | "recover_start" | "recover_ok" | "recover_fail" | "recover_twin_block" | "gave_up";
  lane: "slow" | "fast";
  stalled_ms?: number;
  cpu_delta_ms?: number;
  detail?: string;
}

export interface SessionDeletedPayload {
  session_id: string;
}

// #265 增量续传对账帧（瞬态）：session_ids=当前在线会话 id 全集（snapshot() 同源，
// 含 no-leader 锚卡过滤）；relay_source=本 relay 显示名（空=未命名，聚合视角端上
// 以会话卡 relay_source 标签匹配对账范围）。端上语义：不在集合内的本地卡就地移除
export interface SessionsReconcilePayload {
  session_ids: string[];
  relay_source: string;
}

// [W-RETIRED] 退休成员会话名单（用户 1029 反馈根治：member-retire 退休的 worker
// 会话全量出现在会话列表污染列表）。语义=「会话列表默认隐藏已退休成员的会话 +
// 归档分组可展开查看」，**不是物理删会话数据**——编制退休≠会话删除，会话卡/
// 路由档案/历史全保留。判定源=org 两本账（projects 编制 + routing 熟手档案）：
// 非 archived 组路由在册而编制外 = 退休（member-retire 除名痕迹，派单必同步入编）；
// 在任一非 archived 组编制（active+parked）= 现役不隐藏。纯读持久账，重启可重建
//（org_parked 式内存态过不了重启关——isRetiredMember 同哲学）
export interface RetiredSessionsPayload {
  retired_session_ids: string[];
  // [W-SEAT-SEMANTICS] 富化双载（与 SNAPSHOT.retired_entries 同源同构）——旧端只读
  // retired_session_ids 零破坏；新端优先消费本字段做成因三拆
  retired_entries?: RetiredEntry[];
}

// [W-SEAT-SEMANTICS] 离席成员条目（成因入库，方案第三节口径纪律「状态=推导、
// 成因=入库」）：cause 记账三源——member-retire 动作=manual / trimHeadcounts 裁=
// idle-trim / 组挂起·结项 retireMembers=group-disband。detail 人读补充（闲置时长/
// 组名/模式）。无账条目（历史退休/记账前事件）cause 缺席=端上回落「离席」泛词
export interface RetiredEntry {
  session_id: string;
  cause?: "manual" | "idle-trim" | "group-disband" | "dispatch-sweep";
  since?: number;
  detail?: string;
}

// #316 手表配对请求：手表经 mDNS 发现 relay 后走 /ws?pair=1 待配对信道，relay 生成
// 6 位码发给手表屏显示，同时向 LAN 已鉴权客户端广播本事件——手机弹窗比对码后授权。
// 瞬态事件不走 EventBus（不落 events.ndjson），仅 ws-server 直播给 LAN 客户端
export interface PairRequestPayload {
  request_id: string;
  name: string;        // 手表上报名称（如 "OPPO Watch"）
  code: string;        // 6 位比对码（手表屏同显）
  expires_in: number;  // 秒
}

// 配对结果通知（授权/拒绝/过期）：手机端据此收起弹窗
export interface PairResolvedPayload {
  request_id: string;
  decision: "allow" | "deny" | "timeout";
}

// 议题①可信设备变更（2026-09-09，与 PAIR_REQUEST 同为瞬态：seq:0 不进 EventBus
// 缓冲、不落 events.ndjson、重连不补发——新配对提醒不该在掉线重连后重弹）。
// 新设备配对成功（pair_req 消费码 / 扫码授权 / 手机 LAN 配对）广播 add：补偿公共桥
// 广播定位暴露——race 攻击即便得手，攻击设备立刻出现在已配对手机的通知里；
// 管理员踢除广播 kick：在线客户端据此刷新设备清单。老客户端未知类型自动忽略
export interface PairedDevicePayload {
  dev: string;
  name: string;
  action: "add" | "kick";
}

// #52 插入问答通知全端化（/api/notify mode=confirm）：黄框 [待确认] todo 注入之外，
// 同时以瞬态事件直播给全部在线端（web/exe/手机），各端据此弹系统通知/横幅。
// 与 PAIRED_DEVICE 同款瞬态语义：seq:0、不进 EventBus 缓冲、不落 events.ndjson、
// 重连不补发——离线端由 [待确认] todo（落会话状态随 SNAPSHOT）兜底，不重复弹
export interface UserNotePayload {
  text: string;   // 通知原文（/api/notify text，≤120 字）
  ts: number;     // Date.now()（端上通知去重/展示时间用）
}

// #184 验收单状态推送（2026-09-24 用户实测：桌面端填完，手机列表待填卡滞留不消）：
// acceptances 只随 SNAPSHOT 下发，提交/回流/登记后无广播 → 在线手机要等重连才见新态。
// 触发点=LAN 提交落盘后（即时）+ 云回流 60s tick 的签名对账（顺带覆盖新出单/删单）。
// 与 USER_NOTE 同款瞬态语义：不落 events.ndjson、断线不补发（重连 SNAPSHOT 兜底）。
export interface AcceptancesUpdatedPayload {
  acceptances: AcceptanceSummary[]; // 与 SNAPSHOT.acceptances 同源（listAcceptances()）
}

// #212 记住规则变更（删规则后广播）：与 SNAPSHOT.allow_rules 同源（store.list() 全量）
export interface AllowRulesUpdatedPayload {
  rules: AllowRule[];
}

// M13-2 delta 投影形状（D18②：PROJECTS_UPDATED/BOARD_UPDATED 扩 payload，旧字段
// 保留旧端天然兼容）。设计铁律：全部差分用「带稳定 id 的完整条目」表达增改，端上
// 按 id upsert、removes 忽略未知 id——重复投递（同状态重复发射/双端各收一份）二次
// 应用零变化（幂等规格，test-delta-projection 锁）。帧级判定（三端照此实现）：
// `payload.delta !== undefined` → 增量 merge；缺席 → 覆盖式消费旧字段（旧 relay /
// mgr 重启后首帧，零行为变化）。
//
// 锚定纪律（M13-REV P1 回炉定案，三端照此实现）：delta 帧仅可在**锚定后**应用——
// 该域已消费过覆盖式帧（PROJECTS 域：SNAPSHOT.projects 全量索引或任一带 groups 的帧；
// BOARD 域：该 gid 任一带 board 的帧）。未锚定收到 delta 帧 = 丢弃 + 重拉重锚
//（PROJECTS 域随下一帧 SNAPSHOT 自愈；BOARD 域显式 COMMAND_PROJECT_DETAIL 按需重拉）。
// 「基线缺失→空集/空板起底 merge」是**禁止路径**：瞬态帧 seq:0 不进缓冲、重连不补发、
// 板域又无 SNAPSHOT 兜底，把「缺锚」错当「空集」会把中间态差分起底成错乱终态（掉帧
// 静默错乱）。覆盖式帧兼任锚定帧：先到先锚，之后 delta 帧才可应用。
export interface EntityDelta<T extends { id: string }> {
  /** 变更实体完整条目（整条替换，含未变字段——端上不做字段级合并） */
  upserts: T[];
  /** 移除实体 id（忽略未知 id=幂等；组域 v1 无删边恒空，编码留位） */
  removes: string[];
}
// 板 delta：条目级差分（不带板全量正文——M13-1 实体引用裁定沿承，板变更通知继续
// 走 emitBoard 专通道）；lessons 按 id upsert（append-only 语义由端上 ts 排序承载）；
// meta 承载板级元数据（frozen 翻转/时间戳推进——挂起/结项/复活边无条目变化也发帧）。
export interface BoardDelta {
  entries: EntityDelta<BoardEntry>;
  lessons: EntityDelta<LessonEntry>;
  meta: { frozen: boolean; updated_at: number };
}

// #26 M2 组织推送载荷（与 SNAPSHOT 同源同构）
export interface ProjectsUpdatedPayload {
  groups: ProjectGroup[]; // 旧字段保留：listGroups() 全量（小表，写穿全量；旧端覆盖式零变化）
  entity_refs?: string[]; // v2：本次变更组 id（端上局部刷新定位；与 delta 同进出）
  delta?: EntityDelta<ProjectGroup>; // v2：增量差分；缺席=首发/mgr 重启后首帧（端上覆盖式兜底）
}
// 帧双载（board 全量正文+delta 增量并存）=广播架构定案（M13-REV P3-6）：emitTransient
// 广播不区分端能力，旧端依赖旧字段（board 覆盖式）新端消费 delta；正文裁剪需 per-conn
// 能力分流——已裁不做（成本高收益低；WAN 极简集本不带板）。
export interface BoardUpdatedPayload {
  gid: string;
  board: ProjectBoard; // 旧字段保留：该组全量板（旧端覆盖式零变化）
  entity_refs?: string[]; // v2：本次变更条目/lesson id
  delta?: BoardDelta; // v2：增量差分；缺席语义同上
}
export interface OrgConfirmUpdatedPayload {
  pending: OrgConfirm[]; // listPendingConfirms()
}

// W-EXPP2 经验库推送载荷（与 SNAPSHOT.experience 同源同构，PROJECTS_UPDATED 同构形）：
// entries=旧字段保留（listExperience() 全量，覆盖式锚定/消费）；delta=条目级差分
//（mgr 重启后首帧无基线时缺席——端上覆盖式消费 entries 并锚定）。帧级判定沿 M13-2
// 铁律：payload.delta !== undefined → 增量 merge；缺席 → 覆盖式消费 entries。
export interface ExperienceUpdatedPayload {
  entries: ExperienceEntry[]; // listExperience() 全量（active+retired，归档移出后不含已归档）
  entity_refs?: string[]; // 本次变更条目 id（端上局部刷新定位；与 delta 同进出）
  delta?: EntityDelta<ExperienceEntry>; // 缺席=mgr 重启后首帧（端上覆盖式兜底）
}

// W-RULES2 团队规则库推送载荷（与 SNAPSHOT.rules 同源同构，ExperienceUpdatedPayload
// 同构形——帧双载沿 PROJECTS_UPDATED/EXPERIENCE_UPDATED 判例，不立第三种形状）：
// entries=全量（覆盖式锚定/消费）；delta=条目级差分（mgr 重启后首帧无基线时缺席，
// 端上覆盖式兜底）。规则库零 GC（retired/superseded 终态永在），entries 即全史。
export interface RulesUpdatedPayload {
  entries: RuleEntry[]; // listRules() 全量（active+retired+superseded，零 GC）
  entity_refs?: string[]; // 本次变更条目 id（与 delta 同进出）
  delta?: EntityDelta<RuleEntry>; // 缺席=mgr 重启后首帧（端上覆盖式兜底）
}

// #40 M4 派单完成回调（谁派活谁收通知）：worker 派单在 closeOpenDispatches 收口
// （onTurnEnd/onSessionEnd 兜底/挂起联动）时广播瞬态帧——在线端弹通知/横幅；
// 离线端由台账（SNAPSHOT 侧 org 状态/板）与重连全量兜底，不重复弹。同步失败路径
//（spawn 失败 CLI 当场拿 error）与断档补记（relay 重启，用户在场）不发此帧。
export interface DispatchDonePayload {
  dispatch_id: string;          // 同台账分单 id
  tier: string;                 // DispatchTier（圈 tier 字符串宽松化：端上只读展示）
  status: "done" | "failed" | "blocked" | "question"; // [v8-M2 E5] outcome 四值（blocked=待重排/question=待拍板——端上词表缺项回落原词渲染，零炸面）
  receipt: string;              // 回执（≤200 字，与台账同源）
  worker_session_id: string;    // 承接方会话（详情跳转用）
  gid?: string;                 // 项目组单才有（板联动跳转）
  actor?: string;               // "leader"=Leader CLI 派 / "user"=咨询档 / 缺省=旧数据
  ts: number;
}

// #42 设备身份元数据：pair_req 帧的可选自报字段，配对方各端按自身形态填——
// 浏览器报 UA 截断摘要+平台（"Chrome·Windows" 式），App 报 OS+型号+版本
//（"android·Pixel 8 · CC Deck 0.3.35" 式）。桥不解析透传；relay 只做长度校验
//（各字段非空字符串 ≤120 字符，超长截断，非字符串丢弃）后随 addPeer 持久化。
// 全字段可选：旧客户端不带 meta 一切照旧；存量 cloud-peers.json 无该字段读取天然
// 兼容（端上对无 meta 设备降级显示「未知设备」）
export interface PeerMeta {
  name?: string;      // 设备自报名（App 用服务器条目名，如 "cc.humumu.online"；浏览器沿用设备名）
  platform?: string;  // App：OS+型号（"android·Pixel 8"）；浏览器：平台（"Windows"）
  ua?: string;        // 浏览器 UA 截断摘要（"Chrome·Windows" 式；App 不报）
  app?: string;       // 应用标识+版本（"CC Deck 0.3.35" / 网页控制台标识）
  via?: string;       // 配对来源（W-ACCOUNT："account"=同账号免码；缺省=配对码）
}

// COMMAND_PEERS 返回的设备条目（议题①）：kind 按 dev 前缀派生（rl- 是 relay 自己，
// 不会出现在 peers）。pubkey 一并返回——公钥本就公开（发现帧 rk 同源），使「导出
// 设备清单备份」具备重装修复配对关系的完整材料（重装后粘回 data/cloud-peers.json）
export interface PairedDeviceInfo {
  dev: string;
  name: string;
  pubkey: string;
  kind: "phone" | "web" | "watch" | "other";
  paired_at: number;
  last_seen: number; // 0 = 未知（relay 重启后 last_seen 是内存态，重启即清零）
  meta?: PeerMeta;   // #42 自报身份元数据（配对时随 pair_req 入库；存量设备无此字段）
}

export type TypedEnvelope<T extends EventType = EventType> = Envelope<
  T,
  T extends keyof EventPayloadMap ? EventPayloadMap[T] : never
>;

// ---------- 命令（客户端 -> Relay，at-least-once + 幂等去重） ----------

export type CommandType =
  | "COMMAND_CREATE"
  | "COMMAND_MESSAGE"
  | "COMMAND_STOP"
  | "COMMAND_CONTINUE"
  | "COMMAND_REJECT"
  | "COMMAND_EXT_MODE"
  | "COMMAND_EXT_INPUT"
  | "COMMAND_EXT_STOP"
  // X1 多机编排：密封 xmsg 发送命令面（三口汇流；详见 XmsgCommand 接口注）
  | "COMMAND_XMSG"
  // [W-LINKQUALITY-R1] 断连遥测补报改 ws 帧上行（A审 P0/P1-1：HTTP 链 ccd_cfg 幽灵键
  // 全形态死+CF worker 无 /api/* 反代=云形态恒 404——帧通道一处修通 web-lan/web-cloud/rn）
  | "COMMAND_TELEMETRY_LINK"
  | "COMMAND_DELETE"
  | "COMMAND_RENAME"
  | "COMMAND_ANSWER"
  | "COMMAND_PAIR_START"
  | "COMMAND_PAIR_CODE"
  | "COMMAND_LOGIN_GRANT"
  | "COMMAND_WATCH_GRANT"
  | "COMMAND_PEERS"
  | "COMMAND_PEER_KICK"
  | "COMMAND_PEERS_IMPORT"
  | "COMMAND_CLOUD_INFO"
  | "COMMAND_PERM"
  | "COMMAND_MODEL"
  | "COMMAND_REFRESH_TODOS"
  | "COMMAND_TODO_HIDE"
  | "COMMAND_PIN_SESSION"
  | "COMMAND_RESUME_SESSION"
  | "COMMAND_IMPORT_PUSH"
  | "COMMAND_ALLOW_RULE_REMOVE"
  | "COMMAND_ORG_CONFIRM"
  | "COMMAND_PROJECT_DETAIL"
  | "COMMAND_ARTIFACT_FETCH"
  | "COMMAND_SETTINGS_UPDATE"
  | "COMMAND_RELAY_NAME_SET"
  | "COMMAND_ORG_ACTION"
  | "COMMAND_NOTIFICATION_ACK"
  | "COMMAND_ENGINE_PROFILE_UPDATE"
  | "COMMAND_ARTIFACT_GROUP_FETCH"
  // M12-1 四新命令（v2-m10-freeze §3.1 新增候选定岗）：均经 orgCommand 咽喉→orgAction
  // 单漏斗执行（canonical payload→旧 shape adapter 映射，不建第二事实源）
  | "COMMAND_TASK_CREATE"
  | "COMMAND_TASK_UPDATE"
  | "COMMAND_DISPATCH"
  | "COMMAND_LESSON_APPEND"
  // #102 批 B 引擎登录引导（把饭喂到嘴里）：start/status/verify/cancel 四动作
  | "COMMAND_ENGINE_LOGIN";

export interface CommandBase {
  command_id: string;   // 客户端生成（uuid），Relay 按此去重
  type: CommandType;
  ts: number;
  auth?: {
    device_id: string;
    role: "owner" | "operator" | "viewer";
    capabilities: string[];
  };
  actor?: {
    device_id: string;
    role: "owner" | "operator" | "viewer";
    capabilities: string[];
  };
}

export interface CreateCommand extends CommandBase {
  type: "COMMAND_CREATE";
  // autoMkdir（#208）：客户端创建表单「目录不存在时自动创建」开关，开=指定目录
  // 不存在时 relay 侧 mkdir -p；缺省/假 = 旧三级回落行为
  // engine：缺省 = claude；未知引擎由 relay registry 明确拒绝。
  payload: { cwd: string; prompt: string; permissionMode?: ManagedPermissionMode; autoMkdir?: boolean; engine?: SessionEngine; model?: string; provider?: string };
}

export interface MessageCommand extends CommandBase {
  type: "COMMAND_MESSAGE";
  // images：原始 base64（JPEG），由手机端压缩后上送
  // files（#62）：文档等非图片附件——SDK 消息只收 image blocks，relay 落盘 tmp 后
  // 把「正文 + 路径处理指令」下发（sanitize 限 2 个/6MB，见 session-manager）
  payload: { session_id: string; text: string; images?: string[]; files?: UploadBlob[] };
}

export interface StopCommand extends CommandBase {
  type: "COMMAND_STOP";
  payload: { session_id: string };
}

export interface ContinueCommand extends CommandBase {
  type: "COMMAND_CONTINUE";
  // #212 remember_scope：allow 本次的同时落「允许并记住」规则（本会话/所有会话）。
  // 可记忆性以当时下发的 WaitingPayload.remember 为准（危险形态 relay 不落规则）
  payload: { session_id: string; request_id: string; remember_scope?: "session" | "global" };
}

export interface RejectCommand extends CommandBase {
  type: "COMMAND_REJECT";
  payload: { session_id: string; request_id: string; reason?: string };
}

// 外部会话（hooks 桥接）远程审批开关
export interface ExtModeCommand extends CommandBase {
  type: "COMMAND_EXT_MODE";
  payload: { session_id: string; enabled: boolean };
}

// 外部会话输入注入（空闲时敲进终端；忙时排队，回合结束自动发送）。
// #54 images：原始 base64 数组（与 COMMAND_MESSAGE 同口径，sanitize 限 4 张/8MB）——
// relay 落盘临时目录后把「正文 + 路径查看指令」注入，CLI 用 Read 工具看图
// #62 files：非图片附件（sanitize 限 2 个/6MB），落盘后「正文 + 路径处理指令」注入
export interface ExtInputCommand extends CommandBase {
  type: "COMMAND_EXT_INPUT";
  payload: { session_id: string; text: string; images?: string[]; files?: UploadBlob[] };
}

// X1 多机编排（PRD v0.3 §4.2）：密封 xmsg 发送命令面——三口（ccops send --dev /
// org dispatch --remote / 会话卡跨机发送按钮）汇流本命令（A 路裁决：不造第三套命令面）。
// op=send（dev 目标设备 + session 目标会话缺省=对端值班位 + text ≤32KB）/ status
//（msg_id 轮询回执态，ccops 阻塞回显）/ peers（对端清单，按钮选单数据源）。
export interface XmsgCommand extends CommandBase {
  type: "COMMAND_XMSG";
  payload: { op?: "send" | "status" | "peers"; dev?: string; session?: string; text?: string; msg_id?: string; source_session?: string };
}

// [W-LINKQUALITY-R1] 遥测补报帧命令：events=端侧断连/重连事件批（服务端校验+指纹
// 去重后落账，见 link-quality.ts ingestLinkEvents 单口）；get="summary"=诊断卡取数
//（ack.data 回 LinkSummary）。HTTP /api/telemetry/link 降级为调试口不再是主链。
export interface TelemetryLinkCommand extends CommandBase {
  type: "COMMAND_TELEMETRY_LINK";
  payload: { events?: unknown; get?: "summary" };
}

// 外部会话打断（向终端注入 Esc）
export interface ExtStopCommand extends CommandBase {
  type: "COMMAND_EXT_STOP";
  payload: { session_id: string };
}

// 删除会话（仅 DONE/ERROR；从内存与历史中移除）
export interface DeleteCommand extends CommandBase {
  type: "COMMAND_DELETE";
  payload: { session_id: string };
}

// 会话重命名（用户手动命名；锁定后自动命名不再覆盖）
export interface RenameCommand extends CommandBase {
  type: "COMMAND_RENAME";
  payload: { session_id: string; title: string };
}

// AskUserQuestion 作答：answers[i] 对应 questions[i]（选项 label 或自由输入文本）
export interface AnswerCommand extends CommandBase {
  type: "COMMAND_ANSWER";
  payload: { session_id: string; request_id: string; answers: string[] };
}

// 云桥配对：手机经已鉴权的 LAN 信道发起（token 即信任锚，无需扫码），
// 上送手机 box 公钥，relay 回 PAIR_ACK 携带云配置 + relay 公钥
export interface PairStartCommand extends CommandBase {
  type: "COMMAND_PAIR_START";
  payload: { pubkey: string; name?: string };
}

// 已配对的信任设备（手机）请求签发网页端配对码，ACK 携带 pair_code。
// ttl_ms 可选：按次长码（≤30min，pairing.ts 夹逼；F4——此前命令无参数，长码只能
// 走 HTTP ?ttl。手机抽屉「长码」入口为 P2，本期先通协议）
export interface PairCodeCommand extends CommandBase {
  type: "COMMAND_PAIR_CODE";
  payload: { ttl_ms?: number };
}

// #325 扫码登录：手机扫了网页端出示的二维码后授权该会话——relay 把
// session_pk 升格为已配对 peer 并主动推 pair_ack，网页端免输码落成云源
export interface LoginGrantCommand extends CommandBase {
  type: "COMMAND_LOGIN_GRANT";
  payload: { session_dev: string; session_pk: string; name?: string };
}

// #316 手表配对授权：手机对 PAIR_REQUEST 弹窗的允许/拒绝（LAN 鉴权信道发来）
export interface WatchGrantCommand extends CommandBase {
  type: "COMMAND_WATCH_GRANT";
  payload: { request_id: string; allow: boolean };
}

// 议题①可信设备清单：LAN token / 云 E2E 已配对信道均可发（Command 双信道通用）
export interface PeersCommand extends CommandBase {
  type: "COMMAND_PEERS";
  payload: Record<string, never>;
}

// #25b 本机 relay 云桥身份自述（移动网络手机接入用）：回 {cloud:false} 或
// {cloud:true, bridge, bt, rd, rk}——控制台据此给手机发本机 relay 的 ccdeck-add 码
export interface CloudInfoCommand extends CommandBase {
  type: "COMMAND_CLOUD_INFO";
  payload: Record<string, never>;
}

// 议题①踢除已配对设备：移除 peers + 各桥发明文 pair_nack 令其立即停止重连；幂等
export interface PeerKickCommand extends CommandBase {
  type: "COMMAND_PEER_KICK";
  payload: { dev: string };
}

// 导入配对备份（导出的逆操作）：条目与 COMMAND_PEERS 下发一致，按 dev 合并（已存在跳过）
export interface PeersImportCommand extends CommandBase {
  type: "COMMAND_PEERS_IMPORT";
  payload: { peers: { dev: string; pubkey: string; name?: string; meta?: PeerMeta; paired_at?: number }[] };
}

// #79 输出物远程拉取（授权锚点：path 必须命中该会话已登记 artifacts，见
// session-manager COMMAND_ARTIFACT_FETCH）。ACK 成功携带 artifact:{size,mime}，
// 数据经瞬态 ARTIFACT_CHUNK 帧回发（ref = command_id）
export interface ArtifactFetchCommand extends CommandBase {
  type: "COMMAND_ARTIFACT_FETCH";
  payload: { session_id: string; path: string };
}

// #212 删除「允许并记住」规则（设置页「记住的规则」列表）。成功后 relay 广播
// ALLOW_RULES_UPDATED 全量，各端列表收敛；幂等（删不存在的 id 回 ok:false）
export interface AllowRuleRemoveCommand extends CommandBase {
  type: "COMMAND_ALLOW_RULE_REMOVE";
  payload: { id: string };
}

// #26 M2 组织确认单决议（用户点击确认卡 ✓/✗；Leader 只提案不决议）。成功后 relay
// 广播 ORG_CONFIRM_UPDATED + PROJECTS_UPDATED（副作用=组状态迁移/信任累积等）
export interface OrgConfirmCommand extends CommandBase {
  type: "COMMAND_ORG_CONFIRM";
  payload: { confirm_id: string; approve: boolean };
}

// #26 M2 项目组详情（ack.data = { group, board, receipts }：编制 + 全量板 + 该锚点
// 最近派单回执流——§3.1 项目组详情四分节的数据源）
export interface ProjectDetailCommand extends CommandBase {
  type: "COMMAND_PROJECT_DETAIL";
  payload: { gid: string };
}

// #17 第二批：雇员独立家开关热切换（三端设置项）。ack.data = 最新状态
//（EmployeeHomeSettingsPayload）；成功后广播 SETTINGS_UPDATED，env 锁定时 ok:false
// W2-7（borrow-wave2 D4）：payload 增可选 theme——两键独立更新（带谁改谁），均缺席=拒收
export interface SettingsUpdateCommand extends CommandBase {
  type: "COMMAND_SETTINGS_UPDATE";
  payload: { employee_home?: boolean; theme?: "dark" | "light" };
}

// #272 源名称改名：name 空=清空回落 hostname；ack.data={relay_name} 生效名
export interface RelayNameSetCommand extends CommandBase {
  type: "COMMAND_RELAY_NAME_SET";
  payload: { name: string };
}

export interface OrgActionCommand extends CommandBase {
  type: "COMMAND_ORG_ACTION";
  payload: { action: "create"; name: string; anchor_dir: string; tier: string };
}

// ---------- M12-1 四新命令（canonical payload 冻结，v2-m10-freeze §3.1 新增候选） ----------
// 公共约定：ACK ok 路径 data={entity_id, gid}（设计稿 §七口径）；DISPATCH 并列 dispatch_id。
// 全部经 orgCommand 咽喉（org:write 能力位+审计一行）→orgAction 单漏斗执行。

// 建板卡：映射 orgAction board/op=upsert（无 entry_id=新卡，status 缺省 backlog）
export interface TaskCreateCommand extends CommandBase {
  type: "COMMAND_TASK_CREATE";
  payload: {
    gid: string;                                  // 目标组（板随组落 boards/<gid>.json）
    text: string;                                 // 卡文本（store 层必填）
    status?: BoardEntryStatus;                    // D18 五态词表（缺省 backlog）
    note?: string;
  };
}

// 改板卡：映射 orgAction board/op=upsert（带 entry_id=更新，status 缺省不动旧值）。
// text 可选——缺省时 adapter 从现板补旧值（M12-2 编排最常用"只推 status"）
export interface TaskUpdateCommand extends CommandBase {
  type: "COMMAND_TASK_UPDATE";
  payload: {
    gid: string;
    entry_id: string;                             // 目标卡（不存在即拒）
    text?: string;
    status?: BoardEntryStatus;                    // D18 五态词表（submitted 受 store 层 R1 资格锁）
    note?: string;
  };
}

// 派单：映射 orgAction dispatch→dispatchWorker（M12-1 只做命令面接线，零新增编排——
// task.create→dispatch 自动编排语义是 M12-2 的单）。gid 派单锚取自组（anchor_dir 可省）；
// entry_id 认领既有板卡（触发依赖/gate 前置检查）
export interface DispatchCommand extends CommandBase {
  type: "COMMAND_DISPATCH";
  payload: {
    gid?: string;
    anchor_dir?: string;                          // gid 缺省时必填（绝对路径）
    /** M12-2：无 task 时必填（M12-1 语义零变化）；编排链（带 task）可省——缺省兜底 task.text */
    prompt?: string;
    title?: string;
    entry_id?: string;
    role?: string;
    skills?: string[];
    engine?: string;                              // SessionEngine 词表外拒收（store 层校验）
    model?: string;
    provider?: string;
    /** M12-2 编排链开关：给了就先写卡（task 入账）再派单（认领承接），task.create→dispatch
     * 自动链。与 entry_id 互斥（既建新卡又认领旧卡属二义性，拒收）。依赖/gate 预检不过
     * 零写零 spawn 返回 blocked；坏引用（depends_on 指不存在卡）error 拒收非 blocked。 */
    task?: {
      text: string;
      status?: "backlog" | "claimed";             // D18 词表：缺省 backlog（终态/候选态建卡不收，done 建卡即完成不收原则）
      note?: string;
      depends_on?: string[];                      // #087 beads：依赖卡 id 引用
      gate?: { reason: string };                  // #087 gate：编排只设闸，清除仍走人决策口（gate:null 无自动路径）
    };
    /** M12-3 重投锚：原单 dispatch_id——新台账行沿用原单 root id（同 id 追加行：读侧
     * 收敛视图末行赢=重投后看到 running；导入侧行序终态切分自动出 <id>#r<N> 段链，
     * 零改导入器）。原单须已终态（done/failed），在途单拒收防双跑。 */
    redispatch_of?: string;
  };
}

// 经验回流：映射 orgAction lesson-append（M12-1 新增最小 action，单漏斗内调 addLesson
// ——板冻结/文本必填/tags 洗刷语义全在 store 层）
export interface LessonAppendCommand extends CommandBase {
  type: "COMMAND_LESSON_APPEND";
  payload: {
    gid: string;
    text: string;
    tags?: string[];
    source_dispatch_id?: string;
  };
}

export interface NotificationAckCommand extends CommandBase {
  type: "COMMAND_NOTIFICATION_ACK";
  payload: { notification_key: string; action: "handled" | "dismissed" };
}

export interface EngineProfileUpdateCommand extends CommandBase {
  type: "COMMAND_ENGINE_PROFILE_UPDATE";
  payload: { engine: SessionEngine; provider: string; profile_ref: string };
}

export interface ArtifactGroupFetchCommand extends CommandBase {
  type: "COMMAND_ARTIFACT_GROUP_FETCH";
  payload: { session_id: string; group_key: string };
}

// #102 批 B 引擎登录引导（把饭喂到嘴里）：start=幂等起登录 pane（ACK data=流程
// 投影，与 AUTH_REQUIRED payload 同构）；status=查当前流程（瞬态事件断线不补发的
// 重连兜底）；verify=「我已完成登录」异步直探（结果走 AUTH_REQUIRED 事件，ACK 只
// 受理）；cancel=收 pane。engine=claude 拒（免检）。
export interface EngineLoginCommand extends CommandBase {
  type: "COMMAND_ENGINE_LOGIN";
  payload: { engine: SessionEngine; action?: "start" | "status" | "verify" | "cancel" };
}

export type Command =
  | CreateCommand
  | TelemetryLinkCommand // [W-LINKQUALITY-R1] 补报帧命令（见接口注）
  | MessageCommand
  | StopCommand
  | ContinueCommand
  | RejectCommand
  | ExtModeCommand
  | ExtInputCommand
  | ExtStopCommand
  | XmsgCommand
  | DeleteCommand
  | RenameCommand
  | AnswerCommand
  | PairStartCommand
  | PairCodeCommand
  | LoginGrantCommand
  | WatchGrantCommand
  | PeersCommand
  | PeerKickCommand
  | PeersImportCommand
  | CloudInfoCommand
  | PermCommand
  | RefreshTodosCommand
  | TodoHideCommand
  | ModelCommand
  | PinSessionCommand
  | ResumeSessionCommand
  | ImportPushCommand
  | AllowRuleRemoveCommand
  | OrgConfirmCommand
  | ProjectDetailCommand
  | SettingsUpdateCommand
  | RelayNameSetCommand
  | ArtifactFetchCommand
  | OrgActionCommand
  | NotificationAckCommand
  | EngineProfileUpdateCommand
  | ArtifactGroupFetchCommand
  | EngineLoginCommand
  | TaskCreateCommand
  | TaskUpdateCommand
  | DispatchCommand
  | LessonAppendCommand;

// 托管会话权限模式切换（default=每次确认 / acceptEdits=自动接受编辑 / plan=只读规划 /
// bypassPermissions=跳过全部确认——skip 会话被误切后靠此切回）
export interface PermCommand extends CommandBase {
  type: "COMMAND_PERM";
  payload: { session_id: string; mode: ManagedPermissionMode };
}

// #388 会话模型切换：注入 CLI 原生 /model 命令，下一回合生效
export interface ModelCommand extends CommandBase {
  type: "COMMAND_MODEL";
  payload: { session_id: string; model: string };
}

// 手动刷新任务清单：外部会话强制重读 CLI 任务存储并重发；托管会话重发当前值
export interface RefreshTodosCommand extends CommandBase {
  type: "COMMAND_REFRESH_TODOS";
  payload: { session_id: string };
}

// 0.4.4 合并扫码（跨网导入）：手机扫合并码后选「回传连接」，经此命令把一条连接
// 条目推给出示二维码的网页/exe 端（target_dev/pk 来自码内）。relay 校验形状后用
// target_pk 密封 {t:"ccdeck-import-resp"} 经桥投递——目标端未配对也能收（解密用它
// 自己 keypair 的 secretKey，验证发件方用其已知的 relay 公钥 rk）。与旧 LAN rt 回传
// 通道并存：云路径跨网络，rt 路径限同一 WiFi
export interface ImportPushCommand extends CommandBase {
  type: "COMMAND_IMPORT_PUSH";
  payload: {
    target_dev: string;      // 出码端 dev（wb-…，须与 target_pk 派生值一致）
    target_pk: string;       // 出码端公钥（seal 收件人）
    entry: ImportPushEntry;  // 回传的连接条目（手机侧 ImportPicker 构建）
    note?: string;           // 附注（"未在线，未附码" 等；relay 截 80 字透传出码端 toast）
  };
}

// 回传条目形状（与旧 rt 通道的 ccdeck-import-resp.entry 同构，relay 只做校验不解释）
export interface ImportPushEntry {
  kind: "lan" | "cloud";
  wsUrl: string;
  token?: string;            // lan 必填；cloud 为桥令牌
  cloud?: {                  // cloud 必带：出码端凭此免输码 pair
    url: string;
    token: string;
    rd: string;              // relay dev（rl-…）
    rk: string;              // relay 公钥（出码端 pair 后验证帧用）
    paired: true;            // 常量 true：手机侧有 cloud 配置才出云条目，relay 强制置 true
    code?: string;           // 一次性配对码（在线源现领，6-8 位）
  };
}

// 隐藏任务清单条目：CLI 任务存储无法外部真删，relay 按 content 归一化匹配在
// setTodos 咽喉点过滤（hook/transcript/手动刷新三条路径全覆盖）；持久化到 data/todo-hidden.json
export interface TodoHideCommand extends CommandBase {
  type: "COMMAND_TODO_HIDE";
  payload: { session_id: string; content: string }; // content = 条目原文（TodoItem.content）
}

// #49 托管会话置顶（写穿 data/pinned-sessions.json，跨重启保留）。pin 后 relay 重启
// 该会话以休眠态登记（saved），unpin 随时可发（含休眠态——摘除休眠卡）
export interface PinSessionCommand extends CommandBase {
  type: "COMMAND_PIN_SESSION";
  payload: { session_id: string; pinned: boolean };
}

// #49 按需恢复：点击「已保存」休眠卡时触发，relay 用 transcript resume（SDK 会话 id）
// 拉起 AgentSession，不注入任何用户消息（恢复后停在等待输入）。成功→saved 清除、
// 会话正常在线；失败→ERROR + last_error（卡片标「恢复失败」），saved 保留可重试
export interface ResumeSessionCommand extends CommandBase {
  type: "COMMAND_RESUME_SESSION";
  payload: { session_id: string };
}

// hooks 桥接：bridge-hook.mjs -> POST /bridge/hook 的请求体（token 走 x-bridge-token header）
export interface BridgeEvent {
  event: string;               // hook_event_name
  session_id: string;          // CLI 侧 session_id
  cwd: string;
  permission_mode?: string;
  transcript_path?: string;    // CLI 转录 JSONL（assistant 文本提取用）
  prompt?: string;             // UserPromptSubmit
  tool_name?: string;          // Pre/PostToolUse
  tool_use_id?: string;        // Pre/PostToolUse 的 tool_use id（CLI 版本未携带时为空，bridge 合成兜底）
  tool_input?: unknown;
  tool_response?: unknown;     // PostToolUse
  message?: string;            // Notification
  reason?: string;             // SessionEnd
  cli_pid?: number;            // hook 侧定位的 CLI 进程 pid（祖先解析+按 session_id 缓存）
  client_hint?: string;        // DEV-254：客户端来源 env 签名（bridge-hook.mjs clientHintFromEnv——"orca"/"multica"；皆无缺省不传=CLI 桶）
}

// ---------- 命令回执（Relay -> 客户端，确认命令已受理） ----------

// 云桥配对信息（仅 COMMAND_PAIR_START 成功的 ACK 携带；手机存进 ServerEntry.cloud）
export interface CloudPairInfo {
  url: string;           // 桥地址（CCR_CLOUD_URL 原样）
  token: string;         // 桥层连接 token
  relay_dev: string;     // relay 云设备 id（rl-…，公钥派生）
  relay_pubkey: string;  // relay box 公钥 b64
}

export interface CommandAckPayload {
  command_id: string;
  ok: boolean;
  session_id?: string;   // COMMAND_CREATE 成功时返回
  error?: string;
  /** #75 仅 COMMAND_CREATE 成功：实际引擎回显（缺省=claude 旧语义）；与请求引擎不一致
   * 时 degraded=true+degraded_reason 显式标记（提案 §6.2「标记已降级不隐藏差异」——
   * 端上据此显示降级徽标，不静默换引擎）。 */
  engine?: SessionEngine;
  degraded?: boolean;
  degraded_reason?: string;
  /** P81-2 开卡权限求值回执（COMMAND_CREATE/组织派单成功时携带）：effective≠normalized
   * 即发生降级（端上可显示 effective badge）；forbidden 拒绝面走 ok:false+error 不带本字段。 */
  permission?: { normalized: string; effective: string; native_mode: string | null; reason: string };
  /** #102 批 A：COMMAND_CREATE 因引擎未登录被拒（fail-fast 拦截）——needs_auth=true +
   * auth_hint 登录指引，端上显示可操作提示而非笼统错误；其余路径不携带（旧客户端零感知） */
  needs_auth?: boolean;
  auth_hint?: string;
  cloud?: CloudPairInfo; // 仅 COMMAND_PAIR_START 成功时携带
  pair_code?: { code: string; expires_in: number }; // 仅 COMMAND_PAIR_CODE 成功时携带
  peers?: PairedDeviceInfo[]; // 仅 COMMAND_PEERS 成功时携带（议题①）
  /** 仅 COMMAND_PEERS_IMPORT 携带：实际导入条数。-1 哨兵（P3-②，#223 互审B 收口）：
   * 内存已合并但 cloud-peers.json 落盘失败——ok 仍为 true（失败信号包在 imported 里，
   * 消费方判导入失败须看 -1 而非 ok），重启将回退该批导入。≥0＝真实导入数（已存在
   * 条目跳过不计），导入数恒 ≥0 故 -1 无歧义；ack 结构保持不改（session-manager
   * setCloud 结构类型钉死 importPeers: (entries)=>number，-1 是零扩面唯一解）。
   * 仓内消费方：web-console 导入页显示面已修（index.html:12715-12719）——
   * `ack.imported === -1` 走专道 toast「导入成功但落盘失败，重启后该批导入将回退」，
   * 不再把 -1 显示成「已导入 -1 台设备」（#233 互审A 核实，注记随修同步）；手机端
   * 在外部仓库不可证伪。 */
  imported?: number; // 仅 COMMAND_PEERS_IMPORT 携带：实际导入条数；-1＝落盘失败哨兵（见上）
  // #25b 仅 COMMAND_CLOUD_INFO：本机 relay 云桥身份（cloud:false = 未配云桥）
  cloudInfo?: { cloud: boolean; bridge?: string; bt?: string; rd?: string; rk?: string };
  // #79 仅 COMMAND_ARTIFACT_FETCH 成功时携带：字节数 + 扩展名推导的 MIME
  //（客户端分级预览用；数据本体走 ARTIFACT_CHUNK 瞬态帧）
  artifact?: { size: number; mime: string };
  // #26 M2 仅 COMMAND_PROJECT_DETAIL 成功时携带：{ group, board, receipts }
  data?: unknown;
  // #65 幂等重放标记：同 command_id 二次到达时回放首次回执并置 true（首次执行
  // 的回执恒不带）；ok/error 语义保持首次原样，客户端不识别也不受影响
  duplicate?: boolean;
}

// ── W-ORG-DEFECTS（2026-11-01 用户 1101 定性编排层产品缺陷 P0 批）──
// 链路审计动作词表权威单点：此前词表散在 session-manager emitChainAudit 签名内联
// union（15 词），本批新增六词时收敛到 types（「新词入 types」口径）。新词语义：
//   harvest-violation = 越权收割拦截（scripts/hooks/pre-push 审计行→relay 轮询消费）
//   worktree-busy     = worktree 互斥锁拒派/拒注（他人活锁，dispatch-lock.ts 判定）
//   hold-overtime     = held 卡 >48h 超时提醒（出口①）
//   hold-release      = held 卡一键破锁（出口②：用户催收/人工释放）
//   zombie-retire     = 僵尸看门狗自动退休（两轮确认后 member-retire）
//   receipt-drop      = 回执文件落盘事件（feedPM receipt-drop 源，事件唤醒）
// session-manager 方法签名引用 ChainAuditAction（行为零变化）；两处改动需同步——同步
// 责任在本注释（同 org-schema G5 镜像词表惯例）。
export const CHAIN_AUDIT_ACTIONS = [
  "pm-wake", "pm-claim", "dispatch-reroute", "stale-escalate", "failure-escalate",
  "dispatch-close", "gate-release", "transition-illegal", "recon-autoclose",
  "xmsg-send", "xmsg-recv", "xmsg-reject", "xmsg-inject", "xmsg-ack", "xmsg-first-contact",
  "harvest-violation", "worktree-busy", "worktree-lock-race", "hold-overtime", "hold-release", "zombie-retire", "receipt-drop", "wt-guard", "session-twin-blocked", "session-twin-detected", "rate-limit-backoff", "worker-cap", "duty-receipt-accept", "duty-receipt-action", "duty-receipt-missing", "group-dissolve",
  "session-twin-replace", // #390 P1：renewable 换代接管——活孤儿先杀后拉审计（agent=null 面杀旧此前 no-op=叠实例无审计）
  "continuity-disclose", // C-MODE-B2 模块5：续接断链披露（resume 失败/对准退役/上下文不可用→新会话承接时 prompt 注入连续性声明）
  "plan-queue-release", // v8-M3-S1（t-b563dc2a）：上游规划队列放行审计（released/blocked/受理失败逐单口径——对账 release 与台账派发行）
  "plan-queue-corrupt", // v8-M3-S1 r-fix（t-9f318b29，C P2-2）：队列文件损坏审计（坏 JSON 告警+备份 .bad-<epoch>——空态起步不再无声覆盖，loadPq 统一入口发射）
  "wakeup-reconcile", // v8-M3-S2 r-fix（t-841671fc，C P2-F1）：启动对账——崩溃窗 fired 残骸 executor 补跑（RECONCILED-* 审计帧先行；armed 态照旧 EXPIRED 兜底不进对账）
  "board-adopt", // boardfix（1103 板面说谎）：重派接卡——题名匹配 backlog 陈卡接续单（note 留痕不另开新卡）
  "board-force-close", // boardfix R3：72h 断链残留强翻（hold/人工重开两道豁免后）——自愈动作入审计流（converge 回调发射）
  "builder-tag-coldstart", // W-ROLE-BUILDER：新建岗 tag 首派无装配观测——探测降级告警不拒收（清熟手走新会话；Builder 策展声明在档）
  // [W-ENGDIST-A]（t-2b1165a2，1110 用户拍板「别的用户安装之后也是 100%」）：引擎分发面
  // 三词——安装器结果（done/fail 终态入流）+ trae 补丁自动应用/失败降级（A 路挂点审计）
  "engine-install",
  "engine-patch-apply",
  "engine-patch-fail",
  "sleep-s2", // v8-M2-S2 派完即睡：worker 收口即睡/Leader 无覆盖期望 30min 退休——驻留迁移入审计流（设计 v8-orchestration-semantics §2.1/§2.2）
  "board-recon", // [W-BOARDRECON]（1104 第三现；R1 分工=孤儿/滞留/告警——终态收殓归 recon）：三方对账器入审计流
  "deliver-callback", // W-DELIVERCB（用户 1102 拍板）：沃克交付直达——线一线二投递/去重跳过/无目标占坑全入审计流
  "watch-feed", // W-WATCHAGENT（1104 用户令）：巡查员喂料——投递/哑然/滞留水位全入审计流（喂料链可观测面）
  "pr-report", // prchip（1104 用户问「pr 审查在泳道里有体现吗」）：PR 徽章上报落值/清除（PM 收割/worker 交付链——板卡+台账双写全入审计流）
  // [W-PMSEAT]（1104 用户实锤「串台」根治）：值守任命链+收割收尾联检+重启误伤守卫
  "pm-appoint-propose", // 值守任命提案（auto 提名出 pm-appoint 卡——未决零喂活）
  "pm-appoint-approved", // 任命卡 ✓ 落 override（值守喂活恢复）
  "pm-appoint-rejected", // 任命卡 ✗（用户否决/auto:pm-dead 自愈）——否决档记档不认领
  "pm-claim-rejected", // 双 PM 互斥拒收（活值守 PM 在位，挑战者被拒+现任收通知）
  "closeout-pending", // 收割收尾联检挂卡（dispatch 终态而 PR 未关——dispatch-closeout 卡入 PM 待办）
  "restart-skip-live-worker", // 重启误伤守卫（外部 worker pid 活→跳过重启清扫，待真实回合终态收口）
  // ---- R1（1105 双审返修）新增审计词 ----
  "pm-override-stale-pid", // 复合判活：override pid 活但在册会话 pid 已换代（pid 回收占位假阳）→视死清档
  "pm-release", // 值守位显式让出（org pm release 解锁出口——R1-B-F2）
  "pm-appoint-auto-dead", // 待决卡所属会话退出 auto 消卡（R1 起不入否决档——复活可再提名）
  "pm-appoint-target-dead", // 决议时点候选已死：任命作废不入否决档（R1-A-P1②）
  "pm-appoint-target-pid-changed", // 决议时点候选 pid 已换代（提名→决议间 CLI 重启）：作废不入档
  "pm-appoint-superseded-blocked", // 决议时点席位已有活值守 PM：陈旧卡作废不覆写（R1-B-F1 现任复查）
  "dispatch-no-duty-pm", // no-leader 模式派单时值守位空（时序对账告警档——R1-B-F1 半件）
  // ---- W-BOARDTRUTH5（1109 五现治本）新增审计词 ----
  "board-recon-loop", // 刀三生效探针心跳：对账常驻环每轮（含空转/off 档）一行——audit 流 >2h 无此行=环死（「建了从未跑」当日暴露）
  "boardtruth5-zombie-scan", // 刀二僵尸不变量对账轮判定清单（超 TTL 卡×三证分面）——强翻/告警动作前的研判留痕
  // ---- W-CARDLIFE-R2（1105 深夜用户令「不靠规则靠机制」：状态转移内建于动作） ----
  "cardlife-pr-merged", // PR merged 自动翻当轮卡 done（转移内建于动作——机械手降级为兼容路径）
  "cardlife-chain-close", // 终代收割闭同链前代卡（slug 基族+ts 窗 14d）
  "cardlife-chain-skip-live", // W-ORPHANCARD-R1 P1-1：链闭遇 claimed 且 owner 会话活跃（双审并行在跑）跳过不误翻——告警留其自然收口
  "cardterm-review-direct", // W-CARDTERM 刀一（1112 第六现）：审查单收口回执合规→卡直达 done（无收割后续的终态路径）
  "cardlife-pr-merged-blocked", // 资格闸：非 submitted 态收 PR merged 不自动翻（矛盾态人工核）
  "cardlife-flip-degraded", // pr-report 翻卡写失败（板冻结等）——degraded 告警
  "board-flip-degraded", // 收口翻卡 3 次重试失败——degraded 留痕+告警卡（回落裸设兜底）
  "cardlife-receipt-gate", // 收口 done 但回执尾行不合规——资格位把守板不动（不进 submitted）
  "cardlife-receipt-late", // W-CARDLIFE-R3 P1-2：回执迟写补翻——90s 复查军规行合规，被拦卡自动补位 submitted
  "boardtruth-pr-superseded", // W-BOARDTRUTH 刀1：同链 PR 收割即闭（merged 事件=后继铁证，核销评论留痕）
  "boardtruth-pr-close-degraded", // 刀1 降级：gh 不可用/关闭失败——人工核销兜底
  "boardtruth-unclaimed-ttl", // 刀2：未认领超时撤单（queued/dispatched 停滞超阈）
  "boardtruth-pr-merged-missed", // 刀3：审查中卡×PR merged 真值对账补翻（merged 事件丢失形态）
  "boardtruth-pr-closed-stale", // 刀3：审查中卡×PR 已闭（非 merged）——翻回 backlog 标陈
  "boardtruth-queue-evict", // W-BOARDTRUTH-R1（P1）：撤单驱逐 cap-queue 重放队列（主口=撤单时点清，兜底闸=drain 前查终态弃——台账 queued→failed→running 矛盾链根除）
  // ---- W-SEATALIVE（1106 断档第四现：CLI 回合退出≠PM 死）----
  "pm-override-turn-gap-expired", // pid 死且超回合间隙 TTL——真死清档（刀1 第三层出口）
  "pm-override-pid-replenished", // 回合拉起 pid 注册边补水 override（CLI 重启换代自愈——刀2）
  "pm-claim-renewed", // 同 sid 24h 内 claim 续任免卡（上次批准即续任授权——刀3）
  "pm-claim-idempotent-incumbent", // W-P2BATCH4 件5：现任同 sid claim 幂等零二卡（ownPending 后第三道防线——审计形态可观测）
  "engine-tool-blocked", // W-ENGSEC 批三：非 claude 引擎危险工具拦截（检测即斩/外部仅通知——engine-tool-audit.ndjson 同步落账）
  "pm-no-target-streak", // no_pm_target 连续≥2 轮告警卡（3h 静默睡不允许——刀4）
  "pm-override-pid-stale-candidate", // 刀2：pid 死但回合窗内候选保留（可观测不静默）
  "drainfix-dead-close", // W-DRAINFIX（1111 断档死锁治本）：周期 sweep 断档悬账收口（open 单 worker 判活=dead → failed 收口回 backlog，排队单随排水接续）
  "dispatch-sweep", // W-GATEPROBE（1111 断档死锁治本 delta）：断档 holder 席位回收（external/无 wrapper 形态 member 除名腾编制）/回收失败——僵尸看门狗不管的形态在这里出编制
  // ---- W-DISPATCHFIX（1120 用户军令级·三现治本）：派单链状态一致性 ----
  "dispatch-slug-dup", // 验收④：同 slug 在途拒收（板面零重复记账——同树双派时间窗防线）
  "headless-spawn", // 验收②：池空窗自动拉起 headless 消费者（claude -p 形态——含让位全局帽/引擎面不适用分支）
  "headless-spawn-failed", // 验收②：拉起失败升级（/api/notify 语义告警 PM——单留队列退避重试，绝不静默）
  "headless-reattach", // 返修 fix1（P1-1）：重启窗 headless 孤儿重挂——pid 活跳过清扫/在途计数回填/pid 退按 rc 落盘还原 exit 语义收口
  "dispatch-lock-gc", // 验收⑤：终态单锁 GC/弃单哨兵锁清（119min 死等形态退役——收口边清锁漏网兜底）
  // ---- W2-6（DEV-104）：审查回执结构化四段式——返修指令注入链（全模式一行留痕） ----
  "review-rework-inject", // cc-review 结构化块→机械返修单注入交付会话（notifyConfirm 既有通道）；degraded=降级原文注入；pm-fallback=无归属/不在册回落 PM
  // ---- v8-M1（DEV-59 设计 §6 M1）：编排层最小闭环——派完即睡＋回报唤醒 ----
  "expect-arm", // E3 arm-on-dispatch：dispatchWorker 建卡成功边 arm 期望规则（期望账入账）
  "expect-cancel", // E3 cancel-on-receipt：closeOpenDispatches 收口边撤期望规则（回报到达——等待结束）
  "wake-card", // E1 唤醒卡注入 Leader（W2 规则 fire 边沿——extInput/resumeAgent 双路径＋熔断入队形态）
  "wake-card-fail", // E1 唤醒卡注入失败（回落手机腿兜底——双投先到先投）
  "wake-card-direct", // v8-M3-S3：定向唤醒卡注入交付 worker（pr_checks fire 带 dispatchId 且单在途——subFanTarget 台账权威）
  "wake-card-direct-fail", // v8-M3-S3：定向唤醒失败回落 PM 聚合卡（终态/无归属/注入异常——降级不静默）
  // ---- v8-M2 E5（DEV-59 设计 §4.2 E5）：收口 outcome 四值路由 ----
  "outcome-escalate", // blocked/question 收口出口的 PM 指名注入留痕（blocked=待重排决策面/question=escalation 拍板——同 failed 注入通道，熔断压制形态也记）
] as const;
export type ChainAuditAction = (typeof CHAIN_AUDIT_ACTIONS)[number];
