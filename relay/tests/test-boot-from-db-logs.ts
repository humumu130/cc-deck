// DEV-128（DEV-125 施工图 Fix A＋Fix B）回归套件：db 切源合并丢回放 logs——
// web-console 会话时间线「全部显示现在」塌陷根修。
//   §A Fix A 主断言：种子回放卡（旧 ts logs）＋ shadow 库行 → mergeDbOverReplayed →
//     覆盖行保留回放 logs 且逐条 ts=events 原值（死代码 prev.state.logs 修活为
//     prev.logs——生产「runtime 域回放兜底 0」签名即它）
//   §B 结构列权威/字段回退不回归：status/updated_at 库行权威；pre-flip importer 形状行
//     title/summary/stats 缺失信号回退回放值（B-F2 语义）；dbOnly 行 logs 恒 []
//     （对齐 events 模式「压缩掉=不出现」）
//   §C Fix B 桥侧：emitTranscriptEntry 线程 occurred_at（首读重推带转录真实时刻，
//     增量路径不传=当下时戳语义不变）——源码锚
//   §D Fix B 显示侧：session-domain normTs 归一行为（提取 eval，test-src2 A 范式）
//     ＋pushLog occurred_at 优先锚——分组/气泡/回合头按真 ts
// 沙盒：tmpdir 三目录隔离＋CCR_RELAY_ENV_FILE 指空（DEV-125 R10：缺省全局
// ~/.cc-deck/relay-env.json 携生产灰度键，测试/诊断静默继承——本套件锁确定性）。
// 直跑：env -u CCR_ORG_DIR -u CCR_DATA_DIR npx tsx tests/test-boot-from-db-logs.ts
import { rmSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SB = (p: string) => join(tmpdir(), "ccr-dev128", p);
for (const d of ["org/", "data/"]) { try { rmSync(SB(d), { recursive: true, force: true }); } catch {} mkdirSync(SB(d), { recursive: true }); }
delete process.env.CCR_STORAGE_READ_MODE; // 本套件必须 sqlite 档（db 行面），json 档直写旁路无意义
process.env.CCR_ORG_DIR = SB("org/");
process.env.CCR_DATA_DIR = SB("data/");
process.env.CCR_TASKS_DIR = SB("data/tasks-none/"); // 空目录隔离（#292R A-P1-2 同款）
process.env.CCR_RELAY_ENV_FILE = SB("relay-env-none.json"); // 不存在=纯缺省（R10 隔离）

let pass = 0, fail = 0;
function ok(cond: boolean, name: string, extra = ""): void {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra ? "｜" + extra : ""}`); }
}
function section(s: string): void { console.log(s); }

// ---------- §A/§B：mergeDbOverReplayed 行为（真库＋真回放卡） ----------
section("\nA Fix A：切源合并保留回放 logs（ts 原值）");
{
  const t0 = Date.now() - 48 * 3600_000;
  const SID = "dev128-seed-0001";
  const PRE = "dev128-preflip-0002";
  const ONLY = "dev128-dbonly-0003";
  const env = (seq: number, sid: string, ts: number, type: string, payload: unknown): { seq: number; session_id: string; ts: number; type: string; payload: unknown } =>
    ({ seq, session_id: sid, ts, type, payload });
  const events = [
    // 种子会话：CREATED＋3 条旧 ts SESSION_LOG＋UPDATED 终态收尾（终态避免 reduceHistory
    // 事后归一段给非终态会话补「服务更新重启」system@now 标记——那会混进 logs 污染计数）
    env(1, SID, t0, "SESSION_CREATED", { cwd: "/tmp/dev128", initial_prompt: "回归种子", model: "m", title: "DEV-128 回归种子", external: true, started_at: t0 }),
    env(2, SID, t0 + 60_000, "SESSION_LOG", { kind: "user_message", text: "旧消息甲（48h 前）" }),
    env(3, SID, t0 + 120_000, "SESSION_LOG", { kind: "assistant_text", text: "旧回复乙（48h 前）" }),
    env(4, SID, t0 + 180_000, "SESSION_LOG", { kind: "tool_use", tool: "Bash", text: "旧工具丙（48h 前）" }),
    env(5, SID, t0 + 240_000, "SESSION_UPDATED", { status: "DONE", action_summary: "干活中", stats: { files_changed: 1, lines_added: 2, lines_deleted: 3 }, updated_at: t0 + 240_000 }),
    // pre-flip 会话：回放有真 title/summary/stats/logs，库行是 importer 形状（runtime_state_json 无 title）——验字段回退
    env(6, PRE, t0, "SESSION_CREATED", { cwd: "/tmp/dev128", initial_prompt: "前翻种子", model: "m", title: "DEV-128 前翻卡真标题", external: true, started_at: t0 }),
    env(7, PRE, t0 + 60_000, "SESSION_LOG", { kind: "user_message", text: "前翻旧消息" }),
    env(8, PRE, t0 + 120_000, "SESSION_UPDATED", { status: "DONE", action_summary: "前翻收工", stats: { files_changed: 7, lines_added: 8, lines_deleted: 9 }, updated_at: t0 + 120_000 }),
  ];
  const { reduceHistory } = await import("../src/history.js");
  const replayed = reduceHistory(events as never);
  ok(replayed.get(SID)!.logs.length === 3 && replayed.get(PRE)!.logs.length === 1, "A0 前置：回放卡各带旧 ts logs（种子 3 条/前翻 1 条）");

  // 库行①：种子会话 shadow 直写（生产运行期同款写口）——post-flip 形状（带真 title）；
  // status 取 ERROR 与 events 侧 DONE 分离，验结构列库行权威
  const { shadowWriteSession, mergeDbOverReplayed } = await import("../src/storage/session-write.js");
  const dbUpdated = Date.now() - 3600_000;
  shadowWriteSession({ session_id: SID, relay_session_id: "", cwd: "/tmp/dev128", status: "ERROR", model: "m", title: "DEV-128 回归种子", action_summary: "库侧收工", started_at: t0, updated_at: dbUpdated, external: true } as never);
  // 库行②：pre-flip importer 形状（runtime_state_json 无 title/summary——test-c5 S5 同款 INSERT）
  const { ensureStoreQuiet, resolveDirs } = await import("../src/storage/read-mode.js");
  const port = ensureStoreQuiet(resolveDirs());
  port.exec(
    "INSERT OR REPLACE INTO session (id, relay_session_id, group_id, member_id, external_sid, engine, provider, model, cwd, status, runtime_state_json, started_at, updated_at, deleted_at) VALUES (?, '', NULL, NULL, NULL, NULL, NULL, NULL, '/tmp/dev128', 'DONE', ?, ?, ?, NULL)",
    [PRE, JSON.stringify({ last_error: null, done_reason: "done", duration_ms: 5 }), t0, t0 + 130_000],
  );
  // 库行③：dbOnly（events 已压缩/直写先行情态——回放无卡，新收养分支）
  shadowWriteSession({ session_id: ONLY, relay_session_id: "", cwd: "/tmp/dev128", status: "DONE", model: "m", title: "库独立卡", action_summary: "", started_at: t0, updated_at: dbUpdated, external: true } as never);

  const r = mergeDbOverReplayed(port, replayed as never);

  // --- Fix A 主断言：覆盖行 logs 保留回放份且逐条 ts=events 原值 ---
  const seedLogs = replayed.get(SID)!.logs as { ts: number; kind: string; text: string }[];
  ok(r.dbRows === 3 && r.merged === 1, `A1 切源计数（库 3 行：新收养 1=dbOnly，覆盖 2）｜实 ${JSON.stringify(r)}`);
  ok(seedLogs.length === 3, `A2【主断言】覆盖行 logs 非空（死代码 prev.state.logs 修活）｜实 ${seedLogs.length} 条`);
  ok(JSON.stringify(seedLogs.map((l) => l.kind)) === JSON.stringify(["user_message", "assistant_text", "tool_use"]), `A3 logs 内容与序保真｜实 ${JSON.stringify(seedLogs.map((l) => l.kind))}`);
  ok(seedLogs[0].ts === t0 + 60_000 && seedLogs[1].ts === t0 + 120_000 && seedLogs[2].ts === t0 + 180_000, `A4【主断言】逐条 ts=events 原值（不塌 boot 时刻）｜实 ${JSON.stringify(seedLogs.map((l) => l.ts))}`);
  ok(seedLogs.every((l) => Date.now() - l.ts > 24 * 3600_000), "A5 ts 年龄 >24h（ageMin 不归零——对照 harness 判定 TS_PRESERVED）");
  ok(r.fieldFallback >= 2, `A6 runtime 域回放兜底计数 >0（title＋logs 合计；boot 日志「兜底 >0」即修活签名）｜实 ${r.fieldFallback}`);

  // --- §B：结构列权威 + 字段回退不回归 + dbOnly 语义 ---
  section("\nB 结构列权威/字段回退/dbOnly");
  const seed = replayed.get(SID)!.state as { status: string; updated_at: number; title: string; action_summary: string; stats: { files_changed: number; lines_added: number; lines_deleted: number } };
  ok(seed.status === "ERROR", `B1 结构列库行权威：status=库行 ERROR（events 侧 DONE 让位）｜实 ${seed.status}`);
  ok(seed.updated_at === dbUpdated, `B2 结构列库行权威：updated_at=库行值（非回放 t0+240s）｜实 ${seed.updated_at}`);
  ok(seed.title === "DEV-128 回归种子" && seed.action_summary === "库侧收工", "B3 库行真 title/summary 不回退（缺失信号不成立——post-flip 形状直采）");
  ok(seed.stats.files_changed === 1 && seed.stats.lines_added === 2 && seed.stats.lines_deleted === 3, `B4 stats 全零缺失信号回退回放值（B-F2 语义不回归）｜实 ${JSON.stringify(seed.stats)}`);
  const pre = replayed.get(PRE)!.state as { title: string; action_summary: string; stats: { files_changed: number } };
  ok(pre.title === "DEV-128 前翻卡真标题", `B5【B-F2】importer 形状行 title 回退回放值（不回退 UUID 前 8 位）｜实 ${pre.title}`);
  ok(pre.action_summary === "前翻收工", `B6 importer 形状行 summary 回退（不残留「（库恢复）」占位）｜实 ${pre.action_summary}`);
  ok(pre.stats.files_changed === 7, `B7 pre-flip stats 回退回放值｜实 ${pre.stats.files_changed}`);
  const preLogs = replayed.get(PRE)!.logs as unknown[];
  ok(preLogs.length === 1, `B8 pre-flip 覆盖行 logs 同保回放份｜实 ${preLogs.length}`);
  const onlyLogs = replayed.get(ONLY)!.logs as unknown[];
  ok(Array.isArray(onlyLogs) && onlyLogs.length === 0, `B9 dbOnly 行 logs 恒 []（对齐 events 模式「压缩掉=不出现」语义）｜实 ${JSON.stringify(onlyLogs)}`);
  ok(r.fieldFallback === 3, `B10 兜底计数构成锁（种子 logs 1＋前翻 title 1＋前翻 logs 1）｜实 ${r.fieldFallback}`);
}

// ---------- §C：Fix B 桥侧（源码锚——增量/首读两路径时戳语义） ----------
section("\nC Fix B：emitTranscriptEntry 带 occurred_at（桥侧）");
{
  const bridgeSrc = readFileSync(new URL("../src/bridge.ts", import.meta.url), "utf-8");
  ok(bridgeSrc.includes("for (const e of emit) this.emitTranscriptEntry(id, e, hydrateAt);"), "C1 首读重推传 hydrateAt（扫描窗 lastTs，与水合同源）作 occurred_at");
  ok(!bridgeSrc.includes("emitTranscriptEntry(id, e);"), "C2 旧式无参调用已绝迹（重推不再全显 boot 时刻）");
  ok(/occurredAt\?: number/.test(bridgeSrc), "C3 emitTranscriptEntry 带 occurredAt 形参（增量路径不传=当下时戳语义不变）");
  ok(bridgeSrc.includes("...(occurredAt ? { occurred_at: occurredAt } : {})"), "C4 pushExternalLog meta 线程 occurred_at（进 LogEntry/SESSION_LOG 帧）");
}

// ---------- §D：Fix B 显示侧（normTs 提取 eval＋pushLog 锚） ----------
section("\nD Fix B：显示侧 occurred_at 消费（web-console）");
{
  const sd = readFileSync(new URL("../../web-console/js/session-domain.js", import.meta.url), "utf-8");
  ok(sd.includes("ts: entry.occurred_at || entry.ts || Date.now()"), "D1 pushLog occurred_at 优先（增量帧入时间线即归一——分组/气泡/回合头全按真 ts）");
  const m = sd.match(/const normTs = \(x\) =>[^\n]+;/)?.[0] ?? "";
  ok(m.length > 0, "D2 onSnapshot normTs 归一函数在场（快照路径）");
  if (m) {
    const normTs = eval("(function(){" + m + " return normTs;})()") as (x: { ts?: number; occurred_at?: number; [k: string]: unknown }) => { ts?: number; occurred_at?: number; [k: string]: unknown };
    const pushed = normTs({ ts: 1796000000000, occurred_at: 1795900000000, text: "重推条目" });
    ok(pushed.ts === 1795900000000 && pushed.text === "重推条目" && pushed.occurred_at === 1795900000000, `D3 重推条目归一：ts 取转录原时刻（其余字段保留）｜实 ${JSON.stringify(pushed)}`);
    const plain = { ts: 1796000000001, text: "普通条目" };
    ok(normTs(plain) === plain, "D4 无 occurred_at 条目原引用透传（零拷贝零开销——活流帧主路径）");
    const same = { ts: 1796000000002, occurred_at: 1796000000002 };
    ok(normTs(same) === same && same.ts === 1796000000002, "D5 ts===occurred_at 幂等（不拷贝不改值）");
  }
}

console.log(`\n== DEV-128 boot-from-db logs：${pass} 过 / ${fail} 红 ==`);
process.exit(fail > 0 ? 1 : 0);
