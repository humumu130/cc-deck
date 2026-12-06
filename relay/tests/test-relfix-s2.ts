// relfix-s S2 目录锁集成测试：同 anchor_dir 活派单在制时新派单被拒（人话报错含
// 在制单号）；完成后可再派；queue_replay 重入豁免。0927 混合工作区坏包事故闸级根治件。
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
import { readDispatchLog } from "../src/org.js";
import { createGroup, decideConfirm, setGroupStatus } from "../src/projects.js";
import type { RelayConfig } from "../src/config.js";
import type { AgentCallbacks, AgentLike } from "../src/agent-adapter.js";

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}`); }
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, ms = 3000, every = 25): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await wait(every); }
  return fn();
}

// holdTurn=true：回合挂起不收口（在途窗口拉住，测试手动放行 turnRelease()）
let holdTurn = false;
let pendingTurnCb: (() => void) | null = null;
const turnRelease = () => { holdTurn = false; const cb = pendingTurnCb; pendingTurnCb = null; cb?.(); };
const makeFakeFactory = () =>
  (_cwd: string, model: string, cb: AgentCallbacks, prompt: string | undefined): AgentLike => {
    const a: AgentLike = {
      id: randomUUID(),
      startedAt: Date.now(),
      ended: false,
      sendMessage: () => {
        const fire = () => { if (!a.ended) cb.onTurnEnd(true, "success", 10); };
        if (holdTurn) pendingTurnCb = fire; else setTimeout(fire, 10);
      },
      allow: () => false, deny: () => false, answer: () => false,
      stop: async () => { a.ended = true; cb.onSessionEnd("stopped"); },
      setPermissionMode: async () => {},
    };
    setTimeout(() => {
      if (a.ended) return;
      cb.onInit("s2-" + a.id.slice(0, 8), model, "default");
      if (prompt !== undefined) {
        const fire = () => { if (!a.ended) cb.onTurnEnd(true, "success", 10); };
        if (holdTurn) pendingTurnCb = fire; else setTimeout(fire, 10);
      }
    }, 20);
    return a;
  };

async function main() {
  const ORG = mkdtempSync(join(tmpdir(), "ccr-org-s2-"));
  const DATA = mkdtempSync(join(tmpdir(), "ccr-data-s2-"));
  // wtpin-sweep：WT 根钉扎（收口清锁/GC 扫描隔离机器全局 /private/tmp 兜底，不触兄弟 worktree）
  const WT_ROOT = mkdtempSync(join(tmpdir(), "ccr-wt-s2-"));
  const prevs: Record<string, string | undefined> = {
    CCR_ORG_DIR: process.env.CCR_ORG_DIR,
    CCR_STORAGE_READ_MODE: process.env.CCR_STORAGE_READ_MODE,
    CCR_NO_TITLE_GEN: process.env.CCR_NO_TITLE_GEN,
    CCR_CWD: process.env.CCR_CWD,
    CCR_PORT: process.env.CCR_PORT,
    CCR_WT_ROOT: process.env.CCR_WT_ROOT,
  };
  process.env.CCR_ORG_DIR = ORG;
  // DEV-217（DEV-214 F1 转产）：artifacts 面钉档——dispatch 终态归档解析 artifactsDir()，
  // 未钉=缺省生产 ~/.cc-deck/artifacts（第四口闸挂起后开发机直接拒跑）。org/data 已钉、独缺此钉。
  process.env.CCR_ARTIFACTS_DIR = mkdtempSync(join(tmpdir(), "ccr-art-relfix-s2-"));
  process.env.CCR_STORAGE_READ_MODE = "json";
  process.env.CCR_NO_TITLE_GEN = "1";
  process.env.CCR_PORT = "8792";
  process.env.CCR_WT_ROOT = WT_ROOT;
  delete process.env.CCR_CWD;
  try {
    const cfg: RelayConfig = {
      port: 8792, token: "t", tokenGenerated: false, defaultCwd: "",
      model: "test-model", bridgeToken: "bt", dataDir: DATA,
      cloudUrls: [], cloudUrl: "", cloudToken: "", employeeConfigDir: null, accountToken: "",
    };
    const bus = new EventBus({ persistPath: join(DATA, "events.ndjson") });
    const mgr = new SessionManager(bus, cfg);
    mgr.setAgentFactory(makeFakeFactory());
    const r = mgr.ensureLeader();
    assert(r.ok === true, "环境就绪（Leader 首建）");
    await waitFor(() => mgr.snapshot().find((s) => s.status === "DONE") !== undefined);

    const anchor = join(DATA, "proj-s2");
    mkdirSync(anchor, { recursive: true });

    // ---------- T1 在途拒新 ----------
    console.log("T1 同 anchor 在途拒新单:");
    holdTurn = true; // 拉住在途窗口
    const a1 = mgr.orgAction("dispatch", { anchor, prompt: "长任务 A" }) as { ok: boolean; dispatch_id?: string };
    assert(a1.ok === true, "首单 A 受理");
    await waitFor(() => readDispatchLog().some((e) => e.id === a1.dispatch_id && e.status === "running"));
    const b1 = mgr.orgAction("dispatch", { anchor, prompt: "撞车单 B" }) as { ok: boolean; error?: string };
    assert(b1.ok === false, "同锚在途时新单被拒");
    assert((b1.error ?? "").includes("目录锁"), `报错含「目录锁」（实测=${(b1.error ?? "").slice(0, 30)}）`);
    assert((b1.error ?? "").includes(String(a1.dispatch_id).slice(0, 8)), "报错含在制单号（人话可追）");

    // ---------- T2 完成后可再派 ----------
    console.log("T2 完成后可再派:");
    turnRelease(); // 放行 A 回合 → 收口（S1 闸可能翻 failed/zero_output，终态即可）
    await waitFor(() => {
      const row = readDispatchLog().find((e) => e.id === a1.dispatch_id);
      return row !== undefined && (row.status === "done" || row.status === "failed");
    });
    assert(true, "A 单已终态");
    holdTurn = true;
    const c1 = mgr.orgAction("dispatch", { anchor, prompt: "后续单 C" }) as { ok: boolean; dispatch_id?: string };
    assert(c1.ok === true, "A 终态后同锚可再派");
    turnRelease();
    if (c1.dispatch_id) await waitFor(() => { const row = readDispatchLog().find((e) => e.id === c1.dispatch_id); return row?.status === "done" || row?.status === "failed"; });

    // ---------- T3 queue_replay 重入豁免 ----------
    console.log("T3 queue_replay 重入过闸（段链排除——同单段链不是第二张单）:");
    holdTurn = true;
    const d1 = mgr.orgAction("dispatch", { anchor, prompt: "重放靶单 D" }) as { ok: boolean; dispatch_id?: string };
    assert(d1.ok === true, "D 单受理");
    await waitFor(() => readDispatchLog().some((e) => e.id === d1.dispatch_id && e.status === "running"));
    // 直调 dispatchWorker 带 queue_replay（内部重入形态）——锁排除自身段链行（relfix-
    // gateorder 起豁免收口为「排除」语义），不被 D 自己的活单挡
    const replay = mgr.dispatchWorker({ anchor, prompt: "重放靶单 D（drain 重入）", queue_replay: d1.dispatch_id });
    assert(replay.ok === true, "queue_replay 重入过闸（同 id 段链排除）");
    turnRelease();

    // ---------- T4 不同锚不受连坐 ----------
    console.log("T4 不同锚并行不受连坐:");
    holdTurn = true;
    const other = join(DATA, "proj-s2-other");
    mkdirSync(other, { recursive: true });
    const e1 = mgr.orgAction("dispatch", { anchor: other, prompt: "邻锚单 E" }) as { ok: boolean };
    assert(e1.ok === true, "不同锚目录并行不受影响（锁是 per-anchor 非 global）");
    turnRelease();

    // ---------- T5 gid 组派豁免（续作实证修订） ----------
    console.log("T5 gid 组派豁免（组内并行是生产主流——组锚≠worker 真实写面）:");
    const ganchor = join(DATA, "proj-s2-group");
    mkdirSync(ganchor, { recursive: true });
    const g = createGroup({ name: "s2 组", anchor_dir: ganchor, tier: "轻立项" });
    if (g.ok && g.confirm) decideConfirm(g.confirm.id, true, "u");
    setGroupStatus(g.ok ? g.group.id : "", "active");
    const gid = g.ok ? g.group.id : "";
    assert(!!gid, "建组+激活");
    holdTurn = true;
    const w1 = mgr.orgAction("dispatch", { gid, prompt: "组内活一（worktree-A）" }) as { ok: boolean; dispatch_id?: string };
    assert(w1.ok === true, "组内首单受理");
    await waitFor(() => readDispatchLog().some((e) => e.id === w1.dispatch_id && e.status === "running"));
    const w2 = mgr.orgAction("dispatch", { gid, prompt: "组内活二（worktree-B 并行）" }) as { ok: boolean; dispatch_id?: string };
    assert(w2.ok === true, `组内第二单不被组锚连坐（生产并行形态，实测=${w2.ok === true ? "过" : JSON.stringify((w2 as { error?: string }).error ?? "").slice(0, 60)}）`);
    // 无 gid 随手办撞组锚（CLI cwd=组锚=真实同目录写面）仍拦——组锚不是法外之地
    holdTurn = true;
    const solo = mgr.orgAction("dispatch", { anchor: ganchor, prompt: "裸派撞组锚" }) as { ok: boolean; error?: string };
    assert(solo.ok === false && (solo.error ?? "").includes("目录锁"), "无 gid 随手办撞组锚目录仍拦（台账锚=真实写面形态锁死）");
    turnRelease();
    // T6 前置清洁：等 w1/w2 收口链落定（异步收口边会触发 drain——不等待则 CAP=1 下
    // 残留会话把 F 挤进排队，后续 6b 的注入项与收口边 drain 产生时序竞争）
    await waitFor(() => [w1.dispatch_id, w2.dispatch_id].every((id) => {
      const row = readDispatchLog().find((e) => e.id === id);
      return row !== undefined && (row.status === "done" || row.status === "failed");
    }));
    await waitFor(() => (mgr as unknown as { dispatchQueueItems: unknown[] }).dispatchQueueItems.length === 0);

    // ---------- T6 relfix-gateorder：闸序＋排水豁免收口 ----------
    console.log("T6 帽满入队先过锚拒收＋排水重放重查锚（relfix-gateorder）:");
    // 6a 帽满分支闸序：F 在默认帽下派出 running 后压 CAP=2（workerConcurrencyCap 下限 2
    // 防误配——CAP=1 会被 floor 回缺省 6），在制活单+duty 会话≥2 即帽满 → 撞锚单在帽
    // 分支即被拒（修前此路径返 ok:true queued——并发闸前置架空 S2 锁，本套件历史红签名）
    const prevCap = process.env.CCR_WORKER_CONCURRENCY_CAP;
    const anchor6 = join(DATA, "proj-s2-gate6");
    mkdirSync(anchor6, { recursive: true });
    holdTurn = true;
    const f1 = mgr.orgAction("dispatch", { anchor: anchor6, prompt: "占帽活单 F" }) as { ok: boolean; dispatch_id?: string; queued?: boolean };
    assert(f1.ok === true && f1.queued !== true, "6a 前置：F 真受理非排队");
    await waitFor(() => readDispatchLog().some((e) => e.id === f1.dispatch_id && e.status === "running"));
    process.env.CCR_WORKER_CONCURRENCY_CAP = "2";
    const g6 = mgr.orgAction("dispatch", { anchor: anchor6, prompt: "帽满撞锚单 G" }) as { ok: boolean; queued?: boolean; error?: string };
    assert(g6.ok === false && (g6.error ?? "").includes("目录锁"), `6a 帽满分支先过锚拒收（实测=${g6.ok === true ? "queued：架空复发" : (g6.error ?? "").slice(0, 44)}）`);
    // 6b 排水重放重查锚（主流程锁路径）：CAP 恢复后注入存量撞锚排队项（修前已入队的
    // 坏单形态）→ drain 重放带 queue_replay → 锁不再豁免：撞 F 拒收+failed 收口行
    if (prevCap === undefined) delete process.env.CCR_WORKER_CONCURRENCY_CAP; else process.env.CCR_WORKER_CONCURRENCY_CAP = prevCap;
    const staleId = randomUUID();
    (mgr as unknown as { dispatchQueueItems: { dispatch_id: string; enqueued_at: number; input: Record<string, unknown> }[] }).dispatchQueueItems.push(
      { dispatch_id: staleId, enqueued_at: Date.now(), input: { anchor: anchor6, prompt: "存量撞锚排队单（修前形态坏单）" } },
    );
    (mgr as unknown as { drainDispatchQueue(gid: string): void }).drainDispatchQueue("");
    const staleDone = await waitFor(() => {
      const last = readDispatchLog().filter((e) => e.id === staleId).pop();
      return last !== undefined && (last.status === "failed" || last.status === "dispatched" || last.status === "running");
    });
    const staleLast = readDispatchLog().filter((e) => e.id === staleId).pop();
    assert(staleDone && staleLast?.status === "failed" && (staleLast?.receipt ?? "").includes("目录锁"), `6b 排水重放撞锚拒收+failed 收口（末行=${staleLast?.status ?? "无行"}）`);
    // 6c 排水回队保 id（段链不漂移）：重放单帽满回队后队列项 id 不变（修前 randomUUID 漂移）
    const replayCapId = randomUUID();
    process.env.CCR_WORKER_CONCURRENCY_CAP = "2"; // F（+duty 会话）在制 ≥2 → 重放必回队
    const rr = mgr.dispatchWorker({ anchor: join(DATA, "no-clash-free"), prompt: "回队保 id 靶单（无同锚活单）", queue_replay: replayCapId });
    const qItems = (mgr as unknown as { dispatchQueueItems: { dispatch_id: string }[] }).dispatchQueueItems;
    const backIn = qItems.find((x) => x.dispatch_id === replayCapId);
    assert((rr as { queued?: boolean }).queued === true && !!backIn, "6c 帽满回队保 id（重放单不漂移新 UUID）");
    // 清场：撤队列项+恢复 CAP+放行 F
    (mgr as unknown as { dispatchQueueItems: { dispatch_id: string }[] }).dispatchQueueItems = qItems.filter((x) => x.dispatch_id !== replayCapId);
    if (prevCap === undefined) delete process.env.CCR_WORKER_CONCURRENCY_CAP; else process.env.CCR_WORKER_CONCURRENCY_CAP = prevCap;
    turnRelease();
    if (f1.dispatch_id) await waitFor(() => { const row = readDispatchLog().find((e) => e.id === f1.dispatch_id); return row?.status === "done" || row?.status === "failed"; });

    console.log(`\nS2 结果: ${pass} pass / ${fail} fail`);
    process.exit(fail > 0 ? 1 : 0);
  } finally {
    for (const [k, v] of Object.entries(prevs)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

void main();
