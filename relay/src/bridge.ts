// hooks 桥接：用户自开 CLI 会话（外部会话）事件路由 + 远程审批挂起 + 终端按键注入
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync, readSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { EventBus } from "./event-bus.js";
import type { SessionManager } from "./session-manager.js";
import type { BridgeEvent, PendingInput, WaitingPayload, TodoItem, SubagentInfo, AskQuestion } from "./types.js";
import { bootMark } from "./boot-time.js"; // W-BOOTFAST：构造器扫描族分段打点
import { isDataDirIsolated } from "./config.js";
import { injectText, injectEsc, injectEnter, injectShiftTab, injectPermChoice, ensureInjector, injectSupported, captureConsoleBottom, cliHostAlive, resumeSession } from "./injector.js";
import { guardConfig, guardCompensateEnter } from "./type-guard.js";
import {
  addHiddenTodoKey,
} from "./todo-hidden.js";
import {
  buildAnswerMessage,
  capDetail,
  detailToolResult,
  detailToolUse,
  diffLines,
  fileEditMetrics,
  fullText,
  normKey,
  parseAskQuestions,
  summarizeToolResult,
  summarizeToolUse,
  splitZaiText,
  TaskTracker,
  truncate,
  zaiToolName,
  isZaiOutput,
  isMachineUserText,
  stripLeadingSystemBlocks,
} from "./summarizer.js";
import { deriveTitle } from "./history.js";
import { classifyClientHint, classifyClientByCwd, shouldCollectExternalSession } from "./client-source.js"; // DEV-254 收纳来源闸
import { readPluginConfig } from "./plugin-config.js"; // DEV-254 三采集口闸取开关态
import { readTaskStoreTodos } from "./task-store.js";
import { resolveSessionTitleFile, scanTitleText, titleFromLine } from "./session-title.js"; // #212 W-SESSLABEL
import { saveUploadImages, saveUploadFiles, imageRefsOf, type UploadBlob } from "./uploads.js";
import { suggestPattern, type AllowRuleStore } from "./allow-rules.js";
import { mapActivityState, type ActivityTaskSources, type MappedStatusDock } from "./agent-adapter.js";
import type { ActivityKind, SessionEngine } from "./types.js";
import {
  ENGINE_SCAN_SPECS, RolloutScanner, captureCliProcesses, engineProcesses, engineRoot, matchEngineProcess, processCwd,
  type EngineProcessInfo, type EngineRolloutProfile, type EngineScanSpec,
} from "./engine-rollouts.js";

export interface BridgeOptions {
  gateTools: Set<string>;          // 远程审批门控的工具名
  hasClients: () => boolean;       // 当前是否有 WS 客户端在线（手机在线才拦截）
  holdMs?: number;                 // PreToolUse 最长挂起（默认 590s，须 < hook 脚本内部 600s < settings timeout 620s）
  questionHoldMs?: number;         // AskUserQuestion 挂起窗口（默认 90s；超时放行 CLI 本地选择器）
  dataDir: string;                 // pid 缓存所在数据目录（与 hook 单源对齐：插件形态 ~/.cc-deck/data，dev 形态 <repo>/data）
  rules?: AllowRuleStore;          // #212 允许并记住：命中规则的门控请求直接放行（缺省 = 未启用）
  engineProcessProvider?: (engine: SessionEngine) => EngineProcessInfo[] | null | undefined; // 测试缝：undefined = 走真实 ps 快照
}

export interface BridgeDecision {
  decision: "allow" | "deny" | "pass";   // pass = 不干预，CLI 走正常权限流程
  reason?: string;
  updatedInput?: Record<string, unknown>; // allow 时改写工具入参（AskUserQuestion 答案注入）
  context?: string;                       // #279 SessionStart 广播文案（hook 侧转 additionalContext；其余事件不携带）
}

export const BRIDGE_ACTIVITY_CAPABILITIES = {
  native_status: true,
  operation_summary: true,
  native_elapsed: false,
  approval: true,
} as const;

export interface BridgeActivityInput {
  event?: string;
  kind?: ActivityKind;
  text?: string;
  tool?: string;
  ts?: number;
  occurred_at?: number;
  now?: number;
  task?: ActivityTaskSources;
}

/** 将外部 bridge hook/transcript/onLog 记录压成统一 activity 片段。 */
export function mapBridgeActivity(input: BridgeActivityInput): MappedStatusDock {
  const event = input.event?.toLowerCase() ?? "";
  const kind = input.kind
    ?? (event.includes("pretool") || event.includes("tool_use") ? "tool_use"
      : event.includes("posttool") || event.includes("tool_result") ? "tool_result"
        : event.includes("error") ? "system"
          : event.includes("assistant") || event.includes("transcript") || event.includes("log") ? "assistant_text"
            : undefined);
  const terminal = event.includes("sessionend") || event === "done" || event === "stop";
  const state = event.includes("error") ? "ERROR" : terminal ? "DONE" : "WORKING";
  const tool = input.tool;
  const text = input.text?.trim()
    || (tool && kind === "tool_use" ? `${tool} 执行中` : undefined)
    || (tool && kind === "tool_result" ? `${tool} 已完成` : undefined);
  return mapActivityState({
    state,
    activityKind: kind,
    activityText: text,
    tool,
    ts: input.ts,
    occurred_at: input.occurred_at,
    now: input.now,
    task: input.task,
    capabilities: BRIDGE_ACTIVITY_CAPABILITIES,
    allowWaiting: true,
  });
}

interface Pending {
  sessionId: string;
  requestId: string;
  resolve: (d: BridgeDecision) => void;
  timer: NodeJS.Timeout;
  toolName: string;                        // #212 记规则用（allow 时从 pending 还原 tool+input）
  toolInput: Record<string, unknown>;      // 原始 tool_input（AskUserQuestion 作答注入 / #212 记规则）
  questions?: AskQuestion[];               // AskUserQuestion：原问题（作答时回显进 updatedInput）
}

// transcript 里一次任务工具操作（use 或已配对的 result）
type TaskOp = { tool?: string; input?: unknown; result?: { task: { id: number } }; callId?: string };

// 排队消息的对账键：带图消息的展示回显（text）与注入全文（body）不同，CLI 侧一切
// 回流文本都是 body 形态——匹配一律取 body（见 PendingInput 注释）
function pBody(p: PendingInput): string {
  return p.body ?? p.text;
}

// transcript 首条记录的时间戳（ISO 字符串）——孤儿收养时的真实会话起点（#321）；
// 只读首 4KB，解析失败返回 0（回落 ensureExternal 的 Date.now()）
function transcriptFirstTs(p: string): number {
  let fd: number | undefined;
  try {
    fd = openSync(p, "r");
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, 4096, 0);
    const line = buf.toString("utf-8", 0, n).split("\n")[0];
    const ts = line ? (JSON.parse(line) as { timestamp?: string }).timestamp : undefined;
    const t = ts ? Date.parse(ts) : NaN;
    return Number.isFinite(t) ? t : 0;
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

const DEFAULT_HOLD_MS = 590_000;
const QUESTION_HOLD_MS = 90_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// #65 CLI 自写会话状态文件（~/.claude/sessions/<pid>.json）的 status 探针：
// "idle"=CLI 空闲（回合结束的权威信号，hook 无关）；busy/缺失/读失败=false。
// 只在 WORKING 高疑会话（静默 90s+）上调用，频次低
function cliSessionIdle(pid: number): boolean {
  try {
    const f = path.join(homedir(), ".claude", "sessions", `${pid}.json`);
    const d = JSON.parse(readFileSync(f, "utf-8")) as { status?: string };
    return d.status === "idle";
  } catch {
    return false;
  }
}

// CLI 状态原文（busy/idle）：外部会话状态的权威信号——CLI 自己说在忙就是忙，
// 说空闲（且转录静默防抖）就是空闲。5s 轮询逐会话消费（pollCliStatus）
function cliSessionStatus(pid: number): string | null {
  try {
    const f = path.join(homedir(), ".claude", "sessions", `${pid}.json`);
    const d = JSON.parse(readFileSync(f, "utf-8")) as { status?: string };
    return typeof d.status === "string" ? d.status : null;
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // Windows 上他人进程也报 EPERM，视作存活
  }
}

// W-INJECT：排队注入条目（与 pending_inputs 同构，落盘/回种两用）。text=客户端回显短文，
// body=注入 CLI 全文（带图消息双文本口径，对账一律 body 形态）
type QueuedInput = { text: string; ts: number; body?: string; refs?: string[]; xmsg_id?: string };


// ---------- W-STREAMDELTA（#94）：外部会话终端流帧 ----------
// 外部 CLI 无 SDK stream_event（旧版「流式感」=工具日志行逐条上屏，新壳过程折叠后
// 体感「等半天出整段」）。此件把 tmux 终端捕获做成视觉流：周期 capture 底部行 →
// 尾部增量 append 到流块 buf（同 id 原地替换复用 #73 链）→ 终态撤块（PATCH），
// 正文权威恒为转录终条。行数收缩/前缀漂移（CLI 重绘清屏）= 不稳窗口跳帧（保守防错乱）。
export function deriveStreamFrame(prev: string[] | null, next: string[]): { lines: string[]; stable: boolean } {
  if (!prev || prev.length === 0) return { lines: next.slice(), stable: true };
  if (next.length < prev.length) return { lines: prev, stable: false }; // 清屏/重绘
  const n = prev.length;
  for (let i = 0; i < n; i++) if (prev[i] !== next[i]) return { lines: prev, stable: false }; // 前缀漂移
  return { lines: next.slice(), stable: true }; // 纯尾部追加
}
export const STREAM_DELTA_ENV = () => process.env.CCR_STREAM_DELTA !== "0"; // 缺省开

// ---------- #275R 首次发现收编闸（纯函数单点判据） ----------
// 事故（1026 晚）：重启 Nova 后磁盘上所有历史引擎转录（含 N 天前废弃 CLI 会话/
// 沙盒测试残留）被 adoptEngineProfiles 无条件 ensureExternal 成静态 DONE 卡涌进面板
//（ccr-273e2e-ans / web-console 单源 / 团队标签续作三卡同毫秒=boot 扫描统一收编）。
// 闸语义：
//   · 只拦「首次发现」（!existing）——已建卡的更新路径/删过又回的墓碑路径（isDeletedExt）
//     均不受影响；用户显式打开旧转录 → 文件增长 → updatedAt 刷新 → 下拍自然过闸收编
//     （人工意图优先，不经特殊通道）
//   · 活进程豁免：进程表匹配到活进程 = 旧转录正在被使用（resume 后尚未写新行），
//     照收——闸只防尸体，不防活人
//   · 沙盒护栏与 handleEvent 首行同规则（.tmp- 段）：测试/沙盒转录永不进主列表，
//     补上 adoptEngineProfiles 此前缺失的这面（ccr-* 类事故卡的来源面之一）
export interface AdoptGateInput {
  hasLiveProcess: boolean;  // 进程表匹配到该转录的活进程（在用豁免）
  now: number;
  maxAgeMs?: number;        // 测试注入；缺省 CCR_ADOPT_MAX_AGE_DAYS（天，默认 3；0=关闸）
}
export interface AdoptGateVerdict { adopt: boolean; reason?: string }

/** DEV-133（#73 备案 P2 债转正）：外部转录增长链稳定日志 id——内容寻址（sid|msgId|kind
 * 的 sha256 前 16 hex），跨 relay 重启确定性不变。重启首读重推与旧运行期原条必得同 id，
 * pushExternalLog / events 回放 / web·expo 端三面既有同 id 顶替语义（session-manager
 * :3449 / history.ts / session-domain pushLog / expo store pushLog）随之收敛为一条——
 * 「每重启一条重复气泡」根除。幂等键选型：msgId 是引擎转录里的 message.id（同一逻辑
 * 消息跨重启不变），配 sid+kind 消歧（同消息的正文与 thinking 各成一条、跨会话不撞）；
 * 截断 16 hex=64bit，会话内 ≤1500 条的生日撞窗 ~1e-11 以下，可忽略。旧案 XSTREAM_BOOT
 * 戳退役：boot 戳防的是「裸序号跨 boot 撞位顶掉无关旧条」，内容寻址无此病。 */
export function xstreamLogId(sid: string, msgId: string, kind: string): string {
  return `xstream-${createHash("sha256").update(`${sid}|${msgId}|${kind}`).digest("hex").slice(0, 16)}`;
}

export function adoptMaxAgeMs(): number {
  // 空串（launchd/compose 设而空）落缺省 3 天，不静默关闸——显式 "0" 才关
  //（审查 P3：与 CCR_ENGINE_STALE_MS「空/非正→缺省」惯例对齐）
  const raw = process.env.CCR_ADOPT_MAX_AGE_DAYS;
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  const days = Number.isFinite(n) && n >= 0 ? n : 3;
  return days * 86_400_000;
}

// #275S：沙盒/临时会话目录判定——四处收编/建档口单点（原四处 .tmp- 内联逐点漂移
// 风险）。三族判据：①.tmp- 前缀段（#269 起：.tmp-test 沙盒/.tmp-titlegen）②系统
// 临时目录前缀（Unix /tmp、/private/tmp、/var/tmp）③macOS mkdtemp 家族=运行时
// TMPDIR 前缀（/private/var/folders/*/T/…，零猜测零误伤——用户目录恰好叫 T 的
// 业务路径不在 TMPDIR 下恒不命中）。1026 实锤：ccr-273e2e-ans 三卡=cwd 落
// $TMPDIR/ccr-…（relay 自家 test-harness 的 mkdtemp）的新鲜转录，.tmp- 护栏
// 不匹配被 adoptOrphans 30min 窗收编（#275R③「引擎扫描收编」归因修正为孤儿扫描）。
export function isSandboxCwd(cwd: string | undefined | null): boolean {
  if (!cwd) return false;
  if (cwd.split(/[\\/]+/).some((seg) => seg.toLowerCase().startsWith(".tmp-"))) return true;
  const norm = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^\/(private\/)?tmp\//.test(norm) || /^\/var\/tmp\//.test(norm)) return true;
  // [W-RETIRED 补充②]（1030 12 卡实锤）：macOS mkdtemp 段形态匹配——路径含段 T
  // 且 T 下子目录以 ccr- 开头（mkdtemp(join(TMPDIR, "ccr-…")) 的形态指纹：
  // ccr-273e2e-answer-* 探针 CLI 家族）。前缀法漏拦真根因=依赖 relay 自身 TMPDIR
  // env——launchd 精简环境/不同 login 会话的 TMPDIR 失配即放行；段形态与 env 无关
  // 恒命中。用户业务路径形如 …/T/ccr-* 的概率≈0（PM 拍板方向）
  if (/\/T\/ccr-[^/]+/i.test(norm)) return true;
  const tmpdir = process.env.TMPDIR;
  if (tmpdir) {
    const t = tmpdir.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
    if (norm.startsWith(t)) return true;
  }
  return false;
}

export function shouldAdoptEngineProfile(profile: EngineRolloutProfile, input: AdoptGateInput): AdoptGateVerdict {
  const cwd = profile.cwd ?? "";
  if (isSandboxCwd(cwd)) {
    return { adopt: false, reason: "sandbox-cwd" };
  }
  const maxAge = input.maxAgeMs !== undefined ? input.maxAgeMs : adoptMaxAgeMs();
  if (maxAge > 0 && !input.hasLiveProcess && input.now - profile.updatedAt > maxAge) {
    // updatedAt=0（无任何可解析时间戳）一并按陈年处理：解析不出活动的转录不建卡
    return { adopt: false, reason: `stale-${Math.max(1, Math.round((input.now - profile.updatedAt) / 86_400_000))}d` };
  }
  return { adopt: true };
}

export class Bridge {
  private pending = new Map<string, Pending>();
  // W-STREAMDELTA 终端流状态：sid → { id（流块 id）, lines（上次捕获）, buf, timer }
  private streamCap = new Map<string, { id: string; lines: string[] | null; buf: string; timer: NodeJS.Timeout }>();   // ext session_id -> 挂起中的一次审批（CLI 工具串行，一会话最多一个）

  /** W-INJECT P0（泄漏修复）：外部会话消亡统一回收。此前 29 个以 ext id 为键的 Map/Set 无会话级
   * 清理路径——nameMisses/extFileStats/extUsage/lastHookAt/engineActivityKeys/recentUserMsgs(外层)/
   * cliStatusAt/termLine/termCapAt/titleScanned 等零 delete 纯增长，常驻 relay + 高频 ext 会话
   * churn（每条 claude 命令注册一个 ext id）下慢性泄漏；更危险的是 4 个定时器 Map
   * （resumeClosures/verifyTimers/stuckFailTimers/submitEnterTimers）残留 Timeout 持闭包可重复触发。
   * 幂等（不存在的键 delete 零害）；enqueuedKeys 有 60 上限自愈但一并清更干净。
   * 挂点：SessionManager.deleteSession 的 external 分支。 */

  /** 终端流启动：回合进行中周期捕获尾部行，稳定追加才上帧（900ms 拍 + pushExternalLog
   * 同 id 替换链，端上原位更新）。幂等（timer 在场即返）。 */
  private streamDeltaStart(id: string): void {
    if (!STREAM_DELTA_ENV()) return;
    const st = this.mgr.getExternal(id);
    if (!st || !st.cli_pid || st.status !== "WORKING") return;
    if (this.streamCap.has(id)) return;
    const sid8 = id.slice(0, 8);
    const entry: { id: string; lines: string[] | null; buf: string; timer: NodeJS.Timeout } = { id: "sd-" + sid8, lines: null, buf: "", timer: null as unknown as NodeJS.Timeout };
    entry.timer = setInterval(() => {
      const s2 = this.mgr.getExternal(id);
      if (!s2 || !s2.cli_pid || s2.status !== "WORKING") { this.streamDeltaStop(id); return; }
      void captureConsoleBottom(s2.cli_pid, 24).then((rows) => {
        const cur = this.streamCap.get(id);
        if (!cur || !rows) return;
        const { lines, stable } = deriveStreamFrame(cur.lines, rows);
        if (!stable) { cur.lines = rows; return; } // 不稳窗口：只记不帧
        cur.lines = lines;
        const buf = lines.join("\n").slice(-4000);
        if (buf === cur.buf || !buf.trim()) return;
        cur.buf = buf;
        this.mgr.pushExternalLog(id, "assistant_text", buf.slice(-400), undefined, { full: buf, id: cur.id, streaming: true });
      }).catch(() => {});
    }, 900);
    entry.timer.unref?.();
    this.streamCap.set(id, entry);
  }
  /** 终态收敛：撤流块（正文以转录终条为准，防双条）+ 停捕获。 */
  private streamDeltaStop(id: string): void {
    const e = this.streamCap.get(id);
    if (!e) return;
    clearInterval(e.timer);
    this.streamCap.delete(id);
    this.mgr.removeExternalLog(id, e.id);
  }

  forget(id: string): void {
    this.streamDeltaStop(id);
    this.pending.delete(id);
    this.turnStart.delete(id);
    // hookloop（1104 第三对乒乓）：四新台账随 forget 清（防防抖账无界涨——同 cliflap
    // R2-P2-2 纪律；sysRate 键=id|tag 前缀扫描）
    this.hookLoopPairs.delete(id);
    this.hookLoopFrozenAt.delete(id);
    this.pendingDeathAt.delete(id);
    for (const k of [...this.sysRate.keys()]) if (k.startsWith(id + "|")) this.sysRate.delete(k);
    this.inputQueue.delete(id);
    this.flushing.delete(id);
    this.named.delete(id);
    this.nameMisses.delete(id);
    this.transcriptPaths.delete(id);
    this.recentUserMsgs.delete(id);
    this.escMarkedAt.delete(id);
    this.engineActivityKeys.delete(id);
    this.extFileStats.delete(id);
    this.extUsage.delete(id);
    this.stuckWatch.delete(id);
    this.stuckGuarding.delete(id);
    this.askFallback.delete(id);
    this.noHookIds.delete(id);
    this.lastGrow.delete(id);
    this.lastHookAt.delete(id);
    this.cliStatusAt.delete(id);
    this.termLine.delete(id);
    this.termCapAt.delete(id);
    this.titleScanned.delete(id);
    this.sessionTitles.delete(id); // #212 W-SESSLABEL：标题记忆随会话清场（重建后允许重新水合）
    this.enqueuedKeys.delete(id);
    this.turnShape.delete(id);
    this.injectFails.delete(id);
    this.lastFailPid.delete(id); // #257：失败归因账随会话清场
    this.divertTries.delete(id); // #257-P2-1：divert 封顶账随会话清场
    this.noPidNote.delete(id);
    this.resumeSpawns.delete(id);
    this.orphanProbe.delete(id);
    this.deadSweepAt.delete(id); // cliflap R2-P2-2（B 审攻点4）：乒乓防抖三账随会话清场（防 Map 无界涨）
    this.resumeAnnouncedAt.delete(id);
    this.deadGrowNoteAt.delete(id);
    const rc = this.resumeClosures.get(id);
    if (rc) { clearTimeout(rc); this.resumeClosures.delete(id); }
    const vt = this.verifyTimers.get(id);
    if (vt) { clearTimeout(vt.timer); this.verifyTimers.delete(id); }
    const sft = this.stuckFailTimers.get(id);
    if (sft) { clearTimeout(sft); this.stuckFailTimers.delete(id); }
    const set_ = this.submitEnterTimers.get(id);
    if (set_) { clearTimeout(set_); this.submitEnterTimers.delete(id); }
    this.submitEnterRearms.delete(id); // DEV-225：重挂封顶账随会话清场（16b 零 delete 泄漏纪律）
    this.injectProbeRearms.delete(id); // DEV-233：probe 重挂账同款清场（原先仅晋升清零，ext churn 下残留）
    // perf-baseline-2026-12-09 §5.2 P2-1/P2-2（修项三）：全仓零 delete 的两张 churn 账
    // 随 forget 清——twinAuditPairs（孪生审计 pid 对账，每 ext sid 一条）与
    // transcriptOffsets（转录增量读偏移，每会话一个 number）。此前 forget() 未收录，
    // 会话 churn 下键集只增不减（月级慢速账面）。
    this.twinAuditPairs.delete(id);
    this.transcriptOffsets.delete(id);
  }
  private turnStart = new Map<string, number>();  // ext session_id -> 本回合开始时间
  private inputQueue = new Map<string, QueuedInput[]>(); // ext session_id -> 排队中的输入（忙时攒，回合结束注入；W-INJECT 起落盘防丢）
  private flushing = new Set<string>();           // 正在逐条注入的会话（防并发交错）
  private named = new Set<string>();              // 已取到 CC 会话名的外部会话
  private nameMisses = new Map<string, number>(); // 取名失败计数（超过 8 次放弃，避免每事件扫目录）
  private transcriptPaths = new Map<string, string>();  // ext id -> transcript JSONL（排队消息轮询）
  private recentUserMsgs = new Map<string, Map<string, { ts: number; via: "promote" | "prompt" }>>(); // ext id -> 归一化文本 -> 最近记录（via：晋升回显 / PC 手敲 prompt）
  private escMarkedAt = new Map<string, number>(); // ext id -> 最近一次 Esc 注入成功时间（乐观置 DONE 的自我纠正窗口）
  private queuePollTimer: NodeJS.Timeout | null = null;
  private healTimer: NodeJS.Timeout | null = null;
  private engineScanTimer: NodeJS.Timeout | null = null;
  private readonly engineScanners: Array<{ spec: EngineScanSpec; scanner: RolloutScanner }> = [];
  private readonly engineActivityKeys = new Map<string, string>();
  private extFileStats = new Map<string, { files: Set<string>; added: number; deleted: number }>();
  private extUsage = new Map<string, { input: number; output: number; cacheRead: number; cacheWrite: number; model: string; ctx: number }>();
  // 排队消息滞留看门狗：ext id -> { 最近补发时间, 连续补发次数, 连续跳过次数, 是否已放弃 }
  // W-INJECT P0：tries 账本按消息隔离——entry.msgKey = 归属消息（normKey 首条滞留文本）。
  // 消费方经 ledgerFor(id,key) 取：key 换代（新消息）即得全新账本，旧消息的封顶不再
  // 连坐后续消息（用户实锤「前几条用掉配额→后续补偿被永久禁用」）
  private stuckWatch = new Map<string, { lastTry: number; tries: number; skips: number; given_up: boolean; msgKey: string }>();

  /** W-INJECT P0：按消息取账本——msgKey 换代即重置（tries/given_up 不跨消息连坐） */
  private ledgerFor(sessionId: string, msgKey: string): { lastTry: number; tries: number; skips: number; given_up: boolean; msgKey: string } {
    const w = this.stuckWatch.get(sessionId);
    if (!w || w.msgKey !== msgKey) {
      const fresh = { lastTry: 0, tries: 0, skips: 0, given_up: false, msgKey };
      this.stuckWatch.set(sessionId, fresh);
      return fresh;
    }
    return w;
  }
  // 防抢发守门进行中的会话（等待人工停手期间，看门狗节拍跳过防重入）
  private stuckGuarding = new Set<string>();
  // #111 注入后主动验证：ext id -> { 定时器, 最后注入的文本 }。注入成功 ≠ 提交成功
  //（回车被 TUI 重渲吞掉），不被动等 10s 看门狗——3s 后快照确认，仍滞留输入框即守门补发
  private verifyTimers = new Map<string, { timer: NodeJS.Timeout; text: string }>();
  private subagentSeq = 0; // hook 未带 tool_use_id 时的合成 id 序号（ag-N）
  private askFallback = new Map<string, { requestId: string; questions: AskQuestion[] }>(); // 提问超时放行本地选择器后的兜底（手机晚答仍可送达）
  // 无 hook 会话（CLI 早于插件启动，无 Stop/UserPromptSubmit 事件）：
  // 转录在 DONE 态仍在增长即翻 WORKING，静默 25s 视作回合结束——状态显示与排队消息
  // 注入不再依赖 90s 看门狗兜底
  private noHookIds = new Set<string>();
  private lastGrow = new Map<string, number>();
  // ext id -> 最近一次 hook 事件到达时间（#211 空闲兜底的时钟之一：
  // Stop 上报被 403 丢弃时无任何事件到达，转录也不再增长 → 判定 CLI 实际空闲）
  private lastHookAt = new Map<string, number>();
  // W-SESSIONMUTEX R1 P2-1：孪生审计限频账——ext id -> 最近已记的 pid 对+计数。
  // 双活期间每 hook 事件一条审计会把「异常态」刷成背景噪音（每工具调用≥2 条，
  // events.ndjson+chainAuditMirror 双落）；同 pid 对只记首条，每 100 条刷一行存续
  // 证据（可见不刷屏）；新 pid 对（再孪生/换代）重新记首条。
  private twinAuditPairs = new Map<string, { prev: number; ev: number; count: number }>();

  // 看门狗/子 Agent TTL 阈值（env 可调：测试用短值，生产默认 90s/60s/10min/30min）
  private readonly stuckAfterMs: number;
  private readonly stuckRetryMs: number;
  private readonly subagentEndTtlMs: number;
  private readonly subagentRunTtlMs: number;
  // 恢复会话闭环（2026-09-18 公司机报障）：spawn 成功 ≠ 恢复进程上线。窗口期内
  // 滞留看门狗对会话持袖旁观（补回车只会打进旧 CLI 空输入框）；窗口到期/闭环判定
  // 未上线则解除，下条消息可重试恢复
  private resumeClosures = new Map<string, NodeJS.Timeout>();

  // hook 侧 pid 缓存路径必须与 bridge-hook.mjs 的 dataDir 判定一致，
  // 否则插件形态下（bundle 在插件缓存目录）按模块路径解析会读错文件，
  // relay 重启后 cli_pid 补水失效、远程发消息全被拒
  private pidCacheFile = "";

  // W-INJECT：排队消息落盘文件（dataDir/ext-input-queue.json）。inputQueue 此前纯内存，
  // relay 重启/注入失败即蒸发（「排队中」气泡 + 消息双双消失）——落盘后重启回种、失败重投
  private queueFile = "";
  // W-INJECT：连续注入失败计数（重投上限闸）。3 连败 = 链路真断，转显式失败终态；
  // 注入成功/消息晋升即清零
  private injectFails = new Map<string, number>();
  // W-INJDEGRADE（#142）：注入失败横幅降噪账本——同因连败只插首条红横幅（旧形态每次
  // 重试插一条、3 连败连插 3-4 条=视觉污染，1026 06:02 用户拍屏实锤）；注入成功或降级
  // 汇总时清零开新周期。
  private injectFailNoted = new Map<string, string>();
  // W-INJECT：无 pid 滞留提示一次性标记（防每轮 flush 刷屏；pid 重定位即清）
  private noPidNote = new Set<string>();
  // cliflap（1103 P0）：乒乓防抖双账——deadGrowNoteAt=陈旧 pid 守卫留痕节流（审计
  // 不刷屏）；deadSweepAt=退出报时刻（5min 滞回带：真死只报一次）；resumeAnnouncedAt
  // =恢复播报时刻（5min 限频：状态照翻播报不重复）
  private deadGrowNoteAt = new Map<string, number>();
  private deadSweepAt = new Map<string, number>();
  private resumeAnnouncedAt = new Map<string, number>();
  // W-INJECT：given_up 后的宽限期失败判定定时器（给最后一次补发回车留晋升窗口）
  private stuckFailTimers = new Map<string, NodeJS.Timeout>();
  // W-INJECT：粘贴后立即提交——注入成功后的补发回车定时器（ integrated Return 被
  // TUI 吞掉时的快路径，详见 scheduleSubmitEnter）
  private submitEnterTimers = new Map<string, NodeJS.Timeout>();
  // #221（W-INJECT3 P0）：注入起跑探针——inject done 后 T 秒仍未起跑立即补发。
  // 独立于 submit 快路径/看门狗 sweep：sweep 受 stuckRetryMs 60s 每会话限速，而快
  // 路径盲发（unknown-failopen）失败的那发恰好把 lastTry 记上=慢层被锁 60s+周期
  // （用户实锤 22:34 fired → 24:03 sent 的 89s 空窗真身）。探针直接调 fireStuckEnter
  private injectProbeTimers = new Map<string, NodeJS.Timeout>();
  // #257（件一）：会话最近一次注入失败打在哪个 pid 上。降级预检闸用它区分「失败
  // 归因」——探测到的活进程若正是刚连败的那个，说明该进程的注入通道真断（fork
  // 恢复才是出路），闸不拦；活进程 ≠ 失败 pid（注册空窗型：失败打在陈旧/缺失定位
  // 上，真身另有其人）才拦 fork 转注入重试。防「闸→重试→再败→再闸」死循环。
  // 注入成功/会话清场时清除。
  private lastFailPid = new Map<string, number>();
  // #257-P2-1：会话级 divert 次数账——同会话多活体且各注入通道皆坏时，预检闸会在
  // 多 pid 间自驱振荡（每次重试失败即再入预检、换体再 divert）永不收敛降级。累计
  // 2 次 divert 而无一次注入成功（成功即清）后强制放行降级 fork。forget 清场。
  private divertTries = new Map<string, number>();
  // #257（件一/件二共享）：进程表快照短 TTL 记忆化——闸门/补定位/误标校准可能
  // 同秒多次探测（降级预检 + resumeExternal 内闸 + extInput 抢救），共享一次 ps。
  private procSnapAt = 0;
  private procSnap: Array<{ pid: number; command: string }> | null = null;

  // 恢复窗口/上线校验阈值：运行时读 env（测试中途可调，同 guardConfig 惯例）
  private get resumeWindowMs(): number {
    return Number(process.env.CCR_RESUME_WINDOW_MS) > 0 ? Number(process.env.CCR_RESUME_WINDOW_MS) : 120_000;
  }
  private get resumeVerifyMs(): number {
    return Number(process.env.CCR_RESUME_VERIFY_MS) > 0 ? Number(process.env.CCR_RESUME_VERIFY_MS) : 45_000;
  }

  constructor(
    private bus: EventBus,
    private mgr: SessionManager,
    private opts: BridgeOptions,
  ) {
    this.pidCacheFile = path.join(opts.dataDir, "cli-pids.json");
    this.queueFile = path.join(opts.dataDir, "ext-input-queue.json");
    this.stuckAfterMs = Number(process.env.CCR_STUCK_AFTER_MS) > 0 ? Number(process.env.CCR_STUCK_AFTER_MS) : 90_000;
    this.stuckRetryMs = Number(process.env.CCR_STUCK_RETRY_MS) > 0 ? Number(process.env.CCR_STUCK_RETRY_MS) : 60_000;
    this.subagentEndTtlMs = Number(process.env.CCR_SUBAGENT_END_TTL_MS) > 0 ? Number(process.env.CCR_SUBAGENT_END_TTL_MS) : 10 * 60_000;
    this.subagentRunTtlMs = Number(process.env.CCR_SUBAGENT_RUN_TTL_MS) > 0 ? Number(process.env.CCR_SUBAGENT_RUN_TTL_MS) : 30 * 60_000;
    // 外部引擎收编：每引擎一个 scanner（共享 rollout 解析框架）；根目录不存在时
    // scan() 静默返回空（跳过不报错），引擎装上后下轮自动跟进。
    // W-PERF：cursor 落盘 dataDir（engine-cursors-<engine>.json）——rollout 全量
    // 解析只在文件首见时发生一次，relay 重启不再从 0 烧一遍（实测 246MB 冷扫 =
    // 2.75s CPU 100%，sessions 上 GB 的机器每次重启烧 10s+ 且 HTTP 饿死）
    for (const spec of ENGINE_SCAN_SPECS) {
      this.engineScanners.push({
        spec,
        scanner: new RolloutScanner(spec, engineRoot(spec, homedir()), path.join(opts.dataDir, `engine-cursors-${spec.engine}.json`)),
      });
    }
    // bootfast2（1104 移交刀④）：扫描族整体迁出构造器→runBootScan 公开口（startServer
    // listen 回调 setTimeout(0) 调——listen 前构造器零扫描；booting 期 /bridge 空挡
    // 守卫 503 见 ws-server）。顺序语义（113/257/W-INJECT/276）原样随迁，相对序不变。
    // bootfast2-r1 P1-1（A 审）：原位 this.runBootScan() 已删——抽方法时漏删致扫描族
    // 前置（listen 前跑 697ms）+listen 回调再调=每 boot 双跑（打点铁证 bridge-* 段先于
    // orphan-confirms）。构造器零扫描自此为真。
  }

  /** bootfast2（刀④）：boot 扫描族单口（原构造器 :512-548 段整体迁此）——pid 三源
   * 补定位+自愈/重接管+孤儿扫描+引擎扫描+60s heal/引擎两 timer 挂载。startServer 在
   * listen 回调 setTimeout(0) 调用（listen 先起，扫描不挡 HTTP）。幂等保护：二次调用
   * 仅重跑扫描（timer 挂载带 has 检查）——生产单次，测试可重复。 */
  runBootScan(): void {
    // #113（2026-10-15）顺序：先 sessions/*.json 活证据补定位，后 cli-pids.json
    // 缓存兜底——缓存可能残留 resume 前的死 pid，活证据先行避免死 pid 抢占定位
    //（与 healExternal 抢救路径的既有顺序对齐）
    this.reconcilePidsFromSessions();
    this.hydratePidsFromCache();
    // #257（件二）：进程表扫描补定位殿后——前两源对「空闲中的恢复进程」全盲（hook
    // 不动不来事、sessions 文件不必然存在——15585 实锤无），重启后 pid 注册回读
    // 空窗（实测 9 分钟，直到进程自己动起来才回注册）由此缩为 boot 即时
    this.reconcilePidsFromProcesses();
    bootMark("bridge-pids"); // W-BOOTFAST：pid 三源补定位（进程表扫描在此族）
    this.healExternal();
    // W-INJECT：先回种落盘排队（revive 的重投触发要见到非空队列），再跑存活自愈
    this.loadQueueDisk();
    this.reviveAliveExternals(); // W-INJECT：重启收养误标 historical 的活 pid 自愈（先于孤儿扫描）
    this.reclaimAliveAtBoot(); // #276 P0：boot 活进程重接管（DONE+pid 活 → WORKING+转录管道补挂）
    bootMark("bridge-heal"); // W-BOOTFAST：自愈/重接管/落盘排队回种
    this.adoptOrphans();
    bootMark("bridge-adopt-orphans"); // W-BOOTFAST：全机孤儿扫描（~/.claude/projects 文件树）
    this.scanExternalEngines();
    bootMark("bridge-engine-scan"); // W-BOOTFAST：引擎转录扫描（RolloutScanner scan 族）
    // 自愈 + 孤儿扫描：60s 一轮，也兜住运行期间任何来源的误标（不止重启重放）
    if (this.healTimer) return; // bootfast2：幂等（runBootScan 二次调用不重挂 timer）
    this.healTimer = setInterval(() => {
      // #113 同 boot 顺序：活证据先行，缓存兜底殿后；#257 进程扫描收尾（迟到的活恢复进程）
      this.reconcilePidsFromSessions();
      this.hydratePidsFromCache();
      this.reconcilePidsFromProcesses();
      this.healExternal();
      this.reviveAliveExternals(); // W-INJECT：迟定位 pid 的补自愈
      this.adoptOrphans();
      this.sweepIdleArchive();
      this.sweepStaleQueued(); // W-INJECT：超 24h 未投递的落盘排队清理
    }, 60_000);
    this.healTimer.unref?.();
    const engineScanMs = Number(process.env.CCR_ENGINE_SCAN_MS) > 0 ? Number(process.env.CCR_ENGINE_SCAN_MS) : 5_000;
    if (!this.engineScanTimer) {
      this.engineScanTimer = setInterval(() => this.scanExternalEngines(), engineScanMs);
      this.engineScanTimer.unref?.();
    }
  }

  close(): void {
    if (this.queuePollTimer) clearInterval(this.queuePollTimer);
    if (this.healTimer) clearInterval(this.healTimer);
    if (this.engineScanTimer) clearInterval(this.engineScanTimer);
    this.queuePollTimer = null;
    this.healTimer = null;
    this.engineScanTimer = null;
  }

  scanExternalEngines(): void {
    const snapshot = captureCliProcesses();
    for (const { spec, scanner } of this.engineScanners) {
      const overridden = this.opts.engineProcessProvider?.(spec.engine);
      const processes = overridden !== undefined ? overridden : snapshot ? engineProcesses(snapshot, spec) : null;
      this.adoptEngineProfiles(spec, scanner.scan(), processes);
    }
  }

  private adoptEngineProfiles(spec: EngineScanSpec, profiles: EngineRolloutProfile[], processes: EngineProcessInfo[] | null): void {
    const processListAvailable = processes !== null;
    const now = Date.now();
    const staleMs = Number(process.env.CCR_ENGINE_STALE_MS) > 0 ? Number(process.env.CCR_ENGINE_STALE_MS) : 5 * 60_000;
    for (const profile of profiles) {
      const id = `ext-${spec.engine}-${profile.sessionId}`;
      const existing = this.mgr.getExternal(id);
      let engineClientSource: string | undefined; // DEV-254：首次发现的 cwd 分类（建卡时随 opts 定终身；existing 不改判）
      if (!existing && this.mgr.ownsCliSession(profile.sessionId)) continue;
      if (this.mgr.isDeletedExt(id)) continue;
      // #275R 首次发现收编闸：老转录/沙盒转录不再无条件建卡（判据单点在
      // shouldAdoptEngineProfile 纯函数，测试直锁）。进程表在场时先试匹配——活进程
      // =旧转录在被实际使用（如 claude/codex resume 后未写新行），在用豁免照收。
      // 已建卡（existing）路径不受闸：#271 时间戳语义照旧，闸只拦「首次发现」；
      // 删过又回来的由 isDeletedExt 墓碑拦截（早于本闸，语义不变）。
      // 置顶豁免（审查 B-P1-2）：events 压缩（MAX_SESSIONS_KEPT=30）会把闲置>3 天的
      // 已收编卡挤出重放窗，重启后 existing 丢失即「首次发现」——若该会话被置顶
      //（最强持久意图信号，且置顶补挂路径正为此场景设计），陈年拒收会让置顶卡随
      // 压缩永久消失。沙盒护栏不豁免（.tmp- 置顶无意义）。
      if (!existing) {
        // DEV-254 收纳来源闸③（引擎档案口）：cwd 启发只认 multica 确定性前缀（R1：
        // orca 无确定性 cwd 特征不做，盲区二期进程亲代链增强备案）；CLI 且
        // collectCliSessions=false 同拒。只拦首次发现（建卡前判）——已建卡照常
        // 更新（隐藏集在下发面盖住，R2 内部面零扰动）
        const src = classifyClientByCwd(profile.cwd);
        if (!shouldCollectExternalSession(src, readPluginConfig())) continue;
        const preMatch = processes ? matchEngineProcess(profile, processes) : undefined;
        const verdict = shouldAdoptEngineProfile(profile, { hasLiveProcess: !!preMatch, now });
        if (!verdict.adopt) {
          if (verdict.reason !== "sandbox-cwd" && this.adoptPinnedSet().has(id)) {
            // 置顶意图豁免：照收（等价压缩前的既有行为）
          } else {
            if (!this.adoptRejectLogged.has(id)) {
              this.adoptRejectLogged.add(id);
              console.log(`[adopt-gate] 拒收 ${id}（${verdict.reason}）——首次发现且超龄/沙盒；打开该转录或置顶可恢复收编`);
            }
            continue;
          }
        }
        engineClientSource = src;
      }
      const title = profile.prompt ? profile.title : undefined;
      const state = existing ?? this.mgr.ensureExternal(
        id,
        profile.cwd,
        profile.prompt,
        profile.sessionId,
        profile.startedAt,
        // #271：新卡带转录真实最后活动——缺省 Date.now() 会把 boot 收编的久休会话洗成
        // 启动时刻（1026「全员 14:25」/「6+ 空 Codex 复活」的建卡半边）
        { engine: spec.engine, model: profile.model, provider: profile.provider, updatedAt: profile.updatedAt, client_source: engineClientSource },
      );
      if (existing) {
        this.mgr.updateExternalProfile(id, {
          cwd: profile.cwd,
          prompt: profile.prompt,
          title,
          model: profile.model,
          engine: spec.engine,
          provider: profile.provider,
        });
      }
      const matched = processes
        ? matchEngineProcess(profile, processes) ?? (state.cli_pid ? processes.find((item) => item.pid === state.cli_pid) : undefined)
        : state.cli_pid && pidAlive(state.cli_pid) ? { pid: state.cli_pid } : undefined;
      const active = matched !== undefined;
      if (matched && state.cli_pid !== matched.pid) this.mgr.setExternalCliPid(id, matched.pid);
      if (!matched && processListAvailable && state.cli_pid) this.mgr.clearExternalCliPid(id);
      const inferredDead = !active && (processListAvailable || profile.terminal || now - profile.updatedAt > staleMs);
      const desiredStatus = inferredDead && !profile.terminal
        ? profile.error ? "ERROR" : "DONE"
        : profile.status;
      const summary = profile.activity ?? (desiredStatus === "WORKING" ? `${spec.label} 运行中` : desiredStatus === "ERROR" ? `${spec.label} 出错` : `${spec.label} 已完成`);
      if (desiredStatus === "ERROR" && profile.error) state.last_error = profile.error;
      if (desiredStatus === "DONE" && state.status !== "DONE") {
        this.streamDeltaStop(id); this.mgr.finishExternal(id, profile.terminal ? "completed" : "process exited", Math.max(0, profile.updatedAt - profile.startedAt), profile.updatedAt, summary);
      } else if (state.status !== desiredStatus || state.action_summary !== summary) {
        // #271：扫描校正的活动时刻=转录真实最后活动（profile.updatedAt）——原缺省
        // Date.now() 在 boot 扫描时把回放态与扫描摘要失配的会话整批洗成启动时刻
        //（「全员 14:25」的既有卡半边；summary 失配是常态不是异常）
        this.mgr.setExternalStatus(id, desiredStatus, summary, desiredStatus === "WORKING" ? profile.startedAt : undefined, profile.updatedAt);
        if (desiredStatus === "ERROR" && profile.error) this.mgr.emitExternalSync(id, profile.updatedAt); // #276 同步帧不洗活（转录真实时刻）
      }
      const historical = !active && inferredDead;
      if (!!state.historical !== historical) {
        state.historical = historical;
        // #271：historical 翻转是扫描判定非活动——同步帧带转录真实时刻（无 at 的
        // emitExternalSync=emitUpdated(Date.now())，boot 洗活从校正帧挪到这里的原样复发）
        this.mgr.emitExternalSync(id, profile.updatedAt);
      }
      if (profile.activity && profile.activityKey && this.engineActivityKeys.get(id) !== profile.activityKey) {
        this.engineActivityKeys.set(id, profile.activityKey);
        this.mgr.pushExternalLog(id, profile.activityKind ?? "system", profile.activity, profile.activityTool, { occurred_at: profile.updatedAt });
      }
    }
  }

  // #50 idle 归档：DONE 且长时间（默认 12h，CCR_IDLE_ARCHIVE_MS 可调）无事件无增长的
  // ext 会话标 historical（沉底降权 + 旧端仅查看）。同 cwd 挂着旧终端的会话不再
  // 跟当前工作会话抢列表焦点（用户实测「CC-watch-ba」旧身挂了一天双显示）。
  // 回到那个终端继续用时，hook 事件/转录增长路径自动翻活（清 historical）。
  // W-INJECT：置位时同步打 idle_archived 来源标记——存活自愈（reviveAliveExternals）
  // 靠它区分「刻意沉底」（不翻案）与「重启收养误标」（活 pid 翻案）
  private sweepIdleArchive(): void {
    const idleMs = Number(process.env.CCR_IDLE_ARCHIVE_MS) > 0 ? Number(process.env.CCR_IDLE_ARCHIVE_MS) : 12 * 3600_000;
    const now = Date.now();
    for (const s of this.mgr.snapshot()) {
      if (!s.external || s.historical || s.status !== "DONE") continue;
      const last = Math.max(s.updated_at ?? 0, this.lastHookAt.get(s.session_id) ?? 0);
      if (!last || now - last < idleMs) continue;
      const st = this.mgr.getExternal(s.session_id);
      if (st && !st.idle_archived) {
        st.historical = true;
        st.idle_archived = true;
      }
    }
  }

  // W-INJECT 存活自愈：historical 外部卡若 CLI 进程实际活着 → 翻案清只读。
  // 根因（2026-10-11 用户实锤「重启后活跃会话变历史只读收不到消息」）：relay 重启重放时
  // cli_pid 从不进事件流（setExternalCliPid 只改内存），history.ts 的活体判定恒 false，
  // WORKING 外部卡全部被收殓成 DONE+historical「会话已结束」——哪怕终端进程活得好好的；
  // 而 healExternal 只管 ERROR 卡、reconcilePidsFromSessions 只管无 pid/死 pid 卡，
  // 活 pid 的 historical 永挂，直到用户去终端敲一下（hook 事件才清）。
  // boot + 60s 周期各跑一轮（pid 缓存/会话文件迟定位的给补自愈）。
  // #50 idle 归档（idle_archived 标记）是刻意沉底，不翻案——hook 回归或手动恢复才清。
  // #276 P0：boot 活进程重接管（一次性，不进 60s tick）。重启后回放态的外部会话
  // 常见形态 = 上次回合终态 DONE + cli_pid 在册且进程活（用户终端还开着）——既有
  // 自愈面覆盖不到：reviveAliveExternals 只认 historical、healExternal 只认 ERROR
  //（且跑在本方法前，ERROR+活 pid 已翻 WORKING 不会再进这里），卡片就停在 DONE
  // 直到下一个 hook 事件；hook 通道断链时 = 永远（1026 晚 rea/keyhive 实锤：转录
  // 在长、卡不动、updated_at 停在重启时刻——「从未重接管」）。boot 对 pid 活的
  // DONE 外部卡一次性翻 WORKING + 转录轮询管道补挂（transcriptPaths 纯内存，
  // 重启即丢，孤儿扫描补挂分支依赖 60s 节拍）。死 pid 不碰（不误接）；idle_archived
  // 刻意沉底不翻案（#50 口径）。一次性而非常驻：常驻版会把每回合 Stop 的正常收尾
  // 立刻翻回 WORKING（DONE+进程活=回合间常态），只有 boot 这一刻「进程活+卡终态」
  // 才是重启痕迹而非回合语义。跑在 hydrate/reconcile 之后：pid 已是回读后最新值。
  private reclaimAliveAtBoot(): void {
    try {
      const root = process.env.CCR_PROJECTS_ROOT ?? path.join(homedir(), ".claude", "projects");
      for (const s of this.mgr.snapshot()) {
        if (!s.external || s.idle_archived) continue;
        if (s.status !== "DONE") continue; // ERROR 已由 healExternal（构造序在前）处理
        const pid = s.cli_pid;
        if (!pid || !pidAlive(pid)) continue; // 死进程/无定位不误接（定位补救归 hook/回读链）
        const sid = s.relay_session_id || s.session_id.slice(4);
        if (!this.transcriptPaths.has(s.session_id)) {
          const hit = this.findTranscriptForSid(root, sid);
          if (hit) {
            this.transcriptPaths.set(s.session_id, hit);
            this.ensureQueuePoll();
          }
        }
        this.mgr.setExternalStatus(s.session_id, "WORKING", "重启接管：CLI 进程仍在运行");
        this.mgr.pushExternalLog(s.session_id, "system", "relay 重启后检测到终端进程仍在运行，会话已重新接管（状态翻活+转录管道补挂）");
      }
    } catch { /* 尽力而为，绝不挡 boot */ }
  }

  // sid → 转录文件定向查找（#276）：projects 根下一级目录内 `${sid}.jsonl` 命中即
  // 返回——boot 补挂专用（孤儿扫描全量扫有 30min 新鲜窗与探针闸，不适合补挂路径）
  private findTranscriptForSid(root: string, sid: string): string | undefined {
    if (!sid) return undefined;
    try {
      for (const dir of readdirSync(root, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        const p = path.join(root, dir.name, `${sid}.jsonl`);
        try { if (existsSync(p)) return p; } catch {}
      }
    } catch {}
    return undefined;
  }

  private reviveAliveExternals(): void {
    const candidates = this.mgr.snapshot().filter((s) => s.external && s.historical && !s.idle_archived);
    if (!candidates.length) return;
    for (const s of candidates) {
      const st = this.mgr.getExternal(s.session_id);
      if (!st?.historical || st.idle_archived) continue;
      const pid = st.cli_pid;
      if (!pid || !pidAlive(pid)) continue;
      st.historical = false;
      this.mgr.pushExternalLog(s.session_id, "system", "检测到终端进程仍在运行，会话恢复可交互");
      // #276：翻案/自愈同步帧带卡既有时刻（无 at=Date.now() 洗活——公司侧 test.71
      // 实锤 7 卡 updated_at 全=重启时刻：boot 自愈链对无 hook 旧会话集中翻案，裸
      // emit 逐卡洗一次；Mac 侧 hook 会话多、真事件随后覆盖时间戳故未显）
      this.mgr.emitExternalSync(s.session_id, s.updated_at);
      // 有落盘排队消息的：进程活着即可投递，直接触发重投（重启丢消息的闭环口）
      if ((this.inputQueue.get(s.session_id)?.length ?? 0) > 0) void this.flushQueue(s.session_id);
    }
  }

  // 外部会话 ERROR 自愈：外部 CLI 是独立进程，relay 重启/重放把它标成 ERROR 属误伤
  // （空闲 ext 会话没有 hook 事件来翻状态，就永久锁死在"错误"）。pid 仍在跑 → 翻回
  // WORKING；pid 已死则维持 ERROR（真终态）。注入失败自愈链（onInjectFail）会在
  // pid 失效时清掉定位，与这里不冲突。
  private healExternal(): void {
    for (const s of this.mgr.snapshot()) {
      if (!s.external || s.status !== "ERROR" || !s.cli_pid) continue;
      if (!pidAlive(s.cli_pid)) continue;
      const st = this.mgr.getExternal(s.session_id);
      if (st?.historical) st.historical = false; // 恢复可操作（ensureExternal 的 adopt 路径同款语义）
      this.mgr.setExternalStatus(s.session_id, "WORKING", "自愈：CLI 进程仍在运行");
      this.mgr.pushExternalLog(s.session_id, "system", "检测到误标错误（CLI 进程仍在运行），已自动恢复为运行中");
    }
  }

  // 孤儿扫描：CLI 早于插件安装/启动（或 hook 未注册）的外部会话永远不发事件，
  // 手机上完全不可见。扫 ~/.claude/projects/*/*.jsonl 找 30 分钟内活跃、
  // 不归 relay 管（托管 relay_session_id / 一次性子会话）、也非已注册 ext 的 transcript，
  // 收养为只读外部会话——无 pid 不能注入，但列表可见 + transcript 文本照常轮询桥接；
  // 该 CLI 重启后 hook 生效即获得完整功能
  private adoptOrphans(): void {
    try {
      // W-SANDBOXFIX P1-2（2026-10-16）：CCR_DATA_DIR 隔离态（沙盒/多实例）不做全机
      // 孤儿扫描——transcript 根是全局 ~/.claude/projects，扫了会把生产 ext- 会话
      // 收养进沙盒（W-TESTSYS 实锤）；且生产数据不回流沙盒，扫描纯烧。隔离判定
      // 见 isDataDirIsolated（生产内嵌 relay 显式 set 的缺省值不算隔离）。例外：
      // CCR_PROJECTS_ROOT 显式在场 = 扫描根已受控（test-bridge 等定向配方）——
      // 扫描无害且必要，不跳。once 备案
      if (isDataDirIsolated() && !process.env.CCR_PROJECTS_ROOT) {
        if (!this.orphanSkipBannerShown) {
          this.orphanSkipBannerShown = true;
          console.log("[orphan-scan] CCR_DATA_DIR 隔离：跳过全机孤儿扫描（沙盒不收养生产会话；CCR_PROJECTS_ROOT 可显式恢复）");
        }
        return;
      }
      const root =
        process.env.CCR_PROJECTS_ROOT ?? path.join(homedir(), ".claude", "projects");
      const cutoff = Date.now() - 30 * 60_000;
      for (const dir of readdirSync(root, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        let files: string[];
        try {
          files = readdirSync(path.join(root, dir.name));
        } catch {
          continue;
        }
        for (const f of files) {
          if (!f.endsWith(".jsonl")) continue;
          const sid = f.slice(0, -6);
          if (!/^[0-9a-f-]{8,64}$/i.test(sid)) continue;
          const id = "ext-" + sid;
          const p = path.join(root, dir.name, f);
          if (this.mgr.getExternal(id)) {
            // 已注册外部会话：relay 重启后 transcriptPaths 是纯内存的会丢（外部会话的
            // relay_session_id 同时命中 ownsCliSession，必须先走这个分支补挂，否则
            // 重启后文本桥接永久失效——曾致手机只看得到系统日志看不到正文）
            if (!this.transcriptPaths.has(id)) {
              this.transcriptPaths.set(id, p);
              this.ensureQueuePoll();
            }
            continue;
          }
          if (this.mgr.ownsCliSession(sid)) continue; // 托管会话/一次性子会话：不收养
          if (this.mgr.isDeletedExt(id)) continue; // 手机删过的：墓碑拦截，防复活
          let mtime: number;
          let fileSize = 0;
          try {
            const st = statSync(p);
            mtime = st.mtimeMs;
            fileSize = st.size;
          } catch {
            continue;
          }
          if (mtime < cutoff) continue;
          // 太新鲜的也跳过：title-gen 子会话从 transcript 落盘到 onSid 登记有 ~1s 窗口，
          // 这里的文件下一轮（60s 后）仍会被扫到，不损失发现速度
          if (mtime > Date.now() - 15_000) continue;
          const cwd = this.readCwdFromTail(p);
          if (!cwd) continue;
          // 起标题子会话指纹（#283）：首条 user prompt 是 relay 自己的命名指令——
          // 历史 title-gen 转录（cwd=relay 进程目录）已被 .tmp- 护栏之前的版本落盘，
          // 靠 registry（重启/换形态丢失）挡不住，指纹是形态无关的最终防线
          if (this.isTitleGenTranscript(p)) continue;
          // relay 自测探针指纹（#67）：test-ws 的 COMMAND_CREATE 探针历史用仓库根
          // 目录当 cwd（transcript 落全局 projects，无 .tmp- 段又是多回合，上述护栏
          // 全漏过），被生产 relay 收养成一排「relay」同名卡且 journal 回放永久复活
          if (this.isTestProbeTranscript(p)) continue;
          // 测试沙箱不收养：relay 自测（test:sessions 等）在 .tmp-test 起真实 SDK 会话，
          // transcript 落全局 projects 目录，不拦就以孤儿身份混进手机会话列表（#269）。
          // Windows 路径大小写不敏感，段比较需 lower（手工建 .TMP-TEST 会让护栏静默失效）
          // .tmp- 前缀泛化：.tmp-test 沙盒 + .tmp-titlegen 起标题子会话（#283）；
          // #275S 扩系统临时目录+TMPDIR 前缀（isSandboxCwd 单点，ccr- 实锤收编口在此）
          if (isSandboxCwd(cwd)) continue;
          // DEV-254 收纳来源闸②（孤儿扫描口）：cwd 启发只认 multica 确定性前缀
          //（~/multica_workspaces/、/private/tmp/multica-task-*——R1 orca 无确定性
          // 特征不做，宁可漏）；CLI 且 collectCliSessions=false 同拒。建卡前判：
          // 已注册 ext 的补挂分支（transcriptPaths）在闸前，存量卡续跑不受影响
          if (!shouldCollectExternalSession(classifyClientByCwd(cwd), readPluginConfig())) continue;
          // 单发探针/一次性 print 模式 CLI（单回合无追问）不值得监控：user<2 且
          // 无工具调用时观察一轮文件增长再定（见 scanOrphanActivity 注释）；
          // 仍在增长 → 穿透收养，否则记探针等下一轮。
          // W-PERF 零增长门槛：上轮已判「不收养」且文件一字节没长 → 行数计数必然
          // 不变，全量重扫（70MB 实测 65ms/次）纯烧——30min 活跃窗内同文件每 60s
          // 重扫 30 次的空转在这里掐断，语义与旧路径完全等价（计数只依赖字节内容）
          const probePrev = this.orphanProbe.get(p);
          if (probePrev && !probePrev.adopt && probePrev.size === fileSize) continue;
          const act = this.scanOrphanActivity(p);
          if (!act.adopt) {
            if (probePrev === undefined || act.size <= probePrev.size) {
              this.orphanProbe.set(p, { size: act.size, ts: Date.now(), adopt: false });
              if (this.orphanProbe.size > 200) {
                for (const [k, v] of this.orphanProbe) {
                  if (Date.now() - v.ts > 30 * 60_000) this.orphanProbe.delete(k);
                }
              }
              continue;
            }
          }
          this.orphanProbe.delete(p); // 已收养/穿透收养：探针记录即时清掉，不占 200 上额
          // #276 孤儿建卡半边（rea 案）：新收养卡带转录真实最后活动（mtime）——原缺省
          // now 把每个 boot 收养的卡洗成启动时刻（updated_at 冻结在重启时刻的根源，
          // 与 #271 引擎扫描洗活同族的孤儿路径漏网点）
          let orphanAt = Date.now();
          try { orphanAt = statSync(p).mtimeMs; } catch {}
          this.mgr.ensureExternal(id, cwd, "", sid, transcriptFirstTs(p), { updatedAt: orphanAt, client_source: classifyClientByCwd(cwd) });
          this.transcriptPaths.set(id, p);
          this.mgr.setExternalStatus(id, "DONE", "扫描接入（只读）", undefined, orphanAt);
          this.mgr.pushExternalLog(
            id,
            "system",
            "孤儿扫描接入：该 CLI 启动早于插件或未加载 hook，事件无法上报；当前只读可见，重启该 CLI 后获得完整功能",
          );
          this.ensureQueuePoll();
          console.log(`[orphan-adopt] ${id} cwd=${cwd}`);
        }
      }
    } catch {}
  }

  // 从 transcript 尾部抓 cwd（CC 每条记录都带 cwd）：只读末 8KB，避免大文件全量 IO；
  // 首行可能是被截断的半行，JSON.parse 失败自然跳过
  private readCwdFromTail(p: string): string {
    let fd: number | undefined;
    try {
      fd = openSync(p, "r");
      const size = statSync(p).size;
      const len = Math.min(size, 8192);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString("utf-8").split("\n").reverse();
      for (const line of lines) {
        const i = line.indexOf("{");
        if (i < 0) continue;
        try {
          const j = JSON.parse(line.slice(i)) as { cwd?: unknown };
          if (typeof j.cwd === "string" && j.cwd) return j.cwd;
        } catch {}
      }
      return "";
    } catch {
      return "";
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  // 起标题子会话转录识别：只读文件头 4KB 找命名指令指纹（latin1 子串匹配，中文
  // prompt 经 JSON 转义后 UTF-8 字节序列不变，latin1 视图下按字节序列命中）
  // transcript 头 4KB 含指定串：探针/指纹类护栏共用（首条 user prompt 必在头部，
  // 只读头不全量 IO，与 readCwdFromTail 同开销量级）
  private transcriptHeadHas(p: string, needle: string): boolean {
    let fd: number | undefined;
    try {
      fd = openSync(p, "r");
      const buf = Buffer.alloc(4096);
      const n = readSync(fd, buf, 0, 4096, 0);
      return buf.subarray(0, n).includes(needle);
    } catch {
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private isTitleGenTranscript(p: string): boolean {
    return this.transcriptHeadHas(p, "起一个简短的中文标题");
  }

  // #67 relay 自测探针指纹：.tmp- cwd 护栏之外形态无关的兜底——探针会话无论在
  // 哪个 cwd 起（历史事故：test-ws 用仓库根目录），只要首条 prompt 命中指纹就不
  // 收养。改测试探针文案务必同步这里，两处是约定联动
  private static readonly TEST_PROBE_MARKS = [
    "请直接回复两个字：收到", // test-ws COMMAND_CREATE 探针（真实 CLI 落 transcript）
    "请直接回复四个字：好的收到", // test-sessions 探针（.tmp- 沙箱内，双保险）
  ];

  private isTestProbeTranscript(p: string): boolean {
    return Bridge.TEST_PROBE_MARKS.some((m) => this.transcriptHeadHas(p, m));
  }

  // 孤儿候选交互性判定 + 文件大小（供"增长观察"用）。流式分块扫全文件，64KB 块 +
  // 1KB carry 防跨界漏匹配；非末块的末 1KB 区域命中留给下一块计（避免重复计数），
  // 只对孤儿候选（新发现、mtime 30min 内）执行，频次低。
  // user≥2 → 收养（多回合；含工具结果回填的 user 行）。
  // user=1 且 tool_use≥1 → 也收养（2026-09-16）：首回合已调工具（终端里等权限确认
  //   时 transcript 恰好只有 1 user + 1 assistant，旧版硬性 ≥2-user 门槛让它永远
  //   不收养——公司 Windows 机器"新会话几分钟不接入"根因）。一次性 print 若带工具
  //   会被误收养，代价仅一张只读卡片（可删），可接受。
  // 其余（纯文本首回合 / claude -p 单发）：不收养，返回 size 供调用方观察增长——
  //   活跃会话下一轮必然变长，-p 单发不会。
  private orphanProbe = new Map<string, { size: number; ts: number; adopt: boolean }>();
  private orphanSkipBannerShown = false; // W-SANDBOXFIX：隔离态跳过横幅 once（60s 轮询防刷屏）

  // #275R 收编闸配套：置顶豁免集（60s 缓存的 pinned 清单读——拒收是稀疏事件，
  // 不值得每拍读盘）+ 拒收日志去重（每 id 每进程一次，防 5s 扫描刷屏）
  private pinnedExtCache: { at: number; ids: Set<string> } | null = null;
  private adoptRejectLogged = new Set<string>();
  private adoptPinnedSet(): Set<string> {
    if (!this.pinnedExtCache || Date.now() - this.pinnedExtCache.at > 60_000) {
      try {
        this.pinnedExtCache = { at: Date.now(), ids: new Set(this.mgr.pinnedSessionIds()) };
      } catch {
        this.pinnedExtCache = { at: Date.now(), ids: new Set<string>() };
      }
    }
    return this.pinnedExtCache.ids;
  }

  private scanOrphanActivity(p: string): { adopt: boolean; size: number } {
    let fd: number | undefined;
    try {
      fd = openSync(p, "r");
      const size = statSync(p).size;
      const chunk = 64 * 1024;
      const buf = Buffer.alloc(chunk + 1024);
      let carry = Buffer.alloc(0);
      let users = 0;
      let toolUse = 0;
      const reUser = /"type":\s*"user"/g;
      const reTool = /"type":\s*"tool_use"/g;
      const countIn = (text: string, limit: number, re: RegExp): number => {
        let n = 0;
        re.lastIndex = 0;
        for (let m = re.exec(text); m && m.index < limit; m = re.exec(text)) n++;
        return n;
      };
      for (let pos = 0; pos < size; ) {
        const len = readSync(fd, buf, 0, chunk, pos);
        if (len <= 0) break;
        pos += len; // 按实际读取推进（防短读跳字节）
        const isLast = pos >= size;
        const text = Buffer.concat([carry, buf.subarray(0, len)]).toString("latin1");
        const limit = isLast ? text.length : text.length - 1024;
        users += countIn(text, limit, reUser);
        toolUse += countIn(text, limit, reTool);
        carry = Buffer.from(text.slice(-1024), "latin1");
      }
      return { adopt: users >= 2 || (users >= 1 && toolUse >= 1), size };
    } catch {
      return { adopt: false, size: 0 };
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  // Relay 重启后内存里的 cli_pid 丢了，而空闲终端不会有新 hook 事件来恢复；
  // 从 hook 侧缓存文件补回（key=CLI session_id，CLI 存活期不变）
  private hydratePidsFromCache(): void {
    try {
      const cache = JSON.parse(readFileSync(this.pidCacheFile, "utf-8")) as Record<string, number>;
      for (const s of this.mgr.snapshot()) {
        if (!s.external || s.cli_pid) continue;
        const pid = cache[s.relay_session_id || s.session_id.slice(4)];
        if (pid) this.mgr.setExternalCliPid(s.session_id, pid);
      }
    } catch {}
  }

  // hook 侧 pid 缓存有不存在的窗口（hook 死亡后无人写、dataDir 换代后从未写过）——
  // 2026-09-04 下午事故：cli-pids.json 缺失 8 小时，daemon 每次重启 pid 补水无源，
  // 手机发消息被"尚未定位 CLI 进程"拒绝 2h40m。CLI 自写的 ~/.claude/sessions/<pid>.json
  //（sessionId→name）是 hook 无关的权威源：按会话 id 对上即补定位；只在会话无 pid
  // 或现有 pid 已死时才写（不覆盖活的），陈旧 sessions 文件靠 pid 存活校验兜底。
  // 补定位顺带清 historical：活 pid 即会话真实存活的证明。
  private reconcilePidsFromSessions(): void {
    try {
      const dir = process.env.CCR_SESSIONS_ROOT || path.join(homedir(), ".claude", "sessions");
      let files: string[];
      try {
        files = readdirSync(dir);
      } catch {
        return;
      }
      for (const f of files) {
        if (!f.endsWith(".json")) continue;
        const pid = Number(f.slice(0, -5));
        if (!Number.isInteger(pid) || pid <= 0) continue;
        let sid = "";
        try {
          const d = JSON.parse(readFileSync(path.join(dir, f), "utf-8")) as { sessionId?: string };
          if (typeof d.sessionId === "string" && d.sessionId) sid = d.sessionId;
        } catch {}
        if (!sid || !Bridge.pidAlive(pid)) continue;
        for (const s of this.mgr.snapshot()) {
          if (!s.external) continue;
          if (s.cli_pid && Bridge.pidAlive(s.cli_pid)) continue;
          const key = s.relay_session_id || s.session_id.slice(4);
          if (key !== sid) continue;
          this.mgr.setExternalCliPid(s.session_id, pid);
          const st = this.mgr.getExternal(s.session_id);
          if (st?.historical) {
            st.historical = false;
            this.mgr.pushExternalLog(s.session_id, "system", "已通过 CLI 会话信息恢复进程定位（自愈）");
          }
          this.mgr.emitExternalSync(s.session_id, s.updated_at); // #276 自愈帧不洗活（同 revive 口径）
        }
      }
    } catch {}
  }

  private static pidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  // ---------- #257 活进程探测（双源：注册表 + 进程表扫描）----------

  // 恢复进程 argv 的会话 id 标记：resumeSession 自身的 `--resume <sid>`（空格形）、
  // lcu 适配器的 `--resume=<sid>`（等号形）、显式 `--session-id <sid>` 三种形态；
  // sid 锚定 UUID 形状防误配，另要求命令行含 claude（防 grep/echo 类同串进程）
  private static readonly RESUME_ARG =
    /(?:^|\s)(?:--resume|--session-id)[= ]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?=\s|$)/i;

  // 进程表快照（3s 记忆化）：与引擎扫描的 5s 快照各自独立，本处只服务 #257 三消费方
  private procSnapshot(): Array<{ pid: number; command: string }> | null {
    if (Date.now() - this.procSnapAt < 3000) return this.procSnap;
    this.procSnapAt = Date.now();
    this.procSnap = captureCliProcesses();
    return this.procSnap;
  }

  // 同会话活进程探测（#257 件一核心）。源序：①内存注册表（state.cli_pid）②hook 侧
  // pid 缓存——两源在 onInjectFail 里已被清空，降级预检时自然只剩源③进程表扫描：
  // argv 带 --resume/--session-id <sid> 的活 claude 进程（注册空窗期唯一的即时源，
  // 1026 06:56 PM 分身事故的真身 15585 即此形态）。找不到 = 无证据表明会话已有活身。
  private findAliveCliProcess(sessionId: string): number | undefined {
    // sid 键口径与 reconcilePidsFromSessions/hydratePidsFromCache 对齐：relay_session_id
    // 优先、ext 前缀剥离兜底（#257-P2 复核：两处口径不一会让引擎收编会话永远配不上）
    const st = this.mgr.getExternal(sessionId);
    const sid = (st?.relay_session_id || sessionId.slice(4)).toLowerCase();
    const reg = st?.cli_pid;
    if (reg && cliHostAlive(reg)) return reg;
    try {
      const cache = JSON.parse(readFileSync(this.pidCacheFile, "utf-8")) as Record<string, number>;
      if (cache[sid] && cliHostAlive(cache[sid])) return cache[sid];
    } catch {}
    const snap = this.procSnapshot();
    if (!snap) return undefined;
    return Bridge.resumeCandidates(snap, sid.toLowerCase())[0];
  }

  // #257-F2 扫描候选选择：同 sid 多活体并存时（残留分身/用户手开第二窗），命令首
  // token 可执行名以 claude 起头的「直连真身」排前——node 包裹进程（适配器等路径
  // 含 claude 字样的宿主）与真身并存时优先直连，注入不绕道包裹层；同组内保持 ps
  // 序（老进程在前）稳定。返回按优先级排好的全部命中（留痕/观察用）。
  private static resumeCandidates(snap: Array<{ pid: number; command: string }>, wantSid: string): number[] {
    const hits: Array<{ pid: number; direct: boolean }> = [];
    for (const e of snap) {
      const m = Bridge.RESUME_ARG.exec(e.command);
      if (!m || m[1].toLowerCase() !== wantSid) continue;
      if (!/claude/i.test(e.command)) continue;
      if (!cliHostAlive(e.pid)) continue;
      const exe = (e.command.trim().split(/\s+/)[0] ?? "").split("/").pop() ?? "";
      hits.push({ pid: e.pid, direct: /^claude(-\w+)?(\.exe)?$/i.test(exe) });
    }
    if (!hits.length) return [];
    hits.sort((a, b) => Number(b.direct) - Number(a.direct)); // node 稳定排序：组内序保持
    return hits.map((h) => h.pid);
  }

  // #257 件二：进程表扫描补定位（重启后 pid 注册回读的即时源）。只补「无 pid 或
  // pid 已死」的既有会话（不覆盖活定位——与 reconcilePidsFromSessions 同纪律），
  // 因此对隔离沙盒（合成 sid）天然无交叉：扫到也配不上任何会话。命中即注册并留痕。
  private reconcilePidsFromProcesses(): void {
    const snap = this.procSnapshot();
    if (!snap) return;
    const bySid = new Map<string, number[]>();
    for (const e of snap) {
      const m = Bridge.RESUME_ARG.exec(e.command);
      if (!m || !/claude/i.test(e.command)) continue;
      const sid = m[1].toLowerCase();
      if (!bySid.has(sid)) bySid.set(sid, []);
    }
    // #276：原「bySid 空即早退」会把 cwd 兜底段一并吞掉——机器上无 --resume 形态
    // 进程时（纯交互式 CLI 场景）第二段永远不跑。改为条件分派+认领集传递
    const claimed = new Set<number>();
    if (bySid.size) {
      for (const s of this.mgr.snapshot()) {
        if (!s.external) continue;
        if (s.cli_pid && cliHostAlive(s.cli_pid)) continue; // 活定位不覆盖
        const key = (s.relay_session_id || s.session_id.slice(4)).toLowerCase();
        if (!bySid.has(key)) continue;
        const pids = Bridge.resumeCandidates(snap, key);
        const pid = pids[0];
        if (!pid) continue;
        if (s.cli_pid === pid) continue; // P2 复核：定位已在位（首查 ps 瞬时失败二查通过的抖动）不重复留痕/下发
        this.mgr.setExternalCliPid(s.session_id, pid);
        const st = this.mgr.getExternal(s.session_id);
        if (st?.historical && !st.idle_archived) {
          st.historical = false; // 活 pid 即会话真实存活的证明（#50 刻意沉底不翻案）
        }
        this.mgr.pushExternalLog(s.session_id, "system", `已通过进程扫描恢复定位（pid ${pid}${pids.length > 1 ? `，同会话候选 ${pids.length} 个` : ""}）——重启注册空窗自愈，无需等待进程上报`);
        this.mgr.emitExternalSync(s.session_id, s.updated_at); // #276 自愈帧不洗活（同 revive 口径）
        claimed.add(pid);
      }
    }
    this.reconcilePidsFromCwd(snap, claimed);
  }

  // #276 件一：cwd 兜底定位——argv 无会话 id 形态的活 CLI（用户手敲 claude /
  // claude --continue 等）在 relay 重启后 pid 四源全空（hook 空闲不来、cli-pids.json
  // 无注册、~/.claude/sessions 仅桥接形态写、argv 无 sid 扫不上），DONE 卡悬空直到
  // 用户敲下一条命令（1026 rea 实锤：boot 后 293 分钟无人接管，PM 候选池同期判它
  // 出局）。本段用「进程 cwd === 卡 cwd」配位：五重防误配——词级 claude 匹配（路径
  // 撞名不进）、cwd 归一精确相等、唯一候选才配（同 cwd 多 CLI 不猜）、活 pid 校验、
  // sid 段已认领/他卡已持有的 pid 不抢。死进程天然不配（pidAlive 前置）。
  private static readonly CLAUDE_CMD_WORD = /(?:^|\s|\/)claude(?:\.exe)?(?:\s|$)/i;

  private reconcilePidsFromCwd(snap: Array<{ pid: number; command: string }>, claimed: Set<number>): void {
    // 他卡已持有的活 pid（一进程一身份；compact 换代归档语义靠这个不破）
    const held = new Set<number>();
    // #276 双向唯一（卡侧）：待配卡按 cwd 分组——同 cwd 多张待配卡（旧回合死卡+
    // 新会话活卡并存）无法判定谁是真身，该 cwd 整组不配（与进程侧多候选同款
    // 「歧义不猜」纪律；单向唯一会把活进程错配给先遍历到的死卡）
    const pendingByCwd = new Map<string, number>();
    const norm = (p: string) => p.replace(/[\\/]+$/, "").toLowerCase();
    const all = this.mgr.snapshot();
    for (const s of all) {
      if (s.external && s.cli_pid && cliHostAlive(s.cli_pid)) held.add(s.cli_pid);
    }
    for (const s of all) {
      if (!s.external) continue;
      if (s.cli_pid && cliHostAlive(s.cli_pid)) continue; // 活定位不覆盖（与 sid 段同口径）
      const cardCwd = s.cwd ? norm(s.cwd) : "";
      if (!cardCwd) continue;
      pendingByCwd.set(cardCwd, (pendingByCwd.get(cardCwd) ?? 0) + 1);
    }
    // cwd 惰性解析（lsof 每 pid 一次，多卡共享缓存）
    const cwdByPid = new Map<number, string | undefined>();
    for (const s of all) {
      if (!s.external) continue;
      if (s.cli_pid && cliHostAlive(s.cli_pid)) continue; // 活定位不覆盖（与 sid 段同口径）
      const cardCwd = s.cwd ? norm(s.cwd) : "";
      if (!cardCwd) continue;
      if ((pendingByCwd.get(cardCwd) ?? 0) > 1) continue; // 卡侧歧义：整组不猜
      let hit: number | undefined;
      let ambiguity = false;
      for (const e of snap) {
        if (!Bridge.CLAUDE_CMD_WORD.test(e.command)) continue;
        if (claimed.has(e.pid) || held.has(e.pid)) continue;
        if (!Bridge.pidAlive(e.pid)) continue;
        let pcwd = cwdByPid.get(e.pid);
        if (pcwd === undefined && !cwdByPid.has(e.pid)) {
          pcwd = processCwd(e.pid);
          cwdByPid.set(e.pid, pcwd);
        }
        if (pcwd && norm(pcwd) === cardCwd) {
          if (hit !== undefined) { ambiguity = true; break; }
          hit = e.pid;
        }
      }
      if (hit === undefined || ambiguity) continue; // 零候选=无进程证据；多候选=不猜
      this.mgr.setExternalCliPid(s.session_id, hit);
      const st = this.mgr.getExternal(s.session_id);
      if (st?.historical && !st.idle_archived) {
        st.historical = false; // 活 pid 即会话真实存活的证明（与 sid 段同款语义）
      }
      this.mgr.pushExternalLog(s.session_id, "system", `已通过 cwd 匹配恢复定位（pid ${hit}）——argv 无会话标记形态的活终端自愈，无需等待 hook 上报`);
      this.mgr.emitExternalSync(s.session_id, s.updated_at); // #276 自愈帧不洗活（同 revive 口径）
    }
  }

  async handleEvent(ev: BridgeEvent): Promise<BridgeDecision> {
    // 测试沙箱事件直接放行不建档：relay 自测（test:sessions 等）的 SDK 子进程会加载
    // 全局 hook 把事件发给生产 relay，不拦就以真实会话身份混进手机列表（#269；
    // 孤儿收养侧 adoptOrphans 另有同款护栏，两路都堵才断根）
    if (isSandboxCwd(ev.cwd)) return { decision: "pass" }; // #275S 判定收口 isSandboxCwd（+TMPDIR/临时目录族）
    // DEV-254 收纳来源闸①（hook 桥接口）：按 client_hint 分类（R1：未知/无签号一律
    // 归 CLI，宁漏关不误伤）——第三方且 collectClientSessions=false / CLI 且
    // collectCliSessions=false → 整会话不建卡不记事件（连 PreToolUse 审批请求也不进：
    // orca/multica 自有审批面）。入口早退与沙盒护栏同款形态：不进 noHookIds/lastHookAt
    // 等任何台账，events.ndjson 零行（IO/噪音节省即设计动机）；开关翻开后续事件
    // 照常进（ensureExternal 存在分支恢复，存量卡无感续跑）
    {
      const src = classifyClientHint(ev.client_hint);
      if (!shouldCollectExternalSession(src, readPluginConfig())) return { decision: "pass" };
    }
    // hook 事件到达即证明该会话有 hook：从无 hook 疑似名单除名（回合首条转录写入
    // 早于 UserPromptSubmit POST 到达的竞态窗口里可能被 5s tick 误登记，长工具
    // 静默期会被 sweepNoHookIdle 误判回合结束）
    this.noHookIds.delete(this.extId(ev));
    this.lastHookAt.set(this.extId(ev), Date.now());
    // hookloop 刀2 解冻条件①：hook 活了=循环前提消失，清乒乓台账（判死↔接管对不再记账）
    this.hookLoopPairs.delete(this.extId(ev));
    this.hookLoopFrozenAt.delete(this.extId(ev));
    this.pendingDeathAt.delete(this.extId(ev)); // hookloop R2-P2-2：三账齐清——漏 pendingDeathAt 会让合法恢复后的下一次判死与陈旧翻活误配对
    const decision = await this.dispatch(ev);
    // 分发后捕获：新会话的首个事件（UserPromptSubmit/PreToolUse）在 handler 内才 ensureExternal
    if (ev.cli_pid && ev.cli_pid > 0) {
      const id = this.extId(ev);
      // #113（2026-10-15）防陈旧回退：hook 侧 pid 缓存对 resume 会话（`claude
      // --resume <id>` 复用同 session_id 换新进程）会长期命中已死旧 pid。记录中的
      // pid 仍活而事件 pid 已死 = 陈旧回报，拒绝采信（保留活 pid）——否则 3s 死亡
      // 扫描立刻误报「CLI 进程已退出」，且 60s 补定位刚修好就被下一条 hook 事件
      // 毒回，形成误报拉锯（生产 ext-29ab 单会话 4 小时 102 连报实锤）。反方向
      //（事件 pid 活、记录 pid 死/无）= resume 换代，正常采纳。pid 相同（绝大多数
      // 事件）时短路，零探测零开销
      const prev = this.mgr.getExternal(id);
      const stalePidReport = !!prev?.cli_pid && prev.cli_pid !== ev.cli_pid
        && cliHostAlive(prev.cli_pid) && !cliHostAlive(ev.cli_pid);
      // W-SESSIONMUTEX（孪生暴露面）：两活=孪生实锤——记录 pid 活**且**事件 pid 也活
      //（同 sid 两个进程都在发事件/工作）。原逻辑只拦「记录活/事件死」的陈旧回退，
      // 「两活」静默采新=双跑不可见（撞车三部曲共通盲区）。此处不杀不断（谁是正主
      // 归 PM/用户裁决）——审计+告警回流，CLI 侧不静默双跑。
      if (!stalePidReport && prev?.cli_pid && prev.cli_pid !== ev.cli_pid
        && cliHostAlive(prev.cli_pid) && cliHostAlive(ev.cli_pid)) {
        try {
          // W-SESSIONMUTEX R1 P2-1：限频——同 pid 对只记首条+计数（通知面 stableKey
          // 收敛单卡不增面；审计面此前按事件粒度增账）。每 100 条刷一行存续行，
          // 新 pid 对重记首条。
          const rec = this.twinAuditPairs.get(id);
          if (rec && rec.prev === prev.cli_pid && rec.ev === ev.cli_pid) {
            rec.count += 1;
            if (rec.count % 100 === 0) {
              this.mgr.emitChainAudit("session-twin-detected", `${id.slice(0, 16)} 孪生持续：pid 对 ${prev.cli_pid}×${ev.cli_pid} 已吸收 ${rec.count} 条事件（W-SESSIONMUTEX 限频刷新，待裁决）`);
            }
          } else {
            this.twinAuditPairs.set(id, { prev: prev.cli_pid, ev: ev.cli_pid, count: 1 });
            this.mgr.emitChainAudit("session-twin-detected", `${id.slice(0, 16)} 孪生实锤：记录 pid ${prev.cli_pid} 活 × 事件 pid ${ev.cli_pid} 活——两进程并行工作（W-SESSIONMUTEX，待裁决不自动处置）`);
            this.mgr.notifyLeaderSystem(`[孪生实例] ${id.slice(0, 12)} 检测到两个活进程（pid ${prev.cli_pid} + ${ev.cli_pid}）同 sid 并行——请裁决正主（杀其一/显式接管）；relay 侧已拒新拉起（W-SESSIONMUTEX）`);
          }
        } catch { /* 暴露面尽力而为 */ }
      }
      if (!stalePidReport) {
        // #50（2026-09-11 用户实测）compact 换代归档：CLI /compact 后续接会开新
        // session_id（进程不变、无 SessionEnd），旧 ext 会话永久残留——同一台
        // CLI 在手机/桌面显示成两个会话（「CC-watch-ba」+「0.4.3 memory 恢复点
        // 接力」实录）。同 cli_pid 的其他 ext 会话 = 换代前旧身，立即归档收尾
        //（陈旧 pid 被拒绝时连带跳过：死 pid 不构成换代信号）
        for (const s of this.mgr.snapshot()) {
          if (!s.external || s.session_id === id || s.cli_pid !== ev.cli_pid) continue;
          this.streamDeltaStop(s.session_id); this.mgr.finishExternal(s.session_id, "completed", 0);
          const old = this.mgr.getExternal(s.session_id);
          if (old) old.historical = true; // 旧端仅可查看语义 + #32 离线降权视觉
          this.mgr.pushExternalLog(s.session_id, "system", "上下文已压缩，续接为新会话（本条目归档）");
        }
        this.mgr.setExternalCliPid(id, ev.cli_pid);
      }
      // W-INJECT：pid 重定位/刷新即清「等待定位」一次性标记；有落盘排队且状态可注入
      // 时直接触发重投（重启回种 → hook 重连 → 自动补发的闭环口）。陈旧 pid 被拒时
      // 照常执行：记录 pid 已验活，排队投递通路有效
      this.noPidNote.delete(id);
      if ((this.inputQueue.get(id)?.length ?? 0) > 0 && !this.flushing.has(id)) {
        const qst = this.mgr.getExternal(id);
        if (qst && (qst.status === "DONE" || qst.status === "WORKING" || qst.status === "ERROR")) void this.flushQueue(id);
      }
    }
    // #276 件二：工具事件活跃 = 回合进行铁证。DONE 挂死出现在「半接管」窗口——relay
    // 重启错过回合首事件（UserPromptSubmit 翻 WORKING 的唯一入口在 onPrompt），回合
    // 跨重启长跑时 hook 工具帧照常到达而状态停在回放残态 DONE（1026 passcomb 实锤：
    // boot 后 419 分钟无一条 SESSION_UPDATED，工具/转录帧一直在推——转录兜底掩盖
    // 断管）。PreToolUse/PostToolUse 只在回合内发生，Stop/SessionEnd 权威收尾兜底
    // 回翻，伪翻面为零；historical 卡不在此翻（idle 刻意沉底纪律归 #50 链）
    if (ev.event === "PreToolUse" || ev.event === "PostToolUse") {
      const tid = this.extId(ev);
      const tst = this.mgr.getExternal(tid);
      if (tst && tst.status === "DONE" && !tst.historical) {
        this.mgr.setExternalStatus(tid, "WORKING", "工具活动进行中（接续半接管窗口）");
      }
    }
    if (ev.transcript_path) {
      this.transcriptPaths.set(this.extId(ev), ev.transcript_path);
      this.ensureQueuePoll();
      // #361 任务清单时效：TodoWrite/Task 系列 PostToolUse 到达即读转录增量
      //（含 taskOps 解析→setTodos），不等 5s 轮询节拍
      if (ev.event === "PostToolUse" && /^(TodoWrite|TaskCreate|TaskUpdate)$/.test(ev.tool_name ?? "")) {
        this.pushAssistantTexts(this.extId(ev), ev.transcript_path);
      }
    }
    // W-DUTYBACKOFF-R2 件③：external 值守回合结束边沿——①立即读转录增量（回合尾
    // assistant 行（含 DUTY_RECEIPT）此刻在盘，不等 5s 轮询——消费及时性+观测窗
    // 起算前先追平）②起 DUTY_RECEIPT 观测窗（duty PM 的 Stop；窗尽仍无有效消费→
    // duty-receipt-missing 审计——断链可见不惩罚）。
    if (ev.event === "Stop") {
      try {
        if (ev.transcript_path) this.pushAssistantTexts(this.extId(ev), ev.transcript_path);
        this.mgr.noteExternalDutyTurnEnd(this.extId(ev));
      } catch { /* 观测尽力而为 */ }
    }
    this.correctEscMark(this.extId(ev), ev);
    // #363 任何新事件都意味着压缩已结束（压缩后继续回合 → 新 prompt/工具事件）；
    // PreCompact 自身是置位事件不清
    if (ev.event !== "PreCompact") this.mgr.setExternalCompacting(this.extId(ev), false);
    return decision;
  }

  // Esc 乐观置 DONE 的自我纠正：Esc 打断不触发 Stop hook，置 DONE 后若仍有工具活动，
  // 说明打断没真生效 → 翻回 WORKING；回合自然翻篇（新 prompt/Stop/SessionEnd）则撤销标记
  private correctEscMark(id: string, ev: BridgeEvent): void {
    const marked = this.escMarkedAt.get(id);
    if (marked === undefined) return;
    if (!this.mgr.getExternal(id)) {
      this.escMarkedAt.delete(id);
      return;
    }
    if (ev.event === "PreToolUse") {
      // 新工具又开跑了：打断未生效（dispatch 已置 WORKING/WAITING，DONE 时补翻）
      if (this.mgr.getExternal(id)?.status === "DONE") {
        this.mgr.setExternalStatus(id, "WORKING", "打断未生效，恢复运行中");
      }
      this.mgr.pushExternalLog(id, "system", "打断未生效，恢复运行中");
      this.escMarkedAt.delete(id);
      return;
    }
    if (ev.event === "PostToolUse") {
      // ≤3s 的视为被打断回合的收尾事件：忽略且不删标记
      if (Date.now() - marked <= 3000) return;
      if (this.mgr.getExternal(id)?.status === "DONE") {
        this.mgr.setExternalStatus(id, "WORKING", "打断未生效，恢复运行中");
        this.mgr.pushExternalLog(id, "system", "打断未生效，恢复运行中");
      }
      this.escMarkedAt.delete(id);
      return;
    }
    if (ev.event === "UserPromptSubmit" || ev.event === "Stop" || ev.event === "SessionEnd") {
      this.escMarkedAt.delete(id); // 回合已自然翻篇
    }
  }

  // 5s 轮询 transcript：PC 端敲字排队（queue-operation enqueue）发生在任意时刻，
  // 只靠 hook 触发的增量读会有长工具调用期间的盲区；同一节拍顺带跑子 Agent TTL 清理
  // 与排队消息滞留看门狗
  private ensureQueuePoll(): void {
    if (this.queuePollTimer) return;
    this.queuePollTimer = setInterval(() => {
      if (this.transcriptPaths.size > 60) {
        // 只清已不存在的会话；全清会误伤长工具调用期间（无新 hook 事件）的活会话
        for (const id of [...this.transcriptPaths.keys()]) {
          if (!this.mgr.getExternal(id)) this.transcriptPaths.delete(id);
        }
        if (this.transcriptPaths.size > 120) this.transcriptPaths.clear(); // 兜底硬上限
      }
      for (const [id, p] of this.transcriptPaths) this.pushAssistantTexts(id, p);
      void this.pollTerminalLines();
      this.pollCliStatus();
      this.sweepNoHookIdle();
      this.sweepWorkingIdle();
      this.sweepSubagents();
      this.pollSubagentActivity();
      this.sweepStuckInputs();
    }, 3000); // 5s→3s（2026-09-17 用户反馈转轮行仍偏慢）：转轮行秒数每秒都在变，
    // 采样节奏就是用户可见的刷新率；3s 主循 + 2.5s 会话节流 ≈ 2.5~3s 级刷新
    this.queuePollTimer.unref();
  }

  // 终端实时状态行（2026-09-16 用户需求）：CLI 转轮文案（"✻ Crunched for 34s ●
  // Agent … finished · Proofing… (9s · ↓ 1.5k tokens)"）不写入状态文件（只有
  // busy/idle），唯一来源是终端屏幕本身——复用滞留验证的屏幕捕获（Windows
  // inject --peek / macOS Terminal contents），取底部转轮行刷新 action_summary。
  // 两者读的都是内存文本缓冲——窗口最小化/遮挡不影响（2026-09-16 澄清：最小化
  // 顾虑不成立）；仅 tmux/分离会话等非常规宿主抓不到，此时静默回退旧摘要。
  // WORKING 且有 cli_pid 的外部会话按主循 3s + 每源 2.5s 节流采样（2026-09-17 调优：
  // 5s 主循时用户实测转轮行秒数 5 秒一跳仍嫌慢）；文本变化才下发，
  // hook 工具事件一来即被权威摘要覆盖（事件间隙的实时性补位）
  private cliStatusAt = new Map<string, number>();

  // CLI 状态文件驱动外部会话状态（2026-09-16 用户实测"CLI 已空闲 10 分钟、软件
  // 还显示工作中"）：公司机等无 hook 直读通道的会话，CLI 自报状态是最权威信号。
  // busy → WORKING（自愈误 DONE）；idle 且转录/hook 静默 >20s（防工具间隙抖动）→
  // completed。WAITING/审批挂起不动（等待审批时 CLI 可能报 idle）
  private pollCliStatus(): void {
    const now = Date.now();
    for (const s of this.mgr.snapshot()) {
      if (!s.external || !s.cli_pid || s.historical) continue;
      if (s.status !== "WORKING" && s.status !== "DONE" && s.status !== "ERROR") continue;
      if ((s.pending_inputs?.length ?? 0) > 0) continue; // 审批挂起中不动（等待审批时 CLI 可能报 idle）
      if (now - (this.cliStatusAt.get(s.session_id) ?? 0) < 5_000) continue;
      this.cliStatusAt.set(s.session_id, now);
      const st = cliSessionStatus(s.cli_pid);
      if (!st && now - (this.lastGrow.get(s.session_id) ?? 0) > 30_000) continue; // 无状态文件信号且转录不增：不判
      try {
        // #276②（第5轮打回）：busy 判定加 lastGrow 第二源——CLI 状态文件对部分形态
        //（老 CLI 不写/恢复进程路径漂移/存量会话 hook 死链的环境层修复不热载）恒
        // null/盲，单源下「转录在长+进程活」的 external 会话永不翻活（生产 pm 案：
        // 活进程+帧在打恒 DONE）。转录 30s 内增长=活跃铁证，与状态文件 busy 等价
        // cliflap R2-P2-1（B 审攻点3）：busy 子句同受新鲜度约束——cliSessionStatus 裸读
        // ~/.claude/sessions/<pid>.json 无新鲜度校验，CLI mid-turn 被杀文件卡 busy→真死
        // 会话被无条件翻回 WORKING→滞回带满重报→稳态每 5min 一对消息无限循环（含对死
        // 进程假播报「恢复运行（状态文件）」）。与实干守卫同窗 300s：busy 文件只在转录
        // 近期真长过的会话上可信（状态文件可能陈旧无时钟，转录增长账是唯一带时钟证据）。
        const busyFresh = st === "busy" && now - (this.lastGrow.get(s.session_id) ?? 0) <= 300_000;
        if (busyFresh || (st !== "idle" && st !== "busy" && now - (this.lastGrow.get(s.session_id) ?? 0) <= 30_000)) {
          if (s.status !== "WORKING") {
            this.mgr.setExternalStatus(s.session_id, "WORKING", st === "busy" ? (s.action_summary || "CLI 运行中") : "转录增长中（进程运行）");
            // cliflap 根修③：恢复播报限频——乒乓放大器面。状态照翻（真活必须翻），
            // 但 system 播报 5min 带内只发一次：旧形态 deadSweep 误报→翻回→再误报
            // 每轮两条刷屏（1103 实锤分钟级十数轮）；带内重复翻回静默处理。
            const lastResume = this.resumeAnnouncedAt.get(s.session_id) ?? 0;
            if (now - lastResume > 300_000) {
              if (this.resumeAnnouncedAt.size > 200) this.resumeAnnouncedAt.clear(); // R2-P2-2：会话量上限兜底（lastGrow/lastHookAt 同纪律）
              this.resumeAnnouncedAt.set(s.session_id, now);
              this.mgr.pushExternalLog(s.session_id, "system", st === "busy" ? "CLI 状态恢复运行（状态文件）" : "CLI 状态恢复运行（转录增长判定）");
            }
          }
        } else if (st === "idle") {
          // #276②（决定性线索③断点）：quiet 分母加卡既有 updated_at 做基线锚——
          // 重启后 lastHookAt/lastGrow 是空 Map（内存态），quiet=now-0 巨大 → boot 后
          // 首轮 tick 就把回放恢复的 WORKING 全部误杀成 DONE（用户实测「重启后不恢
          // 复、发消息才恢复」的帧驱动断点）。锚住回放末帧时刻：重启后静默窗内不回落，
          // 有真观测（hook 帧/转录增长记账）后才按 20s 判静默
          const quiet = now - Math.max(
            this.lastGrow.get(s.session_id) ?? 0,
            this.lastHookAt.get(s.session_id) ?? 0,
            s.updated_at ?? 0,
          );
          if (s.status === "WORKING" && quiet > 20_000) {
            const turn = this.turnStart.get(s.session_id) ?? s.started_at;
            this.streamDeltaStop(s.session_id); this.mgr.finishExternal(s.session_id, "completed", now - turn, now - quiet); // #144 完成时刻=最后转录/hook 活动，非判定时刻
          }
        }
      } catch {}
    }
  }

  private termLine = new Map<string, string>();
  private termCapAt = new Map<string, number>();
  private titleScanned = new Set<string>();
  private pollTerminalLineBusy = false;
  // 转录标题扫描（cc-light 借鉴）：custom-title（用户 /rename）> ai-title（CLI 自动
  // 任务标题=终端标签名）——免 GLM 配额、与终端所见一致。头 48KB + 尾 48KB 两窗扫描
  //（96KB 缓冲前半留头、后半让尾窗覆写；标题多在会话前段，长会话后期任务切换的
  // 新标题在尾部），取文件序最新一条。#212 W-SESSLABEL：解析换 session-title 纯函数
  //（utf8 行扫 + 类型词预过滤）——中段标题由 pushAssistantTexts 增量链跟随，两窗兜底。
  private scanTranscriptTitles(p: string): { custom?: string; ai?: string } {
    try {
      const size = statSync(p).size;
      const buf = Buffer.alloc(Math.min(size, 96 * 1024));
      const fd = openSync(p, "r");
      try {
        readSync(fd, buf, 0, buf.length, 0);
        // 尾窗：offset/length 都按缓冲后半（49152）算，position 取文件末 48KB——
        // 旧写法 length 传「文件剩余量」，size>147456 必抛 ERR_OUT_OF_RANGE 被
        // 上层吞掉（长转录尾窗恒失效）；96K-144K 区间不抛但覆写头窗后半丢头区标题
        if (size > buf.length) readSync(fd, buf, buf.length / 2, buf.length / 2, size - buf.length / 2);
      } catch {}
      finally { try { closeSync(fd); } catch {} }
      // utf8 直读行扫：窗口边界截半行 parse 失败跳过（本就不完整行）；中文标题不再
      // 依赖 latin1 字节视图还原（端边对账→ç«¯è¾¹乱码教训留在测试断言里）
      return scanTitleText(buf.toString("utf-8"));
    } catch { return {}; }
  }

  // 标题回写：不锁 title_locked（CLI 会随任务切换更新标题，保持跟随）；用户后续
  // 在 App 改名仍走 titleOverrides 最高优先。#212 W-SESSLABEL 改造：
  //   ① 值变才回写（sessionTitles 记忆——增量链每批扫到同一段标题行不再重复 emit）；
  //   ② 命中即置 named（CC 自带标题到手，抑制 requestSmartTitle GLM 生成链，
  //      同时 onPrompt 首升级路径保留标题不被 deriveTitle 覆盖）；
  //   ③ transcriptPaths 缺失（relay 重启内存丢/hook 未上报窗口）时按 cwd 编码目录
  //      零依赖定位兜底（session-title.resolveSessionTitleFile）。
  private sessionTitles = new Map<string, string>();

  private maybeApplyTranscriptTitle(id: string, t: string | undefined): void {
    const title = t?.trim().slice(0, 120);
    if (!title) return;
    if (this.sessionTitles.get(id) === title) return;
    this.sessionTitles.set(id, title);
    const st = this.mgr.getExternal(id);
    if (!st || st.title_locked) return;
    this.named.add(id);
    if (st.title !== title) this.mgr.setExternalTitle(id, title);
  }

  // 全量两窗扫描兜底（titleScanned 每会话一次）：增量链（pushAssistantTexts）覆盖
  // 后续刷新；冷启动接入的既有会话标题水合在这里。
  private applyTranscriptTitle(id: string, p?: string): void {
    if (this.titleScanned.has(id)) return;
    const st = this.mgr.getExternal(id);
    if (!st || st.title_locked) { this.titleScanned.add(id); return; }
    const p2 = p ?? this.transcriptPaths.get(id) ?? this.locateTranscriptByCwd(st);
    if (!p2) { this.titleScanned.add(id); return; }
    const { custom, ai } = this.scanTranscriptTitles(p2);
    this.maybeApplyTranscriptTitle(id, custom || ai);
    this.titleScanned.add(id);
  }

  // transcriptPaths 未挂时的零依赖定位：cwd 编码目录 + sessionId 直查，miss 扫该
  // 目录 mtime 最新。.tmp- 段 cwd（titlegen 子会话/测试沙箱）不定位（同孤儿扫描口径）。
  // 文件名 = CLI 会话 uuid（relay_session_id；ext id 是 "ext-" 前缀包装，须剥壳）
  private locateTranscriptByCwd(st: { cwd?: string; session_id: string; relay_session_id?: string }): string | null {
    if (!st.cwd) return null;
    if (isSandboxCwd(st.cwd)) return null;
    const sid = st.relay_session_id || st.session_id.replace(/^ext-/, "");
    return resolveSessionTitleFile({ cwd: st.cwd, sessionId: sid });
  }

  private async pollTerminalLines(): Promise<void> {
    if (this.pollTerminalLineBusy) return;
    // 测试环境关门：45f 段对控制台 peek 计数断言，后台采集器会多出真实 peek 干扰
    if (process.env.CCR_NO_TERM_LINE === "1") return;
    this.pollTerminalLineBusy = true;
    try {
      const now = Date.now();
      for (const s of this.mgr.snapshot()) {
        if (!s.external || s.status !== "WORKING" || !s.cli_pid) continue;
        if (this.pending.has(s.session_id)) continue; // 审批横幅优先展示
        // 转录标题扫描（cc-light 借鉴）：custom-title（用户 /rename）> ai-title（CLI 自动
        // 任务标题=终端标签名）——免 GLM 配额、与终端所见一致；全量两窗扫每会话一次
        //（titleScanned），此后标题刷新由 pushAssistantTexts 增量链跟随（#212 W-SESSLABEL）
        if (!this.titleScanned.has(s.session_id)) {
          this.applyTranscriptTitle(s.session_id);
        }
        if (now - (this.termCapAt.get(s.session_id) ?? 0) < 2_500) continue;
        this.termCapAt.set(s.session_id, now);
        try {
          const rows = await captureConsoleBottom(s.cli_pid, 14);
          if (!rows || !rows.length) continue;
          // 转轮行启发式：底部向上找含 CLI 转轮动词符号或以 … 收尾的非输入行
          let line = "";
          for (let i = rows.length - 1; i >= 0; i--) {
            const t = rows[i].trim();
            if (t.length < 12 || t.includes("❯")) continue;
            // 必须含 CLI 转轮符号：通用 "Processing…" 行会混入（2026-09-16 实测），
            // 且星符号在 relay 侧剥离，客户端动画星成为唯一指示不重复
            if (/[✻✳✶✦✿✽]/.test(t)) {
              // 行首 CLI 装饰性转轮星剥掉：客户端状态行自带动画星（LiveStatusLine/
              // conn-dots），双星重复且工具摘要行无星不统一（2026-09-16 用户反馈）
              line = t.replace(/^[✻✳✶✦✿✽●]\s*/u, "");
              break;
            }
          }
          if (!line || line === this.termLine.get(s.session_id)) continue;
          this.termLine.set(s.session_id, line);
          // \u200B 零宽前缀=「终端实时行」标记：客户端识别后隐藏自家计时/走秒
          //（转轮行自带活动时长与 ↓token，再叠客户端计时就是重复——2026-09-16 用户反馈）
          this.mgr.setExternalStatus(s.session_id, "WORKING", "\u200B" + truncate(line, 120));
        } catch {}
      }
    } finally {
      this.pollTerminalLineBusy = false;
    }
  }

  // 无 hook 会话的回合结束：无 Stop 事件可依赖。纯文本收尾（turnShape="end"）静默
  // 超过阈值即视作结束（状态回落 + flush 排队消息）；其余形态（工具执行中/下一条
  // 生成中）给 10 分钟长窗——转录整条落盘，纯思考空窗可达分钟级，短窗必误判回落
  //（封顶防 Esc 打断/进程死亡后再无写入的永久卡 WORKING）
  private sweepNoHookIdle(): void {
    if (!this.noHookIds.size) return;
    const idleMs = Number(process.env.CCR_NOHOOK_IDLE_MS) > 0 ? Number(process.env.CCR_NOHOOK_IDLE_MS) : 90_000;
    const now = Date.now();
    for (const id of [...this.noHookIds]) {
      const st = this.mgr.getExternal(id);
      if (!st) {
        this.noHookIds.delete(id);
        this.lastGrow.delete(id);
        this.turnStart.delete(id);
        this.turnShape.delete(id);
        continue;
      }
      if (st.status !== "WORKING" || st.compacting || this.pending.has(id)) continue;
      const last = this.lastGrow.get(id) ?? 0;
      const shape = this.turnShape.get(id) ?? "gen";
      if (!last || now - last <= (shape === "end" ? idleMs : 600_000)) continue;
      this.noHookIds.delete(id);
      const turn = this.turnStart.get(id) ?? st.started_at;
      this.turnStart.delete(id);
      this.mgr.finishExternal(id, "completed", Date.now() - turn, last); // #144 完成时刻=最后转录增长，非判定时刻
      // hookloop R2-P2-4（第四对预防·B 审治本铁律）：无 hook 会话判死 ↔ reviveOnHydrate
      // 翻活（转录轮转=两侧都触发）——本侧原无记账无限频，刷屏速率上限反高于第三对。
      // 补记账+限频（与 :1697 第三对同构；guard 不加——无 hook 会话无 pid 权威活证，
      // 静默窗本身就是该形态唯一判据）。
      this.noteLoopEvent(id, "death");
      const nhGate = this.sysRateGate(id, "nohook-dead");
      if (!nhGate.limited) this.mgr.pushExternalLog(id, "system", `转录静默，回合视作结束（无 hook 会话）${nhGate.prior > 0 ? `（前带已播 ${nhGate.prior} 次——限频）` : ""}`);
      if ((this.inputQueue.get(id)?.length ?? 0) > 0) void this.flushQueue(id);
    }
  }

  // #211 空闲兜底：hook 上报链路整体失联（403/桥配置失配/relay 换 token）时 Stop
  // 永远到不了，WORKING 外部会话永久卡死。有 hook 会话（不在 noHookIds）以
  // "转录增长 + hook 事件"双时钟判空闲：两时钟均静默超过 shape 档上限（end=90s /
  // 其余 10min，与 sweepNoHookIdle 同参）即视作回合完成。误判可自愈——真在跑的
  // 长工具下一事件到达即翻回 WORKING；不兜底则是永久假 WORKING（更糟）。
  private sweepWorkingIdle(): void {
    const idleMs = Number(process.env.CCR_NOHOOK_IDLE_MS) > 0 ? Number(process.env.CCR_NOHOOK_IDLE_MS) : 90_000;
    // 进程存活硬信号清扫开关（生产默认开；测试假 pid 世界在文件顶部整体关掉，46 段局部开）
    const deadSweepOn = process.env.CCR_DEAD_SWEEP !== "0";
    const now = Date.now();
    if (this.lastHookAt.size > 200) this.lastHookAt.clear(); // 会话量上限兜底（与 lastGrow 同口径）
    for (const s of this.mgr.snapshot()) {
      if (!s.external || s.status !== "WORKING") continue;
      const id = s.session_id;
      // #144：真实最后活动起点——dead 分支也用它收殓时刻戳，先算（重启回放后
      // lastGrow/lastHookAt 为空，回退到回放态 updated_at = 最后落盘事件 ts，
      // 正是僵尸的真实死亡时刻；判定时刻 now 只影响"何时发现"，不能当活跃时刻）
      const idleSince = Math.max(
        this.lastGrow.get(id) ?? 0,
        this.lastHookAt.get(id) ?? 0,
        s.updated_at ?? 0,
      );
      // 进程存活硬信号：cli_pid 已不是 CLI 宿主 → 异常断开（无 SessionEnd 的死亡：
      // 死机/重启/崩溃；主动退出走 SessionEnd → 卡片已同步清除，到不了这里）。
      // 不等静默窗口、不受 updated_at 刷新干扰（手机反复发消息会把 idleSince 一直
      // 推新，纯静默判定对僵尸会话失效——#114 遗留面）。卡片保留（done_reason=
      // disconnected），客户端发消息可触发服务端 claude --resume 恢复。
      if (deadSweepOn && s.cli_pid && !cliHostAlive(s.cli_pid)) {
        // cliflap（1103 用户实锤 P0·乒乓根修①）：实干守卫——转录 5min 内增长=有进程
        // 正在写文件，「pid 查无」必是陈旧 pid（CLI 换代后 hook 失联未重定位 cli_pid：
        // resume 新窗口新进程，旧 pid 死但转录链真活）。信号冲突时转录增长是更硬的
        // 活体证据：跳过判退（会话照常走静默窗判定），仅首拍留痕审计防陈 pid 静默漂移。
        const growAt = this.lastGrow.get(id) ?? 0;
        if (growAt && now - growAt <= 300_000) {
          const lastNote = this.deadGrowNoteAt.get(id) ?? 0;
          if (now - lastNote > 300_000) {
            if (this.deadGrowNoteAt.size > 200) this.deadGrowNoteAt.clear(); // R2-P2-2：会话量上限兜底（lastGrow 同纪律）
            this.deadGrowNoteAt.set(id, now);
            console.log(`[bridge] dead-sweep 跳过：sid=${id.slice(0, 12)} 转录 ${Math.round((now - growAt) / 1000)}s 前仍在增长而 pid 查无（陈旧 pid 判定——cliflap 守卫），会话保留 WORKING`);
          }
          continue;
        }
        // cliflap 根修②：退出滞回带——真死只报一次。状态翻 disconnected 后本循环
        // 不再进（仅扫 WORKING），但 pollCliStatus 可能翻回（残留增长/竞速窗）——带内
        // 二次到达不重报不重翻，安静收殓。
        const lastDead = this.deadSweepAt.get(id) ?? 0;
        if (now - lastDead <= 300_000) {
          continue; // 滞回带内：不重复报「已退出」（真死报一次即够——用户口径）
        }
        if (this.deadSweepAt.size > 200) this.deadSweepAt.clear(); // R2-P2-2：会话量上限兜底（lastGrow 同纪律）
        this.deadSweepAt.set(id, now);
        this.deadGrowNoteAt.delete(id);
        const turn = this.turnStart.get(id) ?? s.started_at;
        this.turnStart.delete(id);
        this.mgr.finishExternal(id, "disconnected", now - turn, idleSince);
        const dropped = this.inputQueue.get(id)?.length ?? 0;
        this.inputQueue.delete(id);
        this.saveQueueDisk();
        this.noPidNote.delete(id);
        this.injectFails.delete(id);
        this.disarmVerify(id);
        if (s.pending_inputs?.length) this.mgr.setExternalPending(id, []);
        this.mgr.pushExternalLog(id, "system", `CLI 进程已退出（未见主动结束上报），会话保留可恢复${dropped ? `，弃 ${dropped} 条排队消息` : ""}`);
        continue;
      }
      if (this.noHookIds.has(id) || s.compacting || this.pending.has(id)) continue; // 无 hook 会话有专属扫描；压缩中/审批挂起中不动
      // 有 hook 活动史的会话：长工具（后台 CI/长轮询）期间 hook 事件与转录双静默
      // 数分钟是常态——60s/90s 档会把"工作中"误判成已完成（2026-09-16 16:16 用户实测
      // 本会话正在跑长任务双端却显示空闲）。hook 会话的权威完成信号是 Stop hook，
      // 静默兜底窗提到 15 分钟；从无 hook 事件的会话维持原启发式（#211/#65 场景）
      const hooked = (this.lastHookAt.get(id) ?? 0) > 0;
      const effWin = hooked ? 900_000 : (this.turnShape.get(id) ?? "gen") === "end" ? idleMs : 600_000;
      // 末条形态分档（与 sweepNoHookIdle 同参）：end=纯文本收尾 90s 即回落，
      // 其余（工具执行中/生成中）给 10 分钟长窗——先判全局 600s 会让 90s 档变死代码
      const shape = this.turnShape.get(id) ?? "gen";
      if (!idleSince || now - idleSince <= effWin) {
        // #65（2026-09-11 用户实测公司机 10 分钟不回落）：gen/tool 档静默 90s+ 且
        // CLI 自写的会话状态文件报 idle → 权威快速回落（不等 10 分钟窗。生成中
        // CLI 报 busy，长思考不误伤；hook 失联时这是唯一可靠快信号）
        // 2026-09-16：快速回落仅限从无 hook 事件的会话——有 hook 史的长工具执行期
        // CLI 进程状态同样报 idle，60s 误判成"已完成"（本会话长 CI 等待实测中招）
        if (!hooked && now - idleSince > idleMs && s.cli_pid && cliSessionIdle(s.cli_pid)) {
          const turn = this.turnStart.get(id) ?? s.started_at;
          this.turnStart.delete(id);
          this.sweepPendingToTurnEnd(id); // #172：收回合前清扫残留排队（Done 后无人再清）
          this.mgr.finishExternal(id, "completed", now - turn, idleSince);
          // hookloop R2-P2-4（第四对另一判死侧）：CLI 自报 idle 快回落 ↔ reviveOnHydrate
          // 同构成环——补记账+限频（同构第三对）。
          this.noteLoopEvent(id, "death");
          const idleGate = this.sysRateGate(id, "cli-idle-dead");
          if (!idleGate.limited) this.mgr.pushExternalLog(id, "system", `CLI 已空闲（进程状态 idle），回合视作结束${idleGate.prior > 0 ? `（前带已播 ${idleGate.prior} 次——限频）` : ""}`);
          if ((this.inputQueue.get(id)?.length ?? 0) > 0) void this.flushQueue(id);
        }
        continue;
      }
      // hookloop 刀1（1104 用户实锤 P0·第三对乒乓：21h 会话「静默判死↔接管复活」每轮
      // 两条×数十轮）：静默窗满只证明「转录+事件无信」，不证明「回合结束」——终端进程
      // 活着（无退出证据）时回合可能还在（长思考/长工具/hook 断链三态静默 15min+ 皆
      // 常态；终端一直在跑=每轮判死皆误判）。守卫：进程活且非「CLI 自报 idle 且超双窗」
      // → 不判死不播报（真收尾由 Stop hook / 进程退出分支收——进程死=唯一权威死证；
      // 双窗 idle 次级门防 hook 永久失联永久卡 WORKING）。乒乓冻结（刀2）时更强抑制。
      if (hooked) {
        const aliveNow = s.cli_pid ? cliHostAlive(s.cli_pid) : !!this.findAliveCliProcess(id);
        const idleLong = !!s.cli_pid && cliSessionIdle(s.cli_pid) && now - idleSince > effWin * 2;
        if (aliveNow && (!idleLong || this.loopFrozen(id))) {
          const gAt = this.deadGrowNoteAt.get(id) ?? 0;
          if (now - gAt > 600_000) {
            if (this.deadGrowNoteAt.size > 200) this.deadGrowNoteAt.clear(); // 会话量上限兜底（同 cliflap 纪律）
            this.deadGrowNoteAt.set(id, now);
            console.log(`[bridge] idle-sweep 跳过：sid=${id.slice(0, 12)} 静默窗满但终端进程活（hook 失联兜底不判死——hookloop 刀1${this.loopFrozen(id) ? "·乒乓冻结中" : ""}）`);
          }
          continue;
        }
      }
      const turn = this.turnStart.get(id) ?? s.started_at;
      this.turnStart.delete(id);
      this.sweepPendingToTurnEnd(id); // #172：收回合前清扫残留排队（Done 后无人再清）
      this.mgr.finishExternal(id, "completed", now - turn, idleSince);
      // hookloop 刀2/3：判死记账（与翻活配对成乒乓对）+播报限频带（5min 带内静默计数）
      this.noteLoopEvent(id, "death");
      const deadGate = this.sysRateGate(id, "hook-dead");
      if (!deadGate.limited) this.mgr.pushExternalLog(id, "system", `转录与事件均静默超时，回合视作结束（hook 失联兜底）${deadGate.prior > 0 ? `（前带已播 ${deadGate.prior} 次——限频）` : ""}`);
      if ((this.inputQueue.get(id)?.length ?? 0) > 0) void this.flushQueue(id);
    }
  }

  // 记账"该文本近期已记为正式消息"：transcript 里 enqueue 与晋升可能同批读到，
  // 不去重会把已处理的消息再塞回 pending（手机双气泡）
  private noteUserMsg(id: string, text: string, via: "promote" | "prompt"): void {
    let m = this.recentUserMsgs.get(id);
    if (!m) {
      m = new Map();
      this.recentUserMsgs.set(id, m);
    }
    m.set(normKey(text), { ts: Date.now(), via });
    if (m.size > 40) {
      const cutoff = Date.now() - 10 * 60_000;
      for (const [k, rec] of m) if (rec.ts < cutoff) m.delete(k);
    }
  }

  private recentlyLogged(id: string, text: string): boolean {
    const rec = this.recentUserMsgs.get(id)?.get(normKey(text));
    return rec !== undefined && Date.now() - rec.ts < 60_000;
  }

  // 该文本是否被近期"晋升"记录覆盖（双向包含）：CLI 用合并形态（"A\rB"）重发已按单条
  // 晋升过的消息（或反之）时，任一方向包含即视为同批已展示；只认 promote 来源，
  // PC 手敲重发（via=prompt 记录）不吞。
  // 窗口 60s→10min（2026-09-17）：CLI 忙时排队消息从 enqueue 回执晋升到真正提交
  // （UserPromptSubmit）经常超过 60s，护栏过期后提交帧再记一条 → 手机双气泡
  // （用户实测 19:48/19:49 各一条）。promote 记录只来自客户端注入，10min 内的
  // 提交帧都该视为同一条消息的回声
  private coveredByRecentPromote(id: string, text: string): boolean {
    const m = this.recentUserMsgs.get(id);
    if (!m) return false;
    const pk = normKey(text);
    const now = Date.now();
    for (const [k, rec] of m) {
      if (rec.via !== "promote" || now - rec.ts >= 600_000 || !k) continue;
      if (k === pk || k.includes(pk) || pk.includes(k)) return true;
    }
    return false;
  }

  // 从 pending 里出队所有被 text 覆盖的条目（单条精确 / 合并形态包含），返回被出队的
  // 原文与随行图引用（FB14：气泡缩略数据源；正文与 refs 一一同序配对）
  private consumePendingTexts(id: string, text: string): { text: string; refs?: string[] }[] {
    const state = this.mgr.getExternal(id);
    const list = state?.pending_inputs ?? [];
    if (!list.length) return [];
    const key = normKey(text);
    const kept = list.filter((p) => !key.includes(normKey(pBody(p))));
    if (kept.length === list.length) return [];
    this.mgr.setExternalPending(id, kept);
    for (const p of list) if (key.includes(normKey(pBody(p)))) this.dropEnqueuedKey(id, pBody(p));
    return list
      .filter((p) => key.includes(normKey(pBody(p))))
      .map((p) => ({ text: p.text, ...(p.refs?.length ? { refs: p.refs } : {}) }));
  }

  // PC 端敲字排队：与手机注入同构地进 pending_inputs，手机立即显示"排队中"
  private onQueueEnqueue(id: string, content: string): void {
    const state = this.mgr.getExternal(id);
    if (!state) return;
    const text = truncate(content.trim(), 300);
    if (!text || this.recentlyLogged(id, text)) return;
    // 删除闭环的系统通知注入：不作为排队气泡回显（晋升时的 user_message 已足够透明）
    if (text.startsWith("[移动端删除任务]")) return;
    const key = normKey(content);
    const pending = state.pending_inputs ?? [];
    // CLI 会把多条排队消息合并成一条 enqueue（"A\rB"，内部换行折叠）：覆盖任一待发消息
    // 即为同一批的重复表示，不重复入队；手机注入回显（extInput）已进队同样跳过。
    // 同时登记"已进 CLI 队列"：看门狗的滞留判定跳过（CLI 忙时排队是正常路径，非滞留）
    const covered = pending.some((p) => key.includes(normKey(pBody(p))));
    if (covered) {
      // #43 根治（2026-09-10 深夜）：transcript 的 enqueue 行 = CLI 已收到该消息的回执——
      // 不再只登记等 UserPromptSubmit 晋升（CLI 忙时合并提交的 UPS prompt 与 pending
      // 原文经 normKey 300 截断后互不包含，800 字长消息三式全脱靶 → 永久滞留闪烁，
      // 用户实测中招）。收到回执即晋升出队 + 写正式消息日志（enqueued 语义本就是已处理）
      const hits = pending.filter((p) => key.includes(normKey(pBody(p))));
      const kept = pending.filter((p) => !key.includes(normKey(pBody(p))));
      this.mgr.setExternalPending(id, kept);
      for (const p of hits) {
        // 晋升即出队：清进队标记（同文本再次滞留时看门狗仍要管），不重新登记——
        // 登记了 isEnqueued 会永久跳过补发，39 段回归（晋升后重滞留）正挂在这
        this.dropEnqueuedKey(id, pBody(p));
        this.noteUserMsg(id, pBody(p), "promote");
        // FB14：晋升写正式消息日志随行图引用（气泡缩略数据源）
        // W-MSGFIX2（#144 源头根修）：full 由 truncate(_,2000)（≤cap 恒返回原串=external 会话短消息也带 full==text→端上假折叠「展开全文 20 字」+对账截断失配滞留）统一换 fullText(_,300)——与托管链 agent-adapter 同语义：≤300 字不带 full，>300 才带全文（10000 帽）
        this.mgr.pushExternalLog(id, "user_message", truncate(p.text, 300), undefined, { full: fullText(p.text, 300), ...(p.refs?.length ? { images: p.refs } : {}) });
      }
      this.resetStuckWatch(id); // #111：enqueue 回执晋升与 UPS 晋升同权，重置滞留快窗
      return;
    }
    this.mgr.setExternalPending(id, [...pending, { text, ts: Date.now() }]);
  }

  // ext id -> transcript queue-operation 已见过的 normKey：这些文本已被 CLI 捕获进队，
  // 滞留看门狗不得对它们补发回车（误补发会在回合边界提交空行/干扰排队语义）
  private enqueuedKeys = new Map<string, Set<string>>();

  private noteEnqueuedKey(id: string, key: string): void {
    if (!key) return;
    let m = this.enqueuedKeys.get(id);
    if (!m) {
      if (this.enqueuedKeys.size > 60) this.enqueuedKeys.clear();
      m = new Set();
      this.enqueuedKeys.set(id, m);
    }
    m.add(key);
    if (m.size > 40) m.clear();
  }

  private isEnqueued(id: string, text: string): boolean {
    return this.enqueuedKeys.get(id)?.has(normKey(text)) ?? false;
  }

  // 晋升（transcript user 行 / UPS hook 确认提交）后移除标记：同文本再次注入滞留时看门狗仍要管
  private dropEnqueuedKey(id: string, text: string): void {
    this.enqueuedKeys.get(id)?.delete(normKey(text));
  }

  // steering 中途交付（attachment queued_command，不触发 UserPromptSubmit）：
  // 出 pending + 记正式消息；有钩子的路径仍由 promotePending 处理
  private onSteerDelivered(id: string, prompt: string): void {
    const state = this.mgr.getExternal(id);
    if (!state) return;
    const text = truncate(prompt.trim(), 300);
    if (!text || this.recentlyLogged(id, text) || this.coveredByRecentPromote(id, text)) return;
    // 合并形态（"A\rB"）交付：出队覆盖到的所有 pending，按各自原文各记一条（不记合并稿）
    const consumed = this.consumePendingTexts(id, text);
    if (consumed.length) {
      for (const t of consumed) {
        // FB14：交付晋升随行图引用（consumePendingTexts 出队的 refs 与原文同源）
        if (!this.recentlyLogged(id, t.text)) this.mgr.pushExternalLog(id, "user_message", truncate(t.text, 300), undefined, { full: fullText(t.text, 300), ...(t.refs?.length ? { images: t.refs } : {}) });
        this.noteUserMsg(id, t.text, "promote");
      }
      this.resetStuckWatch(id); // #111：交付晋升同权，重置滞留快窗
    } else {
      this.mgr.pushExternalLog(id, "user_message", text, undefined, { full: fullText(prompt, 300) });
    }
    this.noteUserMsg(id, text, "promote");
  }

  // 手动撤回排队消息（remove 且无 attachment 配对）：FIFO 出队一条
  private onQueueDiscard(id: string, count: number): void {
    const state = this.mgr.getExternal(id);
    if (!state || count <= 0) return;
    const pending = [...(state.pending_inputs ?? [])];
    while (count-- > 0 && pending.length) pending.shift();
    this.mgr.setExternalPending(id, pending);
  }

  // #363 PreCompact（手动 /compact 或上下文将满自动压缩）：CLI 进入
  // "Compacting conversation..."，转录静默可达分钟级——置 compacting 标志 +
  // 摘要明示，端上不误判卡死；仅对已建档会话生效（不从压缩事件新建档案）
  private onPreCompact(ev: BridgeEvent): BridgeDecision {
    const id = this.extId(ev);
    if (!this.mgr.getExternal(id)) return { decision: "pass" };
    this.mgr.setExternalStatus(id, "WORKING", "正在压缩上下文…", Date.now());
    this.mgr.setExternalCompacting(id, true);
    this.mgr.pushExternalLog(id, "system", "上下文接近上限，正在压缩对话历史");
    return { decision: "pass" };
  }

  // 模型显示名覆盖（读一次缓存）：模型别名接入（如 claude-* 别名路由 GLM）时 CLI 上报
  // 的模型名与实际服务不符——~/.cc-deck/data/model-display 放一行显示名即全端生效
  private static modelDisplay: string | null | undefined;

  private static modelDisplayName(): string | null {
    if (Bridge.modelDisplay === undefined) {
      try {
        Bridge.modelDisplay = readFileSync(path.join(homedir(), ".cc-deck", "data", "model-display"), "utf8").trim() || null;
      } catch {
        Bridge.modelDisplay = null;
      }
    }
    return Bridge.modelDisplay;
  }

  private async dispatch(ev: BridgeEvent): Promise<BridgeDecision> {
    const decision = await this.dispatchInner(ev);
    // 权限模式跟随：CLI 上报什么存什么（恢复会话时镜像原始启动参数的依据）。
    // 放事件处理之后——首事件时会话刚在 handler 里建卡，前置捕获会扑空
    if (ev.permission_mode) this.mgr.setExternalPermMode(this.extId(ev), ev.permission_mode);
    return decision;
  }

  private async dispatchInner(ev: BridgeEvent): Promise<BridgeDecision> {
    switch (ev.event) {
      case "UserPromptSubmit":
        return this.onPrompt(ev);
      case "PreToolUse":
        return this.onPreToolUse(ev);
      case "PostToolUse":
        return this.onPostToolUse(ev);
      case "Notification":
        return this.onNotification(ev);
      case "Stop":
        return this.onStop(ev);
      case "SessionEnd":
        return this.onSessionEnd(ev);
      case "PreCompact":
        return this.onPreCompact(ev);
      case "SessionStart":
        return this.onSessionStart(ev);
      default:
        return { decision: "pass" };
    }
  }

  // #279 野生会话广播：onSessionStart 本体不建卡、不劫持决策（外部卡生命周期仍由
  // UserPromptSubmit 首事件建卡，此处的提前到达不得改变既有建卡时序），只把
  // session-manager 组清单+PM 值守快照递给 hook（additionalContext 注入）。注意
  // 公共入口 handleEvent 的通用管线（pid 采纳/transcript 播种等守卫空转）照走——
  // 「只读」指本 handler 而非整个事件链。任何异常都 pass：广播是增益不是依赖。
  private onSessionStart(ev: BridgeEvent): BridgeDecision {
    try {
      const context = this.mgr.sessionStartBroadcast(ev.cwd ?? "");
      return context ? { decision: "pass", context } : { decision: "pass" };
    } catch {
      return { decision: "pass" };
    }
  }

  // 远程命令决定挂起中的审批（COMMAND_CONTINUE / COMMAND_REJECT）。
  // #212 rememberScope：allow 的同时落「允许并记住」规则（pattern 从 pending 的
  // tool+input 重新推导——与下发卡片时的 remember 同源，危险形态自然得 null 不落）
  resolvePending(
    sessionId: string,
    requestId: string,
    decision: "allow" | "deny",
    reason?: string,
    rememberScope?: "session" | "global",
    by?: string,
  ): boolean {
    const p = this.pending.get(sessionId);
    if (!p || p.requestId !== requestId) return false;
    if (decision === "allow" && rememberScope && this.opts.rules) {
      const sug = suggestPattern(p.toolName, p.toolInput);
      if (sug) this.opts.rules.add(p.toolName, sug.pattern, rememberScope, rememberScope === "session" ? sessionId : undefined, by ?? "unknown");
    }
    clearTimeout(p.timer);
    this.pending.delete(sessionId);
    p.resolve({ decision, reason });
    return true;
  }

  // 手机作答 AskUserQuestion：窗口内 allow+updatedInput 把答案注入工具入参（CLI 不再弹本地选择器）；
  // 窗口外（本地选择器已弹出）Esc 关闭它再以消息注入答案——两端任一先答即生效。
  // 返回 null=已受理，字符串=失败原因（Mac 无注入器等场景给用户可读的提示）
  answerPending(sessionId: string, requestId: string, answers: string[]): string | null {
    const p = this.pending.get(sessionId);
    if (p && p.requestId === requestId && p.questions?.length && p.toolInput) {
      clearTimeout(p.timer);
      this.pending.delete(sessionId);
      const answersMap: Record<string, string> = {};
      p.questions.forEach((q, i) => {
        if (answers[i]) answersMap[q.question] = answers[i];
      });
      p.resolve({
        decision: "allow",
        updatedInput: { ...p.toolInput, answers: answersMap },
      });
      return null;
    }
    // 超时兜底：CLI 本地选择器已弹出（hook 已放行），手机晚到的作答转为注入送达。
    // relay 重启会清内存兜底表，但 waiting 状态经 events.ndjson 重放仍在——按
    // request_id 从会话状态找回问题定义，晚答不因重启失效
    const fb = this.askFallback.get(sessionId);
    if (fb && fb.requestId !== requestId) return "no such pending request";
    const st = this.mgr.getExternal(sessionId);
    const wq = st?.waiting_request;
    const questions = fb?.questions ?? (wq?.request_id === requestId ? wq?.questions : undefined);
    if (!questions?.length) return "no such pending request";
    if (!st?.cli_pid) return "CLI 进程未定位";
    if (!ensureInjector()) return "当前平台不支持按键注入，请在电脑端作答";
    if (fb) this.askFallback.delete(sessionId);
    const pid = st.cli_pid;
    const msg = buildAnswerMessage(questions, answers);
    this.mgr.setExternalStatus(sessionId, "WORKING", "手机作答"); this.streamDeltaStart(sessionId);
    void injectEsc(pid).then(async (r) => {
      if (!r.ok) {
        this.onInjectFail(sessionId, r.error);
        return;
      }
      // 等本地选择器收起、焦点回到输入框
      await sleep(400);
      const pid2 = this.mgr.getExternal(sessionId)?.cli_pid;
      if (!pid2) return;
      const r2 = await injectText(pid2, msg);
      if (!r2.ok) this.onInjectFail(sessionId, r2.error);
    });
    return null;
  }

  hasPending(sessionId: string): boolean {
    return this.pending.has(sessionId);
  }

  // ---------- W-APPROVE #232（2026-10-23）：被动权限卡远程应答（按键注入） ----------
  // 门控未接战（remote_mode 关/gateTools 外/客户端离线）时权限请求落到 CLI 本地 TUI
  // 弹窗（waiting_request.decidable=false 纯通知态，当日 5 外部 CLI 级联干死的形态）。
  // 本方法给它补远程应答面：经 injector.injectPermChoice 向 CLI 所在 tmux pane 注入
  // 数字键（allow="1"/deny="3"），capture-pane 验证弹窗消失才算生效。
  // 受理模型：handler 签名同步（CommandAckPayload），故本方法做**同步预检+异步执行**——
  // 预检（waiting 形状/pid 定位/inFlight 防连点）同步返回 error=拒绝受理（ACK ok:false
  // 文案直达端上 toast）/null=受理（ACK ok:true），注键验证异步完成后 emitWaitingResolved
  // 广播收卡；失败 pushExternalLog 留时间线+横幅保留（端上可重试，心智同「等待条保留
  // 可重点按钮」）。inFlight 期间重复点击同步拒绝，防弹窗消失后键落输入框污染会话。
  private injectInFlight = new Set<string>();

  isInjectInFlight(sessionId: string): boolean {
    return this.injectInFlight.has(sessionId);
  }

  injectPendingDecision(sessionId: string, requestId: string, decision: "allow" | "deny", by: string, reason?: string): string | null {
    const st = this.mgr.getExternal(sessionId);
    const w = st?.waiting_request;
    if (!st || !w || w.request_id !== requestId) return "no such waiting request";
    if (w.questions?.length) return "提问类请走作答通道（COMMAND_ANSWER）";
    if (w.decidable !== false) return "该请求在远程审批挂起（或已超时放行）——请重试允许/拒绝或本地处理";
    if (this.injectInFlight.has(sessionId)) return "上一次远程决议仍在验证中，稍候重试";
    const pid = st.cli_pid;
    if (!pid) return "CLI 进程未定位（可能已退出）——请核对会话后重试或本地处理";
    this.injectInFlight.add(sessionId);
    void injectPermChoice(pid, decision)
      .then((r) => {
        if (!r.ok) {
          // 注入失败不清 pid 定位（tmux 不在场≠进程死，onInjectFail 的 ERROR 自愈语义过重）；
          // 横幅保留+时间线留痕，端上按钮可重试
          this.mgr.pushExternalLog(sessionId, "system", `远程${decision === "allow" ? "批准" : "拒绝"}未生效：${r.error}`);
          return;
        }
        // rid 覆写守卫（审查 P2）：注入验证窗内 CLI 若跑完快速工具又弹下一张卡
        //（Notification 已覆写 waiting_request），本决议的收卡帧不得清掉新卡——
        // 只留痕提示对新卡重新决议（键可能已落新弹窗，残余面备案 W-APPROVE 回执）
        const cur = this.mgr.getExternal(sessionId)?.waiting_request;
        if (cur && cur.request_id !== requestId) {
          this.mgr.pushExternalLog(sessionId, "system", `远程决议生效前会话已推进到新权限请求（${cur.tool_name || "工具调用"}）——请对新卡重新决议`);
          return;
        }
        const why = decision === "deny" && reason ? `｜原因：${truncate(reason, 80)}` : "";
        this.mgr.pushExternalLog(sessionId, "system", `远程${decision === "allow" ? "批准" : "拒绝"}（按键注入）：${w.tool_name || "工具调用"}｜by ${by}${why}`);
        this.mgr.emitWaitingResolved(sessionId, requestId, decision, by);
      })
      .catch((e) => {
        // 防御收口（审查 P3）：注入链无预期抛点，但 unhandledRejection 可杀 relay——
        // 异常同失败语义留痕，inFlight 由 finally 兜底清
        this.mgr.pushExternalLog(sessionId, "system", `远程决议异常：${e instanceof Error ? e.message : String(e)}`);
      })
      .finally(() => this.injectInFlight.delete(sessionId));
    return null;
  }

  // ---------- 输入注入（COMMAND_EXT_INPUT / COMMAND_EXT_STOP）----------

  // 空闲（DONE）/运行中（WORKING）立即注入——CLI 对工作中收到的输入会原生排队/steering，
  // 与 PC 终端手敲一致；WAITING（本地权限弹窗/远程审批挂起）注入 Enter 可能误触弹窗，排队等回合结束。
  // ERROR 也放行（relay 重启重放的误标，自愈 sweeper 未及翻转时先到）：pid 死了注入
  // 自然失败走 onInjectFail 清定位，不会卡死
  extInput(sessionId: string, text: string, images?: string[], files?: UploadBlob[], opts?: { xmsg_id?: string }): { ok: boolean; error?: string } {
    const state = this.mgr.getExternal(sessionId);
    if (!state) return { ok: false, error: `会话不存在: ${sessionId}` };
    // F7（2026-10-19）：submit 面到达时刻打点——此前端上发消息到注入完成之间只有
    // flush 内部的 [submit] 行，排队/WAITING 场景到达即无声，排障盲区（w-sched-c §五.3）
    console.log(`[submit] ext-input sid=${sessionId.slice(0, 14)} status=${state.status} len=${text.length}${images?.length ? ` img=${images.length}` : ""}${files?.length ? ` file=${files.length}` : ""}`);
    // #54 路线 A：外部会话发图——base64 落盘专用临时目录 <dataDir>/../tmp（7 天自动清扫，
    // 见 index.ts sweepTmpImages），合成「正文 + 路径查看指令」后走既有注入/排队链路，
    // CLI 用 Read 工具渲染图片（Read 原生支持 PNG/JPG）。扩展名按魔数嗅探兜底 png。
    // #62 文件同链路：落盘保留原始文件名，指令改「按需读取处理」（Read/Bash 均可接手）。
    // 落盘逻辑抽至 uploads.ts（与托管会话共用，命名口径对账见 test-bridge）
    let body = text.trim();
    const savedImgs = images && images.length ? saveUploadImages(this.opts.dataDir, sessionId, images) : [];
    // FB14：气泡缩略引用（basename）随 pending 走——晋升/交付写正式消息日志时随行
    const imgRefs = imageRefsOf(savedImgs);
    if (savedImgs.length) {
      body = body
        ? `${body}\n（图片已保存：${savedImgs.join("、")}——请用 Read 工具查看后再继续）`
        : `请用 Read 工具查看图片：${savedImgs.join("、")}`;
    } else if (images && images.length && !body) {
      return { ok: false, error: "图片保存失败（临时目录不可写）" };
    }
    const savedFiles = files && files.length ? saveUploadFiles(this.opts.dataDir, sessionId, files) : [];
    if (savedFiles.length) {
      body = body
        ? `${body}\n（文件已保存：${savedFiles.join("、")}——请按需读取处理）`
        : `请处理以下文件：${savedFiles.join("、")}`;
    } else if (files && files.length && !body) {
      return { ok: false, error: "文件保存失败（临时目录不可写）" };
    }
    if (!body) return { ok: false, error: "空消息" };
    // 回显用短文本：排队气泡里别展开整串临时路径（#54b：echo/body 分离，客户端可见面不露路径）
    const echoBits = [text.trim()];
    if (savedImgs.length) echoBits.push(`[图片×${savedImgs.length}]`);
    if (savedFiles.length) echoBits.push(`[文件×${savedFiles.length}]`);
    const echoText = echoBits.filter((x) => x.length > 0).join(" ");
    // 平台不支持注入（Linux 无按键注入器；Windows SendInput / macOS osascript 均已支持）：
    // 明确报错而非排队后静默失败——手机端"消息消失无反应"的根因（#303），ACK ok:false 让客户端弹原因
    if (!injectSupported()) {
      return { ok: false, error: "当前 relay 主机暂不支持向外部 CLI 会话注入输入（仅 Windows/macOS）；托管会话不受影响" };
    }
    // 异常断开（进程死亡、无 SessionEnd）保留的会话：客户端发消息 → 服务端新开终端标签
    // claude --resume 同 id 恢复，消息作为初始 prompt 投递；恢复进程的 hooks 上报后
    // 会话自动翻回 WORKING、pid 重新定位，回到正常注入通路
    // 恢复触发放宽（2026-09-17）：电脑重启后 CLI 全灭、relay 重启后 pid 丢失、
    // done_reason 非 disconnected——只要 CLI 不可用就走恢复，不再限定断连
    // DONE 会话：CLI 进程不在了才走恢复（claude --resume 新终端重启+投递）。
    // CLI 还活着（等输入）→ 走正常注入路径，不打断
    // 误判双重防护（2026-09-18 公司机报障：CLI 窗口存活却走恢复开新窗，消息滞留
    // 输入框、对旧 CLI 空框补发 10 次回车）：判死前先抢救——
    // ①pid 缺失/已死 → 立即跑一轮补定位（不等 60s 自愈节拍：CLI 自写的 sessions
    //   文件 / cli-pids 缓存此刻可能已能恢复定位，定位到了就不开新窗）；
    // ②在档 pid 双探测：tasklist/ps 单次偶发失败（杀软干扰、系统瞬时繁忙）不直接
    //   判死，重试一次仍失败才算不可用。
    // 仍不可用才开恢复新窗，且把触发原因写进恢复日志（此前此分支无任何留痕可查）
    if (state.status === "DONE" && (!state.cli_pid || !cliHostAlive(state.cli_pid))) {
      if (!state.cli_pid || !pidAlive(state.cli_pid)) {
        this.reconcilePidsFromSessions();
        this.hydratePidsFromCache();
        // #257（件一）：第三抢救源——进程表扫描（argv 带 --resume <sid> 的活恢复
        // 进程）。前两源对「注册空窗里的活真身」全盲（1026 PM 事故：真身 15585 活着
        // 却查无定位，消息走 fork 拉出分身 37992）；此处补扫，扫到即重定位不打扰恢复
        this.reconcilePidsFromProcesses();
      }
      const pid2 = this.mgr.getExternal(sessionId)?.cli_pid ?? state.cli_pid;
      let alive2 = !!pid2 && cliHostAlive(pid2);
      if (!alive2 && pid2) alive2 = cliHostAlive(pid2); // 二次探测
      if (!alive2) {
        const rr = this.resumeExternal(sessionId, body, !pid2 ? "无进程定位" : `进程 ${pid2} 判定不可用（二次探测仍失败）`, echoText, imgRefs.length ? imgRefs : undefined);
        // #257 闸门截胡：resumeExternal 内部探测到同会话活进程（已重定位）——不 fork，
        // 落回下方正常排队注入通路（state 是活引用，cli_pid 已更新）
        if (!rr.diverted) return rr;
      }
    }

    const q = this.inputQueue.get(sessionId) ?? [];
    // W-INJECT P0：新消息（队列空+无在途 pending）= 新一轮提交回合，清 tries/given_up
    // 账本——上轮封顶（given_up）后无晋升永不复位，会把新一轮的 #111 验证链/看门狗补发
    // 全部挡死（「首条永不发出、第二条才顶出」的死锁腿之一）；用户主动发新消息即最明确
    // 的「链路活着」信号，账本归零不会放大风暴
    if (q.length === 0 && !(state.pending_inputs ?? []).length) this.stuckWatch.delete(sessionId);
    // W-INJECT：队列条目与 pending 同构（回显 text + 注入全文 body + 图引用），
    // 落盘/回种一份账本两用；此前队列只存 body 字符串，重启即蒸发无法重建回显
    const item: QueuedInput = { text: echoText, ts: Date.now(), ...(body !== echoText ? { body } : {}), ...(imgRefs.length ? { refs: imgRefs } : {}), ...(opts?.xmsg_id ? { xmsg_id: opts.xmsg_id } : {}) };
    q.push(item);
    this.inputQueue.set(sessionId, q);
    this.saveQueueDisk();
    // 发送方回显：进会话状态 pending_inputs（客户端显示在工作指示器下方，处理时上浮为正式消息）。
    // 带图消息双文本：text=短回显（客户端可见面一律不暴露临时路径），body=注入 CLI 的
    // 全文——晋升/看门狗/防抢发守门对账用 body（pBody），CLI 侧回流的只有 body 形态
    this.mgr.setExternalPending(sessionId, [...(state.pending_inputs ?? []), { ...item }]);
    // W-INJECT（用户令）：「已注入终端/已排队」类过程提示全删——排队态由 pending 气泡
    // 表达，过程文本不再进会话流
    if ((state.status === "DONE" || state.status === "WORKING" || state.status === "ERROR") && !this.flushing.has(sessionId)) {
      // W-INJECT P0 尾声：删除「已注入终端（CLI 运行中，自动排队跟随）」提示行——发送方
      // 回显已由 pending_inputs 承载（排队 chip），再来一条 system 日志是重复噪音（用户体感啰嗦）
      void this.flushQueue(sessionId);
    }
    return { ok: true };
  }

  // 异常断开会话的恢复投递：pending 回显 + 新终端标签 claude --resume（权限模式镜像
  // 原始会话）。fire-and-forget：恢复进程的 hooks 上报驱动后续状态翻正，失败落会话日志。
  // 同会话恢复去重（2026-09-17）：此前每条消息都各开一个"新终端标签"——CLI 死亡的
  // 会话连发 N 条 = N 个重复标签（用户 Mac 一晚叠了 15 个）。窗口内后续消息只进
  // pending，恢复进程空闲时 flushQueue 自动带上
  private resumeSpawns = new Map<string, number>();

  private resumeExternal(sessionId: string, text: string, why?: string, echo?: string, refs?: string[]): { ok: boolean; error?: string; diverted?: boolean } {
    const state = this.mgr.getExternal(sessionId);
    if (!state) return { ok: false, error: `会话不存在: ${sessionId}` };
    if (this.resumeSpawns.size > 60) this.resumeSpawns.clear();
    const inWindow = Date.now() - (this.resumeSpawns.get(sessionId) ?? 0) < this.resumeWindowMs;
    // #257（件一）spawn 前活进程探测闸：即将 fork 前先探「该会话是否已有活进程」
    //（注册表 + 进程扫描双源）。命中且不是刚连败的那个 pid → 不开新终端标签（分身
    // 根治：1026 06:56 PM 真身 15585 活着，降级腿盲 fork 出同会话分身 37992，用户
    // 消息差点喂给分身），重定位 pid 后交回正常注入通路——调用方按 diverted 分流。
    // 探测命中证明「恢复触发归因于陈旧/缺失定位」而非「进程死亡」，fork 只会制造
    // 双活分身。恢复窗口内不拦（自家 spawn 刚起、启动中，窗口机制本身即在防重复
    // fork）；置于 pending 回显/resumeSpawns 置位之前，截胡路径零状态变更。
    if (!inWindow) {
      const alive = this.findAliveCliProcess(sessionId);
      if (alive && alive !== this.lastFailPid.get(sessionId) && (this.divertTries.get(sessionId) ?? 0) < 2) {
        this.mgr.setExternalCliPid(sessionId, alive);
        this.divertTries.set(sessionId, (this.divertTries.get(sessionId) ?? 0) + 1); // P2-1 封顶：多体振荡时第 3 次起放行降级
        // #257-F1：探测命中≠可注入（nohup 恢复体无 tty 形态）——不清零而置 2：重试
        // 首败即达 3 败再降级，杜绝「转重试→失败→无自触发器→队列滞留至 24h 清扫」
        //（审查反例：旧路径 fails=3 无条件 fork 无此滞留窗）；注入成功/晋升照常清零
        this.injectFails.set(sessionId, Math.max(this.injectFails.get(sessionId) ?? 0, 2));
        this.injectFailNoted.delete(sessionId);
        this.mgr.pushExternalLog(sessionId, "system", `探测到同会话活进程（pid ${alive}），不开新终端标签——已重定位转注入重试（此前恢复触发疑为定位空窗，非进程死亡）`);
        return { ok: true, diverted: true };
      }
    }
    // 带图消息：pending 回显/日志用短文本（不暴露临时路径），对账键仍是注入全文
    const shown = echo ?? text.trim();
    this.mgr.setExternalPending(sessionId, [...(state.pending_inputs ?? []), { text: shown, ts: Date.now(), ...(shown !== text.trim() ? { body: text.trim() } : {}), ...(refs?.length ? { refs } : {}) }]);
    if (inWindow) {
      this.mgr.pushExternalLog(sessionId, "system", `恢复进行中，消息已排队（恢复进程空闲后自动带上）：${truncate(shown, 80)}`);
      return { ok: true };
    }
    const cwd = state.cwd || homedir();
    this.resumeSpawns.set(sessionId, Date.now());
    this.mgr.pushExternalLog(sessionId, "system", `恢复会话中（新终端标签 claude --resume${why ? `，原因：${why}` : ""}）并投递：${truncate(shown, 80)}`);
    void resumeSession(cwd, sessionId.slice(4), text, state.permission_mode).then((r) => {
      if (!r.ok) {
        // W-INJDEGRADE（#142）：恢复失败不再清 pending——降级转投的消息必须保持「排队中」
        // 可见（不丢失）；窗口已解除，下条消息发送时会重试恢复并带上积压。
        this.resumeSpawns.delete(sessionId); // 恢复失败解除窗口，下条消息可重试恢复
        this.mgr.pushExternalLog(sessionId, "system", `恢复失败：${r.error ?? "未知错误"}（排队消息保留，下次发送时自动重试恢复）`);
        return;
      }
      // 恢复闭环（2026-09-18 公司机报障）：spawn 成功 ≠ 恢复进程上线——claude 不在
      // PATH / 并发同会话被拒 / 新窗启动失败时，此前 pending 永挂、滞留看门狗干转。
      // 回查窗口到期时消息仍未晋升（无 UserPromptSubmit）→ 判定恢复未上线：解除
      // resumeSpawns 让下条消息可重试恢复，并留痕告知
      const prev = this.resumeClosures.get(sessionId);
      if (prev) clearTimeout(prev);
      const t = setTimeout(() => {
        this.resumeClosures.delete(sessionId);
        const st = this.mgr.getExternal(sessionId);
        if (!(st?.pending_inputs ?? []).some((p) => normKey(pBody(p)) === normKey(text))) return; // 已晋升/已清：恢复成功
        this.resumeSpawns.delete(sessionId);
        this.mgr.pushExternalLog(sessionId, "system", `恢复进程 ${Math.round(this.resumeVerifyMs / 1000)}s 内未上线（新终端可能启动失败），下条消息发送时将重试恢复`);
      }, this.resumeVerifyMs);
      t.unref?.();
      this.resumeClosures.set(sessionId, t);
    });
    return { ok: true };
  }

  // UserPromptSubmit 到达：若与排队注入消息同文本 → 晋升该条（出 pending 区、入正式转录），
  // 返回 true 表示已由回显晋升、无需重复记 user_message 日志。
  // 匹配不做 recentlyLogged 门控：pending 条目按次生成，命中即代表这是一次新的注入回显
  // （手机快速重发同一句会各自命中、各记一条，不会被 60s 去重吞掉）
  private promotePending(sessionId: string, prompt: string): boolean {
    const state = this.mgr.getExternal(sessionId);
    const list = state?.pending_inputs ?? [];
    if (!list.length) return false;
    const key = normKey(prompt);
    // 同文本全部晋升：桌面端发消息会双入队（注入回显 + PC 敲字 transcript enqueue 各一条，
    // 同文本同 ts 邻近）——只清第一条会留幽灵 pending 永久闪烁（2026-09-14 用户实测）
    const matched = list.filter((p) => normKey(pBody(p)) === key);
    const i = matched.length ? list.indexOf(matched[0]) : -1;
    if (i !== -1) {
      const promoted = list.splice(i, 1)[0];
      for (const dup of matched.slice(1)) {
        const di = list.findIndex((p) => p === dup);
        if (di !== -1) list.splice(di, 1);
      }
      this.mgr.setExternalPending(sessionId, list);
      this.dropEnqueuedKey(sessionId, pBody(promoted));
      this.noteUserMsg(sessionId, pBody(promoted), "promote");
      // FB14：晋升写正式消息随行图引用（气泡缩略数据源；本函数是 UPS 晋升主路径）
      this.mgr.pushExternalLog(sessionId, "user_message", truncate(promoted.text, 300), undefined, { full: fullText(promoted.text, 300), ...(promoted.refs?.length ? { images: promoted.refs } : {}) });
      this.resetStuckWatch(sessionId);
      return true;
    }
    // CLI 回合结束会把整队排队消息合并成一条 "A\rB" prompt 提交：连续段拼接匹配则整批晋升
    for (let s = 0; s < list.length; s++) {
      const acc: string[] = [];
      for (let e = s; e < list.length; e++) {
        acc.push(normKey(pBody(list[e])));
        const joined = acc.join(" ");
        if (joined.length > key.length) break;
        if (joined === key) {
          const hits = list.splice(s, e - s + 1);
          this.mgr.setExternalPending(sessionId, list);
          for (const h of hits) {
            this.dropEnqueuedKey(sessionId, pBody(h));
            this.noteUserMsg(sessionId, pBody(h), "promote");
            this.mgr.pushExternalLog(sessionId, "user_message", truncate(h.text, 300), undefined, { full: fullText(h.text, 300), ...(h.refs?.length ? { images: h.refs } : {}) });
          }
          this.noteUserMsg(sessionId, prompt, "promote"); // 合并形态也记账：后续同形态到达直接跳过
          this.resetStuckWatch(sessionId);
          return true;
        }
      }
    }
    // #12 包含式回退（2026-09-10）：注入文与用户手打文被 CLI 合并成一条提交时，前两式
    // 皆脱靶（不连续/掺入其他文本），pending 条目滞留到回合结束仍在队里（Stop 兜底跳过
    // 在队项）→ 客户端永远排队闪烁。提交文本完整包含 pending 原文即视为已处理（与
    // consumePendingTexts 的口径一致）；误伤面仅限旧 pending 恰为后续更长提交的子串，
    // 晋升一条本就该出的旧条目，无害。
    // #43 超长脱靶补（2026-09-10 深夜实测）：normKey 双侧截 300——CLI 合并提交时该条
    // 排在中段（前面有其他消息），300 字窗口里既不完整包含也不被包含 → 三式全脱靶，长
    // 消息永远滞留（用户 800 字侧边栏反馈实测中招）。改用前缀窗口：取 pending 压空白后
    // 前 120 字做 key 的 includes——合并形态只要含该条开头 120 字即命中（CLI 提交原文
    // 必完整含每条排队消息的全文，前缀 120 字必在其中）
    const subHits = list.filter((p) => {
      const pk = normKey(pBody(p));
      return key.includes(pk) || (pk.length > 120 && key.includes(pk.slice(0, 120)));
    });
    if (subHits.length) {
      const keptList = list.filter((p) => !key.includes(normKey(pBody(p))));
      this.mgr.setExternalPending(sessionId, keptList);
      for (const h of subHits) {
        this.dropEnqueuedKey(sessionId, pBody(h));
        this.noteUserMsg(sessionId, pBody(h), "promote");
        this.mgr.pushExternalLog(sessionId, "user_message", truncate(h.text, 300), undefined, { full: fullText(h.text, 300), ...(h.refs?.length ? { images: h.refs } : {}) });
      }
      this.resetStuckWatch(sessionId);
      return true;
    }
    return false;
  }

  // 注入 Esc 打断当前回合
  extStop(sessionId: string): { ok: boolean; error?: string } {
    const state = this.mgr.getExternal(sessionId);
    if (!state) return { ok: false, error: `会话不存在: ${sessionId}` };
    if (state.status !== "WORKING") return { ok: false, error: "会话不在运行中" };
    if (!state.cli_pid) return { ok: false, error: "尚未定位 CLI 进程，等该会话下次活动后重试" };
    const pid = state.cli_pid;
    console.log(`[stop] esc sid=${sessionId.slice(0, 14)}：发送打断`);
    void injectEsc(pid).then((r) => {
      if (!r.ok) {
        this.onInjectFail(sessionId, r.error);
        return;
      }
      // Esc 打断的回合不触发 Stop hook：乐观置 DONE（手机立即看到结束），
      // 若打断没真生效（后续仍有工具活动），correctEscMark 会翻回 WORKING
      const s = this.mgr.getExternal(sessionId);
      if (!s || s.status !== "WORKING") return; // 注入期间回合已自然结束/状态已翻篇
      if (this.escMarkedAt.size > 60) this.escMarkedAt.clear();
      this.escMarkedAt.set(sessionId, Date.now());
      const turn = this.turnStart.get(sessionId) ?? s.started_at;
      this.turnStart.delete(sessionId);
      this.mgr.finishExternal(sessionId, "interrupted", Date.now() - turn);
      console.log(`[stop] done sid=${sessionId.slice(0, 14)}：已打断（状态变化面可见）`);
      // 状态已是 DONE：排队的消息照常注入（flushQueue 认 DONE/WORKING）
      if ((this.inputQueue.get(sessionId)?.length ?? 0) > 0) void this.flushQueue(sessionId);
    });
    return { ok: true };
  }

  // W-PERM：claude CLI 会话内权限循环切换（Shift+Tab 注入 ×N → 读屏回显当前档位）。
  // 仅 claude 引擎（Codex 等无此交互，如实报不支持）；档位镜像回 s.permission_mode
  //（#191 同源：客户端 permBtn 文案/警示色随 SESSION_UPDATED 即时刷新）。
  // 异步执行：ACK 立即 ok，切换结果经日志+状态帧回达（与 extStop 的乐观受理同构）
  cyclePerm(sessionId: string, times = 1): { ok: boolean; error?: string } {
    const state = this.mgr.getExternal(sessionId);
    if (!state) return { ok: false, error: `会话不存在: ${sessionId}` };
    if (state.engine && state.engine !== "claude") {
      return { ok: false, error: `${state.engine} 引擎不支持会话内权限循环（仅 claude CLI，可在其终端内切换）` };
    }
    if (!state.cli_pid) return { ok: false, error: "尚未定位 CLI 进程，等该会话下次活动后重试" };
    const pid = state.cli_pid;
    const n = Math.min(4, Math.max(1, Math.floor(times) || 1));
    void (async () => {
      for (let i = 0; i < n; i++) {
        const r = await injectShiftTab(pid);
        if (!r.ok) {
          this.mgr.pushExternalLog(sessionId, "system", `权限循环切换失败：${r.error ?? "未知"}`);
          return;
        }
        await sleep(150);
      }
      await sleep(350); // TUI 重绘档位指示
      const rows = await captureConsoleBottom(pid);
      const text = (rows ?? []).join("\n");
      const mode = /bypass permissions on/.test(text) ? "bypassPermissions"
        : /accept edits on/.test(text) ? "acceptEdits"
        : /plan mode on/.test(text) ? "plan"
        : null;
      const st = this.mgr.getExternal(sessionId);
      if (!st) return;
      if (mode) {
        st.permission_mode = mode; // 镜像 CLI 实际档位（#191 同源）
        const zh: Record<string, string> = { default: "默认确认", acceptEdits: "接受编辑", plan: "规划（只读）", bypassPermissions: "跳过确认" };
        this.mgr.pushExternalLog(sessionId, "system", `已循环切换权限模式 → ${zh[mode] ?? mode}`);
        this.mgr.emitExternalSync(sessionId, st.updated_at); // #276 权限镜像≠会话活动，帧带既有时刻
      } else {
        // 读屏未识别档位（弹窗遮挡/非 claude TUI 文案）：切换键已注入，档位待转录镜像收敛
        console.log(`[perm] fallback sid=${sessionId.slice(0, 14)}：切换键已注入，档位未识别（本地诊断）`);
      }
    })();
    return { ok: true };
  }

  private async flushQueue(sessionId: string): Promise<void> {
    if (this.flushing.has(sessionId)) return;
    this.flushing.add(sessionId);
    // W-INJECT：出队受阻旗标。队列保留语义（无 pid/注入失败不再弃队）引入后，finally 的
    // 「尾部新入队兜底重触发」会把「受阻 break」变成同步无限递归（flush→break→finally→
    // flush→…实测 Maximum call stack 爆栈）——只有正常打空（或 Waiting/状态门外 break）
    // 才允许兜底重入；受阻后的重投触发权在 handleEvent（pid 重定位）/reviveAliveExternals
    let blocked = false;
    try {
      while (true) {
        const state = this.mgr.getExternal(sessionId);
        const q = this.inputQueue.get(sessionId);
        if (!q || q.length === 0) break;
        // 注入的下一条已进 WAITING（权限弹窗/审批挂起）：剩余留给下一次 Stop 后 flush（ERROR 放行，误标会话）
        if (!state || (state.status !== "DONE" && state.status !== "WORKING" && state.status !== "ERROR")) {
          blocked = true;
          break;
        }
        if (!state.cli_pid) {
          // W-INJECT：不再弃队——消息落盘保留，等 pid 重定位（hook 重连/存活自愈）后
          // handleEvent/reviveAliveExternals 触发重投。此前这里直接弃光（「排队消息被弃
          // （进程定位丢失）」），重启窗口里的排队消息全灭且只留一条日志。一次性留痕防刷屏
          if (!this.noPidNote.has(sessionId)) {
            this.noPidNote.add(sessionId);
            this.mgr.pushExternalLog(sessionId, "system", `${q.length} 条排队消息等待进程定位，会话恢复活动后自动发送`);
          }
          blocked = true;
          break;
        }
        const item = q.shift()!;
        const text = pBody(item);
        const r = await injectText(state.cli_pid, text);
        if (!r.ok) {
          q.unshift(item); // W-INJECT：失败回队（含本条），重投账目完整（此前头部消息静默蒸发）
          this.onInjectFail(sessionId, r.error);
          blocked = true; // 重投触发权交 handleEvent/revive（hook 重连后），finally 不再兜底
          return;
        }
        this.noPidNote.delete(sessionId);
        this.injectFails.delete(sessionId); // 注入成功：连续失败计数清零
        this.injectFailNoted.delete(sessionId); // W-INJDEGRADE：失败横幅周期终结
        this.lastFailPid.delete(sessionId); // #257：通道已证活，失败归因账翻篇
        this.divertTries.delete(sessionId); // #257-P2-1：通道已证活，divert 封顶重置
        this.saveQueueDisk();
        // X1 xmsg：队列条目真注入成功——通知控制器回执 injected（xack 四态的终态升级；
        // 落盘队列携带 xmsg_id，重启后补注入同样能回执）
        if (item.xmsg_id) {
          try { (this.mgr as any).xmsgInjected?.(item.xmsg_id); } catch { /* 尽力而为 */ }
        }
        const sentAt = Date.now();
        console.log(`[submit] inject done sid=${sessionId.slice(0, 14)} ms=${sentAt - item.ts} (enqueue→written)`);
        this.armVerify(sessionId, text);
        this.scheduleSubmitEnter(sessionId, state.cli_pid, text, sentAt); // W-INJECT：粘贴后立即提交快路径
        this.scheduleInjectProbe(sessionId, state.cli_pid, text, sentAt); // #221：起跑探针——T 秒未起跑立即补发（快路径盲发失败的快速兜底）
        await sleep(400); // 等 UserPromptSubmit 翻状态/给连续注入留节奏
      }
    } finally {
      this.flushing.delete(sessionId);
      // flush 尾部新入队的消息兜底再触发一轮（受阻出队时禁用，见 blocked 注释）
      const q = this.inputQueue.get(sessionId);
      const state = this.mgr.getExternal(sessionId);
      if (!blocked && q && q.length > 0 && state?.status === "DONE") void this.flushQueue(sessionId);
    }
  }

  // W-INJECT：注入成功 ≠ 提交成功。macOS Terminal 通道 do script 的「文本+回车」整段
  // 写入 tty，CLI 忙时（回合渲染中）尾随回车会被 TUI 当粘贴段吞掉——文字滞留输入框，
  // 原提交只能等 1s 验证窗 + 读屏判定 + 补发（实测 3~7s，用户「发出去几秒才真正发出」
  // 的根因，2026-10-11 现场样本：文字进框、回车迟迟不来、手敲回车才发出去）。
  // 这里把同一套防抢发守门（读屏判定框内是否只有我们的文本）的触发点从 1s 验证窗
  // 提前到 ~300ms：吞回车场景 ~0.8-1.8s 即补发提交；框净（CLI 原生排队）skip-absent
  // 不补发（111② 契约）；框有外来输入 timeout 交回验证链/看门狗。
  // WAITING（权限弹窗在悬）不补——回车会误触弹窗。
  // W-INJECT P0（2026-10-12 用户实测「idle 会话首条消息永不发出，第二条才顶出去」）：
  // 守门版此前对三类判定全部静默放弃——①unknown（快照不可用，fail-open 只在慢层看门狗）
  // ②timeout（WORKING 回合流式输出被 foreignResidual 误判为人工输入，让路至 maxMs，实测
  // 93s 才发出）③skip-absent（300ms 时正文未渲染完的竞态）。三类都落在「首条注入+CLI 忙/慢」
  // 的窗口里=首条黑洞。现在分级收口：enter/enter-after-wait 照发；unknown 立即盲发（对齐
  // 看门狗 W-CROSSQUEUE 直发语义）；timeout/skip-absent 让路一轮（round 0→1 复核）后仍滞留
  // 直接补发——总时延有界 ≤~2.5s，抢发风险窗等价收敛，吞消息为零（宁扰勿吞既定口径）。
  // tries 共享封顶账保持（fire 才计账），111 段 got-4 防线不动。
  // W-INJECT P0（2026-10-12 晨，用户活体样本）：首条消息 Enter 彻底丢失（文本落框 20s+
  // 不发出，第二条 1~2s 连带顶出）。三重根因：①submit-enter 复用守门缺省 cfg——maxMs=30s，
  // held 态（WORKING 回合流式输出被误判人工输入）轮询 30s 才出 timeout＝长尾真身；②capture
  // 与 TUI 渲染竞态——写完立即 capture 读到旧帧 → skip-absent → 补发被跳过（Enter 彻底
  // 丢失签名）；③tries 账本按会话共享——旧消息封顶连坐后续消息。
  // 修：短预算守门（≤600ms 内出判定）+ timeout 直发（宁扰勿吞）+ skip-absent 250ms 复捕
  // 一次（渲染追平；两捕皆净=原生队列，静默守 111 红线）+ 账本按消息隔离 + [submit] ms 打点。
  // 总预算：注入→补发回车 ≤1s。
  // #221（W-INJECT3 P0）：注入起跑探针——inject done 后 T 秒（CCR_INJECT_PROBE_MS
  // 缺省 4000，0=关）仍未起跑（消息滞留 pending 且会话未 WORKING）立即补发回车。
  // 不依赖快照可用/下次 submit/看门狗 sweep——三者的慢速面是 89s 空窗真身：
  // ①快路径盲发（unknown-failopen）失败即无重试（fire 后只写账）②armVerify 对
  // unknown 静默交回看门狗 ③看门狗 sweep 被 stuckRetryMs 60s 每会话限速锁死，而
  // 快路径那发恰好把 lastTry 记上=锁 60s+一个 sweep 周期。
  // 安全边界：WORKING（已起跑/输出中）绝不发（误发打断输出——起跑判定用「消息已
  // 晋升 ∨ status===WORKING」双证）；WAITING 交看门狗；flush/队列在途复挂 250ms
  // 等平稳；守门在途不抢；tries≥3 封顶由 fireStuckEnter 共享账本自然守（探针与
  // 其他入口共用同一封顶，防叠发）。
  private scheduleInjectProbe(sessionId: string, pid: number, text: string, sentAt: number, rearm = false): void {
    const ms = Number(process.env.CCR_INJECT_PROBE_MS);
    const wait = Number.isFinite(ms) && ms >= 0 ? ms : 4000;
    if (wait === 0) return; // 显式关闭
    const prev = this.injectProbeTimers.get(sessionId);
    if (prev && !rearm) clearTimeout(prev); // 新注入顶旧探针（同会话去重）
    const t = setTimeout(() => {
      this.injectProbeTimers.delete(sessionId);
      const st = this.mgr.getExternal(sessionId);
      if (!st || st.cli_pid !== pid) return; // pid 换代：不盲发
      // 晋升（integrated Return 已生效）= 已起跑：收工
      if (!(st.pending_inputs ?? []).some((p) => normKey(pBody(p)) === normKey(text))) return;
      // #221 三证之二：已入队（CLI enqueue 回执在案，ext-input 链 #43）= 原生队列
      // 已吃、等工具边界自然晋升——非滞留（skip-absent 语义同源，111 红线不误发：
      // test-inject-revive ⑨b 实锤本探针首版对此误发）
      if (this.isEnqueued(sessionId, text)) return;
      // 起跑双证之 status：WORKING=输出中绝不发；WAITING=权限悬停交看门狗
      if (st.status === "WORKING" || st.status === "WAITING") return;
      // flush/新队列在途：消息可能正在写——等平稳再查（250ms 复挂，上限 20 次防挂死）
      if (this.flushing.has(sessionId) || (this.inputQueue.get(sessionId)?.length ?? 0) > 0) {
        if (rearm && Number(process.env.CCR_INJECT_PROBE_REARM) === 0) return;
        const rearms = (this.injectProbeRearms.get(sessionId) ?? 0) + 1;
        if (rearms > 20) return; // 异常挂死保护：交回看门狗
        this.injectProbeRearms.set(sessionId, rearms);
        this.scheduleInjectProbe(sessionId, pid, text, sentAt, true);
        return;
      }
      if (this.stuckGuarding.has(sessionId)) return; // 守门在途：不抢
      // 最后判定复用既有守门（600ms 短预算，与 submit 快路径同款）——探针的「触发
      // 时机」不依赖快照（T 秒定时到点即评估），但「发不发」借一次快照做安全分诊：
      //   enter/enter-after-wait（框内=我们的滞留文）→ 发（用户实锤 89s 空窗的真场景）
      //   skip-absent（框净=CLI 原生队列已吃，enqueue 回执未到）→ 静默交看门狗（111
      //     红线 natively-queued never compensated——test-inject-revive ⑨b 实锤首版
      //     直发对此误发；真实链里 enqueue 回执会先让探针三证静默，此处兜 fake/无回执态）
      //   unknown/timeout → 发（快照盲区正是 89s 空窗真身——宁扰勿吞既定口径）
      const waited = Date.now() - sentAt;
      this.stuckGuarding.add(sessionId);
      void guardCompensateEnter([text], () => captureConsoleBottom(pid), {
        cfg: { pollMs: 150, stableMs: 300, maxMs: 600, enabled: true },
        abort: () => {
          const s2 = this.mgr.getExternal(sessionId);
          return !s2 || s2.cli_pid !== pid || s2.status === "WAITING" || this.flushing.has(sessionId) || (this.inputQueue.get(sessionId)?.length ?? 0) > 0;
        },
      })
        .then((v) => {
          const s2 = this.mgr.getExternal(sessionId);
          const still = !!s2 && s2.cli_pid === pid && s2.status !== "WAITING" &&
            (s2.pending_inputs ?? []).some((p) => normKey(pBody(p)) === normKey(text));
          if (!still) return; // 晋升/pid 换代：收工
          if (v.kind === "enter" || v.kind === "enter-after-wait") {
            this.fireStuckEnter(sessionId, pid,
              `probe: 注入后 ${Math.round(waited / 100) / 10}s 未起跑，立即补发（#221 不依赖快照/下次消息）`, [text]);
            return;
          }
          if (v.kind === "skip-absent") {
            console.log(`[submit] probe skip-absent sid=${sessionId.slice(0, 14)}：框净=原生队列态，交看门狗慢层（111 红线不误发）`);
            return;
          }
          if (v.kind === "aborted") {
            // DEV-210：首捕 abort 检查落地后 aborted 不再是等待环专属——原实现会滑进
            // 下方 unknown/timeout 直发 else（标签错报「快照盲区直发」，且丢掉 flushing
            // 在途的让路语义：此刻补回车会把分块写入中的长消息劈成两半）。静默交回
            // 验证链/看门狗慢层（runVerify :4409 弃发同款口径），不抢发
            return;
          }
          // unknown（快照盲区）/timeout（外来内容让路到顶）：直发——89s 空窗真身场景
          this.fireStuckEnter(sessionId, pid,
            `probe(${v.kind}): 注入后 ${Math.round(waited / 100) / 10}s 未起跑，快照盲区直发（#221）`, [text]);
        })
        .finally(() => this.stuckGuarding.delete(sessionId));
    }, rearm ? 250 : wait);
    t.unref?.();
    this.injectProbeTimers.set(sessionId, t);
  }
  private injectProbeRearms = new Map<string, number>();

  // DEV-225（DEV-210 审查 P3-1）：scheduleSubmitEnter 两处重挂（guarding-conflict/
  // aborted-defer）的共享封顶账——两环同会话同链路、同一类瞬态（守门/flush 在途），
  // 异常挂死（守门永在途/abort 条件永真）下均可无限自旋，共享一本保证总自旋预算
  // 有界（各持一本=两环交替时双倍预算，无行为收益）。20 次对齐 probe 闸口径
  //（injectProbeRearms :2554，同 250ms 级重挂节拍）；账本随晋升（resetStuckWatch，
  // episode 终结）与会话清场（forget）清零——新消息直调不重置：未晋升续单=会话仍处
  // 病态，第二单不再享自旋预算、径直交看门狗，与 probe 账本口径一致
  private submitEnterRearms = new Map<string, number>();

  private scheduleSubmitEnter(sessionId: string, pid: number, text: string, sentAt: number, round = 0): void {
    const prev = this.submitEnterTimers.get(sessionId);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      this.submitEnterTimers.delete(sessionId);
      const st = this.mgr.getExternal(sessionId);
      if (!st || st.cli_pid !== pid) return; // pid 已换代/清（失败或重定位），不盲发
      if (st.status === "WAITING") return;
      // 已晋升（integrated Return 生效）：无事发生
      if (!(st.pending_inputs ?? []).some((p) => normKey(pBody(p)) === normKey(text))) return;
      if (this.stuckGuarding.has(sessionId)) {
        // 守门在途（验证链/看门狗抢先）：不再整轮丢弃——250ms 后重挂（P0 前这里是裸 return，
        // 快路径被静默丢给慢层=20s 长尾的帮凶之一）
        // DEV-225：重挂前过封顶闸（P3-1）——到顶即收手交回看门狗慢层，防守门永在途挂死自旋
        const n = this.submitEnterRearmBudget(sessionId, "guarding-conflict");
        if (n === null) return;
        console.log(`[submit] guarding-conflict, re-arm sid=${sessionId.slice(0, 14)} +250ms (${n}/20)`);
        this.scheduleSubmitEnter(sessionId, pid, text, sentAt, round);
        return;
      }
      this.stuckGuarding.add(sessionId);
      const t0 = Date.now();
      void guardCompensateEnter([text], () => captureConsoleBottom(pid), {
        // 短预算：submit-enter 是快路径，守门只为「框内是否只有我们的文本」一次快照判定，
        // 不承担「等人工停手」职责（那是慢层看门狗的分工）——held 态 600ms 内必出判定
        cfg: { pollMs: 150, stableMs: 300, maxMs: 600, enabled: true },
        abort: () => {
          const s2 = this.mgr.getExternal(sessionId);
          return !s2 || s2.cli_pid !== pid || s2.status === "WAITING" || this.flushing.has(sessionId) || (this.inputQueue.get(sessionId)?.length ?? 0) > 0;
        },
      })
        .then((v) => {
          const s2 = this.mgr.getExternal(sessionId);
          const stillPending = !!s2 && s2.cli_pid === pid && s2.status !== "WAITING" &&
            (s2.pending_inputs ?? []).some((p) => normKey(pBody(p)) === normKey(text));
          const ledger = () => this.ledgerFor(sessionId, normKey(text));
          const fire = (why: string): void => {
            if (!stillPending) return;
            // tries 共享封顶账保留，但账本按消息隔离（ledgerFor：key 换代即全新账本），
            // 111 段 got-4 防线不动（同一消息同 key 照样 3 次封顶）
            const w = ledger();
            // 3 次封顶闸显式落地（DEV-210 审查 Finding 4）：原实现漏此闸，靠「挂载点
            // 唯一（flushQueue 后单发）+skip-absent 才有 round 1」兜住上限——与下行注释
            // 的封顶口径不符，慢机相位交错时可叠出第 4 发（fireStuckEnter 同款闸对齐）
            if (w.tries >= 3) return;
            const tryNext = w.tries + 1;
            this.stuckWatch.set(sessionId, { lastTry: Date.now(), tries: tryNext, skips: w.skips, given_up: tryNext >= 3, msgKey: normKey(text) });
            console.log(`[submit] enter fired sid=${sessionId.slice(0, 14)} why=${why} verdict=${v.kind} round=${round} ms=${Date.now() - sentAt} (guard ${Date.now() - t0}ms)`);
            void injectEnter(pid).then((r) => {
              if (!r.ok) this.onInjectFail(sessionId, r.error);
            });
          };
          if (v.kind === "enter" || v.kind === "enter-after-wait") {
            fire("guard-enter");
            return;
          }
          if (v.kind === "unknown") {
            // 快照不可用 ≠ 有人在打字（W-CROSSQUEUE 同判，看门狗同场景本就直发）
            fire("unknown-failopen");
            return;
          }
          if (v.kind === "timeout") {
            // held 到短预算上限：流式回合的 transcript 行是常态「外来内容」，等停手=长尾；
            // 直发（宁扰勿吞）。人工真在打字的场景由消息内容前后文与看门狗慢层兜底
            fire("timeout-direct");
            return;
          }
          if (v.kind === "skip-absent") {
            // 渲染竞态高发面：capture 早于 TUI 渲染 → 读到旧帧误判「框净」。250ms 后复捕
            // 一次：彼时见我们文本 → 重走守门（enter 判定照发）；仍净 = 已提交/原生队列
            //（111 红线：静默），不再第三捕
            if (round === 0) {
              console.log(`[submit] skip-absent, recapture +250ms sid=${sessionId.slice(0, 14)} ms=${Date.now() - sentAt}`);
              const t2 = setTimeout(() => {
                this.submitEnterTimers.delete(sessionId);
                const s3 = this.mgr.getExternal(sessionId);
                if (!s3 || s3.cli_pid !== pid || s3.status === "WAITING") return;
                if (!(s3.pending_inputs ?? []).some((p) => normKey(pBody(p)) === normKey(text))) return; // 已晋升：收工
                this.scheduleSubmitEnter(sessionId, pid, text, sentAt, 1);
              }, 250);
              t2.unref?.();
              this.submitEnterTimers.set(sessionId, t2);
              return;
            }
            console.log(`[submit] native-queued (skip-absent x2), silent sid=${sessionId.slice(0, 14)} ms=${Date.now() - sentAt}`);
            return;
          }
          // aborted：状态变化。DEV-210 首捕 abort 检查落地后，本路径的主触发场景恰在
          // 自身 flush 窗内（inject 后 +300ms 起跑 vs flushing 持有至 +400ms 收尾），
          // 「flushing/队列在途」型 abort 是常态而非异常——静默退出会把快路径整条打死
          //（对抗审查实证：基线 10~16 发/跑 → 修复后 0 发/跑，29 段三发全靠验证链）。
          // 按 guarding-conflict 同款 +250ms 重挂，等瞬态过去再走真判定；WAITING/
          // 晋升/pid 换代由重挂定时器顶部的既有闸自然收口
          if (v.kind === "aborted") {
            // DEV-225：同款封顶闸（P3-1）——abort 条件永真（flushing 永在途等挂死形态）
            // 下本环同样无限自旋；与 guarding-conflict 共享一本账（见 submitEnterRearms 注释）
            const n = this.submitEnterRearmBudget(sessionId, "aborted-defer");
            if (n === null) return;
            console.log(`[submit] aborted-defer, re-arm sid=${sessionId.slice(0, 14)} +250ms (${n}/20)`);
            this.scheduleSubmitEnter(sessionId, pid, text, sentAt, round);
            return;
          }
        })
        .finally(() => this.stuckGuarding.delete(sessionId));
    }, round === 0 ? 300 : 250);
    t.unref?.();
    this.submitEnterTimers.set(sessionId, t);
  }

  // DEV-225（P3-1）：submit-enter 重挂预算闸——guarding-conflict/aborted-defer 两处
  // 重挂共用（probe injectProbeRearms 同款习语）。返回本次账值（1..20）；到顶 log 一笔
  // 交回看门狗慢层后返回 null，调用方即刻收手不再重挂。不盲发不误发：快路径放弃后
  // 滞留消息仍有看门狗 sweep + 起跑探针两层兜底
  private submitEnterRearmBudget(sessionId: string, why: string): number | null {
    const rearms = (this.submitEnterRearms.get(sessionId) ?? 0) + 1;
    if (rearms > 20) {
      console.log(`[submit] rearm cap hit (${why}) sid=${sessionId.slice(0, 14)} 20/20 — 交回看门狗慢层（防挂死，同 probe 闸）`);
      return null;
    }
    this.submitEnterRearms.set(sessionId, rearms);
    return rearms;
  }

  // W-INJECT：注入失败的重新分诊。旧行为=清定位 + 弃光队列 + 清光 pending（消息蒸发，
  // 只剩一条日志）；新行为分级：
  //   连败 <3：清定位，队列+pending 保留（落盘），等 hook 重连/存活自愈后自动重投；
  //   连败 ≥3：链路真断——队列与同文本 pending 一并转显式失败终态（逐条落失败日志，
  //            「排队中」气泡撤下），杜绝无限排队。
  // 计数在注入成功（flushQueue）/消息晋升（promotePending）时清零。
  private onInjectFail(sessionId: string, error?: string): void {
    // #257（件一）：失败归因记账——先于清定位捕获「这次失败打在哪个 pid 上」。降级
    // 预检闸据此区分：探测到的活进程若正是它 → 该进程注入通道真断（fork 恢复才是
    // 出路）；若另有其人 → 失败只打在陈旧/缺失定位上（注册空窗型），拦 fork 转重试
    const failedPid = this.mgr.getExternal(sessionId)?.cli_pid;
    this.mgr.clearExternalCliPid(sessionId);
    this.clearPidCache(sessionId);
    if (failedPid) this.lastFailPid.set(sessionId, failedPid);
    const fails = (this.injectFails.get(sessionId) ?? 0) + 1;
    this.injectFails.set(sessionId, fails);
    const q = this.inputQueue.get(sessionId) ?? [];
    const why = error === "pid-reuse" ? "进程定位失效（PID 被系统复用）" : (error ?? "未知");
    if (fails >= 3) {
      // #257（件一）降级预检闸：转恢复投递腿之前先探同会话活进程。3 连败的常见真因
      // 之一是注册空窗（重启后定位丢失/陈旧——本函数已清注册表与缓存，探测实际走
      // 进程扫描）：真身活着（argv 带 --resume <sid>）且不是刚连败的那个 pid = 失败
      // 归因于坏定位而非进程死亡 → 重定位+清账转注入重试，不 fork 分身（1026 06:56
      // PM 事故：真身 15585 活着，降级腿首战即拉出 37992 分身）。未命中（无活进程/
      // 活进程即连败真身）= 通道或进程真断 → 照旧降级恢复投递
      const alive = this.findAliveCliProcess(sessionId);
      if (alive && alive !== this.lastFailPid.get(sessionId) && (this.divertTries.get(sessionId) ?? 0) < 2) {
        this.mgr.setExternalCliPid(sessionId, alive);
        this.divertTries.set(sessionId, (this.divertTries.get(sessionId) ?? 0) + 1); // P2-1 封顶：多体振荡时第 3 次起放行降级
        // #257-F1：置 2 不清零——转重试后若新定位同样不可注入（nohup 无 tty），重试
        // 首败即凑满 3 败再降级 fork，不靠后续用户消息推进（防队列滞留 24h 被清扫）
        this.injectFails.set(sessionId, 2);
        this.injectFailNoted.delete(sessionId);
        this.noPidNote.delete(sessionId);
        this.mgr.pushExternalLog(sessionId, "system", `注入连败 ${fails} 次后探测到同会话活进程（pid ${alive}），已重定位转注入重试（不开新终端标签）——连败疑为定位空窗，非进程死亡`);
        // 重试须经 0ms 定时器：此刻仍在失败 flush 的调用栈内（flushing 位未清，
        // 同步重入会被重入锁挡掉静默放弃）；定时器必然晚于外层 finally 执行
        const gt = setTimeout(() => void this.flushQueue(sessionId), 0);
        gt.unref?.();
        return;
      }
      // W-INJDEGRADE（#142，2026-10-26 用户拍屏实锤）：3 连败不再丢弃——降级到恢复投递腿
      //（resumeExternal→claude --resume 带 prompt 开新终端标签）。该腿已被同窗实证可用：
      // 无头 PM 会话（nohup，tty 不在任何 Terminal 标签）Terminal 腿连败丢消息的同时，
      // 用户消息+图片经恢复腿实际送达（回合中被收下、图片落盘）。
      // 队列消息逐条转投：首条触发 resume spawn，防重窗内余条自动排队（「恢复进行中，
      // 消息已排队」）；恢复进程上线后 hook 到达触发 flushQueue 续投（新进程在 Terminal
      // 标签内，Terminal 腿恢复可用）。#66 无限排队不复发：消息出队转交恢复腿+
      // resumeVerifyMs 上线回查闭环兜底；pending 回显保持可见（不丢失）。
      const texts = q.map((p) => pBody(p));
      this.inputQueue.delete(sessionId);
      this.saveQueueDisk();
      this.injectFailNoted.delete(sessionId); // 降级汇总横幅即周期终结，后续失败开新周期
      const st = this.mgr.getExternal(sessionId);
      if (st?.pending_inputs?.length) this.mgr.setExternalPending(sessionId, []); // 重建前清旧回显，防同消息双气泡
      for (let i = 0; i < q.length; i++) {
        const r = this.resumeExternal(sessionId, texts[i], `注入连续 ${fails} 次失败（${why}）`, q[i].text, q[i].refs);
        // #257 竞态兜底（正常时序构造性不可达——预检与内闸同调用栈共享同一 3s 快照，
        // 仅并发 hook 改写 pid 缓存的间隙理论可触）：内闸命中时本条起全部回注入队列
        // 重投（diverted 路径未动 pending/队列，此处补记即可），不开新标签
        if (r.diverted) {
          const rest = q.slice(i);
          this.inputQueue.set(sessionId, [...(this.inputQueue.get(sessionId) ?? []), ...rest.map((p) => ({ ...p }))]);
          this.saveQueueDisk();
          const st2 = this.mgr.getExternal(sessionId);
          this.mgr.setExternalPending(sessionId, [...(st2?.pending_inputs ?? []), ...rest.map((p) => ({ ...p }))]);
          const gt2 = setTimeout(() => void this.flushQueue(sessionId), 0);
          gt2.unref?.();
          return; // 横幅不落（未降级），闸门留痕已由 diverted 路径写
        }
      }
      this.mgr.pushExternalLog(
        sessionId,
        "system",
        `[降级:回合末] 注入连续 ${fails} 次失败（${why}），${texts.length} 条排队消息转恢复投递（claude --resume 新终端标签带上，恢复进程上线后自动续投）——排队气泡仍在，无需手动重发`,
      );
      return;
    }
    this.saveQueueDisk();
    // W-INJDEGRADE 横幅降噪：同因连败只插首条（重试进度进 console 日志）；换因/新周期重新插
    if (this.injectFailNoted.get(sessionId) === why) {
      console.log(`[inject-fail] sid=${sessionId.slice(0, 14)} 同因连败第 ${fails}/3 次横幅静默（why=${why}，队列 ${q.length} 条保留）`);
      return;
    }
    this.injectFailNoted.set(sessionId, why);
    this.mgr.pushExternalLog(
      sessionId,
      "system",
      `注入失败（${why}），已清除进程定位；${q.length} 条排队消息保留，会话恢复活动后自动重投（连续失败达 3 次将自动降级恢复投递，不丢弃）`,
    );
  }

  // ---------- W-INJECT 排队消息落盘（防丢 + 重启回种 + 重投） ----------

  private saveQueueDisk(): void {
    try {
      const out: Record<string, QueuedInput[]> = {};
      for (const [id, q] of this.inputQueue) if (q.length) out[id] = q;
      writeFileSync(this.queueFile, JSON.stringify(out));
    } catch {}
  }

  // relay 重启回种：adopt 收养过的会话才回（防僵尸 id 堆积）；pending_inputs 不进事件流
  //（重放后为空），从同一账本重建「排队中」回显，重连端可见
  private loadQueueDisk(): void {
    try {
      const raw = JSON.parse(readFileSync(this.queueFile, "utf-8")) as Record<string, QueuedInput[]>;
      for (const [id, list] of Object.entries(raw)) {
        if (!Array.isArray(list) || list.length === 0) continue;
        if (!this.mgr.getExternal(id)) continue;
        const clean = list.filter((p) => p && typeof p.ts === "number" && typeof (p.body ?? p.text) === "string");
        if (!clean.length) continue;
        this.inputQueue.set(id, clean);
        const st = this.mgr.getExternal(id)!;
        if (!(st.pending_inputs ?? []).length) {
          this.mgr.setExternalPending(id, clean.map((p) => ({ ...p })));
        }
        console.log(`[queue-restore] ${id} ${clean.length} 条排队消息回种`);
      }
    } catch {}
  }

  // 24h 未投递的落盘排队清理（会话永久消失时的僵尸账本回收）
  private sweepStaleQueued(): void {
    const cutoff = Date.now() - 24 * 3600_000;
    let changed = false;
    for (const [id, q] of this.inputQueue) {
      const kept = q.filter((p) => p.ts >= cutoff);
      if (kept.length === q.length) continue;
      if (kept.length) this.inputQueue.set(id, kept);
      else this.inputQueue.delete(id);
      changed = true;
      this.mgr.pushExternalLog(id, "system", `${q.length - kept.length} 条超过 24 小时未能投递的排队消息已清理`);
    }
    if (changed) this.saveQueueDisk();
  }

  // hook 侧 pid 缓存（relay 会话 id = "ext-" + CLI session_id）
  private clearPidCache(sessionId: string): void {
    try {
      const raw = JSON.parse(readFileSync(this.pidCacheFile, "utf-8")) as Record<string, number>;
      delete raw[sessionId.slice(4)];
      writeFileSync(this.pidCacheFile, JSON.stringify(raw));
    } catch {}
  }

  // ---------- 事件处理 ----------

  private extId(ev: BridgeEvent): string {
    return "ext-" + ev.session_id;
  }

  private onPrompt(ev: BridgeEvent): BridgeDecision {
    const id = this.extId(ev);
    const turnStartedAt = Date.now();
    this.turnStart.set(id, turnStartedAt);
    // #292 系统通知块（后台任务通知 / slash 命令回显等）也会以 UserPromptSubmit 形态
    // 到达（CLI 把它们当 user 消息提交）：整块不作为用户消息/标题/状态摘要下发，
    // 只留 system 级过滤痕迹；回合本身是真实的（CLI 会处理该通知），照常翻 WORKING
    const rawPrompt = ev.prompt ?? "";
    const machine = isMachineUserText(rawPrompt);
    const prompt = machine ? "" : rawPrompt;
    const state = this.mgr.ensureExternal(id, ev.cwd, prompt, ev.session_id, 0, { client_source: classifyClientHint(ev.client_hint) });
    // 会话由 PreToolUse 先创建（无 prompt）：首个 prompt 到达时把文件夹名标题升级为 prompt 摘要
    //（已取到 CC 会话名的保留会话名，只补记 initial_prompt）
    if (state.external && !state.initial_prompt && prompt) {
      const title = this.named.has(id) ? state.title : deriveTitle(prompt);
      this.mgr.setExternalTitle(id, title, prompt);
    }
    this.refreshName(id, ev);
    if (!this.named.has(id) && prompt) this.mgr.requestSmartTitle(id, prompt);
    this.mgr.setExternalStatus(
      id,
      "WORKING",
      machine ? "处理系统通知（后台任务/命令回显）" : truncate(rawPrompt || "新回合", 60),
      turnStartedAt,
    );
    if (machine) {
      this.mgr.pushExternalLog(id, "system", "系统通知块已过滤（后台任务/命令回显，不入消息列表）");
      return { decision: "pass" };
    }
    if (!this.promotePending(id, rawPrompt)) {
      // 晋升未命中：可能是 CLI 回合结束对已晋升排队消息的重复 UserPromptSubmit（合并形态冲刷），
      // 60s 内已被晋升记录覆盖 → 跳过；PC 手敲重发（上一条也走 prompt 记录）不受影响
      if (!this.coveredByRecentPromote(id, rawPrompt)) {
        this.noteUserMsg(id, rawPrompt, "prompt");
        this.mgr.pushExternalLog(id, "user_message", truncate(rawPrompt, 300), undefined, { full: fullText(rawPrompt, 300) });
      }
    }
    void state;
    return { decision: "pass" };
  }

  // CC 会话名：~/.claude/sessions/<pid>.json 的 name 字段（CLI 启动数秒后异步写入，非必出现）
  // 命中则升级为标题；未命中继续在后续 prompt/Stop 上重试（有次数上限）
  private refreshName(id: string, ev: BridgeEvent): void {
    if (this.named.has(id)) return;
    if ((this.nameMisses.get(id) ?? 0) >= 8) return;
    if (this.mgr.getExternal(id)?.title_locked) return;
    const name = this.readCcSessionName(ev.session_id);
    if (name) {
      this.named.add(id);
      const state = this.mgr.getExternal(id);
      if (state && state.title !== name) this.mgr.setExternalTitle(id, name);
    } else {
      this.nameMisses.set(id, (this.nameMisses.get(id) ?? 0) + 1);
    }
  }

  private readCcSessionName(cliSessionId: string): string | null {
    try {
      const dir = path.join(homedir(), ".claude", "sessions");
      for (const f of readdirSync(dir)) {
        if (!f.endsWith(".json")) continue;
        try {
          const d = JSON.parse(readFileSync(path.join(dir, f), "utf-8")) as { sessionId?: string; name?: string };
          if (d.sessionId === cliSessionId) return d.name?.trim() || null;
        } catch {}
      }
    } catch {}
    return null;
  }

  // 外部会话的任务清单追踪（TodoWrite / TaskCreate / TaskUpdate 增量累积）
  private trackers = new Map<string, TaskTracker>();

  // transcript 已读字节偏移：PostToolUse/Stop 时增量读出助手文本推上时间线
  private transcriptOffsets = new Map<string, number>();

  // hookloop（1104 用户实锤 P0·第三对乒乓）：判死↔翻活循环台账（1h 滚动窗对计数）
  // +冻结时刻 +播报限频带（与 cliflap deadSweepAt/cliStatusAt 家族同精神独立带）
  private hookLoopPairs = new Map<string, number[]>(); // 相邻判死→翻活对时间戳（1h 滚动）
  private hookLoopFrozenAt = new Map<string, number>(); // 冻结时刻（1h 内 ≥3 对触发，1h 自然过期）
  private pendingDeathAt = new Map<string, number>(); // 最近判死时刻（death→revive 配对用）
  private sysRate = new Map<string, { at: number; n: number; total: number }>(); // (id|tag) -> 5min 播报限频带

  /** 刀2 记账：death/revive 入账；相邻 death→revive（1h 内）配成对，窗内 ≥3 对 →
   *  冻结静默判定（判死守卫强化+静默翻活抑制）并播告警一次（告警本身只此一条）。 */
  private noteLoopEvent(id: string, kind: "death" | "revive"): void {
    const now = Date.now();
    if (this.pendingDeathAt.size > 200) this.pendingDeathAt.clear(); // 会话量上限兜底
    if (kind === "death") {
      this.pendingDeathAt.set(id, now);
      return;
    }
    const deathAt = this.pendingDeathAt.get(id) ?? 0;
    this.pendingDeathAt.delete(id);
    if (!deathAt || now - deathAt > 3_600_000) return; // 无近期判死=正常接管（pm-resume 等），非循环对
    if (this.hookLoopPairs.size > 200) this.hookLoopPairs.clear();
    const pairs = (this.hookLoopPairs.get(id) ?? []).filter((t) => now - t <= 3_600_000);
    pairs.push(now);
    this.hookLoopPairs.set(id, pairs);
    if (pairs.length >= 3 && !this.loopFrozen(id)) { // R2-P1：!loopFrozen（含过期删账）——陈旧冻结条目不再阻断二次冻结
      if (this.hookLoopFrozenAt.size > 200) this.hookLoopFrozenAt.clear();
      this.hookLoopFrozenAt.set(id, now);
      this.mgr.pushExternalLog(id, "system", `检测到判死-接管循环（1h 内 ${pairs.length} 对），静默判定已冻结：以终端进程为准，hook 恢复或进程换代后自动解冻`);
    }
  }

  private loopFrozen(id: string): boolean {
    const at = this.hookLoopFrozenAt.get(id);
    if (at === undefined) return false;
    // hookloop R2-P1（B 审·冻结一次性）：过期顺手删账——陈旧条目会让 re-freeze 条件
    // （!loopFrozen）与全部抑制点同时失效后永不自愈（乒乓零制动复发）。删账后冻结可
    // 随新对再次触发（冻结可持续，非 1h 定时炸弹）。
    if (Date.now() - at >= 3_600_000) { this.hookLoopFrozenAt.delete(id); return false; }
    return true;
  }

  /** 刀3 播报限频带：同 (id,tag) 5min 带内静默计数（limited=true 应跳过播报），
   *  带首播正文；prior=历史已播带数（正文可附提示仍在循环）。 */
  private sysRateGate(id: string, tag: string): { limited: boolean; prior: number } {
    const key = `${id}|${tag}`;
    const band = this.sysRate.get(key);
    const now = Date.now();
    if (this.sysRate.size > 500) this.sysRate.clear(); // 会话量上限兜底
    if (!band || now - band.at > 300_000) {
      const prior = band?.total ?? 0;
      this.sysRate.set(key, { at: now, n: 1, total: prior + 1 });
      return { limited: false, prior };
    }
    band.n++;
    band.total++;
    return { limited: true, prior: band.n };
  }

  // #73 外部转录流式快照折叠：同一 message.id 的多行转录 = 同一条逻辑消息的增长
  // 快照（2026-09-19 实测：58 行 assistant 仅 19 个唯一 id，同 id 行文本逐行增长；
  // 个别尾行文本为空的分块 flush 伪影）。按 (sid, msgId, kind) 派生稳定日志 id 让
  // pushExternalLog 原地替换，时间线不再被增量快照刷屏；文本只增不减（最长快照
  // 胜出，空尾行不回退、等长重复快照不重复下发）。
  // DEV-133（#73 备案 P2 债转正）：id 从「boot 戳＋会话内计数」改为内容寻址纯函数
  //（见 xstreamLogId）。旧案带 boot 戳防的是「裸序号跨 boot 撞位顶掉无关旧条」，
  // 副作用是重启首读重推同一条消息必得新 id、与旧条并存成重复气泡（每重启一条，
  // 且重推条时戳=boot 时刻）；内容寻址只与同一逻辑消息撞 id——跨 boot 重推恰好
  // 顶替旧条收敛为一条，无关消息永不互撞，旧案的防护对象天然不存在。链内状态
  // 只剩 xchainBest（文本最长守卫）：id 是纯函数无缓存可失，兜底清表不再改铸 id
  private xchainBest = new Map<string, number>(); // sid|msgId|kind -> 已下发最长文本长度

  // #72 上次计入总量的 usage 元组（会话 -> "in:out:cr:cw"）：转录流式快照会把同
  // 一次调用的 usage 行重复落盘 3~7 行，同元组只累计一次，否则会话 token 总量虚高
  // 数倍（实测虚到 cache_read 2.38 亿）。水位是覆盖式，天然不受重复行影响
  private lastUsageTuple = new Map<string, string>();

  // #183 会话级 Agent/Task tool_use id 台账：tool_result 在派生后的后续批次到达
  //（fg 数分钟、bg 回执虽快也可能跨批），届时本批 agentUses 已不含派生时的 use，
  // 没有这本台账 result 就配不上对（公司机 hook 断链会话 fg 结束信号丢失的根源）。
  // 扫描 assistant 行时顺手记，会话/条目双重封顶防膨胀
  private agentUseLedger = new Map<string, Set<string>>();

  // 转录末条形态：assistant 消息整条完成才落盘（生成期间零写入，纯思考可达分钟级），
  // 静默 ≠ 回合结束。可靠区分：末条是纯文本 assistant 消息 = 回合自然结束；
  // 末条是 tool_use（工具执行中）或 tool_result/新 prompt（下一条消息生成中）= 仍在回合内
  private turnShape = new Map<string, "tool" | "gen" | "end">();

  // hooks 不携带助手输出——从 transcript JSONL 增量提取 assistant 文本块。
  // 首见（或文件变小=轮转）只取最后一条，避免把历史回复全量刷进时间线；
  // #276 件三：水合穿孔翻活——重启/轮转后首读 tail 时以「进程活」为证据恢复接管。
  // 与 !firstRead 增量路径（转录增长=活动，含 hookRecent/noHookIds 语义）正交：
  // 这里只处理「offset 丢失的重建水合」，pid 可发现且活 → 状态翻活＋定位重绑＋
  // historical 翻案（idle_archived 刻意沉底除外）。幂等：仅 DONE/ERROR 态进，
  // 已 WORKING 跳过；每会话每次水合最多翻一次，Stop/SessionEnd 权威收尾照常兜底。
  private reviveOnHydrate(id: string): void {
    const st = this.mgr.getExternal(id);
    if (!st || st.idle_archived) return;
    if (st.status !== "DONE" && st.status !== "ERROR") return;
    const alivePid = this.findAliveCliProcess(id);
    if (!alivePid) return; // 无进程证据不翻（死卡/盲卡保持终态语义）
    // hookloop R2-P2-1（A+B converge·口序）：pid 换代清账先于冻结闸——原序冻结中换代
    // 不能解冻，而冻结告警承诺「进程换代后自动解冻」（口②名存实亡）。换代=新生命周期，
    // 上一代循环台账不跨代记账；清账后再判冻结（同代残留循环仍抑制）。
    if (st.cli_pid && st.cli_pid !== alivePid) {
      this.hookLoopPairs.delete(id);
      this.hookLoopFrozenAt.delete(id);
      this.pendingDeathAt.delete(id);
    }
    // hookloop 刀2：乒乓冻结抑制——判死↔接管 1h 内 ≥3 对即冻结静默翻活（状态定格，
    // 以进程为凭）。冻结只抑制「静默证据」翻活；「转录在写」硬活证据路径（pushAssistantTexts
    // 增量分支）不受冻结——pm-resume/接管自愈链（#276/#50）保持完整。
    if (this.loopFrozen(id)) {
      console.log(`[bridge] revive-on-hydrate 抑制：sid=${id.slice(0, 12)} 乒乓冻结中（静默翻活停摆——hookloop 刀2）`);
      return;
    }
    if (st.cli_pid !== alivePid) this.mgr.setExternalCliPid(id, alivePid);
    if (st.historical) st.historical = false;
    this.mgr.setExternalStatus(id, "WORKING", "重启接管：终端进程仍在运行");
    // hookloop 刀2/3：翻活记账（与判死配对成乒乓对）+播报限频带
    this.noteLoopEvent(id, "revive");
    const gate = this.sysRateGate(id, "revive-takeover");
    if (!gate.limited) this.mgr.pushExternalLog(id, "system", `重启后检测到终端进程仍在运行，恢复会话接管（状态翻活＋定位重绑）${gate.prior > 0 ? `（前带已播 ${gate.prior} 次——限频）` : ""}`);
  }

  // 只读到行尾完整处，半行留给下次读（转录文件是追加写）。
  private pushAssistantTexts(id: string, transcriptPath?: string): void {
    if (!transcriptPath) return;
    try {
      const fstat = statSync(transcriptPath);
      const size = fstat.size;
      // #276 ③：转录新鲜度——文件 mtime（最后写入时刻）。else 翻活门用：久休转录的
      // 滞后增量（结尾 flush/时钟漂移/挂载盘批量同步）不是活跃，不得翻绿灯拉活跃区
      const fileMtime = Math.round(fstat.mtimeMs);
      const prev = this.transcriptOffsets.get(id);
      let start: number;
      let firstRead = false;
      if (prev === undefined || prev > size) {
        start = Math.max(0, size - 512 * 1024);
        firstRead = true;
      } else if (prev === size) {
        return;
      } else {
        start = prev;
      }
      const fd = openSync(transcriptPath, "r");
      const len = size - start;
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, start);
      closeSync(fd);
      const raw = buf.toString("utf-8");
      const end = raw.lastIndexOf("\n");
      if (end < 0) return;
      this.transcriptOffsets.set(id, start + Buffer.byteLength(raw.slice(0, end + 1), "utf-8"));
      // #276 件三：水合墙穿孔——首读（offset 丢失＝重启/轮转后的重建水合）只重建
      // 不翻活，空闲活会话（转录无增量，!firstRead 块永不进）重启后 DONE 恒死
      //（1026 rea 实证：tail 帧在流、updated_at 在动、status 永不翻＝半接管）。
      // 穿孔以「进程活」为翻活证据（非转录增量）：findAliveCliProcess 三源链＝cli_pid
      // 注册 → pidCache → ps 快照 argv sid 匹配（--resume/--session-id 形态；无 cwd
      // 兜底源——#276 cwd 段属 reconcilePidsFromProcesses 定位链，不经本穿孔）；找不
      // 到进程不翻（终态语义保持，死卡不误翻）
      if (firstRead) this.reviveOnHydrate(id);
      if (!firstRead) {
        if (this.lastGrow.size > 200) this.lastGrow.clear(); // 兜底上限（普通会话也在记账）
        this.lastGrow.set(id, Date.now());
        // #363 压缩完继续回合 → 转录恢复增长即清压缩标志（自动压缩后 hook 事件可能迟到）
        this.mgr.setExternalCompacting(id, false);
        const st0 = this.mgr.getExternal(id);
        // 增量增长落在 DONE 态 = 无 hook 会话（hook 会话回合首事件 UserPromptSubmit
        // 早已翻 WORKING）：翻 WORKING 让手机呼吸灯/工作状态随转录实时走。
        // ERROR 态同理——relay 重启会把无 pid 的外部会话误标 ERROR，没有 hook 事件
        // 就永远无自愈路径；转录在写 = CLI 活着。顺带清 historical：重启遗留的
        // "仅可查看"标记在会话被证活后必须解除，否则设备端永远发不了消息。
        // hook 刚活过（≤15s 有事件到达）的 DONE 是回合正常收尾：Stop 置 DONE 后转录
        // 还会补写 usage/metadata 尾行，此时增长不是"无 hook 会话"证据——不回标，
        // 否则回合刚结束就被兜底文案回潮覆盖（2026-10-09 redbook 会话实测）
        const hookRecent = Date.now() - (this.lastHookAt.get(id) ?? 0) < 15_000;
        if (st0 && !hookRecent && (st0.status === "DONE" || st0.status === "ERROR")) {
          // #257（件三）定性前先验活进程：「转录在写 + 一阵子没 hook 事件」不必然是
          // 「无 hook 会话」——注册空窗（重启后定位丢失/陈旧、hook 事件未达或丢失）里
          // 真身活着照写转录。活进程在场 = CLI 带 hook 配置（正常/恢复进程都装 hook），
          // 误进 noHookIds 会把 Stop 权威收尾降级成 90s 静默启发，且「无 hook 会话」
          // 文案误导排障方向——与 #257 分身同源（都是「relay 不知道进程活着」的误判）
          const alivePid = this.findAliveCliProcess(id);
          if (alivePid) {
            if (st0.cli_pid !== alivePid) this.mgr.setExternalCliPid(id, alivePid); // 顺带重定位（空窗自愈）
            this.mgr.setExternalStatus(id, "WORKING", "转录活跃（进程在，hook 事件未达）");
          } else {
            // #276 ③ 新鲜度门：文件 mtime 距今 > 5min = 久休转录的滞后增量（结尾
            // flush/挂载盘批量同步等），不是活跃——不翻绿灯不进 noHookIds（公司侧
            // test.71 实锤 6 张久休卡被拉活跃区仅 1 真活）。真活跃（用户刚敲键，
            // mtime 新）照旧翻活，regrowth 政体不变
            const nohookStaleMs = Number(process.env.CCR_NOHOOK_STALE_MS) > 0 ? Number(process.env.CCR_NOHOOK_STALE_MS) : 5 * 60_000;
            if (Date.now() - fileMtime <= nohookStaleMs) {
              this.noHookIds.add(id);
              if (!this.turnStart.has(id)) this.turnStart.set(id, Date.now());
              this.mgr.setExternalStatus(
                id,
                "WORKING",
                st0.status === "ERROR" ? "转录活跃（自愈：重启误标错误）" : "转录活跃（无 hook 会话）",
              );
            }
          }
        }
        if (st0?.historical) st0.historical = false;
      }
      const entries: { kind: "assistant_text" | "thinking" | "tool_use" | "tool_result"; text: string; tool?: string; detail?: string; msgId?: string }[] = [];
      const enqueues: string[] = [];
      const steers: string[] = [];
      const userTexts: string[] = []; // 本批真实用户 prompt 行（晋升 pending 用）
      // 类 CLI 摘要素材（#212）：无 hook/自愈会话的状态行从转录批次派生，
      // 不再长期停留在"转录活跃/自愈"这类兜底文案上
      let lastTool: { name: string; input: Record<string, unknown> } | null = null;
      let thinkPreview = "";
      // 末条形态：tool=悬置 tool_use / gen=回合推进中 / end=纯文本收尾；null=窗口内无相关行
      let shape: "tool" | "gen" | "end" | null = null;
      const taskOps: TaskOp[] = [];
      const agentNotifs: string[] = []; // 后台子 Agent 完成通知里的 tool-use-id
      const agentUses: { id: string; input: unknown; ts: number }[] = []; // Agent/Task tool_use 块（真实 call id + 行时刻）
      // #183 Agent/Task 的 tool_result（user 行，按 tool_use_id 配对）：CLI 的 Agent 工具
      // run_in_background 仅显式传参时进 tool_use input（缺省即后台的默认形态下字段
      // 不序列化，hook/转录都拿不到；2026-09-24 transcript 实测：显式 false 在、缺省无键），
      // 唯一可靠 bg 判据是 result 文本的「Async agent launched」异步启动回执前缀；
      // 前台 result 则是真实完成信号（hook 断链会话 fg 子 Agent 的结束兜底）
      const agentResults = new Map<string, { async: boolean; at: number }>();
      const creates = this.taskCreateSet(id);
      let removes = 0;
      // token 用量/模型：assistant 条目自带 usage（逐条 API 调用量，累加为会话总量）
      let usageIn = 0;
      let usageOut = 0;
      let usageCr = 0;
      let usageCw = 0;
      let usageSeen = false;
      let ctxLast = 0; // 本轮增量中最后一条 assistant 的上下文水位（覆盖式）
      let model = "";
      // #157 窗口内最后一条记录的真实时刻：firstRead 水合（任务清单/usage/输出物/
      // 子代理重建）记账用它——relay 重启后这批"重放态"写入若刷 Date.now()，全部
      // 会话的最后活跃时间会被伪造成重启时刻（晨启公司 relay 全表"当前时间"根因）
      let lastTs = 0;
      for (const line of raw.slice(0, end).split("\n")) {
        const tm = /"timestamp":\s*"([^"]+)"/.exec(line);
        if (tm) {
          const tt = Date.parse(tm[1]);
          if (Number.isFinite(tt)) lastTs = tt;
        }
        // #212 W-SESSLABEL：custom/ai 标题行识别——CLI 换任务/用户 /rename 都以追加新
        // 标题行落盘，增量跟随即实时同步终端标签（titleScanned 一次闸管不着这里）。
        // 标题行非 assistant/user/attachment 等任何已识别形态，对其余逻辑（shape/
        // userTexts/taskOps/usage…）零贡献，识别后即走
        if (line.includes('"ai-title"') || line.includes('"custom-title"')) {
          const t = titleFromLine(line);
          if (t) this.maybeApplyTranscriptTitle(id, t.custom || t.ai);
          continue;
        }
        // 后台子 Agent 完成通知：作为 user 消息或 attachment 行出现，取 tool-use-id 配对收尾
        //（捕获到 "<" 为止：不受 JSON 对闭合标签斜杠的转义影响）
        if (line.includes("<task-notification>")) {
          const m = /<tool-use-id>([^<]+)/.exec(line);
          if (m && m[1].trim()) agentNotifs.push(m[1].trim());
          continue;
        }
        // 宽容匹配：标准 CLI 转录是紧凑 JSON，但手写/第三方工具可能带空格
        if (/"type":\s*"queue-operation"/.test(line)) {
          try {
            const j = JSON.parse(line) as { operation?: string; content?: string };
            if (j.operation === "enqueue" && typeof j.content === "string" && j.content.trim()) enqueues.push(j.content);
            else if (j.operation === "remove") removes++;
          } catch {}
          continue;
        }
        if (/"type":\s*"attachment"/.test(line)) {
          try {
            const j = JSON.parse(line) as { attachment?: { type?: string; prompt?: string } };
            if (j.attachment?.type === "queued_command" && typeof j.attachment.prompt === "string" && j.attachment.prompt.trim()) {
              steers.push(j.attachment.prompt);
            }
          } catch {}
          continue;
        }
        if (!/"type":\s*"assistant"/.test(line)) {
          // 非 assistant 行（tool_result / 新 prompt / system 等）：回合仍在推进——
          // tool_result 之后 CLI 必生成下一条消息，prompt 之后同样
          shape = "gen";
          // 真实用户 prompt 行（string content 或纯 text 块数组；含 tool_result 等混合块整行跳过）：
          // 提取出来晋升 pending——hook 死亡/无 hook 会话的 UserPromptSubmit 断流由转录兜底
          if (userTexts.length < 16 && /"type":\s*"user"/.test(line)) {
            try {
              const j = JSON.parse(line) as { isMeta?: boolean; message?: { content?: unknown } };
              const c = j.message?.content;
              let t = "";
              if (!j.isMeta && typeof c === "string") t = c;
              else if (
                !j.isMeta &&
                Array.isArray(c) &&
                c.every((b) => b && typeof b === "object" && (b as { type?: string }).type === "text")
              ) {
                t = (c as { text?: unknown }[]).map((b) => (typeof b.text === "string" ? b.text : "")).join("");
              }
              t = t.trim();
              // #292 系统包装块（后台任务通知/命令回显/系统提醒）与含后台任务输出
              // 路径的机器文本不作为用户输入（规则单源在 summarizer.isMachineUserText）
              if (t && !isMachineUserText(t)) userTexts.push(t);
            } catch {}
          }
          // user 行的 tool_result：TaskCreate 的结果文本（"Task #N created successfully"）
          if (line.includes("created successfully")) {
            try {
              const j = JSON.parse(line) as { message?: { content?: unknown[] } };
              if (Array.isArray(j.message?.content)) Bridge.collectTaskOps(j.message.content, taskOps, creates);
            } catch {}
          }
          // #183 Agent/Task 的 tool_result 配对（台账命中 = 此 result 属于子 Agent 派生；
          // 台账在扫描 assistant 行时顺手记，跨批次持久）：后台派生 CLI 立即回
          // 「Async agent launched successfully…」启动回执（bg 判据），前台 result 是
          // 真实完成（fg 收尾信号）。lastTs 即本行时刻（行首刚更新过）
          if (line.includes('"tool_result"')) {
            const led = this.agentUseLedger.get(id);
            if (led?.size) {
              try {
                const j = JSON.parse(line) as { message?: { content?: unknown[] } };
                if (Array.isArray(j.message?.content)) {
                  for (const b of j.message.content) {
                    const blk = b as { type?: string; tool_use_id?: unknown; content?: unknown };
                    if (blk?.type !== "tool_result" || typeof blk.tool_use_id !== "string" || !blk.tool_use_id) continue;
                    if (!led.has(blk.tool_use_id)) continue;
                    let t = "";
                    if (typeof blk.content === "string") t = blk.content;
                    else if (Array.isArray(blk.content)) {
                      t = (blk.content as { type?: string; text?: unknown }[])
                        .map((x) => (x?.type === "text" && typeof x.text === "string" ? x.text : ""))
                        .join("");
                    }
                    agentResults.set(blk.tool_use_id, { async: t.startsWith("Async agent launched"), at: lastTs || Date.now() });
                  }
                }
              } catch {}
            }
          }
          continue;
        }
        try {
          const j = JSON.parse(line) as { message?: { id?: unknown; content?: unknown[]; usage?: Record<string, unknown>; model?: unknown } };
          const mu = j.message?.usage;
          if (mu && typeof mu === "object") {
            const inc = (v: unknown) => (typeof v === "number" && v > 0 ? v : 0);
            const tuple = `${inc(mu.input_tokens)}:${inc(mu.output_tokens)}:${inc(mu.cache_read_input_tokens)}:${inc(mu.cache_creation_input_tokens)}`;
            // 同元组重复行（流式快照）只计一次总量；零值行（流中断 glitch）不计不记账
            if (tuple !== "0:0:0:0" && tuple !== this.lastUsageTuple.get(id)) {
              if (this.lastUsageTuple.size > 200) this.lastUsageTuple.clear();
              this.lastUsageTuple.set(id, tuple);
              usageIn += inc(mu.input_tokens);
              usageOut += inc(mu.output_tokens);
              usageCr += inc(mu.cache_read_input_tokens);
              usageCw += inc(mu.cache_creation_input_tokens);
            }
            usageSeen = true;
            ctxLast = inc(mu.input_tokens) + inc(mu.cache_read_input_tokens) + inc(mu.cache_creation_input_tokens);
          }
          if (typeof j.message?.model === "string" && j.message.model) model = Bridge.modelDisplayName() ?? j.message.model;
          // #73 增长链锚点：同一条消息的流式快照行共享 message.id（msg_*），链按它
          // 识别；缺 id（异常转录）退化为旧行为——每行独立条目，不折叠也不误合
          const msgId = typeof j.message?.id === "string" && j.message.id ? j.message.id : "";
          const content = j.message?.content;
          if (!Array.isArray(content)) continue;
          Bridge.collectTaskOps(content, taskOps, creates);
          const texts: string[] = [];
          const thinks: string[] = [];
          // z.ai 内置工具桥的展示文本（过程噪声，常带超长 URL/字面 \n 的 JSON）：
          // 归工具类日志，客户端"消息"视图按 kind 过滤即自动隐藏。
          // 先收集：content 顺序上 zai 注入对（调用→结果）在正文之前，循环内即时
          // push 会排在 thinking/正文之前，时间线倒挂
          const zaiEntries: { kind: "tool_use" | "tool_result"; text: string; tool: string; detail: string }[] = [];
          // #265 混合形态（正文+桥文本同块）拆出的段：位于正文之后，排在 zaiEntries 后
          const zaiMixed: { kind: "tool_use" | "tool_result"; text: string; tool: string; detail: string }[] = [];
          let hasToolUse = false;
          for (const b of content) {
            if (!b || typeof b !== "object") continue;
            const blk = b as { type?: string; text?: unknown; thinking?: unknown; name?: unknown; id?: unknown };
            if (blk.type === "text" && typeof blk.text === "string") {
              // #292 块首系统包装块（zai 图片占位提醒等系统注入与正文同块）：
              // 剥离后再进正文/桥识别，纯包装块整条不产生消息
              const clean = stripLeadingSystemBlocks(blk.text);
              if (!clean) continue;
              const zn = zaiToolName(clean);
              if (zn) {
                hasToolUse = true;
                zaiEntries.push({ kind: "tool_use", text: `zai 内置 ${zn.slice(4)} 调用`, tool: zn, detail: capDetail(clean, 2000) });
                continue;
              }
              if (isZaiOutput(clean)) {
                zaiEntries.push({ kind: "tool_result", text: "zai 内置工具结果", tool: "zai", detail: capDetail(clean, 2000) });
                continue;
              }
              // 混合形态：正文尾部被 z.ai append 了桥调用/输出（#265）——拆段，
              // 前后正文保留，桥段归工具日志
              const { body, segs } = splitZaiText(clean);
              for (const sg of segs) {
                if (sg.kind === "tool_use") hasToolUse = true;
                zaiMixed.push({
                  kind: sg.kind,
                  text: sg.kind === "tool_use" ? `zai 内置 ${sg.tool.slice(4)} 调用` : "zai 内置工具结果",
                  tool: sg.kind === "tool_use" ? sg.tool : "zai",
                  detail: capDetail(sg.raw, 2000),
                });
              }
              if (body) texts.push(body);
            }
            else if (blk.type === "thinking" && typeof blk.thinking === "string") {
              thinks.push(blk.thinking);
              if (!thinkPreview) thinkPreview = blk.thinking;
            } else if (blk.type === "tool_use") {
              hasToolUse = true;
              lastTool = {
                name: typeof blk.name === "string" ? blk.name : "",
                input: ((b as { input?: unknown }).input ?? {}) as Record<string, unknown>,
              };
              if (blk.name === "Agent" || blk.name === "Task") {
                const uid = typeof blk.id === "string" ? blk.id : "";
                agentUses.push({ id: uid, input: (b as { input?: unknown }).input, ts: lastTs || Date.now() });
                // #183 use id 台账：result 在派生后的后续批次到达（fg 数分钟、bg 回执
                // 也可能跨批），届时本批 agentUses 已不含派生时的 use——没有这本台账
                // result 永远配不上对。双重封顶防膨胀
                if (uid) {
                  if (this.agentUseLedger.size > 200) this.agentUseLedger.clear();
                  let led = this.agentUseLedger.get(id);
                  if (!led) {
                    led = new Set();
                    this.agentUseLedger.set(id, led);
                  }
                  if (led.size > 300) led.clear();
                  led.add(uid);
                }
              }
            }
          }
          shape = hasToolUse ? "tool" : "end";
          // content 顺序上 thinking 在正文之前；每行各合并为一条。
          // 混合拆出的桥段在正文之后（append 形态所致），排在正文后
          const th = thinks.join("\n").trim();
          if (th) entries.push({ kind: "thinking", text: th, msgId });
          entries.push(...zaiEntries);
          const tx = texts.join("\n").trim();
          if (tx) entries.push({ kind: "assistant_text", text: tx, msgId });
          entries.push(...zaiMixed);
        } catch {}
      }
      // 末条形态记账（首读也算：relay 重启可能正落在回合中途）
      if (shape !== null) {
        if (this.turnShape.size > 200) this.turnShape.clear();
        this.turnShape.set(id, shape);
      }
      // 类 CLI 摘要升级（#212）：无 hook 会话（持续）与刚从兜底文案翻 WORKING 的会话，
      // 用本批最后一条 tool_use / thinking 预览替代"转录活跃/自愈"类占位文本；
      // 有 hook 的会话 PreToolUse 自带更及时的摘要，不碰
      if (!firstRead) {
        const derived = lastTool
          ? summarizeToolUse(lastTool.name || "tool", lastTool.input)
          : thinkPreview
            ? `思考中: ${truncate(thinkPreview, 60)}`
            : "";
        const st1 = this.mgr.getExternal(id);
        if (
          derived &&
          st1 &&
          st1.status === "WORKING" &&
          derived !== st1.action_summary &&
          (this.noHookIds.has(id) || /^转录活跃|^自愈：/.test(st1.action_summary ?? ""))
        ) {
          this.mgr.setExternalStatus(id, "WORKING", derived); this.streamDeltaStart(id);
        }
      }
      // 首读（relay 重启/新接入）只回放最后一条正文，thinking 不回放避免刷屏；排队台账不回放（陈旧）
      // 水合记账时刻（#157）：首读重建的一切状态写入都记转录最后时刻，非首读（真实
      // 增量）保持缺省 = 当下。DEV-125 Fix B：上移至此供首读重推同用——重推条目带
      // occurred_at=转录真实时刻，不再被 pushExternalLog 的 Date.now() 洗成 boot 时刻
      const hydrateAt = firstRead && lastTs > 0 ? lastTs : undefined;
      const emit = firstRead ? entries.filter((e) => e.kind === "assistant_text").slice(-1) : entries;
      for (const e of emit) this.emitTranscriptEntry(id, e, hydrateAt);
      if (!firstRead) {
        for (const t of enqueues) this.onQueueEnqueue(id, t);
        for (const t of steers) this.onSteerDelivered(id, t);
        if (removes > steers.length) this.onQueueDiscard(id, removes - steers.length);
        // hook 断流兜底：transcript 用户行晋升 pending。只晋升不新记（防与 UPS hook 双记）：
        // hook 在时 UPS 先到先晋升、这里无匹配静默；hook 死时这里补位——根治消息滞留排队闪烁
        for (const t of userTexts) this.promotePending(id, t);
      }
      // 子 Agent：先补/升级 tool_use 条目（同批快速完成时通知才有配对目标），再按通知收尾
      for (const u of agentUses) this.observeAgentUse(id, u, hydrateAt, agentResults.get(u.id));
      agentResults.forEach((r, tuId) => this.applyAgentResult(id, tuId, r, hydrateAt));
      for (const n of agentNotifs) this.closeSubagentByNotification(id, n, hydrateAt);
      // 任务清单：CLI 任务存储目录优先（权威、变更检测防重发），无目录再 transcript 回放/增量。
      // store 命中过至少一次后目录消失（CLI 清理/换代）不再回退 tracker——陈旧基线会覆写权威快照
      const storeTodos = this.readTaskStore(id);
      if (storeTodos) {
        const j = JSON.stringify(storeTodos);
        if (this.lastTodos.get(id) !== j) {
          if (this.lastTodos.size > 60) this.lastTodos.clear();
          this.lastTodos.set(id, j);
          this.mgr.setTodos(id, storeTodos, hydrateAt);
        }
      } else if (!this.lastTodos.has(id)) {
        if (firstRead) this.replayTaskHistory(id, transcriptPath, hydrateAt);
        else if (taskOps.length) {
          const tr = this.ensureTracker(id);
          for (const op of taskOps) {
            const todos = op.result ? tr.feedResult(op.result) : tr.feed(op.tool as string, op.input);
            if (todos) this.mgr.setTodos(id, todos, hydrateAt);
            // #160 编号回填（转录兜底）：hook 断流时 PostToolUse 不来，转录的
            // "Task #N created successfully" 配对 callId 也能把无号首行原地替换成带号
            if (op.result && op.callId) {
              const orig = this.mgr.getExternalLogs(id).find((e) => e.id === op.callId);
              if (orig && !orig.text.startsWith("#")) {
                this.mgr.pushExternalLog(id, "tool_use", `#${op.result.task.id} ${orig.text}`, "TaskCreate", {
                  id: op.callId,
                  ...(orig.detail ? { detail: orig.detail } : {}),
                });
              }
            }
          }
        }
      }
      // #35 输出物：首读全文件回放重建（转录轮转/shrink 重触 firstRead 也安全——
      // setArtifacts 整体替换，天然幂等不双计）
      if (firstRead) this.replayArtifacts(id, transcriptPath, hydrateAt);
      if (usageSeen || model) {
        // 首读以窗口内条目做种子（relay 重启后的近似值）；此后增量累加
        let u = this.extUsage.get(id);
        if (!u || firstRead) {
          if (this.extUsage.size > 60) this.extUsage.clear();
          u = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, model: "", ctx: 0 };
          this.extUsage.set(id, u);
        }
        u.input += usageIn;
        u.output += usageOut;
        u.cacheRead += usageCr;
        u.cacheWrite += usageCw;
        if (usageSeen) u.ctx = ctxLast;
        if (model) u.model = model;
        this.mgr.setExternalUsage(
          id,
          { input_tokens: u.input, output_tokens: u.output, cache_read_input_tokens: u.cacheRead, cache_creation_input_tokens: u.cacheWrite },
          u.model || undefined,
          u.ctx || undefined,
          hydrateAt,
        );
      }
    } catch {}
  }

  // #73 转录条目下发（pushAssistantTexts 专用）：带 msgId 的 assistant_text/
  // thinking 走增长链——同 key 复用稳定日志 id（pushExternalLog 原地替换），文本
  // 只增不减（空尾行 flush 伪影不回退、等长重复快照不重复下发）；zai/工具类条目
  // 无 msgId，维持旧语义（每条独立）
  private emitTranscriptEntry(
    id: string,
    e: { kind: "assistant_text" | "thinking" | "tool_use" | "tool_result"; text: string; tool?: string; detail?: string; msgId?: string },
    occurredAt?: number, // DEV-125 Fix B：首读重推传转录真实时刻（扫描窗 lastTs，与 hydrateAt 同源）；增量路径不传=维持当下时戳语义
  ): void {
    let logId: string | undefined;
    if ((e.kind === "assistant_text" || e.kind === "thinking") && e.msgId) {
      const key = `${id}|${e.msgId}|${e.kind}`;
      // DEV-133：内容寻址稳定 id（纯函数）——boot 内增长链与跨 boot 首读重推同 id，
      // 顶替收敛；不再有按 boot 改铸的计数 id（旧「链内中途被清=拆回两条」的兜底
      // 代价也随之消失——id 无缓存可失，只剩文本最长守卫）
      logId = xstreamLogId(id, e.msgId, e.kind);
      const best = this.xchainBest.get(key) ?? 0;
      if (e.text.length <= best) return; // 回退/重复快照：保持已下发的更长文本
      this.xchainBest.set(key, e.text.length);
      if (this.xchainBest.size > 400) this.xchainBest.clear(); // 兜底上限（代价=守卫失忆一次，id 稳定性不受影响）
    }
    this.mgr.pushExternalLog(id, e.kind, truncate(e.text, 400), e.tool, {
      full: fullText(e.text, 400),
      ...(e.detail ? { detail: e.detail } : {}),
      ...(logId ? { id: logId } : {}),
      ...(occurredAt ? { occurred_at: occurredAt } : {}),
    });
  }

  // 文件改动统计：Edit/Write/MultiEdit/NotebookEdit 结果的 +/- 行累计（统计页数据源）。
  // #35 同点位顺路喂输出物清单（mergeArtifact 咽喉点）；增删行/新建判定统一走
  // fileEditMetrics（+++ / --- 头行不计入，修掉旧内联计数的小高估）
  private feedFileStats(id: string, ev: BridgeEvent): void {
    const tool = ev.tool_name ?? "";
    if (tool !== "Edit" && tool !== "Write" && tool !== "MultiEdit" && tool !== "NotebookEdit") return;
    const r = ev.tool_response as
      | { structuredPatch?: unknown; content?: unknown; filePath?: unknown; file_path?: unknown }
      | null
      | undefined;
    if (!r || typeof r !== "object") return;
    const m = fileEditMetrics(r);
    if (!m) return;
    const input = (ev.tool_input ?? {}) as { file_path?: unknown };
    const file =
      typeof r.filePath === "string" ? r.filePath :
      typeof r.file_path === "string" ? r.file_path :
      typeof input.file_path === "string" ? input.file_path :
      "(未知文件)";
    let st = this.extFileStats.get(id);
    if (!st) {
      st = { files: new Set(), added: 0, deleted: 0 };
      if (this.extFileStats.size > 60) this.extFileStats.clear();
      this.extFileStats.set(id, st);
    }
    st.files.add(file);
    st.added += m.adds;
    st.deleted += m.dels;
    this.mgr.setExternalStats(id, { files_changed: st.files.size, lines_added: st.added, lines_deleted: st.deleted });
    // 输出物清单（"(未知文件)"在 mergeArtifact 内挡掉；相对路径由其以 cwd 补全）
    this.mgr.mergeArtifact(id, { path: file, tool, adds: m.adds, dels: m.dels, created: m.created, ts: Date.now() });
  }

  // #35 输出物回放：转录全文件分块扫（先例 replayTaskHistory 的读法）。
  // tool_use 行（四类文件工具，入参含 file_path）记 callId → {tool, path}，
  // tool_result 行按 tool_use_id 配对回取结构化结果；行门 = file_path/filePath/
  // structuredPatch/gitDiff（配对两侧任一必含其一，未命中行直接跳过省 JSON.parse）。
  // at：水合记账时刻（#157）
  private replayArtifacts(id: string, path: string, at?: number): void {
    const items: { path: string; tool: string; adds: number; dels: number; created: boolean; ts: number }[] = [];
    const uses = new Map<string, { tool: string; path: string }>();
    try {
      const size = statSync(path).size;
      const fd = openSync(path, "r");
      const CHUNK = 8 * 1024 * 1024;
      const buf = Buffer.alloc(CHUNK);
      let carry = "";
      for (let pos = 0; pos < size; ) {
        const n = readSync(fd, buf, 0, CHUNK, pos);
        if (n <= 0) break;
        const text = carry + buf.toString("utf-8", 0, n);
        const lines = text.split("\n");
        carry = lines.pop() ?? "";
        for (const line of lines) {
          const hasFileKw =
            line.includes("file_path") || line.includes("filePath") ||
            line.includes("structuredPatch") || line.includes("gitDiff");
          // 结果行可能只带 type/content（无 filePath/patch 关键字）——有账目待配对时
          // 也放行 tool_use_id 行（无账目时纯布尔短路，不付 JSON.parse 成本）
          if (!hasFileKw && !(uses.size > 0 && line.includes("tool_use_id"))) continue;
          type TrLine = { timestamp?: unknown; message?: { content?: unknown }; tool_use_result?: unknown };
          let j: TrLine | null = null;
          try {
            j = JSON.parse(line) as TrLine;
          } catch {
            continue;
          }
          if (!j || !Array.isArray(j.message?.content)) continue;
          const parsed = typeof j.timestamp === "string" ? Date.parse(j.timestamp) : NaN;
          const at = Number.isFinite(parsed) ? parsed : Date.now();
          for (const b of j.message.content) {
            if (!b || typeof b !== "object") continue;
            const blk = b as { type?: string; name?: unknown; id?: unknown; input?: unknown; tool_use_id?: unknown; content?: unknown };
            if (blk.type === "tool_use") {
              const name = typeof blk.name === "string" ? blk.name : "";
              if (name !== "Write" && name !== "Edit" && name !== "MultiEdit" && name !== "NotebookEdit") continue;
              const fp = (blk.input as { file_path?: unknown } | null)?.file_path;
              if (typeof fp === "string" && fp && typeof blk.id === "string") {
                uses.set(blk.id, { tool: name, path: fp });
                if (uses.size > 512) uses.delete(uses.keys().next().value as string);
              }
            } else if (blk.type === "tool_result" && typeof blk.tool_use_id === "string") {
              const use = uses.get(blk.tool_use_id);
              if (!use) continue;
              uses.delete(blk.tool_use_id);
              const m = fileEditMetrics(j.tool_use_result ?? blk.content);
              if (m) items.push({ path: use.path, tool: use.tool, adds: m.adds, dels: m.dels, created: m.created, ts: at });
            }
          }
        }
        pos += n;
      }
      closeSync(fd);
    } catch {
      return;
    }
    this.mgr.setArtifacts(id, items, at);
  }

  // 首见/轮转（firstRead）：全文件回放任务工具调用重建完整清单。
  // 旧方案靠 hook 事件增量累积，relay 每次重启都从零开始（手机端 7/18 ≠ 实际的根因）；
  // transcript 是唯一完整事实源。预过滤 + 分块读，108MB 转录一次性扫描 ~1s。
  // 工具串行执行，use/result 按文件顺序回放即可正确配对（callId 交集做结果匹配）。
  // at：水合记账时刻（#157）——回放产出的清单写入不得刷"当下"
  private replayTaskHistory(id: string, path: string, at?: number): void {
    const ops: TaskOp[] = [];
    const creates = new Set<string>();
    try {
      const size = statSync(path).size;
      const fd = openSync(path, "r");
      const CHUNK = 8 * 1024 * 1024;
      const buf = Buffer.alloc(CHUNK);
      let carry = "";
      for (let pos = 0; pos < size; ) {
        const n = readSync(fd, buf, 0, CHUNK, pos);
        if (n <= 0) break;
        const text = carry + buf.toString("utf-8", 0, n);
        const lines = text.split("\n");
        carry = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.includes("TaskCreate") && !line.includes("TaskUpdate") && !line.includes("TodoWrite") && !line.includes("created successfully")) continue;
          try {
            const j = JSON.parse(line) as { message?: { content?: unknown[] } };
            if (Array.isArray(j.message?.content)) Bridge.collectTaskOps(j.message.content, ops, creates);
          } catch {}
        }
        pos += n;
      }
      closeSync(fd);
    } catch {
      return;
    }
    const tr = new TaskTracker();
    this.trackers.set(id, tr);
    for (const op of ops) {
      const todos = op.result ? tr.feedResult(op.result) : tr.feed(op.tool as string, op.input);
      if (todos) this.mgr.setTodos(id, todos, at);
    }
  }

  // transcript content 块 → 任务操作序列（tool_use 直接收；tool_result 仅认已见 TaskCreate 的
  // "Task #N created successfully" 文本，经 callId 配对回填真实任务号）
  private static collectTaskOps(content: unknown[], ops: TaskOp[], creates: Set<string>): void {
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      const blk = b as { type?: string; name?: unknown; input?: unknown; id?: unknown; tool_use_id?: unknown; content?: unknown };
      if (blk.type === "tool_use") {
        const name = typeof blk.name === "string" ? blk.name : "";
        if (name !== "TaskCreate" && name !== "TaskUpdate" && name !== "TodoWrite") continue;
        ops.push({ tool: name, input: blk.input });
        if (name === "TaskCreate" && typeof blk.id === "string") creates.add(blk.id);
      } else if (blk.type === "tool_result" && typeof blk.tool_use_id === "string" && creates.has(blk.tool_use_id)) {
        const c = blk.content;
        const text = typeof c === "string" ? c : Array.isArray(c)
          ? (c as { type?: string; text?: unknown }[]).map((x) => (x && typeof x === "object" && x.type === "text" && typeof x.text === "string" ? x.text : "")).join("")
          : "";
        const m = /Task #(\d+) created successfully/.exec(text);
        if (m) ops.push({ result: { task: { id: Number(m[1]) } }, callId: blk.tool_use_id });
      }
    }
  }

  // 增量批次里见过的 TaskCreate callId（跨批次配对 result 用）
  private taskCalls = new Map<string, Set<string>>();

  private taskCreateSet(id: string): Set<string> {
    let set = this.taskCalls.get(id);
    if (!set) {
      if (this.taskCalls.size > 60) this.taskCalls.clear();
      set = new Set();
      this.taskCalls.set(id, set);
    }
    return set;
  }

  // CLI 任务存储目录（~/.claude/tasks/<cli_session>/*.json）：权威清单，与 /tasks 实时一致
  // （会话压缩/任务清理后也对）。目录不存在（旧版 CLI/其他会话形态）返回 null 走 transcript 兜底。
  // 直读逻辑已抽到 task-store.ts，SessionManager 30s 轮询同源（#206）
  private lastTodos = new Map<string, string>();

  private readTaskStore(id: string): TodoItem[] | null {
    return readTaskStoreTodos(id.startsWith("ext-") ? id.slice(4) : id);
  }

  // 手动刷新：清掉 JSON 变更检测的缓存，强制重读任务存储并重发（绕过"内容没变不推"）
  refreshTodos(sessionId: string): { ok: boolean; error?: string } {
    try {
      const t = this.readTaskStore(sessionId);
      this.lastTodos.delete(sessionId);
      if (t) this.mgr.setTodos(sessionId, t);
      else {
        const cur = this.mgr.getExternal(sessionId)?.todos;
        if (cur) this.mgr.setTodos(sessionId, cur.map((x) => ({ ...x })));
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  // 隐藏任务清单条目：CLI 任务存储无法外部真删——记 normKey 进隐藏集（持久化），
  // 再把当前 todos 重过一遍 setTodos（过滤在 SessionManager.setTodos 咽喉点）触发 SESSION_UPDATED。
  // 重复隐藏幂等；找不到匹配条目也回 ok（手机端有本地乐观过滤）
  hideTodo(sessionId: string, content: string): { ok: boolean; error?: string } {
    try {
      const text = content.trim();
      if (!text) return { ok: false, error: "content 不能为空" };
      addHiddenTodoKey(sessionId, normKey(text));
      const cur = this.mgr.getExternal(sessionId)?.todos;
      if (cur?.length) this.mgr.setTodos(sessionId, cur.map((x) => ({ ...x })));
      this.injectTodoDelete(sessionId, text);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  // 删除闭环：显示层靠隐藏键过滤，但 CLI 本地任务存储无法外部真删——注入一条简短
  // 指令让会话本体在下一回合把该条目从自己的任务列表同步删除，两端才不会"删了又冒回来"
  private injectTodoDelete(sessionId: string, text: string): void {
    const st = this.mgr.getExternal(sessionId);
    if (!st) return;
    const q = this.inputQueue.get(sessionId) ?? [];
    const body = `[移动端删除任务] 用户删除了任务清单条目：「${truncate(text, 120)}」。请将该条目从你的本地任务列表同步删除（任务工具置 deleted 或移除），不要重新创建或继续处理它。本条为系统通知，简短确认即可。`;
    q.push({ text: truncate(text, 60), ts: Date.now(), body });
    this.inputQueue.set(sessionId, q);
    this.saveQueueDisk();
    if ((st.status === "DONE" || st.status === "WORKING" || st.status === "ERROR") && !this.flushing.has(sessionId)) {
      void this.flushQueue(sessionId);
    }
  }

  private ensureTracker(id: string): TaskTracker {
    let tr = this.trackers.get(id);
    if (!tr) {
      if (this.trackers.size > 60) this.trackers.clear(); // 防泄漏兜底
      tr = new TaskTracker();
      // relay 重启后 tracker 丢了：用会话最后已知清单做种子（无任务号，仅保展示不丢）
      tr.seed(this.mgr.getExternal(id)?.todos ?? []);
      this.trackers.set(id, tr);
    }
    return tr;
  }

  private async onPreToolUse(ev: BridgeEvent): Promise<BridgeDecision> {
    const id = this.extId(ev);
    this.mgr.ensureExternal(id, ev.cwd, "", ev.session_id, 0, { client_source: classifyClientHint(ev.client_hint) });
    const input = (ev.tool_input ?? {}) as Record<string, unknown>;
    // 子 Agent 派生追踪（Agent/Task 双名防御别名）：Pre 到达即建 running 条目
    if (ev.tool_name === "Agent" || ev.tool_name === "Task") this.trackSubagentStart(id, ev);
    // AskUserQuestion：解析结构化问题（门控时客户端渲染选项作答）
    const questions = ev.tool_name === "AskUserQuestion" ? parseAskQuestions(input) : [];
    const summary = questions.length
      ? `提问: ${questions.map((q) => q.header).join(" / ")}`
      : summarizeToolUse(ev.tool_name ?? "tool", input);
    // #160 TaskCreate 带稳定日志 id 发射：PostToolUse result 拿到编号后同 id 原地
    // 替换成「#N 新建 …」（旧 CLI hook 不带 tool_use_id 时走旧形态，首行无号不回归）
    const taskCallId =
      ev.tool_name === "TaskCreate" && typeof ev.tool_use_id === "string" && ev.tool_use_id ? ev.tool_use_id : undefined;

    const remote = !!this.mgr.getExternal(id)?.remote_mode;
    // #212 允许并记住：命中已记规则 → 直接放行（不弹审批卡，也不等手机在线——
    // 决定已由用户预存，无需在场）。remote_mode 关 = 用户显式收回远程决定权，规则
    // 不生效；bypassPermissions = 终端侧显式免门控，同样跳过。日志走 tool_use +
    // system 两行（与正常路径一致，可解释）
    if (
      remote &&
      ev.tool_name &&
      this.opts.gateTools.has(ev.tool_name) &&
      ev.permission_mode !== "bypassPermissions"
    ) {
      const hit = this.opts.rules?.match(id, ev.tool_name, input);
      if (hit) {
        this.mgr.pushExternalLog(id, "tool_use", summary, ev.tool_name, {
          detail: detailToolUse(ev.tool_name ?? "tool", input),
          ...(taskCallId ? { id: taskCallId } : {}),
        });
        this.mgr.setExternalStatus(id, "WORKING", summary); this.streamDeltaStart(id);
        this.mgr.pushExternalLog(
          id,
          "system",
          `已按记住的规则放行 ${ev.tool_name}（${hit.pattern === "*" ? "工具级" : hit.pattern}）`,
        );
        return { decision: "allow" };
      }
    }
    const shouldGate =
      // AskUserQuestion 不是权限决策而是必需输入：不要求 remote_mode，手机在线就下发选项
      (questions.length > 0 ||
        (remote &&
          this.opts.gateTools.has(ev.tool_name ?? "") &&
          ev.permission_mode !== "bypassPermissions")) &&   // 权限类：终端切到 skip 模式 = 用户显式放弃门控
      this.opts.hasClients();                                // 手机在线才拦截

    if (!shouldGate) {
      // 提问遇手机离线：CLI 立即弹本地选择器，但仍登记提问横幅——手机稍后重连（SNAPSHOT）
      // 即见横幅可晚答（askFallback 注入送达）；PC 先答由 PostToolUse 收尾。权限类不登记。
      if (questions.length) {
        const requestId = randomUUID();
        this.mgr.setExternalWaiting(id, {
          request_id: requestId,
          tool_name: ev.tool_name ?? "tool",
          input_summary: summary,
          suggestions: [],
          decidable: true,
          questions,
        });
        this.askFallback.set(id, { requestId, questions });
      } else {
        this.mgr.setExternalStatus(id, "WORKING", summary);
      }
      this.mgr.pushExternalLog(id, "tool_use", summary, ev.tool_name, {
        detail: detailToolUse(ev.tool_name ?? "tool", input),
        ...(taskCallId ? { id: taskCallId } : {}),
      });
      return { decision: "pass" };
    }

    // 挂起等远程决定
    const requestId = randomUUID();
    // #212 可记忆请求带 remember（提问类非权限语义，恒不带）
    const remember = questions.length ? undefined : suggestPattern(ev.tool_name ?? "tool", input);
    const payload: WaitingPayload = {
      request_id: requestId,
      tool_name: ev.tool_name ?? "tool",
      input_summary: summary,
      suggestions: [],
      decidable: true,
      received_at: Date.now(), // W-ASKFIX ③：端上 TTL 置灰锚
      ...(questions.length ? { questions } : {}),
      ...(remember ? { remember } : {}),
    };
    this.mgr.setExternalWaiting(id, payload);
    this.mgr.pushExternalLog(id, "tool_use", summary, ev.tool_name, {
      detail: detailToolUse(ev.tool_name ?? "tool", input),
      ...(taskCallId ? { id: taskCallId } : {}),
    });

    // 权限类长挂起（590s）；提问类 90s 窗口——手机先答则 updatedInput 注入答案（PC 不再弹）；
    // 超时放行 CLI 本地选择器但手机横幅保留（askFallback），晚答仍可送达，两端任一先答即生效
    const holdMs = questions.length
      ? this.opts.questionHoldMs ?? QUESTION_HOLD_MS
      : this.opts.holdMs ?? DEFAULT_HOLD_MS;
    return new Promise<BridgeDecision>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (questions.length) {
          // 提问超时：CLI 弹本地选择器，手机横幅保留可继续作答；PC 先答由 PostToolUse 清横幅
          this.askFallback.set(id, { requestId, questions });
        } else {
          this.mgr.setExternalStatus(id, "WORKING", summary);
          this.bus.emit(id, "SESSION_WAITING_RESOLVED", { request_id: requestId, decision: "timeout", by: "relay" });
        }
        resolve({ decision: "pass" });   // 回退 CLI 正常权限流程（提问=本地选择器）
      }, holdMs);
      timer.unref();
      this.pending.set(id, {
        sessionId: id,
        requestId,
        resolve,
        timer,
        toolName: ev.tool_name ?? "tool",
        toolInput: input,
        ...(questions.length ? { questions } : {}),
      });
    });
  }

  private onPostToolUse(ev: BridgeEvent): BridgeDecision {
    const id = this.extId(ev);
    const state = this.mgr.getExternal(id);
    if (!state) return { decision: "pass" };
    // 子 Agent 收尾：非后台条目按 tool_use id（或串行兜底）置 ended；后台条目忽略——
    // 后台 spawn 的 PostToolUse 在派生瞬间就返回，真实结束靠 transcript 的 <task-notification>
    if (ev.tool_name === "Agent" || ev.tool_name === "Task") this.trackSubagentEnd(id, ev);
    this.mgr.pushExternalLog(id, "tool_result", summarizeToolResult(ev.tool_response), undefined, {
      detail: detailToolResult(ev.tool_response),
      diff: diffLines(ev.tool_response),
    });
    // #160 TaskCreate 编号回填：result（"Task #N created successfully" 文本或
    // {task:{id}} 对象）到手后同 id 重发带号首行，原地替换发射时的无号行；
    // Pre 未带 id / 条目已滚出 500 帽则找不到原条目，静默跳过（不新增重复行）
    if (ev.tool_name === "TaskCreate" && typeof ev.tool_use_id === "string" && ev.tool_use_id) {
      let nid = 0;
      const resp = ev.tool_response;
      if (resp && typeof resp === "object") {
        nid = Number(String((resp as { task?: { id?: unknown } }).task?.id ?? "").replace(/[^0-9]/g, ""));
      }
      if (!nid && typeof resp === "string") {
        const m = /Task #(\d+) created successfully/.exec(resp);
        if (m) nid = Number(m[1]);
      }
      if (nid) {
        const orig = this.mgr.getExternalLogs(id).find((e) => e.id === ev.tool_use_id);
        if (orig) {
          this.mgr.pushExternalLog(id, "tool_use", `#${nid} ${orig.text}`, "TaskCreate", {
            id: ev.tool_use_id,
            ...(orig.detail ? { detail: orig.detail } : {}),
          });
        }
      }
    }
    this.feedFileStats(id, ev);
    this.pushAssistantTexts(id, ev.transcript_path);
    // 清除 passive WAITING（CLI 本地已处理）
    if (state.status === "WAITING" && state.waiting_request?.decidable === false) {
      this.mgr.setExternalStatus(id, "WORKING", state.action_summary);
    }
    // 提问兜底收尾：PC 端已在本地选择器作答/取消 → 手机横幅收起
    //（兜底表被重启清掉时也要收——waiting 状态还在，按状态里的 request_id 结）
    if (ev.tool_name === "AskUserQuestion" && state.status === "WAITING" && state.waiting_request?.decidable) {
      const fb = this.askFallback.get(id);
      this.askFallback.delete(id);
      this.mgr.emitWaitingResolved(id, fb?.requestId ?? state.waiting_request.request_id, "answered", "cli");
    }
    return { decision: "pass" };
  }

  private onNotification(ev: BridgeEvent): BridgeDecision {
    const id = this.extId(ev);
    const state = this.mgr.getExternal(id);
    if (!state) return { decision: "pass" };
    const msg = ev.message ?? "";
    if (/permission/i.test(msg)) {
      // CLI 在本地等权限确认：通知手机，但远程无法决定（无挂起通道）。
      // 从消息里抠工具名（"Claude needs your permission to use Update"→"Update"），
      // 否则手机状态条只能显示空荡荡的"等待确认："（#271）。
      // 剥尾标点 + 滤停用词："to use the WebFetch tool" 会抓到 the，非空错提取
      // 反而屏蔽手机端 input_summary 回退，比留空更差
      const m = /to use (\S+)/i.exec(msg);
      const rawName = m ? m[1].replace(/[.,;:!?)+]+$/, "") : "";
      const toolName = /^(the|a|an|this|that)$/i.test(rawName) ? "" : rawName;
      // #47（2026-09-11 用户实测）：AskUserQuestion 挂起 90s 超时放行本地选择器后，
      // CLI 会对着本地弹出的选择器再发一条 "needs your permission" 通知——不带
      // 此守卫会把带 questions 的横幅覆盖成 passive（decidable=false 无选项），
      // 手机/桌面端从「可作答的问题」塌缩成「请在电脑上处理」，晚答兜底也断链
      //（waiting_request.questions 被抹掉）。提问横幅在场时 permission 通知静默。
      if (state.waiting_request?.questions?.length) {
        return { decision: "pass" };
      }
      this.mgr.setExternalWaiting(id, {
        request_id: randomUUID(),
        tool_name: toolName,
        input_summary: msg,
        suggestions: [],
        decidable: false,
        received_at: Date.now(), // W-APPROVE：端上 TTL 置灰锚（10min 过期治理同门控卡口径）
      });
    } else if (/waiting for your input/i.test(msg) && state.status === "WORKING") {
      // Esc 打断的回合不触发 Stop hook，CLI 空闲 60s 通知是唯一回退信号：
      // 视作回合结束（状态回落 DONE + flush 排队输入），迟于真实打断 ≤60s
      const turn = this.turnStart.get(id) ?? state.started_at;
      this.turnStart.delete(id);
      this.sweepPendingToTurnEnd(id); // #172：收回合前清扫残留排队（Done 后无人再清）
      this.mgr.finishExternal(id, "completed", Date.now() - turn);
      this.mgr.pushExternalLog(id, "system", "空闲回退：未收到 Stop（回合可能被打断），已标记结束");
      if ((this.inputQueue.get(id)?.length ?? 0) > 0) void this.flushQueue(id);
    } else {
      this.mgr.pushExternalLog(id, "system", truncate(msg, 120));
    }
    return { decision: "pass" };
  }

  // #172 回合收尾统一清扫：pending 中已不在注入队列里的条目 = CLI 已处理（UPS/回执
  // 晋升路径脱靶或 hook 帧丢失），晋升为正式消息出队；仍在队列里的保留（flushQueue
  // 随后注入，等 CLI 处理时的 UserPromptSubmit 晋升避免双气泡）。此前仅 Stop hook
  // 路径做该清扫——hook 失联静默兜底、CLI idle 快回落、Esc 打断空闲回退三处收尾
  // 直接 finishExternal 收回合，残留 pending 在 DONE 态再无清扫者（工作态专属的
  // silence/dead sweep 都不再进来），「消息已送达却一直排队」永久滞留（2026-09-24
  // 用户实测）。四处收尾路径在此同权。
  private sweepPendingToTurnEnd(id: string): void {
    const state = this.mgr.getExternal(id);
    if (!state?.pending_inputs?.length) return;
    const avail = [...(this.inputQueue.get(id) ?? [])];
    const kept: PendingInput[] = [];
    for (const p of state.pending_inputs) {
      const qi = avail.findIndex((t) => normKey(pBody(t)) === normKey(pBody(p)));
      if (qi === -1) {
        this.noteUserMsg(id, pBody(p), "promote");
        // FB14：回合收尾清扫晋升同权随行图引用
        this.mgr.pushExternalLog(id, "user_message", truncate(p.text, 300), undefined, { full: fullText(p.text, 300), ...(p.refs?.length ? { images: p.refs } : {}) });
      } else {
        avail.splice(qi, 1); // 只做匹配记账，不动原队列（flushQueue 随后要注入）
        kept.push(p);
      }
    }
    if (state.pending_inputs.length !== kept.length) this.mgr.setExternalPending(id, kept);
    this.resetStuckWatch(id); // #111：Stop 出队晋升同权，重置滞留快窗
  }

  private onStop(ev: BridgeEvent): BridgeDecision {
    const id = this.extId(ev);
    const state = this.mgr.getExternal(id);
    if (!state) return { decision: "pass" };
    this.refreshName(id, ev);
    this.pushAssistantTexts(id, ev.transcript_path);
    // 回合结束：已在回合中消费的 steering 消息（不在注入队列里）晋升为正式消息；
    // 仍在队列里的即将注入，等 CLI 处理时的 UserPromptSubmit 晋升（避免双气泡）
    this.sweepPendingToTurnEnd(id);
    const turn = this.turnStart.get(id) ?? state.started_at;
    this.turnStart.delete(id);
    this.mgr.finishExternal(id, "completed", Date.now() - turn);
    if ((this.inputQueue.get(id)?.length ?? 0) > 0) void this.flushQueue(id);
    return { decision: "pass" };
  }

  private onSessionEnd(ev: BridgeEvent): BridgeDecision {
    const id = this.extId(ev);
    const state = this.mgr.getExternal(id);
    if (!state) return { decision: "pass" };
    this.mgr.pushExternalLog(id, "system", "会话结束" + (ev.reason ? ` (${ev.reason})` : ""));
    const dropped = this.inputQueue.get(id)?.length ?? 0;
    this.inputQueue.delete(id);
    this.saveQueueDisk();
    this.noPidNote.delete(id);
    this.injectFails.delete(id);
    this.askFallback.delete(id);
    if (state.pending_inputs?.length) this.mgr.setExternalPending(id, []);
    if (dropped) this.mgr.pushExternalLog(id, "system", `会话结束，弃 ${dropped} 条排队消息`);
    const turn = this.turnStart.get(id) ?? state.started_at;
    this.turnStart.delete(id);
    this.mgr.finishExternal(id, ev.reason ?? "ended", Date.now() - turn);
    // 主动关闭收口：同步清除客户端会话卡片（区别于异常断开的保留可恢复）。
    // 用户随后手动 claude --resume 同 id 仍会经 hooks 重新登记（墓碑只挡历史重放）
    this.mgr.deleteSession(id);
    return { decision: "pass" };
  }

  // ---------- 子 Agent 工作状态（SessionState.subagents）----------

  private static subagentDesc(input: Record<string, unknown>): string {
    const d = typeof input.description === "string" ? input.description.trim() : "";
    if (d) return truncate(d, 80);
    return truncate(String(input.prompt ?? "").trim(), 80) || "(子代理)";
  }

  // PreToolUse(Agent/Task)：建 running 条目（幂等：同 tool_use id 不重建）
  private trackSubagentStart(id: string, ev: BridgeEvent): void {
    const input = (ev.tool_input ?? {}) as Record<string, unknown>;
    const tuId = typeof ev.tool_use_id === "string" && ev.tool_use_id ? ev.tool_use_id : `ag-${++this.subagentSeq}`;
    let list = [...(this.mgr.getExternal(id)?.subagents ?? [])];
    if (list.some((x) => x.id === tuId)) return;
    // #142 三轮（2026-09-23 用户拍板）：列表按「分派批次」滚动——新派生发生时当前
    // 没有任何在跑条目 = 新一轮分派开始，清掉上一批历史（含已结束），面板/角标从此
    // 只见当前批次；有在跑条目则并入当前批次（并行同批）。
    if (!list.some((x) => !x.ended_at)) list = [];
    const entry: SubagentInfo = {
      id: tuId,
      desc: Bridge.subagentDesc(input),
      kind: typeof input.subagent_type === "string" && input.subagent_type ? input.subagent_type : "general",
      // 缺省即后台（2026-09-24 实测 transcript 实锤：run_in_background 仅显式传参时序列化，
      // 缺省时 input 无此键，显式 false 在）——`=== true` 会把缺省后台全误标 false，
      // 收尾分流（Post vs task-notification）走错支路，只能靠 31a83d2 放宽的兜底活命
      bg: input.run_in_background !== false,
      started_at: Date.now(),
    };
    list.push(entry);
    if (list.length > 30) list.splice(0, list.length - 30);
    this.mgr.setExternalSubagents(id, list);
  }

  // PostToolUse(Agent/Task)：id 命中或串行兜底（CLI 工具串行）收尾最近的 running 非后台条目；
  // bg 条目忽略（结束靠 task-notification）
  private trackSubagentEnd(id: string, ev: BridgeEvent): void {
    const list = this.mgr.getExternal(id)?.subagents;
    if (!list?.length) return;
    const tuId = typeof ev.tool_use_id === "string" ? ev.tool_use_id : "";
    let i = tuId ? list.findIndex((x) => x.id === tuId) : -1;
    if (i === -1) {
      for (let k = list.length - 1; k >= 0; k--) {
        if (!list[k].ended_at && !list[k].bg) {
          i = k;
          break;
        }
      }
    }
    if (i === -1 || list[i].bg || list[i].ended_at) return;
    // #142 读秒冻结根因（2026-09-23 实锤）：非后台 spawn 的 PostToolUse 也会在派生
    // 瞬间（实测 816 条样本 100% <100ms）就返回——把它当结束信号会立即写 ended_at，
    // 端上恒渲染「✓ 0s」定格。守卫：<2s 的 Post 一律不收尾，真实结束交 transcript
    // 的 task-notification（closeSubagentByNotification）；≥2s 视为同步阻塞调用的
    // 真实返回，行为不变
    if (Date.now() - (list[i].started_at ?? 0) < 2000) return;
    // 不可原地改 list：它就是 state.subagents 的引用，先改会让 setExternalSubagents
    // 的 JSON 对比判定"无变化"而不下发（手机端永远收不到 ended）
    this.mgr.setExternalSubagents(id, list.map((x, k) => (k === i ? { ...x, ended_at: Date.now() } : { ...x })));
  }

  // transcript 里的 Agent tool_use 块（真实 call_xxx id）：
  //  - hook 未带 tool_use_id 时 Pre 建的是合成 id（ag-N）——升级为真实 id，后续 task-notification 才能配对
  //  - relay 重启/hook 断链（#183 公司机实锤）时错过的派生：补建条目——fg/bg 通建，
  //    bg 优先由配对 tool_result 的异步启动回执判定（run_in_background 仅显式传参时
  //    进 input，缺省即后台的默认形态转录与 hook 都拿不到，详见扫描处注释）
  // 注意 list 取法必须是 `?? []`（与 trackSubagentStart 对齐）：state.subagents 初始
  // 是 undefined，早先的 `if (!list) return` 把"补建条目"路径整个堵死——relay 重启后
  // 第一个后台子 Agent 永远建不起来，手机/桌面全程误报空闲（#100 复发的第一根因）
  private observeAgentUse(
    id: string,
    use: { id: string; input: unknown; ts?: number },
    at?: number,
    result?: { async: boolean; at: number },
  ): void {
    if (!use.id) return;
    const list = this.mgr.getExternal(id)?.subagents ?? [];
    if (list.some((x) => x.id === use.id)) return;
    const input = (use.input ?? {}) as Record<string, unknown>;
    const desc = Bridge.subagentDesc(input);
    for (let k = list.length - 1; k >= 0; k--) {
      const x = list[k];
      if (!x.ended_at && x.id.startsWith("ag-") && normKey(x.desc) === normKey(desc)) {
        const next = list.map((y, i2) => (i2 === k ? { ...y, id: use.id } : y));
        this.mgr.setExternalSubagents(id, next, at);
        return;
      }
    }
    // #183 水合跳过「已结束的前台历史条目」：use+result 同窗的历史 fg 一建一收会
    // 留下 started_at≈ended_at≈窗口末的幽灵「✓ 0s」条目（hook 断链会话滞留到 TTL）。
    // 在跑的 fg（窗口内只有 use 无 result）不受影响照建；bg 历史照建（显示成本可接受，
    // 且水合后 task-notification 重放收尾）
    if (result && !result.async && at !== undefined) return;
    const isBg = result ? result.async : input.run_in_background !== false;
    // #142 三轮：批次滚动同 trackSubagentStart——补建时无在跑条目即新批次，不带历史
    let next = [...list];
    if (!next.some((x) => !x.ended_at)) next = [];
    next.push({
      id: use.id,
      desc,
      kind: typeof input.subagent_type === "string" && input.subagent_type ? input.subagent_type : "general",
      bg: isBg,
      started_at: use.ts || at || Date.now(),
    });
    if (next.length > 30) next.splice(0, next.length - 30);
    this.mgr.setExternalSubagents(id, next, at);
  }

  // #183 Agent/Task tool_result 落地（扫描收集的 agentResults，在 observeAgentUse 之后跑）：
  //  - 异步启动回执：bg 纠偏——hook 链的 tool_input 同样被 CLI 剥掉 run_in_background，
  //    trackSubagentStart 建的条目 bg 误标 false（不影响收尾但影响端上「后台」语义）；
  //    use 完全错过（窗口边缘/极角情况）时按 bg 兜底补建，结束仍等 task-notification
  //  - 前台 result = 真实完成：收尾 running 条目——hook 断链会话的 fg 子 Agent 此前
  //    无任何结束信号（Post hook 不在、notification 只属后台），只能等 30min TTL。
  //    transcript 的 result 就是真实结束，不经 trackSubagentEnd 的 <2s 守卫——那守卫
  //    防的是 Post 派生瞬间假回执，这里没有假回执问题
  private applyAgentResult(id: string, toolUseId: string, result: { async: boolean; at: number }, hydrateAt?: number): void {
    const list = this.mgr.getExternal(id)?.subagents ?? [];
    const i = list.findIndex((x) => x.id === toolUseId);
    if (i >= 0) {
      const x = list[i];
      if (result.async && !x.bg) {
        // 禁止原地改共享引用（同 trackSubagentEnd 注）：JSON 对比会判"无变化"吞下发
        this.mgr.setExternalSubagents(id, list.map((y, k) => (k === i ? { ...y, bg: true } : { ...y })), hydrateAt);
      } else if (!result.async && !x.ended_at) {
        this.mgr.setExternalSubagents(
          id,
          list.map((y, k) => (k === i ? { ...y, ended_at: result.at || hydrateAt || Date.now() } : { ...y })),
          hydrateAt,
        );
      }
      return;
    }
    if (result.async) {
      let next = [...list];
      if (!next.some((x) => !x.ended_at)) next = [];
      next.push({ id: toolUseId, desc: "后台子 Agent", kind: "general", bg: true, started_at: result.at || hydrateAt || Date.now() });
      if (next.length > 30) next.splice(0, next.length - 30);
      this.mgr.setExternalSubagents(id, next, hydrateAt);
    }
  }

  // transcript 里 <task-notification> 的 tool-use-id：收尾后台子 Agent
  // （通知可能作为 user 消息或 attachment 行出现，识别在 pushAssistantTexts 的行扫描里做）。
  // at：水合记账时刻（#157）——首读窗口里的历史通知按转录时刻收尾
  private closeSubagentByNotification(id: string, toolUseId: string, at?: number): void {
    const list = this.mgr.getExternal(id)?.subagents;
    if (!list?.length) return;
    let i = list.findIndex((x) => x.id === toolUseId);
    if (i === -1) {
      // hook 未带 id、合成条目未升级成功：退而收尾最老的 running 条目（合成 id）。
      // #142 三轮：不再限定 bg——hook 输入缺 run_in_background 时 bg 被误标 false，
      // 真结束的 task-notification 配不上真实 id 也进不了 bg 兜底 → 条目永远"在跑"
      //（卡片角标虚高、面板不翻篇的实锤根因）。通知本就只由真实结束发出，放宽安全
      i = list.findIndex((x) => !x.ended_at && x.id.startsWith("ag-"));
    }
    if (i === -1 || list[i].ended_at) return;
    // 同上：禁止原地改共享引用，否则变更检测吞掉 ended 下发
    this.mgr.setExternalSubagents(id, list.map((x, k) => (k === i ? { ...x, ended_at: at ?? Date.now() } : { ...x })), at);
  }

  // TTL 清理（每轮询节拍里跑）：已结束保留 10 分钟；running 以活性账本优先——
  // 子 Agent 转录最后一次增长距令超过 30 分钟才判僵尸（真实 CLI 死亡/失控后文件
  // 停止增长，仍会被清）；无账本记录（旧版 CLI 无转录信号）回落 started_at 旧口径
  private sweepSubagents(): void {
    const now = Date.now();
    for (const s of this.mgr.snapshot()) {
      if (!s.external || !s.subagents?.length) continue;
      const dropped: string[] = [];
      const kept = s.subagents.filter((x) => {
        if (x.ended_at) return now - x.ended_at < this.subagentEndTtlMs;
        const ok = now - (this.subagentAlive.get(`${s.session_id}:${x.id}`) ?? x.started_at) < this.subagentRunTtlMs;
        if (!ok) dropped.push(x.id);
        return ok;
      });
      if (dropped.length) {
        // 清掉的条目同步清活性账本（防 Map 无限膨胀 + 防同 id 复用吃陈旧活性）
        const prefix = `${s.session_id}:`;
        for (const k of [...this.subagentAlive.keys()]) {
          if (k.startsWith(prefix) && dropped.includes(k.slice(prefix.length))) {
            this.subagentAlive.delete(k);
            this.subagentFileSize.delete(k);
          }
        }
      }
      if (kept.length !== s.subagents.length) this.mgr.setExternalSubagents(s.session_id, kept);
    }
    // 账本兜底上限：会话换代/极端量级时整本清空（丢失代价 = TTL 回落 started_at）
    if (this.subagentAlive.size > 500) {
      this.subagentAlive.clear();
      this.subagentFileSize.clear();
    }
  }

  // ---------- #103 子 Agent 活性（HUD 风格：会话页能看到每个子 Agent 此刻在干什么）----------
  // CLI 把每个子 Agent 的对话落盘在 <父transcript同目录>/<会话id>/subagents/agent-<agentId>.jsonl，
  // 旁有 agent-<agentId>.meta.json 且自带 toolUseId（= Task 的 tool_use id，与 SubagentInfo.id
  // 直接配对，前台/后台通吃——父 transcript 的 tool_result 只有结束才带 agentId，配不上「进行中」）。
  // tail 出最后一个 assistant tool_use 即当前动作；act 变化才触发下发
  // （setExternalSubagents 的 JSON 对比兜底，端上 3s 级感知）。文件缺失（旧版 CLI 无此
  // 目录/已被清理）静默跳过，功能自动降级为无活性
  private subagentAgentIds = new Map<string, string>(); // toolUseId -> agentId（meta 不变，配对缓存复用）

  // running 子 Agent 活性账本（sweepSubagents 僵尸判定的第二时钟）：pollSubagentActivity
  // 每节拍顺手 stat 子 Agent 转录——文件大小增长 = 还在干活，刷新最后活性时间。
  // 此前 sweep 对 running 条目按 started_at 一刀切 30min，1h+ 的真实长任务会被当
  // 僵尸清掉、状态塌回"空闲"（#100 复发的第二根因）。无转录信号（旧版 CLI 无
  // subagents 目录 / 文件未建）时回落 started_at，行为与旧版一致
  private subagentAlive = new Map<string, number>();    // `${sid}:${toolUseId}` -> 最后转录增长时间
  private subagentFileSize = new Map<string, number>(); // 同 key -> 上次见到的文件大小

  private resolveSubagentAgent(dir: string, toolUseId: string): string | null {
    const cached = this.subagentAgentIds.get(toolUseId);
    if (cached) return cached;
    if (this.subagentAgentIds.size > 500) this.subagentAgentIds.clear();
    let names: string[];
    try { names = readdirSync(dir); } catch { return null; }
    for (const n of names) {
      if (!n.startsWith("agent-") || !n.endsWith(".meta.json")) continue;
      try {
        const meta = JSON.parse(readFileSync(path.join(dir, n), "utf8")) as { toolUseId?: string };
        const agentId = n.slice("agent-".length, -".meta.json".length);
        if (meta.toolUseId) this.subagentAgentIds.set(meta.toolUseId, agentId);
      } catch {}
    }
    return this.subagentAgentIds.get(toolUseId) ?? null;
  }

  // 末 64KB tail 足够覆盖最近几十个回合的工具序列；首行可能被截半丢弃
  private subagentActivity(file: string): string | null {
    let st: ReturnType<typeof statSync>;
    try { st = statSync(file); } catch { return null; }
    const start = Math.max(0, st.size - 65_536);
    let buf: Buffer;
    try {
      const fd = openSync(file, "r");
      try {
        buf = Buffer.alloc(st.size - start);
        readSync(fd, buf, 0, buf.length, start);
      } finally { closeSync(fd); }
    } catch { return null; }
    const lines = buf.toString("utf8").split("\n");
    if (start > 0 && lines.length) lines[0] = "";
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i]?.trim();
      if (!l || !l.startsWith("{")) continue;
      let e: { type?: string; message?: { content?: unknown[] } };
      try { e = JSON.parse(l) as typeof e; } catch { continue; }
      if (e.type !== "assistant" || !Array.isArray(e.message?.content)) continue;
      const cs = e.message!.content as Array<{ type: string; name?: string; input?: unknown }>;
      for (let k = cs.length - 1; k >= 0; k--) {
        const c = cs[k];
        if (c?.type === "tool_use" && c.name) return Bridge.describeToolUse(c.name, c.input);
      }
    }
    return null;
  }

  // 工具调用 → 人话摘要：Bash 优先 description（无则命令前几个词），文件类取 basename，
  // 检索类取 pattern/query——与 CLI/HUD 呈现粒度对齐（工具名 + 一眼可辨的目标）
  private static describeToolUse(name: string, input: unknown): string {
    const inp = (input ?? {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    let gist = "";
    switch (name) {
      case "Bash": {
        gist = str(inp.description) || str(inp.command).split(/\s+/).slice(0, 4).join(" ");
        break;
      }
      case "Read": case "Edit": case "Write": case "NotebookEdit": {
        gist = str(inp.file_path).split(/[\\/]/).pop() ?? "";
        break;
      }
      case "Grep": case "Glob": { gist = str(inp.pattern) || str(inp.query); break; }
      case "WebSearch": case "WebFetch": { gist = str(inp.query) || str(inp.url); break; }
      case "Agent": case "Task": case "Skill": { gist = str(inp.description) || str(inp.skill); break; }
      default: break;
    }
    return truncate(`${name}${gist ? " · " + gist : ""}`, 80);
  }

  // 活性轮询（主循环 3s 节拍）：只碰有 running 子 Agent 的会话；结束条目不采——
  // 定格在结束前最后动作，随 TTL 清扫
  private pollSubagentActivity(): void {
    for (const s of this.mgr.snapshot()) {
      if (!s.external || !s.subagents?.length || !s.subagents.some((x) => !x.ended_at)) continue;
      const tp = this.transcriptPaths.get(s.session_id);
      if (!tp) continue;
      const dir = path.join(path.dirname(tp), path.basename(tp).replace(/\.jsonl$/i, ""), "subagents");
      let next: SubagentInfo[] | null = null;
      for (let i = 0; i < s.subagents.length; i++) {
        const cur = s.subagents[i];
        if (cur.ended_at) continue;
        const agentId = this.resolveSubagentAgent(dir, cur.id);
        if (!agentId) continue;
        const agentFile = path.join(dir, `agent-${agentId}.jsonl`);
        // 活性账本：转录在长 = 子 Agent 在干活（同一工具跑 40 分钟不换 act 也在写
        // tool_result），比 act 变化更钝但更稳；首次见到也算活（自举）
        const aliveKey = `${s.session_id}:${cur.id}`;
        try {
          const sz = statSync(agentFile).size;
          if (this.subagentFileSize.get(aliveKey) !== sz) {
            this.subagentFileSize.set(aliveKey, sz);
            this.subagentAlive.set(aliveKey, Date.now());
          }
        } catch {}
        const act = this.subagentActivity(agentFile);
        if (act === null || act === cur.act) continue;
        next = next ?? s.subagents.map((x) => ({ ...x }));
        next[i] = { ...next[i], act, act_at: Date.now() };
      }
      if (next) this.mgr.setExternalSubagents(s.session_id, next);
    }
  }

  // ---------- 注入后主动验证（#111）+ 排队消息滞留输入框看门狗 ----------

  // #111 注入成功 ≠ 提交成功：回车在回合切换/重渲窗口被 CLI 界面层吞掉时，文字滞留
  // 输入框，原看门狗要等 10s 首窗 + 5s 轮询才补发（实测滞留 13~94s，用户「放在输入框
  // 很久才发出去」的根因）。这里改为注入后 3s 主动验证：仍在 pending（未晋升）→ 快照
  // 输入框，框内只有我们的文本即立即补发回车；已晋升/框净（CLI 原生排队）则无事发生。
  // 补发的回车本身也可能被吞——最多补验 2 轮（round），其余交看门狗兜底。
  // 守门关闭（CCR_TYPE_GUARD=off）时退回纯看门狗路径。
  private armVerify(sessionId: string, text: string, round = 0): void {
    this.disarmVerify(sessionId);
    if (!guardConfig().enabled) return;
    // 1s（原 3s）：手机实测注入→发出全程 ~10s 的主因——do script 的 Return 偶被 TUI
    // 粘贴检测吞掉后，滞留补偿链（首验→读屏判定→补发→兜验）每轮 ~3s 起步。首验
    // 提前到 1s 只影响「框内文本=我们的注入」场景；用户开始打字仍由 capture 判定
    // foreignResidual 跳过（45 段红线，本参数不触碰）
    const ms = Number(process.env.CCR_VERIFY_MS) > 0 ? Number(process.env.CCR_VERIFY_MS) : 1000;
    const timer = setTimeout(() => {
      this.verifyTimers.delete(sessionId);
      this.runVerify(sessionId, text, round);
    }, ms);
    timer.unref?.();
    this.verifyTimers.set(sessionId, { timer, text });
  }

  private disarmVerify(sessionId: string): void {
    const v = this.verifyTimers.get(sessionId);
    if (v) {
      clearTimeout(v.timer);
      this.verifyTimers.delete(sessionId);
    }
  }

  private runVerify(sessionId: string, text: string, round: number): void {
    const st = this.mgr.getExternal(sessionId);
    if (!st?.cli_pid) return;
    // #211 上限闸：真补发已满 3 次（tries≥3）即收手，不再快照/补发/重挂验证轮——
    // 原实现主动验证链不查计数，慢机上验证轮与看门狗竞争交错时会在第 3 发之后再
    // 叠发（CI "caps at 3" 断言 got 4 连续复现；本地快机验证链先跑完故恒绿）。
    // skips 型放弃（框净幻影，tries=0）不经此闸，新滞留消息仍享快验；晋升/交付/
    // Stop 的 resetStuckWatch 删表后闸自然放行，③段「重置后走快路径」语义不变。
    if (this.ledgerFor(sessionId, normKey(text)).tries >= 3) return; // P0：按消息隔离账本
    // 已晋升（UserPromptSubmit 已到）：不是滞留，收工
    if (!(st.pending_inputs ?? []).some((p) => normKey(pBody(p)) === normKey(text))) return;
    // 与看门狗同款前置：状态不适合补回车 / 正有 flush 或守门在跑 → 交回看门狗兜底
    if (
      (st.status !== "WORKING" && st.status !== "DONE") ||
      this.flushing.has(sessionId) ||
      this.stuckGuarding.has(sessionId) ||
      (this.inputQueue.get(sessionId)?.length ?? 0) > 0
    ) return;
    const pid = st.cli_pid;
    // known 用全部 pending 文本（不止本条）：连续多条滞留时 foreignResidual 才能
    // 把框内全部内容解释为我们的，否则前一条会被误判"外来输入"而暂缓。
    // 带 #54 双文本口径：CLI 输入框里的滞留文是注入全文，对账键取 body——
    // 用回显短文本（「… [图片×1]」）比对必失配 → skip-absent 误判放弃补发
    const known = (st.pending_inputs ?? []).map((p) => pBody(p));
    this.stuckGuarding.add(sessionId);
    // verdict 语义与看门狗路径不同：skip-absent 在这里是「CLI 已原生排队、框已清」的
    // 正常态（pending 等工具边界自然晋升）——静默收手，绝不动 skips 计数（否则 3 条
    // 正常 WORKING 消息就把看门狗 given_up 弄死）；timeout（真人在打字）/快照不可用
    // 同样静默交回看门狗。只有确认滞留（enter*）才真正补发。
    void guardCompensateEnter(known, () => captureConsoleBottom(pid), {
      abort: () => {
        const s2 = this.mgr.getExternal(sessionId);
        return !s2 || (s2.status !== "WORKING" && s2.status !== "DONE") || this.flushing.has(sessionId) || (this.inputQueue.get(sessionId)?.length ?? 0) > 0;
      },
    })
      .then((v) => {
        if (v.kind === "enter" || v.kind === "enter-after-wait") {
          // 快照在途期间状态可能已变：新消息开始注入（分块进行中，此刻补回车会把长
          // 消息劈成两半）或本条已晋升（UserPromptSubmit 到达）——弃发交回下一轮
          const s2 = this.mgr.getExternal(sessionId);
          if (this.flushing.has(sessionId) || (this.inputQueue.get(sessionId)?.length ?? 0) > 0) return;
          if (!s2 || !(s2.pending_inputs ?? []).some((p) => normKey(pBody(p)) === normKey(text))) return;
          this.fireStuckEnter(sessionId, pid, v.kind === "enter-after-wait"
            ? `已补发回车（检测到输入框有其他输入，等停手 ${Math.round(v.waitedMs / 100) / 10}s 后补发）`
            : "注入后仍滞留输入框，已补发回车（#111 主动验证）", [text]);
          if (round < 2) this.armVerify(sessionId, text, round + 1); // 回车再被吞的兜验（3 轮总窗 ~4s，超窗交看门狗）
        }
      })
      .finally(() => this.stuckGuarding.delete(sessionId));
  }

  // #111 晋升成功即重置滞留看门狗：补发生效说明链路活着，下一条滞留消息应继续享受
  // 10s 快窗——原实现 tries>0 后阈值跳回 90s（stuckAfterMs），连续第二条滞留要等 90s+
  // W-INJECT：晋升同时清注入连续失败计数（链路证活，重投上限闸归零）
  // 10s 快窗——原实现 tries>0 后阈值跳回 90s（stuckAfterMs），连续第二条滞留要等 90s+
  private resetStuckWatch(sessionId: string): void {
    this.stuckWatch.delete(sessionId);
    // #221：晋升=链路证活，探针定时器一并清（防迟到的探针对已晋升会话空转）
    const probe = this.injectProbeTimers.get(sessionId);
    if (probe) { clearTimeout(probe); this.injectProbeTimers.delete(sessionId); }
    this.injectProbeRearms.delete(sessionId);
    this.submitEnterRearms.delete(sessionId); // DEV-225：晋升=episode 终结，重挂预算重置（同 probe 账口径）
    this.injectFails.delete(sessionId); // W-INJECT：晋升=链路证活，重投上限闸归零
    this.injectFailNoted.delete(sessionId); // W-INJDEGRADE：失败横幅周期终结
  }


  // 现象：注入的回车在回合切换瞬间被 CLI 界面层吞掉，文字滞留输入框未提交，
  // 直到下一条消息的回车才把两条一起冲出去。补发一个空回车（injectEnter）补救。
  // WAITING 严禁补发——回车会误触权限弹窗。
  // 防抢发（type guard）：补发回车前快照 CLI 输入框，框内有非我们注入的内容
  // （真人正在打字/半截输入）则暂缓，等停手后再补——否则会把用户打到一半的
  // 输入连同滞留消息一起抢发出去。CCR_TYPE_GUARD=off 可关。
  private sweepStuckInputs(): void {
    const now = Date.now();
    // 首检快窗：注入后 10s（env 短值时遵从 env）未提交也未进 CLI 队列即补发——
    // 手机发的消息不该等到用户走到 PC 才发现滞留输入框；补发过的回归长窗（stuckAfterMs）
    const firstMs = Math.min(10_000, this.stuckAfterMs);
    for (const s of this.mgr.snapshot()) {
      if (!s.external) continue;
      const id = s.session_id;
      // P0：账本按消息隔离——key 取最老 pending 条目（FIFO 头=看门狗关注的滞留消息），
      // 旧消息的封顶不再连坐新消息
      const headKey = normKey(pBody((s.pending_inputs ?? [])[0] ?? { text: "" }));
      const w0 = this.ledgerFor(id, headKey);
      const threshold = w0.tries > 0 ? this.stuckAfterMs : firstMs;
      const stuckTexts = (s.pending_inputs ?? []).filter((p) => {
        if (now - p.ts <= threshold) return false;
        if (this.isEnqueued(id, pBody(p))) return false;
        // 60s 内晋升过同文本：pending 条目早于晋升记录 = 已处理过的残留，跳过；
        // 条目更新 = 用户重发（"继续"这类高频词）再滞留，照常补发。
        // 对账键统一 body 形态（noteUserMsg 记的就是提交全文）
        const rec = this.recentUserMsgs.get(id)?.get(normKey(pBody(p)));
        return !(rec && now - rec.ts < 60_000 && rec.ts >= p.ts);
      }).map((p) => pBody(p));
      if (stuckTexts.length === 0) {
        // #211：只对「有归宿」的条目全额重置（pending 空 / 全部已入 CLI 队列）。
        // 仅剩年轻条目（age≤threshold）是悬而未决，不是滞留结论——原实现无差别
        // delete 会把 #111 验证链在飞的 tries 清零：验证轮从 1 重数、与看门狗补发
        // 各数各的，「3 次上限」打穿到 4 发（CI 恒挂本地恒绿＝主循 3s 拍相位是否
        // 落进注入后快窗 + 慢机把第 4 发拖回断言窗）。保留计数也符合「补发过回长窗」
        // 的注释原意：快窗内看门狗本就不动手，4s 验证链自管。
        const pend = s.pending_inputs ?? [];
        if (pend.length === 0 || pend.every((p) => this.isEnqueued(id, pBody(p)))) {
          this.stuckWatch.delete(id); // 真送达/清空/全入队：看门狗全额重置
        }
        continue;
      }
      // 瞬态条件不满足（无定位/状态不适合/flush 中/队列有货）：跳过本轮但保留看门狗
      // 计数——此前这里整档 delete，tries/given_up 被反复清零，「3 次后暂停」上界
      // 打穿，同一条滞留消息刷出 10 条补发日志（2026-09-18 公司机实测）
      if (
        !s.cli_pid ||
        (s.status !== "WORKING" && s.status !== "DONE") ||
        this.flushing.has(id) ||
        (this.inputQueue.get(id)?.length ?? 0) > 0
      ) {
        continue;
      }
      // 恢复窗口期内（resumeSpawns 刚 spawn）：滞留消息归恢复闭环管理（上线校验 +
      // 窗口解锁重试），此时补回车只会打进旧 CLI 的空输入框——无效果纯噪音
      if (Date.now() - (this.resumeSpawns.get(id) ?? 0) < this.resumeWindowMs) continue;
      const w = this.ledgerFor(id, headKey);
      // given_up 的会话翻空闲（DONE）时放行自愈：「不打断打字」的保护前提是有打字
      // 主体，CLI 空闲时框内滞留即唯一内容，Enter=纯提交零打断风险；WORKING 维持
      // 放弃。否则单条滞留会无限期挂着，只能等用户再发新消息才「一并提交」（2026-
      // 10-10 临时 leader 会话实测过「快照不可用 3 连→放弃→挂死」——该型放弃已在
      // W-CROSSQUEUE 改直发删除，本放行继续兜 tries/skips 两型上限放弃的自愈）
      if (w?.given_up && s.status !== "DONE") continue;
      if (w && now - w.lastTry < this.stuckRetryMs) continue; // 每会话限速
      const pid = s.cli_pid;
      // 防抢发守门（异步等待期间占位限速防重入；补发计数只在真正发回车时增加）
      if (guardConfig().enabled) {
        if (this.stuckGuarding.has(id)) continue; // 守门等待中：绝不旁路直发
        this.stuckWatch.set(id, { lastTry: now, tries: w.tries, skips: w.skips, given_up: w.given_up, msgKey: w.msgKey });
        this.stuckGuarding.add(id);
        void this.guardedStuckEnter(id, pid, stuckTexts).finally(() => this.stuckGuarding.delete(id));
        continue;
      }
      this.fireStuckEnter(id, pid, undefined, stuckTexts);
    }
  }

  // 真正补发回车（三路入口：守门通过 / 守门关闭 / 快照不可用按无人输入直发；
  // #211 tries 闸防叠发）。texts=本次滞留的排队消息全文——第 3 次补发仍不晋升时
  // 转 W-INJECT 显式失败终态（清「排队中」+ 落失败日志），杜绝无限排队
  private fireStuckEnter(id: string, pid: number, msg?: string, texts?: string[]): void {
    // 绝对红线密封（DEV-210 审查 Finding 3）：WAITING 严禁补发——回车=误触权限弹窗。
    // 各入口的前置闸/abort 回调覆盖「检查时刻」，这里是「发出时刻」的最后一道——
    // 检查与发出之间（verdict 判定→.then→本函数）的任何 WAITING 翻转在此截断
    if (this.mgr.getExternal(id)?.status === "WAITING") return;
    const msgKey = normKey(texts?.[0] ?? "");
    const w = this.ledgerFor(id, msgKey);
    // #211 上限闸（收口点）：真补发满 3 次后无论来源（看门狗 sweep / #111 主动验证轮）
    // 都不得再发——验证链的守门在途期间看门狗第 3 发先行落地置位时，仍在飞的验证轮
    // 曾在这里叠出第 4 发。与 runVerify 入口闸双保险：本闸覆盖「guard 在途时上限到达」
    // 的窄窗竞争。tries≥3 只封真回车计数；skips 型放弃（框净幻影，tries=0）不经此闸。
    if (w.tries >= 3) return;
    const tries = w.tries + 1;
    this.stuckWatch.set(id, { lastTry: Date.now(), tries, skips: w.skips, given_up: tries >= 3, msgKey });
    // 「暂停自动补发」只在 tries===3 跃迁时打一次：入口闸保证 tries 封顶 3、后续不再
    // 发，日志承诺与实际行为一致（原实现验证轮仍会静默叠发，与之矛盾）
    if (tries === 3) {
      console.log(`[submit] giveup sid=${id.slice(0, 14)}：补发 3 次回车仍滞留，暂停自动补发（诊断不入会话流）`);
      // W-INJECT：给这最后一发回车 15s 晋升宽限（CLI 忙时提交到 UPS 回流有延迟），
      // 仍滞留才转显式失败（清 pending 气泡 + 逐条失败日志）
      this.scheduleStuckFail(id, texts ?? [], "已自动重试 3 次仍滞留输入框");
    } else {
      console.log(`[submit] enter-sent sid=${id.slice(0, 14)}：${msg ?? "排队消息疑似滞留输入框，已补发回车"}`);
    }
    void injectEnter(pid).then((r) => {
      if (!r.ok) this.onInjectFail(id, r.error);
    });
  }

  // W-INJECT：滞留消息显式失败终态。宽限期后仍在 pending → 撤下「排队中」气泡 +
  // 逐条落失败日志（会话事件流 = 通知面）。此前 given_up 只留一条日志，气泡永挂
  // 「排队中」（2026-10-11 用户实锤「一直排队」）。定时器按会话去重，晋升即自然落空
  private scheduleStuckFail(id: string, texts: string[], why: string): void {
    if (!texts.length) return;
    const prev = this.stuckFailTimers.get(id);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      this.stuckFailTimers.delete(id);
      const st = this.mgr.getExternal(id);
      if (!st) return;
      const still = texts.filter((tx) => (st.pending_inputs ?? []).some((p) => normKey(pBody(p)) === normKey(tx)));
      if (!still.length) return; // 宽限期内已晋升/已清：收工
      const keys = new Set(still.map((tx) => normKey(tx)));
      const kept = (st.pending_inputs ?? []).filter((p) => !keys.has(normKey(pBody(p))));
      this.mgr.setExternalPending(id, kept);
      for (const tx of still) {
        this.mgr.pushExternalLog(id, "system", `消息未能送达终端（${why}）：${truncate(tx, 120)}——请到终端窗口确认后重发`);
      }
    }, 15_000);
    t.unref?.();
    this.stuckFailTimers.set(id, t);
  }

  // 守门后的跳过（框内已无滞留消息）：不补发、不计数补发次数；连续跳过多次后停手，
  // 防无 hook 会话 pending 永不晋升时每 60s 刷一条日志
  private bumpStuckSkips(id: string, msg: string, texts: string[] = []): void {
    const msgKey = normKey(texts?.[0] ?? "");
    const w = this.ledgerFor(id, msgKey);
    const skips = w.skips + 1;
    this.stuckWatch.set(id, { lastTry: Date.now(), tries: w.tries, skips, given_up: w.given_up || skips >= 3, msgKey });
    if (skips >= 3) {
      console.log(`[submit] skips-giveup sid=${id.slice(0, 14)}：多次未见该排队消息，暂停自动补发`);
      // W-INJECT：skips 型放弃同样转显式失败（框净 = 消息既不在框也不在 CLI 队列的
      // 幻影挂起），同走 15s 宽限防误杀慢晋升
      this.scheduleStuckFail(id, texts, "多次验证均未见消息进入终端");
    } else {
      // W-INJFIX：skip 是过程性判定（框净=已提交或原生排队），对用户无行动意义——
      // 降级 console 运维日志，不进时间线。1014 实锤：该行走 pushExternalLog 时 PM
      // 会话被每 3s 一条连刷（pending 滞留 + CLI 忙期间 skip 循环，relay 重启 skips
      // 清零后循环重启）；时间线只保留要求用户行动的终态（scheduleStuckFail 的
      // 「请到终端确认后重发」类）
      console.log(`[submit] skip sid=${id.slice(0, 14)}：${msg}`);
    }
  }

  // 补发回车前的防抢发守门：快照 CLI 输入框，有疑似人工输入则等停手再补。
  // 守门只对「快照成功且见到外来内容」成立（timeout/enter-after-wait 路径）；
  // 快照本身失败/超时/不可用（旧注入器/弹窗盖住/识别失败）无法证明有人在打字——
  // 按无人输入直接补发（W-CROSSQUEUE 2026-10-10 反转 #180 fail-closed：跨机云桥
  // 场景本机输入框不在现场、保护对象不存在，快照恒不可用曾 3 连放弃把消息挂死
  // （test.8 验收 i=9）；吞消息是最差结局，宁可偶发打断也不吞）。
  private async guardedStuckEnter(id: string, pid: number, texts: string[]): Promise<void> {
    const v = await guardCompensateEnter(texts, () => captureConsoleBottom(pid), {
      abort: () => {
        // 等待期间状态翻 WAITING（回车会误触弹窗）/ flush 进行中 / 会话消失：放弃本轮
        const st = this.mgr.getExternal(id);
        return !st || (st.status !== "WORKING" && st.status !== "DONE") || this.flushing.has(id) || (this.inputQueue.get(id)?.length ?? 0) > 0;
      },
    });
    if (v.kind === "skip-absent") {
      this.bumpStuckSkips(id, "输入框已无该排队消息（可能已随人工输入提交或被清空），跳过本次补发回车", texts);
      return;
    }
    if (v.kind === "timeout") {
      console.log(`[submit] defer sid=${id.slice(0, 14)}：检测到持续人工输入，本轮暂缓补发回车`);
      return;
    }
    if (v.kind === "aborted") return; // 状态变化，静默退出（下轮看门狗重判）
    if (v.kind === "enter-after-wait") {
      this.fireStuckEnter(id, pid, `已补发回车（检测到输入框有其他输入，等停手 ${Math.round(v.waitedMs / 100) / 10}s 后补发）`, texts);
      return;
    }
    if (v.kind === "unknown") {
      // 快照不可用 ≠ 有人在打字：守门理由只在「快照成功且见到外来内容」（timeout /
      // enter-after-wait 路径，原样保留本机保护）。快照失败只是无法证明——跨机（云桥
      // 连入）场景本机输入框根本不在现场，暂缓下去只有消息挂死（W-CROSSQUEUE 根因：
      // test.8 验收 i=9 公司网发消息永排队）。直发，不推「暂不补发」类警告。
      const stNow = this.mgr.getExternal(id);
      if (stNow?.status === "DONE") {
        // given_up（tries/skips 上限放弃）翻空闲的自愈口：清计数给一次干净直发
        //（fireStuckEnter 内 tries 闸要求先清计数；放行依据见 sweep 3099 行注释）
        this.stuckWatch.set(id, { lastTry: Date.now(), tries: 0, skips: 0, given_up: false, msgKey: normKey(texts?.[0] ?? "") });
        this.fireStuckEnter(id, pid, "快照不可用但 CLI 已空闲（无人打字），按空闲安全语义补发回车", texts);
        return;
      }
      this.fireStuckEnter(id, pid, "快照不可用（无法确认有人在输入），按无人输入直接补发回车", texts);
      return;
    }
    this.fireStuckEnter(id, pid, undefined, texts); // enter：快照确认框内只有滞留消息
  }
}

export function parseGateTools(raw: string | undefined): Set<string> {
  const def = "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch";
  return new Set((raw ?? def).split(",").map((s) => s.trim()).filter(Boolean));
}
