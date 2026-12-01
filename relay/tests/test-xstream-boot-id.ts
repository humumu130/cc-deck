// DEV-133（#73 备案 P2 债转正）回归套件：重启重推 id 收敛——稳定 id 顶替旧条，
// 根除「每重启一条重复气泡」；顶替条时刻保真（不被重推洗成 boot 时刻）。
//   §A 幂等键确定性（xstreamLogId 纯函数）：同 (sid,msgId,kind) 跨调用同 id；异
//      msgId / 异 kind / 异 sid 互不撞；形状有界；批量异键零撞冒烟
//   §B 顶替时刻口径（pushExternalLog）：同 id 顶替 ts 恒取被顶替条原值；
//      occurred_at 全套取旧值（旧有保旧、旧无保持无）；追加路径 ts=当下＋
//      occurred_at=meta（DEV-128 语义不回归）；顶替帧（SESSION_LOG payload）
//      与落表形态同源（保真 ts 出帧）
//   §C 重启重推 A/B 主断言（真链）：boot1（Bridge A 转录扫描）落条 → 帧流回放
//      reduceHistory＋mgr.adopt（= index.ts boot 序等价）→ boot2（Bridge B 全新
//      实例，transcriptOffsets 空 = 首读重推）→ 单条、id 不变、ts 原值。
//      修前形态（boot 戳计数 id）：重推必得新 id → 旧条＋副本并存 → 本节全红。
//      注记（审查 P3③）：本节双 Bridge 同进程——若 BOOT 复辟为 static（进程级），
//      双实例计数器同起点→同 id→C5/C6 假绿，对该复辟形态有盲区；「静态 BOOT
//      复辟」的防护力以跨进程真进程探针（回执 A/B 证据）为准
//   §D 停机增长自愈：relay 停机窗口转录继续增长 → 增量扫描带更长文本原位顶替
//   §E 回放层保真：boot1＋boot2 帧流合并回放（两纪元 seq 错开），顶替条
//      ts=payload 原值而非顶替帧信封时刻——口径穿透回放层
// 沙盒隔离同 test-boot-from-db-logs（CCR_RELAY_ENV_FILE 指空——R10 全局灰度键隔离）。
// 直跑：npx tsx tests/test-xstream-boot-id.ts
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const SB = (p: string) => join(tmpdir(), "ccr-dev133", p);
// 夹具 cwd：业务型非沙盒路径（isSandboxCwd 只模式匹配不查存在性）——homedir()
// 派生去机器绑定（CI Linux 上 /Users/xdd 不存在也能跑），且不得用 SB 下路径
// （在 TMPDIR 内会被 isSandboxCwd 判沙盒跳过转录收编）
const FIXTURE_CWD = join(homedir(), "dev", "p133-fixture");
for (const d of ["org/", "data/"]) { try { rmSync(SB(d), { recursive: true, force: true }); } catch {} mkdirSync(SB(d), { recursive: true }); }
process.env.CCR_ORG_DIR = SB("org/");
process.env.CCR_DATA_DIR = SB("data/");
process.env.CCR_TASKS_DIR = SB("data/tasks-none/"); // 空目录隔离（#292R A-P1-2 同款）
process.env.CCR_RELAY_ENV_FILE = SB("relay-env-none.json"); // 不存在=纯缺省（R10 隔离）
process.env.CCR_NO_TITLE_GEN = "1";
delete process.env.CCR_STORAGE_READ_MODE;

let pass = 0, fail = 0;
function ok(cond: boolean, name: string, extra = ""): void {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra ? "｜" + extra : ""}`); }
}
function section(s: string): void { console.log(s); }

type LogEntryLite = { ts: number; kind: string; text?: string; id?: string; occurred_at?: number; full?: string };

// ---------- §A 幂等键确定性 ----------
section("\nA xstreamLogId 幂等键（内容寻址纯函数）");
const { xstreamLogId } = await import("../src/bridge.js");
{
  const i1 = xstreamLogId("sid-a", "msg_1", "assistant_text");
  ok(i1 === xstreamLogId("sid-a", "msg_1", "assistant_text"), "A1 纯函数确定性（同键跨调用同 id）");
  ok(i1 !== xstreamLogId("sid-a", "msg_2", "assistant_text"), "A2 异 msgId 不撞（不同逻辑消息不互顶）");
  ok(i1 !== xstreamLogId("sid-a", "msg_1", "thinking"), "A3 异 kind 不撞（同消息正文/思考各成条）");
  ok(i1 !== xstreamLogId("sid-b", "msg_1", "assistant_text"), "A4 异会话不撞（sid 入键消歧）");
  ok(/^xstream-[0-9a-f]{16}$/.test(i1), `A5 形状有界（xstream-＋16hex，无 boot/计数成分）｜实 ${i1}`);
  const ids = new Set(Array.from({ length: 2000 }, (_, i) => xstreamLogId("sid-a", `msg_${i}`, "assistant_text")));
  ok(ids.size === 2000, `A6 批量异键零撞冒烟（2000 键）｜实 ${ids.size}`);
}

// ---------- §B 顶替时刻口径（pushExternalLog 单元） ----------
section("\nB 顶替时刻口径（ts/occurred_at 全套旧值胜）");
const { EventBus } = await import("../src/event-bus.js");
const { SessionManager } = await import("../src/session-manager.js");
const { loadConfig } = await import("../src/config.js");
{
  const bus = new EventBus();
  const mgr = new SessionManager(bus, loadConfig());
  mgr.ensureExternal("ext-b1", FIXTURE_CWD, "顶替口径");
  const frames: LogEntryLite[] = [];
  bus.subscribe((env) => { if (env.type === "SESSION_LOG" && env.session_id === "ext-b1") frames.push(env.payload as LogEntryLite); });

  // B1-B4：旧条无 occurred_at → 顶替全套旧值（无中生有也不行）
  mgr.pushExternalLog("ext-b1", "assistant_text", "旧文", undefined, { id: "x-u1", full: "旧文" });
  const t1 = (mgr.snapshotLogs()["ext-b1"] as LogEntryLite[]).find((e) => e.id === "x-u1")!.ts;
  await new Promise((r) => setTimeout(r, 10));
  mgr.pushExternalLog("ext-b1", "assistant_text", "旧文已增长", undefined, { id: "x-u1", full: "旧文已增长", occurred_at: 12345 });
  const logs1 = mgr.snapshotLogs()["ext-b1"] as LogEntryLite[];
  const rep = logs1.find((e) => e.id === "x-u1")!;
  ok(logs1.filter((e) => e.id === "x-u1").length === 1, "B1 同 id 顶替单条（不并存）");
  ok(rep.text === "旧文已增长", "B2 内容刷新为终态");
  ok(rep.ts === t1 && rep.ts < Date.now() - 5, `B3【口径】顶替 ts=被顶替条原值（非重推时刻）｜实 ${rep.ts} 首 ${t1}`);
  ok(rep.occurred_at === undefined, `B4【口径】occurred_at 全套旧值胜（旧无保持无，不采纳重推携带值）｜实 ${rep.occurred_at}`);

  // B5：旧条带 occurred_at → 顶替保旧值（重推携带值不覆盖）
  mgr.pushExternalLog("ext-b1", "assistant_text", "水合条目", undefined, { id: "x-u2", occurred_at: 777 });
  await new Promise((r) => setTimeout(r, 5));
  mgr.pushExternalLog("ext-b1", "assistant_text", "水合条目增长", undefined, { id: "x-u2", occurred_at: 999 });
  const rep2 = (mgr.snapshotLogs()["ext-b1"] as LogEntryLite[]).find((e) => e.id === "x-u2")!;
  ok(rep2.occurred_at === 777, `B5【口径】旧条带 occurred_at 保旧值（999 不覆盖）｜实 ${rep2.occurred_at}`);

  // B6：追加路径（无旧条可顶）DEV-128 语义不回归——ts=当下、occurred_at=meta 生效
  const tBefore = Date.now();
  mgr.pushExternalLog("ext-b1", "assistant_text", "纯追加", undefined, { id: "x-u3", occurred_at: 555 });
  const app = (mgr.snapshotLogs()["ext-b1"] as LogEntryLite[]).find((e) => e.id === "x-u3")!;
  ok(app.ts >= tBefore && app.occurred_at === 555, `B6 追加路径不回归（ts=当下＋occurred_at=meta）｜实 tsΔ=${app.ts - tBefore} occ=${app.occurred_at}`);

  // B7：顶替帧与落表形态同源（保真 ts 出帧——回放/端上同享）
  const repFrame = frames.filter((f) => f.id === "x-u1").at(-1)!;
  ok(repFrame.ts === t1, `B7 顶替帧携带保真 ts（帧=表同源）｜实 ${repFrame.ts} 首 ${t1}`);
}

// ---------- §C 重启重推 A/B 主断言（真链两 boot） ----------
section("\nC 重启重推 A/B（boot1 落条 → 回放收养 → boot2 首读重推）");
{
  const { Bridge } = await import("../src/bridge.js");
  const { reduceHistory } = await import("../src/history.js");
  type BridgeEventLike = { event: string; transcript_path?: string; prompt?: string; tool_name?: string; tool_response?: unknown; cli_pid?: number };
  const ROOT = SB("chain/");
  mkdirSync(ROOT, { recursive: true });
  const T = join(ROOT, "transcript.jsonl");
  const CLI = "cli-dev133";
  const EXT = "ext-" + CLI;
  const aLine = (msgId: string, text: string) =>
    JSON.stringify({ type: "assistant", message: { id: msgId, model: "glm-5.3", content: [{ type: "text", text }] }, timestamp: new Date().toISOString() });
  const uLine = (p: string) => JSON.stringify({ type: "user", message: { role: "user", content: p }, timestamp: new Date().toISOString() });
  const textsOf = (m: { snapshotLogs: () => Record<string, LogEntryLite[]> }) => (m.snapshotLogs()[EXT] ?? []).filter((e) => e.kind === "assistant_text");

  // --- boot 1：真 Bridge 转录扫描落条 ---
  const bus1 = new EventBus();
  const cfg = loadConfig();
  const mgr1 = new SessionManager(bus1, cfg);
  const bridge1 = new Bridge(bus1, mgr1, { gateTools: new Set(), hasClients: () => false, dataDir: cfg.dataDir });
  const frames1: { seq: number; session_id: string; ts: number; type: string; payload: unknown }[] = [];
  bus1.subscribe((env) => frames1.push(env));
  const hook1 = (ev: BridgeEventLike) => bridge1.handleEvent({ session_id: CLI, cwd: FIXTURE_CWD, ...ev } as never);
  writeFileSync(T, uLine("重启重推测试") + "\n");
  await hook1({ event: "UserPromptSubmit", prompt: "重启重推测试", cli_pid: process.pid, transcript_path: T });
  appendFileSync(T, aLine("msg_boot1", "boot1 的完整回答") + "\n");
  await hook1({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  const boot1 = textsOf(mgr1);
  ok(boot1.length === 1 && typeof boot1[0].id === "string" && boot1[0].id.startsWith("xstream-"), `C1 前置：boot1 落单条正文（稳定 id）｜实 ${boot1.length} 条 ${boot1[0]?.id}`);
  const ID1 = boot1[0].id!;
  const TS1 = boot1[0].ts;

  // --- 重启：帧流回放（= index.ts boot 单遍等价）＋收养 ---
  const bus2 = new EventBus();
  const mgr2 = new SessionManager(bus2, cfg);
  const replayed = reduceHistory(frames1 as never);
  ok(mgr2.adopt(replayed) >= 1, "C2 前置：boot2 回放收养在位");
  const adopted = textsOf(mgr2);
  ok(adopted.length === 1 && adopted[0].id === ID1, `C3 前置：回放重建单条且 id 保真｜实 ${adopted.length} 条 ${adopted[0]?.id}`);
  ok(adopted[0].ts === TS1, `C4 前置：回放 ts=payload 原值｜实 ${adopted[0].ts} 原 ${TS1}`);

  // --- boot 2：全新 Bridge（transcriptOffsets 空 = 首读）重推 ---
  const frames2: { seq: number; session_id: string; ts: number; type: string; payload: unknown }[] = [];
  bus2.subscribe((env) => frames2.push(env));
  const bridge2 = new Bridge(bus2, mgr2, { gateTools: new Set(), hasClients: () => false, dataDir: cfg.dataDir });
  const hook2 = (ev: BridgeEventLike) => bridge2.handleEvent({ session_id: CLI, cwd: FIXTURE_CWD, ...ev } as never);
  await hook2({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  const after = textsOf(mgr2);
  ok(after.length === 1, `C5【主断言】重推顶替旧条（单条不并存；修前=boot 戳新 id→两条并存）｜实 ${after.length} 条`);
  ok(after[0].id === ID1, `C6【主断言】顶替后 id 稳定不变｜实 ${after[0].id} 原 ${ID1}`);
  ok(after[0].text === "boot1 的完整回答", `C7 等长重推=幂等刷新（内容不变）｜实 ${after[0].text}`);
  ok(after[0].ts === TS1, `C8【主断言】顶替条 ts=被顶替条原值（不被重推洗成 boot2 时刻）｜实 ${after[0].ts} 原 ${TS1}`);
  const repush = frames2.filter((f) => f.type === "SESSION_LOG" && (f.payload as LogEntryLite).kind === "assistant_text");
  ok(repush.length === 1 && (repush[0].payload as LogEntryLite).id === ID1, `C9 重推帧同 id 单帧下发（端上 replace-by-id 收敛）｜实 ${repush.length} 帧`);
  ok((repush[0]?.payload as LogEntryLite | undefined)?.ts === TS1, `C10 重推帧携带保真 ts（旧壳 raw-ts 消费面同享原值）｜实 ${(repush[0]?.payload as LogEntryLite | undefined)?.ts}`);

  // ---------- §D 停机增长自愈 ----------
  section("\nD 停机增长自愈（增量扫描原位顶替）");
  appendFileSync(T, aLine("msg_boot1", "boot1 的完整回答，停机期间又增长了一段") + "\n");
  await hook2({ event: "PostToolUse", tool_name: "Bash", tool_response: "ok", transcript_path: T });
  const grown = textsOf(mgr2);
  ok(grown.length === 1 && (grown[0].text ?? "").includes("又增长了一段"), `D1 停机增长原位顶替（单条＋终态文本）｜实 ${grown.length} 条 ${grown[0]?.text}`);
  ok(grown[0].ts === TS1, `D2 增长顶替仍保原时刻｜实 ${grown[0].ts} 原 ${TS1}`);

  // ---------- §E 回放层保真（口径穿透回放） ----------
  section("\nE 回放层保真（合并帧流按 id 折叠＋ts=payload 原值）");
  const merged = [...frames1, ...frames2.map((f) => ({ ...f, seq: f.seq + 10_000 }))]; // 两纪元 seq 错开（各 boot 自单调）
  const rs = (reduceHistory(merged as never) as Map<string, { logs: LogEntryLite[] }>).get(EXT);
  const final = rs?.logs.filter((e) => e.kind === "assistant_text") ?? [];
  ok(final.length === 1, `E1【主断言】两纪元帧流合并回放仍单条（跨 boot 按 id 折叠）｜实 ${final.length} 条`);
  ok(final[0]?.id === ID1 && final[0]?.ts === TS1, `E2【主断言】回放条 ts=payload 原值（非顶替帧信封时刻——history 侧穿透）｜实 ${final[0]?.ts} 原 ${TS1}`);
  ok((final[0]?.text ?? "").includes("又增长了一段"), `E3 回放取终态文本｜实 ${final[0]?.text}`);
}

console.log(`\n== DEV-133 xstream-boot-id：${pass} 过 / ${fail} 红 ==`);
process.exit(fail > 0 ? 1 : 0);
