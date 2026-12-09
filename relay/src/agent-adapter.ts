import { query } from "@anthropic-ai/claude-agent-sdk";
import type {
  HookCallbackMatcher,
  HookEvent,
  PermissionResult,
  PermissionUpdate,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { delimiter as pathDelimiter, join, resolve } from "node:path";
import { resolveClaudeCliPath } from "./cli-path.js";
import { resolveDataDir } from "./config.js";
import { suggestPattern, type AllowRuleStore } from "./allow-rules.js";
import { withContextWindowSuffix } from "./models.js";
import type {
  FileChangeStats,
  ActivityCapabilities,
  ActivityKind,
  SessionLogPayload,
  SessionStatus,
  SubagentInfo,
  StatusDockState,
  TodoItem,
  TokenUsage,
  WaitingPayload,
} from "./types.js";
import {
  buildAnswerMessage,
  detailToolResult,
  detailToolUse,
  diffLines,
  extractDiffStats,
  fileEditMetrics,
  fullText,
  parseAskQuestions,
  summarizeToolResult,
  summarizeToolUse,
  TaskTracker,
  truncate,
  capDetail,
  zaiToolName,
  isZaiOutput,
  zaiBridgePrefix,
  splitZaiText,
} from "./summarizer.js";
// #273 managed AskUserQuestion 挂起窗口：超时放行防死锁（passcomb 84min 实锤）+ 迟到作答转注入
import { AskUserHold, askHoldMs } from "./ask-user-hold.js";

// 会话子进程环境（M0，2026-09-18）：relay 守护进程常由 Finder/launchd/Tauri 拉起，
// PATH 仅 /usr/bin:/bin:/usr/sbin:/sbin——会话里 hook 报 node: command not found、
// gradle 报 Cannot run program "node"（当日实证），每个会话被迫手动补 PATH。spawn 时
// 统一补常见安装目录（不存在的目录在 PATH 里无害），CCR_EXTRA_PATH 可追加自定义位。
export function childEnv(opts?: { configHome?: string; orgRole?: string; turnReport?: boolean }): NodeJS.ProcessEnv {
  const extra = [
    join(homedir(), "node/bin"),       // 用户级 node（本机实证位置）
    "/usr/local/bin",                  // macOS Intel / 惯装位
    "/opt/homebrew/bin",               // macOS Apple Silicon (homebrew)
    join(homedir(), ".npm-global/bin"), // npm 全局自定义前缀惯用位
    ...(process.env.CCR_EXTRA_PATH ? process.env.CCR_EXTRA_PATH.split(pathDelimiter) : []),
  ];
  const cur = (process.env.PATH ?? "").split(pathDelimiter).filter(Boolean);
  const merged = [...cur, ...extra.filter((d) => d && !cur.includes(d))];
  return {
    ...process.env,
    PATH: merged.join(pathDelimiter),
    CCR_RELAY_CHILD: "1",
    CLAUDE_CODE_ENABLE_TODO_TOOLS: "1",
    // #17 雇员独立家：configHome 有值时 CLI 子进程的会话记录/任务清单/全局配置
    // 全部落到该目录，与用户默认家（~/.claude）物理隔离。undefined = 不设此键，
    // CLI 沿用默认家（用户自建会话/未启用开关的部署，行为与从前一致）
    ...(opts?.configHome ? { CLAUDE_CONFIG_DIR: opts.configHome } : {}),
    // W-ORG-DEFECTS A-P2-2：编排 worker 会话注入身份位——pre-push 收割闸的第二判据
    //（cwd 在 worktree 判据之外，env 位全域生效：worker 在任意 cwd push dev/main 均拦；
    // leader/PM 不注入=误拦零面）
    ...(opts?.orgRole ? { CC_ORG_ROLE: opts.orgRole } : {}),
    // W-DELIVERCB R2 P1-a：编排 worker 白名单——turn-report.mjs 自环闸（CCR_RELAY_CHILD）
    // 对带本标记的托管会话放行（线二交付自报对托管沃克复活；bridge hook 双注册语义不动）
    ...(opts?.turnReport ? { CCR_TURN_REPORT: "1" } : {}),
    // DEV-219 案 B（issue #347）：托管会话 turn-spool 写点随实例走——下发本实例落点
    //（CCR_TURN_SPOOL_DIR），与 drainTurnSpool 读点（cfg.dataDir/turn-spool，DEV-216）
    // 同走 resolveDataDir 单源：独立部署形态（不设 CCR_DATA_DIR→dataDir=cwd/data）钩子
    // 断联落档与 drain 回放同落点，补账链闭合；沙盒实例子会话写自家（隔离随链加强）。
    // resolve 绝对化：CCR_DATA_DIR 允许相对，CLI 子进程 cwd 与 relay 不同，相对串=写读
    // 两头错位（parseEmployeeConfigDir 同款 drift 闸）。主力形态值恒等于钩子旧家缺省
    //（~/.cc-deck/data/turn-spool），零行为变化；env 缺席回落家缺省由钩子侧兜（外部
    // 会话不经 childEnv，不在此面）。
    CCR_TURN_SPOOL_DIR: resolve(join(resolveDataDir(), "turn-spool")),
  };
}

// #134 id 防碰撞 BOOT 段铸造（2026-09-28 冲刺审查补锁：抽成导出函数供单测
// 验证「每次调用都是新随机尾」——防未来改回 static 复用静默复发时间线劫持）
export const mintAdapterBoot = (): string =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// W-KWP2 件一（B 路 B1，2026-10-11）：worker 插件通路。SDK query options 的 plugins
// 形状（sdk.d.ts SdkPluginConfig）：{ type: 'local', path, skipMcpDiscovery? }——显式
// 本地路径加载，不经 marketplace/config 安装体系，与 CLAUDE_CONFIG_DIR 独立家正交
//（雇员家没装过的插件也能加载，B1 断点②的根治点）。paths → SDK 形状映射抽纯函数
//（单测缝）；skipMcpDiscovery 恒 true：插件的 .mcp.json/manifest mcpServers 不加载
//（MCP 连接面不随插件静默扩大；KWP 岗位插件的 connector 依赖外部 SaaS 凭证，托管
// worker 场景既用不上也无凭证，拉起只会报错噪音）。要 MCP 的插件等有真实场景再评估放开。
export function toSdkPlugins(paths: string[]): { type: "local"; path: string; skipMcpDiscovery: true }[] {
  return paths.map((path) => ({ type: "local" as const, path, skipMcpDiscovery: true as const }));
}

export interface ActivityTaskSources {
  todos?: TodoItem[];
  dispatch?: string;
  board?: string;
  session?: string;
}

export interface ActivityMapperInput {
  state?: SessionStatus;
  operation?: string;
  activityKind?: ActivityKind;
  activityText?: string;
  tool?: string;
  ts?: number;
  occurred_at?: number;
  now?: number;
  task?: ActivityTaskSources;
  capabilities: ActivityCapabilities;
  allowWaiting?: boolean;
  unsupported?: string;
}

export type ActivityTimeBasis = "occurred_at" | "relay_received";

export interface AdapterPreflightResult {
  ok: boolean;
  command: string;
  errors: string[];
  warnings: string[];
}

export interface ClaudePreflightOptions {
  cliPath?: string | null;
  credentialConfigured?: boolean;
  version?: string;
}

export function preflightClaude(options: ClaudePreflightOptions = {}): AdapterPreflightResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const cliPath = options.cliPath === undefined ? resolveClaudeCliPath() : options.cliPath;
  if (!cliPath) errors.push("Claude CLI 未找到或不可执行");
  if (typeof query !== "function") errors.push("Claude SDK query 不可用");
  if (options.credentialConfigured === false) errors.push("Claude provider 凭证未配置");
  else if (options.credentialConfigured === undefined) warnings.push("凭证状态需由部署配置显式核验");
  if (!options.version) warnings.push("Claude CLI 版本需在目标环境通过 --version 核验");
  return { ok: errors.length === 0, command: cliPath ?? "claude", errors, warnings };
}

export type MappedStatusDock = StatusDockState & {
  time_basis: ActivityTimeBasis;
  unsupported?: boolean;
  diagnostic?: string;
};

function finiteTime(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function deriveActivityTaskSummary(task: ActivityTaskSources | undefined, now = Date.now()): StatusDockState["task_summary"] {
  const todo = task?.todos?.find((item) => item.status === "in_progress" && item.active_form?.trim());
  if (todo?.active_form) return { text: todo.active_form.trim(), source: "todo", updated_at: todo.updated_at ?? now };
  if (task?.dispatch?.trim()) return { text: task.dispatch.trim(), source: "dispatch", updated_at: now };
  if (task?.board?.trim()) return { text: task.board.trim(), source: "board", updated_at: now };
  if (task?.session?.trim()) return { text: task.session.trim(), source: "session", updated_at: now };
  return undefined;
}

export function mapActivityState(input: ActivityMapperInput): MappedStatusDock {
  const now = finiteTime(input.now, Date.now());
  const receivedAt = finiteTime(input.ts, now);
  const occurredAt = typeof input.occurred_at === "number" && Number.isFinite(input.occurred_at)
    ? input.occurred_at
    : undefined;
  const requestedState = input.state ?? "WORKING";
  const state = requestedState === "WAITING" && !input.allowWaiting ? "WORKING" : requestedState;
  const text = input.activityText?.trim() || input.operation?.trim();
  const activity = text ? {
    kind: input.activityKind ?? "system",
    text,
    ...(input.tool ? { tool: input.tool } : {}),
    observed_at: receivedAt,
    ...(occurredAt === undefined ? {} : { occurred_at: occurredAt }),
  } : undefined;
  const result: MappedStatusDock = {
    state,
    ...(deriveActivityTaskSummary(input.task, now) ? { task_summary: deriveActivityTaskSummary(input.task, now) } : {}),
    ...(activity ? { activity } : {}),
    capabilities: input.capabilities,
    updated_at: now,
    time_basis: occurredAt === undefined ? "relay_received" : "occurred_at",
    ...(input.unsupported ? { unsupported: true, diagnostic: input.unsupported } : {}),
  };
  return result;
}

export interface ActivityMergeResult {
  state: MappedStatusDock;
  merged: boolean;
  terminal: boolean;
}

export function mergeActivitySamples(
  previous: MappedStatusDock | undefined,
  next: MappedStatusDock,
  options: { windowMs?: number; terminal?: boolean } = {},
): ActivityMergeResult {
  const terminal = options.terminal === true || next.state === "DONE" || next.state === "ERROR" || next.activity?.kind === "tool_result";
  const sameTool = Boolean(previous?.activity?.tool && next.activity?.tool && previous.activity.tool === next.activity.tool);
  const sameKind = previous?.activity?.kind === next.activity?.kind;
  const delta = previous && next.activity ? Math.abs(next.activity.observed_at - (previous.activity?.observed_at ?? 0)) : Infinity;
  const windowMs = options.windowMs ?? 150;
  if (!terminal && sameTool && sameKind && delta <= windowMs) return { state: next, merged: true, terminal: false };
  return { state: next, merged: false, terminal };
}

export function mergeActivityFragments(
  previous: MappedStatusDock | undefined,
  next: MappedStatusDock,
  options: { windowMs?: number; terminal?: boolean } = {},
): MappedStatusDock {
  return mergeActivitySamples(previous, next, options).state;
}

export const CLAUDE_ACTIVITY_CAPABILITIES: ActivityCapabilities = {
  native_status: true,
  operation_summary: true,
  native_elapsed: false,
  approval: true,
};

export interface ClaudeActivityInput {
  status: SessionStatus;
  actionSummary?: string;
  log?: { kind: ActivityKind; text: string; tool?: string; ts?: number; occurred_at?: number };
  task?: ActivityTaskSources;
  now?: number;
}

export function mapClaudeActivity(input: ClaudeActivityInput): MappedStatusDock {
  return mapActivityState({
    state: input.status,
    operation: input.actionSummary,
    activityKind: input.log?.kind,
    activityText: input.log?.text,
    tool: input.log?.tool,
    ts: input.log?.ts,
    occurred_at: input.log?.occurred_at,
    now: input.now,
    task: input.task,
    capabilities: CLAUDE_ACTIVITY_CAPABILITIES,
    allowWaiting: true,
  });
}

// streaming input 模式的 prompt 源：push 用户消息 / end 收尾
export class AsyncQueue<T> {
  private values: T[] = [];
  private resolvers: ((r: IteratorResult<T>) => void)[] = [];
  private closed = false;

  push(value: T): void {
    if (this.closed) throw new Error("queue closed");
    const resolve = this.resolvers.shift();
    if (resolve) resolve({ value, done: false });
    else this.values.push(value);
  }

  end(): void {
    this.closed = true;
    for (const resolve of this.resolvers.splice(0)) {
      resolve({ value: undefined as never, done: true });
    }
  }

  get iterable(): AsyncIterable<T> {
    const self = this;
    return {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<T>> {
            const value = self.values.shift();
            if (value !== undefined) return Promise.resolve({ value, done: false });
            if (self.closed) {
              return Promise.resolve({ value: undefined as never, done: true });
            }
            return new Promise<IteratorResult<T>>((resolve) => self.resolvers.push(resolve));
          },
        };
      },
    };
  }
}

interface PendingPermission {
  tool: string; // #212 记规则用（allow 时从 pending 还原 tool+input）
  input: Record<string, unknown>;
  resolve: (r: PermissionResult) => void;
  created_at: number;
  toolUseId: string; // DEV-134 清扫守卫：canUseTool 的 tool_use 块 id（superseded 误清扫识别用）
}

// DEV-134：SDK 双 lane 竞态下「同代尾随消息」误清扫的守卫参数与纯函数（导出供
// test-sweepguard 单测，sweepStalePending 消费）。
//
// 竞态机理（test-273-askuser-e2e 复现帧序实证）：SDK 侧 control_request 不 await
//（sdk.mjs `this.handleControlRequest(e); continue`），消息泵是独立异步 lane——CLI
// 对同一次工具调用先发 assistant 快照/stream_event、再发 can_use_tool 控制请求，
// 上膛（pending.set）后泵才消费到这些尾随消息，被 sweepStalePending 误读成
// 「CLI 已越过权限门」把活 pending 清成 superseded（模型收「请求已失效」错误后
// 重问/放弃，远程作答变 no such pending request）。两道守卫：
// ①消息身份：assistant/stream_event 携带本 pending 的 tool_use 块 = 该消息正是
//   被门禁的调用本身（同代生成产物），永远证明不了 CLI 越门，跳过；
// ②上膛宽限：同代尾随消息与上膛同属一个微任务级联（µs~ms 级抵达，先于任何
//   宏任务），刚上膛 SWEEP_GRACE_MS 内的 pending 不定罪；真孤儿（用户打断等）
//   的后续消息仍会再触发清扫，只晚不漏。result 触发不豁免：回合终点时 CLI 不可能
//   仍阻塞在 canUseTool，不存在同代尾随歧义。
export const SWEEP_GRACE_MS = 1_500;

/** 消息里出现的 tool_use 块 id 集：assistant 完整消息的 content 块 + stream_event
 * content_block_start（tool_use 块的起点帧，wire 序恒先于 can_use_tool 控制请求——
 * 上膛后才被泵消费到的只可能是队列滞后，正是 ①要识别的同代产物）。 */
export function toolUseIdsInMessage(msg: SDKMessage | undefined): Set<string> {
  const ids = new Set<string>();
  if (!msg) return ids;
  if (msg.type === "assistant") {
    const content = (msg.message as { content?: unknown }).content;
    if (Array.isArray(content)) {
      for (const b of content) {
        if ((b as { type?: string }).type !== "tool_use") continue;
        const id = (b as { id?: unknown }).id;
        if (typeof id === "string") ids.add(id);
      }
    }
  } else if (msg.type === "stream_event") {
    const ev = (msg as unknown as { event?: { type?: string; content_block?: { type?: string; id?: unknown } } }).event;
    if (ev?.type === "content_block_start" && ev.content_block?.type === "tool_use" && typeof ev.content_block.id === "string") {
      ids.add(ev.content_block.id);
    }
  }
  return ids;
}

/** 清扫豁免判定（纯函数）：true = 本次触发不定罪该 pending（①身份命中或②宽限窗内）。 */
export function sweepExempts(
  p: { toolUseId: string; created_at: number },
  trigger: SDKMessage | undefined,
  now: number,
): boolean {
  if (!trigger || trigger.type === "result") return false;
  if (toolUseIdsInMessage(trigger).has(p.toolUseId)) return true;
  return now - p.created_at < SWEEP_GRACE_MS;
}

// #72 水位数据源（2026-09-19 生产探针取证，probes/probe-assistant-usage.ts）：
// GLM 后端的 assistant 完整消息 usage 全零（{"input_tokens":0,"output_tokens":0}，
// message_start 同），真实 per-call usage 只出现在两处——stream_event message_delta
// （消息收尾帧，e.g. input 7046 + cache_read 11648）与回合 result（聚合）。水位挂
// message_delta：每条消息收尾即刷新（回合内逐调用，与 CLI 自动压缩判断同口径）；
// assistant 消息路径保留为兜底（其它后端可能在完整消息上给真值）；result 聚合量
// 只进会话总量，绝不当水位。
export function watermarkFromUsage(u: Partial<TokenUsage> | undefined | null): number {
  if (!u || typeof u.input_tokens !== "number") return 0;
  return (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
}

export interface AgentCallbacks {
  onInit(sdkSessionId: string, model: string, permissionMode?: string): void;
  onStatusChange(status: SessionStatus, actionSummary: string): void;
  onWaiting(p: WaitingPayload): void;
  // superseded = CLI 已自行越过权限门（新输入打断/回合推进），relay 清扫孤儿 pending 补发
  onWaitingResolved(requestId: string, decision: "allow" | "deny" | "answer" | "timeout" | "superseded", by?: string): void;
  onStats(stats: FileChangeStats): void;
  // #35 输出物：Edit/Write 类工具单条产出（tool_use/tool_result 配对后回调；
  // 可选——非会话级实现方（标题生成等）无需关心）
  onArtifacts?(item: { path: string; tool: string; adds: number; dels: number; created: boolean; ts: number }): void;
  // 每回合 result 消息携带的 token 用量（回合聚合量，累计口径由调用方决定）
  onUsage(usage: TokenUsage): void;
  // #72 上下文水位：每条 assistant 消息（= 每次 API 调用）的 per-call usage
  // (input+cache_read+cache_creation) = 该次调用实际送入的上下文。回合 result 的
  // 聚合 usage 不能当水位用（重回合恒超窗口上限）。可选：非会话级实现方无需关心
  onContext?(tokens: number): void;
  // W-CTXFIX B3（2026-10-10）：主流程 assistant 消息的完整正文（终态 text 块，非
  // onLog 的 400 字截断口径）。可选：消费方 = context-watchdog 摘要捕获（压缩前任务
  // 状态摘要须全文落 state）。每条 assistant 消息的每个 text 块触发一次（一回合
  // 多段正文多次触发，拼接由调用方负责）；z.ai 内置工具桥文本不触发（非正文）
  onAssistantText?(text: string): void;
  // TodoWrite 工具调用：最新任务清单全量替换
  onTodos(todos: TodoItem[]): void;
  // #112 子 Agent 工作状态（SDK 托管会话）：主流程 Task/Agent 工具派生 + parent
  // 消息流活性 → SubagentInfo 全量（与外部会话 bridge 采集同构，端上 #100/#103
  // 消费口径不变）。可选：非会话级实现方（标题生成等）无需关心
  onSubagents?(list: SubagentInfo[]): void;
  onLog(
    kind: SessionLogPayload["kind"],
    text: string,
    // ackId（P1FIX）：unacked 出账对账 id，仅 relay 内部消费，不进 LogEntry/客户端载荷
    meta?: { tool?: string; full?: string; id?: string; streaming?: boolean; detail?: string; diff?: string[]; images?: string[]; ackId?: string },
  ): void;
  // 每回合结束（result 消息）：ok=true → DONE；ok=false → ERROR
  onTurnEnd(ok: boolean, reason: string, durationMs: number): void;
  // 底层流关闭（进程退出/输入收尾）
  onSessionEnd(reason: string): void;
}

interface CanUseToolOpts {
  suggestions?: PermissionUpdate[];
  toolUseID: string;
  requestId: string;
  title?: string;
  displayName?: string;
}

// SessionManager 依赖的最小 agent 形状（#49）：AgentSession 结构性满足；测试可注入
// 假实现验证置顶/按需恢复路径，免拉真 CLI 子进程
export interface AgentLike {
  readonly id: string;
  readonly startedAt: number;
  ended: boolean;
  // echo（#62）：客户端回显文本（文件消息正文合成路径指令后传原文本短回显，不露临时
  // 路径）；不传则回显 = 截断正文 + 图片计数。
  // ackId（P1FIX 2026-10-10）：relay 侧 unacked 重放账的对账 id——sendMessage 同步
  // 发出的 user_message 回显透传它，relay 按 id 精确出账（旧文本归一匹配对长消息
  // 截断/文件消息形态必失配）。不传 = 回显照发但不出账
  sendMessage(text: string, images?: string[], echo?: string, ackId?: string): void;
  allow(requestId: string, by?: string, rememberScope?: "session" | "global"): boolean;
  deny(requestId: string, reason?: string, by?: string): boolean;
  answer(requestId: string, answers: string[], by?: string): boolean;
  stop(): Promise<void>;
  setPermissionMode(mode: "default" | "acceptEdits" | "plan" | "bypassPermissions"): Promise<void>;
  // 可选：是否仍有未决议的权限请求——session-manager 的 WAITING 保持判定用；
  // 测试假 agent 未实现时按"无挂起"处理（hasPending?.() ?? false）
  hasPending?(): boolean;
  // 可选：CLI 子进程 pid——#7 看门狗的进程树 CPU 采样与杀树用；假 agent/非进程
  // 实现（云通道等）没有，看门狗采不到就退化为"纯时间窗判定"（不杀，只放弃）
  readonly childPid?: number;
  // W-BOARDV2（1111 用户令「黑板」）：worker 黑板事件上报口——session-manager 在会话
  // 登记（sid 落定）后回接 setWorkerBoard；SDK 钩子在回调就位前触发的事件先进
  // 早到缓冲，回接时补投。假 agent/非托管实现无此口=零黑板事件（宽容惯例）
  setWorkerBoard?(cb: (event: string, detail?: string) => void): void;
}

// W-BOARDV2（1111 用户令「黑板」）：worker 黑板事件 SDK 钩子组——托管 worker 会话由
// relay 在 spawn 时经 SDK query() options.hooks **编程式注入**（不经 settings 文件、
// 不经 CLI 参数面：钩子注册权在宿主进程，worker 模型侧无从摘除=最不可绕的注入位）。
// 事件映射（黑板词表 org-schema.ts DISPATCH_EVENTS）：
//   SessionStart → worker-ack（接单：会话起来看到任务书）
//   PostToolUse  → worker-start（开工：首次工具活动；去重在 session-manager 侧单点）
//   Stop         → worker-milestone（回合心跳：每回合结束登记，90s 节流同前）
//   TaskCompleted→ worker-done（真交付申报：TaskUpdate 标 completed——回执+PR 纪律的
//                  机器可观测时刻；relay 收口 done 时与此对账=「done 说真话」）
// 全部钩子非干预语义（返回 {} 不决策不阻断）、5s 超时自断、异常吞掉——黑板是观测面，
// 绝不阻断回合主路径。旧 CLI 不认 hooks 选项时按 SDK 契约忽略（黑板缺事件=降级可容，
// 派发侧事件不受影响——那些是 relay 自己写的）。
export function buildWorkerBoardHooks(report: (event: string, detail?: string) => void): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const mk = (handler: (input: { tool_name?: string; task_subject?: string }) => void): HookCallbackMatcher["hooks"][number] =>
    async (input) => {
      try {
        handler(input as { tool_name?: string; task_subject?: string });
      } catch {
        /* 黑板观测面吞错——绝不阻断回合 */
      }
      return {};
    };
  return {
    SessionStart: [{ hooks: [mk(() => { report("worker-ack"); })], timeout: 5 }],
    PostToolUse: [{ hooks: [mk((input) => { report("worker-start", input?.tool_name ? String(input.tool_name) : undefined); })], timeout: 5 }],
    Stop: [{ hooks: [mk(() => { report("worker-milestone"); })], timeout: 5 }],
    TaskCompleted: [{ hooks: [mk((input) => { report("worker-done", input?.task_subject ? String(input.task_subject) : undefined); })], timeout: 5 }],
  };
}

// 单个 Agent 会话 = 一次 query() streaming 调用。
// 注意：result 消息是"每回合"一条，不是会话终局——DONE 语义 = 当前任务完成，
// 之后 sendMessage 可再开新回合（会话保持打开直到 stop()）。
export class AgentSession {
  readonly id = randomUUID();
  readonly startedAt = Date.now();
  readonly stats: FileChangeStats = { files_changed: 0, lines_added: 0, lines_deleted: 0 };
  // 流已关闭（stop/进程退出）：此后 sendMessage 不可用，调用方走 resume 重建
  ended = false;
  // #7 看门狗：CLI 子进程 pid（spawnClaudeCodeProcess 包装时捕获）。SDK 默认 spawn
  // 的行为逐项镜像（stdio 三 pipe + cwd/env/signal），仅多记一个 pid
  readonly childPid: number | undefined;
  private filesTouched = new Set<string>();
  // #35 输出物配对账：Edit/Write 类 tool_use 的 callId → { 工具名, file_path }，
  // 同消息流的 tool_result（tool_use_id）命中即产出一条（未配对的被打断调用自然丢弃）
  private pendingFileUses = new Map<string, { tool: string; path: string }>();
  private queue = new AsyncQueue<SDKUserMessage>();
  private pending = new Map<string, PendingPermission>();
  // #273 AskUserQuestion 挂起窗口账本（超时定时器 + 迟到可注入窗口）
  private readonly askHold = new AskUserHold();
  // #212 允许并记住：权限请求先查规则，命中直接放行（不下发审批卡）
  private readonly rules: AllowRuleStore | undefined;
  private stopping = false;
  private resultSeenForTurn = true;
  private lastSummary = "启动中";
  // 流式文本块：index->id 映射 + id->累计文本 + 当前消息内文本块 id 顺序表
  // （完整 assistant 消息的 content 数组可能重排/剔除 thinking，不能按 index 对齐，按文本块出现顺序对齐）
  // #134 id 防碰撞：启动随机段掺进 id——重建 adapter 后 blockSeq 从头计数，纯序号
  // id（t1/t2…）会跨重建复用，客户端按同 id 原地替换把旧回复条目覆盖成新消息的
  // 流式帧（2026-09-22 实证：t1 一天内属于 6 条不同消息，正文错乱/消失）。
  // 2026-09-28 冲刺升级：原 BOOT 段是 static（进程级秒戳）——relay 进程内 resume
  // 重建 adapter（看门狗恢复/auto-revive/消息复活都是热路径）时 blockSeq 归零，
  // 同会话新旧回合撞 id，被中断回合的条目被新回合流式块顶掉（真链路实锤：同一
  // relay 先后两个 CLI 的 id 共享前缀）。改实例级 + 随机尾段，跨重建永不相撞；
  // bridge.ts 增长链 id 已内容寻址化（DEV-133，旧 XSTREAM_BOOT 戳退役）无此险，不动
  private readonly adapterBoot = mintAdapterBoot();
  private blockSeq = 0;
  private streamIdx = new Map<number, string>();
  private streamBufs = new Map<string, string>();
  private streamOrder: string[] = [];
  private lastStreamEmit = 0;
  private tasks = new TaskTracker();
  // #160 TaskCreate 待回填账：callId → 发射时的概要/detail。result（{task:{id}}）
  // 到达后同 id 重发「#N 新建 …」原地替换首行——编号不展开任务面板也可见。
  // CLI 工具串行执行，账目应近实时清空；上限防泄漏（丢最旧，同 pendingFileUses）
  private pendingTaskCreates = new Map<string, { text: string; detail: string | undefined }>();
  // #112 子 Agent 账本（SDK 托管会话）：主流程 Task/Agent 工具调用建条目、
  // tool_result 收尾（bg 除外）、parent_tool_use_id 消息流刷活性。上限 30 与
  // bridge.trackSubagentStart 对齐；变更才全量回调（session-manager JSON 对比去重）
  private subagents: SubagentInfo[] = [];
  // #112：resume 形态标记（init 清空残留账本用，见 case "system"）
  private readonly resumed: boolean;
  private q: Query;
  // W-BOARDV2：worker 黑板事件上报口（session-manager 在 sid 落定后经 setWorkerBoard
  // 回接）；回调就位前触发的钩子事件进早到缓冲（SessionStart 可能在登记前到达——
  // CLI init 竞速窗），回接时按序补投。缓冲上限 16（异常风暴防膨胀，丢最旧）
  private workerBoardCb: ((event: string, detail?: string) => void) | undefined;
  private workerBoardEarly: Array<[event: string, detail?: string]> = [];

  /** W-BOARDV2：session-manager 回接黑板上报口（sid 已落定，事件直投）。 */
  setWorkerBoard(cb: (event: string, detail?: string) => void): void {
    this.workerBoardCb = cb;
    const early = this.workerBoardEarly;
    this.workerBoardEarly = [];
    for (const [event, detail] of early) {
      try {
        cb(event, detail);
      } catch {
        /* 上报口异常吞掉（观测面纪律） */
      }
    }
  }

  /** 钩子→上报口单点：回调缺位=早到缓冲（防 init 竞速丢 worker-ack），异常吞掉。 */
  private reportWorkerBoard(event: string, detail?: string): void {
    if (this.workerBoardCb) {
      try {
        this.workerBoardCb(event, detail);
      } catch {
        /* 观测面异常不反噬回合 */
      }
      return;
    }
    if (this.workerBoardEarly.length < 16) this.workerBoardEarly.push([event, detail]);
  }

  constructor(
    readonly cwd: string,
    private readonly model: string,
    private readonly cb: AgentCallbacks,
    // undefined = 不注入任何用户消息：#49 按需恢复的 parked 形态（resume 拉起后停在
    // 等待输入，首个回合由后续 sendMessage 开启）。空串与 undefined 语义不同：
    // 空串照旧推送（保持既有 create/resume 调用行为逐字节不变）
    initialPrompt: string | undefined,
    opts?: {
      resume?: string;
      permissionMode?: "default" | "acceptEdits" | "plan" | "bypassPermissions";
      images?: string[];
      rules?: AllowRuleStore; // #212 允许并记住：缺省 = 无规则（标题生成等非会话级用法）
      configHome?: string;    // #17 雇员独立家：传入则 CLI 子进程带 CLAUDE_CONFIG_DIR
      orgRole?: string;       // W-ORG-DEFECTS A-P2-2：编排 worker 身份位（CC_ORG_ROLE，pre-push 收割闸 env 判据）
      turnReport?: boolean;   // W-DELIVERCB R2 P1-a：编排 worker 交付自报白名单（CCR_TURN_REPORT，钩子自环闸放行）
      // W-KWP2 件一：雇员会话插件通路（plugin-config.listWorkerPluginPaths() 产物，
      // session-manager newAgent 按 state.employee 守卫后传入）。undefined/空 = 不传
      // plugins（维持现状零波及）；非空 = 显式 local 插件注入（toSdkPlugins 映射）。
      // 仅 Claude 引擎消费本参数（CodexAgentSession/registered engines 构造器不认）。
      workerPlugins?: string[];
      // W-BOARDV2：true=本会话挂 worker 黑板 SDK 钩子（SessionStart/PostToolUse/Stop/
      // TaskCompleted 四事件，见 buildWorkerBoardHooks）。回调本体由 session-manager 在
      // sid 落定后经 setWorkerBoard 回接（早到事件进缓冲补投）；不回接=黑板事件静默丢弃
      workerBoard?: boolean;
    },
  ) {
    this.rules = opts?.rules;
    if (initialPrompt !== undefined || (opts?.images?.length ?? 0) > 0) {
      this.pushUserMessage(initialPrompt ?? "", opts?.images);
    }
    this.resumed = Boolean(opts?.resume);
    // 单文件 bundle 部署后 SDK 找不到包内平台二进制（见 cli-path.ts 头注释），
    // 解析失败时给出可行动的中文报错（直通 create 的 ack.error → 客户端 toast）
    const cliPath = resolveClaudeCliPath();
    if (!cliPath) {
      throw new Error(
        "未找到可用的 Claude Code CLI：请先安装 Claude Code，或设置环境变量 CC_DECK_CLAUDE_PATH 指向 claude 可执行文件后重启",
      );
    }
    this.q = query({
      prompt: this.queue.iterable,
      options: {
        // [1m] 水位档重挂（见 models.ts withContextWindowSuffix）：存储/显示保持裸名，
        // 仅 spawn 进 CLI 的这一刻对 1M 档模型重挂后缀，否则 CLI 按 200K 假设主动压缩
        model: withContextWindowSuffix(this.model) ?? this.model,
        cwd: this.cwd,
        pathToClaudeCodeExecutable: cliPath,
        // 标记为 Relay 子进程：全局 bridge hook 据此跳过上报（避免与 managed 会话双注册）
        // CLAUDE_CODE_ENABLE_TODO_TOOLS：CLI 按模型身份门控任务工具（TaskCreate/Get/Update/
        // List 仅对 Claude 系模型默认提供），GLM 等其它模型一律裁剪→任务面板恒空。官方
        // 逃生门即此 env——托管会话必须注入，与模型无关（用户级 settings 兜底见 todo-tools-env.ts）
        // PATH 补全：见 childEnv()（M0）；#17 雇员独立家：configHome 时注入
        // CLAUDE_CONFIG_DIR（transcript/任务清单落独立家）
        env: childEnv({ configHome: opts?.configHome, orgRole: opts?.orgRole, turnReport: opts?.turnReport }),
        permissionMode: opts?.permissionMode ?? "default",
        // #217 无条件带授权标志（CLI 子代理 spawn 同款语义：mode 任意 + allowBypass
        // 独立正交）：SDK 的 permissionMode 只是 --permission-mode 参数，不构成「以跳过
        // 权限启动」的授权——CLI 只认 --allow-dangerously-skip-permissions。缺失时
        // resume 恢复 bypass 档被 Refusing restored mode 静默回落 default（relay 重启
        // 后 bypass 会话被降级、且运行中 setPermissionMode 切跳过必被拒的根源），
        // 已被降级的存量会话也永远回不去。带标志不改变初始档（初始档仍由
        // permissionMode 决定），只打开运行中切跳过档的门——面板跳过行本就有
        // 「危险」badge + 二次武装，用户点击即明确授权
        allowDangerouslySkipPermissions: true,
        // W-KWP2 件一：雇员插件通路（显式 local 路径，skipMcpDiscovery 见 toSdkPlugins
        // 注释）。空/undefined 不传 = SDK 默认行为不变（B1 前现状）
        ...(opts?.workerPlugins?.length ? { plugins: toSdkPlugins(opts.workerPlugins) } : {}),
        // W-BOARDV2：worker 黑板 SDK 钩子（编程式注入——宿主注册权，worker 侧不可摘）。
        // 回调经 this.reportWorkerBoard 晚绑定（setWorkerBoard 回接前先进早到缓冲）
        ...(opts?.workerBoard ? { hooks: buildWorkerBoardHooks((event, detail) => this.reportWorkerBoard(event, detail)) } : {}),
        ...(opts?.resume ? { resume: opts.resume } : {}),
        // #7 看门狗：包一层默认 spawn 记 pid（SDK 默认行为 = spawn(cmd, args,
        // {stdio 三 pipe, cwd, env, signal})，这里逐项镜像）。杀树/CPU 采样都要 pid
        spawnClaudeCodeProcess: (o) => {
          if (process.env.CCR_DEBUG) {
            process.stderr.write(`[spawn-hook] command=${o.command} args=${JSON.stringify(o.args)} cwd=${o.cwd ?? ""}\n`);
          }
          const opts: { stdio: ["pipe", "pipe", "pipe"]; cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {
            stdio: ["pipe", "pipe", "pipe"],
            cwd: o.cwd,
            env: o.env,
            signal: o.signal,
          };
          let child;
          try {
            child = spawn(o.command, o.args, opts);
          } catch (e) {
            // #167：Windows 上 spawn .cmd/.bat 无 shell 同步抛 EINVAL（Node CVE-2024-27980
            // 修复后的强制行为；cli-path 的 .js 兜底漏网的安装形态——pnpm/自定义 prefix 等）。
            // 终极兜底：cmd.exe /c 拉起 shim；仍失败则抛带可行动信息的错误（直通 ack.error）。
            const msg = e instanceof Error ? e.message : String(e);
            if (process.platform === "win32" && /\.(cmd|bat)$/i.test(o.command)) {
              process.stderr.write(`[spawn-hook] EINVAL 兜底 cmd.exe /c：${o.command}\n`);
              child = spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", o.command, ...o.args], opts);
            } else {
              throw new Error(
                `启动 CLI 失败（${msg}）：可执行文件 ${o.command} 无法在此环境直接启动` +
                  (process.platform === "win32" ? "；可设置环境变量 CC_DECK_CLAUDE_PATH 指向 claude.exe 或 cli.js 后重启" : ""),
              );
            }
          }
          (this as { childPid: number | undefined }).childPid = child.pid ?? undefined;
          return child;
        },
        includePartialMessages: true,
        canUseTool: (toolName, input, opts2) =>
          this.handlePermission(toolName, input, opts2 as CanUseToolOpts),
        stderr: (s) => {
          if (process.env.CCR_DEBUG) {
            process.stderr.write(`[cli:${this.id.slice(0, 8)}] ${s}`);
          }
        },
      },
    });
    // W-BOARDV2（反方审查 P1 处置）：钩子活性自检——hooks_applied=false（老 CLI 不认
    // 编程式钩子）打 stderr 降级日志，「钩子死」与「真跑路」在观测面可辨。仅挂了钩子的
    // 会话发起控制请求（Leader/用户会话零开销）；失败/无响应静默（同降级语义）。
    if (opts?.workerBoard) this.checkHooksApplied();
    void this.pump();
  }

  /** W-BOARDV2：hooks_applied 自检（fire-and-forget，绝不阻断会话主路径）。 */
  private checkHooksApplied(): void {
    void this.q.initializationResult().then((r) => {
      const rr = r as unknown as { result?: { hooks_applied?: boolean }; hooks_applied?: boolean };
      const flag = rr?.result?.hooks_applied ?? rr?.hooks_applied;
      if (flag === false) {
        process.stderr.write(`[boardv2:${this.id.slice(0, 8)}] hooks_applied=false（CLI 不认编程式钩子）——worker 侧黑板事件降级缺席（派发侧事件不受影响）\n`);
      }
    }).catch(() => { /* 老 CLI 无此控制请求——静默同降级 */ });
  }

  private async pump(): Promise<void> {
    try {
      for await (const msg of this.q) this.handleMessage(msg);
      // 流正常关闭但本回合没收到 result（不应发生，防御）
      if (!this.resultSeenForTurn && !this.stopping) {
        this.cb.onTurnEnd(false, "stream closed without result", Date.now() - this.startedAt);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (!this.resultSeenForTurn) {
        this.cb.onTurnEnd(this.stopping, this.stopping ? "interrupted" : message, Date.now() - this.startedAt);
      }
    } finally {
      this.ended = true;
      this.denyAllPending("session closed");
      this.closeAllSubagents(); // #112 进程树死=子 Agent 必死，账本收活
      this.cb.onSessionEnd(this.stopping ? "stopped" : "stream closed");
    }
  }

  private handleMessage(msg: SDKMessage): void {
    // 审批弹窗死锁根治②：CLI 出现真实推进（模型生成 / 工具结果 / 回合结束）却仍有
    // 未决议的权限请求 = CLI 已自行越过该权限门（典型：WAITING 中用户又发了新消息，
    // CLI 打断当前工具调用），请求作废——补发 RESOLVED(superseded) 收起各端残留的
    // 审批面板并清掉孤儿 pending（否则 promise 与 Map 条目双双泄漏）。
    // 只在"能证明 CLI 没阻塞在 canUseTool"的消息上清扫：assistant/stream_event/result；
    // user 消息仅在含 tool_result 时算证明（纯文本回显不能——CLI 可能仍阻塞，排队
    // 消息恰在此时到达）；子代理消息（parent_tool_use_id 非空）不算——主流程的
    // pending 与子代理生成可并存，误清会把活请求 deny 掉。
    // DEV-134：该「证明」对同代尾随消息不成立（SDK 双 lane 下 can_use_tool 控制请求
    // 与消息泵消费乱序，被门禁调用自己的 assistant/stream_event 会在上膛后才到泵）——
    // sweepStalePending 内 sweepExempts 守卫豁免之，此处触发面不变
    const parent = (msg as { parent_tool_use_id?: string | null }).parent_tool_use_id;
    if (
      !parent &&
      (msg.type === "assistant" || msg.type === "stream_event" || msg.type === "result" ||
        (msg.type === "user" && this.msgHasToolResult(msg)))
    ) {
      this.sweepStalePending(msg);
    }
    // #112 子 Agent 活性：parent 消息 = 该子 Agent 自己的流（其工具调用刷 #103
    // act 摘要）。放在 switch 前——parent 消息不走主流程日志路径的部分也照刷
    if (parent) this.feedSubagentActivity(parent, msg);
    switch (msg.type) {
      case "system":
        if (msg.subtype === "init") {
          // #112 resume 重建：新实例账本为空，上一实例残留的 running 条目已随旧
          // 进程树消亡——init 即清空下发一次（[] = 端上清空），防 bgRunning 永真
          if (this.subagents.length || this.resumed) this.cb.onSubagents?.([]);
          this.cb.onInit(msg.session_id, msg.model ?? this.model, msg.permissionMode);
        } else if ((msg as { subtype?: string }).subtype === "task_notification") {
          // #142 三轮残留（2026-09-23 实锤收口）：后台子 Agent（含新版 CLI
          // run_in_background 缺省即后台的形态）完成通知在 SDK 流是
          // system/task_notification——带 tool_use_id + status
          //（completed/failed/stopped），不是 user 消息、没有 tool_result。
          // 此前 case "system" 只认 init，通知落 default 丢弃 → 条目永不收口
          const tu = (msg as { tool_use_id?: string }).tool_use_id;
          if (typeof tu === "string" && tu) this.closeSubagentByNotification(tu);
        }
        break;

      case "assistant": {
        // #72 per-call 水位先于块处理上报（assistant.usage 兜底路径：GLM 后端此处
        // 恒零、真实值在 message_delta，见 watermarkFromUsage 注释；其它后端可能在此给真值）
        // W-CTXFIX B2（2026-10-10）：子代理消息的水位不刷主卡——onContext 写的是
        // 主流程窗口占用（session-manager 覆盖式写 state.context_usage），子代理每次
        // 调用有自己的窗口，混入即主卡 meter 跳变（W-CTXDIAG 实证：主流程 29% 与
        // 子代理 84% 反复横跳，「拥挤」假象）。stream_event 路径（handleStreamEvent
        // 入口 :781 附近）已有同款过滤，此处补齐 assistant 完整消息路径
        if (!parent) {
          const wm = watermarkFromUsage((msg.message as { usage?: Partial<TokenUsage> }).usage);
          if (wm > 0) this.cb.onContext?.(wm);
        }
        let ti = 0;
        for (const block of msg.message.content) {
          if ((block as { type?: string }).type === "thinking") {
            const raw = (block as { thinking?: unknown }).thinking;
            const th = typeof raw === "string" ? raw.trim() : "";
            if (th) this.cb.onLog("thinking", truncate(th, 400), { full: fullText(th, 400) });
          } else if (block.type === "text" && !block.text.trim()) {
            // 空白 text 块：content_block_start 已登记 streamOrder 槽位，终态跳过不消费
            // 会让后续正文错拿前块 id，流式气泡残留成孤儿——消费掉
            ti += 1;
          } else if (block.type === "text") {
            // z.ai 内置工具桥的展示文本（过程噪声）：归工具类日志，不进"消息"视图
            const zn = zaiToolName(block.text);
            if (zn) {
              // 消费该块在流式期间登记的 streamOrder 槽位（emitStreamBlock 静默未下发，id 作废），
              // 否则同消息后续正文会错拿本块的流式 id，终态找不到同 id 替换 → 正文双气泡
              ti += 1;
              this.lastSummary = `zai 内置 ${zn.slice(4)}`;
              this.cb.onLog("tool_use", this.lastSummary, { tool: zn, detail: capDetail(block.text, 2000) });
              this.cb.onStatusChange("WORKING", this.lastSummary);
            } else if (isZaiOutput(block.text)) {
              ti += 1; // 同上：消费静默块的流式槽位
              this.cb.onLog("tool_result", "zai 内置工具结果", { tool: "zai", detail: capDetail(block.text, 2000) });
            } else {
              // #265 混合形态：正文尾部被 z.ai append 桥调用/输出——拆段，桥段归
              // 工具日志，正文复用流式 id 原地替换（流式期间已只下发正文部分）
              const { body, segs } = splitZaiText(block.text);
              const id = this.streamOrder[ti++] ?? `t${this.adapterBoot}-${++this.blockSeq}`;
              if (body) {
                this.cb.onLog("assistant_text", truncate(body, 400), {
                  full: fullText(body, 400),
                  id,
                });
                // W-CTXFIX B3：完整正文回调（摘要捕获等需要全文的消费方；onLog 载荷
                // 400 字截断不够 500 字摘要落盘）。子代理消息不触发（parent 判空，
                // 外层 case 已有 parent 变量——assistant 分支入口）
                if (!parent) this.cb.onAssistantText?.(body);
              }
              for (const sg of segs) {
                if (sg.kind === "tool_use") this.lastSummary = `zai 内置 ${sg.tool.slice(4)}`;
                this.cb.onLog(sg.kind, sg.kind === "tool_use" ? `zai 内置 ${sg.tool.slice(4)} 调用` : "zai 内置工具结果", {
                  tool: sg.kind === "tool_use" ? sg.tool : "zai",
                  detail: capDetail(sg.raw, 2000),
                });
              }
              this.cb.onStatusChange("WORKING", this.lastSummary);
            }
          } else if (block.type === "tool_use") {
            // #112 主流程 Task/Agent 工具调用：子 Agent 派生建账（parent 非空的
            // tool_use 是子 Agent 内部调用，不建顶层条目——由 feedSubagentActivity 刷 act）
            if (!parent && (block.name === "Task" || block.name === "Agent") && typeof (block as { id?: unknown }).id === "string") {
              this.trackSubagentStart((block as { id: string }).id, block.input as Record<string, unknown>);
            }
            this.lastSummary = summarizeToolUse(block.name, block.input as Record<string, unknown>);
            const toolDetail = detailToolUse(block.name, block.input as Record<string, unknown>);
            // #160 TaskCreate 带稳定日志 id 发射：result 回填编号后同 id 原地替换
            const taskCallId =
              block.name === "TaskCreate" && typeof (block as { id?: unknown }).id === "string"
                ? (block as { id: string }).id
                : undefined;
            if (taskCallId) {
              this.pendingTaskCreates.set(taskCallId, { text: this.lastSummary, detail: toolDetail });
              if (this.pendingTaskCreates.size > 32) {
                this.pendingTaskCreates.delete(this.pendingTaskCreates.keys().next().value as string);
              }
            }
            this.cb.onLog("tool_use", this.lastSummary, {
              tool: block.name,
              detail: toolDetail,
              ...(taskCallId ? { id: taskCallId } : {}),
            });
            // #35 输出物：四类文件工具登记待配对（结果帧按 tool_use_id 回取路径）
            if (
              (block.name === "Write" || block.name === "Edit" || block.name === "MultiEdit" || block.name === "NotebookEdit") &&
              typeof (block.input as { file_path?: unknown } | null)?.file_path === "string" &&
              typeof (block as { id?: unknown }).id === "string"
            ) {
              this.pendingFileUses.set((block as { id: string }).id, {
                tool: block.name,
                path: (block.input as { file_path: string }).file_path,
              });
              if (this.pendingFileUses.size > 64) {
                // 防泄漏上限：串行执行下账目应近实时清空，异常堆积丢最旧
                this.pendingFileUses.delete(this.pendingFileUses.keys().next().value as string);
              }
            }
            const todos = this.tasks.feed(block.name, block.input);
            if (todos) this.cb.onTodos(todos);
            this.cb.onStatusChange("WORKING", this.lastSummary);
          }
        }
        // 完整消息已到，本条消息的流式状态作废（下一条 assistant 重新开始）
        this.streamIdx.clear();
        this.streamBufs.clear();
        this.streamOrder = [];
        break;
      }

      case "stream_event":
        this.handleStreamEvent(msg);
        break;

      case "user": {
        const content = msg.message.content;
        // #142 三轮残留（2026-09-23 实锤）：新版 CLI 的 Agent 工具 run_in_background
        // 缺省即后台（tool_use 输入无该键），完成信号是 user 消息里的 <task-notification>
        // 文本——永远没有 tool_result，trackSubagentEnd 等不到；bg 缺省被误标前台后
        // 两条收尾路径全断，SDK 托管会话的条目就此永远 running（act 冻结、角标虚高）。
        // 与 bridge 转录扫描同款：解析通知里的 tool-use-id 收尾配对条目
        //（bg/fg 均收——通知只由真实结束发出；parent 消息是子 Agent 自己的流，
        // 其通知 id 属内层调用，顶层账本不配对）
        const notifTexts: string[] = [];
        if (!parent && typeof content === "string") notifTexts.push(content);
        else if (!parent && Array.isArray(content)) {
          for (const b of content) {
            if (b && typeof b === "object" && (b as { type?: string }).type === "text" && typeof (b as { text?: unknown }).text === "string") {
              notifTexts.push((b as { text: string }).text);
            }
          }
        }
        for (const t of notifTexts) {
          if (!t.includes("<task-notification>")) continue;
          const m = /<tool-use-id>([^<]+)/.exec(t);
          const tuId = m?.[1]?.trim();
          if (tuId) this.closeSubagentByNotification(tuId);
        }
        const blocks = Array.isArray(content) ? content : [];
        for (const b of blocks) {
          if (b && typeof b === "object" && (b as { type?: string }).type === "tool_result") {
            const tr = b as { content?: unknown };
            const structured = (msg as { tool_use_result?: unknown }).tool_use_result;
            if (process.env.CCR_DEBUG) {
              process.stderr.write(
                `[debug] tool_use_result: ${truncate(JSON.stringify(structured ?? null), 500)}\n`,
              );
            }
            extractDiffStats(structured ?? tr.content, this.stats, this.filesTouched);
            this.cb.onStats({ ...this.stats });
            // #35 输出物：tool_use_id 回取登记的文件工具调用，产出一条（无 diff 数据
            // 的失败/中断调用 metrics 为 null 自然跳过；命中即清账防重复配对）
            const callId = (b as { tool_use_id?: unknown }).tool_use_id;
            // #112 Task/Agent 的 tool_result 到达 = 该子 Agent 收尾（等待型与后台型
            // 通知在此同形态到达；子 Agent 内部工具的 result id 不命中账本，天然无扰）
            if (typeof callId === "string" && !parent) this.trackSubagentEnd(callId);
            if (typeof callId === "string" && this.pendingFileUses.has(callId)) {
              const use = this.pendingFileUses.get(callId)!;
              this.pendingFileUses.delete(callId);
              const m = fileEditMetrics(structured ?? tr.content);
              if (m) {
                this.cb.onArtifacts?.({
                  path: use.path,
                  tool: use.tool,
                  adds: m.adds,
                  dels: m.dels,
                  created: m.created,
                  ts: Date.now(),
                });
              }
            }
            this.cb.onLog("tool_result", summarizeToolResult(tr.content), {
              detail: detailToolResult(structured ?? tr.content),
              diff: diffLines(structured),
            });
            // #160 TaskCreate 编号回填：result 携带 {task:{id}}，同 id 重发「#N 新建 …」
            // 原地替换发射时的无号行（callId 与发射侧配对，比 TaskTracker 的 FIFO 更准）
            if (typeof callId === "string") {
              const pend = this.pendingTaskCreates.get(callId);
              if (pend) {
                const nid = Number(
                  String(((structured as { task?: { id?: unknown } } | null)?.task)?.id ?? "").replace(/[^0-9]/g, ""),
                );
                if (nid) {
                  this.cb.onLog("tool_use", `#${nid} ${pend.text}`, {
                    tool: "TaskCreate",
                    id: callId,
                    ...(pend.detail ? { detail: pend.detail } : {}),
                  });
                }
                this.pendingTaskCreates.delete(callId);
              }
            }
            const todos = this.tasks.feedResult(structured);
            if (todos) this.cb.onTodos(todos);
            this.cb.onStatusChange("WORKING", this.lastSummary);
          }
        }
        break;
      }

      case "result": {
        this.resultSeenForTurn = true;
        const dur = msg.duration_ms;
        const u = (msg as { usage?: TokenUsage }).usage;
        if (u && typeof u.input_tokens === "number") this.cb.onUsage(u);
        if (this.stopping) {
          this.cb.onTurnEnd(true, "interrupted", dur);
        } else if (msg.subtype === "success" && !msg.is_error) {
          this.cb.onTurnEnd(true, msg.terminal_reason ?? "success", dur);
        } else {
          const detail = (msg as { result?: string }).result ?? "";
          this.cb.onTurnEnd(false, `${msg.subtype}: ${truncate(detail, 160)}`, dur);
        }
        break;
      }

      default:
        break; // status 等次要消息忽略
    }
  }

  // 流式增量：只跟踪正文 text 块（thinking / tool input 的 delta 不下发），节流 ~200ms
  private handleStreamEvent(
    msg: SDKMessage & { type: "stream_event"; parent_tool_use_id: string | null },
  ): void {
    if (msg.parent_tool_use_id) return; // 子代理正文默认不转发
    const ev = msg.event as {
      type: string;
      index?: number;
      content_block?: { type: string };
      delta?: { type: string; text?: string };
      usage?: Partial<TokenUsage>;
    };
    const idx = ev.index ?? -1;
    if (ev.type === "content_block_start" && ev.content_block?.type === "text") {
      const id = `t${this.adapterBoot}-${++this.blockSeq}`;
      this.streamIdx.set(idx, id);
      this.streamBufs.set(id, "");
      this.streamOrder.push(id);
    } else if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") {
      const id = this.streamIdx.get(idx);
      if (!id) return;
      this.streamBufs.set(id, (this.streamBufs.get(id) ?? "") + (ev.delta.text ?? ""));
      if (Date.now() - this.lastStreamEmit >= 200) this.emitStreamBlock(id, true);
    } else if (ev.type === "content_block_stop") {
      const id = this.streamIdx.get(idx);
      if (id) this.emitStreamBlock(id, false);
    } else if (ev.type === "message_delta") {
      // #72 主数据源：message_delta（消息收尾帧）的 usage = 本条消息（= 本次 API
      // 调用）的真实 per-call 用量（GLM 后端 assistant 完整消息 usage 全零，见
      // watermarkFromUsage 取证注释）——每条消息收尾即刷新水位，回合内逐调用
      const wm = watermarkFromUsage(ev.usage);
      if (wm > 0) this.cb.onContext?.(wm);
    }
  }

  private emitStreamBlock(id: string, streaming: boolean): void {
    const text = this.streamBufs.get(id) ?? "";
    if (!text.trim()) return;
    // zai 工具桥展示文本流式期间静默：完整 assistant 消息到达时在上方分支归类为工具日志。
    // 只挡前缀会漏 "**Output:**" 块——其流式条目带 id 下发后终态重分类不复用该 id，
    // relay 与客户端均只按 id 替换不删除，会永久残留超长 JSON。
    // #265 混合形态（正文+桥文本同块）：前缀判定不命中，拆段后只下发正文部分，
    // 桥段（含半截锚，Built-in 行起吞到尾）静默——终态到达时归类补全
    if (zaiBridgePrefix(text)) return;
    const { body, segs } = splitZaiText(text);
    if (segs.length && !body) return;
    this.lastStreamEmit = Date.now();
    this.cb.onLog("assistant_text", truncate(body || text, 400), {
      full: fullText(body || text, 400),
      id,
      streaming,
    });
    this.cb.onStatusChange("WORKING", this.lastSummary);
  }

  // ---------- #112 子 Agent 采集（与外部会话 bridge.ts 同口径）----------

  // 主流程 Task/Agent tool_use：建 running 条目（幂等：同 id 不重建；上限 30 对齐
  // bridge.trackSubagentStart）。变更才全量回调，深拷贝防端上/状态共享引用
  private trackSubagentStart(blockId: string, input: Record<string, unknown>): void {
    if (this.subagents.some((x) => x.id === blockId)) return;
    const d = typeof input.description === "string" ? input.description.trim() : "";
    const desc = truncate(d || String(input.prompt ?? "").trim(), 80) || "(子代理)";
    // #142 三轮（2026-09-23 用户拍板）：批次滚动同 bridge.trackSubagentStart——新派生
    // 时无在跑条目 = 新一轮分派，清掉上一批历史；有在跑则并入当前批次（并行同批）
    if (!this.subagents.some((x) => !x.ended_at)) this.subagents = [];
    this.subagents.push({
      id: blockId,
      desc,
      kind: typeof input.subagent_type === "string" && input.subagent_type ? input.subagent_type : "general",
      // 缺省即后台（同 bridge.trackSubagentStart）：run_in_background 仅显式传参时序列化，
      // `=== true` 会把缺省后台误标 false（2026-09-24 实测）
      bg: input.run_in_background !== false,
      started_at: Date.now(),
    });
    if (this.subagents.length > 30) this.subagents.splice(0, this.subagents.length - 30);
    this.cb.onSubagents?.(this.subagents.map((x) => ({ ...x })));
  }

  // Task/Agent 的 tool_result 到达 = 该子 Agent 收尾——#142（2026-09-24）修正：
  // 「等待型与后台型通知同形态到达」假设不成立——派生瞬间（实测 100% <100ms，
  // events.ndjson 5/5 复现）也有一条假 tool_result（spawn 回执），把它当结束信号
  // 会立即写 ended_at，端上恒显「✓ 0s」读秒冻结（托管 SDK 会话全走本路径，只修
  // bridge.ts 的 hooks 路径时线上等于未修）。守卫与 bridge.ts 同款：<2s 的假回执
  // 跳过；≥2s 视为真实返回才收尾。bg 条目同样放行——run_in_background 缺省即后台
  // 的新版 CLI 里显式 bg 条目若收到 ≥2s 的 tool_result 也是真实结束（后台完成的
  // 主信号是 task-notification，见 case "user" 的通知解析，这里是双保险）
  private trackSubagentEnd(toolUseId: string): void {
    const i = this.subagents.findIndex((x) => x.id === toolUseId && !x.ended_at);
    if (i === -1) return;
    if (Date.now() - (this.subagents[i].started_at ?? 0) < 2000) return;
    this.subagents[i] = { ...this.subagents[i], ended_at: Date.now() };
    this.cb.onSubagents?.(this.subagents.map((x) => ({ ...x })));
  }

  // <task-notification> 的 tool-use-id：收尾配对子 Agent 条目（#142 三轮残留）。
  // 后台子 Agent（含 run_in_background 缺省的新版 CLI 默认后台形态）完成只发通知
  // 文本、无 tool_result——这是它们唯一的结束信号
  private closeSubagentByNotification(toolUseId: string): void {
    const i = this.subagents.findIndex((x) => x.id === toolUseId && !x.ended_at);
    if (i === -1) return;
    this.subagents[i] = { ...this.subagents[i], ended_at: Date.now() };
    this.cb.onSubagents?.(this.subagents.map((x) => ({ ...x })));
  }

  // parent_tool_use_id 消息 = 该子 Agent 自己的流：其 assistant 消息里的 tool_use
  // 刷 act 摘要（#103 HUD「该子 Agent 在干什么」；assistant 级频率=每 API 调用一条，
  // 无需节流）。命中账本才有意义（SDK 短暂发未知 parent 的消息时静默）
  private feedSubagentActivity(parentId: string, msg: SDKMessage): void {
    const i = this.subagents.findIndex((x) => x.id === parentId && !x.ended_at);
    if (i === -1 || msg.type !== "assistant") return;
    const content = (msg.message as { content?: unknown }).content;
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (b && typeof b === "object" && (b as { type?: string }).type === "tool_use" && typeof (b as { name?: unknown }).name === "string") {
        this.subagents[i] = {
          ...this.subagents[i],
          act: summarizeToolUse((b as { name: string }).name, (b as { input?: unknown }).input as Record<string, unknown>),
          act_at: Date.now(),
        };
        this.cb.onSubagents?.(this.subagents.map((x) => ({ ...x })));
        return;
      }
    }
  }

  // 会话结束（stop/进程退出）：子 Agent 与会话同进程树，必死——全部收活，防
  // running 残留让端上 bgRunning 永真（卡不置灰/误报后台在跑）
  private closeAllSubagents(): void {
    if (!this.subagents.some((x) => !x.ended_at)) return;
    const now = Date.now();
    this.subagents = this.subagents.map((x) => (x.ended_at ? x : { ...x, ended_at: now }));
    this.cb.onSubagents?.(this.subagents.map((x) => ({ ...x })));
  }

  private handlePermission(
    toolName: string,
    input: Record<string, unknown>,
    opts: CanUseToolOpts,
  ): Promise<PermissionResult> {
    // #212 允许并记住：命中已记规则 → 本地放行，不下发审批卡（可解释性：时间线
    // 留一条 system 日志）。危险形态（组合命令/黑名单 token）永不进记忆通道，见
    // allow-rules.ts matchPattern 的双重防护
    const hit = this.rules?.match(this.id, toolName, input);
    if (hit) {
      this.cb.onLog("system", `已按记住的规则放行 ${toolName}（${hit.pattern === "*" ? "工具级" : hit.pattern}）`);
      return Promise.resolve({ behavior: "allow", updatedInput: input });
    }
    const requestId = opts.requestId ?? opts.toolUseID;
    // AskUserQuestion：结构化问题下发，客户端渲染选项作答
    const questions = toolName === "AskUserQuestion" ? parseAskQuestions(input) : [];
    const summary = questions.length
      ? `提问: ${questions.map((q) => q.header).join(" / ")}`
      : opts.title ?? summarizeToolUse(toolName, input);
    this.lastSummary = summary;
    // #212 可记忆请求带 remember（pattern/label 预算好，端上零解析）；
    // 危险形态 suggestPattern 返回 null → 不带字段 → 端上不显示「记住」入口
    const remember = suggestPattern(toolName, input);
    this.cb.onWaiting({
      request_id: requestId,
      tool_name: toolName,
      input_summary: summary,
      suggestions: [],
      received_at: Date.now(), // W-ASKFIX ③：端上 TTL 置灰锚
      ...(questions.length ? { questions } : {}),
      ...(remember ? { remember } : {}),
    });
    this.cb.onLog("system", questions.length ? summary : `等待确认: ${summary}`);
    // #273 managed 提问挂起窗口：无本地选择器可放行（external 走 questionHoldMs 90s
    // 放行本地选择器，managed 没有），超时 = deny-message 放行防死锁；迟到作答在
    // AskUserHold 迟到窗内转 sendMessage 注入（external askFallback 同语义）。
    if (questions.length) {
      const holdMs = askHoldMs();
      const rid = requestId;
      this.askHold.arm(
        rid,
        questions,
        () => {
          const p = this.pending.get(rid);
          if (!p) return; // 已决议（allow/deny/answer 先到）：迟到触发 noop
          this.cb.onLog(
            "system",
            `提问 ${questions.map((q) => q.header).join("/")} ${holdMs >= 60_000 ? `${Math.round(holdMs / 60_000)} 分钟` : `${Math.round(holdMs / 1000)} 秒`}未作答，已超时放行（模型将不带用户选择继续）`,
          );
          p.resolve({
            behavior: "deny",
            message: "用户未在超时窗口内作答（远程未响应）。请按最稳妥的默认方案继续执行，不要重复提问、不要停下来等待。",
            interrupt: false,
          });
          this.cb.onWaitingResolved(rid, "timeout", "relay");
        },
        holdMs,
      );
    }
    return new Promise<PermissionResult>((resolve) => {
      this.pending.set(requestId, {
        tool: toolName,
        input,
        created_at: Date.now(),
        toolUseId: opts.toolUseID,
        resolve: (r) => {
          this.pending.delete(requestId);
          resolve(r);
        },
      });
    });
  }

  private pushUserMessage(text: string, images?: string[]): void {
    this.resultSeenForTurn = false;
    let content: string | SDKUserMessage["message"]["content"];
    if (images && images.length > 0) {
      content = [
        ...(text ? [{ type: "text" as const, text }] : []),
        ...images.map((data) => ({
          type: "image" as const,
          source: { type: "base64" as const, media_type: "image/jpeg" as const, data },
        })),
      ];
    } else {
      content = text;
    }
    this.queue.push({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      origin: { kind: "human" },
    });
  }

  sendMessage(text: string, images?: string[], echo?: string, ackId?: string): void {
    this.pushUserMessage(text, images);
    const marker = images && images.length > 0 ? `（+${images.length} 图）` : "";
    if (echo !== undefined) {
      // #62 文件消息：回显/展开都用调用方给的短文本（正文含临时路径，不对账展示）
      this.cb.onLog("user_message", echo, { full: fullText(echo, 200), ...(ackId ? { ackId } : {}) });
    } else {
      const full = fullText(text, 200);
      this.cb.onLog("user_message", truncate(text, 200) + marker, {
        full: full === undefined ? undefined : full + marker,
        ...(ackId ? { ackId } : {}),
      });
    }
    // 审批弹窗死锁根治①：WAITING 中用户再发消息时，这里不能乐观报 WORKING——CLI 仍
    // 阻塞在 canUseTool 上（新消息排队等权限放行），假报会把 status 翻成 WORKING 而
    // waiting_request 没人清，端上"卡片处理按钮在、审批弹窗永不出现"。状态保持 WAITING，
    // 等真实活动（stream/assistant）或权限决议再翻
    if (this.pending.size === 0) this.cb.onStatusChange("WORKING", this.lastSummary);
  }

  allow(requestId: string, by?: string, rememberScope?: "session" | "global"): boolean {
    const p = this.pending.get(requestId);
    if (!p) return false;
    this.askHold.settle(requestId); // #273 真决议收口：撤提问挂起窗（迟到窗一并作废）
    // #212 允许并记住：落规则（pattern 由 pending 里的 tool+input 重新推导——
    // 与下发卡片时的 remember 同源，危险形态此处自然得 null 不落）
    if (rememberScope && this.rules) {
      const sug = suggestPattern(p.tool, p.input);
      if (sug) this.rules.add(p.tool, sug.pattern, rememberScope, rememberScope === "session" ? this.id : undefined, by ?? "unknown");
    }
    p.resolve({ behavior: "allow", updatedInput: p.input });
    this.cb.onWaitingResolved(requestId, "allow", by);
    return true;
  }

  deny(requestId: string, reason?: string, by?: string): boolean {
    const p = this.pending.get(requestId);
    if (!p) return false;
    this.askHold.settle(requestId); // #273 真决议收口：撤提问挂起窗（迟到窗一并作废）
    p.resolve({ behavior: "deny", message: reason ?? "用户拒绝", interrupt: false });
    this.cb.onWaitingResolved(requestId, "deny", by);
    return true;
  }

  // AskUserQuestion 作答：deny-message 机制回传答案（见 summarizer.buildAnswerMessage 注释）。
  // #273 迟到作答：pending 已被超时放行（decision=timeout）但仍在 AskUserHold 迟到窗内
  // 的作答，转 sendMessage 注入送达（external askFallback「晚答仍可达」同语义）——
  // 此时 CLI 已按默认方案跑下去，注入让用户选择在下一回合补位生效。
  answer(requestId: string, answers: string[], by?: string): boolean {
    const p = this.pending.get(requestId);
    if (!p) {
      const late = this.askHold.injectable(requestId);
      if (late && !this.ended) {
        // ended 守卫：流已关（stop/进程退出）时 AsyncQueue.push 会 throw，迟到作答
        // 无处注入——如实回 false 让 COMMAND_ANSWER 报「已失效」，不炸命令面
        this.sendMessage(`【AskUserQuestion 迟到作答】${buildAnswerMessage(late, answers)}`);
        this.cb.onLog("system", `迟到作答已转注入：${answers.join(" / ")}`);
        return true;
      }
      return false;
    }
    this.askHold.settle(requestId);
    p.resolve({ behavior: "deny", message: buildAnswerMessage(parseAskQuestions(p.input), answers), interrupt: false });
    this.cb.onWaitingResolved(requestId, "answer", by);
    return true;
  }

  private denyAllPending(reason: string): void {
    for (const [id, p] of [...this.pending]) {
      p.resolve({ behavior: "deny", message: reason, interrupt: false });
      this.cb.onWaitingResolved(id, "deny");
    }
  }

  // 根治②清扫体：pending 里未被 allow/deny/answer 决议过的条目 = CLI 已越过的孤儿
  // （正常决议路径当场删条目，走到这里的只剩被 CLI 抛弃的）。补 resolve 落地无害
  //（CLI 侧早已不等待该控制请求），决策标 superseded 供端上显示"请求已失效"。
  // DEV-134 守卫：触发消息先过 sweepExempts（同代尾随消息竞态识别，见其
  // 头注释）——豁免的不清，等下一枚真证明 CLI 推进的消息再收口。
  private sweepStalePending(trigger?: SDKMessage): void {
    const now = Date.now();
    for (const [id, p] of [...this.pending]) {
      if (sweepExempts(p, trigger, now)) continue;
      this.pending.delete(id);
      this.askHold.settle(id); // #273 CLI 已越过该门：挂起窗与迟到窗一并收口
      p.resolve({ behavior: "deny", message: "请求已失效（CLI 已继续）", interrupt: false });
      this.cb.onWaitingResolved(id, "superseded");
    }
  }

  // 会话状态机查询：是否仍有未决议的权限请求（session-manager 状态收口用）
  hasPending(): boolean {
    return this.pending.size > 0;
  }

  private msgHasToolResult(msg: SDKMessage): boolean {
    const content = (msg as { message?: { content?: unknown } }).message?.content;
    return (
      Array.isArray(content) &&
      content.some((b) => b && typeof b === "object" && (b as { type?: string }).type === "tool_result")
    );
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.ended = true;
    this.askHold.clear(); // #273 提问挂起窗全量收口（denyAllPending 逐条 settle 亦可，clear 兜底）
    this.denyAllPending("会话被停止");
    // deny 的 control 响应还没写完就立刻 interrupt，实测会把 CLI 的权限控制通道打坏
    // （resume 后所有门控工具 "AbortError: Stream closed" 六连挂）。留 250ms 让
    // deny 响应先落地再打断
    await new Promise((r) => setTimeout(r, 250));
    await this.q.interrupt();
    this.queue.end();
  }

  // 会话中途切换权限模式（SDK 控制通道，CLI 的 /permissions 同款能力）。
  // 四档全放开：bypassPermissions 此前被类型窄化挡掉——skip 会话被误切后就回不去了
  async setPermissionMode(mode: "default" | "acceptEdits" | "plan" | "bypassPermissions"): Promise<void> {
    await this.q.setPermissionMode(mode);
  }
}
