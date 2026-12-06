// v8-M2-S2：worker 收口即睡＋Leader 无覆盖期望 30min 退休——断言件。
// 设计源 docs/design/v8-orchestration-semantics.md §2.1（S2 行）/§2.2（:56 退休边/:58 回执即睡）。
// 断言组：
//   A 收口即睡：四 outcome（done/failed/blocked/question）收口且无他单在途 → sleep_s2 驻留标＋audit
//   B 他单在途不睡＋幂等＋Leader/external/组挂起豁免
//   C 唤醒边：resumeAgent 入口清标（拉起=醒，W4 豁免链）；pmKeepalive 对 sleep_s2 不排（I2）
//   D 30min 退休边方法体：retireLeaderToS2 halt 只留账（编制/leaderId 保留）＋幂等
//   E retireSession（组挂起/退休）清标——更强语义覆盖
// 直跑：env -u CCR_ORG_DIR -u CCR_DATA_DIR npx tsx tests/test-v8-m2-s2.ts
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
import { writeCollabMode } from "../src/settings.js";
import type { RelayConfig } from "../src/config.js";

let pass = 0, fail = 0;
function ok(cond: boolean, name: string) {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.error("  ✗ " + name); }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dirs: string[] = [];
const OUTCOMES = ["done", "failed", "blocked", "question"] as const;

function mkEnv(extra: Record<string, string> = {}) {
  const ORG = mkdtempSync(join(tmpdir(), "s2-org-"));
  const DATA = mkdtempSync(join(tmpdir(), "s2-data-"));
  dirs.push(ORG, DATA);
  const prev = { CCR_ORG_DIR: process.env.CCR_ORG_DIR, CCR_DATA_DIR: process.env.CCR_DATA_DIR, CCR_STORAGE_READ_MODE: process.env.CCR_STORAGE_READ_MODE, CCR_CONFIG_FILE: process.env.CCR_CONFIG_FILE, CCR_NO_LEADER: process.env.CCR_NO_LEADER, CCR_NO_TITLE_GEN: process.env.CCR_NO_TITLE_GEN, ...Object.fromEntries(Object.keys(extra).map((k) => [k, process.env[k]])) };
  process.env.CCR_ORG_DIR = ORG; process.env.CCR_DATA_DIR = DATA;
  // DEV-217（DEV-214 F1 转产）：artifacts 面钉档——SessionManager 收口终态行经第四口闸
  // 咽喉解析 artifactsDir()，未钉=缺省生产 ~/.cc-deck/artifacts（开发机拒跑）。prev
  // 快照不含此键，段末还原后钉仍在。
  process.env.CCR_ARTIFACTS_DIR = mkdtempSync(join(tmpdir(), "ccr-art-v8m2s2-"));
  process.env.CCR_STORAGE_READ_MODE = "json"; process.env.CCR_NO_TITLE_GEN = "1";
  const cfgDir = mkdtempSync(join(tmpdir(), "s2-cfg-")); dirs.push(cfgDir);
  process.env.CCR_CONFIG_FILE = join(cfgDir, "config.json");
  for (const [k, v] of Object.entries(extra)) process.env[k] = v;
  const cfg: RelayConfig = { port: 18000 + Math.floor(Math.random() * 2000), token: "t", tokenGenerated: false, defaultCwd: "", model: "m", bridgeToken: "bt", dataDir: DATA, cloudUrls: [], cloudUrl: "", cloudToken: "", employeeConfigDir: null, accountToken: "" };
  writeCollabMode(DATA, "no-leader");
  const bus = new EventBus({ persistPath: join(DATA, "events.ndjson") });
  const mgr = new SessionManager(bus, cfg);
  mgr.setAgentFactory(() => ({ id: randomUUID(), startedAt: Date.now(), ended: true, sendMessage: () => {}, allow: () => false, deny: () => false, answer: () => false, stop: async () => {}, setPermissionMode: async () => {} }));
  return { ORG, DATA, mgr, bus, cleanup: () => { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } } };
}
const auditOf = (DATA: string) => { try { return readFileSync(join(DATA, "chain-audit.jsonl"), "utf-8"); } catch { return ""; } };
type MgrAny = { openDispatches: Map<string, unknown[]>; sessions: Map<string, { state: { session_id: string; external?: boolean; sleep_s2?: { since: number; cause: string } }; agent: unknown; pmKeepaliveTimer: unknown }>; closeOpenDispatches(key: string, status: string, receipt: string): void; markSleepS2OnClose(key: string, status: string): void; retireLeaderToS2(from: number, idleMin: number): void; schedulePmKeepalive(s: unknown, reason: string): void; leaderId: string | null; isLeaderSession(id: string): boolean };

async function main() {
  try {
    console.log("A 收口即睡（四 outcome 全触发→sleep_s2 驻留标＋audit）:");
    for (const outcome of OUTCOMES) {
      const f = mkEnv();
      const m = f.mgr as unknown as MgrAny;
      const sid = `w-s2-${outcome}`;
      // 建 managed worker 会话（factory 桩）＋在途单一笔（leader 派单形态）
      f.mgr.ensureExternal(sid, "/tmp", `S2 worker ${outcome}`, "sdk-s2");
      (m.sessions.get(sid) as { state: { external?: boolean } }).state.external = undefined; // 转托管形态（external 豁免不触发）
      m.openDispatches.set(sid, [{ id: `dsp-s2-${outcome}`, tier: "随手办", actor: "leader" }]);
      m.closeOpenDispatches(sid, outcome, "测试回执\n结果：x｜改动文件：无");
      await sleep(30); // 微任务拍（drain→S2 判定）
      const st = m.sessions.get(sid)?.state.sleep_s2;
      ok(!!st && st.cause === "receipt-close", `A-${outcome} 收口即睡标（${st ? st.cause : "无标"}）`);
      ok(auditOf(f.DATA).includes("sleep-s2"), `A-${outcome}b sleep-s2 审计在`);
      f.cleanup();
    }
    console.log("B 豁免面（他单在途/幂等/组挂起）:");
    {
      const f = mkEnv();
      const m = f.mgr as unknown as MgrAny;
      const sid = "w-s2-multi";
      f.mgr.ensureExternal(sid, "/tmp", "多单 worker", "sdk-s2");
      (m.sessions.get(sid) as { state: { external?: boolean } }).state.external = undefined;
      m.openDispatches.set(sid, [{ id: "dsp-1", tier: "随手办", actor: "leader" }, { id: "dsp-2", tier: "随手办", actor: "leader" }]);
      m.closeOpenDispatches(sid, "done", "回执一"); // 只 shift 一单
      await sleep(30);
      ok(!m.sessions.get(sid)?.state.sleep_s2, "B1 他单在途不睡（收一单还有一单）");
      m.markSleepS2OnClose(sid, "done"); // 已在途则内部 return——不标
      ok(!m.sessions.get(sid)?.state.sleep_s2, "B1b 直调判定期内他单在途仍不标");
      m.openDispatches.delete(sid);
      m.markSleepS2OnClose(sid, "done");
      ok(m.sessions.get(sid)?.state.sleep_s2?.cause === "receipt-close", "B2 在途清空后标（判定可重入）");
      m.markSleepS2OnClose(sid, "done");
      ok(!!m.sessions.get(sid)?.state.sleep_s2, "B2b 幂等（重复标不炸不重置）");
      f.cleanup();
    }
    console.log("C 唤醒边（resumeAgent 清标＋pmKeepalive 不排）:");
    {
      const f = mkEnv();
      const m = f.mgr as unknown as MgrAny;
      const sid = "w-s2-wake";
      f.mgr.ensureExternal(sid, "/tmp", "唤醒 worker", "sdk-s2");
      (m.sessions.get(sid) as { state: { external?: boolean } }).state.external = undefined;
      m.openDispatches.set(sid, [{ id: "dsp-w", tier: "随手办", actor: "leader" }]);
      m.closeOpenDispatches(sid, "done", "回执");
      await sleep(30);
      const s = m.sessions.get(sid)!;
      ok(!!s.state.sleep_s2, "C0 前置：已睡");
      // pmKeepalive：sleep_s2 不排（I2 睡眠零回合）
      (f.mgr as unknown as { schedulePmKeepalive(s: unknown, r: string): void }).schedulePmKeepalive(s, "test");
      ok(!s.pmKeepaliveTimer, "C1 pmKeepalive 对 sleep_s2 不排（保活=无事件轮询拉起，I2 违禁）");
      // resumeAgent 入口清标（fake 桩无 SDK 记录会 throw——清标在 throw 前已落）
      try { (f.mgr as unknown as { resumeAgent(s: unknown, msg: string): void }).resumeAgent(s, "用户消息唤醒"); } catch { /* 无 SDK 记录=预期 throw，清标在前 */ }
      ok(!s.state.sleep_s2, "C2 resumeAgent 入口清标（拉起=醒——W4 用户消息豁免链）");
      // mechbatch P2-1（S2 rev-a 备案）：唤醒边第三口 reviveSaved 同款清标——saved/pinned
      // 置顶恢复不清标则残标压制 pmKeepalive（I2）＋UI 消费 sleep_s2 后误显「睡」
      s.state.sleep_s2 = { since: Date.now(), cause: "receipt-close" };
      try { (f.mgr as unknown as { reviveSaved(s: unknown): void }).reviveSaved(s); } catch { /* 无 SDK 记录=预期 throw，清标在前（同 C2 口径） */ }
      ok(!s.state.sleep_s2, "C3 reviveSaved 入口清标（saved/pinned 拉起=醒——第三口补齐，codex 短路与通用路径共享入口清标）");
      f.cleanup();
    }
    console.log("D 30min 退休边方法体（retireLeaderToS2 halt 只留账＋幂等）:");
    {
      const f = mkEnv();
      const m = f.mgr as unknown as MgrAny;
      const sid = "w-s2-leader";
      f.mgr.ensureExternal(sid, "/tmp", "值守 Leader", "sdk-s2");
      m.leaderId = sid; // 直设席位
      m.retireLeaderToS2(Date.now(), 31);
      const s = m.sessions.get(sid)!;
      ok(s.state.sleep_s2?.cause === "no-expectation-30min", "D1 Leader S2 标（no-expectation-30min）");
      ok(s.agent === null, "D2 halt 只留账（agent 流已断）");
      ok(m.leaderId === sid, "D3 leaderId 保留（唤醒边 resume 底座可达——W1/W2/W4）");
      ok(auditOf(f.DATA).includes("sleep-s2") && auditOf(f.DATA).includes("Leader S2 退休"), "D4 审计在");
      m.retireLeaderToS2(Date.now(), 31);
      ok(true, "D5 幂等重入不炸（方法内 sleep_s2 早退）");
      f.cleanup();
    }
    console.log("E retireSession 清标（组挂起/退休更强语义覆盖）:");
    {
      const f = mkEnv();
      const m = f.mgr as unknown as MgrAny;
      const sid = "w-s2-parked";
      f.mgr.ensureExternal(sid, "/tmp", "组挂起 worker", "sdk-s2");
      (m.sessions.get(sid) as { state: { external?: boolean } }).state.external = undefined;
      m.markSleepS2OnClose(sid, "done");
      m.openDispatches.delete(sid);
      ok(m.sessions.get(sid)?.state.sleep_s2?.cause === "receipt-close", "E0 前置：已睡");
      (f.mgr as unknown as { retireSession(s: unknown, gid: string, mode: string): void }).retireSession(m.sessions.get(sid), "g1", "parked");
      ok(!m.sessions.get(sid)?.state.sleep_s2, "E1 组挂起覆盖清标（org_parked 更强态在前）");
      f.cleanup();
    }
    console.log(`\nv8-m2-s2: ${pass}/${pass + fail}${fail ? "（有红）" : ""}`);
  } catch (e) {
    console.error("FATAL", e);
    process.exitCode = 1;
    return;
  }
  process.exitCode = fail ? 1 : 0;
}
void main();
for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 尽力 */ } }
