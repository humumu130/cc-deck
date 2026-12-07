// DEV-125 诊断 harness（night-arch，只读诊断件——不改产品行为）：
// relay 完整 boot 链重放丢逐条时间戳的复现器。隔离单测不复现（reduceHistory /
// dbRowsToReplayed 各自单测都过），本 harness 走**真 boot 链**：种子 events.ndjson
// （旧 ts 的 SESSION_LOG）＋ shadow 直写库行 → 子进程拉起 src/index.ts（真启动序）
// → WS 客户端收 SNAPSHOT → 检查 payload.logs[sid] 的逐条 ts 是否保留「48h 前」。
//
// 用法（cwd=relay/）：
//   tsx scripts/diag-dev125-replay-ts.ts <sandboxDir> <events|db>
// 输出：JSON 证据块（stdout）——seed/boot/probe 三段 + 逐条 ts 年龄表 + 判定。
//
// 设计要点：
//   · 沙盒三目录全隔离（dataDir/orgDir/tasksDir），不触 ~/.cc-deck 生产面；
//   · 种子会话 = external DONE（避开 reboot 中断改写噪声，聚焦 logs 合并面）；
//   · db 模式镜像生产灰度终态：READ=sqlite(缺省)/WRITE=db/IMPORT=off/BOOT_FROM=db；
//   · events 模式 = A/B 对照（缺省行为，预期旧 ts 保留）。

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";

const RELAY_DIR = resolve(import.meta.dirname, "..");
const require_ = createRequire(import.meta.url);
const WebSocket = (require_("ws") as typeof import("ws")).WebSocket;

const mode = process.argv[3] === "db" ? "db" : "events";
const sandbox = resolve(process.argv[2] ?? "/tmp/diag125-sandbox");
const PORT = 18925;
const TOKEN = "diag125token0000";
const SID = "diag125seed0001";
const H48 = 48 * 3600_000;

// ---------- 阶段 1：种子（events.ndjson + token + shadow 库行） ----------
function seed(): { seededAt: number; t0: number } {
  if (existsSync(sandbox)) rmSync(sandbox, { recursive: true, force: true });
  const dataDir = join(sandbox, "data");
  const orgDir = join(sandbox, "org");
  const tasksDir = join(sandbox, "tasks");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(orgDir, { recursive: true });
  mkdirSync(join(sandbox, "artifacts"), { recursive: true }); // DEV-224：artifacts 面沙盒目录（bootRelay env 钉配套）
  mkdirSync(tasksDir, { recursive: true });
  writeFileSync(join(dataDir, "token"), TOKEN, "utf-8");

  const now = Date.now();
  const t0 = now - H48; // 历史时刻：48h 前
  const env = (seq: number, ts: number, type: string, payload: unknown): string =>
    JSON.stringify({ seq, session_id: SID, ts, type, payload });
  const lines = [
    env(1, t0, "SESSION_CREATED", { cwd: "/tmp/diag125", initial_prompt: "诊断种子会话：48小时前的历史", model: "diag-model", title: "诊断种子·历史时间线", external: true, started_at: t0 }),
    env(2, t0 + 60_000, "SESSION_LOG", { kind: "user_message", text: "历史消息甲（48h 前发出）" }),
    env(3, t0 + 120_000, "SESSION_LOG", { kind: "assistant_text", text: "历史回复乙（48h 前答复）" }),
    env(4, t0 + 180_000, "SESSION_LOG", { kind: "tool_use", tool: "Bash", text: "历史工具调用丙" }),
    env(5, t0 + 240_000, "SESSION_UPDATED", { status: "DONE", action_summary: "历史收工", stats: { files_changed: 1, lines_added: 2, lines_deleted: 3 }, updated_at: t0 + 240_000 }),
  ];
  writeFileSync(join(dataDir, "events.ndjson"), lines.map((l) => l + "\n").join(""), "utf-8");

  // shadow 库行（生产=运行期 shadowWriteSession 持续落行；此处直接走同一写口种子一行）
  process.env.CCR_DATA_DIR = dataDir;
  process.env.CCR_ORG_DIR = orgDir;
  process.env.CCR_TASKS_DIR = tasksDir;
  return { seededAt: now, t0 };
}

async function seedDbRow(): Promise<void> {
  const { shadowWriteSession } = await import("../src/storage/session-write.js");
  shadowWriteSession({
    session_id: SID,
    relay_session_id: "",
    cwd: "/tmp/diag125",
    status: "DONE",
    model: "diag-model",
    title: "诊断种子·历史时间线",
    action_summary: "历史收工",
    started_at: Date.now() - H48,
    updated_at: Date.now() - H48 + 240_000,
    external: true,
    stats: { files_changed: 1, lines_added: 2, lines_deleted: 3 },
  } as never);
}

// ---------- 阶段 2：真 boot 链子进程 ----------
interface BootResult {
  relayLog: string[];
  exitCode: number | null;
}
function bootRelay(): { promise: Promise<BootResult>; child: ReturnType<typeof spawn> } {
  // 灰度 env 文件隔离（关键！）：缺省 ~/.cc-deck/relay-env.json 携生产灰度四键
  //（BOOT_FROM=db 等）——不指走它，"events 对照组"会被生产灰度污染成 db 组（本
  // harness 首跑即踩：对照组打出 [boot-from-db] 切源行）。db 组用沙盒文件**镜像
  // 生产机制**（同文件同四键），events 组指不存在文件=纯缺省。
  const envFile = join(sandbox, `relay-env-${mode}.json`);
  if (mode === "db") {
    writeFileSync(envFile, JSON.stringify({ CCR_BOOT_FROM: "db", CCR_SESSION_IMPORT: "off", CCR_SESSION_WRITE_MODE: "db", CCR_EVENTS_ARCHIVE: "on" }, null, 2), "utf-8");
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CCR_DATA_DIR: join(sandbox, "data"),
    CCR_ORG_DIR: join(sandbox, "org"),
    CCR_TASKS_DIR: join(sandbox, "tasks"),
    CCR_ARTIFACTS_DIR: join(sandbox, "artifacts"), // DEV-224（223 test-cbs 同型补钉）：子进程 argv=src/index.ts 四口闸全静默＋...process.env 带真 HOME——不钉则 artifacts 缺省落生产 ~/.cc-deck/artifacts
    CCR_PORT: String(PORT),
    CCR_BRIDGE_TOKEN: "diagbridge0000",
    CCR_RELAY_ENV_FILE: envFile, // events 组=不存在文件（boot-env existsSync 守卫直接跳过）
    CCR_CLOUD_URL: "",           // 云桥关闭
  };
  const child = spawn("./node_modules/.bin/tsx", ["src/index.ts"], { cwd: RELAY_DIR, env, stdio: ["ignore", "pipe", "pipe"] });
  const relayLog: string[] = [];
  const pump = (s: NodeJS.ReadableStream): void => {
    s.setEncoding("utf-8");
    let buf = "";
    s.on("data", (d: string) => {
      buf += d;
      const parts = buf.split("\n");
      buf = parts.pop() ?? "";
      for (const l of parts) relayLog.push(l);
    });
  };
  pump(child.stdout!);
  pump(child.stderr!);
  const promise = new Promise<BootResult>((res) => {
    child.on("exit", (code) => res({ relayLog, exitCode: code }));
  });
  return { promise, child };
}

// ---------- 阶段 3：WS 探针收 SNAPSHOT ----------
interface ProbeResult {
  attempts: number;
  found: boolean;
  status?: string;
  logs?: { kind: string; text: string; ts: number; ageMin: number }[];
  truncated?: number;
}
function probe(deadlineMs: number): Promise<ProbeResult> {
  return new Promise((res) => {
    const started = Date.now();
    let attempts = 0;
    const attempt = (): void => {
      if (Date.now() - started > deadlineMs) res({ attempts, found: false });
      attempts++;
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${TOKEN}`);
      const done = (r: ProbeResult): void => { try { ws.close(); } catch { /* noop */ } res(r); };
      const to = setTimeout(() => { try { ws.terminate(); } catch { /* noop */ } retry(); }, 4000);
      const retry = (): void => {
        clearTimeout(to);
        try { ws.removeAllListeners(); ws.terminate(); } catch { /* noop */ }
        setTimeout(attempt, 500);
      };
      ws.on("message", (raw: Buffer) => {
        const env = JSON.parse(raw.toString()) as { type: string; payload?: { sessions?: { session_id: string; status?: string }[]; logs?: Record<string, { kind: string; text: string; ts: number }[]>; logs_truncated?: Record<string, number>; boot?: { phase: string } } };
        if (env.type !== "SNAPSHOT") return;
        const hit = env.payload?.sessions?.find((s) => s.session_id === SID);
        if (!hit) { retry(); return; }
        const entries = env.payload?.logs?.[SID] ?? [];
        done({
          attempts,
          found: true,
          status: hit.status,
          truncated: env.payload?.logs_truncated?.[SID],
          logs: entries.map((e) => ({ kind: e.kind, text: String(e.text ?? "").slice(0, 24), ts: e.ts, ageMin: Math.round((Date.now() - e.ts) / 60_000) })),
        });
      });
      ws.on("error", retry);
      ws.on("close", () => clearTimeout(to));
    };
    attempt();
  });
}

// ---------- 编排 ----------
const main = async (): Promise<void> => {
  const { seededAt, t0 } = seed();
  await seedDbRow();
  const { promise: bootPromise, child } = bootRelay();
  // listen ≤2s（bootfast2）而 adopt 在后台段——探针自带重试轮询（30s 窗），此处只让
  // 子进程先跑起来（4s：覆盖 listen+SNAPSHOT 首达）
  await new Promise((r) => setTimeout(r, 4000));
  const probeRes = await probe(30_000);
  // 收尾：SIGTERM 优雅停，3s 兜底 SIGKILL（比对 daemon pid：本 child 是自己 spawn 的，安全）
  child.kill("SIGTERM");
  const bootRes = await Promise.race([bootPromise, new Promise<BootResult>((r) => setTimeout(() => { child.kill("SIGKILL"); r({ relayLog: [], exitCode: null }); }, 3000))]);

  const oldTsKept = (probeRes.logs ?? []).filter((e) => e.ageMin > 2400).length;
  const freshOnly = (probeRes.logs ?? []).length > 0 && oldTsKept === 0;
  const verdict = !probeRes.found
    ? "SESSION_NOT_FOUND"
    : (probeRes.logs ?? []).length === 0
      ? "TIMELINE_EMPTY（历史条目全灭——只剩 boot 后增量）"
      : freshOnly
        ? "TS_COLLAPSED（有条目但全部≈当下）"
        : "TS_PRESERVED（旧 ts 保留）";
  // 子进程日志全量落盘（证据件）+ 关键行随 JSON 上屏
  try {
    writeFileSync(join(sandbox, `relay-${mode}.log`), bootRes.relayLog.join("\n") + "\n", "utf-8");
  } catch { /* 落盘尽力而为 */ }
  console.log(JSON.stringify({
    mode,
    sid: SID,
    seededAt,
    seededHistoryTs: t0,
    probe: probeRes,
    relayBootMarkers: bootRes.relayLog.filter((l) => /storage-boot|boot-from-db|boot-reconcile|boot-time|env 文件|listen|Error|⚠️/i.test(l)).slice(-15),
    relayLogTail: probeRes.found ? undefined : bootRes.relayLog.slice(-15),
    relayExit: bootRes.exitCode,
    verdict,
  }, null, 2));
  process.exit(0); // 子进程 stdio 管道挂着事件循环——显式退（子进程已 kill）
};

void main();
