// hooks 桥接全链路测试：模拟 bridge-hook.mjs 的 POST 序列 + WS 客户端命令
// [w-graykeys-immunity] 灰度键免疫须首位 import：boot-env 文件应用发生在下方 src
// 静态 import（ws-server→storage/status→boot-env 链）求值期，只有更早的模块能在
// 应用前改道＋清扫（机制/口径见 gray-keys.ts 头注；local3red 诊断 §四-5 转修⑤）
import { printGrayKeysImmunity } from "./gray-keys.js";
import { normKey } from "../src/summarizer.js"; // 45e2 手植账本 msgKey 对齐（审查 A-P2-1 随批修）
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
import { loadConfig } from "../src/config.js";
import { startServer } from "../src/ws-server.js";
import { createPairingCodes } from "../src/pairing.js";
import { devId, generateKeyPair } from "../src/e2e.js";
import type { BridgeEvent, Command, CommandAckPayload, Envelope, LogEntry, SessionState, WaitingPayload } from "../src/types.js";
import type { AgentCallbacks, AgentLike } from "../src/agent-adapter.js";
import { printEnvFingerprint } from "./env-fingerprint.js";

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// 等注入落盘用轮询而非固定 wait：高负载下 fake-injector 子进程 spawn 可达秒级，
// 固定窗口（800/1500ms）反复偶发假阴性（18/21/30/31/32 段连续 flake 实录）
// 默认窗 4s→8s（W-INJECT）：同机负载（并行套件/生产 relay/会话进程）下 fake-injector
// spawn 可达秒级（本文件头注释前科），4s 窗跑出假阴性——只影响等待时长，不断言弱化
const waitLog = async (pred: () => boolean, ms = 8000): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end && !pred()) await wait(100);
};

const fakeLog = (): string[][] => {
  // 逐行容错：子进程 appendFileSync 与本读取竞态时会读到半行，整文件 try/catch 会把
  // 已完整的行一并丢掉（29 段 got -1 假阴性的根因）——半行跳过，完整行照收
  let raw: string;
  try {
    raw = readFileSync(INJECT_LOG, "utf-8");
  } catch {
    return [];
  }
  const out: string[][] = [];
  for (const l of raw.split(/\r?\n/)) {
    if (!l) continue;
    try {
      out.push(JSON.parse(l));
    } catch {}
  }
  return out;
};

// [P1③ 慢键拆解（ci-speed-audit 2026-12-09）] 本套件原单键 CI 中位 346s（真定时器
// 设计态：看门狗 3s 主循/守门窗口/15s 宽限全是产品节律，压缩=动断言语义需 owner 评审）
// ——按语义分五段并行化：test:bridge-a/b/c/d/e（package.json 注册同名 npm 键传 --seg=）。
// 拆分纪律（等价性三条）：
//   ① 断言集恒等——段门只切执行流，每条 assert 原文不动；五段并集 = 拆前全量集
//     （CI 实证口径：拆前 test:bridge 腿 504 条「ok -」清单 vs 拆后五腿并集 diff 为空）。
//   ② 段边界只落在自含式切口——a 段整段持有 §0-28d2 的 cli-1 生命周期（其间的顶层
//     const 经机械审计零跨段引用）；b 段起各段自种会话/夹具（29=cli-7、30-33=自hook
//     cli-1、36/45=cli-10、46+=COMMAND_CREATE，均为段落内 ensureExternal/自建卡）。
//   ③ 每段独立完整 preamble（server/ws/env 沙盒/灰度免疫），段间零进程共享——
//     33 段 cloudOnline 门控旗自段内复位，跨段无残留。
// 无参直跑（tsx tests/test-bridge.ts）＝全量本地回归口径，与拆前行为一致。
// 段值非法即 exit 2：拼错段名静默空跑会打出「PASSED」假绿（吞红红线）。
const SEGS = ["a", "b", "c", "d", "e"] as const;
const SEG_ARG = (() => {
  const m = process.argv.find((a) => a.startsWith("--seg="));
  return m ? m.slice("--seg=".length) : "all";
})();
if (SEG_ARG !== "all" && !(SEGS as readonly string[]).includes(SEG_ARG)) {
  console.error(`FAIL: --seg=${SEG_ARG} 非法（合法值：all | ${SEGS.join(" | ")}）`);
  process.exit(2);
}
const seg = (s: (typeof SEGS)[number]): boolean => SEG_ARG === "all" || SEG_ARG === s;

// [w-local3red-fixes ④] 环境指纹哨兵：先于本套件 env 设置打「继承态」指纹（local3red 诊断 §四-4）
printEnvFingerprint("bridge");
// [w-graykeys-immunity] 灰度五键双通道免疫自证：env 继承键名＋文件通道改道实况
// （免疫已在首位 import 执行，此处只留证据行——下次本机红免考古）
printGrayKeysImmunity("bridge");
// [w-local3red-fixes ①] hook 事件 cwd 用固定假路径：worktree 落 /private/tmp 时 process.cwd()
// 命中 isSandboxCwd 判据②（/^\/(private\/)?tmp\//）被 handleEvent 首行吞事件（#275S 沙盒
// 护栏对测试 worktree 误伤——local3red 诊断形态二主根因）。假路径不命中任何判据，套件对
// 本机任意 worktree 位置免疫（ensureExternal 不校验存在性；A4 先例 /tmp/no-such-cwd-xyz 同理）
const EV_CWD = "/home/user/proj-demo";
// [w-local3red-fixes ②] CCR_PORT 强赋值：派生 worker 会话 env 自带 CCR_PORT=8787（生产口），
// 原 ||= 保留泄漏值→测试实例抢生产口 EADDRINUSE 秒退（local3red 诊断形态一）。并行错开
// 端口的覆写键迁 CCR_TEST_PORT（原 CCR_PORT 覆写键退役——仓内无调用方，test:75r 用 env -u 不受影响）
process.env.CCR_PORT = process.env.CCR_TEST_PORT || "8798"; // 并行错开端口：CCR_TEST_PORT=x npm run test:bridge
process.env.CCR_TOKEN = "test-token-123";
process.env.CCR_BRIDGE_TOKEN = "bridge-token-456";
process.env.CCR_NO_TITLE_GEN = "1";
// 看门狗/子 Agent TTL 测试短值（Bridge 构造时读取；生产默认 90s/60s/10min/30min）
process.env.CCR_STUCK_AFTER_MS = "2000";
process.env.CCR_STUCK_RETRY_MS = "1500";
process.env.CCR_SUBAGENT_END_TTL_MS = "2000";
process.env.CCR_SUBAGENT_RUN_TTL_MS = "3000";
process.env.CCR_INJECT_CMD = fileURLToPath(new URL("./fake-injector.mjs", import.meta.url));
// 进程存活硬信号清扫（46 段）：假 pid 世界整体关掉，46 段局部开启做专项验证
process.env.CCR_DEAD_SWEEP = "0";
// 终端转轮行采集器关门：45f 段 peek 计数断言不受后台采集干扰
process.env.CCR_NO_TERM_LINE = "1";
const INJECT_LOG = fileURLToPath(new URL("../data/test-inject.log", import.meta.url));
process.env.CCR_INJECT_LOG = INJECT_LOG;
rmSync(INJECT_LOG, { force: true });
// 孤儿扫描（34 段）用临时 projects 根，防止测试扫到真实 ~/.claude/projects
const PROOT = fileURLToPath(new URL("../data/test-projects/", import.meta.url));
process.env.CCR_PROJECTS_ROOT = PROOT;
// 外部引擎 sessions 根隔离（w-graykeys-immunity 实勘补面）：engineScanners 缺省每
// 5s（CCR_ENGINE_SCAN_MS 缺省）实扫宿主 ~/.codex/sessions 等真实转录目录——本机
// 实测 [adopt-gate] 拒收 stale-8d/14d/80d 的真实 codex 会话且每轮不同（宿主活动实
// 时变化），负载突发随时打穿时敏断言（45e/45e2 看门狗相位、30a 的 150ms 窗实测
// 中招）。engineRoot 的 CCR_*_SESSIONS_ROOT 覆盖变量即为此设计的沙盒旋钮
// （engine-rollouts.ts:37「测试沙盒用」）；指到空测试目录＝scan() 静默返回空
// （根目录不存在/空不报错，设计语义），断言不再跟宿主活动赛跑。
const ENGINE_ROOT = fileURLToPath(new URL("../data/test-engine-sessions/", import.meta.url));
rmSync(ENGINE_ROOT, { recursive: true, force: true });
mkdirSync(ENGINE_ROOT, { recursive: true });
for (const k of ["CCR_CODEX_SESSIONS_ROOT", "CCR_TRAE_SESSIONS_ROOT", "CCR_QWEN_SESSIONS_ROOT", "CCR_CODEBUDDY_SESSIONS_ROOT", "CCR_ZCODE_SESSIONS_ROOT"]) process.env[k] = ENGINE_ROOT;
rmSync(PROOT, { recursive: true, force: true });
// 34 段断言删除墓碑：先清上一轮残留，保证测试幂等
rmSync(fileURLToPath(new URL("../data/deleted-ext.json", import.meta.url)), { force: true });
// 数据目录隔离（2026-09-16 title-overrides 引爆）：改名持久化/child-sessions/墓碑等
// 全落 repo data/，与真实 ~/.cc-deck/data 互不可见——否则套件写入真实目录、下一轮
// 建卡回放，"title from prompt" 断言失败（功能正确、测试污染）
const TDATA = fileURLToPath(new URL("../data/test-datadir/", import.meta.url));
process.env.CCR_DATA_DIR = TDATA;
rmSync(TDATA, { recursive: true, force: true });
// Leader 禁用（防御性）：本套件 in-process 直连 SessionManager（不走 index.ts 启动
// 序），ensureLeader 当前不在调用链上——但任何未来演进（照 index.ts 全序起服务、
// 或某段补调 ensureLeader）都会踩「无锚即 spawn 真 CLI」路径（2026-09-28 expo 沙盒
// 实锤同款）。本套件不测团队，先钉死确保永不发生；生产语义不受影响（不设 env）
process.env.CCR_NO_LEADER = "1";
// org 目录隔离（2026-10-03 实锤）：orgDir() 固定 ~/.cc-deck/org（不跟 CCR_DATA_DIR
// 走）——本套件看门狗接管流的 dispatch 回执曾漏写真实 org 的 dispatch-log.ndjson
//（现场三条 22:49/23:18/01:12 同源）。指到测试目录，与其余隔离套件（test-org 等
// CCR_ORG_DIR 先例）对齐
const TORG = fileURLToPath(new URL("../data/test-orgdir/", import.meta.url));
rmSync(TORG, { recursive: true, force: true });
process.env.CCR_ORG_DIR = TORG;
// artifacts 目录隔离（DEV-225 实勘补面）：189 段看门狗接管流 recoverFromStall →
// appendDispatch → artifactsDir() 在装有生产 cc-deck 的开发机上解析到 ~/.cc-deck/
// artifacts，被 test-data-guard 第四口闸拒跑（测试语境×真生产数据在场×落生产家），
// 套件整跑在 189f 必挂——与 CCR_ORG_DIR 同款补第三键钉档（data-guard 报错文案与
// tests/test-lib.ts pinSandbox 皆此口径）；CI 自建空壳家无生产数据不触发，纯开发机面
const TART = fileURLToPath(new URL("../data/test-artifactsdir/", import.meta.url));
rmSync(TART, { recursive: true, force: true });
process.env.CCR_ARTIFACTS_DIR = TART;
// 用户配置隔离：onReady 的任务工具兜底会写 settings.json——指到测试目录，
// 防止套件碰真实 ~/.claude（外部用户机器上跑同一保护，这里防测试污染本机）
const CCFG = fileURLToPath(new URL("../data/test-claude-cfg/", import.meta.url));
rmSync(CCFG, { recursive: true, force: true });
mkdirSync(CCFG, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = CCFG;
const cfg = loadConfig();
const bus = new EventBus();
const mgr = new SessionManager(bus, cfg);
let cloudOnline = false; // 33 段置 true：云通道手机计入"在线"门控
// holdMs 1200→5000（W-INJECT）：17.5 段从 PreToolUse 到 CONTINUE 有 600ms 固定等待+ack
// 往返，同机高负载（生产 relay/并行套件/会话进程）下 >1200ms 即挂起超时自动放行，CONTINUE
// 撞「no such pending request」假失败（mine 三跑两挂、base 也挂过同族 29 段实录）。
// 只动套件参数，生产默认 590s 不变
const { bridge } = startServer(bus, mgr, cfg, { holdMs: 5000, questionHoldMs: 800, gateToolsRaw: "Bash,Edit", cloudHasPhones: () => cloudOnline });
await wait(300);

const http = `http://127.0.0.1:${cfg.port}`;
const extId = (cli: string) => "ext-" + cli;

function hook(ev: Partial<BridgeEvent> & { event: string }, token = cfg.bridgeToken): Promise<{ status: number; body: { decision?: string; reason?: string } }> {
  return fetch(`${http}/bridge/hook`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-bridge-token": token },
    body: JSON.stringify({ session_id: "cli-1", cwd: EV_CWD, ...ev }), // [①] 假路径免疫（见上 const EV_CWD）
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
}

// WS 客户端
const events: Envelope[] = [];
const acks: CommandAckPayload[] = [];
let wsCur: WebSocket | undefined;
function attach(ws: WebSocket) {
  wsCur = ws;
  ws.on("message", (d) => {
    const m = JSON.parse(String(d)) as Envelope | (CommandAckPayload & { type: string });
    if ((m as { type: string }).type === "COMMAND_ACK") acks.push(m as CommandAckPayload);
    else events.push(m as Envelope);
  });
}
const first = new WebSocket(`ws://127.0.0.1:${cfg.port}/ws?token=${cfg.token}`);
attach(first);
await new Promise((r) => first.once("open", r));
await wait(200);

function send(type: Command["type"], payload: unknown): string {
  const id = randomUUID();
  wsCur!.send(JSON.stringify({ command_id: id, type, payload, ts: Date.now() }));
  return id;
}
async function waitAck(id: string): Promise<CommandAckPayload> {
  for (let i = 0; i < 20; i++) {
    const a = acks.find((x) => x.command_id === id);
    if (a) return a;
    await wait(100);
  }
  throw new Error("ack timeout");
}
const findEvt = (type: string, sid = extId("cli-1")) => events.find((e) => e.type === type && e.session_id === sid);
// [P1③] 原段 a 内联 helper 提升共享（§38 段 c 也用——tsc 全量检查捕获，勿回落段内）
const pendOf = (sid: string) => mgr.snapshot().find((s) => s.session_id === sid)?.pending_inputs ?? [];

// ===== 段 a（test:bridge-a）：§0-§28d-2——hook 协议/远程审批/EXT 注入队列/子 Agent 状态 =====
if (seg("a")) {
// 0. health
assert((await fetch(`${http}/health`)).ok, "server listening");

// 1. 错 token → 403
const forbidden = await hook({ event: "UserPromptSubmit", prompt: "x" }, "WRONG");
assert(forbidden.status === 403, "wrong bridge token rejected");

// 2. UserPromptSubmit → SESSION_CREATED(external)
const r1 = await hook({ event: "UserPromptSubmit", prompt: "帮我修复登录页面的 bug" });
await wait(200);
assert(r1.status === 200 && r1.body.decision === "pass", "UserPromptSubmit pass");
const created = findEvt("SESSION_CREATED") as Envelope<"SESSION_CREATED", { external?: boolean; title: string }> | undefined;
assert(!!created, "SESSION_CREATED emitted");
assert(created?.payload.external === true, "created marked external");
assert(created?.payload.title === "帮我修复登录页面的 bug", "title from prompt");

// 3. remote_mode 关：PreToolUse Bash → 立即 pass
let r2 = await hook({ event: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, permission_mode: "default" });
await wait(150);
assert(r2.body.decision === "pass", "gate off: immediate pass");
assert(events.some((e) => e.type === "SESSION_LOG" && (e.payload as { kind: string }).kind === "tool_use"), "tool_use logged");

// 4. 开远程审批 → EXT_MODE ack + UPDATE(remote_mode)
const ackId = send("COMMAND_EXT_MODE", { session_id: extId("cli-1"), enabled: true });
const ack4 = await waitAck(ackId);
assert(ack4.ok, "EXT_MODE acked");
const upd = events.filter((e) => e.type === "SESSION_UPDATED").at(-1) as Envelope<"SESSION_UPDATED", { remote_mode?: boolean }> | undefined;
assert(upd?.payload.remote_mode === true, "UPDATE carries remote_mode=true");

// 5. PreToolUse Bash → 挂起 + WAITING(decidable) → CONTINUE → allow
const held1 = hook({ event: "PreToolUse", tool_name: "Bash", tool_input: { command: "rm -rf build" }, permission_mode: "default" });
await wait(300);
const waiting = findEvt("SESSION_WAITING") as Envelope<"SESSION_WAITING", WaitingPayload> | undefined;
assert(!!waiting, "WAITING emitted while held");
assert(waiting?.payload.decidable === true, "WAITING decidable");
const contId = send("COMMAND_CONTINUE", { session_id: extId("cli-1"), request_id: waiting!.payload.request_id });
assert((await waitAck(contId)).ok, "CONTINUE acked");
assert((await held1).body.decision === "allow", "hook got allow");
assert(!!findEvt("SESSION_WAITING_RESOLVED"), "WAITING_RESOLVED emitted");

// 6. 再来一次 → REJECT → deny + reason
const held2 = hook({ event: "PreToolUse", tool_name: "Bash", tool_input: { command: "curl evil" }, permission_mode: "default" });
await wait(300);
const w2 = events.filter((e) => e.type === "SESSION_WAITING").at(-1) as Envelope<"SESSION_WAITING", WaitingPayload>;
const rejId = send("COMMAND_REJECT", { session_id: extId("cli-1"), request_id: w2.payload.request_id, reason: "不放心这个命令" });
await waitAck(rejId);
const r6 = await held2;
assert(r6.body.decision === "deny" && r6.body.reason === "不放心这个命令", "hook got deny + reason");

// 7. bypassPermissions → 不拦截
let r7 = await hook({ event: "PreToolUse", tool_name: "Bash", tool_input: { command: "echo hi" }, permission_mode: "bypassPermissions" });
assert(r7.body.decision === "pass", "bypass mode: no gating");

// 8. 非门控工具（Read）→ pass
let r8 = await hook({ event: "PreToolUse", tool_name: "Read", tool_input: { file_path: "a.ts" }, permission_mode: "default" });
assert(r8.body.decision === "pass", "non-gated tool: pass");

// 9. 挂起超时 → pass + WAITING_RESOLVED(timeout)
const before9 = events.filter((e) => e.type === "SESSION_WAITING_RESOLVED").length;
const r9 = await hook({ event: "PreToolUse", tool_name: "Edit", tool_input: { file_path: "a.ts" }, permission_mode: "default" });
assert(r9.body.decision === "pass", "hold timeout: pass");
const resolved = events.filter((e) => e.type === "SESSION_WAITING_RESOLVED");
assert(resolved.length === before9 + 1 && (resolved.at(-1)!.payload as { decision: string }).decision === "timeout", "timeout resolved event");

// 10. 无客户端在线 → 不拦截
wsCur!.close();
await wait(300);
let r10 = await hook({ event: "PreToolUse", tool_name: "Bash", tool_input: { command: "echo x" }, permission_mode: "default" });
assert(r10.body.decision === "pass", "no clients online: pass");
// 重连
const second = new WebSocket(`ws://127.0.0.1:${cfg.port}/ws?token=${cfg.token}`);
attach(second);
await new Promise((r) => second.once("open", r));
await wait(200);
const snap = events.filter((e) => e.type === "SNAPSHOT").at(-1) as Envelope<"SNAPSHOT", { sessions: { session_id: string; external?: boolean; remote_mode?: boolean }[] }>;
const extSnap = snap.payload.sessions.find((s) => s.session_id === extId("cli-1"));
assert(!!extSnap && extSnap.external === true && extSnap.remote_mode === true, "snapshot: external session with remote_mode");

// 11. Notification 权限 → passive WAITING
await hook({ event: "Notification", message: "Claude needs your permission to use Bash" });
await wait(150);
const w11 = events.filter((e) => e.type === "SESSION_WAITING").at(-1) as Envelope<"SESSION_WAITING", WaitingPayload>;
assert(w11?.payload.decidable === false, "passive WAITING (not decidable)");

// 12. 外部会话 MESSAGE → 拒绝
const msgId = send("COMMAND_MESSAGE", { session_id: extId("cli-1"), text: "hi" });
const ack12 = await waitAck(msgId);
assert(ack12.ok === false && (ack12.error ?? "").includes("外部会话"), "MESSAGE rejected for external");

// 13. PostToolUse → 清 passive WAITING + tool_result
await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: { stdout: "ok" } });
await wait(150);
const upd13 = events.filter((e) => e.type === "SESSION_UPDATED").at(-1) as Envelope<"SESSION_UPDATED", { status: string }>;
assert(upd13?.payload.status === "WORKING", "passive waiting cleared");

// 14. Stop → DONE
await hook({ event: "Stop" });
await wait(150);
const done = findEvt("SESSION_DONE") as Envelope<"SESSION_DONE", { duration_ms: number }> | undefined;
assert(!!done && done.payload.duration_ms >= 0, "Stop → DONE");

// 15. cli_pid 捕获：事件携带 cli_pid → 状态存储（新回合 WORKING）
await hook({ event: "UserPromptSubmit", prompt: "看看这个目录", cli_pid: process.pid });
await wait(150);
assert(mgr.snapshot().find((s) => s.session_id === extId("cli-1"))?.cli_pid === process.pid, "cli_pid captured");

// 16. WORKING 时 EXT_INPUT → 立即注入（CLI 原生排队）；W-INJECT P0 尾声起不再发
// "已注入终端"system 日志（回显由 pending_inputs 承载，system 行=重复噪音，用户体感啰嗦已删）
const busyId = send("COMMAND_EXT_INPUT", { session_id: extId("cli-1"), text: "忙时直发A" });
assert((await waitAck(busyId)).ok, "EXT_INPUT while WORKING acked");
await waitLog(() => fakeLog().some((a) => a[1] === "忙时直发A"));
const fl16 = fakeLog().filter((a) => a[1] === "忙时直发A");
assert(fl16.length === 1 && fl16[0][0] === String(process.pid) && !fl16[0].includes("noenter"), "busy injection direct with enter");
assert(!events.some((e) => e.type === "SESSION_LOG" && String((e.payload as { text: string }).text).includes("已注入终端")), "busy injection NOT logged（已注入终端噪音行已删，回显走 pending_inputs）");
assert(pendOf(extId("cli-1")).some((p) => p.text === "忙时直发A"), "busy inject echoed in pending_inputs");

// 16b. W-INJECT P0 泄漏回归：Bridge.forget 统一回收——造脏状态（含零 delete 的纯增长键位）→ forget → 全清。
// 背景：29 个以 ext id 为键的 Map/Set 原无会话级清理路径，常驻 relay 高频 ext churn 下慢性泄漏。
// 访问用 any 桥：部分键位是 private（封装正确），泄漏回归属白盒断言，运行时直访。
{
  const b = bridge as unknown as Record<string, any>; // 白盒泄漏断言：键位 Map/Set 混合，any 桥最省（运行时形态自证）
  b.nameMisses.set(extId("cli-1"), 3);
  b.lastHookAt.set(extId("cli-1"), Date.now());
  b.extUsage.set(extId("cli-1"), { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, model: "m", ctx: 1 });
  b.recentUserMsgs.set(extId("cli-1"), new Map([["k", { ts: Date.now(), via: "promote" }]]));
  b.cliStatusAt.set(extId("cli-1"), Date.now());
  b.termLine.set(extId("cli-1"), "x");
  b.titleScanned.add(extId("cli-1"));
  b.submitEnterRearms.set(extId("cli-1"), 5); // DEV-225：重挂封顶账随 forget 清
  b.injectProbeRearms.set(extId("cli-1"), 5); // DEV-233：probe 重挂账随 forget 清（原先仅晋升清零）
  bridge.forget(extId("cli-1"));
  assert(
    !b.nameMisses.has(extId("cli-1")) && !b.lastHookAt.has(extId("cli-1"))
    && !b.extUsage.has(extId("cli-1")) && !b.recentUserMsgs.has(extId("cli-1"))
    && !b.cliStatusAt.has(extId("cli-1")) && !b.termLine.has(extId("cli-1"))
    && !b.titleScanned.has(extId("cli-1")) && !b.pending.has(extId("cli-1"))
    && !b.inputQueue.has(extId("cli-1")) && !b.stuckWatch.has(extId("cli-1"))
    && !b.submitEnterRearms.has(extId("cli-1")) && !b.injectProbeRearms.has(extId("cli-1")),
    "forget 统一回收（零 delete 键位+常规键位全清）",
  );
}

// 17. EXT_STOP（WORKING）→ 注入 Esc
const escId = send("COMMAND_EXT_STOP", { session_id: extId("cli-1") });
assert((await waitAck(escId)).ok, "EXT_STOP acked");
await waitLog(() => fakeLog().some((a) => a[0] === String(process.pid) && a[1] === "--esc"));
assert(fakeLog().some((a) => a[0] === String(process.pid) && a[1] === "--esc"), "esc injected");

// 17.5 WAITING（远程审批挂起）时 EXT_INPUT → relay 侧排队，不注入
const held17 = hook({ event: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm run build" }, permission_mode: "default" });
await wait(300);
const w17 = events.filter((e) => e.type === "SESSION_WAITING").at(-1) as Envelope<"SESSION_WAITING", WaitingPayload>;
assert(!!w17 && w17.payload.decidable === true, "17.5 WAITING(decidable) emitted");
const qId = send("COMMAND_EXT_INPUT", { session_id: extId("cli-1"), text: "排队消息A" });
assert((await waitAck(qId)).ok, "EXT_INPUT queued acked");
await wait(300);
assert(!fakeLog().some((a) => a[1] === "排队消息A"), "no injection while WAITING");
assert(!events.some((e) => e.type === "SESSION_LOG" && String((e.payload as { text: string }).text).includes("已排队")), "queue NOT logged（W-INJECT 令：过程提示全删，排队态由 pending 气泡表达）");
assert(pendOf(extId("cli-1")).some((p) => p.text === "排队消息A"), "queued msg echoed in pending_inputs");
const cont17 = send("COMMAND_CONTINUE", { session_id: extId("cli-1"), request_id: w17.payload.request_id });
assert((await waitAck(cont17)).ok, "17.5 CONTINUE acked");
assert((await held17).body.decision === "allow", "17.5 hook got allow");

// 18. Stop → DONE 后自动 flush 队列（末条带回车）
//    steering 消息（忙时直发A，已注入）晋升为正式消息；仍在队列的（排队消息A）保留 pending 等 UPS 晋升
await hook({ event: "Stop" });
await waitLog(() => fakeLog().some((a) => a[1] === "排队消息A"));
const fl18 = fakeLog().filter((a) => a[1] === "排队消息A");
assert(fl18.length === 1 && fl18[0][0] === String(process.pid) && !fl18[0].includes("noenter"), "queued msg flushed with enter");
const umLogs = (t: string) => events.filter((e) => e.type === "SESSION_LOG" && (e.payload as { kind: string; text: string }).kind === "user_message" && (e.payload as { text: string }).text === t).length;
assert(umLogs("忙时直发A") === 1, "steering msg promoted on Stop");
assert(!pendOf(extId("cli-1")).some((p) => p.text === "忙时直发A"), "promoted msg removed from pending");
assert(pendOf(extId("cli-1")).some((p) => p.text === "排队消息A"), "still-queued msg kept in pending");

// 19. 空闲直达：DONE 状态 EXT_INPUT 立即注入
const dId = send("COMMAND_EXT_INPUT", { session_id: extId("cli-1"), text: "空闲直发" });
assert((await waitAck(dId)).ok, "EXT_INPUT idle acked");
await waitLog(() => fakeLog().some((a) => a[1] === "空闲直发"));
assert(fakeLog().some((a) => a[1] === "空闲直发"), "idle injection direct");
assert(pendOf(extId("cli-1")).some((p) => p.text === "空闲直发"), "idle inject echoed in pending_inputs");

// 19.5 晋升去重：CLI 处理空闲注入 → UserPromptSubmit 同文本 → pending 移除 + 仅一条 user_message（上浮不重复）
await hook({ event: "UserPromptSubmit", prompt: "空闲直发" });
await wait(200);
assert(umLogs("空闲直发") === 1, "UPS promotes pending into single user_message");
assert(!pendOf(extId("cli-1")).some((p) => p.text === "空闲直发"), "promoted msg removed from pending");

// 20. 无 cli_pid（WORKING 中 pid 未定位）：不再硬拒（506a58c/60e2339 恢复语义放宽后
//     旧断言过期）——ack 收下 + pending 回显兜底不静默丢失；flush 阶段弃队列并记系统日志
await hook({ event: "UserPromptSubmit", prompt: "无 pid 会话", session_id: "cli-2" });
await wait(150);
const noPidId = send("COMMAND_EXT_INPUT", { session_id: extId("cli-2"), text: "x" });
const ack20 = await waitAck(noPidId);
assert(ack20.ok === true, "EXT_INPUT without pid acked (queued, not silently lost)");
assert(pendOf(extId("cli-2")).some((p) => p.text === "x"), "no-pid msg echoed in pending_inputs");
const noStopId = send("COMMAND_EXT_STOP", { session_id: extId("cli-2") });
assert((await waitAck(noStopId)).ok === false, "EXT_STOP without pid rejected");
await hook({ event: "SessionEnd", session_id: "cli-2", reason: "clear" });

// 21. 注入失败（attach fail）→ 清 pid + 弃队列 + 日志
await hook({ event: "UserPromptSubmit", prompt: "要失败的会话", session_id: "cli-3", cli_pid: 424242 });
await wait(150);
const fId = send("COMMAND_EXT_INPUT", { session_id: extId("cli-3"), text: "会失败" });
assert((await waitAck(fId)).ok, "EXT_INPUT acked (immediate inject will fail)");
await hook({ event: "Stop", session_id: "cli-3" });
await waitLog(() => fakeLog().some((a) => a[0] === "424242"));
assert(fakeLog().some((a) => a[0] === "424242"), "inject attempted on dead pid");
// 注入尝试落盘后失败清理链（clearPid + 失败日志）异步一拍——高负载下同拍断言偶发假阴性
await waitLog(() => mgr.snapshot().find((s) => s.session_id === extId("cli-3"))?.cli_pid === undefined);
assert(mgr.snapshot().find((s) => s.session_id === extId("cli-3"))?.cli_pid === undefined, "pid cleared on failure");
assert(events.some((e) => e.type === "SESSION_LOG" && String((e.payload as { text: string }).text).includes("注入失败")), "failure logged");

// 22. SessionEnd → log
await hook({ event: "SessionEnd", reason: "clear" });
await wait(150);
assert(events.some((e) => e.type === "SESSION_LOG" && String((e.payload as { text: string }).text).includes("会话结束")), "SessionEnd logged");

// 22.5 重登记：SessionEnd 现在主动关闭即清卡片（状态收口）——后续段落需要会话存在，
//      hook 重登记模拟用户在同一终端开新一轮
await hook({ event: "UserPromptSubmit", prompt: "收尾后重登记", cli_pid: process.pid });
await wait(150);

// 23. COMMAND_RENAME：改名 + 锁定（title_locked）
const renId = send("COMMAND_RENAME", { session_id: extId("cli-1"), title: "我的会话" });
const ack23 = await waitAck(renId);
assert(ack23.ok, "RENAME acked");
await wait(150);
// W-INJECT：pid 帧是新增的合法 UPDATED 帧型（setExternalCliPid 变更即落帧），可能排
// 在 rename 帧之后——断言改取「最后一个带 title 的帧」，不再假设 rename 帧是最新帧
const upd23 = [...events].reverse().find((e) => e.type === "SESSION_UPDATED" && (e.payload as { title?: string }).title !== undefined) as Envelope<"SESSION_UPDATED", { title?: string; title_locked?: boolean }> | undefined;
assert(upd23?.payload.title === "我的会话" && upd23?.payload.title_locked === true, "UPDATE carries title + title_locked");
assert(mgr.snapshot().find((s) => s.session_id === extId("cli-1"))?.title === "我的会话", "state renamed");

// 24. 空标题 → 拒绝
const ren2Id = send("COMMAND_RENAME", { session_id: extId("cli-1"), title: "   " });
const ack24 = await waitAck(ren2Id);
assert(ack24.ok === false, "empty rename rejected");

// 25. PC 端敲字排队（transcript queue-operation）→ pending 回显；steering 交付（attachment）→ 晋升正式消息；重复 enqueue 去重
{
  const { appendFileSync, writeFileSync } = await import("node:fs");
  const T = fileURLToPath(new URL("../data/test-transcript.jsonl", import.meta.url));
  rmSync(T, { force: true });
  writeFileSync(T, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "基线" }] } }) + "\n");
  const umCount = (t: string) =>
    events.filter((e) => e.type === "SESSION_LOG" && (e.payload as { kind?: string; text?: string }).kind === "user_message" && (e.payload as { text: string }).text === t).length;
  const before25 = umCount("PC敲字排队消息");
  // 首个带 transcript 的事件：建立偏移（首读只取最后一条正文）
  await hook({ event: "UserPromptSubmit", prompt: "排队测试回合", cli_pid: process.pid, transcript_path: T });
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  // 用户在 PC 终端敲字 → CLI 写 enqueue 台账 → 下一次增量读补进 pending_inputs
  appendFileSync(T, JSON.stringify({ type: "queue-operation", operation: "enqueue", content: "PC敲字排队消息" }) + "\n");
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  assert(pendOf(extId("cli-1")).some((p) => p.text === "PC敲字排队消息"), "PC-typed enqueue reflected in pending_inputs");
  // steering 中途交付（remove + attachment，无 UserPromptSubmit）→ 出 pending + 记正式消息
  appendFileSync(T, JSON.stringify({ type: "queue-operation", operation: "remove" }) + "\n");
  appendFileSync(T, JSON.stringify({ type: "attachment", attachment: { type: "queued_command", prompt: "PC敲字排队消息" } }) + "\n");
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  assert(!pendOf(extId("cli-1")).some((p) => p.text === "PC敲字排队消息"), "steered msg leaves pending on delivery");
  assert(umCount("PC敲字排队消息") === before25 + 1, "steered msg logged as user_message exactly once");
  // 已晋升的文本再次 enqueue（陈旧台账）→ 不回塞 pending
  appendFileSync(T, JSON.stringify({ type: "queue-operation", operation: "enqueue", content: "PC敲字排队消息" }) + "\n");
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  assert(!pendOf(extId("cli-1")).some((p) => p.text === "PC敲字排队消息"), "stale enqueue of promoted text not re-queued");
  assert(umCount("PC敲字排队消息") === before25 + 1, "no duplicate user_message from stale enqueue");
  rmSync(T, { force: true });
}

// 26. #126 排队消息晋升双显回归：CLI 会把多条排队消息合并成一条 enqueue / attachment /
//     UserPromptSubmit（"\r" 连接、消息内换行折叠为空格），relay 必须只按原句各记一次
{
  const { appendFileSync, writeFileSync } = await import("node:fs");
  const T = fileURLToPath(new URL("../data/test-transcript.jsonl", import.meta.url));
  rmSync(T, { force: true });
  writeFileSync(T, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "基线26" }] } }) + "\n");
  const umCount = (t: string) =>
    events.filter((e) => e.type === "SESSION_LOG" && (e.payload as { kind?: string; text?: string }).kind === "user_message" && (e.payload as { text: string }).text === t).length;
  const pendTexts = () => pendOf(extId("cli-1")).map((p) => p.text);
  // 手机连发两条（A 带内部换行，B 短句），CLI 忙 → 原生排队
  await hook({ event: "UserPromptSubmit", prompt: "双显回归回合一", cli_pid: process.pid, transcript_path: T });
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  const A = "任务清单太多了。\n具体显示逻辑你来定，可以参考近一天或前 N 条的方案";
  const B = "侧边栏手势保留现状即可";
  for (const t of [A, B]) {
    const xId = send("COMMAND_EXT_INPUT", { session_id: extId("cli-1"), text: t });
    assert((await waitAck(xId)).ok, `26 EXT_INPUT queued: ${t.slice(0, 8)}`);
  }
  await wait(1500); // 等 flushQueue 把两条都注入完（每条 400ms 间隔），Stop 时队列为空才走晋升
  assert(pendTexts().length === 2, "26 two phone msgs in pending");
  // ① CLI 合并形态 enqueue（A 折叠空格 + "\r" + B）→ 不得回塞第三条 pending；
  // #43 起 enqueue=CLI 已收到的回执，直接晋升出队（不再等 UPS）——两条 pending 全清
  appendFileSync(T, JSON.stringify({ type: "queue-operation", operation: "enqueue", content: A.replace(/\n/g, " ") + "\r" + B }) + "\n");
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  assert(pendTexts().length === 0, "26 merged enqueue promotes (no 3rd pending, queue cleared)");
  // ② Stop 晋升：A、B 各记一条 user_message，pending 清空
  await hook({ event: "Stop", transcript_path: T });
  await wait(200);
  assert(umCount(A) === 1, "26 A logged exactly once on Stop");
  assert(umCount(B) === 1, "26 B logged exactly once on Stop");
  assert(pendTexts().length === 0, "26 pending cleared once");
  // ③ CLI 回合结束把整队合并成一条真 prompt 再提交 → 不得重复记录
  await hook({ event: "UserPromptSubmit", prompt: A.replace(/\n/g, " ") + "\r" + B, transcript_path: T });
  await wait(200);
  assert(umCount(A) === 1 && umCount(B) === 1, "26 joined re-submit logs nothing new");
  // ④ steering 中途交付合并形态（attachment "C\rD"）→ 按原句各记一条，pending 清空；随后 Stop 不再补记
  const C = "我发了两条消息都在排队，上去之后显示了两次";
  const D = "近三天的范围是不是太大了";
  await hook({ event: "UserPromptSubmit", prompt: "双显回归回合二", cli_pid: process.pid, transcript_path: T });
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  for (const t of [C, D]) {
    const xId = send("COMMAND_EXT_INPUT", { session_id: extId("cli-1"), text: t });
    assert((await waitAck(xId)).ok, `26 EXT_INPUT queued: ${t.slice(0, 8)}`);
  }
  await wait(1200);
  appendFileSync(T, JSON.stringify({ type: "queue-operation", operation: "remove" }) + "\n");
  appendFileSync(T, JSON.stringify({ type: "attachment", attachment: { type: "queued_command", prompt: C + "\r" + D } }) + "\n");
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  await wait(200);
  assert(umCount(C) === 1 && umCount(D) === 1, "26 merged steer logs each original msg once");
  assert(pendTexts().length === 0, "26 pending cleared by merged steer");
  await hook({ event: "Stop", transcript_path: T });
  await wait(200);
  assert(umCount(C) === 1 && umCount(D) === 1, "26 Stop after merged steer logs nothing new");
  // ⑤ 合并形态直接作为 UserPromptSubmit 先到（pending 未清）→ 整批晋升、各记一条
  const E = "第五条排队消息";
  const F = "第六条排队消息";
  await hook({ event: "UserPromptSubmit", prompt: "双显回归回合三", cli_pid: process.pid, transcript_path: T });
  for (const t of [E, F]) {
    const xId = send("COMMAND_EXT_INPUT", { session_id: extId("cli-1"), text: t });
    await waitAck(xId);
  }
  await wait(1500);
  await hook({ event: "UserPromptSubmit", prompt: E + "\r" + F, transcript_path: T });
  await wait(200);
  assert(umCount(E) === 1 && umCount(F) === 1, "26 joined UserPromptSubmit promotes each pending once");
  assert(pendTexts().length === 0, "26 pending cleared once by joined promote");
  // ⑥ 去重不吞真实重发：PC 手敲同句两次 → 各记一条；手机快速重发同句两次 → Stop 各记一条
  await hook({ event: "UserPromptSubmit", prompt: "手敲重发不吞测试", transcript_path: T });
  await hook({ event: "UserPromptSubmit", prompt: "手敲重发不吞测试", transcript_path: T });
  await wait(200);
  assert(umCount("手敲重发不吞测试") === 2, "26 PC retyped same prompt within 60s logs twice");
  await hook({ event: "UserPromptSubmit", prompt: "双显回归回合四", cli_pid: process.pid, transcript_path: T });
  for (let k = 0; k < 2; k++) {
    const xId = send("COMMAND_EXT_INPUT", { session_id: extId("cli-1"), text: "手机重发同句" });
    await waitAck(xId);
  }
  await wait(1500);
  await hook({ event: "Stop", transcript_path: T });
  await wait(200);
  assert(umCount("手机重发同句") === 2, "26 phone quick-resend logs twice (promote not deduped)");
  await hook({ event: "SessionEnd", reason: "clear" });
  rmSync(T, { force: true });
}

// 26.5 重登记：同 22.5——SessionEnd 清卡后 27 段需要 cli-1 存在
await hook({ event: "UserPromptSubmit", prompt: "收尾后重登记", cli_pid: process.pid });
await wait(150);

// 27. COMMAND_TODO_HIDE：隐藏条目在 setTodos 咽喉点过滤 + 持久化（模拟重启）仍生效
{
  const { readFileSync: rf, writeFileSync: wf, existsSync: ef, rmSync: rmf } = await import("node:fs");
  const hiddenFile = fileURLToPath(new URL("../data/todo-hidden.json", import.meta.url));
  const orig = ef(hiddenFile) ? rf(hiddenFile, "utf-8") : null;
  const sid = extId("cli-1");
  const todosOf = () => mgr.snapshot().find((s) => s.session_id === sid)?.todos ?? [];
  mgr.setTodos(sid, [{ content: "任务甲", status: "pending" }, { content: "任务乙", status: "in_progress" }]);
  assert(todosOf().length === 2, "27 two todos before hide");
  const hide1 = send("COMMAND_TODO_HIDE", { session_id: sid, content: "任务甲" });
  assert((await waitAck(hide1)).ok, "27 TODO_HIDE acked");
  await wait(150);
  assert(todosOf().length === 1 && todosOf()[0].content === "任务乙", "27 hidden item filtered out");
  assert(events.some((e) => e.type === "SESSION_UPDATED" && Array.isArray((e.payload as { todos?: unknown[] }).todos)), "27 SESSION_UPDATED carries filtered todos");
  // 找不到匹配条目也回 ok；重复隐藏幂等
  const hide2 = send("COMMAND_TODO_HIDE", { session_id: sid, content: "不存在的任务" });
  assert((await waitAck(hide2)).ok, "27 hide non-matching item still ok");
  const hide3 = send("COMMAND_TODO_HIDE", { session_id: sid, content: "  任务甲  " });
  assert((await waitAck(hide3)).ok, "27 duplicate hide (whitespace-normalized) ok");
  assert(todosOf().length === 1, "27 duplicate hide keeps single filtered list");
  // CLI 重发全量清单（hook/transcript 路径）：隐藏依然生效
  mgr.setTodos(sid, [{ content: "任务甲", status: "completed" }, { content: "任务乙", status: "completed" }]);
  assert(todosOf().length === 1, "27 re-pushed todo list still filtered");
  // 持久化：磁盘有键；清内存缓存（模拟 relay 重启）后仍隐藏
  assert(ef(hiddenFile) && rf(hiddenFile, "utf-8").includes("任务甲"), "27 hidden key persisted to disk");
  const { resetHiddenTodoStore } = await import("../src/todo-hidden.js");
  resetHiddenTodoStore();
  mgr.setTodos(sid, [{ content: "任务甲", status: "pending" }, { content: "任务乙", status: "pending" }]);
  assert(todosOf().length === 1, "27 hidden after store reload (simulated relay restart)");
  // 清理：还原隐藏集文件，避免污染生产数据
  if (orig === null) rmf(hiddenFile, { force: true });
  else wf(hiddenFile, orig, "utf-8");
  resetHiddenTodoStore();
}

// 28. 子 Agent 工作状态：Pre/Post 配对、bg 由 <task-notification> 收尾、合成 id 升级、TTL 清理
{
  const { appendFileSync, writeFileSync } = await import("node:fs");
  const T = fileURLToPath(new URL("../data/test-transcript.jsonl", import.meta.url));
  rmSync(T, { force: true });
  writeFileSync(T, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "基线28" }] } }) + "\n");
  const sid = extId("cli-1");
  const subs = () => mgr.snapshot().find((s) => s.session_id === sid)?.subagents ?? [];
  await hook({ event: "UserPromptSubmit", prompt: "子代理测试回合", cli_pid: process.pid, transcript_path: T });
  // ① 前台：Pre 建 running 条目；#142 根因回归——派生瞬间（<2s）的 Post 不收尾
  //（实测 816 条样本 100% <100ms 假 Post，旧逻辑立即写 ended_at 端上恒显「✓ 0s」），
  // ≥2s 的 Post 才是同步阻塞调用的真实返回、按 tool_use_id 收尾
  await hook({ event: "PreToolUse", tool_name: "Agent", tool_use_id: "call_fg1", tool_input: { description: "前台子代理", subagent_type: "general", run_in_background: false }, permission_mode: "default" });
  const fg = subs()[0];
  assert(subs().length === 1 && fg.id === "call_fg1" && fg.desc === "前台子代理" && fg.kind === "general" && fg.bg === false && fg.ended_at === undefined, "28 Pre creates running subagent entry");
  await hook({ event: "PostToolUse", tool_name: "Agent", tool_use_id: "call_fg1", tool_response: "spawned" });
  assert(subs()[0].ended_at === undefined, "28 spawn-instant Post (<2s) does not end foreground subagent (#142)");
  await wait(2100);
  await hook({ event: "PostToolUse", tool_name: "Agent", tool_use_id: "call_fg1", tool_response: "ok" });
  assert(subs()[0].ended_at !== undefined, "28 late Post (>=2s) ends foreground subagent");
  // ② 后台：PostToolUse（派生瞬间返回）不收尾，transcript 的 task-notification（user 行）收尾。
  // #142 三轮（2026-09-23 用户拍板）：前台已结束、当前无在跑条目 → 本轮派生视为新分派，
  // 开新批次并清出上一批历史（call_fg1 不再留在列表/总数里）
  await hook({ event: "PreToolUse", tool_name: "Agent", tool_use_id: "call_bg1", tool_input: { description: "后台子代理", run_in_background: true }, permission_mode: "default" });
  assert(subs().length === 1 && subs()[0].id === "call_bg1" && subs()[0].bg === true && subs()[0].ended_at === undefined, "28 bg spawn with no running entries starts new batch (wipes finished history)");
  // 并行同批：仍有在跑条目时再派一个 → 并入当前批次（不洗牌、历史不回）
  await hook({ event: "PreToolUse", tool_name: "Agent", tool_use_id: "call_fg2", tool_input: { description: "并行前台", run_in_background: false }, permission_mode: "default" });
  assert(subs().length === 2 && subs().some((x) => x.id === "call_fg2" && x.ended_at === undefined), "28 parallel spawn joins current batch");
  // 缺省即后台（2026-09-24 实测：run_in_background 仅显式传参时进 input，缺省无此键——
  // `=== true` 把缺省后台误标 false，收尾分流走错支路只能靠兜底活命）：缺省派生 bg 必为 true
  await hook({ event: "PreToolUse", tool_name: "Agent", tool_use_id: "call_def1", tool_input: { description: "缺省后台", subagent_type: "Explore" }, permission_mode: "default" });
  assert(subs().length === 3 && subs().find((x) => x.id === "call_def1")?.bg === true, "28 omitted run_in_background defaults to bg (harness default)");
  await hook({ event: "PostToolUse", tool_name: "Agent", tool_use_id: "call_bg1", tool_response: "spawned" });
  assert(subs().find((x) => x.id === "call_bg1")?.ended_at === undefined, "28 bg subagent ignores PostToolUse");
  appendFileSync(T, JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>call_bg1</tool-use-id>\n<status>completed</status>\n<summary>done</summary>" }] } }) + "\n");
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  assert(subs().find((x) => x.id === "call_bg1")?.ended_at !== undefined, "28 task-notification (user line) ends bg subagent");
  // ③ hook 未带 tool_use_id → 合成 ag-N；transcript tool_use 块升级为真实 call id，通知配对收尾
  await hook({ event: "PreToolUse", tool_name: "Agent", tool_input: { description: "升级测试", run_in_background: true }, permission_mode: "default" });
  assert(subs().some((x) => x.bg && !x.ended_at && x.id.startsWith("ag-")), "28 synthetic id entry when hook lacks tool_use_id");
  appendFileSync(T, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "call_up1", name: "Agent", input: { description: "升级测试", run_in_background: true } }] } }) + "\n");
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  assert(subs().some((x) => x.id === "call_up1" && !x.ended_at) && !subs().some((x) => x.id.startsWith("ag-")), "28 synthetic id upgraded to real call id");
  appendFileSync(T, JSON.stringify({ type: "attachment", attachment: { type: "task_notification", text: "<task-notification>\n<tool-use-id>call_up1</tool-use-id>\n<status>completed</status>" } }) + "\n");
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  assert(subs().find((x) => x.id === "call_up1")?.ended_at !== undefined, "28 notification (attachment line) ends upgraded bg subagent");
  assert(events.some((e) => e.type === "SESSION_UPDATED" && Array.isArray((e.payload as { subagents?: unknown[] }).subagents)), "28 SESSION_UPDATED carries subagents");
  // ④ TTL：测试短值（end 2s / run 3s）+ 5s 轮询节拍 → 全部清空
  assert(subs().length > 0, "28 entries present before TTL sweep");
  await wait(7000);
  assert(subs().length === 0, "28 TTL sweep clears ended and zombie entries");
  rmSync(T, { force: true });
}

// 28b. #103 子 Agent 活性（HUD 风格）：subagents/agent-*.meta.json 的 toolUseId 与条目配对 →
//      tail 子 Agent transcript 最后一个 tool_use → act 随 SESSION_UPDATED 下发；结束定格最后动作
{
  const { writeFileSync, mkdirSync, appendFileSync } = await import("node:fs");
  const T = fileURLToPath(new URL("../data/test-transcript.jsonl", import.meta.url));
  rmSync(T, { force: true });
  writeFileSync(T, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "基线28b" }] } }) + "\n");
  const sid = extId("cli-28b");
  const subsOf = () => mgr.snapshot().find((s) => s.session_id === sid)?.subagents ?? [];
  const poll = () => (bridge as unknown as { pollSubagentActivity(): void }).pollSubagentActivity();
  await hook({ event: "UserPromptSubmit", session_id: "cli-28b", prompt: "活性测试回合", cli_pid: process.pid, transcript_path: T });
  await hook({ event: "PreToolUse", session_id: "cli-28b", tool_name: "Agent", tool_use_id: "call_act1", tool_input: { description: "活性子代理", run_in_background: true }, permission_mode: "default" });
  // 子 Agent 落盘布局（与 CLI 实际一致）：<父transcript去扩展名>/subagents/agent-<id>.{meta.json,jsonl}
  const dir = T.replace(/\.jsonl$/, "") + "/subagents";
  mkdirSync(dir, { recursive: true });
  writeFileSync(dir + "/agent-ag28b01.meta.json", JSON.stringify({ toolUseId: "call_act1", agentType: "general-purpose", requestShape: "background" }));
  const agFile = dir + "/agent-ag28b01.jsonl";
  writeFileSync(agFile, JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "去干活" }] } }) + "\n");
  poll();
  assert(subsOf().find((x) => x.id === "call_act1")?.act === undefined, "28b no tool_use yet → no act");
  appendFileSync(agFile, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { description: "跑构建", command: "npm run build --flag" } }] } }) + "\n");
  poll();
  const a1 = subsOf().find((x) => x.id === "call_act1");
  assert(a1?.act === "Bash · 跑构建" && typeof a1?.act_at === "number", "28b act picked from last tool_use (Bash description first)");
  // 命令摘录退化路径 + 更新覆盖：Edit 无 description → 文件 basename
  appendFileSync(agFile, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "中间总结" }, { type: "tool_use", id: "t2", name: "Edit", input: { file_path: "/Users/x/dev/cc-deck/web-console/index.html" } }] } }) + "\n");
  poll();
  const a2 = subsOf().find((x) => x.id === "call_act1");
  assert(a2?.act === "Edit · index.html" && (a2?.act_at ?? 0) >= (a1?.act_at ?? 0), "28b act updates to newest tool_use (file basename gist)");
  // 结束定格：task-notification 收尾后 poll 不再改写 act
  appendFileSync(T, JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "<task-notification>\n<tool-use-id>call_act1</tool-use-id>\n<status>completed</status>\n<summary>done</summary>" }] } }) + "\n");
  await hook({ event: "PostToolUse", session_id: "cli-28b", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  appendFileSync(agFile, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t3", name: "Read", input: { file_path: "/tmp/x.md" } }] } }) + "\n");
  poll();
  const a3 = subsOf().find((x) => x.id === "call_act1");
  assert(a3?.ended_at !== undefined && a3?.act === "Edit · index.html", "28b ended entry freezes last act (no further polling)");
  assert(events.some((e) => e.type === "SESSION_UPDATED" && Array.isArray((e.payload as { subagents?: { act?: string }[] }).subagents) && (e.payload as { subagents: { act?: string }[] }).subagents.some((x) => x.act === "Bash · 跑构建")), "28b SESSION_UPDATED carries act");
  rmSync(T, { force: true });
  rmSync(dir, { recursive: true, force: true });
}

// 28c. #100 复发根因回归：
//      ① relay 重启后 subagents 状态丢失——transcript 里的后台 Agent tool_use 必须能从
//         空列表自举补建（旧版 observeAgentUse 的 `if (!list) return` 把补建路径堵死，
//         重启后第一个后台子 Agent 永远建不起来 → 全程误报空闲）；前台 tool_use 同样
//         自举（#183 起：hook 断链会话的 fg 子 Agent 也要可见，结束信号 = 配对
//         tool_result（28d 专测），幽灵治理不再靠「不建」）
//      ② running 清扫按子 Agent 转录增长活性判僵尸：文件在长的长任务不被
//         started_at + RUN_TTL 一刀切清掉；无转录信号回落 started_at（旧口径）
{
  const { writeFileSync, appendFileSync, mkdirSync } = await import("node:fs");
  const T = fileURLToPath(new URL("../data/test-transcript.jsonl", import.meta.url));
  rmSync(T, { force: true });
  writeFileSync(T, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "基线28c" }] } }) + "\n");
  const sid = extId("cli-28c");
  const subsOf = () => mgr.snapshot().find((s) => s.session_id === sid)?.subagents ?? [];
  const sweep = () => (bridge as unknown as { sweepSubagents(): void }).sweepSubagents();
  const poll = () => (bridge as unknown as { pollSubagentActivity(): void }).pollSubagentActivity();
  await hook({ event: "UserPromptSubmit", session_id: "cli-28c", prompt: "自举测试回合", cli_pid: process.pid, transcript_path: T });
  // ① 无 Pre hook（模拟 relay 重启错过派生）——transcript 落 bg tool_use 后经转录轮询自举
  appendFileSync(T, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "call_boot1", name: "Agent", input: { description: "重启后自举", run_in_background: true } }] } }) + "\n");
  appendFileSync(T, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "call_fgboot1", name: "Agent", input: { description: "前台也自举", run_in_background: false } }] } }) + "\n");
  await hook({ event: "PostToolUse", session_id: "cli-28c", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  const booted = subsOf().find((x) => x.id === "call_boot1");
  assert(booted?.bg === true && booted?.ended_at === undefined, "28c bg tool_use bootstraps entry from empty subagents list");
  const fgboot = subsOf().find((x) => x.id === "call_fgboot1");
  assert(fgboot?.bg === false && fgboot?.ended_at === undefined, "28c foreground tool_use bootstraps running entry too (#183)");
  // ② 活性清扫：子 Agent 转录存在且在长 → started_at 远超 RUN_TTL（3s）也不清
  const dir = T.replace(/\.jsonl$/, "") + "/subagents";
  mkdirSync(dir, { recursive: true });
  writeFileSync(dir + "/agent-ag28c01.meta.json", JSON.stringify({ toolUseId: "call_boot1", agentType: "general-purpose", requestShape: "background" }));
  const agFile = dir + "/agent-ag28c01.jsonl";
  writeFileSync(agFile, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { description: "长任务" } }] } }) + "\n");
  poll(); // 首见转录 → 活性账本记账（now）
  // 注意从活状态取条目（snapshot() 是深拷贝，改快照改不到真实状态）
  const live1 = mgr.getExternal(sid)?.subagents?.find((x) => x.id === "call_boot1");
  assert(live1 !== undefined, "28c entry present before liveness sweep");
  live1!.started_at = Date.now() - 60_000; // 伪装 1h44m 级长任务：started_at 早超 RUN_TTL
  appendFileSync(agFile, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "Read", input: { file_path: "/tmp/y.md" } }] } }) + "\n");
  poll(); // 转录增长 → 活性刷新
  sweep();
  assert(subsOf().some((x) => x.id === "call_boot1" && x.ended_at === undefined), "28c growing long-running subagent survives TTL sweep");
  // ③ 僵尸：转录停止增长且活性记录超 RUN_TTL → 清（含活性账本同步清理）
  const aliveMap = (bridge as unknown as { subagentAlive: Map<string, number> }).subagentAlive;
  aliveMap.set(`${sid}:call_boot1`, Date.now() - 60_000); // 伪装最后一次增长在 1 分钟前
  sweep();
  assert(!subsOf().some((x) => x.id === "call_boot1"), "28c stale liveness beyond TTL swept as zombie");
  assert(!aliveMap.has(`${sid}:call_boot1`), "28c liveness ledger cleaned with swept entry");
  // ④ 回落口径：无转录信号（无 meta 文件）的 running 条目按 started_at 判僵尸（旧版行为）
  await hook({ event: "PreToolUse", session_id: "cli-28c", tool_name: "Agent", tool_use_id: "call_nosig", tool_input: { description: "无信号子代理", run_in_background: true }, permission_mode: "default" });
  const nosig = mgr.getExternal(sid)?.subagents?.find((x) => x.id === "call_nosig");
  assert(nosig !== undefined, "28c no-signal entry created via Pre hook");
  nosig!.started_at = Date.now() - 60_000;
  sweep();
  assert(!subsOf().some((x) => x.id === "call_nosig"), "28c no-signal running entry falls back to started_at TTL");
  rmSync(T, { force: true });
  rmSync(dir, { recursive: true, force: true });
}

// 28d. #183 外部 CLI 会话子 Agent 转录兜底（公司机 hook 断链实锤）：
//      CLI 的 Agent 工具 run_in_background 仅显式传参时进 tool_use input（缺省即
//      后台，字段不序列化；2026-09-24 transcript 实测：显式 false 在、缺省无键）
//      ——旧版门槛 `run_in_background===true` 把兜底链整个堵死。新语义：fg/bg 通建
//      （缺省按后台）；bg 佐证判据 = 配对 tool_result 文本的「Async agent launched」
//      异步启动回执前缀；前台 result = 真实完成（跨批次经 use id 台账配对收尾，
//      hook 断链会话 fg 不再只能等 TTL）
{
  const { writeFileSync, appendFileSync, rmSync } = await import("node:fs");
  const T = fileURLToPath(new URL("../data/test-transcript.jsonl", import.meta.url));
  rmSync(T, { force: true });
  const sid = extId("cli-28d");
  const subsOf = () => mgr.snapshot().find((s) => s.session_id === sid)?.subagents ?? [];
  const now = Date.now();
  const ts = (off: number) => new Date(now - 60_000 + off).toISOString();
  const ln = (o: unknown) => JSON.stringify(o) + "\n";
  const drive = () => hook({ event: "PostToolUse", session_id: "cli-28d", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  writeFileSync(T, ln({ type: "assistant", timestamp: ts(0), message: { role: "assistant", content: [{ type: "text", text: "基线28d" }] } }));
  await hook({ event: "UserPromptSubmit", session_id: "cli-28d", prompt: "转录兜底回合", cli_pid: process.pid, transcript_path: T });
  await drive();
  // ① bg 派生（input 无 run_in_background，现行 CLI 实况）：门槛已去——先建 running
  appendFileSync(T, ln({ type: "assistant", timestamp: ts(1000), message: { role: "assistant", content: [{ type: "tool_use", id: "call_bg183", name: "Agent", input: { description: "后台排查", subagent_type: "code-reviewer" } }] } }));
  await drive();
  let e1 = mgr.getExternal(sid)?.subagents?.find((x) => x.id === "call_bg183");
  assert(e1 !== undefined && e1.ended_at === undefined, "28d bg tool_use without run_in_background bootstraps (gate removed)");
  // DEV-302 墙钟 flake 定点修（仅本条目）：observeAgentUse 建 entry 时 started_at 取
  // 转录行时刻——本段夹具行时刻恒在过去 60s，而场景无子 Agent 转录（subagentAlive
  // 无记录）→ sweepSubagents 回落 started_at 判 TTL，59s 恒超 RUN_TTL(3s)。3s 巡检
  // tick 一旦落进「②行 append→:769 断言」窗口即把 running 条目当僵尸清掉 →
  // e1 undefined 假红（相控探针 2/42 实证，形态 e1=undefined(swept)）。种子活性
  // 账本＝「异步启动回执已到、子 Agent 在跑」的缺位事实补位（28c aliveMap 同款
  // 惯例），清扫改按活性放行——bg 纠偏仍走 ② 的 applyAgentResult 真链路，断言不弱化
  (bridge as unknown as { subagentAlive: Map<string, number> }).subagentAlive.set(`${sid}:call_bg183`, Date.now());
  // ② 异步启动回执跨批次到达：bg 纠偏为 true，且回执不是结束信号——仍在跑
  appendFileSync(T, ln({ type: "user", timestamp: ts(2000), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call_bg183", content: [{ type: "text", text: "Async agent launched successfully. (This tool result is internal metadata and not shown to the user.)" }] }] } }));
  await drive();
  e1 = mgr.getExternal(sid)?.subagents?.find((x) => x.id === "call_bg183");
  assert(e1?.bg === true && e1.ended_at === undefined, "28d async-launch receipt corrects bg flag and does NOT end entry");
  // ③ 后台完成走既有链路：task-notification 收尾
  appendFileSync(T, ln({ type: "user", timestamp: ts(3000), message: { role: "user", content: [{ type: "text", text: "<task-notification>Background task completed<tool-use-id>call_bg183</tool-use-id>完成：审查通过</task-notification>" }] } }));
  await drive();
  assert(subsOf().find((x) => x.id === "call_bg183")?.ended_at !== undefined, "28d task-notification ends bg entry after receipt");
  // ④ fg 派生跨批次：use 先到建 running，result 数分钟后到达——台账配对收尾
  //（input 显式 false——真实 CLI 前台派生带此键，缺省无键=后台）
  appendFileSync(T, ln({ type: "assistant", timestamp: ts(4000), message: { role: "assistant", content: [{ type: "tool_use", id: "call_fg183", name: "Agent", input: { description: "前台快查", run_in_background: false } }] } }));
  await drive();
  let f1 = mgr.getExternal(sid)?.subagents?.find((x) => x.id === "call_fg183");
  assert(f1 !== undefined && f1.ended_at === undefined && f1.bg === false, "28d fg tool_use bootstraps running entry");
  appendFileSync(T, ln({ type: "user", timestamp: ts(5000), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call_fg183", content: [{ type: "text", text: "查完了：3 处引用，无需改动。" }] }] } }));
  await drive();
  f1 = subsOf().find((x) => x.id === "call_fg183");
  assert(f1?.ended_at !== undefined && f1.bg === false, "28d fg tool_result (cross-batch via ledger) ends running entry");
  rmSync(T, { force: true });
}

// 28d-2. #183 水合幽灵守卫：relay 重启回放历史窗口——「use+result 同窗且已结束的
//        fg」不建条（否则 started_at≈ended_at≈窗口末的「✓ 0s」幽灵滞留到 TTL）；
//        后台历史（有回执无 notification）照建，等 notification 重放收尾
{
  const { writeFileSync, rmSync } = await import("node:fs");
  const T = fileURLToPath(new URL("../data/test-transcript.jsonl", import.meta.url));
  rmSync(T, { force: true });
  const sid = extId("cli-28d2");
  const subsOf = () => mgr.snapshot().find((s) => s.session_id === sid)?.subagents ?? [];
  const now = Date.now();
  const ts = (off: number) => new Date(now - 60_000 + off).toISOString();
  const ln = (o: unknown) => JSON.stringify(o) + "\n";
  // 历史窗口：已结束 fg（use+result）+ 进行中 bg（use+回执，无 notification）
  writeFileSync(
    T,
    ln({ type: "assistant", timestamp: ts(1000), message: { role: "assistant", content: [{ type: "tool_use", id: "call_histfg", name: "Agent", input: { description: "历史前台" } }] } }) +
      ln({ type: "user", timestamp: ts(1500), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call_histfg", content: [{ type: "text", text: "历史前台结果" }] }] } }) +
      ln({ type: "assistant", timestamp: ts(2000), message: { role: "assistant", content: [{ type: "tool_use", id: "call_histbg", name: "Agent", input: { description: "历史后台" } }] } }) +
      ln({ type: "user", timestamp: ts(2100), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call_histbg", content: [{ type: "text", text: "Async agent launched successfully. (This tool result is internal metadata.)" }] }] } }),
  );
  await hook({ event: "UserPromptSubmit", session_id: "cli-28d2", prompt: "水合重放回合", cli_pid: process.pid, transcript_path: T });
  await hook({ event: "PostToolUse", session_id: "cli-28d2", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  // FLAKE-MATRIX 12-09 修⑤（flake 台账 FK-1 定量闭合）：水合建 call_histbg 条目时
  // started_at 取转录行时刻（now-58s，恒过去）且历史场景无子 Agent 转录 → sweepSubagents
  // 回落 started_at 判 TTL 恒超 RUN_TTL(3s)，3s 巡检 tick 落进「hook 建条→:819 断言」
  // 窗即清条目 → hb undefined 假红（本扫 r8 实证，flake-ledger FK-1「28d-2 负载调制」
  // 的机械定性）。种子活性账本＝DEV-302（a007e7e1，PR #381）28d 同款惯例：「回执已到、
  // 等 notification 重放收尾」的缺位事实补位，清扫按活性放行——断言不弱化、零产品代码。
  (bridge as unknown as { subagentAlive: Map<string, number> }).subagentAlive.set(`${sid}:call_histbg`, Date.now());
  assert(!subsOf().some((x) => x.id === "call_histfg"), "28d-2 hydration skips finished foreground history (ghost guard)");
  const hb = subsOf().find((x) => x.id === "call_histbg");
  assert(hb?.bg === true && hb.ended_at === undefined, "28d-2 hydration keeps running background history");
  rmSync(T, { force: true });
}
} // ===== 段 a 止 =====

// ===== 段 b（test:bridge-b）：§29-§33——滞留看门狗/AskUser 双端作答/云通道门控 =====
if (seg("b")) {
// 29. 排队消息滞留输入框看门狗：滞留补发回车、WAITING 严禁、送达后不再触发、连续 3 次后放弃
{
  const { writeFileSync } = await import("node:fs");
  const T = fileURLToPath(new URL("../data/test-transcript.jsonl", import.meta.url));
  rmSync(T, { force: true });
  writeFileSync(T, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "基线29" }] } }) + "\n");
  const sid = extId("cli-7");
  // #180 起快照不可用不再盲发：提供"框内只有滞留消息"的干净快照让守门照常放行
  //（本段测看门狗补发节奏；守门机制本身 45 段专测）
  const PEEK29 = fileURLToPath(new URL("../data/test-peek-29.txt", import.meta.url));
  process.env.CCR_FAKE_PEEK_FILE = PEEK29;
  writeFileSync(PEEK29, ["✶ Working…", "─".repeat(40), "❯ 滞留的消息", "─".repeat(40), "  ⏵⏵ bypass permissions on"].join("\n"));
  const enters = () => fakeLog().filter((a) => a[0] === "7777" && a[1] === "").length;
  await hook({ event: "UserPromptSubmit", prompt: "看门狗回合", session_id: "cli-7", cli_pid: 7777, transcript_path: T });
  // WORKING + pending 滞留（注入成功但回车被吞、未晋升）→ 5s 节拍内补发回车
  const wId = send("COMMAND_EXT_INPUT", { session_id: sid, text: "滞留的消息" });
  assert((await waitAck(wId)).ok, "29 EXT_INPUT acked (WORKING direct inject)");
  await waitLog(() => enters() >= 1);
  assert(enters() >= 1, "29 stuck pending triggers enter re-send");
  // W-INJECT P0（1012 用户令）：补偿诊断降级本地日志（[submit] 前缀），不再入会话流——
  // 用户截图实锤 5 条「快照不可用…补发回车」被当消息渲染。行为断言改「流内零诊断」
  assert(!events.some((e) => e.type === "SESSION_LOG" && String((e.payload as { text: string }).text).includes("已补发回车")), "29 watchdog diagnostics stay out of session stream (local log only)");
  // 边界排空（DEV-210，run 47666711510 attempt 1 假红）：WORKING 态合法发出的第 3 发
  //（giveup）经 fake-injector 子进程落盘可达秒级——原实现固定 8s 后读 afterTrigger，
  // 该发仍在飞、enter 落进 WAITING 窗口，被误计为「WAITING 违规补发」（giveup
  // 15:25:39.20 发出、翻转 39.21、FAIL 45.71）。tries≥3 闸保证 giveup 后同 msgKey
  // 不再有任何新发：等 3 发全部落盘再取基线，WORKING→WAITING 边界即确定。
  await waitLog(() => enters() >= 3, 20000);
  assert(enters() >= 3, "29 drain reached giveup terminal (3 retries landed) before WAITING flip");
  const afterTrigger = enters();
  // WAITING（权限弹窗/审批挂起）→ 严禁补发（回车会误触弹窗）
  mgr.setExternalStatus(sid, "WAITING", "权限确认");
  mgr.setExternalPending(sid, [{ text: "滞留的消息", ts: Date.now() - 9000 }]);
  await wait(6500);
  assert(enters() === afterTrigger, "29 no enter re-send while WAITING");
  // 送达（pending 清空）→ 看门狗重置，不再触发
  mgr.setExternalStatus(sid, "DONE", "完成");
  mgr.setExternalPending(sid, []);
  await wait(6500);
  assert(enters() === afterTrigger, "29 no enter re-send after delivered");
  // 再滞留：连续 3 次补发后放弃（防无限打转），之后不再尝试
  // 换一条消息文本（快照夹具同步改写）：首环 giveup 已挂 15s 的 scheduleStuckFail
  // 定时器按 normKey 对账旧文本——若复用「滞留的消息」，它在再滞留中途触发会把
  // pending 整条撤下（首环 giveup 提前后实测只补 1 发即断流），新文本=新 msgKey
  // 新账本，旧定时器对它无事可做
  writeFileSync(PEEK29, ["✶ Working…", "─".repeat(40), "❯ 再滞留的消息", "─".repeat(40), "  ⏵⏵ bypass permissions on"].join("\n"));
  mgr.setExternalStatus(sid, "WORKING", "再跑");
  mgr.setExternalPending(sid, [{ text: "再滞留的消息", ts: Date.now() - 9000 }]);
  // 同 DEV-210 排空口径：轮询等 3 发落盘（giveup=终态，第 3 发落盘即无在飞），
  // 不再固定 17s 赌墙钟——慢机 spawn 秒级时固定窗读到 <3 假红
  await waitLog(() => enters() - afterTrigger >= 3, 20000);
  assert(enters() - afterTrigger >= 3, "29 re-stick drain reached giveup terminal (3 fresh retries landed)");
  const afterRetry = enters();
  assert(afterRetry - afterTrigger === 3, `29 exactly three retries then give up (got ${afterRetry - afterTrigger})`);
  assert(!events.some((e) => e.type === "SESSION_LOG" && String((e.payload as { text: string }).text).includes("暂停自动补发")), "29 give-up diagnostic stays out of session stream");
  await wait(6500);
  assert(enters() === afterRetry, "29 no further attempts after give-up");
  await hook({ event: "SessionEnd", session_id: "cli-7", reason: "clear" });
  delete process.env.CCR_FAKE_PEEK_FILE;
  rmSync(T, { force: true });
  rmSync(PEEK29, { force: true });
}

// 30. AskUserQuestion 双端任一作答：窗口内 updatedInput 注入；超时兜底横幅保留 + 晚答 Esc+注入；PC 先答清横幅
{
  const qInput = { questions: [{ header: "方案", question: "用哪个库?", options: [{ label: "A" }, { label: "B" }] }] };
  const st = () => mgr.snapshot().find((s) => s.session_id === extId("cli-1"));
  await hook({ event: "UserPromptSubmit", prompt: "提问测试回合", cli_pid: process.pid });

  // 30a. 窗口内手机作答 → allow + updatedInput（CLI 不再弹本地选择器）
  const pA = hook({ event: "PreToolUse", tool_name: "AskUserQuestion", tool_input: qInput });
  // DEV-210 随批加固：waiting_request 发布是进程内异步链，固定 150ms 窗在负载下可
  // 未及发布（本机 HEAD 基线与修复分支各红一次，136 ok 同位；600ms 预算实测仍偶发
  // 不够——三连跑第 3 跑红回同位）——改轮询等发布。预算可宽至 4s：questionHoldMs
  // 800 的挂起窗与 waiting_request 同一同步块起算（发布即起窗），等发布不蚕食作答
  // 窗——检出即答，作答仍稳落窗内
  await waitLog(() => !!st()?.waiting_request?.questions?.length, 4000);
  const wA = st()?.waiting_request;
  assert(!!wA?.questions?.length, "30 waiting carries questions");
  const aId = send("COMMAND_ANSWER", { session_id: extId("cli-1"), request_id: wA!.request_id, answers: ["A"] });
  assert((await waitAck(aId)).ok, "30 in-window answer acked");
  const rA = await pA;
  const upd = (rA.body as { updatedInput?: { answers?: Record<string, string>; questions?: unknown[] } }).updatedInput;
  assert(rA.body.decision === "allow" && upd?.answers?.["用哪个库?"] === "A" && Array.isArray(upd?.questions), "30 allow + updatedInput carries answer");
  assert(st()?.waiting_request === undefined || st()?.waiting_request === null, "30 waiting cleared after answer");

  // 30b. 超时 → 放行本地选择器，但横幅保留（兜底仍可作答），不发 timeout resolved
  const pB = hook({ event: "PreToolUse", tool_name: "AskUserQuestion", tool_input: qInput });
  await wait(1200);
  assert((await pB).body.decision === "pass", "30 timeout falls back to local picker (pass)");
  const sB = st();
  assert(sB?.status === "WAITING" && !!sB?.waiting_request, "30 banner kept after timeout");
  const rbId = sB!.waiting_request!.request_id;
  assert(!events.some((e) => e.type === "SESSION_WAITING_RESOLVED" && (e.payload as { request_id: string }).request_id === rbId), "30 no timeout resolved for question");
  // 30b.5 #47：超时放行后 CLI 对本地选择器发 permission 通知——不得把 questions
  // 横幅覆盖成 passive（真实事故：手机/桌面从可作答塌缩成「请在电脑上处理」，
  // 晚答兜底断链）。横幅原样保留（request_id 与 questions 都不变）
  await hook({ event: "Notification", message: "Claude needs your permission to use AskUserQuestion" });
  await wait(150);
  const sB5 = st();
  assert(
    sB5?.status === "WAITING" && sB5?.waiting_request?.request_id === rbId && !!sB5?.waiting_request?.questions?.length && sB5?.waiting_request?.decidable === true,
    "30 permission notification does not override question banner (#47)",
  );

  // 30c. 晚答（兜底）→ Esc 关本地选择器 + 答案文本注入
  const bId = send("COMMAND_ANSWER", { session_id: extId("cli-1"), request_id: rbId, answers: ["B"] });
  assert((await waitAck(bId)).ok, "30 late answer acked via fallback");
  await waitLog(() => fakeLog().some((a) => a[0] === String(process.pid) && a[1] === "--esc"));
  assert(fakeLog().some((a) => a[0] === String(process.pid) && a[1] === "--esc"), "30 esc closes local picker");
  await waitLog(() => fakeLog().some((a) => a[0] === String(process.pid) && String(a[1]).includes("「B」")));
  assert(fakeLog().some((a) => a[0] === String(process.pid) && String(a[1]).includes("「B」")), "30 answer text injected");

  // 30d. PC 端先答 → 横幅收起（answered by cli）
  const pC = hook({ event: "PreToolUse", tool_name: "AskUserQuestion", tool_input: qInput });
  await wait(1200);
  await pC;
  await hook({ event: "PostToolUse", tool_name: "AskUserQuestion", tool_response: { answers: [{ question: "用哪个库?", answer: "A" }] } });
  await wait(200);
  assert(events.some((e) => e.type === "SESSION_WAITING_RESOLVED" && (e.payload as { decision: string }).decision === "answered" && (e.payload as { by: string }).by === "cli"), "30 pc-answered clears banner");
  const sC = st();
  assert(sC?.status === "WORKING" && !sC?.waiting_request, "30 state back to WORKING, waiting cleared");
}

// 31. 手机离线时的提问：立即放行 PC 本地选择器，但仍登记横幅——重连后晚答走兜底注入
{
  const qInput = { questions: [{ header: "方案", question: "离线时的问题?", options: [{ label: "X" }, { label: "Y" }] }] };
  const st = () => mgr.snapshot().find((s) => s.session_id === extId("cli-1"));
  wsCur!.close();
  await wait(500);
  const p = hook({ event: "PreToolUse", tool_name: "AskUserQuestion", tool_input: qInput });
  const t0 = Date.now();
  assert((await p).body.decision === "pass", "31 offline question passes immediately");
  assert(Date.now() - t0 < 500, "31 no hold when phone offline");
  const s = st();
  assert(s?.status === "WAITING" && !!s?.waiting_request?.questions?.length, "31 banner registered for late phone");
  const second = new WebSocket(`ws://127.0.0.1:${cfg.port}/ws?token=${cfg.token}`);
  attach(second);
  await new Promise((r) => second.once("open", r));
  await wait(200);
  const aId = send("COMMAND_ANSWER", { session_id: extId("cli-1"), request_id: s!.waiting_request!.request_id, answers: ["X"] });
  assert((await waitAck(aId)).ok, "31 late answer after reconnect acked");
  await waitLog(() => fakeLog().some((a) => a[0] === String(process.pid) && a[1] === "--esc"));
  assert(fakeLog().some((a) => a[0] === String(process.pid) && a[1] === "--esc"), "31 esc injected for late answer");
  await waitLog(() => fakeLog().some((a) => a[0] === String(process.pid) && String(a[1]).includes("「X」")));
  assert(fakeLog().some((a) => a[0] === String(process.pid) && String(a[1]).includes("「X」")), "31 answer text injected");
}

// 32. relay 重启丢内存兜底后的晚答恢复：waiting 状态（events 重放）里找回问题定义；
//     PC 本地作答后横幅也收起（fb 已丢不悬死）；云通道手机计入"手机在线"门控
{
  const qInput = { questions: [{ header: "方案", question: "重启后的问题?", options: [{ label: "M" }, { label: "N" }] }] };
  const st = () => mgr.snapshot().find((s) => s.session_id === extId("cli-1"));
  await hook({ event: "UserPromptSubmit", prompt: "重启恢复回合", cli_pid: process.pid });

  // 32a. 提问超时进入兜底 → 模拟重启清空兜底表 → 手机晚答仍可从状态恢复注入
  const pA = hook({ event: "PreToolUse", tool_name: "AskUserQuestion", tool_input: qInput });
  await wait(1200);
  assert((await pA).body.decision === "pass", "32 question timed out to local picker");
  const sA = st();
  const ridA = sA!.waiting_request!.request_id;
  assert(sA?.status === "WAITING" && !!ridA, "32 banner kept after timeout");
  (bridge as unknown as { askFallback: Map<string, unknown> }).askFallback.clear(); // 模拟 relay 重启
  const aId = send("COMMAND_ANSWER", { session_id: extId("cli-1"), request_id: ridA, answers: ["M"] });
  assert((await waitAck(aId)).ok, "32 late answer recovered after restart-wipe");
  await waitLog(() => fakeLog().some((a) => a[0] === String(process.pid) && a[1] === "--esc"));
  assert(fakeLog().some((a) => a[0] === String(process.pid) && a[1] === "--esc"), "32 esc injected via state recovery");
  await waitLog(() => fakeLog().some((a) => a[0] === String(process.pid) && String(a[1]).includes("「M」")));
  assert(fakeLog().some((a) => a[0] === String(process.pid) && String(a[1]).includes("「M」")), "32 answer text injected via state recovery");
  assert(events.some((e) => e.type === "SESSION_WAITING_RESOLVED" && (e.payload as { request_id: string }).request_id === ridA), "32 resolved event emitted");

  // 32b. 重启丢兜底后 PC 在本地选择器作答 → 横幅仍收起（按状态里的 request_id 结）
  const pB = hook({ event: "PreToolUse", tool_name: "AskUserQuestion", tool_input: qInput });
  await wait(1200);
  await pB;
  const ridB = st()!.waiting_request!.request_id;
  (bridge as unknown as { askFallback: Map<string, unknown> }).askFallback.clear();
  await hook({ event: "PostToolUse", tool_name: "AskUserQuestion", tool_response: {} });
  await wait(200);
  const sB = st();
  assert(!sB?.waiting_request && sB?.status !== "WAITING", "32 pc-answered clears banner even without fb");
  assert(events.some((e) => e.type === "SESSION_WAITING_RESOLVED" && (e.payload as { request_id: string }).request_id === ridB && (e.payload as { decision: string }).decision === "answered"), "32 answered-by-cli resolved event");
}

// 33. 云通道手机计入"手机在线"：无 LAN 客户端 + 云手机活跃 → 提问照常挂起（不放行本地）
{
  const qInput = { questions: [{ header: "方案", question: "云手机在线时的问题?", options: [{ label: "P" }, { label: "Q" }] }] };
  const st = () => mgr.snapshot().find((s) => s.session_id === extId("cli-1"));
  await hook({ event: "UserPromptSubmit", prompt: "云门控回合", cli_pid: process.pid });
  cloudOnline = true;
  wsCur!.close();
  await wait(500);
  let settled = false;
  const p = hook({ event: "PreToolUse", tool_name: "AskUserQuestion", tool_input: qInput });
  p.then(() => { settled = true; });
  await wait(300);
  assert(!settled, "33 cloud-only phone gates question (held, not passed)");
  const rid = st()!.waiting_request!.request_id;
  const cws = new WebSocket(`ws://127.0.0.1:${cfg.port}/ws?token=${cfg.token}`);
  attach(cws);
  await new Promise((r) => cws.once("open", r));
  await wait(50);
  const aId = send("COMMAND_ANSWER", { session_id: extId("cli-1"), request_id: rid, answers: ["P"] });
  assert((await waitAck(aId)).ok, "33 in-window answer acked while cloud gating");
  const r = await p;
  const upd = (r.body as { updatedInput?: { answers?: Record<string, string> } }).updatedInput;
  assert(r.body.decision === "allow" && upd?.answers?.["云手机在线时的问题?"] === "P", "33 cloud gate in-window answer injects updatedInput");
  // 双端都不在线后恢复旧行为：立即放行本地选择器
  cloudOnline = false;
  cws.close();
  await wait(300);
  const p2 = hook({ event: "PreToolUse", tool_name: "AskUserQuestion", tool_input: qInput });
  const t0 = Date.now();
  assert((await p2).body.decision === "pass", "33 offline cloud passes immediately");
  assert(Date.now() - t0 < 500, "33 no hold when cloud phone gone");
  // 收尾：清掉这次提问的横幅
  await hook({ event: "PostToolUse", tool_name: "AskUserQuestion", tool_response: {} });
  await wait(200);
}
} // ===== 段 b 止 =====

// ===== 段 c（test:bridge-c）：§34-§44——孤儿扫描/配对码/无 hook 状态机/pid 对账/晋升过滤/注入器 =====
if (seg("c")) {
// [P1③ 段首状态对齐] 全量口径下 §33 尾已把在线客户端收掉、§34 起各段自开专用 ws
//（w34/w38/w40/w44 开-关自洽）——分段跑时 preamble 的 first 仍在场，§34 的 w34 会与
// 之双收广播：孤儿重扫断言按单客户端数 SESSION_CREATED，双收=计数翻倍假红。段首
// 收掉 first，对齐全量「零在线客户端进 §34」状态。
try { wsCur?.close(); } catch { /* 已关 */ }
await wait(200);
// 34. 孤儿扫描：无 hook 的活跃 transcript 收养为只读会话；陈旧/无 cwd 跳过；删除墓碑防复活
{
  const w34 = new WebSocket(`ws://127.0.0.1:${cfg.port}/ws?token=${cfg.token}`);
  attach(w34);
  await new Promise((r) => w34.once("open", r));
  await wait(100);
  const scan = () => (bridge as unknown as { adoptOrphans(): void }).adoptOrphans();
  mkdirSync(join(PROOT, "proj-a"), { recursive: true });
  const sid = "aa11bb22-cc33-dd44-ee55-ff6677889900";
  const orphanId = "ext-" + sid;
  writeFileSync(
    join(PROOT, "proj-a", sid + ".jsonl"),
    JSON.stringify({ type: "user", cwd: "D:\\orphan-test", message: { role: "user", content: "hi" } }) + "\n" +
      JSON.stringify({ type: "user", cwd: "D:\\orphan-test", message: { role: "user", content: "second turn" } }) + "\n",
  );
  // 扫描跳过 15s 内的新鲜文件（title-gen 登记竞态防线），测试文件回拨到 60s 前
  const ago = (f: string, ms: number) => utimesSync(f, new Date(Date.now() - ms), new Date(Date.now() - ms));
  ago(join(PROOT, "proj-a", sid + ".jsonl"), 60_000);
  const stale = join(PROOT, "proj-a", "bb11bb22-cc33-dd44-ee55-ff6677889900.jsonl");
  writeFileSync(stale, JSON.stringify({ type: "user", cwd: "D:\\stale" }) + "\n");
  utimesSync(stale, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
  writeFileSync(
    join(PROOT, "proj-a", "cc11bb22-cc33-dd44-ee55-ff6677889900.jsonl"),
    JSON.stringify({ type: "x", sessionId: "cc11bb22-cc33-dd44-ee55-ff6677889900" }) + "\n",
  );
  ago(join(PROOT, "proj-a", "cc11bb22-cc33-dd44-ee55-ff6677889900.jsonl"), 60_000);
  // 单回合探针转录（一次性 print 模式 CLI）：有 cwd 也不收养（测试探针垃圾过滤）
  writeFileSync(
    join(PROOT, "proj-a", "ee11bb22-cc33-dd44-ee55-ff6677889900.jsonl"),
    JSON.stringify({ type: "user", cwd: "D:\\probe", message: { role: "user", content: "请直接回复两个字：收到" } }) + "\n",
  );
  ago(join(PROOT, "proj-a", "ee11bb22-cc33-dd44-ee55-ff6677889900.jsonl"), 60_000);
  // #67 relay 自测探针指纹：多回合（user×2，孤儿交互性判定会放行）+ cwd 无 .tmp-
  // 段（历史 test-ws 用仓库根目录的形态）但首条 prompt 命中探针指纹 → 不收养。
  // 曾致生产会话列表堆积一排「relay」同名卡且 journal 回放永久复活
  writeFileSync(
    join(PROOT, "proj-a", "ff11bb22-cc33-dd44-ee55-ff6677889900.jsonl"),
    JSON.stringify({ type: "user", cwd: "D:\\repo\\relay", message: { role: "user", content: "请直接回复两个字：收到。禁止使用任何工具。" } }) + "\n" +
      JSON.stringify({ type: "user", cwd: "D:\\repo\\relay", message: { role: "user", content: "second turn" } }) + "\n",
  );
  ago(join(PROOT, "proj-a", "ff11bb22-cc33-dd44-ee55-ff6677889900.jsonl"), 60_000);
  scan();
  await wait(300);
  assert(events.some((e) => e.type === "SESSION_CREATED" && e.session_id === orphanId), "34 fresh orphan adopted");
  const st = mgr.getExternal(orphanId);
  assert(st?.status === "DONE" && st?.action_summary === "扫描接入（只读）", "34 orphan read-only DONE");
  assert(!mgr.getExternal("ext-bb11bb22-cc33-dd44-ee55-ff6677889900"), "34 stale transcript skipped");
  assert(!mgr.getExternal("ext-cc11bb22-cc33-dd44-ee55-ff6677889900"), "34 no-cwd transcript skipped");
  assert(!mgr.getExternal("ext-ee11bb22-cc33-dd44-ee55-ff6677889900"), "34 single-turn probe transcript skipped");
assert(!mgr.getExternal("ext-ff11bb22-cc33-dd44-ee55-ff6677889900"), "67 multi-turn test-probe fingerprint skipped (cwd 无 .tmp- 也拦)");
  // 首回合已调工具（终端等权限确认形态：1 user + assistant tool_use）→ 收养
  // （2026-09-16：旧 ≥2-user 门槛让它永不收养——公司 Windows "新会话几分钟不接入"根因）
  const ddId = "ext-dd11bb22-cc33-dd44-ee55-ff6677889900";
  writeFileSync(
    join(PROOT, "proj-a", "dd11bb22-cc33-dd44-ee55-ff6677889900.jsonl"),
    JSON.stringify({ type: "user", cwd: "D:\\perm-wait", message: { role: "user", content: "帮我删掉日志" } }) + "\n" +
      JSON.stringify({ type: "assistant", cwd: "D:\\perm-wait", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: {} }] } }) + "\n",
  );
  ago(join(PROOT, "proj-a", "dd11bb22-cc33-dd44-ee55-ff6677889900.jsonl"), 60_000);
  scan();
  await wait(300);
  assert(!!mgr.getExternal(ddId), "34 first-turn tool_use adopted (permission-wait form)");
  // 纯文本首回合静止：不收养；文件增长后下一轮收养（-p 单发不会长，仍被排除）
  const ffFile = join(PROOT, "proj-a", "ff11bb22-cc33-dd44-ee55-ff6677889900.jsonl");
  const ffId = "ext-ff11bb22-cc33-dd44-ee55-ff6677889900";
  writeFileSync(ffFile, JSON.stringify({ type: "user", cwd: "D:\\quiet-first", message: { role: "user", content: "讲个笑话" } }) + "\n");
  ago(ffFile, 60_000);
  scan();
  await wait(100);
  assert(!mgr.getExternal(ffId), "34 quiet first-turn held for growth probe");
  appendFileSync(ffFile, JSON.stringify({ type: "assistant", cwd: "D:\\quiet-first", message: { role: "assistant", content: [{ type: "text", text: "好笑的" }] } }) + "\n");
  ago(ffFile, 60_000);
  scan();
  await wait(100);
  assert(!!mgr.getExternal(ffId), "34 quiet first-turn adopted after growth");
  // 已注册会话（模拟重启后恢复）重扫：不报错不重复创建，且 transcript 轮询必须（重）挂上
  // ——外部会话的 relay_session_id 也命中 ownsCliSession，分支顺序错了会跳过补挂，
  // 重启后手机只剩系统日志看不到正文（真实踩坑）
  (bridge as unknown as { transcriptPaths: Map<string, string> }).transcriptPaths.delete(orphanId);
  scan();
  await wait(100);
  assert(
    !!mgr.getExternal(orphanId) && events.filter((e) => e.type === "SESSION_CREATED" && e.session_id === orphanId).length === 1,
    "34 rescan keeps existing orphan without duplicates",
  );
  assert(
    (bridge as unknown as { transcriptPaths: Map<string, string> }).transcriptPaths.has(orphanId),
    "34 rescan reattaches transcript polling for existing external",
  );
  // 手机删除 → 墓碑 → 重扫不复活
  const del = send("COMMAND_DELETE", { session_id: orphanId });
  assert((await waitAck(del)).ok, "34 orphan delete acked");
  assert(events.some((e) => e.type === "SESSION_DELETED" && e.session_id === orphanId), "34 SESSION_DELETED emitted");
  scan();
  await wait(200);
  assert(!mgr.getExternal(orphanId), "34 tombstone prevents resurrection");
  w34.close();
  rmSync(PROOT, { recursive: true, force: true });
}

// 35. 配对码领码端点：错 token 403；pairCodes 未下发（云桥未启用）501；配对码单元回合
{
  const r403 = await fetch(`${http}/api/pair-issue`, { method: "POST", headers: { "x-bridge-token": "WRONG" } });
  assert(r403.status === 403, "35 pair-issue wrong token rejected");
  const r501 = await fetch(`${http}/api/pair-issue`, { method: "POST", headers: { "x-bridge-token": cfg.bridgeToken } });
  assert(r501.status === 501, "35 pair-issue 501 without cloud pairing");
  const pcs = createPairingCodes(1);
  const { code, expires_in } = pcs.issue();
  assert(/^\d{8}$/.test(code) && expires_in === 0, "35 issue returns 8-digit code（2026-09-09 P0-B）");
  assert(!pcs.consume("000000"), "35 unknown code rejected");
  await wait(20);
  assert(!pcs.consume(code), "35 expired code rejected");
  const pcs2 = createPairingCodes();
  const c2 = pcs2.issue().code;
  assert(pcs2.consume(c2) && !pcs2.consume(c2), "35 code one-time consume");
}

// 36. 无 hook 会话：转录增量增长翻 WORKING（状态/呼吸灯随转录走），静默后回合视作结束
{
  mkdirSync(join(PROOT, "proj-a"), { recursive: true });
  const sid = "dd11bb22-cc33-dd44-ee55-ff6677889900";
  const id36 = "ext-" + sid;
  const f36 = join(PROOT, "proj-a", sid + ".jsonl");
  writeFileSync(f36,
    JSON.stringify({ type: "user", cwd: "D:\\nohook-test", message: { role: "user", content: "hi" } }) + "\n" +
    JSON.stringify({ type: "user", cwd: "D:\\nohook-test", message: { role: "user", content: "turn 2" } }) + "\n");
  utimesSync(f36, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  (bridge as unknown as { adoptOrphans(): void }).adoptOrphans();
  await wait(300);
  assert(mgr.getExternal(id36)?.status === "DONE", "36 adopted as DONE");
  // 等一轮轮询（5s）完成首读建 offset 基线，之后的追加才算增量增长
  await wait(5500);
  // CLI 正在写转录（增量）→ 下一轮轮询（5s）翻 WORKING（等两个轮询窗：单窗只有
  // 一拍余量，轮询相位漂移时偶发假阴性——2026-09-07 连续两天在 36 段 flaky）
  appendFileSync(f36, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "streaming" }] } }) + "\n");
  await wait(11500);
  const st36 = mgr.getExternal(id36);
  assert(st36?.status === "WORKING" && st36?.action_summary === "转录活跃（无 hook 会话）", "36 transcript growth flips WORKING");
  // 转录静默（idle 阈值压到 1s）→ 回合视作结束回落 DONE；再增长能重新翻回 WORKING
  try {
    process.env.CCR_NOHOOK_IDLE_MS = "1000";
    await wait(6500);
    assert(mgr.getExternal(id36)?.status === "DONE", "36 idle falls back to DONE");
    appendFileSync(f36, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "new turn" }] } }) + "\n");
    // regrowth 的 WORKING 窗口很短：idle=1s + 末条 end 形态 → 下一拍 sweep（≤5s）即回落
    // DONE，单点断言碰相位（2026-09-07 连续 flaky 根因）——轮询采样：窗口内出现过即过
    let sawWorking = false;
    for (let i = 0; i < 22; i++) {
      if (mgr.getExternal(id36)?.status === "WORKING") { sawWorking = true; break; }
      await wait(500);
    }
    assert(sawWorking, "36 regrowth flips WORKING again");
    // 末条为 tool_use（工具执行中）：静默超过 idle 阈值也不回落——真实转录整条落盘，
    // 工具/长思考静默分钟级，短窗必误判（曾致 WORKING→DONE 来回跳 + 刷系统日志）
    appendFileSync(f36, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "Bash", input: {} }] } }) + "\n");
    await wait(6500);
    assert(mgr.getExternal(id36)?.status === "WORKING", "36 dangling tool_use keeps WORKING");
    // tool_result 落地后下一条消息生成中（gen）同样长窗豁免
    appendFileSync(f36, JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "ok" }] } }) + "\n");
    await wait(6500);
    assert(mgr.getExternal(id36)?.status === "WORKING", "36 awaiting generation keeps WORKING");
    // 纯文本收尾才是回合结束信号 → 回落 DONE（等待需覆盖最坏对齐：读取 tick 5s + 回落 tick 5s）
    appendFileSync(f36, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "final answer" }] } }) + "\n");
    await wait(11_500);
    assert(mgr.getExternal(id36)?.status === "DONE", "36 text ending falls to DONE");
  } finally {
    delete process.env.CCR_NOHOOK_IDLE_MS;
  }
  rmSync(PROOT, { recursive: true, force: true });
}

// 37. pid 对账自愈：cli-pids.json 缺失（hook 死亡/dataDir 换代窗口）时，
// ~/.claude/sessions/<pid>.json 是 hook 无关的 pid 权威源——重启后按会话 id 对上即补定位，
// 顺带清 historical（活 pid 即会话存活证明）。2026-09-04 下午 2h40m"发不出去"事故的根治
{
  const SROOT = fileURLToPath(new URL("../data/test-sessions/", import.meta.url));
  process.env.CCR_SESSIONS_ROOT = SROOT;
  rmSync(SROOT, { recursive: true, force: true });
  mkdirSync(SROOT, { recursive: true });
  const sid37 = "aa11bb22-" + "7".repeat(12);
  const id37 = "ext-" + sid37;
  await bridge.handleEvent({
    event: "UserPromptSubmit",
    session_id: sid37,
    cwd: "D:\\pid-reconcile-test",
    prompt: "pid test",
    transcript_path: undefined,
  });
  // 模拟 relay 重启后的锁死态：pid 丢失 + historical=true
  const st37 = mgr.getExternal(id37)!;
  st37.cli_pid = undefined;
  st37.historical = true;
  // CLI 自写的会话信息文件：文件名 = pid（用测试进程自身 pid 保证存活）
  writeFileSync(join(SROOT, `${process.pid}.json`), JSON.stringify({ sessionId: sid37, name: "pid test" }));
  (bridge as unknown as { reconcilePidsFromSessions(): void }).reconcilePidsFromSessions();
  assert(mgr.getExternal(id37)?.cli_pid === process.pid, "37 pid reconciled from sessions dir");
  assert(mgr.getExternal(id37)?.historical === false, "37 historical cleared by live pid");
  // 死 pid 的 sessions 文件不得覆盖（无 pid 会话保持无 pid，防陈旧文件误定位）
  rmSync(join(SROOT, `${process.pid}.json`));
  const sid37b = "bb22cc33-" + "8".repeat(12);
  await bridge.handleEvent({
    event: "UserPromptSubmit",
    session_id: sid37b,
    cwd: "D:\\pid-reconcile-test",
    prompt: "dead pid",
    transcript_path: undefined,
  });
  const st37b = mgr.getExternal("ext-" + sid37b)!;
  st37b.cli_pid = undefined;
  const deadPid = 9999999;
  writeFileSync(join(SROOT, `${deadPid}.json`), JSON.stringify({ sessionId: sid37b }));
  (bridge as unknown as { reconcilePidsFromSessions(): void }).reconcilePidsFromSessions();
  assert(mgr.getExternal("ext-" + sid37b)?.cli_pid === undefined, "37 dead pid not adopted");
  delete process.env.CCR_SESSIONS_ROOT;
  rmSync(SROOT, { recursive: true, force: true });
}

// 38. transcript 用户行晋升 pending（hook 死亡时 UserPromptSubmit 断流的根治路径）：
//     CLI 把排队消息提交成 transcript user 行，轮询/事件增量读出即晋升，
//     消息不再滞留 pending 闪烁；无 pending 命中的手敲/工具结果行不产生 user_message（防双记）
{
  const w38 = new WebSocket(`ws://127.0.0.1:${cfg.port}/ws?token=${cfg.token}`);
  attach(w38);
  await new Promise((r) => w38.once("open", r));
  await wait(100);
  const { appendFileSync, writeFileSync } = await import("node:fs");
  const T = fileURLToPath(new URL("../data/test-transcript.jsonl", import.meta.url));
  rmSync(T, { force: true });
  writeFileSync(T, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "基线38" }] } }) + "\n");
  const sid = extId("cli-1");
  const umCount = (t: string) =>
    events.filter((e) => e.type === "SESSION_LOG" && (e.payload as { kind?: string; text?: string }).kind === "user_message" && (e.payload as { text: string }).text === t).length;
  const pendTexts = () => pendOf(sid).map((p) => p.text);
  await hook({ event: "UserPromptSubmit", prompt: "转录晋升回合", cli_pid: process.pid, transcript_path: T });
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  // 模拟 hook 死亡：状态 DONE + pending 滞留（不经 extInput，避免真注入）
  mgr.setExternalStatus(sid, "DONE", "回合结束");
  mgr.setExternalPending(sid, [{ text: "转录晋升消息", ts: Date.now() }]);
  // CLI 把排队消息提交为 user 行 → 增量读出 → 晋升（无任何 UserPromptSubmit 事件）
  appendFileSync(T, JSON.stringify({ type: "user", isMeta: false, message: { role: "user", content: "转录晋升消息" } }) + "\n");
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  assert(umCount("转录晋升消息") === 1, "38 user line promotes stuck pending");
  assert(!pendTexts().includes("转录晋升消息"), "38 promoted msg leaves pending");
  // 纯手敲（无 pending 命中）：不记 user_message（hook 在时由 UPS 记，防双记）
  appendFileSync(T, JSON.stringify({ type: "user", message: { role: "user", content: "纯手敲消息" } }) + "\n");
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  assert(umCount("纯手敲消息") === 0, "38 unmatched user line logs nothing");
  // tool_result 回填的 user 行不当用户输入
  appendFileSync(T, JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "Task #1 created successfully" }] } }) + "\n");
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  assert(umCount("Task #1 created successfully") === 0, "38 tool_result line not treated as user input");
  // isMeta 行（系统注入）不晋升
  mgr.setExternalPending(sid, [{ text: "Caveat: 注入", ts: Date.now() }]);
  appendFileSync(T, JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content: "Caveat: 注入" } }) + "\n");
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  assert(umCount("Caveat: 注入") === 0, "38 isMeta line skipped");
  w38.close();
  rmSync(T, { force: true });
}

// 39. 发送可靠性：已进 CLI 队列的 pending 不补发回车；晋升后同文本重发再滞留恢复补发
{
  const { appendFileSync, writeFileSync } = await import("node:fs");
  const T = fileURLToPath(new URL("../data/test-transcript.jsonl", import.meta.url));
  rmSync(T, { force: true });
  writeFileSync(T, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "基线39" }] } }) + "\n");
  const sid = extId("cli-8");
  // 同 29 段：#180 后给干净快照走守门放行（第三阶段补发断言依赖它）
  const PEEK39 = fileURLToPath(new URL("../data/test-peek-39.txt", import.meta.url));
  process.env.CCR_FAKE_PEEK_FILE = PEEK39;
  writeFileSync(PEEK39, ["✶ Working…", "─".repeat(40), "❯ 进队消息", "─".repeat(40), "  ⏵⏵ bypass permissions on"].join("\n"));
  const enters = () => fakeLog().filter((a) => a[0] === "8888" && a[1] === "").length;
  await hook({ event: "UserPromptSubmit", prompt: "看门狗39", session_id: "cli-8", cli_pid: 8888, transcript_path: T });
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", session_id: "cli-8", transcript_path: T });
  // CLI 忙时把注入消息捕获进队（queue-operation enqueue 行）→ pending 保留但看门狗跳过
  mgr.setExternalStatus(sid, "WORKING", "跑");
  mgr.setExternalPending(sid, [{ text: "进队消息", ts: Date.now() - 9000 }]);
  appendFileSync(T, JSON.stringify({ type: "queue-operation", operation: "enqueue", content: "进队消息" }) + "\n");
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", session_id: "cli-8", transcript_path: T });
  await wait(8000);
  assert(enters() === 0, "39 enqueued pending does not trigger enter re-send");
  // 回合结束 CLI 提交该消息（user 行）→ 晋升 + 移除进队标记
  mgr.setExternalStatus(sid, "DONE", "结束");
  appendFileSync(T, JSON.stringify({ type: "user", isMeta: false, message: { role: "user", content: "进队消息" } }) + "\n");
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", session_id: "cli-8", transcript_path: T });
  assert(!(mgr.getExternal(sid)?.pending_inputs ?? []).some((p) => p.text === "进队消息"), "39 promoted by user line, pending cleared");
  // 同文本再次滞留（未进队的新注入条目，时间晚于晋升记录）→ 看门狗恢复补发。
  // 等 5ms 确保 p.ts 严格晚于晋升记录：同步 stretch 内两处 Date.now() 可能同毫秒，
  // 相等时 rec.ts >= p.ts 判定为残留跳过，看门狗永远不补发（历史 flake 根因）
  await wait(5);
  mgr.setExternalStatus(sid, "WORKING", "再跑");
  mgr.setExternalPending(sid, [{ text: "进队消息", ts: Date.now() }]);
  await wait(12000);
  assert(enters() >= 1, "39 same text re-stuck after promotion triggers re-send");
  await hook({ event: "SessionEnd", session_id: "cli-8", reason: "clear" });
  delete process.env.CCR_FAKE_PEEK_FILE;
  rmSync(T, { force: true });
  rmSync(PEEK39, { force: true });
}

// 40. #292 系统通知块污染过滤：后台任务通知/命令回显以 UserPromptSubmit 形态到达时
//     不产生 user_message、不污染标题与状态摘要；含机器输出路径的变体同拦；
//     assistant 块首系统包装块剥离后正文保留；正文中间的正常尖括号不受影响
{
  const { isMachineUserText, stripLeadingSystemBlocks } = await import("../src/summarizer.js");
  // 单元规则：块首标签 / 机器路径（Win 反斜杠、Unix、引号前缀变体）/ 正文尖括号不误伤
  assert(isMachineUserText("<task-notification>\n<task-id>b</task-id>\n</task-notification>"), "40 unit: task-notification prefix detected");
  assert(isMachineUserText("<command-name>/model</command-name>"), "40 unit: command echo prefix detected");
  assert(isMachineUserText("<system-reminder>注入</system-reminder>"), "40 unit: system-reminder prefix detected");
  assert(isMachineUserText('“<task-notification> <output-file>C:\\Users\\u\\AppData\\Local\\Temp\\claude\\p\\s\\tasks\\b1.output</output-file>'), "40 unit: quoted variant caught by output path");
  assert(isMachineUserText("/tmp/claude/proj/sid/tasks/xx.output 已生成，请查看"), "40 unit: unix task output path caught");
  assert(!isMachineUserText("帮我看看 transcript 里的 <task-notification> 块是什么"), "40 unit: mid-text angle brackets not harmed");
  assert(!isMachineUserText("普通用户消息"), "40 unit: normal prompt passes");
  assert(stripLeadingSystemBlocks("<system-reminder>\n图片占位\n</system-reminder>好的，已确认。") === "好的，已确认。", "40 unit: leading system block stripped, body kept");
  assert(stripLeadingSystemBlocks("<command-name>/model</command-name>\n<command-message>model</command-message>") === "", "40 unit: stacked command blocks fully stripped");
  assert(stripLeadingSystemBlocks("正文里的 <system-reminder>x</system-reminder> 保留") === "正文里的 <system-reminder>x</system-reminder> 保留", "40 unit: mid-text tag untouched");

  const { appendFileSync, writeFileSync } = await import("node:fs");
  const T = fileURLToPath(new URL("../data/test-transcript.jsonl", import.meta.url));
  rmSync(T, { force: true });
  // 事件断言需要在线 WS 客户端（此前测试段的 socket 已全部关闭）
  const w40 = new WebSocket(`ws://127.0.0.1:${cfg.port}/ws?token=${cfg.token}`);
  attach(w40);
  await new Promise((r) => w40.once("open", r));
  await wait(100);
  writeFileSync(T, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "基线40" }] } }) + "\n");
  const sid = extId("cli-40");
  const um40 = () => events.filter((e) => e.type === "SESSION_LOG" && e.session_id === sid && (e.payload as { kind?: string }).kind === "user_message");
  const at40 = () => events.filter((e) => e.type === "SESSION_LOG" && e.session_id === sid && (e.payload as { kind?: string }).kind === "assistant_text");
  const notif =
    '<task-notification>\n<task-id>bx1</task-id>\n<tool-use-id>call_1</tool-use-id>\n' +
    '<output-file>C:\\Users\\u\\AppData\\Local\\Temp\\claude\\D--dev-cc-watch\\sid40\\tasks\\bx1.output</output-file>\n' +
    '<status>completed</status>\n<summary>Background command "build" completed (exit code 0)</summary>\n</task-notification>';
  // ① hook 携带通知原文（后台任务完成以此形态泄漏）：无 user_message、摘要/标题不污染、状态照常 WORKING
  await hook({ event: "UserPromptSubmit", prompt: notif, session_id: "cli-40", cli_pid: 4040, transcript_path: T });
  await wait(200);
  const st40 = mgr.getExternal(sid);
  assert(um40().length === 0, "40 task-notification prompt yields no user_message");
  assert(!!st40 && st40.status === "WORKING" && !(st40.action_summary ?? "").includes("<"), "40 action_summary not polluted, still WORKING");
  assert(!(st40?.title ?? "").includes("task-notification"), "40 title not polluted");
  assert(events.some((e) => e.type === "SESSION_LOG" && e.session_id === sid && (e.payload as { kind?: string }).kind === "system" && String((e.payload as { text?: string }).text).includes("已过滤")), "40 filter trace logged as system kind");
  // ② slash 命令回显 / ③ 引号前缀变体（CLI 重发形态，靠路径规则兜住）
  await hook({ event: "UserPromptSubmit", prompt: "<command-name>/model</command-name>\n<command-message>model</command-message>", session_id: "cli-40", transcript_path: T });
  await hook({ event: "UserPromptSubmit", prompt: '“<task-notification> <task-id>b2</task-id> <output-file>C:\\Users\\u\\AppData\\Local\\Temp\\claude\\p\\s\\tasks\\b2.output</output-file> done', session_id: "cli-40", transcript_path: T });
  await wait(200);
  assert(um40().length === 0, "40 command echo & quoted variant yield no user_message");
  // ④ 正常 prompt 不受过滤影响（回归护栏）
  await hook({ event: "UserPromptSubmit", prompt: "正常消息回归检查", session_id: "cli-40", transcript_path: T });
  await wait(200);
  assert(um40().length === 1 && (um40()[0].payload as { text?: string }).text === "正常消息回归检查", "40 normal prompt still logged as user_message");
  // ⑤ transcript 侧：user 行系统块不入用户文本；assistant 块首系统块剥离保留正文、纯块不产生消息
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", session_id: "cli-40", transcript_path: T });
  await wait(200);
  appendFileSync(T, JSON.stringify({ type: "user", isMeta: false, message: { role: "user", content: "<system-reminder>机器注入内容</system-reminder>" } }) + "\n");
  appendFileSync(T, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "<system-reminder>\n图片占位提醒\n</system-reminder>好的，已确认图内容。" }] } }) + "\n");
  appendFileSync(T, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "<system-reminder>纯系统块无正文</system-reminder>" }] } }) + "\n");
  await hook({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", session_id: "cli-40", transcript_path: T });
  await wait(200);
  assert(um40().length === 1, "40 transcript system-reminder user line yields no user_message");
  assert(at40().some((e) => (e.payload as { text?: string }).text === "好的，已确认图内容。"), "40 assistant body kept after leading block strip");
  assert(at40().every((e) => !String((e.payload as { text?: string }).text).includes("<system-reminder>")), "40 no system-reminder leaks into assistant_text");
  await hook({ event: "SessionEnd", session_id: "cli-40", reason: "clear" });
  w40.close();
  rmSync(T, { force: true });
}

// 41. #293 新增会话默认目录回落：未配置 CCR_CWD 时默认 homedir；指定/默认目录无效
//     （不存在/是文件/statSync 抛错）回落 homedir 且说明含原目录与 CCR_CWD 建议值；
//     有效指定目录 > 配置默认目录的优先级不变
{
  const { resolveCreateCwd } = await import("../src/session-manager.js");
  const { homedir } = await import("node:os");
  const { resolve } = await import("node:path");
  const home = homedir();
  mkdirSync(PROOT, { recursive: true });

  // ① 无指定 + 无默认 → homedir，说明含 CCR_CWD 建议值
  const r1 = resolveCreateCwd("", "");
  assert(r1.cwd === home && r1.fallbackNote.includes("CCR_CWD"), "41 no cwd & no default falls back to homedir with CCR_CWD hint");

  // ② Mac 源事故形态：默认目录指向已删除的启动目录（statSync 抛 ENOENT 而非返回 false）→ 回落
  const gone = join(PROOT, "gone-cwd");
  mkdirSync(gone, { recursive: true });
  rmSync(gone, { recursive: true, force: true });
  const r2 = resolveCreateCwd("", gone);
  assert(r2.cwd === home && r2.fallbackNote.includes("gone-cwd"), "41 deleted default cwd falls back to homedir, note names it");

  // ③ 指定路径是文件（存在但非目录）→ 回落
  const aFile = join(PROOT, "not-a-dir.txt");
  writeFileSync(aFile, "x");
  assert(resolveCreateCwd(aFile, "").cwd === home, "41 file path as cwd falls back to homedir");
  rmSync(aFile, { force: true });

  // ④ 有效指定目录优先于默认目录；⑤ 配置的默认目录（CCR_CWD 形态）直接采用不回落
  assert(resolveCreateCwd(PROOT, "Z:/definitely-missing").cwd === resolve(PROOT), "41 valid raw cwd wins over default");
  assert(resolveCreateCwd("", PROOT).cwd === resolve(PROOT), "41 configured default cwd used as-is");

  // #208 autoMkdir（客户端「目录不存在时自动创建」开关，随 COMMAND_CREATE 带上）：
  // 开=mkdir -p 建出（含多级）+ 说明进时间线；建失败（路径中间是文件）回落默认目录
  // 并点名「自动创建」失败；关/缺省=完全旧回落行为；~ 前缀展开到 homedir（手机
  // placeholder 即 ~/dev/...，不展开会在 relay 进程 cwd 下建出字面 "~" 目录）
  {
    const { existsSync, statSync } = await import("node:fs");
    const defRoot = join(PROOT, "def-root");
    mkdirSync(defRoot, { recursive: true });
    const mkTarget = join(PROOT, "208-auto", "deep", "proj");
    const r3 = resolveCreateCwd(mkTarget, defRoot, true);
    assert(r3.cwd === mkTarget && r3.fallbackNote.includes("原不存在") && r3.fallbackNote.includes("自动创建"), "41/#208 autoMkdir on creates multi-level dir and notes it");
    assert(statSync(mkTarget).isDirectory(), "41/#208 created dir really exists on disk");
    // 关：同一不存在目录 → 旧回落（默认目录）且不创建
    const mkTarget2 = join(PROOT, "208-off");
    const r4 = resolveCreateCwd(mkTarget2, defRoot, false);
    assert(r4.cwd === defRoot && r4.fallbackNote.includes("不是有效目录"), "41/#208 autoMkdir off keeps legacy fallback wording");
    assert(!existsSync(mkTarget2), "41/#208 off does NOT create the dir");
    // 缺省第三参 = 关（旧调用形态零变化）
    assert(resolveCreateCwd(mkTarget2, defRoot).cwd === defRoot, "41/#208 omitted third arg behaves as off");
    // 建失败形态：路径中间是普通文件 → 回落默认目录，说明点名「自动创建」失败
    const blockedFile = join(PROOT, "208-blocker");
    writeFileSync(blockedFile, "x");
    const r5 = resolveCreateCwd(join(blockedFile, "sub"), defRoot, true);
    assert(r5.cwd === defRoot && r5.fallbackNote.includes("「自动创建」失败"), "41/#208 mkdir failure falls back to default and names it");
    // ~ 展开：建在真实 homedir 下（用后即清）
    const r6 = resolveCreateCwd("~/cc-deck-208-tilde-test", defRoot, true);
    assert(r6.cwd === join(home, "cc-deck-208-tilde-test") && statSync(r6.cwd).isDirectory(), "41/#208 tilde path expands to homedir and creates there");
    rmSync(join(home, "cc-deck-208-tilde-test"), { recursive: true, force: true });
  }

  // ⑥ 配置层：未设 CCR_CWD → defaultCwd 即 homedir（不再拿启动目录当默认）；设置后优先级不变
  const hadCwd = process.env.CCR_CWD;
  delete process.env.CCR_CWD;
  assert(loadConfig().defaultCwd === home, "41 config: absent CCR_CWD defaults to homedir");
  process.env.CCR_CWD = PROOT;
  assert(loadConfig().defaultCwd === PROOT, "41 config: CCR_CWD keeps priority");
  if (hadCwd === undefined) delete process.env.CCR_CWD;
  else process.env.CCR_CWD = hadCwd;
  rmSync(PROOT, { recursive: true, force: true });
}

// 42. #305 macOS 注入器（第七轮 Terminal do script）：按 pid 反查 tty 定位标签页后
//     `do script (...) in selected tab` 打字（不经 System Events / 无需辅助功能 / 不抢焦点，
//     自带 Return 提交）。测试跑在 Windows：CCR_TEST_PLATFORM=darwin + 假 osascript 记 argv
{
  const { injectText, injectEsc, injectEnter, mapAppleError } = await import("../src/injector.js");
    const savedCmd = process.env.CCR_INJECT_CMD;
    delete process.env.CCR_INJECT_CMD;
    process.env.CCR_TEST_PLATFORM = "darwin";
    process.env.CCR_OSASCRIPT_CMD = fileURLToPath(new URL("./fake-injector.mjs", import.meta.url));
    const appleLog = () => fakeLog().filter((a) => a[0] === "-e").map((a) => String(a[1]));
    try {
      // ① 短文本：tty 定位 + do script 整段字面量（转义引号/反斜杠）+ 无 System Events
      assert((await injectText(5555, String.raw`带"引号"与\反斜杠`)).ok, "42 darwin injectText ok via fake osascript");
      const s1 = appleLog().at(-1)!;
      assert(s1.includes("ps -o tty= -p 5555"), "42 resolves tty by pid");
      // ps 的 tty 列右补空格：定位命令必须 tr 掉，否则 ends with 永远失配（注入静默无效的根因）
      assert(s1.includes(`ps -o tty= -p 5555 | tr -d '[:space:]'`), "42 strips ps trailing space before tty match");
      assert(s1.includes("tty of t ends with targetTty"), "42 selects tab by tty");
      assert(s1.includes(String.raw`do script ("带\"引号\"与\\反斜杠") in hitTab`), "42 do script literal escapes quotes and backslashes");
      assert(!s1.includes("System Events") && !s1.includes("keystroke"), "42 no System Events / keystroke");
      assert(!s1.includes("frontmost") && !s1.includes("activate"), "42 no focus stealing");
      // ② 换行折叠为单行 do script
      assert((await injectText(5555, "第一行\n第二行")).ok, "42 multiline inject ok");
      assert(appleLog().at(-1)!.includes('do script ("第一行 第二行") in hitTab'), "42 newlines folded to single do script");
      // ③ 超长文本单次注入（do script 无 keystroke 的可靠性切分问题）
      const before3 = appleLog().length;
      assert((await injectText(5555, "长".repeat(801) + "尾")).ok, "42 long text inject ok");
      assert(appleLog().length - before3 === 1, "42 long text stays single do script call");
      // ④ Esc（ASCII 27 表达式）/ 纯回车（空串表达式），均为 do script
      assert((await injectEsc(5555)).ok, "42 darwin injectEsc ok");
      assert(appleLog().at(-1)!.includes("do script (ASCII character 27)"), "42 esc maps to ASCII 27 expression");
      assert((await injectEnter(5555)).ok, "42 darwin injectEnter ok");
      assert(appleLog().at(-1)!.includes('do script ("")'), "42 enter maps to empty do script");
    } finally {
      delete process.env.CCR_TEST_PLATFORM;
      delete process.env.CCR_OSASCRIPT_CMD;
      if (savedCmd !== undefined) process.env.CCR_INJECT_CMD = savedCmd;
    }
  // ⑤ 纯函数：错误翻译（-25211/-1743 → Terminal 宿主提示；-1719 旧辅助功能兜底；其他透传）
  assert((mapAppleError("execution error: ... not allowed assistive access (-25211)") ?? "").includes("Terminal"), "42 -25211 translated to Terminal-host hint");
  assert((mapAppleError("execution error: ... (-1743)") ?? "").includes("Terminal"), "42 -1743 translated to Terminal-host hint");
  assert((mapAppleError("execution error: ... (-1719)") ?? "").includes("辅助功能"), "42 -1719 keeps legacy accessibility hint");
  assert(mapAppleError("execution error: other (-1750)") === undefined, "42 other osascript errors pass through");
}

// ── 43 段：#325 扫码登录 COMMAND_LOGIN_GRANT——devId 一致性 / 格式上界 / name 截断 / 云桥未启用
{
  const grants: Array<{ dev: string; pk: string; name: string }> = [];
  mgr.setCloud({ keypair: { publicKey: "stub" }, relayDev: "rl-stub", peers: new Map(), addPeer: () => {}, importPeers: () => 0 });
  mgr.setLoginGranter((dev, pk, name) => { grants.push({ dev, pk, name }); return true; });
  const call = (payload: unknown) =>
    mgr.handleCommand({ command_id: randomUUID(), type: "COMMAND_LOGIN_GRANT", ts: Date.now(), payload } as Command, "t43");
  const kp = generateKeyPair();
  const dev = devId(kp.publicKey, "wb");
  assert(call({ session_dev: "wb-deadbeefdeadbeef", session_pk: kp.publicKey }).ok === false, "43 dev/pk mismatch rejected");
  assert(call({ session_dev: dev, session_pk: "short" }).ok === false, "43 malformed pk rejected");
  assert(call({ session_dev: dev, session_pk: kp.publicKey, name: "长".repeat(50) }).ok === true, "43 valid grant ok");
  assert(grants.at(-1)!.dev === dev && grants.at(-1)!.name.length === 32, "43 granter got dev + name truncated to 32");
  (mgr as unknown as { cloud: unknown }).cloud = null;
  const off = call({ session_dev: dev, session_pk: kp.publicKey });
  assert(off.ok === false && (off.error ?? "").includes("云桥未启用"), "43 cloud-off rejected with hint");
}

// ── 44 段：#316 手表配对信道——PAIR_PENDING 同码广播、待配对连接不收事件、
// 授权后手表拿 token、PAIR_RESOLVED 广播、未知 request_id 拒绝。
// 手机侧用新鲜 token 连接（同 40 段先例：不依赖前面段落遗留的 socket 存活）
{
  const w44 = new WebSocket(`ws://127.0.0.1:${cfg.port}/ws?token=${cfg.token}`);
  const phoneFrames: Array<{ type?: string; payload?: { code?: string; decision?: string } }> = [];
  w44.on("message", (d) => phoneFrames.push(JSON.parse(String(d))));
  attach(w44);
  await new Promise((r) => w44.once("open", r));
  await wait(200);
  const wframes: Array<{ type?: string; code?: string; token?: string; request_id?: string; seq?: number }> = [];
  const watch = new WebSocket(`ws://127.0.0.1:${cfg.port}/ws?pair=1&name=${encodeURIComponent("测试表")}`);
  watch.on("message", (d) => wframes.push(JSON.parse(String(d))));
  await new Promise((r) => watch.once("open", r));
  await wait(400);
  const pend = wframes.find((f) => f.type === "PAIR_PENDING");
  assert(!!pend && /^\d{6}$/.test(pend.code ?? ""), "44 watch got PAIR_PENDING with 6-digit code");
  const reqEv = phoneFrames.find((f) => f.type === "PAIR_REQUEST");
  assert(!!reqEv && reqEv.payload?.code === pend?.code, "44 LAN clients got PAIR_REQUEST with same code");
  assert(!wframes.some((f) => f.type === "SNAPSHOT" || (f.seq ?? 0) > 0), "44 pairing socket receives no session events");
  const idBad = send("COMMAND_WATCH_GRANT", { request_id: randomUUID(), allow: true });
  assert((await waitAck(idBad)).ok === false, "44 unknown request_id rejected");
  const idOk = send("COMMAND_WATCH_GRANT", { request_id: pend?.request_id ?? "", allow: true });
  assert((await waitAck(idOk)).ok === true, "44 grant ack ok");
  await wait(700);
  assert(wframes.some((f) => f.type === "PAIR_OK" && f.token === cfg.token), "44 watch got token after allow");
  assert(
    phoneFrames.some((f) => f.type === "PAIR_RESOLVED" && f.payload?.decision === "allow"),
    "44 PAIR_RESOLVED allow broadcast",
  );
  try { watch.close(); } catch {}
}
} // ===== 段 c 止 =====

// ===== 段 d（test:bridge-d）：§45——防抢发守门（type guard）纯逻辑＋看门狗集成 =====
if (seg("d")) {
// ── 45 段：防抢发（type guard）——看门狗补发回车前快照 CLI 输入框：
//     框内只有滞留消息→照常补发；有疑似人工输入→等停手再补；持续输入→本轮放弃；
//     框内已无滞留消息→跳过；快照不可用→unknown（W-CROSSQUEUE：无法证明有人在打字
//     →按无人输入直接补发，DONE 空闲自愈清计数）；
//     CCR_TYPE_GUARD=off→不快照。
//     纯逻辑部分用真实 CLI 控制台快照样本（Windows Terminal + Claude CLI 2.1.x 实测采集）
{
  const { extractInputBox, foreignResidual, anyKnownPresent, guardCompensateEnter, guardConfig } = await import("../src/type-guard.js");

  // 样本：空闲 CLI + 输入框里有滞留消息（边框为全宽 ─ 行，此处截短为 40 列）
  const B = "─".repeat(40);
  const MSG1 = "手机排队消息：请继续上面的任务";
  const CAP_TEXT = [
    "  … +36 completed",
    "                          new task? /clear to save 186.7k tokens",
    B,
    `❯ ${MSG1}`,
    B,
    "  [glm-5.3[1m]] ██░░░░░░░░ 18%",
    "  ⏵⏵ bypass permissions on · 1 shell",
  ];
  // 样本：长消息折行（CJK 无空格断行）——干净版与带人工追加输入版
  const MSG2 = "其次这条是很长的排队消息用来测试输入框换行渲染的场景请务必撑开到多行我们看看CLI如何折叠长文本";
  const FOREIGN = "另外我手动补一句";
  const wrapRows = (tail: string) => [
    `❯ ${MSG1}其次这条是很长的排队消息用来测试输入框换行渲染`,
    `  的场景请务必撑开到多行我们看看CLI如何折叠长文本${tail}`,
  ];
  const CAP_WRAP_CLEAN = ["✶ Embellishing…", B, ...wrapRows(""), B, "  ⏵⏵ bypass permissions on · 1 shell"];
  const CAP_WRAP = ["✶ Embellishing…", B, ...wrapRows(FOREIGN), B, "  ⏵⏵ bypass permissions on · 1 shell"];
  // 样本：框空（消息已被提交/清空）；busy 时 spinner 在边框外，框内只剩 ❯
  const CAP_EMPTY = [B, "❯", B, "  ⏵⏵ bypass permissions on · 1 shell"];

  // ① 框提取：边框对之间含 ❯ 的内容行；spinner/状态行不进框
  const box1 = extractInputBox(CAP_TEXT)!;
  assert(box1.length === 1 && box1[0] === `❯ ${MSG1}`, "45 extract box rows between borders");
  const boxW = extractInputBox(CAP_WRAP)!;
  assert(boxW.length === 2, "45 extract keeps wrapped continuation rows");
  // ② 框内只有我们的消息 → 无外来内容（含折行跨行拼接形态）
  assert(foreignResidual(box1, [MSG1]) === "", "45 own message only → no residual");
  assert(foreignResidual(extractInputBox(CAP_WRAP_CLEAN)!, [MSG1, MSG2]) === "", "45 wrapped CJK join removes known texts");
  assert(anyKnownPresent(box1, [MSG1]), "45 known text detected present");
  // ③ 人工输入（含折行尾部追加）→ 检出外来内容
  const res = foreignResidual(boxW, [MSG1, MSG2]);
  assert(res.includes(FOREIGN), `45 foreign typing detected across wrap (residual=${res})`);
  // ④ 右侧 n/m 计数与 ❯ 是渲染噪音，不算人工输入
  assert(foreignResidual(["❯ 继续执行 2/3"], ["继续执行"]) === "", "45 n/m counter masked as noise");
  // ⑤ 框空 → 滞留消息不在（skip 判定）；busy 的 spinner 不误伤
  assert(!anyKnownPresent(extractInputBox(CAP_EMPTY)!, [MSG1, MSG2]), "45 empty box → known absent");
  assert(extractInputBox(["✶ Working…", B, "❯", B])!.length === 1, "45 busy spinner row stays outside box");
  // ⑥ 无法识别（无边框对/无 ❯，如权限弹窗盖住）→ null → unknown（调用方保守处理）
  assert(extractInputBox(["  ? Allow Bash", "  1. Yes  2. No"]) === null, "45 unrecognizable screen → null");

  // ⑦ 守门判定（快照序列注入，短时钟）：干净→enter；人工→停手后 enter-after-wait；
  //    持续变化→timeout；框空→skip-absent；快照不可用→unknown；等待中状态变化→aborted
  const cfg45 = { enabled: true, pollMs: 10, stableMs: 60, maxMs: 400 };
  const cap = (rows: string[] | null) => async () => rows;
  assert((await guardCompensateEnter([MSG1], cap(CAP_TEXT), { cfg: cfg45 })).kind === "enter", "45 clean box → enter now");
  const vWait = await guardCompensateEnter([MSG1, MSG2], cap(CAP_WRAP), { cfg: cfg45 });
  assert(vWait.kind === "enter-after-wait", "45 typing then idle → enter after wait");
  let i = 0;
  const CHAOS_A = ["✶ Working…", B, `❯ ${MSG1}人工输入甲`, B];
  const CHAOS_B = ["✶ Working…", B, `❯ ${MSG1}人工输入乙`, B];
  const vChaos = await guardCompensateEnter([MSG1], async () => (i++ % 2 ? CHAOS_A : CHAOS_B), { cfg: cfg45 });
  assert(vChaos.kind === "timeout", "45 continuously changing box → give up this round");
  assert((await guardCompensateEnter([MSG1], cap(CAP_EMPTY), { cfg: cfg45 })).kind === "skip-absent", "45 known absent → skip");
  assert((await guardCompensateEnter([MSG1], cap(null), { cfg: cfg45 })).kind === "unknown", "45 capture unavailable → unknown (caller decides handling)");
  let aborted = false;
  assert(
    (await guardCompensateEnter([MSG1, MSG2], cap(CAP_WRAP), { cfg: cfg45, abort: () => aborted })).kind === "enter-after-wait",
    "45 abort=false does not interfere",
  );
  aborted = true;
  assert((await guardCompensateEnter([MSG1, MSG2], cap(CAP_WRAP), { cfg: cfg45, abort: () => aborted })).kind === "aborted", "45 abort during wait → aborted");
  const savedOff = process.env.CCR_TYPE_GUARD;
  process.env.CCR_TYPE_GUARD = "off";
  assert(guardConfig().enabled === false, "45 CCR_TYPE_GUARD=off disables guard");
  process.env.CCR_TYPE_GUARD = "0";
  assert(guardConfig().enabled === false, "45 CCR_TYPE_GUARD=0 disables guard");
  if (savedOff === undefined) delete process.env.CCR_TYPE_GUARD;
  else process.env.CCR_TYPE_GUARD = savedOff;

  // ⑧ macOS 快照通道：Terminal contents 走 stdout（假 osascript 回 CCR_FAKE_PEEK_FILE）
  {
    const savedCmd = process.env.CCR_INJECT_CMD;
    delete process.env.CCR_INJECT_CMD;
    process.env.CCR_TEST_PLATFORM = "darwin";
    process.env.CCR_OSASCRIPT_CMD = fileURLToPath(new URL("./fake-injector.mjs", import.meta.url));
    const PEEK8 = fileURLToPath(new URL("../data/test-peek.txt", import.meta.url));
    process.env.CCR_FAKE_PEEK_FILE = PEEK8;
    writeFileSync(PEEK8, Array.from({ length: 30 }, (_, k) => `row${k}`).join("\n"));
    try {
      const { captureConsoleBottom, buildCaptureScript } = await import("../src/injector.js");
      const cap8 = await captureConsoleBottom(5555, 5);
      assert(cap8?.length === 5 && cap8[0] === "row25" && cap8[4] === "row29", "45 mac capture takes tail rows via contents");
      assert(buildCaptureScript(5555).includes("return contents of (contents of hitTab)") && buildCaptureScript(5555).includes("tty of t"), "45 mac capture script locates tab by tty (double deref for real value)");
      // W-INJECT：capture 定位落空必须显式报错（TTY-NOT-FOUND），不再静默 exit 0
      assert(buildCaptureScript(5555).includes("TTY-NOT-FOUND"), "W-INJECT capture script errors loudly on tty miss");
    } finally {
      delete process.env.CCR_TEST_PLATFORM;
      delete process.env.CCR_OSASCRIPT_CMD;
      delete process.env.CCR_FAKE_PEEK_FILE;
      if (savedCmd !== undefined) process.env.CCR_INJECT_CMD = savedCmd;
      rmSync(PEEK8, { force: true });
    }
  }

  // ⑨ 看门狗集成（真 Bridge 节拍 + 假注入器/假快照，短阈值）
  const PEEK = fileURLToPath(new URL("../data/test-peek.txt", import.meta.url));
  const T45 = fileURLToPath(new URL("../data/test-transcript.jsonl", import.meta.url));
  rmSync(T45, { force: true });
  writeFileSync(T45, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "基线45" }] } }) + "\n");
  const sid = extId("cli-10");
  const enters45 = () => fakeLog().filter((a) => a[0] === "12121" && a[1] === "").length;
  const peeks45 = () => fakeLog().filter((a) => a[0] === "12121" && a[1] === "--peek").length;
  const logs45 = () => events.filter((e) => e.type === "SESSION_LOG" && e.session_id === sid).map((e) => String((e.payload as { text: string }).text));
  await hook({ event: "UserPromptSubmit", prompt: "看门狗45", session_id: "cli-10", cli_pid: 12121, transcript_path: T45 });
  process.env.CCR_TYPE_GUARD_POLL_MS = "60";
  process.env.CCR_TYPE_GUARD_STABLE_MS = "250";
  process.env.CCR_FAKE_PEEK_FILE = PEEK;
  const settle = async () => {
    // DEV-210 随批加固：拆除本段可能挂着的 scheduleStuckFail 15s 失败定时器。a~d 各
    // 相位可在窗内真实走完 giveup/skips-giveup（tries/skips→3 跃迁）挂上定时器，其
    // 触发点（挂上+15s）按 3s 节拍相位可落进后续相位——后续相位复播同文本 MSG1 滞留
    // 夹具，定时器仍按 normKey 对上账：撤下 pending ＋ 会话流落「消息未能送达终端」
    // 失败日志，45g「宽限窗内零失败日志」的绝对零断言被陈年日志打红（本机三连跑
    // 2/3 红实锤；run-2 [submit] 轨迹：45d skips-giveup 挂钟 → 15s 后日志落地）。
    // 窗前窗后各拆一次（审查 R1-F2 补强）：相位末拍在途 guard 的 verdict/挂表可落到
    // settle 窗内任意时刻（负载下 capture 秒级）——单拆在窗头会漏掉窗内落定的挂表；
    // 窗尾二拆后仅「>5.6s 病态 capture 才出 verdict」的极端残留可漏（45g 的事件下界
    // 快照兜底）。
    const dismantle45 = () => {
      const b45s = bridge as unknown as { stuckFailTimers: Map<string, ReturnType<typeof setTimeout>> };
      const t45s = b45s.stuckFailTimers.get(sid);
      if (t45s) { clearTimeout(t45s); b45s.stuckFailTimers.delete(sid); }
    };
    dismantle45();
    mgr.setExternalPending(sid, []);
    await wait(5600); // 一个 5s 节拍看到 pending 清空 → 看门狗重置
    dismantle45();
  };
  try {
    // a. 框内只有滞留消息 → 守门通过立即补发（文案同旧版）
    mgr.setExternalStatus(sid, "WORKING", "跑");
    mgr.setExternalPending(sid, [{ text: MSG1, ts: Date.now() - 9000 }]);
    writeFileSync(PEEK, CAP_TEXT.join("\n"));
    await wait(8000);
    assert(enters45() >= 1, "45a clean box still gets compensating enter");
    assert(!logs45().some((t) => t.includes("已补发回车")), "45a enter diagnostic stays out of session stream (behavior asserted by 45a enter count)");
    assert(peeks45() > 0, "45a watchdog peeks the console before enter");
    await settle();
    // b. 框内有疑似人工输入（静止=已停手）→ 等停手窗口后补发
    const before = enters45();
    mgr.setExternalPending(sid, [{ text: MSG1, ts: Date.now() - 9000 }, { text: MSG2, ts: Date.now() - 9000 }]);
    writeFileSync(PEEK, CAP_WRAP.join("\n"));
    await wait(8000);
    assert(enters45() > before, "45b typing detected then idle → enter after wait");
    assert(!logs45().some((t) => t.includes("等停手")), "45b enter-after-wait diagnostic stays out of session stream");
    await settle();
    // c. 持续人工输入（快照内容不断变化）→ 本轮放弃、不补发
    //    假注入器 CHAOS 模式：%T% 每次快照替换为当前时间戳，确定性模拟"一直在打字"
    process.env.CCR_TYPE_GUARD_MAX_MS = "400";
    process.env.CCR_FAKE_PEEK_CHAOS = "1";
    const beforeC = enters45();
    mgr.setExternalPending(sid, [{ text: MSG1, ts: Date.now() - 9000 }]);
    writeFileSync(PEEK, ["✶ Working…", "─".repeat(40), `❯ ${MSG1}人工输入%T%`, "─".repeat(40)].join("\n"));
    await wait(8000);
    delete process.env.CCR_FAKE_PEEK_CHAOS;
    assert(enters45() === beforeC, "45c continuous typing → no enter this round");
    assert(!logs45().some((t) => t.includes("本轮暂缓补发回车")), "45c defer diagnostic stays out of session stream");
    delete process.env.CCR_TYPE_GUARD_MAX_MS;
    await settle();
    // d. 框内已无滞留消息（被人工提交/清空）→ 跳过补发
    const beforeD = enters45();
    mgr.setExternalPending(sid, [{ text: MSG1, ts: Date.now() - 9000 }]);
    writeFileSync(PEEK, CAP_EMPTY.join("\n"));
    await wait(8000);
    assert(enters45() === beforeD, "45d message gone from box → skip enter");
    // W-INJFIX（1014 注入刷屏根修）：skip 是过程性判定，从 pushExternalLog（用户时间
    // 线）降级 console 运维日志——时间线不再出现该行；skips 计数链保持（3 次 giveup
    // + 显式失败终态不受降噪影响，用 stuckWatch 账本验证仍在推进）
    assert(!logs45().some((t) => t.includes("跳过本次补发回车")), "45d skip log stays out of session stream (W-INJFIX quiet)");
    const w45d = (bridge as unknown as { stuckWatch: Map<string, { skips: number }> }).stuckWatch.get(sid);
    assert(!!w45d && w45d.skips >= 1, "45d skips ledger still advances (giveup chain intact)");
    await settle();
    // e. 快照不可用（旧注入器/编译失败/识别失败）→ 无法证明有人在打字 = 按无人输入
    //    直接补发（W-CROSSQUEUE 反转 #180 fail-closed：跨机快照恒不可用曾 3 连放弃
    //    把消息挂死——吞消息是最差结局），且不再推「暂不补发」类警告
    const beforeE = enters45();
    delete process.env.CCR_FAKE_PEEK_FILE;
    mgr.setExternalPending(sid, [{ text: MSG1, ts: Date.now() - 9000 }]);
    await wait(8000);
    assert(enters45() > beforeE, "45e capture unavailable → direct enter (no proof of typing, never swallow)");
    assert(!logs45().some((t) => t.includes("按无人输入直接补发回车")), "45e unknown diagnostic stays out of session stream (enter behavior asserted at 45e enter count)");
    assert(!logs45().some((t) => t.includes("暂不补发回车")), "45e no defer warning anymore");
    assert(!logs45().some((t) => t.includes("连续不可用")), "45e no give-up log anymore");
    // e2. given_up（模拟 tries 上限放弃）的 sweep 放行闸两面（「given_up && status!==
    //     DONE → continue」）：e2a WORKING 维持放弃＝闸 skip 面；e2b 翻空闲 DONE 放行
    //     ＝unknown+DONE 清计数自愈口（3099 行放行＋2026-10-10 空闲自愈语义保留）。
    // [w-graykeys-immunity] 前提补种：本断言的前提是「MSG1 仍在 pending 滞留」——
    // 45e 窗内看门狗可真实跑完 3 发进 giveup 终局（enter-sent 不落第 3 发日志但进
    // INJECT_LOG，enters=8 实测），随后 pending 被静默出队（45e2-diag 实证 pending=[]
    // ＋stuckWatch 被 #211 全额重置分支删除——四跑两绿两红同环境复现，与本批灰度
    // 键/引擎隔离无关的既有相位面）。此处重建夹具前提：给自愈链一条确定在场的
    // 滞留消息，不掩产品行为。
    mgr.setExternalPending(sid, [{ text: MSG1, ts: Date.now() - 9000 }]);
    // [随批修·审查 A-P2-1/B-3a＋w-stuckfail-coverage 双 set 架空修复] giveup 后事
    // 清扫＋账本对齐：
    // ① 45e 窗内 giveup 挂下的 scheduleStuckFail 15s 失败定时器不清，与自愈首拍
    //    只余秒级余量（负载下可反转，反方审查实测口径）——显式拆除；
    // ② 手植条目补 msgKey=normKey(MSG1)（A-P2-1）：缺 msgKey 时 ledgerFor 判换代
    //    即重置，given_up/tries=3 首拍失效，断言退化成普通滞留路径。296106de 补
    //    msgKey 后紧邻残留的旧 set（无 msgKey）同步序在后覆写，对齐实际仍架空
    //    （PM 收割亲勘 P2，本批删旧 set 收口）——对齐单 set 真生效后真走：
    //    放行闸→guardedStuckEnter unknown+DONE 清计数自愈口（tries 归零后 fire
    //    的特异性分支）。阈值陷阱先核（PM 预告 tries>0 走 stuckAfterMs 长窗）：本
    //    套件头 :78 CCR_STUCK_AFTER_MS=2000 顶层压缩，firstMs=min(10s,2s)=2s 与
    //    stuckAfterMs=2s 同值——补种 ts-9s 双阈值皆过，陷阱在本套件无感（生产
    //    90s 长窗形态非本套件可覆盖面，回执记边界）。
    const b45e2 = bridge as unknown as {
      stuckWatch: Map<string, { lastTry: number; tries: number; skips: number; given_up: boolean; msgKey: string }>;
      stuckFailTimers: Map<string, ReturnType<typeof setTimeout>>;
    };
    const failT45 = b45e2.stuckFailTimers.get(sid);
    if (failT45) { clearTimeout(failT45); b45e2.stuckFailTimers.delete(sid); }
    // lastTry=0 放开限速（stuckRetryMs），使 given_up 闸成为唯一拦截点（特异性）
    b45e2.stuckWatch.set(sid, { lastTry: 0, tries: 3, skips: 0, given_up: true, msgKey: normKey(MSG1) });
    // e2a（闸 skip 面·首覆盖）：WORKING＋given_up＋限速放开＋滞留超窗——除闸外全
    // 条件放行（对照 45e：同 WORKING+unknown 形态、无 given_up 即直发）。窗内零
    // 补发＋账本零推进＝闸在挡；非空泛绿：e2b 紧随同夹具仅翻 DONE 即发，证 sweep
    // 活性与夹具可行性（若 sweep 未跑/夹具死角，e2b 先红）
    mgr.setExternalStatus(sid, "WORKING", "跑");
    const beforeE2a = enters45();
    await wait(8000);
    assert(enters45() === beforeE2a, "45e2a given_up + WORKING → sweep gate skips (no enter)");
    const wE2a = b45e2.stuckWatch.get(sid);
    assert(!!wE2a && wE2a.given_up === true && wE2a.lastTry === 0 && wE2a.tries === 3, "45e2a ledger untouched (gate continue — not rate-limit, not reset)");
    // e2b（闸 pass 面）：同账本同滞留，仅翻 DONE——放行→unknown+DONE 清计数自愈
    mgr.setExternalStatus(sid, "DONE", "闲");
    const beforeE2 = enters45();
    await wait(8000);
    // [w-graykeys-immunity] 失败现场转储：本断言是「giveup 不得落 45e 窗内」的相位敏
    // 感面（四跑实证：giveup 落窗⇔此处红），红时带看门狗全量现场出门，免下次考古
    const e2 = enters45();
    if (!(e2 > beforeE2)) {
      const st45 = mgr.snapshot().find((s) => s.session_id === sid);
      const b45 = bridge as unknown as {
        stuckWatch: Map<string, unknown>;
        stuckGuarding: Set<string>;
        flushing: Set<string>;
        inputQueue: Map<string, unknown[]>;
        stuckFailTimers: Map<string, unknown>;
      };
      console.log(
        "[45e2-diag] enters=" + e2 + " state=" + JSON.stringify({
          status: st45?.status,
          cli_pid: st45?.cli_pid,
          pending: (st45?.pending_inputs ?? []).map((p) => ({ text: String(p.text).slice(0, 16), ts: p.ts })),
          stuckWatch: b45.stuckWatch.get(sid) ?? null,
          stuckGuarding: b45.stuckGuarding.has(sid),
          flushing: b45.flushing.has(sid),
          inputQueueLen: b45.inputQueue.get(sid)?.length ?? 0,
          stuckFailTimer: !!b45.stuckFailTimers.get(sid),
        }),
      );
    }
    assert(e2 > beforeE2, "45e2 given_up + DONE + unknown → self-heal direct enter");
    mgr.setExternalStatus(sid, "WORKING", "跑");
    process.env.CCR_FAKE_PEEK_FILE = PEEK;
    await settle();
    // g. scheduleStuckFail 显式失败终局（B-3c 补测——#226 更正注记：该路径全仓此前
    //    零断言）：giveup（tries→3 跃迁）挂 15s 宽限定时器，到期撤下「排队中」气泡
    //    （清 pending）＋逐条失败日志（会话事件流）；宽限中窗不误杀。15s 为产品硬
    //    编码（无 env 压缩旋钮，bridge scheduleStuckFail 的 15_000 字面量），走真
    //    时钟：中窗 8s 断「仍在 pending」，后 15s 轮询窗等终局（防负载迟到假阴）。
    //    giveup 触发用直调 fireStuckEnter（私有方法 cast，套件既有 stuckWatch/
    //    stuckFailTimers cast 同款手法）：3 发自然路径受 sweep 相位×限速窗调制，
    //    直调 tries 2→3 跃迁是确定性的，本段聚焦定时器终局本身。
    mgr.setExternalPending(sid, [{ text: MSG1, ts: Date.now() - 9000 }]);
    // （#230 互审B 订正：原注称「e2b 窗内再跑满 tries，giveup 定时器会与本段竞态清
    // pending」——该竞态不可达。e2b 走 guardedStuckEnter unknown+DONE 自愈口，每拍
    // 先清计数再发（bridge :4621 tries 归 0 → fireStuckEnter :4522 tries 恒 ≤1），
    // tries===3 跃迁（:4526）不发生、scheduleStuckFail（:4530）不会被调，15s 定时器
    // 根本挂不上。下方拆除语句保留为无害防御性清扫（同 B-3a 后事手法），非竞态所迫）
    const staleT45 = b45e2.stuckFailTimers.get(sid);
    if (staleT45) { clearTimeout(staleT45); b45e2.stuckFailTimers.delete(sid); }
    b45e2.stuckWatch.set(sid, { lastTry: Date.now(), tries: 2, skips: 0, given_up: false, msgKey: normKey(MSG1) });
    (bridge as unknown as { fireStuckEnter: (id: string, pid: number, msg?: string, texts?: string[]) => void })
      .fireStuckEnter(sid, 12121, undefined, [MSG1]);
    const wG = b45e2.stuckWatch.get(sid);
    assert(!!wG && wG.tries === 3 && wG.given_up === true, "45g giveup transition caps tries at 3 + sets given_up");
    assert(b45e2.stuckFailTimers.has(sid), "45g 15s fail timer armed on giveup");
    const pendG = () => (mgr.snapshot().find((s) => s.session_id === sid)?.pending_inputs ?? []).length;
    // 审查 R1-F2 兜底：失败日志断言只认本段挂表之后新增的事件（events 下界快照）——
    // 相位末拍病态在途 guard 漏拆的陈年定时器即使落日志，也不再把绝对零断言打红
    const evBaseG = events.length;
    const failLogsG = () => events.slice(evBaseG).filter((e) => e.type === "SESSION_LOG" && e.session_id === sid).map((e) => String((e.payload as { text: string }).text)).filter((t) => t.includes("消息未能送达终端"));
    assert(pendG() === 1, "45g precondition: one stuck pending in flight");
    await wait(8000); // 宽限中窗（8s < 15s）：不误杀（giveup+WORKING 闸 skip 面，窗内无他路干扰）
    assert(pendG() === 1, "45g grace window keeps pending bubble (no premature fail)");
    assert(failLogsG().length === 0, "45g no failure log during grace");
    await waitLog(() => pendG() === 0, 15_000); // 到期轮询：15s 到点后 15s 预算（负载迟到余量）
    assert(pendG() === 0, "45g timer expiry clears pending bubble");
    // #230 互审B：「请到终端窗口确认后重发」是 tries/skips 两型 giveup 共用的模板尾
    //（bridge :4556 `消息未能送达终端（${why}）：…——请到终端窗口确认后重发`），单断言
    // 不分辨 why——追加钉死 giveup 路径 why 短语（:4530 传入「已自动重试 3 次仍滞留
    // 输入框」；skips 型为 :4574「多次验证均未见消息进入终端」，不落此短语）。
    assert(failLogsG().length >= 1 && failLogsG().some((t) => t.includes("请到终端窗口确认后重发")) && failLogsG().some((t) => t.includes("已自动重试 3 次仍滞留输入框")), "45g per-text failure log lands in session stream (pinned to giveup why)");
    assert(!b45e2.stuckFailTimers.has(sid), "45g timer self-removes after firing");
    await settle();
    // f. CCR_TYPE_GUARD=off → 不快照直接补发
    process.env.CCR_TYPE_GUARD = "off";
    const beforeF = enters45();
    const pkF = peeks45();
    mgr.setExternalPending(sid, [{ text: MSG1, ts: Date.now() - 9000 }]);
    writeFileSync(PEEK, CAP_WRAP.join("\n")); // 有"人工输入"也不该拦
    await wait(8000);
    assert(enters45() > beforeF, "45f guard off → enter despite foreign content");
    assert(peeks45() === pkF, "45f guard off → no console peek");
    await hook({ event: "SessionEnd", session_id: "cli-10", reason: "clear" });
  } finally {
    delete process.env.CCR_TYPE_GUARD;
    delete process.env.CCR_TYPE_GUARD_POLL_MS;
    delete process.env.CCR_TYPE_GUARD_STABLE_MS;
    delete process.env.CCR_TYPE_GUARD_MAX_MS;
    delete process.env.CCR_FAKE_PEEK_FILE;
    delete process.env.CCR_FAKE_PEEK_CHAOS;
    rmSync(T45, { force: true });
    rmSync(PEEK, { force: true });
  }
}
} // ===== 段 d 止 =====

// ===== 段 e（test:bridge-e）：§46-§189——pin/liveness/compact 归档/恢复防误触/发图发文件/验收推送/resume 互斥 =====
if (seg("e")) {
// [P1③ 段首状态对齐] 46b「外部会话 pin 放行」与 47 段 /api/notify 落待确认 todo 都
// 引用 ext-cli-1——全量口径下该卡由 §2/§30 早早建立；分段跑时种一张（§30 同款
// UserPromptSubmit 自种形态，两处消费面只依赖卡存在，不依赖历史状态）。
await hook({ event: "UserPromptSubmit", prompt: "段落 e 前置会话", cli_pid: process.pid });
await wait(150);
// 46. #49 置顶会话：pin 命令往返 / 写穿 pinned-sessions.json / SNAPSHOT 带 pinned /
//     重启休眠登记（saved，不拉起）/ 按需恢复（COMMAND_RESUME_SESSION）/ 失败与重试
{
  const PIN_FILE = join(cfg.dataDir, "pinned-sessions.json");
  rmSync(PIN_FILE, { force: true });

  // 假 agent 工厂（测试缝）：不拉真 CLI。initMode 在构造时刻读取——
  // init = 20ms 后回 onInit（正常 ready）；noinit = 永不 ready（无 relay_session_id）；
  // die = 10ms 后流关闭（恢复失败路径）
  let initMode: "init" | "noinit" | "die" = "init";
  const created: { prompt: string | undefined; resume?: string; cb: AgentCallbacks }[] = [];
  const makeFakeFactory = () => (cwd: string, model: string, cb: AgentCallbacks, prompt: string | undefined, opts?: { resume?: string }): AgentLike => {
    const rec = { prompt, resume: opts?.resume, cb };
    created.push(rec);
    const mode = initMode;
    const a: AgentLike = {
      id: randomUUID(),
      startedAt: Date.now(),
      ended: false,
      sendMessage: () => {},
      allow: () => false,
      deny: () => false,
      answer: () => false,
      stop: async () => { a.ended = true; cb.onSessionEnd("stopped"); },
      setPermissionMode: async () => {},
    };
    if (mode === "init") {
      setTimeout(() => {
        if (a.ended) return;
        cb.onInit("sdk-" + a.id.slice(0, 8), model, "default");
        // 有首条消息（create/消息式 resume）才有回合；parked 恢复停在等待输入
        if (prompt !== undefined) setTimeout(() => { if (!a.ended) cb.onTurnEnd(true, "success", 12); }, 10);
      }, 20);
    } else if (mode === "noinit") {
      // 不回 init（无 relay_session_id）但回合完成 → 终态 DONE：真实世界里这是
      // "init 前被杀" 的会话（重启后会被重放标 ERROR），这里用于可删除路径
      setTimeout(() => { if (!a.ended) cb.onTurnEnd(true, "success", 8); }, 20);
    } else if (mode === "die") setTimeout(() => { if (!a.ended) { a.ended = true; cb.onSessionEnd("stream closed"); } }, 10);
    return a;
  };
  const readPinnedForTest = (p: string): string[] => {
    try { return JSON.parse(readFileSync(p, "utf-8")) as string[]; } catch { return []; }
  };
  const waitFor2 = async (fn: () => boolean, ms = 3000, every = 25): Promise<boolean> => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (fn()) return true; await wait(every); }
    return fn();
  };

  // a) 创建两个托管会话：A 正常 init；B 不 init（无 relay_session_id 的恢复拒绝路径）
  mgr.setAgentFactory(makeFakeFactory());
  const createA = send("COMMAND_CREATE", { cwd: EV_CWD, prompt: "#49 置顶会话 A" });
  const ackA = await waitAck(createA);
  assert(ackA.ok === true && typeof ackA.session_id === "string", "46a 托管会话 A 创建（工厂缝，无真 CLI）");
  const sidA = ackA.session_id!;
  assert(await waitFor2(() => events.some((e) => e.type === "SESSION_UPDATED" && e.session_id === sidA && typeof (e.payload as { relay_session_id?: string }).relay_session_id === "string")), "46a onInit 落 relay_session_id（SESSION_UPDATED 可见）");
  const sdkA = mgr.snapshot().find((s) => s.session_id === sidA)!.relay_session_id!;
  assert(!!sdkA, "46a relay_session_id 已登记");

  initMode = "noinit";
  const createB = send("COMMAND_CREATE", { cwd: EV_CWD, prompt: "#49 置顶会话 B" });
  const ackB = await waitAck(createB);
  assert(ackB.ok === true && typeof ackB.session_id === "string", "46b 托管会话 B 创建（不 init 形态）");
  const sidB = ackB.session_id!;
  initMode = "init";

  // b) pin 往返：on → 写穿文件 + 事件带 pinned；off → 文件移除 + 事件带 pinned:false
  assert((await waitAck(send("COMMAND_PIN_SESSION", { session_id: sidA, pinned: true }))).ok, "46b pin A ack ok");
  assert(
    (() => { try { return (JSON.parse(readFileSync(PIN_FILE, "utf-8")) as string[]).includes(sidA); } catch { return false; } })(),
    "46b pinned-sessions.json 写穿含 A",
  );
  assert(events.some((e) => e.type === "SESSION_UPDATED" && e.session_id === sidA && (e.payload as { pinned?: boolean }).pinned === true), "46b SESSION_UPDATED 带 pinned:true");
  // SNAPSHOT 带 pinned（新客户端全量路径）
  {
    const snapWs = new WebSocket(`ws://127.0.0.1:${cfg.port}/ws?token=${cfg.token}`);
    const snap = (await new Promise<Record<string, unknown>>((resolve) => snapWs.once("message", (d) => resolve(JSON.parse(String(d)) as Record<string, unknown>))));
    snapWs.close();
    const sessions = (snap.payload as { sessions?: { session_id: string; pinned?: boolean }[] }).sessions ?? [];
    assert(snap.type === "SNAPSHOT" && sessions.find((s) => s.session_id === sidA)?.pinned === true, "46b SNAPSHOT 会话携带 pinned");
  }
  assert((await waitAck(send("COMMAND_PIN_SESSION", { session_id: sidA, pinned: false }))).ok, "46b unpin A ack ok");
  assert(
    (() => { try { return !(JSON.parse(readFileSync(PIN_FILE, "utf-8")) as string[]).includes(sidA); } catch { return true; } })(),
    "46b unpin 后文件移除 A",
  );
  assert(events.some((e) => e.type === "SESSION_UPDATED" && e.session_id === sidA && (e.payload as { pinned?: boolean }).pinned === false), "46b SESSION_UPDATED 带 pinned:false");
  // 外部会话 pin → 放行（UIPOLISH3 件一拍板：置顶纯列表整理，CLI sid 一视同仁）——
  // 本批顺手修复预存红：旧断言「被拒」是拍板前语义，产品已翻转断言未跟（46b 曾长期基线红）
  assert((await waitAck(send("COMMAND_PIN_SESSION", { session_id: extId("cli-1"), pinned: true }))).ok === true, "46b 外部会话 pin 放行（UIPOLISH3 件一拍板口径，预存红断言对齐）");

  // ---------- 47. 停摆杜绝 R3：liveness 门（2026-10-13，test.23 第一刀） ----------
  // 僵尸流=agent 在场、ended 未翻、宿主进程已死（kill(0) ESRCH）——旧直发分支写进无人
  // 消费的死队列（1012~1013 停摆根因）。门语义：判死→自动拉活（零感）/拉不活→阻断+通知。
  {
    const zomb = mgr as unknown as { sessions: Map<string, { agent?: { ended?: boolean; childPid?: number; sendMessage?: unknown }; wd: { gaveUp: boolean }; state: { relay_session_id?: string } }> };
    const alive = mgr as unknown as { agentStreamAlive(s: never): boolean };
    // 47a 僵尸流 → 自动拉活零感（ack ok + 换流 + 复活日志/通知）
    const mA = zomb.sessions.get(sidA)!;
    const oldAgentA = mA.agent;
    assert(!!oldAgentA && !!mA.state.relay_session_id, "47a 前置：会话 A 有 agent 与 SDK 记录");
    Object.assign(oldAgentA!, { ended: false, childPid: 999_999_999 });
    assert(alive.agentStreamAlive(mA as never) === false, "47a 僵尸流判死（kill(0) ESRCH）");
    const ackZ = await waitAck(send("COMMAND_MESSAGE", { session_id: sidA, text: "R3-zombie-revive" }));
    assert(ackZ.ok === true, "47a 僵尸流投递 → 自动拉活零感（ack ok，消息随 resume 恢复投递）");
    assert(zomb.sessions.get(sidA)!.agent !== oldAgentA, "47a 走 resume 换流（未写死队列）");
    assert(events.some((e) => e.type === "SESSION_LOG" && e.session_id === sidA && String((e.payload as { text?: string }).text ?? "").includes("已自动拉起恢复投递")), "47a 复活日志落会话流（liveness-revive 可见）");

    // 47b 拉不活（无 SDK 会话记录）→ 阻断回执 + 通知（不静默排队）
    const mB = zomb.sessions.get(sidB)!;
    assert(!!mB.agent && !mB.state.relay_session_id, "47b 前置：会话 B 无 SDK 记录（noinit 形态）");
    Object.assign(mB.agent!, { ended: false, childPid: 999_999_998 });
    const ackB2 = await waitAck(send("COMMAND_MESSAGE", { session_id: sidB, text: "R3-unrevivable" }));
    assert(ackB2.ok === false && String((ackB2 as { error?: string }).error ?? "").includes("无法自动恢复"), "47b 拉不活 → 阻断回执（明确错误，不再静默排队）");
    const notifRaw = (() => { try { return readFileSync(join(cfg.dataDir, "notifications.json"), "utf-8"); } catch { return ""; } })();
    assert(notifRaw.includes("liveness-block"), "47b 阻断通知落账（stableKey=liveness-block 幂等）");
  }

  // c) 重启休眠登记：新 mgr（同 dataDir）收养历史 → applyPinned 只标 saved 不拉起
  assert((await waitAck(send("COMMAND_PIN_SESSION", { session_id: sidA, pinned: true }))).ok, "46c 重新 pin A（供重启模拟）");
  assert((await waitAck(send("COMMAND_PIN_SESSION", { session_id: sidB, pinned: true }))).ok, "46c pin B（无 sdk id 形态）");
  const replayedFor = (source: SessionManager): Map<string, { state: SessionState; logs: LogEntry[] }> => {
    const m = new Map<string, { state: SessionState; logs: LogEntry[] }>();
    for (const st of source.snapshot()) m.set(st.session_id, { state: JSON.parse(JSON.stringify(st)) as SessionState, logs: [] });
    return m;
  };
  // 先污染一个失联条目：applyPinned 应清理
  writeFileSync(PIN_FILE, JSON.stringify([...readPinnedForTest(PIN_FILE), "ghost-session-id"]));
  const bus2 = new EventBus();
  const mgr2 = new SessionManager(bus2, cfg);
  let created2 = 0;
  mgr2.setAgentFactory((cwd, model, cb, prompt, opts) => { created2++; return makeFakeFactory()(cwd, model, cb, prompt, opts); });
  mgr2.adopt(replayedFor(mgr));
  const applied = mgr2.applyPinned();
  assert(applied.saved === 2, `46c applyPinned 休眠登记 2 个置顶会话（不拉起，got ${applied.saved}）`);
  assert(created2 === 0, "46c 重启登记零 SDK 拉起（工厂未被调用）");
  const stA2 = mgr2.snapshot().find((s) => s.session_id === sidA)!;
  assert(stA2.pinned === true && stA2.saved === true, "46c 休眠卡 pinned+saved");
  assert(stA2.status === "DONE" && stA2.done_reason === "已保存（重启休眠）", "46c 休眠状态 DONE/已保存");
  // #247 W-READONLY-KILL（用户铁口径）：「历史只读」退役——historical 降为展示分组位
  //（web canCmd 退役 + COMMAND_MESSAGE 无 agent 走 resumeAgent，休眠卡发送即唤醒），
  // 不再作为操作锁断言；pinned/saved/DONE 休眠语义不变
  console.log(`  info 46c 休眠卡 historical=${stA2.historical}（展示位，非操作锁）`);
  assert(
    (() => { try { return !(JSON.parse(readFileSync(PIN_FILE, "utf-8")) as string[]).includes("ghost-session-id"); } catch { return true; } })(),
    "46c 失联条目（无会话）从清单清理",
  );

  // d) 按需恢复：RESUME A → resume 原 sdk id、不注入消息、saved/historical 清除
  const ackResume = mgr2.handleCommand({ command_id: "resume-a1", type: "COMMAND_RESUME_SESSION", payload: { session_id: sidA }, ts: Date.now() }, "test") as CommandAckPayload;
  assert(ackResume.ok === true, "46d COMMAND_RESUME_SESSION 受理");
  assert(created[created.length - 1].resume === mgr.snapshot().find((s) => s.session_id === sidA)!.relay_session_id, "46d resume 引用原 SDK 会话 id（动态取当前所属——47 段 liveness 换流后 sdk id 随流更新，断言锁初值会误红）");
  assert(created[created.length - 1].prompt === undefined, "46d 恢复不注入用户消息（parked）");
  assert(await waitFor2(() => {
    const st = mgr2.snapshot().find((s) => s.session_id === sidA);
    return st?.status === "DONE" && st?.saved === undefined && !st?.historical;
  }), "46d init 后 saved/historical 清除、停在等待输入（DONE）");
  // 已在线幂等：再 RESUME 不新建 agent
  const before2 = created2;
  assert((mgr2.handleCommand({ command_id: "resume-a2", type: "COMMAND_RESUME_SESSION", payload: { session_id: sidA }, ts: Date.now() }, "test") as CommandAckPayload).ok === true, "46d 在线会话 RESUME 幂等 ok");
  assert(created2 === before2, "46d 幂等 RESUME 不重复拉起");

  // e) 无 SDK 记录的休眠卡：RESUME 同步拒绝（ack error）
  const ackResumeB = mgr2.handleCommand({ command_id: "resume-b1", type: "COMMAND_RESUME_SESSION", payload: { session_id: sidB }, ts: Date.now() }, "test") as CommandAckPayload;
  assert(ackResumeB.ok === false && (ackResumeB.error ?? "").includes("无 SDK 会话记录"), "46e 无 relay_session_id 的休眠卡恢复被拒（可读错误）");

  // f) 恢复失败（流 pre-init 关闭）→ ERROR「恢复失败」+ saved 保留 → 换好工厂重试成功
  const bus3 = new EventBus();
  const mgr3 = new SessionManager(bus3, cfg);
  let factory3 = "die";
  mgr3.setAgentFactory((cwd, model, cb, prompt, opts) => { const f = makeFakeFactory(); initMode = factory3 as "init" | "noinit" | "die"; const a = f(cwd, model, cb, prompt, opts); initMode = "init"; return a; });
  mgr3.adopt(replayedFor(mgr));
  mgr3.applyPinned();
  assert((mgr3.handleCommand({ command_id: "resume-a3", type: "COMMAND_RESUME_SESSION", payload: { session_id: sidA }, ts: Date.now() }, "test") as CommandAckPayload).ok === true, "46f 恢复命令受理（异步成败走事件）");
  assert(await waitFor2(() => {
    const st = mgr3.snapshot().find((s) => s.session_id === sidA);
    return st?.status === "ERROR" && (st?.last_error ?? "").startsWith("恢复失败") && st?.saved === true;
  }), "46f init 前流关闭 → ERROR 恢复失败 + saved 保留（可重试）");
  factory3 = "init";
  assert((mgr3.handleCommand({ command_id: "resume-a4", type: "COMMAND_RESUME_SESSION", payload: { session_id: sidA }, ts: Date.now() }, "test") as CommandAckPayload).ok === true, "46f 重试受理");
  assert(await waitFor2(() => {
    const st = mgr3.snapshot().find((s) => s.session_id === sidA);
    return st?.status === "DONE" && st?.saved === undefined;
  }), "46f 重试恢复成功");

  // g) 休眠态 unpin：saved 摘除 + 文件移除
  assert((mgr3.handleCommand({ command_id: "unpin-a", type: "COMMAND_PIN_SESSION", payload: { session_id: sidA, pinned: false }, ts: Date.now() }, "test") as CommandAckPayload).ok === true, "46g 休眠态 unpin ack ok");
  assert(mgr3.snapshot().find((s) => s.session_id === sidA)?.saved === undefined, "46g unpin 摘除 saved（卡片回普通历史态）");

  // h) 删除置顶会话联动清单（先等 B 的假回合完成 → DONE 才可删）
  assert((await waitAck(send("COMMAND_PIN_SESSION", { session_id: sidB, pinned: true }))).ok, "46h 重 pin B（走 mgr）");
  assert(await waitFor2(() => mgr.snapshot().find((s) => s.session_id === sidB)?.status === "DONE"), "46h B 假回合完成（DONE 可删除）");
  assert((await waitAck(send("COMMAND_DELETE", { session_id: sidB }))).ok, "46h 删除 B");
  assert(
    (() => { try { return !(JSON.parse(readFileSync(PIN_FILE, "utf-8")) as string[]).includes(sidB); } catch { return true; } })(),
    "46h 删除置顶会话同步摘除清单",
  );

  mgr.setAgentFactory(null);
  rmSync(PIN_FILE, { force: true });
}

// 47. #52 插入问答通知全端化：/api/notify mode=confirm → [待确认] todo 照旧 + USER_NOTE 瞬态事件
{
  const r = await fetch(`${http}/api/notify?token=${cfg.token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "confirm", session_id: extId("cli-1"), text: "#52 通知通路测试" }),
  });
  assert(r.ok, "47 notify confirm 200");
  const note = events.find((e) => e.type === "USER_NOTE") as Envelope<"USER_NOTE", { text?: string; ts?: number }> | undefined;
  assert(!!note, "47 USER_NOTE 事件下发（ws 客户端实时收到）");
  assert(note!.payload.text === "#52 通知通路测试" && typeof note!.payload.ts === "number", "47 USER_NOTE payload {text, ts}");
  assert(note!.seq === 0, "47 USER_NOTE 为瞬态（seq:0，不占总线序号）");
  // 既有行为不回归：[待确认] todo 仍注入目标会话
  assert(
    events.some((e) => e.type === "SESSION_UPDATED" && e.session_id === extId("cli-1") && (e.payload as { todos?: { content?: string }[] }).todos?.some((t) => t.content === "[待确认] #52 通知通路测试")),
    "47 [待确认] todo 照旧注入目标会话",
  );
}

// 48. #50 compact 换代归档：CLI /compact 开新 session_id（进程不变）→ 同 cli_pid
//     新 ext 会话出现时旧身立即归档（DONE+historical+系统日志），不再双显示
//（2026-09-11 用户实测：「CC-watch-ba」+「0.4.3 memory 恢复点接力」同进程两条）
{
  const oldId = extId("cli-9");
  const newId = extId("cli-9b");
  await hook({ event: "UserPromptSubmit", prompt: "旧世代会话", session_id: "cli-9", cli_pid: 999001 });
  await wait(150);
  assert(!!mgr.getExternal(oldId), "48 old-gen session established");
  await hook({ event: "UserPromptSubmit", prompt: "压缩后新世代", session_id: "cli-9b", cli_pid: 999001 });
  await wait(200);
  const old = mgr.getExternal(oldId);
  assert(old?.status === "DONE" && old?.historical === true, "48 old-gen archived (DONE + historical)");
  const cur = mgr.getExternal(newId);
  assert(!!cur && cur.historical !== true && cur.cli_pid === 999001, "48 new-gen active with pid");
  await hook({ event: "SessionEnd", session_id: "cli-9b", reason: "clear" });
  await hook({ event: "SessionEnd", session_id: "cli-9", reason: "clear" });
}

// 49. #50 idle 归档（同 cwd 旧终端残留的通用兜底）：DONE 且超时无活动 → historical
//     沉底；hook 事件回归自动翻活。阈值 CCR_IDLE_ARCHIVE_MS 短值驱动
{
  const sid = extId("cli-11");
  await hook({ event: "UserPromptSubmit", prompt: "挂起旧终端", session_id: "cli-11", cli_pid: 999002 });
  await hook({ event: "Stop", session_id: "cli-11" });
  await wait(150);
  assert(mgr.getExternal(sid)?.status === "DONE" && mgr.getExternal(sid)?.historical !== true, "49 old terminal session DONE, not archived yet");
  process.env.CCR_IDLE_ARCHIVE_MS = "200";
  await wait(400); // 等 updated_at 距今超过短阈值（Stop 刚刷新过，立即 sweep 不会命中）
  (bridge as unknown as { sweepIdleArchive(): void }).sweepIdleArchive();
  assert(mgr.getExternal(sid)?.historical === true, "49 idle DONE archived after threshold");
  await hook({ event: "UserPromptSubmit", prompt: "回到旧终端继续", session_id: "cli-11", cli_pid: 999002 });
  await wait(150);
  assert(mgr.getExternal(sid)?.historical !== true && mgr.getExternal(sid)?.status === "WORKING", "49 hook event revives archived session");
  delete process.env.CCR_IDLE_ARCHIVE_MS;
  await hook({ event: "SessionEnd", session_id: "cli-11", reason: "clear" });
}

// 111. #111 注入后主动验证：短窗快照确认滞留即补发（先于看门狗路径）；框净（CLI 原生
//      排队）静默不动 skips；持久滞留最多验证补发 2 轮；WAITING 严禁补发。注：本套件
//      CCR_STUCK_AFTER_MS=2000 → 看门狗首窗 2s（非生产 10s），时钟断言以此为界
{
  const { writeFileSync, rmSync: rm111 } = await import("node:fs");
  const T = fileURLToPath(new URL("../data/test-transcript.jsonl", import.meta.url));
  rm111(T, { force: true });
  writeFileSync(T, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "基线111" }] } }) + "\n");
  const PEEK = fileURLToPath(new URL("../data/test-peek-111.txt", import.meta.url));
  const B = "─".repeat(40);
  const sid = extId("cli-12");
  const PID = "999003";
  const enters111 = () => fakeLog().filter((a) => a[0] === PID && a[1] === "").length;
  const sysLogFrom = (kw: string, since: number) =>
    events.slice(since).some((e) => e.type === "SESSION_LOG" && (e.payload as { kind?: string }).kind === "system" && String((e.payload as { text: string }).text).includes(kw));
  await hook({ event: "UserPromptSubmit", prompt: "验证回合111", session_id: "cli-12", cli_pid: 999003, transcript_path: T });
  // 快时钟：验证 600ms 一轮
  process.env.CCR_VERIFY_MS = "600";
  process.env.CCR_FAKE_PEEK_FILE = PEEK;

  // ① 滞留（框内只有我们的消息）→ 主动验证立即补发，先于看门狗最早可能触达（2s）。
  //    时钟界含 fake-injector spawn 抖动余量（高负载秒级，见文件头注）
  writeFileSync(PEEK, ["✶ Working…", B, "❯ 验证滞留甲", B, "  ⏵⏵ bypass permissions on"].join("\n"));
  const t0 = Date.now();
  const v1 = send("COMMAND_EXT_INPUT", { session_id: sid, text: "验证滞留甲" });
  assert((await waitAck(v1)).ok, "111 EXT_INPUT acked (WORKING direct inject)");
  await waitLog(() => enters111() >= 1, 5000);
  assert(enters111() >= 1, "111 stuck text compensated by fast verify");
  assert(Date.now() - t0 < 2500, `111 verify compensation is fast (${Date.now() - t0}ms < 2500ms, watchdog earliest 2s+phase)`);
  // W-INJECT P0：补偿诊断降级本地日志（[submit] 前缀）——流内断言翻为零诊断
  await wait(700);
  assert(!events.some((e) => e.type === "SESSION_LOG" && String((e.payload as { text: string }).text).includes("#111 主动验证")), "111 verify compensation diagnostic stays out of session stream");
  // 持久滞留（不晋升、框不净空）→ 验证 2 轮是 #111 本体、时钟确定；第 3 发（看门狗，
  // 共享 tries 计数）直接调 sweep 消 5s 节拍相位（49 段先例），3 次后 given_up 停手
  await waitLog(() => enters111() >= 2, 5000);
  await wait(1700); // 过看门狗 1.5s 限速（自第 2 发 lastTry 起）
  (bridge as unknown as { sweepStuckInputs(): void }).sweepStuckInputs();
  await waitLog(() => enters111() >= 3, 4000);
  await wait(2500);
  assert(enters111() === 3, `111 persistent stuck caps at 3 compensations (got ${enters111()})`);
  const entersAfterCap = enters111();

  // ② 框净（CLI 已原生排队）→ 不补发、不动 skips（后续滞留仍可补发，证明计数未被污染）
  writeFileSync(PEEK, [B, "❯", B, "  ⏵⏵ bypass permissions on"].join("\n"));
  const v2 = send("COMMAND_EXT_INPUT", { session_id: sid, text: "验证排队乙" });
  assert((await waitAck(v2)).ok, "111 queued msg acked");
  await wait(2200); // 覆盖验证 + 1 轮潜在重试的窗口
  assert(enters111() === entersAfterCap, "111 natively-queued (clean box) never compensated");
  //（skip 计数不动不再以日志断言：看门狗对未晋升旧条目也会发同款 skip 日志，文本无法
  //  区分来源；③段补偿成功本身即 skips 未被毒化的行为证明）

  // ③ 晋升后看门狗重置：新一条滞留消息仍走快路径。W-INJECT P0 双保险下改纯行为断言：
  // 晋升复位 + 按消息账本（新文本=新 key）任一生效，新消息的补发回车都必达（tries≤3）；
  // 无任一复位时 tries≥4 静默跳过=enter 不增。诊断日志已降级本地，流内零断言
  await hook({ event: "UserPromptSubmit", prompt: "验证滞留甲", session_id: "cli-12", transcript_path: T });
  await wait(200);
  assert(!(mgr.getExternal(sid)?.pending_inputs ?? []).some((p) => p.text === "验证滞留甲"), "111 stuck msg promoted");
  writeFileSync(PEEK, ["✶ Working…", B, "❯ 验证滞留丙", B, "  ⏵⏵ bypass permissions on"].join("\n"));
  const v3 = send("COMMAND_EXT_INPUT", { session_id: sid, text: "验证滞留丙" });
  assert((await waitAck(v3)).ok, "111 third msg acked");
  await waitLog(() => enters111() >= entersAfterCap + 1, 6000);
  assert(enters111() >= entersAfterCap + 1, "111 post-promotion stuck still gets fast verify (watchdog reset)");

  // ④ WAITING（权限弹窗/审批挂起）→ 主动验证严禁补发（回车会误触弹窗）。
  //    验证窗拉到 1500ms 给注入→翻态留余量
  process.env.CCR_VERIFY_MS = "1500";
  writeFileSync(PEEK, ["✶ Working…", B, "❯ 验证滞留丁", B, "  ⏵⏵ bypass permissions on"].join("\n"));
  const sid4 = extId("cli-13");
  await hook({ event: "UserPromptSubmit", prompt: "验证回合111d", session_id: "cli-13", cli_pid: 999004, transcript_path: T });
  const v4 = send("COMMAND_EXT_INPUT", { session_id: sid4, text: "验证滞留丁" });
  assert((await waitAck(v4)).ok, "111 WAITING-case msg acked");
  await waitLog(() => fakeLog().some((a) => a[0] === "999004" && a[1] === "验证滞留丁"), 4000);
  mgr.setExternalStatus(sid4, "WAITING", "权限确认");
  await wait(2600); // 覆盖 1500ms 验证窗 + 快照在途余量
  assert(!fakeLog().some((a) => a[0] === "999004" && a[1] === ""), "111 no enter while WAITING (verify guard)");
  await hook({ event: "SessionEnd", session_id: "cli-13", reason: "clear" });

  await hook({ event: "SessionEnd", session_id: "cli-12", reason: "clear" });
  delete process.env.CCR_VERIFY_MS;
  delete process.env.CCR_FAKE_PEEK_FILE;
  rm111(T, { force: true });
  rm111(PEEK, { force: true });
}

// 111b. DEV-225（DEV-210 审查 P3-1）：scheduleSubmitEnter 两处重挂环封顶——
//       guarding-conflict（守门在途 250ms 重走）与 aborted-defer（flushing/队列在途型
//       abort 等瞬态）均以未递增 round 自挂，异常挂死（守门永在途/abort 条件永真）下
//       无限自旋。修法对齐 probe 先例（injectProbeRearms 20 次封顶交回看门狗）。
//       白盒直调 scheduleSubmitEnter（45g fireStuckEnter 直调同款手法）钉四面：
//       ① 守门永在途 → 恰 20 次重挂后封顶停手（log 一笔 rearm cap，环静止）；
//       ② aborted 永真（flushing 常驻）与 ① 消耗同一本共享账（预植 18 → 2 次即顶）；
//       ③ 晋升（resetStuckWatch）清账——账本是「一次滞留 episode」的预算非终身配额；
//       ④ 会话清场（forget）回收键位（16b 零 delete 泄漏纪律）。
//       skip-absent 二捕（round 0→1 一次性收口）不经账本——本段不触发该路径。
{
  const T = fileURLToPath(new URL("../data/test-transcript.jsonl", import.meta.url));
  writeFileSync(T, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "基线111b" }] } }) + "\n");
  const sidA = extId("cli-25");
  const PID_A = 999025;
  const MSG_A = "封顶重挂甲";
  await hook({ event: "UserPromptSubmit", prompt: "封顶回合111b", session_id: "cli-25", cli_pid: PID_A, transcript_path: T });
  mgr.setExternalStatus(sidA, "WORKING", "跑");
  mgr.setExternalPending(sidA, [{ text: MSG_A, ts: Date.now() }]);
  const b111b = bridge as unknown as {
    stuckGuarding: Set<string>;
    flushing: Set<string>;
    submitEnterTimers: Map<string, ReturnType<typeof setTimeout>>;
    submitEnterRearms: Map<string, number>;
    scheduleSubmitEnter(id: string, pid: number, text: string, sentAt: number, round?: number): void;
  };
  // [submit] 运维日志不入会话流（W-INJECT P0 口径），行为断言走本地 console 计数
  const spyCounts = new Map<string, number>();
  const origLog = console.log.bind(console);
  const countLog = (kw: string) => spyCounts.get(kw) ?? 0;
  const KW = ["guarding-conflict, re-arm", "aborted-defer, re-arm", "rearm cap hit"];
  console.log = (...a: unknown[]) => {
    const s = a.map(String).join(" ");
    for (const kw of KW) if (s.includes(kw)) spyCounts.set(kw, countLog(kw) + 1);
    origLog(...a);
  };
  try {
    // ① 守门永在途（挂死形态：stuckGuarding 常驻无人清；看门狗 sweep :4522 同位让路）
    b111b.stuckGuarding.add(sidA);
    b111b.scheduleSubmitEnter(sidA, PID_A, MSG_A, Date.now());
    await waitLog(() => countLog("guarding-conflict, re-arm") >= 20, 20_000);
    await waitLog(() => countLog("rearm cap hit") >= 1, 4000);
    assert(countLog("guarding-conflict, re-arm") === 20 && countLog("rearm cap hit") === 1,
      `111b guarding-conflict caps at 20 re-arms then hands to watchdog (rearms=${countLog("guarding-conflict, re-arm")}, cap=${countLog("rearm cap hit")})`);
    assert(b111b.submitEnterRearms.get(sidA) === 20, "111b ledger holds the cap value (20)");
    assert(!b111b.submitEnterTimers.has(sidA), "111b timer chain stops after cap (no orphan timer)");
    const settleA = countLog("guarding-conflict, re-arm");
    await wait(1200); // >3 个重挂节拍：封顶后必须静止（无封顶则此处持续增长）
    assert(countLog("guarding-conflict, re-arm") === settleA, "111b no further re-arm after cap (spin bounded)");
    // ③ 晋升清账：封顶是 episode 预算非终身配额——下一条消息重新享受完整预算
    await hook({ event: "UserPromptSubmit", prompt: MSG_A, session_id: "cli-25", transcript_path: T });
    assert(!(mgr.getExternal(sidA)?.pending_inputs ?? []).some((p) => p.text === MSG_A), "111b stuck msg promoted");
    assert(!b111b.submitEnterRearms.has(sidA), "111b promotion clears rearm ledger (resetStuckWatch)");
    b111b.stuckGuarding.delete(sidA); // 拆挂死前提
    // ② aborted 永真（flushing 常驻）：与 ① 共享同一本账——预植 18，2 次重挂即顶。
    //    断言容忍偶发被看门狗 sweep 插队借走一拍（guarding-conflict 分支同账消耗），
    //    只钉总数封顶；纯 aborted-defer 路径单独 ≥1 证路径本身在走
    const sidB = extId("cli-26");
    const PID_B = 999026;
    const MSG_B = "封顶重挂乙";
    await hook({ event: "UserPromptSubmit", prompt: "封顶回合111c", session_id: "cli-26", cli_pid: PID_B, transcript_path: T });
    mgr.setExternalStatus(sidB, "WORKING", "跑");
    mgr.setExternalPending(sidB, [{ text: MSG_B, ts: Date.now() }]);
    b111b.submitEnterRearms.set(sidB, 18); // 预植：aborted-defer 消耗的必须是同一本共享账
    b111b.flushing.add(sidB);
    b111b.scheduleSubmitEnter(sidB, PID_B, MSG_B, Date.now());
    await waitLog(() => b111b.submitEnterRearms.get(sidB) === 20 && countLog("rearm cap hit") >= 2, 15_000);
    assert(b111b.submitEnterRearms.get(sidB) === 20 && !b111b.submitEnterTimers.has(sidB),
      `111b aborted-defer shares the ledger (preseeded 18 → caps at 20, aborted re-arms=${countLog("aborted-defer, re-arm")})`);
    assert(countLog("aborted-defer, re-arm") >= 1, "111b aborted-defer path itself exercised");
    b111b.flushing.delete(sidB); // 拆挂死前提
    // ④ 会话清场回收键位（16b 纪律）
    b111b.submitEnterRearms.set(sidA, 3);
    await hook({ event: "SessionEnd", session_id: "cli-25", reason: "clear" });
    assert(!b111b.submitEnterRearms.has(sidA), "111b session teardown reclaims rearm ledger");
    await hook({ event: "SessionEnd", session_id: "cli-26", reason: "clear" });
  } finally {
    console.log = origLog;
    rmSync(T, { force: true });
  }
}

// 46. 状态收口（Mac 接管）：异常断开 → 卡片保留可恢复（进程存活硬信号，不受
//     updated_at 投毒）；主动关闭（SessionEnd）→ 卡片同步清除；disconnected 会话
//     发消息 → 服务端新终端标签 claude --resume 恢复（权限模式镜像原始启动参数）
{
  const { spawn } = await import("node:child_process");
  const appleLog = () => fakeLog().filter((a) => a[0] === "-e").map((a) => String(a[1]));

  // ① 死 pid + 无 SessionEnd → disconnected（卡片保留）。cliHostAlive 是真探测，不吃假注入器逃生门
  const dead = spawn(process.execPath, ["-e", "process.exit(0)"]);
  await new Promise<void>((r) => dead.once("exit", () => r()));
  await hook({ event: "UserPromptSubmit", session_id: "cli-46", prompt: "僵尸会话", cli_pid: dead.pid, cwd: EV_CWD, permission_mode: "bypassPermissions" }); // [bcr 件①] #220 互审B 门邻字面量清池：原 "/tmp"（无尾斜杠）恰不命中 isSandboxCwd 的 /^\/(private\/)?tmp\//——靠正则尾斜杠差异漏网未归一，判定门一收紧即静默吞事件；EV_CWD 假路径彻底免疫
  await wait(150);
  assert(mgr.snapshot().find((s) => s.session_id === extId("cli-46"))?.status === "WORKING", "46 zombie starts WORKING");
  process.env.CCR_DEAD_SWEEP = "1";
  (bridge as unknown as { sweepWorkingIdle(): void }).sweepWorkingIdle();
  process.env.CCR_DEAD_SWEEP = "0";
  const z46 = mgr.snapshot().find((s) => s.session_id === extId("cli-46"));
  assert(!!z46, "46 card kept after abnormal death");
  assert(z46?.status === "DONE" && z46?.done_reason === "disconnected", "46 dead pid → done_reason=disconnected");
  assert((z46?.permission_mode as string | undefined) === "bypassPermissions", "46 permission mode captured for resume mirror");

  // ② disconnected 会话发消息 → claude --resume（原 cwd + 权限模式镜像）+ pending 回显
  process.env.CCR_TEST_PLATFORM = "darwin";
  process.env.CCR_OSASCRIPT_CMD = fileURLToPath(new URL("./fake-injector.mjs", import.meta.url));
  const r46 = send("COMMAND_EXT_INPUT", { session_id: extId("cli-46"), text: "恢复一下" });
  assert((await waitAck(r46)).ok, "46 resume EXT_INPUT acked");
  await wait(150);
  const sc46 = appleLog().find((x) => x.includes("claude --resume"));
  assert(!!sc46, "46 resume spawns claude --resume in new Terminal tab");
  assert(sc46!.includes(`cd '${EV_CWD}' &&`), "46 resume cds to original cwd");
  assert(sc46!.includes("--permission-mode 'bypassPermissions'"), "46 resume mirrors permission mode");
  assert((mgr.snapshot().find((s) => s.session_id === extId("cli-46"))?.pending_inputs ?? []).some((p) => p.text === "恢复一下"), "46 resume msg echoed in pending");

  // ③ 主动关闭（SessionEnd）→ 卡片同步清除 + SESSION_DELETED 广播（区别于异常断开保留）
  await hook({ event: "UserPromptSubmit", session_id: "cli-46b", prompt: "主动退出", cli_pid: process.pid });
  await wait(150);
  await hook({ event: "SessionEnd", session_id: "cli-46b", reason: "clear" });
  await wait(150);
  assert(!mgr.snapshot().some((s) => s.session_id === extId("cli-46b")), "46 SessionEnd removes card (voluntary close)");
  assert(events.some((e) => e.type === "SESSION_DELETED" && (e.payload as { session_id?: string }).session_id === extId("cli-46b")), "46 SessionEnd broadcasts SESSION_DELETED");

  delete process.env.CCR_TEST_PLATFORM;
  delete process.env.CCR_OSASCRIPT_CMD;
}

// 50. 恢复误触发防护与闭环（2026-09-18 公司机报障）：CLI 存活不走恢复、死 pid 恢复带
//     原因留痕、恢复窗口内看门狗让位、闭环未上线解锁重试、状态瞬翻不清看门狗计数
{
  const { spawn } = await import("node:child_process");
  const appleLog = () => fakeLog().filter((a) => a[0] === "-e").map((a) => String(a[1]));
  const logsOf = (sid: string) => events.filter((e) => e.type === "SESSION_LOG" && e.session_id === extId(sid)).map((e) => String((e.payload as { text: string }).text));

  // ① DONE + CLI 存活（本测试进程）→ 走正常注入，绝不开恢复新窗
  // [bcr2 件①] (c) EV_CWD 化：原 "/tmp"（无尾斜杠）恰不命中 isSandboxCwd 尾斜杠正则＝门邻漏网形（#238 互审B 补册）。
  // 零依赖实证：本段断言全 pid 基（"50 alive CLI gets direct inject" 查 fakeLog[process.pid]、"never goes resume
  // path" 查日志文本），直注 argv 不带 cwd（injector.ts 的 cd 合成仅在 resumeSession），cwd 仅落卡元数据
  await hook({ event: "UserPromptSubmit", session_id: "cli-50a", prompt: "存活会话回合", cli_pid: process.pid, cwd: EV_CWD });
  mgr.setExternalStatus(extId("cli-50a"), "DONE", "完成");
  const a50 = send("COMMAND_EXT_INPUT", { session_id: extId("cli-50a"), text: "还活着别恢复" });
  assert((await waitAck(a50)).ok, "50 alive-DONE EXT_INPUT acked");
  await wait(400);
  assert(!logsOf("cli-50a").some((t) => t.includes("恢复会话中")), "50 alive CLI never goes resume path");
  assert(fakeLog().some((a) => a[0] === String(process.pid) && String(a[1]).includes("还活着别恢复")), "50 alive CLI gets direct inject");
  mgr.setExternalPending(extId("cli-50a"), []); // 清 pending 防看门狗后续介入
  await hook({ event: "SessionEnd", session_id: "cli-50a", reason: "clear" });

  // ② DONE + 死 pid → 恢复，且日志带触发原因（此前此分支零留痕，排障全靠猜）
  //（闭环窗 env 先设：b50 的 spawn 会立刻读它起回查 timer）
  const dead = spawn(process.execPath, ["-e", "process.exit(0)"]);
  await new Promise<void>((r) => dead.once("exit", () => r()));
  process.env.CCR_TEST_PLATFORM = "darwin";
  process.env.CCR_OSASCRIPT_CMD = fileURLToPath(new URL("./fake-injector.mjs", import.meta.url));
  process.env.CCR_RESUME_VERIFY_MS = "1200";
  // [bcr2 件②] (c) EV_CWD 化：恢复路径 resumeSession 合成 `cd '<cwd>' && claude --resume …` 进 osascript 文本，
  // 但断言 appleLog().includes("claude --resume") 是子串形态（非 cd 前缀精确匹配），EV_CWD 等价不破
  await hook({ event: "UserPromptSubmit", session_id: "cli-50b", prompt: "死定位会话", cli_pid: dead.pid, cwd: EV_CWD });
  mgr.setExternalStatus(extId("cli-50b"), "DONE", "完成");
  const b50 = send("COMMAND_EXT_INPUT", { session_id: extId("cli-50b"), text: "恢复带原因" });
  assert((await waitAck(b50)).ok, "50 dead-DONE EXT_INPUT acked");
  await wait(400);
  assert(logsOf("cli-50b").some((t) => t.includes("恢复会话中") && t.includes("原因：进程") && t.includes("二次探测")), "50 resume log carries reason");
  assert(appleLog().some((x) => x.includes("claude --resume")), "50 resume spawns claude --resume");
  assert((mgr.snapshot().find((s) => s.session_id === extId("cli-50b"))?.pending_inputs ?? []).some((p) => p.text === "恢复带原因"), "50 resume msg echoed in pending");

  // ③ 恢复闭环：窗口内消息只排队不重开；到期未晋升 → 「未上线」留痕 + 解锁重试
  const c50 = send("COMMAND_EXT_INPUT", { session_id: extId("cli-50b"), text: "闭环期间这条只排队" });
  assert((await waitAck(c50)).ok, "50 in-window EXT_INPUT acked");
  assert(logsOf("cli-50b").some((t) => t.includes("恢复进行中，消息已排队")), "50 in-window msg queues without new spawn");
  await wait(1600);
  assert(logsOf("cli-50b").some((t) => t.includes("未上线")), "50 closure detects no-show and logs");
  const spawnCountBefore = logsOf("cli-50b").filter((t) => t.includes("恢复会话中")).length;
  const d50 = send("COMMAND_EXT_INPUT", { session_id: extId("cli-50b"), text: "解锁后重试恢复" });
  assert((await waitAck(d50)).ok, "50 post-closure EXT_INPUT acked");
  await wait(400);
  assert(logsOf("cli-50b").filter((t) => t.includes("恢复会话中")).length === spawnCountBefore + 1, "50 closure unlocks retry (new spawn)");

  // ④ 恢复窗口期内：滞留看门狗持袖旁观（补回车只会打进旧 CLI 空输入框）；窗口过期恢复补发
  // 同 29/39 段：#180 后窗口过期补发需守门放行，提供"框内只有滞留消息"的干净快照
  const PEEK50 = fileURLToPath(new URL("../data/test-peek-50.txt", import.meta.url));
  process.env.CCR_FAKE_PEEK_FILE = PEEK50;
  writeFileSync(PEEK50, ["✶ Working…", "─".repeat(40), "❯ 恢复带原因", "─".repeat(40), "  ⏵⏵ bypass permissions on"].join("\n"));
  const enters50 = () => fakeLog().filter((a) => a[0] === String(dead.pid) && a[1] === "").length;
  // 基线化（#80/#84 CI flaky 根治）：③ 的 wait(1600) 与 2s 滞留阈值恰在同一时刻（S0+2000）
  // 到期，而闭环 timer（1200ms）已删恢复窗口、d50 重开窗口要等 wait 醒来——这个间隙里
  // 「窗口已删 + 阈值已到」，3s 相位随机的自动看门狗轮询合法补发一次回车是设计语义
  // （窗口过期看门狗接管）；慢 runner 上 wait 超睡会把间隙拉宽成必中。④ 要断言的是
  // 「恢复窗口内的 sweep 让位」而非「本会话从未补发」：先等 ③ 期间在途异步落盘追平、
  // 取基线按增量断言（原绝对 ===0 同步读看不见本次 sweep 的异步输出，只能被 ③④ 间
  // 的合法补发打挂——两头都修）
  await wait(400);
  const enters50base = enters50();
  mgr.setExternalPending(extId("cli-50b"), [{ text: "恢复带原因", ts: Date.now() - 9000 }]);
  (bridge as unknown as { sweepStuckInputs(): void }).sweepStuckInputs();
  await wait(800); // 手动 sweep 若误补发，异步落盘 ~100-300ms：给足观察窗（原同步读恒 0 测不出）
  assert(enters50() === enters50base, "50 watchdog defers during resume window");
  process.env.CCR_RESUME_WINDOW_MS = "800";
  await wait(1000);
  (bridge as unknown as { sweepStuckInputs(): void }).sweepStuckInputs();
  // 补发走防抢发守门（异步快照）+ 假注入器子进程落盘也是异步，同步读必为 0
  //（29 段同款坑）——轮询等日志
  await waitLog(() => enters50() >= 1, 5000);
  assert(enters50() >= 1, "50 watchdog resumes after window expiry");
  delete process.env.CCR_RESUME_WINDOW_MS;
  delete process.env.CCR_RESUME_VERIFY_MS;

  // ⑤ 状态瞬翻（WAITING↔WORKING）不清看门狗计数：given_up 粘滞，不再无限补发刷日志
  const enters50c = () => fakeLog().filter((a) => a[0] === "5077" && a[1] === "").length;
  // [bcr2 件③] (c) EV_CWD 化：断言 enters50c() 按魔数 pid "5077" 计 fakeLog 回车数，cwd 零触点
  await hook({ event: "UserPromptSubmit", session_id: "cli-50c", prompt: "粘滞计数回合", cli_pid: 5077, cwd: EV_CWD });
  // 快照换成本段滞留消息（PEEK 文件全局共享，内容随阶段改写）
  writeFileSync(PEEK50, ["✶ Working…", "─".repeat(40), "❯ 粘滞的滞留消息", "─".repeat(40), "  ⏵⏵ bypass permissions on"].join("\n"));
  mgr.setExternalPending(extId("cli-50c"), [{ text: "粘滞的滞留消息", ts: Date.now() - 9000 }]);
  // 等第 3 发留痕而非固定 9s（#84 CI flaky 根治，4/5 复发口径「got 2」）：3s 拍相位
  // 偏晚 + 守门链/注入器子进程落盘慢（CI 高负载秒级）时，第 3 发落在 9s 窗外或其
  // 落盘未追平，wait 醒来同步读必少 1。tries===3 跃迁在 relay 进程内同步写 mgr 日志
  // （「暂停自动补发」），先等它（15s 兜底：首拍相位 3s + 两拍 6s×慢机放大 + 链路
  // 余量）再等 fakeLog 追平；「恰好 3 次」上界由 given_up 门槛（第 3 发同拍同步
  // 置位）+ 后续 flicker 断言的 6000ms 窗（> 一个 3s 拍周期）兜底，等法不弱化断言
  await wait(15_000); // W-INJECT：give-up 诊断已降级本地日志，等窗口过后查行为面（不再补发）
  await waitLog(() => enters50c() >= 3, 5000);
  const fired = enters50c();
  assert(fired === 3, `50 sticky tries exactly three (got ${fired})`);
  mgr.setExternalStatus(extId("cli-50c"), "WAITING", "权限确认");
  await wait(2000);
  mgr.setExternalStatus(extId("cli-50c"), "WORKING", "又跑");
  mgr.setExternalPending(extId("cli-50c"), [{ text: "粘滞的滞留消息", ts: Date.now() - 9000 }]);
  await wait(6000);
  assert(enters50c() === fired, "50 status flicker does not reset give-up");
  assert(!logsOf("cli-50c").some((t) => t.includes("暂停自动补发")), "50 give-up diagnostic stays out of session stream");
  await hook({ event: "SessionEnd", session_id: "cli-50c", reason: "clear" });
  await hook({ event: "SessionEnd", session_id: "cli-50b", reason: "clear" });
  delete process.env.CCR_TEST_PLATFORM;
  delete process.env.CCR_OSASCRIPT_CMD;
  delete process.env.CCR_FAKE_PEEK_FILE;
  rmSync(PEEK50, { force: true });
}

// 54. 外部会话发图（路线 A 落盘+指令）：base64 落 <dataDir>/../tmp（魔数嗅探扩展名）、
//     注入文合成「正文 + 路径查看指令」、pending 回显短文本、空正文合成纯查看指令
{
  const { readdirSync } = await import("node:fs");
  const TMPIMG = join(cfg.dataDir, "..", "tmp");
  rmSync(TMPIMG, { recursive: true, force: true });
  const sid54 = extId("cli-54");
  // [bcr2 件④] (c) EV_CWD 化——位置参数形态（前批按 `cwd: "/tmp"` 字样 grep 漏册的本体）：
  // 断言全在落盘目录（cfg.dataDir 派生）/注入文（pid 5477 基）/pending 回显；卡 cwd 消费面
  // reconcilePidsFromCwd 无「cwd==该值」的活 claude 进程可配（54/62/144/157 卡同 cwd 分组
  // 歧义整组不配，两值同构），locateTranscriptByCwd 被 CCR_NO_TERM_LINE=1 关停
  mgr.ensureExternal(sid54, EV_CWD, "图片链路测试", "cli-54");
  mgr.setExternalCliPid(sid54, 5477);
  mgr.setExternalStatus(sid54, "WORKING", "测试中"); // WORKING：DONE+死 pid 会走 resume 分支绕开注入
  // 最小合法 PNG 头（魔数 89 50 4E 47 …）——扩展名嗅探靠它判 .png
  const pngB64 = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000000d4944415478da63fccf00f60300030301003b9d40e20000000049454e44ae426082",
    "hex",
  ).toString("base64");
  const r54 = bridge.extInput(sid54, "看下这张图", [pngB64]);
  assert(r54.ok, "54 extInput with image ok");
  const files54 = readdirSync(TMPIMG).filter((f) => f.startsWith("img-"));
  assert(files54.length === 1 && files54[0].endsWith(".png"), "54 image saved to tmp dir with sniffed ext");
  await waitLog(() => fakeLog().some((a) => a[0] === "5477" && String(a[1]).includes("请用 Read 工具查看")), 5000);
  const inj54 = fakeLog().find((a) => a[0] === "5477" && String(a[1]).includes("请用 Read 工具查看"));
  assert(!!inj54 && String(inj54[1]).startsWith("看下这张图"), "54 injected body keeps original text");
  assert(!!inj54 && String(inj54[1]).includes(files54[0]), "54 injected body names saved path");
  const st54 = mgr.getExternal(sid54)!;
  assert(st54.pending_inputs?.at(-1)?.text === "看下这张图 [图片×1]", "54 pending echo short text");
  // 空正文 + 图：body 退化为纯查看指令（回显同款短文本）
  const r54b = bridge.extInput(sid54, "", [pngB64]);
  assert(r54b.ok, "54 image-only message ok");
  assert(readdirSync(TMPIMG).filter((f) => f.startsWith("img-")).length === 2, "54 second image saved");
  await waitLog(() => fakeLog().some((a) => a[0] === "5477" && String(a[1]).startsWith("请用 Read 工具查看图片")), 5000);
  assert(true, "54 image-only body starts with Read instruction");
  assert(mgr.getExternal(sid54)!.pending_inputs?.at(-1)?.text === "[图片×1]", "54 image-only echo");

  // ── 54b 双文本对账回归（2026-09-19 用户实测事故）：带图消息 pending 回显（echo）与
  //     注入全文（body）分离后，晋升/看门狗/防抢发守门全部以 body 对账；客户端可见面
  //     （气泡 text、时间线 user_message、注入/排队系统日志）一律不暴露临时路径
  {
    const { extractInputBox, anyKnownPresent } = await import("../src/type-guard.js");
    const pend54 = mgr.getExternal(sid54)!.pending_inputs!.at(-1)!;
    assert(pend54.text === "[图片×1]" && typeof pend54.body === "string" && pend54.body.startsWith("请用 Read 工具查看图片"), "54b pending carries body alongside echo");
    const sys54 = events.filter((e) => e.type === "SESSION_LOG" && e.session_id === sid54 && (e.payload as { kind?: string }).kind === "system").map((e) => String((e.payload as { text: string }).text));
    assert(!sys54.some((t) => t.includes("已注入终端")), "54b inject receipt log removed（W-INJECT 令：过程提示全删，回显走 pending_inputs）");
    assert(!sys54.some((t) => t.includes("img-")), "54b no tmp path in client-visible system logs");
    // ① 晋升：CLI 提交的 UPS prompt 是注入全文（含路径）→ pending 清空 + 时间线记短回显
    await hook({ event: "UserPromptSubmit", prompt: pend54.body, session_id: "cli-54", cli_pid: 5477 });
    await wait(200);
    assert(!(mgr.getExternal(sid54)?.pending_inputs ?? []).some((p) => p.text === "[图片×1]"), "54b UPS with full body promotes image pending");
    const um54 = events.filter((e) => e.type === "SESSION_LOG" && e.session_id === sid54 && (e.payload as { kind?: string }).kind === "user_message").map((e) => String((e.payload as { text: string }).text));
    assert(um54.some((t) => t === "[图片×1]"), "54b promoted image msg logged as echo");
    assert(!um54.some((t) => t.includes("img-")), "54b user_message hides tmp path");
    // ② 看门狗（事故主体）：pending 回显滞留、CLI 输入框里是注入全文（折行）→ 守门以
    //    body 判「框内有我们的消息」→ 补发回车。旧口径（known=echo）必 skip-absent，
    //    3 次后 given_up，消息滞留输入框一分钟以上（活体取证：anyKnownPresent(box,[echo])
    //    =false / [body]=true，2026-09-19 pid 46673 实测）
    const bodyStr = pend54.body!;
    const B54 = "─".repeat(60);
    const wrap = (s: string, n: number) => Array.from({ length: Math.ceil(s.length / n) }, (_, i) => "  " + s.slice(i * n, (i + 1) * n));
    const boxRows54 = [B54, "❯", ...wrap(bodyStr, 40), B54, "  ⏵⏵ bypass permissions on"];
    const box54 = extractInputBox(boxRows54)!;
    assert(!anyKnownPresent(box54, [pend54.text]), "54b echo alone cannot match injected body in box (the pit)");
    assert(anyKnownPresent(box54, [bodyStr]), "54b body matches wrapped box");
    const PEEK54 = fileURLToPath(new URL("../data/test-peek-54.txt", import.meta.url));
    process.env.CCR_TEST_PLATFORM = "darwin";
    process.env.CCR_OSASCRIPT_CMD = fileURLToPath(new URL("./fake-injector.mjs", import.meta.url));
    process.env.CCR_FAKE_PEEK_FILE = PEEK54;
    writeFileSync(PEEK54, boxRows54.join("\n"));
    try {
      const enters54 = () => fakeLog().filter((a) => a[0] === "5477" && a[1] === "").length;
      const before54 = enters54();
      mgr.setExternalPending(sid54, [{ text: pend54.text, ts: Date.now() - 9000, body: bodyStr }]);
      (bridge as unknown as { sweepStuckInputs(): void }).sweepStuckInputs();
      await waitLog(() => enters54() > before54, 5000);
      assert(enters54() > before54, "54b watchdog compensates stuck image msg (body-matched, not skip-absent)");
      const logs54b = events.filter((e) => e.type === "SESSION_LOG" && e.session_id === sid54).map((e) => String((e.payload as { text: string }).text));
      assert(!logs54b.some((t) => t.includes("输入框已无该排队消息")), "54b no skip-absent misjudgment");
    } finally {
      delete process.env.CCR_TEST_PLATFORM;
      delete process.env.CCR_OSASCRIPT_CMD;
      delete process.env.CCR_FAKE_PEEK_FILE;
      rmSync(PEEK54, { force: true });
    }
  }
  rmSync(TMPIMG, { recursive: true, force: true });
}

// 62. 外部会话发文件（#54 同链路）：file-* 落盘保留原始文件名（中文直存）、注入文合成
//     「正文 + 路径处理指令」、pending 回显短文本 [文件×N]（echo/body 分离同 54b）、
//     空正文纯文件退化纯指令、文件名剥路径分隔只留 basename
{
  const { readdirSync } = await import("node:fs");
  const TMP62 = join(cfg.dataDir, "..", "tmp");
  rmSync(TMP62, { recursive: true, force: true });
  const sid62 = extId("cli-62");
  // [bcr2 件⑤] (c) EV_CWD 化——位置参数形态：消费面分析同件④（落盘/pid/回显断言，cwd 零依赖）
  mgr.ensureExternal(sid62, EV_CWD, "文件链路测试", "cli-62");
  mgr.setExternalCliPid(sid62, 6277);
  mgr.setExternalStatus(sid62, "WORKING", "测试中");
  const docB64 = Buffer.from("# 发文件测试\nhello from phone", "utf-8").toString("base64");
  const r62 = bridge.extInput(sid62, "处理下这个文档", undefined, [{ name: "会议笔记.md", b64: docB64 }]);
  assert(r62.ok, "62 extInput with file ok");
  const saved62 = readdirSync(TMP62).filter((f) => f.startsWith("file-"));
  assert(saved62.length === 1 && saved62[0].endsWith("会议笔记.md"), "62 file saved under tmp with original chinese name");
  assert(readFileSync(join(TMP62, saved62[0]), "utf-8").includes("hello from phone"), "62 saved file content intact");
  await waitLog(() => fakeLog().some((a) => a[0] === "6277" && String(a[1]).includes("文件已保存")), 5000);
  const inj62 = fakeLog().find((a) => a[0] === "6277" && String(a[1]).includes("文件已保存"));
  assert(!!inj62 && String(inj62[1]).startsWith("处理下这个文档"), "62 injected body keeps original text");
  assert(!!inj62 && String(inj62[1]).includes(saved62[0]), "62 injected body names saved path");
  const pend62 = mgr.getExternal(sid62)!.pending_inputs!.at(-1)!;
  assert(pend62.text === "处理下这个文档 [文件×1]", "62 pending echo short text");
  assert(typeof pend62.body === "string" && pend62.body.includes("请按需读取处理"), "62 pending carries body");
  // 空正文纯文件 + 文件名带路径分隔：body 退化纯指令、名字只留 basename
  const r62b = bridge.extInput(sid62, "", undefined, [{ name: "../../报告 v2.pdf", b64: docB64 }]);
  assert(r62b.ok, "62 file-only message ok");
  const saved62b = readdirSync(TMP62).filter((f) => f.startsWith("file-"));
  assert(saved62b.some((f) => f.endsWith("报告 v2.pdf")), "62 filename sanitized to basename");
  await waitLog(() => fakeLog().some((a) => a[0] === "6277" && String(a[1]).startsWith("请处理以下文件")), 5000);
  assert(mgr.getExternal(sid62)!.pending_inputs!.at(-1)!.text === "[文件×1]", "62 file-only echo");
  rmSync(TMP62, { recursive: true, force: true });
}

// 4t 转录标题 latin1→UTF-8 还原回归（#4 乱码根治）：scanTranscriptTitles 以 latin1
// 字节视图扫转录，捕获组必须 Buffer.from(...,"latin1").toString("utf-8") 还原再
// JSON.parse——08699ef 曾只改 bundle 副本、源码漏改，重打包后乱码复活（此段即防走岔）
{
  const tp4t = join(cfg.dataDir, "title-4t.jsonl");
  const esc4t = (s: string) => JSON.stringify(s).slice(1, -1); // JSON 字符串体的转义段
  const scan4t = () => (bridge as unknown as { scanTranscriptTitles(p: string): { custom?: string; ai?: string } }).scanTranscriptTitles(tp4t);
  // 中文标题：UTF-8 字节在 latin1 视图是 mojibake 字符，正则结构不受影响（无引号/
  // 反斜杠字节），还原后必须逐字还原——未还原时 JSON.parse 出 ç«¯è¾¹å¯¹è´¢
  writeFileSync(tp4t, [
    `{"type":"user","message":"hi"}`,
    `{"type":"custom-title","customTitle":"${esc4t("端边对账")}"}`,
    `{"type":"ai-title","aiTitle":"${esc4t("整理笔记")}"}`
  ].join("\n"), "utf-8");
  assert(scan4t().custom === "端边对账", "4t custom-title chinese restored from latin1 view");
  assert(scan4t().ai === "整理笔记", "4t ai-title chinese restored from latin1 view");
  // 转义序列（\" \\）纯 ASCII，两视图等价：还原不影响转义存活
  writeFileSync(tp4t, `{"type":"custom-title","customTitle":"${esc4t('修复 "引号" 与 \\ 反斜杠')}"}`, "utf-8");
  assert(scan4t().custom === '修复 "引号" 与 \\ 反斜杠', "4t escapes survive restore round trip");
  rmSync(tp4t, { force: true });
}

// 144. #144 重启回放僵尸的收敛时刻戳：relay 重启后 lastHookAt/lastGrow 内存表为空、
//      回放态 updated_at 是真实死亡时刻（数小时前）。dead sweep 收殓后 updated_at
//      必须保持该旧值——否则快照把「几小时前已死」洗成「刚刚活跃」，全端 30 分钟
//      不置灰（2026-09-22 公司机实测：装 test.18 重启即本机源全亮、远程源正常）
{
  const { spawn } = await import("node:child_process");
  const dead144 = spawn(process.execPath, ["-e", "process.exit(0)"]);
  await new Promise<void>((r) => dead144.once("exit", () => r()));
  // [bcr2 件⑥] (c) EV_CWD 化：sweepWorkingIdle 零 cwd 触点（pid 存活＋时间窗判定，awk 实证 0 处），
  // 断言＝状态收敛 DONE/disconnected 与 updated_at 保旧值，cwd 零依赖
  await hook({ event: "UserPromptSubmit", session_id: "cli-144", prompt: "重启回放僵尸", cli_pid: dead144.pid, cwd: EV_CWD, permission_mode: "default" });
  await wait(150);
  const id144 = extId("cli-144");
  // 模拟重启回放态：hook/转录内存表清空 + updated_at 拨回 2 小时前
  (bridge as unknown as { lastHookAt: Map<string, number> }).lastHookAt.delete(id144);
  (bridge as unknown as { lastGrow: Map<string, number> }).lastGrow.delete(id144);
  const diedAt = Date.now() - 2 * 3600_000;
  const st144 = mgr.getExternal(id144)!;
  st144.updated_at = diedAt;
  assert(st144.status === "WORKING", "144 zombie replayed as WORKING");
  process.env.CCR_DEAD_SWEEP = "1";
  (bridge as unknown as { sweepWorkingIdle(): void }).sweepWorkingIdle();
  process.env.CCR_DEAD_SWEEP = "0";
  const z144 = mgr.getExternal(id144);
  assert(z144?.status === "DONE" && z144?.done_reason === "disconnected", "144 replay zombie converged to disconnected");
  assert(z144?.updated_at === diedAt, "144 converged updated_at keeps real death time (not Date.now())");
}

// 157. relay 重启水合不刷「最后活跃」：firstRead 重建任务清单/用量的写入必须记转录
//      时刻（2026-09-23 晨公司 relay 实测：晨启后全表最后活跃=当前时刻、闲置置灰
//      全失效。根因是水合 setter 刷 Date.now()——setTodos/setExternalUsage 等）
{
  const T157 = join(cfg.dataDir, "test-transcript-157.jsonl");
  const old157 = Date.now() - 2 * 3600_000;
  const iso = (t: number) => new Date(t).toISOString();
  // [bcr2 件⑦⑧] (c) EV_CWD 化（下方两条 user 行的 cwd 字段）：pushAssistantTexts 不解析行 cwd（实证：
  // 其消费面无 cwd 解析，唯一行 cwd 消费者 readCwdFromTail 仅属 adoptOrphans——本段转录在
  // cfg.dataDir，对 CCR_PROJECTS_ROOT=PROOT 沙盒扫描不可见，且有 15s 新鲜窗跳过；本段也不调
  // adoptOrphans）；断言＝todos 回放/usage 水合/updated_at≈old157，行 cwd 零依赖
  writeFileSync(T157, [
    JSON.stringify({ timestamp: iso(old157 - 60_000), type: "user", message: "水合回合", cwd: EV_CWD }),
    JSON.stringify({ timestamp: iso(old157 - 30_000), type: "assistant", message: { role: "assistant", usage: { input_tokens: 10, output_tokens: 5 }, model: "glm-test", content: [{ type: "tool_use", id: "c157", name: "TaskCreate", input: { subject: "水合任务", description: "d" } }] } }),
    JSON.stringify({ timestamp: iso(old157), type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c157", content: "Task #9 created successfully" }] }, cwd: EV_CWD }),
    // 尾随换行必须有：lastTs 扫描窗口截至 raw.lastIndexOf("\n")，缺末行换行会把
    // 最后一行（真实末次活动时刻）切出窗口（生产转录逐行 appendFileSync 恒带 \n）
  ].join("\n") + "\n", "utf-8");
  const id157 = "ext-cli-157";
  // [bcr2 件⑨] (c) EV_CWD 化——位置参数形态。reconcile 两端真值警戒（#220 互审A 先例）核验：本段
  // 无配位命中依赖——水合路径 reviveOnHydrate→findAliveCliProcess 三源（cli_pid/缓存/argv --resume）
  // 均不含 cwd 配位（实现实证）；reconcilePidsFromCwd 侧卡 cwd 与真进程 cwd 需精确相等才配，
  // 本机无 cwd=="/tmp" 亦无 cwd==EV_CWD 的 claude 进程（且同 cwd 多卡分组歧义整组不配）——
  // 两值同构「不配位」，改后行为等价；断言＝todos/usage/updated_at≈old157
  mgr.ensureExternal(id157, EV_CWD, "水合回合", "cli-157", old157 - 120_000);
  mgr.setExternalStatus(id157, "DONE", "完成");
  // 模拟重启回放态：updated_at = 真实最后活动（2h 前），水合内存表全空
  mgr.getExternal(id157)!.updated_at = old157;
  (bridge as unknown as { lastTodos: Map<string, string> }).lastTodos.delete(id157);
  (bridge as unknown as { extUsage: Map<string, unknown> }).extUsage.delete(id157);
  (bridge as unknown as { transcriptOffsets: Map<string, number> }).transcriptOffsets.delete(id157);
  // firstRead 水合（孤儿扫描重挂 transcript 后的首次轮询同款路径）
  (bridge as unknown as { pushAssistantTexts(id: string, p?: string): void }).pushAssistantTexts(id157, T157);
  const h157 = mgr.getExternal(id157)!;
  assert((h157.todos?.length ?? 0) >= 1, "157 todos replayed from transcript on firstRead");
  assert(!!h157.usage, "157 usage seeded from transcript on firstRead");
  assert(
    Math.abs(h157.updated_at - old157) < 1000,
    `157 hydration stamps transcript ts, not now (updated_at=${h157.updated_at}, want ~${old157})`,
  );
  rmSync(T157, { force: true });
}

// 160. 任务生命周期行带编号：TaskCreate 发射带稳定 id，result（文本/对象形态）
//      回填编号后同 id 原地替换成「#N 新建 …」（不新增重复行）；TaskUpdate 数字串
//      taskId 归一、无号不留「# 」残影；汇报条目 taskDoneLabel 有号前缀
{
  const sid = extId("cli-160");
  await hook({ event: "UserPromptSubmit", session_id: "cli-160", prompt: "编号回填回合", cli_pid: process.pid });
  await wait(150);
  const logs160 = () => mgr.getExternalLogs(sid);
  // ① Pre 发射：条目带 callId、文案无号（编号此刻未知）
  await hook({ event: "PreToolUse", session_id: "cli-160", tool_name: "TaskCreate", tool_use_id: "call_160a", tool_input: { subject: "编号回填任务", description: "d" }, permission_mode: "default" });
  await wait(150);
  const e1 = logs160().find((e) => e.id === "call_160a");
  assert(!!e1 && e1.kind === "tool_use" && e1.tool === "TaskCreate" && e1.text === "新建 编号回填任务", "160 Pre logs TaskCreate with stable id, no number yet");
  const countAfterPre = logs160().length;
  // ② Post 文本形态 result → 原地替换成带号行；唯一新增是 result 行本身
  await hook({ event: "PostToolUse", session_id: "cli-160", tool_name: "TaskCreate", tool_use_id: "call_160a", tool_response: "Task #9 created successfully" });
  await wait(150);
  const e2 = logs160().find((e) => e.id === "call_160a");
  assert(!!e2 && e2.text === "#9 新建 编号回填任务", "160 text-form result backfills number in place");
  assert(logs160().filter((e) => e.id === "call_160a").length === 1 && logs160().length === countAfterPre + 1, "160 replaced entry stays single (result row is the only addition)");
  // ③ 对象形态 result 同样回填
  await hook({ event: "PreToolUse", session_id: "cli-160", tool_name: "TaskCreate", tool_use_id: "call_160d", tool_input: { subject: "对象形态任务" }, permission_mode: "default" });
  await wait(150);
  await hook({ event: "PostToolUse", session_id: "cli-160", tool_name: "TaskCreate", tool_use_id: "call_160d", tool_response: { task: { id: 12, subject: "对象形态任务" } } });
  await wait(150);
  assert(logs160().find((e) => e.id === "call_160d")?.text === "#12 新建 对象形态任务", "160 object-form result backfills number too");
  // ④ Post 无 tool_use_id（旧 CLI 形态）→ 无可配对条目，不新增带号行
  const countBeforeOrphan = logs160().length;
  await hook({ event: "PostToolUse", session_id: "cli-160", tool_name: "TaskCreate", tool_response: "Task #99 created successfully" });
  await wait(150);
  assert(
    logs160().length === countBeforeOrphan + 1 && !logs160().some((e) => e.kind === "tool_use" && e.text.includes("#99")),
    "160 orphan result adds no duplicate numbered tool_use line (result row itself may quote the text)",
  );
  // ⑤ TaskUpdate 数字串 taskId → 归一带号；无号输入不留「# 」残影
  await hook({ event: "PreToolUse", session_id: "cli-160", tool_name: "TaskUpdate", tool_use_id: "call_160b", tool_input: { taskId: "9", status: "completed" }, permission_mode: "default" });
  await wait(150);
  assert(logs160().some((e) => e.tool === "TaskUpdate" && e.text === "#9 状态→completed"), "160 TaskUpdate string taskId coerced to number");
  await hook({ event: "PreToolUse", session_id: "cli-160", tool_name: "TaskUpdate", tool_use_id: "call_160c", tool_input: { status: "in_progress" }, permission_mode: "default" });
  await wait(150);
  const tu = logs160().filter((e) => e.tool === "TaskUpdate").at(-1);
  assert(!!tu && tu.text === "状态→in_progress", "160 id-less TaskUpdate leaves bare text (no '# ' residue)");
  // ⑥ 汇报条目标签（pollTaskStore done 数组的生成函数）
  const { taskDoneLabel } = await import("../src/summarizer.js");
  assert(taskDoneLabel({ content: "测试任务", status: "completed", id: 9 }) === "#9 测试任务", "160 done label prefixes id");
  assert(taskDoneLabel({ content: "无号任务", status: "completed" }) === "无号任务", "160 done label without id unchanged");
  await hook({ event: "SessionEnd", session_id: "cli-160", reason: "clear" });
}

// 184. #184 验收单状态推送：acceptances 原本只随 SNAPSHOT 下发，他端提交后在线手机
//      的待填卡要等重连才消失（用户实测桌面填完手机卡滞留、点开已收摊的单）。
//      LAN 提交落盘 → ACCEPTANCES_UPDATED 瞬态帧（seq:0 不占总线序号）携带全量汇总、
//      done 翻 true；云回流路径走 poll tick 签名对账（同一 emitAcceptancesUpdated，
//      本套件不启 poll——index.ts 才挂）
{
  const id184 = randomUUID().replace(/-/g, "");
  // acceptanceDir() 已随 dataDir（#21 修复：CCR_DATA_DIR=TDATA → TDATA/acceptances，
  // 旧语义硬编码 ~/.cc-deck 会读到真实单表）。本段仍显式设 CCR_ACCEPTANCE_DIR 到
  // 独立子目录：顺带锁 env 覆盖优先级（修复后缺省即隔离，显式覆盖留给测试/出单 CLI）
  const dir184 = join(cfg.dataDir, "acceptances-184");
  process.env.CCR_ACCEPTANCE_DIR = dir184;
  mkdirSync(dir184, { recursive: true });
  const sheet184 = join(dir184, `${id184}.json`);
  writeFileSync(sheet184, JSON.stringify({
    id: id184, title: "#184 推送测试", created_at: Date.now(),
    rows: [{ task: "#184", item: "状态推送", criteria: "提交后收 ACCEPTANCES_UPDATED" }],
    notes: "", cwd: EV_CWD, // [bcr 件⑤] cwd 元数据归一假路径：acceptance.ts 现无 cwd 消费（导入批后续对齐），防 worktree 跑时单据携带命中 isSandboxCwd 的真实路径
  }));
  // 独立 ws（不受前面段落 socket 生命周期影响）：先验 SNAPSHOT 待填态
  const w184 = new WebSocket(`ws://127.0.0.1:${cfg.port}/ws?token=${cfg.token}`);
  attach(w184);
  await new Promise((r) => w184.once("open", r));
  await wait(300);
  const snap184 = events.filter((e) => e.type === "SNAPSHOT").at(-1) as Envelope<"SNAPSHOT", { acceptances?: { id: string; done: boolean }[] }>;
  const inSnap = snap184.payload.acceptances?.find((a) => a.id === id184);
  assert(!!inSnap && inSnap.done === false, "184 SNAPSHOT carries pending acceptance");
  // LAN 提交（全行 pass）→ 瞬态推送，done=true（端上覆盖式更新即收卡）
  const r184 = await fetch(`${http}/api/acceptance`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: id184, rows: [{ i: 0, verdict: "pass" }] }),
  });
  assert(r184.ok, "184 POST acceptance ok");
  await waitLog(() => events.some((e) => e.type === "ACCEPTANCES_UPDATED"));
  const upd184 = events.filter((e) => e.type === "ACCEPTANCES_UPDATED").at(-1) as Envelope<"ACCEPTANCES_UPDATED", { acceptances?: { id: string; done: boolean }[] }>;
  assert(!!upd184, "184 ACCEPTANCES_UPDATED emitted on LAN submit");
  assert(upd184!.seq === 0, "184 transient frame seq:0 (no bus sequence)");
  const inUpd = upd184!.payload.acceptances?.find((a) => a.id === id184);
  assert(!!inUpd && inUpd.done === true, "184 update carries done=true (card clears)");
  w184.close();
  rmSync(sheet184, { force: true });
  rmSync(join(dir184, `${id184}.results.json`), { force: true });
  delete process.env.CCR_ACCEPTANCE_DIR;
  rmSync(dir184, { recursive: true, force: true });
}

// 189. #189 托管会话 resume 互斥（spawn→onInit 窗口）+ ended 盲区接管：接管换流后
// 新流的 childPid 要等异步 spawn 回调才就位——窗口内二次换流补刀必落空（双进程
// 根源，实测 ff3d58ab 双拉案例）。①窗口内消息不换流（sendMessage 排队）②新流
// onInit 清窗后恢复直发 ③超窗放行接管（旧流 ended=true 也补刀，91907 活尸场景）
// ④窗口内看门狗持袖旁观 ⑤流 ended 但 status 钉 WORKING 的盲区由看门狗 lane="ended"
// 接管（杀活尸 + 重放未回显消息）⑥autoRevive 窗口内不重复拉起（语义锁）
{
  const { homedir } = await import("node:os");
  // 独立 ws（184 段收尾 close 掉了 attach 的连接，send 会落进死套接字 → ack timeout）
  const w189 = new WebSocket(`ws://127.0.0.1:${cfg.port}/ws?token=${cfg.token}`);
  attach(w189);
  await new Promise((r) => w189.once("open", r));
  await wait(200);
  const SDK189 = "sdk189-0";
  const TASK_DIR189 = join(homedir(), ".claude", "tasks", SDK189);
  rmSync(TASK_DIR189, { recursive: true, force: true });
  // 假 agent：仅 create（有 prompt 且非 resume）自动 init；resume 流不自动 init——
  // init 由测试手动触发，精确钉住 spawn→onInit 并发窗口。childPid 用超 pid_max 的
  // 不存在值（killTree 真实现会 ESRCH；这里换 spy 直接断言补刀调用）
  let fac189 = 0;
  // R3 liveness 仿真（2026-10-13）：childPid 用真活进程（sleep 宿主）——超 pid_max 死值
  // 会被 liveness 门（kill(0)）判死，直达/互斥用例全变接管换流。killTree 补刀面已 spy，
  // 活宿主 pid 不会误杀真进程；段尾统一清理。
  const host189 = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
  host189.unref();
  const kills189: number[] = [];
  const recs189: { a: AgentLike; cb: AgentCallbacks; sent: string[]; prompt?: string }[] = [];
  mgr.setAgentFactory((cwd, model, cb, prompt, opts) => {
    fac189++;
    const sent: string[] = [];
    const rec: { a: AgentLike; cb: AgentCallbacks; sent: string[]; prompt?: string } = { a: null as unknown as AgentLike, cb, sent, prompt };
    recs189.push(rec);
    const a: AgentLike = {
      id: randomUUID(),
      startedAt: Date.now(),
      ended: false,
      childPid: host189.pid ?? undefined,
      sendMessage: (t) => { sent.push(t); },
      allow: () => false,
      deny: () => false,
      answer: () => false,
      stop: async () => { a.ended = true; cb.onSessionEnd("stopped"); },
      setPermissionMode: async () => {},
    };
    rec.a = a;
    if (prompt !== undefined && !opts?.resume) {
      setTimeout(() => { if (!a.ended) cb.onInit(SDK189, model, "default"); }, 10);
    }
    return a;
  });
  mgr.setWatchdogProcs({
    snapshotTree: async () => new Map(),
    killTree: async (pid) => { kills189.push(pid); return "gone" as const; },
  });
  let sid189 = "";
  // 事件按全局 seq 去重：44 段的 w44 全程未 close，与 w189 同收一条广播会把共享
  // events 数组记成双份——精确计数断言（恰一次）必须先去重（同一次 emit 双份同 seq）
  const uniq189 = (list: Envelope[]): Envelope[] => {
    const seen = new Set<number>();
    return list.filter((e) => (seen.has(e.seq) ? false : (seen.add(e.seq), true)));
  };
  const sys189 = () => uniq189(events.filter((e) => e.type === "SESSION_LOG" && e.session_id === sid189)).map((e) => String((e.payload as { text: string }).text));
  const wd189 = () => uniq189(events.filter((e) => e.type === "WATCHDOG" && e.session_id === sid189));

  // a) 创建：正常 init、停在 WORKING（无 onTurnEnd）
  const c189 = await waitAck(send("COMMAND_CREATE", { cwd: EV_CWD, prompt: "#189 互斥窗测试" })); // [bcr 件④] COMMAND payload 残留清池（r1 件③）：worktree 跑时 process.cwd() 命中 isSandboxCwd，会话事件流落护栏吞区
  assert(c189.ok === true && typeof c189.session_id === "string", "189a 托管会话创建（工厂缝，无真 CLI）");
  sid189 = c189.session_id!;
  await wait(150);
  assert(mgr.snapshot().some((s) => s.session_id === sid189 && s.relay_session_id === SDK189), "189a onInit 落位 relay_session_id");
  assert(fac189 === 1, "189a 首个 agent");

  // b) 流断（ended，模拟半开早断/换流代际错位）→ 消息触发接管 resume（互斥窗打戳）
  recs189[0]!.a.ended = true;
  // [W-RESUMEBANNER] 夹具写实：真实半开断流在接管前会留下错账（流关闭/watchdog 边
  // ERROR+last_error）——裸 ended 翻位绕过标记，横幅判定（sdkReviveAbnormal）会按
  // 「常态拉起」误判成不打横幅。补错账使夹具=生产形态（异常接管应恰一次横幅）
  {
    const m = (mgr as unknown as { sessions: Map<string, { state: { last_error?: string; status?: string } }> }).sessions.get(sid189);
    if (m) { m.state.status = "ERROR"; m.state.last_error = "stream-error: 半开早断（夹具写实）"; }
  }
  assert((await waitAck(send("COMMAND_MESSAGE", { session_id: sid189, text: "m1" }))).ok, "189b m1 acked（接管路径）");
  assert(fac189 === 2, "189b 接管拉起第 2 个 agent");
  assert(!!recs189[1]!.prompt && recs189[1]!.prompt.includes("m1"), "189b resume 以 m1 为首条消息");
  assert(sys189().filter((t) => t.includes("已恢复 SDK 会话")).length === 1, "189b 恰一次恢复日志");

  // c) 窗口内（onInit 未到）再来消息：不换流——sendMessage 排队（AsyncQueue 即 SDK
  // prompt 流），无新恢复日志、无新 agent
  process.env.CCR_RESUME_PENDING_MS = "5000";
  assert((await waitAck(send("COMMAND_MESSAGE", { session_id: sid189, text: "m2" }))).ok, "189c 窗内 m2 acked");
  assert(fac189 === 2, "189c 窗内消息绝不二次换流（互斥生效）");
  assert(recs189[1]!.sent.some((t) => t === "m2"), "189c 窗内消息经 sendMessage 排队");
  assert(sys189().filter((t) => t.includes("已恢复 SDK 会话")).length === 1, "189c 窗内消息不新增恢复日志");

  // d) 新流 onInit 到达 → 互斥解除：后续消息走正常直发路径（同一 agent，不换流）
  recs189[1]!.cb.onInit(SDK189, "claude-x", "default");
  assert((await waitAck(send("COMMAND_MESSAGE", { session_id: sid189, text: "m3" }))).ok, "189d init 后 m3 acked");
  assert(fac189 === 2 && recs189[1]!.sent.some((t) => t === "m3"), "189d init 后消息直达同一流");

  // e) 再断流再接管（新戳）→ 等 5.3s 超窗 → 旧流标 ended（91907 形态：流断进程活）
  // 后消息放行接管：第 4 代拉起，且补刀不看 ended（旧树照杀）
  recs189[1]!.a.ended = true;
  assert((await waitAck(send("COMMAND_MESSAGE", { session_id: sid189, text: "m4" }))).ok, "189e m4 acked");
  assert(fac189 === 3, "189e m4 接管拉起第 3 个 agent");
  await wait(5300); // 超过 CCR_RESUME_PENDING_MS=5000
  process.env.CCR_WATCHDOG_STALL_MS = "5000";
  process.env.CCR_WATCHDOG_SAMPLE_MS = "50";
  recs189[2]!.a.ended = true; // 旧流已关但进程挂着——补刀必须杀（#189 放宽点）
  assert((await waitAck(send("COMMAND_MESSAGE", { session_id: sid189, text: "m5" }))).ok, "189e 超窗 m5 acked");
  assert(fac189 === 4, "189e 超窗放行接管（第 4 个 agent）");
  assert(kills189.includes(recs189[2]!.a.childPid!), "189e 补刀旧树不看 ended（流断活尸也杀；pid=活宿主仿真值）");

  // f) 盲区：新流（agent4）无 init、ended=true、status 钉 WORKING——窗口内看门狗
  // 持袖旁观；静默超阈 + 超窗后 lane="ended" 接管：杀活尸 + 重放全部未回显消息
  recs189[3]!.a.ended = true; // 新流 spawn 即半开早断（ended 盲区成立前提；不设则
  // tickWatchdog 走 CPU 采样通道 lane="slow"，假树恒 0 增量照样 recover——lane 断言必挂
  assert(mgr.snapshot().find((s) => s.session_id === sid189)!.status === "WORKING", "189f 状态钉在 WORKING");
  mgr.tickWatchdog();
  assert(wd189().length === 0, "189f 窗口内看门狗持袖旁观（零输出是合法等待）");
  await wait(5300); // 窗口过期 + 静默超阈（lastProgressAt = m5 接管时刻）
  mgr.tickWatchdog();
  await waitLog(() => wd189().some((e) => (e.payload as { action?: string }).action === "recover_ok"), 4000);
  assert(wd189().some((e) => { const p = e.payload as { action?: string; lane?: string }; return p.action === "stall_detected" && p.lane === "ended"; }), "189f 盲区按 lane=ended 判死（不走 CPU 采样）");
  assert(kills189.includes(recs189[3]!.a.childPid!), "189f 盲区恢复杀掉流断活尸");
  assert(fac189 === 5, "189f 盲区恢复重拉（第 5 个 agent）");
  assert(!!recs189[4]!.prompt && recs189[4]!.prompt.includes("m5"), "189f 重放包含全部未回显消息");
  assert(sys189().some((t) => t.includes("看门狗接管：会话流已断开")), "189f ended 通道接管文案进时间线");

  // g) autoRevive 语义锁：agent 清空（模拟重启后形态）+ 任务存储有 pending——超窗
  // 对照会拉起；窗内跳过（auto-revive 双拉防线，防未来重构误删）
  mkdirSync(TASK_DIR189, { recursive: true });
  writeFileSync(join(TASK_DIR189, "1.json"), JSON.stringify({ id: 1, subject: "#189 语义锁", status: "pending" }));
  const sess189 = (mgr as unknown as { sessions: Map<string, { agent: AgentLike | null; resumePending?: number }> }).sessions.get(sid189)!;
  sess189.agent = null;
  sess189.resumePending = Date.now() - 100_000; // 远超窗：对照
  mgr.autoReviveManaged();
  assert(fac189 === 6, "189g 超窗对照：autoRevive 正常拉起");
  sess189.agent = null;
  sess189.resumePending = Date.now(); // 窗内
  mgr.autoReviveManaged();
  assert(fac189 === 6, "189g 窗口内 autoRevive 不重复拉起（防双拉）");

  // 清理：env、任务目录、替身与工厂还原
  delete process.env.CCR_RESUME_PENDING_MS;
  delete process.env.CCR_WATCHDOG_STALL_MS;
  delete process.env.CCR_WATCHDOG_SAMPLE_MS;
  rmSync(TASK_DIR189, { recursive: true, force: true });
  try { if (host189.pid) process.kill(host189.pid, "SIGKILL"); } catch {} // R3 liveness 宿主进程清理
  mgr.setWatchdogProcs(null);
  mgr.setAgentFactory(null);
}
} // ===== 段 e 止 =====

wsCur!.close();
await wait(300);
console.log(`\nBRIDGE TESTS PASSED (seg=${SEG_ARG})`);
process.exit(0);
