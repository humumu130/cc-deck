// perf-baseline-2026-12-09 §5.1 P1-1/P1-2 定向内存断言（会话窗高水线批，DEV-288/#366
// 收窗判读后续——#366 已判驻留非泄漏，本批降「峰」与回落等待期）：
//   §A 字节帽（P1-1）：重型条目（detail 4KB 档）灌窗——计数帽内即触字节帽，窗字节
//      ≤LOGS_WINDOW_BYTES＋单条 slack，FIFO 从最旧端裁，保底 1 条
//   §B 典型窗零变化（P1-1 反向锚）：小条目窗（1500×~300B≈0.5MB）字节帽不触，
//      行为与 W-INJECT④ 纯计数帽逐位一致；logsBytes 账与独立重算对得上
//   §C 顶替径记账（#73 同 id 原地替换）：流式增长条目换新对象账随差值；单条顶替
//      撑超帽同裁最旧端
//   §D 删条出账（removeExternalLog 撤块同构）：账精确递减不漂
//   §E 归档裁留（P1-2 单元面）：archiveTrimLogs 裁留末 ARCHIVED_LOGS_KEEP 条＝原窗
//      纯末尾（时间线连续性），重复调用幂等（0 释放）；纯消息窗的 WAN 快照与裁前
//      全窗快照逐条相等（归档卡端上面零变化的证明面）
//   §F sweepIdleArchive 集成（P1-2 主刀）：DONE＋idle 达标外部卡 sweep 后窗裁留 50；
//      重放回填形态（窗再灌满）下轮 sweep 再裁＝自愈；未达 idle 阈值的卡不动
//   §G 热路径计数帽对齐（W-INJECT④ 语义保真）：pushExternalLog 灌 1600 条小条目
//      →1500 条整（旧内联 splice 同款边界），第一条已滚出、末条在位
// 直跑：cd relay && env -u CCR_ORG_DIR npm run test:logswindow
import { rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
import { Bridge } from "../src/bridge.js";
import { loadConfig } from "../src/config.js";
import {
  ARCHIVED_LOGS_KEEP,
  LOGS_WINDOW_BYTES,
  LOGS_WINDOW_COUNT,
  archiveTrimLogs,
  entryBytes,
  pushLogBounded,
  removeLogAt,
  replaceLogBounded,
  type LogsWindowHost,
} from "../src/logs-window.js";
import { buildSnapshotLogs } from "../src/snapshot-budget.js";
import type { LogEntry } from "../src/types.js";

let pass = 0;
let fail = 0;
function ok(cond: boolean, name: string): void {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.log("  FAIL " + name); }
}
const sumBytes = (s: LogsWindowHost): number => s.logs.reduce((a, e) => a + entryBytes(e), 0);

// ---------- §A 字节帽（P1-1） ----------
{
  const s: LogsWindowHost = { logs: [] };
  const heavy = (i: number): LogEntry => ({
    ts: 1_700_000_000_000 + i, kind: i % 2 ? "tool_result" : "tool_use", id: `h-${i}`,
    text: `重型转录条目 ${i}`,
    detail: "D".repeat(4000), // MAX_DETAIL 档
  });
  const N = 3000; // 计数帽 1500 的两倍——纯计数帽下窗字节≈3000×4.2KB 裁半后仍≈6.3MB>4MB 帽
  for (let i = 0; i < N; i++) pushLogBounded(s, heavy(i));
  const bytes = sumBytes(s);
  ok(s.logs.length <= LOGS_WINDOW_COUNT, `A0 计数帽仍生效（${s.logs.length}≤${LOGS_WINDOW_COUNT}）`);
  ok(bytes <= LOGS_WINDOW_BYTES + entryBytes(s.logs[s.logs.length - 1] as LogEntry),
    `A1 字节帽把重窗压在帽内（实 ${ (bytes / 1048576).toFixed(2) }MB ≤ ${(LOGS_WINDOW_BYTES / 1048576).toFixed(0)}MB＋末条 slack；修前纯计数帽≈6.3MB）`);
  ok((s.logs[s.logs.length - 1] as LogEntry).id === `h-${N - 1}` && !s.logs.some((e) => e.id === "h-0"),
    "A2 FIFO：末条在位、最旧条已裁（裁向与计数帽一致）");
  ok(s.logs.length > 1, "A3 保底条数>1（snapshot-budget 物理下限同款纪律）");
}
// 极端形态：单条即超帽——保底 1 条不炸
{
  const s: LogsWindowHost = { logs: [] };
  for (let i = 0; i < 5; i++) pushLogBounded(s, { ts: i, kind: "tool_result", id: `x-${i}`, text: `t${i}`, detail: "D".repeat(LOGS_WINDOW_BYTES) });
  ok(s.logs.length === 1, `A4 单条超帽保底 1 条（实 ${s.logs.length}）`);
}

// ---------- §B 典型窗零变化（P1-1 反向锚） ----------
{
  const s: LogsWindowHost = { logs: [] };
  const small = (i: number): LogEntry => ({ ts: 1_700_000_000_000 + i, kind: i % 2 ? "assistant_text" : "user_message", id: `s-${i}`, text: `常规时间线条目 ${i}：读取源码段并核对派单闸顺序。` });
  for (let i = 0; i < 2000; i++) pushLogBounded(s, small(i));
  ok(s.logs.length === LOGS_WINDOW_COUNT, `B0 纯计数帽边界逐位一致（${s.logs.length}=${LOGS_WINDOW_COUNT}，W-INJECT④ 原语义）`);
  ok((s.logsBytes as number) === sumBytes(s), `B1 字节账=独立重算（${((s.logsBytes as number) / 1024).toFixed(0)}KB，无漂移）`);
  ok((s.logs[0] as LogEntry).id === "s-500" && (s.logs[s.logs.length - 1] as LogEntry).id === "s-1999",
    "B2 窗内容=末 1500 条（最旧 500 滚出——与旧内联 splice 同界）");
}

// ---------- §C 顶替径记账（#73 同 id 替换） ----------
{
  const s: LogsWindowHost = { logs: [] };
  for (let i = 0; i < 20; i++) pushLogBounded(s, { ts: i, kind: "assistant_text", id: `r-${i}`, text: `流式块 ${i} 初始` });
  const before = s.logsBytes as number;
  const grown: LogEntry = { ts: 19, kind: "assistant_text", id: "r-19", text: "流式块 19 增长", full: "F".repeat(8000) };
  replaceLogBounded(s, s.logs.findIndex((e) => e.id === "r-19"), grown);
  ok(Math.abs((s.logsBytes as number) - sumBytes(s)) < 1, "C0 顶替后账=独立重算（差值记账精确）");
  ok((s.logsBytes as number) > before, "C1 顶替变大账增（流式增长形态）");
  // 顶替撑超帽：把每条都换成超重条目——窗收缩到帽内
  for (let i = s.logs.length - 1; i >= 0; i--) {
    const e = s.logs[i] as LogEntry;
    replaceLogBounded(s, i, { ...e, full: "F".repeat(300_000) });
  }
  ok(sumBytes(s) <= LOGS_WINDOW_BYTES + entryBytes(s.logs[s.logs.length - 1] as LogEntry) && s.logs.length >= 1,
    `C2 顶替径超帽同裁最旧端（余 ${s.logs.length} 条 ${(sumBytes(s) / 1048576).toFixed(2)}MB）`);
}

// ---------- §D 删条出账 ----------
{
  const s: LogsWindowHost = { logs: [] };
  for (let i = 0; i < 10; i++) pushLogBounded(s, { ts: i, kind: "assistant_text", id: `d-${i}`, text: `t${i}` });
  const before = s.logsBytes as number;
  const removed = removeLogAt(s, 3);
  ok(removed.id === "d-3" && Math.abs((s.logsBytes as number) - sumBytes(s)) < 1 && (s.logsBytes as number) < before,
    "D0 删条出账精确（撤流式占位块同构）");
}

// ---------- §E 归档裁留（P1-2 单元面） ----------
{
  const s: LogsWindowHost = { logs: [] };
  for (let i = 0; i < 1200; i++) pushLogBounded(s, { ts: 1_700_000_000_000 + i, kind: i % 2 ? "assistant_text" : "user_message", id: `e-${i}`, text: `归档前时间线 ${i}` });
  const tail = (s.logs.slice(-ARCHIVED_LOGS_KEEP) as LogEntry[]).map((e) => e.id);
  const snapOf = (): LogEntry[] => buildSnapshotLogs(new Map([["archived", { logs: s.logs }]])).logs["archived"] as LogEntry[];
  const fullSnapshot = snapOf();
  const released = archiveTrimLogs(s);
  ok(released === 1200 - ARCHIVED_LOGS_KEEP && s.logs.length === ARCHIVED_LOGS_KEEP, `E0 裁留末 ${ARCHIVED_LOGS_KEEP} 条（释放 ${released}）`);
  ok((s.logs.map((e) => e.id)).join() === tail.join(), "E1 留存段=原窗纯末尾（时间线连续无跳变）");
  ok(Math.abs((s.logsBytes as number) - sumBytes(s)) < 1, "E2 裁后账精确");
  ok(archiveTrimLogs(s) === 0, "E3 幂等：已裁留的再裁零释放");
  const trimmedSnapshot = snapOf();
  ok(fullSnapshot.length === trimmedSnapshot.length && fullSnapshot.every((e, i) => e.id === trimmedSnapshot[i]?.id),
    `E4 纯消息窗的 WAN 快照裁前=裁后（${trimmedSnapshot.length} 条逐 id 相等——归档卡端上面零变化）`);
}

// ---------- §F sweepIdleArchive 集成（P1-2 主刀） ----------
// ---- 沙盒（test-bootts 铁律：org/data/projects 钉仓库沙盒防生产渗入） ----
const SB = (p: string) => fileURLToPath(new URL(p, import.meta.url));
for (const d of ["../data/test-logswindow-org/", "../data/test-logswindow-data/", "../data/test-logswindow-projects/"]) {
  rmSync(SB(d), { recursive: true, force: true });
  mkdirSync(SB(d), { recursive: true });
}
process.env.CCR_ORG_DIR = SB("../data/test-logswindow-org/");
process.env.CCR_DATA_DIR = SB("../data/test-logswindow-data/");
process.env.CCR_PROJECTS_ROOT = SB("../data/test-logswindow-projects/");
delete process.env.CC_DECK_PLUGIN;
delete process.env.CCR_PARENT_PID;
delete process.env.CCR_RELAY_CHILD;
delete process.env.CCR_EMPLOYEE_CONFIG_DIR;
process.env.CCR_CLOUD_URL = "";
process.env.CCR_NO_TITLE_GEN = "1";
process.env.CCR_NO_LEADER = "1";
process.env.CCR_ENGINE_SCAN_MS = "60000";
process.env.CCR_SESSIONS_ROOT = SB("../data/test-logswindow-projects/sessions/");
mkdirSync(process.env.CCR_SESSIONS_ROOT, { recursive: true });

const DATA = process.env.CCR_DATA_DIR;
const cfg = loadConfig();
cfg.token = "t";
const bus = new EventBus({ persistPath: join(DATA, "events.ndjson") });
const mgr = new SessionManager(bus, cfg);
const bridge = new Bridge(bus, mgr, { gateTools: new Set(), hasClients: () => false, dataDir: DATA });
mgr.setBridge(bridge);
const anyMgr = mgr as unknown as Record<string, unknown>;
const windowOf = (id: string): LogEntry[] => ((anyMgr.sessions as Map<string, { logs: LogEntry[] }>).get(id)?.logs ?? []);

{
  const mkIdle = (n: number): string => {
    const id = `ext-lw${n.toString().padStart(3, "0")}`;
    mgr.ensureExternal(id, `C:/work/lw-${n}`, `高水线批夹具 ${n}`, "", 1_700_000_000_000);
    for (let i = 0; i < 800; i++) mgr.pushExternalLog(id, i % 2 ? "assistant_text" : "tool_use", `夹具时间线 ${i}`, "Read");
    mgr.setExternalStatus(id, "DONE", "test-finish");
    return id;
  };
  // 时序：idle 卡先建（其 updated_at=建卡时刻）→ 等过阈值 → fresh 卡此刻建（updated_at=now）
  // → 单次 sweep 只命中 idle 卡（test-bridge #49 的短阈值驱动法，反向对照并入同轮）
  const idleId = mkIdle(1);
  process.env.CCR_IDLE_ARCHIVE_MS = "200";
  await new Promise((r) => setTimeout(r, 400));
  const freshId = mkIdle(2);
  (bridge as unknown as { sweepIdleArchive(): void }).sweepIdleArchive();
  ok(mgr.getExternal(idleId)?.historical === true, "F1 idle 达标卡置 historical（#50 原语义保真）");
  ok(windowOf(idleId).length === ARCHIVED_LOGS_KEEP, `F2 归档即释放：窗裁留 ${ARCHIVED_LOGS_KEEP}（原 800——修前全量驻留等容量驱逐）`);
  ok(mgr.getExternal(freshId)?.historical !== true, `F3 对照卡未归档（updated_at 新鲜——sweep 不命中）`);
  ok(windowOf(freshId).length === 800, `F3b 对照卡窗不受波及（${windowOf(freshId).length}=800）`);
  // 重放回填自愈：重启后 events.ndjson 重放会把窗灌回 ≤1500——下轮 sweep 再裁
  const sess = (anyMgr.sessions as Map<string, { logs: LogEntry[]; logsBytes?: number }>).get(idleId);
  if (sess) { sess.logs = []; sess.logsBytes = undefined; } // 清账模拟「未记账的重放窗」
  for (let i = 0; i < 1200; i++) mgr.pushExternalLog(idleId, "assistant_text", `重放回填 ${i}`);
  ok(windowOf(idleId).length === 1200, `F4 前置：重放回填形态窗=${windowOf(idleId).length}`);
  (bridge as unknown as { sweepIdleArchive(): void }).sweepIdleArchive();
  ok(windowOf(idleId).length === ARCHIVED_LOGS_KEEP, `F5 下轮 sweep 再裁（60s 自愈，无需等驱逐）`);
  delete process.env.CCR_IDLE_ARCHIVE_MS;
}

// ---------- §G 热路径计数帽对齐（W-INJECT④ 语义保真） ----------
{
  const id = "ext-lwhot";
  mgr.ensureExternal(id, "C:/work/lwhot", "热路径夹具", "", 1_700_000_100_000);
  for (let i = 0; i < 1600; i++) mgr.pushExternalLog(id, "assistant_text", `热路径小条目 ${i}`);
  const w = windowOf(id);
  ok(w.length === LOGS_WINDOW_COUNT, `G0 pushExternalLog 计数帽边界（${w.length}=${LOGS_WINDOW_COUNT}，旧内联 splice 同界）`);
  ok((w[0] as LogEntry).text === "热路径小条目 100" && (w[w.length - 1] as LogEntry).text === "热路径小条目 1599",
    "G1 滚出界一致（前 100 条滚出、末条在位）");
}

console.log(`\n== test-logswindow 汇总：${pass} ok / ${fail} FAIL ==`);
bridge.close(); // 清定时器句柄，Windows 下防沙盒目录 rmSync EPERM
const cleanup = (): void => {
  for (const d of ["../data/test-logswindow-org/", "../data/test-logswindow-data/", "../data/test-logswindow-projects/"]) {
    try { rmSync(SB(d), { recursive: true, force: true }); } catch { /* Windows 句柄迟滞：留待下轮跑前清（沙盒目录前缀独占，不扰生产） */ }
  }
};
cleanup();
await new Promise((r) => setTimeout(r, 200));
cleanup();
process.exit(fail ? 1 : 0);
