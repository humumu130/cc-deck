// chaos-kill9.ts —— 注入类①：杀进程中途（2026-12-09，Orca chaos 线首轮）。
//
// 场景→注入→观察→恢复验证→红绿证，两组：
//   K1 agent 子进程事务中途被 kill -9：fake-cli 以 stall 模式挂起回合（台账尾行=
//   assistant 无 result＝事务中途红证）→ kill -9 agent pid → 观察 relay 翻态/事件面
//   → 恢复验证：pid 已死面 resume 放行（W-SESSIONMUTEX A4 判据——真链实证），新实例
//   拉起、回合收口。红证：kill 前后 pid 死活双探＋events.ndjson 两代 cli_pid 不重叠。
//   K2 relay 进程 kill -9（agent 留活＝1104 撞车三部曲形态/PR #392 孤儿语义）：
//   只杀 relay 本体（不整组）→ agent 成孤儿（容器 --init 收养，kill(pid,0) 仍真活）
//   → 重启 relay：陈锁接管（#37 面）→ console 重连 SNAPSHOT 重建 → 孤儿活期间
//   resume 被孪生守卫拦（零新 spawn）→ 杀孤儿 → resume 放行收口。验证面=PR #392
//   （W-SESSIONMUTEX 孪生守卫）的孤儿/回收语义在生产形态下符合设计。
//
// 直跑：容器内（run-container.sh）或裸 Linux：
//   env -u CCR_DATA_DIR -u CCR_ORG_DIR -u CCR_PORT npx tsx tests/chaos/chaos-kill9.ts

for (const k of ["CCR_DATA_DIR", "CCR_ORG_DIR", "CCR_PORT", "CCR_PARENT_PID", "CCR_RELAY_CHILD", "CCR_CWD", "CCR_TOKEN"]) delete process.env[k];
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  ConsoleClient, Recorder, freshBase, pidAlive, pickPort, procComm,
  readEvents, startRelay, wait, waitRelayReady,
} from "./chaos-harness.js";

const TOKEN = "chaos-kill9-token-0000000001";
const rec = new Recorder();
const REPORT_DIR = process.env.CHAOS_REPORT_DIR ?? join(tmpdir(), "chaos-reports");

// fake-cli 的会话级控制标记（per-turn 读）：anchor 下 .chaos-fake.json
const marker = (dir: string, mode: "normal" | "stall", keepAlive = false) => {
  writeFileSync(join(dir, ".chaos-fake.json"), JSON.stringify({ mode, turnDelayMs: 200, keepAlive }));
};
const killSafe = (pid: number) => { try { process.kill(pid, "SIGKILL"); return true; } catch { return false; } };
const fakeLogLines = (base: string): string[] => {
  try { return readFileSync(join(base, "fake-cli.log"), "utf-8").split("\n").filter(Boolean); } catch { return []; }
};

// 从 events.ndjson 抓该会话最新的 cli_pid 帧（init 边产品面回写，非注入）
interface PidFrame { pid?: number; startedAt?: number }
function latestPidFrame(dataDir: string, sid: string): PidFrame | null {
  let out: PidFrame | null = null;
  for (const e of readEvents(dataDir)) {
    if (e.session_id === sid && typeof e.payload?.cli_pid === "number") {
      out = { pid: e.payload.cli_pid, startedAt: e.payload.cli_pid_started_at };
    }
  }
  return out;
}

async function waitTurnInFlight(base: string, sid: string, dataDir: string, rec: Recorder, tag: string): Promise<number> {
  // 双证齐备才算「事务中途」：① events.ndjson 有该 sid 的 cli_pid 帧（init 回写）
  // ② fake-cli 台账里该 pid 的 assistant 已发且无 result（stall 挂起形态）
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    const f = latestPidFrame(dataDir, sid);
    if (f?.pid) {
      const mine = fakeLogLines(base).filter((l) => l.includes(`pid=${f.pid} `));
      const sawAssistant = mine.some((l) => l.includes("emit assistant"));
      const sawResult = mine.some((l) => l.includes("emit result"));
      if (sawAssistant && !sawResult) {
        rec.ok(`${tag} 事务中途红证`, `cli_pid=${f.pid} assistant 已发、result 缺席（stall 台账）`);
        return f.pid;
      }
    }
    await wait(150);
  }
  rec.fail(`${tag} 事务中途红证`, "15s 内未凑齐 cli_pid+assistant-无-result 双证");
  return 0;
}

async function main(): Promise<number> {
  // ---------------- K1：agent kill -9 事务中途 ----------------
  {
    rec.section_("K1 agent 子进程事务中途 kill -9");
    const base = freshBase("k9a");
    const port = pickPort();
    const spec = { port, token: TOKEN, dataDir: join(base, "data"), orgDir: join(base, "org"), artifactsDir: join(base, "artifacts"), anchorDir: join(base, "anchor") };
    marker(join(base, "anchor"), "stall");
    const relay = await startRelay(spec, { extraEnv: { CHAOS_LOG: join(base, "fake-cli.log") }, label: "k1-relay" });
    const ready = await waitRelayReady(spec);
    rec.assert(ready, "K1.0 relay 就绪", `pid=${relay.pid} port=${port}`);
    if (!ready) { relay.kill9(); return rec.finish("chaos-kill9", REPORT_DIR); }
    const con = await ConsoleClient.connect(port, TOKEN, { name: "k1-console" });
    const ackEnv = await con.command("COMMAND_CREATE", { cwd: join(base, "anchor"), prompt: "K1 事务中途杀 agent" });
    const sid = ackEnv?.payload?.session_id as string | undefined;
    rec.assert(ackEnv?.payload?.ok === true && !!sid, "K1.1 会话建立", `sid=${sid?.slice(0, 12)}`);
    if (!sid) { con.close(); relay.kill9(); return rec.finish("chaos-kill9", REPORT_DIR); }

    const agentPid = await waitTurnInFlight(base, sid, spec.dataDir, rec, "K1.2");
    if (!agentPid) { con.close(); relay.kill9(); return rec.finish("chaos-kill9", REPORT_DIR); }
    rec.assert(pidAlive(agentPid) && (procComm(agentPid) ?? "").includes("node"), "K1.3 agent 真子进程在活（pid+映像双探）", `comm=${procComm(agentPid)}`);

    // ---- 注入：kill -9 agent ----
    process.kill(agentPid, "SIGKILL");
    await wait(300);
    rec.assert(!pidAlive(agentPid), "K1.4 注入生效红证：agent pid 死透", `pid=${agentPid}（kill(pid,0) 已 ESRCH）`);

    // ---- 观察：relay 翻态面 ----
    const errEnv = await con.waitSessionEvent(sid, ["SESSION_ERROR"], 12_000);
    rec.assert(!!errEnv, "K1.5 relay 感知流死：SESSION_ERROR 帧到 console", errEnv ? `payload=${JSON.stringify(errEnv.payload).slice(0, 100)}` : "12s 无帧");
    rec.assert(relay.alive(), "K1.6 relay 本体不陪葬（单会话死≠进程死）");

    // ---- 恢复验证：pid 已死面 resume 放行（A4 判据真链）----
    marker(join(base, "anchor"), "normal");
    const ack2 = await con.command("COMMAND_MESSAGE", { session_id: sid, text: "K1 恢复：续跑收口" }, 15_000);
    rec.assert(ack2?.payload?.ok !== false, "K1.7 恢复消息被接（不撞孪生守卫）", ackEnv2Detail(ack2));
    const doneEnv = await con.waitSessionEvent(sid, ["SESSION_DONE"], 15_000);
    rec.assert(!!doneEnv, "K1.8 恢复回合收口：SESSION_DONE", doneEnv ? "" : "15s 无帧");
    const f2 = latestPidFrame(spec.dataDir, sid);
    rec.assert(!!f2?.pid && f2.pid !== agentPid, "K1.9 换代实例新 pid（两代 cli_pid 不重叠）", `old=${agentPid} new=${f2?.pid}`);
    // 无双实例窗口：换代 spawn 时旧 pid 已死（kill 在前、spawn 在后，事件序背书）
    rec.assert(!pidAlive(agentPid), "K1.10 单实例纪律（新起时旧已死——无双活窗口）");
    const twinBlockLog = relay.logs.some((l) => l.includes("W-SESSIONMUTEX") || l.includes("孪生"));
    rec.assert(!twinBlockLog, "K1.11 死 pid 面零孪生拦截（守卫放行符合设计）", twinBlockLog ? "日志见孪生拦截（与本基线预期不符）" : "无孪生日志");

    await con.close();
    relay.kill9();
    rmSync(base, { recursive: true, force: true });
  }

  // ---------------- K2：relay kill -9，agent 留活＝孤儿形态（PR #392 语义） ----------------
  {
    rec.section_("K2 relay kill -9（agent 成孤儿——孪生守卫接管语义）");
    const base = freshBase("k9b");
    const port = pickPort();
    const spec = { port, token: TOKEN, dataDir: join(base, "data"), orgDir: join(base, "org"), artifactsDir: join(base, "artifacts"), anchorDir: join(base, "anchor") };
    marker(join(base, "anchor"), "stall", true);
    const relay = await startRelay(spec, { extraEnv: { CHAOS_LOG: join(base, "fake-cli.log") }, label: "k2-relay" });
    const ready = await waitRelayReady(spec);
    rec.assert(ready, "K2.0 relay 就绪", `pid=${relay.pid}`);
    if (!ready) { relay.kill9(); return rec.finish("chaos-kill9", REPORT_DIR); }
    const con = await ConsoleClient.connect(port, TOKEN, { name: "k2-console" });
    const ackEnv = await con.command("COMMAND_CREATE", { cwd: join(base, "anchor"), prompt: "K2 relay 死、agent 留活" });
    const sid = ackEnv?.payload?.session_id as string | undefined;
    rec.assert(!!sid, "K2.1 会话建立", `sid=${sid?.slice(0, 12)}`);
    if (!sid) { con.close(); relay.kill9(); return rec.finish("chaos-kill9", REPORT_DIR); }
    const agentPid = await waitTurnInFlight(base, sid, spec.dataDir, rec, "K2.2");
    if (!agentPid) { con.close(); relay.kill9(); try { process.kill(agentPid, 0); process.kill(agentPid, "SIGKILL"); } catch {} return rec.finish("chaos-kill9", REPORT_DIR); }

    // ---- 注入：只杀 relay 本体（agent 不连坐→孤儿）----
    // tsx=wrapper+child 两层：真 relay pid 以 relay.lock 为准（产品身份锚），杀它
    // 而非 wrapper——wrapper 随 child 死自然退，agent 不连坐成孤儿。
    const realPid = relay.realPid();
    rec.assert(!!realPid && realPid !== relay.pid, "K2.3 前置：真 relay pid 从 lock 解析（tsx wrapper 两层）", `wrapper=${relay.pid} real=${realPid}`);
    relay.killBodyOnly();
    await wait(600);
    rec.assert(!pidAlive(realPid!), "K2.4 注入生效红证：relay 本体死透", `real=${realPid}`);
    rec.assert(pidAlive(agentPid), "K2.5 agent 孤儿在活（撞车三部曲形态——PR #392 被测面）", `pid=${agentPid} comm=${procComm(agentPid)}`);
    con.abort(); // 旧连接随 relay 死——客户端面强断

    // ---- 重启：陈锁接管（#37）+ 快照重建 ----
    const lockRaw = readFileSync(join(spec.dataDir, "relay.lock"), "utf-8").trim();
    rec.assert(lockRaw === String(realPid), "K2.6 陈锁残留（死 pid 在锁内）", `lock=${lockRaw}`);
    const relay2 = await startRelay(spec, { extraEnv: { CHAOS_LOG: join(base, "fake-cli.log") }, label: "k2-relay2" });
    const takeoverLog = await relay2.waitForLog(/已死.*接管继续|陈旧锁/, 15_000);
    rec.assert(!!takeoverLog, "K2.7 陈锁接管日志在（#37 断电形态同面）", takeoverLog?.slice(0, 80) ?? "未见接管行");
    const ready2 = await waitRelayReady(spec, 25_000);
    rec.assert(ready2, "K2.8 重启后端口复用就绪");
    const con2 = await ConsoleClient.connect(port, TOKEN, { name: "k2-console2" });
    const snap = await con2.waitEnv((e) => e.type === "SNAPSHOT", 10_000);
    const row = (snap?.payload?.sessions as any[] | undefined)?.find((s) => s.session_id === sid);
    rec.assert(!!row, "K2.9 SNAPSHOT 重建会话（events.ndjson 回放源有效）", row ? `status=${row.status ?? row.state?.status}` : "无该会话行");

    // ---- 孤儿活期间：resume 必须被孪生守卫拦（零新 spawn）----
    const ackTry = await con2.command("COMMAND_MESSAGE", { session_id: sid, text: "K2 孤儿活期间续跑试探" }, 8000);
    await wait(1500);
    const f3 = latestPidFrame(spec.dataDir, sid);
    const orphanStillAlive = pidAlive(agentPid);
    rec.assert(f3?.pid === agentPid || !f3 || f3.pid === undefined, "K2.10 孤儿活期间零新实例（孪生守卫拦住 resume）", `latest_cli_pid=${f3?.pid} orphan=${agentPid}`);
    rec.assert(orphanStillAlive, "K2.11 孤儿全程未被误杀（守卫只拦不杀——renewable 面才杀旧）");
    const twinLog = relay2.logs.find((l) => l.includes("W-SESSIONMUTEX") || l.includes("活进程"));
    rec.assert(!!twinLog || ackTry?.payload?.ok === false, "K2.12 拦截面可见（日志或 ack 拒）", twinLog ? twinLog.slice(0, 90) : `ack=${JSON.stringify(ackTry?.payload ?? null).slice(0, 90)}`);

    // ---- 杀孤儿 → resume 放行收口 ----
    marker(join(base, "anchor"), "normal");
    killSafe(agentPid);
    await wait(300);
    rec.assert(!pidAlive(agentPid), "K2.13 孤儿清场红证（pid 死透）");
    const ack3 = await con2.command("COMMAND_MESSAGE", { session_id: sid, text: "K2 孤儿死后续跑收口" }, 15_000);
    const done2 = await con2.waitSessionEvent(sid, ["SESSION_DONE"], 15_000);
    rec.assert(!!done2 || ack3?.payload?.ok !== false, "K2.14 孤儿死后 resume 放行、回合收口", done2 ? "" : `ack=${JSON.stringify(ack3?.payload ?? null).slice(0, 90)}`);
    const f4 = latestPidFrame(spec.dataDir, sid);
    rec.assert(!!f4?.pid && f4.pid !== agentPid, "K2.15 换代新实例 pid（孤儿回收语义闭环）", `orphan=${agentPid} new=${f4?.pid}`);
    await con2.close();
    relay2.kill9();
    rmSync(base, { recursive: true, force: true });
  }

  return rec.finish("chaos-kill9", REPORT_DIR);
}

function ackEnv2Detail(ack: unknown): string {
  const a = ack as { payload?: { ok?: boolean; error?: string } } | null;
  return a?.payload ? `ok=${a.payload.ok}${a.payload.error ? ` err=${String(a.payload.error).slice(0, 60)}` : ""}` : "无 ack";
}

main().then((c) => process.exit(c), (e) => { console.error("chaos-kill9 崩溃：", e); process.exit(2); });
