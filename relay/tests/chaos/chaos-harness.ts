// chaos-harness.ts —— 混沌/故障注入套件共享底座（2026-12-09，Orca chaos 线首轮）。
//
// 定位：relay↔agent↔console 三链 harness 级注入的公共件——真 relay 子进程（tsx 直跑
// src/index.ts）、真 agent 子进程（fake-cli.js 经 CC_DECK_CLAUDE_PATH 被 SDK 拉起）、
// 真 console 腿（ws 客户端走生产握手 /ws?token=&last_seq=）。全部注入只落在本地可弃
// tmp 目录/本套件自起的子进程/容器网络面（红线：不碰宿主盘、不碰生产 relay/云桥——
// CCR_CLOUD_URL="" 钉死云桥禁用）。
//
// 复用面：
//   - Recorder：断言账本（ok/fail + 证据串），exit code 汇总，报告 JSON 落盘
//   - startRelay()：隔离 DATA/ORG/ARTIFACTS 的真 relay 子进程（detached 进程组，kill9
//     可整组杀），stdout/stderr 逐行入账，waitForLog 支持断言启动失败面/接管日志
//   - ConsoleClient：生产握手 console 腿（SNAPSHOT/replay 感知 + COMMAND_ACK 等待）
//   - probeRelayIdentity()：三层身份探（lock pid==spawn pid / token 探针 200 / 自家
//     应答），conn-stability 同款语义的容器内简化版
//   - eventsOf()：直读 DATA/events.ndjson（重启回放源断言）
//
// 运行面：本套件按容器口径开发（Docker --cap-add=NET_ADMIN --tmpfs，见 run-container.sh
// / Dockerfile）；纯进程/文件类场景（kill9/config）在裸 Linux 亦可直跑，netcut/diskfull
// 的能力探测失败时场景红跳过（诚实红，不假绿）。

import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

export const CHAOS_DIR = fileURLToPath(new URL(".", import.meta.url));
export const RELAY_DIR = resolve(CHAOS_DIR, "..", "..");
export const TSX_CLI = join(RELAY_DIR, "node_modules", "tsx", "dist", "cli.mjs");
export const FAKE_CLI = join(CHAOS_DIR, "fake-cli.js");

// ---------------------------------------------------------------------------
// 断言账本
// ---------------------------------------------------------------------------

export interface Check { section: string; name: string; ok: boolean; detail: string; skipped?: boolean }

export class Recorder {
  private checks: Check[] = [];
  private section = "";
  private t0 = Date.now();
  section_(name: string): void { this.section = name; console.log(`\n# ${name}`); }
  ok(name: string, detail = ""): void {
    this.checks.push({ section: this.section, name, ok: true, detail });
    console.log(`  ok - ${name}${detail ? `（${detail}）` : ""}`);
  }
  fail(name: string, detail = ""): void {
    this.checks.push({ section: this.section, name, ok: false, detail });
    console.error(`  FAIL: ${name}${detail ? `（${detail}）` : ""}`);
  }
  skip(name: string, detail = ""): void {
    this.checks.push({ section: this.section, name, ok: true, skipped: true, detail });
    console.log(`  SKIP: ${name}${detail ? `（${detail}）` : ""}`);
  }
  assert(cond: boolean, name: string, detail = ""): void { cond ? this.ok(name, detail) : this.fail(name, detail); }
  get passCount(): number { return this.checks.filter((c) => c.ok && !c.skipped).length; }
  get failCount(): number { return this.checks.filter((c) => !c.ok).length; }
  get skipCount(): number { return this.checks.filter((c) => c.skipped).length; }

  /** 汇总：exit code + 报告 JSON 落盘（基线报告的证据源）。 */
  finish(suite: string, reportDir: string): number {
    const durS = ((Date.now() - this.t0) / 1000).toFixed(1);
    const summary = {
      suite, started_at: new Date(this.t0).toISOString(), duration_s: Number(durS),
      pass: this.passCount, fail: this.failCount, skip: this.skipCount,
      checks: this.checks,
    };
    try {
      mkdirSync(reportDir, { recursive: true });
      const p = join(reportDir, `${suite}.json`);
      writeFileSync(p, JSON.stringify(summary, null, 2) + "\n");
      console.log(`\n== ${suite} 汇总：${this.passCount} ok / ${this.failCount} FAIL / ${this.skipCount} SKIP（${durS}s，报告 ${p}）==`);
    } catch (e) {
      console.error(`报告落盘失败（不影响判定）：${e instanceof Error ? e.message : String(e)}`);
      console.log(`\n== ${suite} 汇总：${this.passCount} ok / ${this.failCount} FAIL / ${this.skipCount} SKIP（${durS}s）==`);
    }
    return this.failCount > 0 ? 1 : 0;
  }
}

// ---------------------------------------------------------------------------
// 小件
// ---------------------------------------------------------------------------

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn: () => boolean, ms = 10_000, every = 100): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await wait(every); }
  return fn();
}

export function pickPort(): number { return 20_000 + Math.floor(Math.random() * 20_000); }

export function freshBase(tag: string): string {
  const d = mkdtempSync(join(tmpdir(), `chaos-${tag}-`));
  for (const sub of ["data", "org", "artifacts", "anchor"]) mkdirSync(join(d, sub), { recursive: true });
  return d;
}

export function pidAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** 容器内递归找某 pid 的直接子进程（/proc/<pid>/task/<pid>/children）。 */
export function childPidsOf(pid: number): number[] {
  try {
    const raw = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf-8").trim();
    return raw ? raw.split(/\s+/).map(Number).filter((n) => n > 0) : [];
  } catch { return []; }
}

/** 进程映像名（/proc/<pid>/comm）——agent 孤儿探测的映像校验腿。 */
export function procComm(pid: number): string | null {
  try { return readFileSync(`/proc/${pid}/comm`, "utf-8").trim(); } catch { return null; }
}

// ---------------------------------------------------------------------------
// relay 子进程
// ---------------------------------------------------------------------------

export interface RelayEnvSpec {
  port: number;
  token: string;
  dataDir: string;
  orgDir: string;
  artifactsDir: string;
  anchorDir: string;
}

export interface RelayProc {
  pid: number;
  /** lock 内的**真 relay 进程** pid（tsx 是 wrapper+child 两层——spawn pid 只是 wrapper；
   *  relay.lock 由真进程自写=index.ts 单实例锁语义的权威身份，kill「本体」以此为准）。 */
  realPid(): number | null;
  proc: ChildProcess;
  env: RelayEnvSpec;
  logs: string[];
  logFile: string;
  waitForLog(re: RegExp, ms?: number): Promise<string | null>;
  waitReady(ms?: number): Promise<boolean>;
  kill9(): void;
  killBodyOnly(): void;
  sigterm(): void;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  alive(): boolean;
}

/** 读 data/relay.lock 的 pid（真 relay 身份锚；无锁/坏锁=null）。 */
export function lockPidOf(dataDir: string): number | null {
  try {
    const n = Number(readFileSync(join(dataDir, "relay.lock"), "utf-8").trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch { return null; }
}

export function relayEnvSpec(base: string, port: number, token: string): RelayEnvSpec {
  return {
    port, token,
    dataDir: join(base, "data"),
    orgDir: join(base, "org"),
    artifactsDir: join(base, "artifacts"),
    anchorDir: join(base, "anchor"),
  };
}

export async function startRelay(
  spec: RelayEnvSpec,
  opts: { extraEnv?: Record<string, string | undefined>; label?: string } = {},
): Promise<RelayProc> {
  const label = opts.label ?? "relay";
  const env: Record<string, string> = {
    ...process.env,
    PATH: `${join(RELAY_DIR, "node_modules", ".bin")}:/usr/local/bin:/usr/bin:/bin`,
    // 隔离三件套 + 红线钉死：云桥禁用（绝不连生产公共桥）、json 存储档（容器无
    // better-sqlite3 原生绑定）、agent 腿指向 fake-cli.js（SDK 经 CC_DECK_CLAUDE_PATH
    // 以 node 拉起——真子进程，可被 kill -9）
    CCR_DATA_DIR: spec.dataDir,
    CCR_ORG_DIR: spec.orgDir,
    CCR_ARTIFACTS_DIR: spec.artifactsDir,
    CCR_CLOUD_URL: "",
    CCR_PORT: String(spec.port),
    CCR_TOKEN: spec.token,
    CCR_STORAGE_READ_MODE: "json",
    CCR_NO_TITLE_GEN: "1",
    CCR_NO_HEADLESS_SPAWN: "1",
    CCR_NO_DISPATCH_SWEEP: "1",
    CCR_EMPLOYEE_CONFIG_DIR: "auto",
    CC_DECK_CLAUDE_PATH: FAKE_CLI,
    ...Object.fromEntries(Object.entries(opts.extraEnv ?? {}).filter(([, v]) => v !== undefined) as [string, string][]),
  };
  delete env.CCR_PARENT_PID; delete env.CCR_RELAY_CHILD; delete env.CCR_CWD;
  const logFile = join(spec.dataDir, `${label}-stdout.log`);
  const logs: string[] = [];
  const proc = spawn(process.execPath, [TSX_CLI, "src/index.ts"], {
    cwd: RELAY_DIR, env, detached: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const onLine = (b: Buffer) => {
    for (const line of b.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      logs.push(line);
    }
  };
  proc.stdout!.on("data", onLine);
  proc.stderr!.on("data", onLine);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => {
    proc.once("exit", (code, signal) => res({ code, signal }));
  });
  const handle: RelayProc = {
    pid: proc.pid!,
    realPid: () => lockPidOf(spec.dataDir),
    proc, env: spec, logs, logFile,
    waitForLog: async (re, ms = 10_000) => {
      const hit = logs.find((l) => re.test(l));
      if (hit) return hit;
      const okw = await waitFor(() => logs.some((l) => re.test(l)), ms, 100);
      return okw ? logs.find((l) => re.test(l)) ?? null : null;
    },
    waitReady: (ms = 25_000) => waitRelayReady(spec, ms),
    kill9: () => { try { process.kill(-handle.pid, "SIGKILL"); } catch { try { proc.kill("SIGKILL"); } catch {} } },
    killBodyOnly: () => { const rp = lockPidOf(spec.dataDir); try { process.kill(rp ?? handle.pid, "SIGKILL"); } catch { try { proc.kill("SIGKILL"); } catch {} } },
    sigterm: () => { try { process.kill(-handle.pid, "SIGTERM"); } catch { try { proc.kill("SIGTERM"); } catch {} } },
    exited,
    alive: () => pidAlive(handle.pid) || pidAlive(lockPidOf(spec.dataDir) ?? -1),
  };
  return handle;
}

// ---------------------------------------------------------------------------
// relay 身份探针
// ---------------------------------------------------------------------------

/** GET /api/relay-name?token= ——「ok」= 200 自家应答；「401」= 活着但 token 不符；「unreachable」= 口不通。 */
export function probeRelay(port: number, token: string, timeoutMs = 1500): Promise<"ok" | "401" | "unreachable"> {
  return new Promise((resolve_) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: `/api/relay-name?token=${encodeURIComponent(token)}`, timeout: timeoutMs },
      (res) => { res.resume(); resolve_(res.statusCode === 401 ? "401" : "ok"); },
    );
    req.on("timeout", () => { req.destroy(); resolve_("unreachable"); });
    req.on("error", () => resolve_("unreachable"));
  });
}

export async function waitRelayReady(spec: RelayEnvSpec, ms = 25_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await probeRelay(spec.port, spec.token)) === "ok") return true;
    await wait(150);
  }
  return false;
}

// ---------------------------------------------------------------------------
// console 腿（生产握手）
// ---------------------------------------------------------------------------

export interface Envelope { seq: number; session_id: string; ts: number; type: string; payload: any }

export interface ConsoleOpts { host?: string; lastSeq?: number; name?: string }

export class ConsoleClient {
  readonly envelopes: Envelope[] = [];
  lastSeq = 0;
  closed = false;
  closeCode: number | null = null;
  private ws!: WebSocket;
  private queue: { resolve: (e: Envelope) => void; pred: (e: Envelope) => boolean; timer: NodeJS.Timeout }[] = [];
  readonly name: string;

  private constructor(name: string) { this.name = name; }

  static async connect(port: number, token: string, opts: ConsoleOpts = {}): Promise<ConsoleClient> {
    const c = new ConsoleClient(opts.name ?? "console");
    const host = opts.host ?? "127.0.0.1";
    const lastSeq = opts.lastSeq ?? 0;
    await new Promise<void>((res, rej) => {
      c.ws = new WebSocket(`ws://${host}:${port}/ws?token=${encodeURIComponent(token)}${lastSeq ? `&last_seq=${lastSeq}` : ""}`);
      c.ws.once("open", () => res());
      c.ws.once("error", (e) => rej(e));
      setTimeout(() => { if (c.ws.readyState !== WebSocket.OPEN) rej(new Error("console connect timeout")); }, 8000);
    });
    c.ws.on("message", (raw) => {
      let env: Envelope;
      try { env = JSON.parse(raw.toString()) as Envelope; } catch { return; }
      // COMMAND_ACK 的回执字段在顶层（ws-server 发送面 {...ack} 平铺）——归一收进
      // payload，场景侧统一 e.payload.command_id/ok/session_id 消费
      if (env.type === "COMMAND_ACK") {
        env.payload = { ...(env.payload ?? {}), command_id: (env as any).command_id, ok: (env as any).ok, error: (env as any).error, session_id: (env as any).session_id };
      }
      c.envelopes.push(env);
      if (env.seq > c.lastSeq) c.lastSeq = env.seq;
      for (const q of [...c.queue]) {
        if (q.pred(env)) { clearTimeout(q.timer); c.queue.splice(c.queue.indexOf(q), 1); q.resolve(env); }
      }
    });
    c.ws.on("close", (code) => { c.closed = true; c.closeCode = code; });
    c.ws.on("error", () => undefined); // ws 上抛未监听 error 会炸进程——注入期的断连是被测对象
    return c;
  }

  send(type: string, payload: Record<string, unknown>): string {
    const command_id = `chaos-${Math.random().toString(36).slice(2, 10)}`;
    this.ws.send(JSON.stringify({ type, command_id, payload }));
    return command_id;
  }

  /** 发命令并等对应 COMMAND_ACK（ok 与否由调用方断言 payload）。 */
  async command(type: string, payload: Record<string, unknown>, ms = 8000): Promise<Envelope | null> {
    const id = this.send(type, payload);
    return this.waitEnv((e) => e.type === "COMMAND_ACK" && e.payload?.command_id === id, ms);
  }

  waitEnv(pred: (e: Envelope) => boolean, ms = 8000): Promise<Envelope | null> {
    const hit = [...this.envelopes].reverse().find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((res) => {
      const timer = setTimeout(() => {
        const late = [...this.envelopes].reverse().find(pred);
        const i = this.queue.findIndex((q) => q.timer === timer);
        if (i >= 0) this.queue.splice(i, 1);
        res(late ?? null);
      }, ms);
      this.queue.push({ resolve: res, pred, timer });
    });
  }

  async waitSessionEvent(sid: string, types: string[], ms = 10_000): Promise<Envelope | null> {
    return this.waitEnv((e) => e.session_id === sid && types.includes(e.type), ms);
  }

  /** SNAPSHOT（或 replay 起帧）里找回会话行。 */
  findSession(sid: string): any | undefined {
    const snap = [...this.envelopes].reverse().find((e) => e.type === "SNAPSHOT");
    return (snap?.payload?.sessions as any[])?.find((s) => s.session_id === sid);
  }

  async close(): Promise<void> {
    if (this.closed || this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((res) => { this.ws.once("close", () => res()); this.ws.close(); setTimeout(res, 2000); });
  }

  /** 强断（不挥手）——模拟断电/网线拔出形态。 */
  abort(): void { try { (this.ws as any)._socket?.destroy(); } catch { /* 已死 */ } }
}

// ---------------------------------------------------------------------------
// events.ndjson 直读（重启回放源断言）
// ---------------------------------------------------------------------------

export function readEvents(dataDir: string): Envelope[] {
  const p = join(dataDir, "events.ndjson");
  if (!existsSync(p)) return [];
  const out: Envelope[] = [];
  for (const line of readFileSync(p, "utf-8").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t) as Envelope); } catch { /* 损坏行——注入产物，调用方自断 */ }
  }
  return out;
}

export function eventsRawSize(dataDir: string): number {
  try { return readFileSync(join(dataDir, "events.ndjson")).length; } catch { return -1; }
}
