// relay 核心路径基准 harness（性能基准线批，Jarvis 派活 2026-12-09）。
//
// 目标：relay 热路径的可复跑微基准——每帧事件扇出（EventBus.emit+落盘）、boot 重放
// （流式 vs 旧三遍）、派单 worktree 锁面（dispatch-lock）、turn-spool 读写（断电窗
// 补账）、孪生守卫查表与进程探测（W-SESSIONMUTEX）、bridge 纯函数帧变换、转录增量
// 读（pushAssistantTexts 同形）。选点依据见 docs/perf-baseline-2026-12-09.md §2。
//
// 方法论（对齐 relay/scripts/bench-read-mode.ts 先例）：
//   · 冷样本单独计时弃出统计（首次调用含 fs 冷缓存/JIT 解释态）；
//   · 热样本 ROUNDS 轮 × SAMPLES 次，取中位轮的 P50/P95/mean（多轮中位降噪）；
//   · 批式吞吐（emit/spool/transcript）按「一批 N 次操作」计时，报 per-op 与 ops/s；
//   · 进程内启动即清洗全部 CCR_* env（测试隔离），fixture 全部 mkdtemp 临时目录，
//     跑完即清——生产 ~/.cc-deck 与 8787 零触达；
//   · 只 import 现有函数，relay/src 零改。
//
// 跑法（repo 根）：
//   cd relay && npm ci && env -u CCR_TOKEN -u CCR_ORG_DIR -u CCR_DATA_DIR \
//     ./node_modules/.bin/tsx ../bench/relay-core.bench.ts [--suite eventbus,...] \
//     [--out ../bench/baselines] [--tag <环境标签>]
//   （npx 会命中全局缓存里的 tsx 导致模块解析到不了 relay/node_modules——必须用
//    ./node_modules/.bin/tsx 直跑，Windows Git Bash 下加 .cmd 亦可。）
//
// 环境口径：基准数字只与「同机同 Node 大版本」可比（CPU 主频/缓存/文件系统差异
// 全部进数）；跨机对比看数量级与比值（如流式 vs 三遍的加速比、probe 与纯查表的
// 千倍差），不看绝对值。Linux 容器同源跑法见 bench/README.md。
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, copyFileSync, statSync, openSync, readSync, closeSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { cpus, hostname, totalmem, platform, arch, release } from "node:os";
import { fileURLToPath } from "node:url";

import { EventBus } from "../relay/src/event-bus.js";
import type { Envelope, LogEntry } from "../relay/src/types.js";
import { bootReplayFile, loadEvents, compactEvents, reduceHistory, compactEventsFile } from "../relay/src/history.js";
import { acquireWorktreeLock, claimWorktreeLock, readWorktreeLock, writeWorktreeLock, clearWorktreeLock, scanClearWorktreeLocks } from "../relay/src/dispatch-lock.js";
import { cliHostAlive, procStartTime } from "../relay/src/injector.js";
import { sessionTwinWhy } from "../relay/src/lifecycle/revive.js";
import { deriveStreamFrame, mapBridgeActivity } from "../relay/src/bridge.js";
import { pushLogBounded, archiveTrimLogs, LOGS_WINDOW_COUNT, entryBytes } from "../relay/src/logs-window.js"; // P1-1/P1-2 高水线批（perf-baseline §5.1 修项）

// ---------- env 清洗（测试隔离，先例：test-data-guard / bench-read-mode 五清的广义化） ----------
const scrubbed: string[] = [];
for (const k of Object.keys(process.env)) {
  if (k.startsWith("CCR_")) { scrubbed.push(k); delete process.env[k]; }
}

// ---------- 参数 ----------
const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const ONLY = flag("suite")?.split(",").map((s) => s.trim()).filter(Boolean);
const OUT_DIR = flag("out") ?? join(fileURLToPath(new URL(".", import.meta.url)), "baselines");
const TAG = flag("tag") ?? `${platform()}-${hostname().split(".")[0]}`;
const ROUNDS = Number(flag("rounds") ?? 5);

// ---------- 统计原语 ----------
interface Stats { cold: number; p50: number; p95: number; mean: number; stdev: number; cv: number; n: number }
interface Row {
  suite: string; name: string; unit: "ms" | "µs" | "ns" | "ops/s" | "MB/s";
  samples: number; rounds: number; cold: number; p50: number; p95: number; mean: number; stdev: number; cv: number;
  note?: string;
}

function statsOf(xs: number[], cold: number): Stats {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  const p50 = s[Math.floor(n * 0.5)] ?? 0;
  const p95 = s[Math.floor(n * 0.95)] ?? 0;
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const varr = s.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  return { cold, p50, p95, mean, stdev: Math.sqrt(varr), cv: mean > 0 ? Math.sqrt(varr) / mean : 0, n };
}

/** 单操作微基准：首轮冷样本单独计时；ROUNDS 轮 × samples 次热样本，取中位轮（mean 排序）。 */
function benchOp(fn: () => unknown, samples: number, rounds = ROUNDS): Stats {
  const c0 = performance.now();
  fn();
  const cold = performance.now() - c0;
  const roundsArr: Stats[] = [];
  for (let r = 0; r < rounds; r++) {
    const xs: number[] = [];
    for (let i = 0; i < samples; i++) {
      const a = performance.now();
      fn();
      xs.push(performance.now() - a);
    }
    roundsArr.push(statsOf(xs, 0));
  }
  roundsArr.sort((a, b) => a.mean - b.mean);
  return { ...roundsArr[Math.floor(roundsArr.length / 2)], cold };
}

/** 批式吞吐：一轮 = 一次 fn()（内部跑 batchSize 次操作）；返回 per-op ms 统计（中位轮）。 */
function benchBatch(fn: () => void, batchSize: number, rounds = ROUNDS): Stats {
  const xs: number[] = [];
  let cold = 0;
  for (let r = 0; r < rounds; r++) {
    const a = performance.now();
    fn();
    const d = performance.now() - a;
    if (r === 0) cold = d;
    xs.push(d / batchSize);
  }
  return statsOf(xs, cold / batchSize);
}

const fmt = (v: number, unit: Row["unit"]): string => {
  if (unit === "ops/s" || unit === "MB/s") return v >= 1000 ? v.toFixed(0) : v.toFixed(1);
  if (unit === "ns") return v.toFixed(0);
  return v >= 100 ? v.toFixed(1) : v >= 1 ? v.toFixed(3) : v.toFixed(4);
};

const rows: Row[] = [];
/** st 恒为 ms 口径；按目标单位换算后入库/打印（防 µs/ns 标签错位千倍——首版实踩）。 */
function row(suite: string, name: string, unit: Row["unit"], st: Stats, samples: number, note?: string): void {
  const k = unit === "µs" ? 1e3 : unit === "ns" ? 1e6 : 1;
  const cvt = (v: number): number => v * k;
  rows.push({ suite, name, unit, samples, rounds: ROUNDS, cold: cvt(st.cold), p50: cvt(st.p50), p95: cvt(st.p95), mean: cvt(st.mean), stdev: cvt(st.stdev), cv: st.cv, note });
  const per = unit === "ms" || unit === "µs" || unit === "ns";
  const line = per
    ? `  ${name.padEnd(46)} p50=${fmt(cvt(st.p50), unit)}${unit}  p95=${fmt(cvt(st.p95), unit)}${unit}  mean=${fmt(cvt(st.mean), unit)}${unit}  cv=${(st.cv * 100).toFixed(1)}%  cold=${fmt(cvt(st.cold), unit)}${unit}`
    : `  ${name.padEnd(46)} ${fmt(st.p50, unit)} ${unit} (p50 批)  cv=${(st.cv * 100).toFixed(1)}%`;
  console.log(line + (note ? `   # ${note}` : ""));
}

function want(suite: string): boolean { return !ONLY || ONLY.includes(suite); }

// =====================================================================
// S1 eventbus——每帧事件扇出核心（emit：buffer 推进+裁剪 + JSON.stringify + 同步落盘 + 监听者广播）
// ======================================================================
function suiteEventbus(): void {
  if (!want("eventbus")) return;
  console.log("\n[ S1 eventbus ] EventBus.emit 扇出（buffer+落盘+订阅者）与重连补发扫描");
  const dir = mkdtempSync(join(tmpdir(), "bench-evbus-"));
  try {
    const persist = join(dir, "events.ndjson");
    const logPayload = (i: number): LogEntry => ({
      ts: Date.now(), kind: "assistant_text", id: `msg-${i}`,
      text: "工具执行完成：scripts/build-plugin.mjs 单口刷新四面落点，逐面验证锚收尾；文件同步与进程换新分属两件事，改后须重启对应进程才换新。",
      tool: "Bash",
    });
    const BATCH = 1000;
    // ① 生产形态：persist + 3 订阅者（手机 ws + web + CloudClient.onEnv 同形计数器）
    {
      const bus = new EventBus({ persistPath: persist });
      let hits = 0;
      const unsubs = [0, 1, 2].map(() => bus.subscribe(() => { hits++; }));
      const st = benchBatch(() => { for (let i = 0; i < BATCH; i++) bus.emit(`sess-${i % 40}`, "SESSION_LOG", logPayload(i)); }, BATCH);
      const bytes = statSync(persist).size;
      row("eventbus", "emit+persist+3subs (per-op)", "µs", st, BATCH, `全程累计落盘 ${(bytes / 1048576).toFixed(1)}MB；hits=${hits}`);
      unsubs.forEach((u) => u());
    }
    // ② 纯内存（无 persistPath——隔离落盘成本）
    {
      const bus = new EventBus({ });
      let hits = 0;
      const unsubs = [0, 1, 2].map(() => bus.subscribe(() => { hits++; }));
      const st = benchBatch(() => { for (let i = 0; i < BATCH; i++) bus.emit(`sess-${i % 40}`, "SESSION_LOG", logPayload(i)); }, BATCH);
      row("eventbus", "emit mem-only +3subs (per-op)", "µs", st, BATCH, `hits=${hits}`);
      unsubs.forEach((u) => u());
    }
    // ③ 重连补发扫描（replayAfter：500 帧环形缓冲全滤）
    {
      const bus = new EventBus({ persistPath: undefined });
      for (let i = 0; i < 500; i++) bus.emit("sess-x", "SESSION_LOG", logPayload(i));
      const st = benchOp(() => bus.replayAfter(0), 2000);
      row("eventbus", "replayAfter(0) 500帧缓冲 (per-op)", "µs", st, 2000, "重连快路径扫描成本");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// =====================================================================
// S2 history-replay——boot 单遍流式 vs 旧三遍串联；运行期压缩批处理
// ======================================================================
function genEventsFile(path: string, sessions: number, logsPer: number, beatsPer: number): { lines: number; bytes: number } {
  // 生产形态合成：external/managed 各半；UPDATED 带 stats/usage/todos；LOG 带 id/detail（流式块原地替换链）
  const upd = (i: number) => ({ status: i % 5 === 0 ? "DONE" : "WORKING", action_summary: "编译 relay 并部署四面落点，验证锚收尾", stats: { files_changed: i % 7, lines_added: i * 13, lines_deleted: i % 3 }, usage: { input_tokens: 1200 + i, output_tokens: 340 + i, cache_read_input_tokens: 9000 + i, cache_creation_input_tokens: 800 }, todos: [{ id: String(i % 9), text: "补验收点进任务描述", status: i % 3 ? "pending" : "completed" }], updated_at: Date.now() - i * 1000 });
  const log = (s: number, i: number): LogEntry => ({ ts: Date.now() - (logsPer - i) * 500, kind: i % 3 === 0 ? "tool_use" : i % 3 === 1 ? "assistant_text" : "tool_result", id: `m-${s}-${i}`, text: "读取 relay/src/session-manager.ts 关键段并核对派单闸顺序，确认锁窗与冷却互斥语义无漂移。", tool: i % 3 === 0 ? "Read" : undefined, detail: i % 5 === 0 ? "file_path=C:/repo/relay/src/session-manager.ts offset=900 limit=175" : undefined });
  let seq = 0; const out: string[] = [];
  for (let s = 0; s < sessions; s++) {
    const sid = s % 2 === 0 ? `ext-${s.toString().padStart(4, "0")}abc` : `sess-${s.toString().padStart(4, "0")}`;
    out.push(JSON.stringify({ seq: ++seq, session_id: sid, ts: Date.now() - 86_400_000, type: "SESSION_CREATED", payload: { cwd: `C:/work/proj-${s}`, initial_prompt: "把 relay 核心路径基准跑起来并归档基线数据", model: "claude-sonnet-4-5", title: `基准会话 ${s}`, external: s % 2 === 0 } }));
    for (let u = 0; u < 30; u++) out.push(JSON.stringify({ seq: ++seq, session_id: sid, ts: Date.now() - 80_000_000 + u * 1000, type: "SESSION_UPDATED", payload: upd(u) }));
    for (let b = 0; b < beatsPer; b++) out.push(JSON.stringify({ seq: ++seq, session_id: sid, ts: Date.now() - 70_000_000 + b * 5000, type: "SESSION_HEARTBEAT", payload: {} }));
    for (let l = 0; l < logsPer; l++) out.push(JSON.stringify({ seq: ++seq, session_id: sid, ts: Date.now() - 60_000_000 + l * 1000, type: "SESSION_LOG", payload: log(s, l) }));
  }
  const body = out.join("\n") + "\n";
  writeFileSync(path, body, "utf8");
  return { lines: out.length, bytes: Buffer.byteLength(body) };
}

// =====================================================================
// S3 dispatch-lock——派单 worktree 锁面（acquire/claim/读/扫）
// ======================================================================
function suiteDispatchLock(): void {
  if (!want("dispatch-lock")) return;
  console.log("\n[ S3 dispatch-lock ] worktree 互斥锁面（W-ORG-DEFECTS 原子获取/陈锁接管/扫描收口）");
  const root = mkdtempSync(join(tmpdir(), "bench-wtlock-"));
  try {
    const W = 8;
    const wts: string[] = [];
    for (let i = 0; i < W; i++) {
      const d = join(root, `cc-deck-w-bench${i}`);
      mkdirSync(d, { recursive: true });
      wts.push(d);
    }
    const claim = (i: number) => ({ slug: `bench${i}`, dispatch_id: `d-bench-${i}`, session_id: `sess-${i}` });
    const N = 200;
    // ① 无主获取+清锁循环（link 原子上位）
    const st1 = benchBatch(() => {
      for (let i = 0; i < N; i++) {
        const w = wts[i % W];
        const r = acquireWorktreeLock(w, claim(i % W));
        if (!r.ok) throw new Error("acquire 应成功");
        if (!clearWorktreeLock(w, `d-bench-${i % W}`)) throw new Error("clear 失败");
      }
    }, N);
    row("dispatch-lock", "acquire→clear 循环 (per-op)", "µs", st1, N, "O_EXCL/link+mkdtemp+rm 全链");
    // ② 陈锁接管（tmp+rename+回读校验）
    const st2 = benchBatch(() => {
      for (let i = 0; i < N; i++) {
        const w = wts[i % W];
        writeWorktreeLock(w, { ...claim(i % W), dispatch_id: undefined, created_at: Date.now() - 3 * 3600_000, expires_at: Date.now() - 3600_000 });
        const r = claimWorktreeLock(w, claim(i % W));
        if (!r.ok) throw new Error("接管应成功");
        clearWorktreeLock(w, `d-bench-${i % W}`);
      }
    }, N);
    row("dispatch-lock", "陈锁接管 claim→takeOverStale (per-op)", "µs", st2, N, "mkdtemp+write+rename+回读");
    // ③ 读锁（热路径：dispatchWorker 派单预检）
    acquireWorktreeLock(wts[0], claim(0));
    const st3 = benchOp(() => readWorktreeLock(wts[0]), 2000);
    row("dispatch-lock", "readWorktreeLock (per-op)", "µs", st3, 2000, "JSON.parse 小文件");
    clearWorktreeLock(wts[0], "d-bench-0");
    // ④ 收口扫描（8 棵树空锁面=纯 readdir+existsSync——生产常态：收口单的锁多已随树清理；
    //    带「他人活锁跳过」路径会打 console 留痕，混进计时面故不在此测）
    const st4 = benchOp(() => scanClearWorktreeLocks("d-other", root), 300);
    row("dispatch-lock", "scanClearWorktreeLocks 8 目录空锁面 (per-op)", "µs", st4, 300, "收口边 O(目录数)");
  } finally { rmSync(root, { recursive: true, force: true }); }
}

// =====================================================================
// S4 turnspool——断电窗补账 spool 读写（hooks append-only 落档 / relay drain 消费）
// ======================================================================
function suiteTurnspool(): void {
  if (!want("turnspool")) return;
  console.log("\n[ S4 turnspool ] turn-spool/*.jsonl 写档与 drain 回放（#199 断电窗补账形态）");
  const dir = mkdtempSync(join(tmpdir(), "bench-spool-"));
  try {
    const FILES = 40, RECS = 25;
    const rec = (f: number, i: number) => JSON.stringify({ sid: `sess-${f}`, key: `turn_end|${f}|${i}`, ts: Date.now(), summary: "worker 回合结束外报：diff+行号+自测证据齐", stats: { turns: i + 1 } });
    // ① 写档形态（hooks 侧 append-only，appendLine 同形）
    let bytes = 0;
    const st1 = benchBatch(() => {
      bytes = 0;
      for (let f = 0; f < FILES; f++) {
        const p = join(dir, `spool-${f}.jsonl`);
        for (let i = 0; i < RECS; i++) { const line = rec(f, i) + "\n"; appendFileSync(p, line, "utf8"); bytes += line.length; }
      }
      for (let f = 0; f < FILES; f++) rmSync(join(dir, `spool-${f}.jsonl`), { force: true });
    }, FILES * RECS);
    row("turnspool", "spool 写档 appendFileSync (per-rec)", "µs", st1, FILES * RECS, `${(bytes / 1048576).toFixed(2)}MB/轮（写完即清，防下轮垫背）`);
    // ② drain 形态（drainTurnSpool 同形：逐文件 readFileSync→split→JSON.parse→rm）
    const st2 = benchBatch(() => {
      for (let f = 0; f < FILES; f++) {
        const p = join(dir, `spool-${f}.jsonl`);
        for (let i = 0; i < RECS; i++) appendFileSync(p, rec(f, i) + "\n", "utf8");
      }
      let n = 0;
      for (const f of readdirSync(dir)) {
        if (!f.endsWith(".jsonl")) continue;
        const full = join(dir, f);
        for (const line of readFileSync(full, "utf8").split("\n")) {
          if (!line.trim()) continue;
          const j = JSON.parse(line) as { sid?: string; key?: string };
          if (j?.sid && j.key) n++;
        }
        rmSync(full, { force: true });
      }
      if (n !== FILES * RECS) throw new Error(`drain 计数 ${n}≠${FILES * RECS}`);
    }, FILES * RECS);
    row("turnspool", "drain 消费 read+parse+rm (per-rec)", "µs", st2, FILES * RECS, `${FILES} 文件×${RECS} 条/轮`);
    // ③ 单条 append 延迟（每回合一次的落档成本）
    const p1 = join(dir, "one.jsonl");
    const st3 = benchOp(() => appendFileSync(p1, rec(0, 0) + "\n", "utf8"), 500);
    row("turnspool", "单条 appendFileSync (per-op)", "µs", st3, 500, "CLI 钩子回合末落档形态");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// =====================================================================
// S5 twin-guard——孪生审计查表（twinAuditPairs）与 W-SESSIONMUTEX 进程探测
// ======================================================================
function suiteTwinGuard(): void {
  if (!want("twin-guard")) return;
  console.log("\n[ S5 twin-guard ] 孪生审计查表（bridge.twinAuditPairs）+ sessionTwinWhy 守卫 + cliHostAlive 探测");
  // ① twinAuditPairs 查表微基准（bridge.ts:1329 热分支同形：get 命中→比对→count++）
  {
    const m = new Map<string, { prev: number; ev: number; count: number }>();
    for (let i = 0; i < 200; i++) m.set(`ext-${i.toString().padStart(4, "0")}`, { prev: 1000 + i, ev: 2000 + i, count: 1 });
    const N = 200_000;
    const st = benchBatch(() => {
      for (let i = 0; i < N; i++) {
        const id = `ext-${(i % 200).toString().padStart(4, "0")}`;
        const r = m.get(id);
        if (r && r.prev === 1000 + (i % 200)) r.count += 1;
        else m.set(id, { prev: 1, ev: 2, count: 1 });
      }
    }, N);
    row("twin-guard", "twinAuditPairs get/set+count (per-op)", "ns", st, N, "Map 命中主路径（200 键规模）");
  }
  // ② sessionTwinWhy 纯路径（无 pid——resumePending/agent 常态短路）
  {
    const s = { resumePending: 0, agent: null, state: { cli_pid: undefined } };
    const N = 200_000;
    const st = benchBatch(() => { for (let i = 0; i < N; i++) sessionTwinWhy(s as never); }, N);
    row("twin-guard", "sessionTwinWhy 无 pid 纯路径 (per-op)", "ns", st, N, "reviveEligible 前置闸每次扫描必经");
  }
  // ③ cliHostAlive 探测——修项一（探测批量化/记忆化）后三层读数。冷（CCR_PROBE_TTL_MS=0
  //    关记忆化=每探测全价 spawn）对齐修前基线口径；热=生产缺省（3s 事实窗内命中）；
  //    revive 扫描形态=autoRevive 每轮候选研判（多死 pid+少数活 pid 带锚）。样本数压到
  //    10×2 轮（ms 级操作 cv 低）防总时长爆炸。
  {
    const N = 10;
    process.env.CCR_PROBE_TTL_MS = "0"; // 冷口径：关事实记忆化（修前=唯一形态）
    const stDeadCold = benchOp(() => cliHostAlive(4000000 + Math.floor(Math.random() * 100)), N, 2); // 极端大 pid：必无此进程
    row("twin-guard", "cliHostAlive 死 pid 探测·冷 (per-op)", "µs", stDeadCold, N, "kill(0) ESRCH 短路零 spawn（与记忆化无关的独立快路径；修前同口径=~0.4s spawn/次）");
    const stLiveCold = benchOp(() => cliHostAlive(process.pid), N, 2); // 本进程=node：映像匹配=活
    row("twin-guard", "cliHostAlive 活 pid 探测·冷 (per-op)", "ms", stLiveCold, N, "关记忆化=修前形态（tasklist/ps spawn＋锚另计）");
    delete process.env.CCR_PROBE_TTL_MS; // 热口径：生产缺省（kill(0) 现查＋3s 事实窗）
    const stLiveWarm = benchOp(() => cliHostAlive(process.pid), N, 2);
    row("twin-guard", "cliHostAlive 活 pid 探测·热 (per-op)", "µs", stLiveWarm, N, "3s 事实窗内（映像/锚=生命期不变量；死讯恒 kill(0) 现查零延迟，冷热同形）");
    // revive 扫描形态：30 候选（27 死 pid＋3 次活 pid 带锚）一轮全研判
    const anchor = procStartTime(process.pid) ?? 0;
    const cands = Array.from({ length: 30 }, (_, i) => i < 3 ? { pid: process.pid, a: anchor } : { pid: 4_000_000 + i, a: anchor });
    const stScan = benchOp(() => { for (const c of cands) cliHostAlive(c.pid, c.a); }, 10, 2);
    row("twin-guard", "revive 扫描 30 候选（27 死+3 活锚） (per-scan)", "ms", stScan, 10, "autoRevive 候选研判形态；修前实测均摊 ~1s/候选（锚 PowerShell 主导）×30≈30s");
  }
}

// =====================================================================
// S6 bridge-pure——bridge 帧变换纯函数（每 hook 事件/每流帧必经）
// ======================================================================
function suiteBridgePure(): void {
  if (!want("bridge-pure")) return;
  console.log("\n[ S6 bridge-pure ] deriveStreamFrame 流帧增量 / mapBridgeActivity 活动映射");
  {
    const prev = Array.from({ length: 40 }, (_, i) => `line ${i} of terminal capture with some width padding`);
    const next = [...prev, "new line 41", "new line 42"];
    const N = 200_000;
    const st1 = benchBatch(() => { for (let i = 0; i < N; i++) deriveStreamFrame(prev, next); }, N);
    row("bridge-pure", "deriveStreamFrame 尾部追加 (per-op)", "ns", st1, N, "40→42 行增量");
    const st2 = benchBatch(() => { for (let i = 0; i < N; i++) deriveStreamFrame(prev, prev.slice()); }, N);
    row("bridge-pure", "deriveStreamFrame 前缀稳定 (per-op)", "ns", st2, N, "40=40 行");
  }
  {
    const input = { event: "PostToolUse", tool: "Bash", text: "npm ci 完成：依赖装齐，tsx 可用（warn 两条 install-scripts 被闸）", ts: Date.now() - 500, occurred_at: Date.now() - 500, now: Date.now() };
    const N = 100_000;
    const st = benchBatch(() => { for (let i = 0; i < N; i++) mapBridgeActivity(input); }, N);
    row("bridge-pure", "mapBridgeActivity PostToolUse (per-op)", "ns", st, N, "mapActivityState 全链");
  }
}

// =====================================================================
// S7 transcript-delta——pushAssistantTexts 同形转录增量读（5s 轮询×每外部会话）
// ======================================================================
function suiteTranscript(): void {
  if (!want("transcript-delta")) return;
  console.log("\n[ S7 transcript-delta ] 转录增量读（statSync+偏移读+行扫——bridge 5s 轮询面）");
  const dir = mkdtempSync(join(tmpdir(), "bench-tx-"));
  try {
    const file = join(dir, "tx.jsonl");
    // 生产形态合成行（Claude transcript 行 ~1-2KB：uuid/ts/type/message 结构）
    const line = (i: number) => JSON.stringify({ parentUuid: null, isSidechain: false, userType: "external", cwd: "C:/work/proj", sessionId: "tx-1", version: 3, uuid: `u-${i}`, type: i % 2 ? "assistant" : "user", message: { id: `msg_${i}`, role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: "分析派单闸顺序并核对锁窗语义，确认互斥与冷却无漂移后收尾归档。" }], usage: null }, ts: new Date(Date.now() - 3600_000 + i * 100).toISOString() });
    const LINES = 3000;
    const body = Array.from({ length: LINES }, (_, i) => line(i)).join("\n") + "\n";
    writeFileSync(file, body, "utf8");
    const mb = statSync(file).size / 1048576;
    // ① 首读水合（offset 缺失→回看 512KB 尾窗——重启后首扫形态）
    {
      const offsets = new Map<string, number>();
      let readBytes = 0;
      const st = benchOp(() => {
        const fstat = statSync(file);
        const size = fstat.size;
        const start = Math.max(0, size - 512 * 1024);
        readBytes = size - start;
        const fd = openSync(file, "r");
        const buf = Buffer.alloc(size - start);
        readSync(fd, buf, 0, size - start, start);
        closeSync(fd);
        const raw = buf.toString("utf-8");
        const end = raw.lastIndexOf("\n");
        offsets.set("tx", start + Buffer.byteLength(raw.slice(0, end + 1), "utf-8"));
      }, 30, 3);
      row("transcript-delta", "首读水合 512KB 尾窗 (per-op)", "ms", st, 30, `${mb.toFixed(1)}MB 文件；实际回读 ${(readBytes / 1024).toFixed(0)}KB`);
    }
    // ② 增量读（稳态每 5s 每会话成本；**append 供料在计时区外**——定制采样器，
    //    pushAssistantTexts 的 stat+open+偏移 read+close+行扫才是被测面）
    {
      const offsets = new Map<string, number>([["tx", statSync(file).size]]);
      const N = 200;
      const readDelta = (): void => {
        const fstat = statSync(file);
        const size = fstat.size;
        const start = offsets.get("tx") ?? 0;
        if (start > size) throw new Error("offset 回退");
        const fd = openSync(file, "r");
        const buf = Buffer.alloc(size - start);
        readSync(fd, buf, 0, size - start, start);
        closeSync(fd);
        const raw = buf.toString("utf-8");
        const end = raw.lastIndexOf("\n");
        offsets.set("tx", start + Buffer.byteLength(raw.slice(0, end + 1), "utf-8"));
        if (!raw.split("\n").some((l) => l.trim())) throw new Error("无新行");
      };
      const roundsArr: Stats[] = [];
      for (let r = 0; r < ROUNDS; r++) {
        const xs: number[] = [];
        for (let i = 0; i < N; i++) {
          appendFileSync(file, line(LINES) + "\n" + line(LINES) + "\n", "utf8"); // 供料（不计时）
          const a = performance.now();
          readDelta();
          xs.push(performance.now() - a);
        }
        roundsArr.push(statsOf(xs, 0));
      }
      roundsArr.sort((a, b) => a.mean - b.mean);
      const st = roundsArr[Math.floor(roundsArr.length / 2)];
      row("transcript-delta", "增量读 +2 行 (per-op)", "µs", st, N, "stat+open+read+close+行扫（append 供料不计时）");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// =====================================================================
// S8 logs-window——会话窗预算 funnel（P1-1/P1-2 高水线批，perf-baseline §5.1 修项）
// ======================================================================
function suiteLogsWindow(): void {
  if (!want("logs-window")) return;
  console.log("\n[ S8 logs-window ] 窗预算 funnel 计账成本＋A/B 对照（修前=裸 push＋计数帽内联 splice）");
  const small = (i: number): LogEntry => ({ ts: Date.now() - (5000 - i) * 500, kind: i % 2 ? "assistant_text" : "user_message", id: `m-${i}`, text: "核对派单闸顺序与锁窗语义，确认互斥与冷却无漂移后收尾归档。" });
  const heavy = (i: number): LogEntry => ({ ts: Date.now() - (5000 - i) * 500, kind: "tool_result", id: `h-${i}`, text: `工具结果 ${i}`, detail: "D".repeat(4000) });
  // ① A/B 同跑：典型窗（小条目）修后 funnel vs 修前裸形态（push＋计数帽 splice）——
  //    稳态=帽上每 push 一次裁一次的形态（append+trim 全链）
  {
    const N = 5000;
    const bounded = { logs: [] as LogEntry[], logsBytes: 0 };
    const st1 = benchBatch(() => { for (let i = 0; i < N; i++) pushLogBounded(bounded, small(i)); }, N);
    row("logs-window", "pushLogBounded 小条目·帽上稳态 (per-op)", "µs", st1, N, `窗恒 ${LOGS_WINDOW_COUNT} 条；修前同形态见下行 A/B`);
    const legacy = { logs: [] as LogEntry[] };
    const st2 = benchBatch(() => {
      for (let i = 0; i < N; i++) {
        legacy.logs.push(small(i));
        if (legacy.logs.length > LOGS_WINDOW_COUNT) legacy.logs.splice(0, legacy.logs.length - LOGS_WINDOW_COUNT);
      }
    }, N);
    row("logs-window", "修前裸 push＋计数帽 splice·同形态 (per-op)", "µs", st2, N, "A/B 对照腿（修前行为重建）");
  }
  // ② 重窗字节帽成本：4KB detail 条目灌到字节帽上稳态（计账+两维裁全链）
  {
    const N = 3000;
    const bounded = { logs: [] as LogEntry[], logsBytes: 0 };
    const st = benchBatch(() => { for (let i = 0; i < N; i++) pushLogBounded(bounded, heavy(i)); }, N);
    const mb = bounded.logs.reduce((a, e) => a + entryBytes(e), 0) / 1048576;
    row("logs-window", "pushLogBounded 4KB 条目·字节帽上稳态 (per-op)", "µs", st, N, `窗稳态 ${bounded.logs.length} 条/${mb.toFixed(1)}MB（P1-1 帽内）`);
  }
  // ③ 归档裁留（P1-2 主刀，冷路径一次性）：1500 条满窗裁留 50——预铺窗池轮转，
  //    每窗只裁一次（幂等二裁是零工作空读），供料不进计时面
  {
    const POOL = 100; // ＞冷样本+3 轮×30 采样的总调用数，保证每窗只裁一次
    const pool = Array.from({ length: POOL }, () => ({ logs: Array.from({ length: 1500 }, (_, i) => small(i)), logsBytes: undefined as number | undefined }));
    let k = 0;
    const st = benchOp(() => { archiveTrimLogs(pool[k % POOL]); k++; }, 30, 3);
    row("logs-window", "archiveTrimLogs 满窗裁留 50（冷路径） (per-op)", "µs", st, 30, "每 sweep 每归档卡一次；含惰性建账（WeakMap 首算）");
  }
}

// =====================================================================
// main
// ======================================================================
async function main(): Promise<void> {
  const t0 = performance.now();
  console.log(`relay-core bench｜node ${process.version}｜${platform()}/${arch} ${release()}｜CPU ${cpus()[0]?.model ?? "?"}×${cpus().length}｜mem ${(totalmem() / 1073741824).toFixed(0)}GB`);
  console.log(`env 清洗：${scrubbed.length ? scrubbed.join(",") : "（无 CCR_* 在场）"}｜rounds=${ROUNDS}`);

  suiteEventbus();

  // history 用 async 直驱（bootReplayFile 是 Promise）
  if (want("history")) {
    console.log("\n[ S2 history-replay ] boot 单遍流式 bootReplayFile vs 旧三遍（loadEvents→compactEvents→reduceHistory）；6h 压缩批");
    const dir = mkdtempSync(join(tmpdir(), "bench-hist-"));
    try {
      const file = join(dir, "events.ndjson");
      const SESSIONS = 40, LOGS = 600, BEATS = 120;
      const gen = genEventsFile(file, SESSIONS, LOGS, BEATS);
      const mb = gen.bytes / 1048576;
      console.log(`  fixture: ${gen.lines} 行 / ${mb.toFixed(1)}MB（${SESSIONS} 会话 × 1 CREATED+30 UPD+${BEATS} HB+${LOGS} LOG）`);
      const heap0 = process.memoryUsage().heapUsed;
      const r1 = await bootReplayFile(file);
      const heapStream = process.memoryUsage().heapUsed - heap0;
      const walls: number[] = [];
      for (let r = 0; r < 3; r++) { const a = performance.now(); await bootReplayFile(file); walls.push(performance.now() - a); }
      const st1 = statsOf(walls, walls[0]);
      row("history", "bootReplayFile 流式单遍 (wall)", "ms", st1, 1, `${mb.toFixed(1)}MB → ${(mb / (st1.p50 / 1000)).toFixed(1)}MB/s；kept=${r1.kept.length} sessions=${r1.sessions.size} compacted=${r1.compacted}`);
      const heap1 = process.memoryUsage().heapUsed;
      const st2 = benchBatch(() => { const prior = loadEvents(file); const kept = compactEvents(prior); void reduceHistory(kept); }, 1, 3);
      const heapTriple = process.memoryUsage().heapUsed - heap1;
      row("history", "旧三遍串联 (wall)", "ms", st2, 1, `加速比（三遍/流式）= ${(st2.p50 / st1.p50).toFixed(2)}×；堆驻留 粗测 流式 Δ=${(heapStream / 1048576).toFixed(0)}MB vs 三遍 Δ=${(heapTriple / 1048576).toFixed(0)}MB`);
      const st3 = benchBatch(() => {
        const copy = join(dir, `copy-${Math.random().toString(36).slice(2)}.ndjson`);
        copyFileSync(file, copy);
        const r = compactEventsFile(copy, 0, { archiveDir: join(dir, "arch") });
        if (r) rmSync(copy, { force: true });
      }, 1, 3);
      row("history", "compactEventsFile 压缩+归档+重写 (wall)", "ms", st3, 1, `同款输入 ${mb.toFixed(1)}MB（prior 全量进→kept 出→归档弃段→tmp+rename 重写）`);

      // ---- 生产量级档（~40MB）：41MB 级 events 的 boot 实况口径（7 天心跳+封顶日志窗）----
      const fileP = join(dir, "events-prod.ndjson");
      const genP = genEventsFile(fileP, 40, 1500, 2400); // 1500=MAX_LOGS_PER_SESSION 封顶窗；2400 HB≈3.3h×5s
      const mbp = genP.bytes / 1048576;
      console.log(`  fixture(prod): ${genP.lines} 行 / ${mbp.toFixed(1)}MB`);
      const wallsp: number[] = [];
      for (let r = 0; r < 3; r++) { const a = performance.now(); await bootReplayFile(fileP); wallsp.push(performance.now() - a); }
      const st1p = statsOf(wallsp, wallsp[0]);
      row("history", "bootReplayFile 流式单遍·生产量级 (wall)", "ms", st1p, 1, `${mbp.toFixed(1)}MB → ${(mbp / (st1p.p50 / 1000)).toFixed(1)}MB/s`);
      const st2p = benchBatch(() => { const prior = loadEvents(fileP); const kept = compactEvents(prior); void reduceHistory(kept); }, 1, 3);
      row("history", "旧三遍串联·生产量级 (wall)", "ms", st2p, 1, `加速比（三遍/流式）= ${(st2p.p50 / st1p.p50).toFixed(2)}×`);
      const st3p = benchBatch(() => {
        const copy = join(dir, `copyp-${Math.random().toString(36).slice(2)}.ndjson`);
        copyFileSync(fileP, copy);
        const r = compactEventsFile(copy, 0, { archiveDir: join(dir, "arch") });
        if (r) rmSync(copy, { force: true });
      }, 1, 3);
      row("history", "compactEventsFile·生产量级 (wall)", "ms", st3p, 1, `同款输入 ${mbp.toFixed(1)}MB`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  suiteDispatchLock();
  suiteTurnspool();
  suiteTwinGuard();
  suiteBridgePure();
  suiteTranscript();
  suiteLogsWindow();

  const wall = ((performance.now() - t0) / 1000).toFixed(1);
  // ---------- 归档 ----------
  const meta = {
    generatedAt: new Date().toISOString(),
    tag: TAG,
    node: process.version,
    platform: `${platform()}/${arch} ${release()}`,
    cpu: cpus()[0]?.model ?? "unknown",
    cpuCount: cpus().length,
    memGB: +(totalmem() / 1073741824).toFixed(1),
    hostname: hostname(),
    rounds: ROUNDS,
    scrubbedEnv: scrubbed,
    totalWallSec: +wall,
  };
  const json = { meta, rows };
  const outFile = join(OUT_DIR, `baseline-${new Date().toISOString().slice(0, 10)}.${TAG}.json`);
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(outFile, JSON.stringify(json, null, 2), "utf8");
  console.log(`\n完成：${rows.length} 行基准｜总耗时 ${wall}s｜JSON → ${outFile}`);
}

await main();
