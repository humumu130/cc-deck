// perf-baseline-2026-12-09 修项二/三定向内存断言（PR #402 后续性能跟进批）：
//   §A 容量驱逐→bridge.forget（P1-3）：evictOldSessions 此前只删 sessions+lastStoreTodos，
//      被驱逐外部会话遗留 Bridge 侧键位/定时器；修后 twinAuditPairs（P2-1）/
//      transcriptOffsets（P2-2）随 forget 清，留存会话的账不受波及
//   §B 删卡两口同收（P2-8）：deleteSession 后 mgr 侧 per-sid churn 键全清
//      （titleRequested/turnReportSeen/assemblyObserved/assemblyProbeNegative/
//      frameAgeCache/workerBoardSeen 前缀族/workerBoardMilestoneAt）
//   §C churn 键惰性 TTL 逐出（P2-5/6/7）：sweepStale 共用件——超帽只清超窗旧账、
//      帽内不扫、新鲜条目不波及（经 handleTurnReport/assemblyObserve 真写点驱动）
//   §D deletedExtIds 内存镜像与盘面同界（P2-4）：盘面 appendDeletedExt 恒 slice(-300)，
//      内存镜像修后写后回读重建，不再随 churn 无界涨
// 直跑：cd relay && env -u CCR_ORG_DIR npm run test:evictledger
import { rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
import { Bridge } from "../src/bridge.js";
import { loadConfig } from "../src/config.js";

let pass = 0;
let fail = 0;
function ok(cond: boolean, name: string): void {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.log("  FAIL " + name); }
}

// ---- 沙盒（test-bootts 铁律：org/data/projects 钉仓库沙盒防生产渗入） ----
const SB = (p: string) => fileURLToPath(new URL(p, import.meta.url));
for (const d of ["../data/test-evictledger-org/", "../data/test-evictledger-data/", "../data/test-evictledger-projects/"]) {
  rmSync(SB(d), { recursive: true, force: true });
  mkdirSync(SB(d), { recursive: true });
}
process.env.CCR_ORG_DIR = SB("../data/test-evictledger-org/");
process.env.CCR_DATA_DIR = SB("../data/test-evictledger-data/");
process.env.CCR_PROJECTS_ROOT = SB("../data/test-evictledger-projects/");
delete process.env.CC_DECK_PLUGIN;
delete process.env.CCR_PARENT_PID;
delete process.env.CCR_RELAY_CHILD;
delete process.env.CCR_EMPLOYEE_CONFIG_DIR;
process.env.CCR_CLOUD_URL = "";
process.env.CCR_NO_TITLE_GEN = "1";
process.env.CCR_NO_LEADER = "1";
process.env.CCR_ENGINE_SCAN_MS = "60000"; // 引擎扫描拉远：断言窗口不受冷首扫干扰
process.env.CCR_SESSIONS_ROOT = SB("../data/test-evictledger-projects/sessions/");
mkdirSync(process.env.CCR_SESSIONS_ROOT, { recursive: true });

const DATA = process.env.CCR_DATA_DIR;
const cfg = loadConfig();
cfg.token = "t";
const bus = new EventBus({ persistPath: join(DATA, "events.ndjson") });
const mgr = new SessionManager(bus, cfg);
const bridge = new Bridge(bus, mgr, { gateTools: new Set(), hasClients: () => false, dataDir: DATA });
mgr.setBridge(bridge);

const anyMgr = mgr as unknown as Record<string, unknown>;
const anyBridge = bridge as unknown as Record<string, unknown>;
const mkExt = (i: number, startedAt: number): string => {
  const id = `ext-evict${i.toString().padStart(3, "0")}`;
  mgr.ensureExternal(id, `C:/work/evict-${i}`, `性能跟进批夹具 ${i}`, "", startedAt);
  mgr.setExternalStatus(id, "DONE", "test-finish");
  return id;
};

// ---------- §A 容量驱逐→bridge.forget（P1-3＋P2-1/P2-2） ----------
{
  // 填满 MAX_SESSIONS(20)＋1：evictOldSessions 由 create 边驱动，这里直接驱动私有法
  //（单点同源——create 只是调用方之一）
  const ids = Array.from({ length: 21 }, (_, i) => mkExt(i, 1_700_000_000_000 + i * 60_000));
  // 预置 churn 账：twinAuditPairs（P2-1）与 transcriptOffsets（P2-2）每会话一条
  for (const id of ids) {
    (anyBridge.twinAuditPairs as Map<string, unknown>).set(id, { prev: 111, ev: 222, count: 1 });
    (anyBridge.transcriptOffsets as Map<string, number>).set(id, 4096);
  }
  const before = (anyMgr.sessions as Map<string, unknown>).size;
  (anyMgr.evictOldSessions as () => void)();
  const after = (anyMgr.sessions as Map<string, unknown>).size;
  ok(after < before, `A0 前置：容量驱逐生效（${before}→${after}）`);
  const twin = anyBridge.twinAuditPairs as Map<string, unknown>;
  const offs = anyBridge.transcriptOffsets as Map<string, number>;
  const evicted = ids.filter((id) => !(anyMgr.sessions as Map<string, unknown>).has(id));
  const kept = ids.filter((id) => (anyMgr.sessions as Map<string, unknown>).has(id));
  ok(evicted.length > 0 && kept.length > 0, `A0 前置：驱逐/留存两侧都有样本（evicted=${evicted.length} kept=${kept.length}）`);
  ok(evicted.every((id) => !twin.has(id) && !offs.has(id)), "A1 被驱逐会话的 twinAuditPairs/transcriptOffsets 已清（P1-3 补 forget→P2-1/P2-2 入账）");
  ok(kept.every((id) => twin.has(id) && offs.has(id)), "A2 留存会话的 bridge 账不受波及（forget 只清离场者）");
  ok(evicted.every((id) => !(anyMgr.titleRequested as Set<string>).has(id) && !(anyMgr.turnReportSeen as Map<string, unknown>).has(id)),
    "A3 被驱逐会话的 mgr 侧 churn 键已清（P2-8 forgetSessionLedger 驱逐口）");
}

// ---------- §B 删卡两口同收（P2-8：deleteSession 口） ----------
{
  const id = mkExt(900, 1_700_000_900_000);
  // 预置全族 churn 键（sid 键控＋sid:event 复合键两形态）
  (anyMgr.titleRequested as Set<string>).add(id);
  (anyMgr.turnReportSeen as Map<string, unknown>).set(id, { at: Date.now(), key: "k" });
  (anyMgr.assemblyObserved as Map<string, unknown>).set(id, { tools: new Set(["bash"]), kinds: new Set(), lastAt: Date.now() });
  (anyMgr.assemblyProbeNegative as Map<string, number>).set(id, Date.now());
  (anyMgr.frameAgeCache as Map<string, unknown>).set(id, { at: null, ts: Date.now() });
  (anyMgr.workerBoardSeen as Map<string, string>).set(`${id}:worker-ack`, "d-1");
  (anyMgr.workerBoardMilestoneAt as Map<string, number>).set(id, Date.now());
  (anyBridge.twinAuditPairs as Map<string, unknown>).set(id, { prev: 1, ev: 2, count: 1 });
  ok(mgr.deleteSession(id), "B0 前置：删卡成功");
  ok(!(anyMgr.titleRequested as Set<string>).has(id)
    && !(anyMgr.turnReportSeen as Map<string, unknown>).has(id)
    && !(anyMgr.assemblyObserved as Map<string, unknown>).has(id)
    && !(anyMgr.assemblyProbeNegative as Map<string, number>).has(id)
    && !(anyMgr.frameAgeCache as Map<string, unknown>).has(id)
    && !(anyMgr.workerBoardMilestoneAt as Map<string, number>).has(id), "B1 删卡后 mgr 侧 per-sid churn 键全清");
  ok(!(anyMgr.workerBoardSeen as Map<string, string>).has(`${id}:worker-ack`), "B2 workerBoardSeen 复合键（sid:event 前缀族）随删卡清");
  ok(!(anyBridge.twinAuditPairs as Map<string, unknown>).has(id) && !(anyBridge.transcriptOffsets as Map<string, number>).has(id), "B3 删卡后 bridge 侧两 churn 账清（既有 forget＋本批 P2-1/P2-2）");
}

// ---------- §C churn 键惰性 TTL 逐出（P2-5/6/7：sweepStale 共用件） ----------
{
  const now = Date.now();
  // C1 turnReportSeen 写点驱动：>200 帽＋旧账（>10min）清、新鲜账留
  const trs = anyMgr.turnReportSeen as Map<string, { at: number; key: string }>;
  trs.clear();
  for (let i = 0; i < 205; i++) trs.set(`old-sid-${i}`, { at: now - 20 * 60_000, key: "k" });
  trs.set("fresh-sid", { at: now, key: "k" });
  mgr.handleTurnReport("trigger-sid", "tk"); // 写点触发 sweep（新条目本身也新鲜）
  ok(trs.size <= 3 && !trs.has("old-sid-0") && trs.has("fresh-sid") && trs.has("trigger-sid"),
    `C1 turnReportSeen 超帽清 10min 前旧账、新鲜账留（余 ${trs.size}）`);
  // C2 assemblyObserve 写点驱动：>64 帽＋过期（>1h）清、新鲜（并集账）留
  const aob = anyMgr.assemblyObserved as Map<string, { tools: Set<string>; kinds: Set<string>; lastAt: number }>;
  aob.clear();
  for (let i = 0; i < 70; i++) aob.set(`stale-sid-${i}`, { tools: new Set(["bash"]), kinds: new Set(), lastAt: now - 2 * 3_600_000 });
  aob.set("live-sid", { tools: new Set(["read"]), kinds: new Set(), lastAt: now });
  (anyMgr.assemblyObserve as (sid: string, patch: { tools?: string[] }) => void)("live-sid", { tools: ["grep"] });
  ok(!aob.has("stale-sid-0") && aob.has("live-sid") && aob.get("live-sid")!.tools.has("grep"),
    "C2 assemblyObserved 超帽清过期（读侧本就 null 的语义死数据）、活会话并集不损");
  // C3 sweepStale 共用件单元面：帽内不扫（零误删面）＋超帽只清超窗
  const probe = new Map<string, number>();
  for (let i = 0; i < 5; i++) probe.set(`n-${i}`, now - 99 * 60_000);
  (SessionManager as unknown as { sweepStale: (m: Map<string, number>, cap: number, ttl: number, tsOf: (v: number) => number) => void })
    .sweepStale(probe, 200, 600_000, (v) => v);
  ok(probe.size === 5, "C3 帽内不扫（小账零开销零误删）");
  for (let i = 5; i < 210; i++) probe.set(`n-${i}`, i < 100 ? now - 30 * 60_000 : now);
  (SessionManager as unknown as { sweepStale: (m: Map<string, number>, cap: number, ttl: number, tsOf: (v: number) => number) => void })
    .sweepStale(probe, 200, 600_000, (v) => v);
  ok(probe.size === 110 && !probe.has("n-6") && probe.has("n-199"), "C4 超帽只清超窗旧账（新鲜条目不受波及）");
}

// ---------- §D deletedExtIds 内存镜像与盘面同界（P2-4） ----------
{
  // 预播 300 条墓碑（模拟长跑盘面）→ 新 mgr 启动镜像 300 → 删一卡 → 盘面 301→slice(-300)，
  // 内存回读重建后 ≤300 且含新墓碑
  const pre: string[] = Array.from({ length: 300 }, (_, i) => `ext-pre${i.toString().padStart(4, "0")}`);
  writeFileSync(join(DATA, "deleted-ext.json"), JSON.stringify(pre));
  const bus2 = new EventBus({ persistPath: join(DATA, "events2.ndjson") });
  const mgr2 = new SessionManager(bus2, cfg);
  const anyMgr2 = mgr2 as unknown as Record<string, unknown>;
  const id = "ext-trim-cap";
  mgr2.ensureExternal(id, "C:/work/trim", "P2-4 夹具");
  mgr2.setBridge(bridge);
  const sizeBefore = (anyMgr2.deletedExtIds as Set<string>).size;
  ok(sizeBefore === 300, `D0 前置：boot 镜像=盘面 300（实 ${sizeBefore}）`);
  ok(mgr2.deleteSession(id), "D1 前置：删卡成功");
  const tomb = anyMgr2.deletedExtIds as Set<string>;
  ok(tomb.size <= 300 && tomb.has("ext-trim-cap"), `D2 删卡后内存镜像回读重建=与盘面同界（${tomb.size}≤300 且含新墓碑——不再随 churn 无界涨）`);
  ok(!tomb.has("ext-pre0000"), "D3 最旧墓碑两存储一致淘汰（盘面 slice(-300) 语义在内存侧成立）");
}

console.log(`\n== test-evictledger 汇总：${pass} ok / ${fail} FAIL ==`);
for (const d of ["../data/test-evictledger-org/", "../data/test-evictledger-data/", "../data/test-evictledger-projects/"]) {
  rmSync(SB(d), { recursive: true, force: true });
}
process.exit(fail ? 1 : 0);
