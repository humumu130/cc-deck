// T1 条件唤醒基建最小版（DEV-43）——测试锚。任务书口径：「谓词器最小集带测试锚
// （事实成立触发/不成立不触发/expires 兜底三负向）」。分组：
//   E 组  评估器纯函数：三负向 + triggerAfter 窗 + 一次性 + 词表谓词族
//   S 组  存储：round-trip / 坏文件空表 / arm-cancel 生命周期
//   V 组  服务 tick：fire 外发一次 / 不满足零外发 / expires 兜底触达 / checks 计数
//   R 组  tick/arm 竞争回归（DEV-51 P2-1：状态先落盘再外发）
//   D 组  必达重试（DEV-52：fired≠投达——退避梯重发至投达/窗尽；E4 v8-M2 收编后每拍重发退役）
//   P 组  cloud-push 单元：端点推导 / fetch 桩断言（头/载荷/超时）/ 配对手机解析
//   H 组  HTTP 载荷校验（armWakeupFromHttp 词表闸）
//   M 组  装配面（DEV-54：wakeup 闸在顶层解耦 patrol——防意外耦合回潮；DEV-52：外发腿消费投达真值）
//   X 组  手机端帧解析（expo-app/src/bridge-alert 纯函数——relay 侧代跑，node 直测面惯例）
//   A 组  桥侧共享单源（cloud-bridge/src/alert：parseAlertPayload/buildAlertFrame/limiter）
//   N 组  P3-4（r2）：env 数值安全解析（负/0/NaN/Infinity 四形态回落或按意图）
//   W10/G3/G6/G7：r2 审查返修锁（P1-1 并窗必达/P2-3 接卡锚/P1-1 停放抛错/P2-2 幽灵规则）
// 直跑：env -u CCR_ORG_DIR npx tsx tests/test-wakeup.ts
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  evaluateWakeup, loadWakeupRules, saveWakeupRules, newWakeupRule, WakeupService,
  evaluateS1Convergence, expectationArmParams, EXPECT_RULE_CREATED_BY, envMs, envCount, partitionWakeBatch,
  mkPlanExecutor, planCronChainBatchDefect,
  type WakeupFacts, type WakeupRule, type WakeBatchItem, type WakeupPredicate,
} from "../src/wakeup.js";
import { armWakeupFromHttp, setWakeupService, clearWakeupServiceForTest } from "../src/wakeup-api.js";
import { startServer } from "../src/ws-server.js";
import { bridgeAlertEndpoint, pushBridgeAlert, pairedPhoneDevs } from "../src/cloud-push.js";
import { parseBridgeAlert } from "../../expo-app/src/bridge-alert.js";
import { parseAlertPayload, buildAlertFrame, createAlertLimiter } from "../../cloud-bridge/src/alert.js";
// ---- v8-M1 G 组（session-manager 联动）依赖 ----
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
// r-fix 合流（C-1 批修 rebase）：两侧都保留——S4 的 projects 扩展导入（findGroup/
// listBoards，冻结探针/推导器用）＋S3 的 type DispatchEntry 与 pr-truth 采集腿导入。
import { createGroup, setGroupStatus, findGroup, listBoards, loadBoard, upsertBoardEntry, setLightConfirmTrusted, listPendingConfirms, decideConfirm } from "../src/projects.js";
import { readDispatchLog, type DispatchEntry } from "../src/org.js";
import { enqueueItem, savePlanQueue, loadPlanQueue, nextRunAt, PLAN_FLAP_DEFAULT_MS } from "../src/plan-queue.js"; // v8-M3-S2：plan 命令/抽方法对照组；r-fix 增 PLAN_FLAP_DEFAULT_MS（F2b 下钳常量同源断言）
// ---- v8-M3-S3（t-b42f7a20）：pr_checks 谓词＋pr-truth 采集腿 ----
import {
  ciOfRollup, parsePrViewJson, prTruthChecks, collectPrTruthTargets, freshPrTruthChecks,
  loadPrTruthCache, writePrTruthCache, PrTruthModule, prTruthCacheExists, type PrTruthCache,
} from "../src/pr-truth.js";
import { claimWorktreeLock } from "../src/dispatch-lock.js";
import type { RelayConfig } from "../src/config.js";
import type { AgentCallbacks, AgentLike } from "../src/agent-adapter.js";

let pass = 0, fail = 0;
function ok(cond: boolean, name: string) {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.log("  FAIL " + name); }
}

const FACTS: WakeupFacts = {
  sessions: [
    { sessionId: "s-pm", status: "ERROR", external: true },
    { sessionId: "s-worker", status: "WORKING", external: true },
    { sessionId: "s-internal", status: "WORKING", external: false },
  ],
  // E2（v8-M2）：id 一等字段＋boardGroups 组级事实（facts 面升格）
  boardEntries: [
    { id: "t-aaa11111", text: "DEV-43 防线通电", status: "claimed" },
    { id: "t-bbb22222", text: "DEV-42 别的单", status: "submitted" },
  ],
  boardGroups: [
    { id: "pg-full", total: 3, terminal: 3 },
    { id: "pg-mixed", total: 3, terminal: 1 },
    { id: "pg-empty", total: 0, terminal: 0 },
  ],
  notificationPending: 7,
};

const rule = (over: Partial<WakeupRule> = {}): WakeupRule => ({
  id: "wk-test", createdAt: 1_000_000, createdBy: "test",
  predicate: { kind: "session_status", status: "ERROR" },
  title: "PM 候命位死亡", body: "duty 会话转 ERROR",
  state: "armed", checks: 0, ...over,
});

console.log("E 组 评估器（三负向 + 窗 + 一次性）");
ok(evaluateWakeup(rule(), FACTS, 1_100_000).action === "fire", "E1 事实成立 → fire");
ok(evaluateWakeup(rule({ predicate: { kind: "session_status", status: "WAITING" } }), FACTS, 1_100_000).action === "wait", "E2 事实不成立 → wait（不触发）");
ok(evaluateWakeup(rule({ expiresAt: 1_050_000 }), FACTS, 1_100_000).action === "expire", "E3 expires 到期 → expire（兜底优先于事实——硬上限语义）");
ok(evaluateWakeup(rule({ expiresAt: 1_050_000 }), { sessions: [], boardEntries: [], boardGroups: [], notificationPending: 0 }, 1_100_000).action === "expire", "E4 expires 到期且事实不成立 → expire（兜底触达位）");
ok(evaluateWakeup(rule({ triggerAfterMs: 500_000 }), FACTS, 1_100_000).action === "wait", "E5 triggerAfter 窗内事实已成立 → wait（防创建即触发的自反噪声）");
ok(evaluateWakeup(rule({ triggerAfterMs: 500_000 }), FACTS, 1_600_000).action === "fire", "E6 triggerAfter 窗满后事实成立 → fire");
ok(evaluateWakeup(rule({ state: "fired" }), FACTS, 1_100_000).action === "noop", "E7 非 armed（已触发）→ noop（一次性）");
ok(evaluateWakeup(rule({ predicate: { kind: "session_status", status: "ERROR", sessionId: "s-worker" } }), FACTS, 1_100_000).action === "wait", "E8 sessionId 限定不匹配 → wait");
ok(evaluateWakeup(rule({ predicate: { kind: "session_status", status: "WORKING", external: true } }), FACTS, 1_100_000).action === "fire", "E9 external 过滤命中 external WORKING");
ok(evaluateWakeup(rule({ predicate: { kind: "board_entry_status", status: "submitted", textIncludes: "DEV-42" } }), FACTS, 1_100_000).action === "fire", "E10 板卡谓词：状态+文本包含 → fire");
ok(evaluateWakeup(rule({ predicate: { kind: "board_entry_status", status: "submitted", textIncludes: "DEV-99" } }), FACTS, 1_100_000).action === "wait", "E11 板卡谓词：文本不包含 → wait");
ok(evaluateWakeup(rule({ predicate: { kind: "notification_pending", minCount: 8 } }), FACTS, 1_100_000).action === "wait", "E12 通知积压未越线 → wait");
ok(evaluateWakeup(rule({ predicate: { kind: "notification_pending", minCount: 7 } }), FACTS, 1_100_000).action === "fire", "E13 通知积压越线（≥） → fire");

console.log("Y 组 E2（v8-M2）谓词族：entry_id 精确键＋children_done＋存量兼容");
{
  // ---- entryId 精确键（FACTS: t-aaa11111=claimed「DEV-43 防线通电」/t-bbb22222=submitted「DEV-42 别的单」） ----
  ok(evaluateWakeup(rule({ predicate: { kind: "board_entry_status", status: "submitted", entryId: "t-bbb22222" } }), FACTS, 1_100_000).action === "fire", "Y1 entryId 精确命中（id 等值＋状态匹配）");
  ok(evaluateWakeup(rule({ predicate: { kind: "board_entry_status", status: "submitted", entryId: "t-bbb22223" } }), FACTS, 1_100_000).action === "wait", "Y2 entryId 不匹配 → wait（等值不满足，一字符之差不命中）");
  ok(evaluateWakeup(rule({ predicate: { kind: "board_entry_status", status: "submitted", entryId: "t-bbb2222" } }), FACTS, 1_100_000).action === "wait", "Y2b entryId 前缀≠等值（id 严格等值——弱锚子串语义在 entryId 键上不成立）");
  ok(evaluateWakeup(rule({ predicate: { kind: "board_entry_status", status: "claimed", entryId: "t-bbb22222" } }), FACTS, 1_100_000).action === "wait", "Y2c entryId 命中但状态不符 → wait（id 键与状态 AND）");
  ok(evaluateWakeup(rule({ predicate: { kind: "board_entry_status", status: "submitted", entryId: "t-bbb22222", textIncludes: "DEV-42" } }), FACTS, 1_100_000).action === "fire", "Y3 entryId＋textIncludes 同场 AND 全满足 → fire");
  ok(evaluateWakeup(rule({ predicate: { kind: "board_entry_status", status: "submitted", entryId: "t-bbb22222", textIncludes: "DEV-99" } }), FACTS, 1_100_000).action === "wait", "Y3b AND 一侧不满足 → wait（id 对但题名不含）");
  ok(evaluateWakeup(rule({ predicate: { kind: "board_entry_status", status: "submitted", entryId: "t-bbb22222" } }), { sessions: [], boardEntries: [{ text: "DEV-42 别的单", status: "submitted" }], boardGroups: [], notificationPending: 0 }, 1_100_000).action === "wait", "Y4 事实缺 id 字段 → entryId 键不匹配（不猜——缺键=不匹配）");
  // ---- 存量兼容（验收⑤：拼接退役后 textIncludes 规则评估与 M1 基线逐例一致） ----
  ok(evaluateWakeup(rule({ predicate: { kind: "board_entry_status", status: "submitted", textIncludes: "DEV-42" } }), { sessions: [], boardEntries: [{ id: "t-bbb22222", text: "DEV-42 别的单", status: "submitted" }], boardGroups: [], notificationPending: 0 }, 1_100_000).action === "fire", "Y5 存量题名子串锚兼容（纯 text 事实面照旧命中——DEV-42 类零变化）");
  ok(evaluateWakeup(rule({ predicate: { kind: "board_entry_status", status: "submitted", textIncludes: "t-bbb22222" } }), { sessions: [], boardEntries: [{ id: "t-bbb22222", text: "DEV-42 别的单", status: "submitted" }], boardGroups: [], notificationPending: 0 }, 1_100_000).action === "fire", "Y6 存量 id 锚兼容（dev56-smoke 同形态：textIncludes=卡id 在纯 text 事实面经 id 等值兜底照旧命中——评估结果与 M1 基线一致）");
  ok(evaluateWakeup(rule({ predicate: { kind: "board_entry_status", status: "submitted", textIncludes: "t-bbb22222" } }), { sessions: [], boardEntries: [{ id: "t-ccc33333", text: "DEV-42 别的单", status: "submitted" }], boardGroups: [], notificationPending: 0 }, 1_100_000).action === "wait", "Y6b 存量 id 锚不误伤（id 不同题名相同 → 不命中——等值兜底非子串）");
  // ---- children_done 三态（FACTS: pg-full=3/3·pg-mixed=3/1·pg-empty=0/0） ----
  ok(evaluateWakeup(rule({ predicate: { kind: "children_done", boardId: "pg-full" } }), FACTS, 1_100_000).action === "fire", "Y7 children_done 全终态 → fire（组内末卡翻终态当拍）");
  ok(evaluateWakeup(rule({ predicate: { kind: "children_done", boardId: "pg-mixed" } }), FACTS, 1_100_000).action === "wait", "Y7b children_done 非全终态 → wait");
  ok(evaluateWakeup(rule({ predicate: { kind: "children_done", boardId: "pg-empty" } }), FACTS, 1_100_000).action === "wait", "Y7c children_done 空组恒 false（防自反噪声——与 triggerAfterMs 语义对齐）");
  ok(evaluateWakeup(rule({ predicate: { kind: "children_done", boardId: "pg-absent" } }), FACTS, 1_100_000).action === "wait", "Y7d children_done 组缺席 → false（boardId 无对应组）");
  // ---- wordlist 闸（wakeup-api） ----
  const w1 = armWakeupFromHttp({ action: "arm", title: "t", body: "b", predicate: { kind: "board_entry_status", status: "submitted", entryId: "t-abc12345" } });
  ok(w1.ok && (w1.rule?.predicate as { entryId?: string }).entryId === "t-abc12345", "Y8a HTTP entryId 合法透传");
  ok(armWakeupFromHttp({ action: "arm", title: "t", body: "b", predicate: { kind: "board_entry_status", status: "submitted", entryId: "  " } }).ok === false, "Y8b entryId 空白串拒（显式给键无值=幽灵规则空等 expires）");
  const w3 = armWakeupFromHttp({ action: "arm", title: "t", body: "b", predicate: { kind: "board_entry_status", status: "submitted", entryId: "x".repeat(100) } });
  ok(w3.ok && (w3.rule?.predicate as { entryId?: string }).entryId?.length === 64, "Y8c entryId 长度帽 64（异常长载荷截断）");
  const w4 = armWakeupFromHttp({ action: "arm", title: "t", body: "b", predicate: { kind: "children_done", boardId: "pg-1" } });
  ok(w4.ok && (w4.rule?.predicate as { boardId?: string }).boardId === "pg-1", "Y8d children_done 合法透传");
  ok(armWakeupFromHttp({ action: "arm", title: "t", body: "b", predicate: { kind: "children_done" } }).ok === false, "Y8e children_done 缺 boardId 拒");
  ok(armWakeupFromHttp({ action: "arm", title: "t", body: "b", predicate: { kind: "board_entry_v2", status: "done" } }).ok === false, "Y8f 幽灵 kind 拒（词表闸）");
}

console.log("Z 组 E4（v8-M2）防风暴：注入频控／runaway／DEV-52 退避");
const zDirs: string[] = []; // E4（v8-M2）Z 组频控/退避服务沙盒（尾清与 gDirs 合流）
let zSeq = 0;
{
  const mkE4 = (opts: { rateMax?: number; runawayMax?: number; runawayGapMs?: number; rateWindowMs?: number; backoff?: number[]; retryMs?: number; pushFail?: boolean; wake?: boolean }) => {
    const D = mkdtempSync(join(tmpdir(), `wakeup-e4-${++zSeq}-`));
    zDirs.push(D);
    const st = { clock: 1_000_000, injects: 0, pushes: 0 };
    const reports: string[] = [];
    const svc = new WakeupService({
      dataDir: D,
      push: async () => { st.pushes++; return { delivered: !opts.pushFail }; },
      facts: () => ({ sessions: [], boardEntries: [], boardGroups: [], notificationPending: 1 }),
      now: () => st.clock,
      report: (l) => reports.push(l),
      ...(opts.wake === false ? {} : { wake: () => { st.injects++; } }),
      wakeGapMs: 0,
      ...(opts.rateMax !== undefined ? { wakeRateMax: opts.rateMax } : {}),
      ...(opts.rateWindowMs !== undefined ? { wakeRateWindowMs: opts.rateWindowMs } : {}),
      ...(opts.runawayMax !== undefined ? { wakeRunawayMax: opts.runawayMax } : {}),
      ...(opts.runawayGapMs !== undefined ? { wakeRunawayGapMs: opts.runawayGapMs } : {}),
      ...(opts.backoff ? { retryBackoffMs: opts.backoff } : {}),
      ...(opts.retryMs !== undefined ? { retryMs: opts.retryMs } : {}),
    });
    const arm = (title: string, wake: "pm" | "user" = "pm") => svc.arm({ predicate: { kind: "notification_pending", minCount: 1 }, title, body: "b", createdBy: "t", wake });
    return { st, reports, svc, arm, D };
  };
  // ---- Z1 频控：1h 窗 ≤N，超限转 W5（注入挂起＋pm 档回落手机腿，不删规则）----
  {
    const { st, reports, svc, arm, D } = mkE4({ rateMax: 2, rateWindowMs: 3_600_000, runawayMax: 99, runawayGapMs: 60_000 });
    arm("z1-r1"); await svc.tick(); ok(st.injects === 1, "Z1a 首注入过闸（窗内 1/2）");
    arm("z1-r2"); st.clock += 1_000; await svc.tick(); ok(st.injects === 2, "Z1b 第二注入过闸（窗内 2/2）");
    arm("z1-r3"); st.clock += 1_000; await svc.tick();
    const r3 = loadWakeupRules(D).find((r) => r.title === "z1-r3");
    ok(st.injects === 2 && reports.some((l) => l.startsWith("WAKE-RATE-LIMITED")), "Z1c 窗满第 3 注入挂起（WAKE-RATE-LIMITED 可观测——超限转 W5）");
    ok(!!r3 && r3.state === "fired" && r3.deliveredAt !== undefined, "Z1d 超限规则不删不丢触达：照常 fire＋手机腿投达（pm 档回落）");
    arm("z1-r4"); st.clock += 3_600_001; await svc.tick();
    ok(st.injects === 3, "Z1e 恢复行为：窗滑出后注入自然恢复（E4 频控非终身上限）");
    svc.stop();
  }
  // ---- Z2 runaway：相邻 ≤gap 连击达 3 → 暂停；稀疏注入不误伤；链滑出恢复 ----
  {
    const { st, reports, svc, arm } = mkE4({ rateMax: 99, runawayMax: 3, runawayGapMs: 600_000, rateWindowMs: 3_600_000 });
    const t0 = 1_000_000;
    for (const [i, dt] of [0, 5 * 60_000, 8 * 60_000].entries()) { st.clock = t0 + dt; arm(`z2-r${i + 1}`); await svc.tick(); }
    ok(st.injects === 3, "Z2a 三连注入（相邻 ≤10min）全过（连击 3/3 恰未越界——第 3 次是链成时点）");
    st.clock = t0 + 9 * 60_000; arm("z2-r4"); await svc.tick();
    ok(st.injects === 3 && reports.some((l) => l.startsWith("WAKE-RUNAWAY-PAUSED")), "Z2b 三连后第 4 注入暂停（multica 三连暂停对齐，WAKE-RUNAWAY-PAUSED 可观测）");
    st.clock = t0 + 9 * 60_000 + 61 * 60_000; arm("z2-r5"); await svc.tick();
    ok(st.injects === 4, "Z2c 恢复行为：连击链滑出窗后注入恢复");
    svc.stop();
  }
  {
    const { st, reports, svc, arm } = mkE4({ rateMax: 99, runawayMax: 3, runawayGapMs: 600_000, rateWindowMs: 3_600_000 });
    const t0 = 1_000_000;
    for (const [i, dt] of [0, 11 * 60_000, 22 * 60_000, 33 * 60_000].entries()) { st.clock = t0 + dt; arm(`z2s-r${i + 1}`); await svc.tick(); }
    ok(st.injects === 4 && !reports.some((l) => l.startsWith("WAKE-RUNAWAY-PAUSED")), "Z2d 负向：稀疏注入（相邻 >10min 连击恒 1）不触发 runaway——密集环才断、正常工作流不误伤");
    svc.stop();
  }
  // ---- Z3 DEV-52 收编：必达重发退避梯（替代每拍重发）；窗尽放弃不变；投达即闭合 ----
  {
    const { st, reports, svc, arm, D } = mkE4({ backoff: [60_000, 300_000], retryMs: 600_000, pushFail: true, wake: false });
    const t0 = 1_000_000;
    arm("z3-r1", "user"); await svc.tick();
    ok(st.pushes === 1 && reports.some((l) => l.startsWith("PUSH-PENDING")), "Z3a fire 拍首发失败（attempts=1，PUSH-PENDING 可观测）");
    st.clock = t0 + 30_000; await svc.tick();
    ok(st.pushes === 1, "Z3b 退避档内（1min 未满）不重发——原「每拍重发」形态就此收口");
    st.clock = t0 + 61_000; await svc.tick();
    ok(st.pushes === 2, "Z3c 退避满档（1min）第 2 次重发");
    st.clock = t0 + 301_000; await svc.tick();
    ok(st.pushes === 2, "Z3d 第 2 档（5min）未满不重发");
    st.clock = t0 + 361_001; await svc.tick();
    ok(st.pushes === 3, "Z3e 第 2 档满第 3 次重发（attempts=3 起恒取末档封顶）");
    st.clock = t0 + 601_000; await svc.tick();
    const r = loadWakeupRules(D).find((x) => x.title === "z3-r1");
    ok(st.pushes === 3 && r?.deliveryGaveUpAt !== undefined && (r.deliveryAttempts ?? 0) === 3, "Z3f 必达窗尽转 PUSH-GAVEUP（放弃口径不变：窗仍是硬上限，退避只改节奏）");
    svc.stop();
  }
  {
    const { st, svc, arm, D } = mkE4({ backoff: [60_000], pushFail: true, wake: false });
    const t0 = 1_000_000;
    arm("z4-r1", "user"); await svc.tick();
    ok(st.pushes === 1, "Z4a 首发失败");
    st.clock = t0 + 61_000; await svc.tick();
    ok(st.pushes === 2, "Z4b 退避满档续发");
    const r = loadWakeupRules(D).find((x) => x.title === "z4-r1");
    ok(!!r && r.deliveryAttempts === 2 && r.lastPushAt === t0 + 61_000, "Z4c lastPushAt 退避锚落账（E4 记账位）");
    svc.stop();
  }
  // ---- Z5 envCount（E4 计数族解析：与 envMs 同口径） ----
  {
    ok(envCount("CCR_TEST_Z5", 6) === 6, "Z5a 未设 → 缺省");
    process.env.CCR_TEST_Z5 = " "; ok(envCount("CCR_TEST_Z5", 6) === 6, "Z5b 纯空白 → 缺省");
    process.env.CCR_TEST_Z5 = "-3"; ok(envCount("CCR_TEST_Z5", 6) === 6, "Z5c 负数 → 缺省");
    process.env.CCR_TEST_Z5 = "0"; ok(envCount("CCR_TEST_Z5", 6) === 0, "Z5d 显式 0 按意图返回（0=全禁注入语义）");
    process.env.CCR_TEST_Z5 = "12"; ok(envCount("CCR_TEST_Z5", 6) === 12, "Z5e 正常值直通");
    delete process.env.CCR_TEST_Z5;
  }
}

console.log("S 组 存储");
{
  const dir = mkdtempSync(join(tmpdir(), "wakeup-store-"));
  ok(loadWakeupRules(dir).length === 0, "S1 空目录 → 空表");
  const r = newWakeupRule({ predicate: { kind: "session_status", status: "DONE" }, title: "t", body: "b", createdBy: "x", expiresInMs: 60_000 }, 5_000);
  saveWakeupRules(dir, [r]);
  const back = loadWakeupRules(dir);
  ok(back.length === 1 && back[0].id === r.id && back[0].expiresAt === 65_000, "S2 round-trip 保真（含 expiresInMs→expiresAt 换算）");
  writeFileSync(join(dir, "wakeup-rules.json"), "{corrupt");
  ok(loadWakeupRules(dir).length === 0, "S3 坏文件 → 空表不炸");
  rmSync(dir, { recursive: true, force: true });
}

console.log("V 组 服务 tick（外发桩记账）");
{
  const dir = mkdtempSync(join(tmpdir(), "wakeup-svc-"));
  const pushed: Array<{ title: string; body: string; level?: string }> = [];
  let tick = 2_000_000;
  const svc = new WakeupService({
    dataDir: dir,
    push: async (title, body, level) => { pushed.push({ title, body, level }); return { delivered: true }; },
    facts: () => FACTS,
    now: () => tick,
    report: () => {},
  });
  // fire：事实成立 + 无窗
  svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "PM 死亡", body: "duty ERROR", createdBy: "t" });
  // 不满足：状态词表外的等待
  svc.arm({ predicate: { kind: "session_status", status: "WAITING" }, title: "永不满足", body: "b", createdBy: "t", expiresInMs: 100_000 });
  let r = await svc.tick();
  ok(r.fired === 1 && r.expired === 0, `V1 事实成立外发一次（fired=${r.fired}）`);
  ok(pushed.length === 1 && pushed[0].title === "PM 死亡", "V2 外发内容=规则 title/body");
  r = await svc.tick();
  ok(r.fired === 0 && pushed.length === 1, "V3 一次性：二拍不再外发");
  // expires 兜底：时钟推过 100s 窗
  tick += 200_000;
  r = await svc.tick();
  ok(r.expired === 1, `V4 expires 到期 → expired（实得 ${r.expired}）`);
  ok(pushed.length === 2 && pushed[1].title.startsWith("⏰ 唤醒规则过期"), "V5 过期兜底也触达（⏰ 前缀低级别）——绝不静默死");
  const rules = loadWakeupRules(dir);
  ok(rules.every((x) => x.state !== "armed") && rules.every((x) => (x.checks ?? 0) >= 1), "V6 全规则离场 + checks 计数在案（谓词器活性可见位）");
  // cancel 生命周期
  const c = svc.arm({ predicate: { kind: "notification_pending", minCount: 1 }, title: "t3", body: "b3", createdBy: "t" });
  ok(svc.cancel(c.id) && !svc.list().some((x) => x.id === c.id), "V7 arm→cancel 生命周期");
  rmSync(dir, { recursive: true, force: true });
}

console.log("R 组 tick/arm 竞争回归（DEV-51 P2-1：状态先落盘再外发）");
{
  // R1：arm 落在 fire push-await 窗内 → 规则存活且下一拍可达 fired
  const dir = mkdtempSync(join(tmpdir(), "wakeup-race1-"));
  let tick = 2_000_000;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((res) => { release = res; });
  const svc = new WakeupService({
    dataDir: dir,
    push: async () => { await gate; return { delivered: true }; }, // 可控 Promise 撑开竞争窗
    facts: () => FACTS,
    now: () => tick,
    report: () => {},
  });
  svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "规则A", body: "b", createdBy: "t" });
  const t1 = svc.tick(); // 同步段跑完即悬在 push await——窗开
  await Promise.resolve(); // 微任务让出，确保挂点已入窗
  // 窗内 HTTP 同步路径 arm（load→改→save，与 wakeup-api.ts 同款交错）
  const b = svc.arm({ predicate: { kind: "notification_pending", minCount: 7 }, title: "规则B", body: "b", createdBy: "t" });
  release!();
  await t1;
  ok(loadWakeupRules(dir).some((x) => x.id === b.id && x.state === "armed"), "R1 arm 落在 push-await 窗内 → 规则 B 存活（不被 tick 陈旧快照整表抹掉）");
  tick += 1;
  const r1b = await svc.tick();
  ok(r1b.fired === 1 && loadWakeupRules(dir).every((x) => x.id !== b.id || x.state === "fired"), "R1b 存活的规则 B 下一拍可达 fired（事实成立正常触发）");
  rmSync(dir, { recursive: true, force: true });
}
{
  // R2：cancel 落在 push-await 窗内 → 不复活回 armed
  const dir = mkdtempSync(join(tmpdir(), "wakeup-race2-"));
  let tick = 2_000_000;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((res) => { release = res; });
  const svc = new WakeupService({
    dataDir: dir,
    push: async () => { await gate; return { delivered: true }; },
    facts: () => FACTS,
    now: () => tick,
    report: () => {},
  });
  // 规则A 本拍 fire（撑开 push 窗）；规则X 本拍 wait（陈旧快照里是 armed——复活面）
  svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "规则A", body: "b", createdBy: "t" });
  const x = svc.arm({ predicate: { kind: "session_status", status: "WAITING" }, title: "规则X", body: "b", createdBy: "t", expiresInMs: 10_000_000 });
  const t = svc.tick();
  await Promise.resolve();
  const cancelled = svc.cancel(x.id); // 窗内 HTTP 同步路径 cancel
  release!();
  await t;
  ok(cancelled && loadWakeupRules(dir).find((r) => r.id === x.id)?.state === "expired", "R2 cancel 落在窗内 → 终态 expired 不复活（tick 收尾不回写 armed）");
  rmSync(dir, { recursive: true, force: true });
}

console.log("D 组 必达重试（DEV-52：fired≠投达——对齐 patrol-standalone 必达位）");
{
  // D1-D4：fire 未达 → 退避梯重发（E4 v8-M2 DEV-52 收编：原「每拍重发」改 1→5→15→30→60min
  // 退避——attempts 驱动档位）；投达 → 闭合不再发（防刷屏）
  const dir = mkdtempSync(join(tmpdir(), "wakeup-dlv-"));
  let tick = 2_000_000;
  const pushes: string[] = [];
  const lines: string[] = [];
  let deliverNext = false;
  const svc = new WakeupService({
    dataDir: dir,
    push: async (title) => { pushes.push(title); return deliverNext ? { delivered: true } : { delivered: false, error: "target offline" }; },
    facts: () => FACTS,
    now: () => tick,
    retryMs: 30_600_000,
    report: (l) => lines.push(l),
  });
  svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "PM 死亡", body: "b", createdBy: "t" });
  let r = await svc.tick(); // 拍1：fire，手机离线未达
  ok(r.fired === 1 && r.delivered === 0 && pushes.length === 1, "D1 fire 拍外发未达——非投达非终态");
  let st = loadWakeupRules(dir).find((x) => x.firedReason === "predicate")!;
  ok(st.deliveredAt === undefined && st.deliveryAttempts === 1 && st.lastPushError === "target offline", "D1b 未达落账：无 deliveredAt、attempts=1、lastPushError 在案（投递观测面）");
  ok(lines.some((l) => l.includes("PUSH-PENDING")), "D1c 首败落 PUSH-PENDING 报告行");
  r = await svc.tick(); // 拍2 同刻：退避档内（1min 未满）不重发
  ok(r.fired === 0 && pushes.length === 1, "D2 未达退避档内不重发（E4 收编后「每拍重发」退役——档内静默）");
  tick += 60_000; // 满 1min 退避档
  r = await svc.tick(); // 拍3：退避满档重发（不重复评估，重发腿独立）
  ok(r.fired === 0 && pushes.length === 2, "D2b 退避满档（1min）重发");
  deliverNext = true;
  tick += 300_000; // 第 2 档（5min）：attempts=2 → 梯[1]=300s 满档
  r = await svc.tick(); // 拍4：重发投达
  ok(r.delivered === 1 && pushes.length === 3, "D3 重发投达——必达位闭合");
  st = loadWakeupRules(dir).find((x) => x.firedReason === "predicate")!;
  ok(st.deliveredAt === 2_360_000 && st.deliveryAttempts === 3 && st.lastPushError === undefined, "D3b 投达落账：deliveredAt 落、attempts=3、err 清除");
  await svc.tick();
  await svc.tick(); // 拍4-5：投达后不再发
  ok(pushes.length === 3, "D4 投达后不再重发（同 episode 不再推——patrol 防刷屏语义）");
  ok(lines.some((l) => l.includes("PUSH-DELIVERED") && l.includes("第 3 次尝试")), "D4b 投达落 PUSH-DELIVERED 报告行（含尝试数）");
  rmSync(dir, { recursive: true, force: true });
}
{
  // D5：必达窗耗尽 → 不再重发，扫尾补记放弃终局（跨拍/跨重启窗的规则也有终局声）
  const dir = mkdtempSync(join(tmpdir(), "wakeup-window-"));
  let tick = 2_000_000;
  const pushes: string[] = [];
  const lines: string[] = [];
  const svc = new WakeupService({
    dataDir: dir,
    push: async (title) => { pushes.push(title); return { delivered: false, error: "target offline" }; },
    facts: () => FACTS,
    now: () => tick,
    retryMs: 100_000,
    report: (l) => lines.push(l),
  });
  svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "t", body: "b", createdBy: "t" });
  await svc.tick(); // fire 未达（firedAt=2M，窗尽=2.1M）
  tick += 150_000; // 越窗
  const r = await svc.tick();
  ok(pushes.length === 1 && r.gaveUp === 1, "D5 越窗不重发，扫尾补记放弃（gaveUp=1）");
  const st = loadWakeupRules(dir)[0];
  ok(st.deliveryGaveUpAt === 2_150_000, "D5b deliveryGaveUpAt 落终局");
  ok(lines.some((l) => l.includes("PUSH-GAVEUP") && l.includes("必达窗耗尽")), "D5c 窗尽落 PUSH-GAVEUP 报告行（触达降级不静默）");
  const r2 = await svc.tick();
  ok(r2.gaveUp === 0 && pushes.length === 1, "D5d 放弃后不再扫描（终态）");
  rmSync(dir, { recursive: true, force: true });
}
{
  // D6：通道缺席（permanent——云桥未配置类）→ 首拍即放弃，不无谓重试
  const dir = mkdtempSync(join(tmpdir(), "wakeup-nochan-"));
  const lines: string[] = [];
  let pushes = 0;
  const svc = new WakeupService({
    dataDir: dir,
    push: async () => { pushes++; return { delivered: false, permanent: true, error: "云桥未配置" }; },
    facts: () => FACTS,
    now: () => 2_000_000,
    report: (l) => lines.push(l),
  });
  svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "t", body: "b", createdBy: "t" });
  const r = await svc.tick();
  ok(r.fired === 1 && r.gaveUp === 1 && pushes === 1, "D6 通道缺席首拍即放弃（permanent 不可重试）");
  ok(loadWakeupRules(dir)[0].deliveryGaveUpAt !== undefined && lines.some((l) => l.includes("外发通道缺席")), "D6b 通道缺席落 PUSH-GAVEUP（区别于窗尽）");
  rmSync(dir, { recursive: true, force: true });
}
{
  // D7：cancel 的规则（firedReason=undefined）无外发语义——永不重发、永不进必达机械
  const dir = mkdtempSync(join(tmpdir(), "wakeup-cancel-"));
  let pushes = 0;
  const svc = new WakeupService({
    dataDir: dir,
    push: async () => { pushes++; return { delivered: false, error: "x" }; },
    facts: () => FACTS,
    now: () => 2_000_000,
    retryMs: 100_000,
    report: () => {},
  });
  const c = svc.arm({ predicate: { kind: "session_status", status: "WAITING" }, title: "t", body: "b", createdBy: "t", expiresInMs: 10_000_000 });
  svc.cancel(c.id); // cancel 落 state=expired 但无 firedReason
  await svc.tick();
  await svc.tick();
  const st = loadWakeupRules(dir)[0];
  ok(pushes === 0 && st.deliveryAttempts === undefined && st.deliveryGaveUpAt === undefined, "D7 cancel 规则不进必达扫描（state=expired 但 firedReason=undefined——永不重发不误报放弃）");
  rmSync(dir, { recursive: true, force: true });
}
{
  // D8：expired 兜底未达 → 重发保持 ⏰ 包装原文（手机侧看到同一条告警的重试，不是新事件）
  const dir = mkdtempSync(join(tmpdir(), "wakeup-expires-"));
  let tick = 2_000_000;
  const pushes: Array<{ title: string; body: string }> = [];
  const svc = new WakeupService({
    dataDir: dir,
    push: async (title, body) => { pushes.push({ title, body }); return { delivered: false, error: "target offline" }; },
    facts: () => FACTS,
    now: () => tick,
    report: () => {},
  });
  svc.arm({ predicate: { kind: "session_status", status: "WAITING" }, title: "永不满足", body: "b", createdBy: "t", expiresInMs: 100_000 });
  tick += 200_000;
  await svc.tick(); // expire 兜底触达（未达）
  await svc.tick(); // 退避档内（E4 收编）不重发
  tick += 60_000; // 满梯[0]（1min）
  await svc.tick(); // 必达重发
  ok(pushes.length === 2 && pushes[0].title.startsWith("⏰ 唤醒规则过期"), "D8 expired 兜底也进必达（未达重发——退避满档）");
  ok(pushes[1].title === pushes[0].title && pushes[1].body === pushes[0].body, "D8b 重发内容=兜底原文（outboundOf 复用，不重新包装）");
  rmSync(dir, { recursive: true, force: true });
}
{
  // D9：跨重启续试——落盘的未达规则由新 service 实例（同 dataDir）继续重发（期望账续航）
  const dir = mkdtempSync(join(tmpdir(), "wakeup-reboot-"));
  const svc1 = new WakeupService({
    dataDir: dir,
    push: async () => ({ delivered: false, error: "target offline" }),
    facts: () => FACTS,
    now: () => 2_000_000,
    report: () => {},
  });
  svc1.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "t", body: "b", createdBy: "t" });
  await svc1.tick(); // fire 未达 → 落盘
  let pushes = 0;
  const svc2 = new WakeupService({
    dataDir: dir,
    push: async () => { pushes++; return { delivered: true }; },
    facts: () => FACTS,
    now: () => 2_060_001, // E4 退避：首档 1min 满（fire 后 60s+1ms——重启不重置退避锚）
    report: () => {},
  });
  const r = await svc2.tick(); // 「重启」后首拍（退避满档）：未达规则续试并投达
  const st = loadWakeupRules(dir)[0];
  ok(pushes === 1 && r.fired === 0 && r.delivered === 1, "D9 重启后续试投达（不重评估、重发闭合）");
  ok(st.deliveredAt === 2_060_001 && st.deliveryAttempts === 2, "D9b attempts 跨实例累计（1+1——退避锚 lastPushAt 随盘走，重启不重置）");
  rmSync(dir, { recursive: true, force: true });
}
{
  // D10：P2-1 续防——投达落账 save（reload-merge）不抹外发窗内 arm 的新规则
  const dir = mkdtempSync(join(tmpdir(), "wakeup-race3-"));
  let release: (() => void) | undefined;
  const gate = new Promise<void>((res) => { release = res; });
  const svc = new WakeupService({
    dataDir: dir,
    push: async () => { await gate; return { delivered: true }; },
    facts: () => FACTS,
    now: () => 2_000_000,
    report: () => {},
  });
  svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "规则A", body: "b", createdBy: "t" });
  const t = svc.tick(); // 同步评估段落盘后悬在 push await——窗开
  await Promise.resolve();
  const b = svc.arm({ predicate: { kind: "notification_pending", minCount: 7 }, title: "规则B", body: "b", createdBy: "t" }); // 窗内 arm
  release!();
  await t;
  const rules = loadWakeupRules(dir);
  const a = rules.find((x) => x.title === "规则A")!;
  ok(rules.some((x) => x.id === b.id && x.state === "armed"), "D10 窗内 arm 的规则 B 在投达落账 save 后存活（reload-merge 不整表覆盖）");
  ok(a.deliveredAt === 2_000_000 && a.deliveryAttempts === 1, "D10b 规则 A 投达态同时落账（两笔写不互噬）");
  rmSync(dir, { recursive: true, force: true });
}

console.log("P 组 cloud-push 单元");
ok(bridgeAlertEndpoint("wss://cc.humumu.online/cloud") === "https://cc.humumu.online/alert", "P1 wss→https /alert 端点推导");
ok(bridgeAlertEndpoint("ws://10.0.0.2:8790/cloud") === "http://10.0.0.2:8790/alert", "P2 ws→http 端点推导");
ok(bridgeAlertEndpoint("http://x") === null, "P3 非云桥形态 → null");
{
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fakeFetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ ok: true, delivered: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const r = await pushBridgeAlert({ cloudUrl: "wss://cc.humumu.online/cloud", token: "tk", to: "ph-a", title: "T", body: "B", fetchImpl: fakeFetch });
  ok(r.ok && r.delivered === true, "P4 200 回执解析 ok+delivered");
  ok(calls[0]?.url === "https://cc.humumu.online/alert" && String(calls[0]?.init?.headers && (calls[0].init.headers as Record<string, string>)["authorization"]) === "Bearer tk", "P5 请求落点+Bearer 头");
  const sent = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
  ok(sent.to === "ph-a" && sent.title === "T" && sent.body === "B" && sent.level === "warn", "P6 载荷四键（level 缺省 warn）");
  const r404 = await pushBridgeAlert({
    cloudUrl: "wss://cc.humumu.online/cloud", token: "tk", to: "ph-off", title: "T", body: "B",
    fetchImpl: (async () => new Response(JSON.stringify({ ok: false, error: "target offline" }), { status: 404 })) as typeof fetch,
  });
  ok(!r404.ok && r404.status === 404 && r404.error === "target offline", "P7 404 目标离线回执解析");
  const rThrow = await pushBridgeAlert({
    cloudUrl: "wss://cc.humumu.online/cloud", token: "tk", to: "ph-x", title: "T", body: "B",
    fetchImpl: (async () => { throw new Error("boom"); }) as unknown as typeof fetch,
  });
  ok(!rThrow.ok && !rThrow.status && rThrow.error === "boom", "P8 fetch 异常不炸调用方（ok:false 承载）");
}
{
  const dir = mkdtempSync(join(tmpdir(), "wakeup-peers-"));
  const prev = process.env.CCR_PUSH_TO;
  process.env.CCR_PUSH_TO = "ph-env1,ph-env2";
  ok(JSON.stringify(pairedPhoneDevs(dir)) === JSON.stringify(["ph-env1", "ph-env2"]), "P9 env 覆盖目标优先");
  delete process.env.CCR_PUSH_TO;
  writeFileSync(join(dir, "cloud-peers.json"), JSON.stringify({
    "wb-1": { last_seen: 99 }, "ph-old": { last_seen: 1 }, "ph-new": { last_seen: 50, name: "手机" },
  }));
  ok(JSON.stringify(pairedPhoneDevs(dir)) === JSON.stringify(["ph-new", "ph-old"]), "P10 ph-* 解析按 last_seen 排序（wb-* 排除）");
  if (prev === undefined) delete process.env.CCR_PUSH_TO; else process.env.CCR_PUSH_TO = prev;
  rmSync(dir, { recursive: true, force: true });
}

console.log("H 组 HTTP 载荷校验");
{
  const good = armWakeupFromHttp({ action: "arm", title: "t", body: "b", predicate: { kind: "board_entry_status", status: "submitted", textIncludes: "DEV-1" } });
  ok(good.ok && good.rule?.predicate.kind === "board_entry_status", "H1 合法 arm 通过");
  ok(!armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "session_status", status: "RUNNING" } }).ok, "H2 会话状态词表外拒（防幽灵键永不满足）");
  ok(!armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "board_entry_status", status: "archived" } }).ok, "H3 板卡状态词表外拒");
  ok(!armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "cron" } }).ok, "H4 未知谓词 kind 拒");
  ok(!armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "notification_pending", minCount: 0 } }).ok, "H5 minCount 下界拒");
  ok(!armWakeupFromHttp({ title: "", body: "b", predicate: { kind: "session_status", status: "DONE" } }).ok, "H6 空 title 拒");
  // numkey（DEV-183，池件①）：arm 面 typeof 数值闸族——Number(true)=1 类型穿透可穿
  // 值域闸（maxPct/minCount）/正数闸（timer.at）；numField 族（triggerAfterMs/expiresInMs/
  // expiresAt）修前更强：true→1 合法化、字符串强转、"abc"/负数静默吞为 undefined（防抖/
  // 兜底帽被无声抹掉）。先拒类型再谈值域（F11b/F6 口径——CLI 无此路径，手搓 HTTP 直达面）。
  ok(!armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "quota_recovered", maxPct: true } }).ok, "H7 maxPct=true typeof 拒（Number(true)=1 穿 0..100 闸——池件①）");
  ok(!armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "quota_recovered", maxPct: "60" } }).ok, "H7b maxPct=\"60\" 字符串 typeof 拒（数值面严格——F6 同口径）");
  ok(!armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "timer", at: true } }).ok, "H8 timer.at=true typeof 拒（Number(true)=1 穿正数闸落 epoch 1ms 幽灵闹钟）");
  ok(!armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "notification_pending", minCount: true } }).ok, "H9 minCount=true typeof 拒（Number(true)=1 穿 1..1000 闸）");
  ok(!armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "board_entry_status", status: "submitted" }, triggerAfterMs: true }).ok, "H10 triggerAfterMs=true typeof 拒（numField 族——修前 true→1 静默合法化）");
  ok(!armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "board_entry_status", status: "submitted" }, expiresInMs: "3600000" }).ok, "H10b expiresInMs 字符串 typeof 拒（修前强转 3600000）");
  ok(!armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "board_entry_status", status: "submitted" }, expiresAt: null }).ok, "H10c expiresAt=null typeof 拒（修前 Number(null)=0 静默吞/穿非负闸）");
  // numkey（DEV-183，池件②）：arm 面 rule_action.batch >64 具名拒（PLAN_BATCH_MAX 单源）
  // ——修前 slice(0,64) 静默截断：>64 手搓 arm 落「截断批名」规则，fire 按截断名放错批。
  ok(!armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "timer", at: Date.now() + 3_600_000 }, rule_action: { kind: "queue-release", batch: "臂".repeat(65) } }).ok, "H11 rule_action.batch 65 字拒（池件②——与 plan 面 --batch 同口径单源）");
  const h64 = armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "timer", at: Date.now() + 3_600_000 }, rule_action: { kind: "queue-release", batch: "臂".repeat(64) } });
  ok(h64.ok && h64.rule?.action?.kind === "queue-release" && h64.rule.action.batch === "臂".repeat(64), "H11b rule_action.batch 64 字（边界）过且不截断（闸只拒超限不静默修正）");
  // DEV-197 件②（DEV-193 回执 P3）：arm 面 rule_action.batch 字符集闸——修前只闸长度不闸
  // 字符集，':' 批名可经手搓 HTTP arm 落规则（plan 面/CLI 物化面已闸，#285；fire 腿与
  // plan 链共用键文法 plan-cron:<batch>:<cron>，跨面不闸=同批名绕行落库）。判定单源=
  // planBatchColonDeny（org.ts），与 plan 面 --batch 同函数。
  const hcolon = armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "timer", at: Date.now() + 3_600_000 }, rule_action: { kind: "queue-release", batch: "a:b" } });
  ok(!hcolon.ok && !!hcolon.error?.includes("rule_action.batch 含 ':'"), `H12 rule_action.batch 含 ':' 拒（字符集闸与 plan 面同口径单源——${(hcolon.error ?? "").slice(0, 36)}）`);
  const hlegal = armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "timer", at: Date.now() + 3_600_000 }, rule_action: { kind: "queue-release", batch: "a-b.c_1" } });
  ok(hlegal.ok && hlegal.rule?.action?.batch === "a-b.c_1", "H12b 合法批名（'-'/'.'/'_' 分隔符形）不受字符集闸影响（闸只拒 ':' 不收紧合法域）");
  // hygiene2（DEV-200 件②＝DEV-197 回执 P4-①）：rule_action.cron >64 具名拒——修前
  // slice(0,64) 静默截断：截断形落规则表，fire 后 nextRunAt 按截断形投影下一窗＋重 arm
  // 永续携带（执行器 wakeup.ts）＝错窗计划；#290 batch 闸同哲学：拒优于静默修正。
  const cDeny = armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "timer", at: Date.now() + 3_600_000 }, rule_action: { kind: "queue-release", cron: "*".repeat(65) } });
  ok(!cDeny.ok && !!cDeny.error && cDeny.error.includes("rule_action.cron 过长"), "H13 rule_action.cron 65 字具名拒（DEV-200 件②——不再静默截断）");
  const c64 = armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "timer", at: Date.now() + 3_600_000 }, rule_action: { kind: "queue-release", cron: "*".repeat(64) } });
  ok(c64.ok && c64.rule?.action?.kind === "queue-release" && c64.rule.action.cron === "*".repeat(64), "H13b rule_action.cron 64 字（边界）过且原样存（合法形零截断零扰动）");
}

console.log("M 组 装配面（DEV-54 解耦锚）");
{
  const idxSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "index.ts"), "utf-8");
  // 列 0 命中 = 装配闸在顶层；若被挪回 patrol 闸内会带缩进、锚即红——防「应急停
  // 巡查连带哑掉 wakeup（已 armed 规则静默死）」的意外耦合回潮。
  ok(/^if \(process\.env\.CCR_WAKEUP !== "0"\) \{$/m.test(idxSrc), "M1 wakeup 装配闸在顶层（已解耦 patrol 闸）");
  // DEV-52：外发腿必须消费投达真值（防退回「外发尽力而为」吞回执——必达位断供）
  ok(/const delivered = r\.results\.some\(\(x\) => x\.delivered\)/.test(idxSrc), "M2 wakeup 外发腿消费投达真值（任一目标 delivered=投达——patrol 必达位同口径）");
  // E2（v8-M2）验收②实证：事实采集无「｜」拼接（弱锚增强退役）＋id 一等直传＋boardGroups 在装配
  ok(!idxSrc.includes("｜${String(e.id") && idxSrc.includes("id: String(e.id ?? \"\")"), "M4 E2 事实面：id 直传＋「text｜id」拼接退役（弱锚增强退役实证）");
  ok(/boardGroups: \(listBoards\(\) \?\? \[\]\)/.test(idxSrc), "M5 E2 事实面：boardGroups 组级事实在装配（children_done 数据源）");
  // E4（v8-M2）源锚：I5 自触发硬闸接线（窄域——唤醒卡置闩＋turn-report self 位＋feedPM 闸）
  const smSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "session-manager.ts"), "utf-8");
  ok((smSrc.match(/this\.dutySelfWakeLatch = true;/g) ?? []).length === 1, "M6 E4 置闩恰一处（唤醒卡注入成功边——值守喂活不置闩：PM 自馈续办是 P5 产品语义）");
  ok(smSrc.includes('this.feedPM("turn-report", { self: true })'), "M7 E4 PM 自身 turn-report 带 self 位（CLI Stop 第一方自报＝自身边沿）");
  ok(smSrc.includes('reason: "self_trigger"') && smSrc.includes('if (trigger !== "turn_end" && !opts?.self) this.dutySelfWakeLatch = false;'), "M8 E4 feedPM 自触发闸（窄域）＋外部边沿解闩——托管 turn_end 不设闸（I5 升格不伤 P5 续办语义）");
  ok(/permanent: true/.test(idxSrc) && /云桥未配置/.test(idxSrc), "M3 云桥缺席报 permanent（首拍放弃必达转报告行——不无谓重试）");
}

console.log("X 组 手机端帧解析（expo bridge-alert 纯函数）");
{
  const a = parseBridgeAlert({ type: "bridge_alert", title: "⚠️ relay 无响应", body: "HTTP=000 两拍", level: "critical", ts: 1 });
  ok(!!a && a.title === "⚠️ relay 无响应" && a.level === "critical", "X1 合法帧解析");
  ok(parseBridgeAlert({ type: "relay-online" }) === null, "X2 其他帧型不误吃");
  ok(parseBridgeAlert({ type: "bridge_alert", title: "", body: "b" }) === null, "X3 空 title 拒");
  ok(parseBridgeAlert({ type: "bridge_alert", title: "t", body: "b", level: undefined })?.level === "warn", "X4 level 缺省 warn");
}

console.log("A 组 桥侧共享单源（cloud-bridge/src/alert）");
{
  const p = parseAlertPayload({ to: "ph-a", title: "  T  ", body: "B".repeat(600) });
  ok(!!p && p.title === "T" && p.body.length === 500, "A1 归一：trim + 500 截断");
  ok(parseAlertPayload({ title: "t", body: "b" }) === null, "A2 缺 to 拒");
  ok(parseAlertPayload({ to: "x".repeat(65), title: "t", body: "b" }) === null, "A3 to 超长拒");
  const f = JSON.parse(buildAlertFrame({ to: "ph-a", title: "T", body: "B", level: "warn" })) as { type?: string; ts?: number };
  ok(f.type === "bridge_alert" && typeof f.ts === "number", "A4 帧构造：type=bridge_alert + ts");
  let t = 0;
  const lim = createAlertLimiter(3, 10_000, () => t);
  ok(lim.ok("ip") && lim.ok("ip") && lim.ok("ip") && !lim.ok("ip"), "A5 突发 3 耗尽即 429 位");
  t += 20_000;
  ok(lim.ok("ip") && lim.ok("ip") && !lim.ok("ip"), "A6 回填 2（20s/10s）后再耗尽");
  ok(lim.ok("other") , "A7 分 key 独立桶");
}

// ================= v8-M1 扩组（E1 wake 腿 W / E3 参数 K / S1 判据 C / 联动 G） =================

console.log("W 组 E1 wake-session 注入腿（v8-M1：分级路由＋频控＋聚合）");
{
  const dir = mkdtempSync(join(tmpdir(), "wakeup-wake-"));
  let clock = 2_000_000;
  const pushes: string[] = [];
  const wakes: WakeBatchItem[][] = [];
  const lines: string[] = [];
  const svc = new WakeupService({
    dataDir: dir,
    push: async (title) => { pushes.push(title); return { delivered: true }; },
    facts: () => FACTS,
    now: () => clock,
    wakeGapMs: 60_000,
    report: (l) => lines.push(l),
    wake: (batch) => { wakes.push(batch); },
  });
  // W1 both：fire → 注入＋手机双投（先到先投）
  svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "both 规则", body: "b", createdBy: "t", wake: "both" });
  await svc.tick();
  ok(wakes.length === 1 && wakes[0].length === 1 && wakes[0][0].title === "both 规则", "W1 wake=both fire → 注入回调一次");
  ok(pushes.length === 1 && pushes[0] === "both 规则", "W1b 双投：手机腿照发（P5 分级——both=两腿齐发）");
  // W2 pm：注入成功替代手机腿＋投达落账（时钟先推出频控窗——连拍同钟会并窗）
  clock += 60_000;
  svc.arm({ predicate: { kind: "notification_pending", minCount: 7 }, title: "pm 规则", body: "b", createdBy: "t", wake: "pm" });
  await svc.tick();
  ok(wakes.length === 2 && wakes[1][0].title === "pm 规则", "W2 wake=pm fire → 注入回调");
  ok(pushes.length === 1, `W2b pm 档注入成功 → 手机零外发（注入腿替代；实发 ${pushes.length}）`);
  ok(loadWakeupRules(dir).find((r) => r.title === "pm 规则")?.deliveredAt === clock, "W2c 注入投达落 deliveredAt（必达位闭合——会话面，下拍不误发手机）");
  // W3 频控：同目标 60s 内不二次注入（并窗）。P1-1（r2 返修）：并窗≠投达——pm 规则
  // 本拍回落手机腿必达兜底（原实现记投达+摘手机腿=事实静默丢失且账面闭合）。
  clock += 30_000;
  svc.arm({ predicate: { kind: "board_entry_status", status: "submitted", textIncludes: "DEV-42" }, title: "pm 规则二", body: "b", createdBy: "t", wake: "pm" });
  await svc.tick();
  ok(wakes.length === 2 && lines.some((l) => l.includes("WAKE-THROTTLED")), "W3 频控：窗内不二次叫醒（并窗不注入）");
  ok(pushes.length === 2 && pushes[1] === "pm 规则二", `W3b 并窗 pm 规则回落手机腿（事实终达——注入未发生不吞触达；实发 ${pushes.length}）`);
  ok(loadWakeupRules(dir).find((r) => r.title === "pm 规则二")?.deliveredAt === clock, "W3c 并窗规则由手机投达闭合 deliveredAt（账实一致——投达=真外发）");
  // W4 窗满恢复＋同拍多规则聚合一次
  clock += 31_000;
  svc.arm({ predicate: { kind: "session_status", status: "WORKING", external: true }, title: "pm 规则三", body: "b", createdBy: "t", wake: "pm" });
  svc.arm({ predicate: { kind: "notification_pending", minCount: 7 }, title: "pm 规则四", body: "b", createdBy: "t", wake: "pm" });
  svc.arm({ predicate: { kind: "session_status", status: "WAITING" }, title: "永不满足", body: "b", createdBy: "t", expiresInMs: 1_000, wake: "both" });
  await svc.tick();
  ok(wakes.length === 3 && wakes[2].length === 2, `W4 窗满恢复注入＋同拍两规则聚合一次（实得 batch=${wakes[2]?.length}）`);
  ok(pushes.length === 2, "W4b 聚合批次全 pm → 手机零新增外发（注入腿替代）");
  // W5 expire：过期满兜底走手机、不进注入腿（§3.1 M4 口径）
  clock += 2_000;
  await svc.tick();
  ok(wakes.length === 3, "W5 expire 不进注入腿（「等完了」不是「出事了」——不过期叫醒）");
  ok(pushes.length === 3 && pushes[2].startsWith("⏰") && pushes[2].includes("永不满足"), "W5b 过期兜达手机（⏰ 包装低级别）");
  // W6 缺省 wake（undefined）＝手机腿现状零变化
  svc.arm({ predicate: { kind: "notification_pending", minCount: 7 }, title: "普通规则", body: "b", createdBy: "t" });
  clock += 1;
  await svc.tick();
  ok(wakes.length === 3, "W6 wake 缺省 → 注入回调不进（旧规则零变化负向）");
  ok(pushes.length === 4 && pushes[3] === "普通规则", "W6b 手机照发（现状语义）");
  rmSync(dir, { recursive: true, force: true });
}
{
  // W10 P1-1（r2 返修）验收锁：并窗＋手机不达 → 必达重试 → 事实终达（原实现此形态
  // 静默丢失：并窗记投达+摘手机腿+deliveredAt 落账，必达扫描永久跳过）
  const dir = mkdtempSync(join(tmpdir(), "wakeup-w10-"));
  let clock = 2_000_000;
  let deliverNow = true;
  const pushes: string[] = [];
  const wakes: WakeBatchItem[][] = [];
  const lines: string[] = [];
  const svc = new WakeupService({
    dataDir: dir,
    push: async (title) => { pushes.push(title); return { delivered: deliverNow }; },
    facts: () => FACTS,
    now: () => clock,
    wakeGapMs: 60_000,
    report: (l) => lines.push(l),
    wake: (batch) => { wakes.push(batch); },
  });
  svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "种子规则", body: "b", createdBy: "t", wake: "both" });
  await svc.tick(); // 注入发生（建立 lastWakeInjectAt），手机腿同发且投达（种子闭合——后续拍不混入重发）
  ok(wakes.length === 1, "W10a 种子注入建立频控窗");
  clock += 30_000; // 窗内
  deliverNow = false; // 并窗拍：手机不达（离线桥形态）
  svc.arm({ predicate: { kind: "notification_pending", minCount: 7 }, title: "并窗必达规则", body: "b", createdBy: "t", wake: "pm" });
  await svc.tick(); // 并窗：不注入；回落手机但手机不达
  ok(wakes.length === 1 && lines.some((l) => l.includes("WAKE-THROTTLED")), "W10b 窗内并窗不注入");
  const throttled = loadWakeupRules(dir).find((r) => r.title === "并窗必达规则");
  ok(pushes.length === 2 && pushes[1] === "并窗必达规则", `W10c 并窗 pm 规则回落手机外发（实发 ${pushes.length}）`);
  ok(throttled?.deliveredAt === undefined && (throttled?.deliveryAttempts ?? 0) === 1, "W10d 手机未达 → 必达位不闭合（并窗≠投达——与旧有损语义的分水岭断言）");
  ok(throttled?.lastPushError !== undefined, "W10e 未达留错误摘要（观测位）");
  clock += 61_000; // E4 退避首档（1min）满＋必达窗内（原「窗满即重发」改退避满档）
  deliverNow = true;
  await svc.tick(); // 必达扫描重发（退避满档）→ 投达闭合
  const final = loadWakeupRules(dir).find((r) => r.title === "并窗必达规则");
  ok(pushes.length === 3 && pushes[2] === "并窗必达规则", "W10f 必达重发（手机腿承接——事实不丢）");
  ok(final?.deliveredAt === clock, "W10g 终达闭合 deliveredAt（账实一致）");
  rmSync(dir, { recursive: true, force: true });
}
{
  // W7 注入失败回落手机腿（双投先到先投——注入炸不吞触达）
  const dir = mkdtempSync(join(tmpdir(), "wakeup-wakefail-"));
  const pushes: string[] = [];
  const lines: string[] = [];
  const svc = new WakeupService({
    dataDir: dir,
    push: async (title) => { pushes.push(title); return { delivered: true }; },
    facts: () => FACTS,
    report: (l) => lines.push(l),
    wake: () => { throw new Error("inject boom"); },
  });
  svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "pm 失败规则", body: "b", createdBy: "t", wake: "pm" });
  await svc.tick();
  ok(lines.some((l) => l.includes("WAKE-INJECT-FAILED")), "W7a 注入失败落报告行（可观测）");
  ok(pushes.length === 1 && pushes[0] === "pm 失败规则", "W7b 注入失败回落手机腿（触达不静默）");
  ok(loadWakeupRules(dir)[0]?.deliveredAt !== undefined, "W7c 手机投达照常闭合必达位");
  rmSync(dir, { recursive: true, force: true });
}
{
  // W8 注入腿缺席（回调未装配＝CCR_WAKEUP=0 同构态）：pm 规则回落手机
  const dir = mkdtempSync(join(tmpdir(), "wakeup-noleg-"));
  const pushes: string[] = [];
  const lines: string[] = [];
  const svc = new WakeupService({
    dataDir: dir,
    push: async (title) => { pushes.push(title); return { delivered: true }; },
    facts: () => FACTS,
    report: (l) => lines.push(l),
  });
  svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "无腿规则", body: "b", createdBy: "t", wake: "pm" });
  await svc.tick();
  ok(lines.some((l) => l.includes("WAKE-NOLEG")), "W8a 注入腿缺席落报告行");
  ok(pushes.length === 1, "W8b 手机腿兜底（回滚位）");
  rmSync(dir, { recursive: true, force: true });
}
// W9 wake 字段持久化＋HTTP 词表闸
{
  const r = newWakeupRule({ predicate: { kind: "session_status", status: "DONE" }, title: "t", body: "b", createdBy: "x", wake: "pm" }, 5_000);
  ok(r.wake === "pm", "W9a newWakeupRule wake 透传");
  const dir = mkdtempSync(join(tmpdir(), "wakeup-wakepersist-"));
  saveWakeupRules(dir, [r]);
  ok(loadWakeupRules(dir)[0]?.wake === "pm", "W9b round-trip 保真");
  rmSync(dir, { recursive: true, force: true });
  const h1 = armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "session_status", status: "DONE" }, wake: "pm" });
  ok(h1.ok && h1.rule?.wake === "pm", "W9c HTTP arm wake=pm 合法透传");
  ok(armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "session_status", status: "DONE" }, wake: "bogus" }).ok === false, "W9d HTTP wake 词表外拒（防幽灵档位）");
  ok(armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "session_status", status: "DONE" }, wake: "user" }).ok, "W9e HTTP wake=user 合法");
}

console.log("N 组 P3-4（r2）env 数值安全解析（负/0/NaN/Infinity 四形态回落或按意图）");
{
  const prevGap = process.env.CCR_WAKEUP_WAKE_GAP_MS;
  const prevBase = process.env.CCR_EXPECT_BASE_MS;
  const prevMin = process.env.CCR_EXPECT_MIN_MS;
  const D = 60_000;
  try {
    ok(envMs("CCR_TEST_N1", D) === D, "N1a undefined → 缺省");
    process.env.CCR_TEST_N1 = ""; ok(envMs("CCR_TEST_N1", D) === D, "N1b 空串 → 缺省");
    process.env.CCR_TEST_N1 = "abc"; ok(envMs("CCR_TEST_N1", D) === D, "N1c 非数字 → 缺省");
    process.env.CCR_TEST_N1 = "NaN"; ok(envMs("CCR_TEST_N1", D) === D, "N1d NaN → 缺省");
    process.env.CCR_TEST_N1 = "-5000"; ok(envMs("CCR_TEST_N1", D) === D, "N1e 负数 → 缺省（旧：truthy 直通——GAP=频控恒假全关/EXPECT=arm 即过期）");
    process.env.CCR_TEST_N1 = "Infinity"; ok(envMs("CCR_TEST_N1", D) === D, "N1f Infinity → 缺省（旧：expiresAt=Infinity 落盘 null=重载永不过期）");
    process.env.CCR_TEST_N1 = "0"; ok(envMs("CCR_TEST_N1", D) === 0, "N1g 显式 0 按意图返回（关频控/关窗）");
    process.env.CCR_TEST_N1 = "2500"; ok(envMs("CCR_TEST_N1", D) === 2500, "N1h 正常值直通");
    // 纯空白形态（mech-wtlock-envms-guard 件2，v8-M1 r2 反方 P3-a）：旧 Number(" ")===0
    // 把纯空白当显式 0——CHECK 位 0=静默关服务；trim 后纯空白视同未设、夹值按值返回。
    process.env.CCR_TEST_N1 = " "; ok(envMs("CCR_TEST_N1", D) === D, "N1i 纯空格 → 缺省（旧：Number(' ')===0 当显式 0——CHECK 位 0=静默关服务）");
    process.env.CCR_TEST_N1 = " 3000 "; ok(envMs("CCR_TEST_N1", D) === 3000, "N1j 两端空白夹值 trim 后按值返回（宽松化新语义，回执注明）");
    process.env.CCR_TEST_N1 = "\t"; ok(envMs("CCR_TEST_N1", D) === D, "N1k 纯制表符 → 缺省（纯空白视同未设，同 N1i）");
    delete process.env.CCR_TEST_N1;
    // N2 EXPECT 经 env：非法回落＋显式 0 按意图
    process.env.CCR_EXPECT_BASE_MS = "-1";
    ok(newWakeupRule(expectationArmParams("t-n2", { dispatchId: "d", workerSid: "w" }, 1_000), 1_000).expiresAt === 1_000 + 90 * 60_000 * 3, "N2a EXPECT_BASE 负数回落 90min（旧：倒挂窗 arm 即过期一声⏰）");
    process.env.CCR_EXPECT_BASE_MS = "Infinity";
    ok(newWakeupRule(expectationArmParams("t-n2", { dispatchId: "d", workerSid: "w" }, 1_000), 1_000).expiresAt === 1_000 + 90 * 60_000 * 3, "N2b EXPECT_BASE=Infinity 回落（旧：Infinitymin 文案＋落盘 null）");
    process.env.CCR_EXPECT_BASE_MS = "0";
    ok(newWakeupRule(expectationArmParams("t-n2", { dispatchId: "d", workerSid: "w" }, 1_000), 1_000).expiresAt === 1_000, "N2c EXPECT_BASE 显式 0 按意图（零预计窗=立即兜底）");
    // N3 API 直传 Infinity：newWakeupRule 落盘防御（不产 null expiresAt）
    const r3 = newWakeupRule({ predicate: { kind: "session_status", status: "DONE" }, title: "t", body: "b", createdBy: "x", expiresInMs: Infinity }, 5_000);
    ok(r3.expiresAt === undefined && !JSON.stringify([r3]).includes(": null"), "N3 API 直传 Infinity → 无兜底窗（不落 null——重载后永不过期的根除）");
    // N4/N5 GAP 经 env 行为面：显式 0=频控关（连拍即注入）；负数=回落缺省（并窗）
    const runGap = async (gapEnv: string): Promise<number> => {
      const dir = mkdtempSync(join(tmpdir(), "wakeup-n4-"));
      let clock = 5_000_000;
      const wakes: WakeBatchItem[][] = [];
      process.env.CCR_WAKEUP_WAKE_GAP_MS = gapEnv;
      const svc = new WakeupService({ dataDir: dir, push: async () => ({ delivered: true }), facts: () => FACTS, now: () => clock, wake: (b) => { wakes.push(b); } });
      svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "一", body: "b", createdBy: "t", wake: "pm" });
      await svc.tick();
      clock += 1; // 1s 后（< 60s 缺省窗）
      svc.arm({ predicate: { kind: "notification_pending", minCount: 7 }, title: "二", body: "b", createdBy: "t", wake: "pm" });
      await svc.tick();
      rmSync(dir, { recursive: true, force: true });
      return wakes.length;
    };
    ok(await runGap("0") === 2, "N4 GAP 显式 0=频控关（1s 后连拍即注入——按意图；旧：0||60_000 静默回 60s）");
    ok(await runGap("-1") === 1, "N5 GAP 负数回落 60s（1s 后并窗不注入——旧：负 gap 比较恒假=频控全关）");
  } finally {
    for (const [k, v] of Object.entries({ CCR_WAKEUP_WAKE_GAP_MS: prevGap, CCR_EXPECT_BASE_MS: prevBase, CCR_EXPECT_MIN_MS: prevMin })) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

console.log("K 组 E3 期望联动参数推导（纯函数）");
{
  const p = expectationArmParams("t-abc12345", { dispatchId: "11111111-2222", workerSid: "33333333-4444", title: "任务题", baseMs: 90 * 60_000, minMs: 5 * 60_000 }, 1_000);
  ok(p.predicate.kind === "board_entry_status" && p.predicate.status === "submitted" && p.predicate.entryId === "t-abc12345" && p.predicate.textIncludes === undefined, "K1 谓词＝板卡 submitted＋entryId 精确键（E2 切锚：textIncludes 从期望规则绝迹）");
  ok(p.createdBy === EXPECT_RULE_CREATED_BY, "K2 createdBy 标记（cancel 匹配锚＋可观测）");
  ok(p.wake === "both", "K3 wake=both（fire 唤醒 Leader＋expires 兜底手机——M4 分级）");
  ok(p.triggerAfterMs === 5 * 60_000, "K4 triggerAfterMs＝最小工期（防创建即满足自反）");
  const rule = newWakeupRule(p, 1_000);
  ok(rule.expiresAt === 1_000 + 90 * 60_000 * 3, "K5 expiresInMs＝预计工期×3（K=3 口径）");
  const p2 = expectationArmParams("t-x", { dispatchId: "d", workerSid: "w", baseMs: 10 * 60_000, minMs: 60_000 }, 1_000);
  ok(p2.triggerAfterMs === 60_000 && newWakeupRule(p2, 1_000).expiresAt === 1_000 + 30 * 60_000, "K6 显式工期参数可调（env 口径同源）");
}

console.log("C 组 S1 收敛判据（纯函数——设计 §2.2 三判据）");
{
  ok(evaluateS1Convergence("actionable", 0, { complete: true, total: 3, uncovered: [] }).s1 === false, "C1 候选非空 → 不睡（actionable）");
  const hit = evaluateS1Convergence("empty", 0, { complete: true, total: 2, uncovered: [] });
  ok(hit.s1 === true && hit.why === "covered:2", "C2 三判据全满足 → S1（covered:N）");
  ok(evaluateS1Convergence("all_running", 1, { complete: true, total: 2, uncovered: [] }).s1 === false, "C3 pending_user_confirms>0 → 不睡（真挂起走通知面）");
  ok(evaluateS1Convergence("empty", 0, { complete: false, total: 2, uncovered: ["d1"] }).s1 === false, "C4 覆盖缺口 → 不睡（expectation_gap——fail-safe 多醒）");
  ok(evaluateS1Convergence("empty", 0, { complete: false, total: 0, uncovered: [] }).s1 === false, "C5 服务缺席（覆盖不可证）→ 不睡（回滚位：回到收敛前）");
  ok(evaluateS1Convergence("blocked", 0, { complete: true, total: 1, uncovered: [] }).s1 === true, "C6 gate/依赖 blocked（无用户卡）＋覆盖完备 → S1 合法（等外部＝睡，W4 放行即边沿）");
}

console.log("G 组 session-manager 联动（E3 arm/cancel＋S1 收敛＋E1 唤醒卡）");
// fake agent 工厂（test-dispatchfix/pm-duty-product 同款范式：init 10ms 自清看门狗）
type GRec = { prompt?: string; cb: AgentCallbacks };
const makeGFactory = (created: GRec[]) =>
  (cwd: string, model: string, cb: AgentCallbacks, prompt: string | undefined): AgentLike => {
    void cwd; void model;
    const a: AgentLike = {
      id: randomUUID(), startedAt: Date.now(), ended: false,
      sendMessage: () => {}, allow: () => false, deny: () => false, answer: () => false,
      stop: async () => { a.ended = true; }, setPermissionMode: async () => {},
    };
    created.push({ prompt, cb });
    setTimeout(() => { if (!a.ended) cb.onInit("sdk-" + a.id.slice(0, 8), "test-model", "default"); }, 10);
    return a;
  };
const gDirs: string[] = [];
let gSeq = 0;
function mkG() {
  const DATA = mkdtempSync(join(tmpdir(), `ccr-w8m1-data-${++gSeq}-`));
  const ORG = mkdtempSync(join(tmpdir(), `ccr-w8m1-org-${gSeq}-`));
  const ANCHOR = mkdtempSync(join(tmpdir(), `ccr-w8m1-anchor-${gSeq}-`));
  const ART = mkdtempSync(join(tmpdir(), `ccr-w8m1-art-${gSeq}-`));
  const WT = mkdtempSync(join(tmpdir(), `ccr-w8m1-wt-${gSeq}-`));
  const CFG = mkdtempSync(join(tmpdir(), `ccr-w8m1-cfg-${gSeq}-`));
  gDirs.push(DATA, ORG, ANCHOR, ART, WT, CFG);
  const prev = { ...process.env } as Record<string, string | undefined>;
  process.env.CCR_STORAGE_READ_MODE = "json";
  process.env.CCR_ORG_DIR = ORG;
  process.env.CCR_DATA_DIR = DATA; // test-data-guard：数据面钉沙盒（1122 生产库污染事故防线）
  process.env.CCR_ARTIFACTS_DIR = ART;
  process.env.CCR_WT_ROOT = WT;
  process.env.CCR_CONFIG_FILE = join(CFG, "config.json");
  process.env.CCR_NO_TITLE_GEN = "1";
  process.env.CCR_PM_DUTY = "1";
  process.env.CCR_PM_DUTY_CONTINUATION_MS = "30";
  process.env.CCR_NO_DISPATCH_SWEEP = "1";
  process.env.CCR_NO_HEADLESS_SPAWN = "1";
  process.env.CCR_NO_HEADCOUNT_TRIM = "1";
  delete process.env.CCR_CWD;
  setLightConfirmTrusted(true);
  const cfg: RelayConfig = {
    port: 18100 + Math.floor(Math.random() * 800), token: "t", tokenGenerated: false, defaultCwd: "",
    model: "test-model", bridgeToken: "bt", dataDir: DATA,
    cloudUrls: [], cloudUrl: "", cloudToken: "", employeeConfigDir: null, accountToken: "",
  };
  const created: GRec[] = [];
  const bus = new EventBus({ persistPath: join(DATA, "events.ndjson") });
  const mgr = new SessionManager(bus, cfg);
  mgr.setAgentFactory(makeGFactory(created));
  mkdirSync(ANCHOR, { recursive: true });
  const cg = createGroup({ name: `v8m1 组${gSeq}`, anchor_dir: ANCHOR, tier: "正经立项" });
  const gid = cg.ok ? cg.group.id : "";
  setGroupStatus(gid, "active");
  const rounds = () => {
    const p = join(DATA, "duty-rounds.ndjson");
    if (!existsSync(p)) return [] as Array<Record<string, unknown>>;
    return readFileSync(p, "utf-8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, unknown>);
  };
  return {
    DATA, ORG, ANCHOR, ART, gid, mgr, created, rounds,
    ensureLeaderIdx: (): number => {
      const base = created.length;
      const r = mgr.ensureLeader();
      if (!r.ok) throw new Error("ensureLeader 失败: " + JSON.stringify(r));
      created[base]?.cb.onInit(`sdk-w8m1-${gSeq}-boot`, "test-model", "default"); // 同步 init（resume 面 relay_session_id 前提——pm-duty-product 同缝）
      // ensureLeader 边可能带出待决确认卡（值守任命族）——决掉，防 pending_user_confirms
      // 把 S1 判定恒压成 blocked（C3 负向已由纯函数组锁，此处要的是干净基线）
      for (const c of listPendingConfirms()) {
        if (c && c.status === "pending") decideConfirm(c.id, true, "test-boot");
      }
      return base;
    },
    dispatch: (title: string, receiptSlug?: string, anchor?: string): { workerIdx: number; dispatchId: string; sessionId: string } => {
      const workerIdx = created.length;
      const prompt = receiptSlug ? `任务：${title}（回执写 ~/.cc-deck/artifacts/${receiptSlug}）` : `任务：${title}`;
      const r = mgr.dispatchWorker({ anchor: anchor ?? ANCHOR, gid: anchor ? undefined : gid, prompt, title }) as { ok: boolean; dispatch_id?: string; session_id?: string; error?: string };
      if (!r.ok || !r.dispatch_id || !r.session_id) throw new Error("dispatch 失败: " + (r as { error?: string }).error);
      return { workerIdx, dispatchId: r.dispatch_id, sessionId: r.session_id };
    },
    finishWorker: (workerIdx: number, resultLine: string): void => {
      // pm-duty-product P2 同款：onStats 非零过 S1 零产出闸＋terminal_reason 带「结果：」行
      created[workerIdx]?.cb.onStats?.({ files_changed: 1, lines_added: 1, lines_deleted: 0 });
      created[workerIdx]?.cb.onTurnEnd(true, resultLine, 50);
    },
    artifact: (slug: string): string => {
      const p = join(ART, slug);
      writeFileSync(p, "# 回执\n过程略\n结果：交付完毕｜改动文件：src/a.ts\n", "utf-8");
      return p;
    },
    cardOf: (dispatchId: string) => loadBoard(gid).entries.find((e) => e.dispatch_id === dispatchId),
    prompts: () => created.map((r) => String(r.prompt ?? "")),
    cleanup: () => { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } },
  };
}
async function gMain() {
  // ---- G0 回滚位（acceptance ④）：服务缺席（CCR_WAKEUP=0 同构态）全链退化 ----
  // 必须先于任何 setWakeupService 执行（单例进程内共享）。
  {
    const fx = mkG();
    try {
      const li = fx.ensureLeaderIdx();
      const d = fx.dispatch("G0 任务");
      ok(!!d.dispatchId && loadWakeupRules(fx.DATA).length === 0, "G0-1 服务缺席 → 派单零 arm（E3 退化）");
      fx.created[li].cb.onTurnEnd(true, "success", 100);
      const rounds = fx.rounds();
      ok(rounds.some((r) => r.result === "sleep" && (r.reason === "all_running" || r.reason === "empty")), `G0-2 feedPM 语义回到收敛前（sleep·${rounds.map((r) => r.reason).join(",")}）`);
      ok(!rounds.some((r) => r.reason === "s1_covered"), "G0-3 无 s1_covered 轮（覆盖不可证不进 S1）");
      const cov = (fx.mgr as unknown as { expectationCoverage: () => { complete: boolean } }).expectationCoverage();
      ok(cov.complete === false, "G0-4 覆盖判据对服务缺席恒 false（fail-safe 多醒）");
    } finally { fx.cleanup(); }
  }
  // ---- G1 I1 对账探针：建卡成功边 arm ＋ 随手办不 arm ----
  // ---- G2 派完即睡＋回报唤醒恰一次（acceptance ①）＋收口即撤（cancel-on-receipt） ----
  {
    const fx = mkG();
    try {
      let clock = Date.now();
      const pushes: string[] = [];
      const svc = new WakeupService({
        dataDir: fx.DATA,
        push: async (title) => { pushes.push(title); return { delivered: true }; },
        facts: () => { const es = loadBoard(fx.gid).entries ?? []; return { sessions: [], boardEntries: es.map((e) => ({ id: String(e.id ?? ""), text: String(e.text ?? ""), status: String(e.status ?? "") })), boardGroups: [{ id: fx.gid, total: es.length, terminal: es.filter((e) => e.status === "done").length }], notificationPending: 0 }; },
        now: () => clock,
        report: () => {},
        wake: (batch) => { fx.mgr.injectWakeupCard(batch); },
      });
      setWakeupService(svc);
      const li = fx.ensureLeaderIdx();
      const d = fx.dispatch("G1 任务", "w-v8g1.md");
      const card = fx.cardOf(d.dispatchId);
      const rule = loadWakeupRules(fx.DATA).find((r) => r.state === "armed");
      ok(!!card && !!rule && (rule.predicate as { entryId?: string }).entryId === card.id && (rule.predicate as { textIncludes?: string }).textIncludes === undefined, "G1-1 建卡成功边 arm：armed 规则 entryId 锚＝卡 id（I1 对账探针；E2 精确键，textIncludes 绝迹）");
      ok(rule?.createdBy === EXPECT_RULE_CREATED_BY && rule?.wake === "both", "G1-2 期望规则标记＋分级（v8-expectation/wake=both）");
      ok((rule?.triggerAfterMs ?? 0) > 0 && (rule?.expiresAt ?? 0) > (rule?.createdAt ?? 0), "G1-3 窗参数在（triggerAfter 最小工期＋expires 预计×3）");
      const cov = (fx.mgr as unknown as { expectationCoverage: () => { complete: boolean; total: number } }).expectationCoverage();
      ok(cov.complete === true && cov.total === 1, `G1-4 S1 覆盖判据：在途单全覆盖（total=${cov.total}）`);
      // G1b 随手办（独立锚——无 gid 单与 gid 单同锚会撞 S2 目录锁）
      const adhocAnchor = mkdtempSync(join(tmpdir(), "ccr-w8m1-adhoc-"));
      gDirs.push(adhocAnchor);
      const before = loadWakeupRules(fx.DATA).length;
      const adhoc = fx.mgr.dispatchWorker({ anchor: adhocAnchor, prompt: "随手任务一件" }) as { ok: boolean; error?: string };
      ok(adhoc.ok === true && loadWakeupRules(fx.DATA).length === before, `G1b 无 gid 随手办不 arm（期望账只覆盖 leader 派单；${adhoc.ok ? "ok" : adhoc.error}）`);
      // G2：Leader 派完即睡（s1_covered）→ worker 收工 → 收口撤规则 ＋ 唤醒恰一次
      fx.created[li].cb.onTurnEnd(true, "success", 100);
      ok(fx.rounds().some((r) => r.result === "sleep" && r.reason === "s1_covered"), `G2-1 派完即睡：sleep·s1_covered（实得 reasons=${fx.rounds().map((r) => r.reason).join(",")}）`);
      ok(fx.rounds().some((r) => r.reason === "s1_covered" && String(r.detail ?? "").includes("all_running")), "G2-1b s1_covered 行 detail 带基础睡因（P3-5：DL-P0-3 分档账单可辨——原被覆写丢失）");
      fx.artifact("w-v8g1.md");
      fx.finishWorker(d.workerIdx, "结果：G1 任务交付完毕");
      ok(loadWakeupRules(fx.DATA).every((r) => r.id !== rule?.id || r.state !== "armed"), "G2-2 收口即撤（cancel-on-receipt：回报到达等待结束）");
      ok(readDispatchLog().find((e) => e.id === d.dispatchId)?.status === "done", "G2-3 台账 done（交付收口——零产出闸放行）");
      const deliverPrompts = fx.prompts().filter((p) => p.includes("[worker 已交付]")).length;
      const dutyPrompts = fx.prompts().filter((p) => p.includes("[值守喂活]")).length;
      ok(deliverPrompts === 1 && dutyPrompts === 0, `G2-4 回报边沿恰一次唤醒（delivercb=1，值守喂活=0——WORKING 合并/活跃窗让位收编重复边沿；实得 ${deliverPrompts}/${dutyPrompts}）`);
      const deliverAt = fx.prompts().findIndex((p) => p.includes("[worker 已交付]"));
      ok(fx.prompts().slice(0, deliverAt).every((p) => !p.includes("[值守喂活]")), "G2-5 完成前零值守注入（无轮询性注入——验收①核心）");
      // G2-6 覆盖缺口负向：规则离场（fire/expire）而单在途 → S1 不进
      const d2 = fx.dispatch("G2-6 任务", "w-v8g26.md");
      const rule2 = loadWakeupRules(fx.DATA).find((r) => r.state === "armed");
      ok(!!rule2, "G2-6a 二次派单重新 arm（重投/续单期望账接续）");
      svc.cancel(rule2!.id); // 模拟规则先离场（fire 落盘后同形态：不在 armed 集）
      const cov2 = (fx.mgr as unknown as { expectationCoverage: () => { complete: boolean; uncovered: string[] } }).expectationCoverage();
      ok(cov2.complete === false && cov2.uncovered.length === 1, "G2-6b 规则离场＋单在途 → 覆盖缺口（S1 不进，值守回岗——fail-safe）");
      fx.finishWorker(d2.workerIdx, "结果：G2-6 收口");
      // G4（E1 端到端）：W2 规则 fire → 唤醒卡到达 Leader（via resumeAgent 双路径先例）
      const d4 = fx.dispatch("G4 任务", "w-v8g4.md");
      const c4 = fx.cardOf(d4.dispatchId);
      ok(!!c4 && loadWakeupRules(fx.DATA).some((r) => r.state === "armed" && (r.predicate as { entryId?: string }).entryId === c4.id), "G4-1 三次派单 arm（联动回归——entryId 锚）");
      // 板卡翻 submitted（R2 内核：请求 done+review_required → 落 submitted）＋时钟过 triggerAfter 窗
      upsertBoardEntry(fx.gid, { id: c4!.id, text: c4!.text, status: "done", review_required: true });
      const flipped = fx.cardOf(d4.dispatchId);
      ok(flipped?.status === "submitted", `G4-2 板卡翻 submitted（R2 内核落地；实得 ${flipped?.status}）`);
      clock += 6 * 60_000; // 过 triggerAfter（5min 最小工期），未到 expires（270min）
      await svc.tick();
      const wakeCardPrompts = fx.prompts().filter((p) => p.includes("[唤醒卡 · v8 W2 条件唤醒]"));
      ok(wakeCardPrompts.length === 1, `G4-3 W2 fire → 唤醒卡到达 Leader 恰一次（实得 ${wakeCardPrompts.length}）`);
      ok(wakeCardPrompts[0]?.includes(`[task_ref:${c4!.id}]`), "G4-4 唤醒卡带 task_ref（原因行——哪条规则 fire）");
      ok(wakeCardPrompts[0]?.includes("值守候选 digest"), "G4-5 唤醒卡带 dutySnapshot 候选 digest（M4 注入体结构）");
      const firedRule = loadWakeupRules(fx.DATA).find((r) => (r.predicate as { entryId?: string }).entryId === c4!.id);
      ok(firedRule?.state === "fired" && firedRule?.firedReason === "predicate", "G4-6 期望规则 fire（板卡 submitted 事实成立——弱锚 id 并入命中）");
      // fire 已落盘后收口 → cancel 不撤（幂等——I3）
      fx.artifact("w-v8g4.md");
      fx.finishWorker(d4.workerIdx, "结果：G4 交付完毕");
      ok(loadWakeupRules(fx.DATA).find((r) => r.id === firedRule?.id)?.state === "fired", "G4-7 fire 已落盘 → 收口 cancel 不撤（cancel 只动 armed——幂等去重）");
      // worker 挂死演练（acceptance ③ 最小面）：expires 兜底 → 手机腿触达（注入腿不进——W5 组已锁，此处锁端到端 expires 路径）
      const d5 = fx.dispatch("G5 任务");
      const rule5 = loadWakeupRules(fx.DATA).find((r) => r.state === "armed");
      ok(!!rule5, "G5-1 挂死演练 arm");
      clock += 300 * 60_000; // 越过 expires（预计 90min×3=270min）
      const pushBefore = pushes.length;
      await svc.tick();
      const r5 = loadWakeupRules(fx.DATA).find((x) => x.id === rule5?.id);
      ok(r5?.state === "expired" && r5?.firedReason === "expired", "G5-2 worker 挂死 → 规则 expires 兜底（不确定态必触达）");
      ok(pushes.length === pushBefore + 1 && pushes[pushes.length - 1].includes("期望卡"), "G5-3 expires 兜达手机（⏰ 兜底包装——等待窗结束）");
      void d5;
    } finally { fx.cleanup(); }
  }
  // ---- G3 P2-3（r2 返修）：boardfix 题名接卡形态 arm 锚=实际落板卡 id（端到端） ----
  {
    const fx = mkG();
    try {
      let clock = Date.now();
      const svc = new WakeupService({
        dataDir: fx.DATA,
        push: async () => ({ delivered: true }),
        facts: () => { const es = loadBoard(fx.gid).entries ?? []; return { sessions: [], boardEntries: es.map((e) => ({ id: String(e.id ?? ""), text: String(e.text ?? ""), status: String(e.status ?? "") })), boardGroups: [{ id: fx.gid, total: es.length, terminal: es.filter((e) => e.status === "done").length }], notificationPending: 0 }; },
        now: () => clock,
        report: () => {},
        wake: () => {},
      });
      setWakeupService(svc);
      fx.ensureLeaderIdx();
      // 首单建卡 → 收口 done（接卡前置：旧单须终态）→ 卡翻回 backlog（R2/R3 打回形态）
      const d1 = fx.dispatch("G3 接卡任务", "w-v8g3a.md");
      const card1 = fx.cardOf(d1.dispatchId);
      fx.artifact("w-v8g3a.md");
      fx.finishWorker(d1.workerIdx, "结果：G3 首单交付");
      ok(readDispatchLog().find((e) => e.id === d1.dispatchId)?.status === "done", "G3a 首单终态 done（adoptable 前置）");
      upsertBoardEntry(fx.gid, { id: card1!.id, text: card1!.text, status: "backlog" });
      // 二单同题名、无 entry_id（R2/R3 续单经 leader-dispatch 形态）→ 题名接卡
      const d2 = fx.dispatch("G3 接卡任务");
      const card2 = fx.cardOf(d2.dispatchId);
      ok(!!card1 && card2?.id === card1.id, `G3b 题名接卡：复用陈卡 ${card1?.id}（实得 ${card2?.id}——不另开新卡）`);
      const rule = loadWakeupRules(fx.DATA).find((r) => r.state === "armed");
      ok((rule?.predicate as { entryId?: string })?.entryId === card1?.id, `G3c arm 锚=实际落板卡 id（E2 entryId 等值——P3-b 后 prompt 头 task_ref 同键收敛；实得 ${(rule?.predicate as { entryId?: string })?.entryId}）`);
      // 端到端：板卡翻 submitted（R2 内核：done+review_required → submitted）→ 过窗 fire
      upsertBoardEntry(fx.gid, { id: card1!.id, text: card1!.text, status: "done", review_required: true });
      const flipped = fx.cardOf(d2.dispatchId);
      ok(flipped?.status === "submitted", `G3d 板卡翻 submitted（R2 内核；实得 ${flipped?.status}）`);
      clock += 6 * 60_000; // 过 triggerAfter（5min 最小工期）
      await svc.tick();
      // 注意：接卡复用卡 id → d1（已收口 cancel=expired）与 d2 两条规则同锚——find 须带
      // state 过滤，否则命中陈规则（expired）误判。
      const firedRule = loadWakeupRules(fx.DATA).find((r) => (r.predicate as { entryId?: string }).entryId === card1!.id && r.state === "fired");
      ok(!!firedRule && firedRule.firedReason === "predicate", "G3e 接卡形态 W2 唤醒边活（entryId 等值命中实建卡 id——原 id 分叉该形态恒死）");
      // G3f（P3-b）：接卡形态 prompt 头 task_ref=实建卡 id（四处同键收敛——原为新生成
      // t-xxxx 分叉，worker 回执引用的 task_ref 在板上不存在）
      const d2Prompt = String(fx.prompts()[d2.workerIdx] ?? "");
      ok(d2Prompt.includes(`[task_ref:${card1?.id}]`), `G3f 接卡形态 prompt 头 task_ref＝实建卡 id（P3-b 收敛；期望 ${`[task_ref:${card1?.id}]`})`);
      // G8（E2 端到端）：children_done——组内末卡翻 done 当拍 fire（板上此刻仅 card1 一张，
      // submitted → 翻 done 即全终态）
      const cdRule = svc.arm({ predicate: { kind: "children_done", boardId: fx.gid }, title: "组全终态守望", body: "b", createdBy: "t", wake: "user" });
      await svc.tick();
      ok(loadWakeupRules(fx.DATA).find((r) => r.id === cdRule.id)?.state === "armed", "G8a children_done arm 后非终态不 fire（boardGroups 事实驱动）");
      upsertBoardEntry(fx.gid, { id: card1!.id, text: card1!.text, status: "done" });
      await svc.tick();
      const cd = loadWakeupRules(fx.DATA).find((r) => r.id === cdRule.id);
      ok(cd?.state === "fired" && cd?.firedReason === "predicate", "G8b children_done 端到端：组内末卡翻 done 当拍 fire");
    } finally { fx.cleanup(); }
  }
  // ---- G9（E4 I5 窄域）自触发硬闸：唤醒卡置闩→PM 自身 turn-report 自报不唤己；
  //      托管 turn_end 边照常评估（P5 续办语义不伤）→外部边沿解闩 ----
  {
    const fx = mkG();
    try {
      const li = fx.ensureLeaderIdx();
      const mgrAny = fx.mgr as unknown as { dutySelfWakeLatch: boolean; feedPM: (t: string, o?: { continuation?: boolean; self?: boolean }) => void };
      const leaderSid = String((fx.mgr as unknown as { dutyTargetId: () => string }).dutyTargetId());
      const selfRounds = () => fx.rounds().filter((r) => r.reason === "self_trigger");
      mgrAny.dutySelfWakeLatch = true; // 模拟「唤醒卡注入成功置闩」（置闩位接线由 M6 源锚锁）
      fx.mgr.handleTurnReport(leaderSid, "g9-k1"); // PM 自身 CLI Stop 第一方自报（isPm→self 位）
      ok(selfRounds().length === 1, "G9-1 闩上 PM 自身 turn-report → sleep·self_trigger（I5 硬闸窄域——自报自吃环残余形态断链）");
      fx.created[li].cb.onTurnEnd(true, "success", 100); // 托管 turn_end 边（relay 观测权威边）
      ok(selfRounds().length === 1 && !fx.rounds().some((r) => r.reason === "self_trigger" && (r.trigger as string[] | undefined)?.[0] === "turn_end"), "G9-2 托管 turn_end 不设闸（照常评估——P5 自馈续办产品语义不伤，E4 实勘定档）");
      fx.dispatch("G9 在途任务"); // worker 派单＝外部边（worker 在跑 all_running 睡态、不注入）
      mgrAny.feedPM("worker_done");
      ok(!(mgrAny.dutySelfWakeLatch as boolean), "G9-3 外部边沿（worker_done）解闩（恢复自报喂活资格）");
      fx.mgr.handleTurnReport(leaderSid, "g9-k2");
      ok(selfRounds().length === 1, "G9-4 解闩后 PM 自报回正常评估（负向——闸非终身上限）");
    } finally { fx.cleanup(); }
  }
  // ---- G6 P1-1（r2 返修·路径二）：suppressAutoResume 命中 → injectWakeupCard 抛错（入账≠投达） ----
  {
    const fx = mkG();
    try {
      fx.ensureLeaderIdx();
      const lid = (fx.mgr as unknown as { leaderId?: string }).leaderId ?? (fx.mgr as unknown as { dutyTargetId: () => string }).dutyTargetId();
      const s = (fx.mgr as unknown as { sessions: Map<string, { state: { pinned?: boolean; saved?: boolean }; agent: unknown; unacked: Array<{ text: string }> }> }).sessions.get(lid);
      ok(!!s, `G6 前置：leader 会话在场（${lid.slice(0, 8)}）`);
      if (!s) return;
      s.state.pinned = true; s.state.saved = true; s.agent = null; // parked-pinned 形态（#49 点卡按需恢复）
      let threw = "";
      try { fx.mgr.injectWakeupCard([{ id: "wk-g6", title: "G6 唤醒", body: "b" }]); } catch (e) { threw = e instanceof Error ? e.message : String(e); }
      ok(threw.includes("熔断/停放"), `G6a parked-pinned → 抛错回落手机腿（原静默 return 被 service 记投达=摘手机腿+闭合必达位——事实丢失；实得 ${threw.slice(0, 40)}）`);
      ok(s.unacked.some((m) => m.text.includes("[唤醒卡")), "G6b 唤醒卡已入 unacked 补投账（resume 后补投保留——先到先投，双达可接受）");
    } finally { fx.cleanup(); }
  }
  // ---- G7 P2-2（r2 返修）：worktree 锁判负 throw → 无幽灵规则/无幻影覆盖 ----
  {
    const fx = mkG();
    try {
      let clock = Date.now();
      const svc = new WakeupService({ dataDir: fx.DATA, push: async () => ({ delivered: true }), facts: () => ({ sessions: [], boardEntries: [], boardGroups: [], notificationPending: 0 }), now: () => clock, report: () => {}, wake: () => {} });
      setWakeupService(svc);
      fx.ensureLeaderIdx();
      const wt = mkdtempSync(join(tmpdir(), "ccr-w8m1-g7wt-"));
      gDirs.push(wt);
      const r = claimWorktreeLock(wt, { slug: "rival-slug", dispatch_id: "rival-dispatch-0001", session_id: "rival-sid" });
      ok(r.ok, "G7 前置：rival 活锁已占（同树先到者胜）");
      let threw = "";
      try {
        fx.mgr.dispatchWorker({ anchor: fx.ANCHOR, gid: fx.gid, prompt: "任务：G7 锁竞态演练", title: "G7 锁竞态任务", worktree: wt });
      } catch (e) { threw = e instanceof Error ? e.message : String(e); }
      ok(threw.includes("原子认领判负"), `G7a 锁判负 throw（实得 ${threw.slice(0, 50)}）`);
      ok(loadWakeupRules(fx.DATA).length === 0, `G7b 无幽灵规则（arm 移全部 throw 面后——原实现留 270min 空等 ⏰；实得 ${loadWakeupRules(fx.DATA).length} 条）`);
      const cov = (fx.mgr as unknown as { expectationCoverage: () => { complete: boolean } }).expectationCoverage();
      ok(cov.complete === false, "G7c 无幻影覆盖（S1 不进——fail-safe 恒多醒方向）");
    } finally { fx.cleanup(); }
  }
}
// ---------- v8-M3-S3（t-b42f7a20）：pr_checks 谓词（E 组扩）＋采集模块（PT 组）＋词表闸（H 组扩） ----------
const U1 = "https://github.com/o/r/pull/1";
const U2 = "https://github.com/o/r/pull/2";
const mkPrFacts = (prChecks: NonNullable<WakeupFacts["prChecks"]>, prDispatchUrl?: Record<string, string>): WakeupFacts => ({
  sessions: [], boardEntries: [], boardGroups: [], notificationPending: 0,
  ...(prChecks.length || prDispatchUrl ? {} : {}), ...(prDispatchUrl ? { prDispatchUrl } : {}),
  prChecks,
});
{
  const ev = (p: Extract<WakeupPredicate, { kind: "pr_checks" }>, facts: WakeupFacts) =>
    evaluateWakeup({ ...newWakeupRule({ predicate: p, title: "t", body: "b", createdBy: "pt" }), createdAt: 0 }, facts, 10_000);
  ok(ev({ kind: "pr_checks", prUrl: U1, expect: "merged" }, mkPrFacts([{ prUrl: U1, merged: true, ciRed: false, mergeConflict: false }])).action === "fire", "PC1 pr_checks merged 事实成立即 fire");
  ok(ev({ kind: "pr_checks", prUrl: U1, expect: "ci_red" }, mkPrFacts([{ prUrl: U1, merged: false, ciRed: true, mergeConflict: false }])).action === "fire", "PC2 pr_checks ci_red（OPEN+红）即 fire");
  ok(ev({ kind: "pr_checks", prUrl: U1, expect: "merge_conflict" }, mkPrFacts([{ prUrl: U1, merged: false, ciRed: false, mergeConflict: true }])).action === "fire", "PC3 pr_checks merge_conflict（OPEN+CONFLICTING）即 fire");
  ok(ev({ kind: "pr_checks", prUrl: U1, expect: "ci_red" }, mkPrFacts([{ prUrl: U1, merged: true, ciRed: false, mergeConflict: false }])).action === "wait", "PC4 expect 错档不 fire（merged 条目 ≠ ci_red 事实）");
  ok(ev({ kind: "pr_checks", prUrl: U1, expect: "merged" }, mkPrFacts([])).action === "wait", "PC5 事实面空=wait（fail-open：gh 失败/无数据不误唤醒）");
  ok(ev({ kind: "pr_checks", prUrl: U1, expect: "merged" }, { sessions: [], boardEntries: [], boardGroups: [], notificationPending: 0 }).action === "wait", "PC6 旧装配无 prChecks 面=wait（可选面缺省不炸）");
  ok(ev({ kind: "pr_checks", dispatchId: "d-aaa", expect: "merged" }, mkPrFacts([{ prUrl: U1, merged: true, ciRed: false, mergeConflict: false }], { "d-aaa": U1 })).action === "fire", "PC7 dispatchId 经关联账解析→fire");
  ok(ev({ kind: "pr_checks", dispatchId: "d-zzz", expect: "merged" }, mkPrFacts([{ prUrl: U1, merged: true, ciRed: false, mergeConflict: false }], { "d-aaa": U1 })).action === "wait", "PC8 dispatchId 关联不到=wait");
  ok(ev({ kind: "pr_checks", prUrl: U2, dispatchId: "d-aaa", expect: "merged" }, mkPrFacts([{ prUrl: U1, merged: true, ciRed: false, mergeConflict: false }], { "d-aaa": U1 })).action === "wait", "PC9 显式 prUrl 优先（不回落 dispatchId——锚定即钉死）");
}
{
  ok(ciOfRollup([{ conclusion: "FAILURE" }]) === "red", "PT1 ciOfRollup 存在失败检查=red");
  ok(ciOfRollup([{ conclusion: "SUCCESS" }, { conclusion: "SUCCESS" }]) === "green", "PT2 ciOfRollup 全绿=green");
  ok(ciOfRollup([]) === "unknown" && ciOfRollup([{ status: "PENDING" }]) === "unknown", "PT3 ciOfRollup 空/全 pending=unknown（宁可漏不可错）");
  ok(ciOfRollup([{ conclusion: "SUCCESS" }, { state: "SKIPPED" }, { conclusion: "NEUTRAL" }]) === "green", "PT4 ciOfRollup SKIPPED/NEUTRAL 不红不绿（绿仍成立）");
  ok(ciOfRollup([{ conclusion: "TIMED_OUT" }]) === "red" && ciOfRollup([{ state: "ERROR" }]) === "red", "PT5 ciOfRollup TIMED_OUT/ERROR=red");
  const good = parsePrViewJson(JSON.stringify({ state: "MERGED", mergeable: "MERGEABLE", statusCheckRollup: [] }));
  ok(!!good && good.state === "MERGED" && good.mergeable === "MERGEABLE" && good.ci === "unknown", "PT6 parsePrViewJson 正常解析＋大写归一");
  ok(parsePrViewJson("not json") === null && parsePrViewJson(JSON.stringify({ mergeable: "MERGEABLE" })) === null, "PT7 parsePrViewJson 坏 JSON/缺 state=null（fail-open 不更新）");
  const ck = prTruthChecks({ state: "MERGED", mergeable: "CONFLICTING", ci: "red" });
  ok(ck.merged === true && ck.ciRed === false && ck.mergeConflict === false, "PT8 prTruthChecks 终态开门（MERGED 的历史红/陈旧冲突不当事实）");
}
{
  const rows = [
    { ts: 1, id: "d-aaa", tier: "轻立项", target: "w", status: "in_review", session_id: "s1", pr_url: U1 },
    { ts: 2, id: "d-bbb", tier: "轻立项", target: "w2", status: "running", session_id: "s2", receipt: `交付 PR ${U2} 已开` },
    { ts: 3, id: "d-ccc", tier: "轻立项", target: "w3", status: "done", session_id: "s3", pr_url: "https://github.com/o/r/pull/3" },
    { ts: 4, id: "d-ddd", tier: "轻立项", target: "w4", status: "dispatched", session_id: "s4" }, // 无 PR 锚
  ] as unknown as DispatchEntry[];
  const boards = [
    { gid: "pg-1", entries: [
      { dispatch_id: "d-aaa", pr_url: "https://github.com/o/r/pull/9", status: "submitted" }, // 板卡优先覆盖台账
      { dispatch_id: "d-eee", pr_url: "https://github.com/o/r/pull/5", status: "ready_to_install" }, // 板卡第二源
      { dispatch_id: "d-fff", pr_url: "https://github.com/o/r/pull/6", status: "backlog" }, // 非审查态不进集
    ] },
  ];
  const tg = collectPrTruthTargets(rows, boards);
  const byId = new Map(tg.map((t) => [t.dispatchId, t.prUrl]));
  ok(tg.length === 3, `PT9 受查集=台账在途 2＋板卡审查中新增 1（d-aaa 两源重叠按 dispatchId 去重；终态/无锚/非审查态不进；实得 ${tg.length}）`);
  ok(byId.get("d-aaa") === "https://github.com/o/r/pull/9", "PT10 板卡优先（同 dispatchId 覆盖台账 pr_url）");
  ok(byId.get("d-bbb") === U2, "PT11 回执正则第三兜底（无 pr_url 行从 receipt 提取）");
  ok(byId.get("d-eee") === "https://github.com/o/r/pull/5", "PT12 板卡 ready_to_install 也进集（审查中泳道）");
}
{
  // PT13-16 采集模块（tmp org 目录＋gh 桩）
  const dir = mkdtempSync(join(tmpdir(), "ccr-prtruth-"));
  writeFileSync(join(dir, "dispatch-log.ndjson"), [
    JSON.stringify({ ts: 1, id: "d-aaa", tier: "轻立项", target: "w", status: "in_review", session_id: "s1", pr_url: U1 }),
    JSON.stringify({ ts: 2, id: "d-bbb", tier: "轻立项", target: "w2", status: "running", session_id: "s2", receipt: `PR ${U2}` }),
  ].join("\n") + "\n", "utf-8");
  let clock = 1_000;
  let stub: (u: string) => Promise<string> = async (u) => JSON.stringify(
    u === U1 ? { state: "MERGED", mergeable: "MERGEABLE", statusCheckRollup: [{ conclusion: "SUCCESS" }] } : { state: "OPEN", mergeable: "CONFLICTING", statusCheckRollup: [{ conclusion: "FAILURE" }] },
  );
  const m = new PrTruthModule({ dir, now: () => clock, execGh: (u) => stub(u), intervalMs: 60_000, maxPerTick: 8 });
  const r1 = await m.cycleOnce();
  ok(r1.targets === 2 && r1.polled === 2 && r1.ok === 2 && r1.fail === 0, `PT13 cycleOnce 全量采集（实得 ${JSON.stringify(r1)}）`);
  const f1 = m.truthFacts();
  ok(f1.prDispatchUrl["d-aaa"] === U1 && f1.prDispatchUrl["d-bbb"] === U2, "PT14 byDispatch 关联账落位（台账行/回执正则两源）");
  const e1 = f1.prChecks.find((x) => x.prUrl === U1);
  const e2 = f1.prChecks.find((x) => x.prUrl === U2);
  ok(!!e1 && e1.merged && !!e2 && e2.mergeConflict && e2.ciRed, "PT15 真值条目语义面（merged/CONFLICTING+红各就位）");
  ok(prTruthCacheExists(dir), "PT16 缓存文件落盘（pr-truth-cache.json 原子写）");
  const reload = loadPrTruthCache(dir);
  ok(reload.entries[U1]?.state === "MERGED" && reload.byDispatch["d-aaa"] === U1, "PT17 缓存 round-trip（write→load 等值）");
  clock += 121_000; // 超 2 拍（staleTicks=2 × 60s；2 目标<8 上限→自适应阈=基线 2 拍）
  ok(m.truthFacts().prChecks.length === 0, "PT18 陈旧阈：>2 拍未刷新的条目出事实面（fail-open——禁止旧真值触发唤醒）");
  ok(m.truthFacts().prDispatchUrl["d-aaa"] === U1, "PT19 关联账不受新鲜度过滤（身份映射非事实）");
  // PT20 失败退避（r-fix C-1.1）：gh 全失败→记退避账；退避窗内跳过不重查；窗过恢复
  clock += 10_000; stub = async () => { throw new Error("gh down"); };
  const r2 = await m.cycleOnce();
  ok(r2.fail === 2 && r2.ok === 0, `PT20a gh 全失败=跳过保旧值＋记退避账（实得 ${JSON.stringify(r2)}）`);
  clock += 10_000;
  stub = async (u) => JSON.stringify(u === U1 ? { state: "MERGED", statusCheckRollup: [] } : { state: "OPEN", mergeable: "MERGEABLE", statusCheckRollup: [{ conclusion: "SUCCESS" }] });
  const r2b = await m.cycleOnce();
  ok(r2b.polled === 0, `PT20b 退避窗内跳过（1 拍退避未满；实得 ${JSON.stringify(r2b)}）`);
  clock += 55_000; // 退避窗过（count=1 → 60s）
  await m.cycleOnce();
  ok(m.truthFacts().prChecks.length === 2, "PT21 退避窗过后重查恢复（事实面回满＋成功清退避账）");
  // PT22 单拍上限（maxPerTick=1：两目标只查一个）
  const dir2 = mkdtempSync(join(tmpdir(), "ccr-prtruth-cap-"));
  writeFileSync(join(dir2, "dispatch-log.ndjson"), [
    JSON.stringify({ ts: 1, id: "d-x", tier: "轻立项", target: "w", status: "running", session_id: "s", pr_url: U1 }),
    JSON.stringify({ ts: 2, id: "d-y", tier: "轻立项", target: "w", status: "running", session_id: "s", pr_url: U2 }),
  ].join("\n") + "\n", "utf-8");
  const m2 = new PrTruthModule({ dir: dir2, now: () => 5_000, execGh: stub, intervalMs: 60_000, maxPerTick: 1 });
  const r3 = await m2.cycleOnce();
  ok(r3.targets === 2 && r3.polled === 1, `PT22 集膨胀防护：单拍上限 1（实得 ${JSON.stringify(r3)}）`);
  // PT26 饥饿自适应（r-fix A-P2-2）：3 目标×上限 1——轮转周期 3 拍内条目保持新鲜
  const dir4 = mkdtempSync(join(tmpdir(), "ccr-prtruth-adp-"));
  const U3 = "https://github.com/o/r/pull/3";
  writeFileSync(join(dir4, "dispatch-log.ndjson"), [
    JSON.stringify({ ts: 1, id: "d-p", tier: "轻立项", target: "w", status: "running", session_id: "s", pr_url: U1 }),
    JSON.stringify({ ts: 2, id: "d-q", tier: "轻立项", target: "w", status: "running", session_id: "s", pr_url: U2 }),
    JSON.stringify({ ts: 3, id: "d-r", tier: "轻立项", target: "w", status: "running", session_id: "s", pr_url: U3 }),
  ].join("\n") + "\n", "utf-8");
  let c4 = 1_000;
  const goodStub = async () => JSON.stringify({ state: "OPEN", mergeable: "MERGEABLE", statusCheckRollup: [{ conclusion: "SUCCESS" }] });
  const m4 = new PrTruthModule({ dir: dir4, now: () => c4, execGh: goodStub, intervalMs: 60_000, maxPerTick: 1 });
  await m4.cycleOnce(); // U1@1000
  c4 += 60_000; await m4.cycleOnce(); // U2@61000
  c4 += 60_000; await m4.cycleOnce(); // U3@121000
  ok(m4.truthFacts().prChecks.length === 3, `PT26 饥饿自适应：N=3>上限 1 时陈旧阈随轮转周期放大（旧条目不出事实面；实得 ${m4.truthFacts().prChecks.length}——固定 2 拍阈下此形态首条已饿死）`);
  // PT27 坏 URL 退避反垄断（r-fix C-1.1 探针复刻：恒败 URL 不再恒占队首）
  const dir5 = mkdtempSync(join(tmpdir(), "ccr-prtruth-bad-"));
  writeFileSync(join(dir5, "dispatch-log.ndjson"), [
    JSON.stringify({ ts: 1, id: "d-bad", tier: "轻立项", target: "w", status: "in_review", session_id: "s", pr_url: U1 }),
    JSON.stringify({ ts: 2, id: "d-good", tier: "轻立项", target: "w", status: "in_review", session_id: "s", pr_url: U2 }),
  ].join("\n") + "\n", "utf-8");
  let c5 = 1_000;
  let badUrl: string | null = U1;
  const m5 = new PrTruthModule({ dir: dir5, now: () => c5, intervalMs: 60_000, maxPerTick: 1, execGh: async (u) => { if (u === badUrl) throw new Error("permanent fail"); return JSON.stringify({ state: "MERGED", statusCheckRollup: [] }); } });
  const rb1 = await m5.cycleOnce(); // 队首 U1 恒败
  ok(rb1.polled === 1 && rb1.fail === 1, `PT27a 前置：队首坏 URL 本拍失败（实得 ${JSON.stringify(rb1)}）`);
  c5 += 60_000;
  const rb2 = await m5.cycleOnce(); // 坏 URL 退避中→好 URL 得以被查
  ok(rb2.polled === 1 && rb2.ok === 1, `PT27b 坏 URL 退避让位（好 URL 查成——反垄断；实得 ${JSON.stringify(rb2)}）`);
  const f5 = m5.truthFacts();
  ok(f5.prChecks.some((x) => x.prUrl === U2 && x.merged), "PT27c 好 URL 真值进事实面（C-1.1 攻击路径被退避切断）");
  rmSync(dir, { recursive: true, force: true }); rmSync(dir2, { recursive: true, force: true }); rmSync(dir4, { recursive: true, force: true }); rmSync(dir5, { recursive: true, force: true });
}
{
  // PT24/25 缓存形状校验（r-fix B-F2）：坏条目滤除/防御跳过
  const dir3 = mkdtempSync(join(tmpdir(), "ccr-prtruth-badcache-"));
  writeFileSync(join(dir3, "pr-truth-cache.json"), JSON.stringify({
    savedAt: 1,
    byDispatch: { ok: "https://github.com/o/r/pull/1", bad: "not-url" },
    entries: { bad1: null, bad2: { prUrl: "x" }, good: { prUrl: U1, fetchedAt: Date.now(), state: "MERGED", ci: "green" } },
  }), "utf-8");
  const c3 = loadPrTruthCache(dir3);
  ok(!!c3.entries["good"] && c3.entries["bad1"] === undefined && c3.entries["bad2"] === undefined, "PT24 缓存形状校验（null/缺字段坏条目滤除，好条目保留）");
  ok(c3.byDispatch["ok"] === U1 && c3.byDispatch["bad"] === undefined, "PT24b byDispatch 非 https 值滤除");
  ok(freshPrTruthChecks({ savedAt: 0, byDispatch: {}, entries: { n: null as unknown as NonNullable<PrTruthCache["entries"]>[string] } }, Date.now(), 60_000).length === 0, "PT25 freshPrTruthChecks 对坏条目防御跳过不抛（facts() 崩溃面封死）");
  rmSync(dir3, { recursive: true, force: true });
}
{
  // PC24-26 定向分区纯函数（r-fix B-P1-F1/A-P2-1/C-3.5）
  const part = partitionWakeBatch(
    [
      { id: "r1", title: "a", body: "b", dispatchId: "d-1", expect: "ci_red" },
      { id: "r2", title: "a2", body: "b2", dispatchId: "d-2", expect: "merge_conflict" }, // 同 worker 第二单
      { id: "r3", title: "a3", body: "b3", dispatchId: "d-3", expect: "ci_red" },        // running 态
      { id: "r4", title: "a4", body: "b4", dispatchId: "d-4", expect: "merged" },        // merged 收割面
      { id: "r5", title: "a5", body: "b5" },                                             // 无锚
    ],
    (did) => did === "d-3" ? { sessionId: "s-run", status: "running" } : { sessionId: "s-w", status: "in_review" },
  );
  ok(part.direct.length === 1 && part.direct[0]!.sessionId === "s-w" && part.direct[0]!.items.length === 2, `PC24 同会话聚合单卡（B-P1-F1 防双 resume 竞态；实得 ${part.direct.length} 组）`);
  ok(part.toPm.length === 3 && part.toPm.some((i) => i.id === "r3") && part.toPm.some((i) => i.id === "r4") && part.toPm.some((i) => i.id === "r5"), "PC25 running 态/merged 收割面/无锚三形态全回落 PM（A-P2-1＋C-3.5）");
}
{
  // PT23-25 服务批次透传（fire→wake 批次带 dispatchId/taskRef）
  const DATA = mkdtempSync(join(tmpdir(), "ccr-wkm3svc-"));
  const captured: WakeBatchItem[][] = [];
  const svc = new WakeupService({
    dataDir: DATA,
    push: async () => ({ delivered: true }),
    facts: () => mkPrFacts([{ prUrl: U1, merged: true, ciRed: false, mergeConflict: false }], { "d-aaa": U1 }),
    wake: (b) => { captured.push(b); },
  });
  svc.arm({ predicate: { kind: "pr_checks", prUrl: U1, dispatchId: "d-aaa", expect: "merged" }, title: "PR #1 已 merged", body: "收割面", createdBy: "pt", wake: "both" });
  await svc.tick();
  const item = captured[0]?.[0];
  ok(!!item && item.dispatchId === "d-aaa" && item.taskRef === "d-aaa", "PT23 pr_checks fire 批次带 dispatchId＋taskRef（定向唤醒锚透传）");
  rmSync(DATA, { recursive: true, force: true });
}
{
  // H 组扩：词表闸（pr_checks 幽灵键防线）
  const h = (p: Record<string, unknown>) => armWakeupFromHttp({ title: "t", body: "b", predicate: p });
  ok(h({ kind: "pr_checks", expect: "merged", dispatchId: "d-1" }).ok, "H-pr1 词表闸：合法 pr_checks（expect+dispatchId）放行");
  ok(!h({ kind: "pr_checks", expect: "ci_green", dispatchId: "d-1" }).ok, "H-pr2 词表闸：expect 越词表（ci_green 不在三值）拒");
  ok(!h({ kind: "pr_checks", expect: "merged" }).ok, "H-pr3 词表闸：prUrl/dispatchId 双缺（无关联锚幽灵规则）拒");
  ok(!h({ kind: "pr_checks", expect: "merged", prUrl: "http://x/pull/1" }).ok, "H-pr4 词表闸：prUrl 非 https 拒");
  const okr = h({ kind: "pr_checks", expect: "merge_conflict", prUrl: U1 });
  ok(okr.ok && okr.rule?.predicate.kind === "pr_checks", "H-pr5 词表闸：prUrl 锚合法放行");
}

await gMain();

// ===== FZ 组 S4（v8-M3）：org_parked × wakeup 规则冻结 =====
// 六面：冻结不评不 checks 不 expire／解冻墙钟补偿数值／parked 组 arm 拒／重启重验
// 补冻结／跨组正交／推导不出 fail-open——外加内核集成（projects.setGroupStatus
// 状态转移边真钩子）与形状面（gid 载荷/arm-on-dispatch 组籍）。
async function fzMain() {
  const FZ_FACTS: WakeupFacts = {
    sessions: [{ sessionId: "s-fz", status: "ERROR", external: false }],
    boardEntries: [{ id: "t-fz000001", text: "FZ 卡", status: "submitted" }],
    boardGroups: [],
    notificationPending: 0,
  };
  function mkFz(withProbe = true) {
    const DATA = mkdtempSync(join(tmpdir(), "ccr-s4-data-"));
    const groups: Record<string, { status: string; frozenSince?: number }> = {};
    const boards: Array<{ gid: string; ids: string[] }> = [];
    const reports: string[] = [];
    let now = 1_000_000;
    const svc = new WakeupService({
      dataDir: DATA,
      push: async () => ({ delivered: true }),
      facts: () => FZ_FACTS,
      now: () => now,
      report: (l) => reports.push(l),
      ...(withProbe
        ? {
            groupStatus: (gid: string) => groups[gid],
            deriveGid: (rule: WakeupRule) => {
              const p = rule.predicate;
              if (p.kind === "children_done") return p.boardId;
              if (p.kind === "board_entry_status") {
                const key = p.entryId ?? p.textIncludes;
                const hit = boards.find((b) => b.ids.includes(String(key)));
                if (hit) return hit.gid;
              }
              return undefined;
            },
          }
        : {}),
    });
    return { DATA, groups, boards, reports, svc, setNow: (n: number) => { now = n; }, getNow: () => now };
  }

  console.log("FZ-形状面（gid 载荷三口）");
  {
    const fx = mkFz();
    fx.groups["pg-shape"] = { status: "active" };
    const r1 = fx.svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "t", body: "b", createdBy: "fz", gid: "pg-shape" });
    ok(r1.gid === "pg-shape", "FZ-S1 arm 带 gid → 规则带组籍");
    const ep = expectationArmParams("t-fzarm09", { dispatchId: "d-0001", workerSid: "sid-0001", title: "T", gid: "pg-shape" }, 2_000_000);
    ok(ep.gid === "pg-shape", "FZ-S2 expectationArmParams gid 透传（arm-on-dispatch 组籍）");
    const h1 = armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "session_status", status: "ERROR" }, gid: "pg-http123" });
    ok(h1.ok && h1.rule!.gid === "pg-http123", "FZ-S3 HTTP 面 gid 收载");
    const h2 = armWakeupFromHttp({ title: "t", body: "b", predicate: { kind: "session_status", status: "ERROR" }, gid: "  " });
    ok(!h2.ok && /gid/.test(h2.error ?? ""), "FZ-S4 HTTP 面 gid 空串拒（防幽灵组籍）");
  }

  console.log("FZ-1 冻结不评不 checks 不 expire（hook 面＋tick 跳过）");
  {
    const fx = mkFz();
    fx.groups["pg-a"] = { status: "active" };
    // 事实恒成立（session_status ERROR）＋expiresAt 窗内——冻结前后行为对照
    fx.svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "t", body: "b", createdBy: "fz", gid: "pg-a", triggerAfterMs: 0, expiresInMs: 500_000 });
    fx.setNow(fx.getNow() + 10_000);
    let out = await fx.svc.tick();
    ok(out.fired === 1, "FZ1-a 前置：未冻结时事实成立即 fire（对照基线）");
    const r2 = fx.svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "t2", body: "b", createdBy: "fz", gid: "pg-a", triggerAfterMs: 0, expiresInMs: 500_000 });
    const F = fx.getNow() + 1_000;
    fx.setNow(F);
    fx.groups["pg-a"] = { status: "parked", frozenSince: F }; // park 边先落组状态（探针=projects.json SSOT 同步翻）
    ok(fx.svc.freezeRulesForGroup("pg-a", F) === 1, "FZ1-b park 边冻结恰 1 条");
    fx.setNow(F + 10_000_000); // 冻结后推远超 expires 窗＋trigger 窗
    out = await fx.svc.tick();
    const saved = loadWakeupRules(fx.DATA).find((x) => x.id === r2.id)!;
    ok(out.fired === 0 && out.expired === 0 && saved.state === "armed", "FZ1-c 冻结规则不 fire 不 expire（state 保持 armed）");
    ok(saved.checks === 0, `FZ1-d 冻结期零 checks（实得 ${saved.checks}——不评即不计数）`);
    ok(saved.frozenAt === F, "FZ1-e frozenAt 落盘＝冻结边时刻");
    await fx.svc.tick();
    ok(loadWakeupRules(fx.DATA).find((x) => x.id === r2.id)!.state === "armed", "FZ1-f 多拍仍冻结（幂等持续）");
  }

  console.log("FZ-2 解冻墙钟补偿（数值断言——expiresAt 平移＋triggerAfter 有效创建时刻）");
  {
    const fx = mkFz();
    fx.groups["pg-b"] = { status: "active" }; // active 建（parked 组 arm 被 FZ-3 闸拒）
    const C = fx.getNow();
    const PARK_MS = 600_000; // 挂起 10min
    const r = fx.svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "t", body: "b", createdBy: "fz", gid: "pg-b", triggerAfterMs: 300_000, expiresInMs: 900_000 });
    ok(r.createdAt === C && r.expiresAt === C + 900_000, "FZ2-a 前置：createdAt/expiresAt 基线数值");
    const F = C + 60_000; // 创建 1min 后冻结
    fx.groups["pg-b"] = { status: "parked", frozenSince: F };
    fx.svc.freezeRulesForGroup("pg-b", F);
    const N = F + PARK_MS; // 挂起 10min 后解冻
    fx.setNow(N);
    ok(fx.svc.thawRulesForGroup("pg-b") === 1, "FZ2-b revive 边解冻恰 1 条");
    const saved = loadWakeupRules(fx.DATA).find((x) => x.id === r.id)!;
    ok(saved.frozenAt === undefined, "FZ2-c frozenAt 清零");
    ok(saved.expiresAt === C + 900_000 + PARK_MS, `FZ2-d expiresAt 平移冻结时长（期望 ${C + 900_000 + PARK_MS}，实得 ${saved.expiresAt}）`);
    ok(saved.frozenAccumMs === PARK_MS, `FZ2-e frozenAccumMs 累计（期望 ${PARK_MS}，实得 ${saved.frozenAccumMs}）`);
    // triggerAfter：有效创建时刻=C+PARK_MS，窗 5min → N(=C+11min) 距有效窗满尚差 4min → wait
    ok(evaluateWakeup(saved, FZ_FACTS, N).action === "wait", "FZ2-f 解冻即评：triggerAfter 剩余窗保留（墙钟 11min>5min 但有效窗未满——原样解冻）");
    ok(evaluateWakeup(saved, FZ_FACTS, N + 239_999).action === "wait", "FZ2-g 有效窗差 1ms 仍 wait（边沿前一刻）");
    ok(evaluateWakeup(saved, FZ_FACTS, N + 241_000).action === "fire", "FZ2-h 有效窗满即 fire（剩余等待时长不变）");
    // expiresAt 补偿后不过期：事实不成立形态下新窗边沿
    const neverHolds = { ...saved, predicate: { kind: "session_status" as const, status: "WORKING" } };
    ok(evaluateWakeup(neverHolds, FZ_FACTS, N).action === "wait", "FZ2-i 事实不成立也不误 expire（补偿后窗未尽）");
    ok(evaluateWakeup(neverHolds, FZ_FACTS, C + 900_000 + PARK_MS - 1).action === "wait", "FZ2-j 补偿后 expires 边沿前一刻仍 wait");
    ok(evaluateWakeup(neverHolds, FZ_FACTS, C + 900_000 + PARK_MS).action === "expire", "FZ2-k 补偿后 expiresAt 硬上限语义保持（平移后那一拍才兜底）");
  }

  console.log("FZ-3 parked 组 arm 拒（边缘防御＋fail-open 口径）");
  {
    const fx = mkFz();
    fx.groups["pg-p"] = { status: "parked" };
    fx.groups["pg-ok"] = { status: "active" };
    let threw = "";
    try { fx.svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "t", body: "b", createdBy: "fz", gid: "pg-p" }); }
    catch (e) { threw = e instanceof Error ? e.message : String(e); }
    ok(/组挂起中/.test(threw), `FZ3-a parked 组 arm 拒（实得「${threw.slice(0, 40)}」）`);
    let armed = false;
    try { fx.svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "t", body: "b", createdBy: "fz", gid: "pg-ok" }); armed = true; } catch { armed = false; }
    ok(armed, "FZ3-b active 组 arm 照常");
    let armed2 = false;
    try { fx.svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "t", body: "b", createdBy: "fz" }); armed2 = true; } catch { armed2 = false; }
    ok(armed2, "FZ3-c 无 gid 自由规则 arm 照常（不受组闸）");
    const fx2 = mkFz(false); // 探针缺席形态
    let armed3 = false;
    try { fx2.svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "t", body: "b", createdBy: "fz", gid: "pg-p" }); armed3 = true; } catch { armed3 = false; }
    ok(armed3, "FZ3-d 探针缺席 fail-open（独立单测/沙盒无组面形态）");
  }

  console.log("FZ-4 重启重验补冻结（tick 幂等对账——frozenSince 锚＋gid 回填）");
  {
    const fx = mkFz();
    fx.boards.push({ gid: "pg-r", ids: ["t-fz000001"] });
    fx.groups["pg-r"] = { status: "parked", frozenSince: 900_000 }; // 早于规则创建（900_000<1_000_000）
    // 模拟存量：无 gid 规则（pre-S4 形态）直接落盘
    const legacy: WakeupRule = { ...newWakeupRule({ predicate: { kind: "board_entry_status", status: "submitted", entryId: "t-fz000001" }, title: "t", body: "b", createdBy: "legacy" }, 1_000_000) };
    saveWakeupRules(fx.DATA, [legacy]);
    fx.setNow(2_000_000);
    await fx.svc.tick();
    const saved = loadWakeupRules(fx.DATA)[0];
    ok(saved.gid === "pg-r", "FZ4-a 存量规则 gid 推导回填（entryId→板卡→组）");
    ok(saved.frozenAt === 1_000_000, `FZ4-b 补冻结锚＝max(frozenSince, createdAt)（期望 1_000_000，实得 ${saved.frozenAt}——冻结不先于存在）`);
    const frozenAt1 = saved.frozenAt!;
    ok(saved.checks === 0 && saved.state === "armed", "FZ4-c 补冻结同拍即跳过评估（零 checks）");
    // 重启窗对账：组恢复后冻结规则 tick 自动解冻＋补偿＋当拍可评
    fx.groups["pg-r"] = { status: "active" };
    fx.setNow(3_000_000);
    const out = await fx.svc.tick();
    const saved2 = loadWakeupRules(fx.DATA)[0];
    ok(saved2.frozenAt === undefined && saved2.frozenAccumMs === 3_000_000 - frozenAt1, `FZ4-d revive 漏钩兜底：tick 自动解冻＋补偿（frozenAccumMs=${saved2.frozenAccumMs}）`);
    ok(saved2.checks === 1, `FZ4-e 解冻当拍即评估（checks ${saved2.checks}——复活可评）`);
    ok(out.fired === 1 && saved2.state === "fired", "FZ4-f 事实成立（卡 submitted）→ 解冻即 fire（规则复活）");
  }

  console.log("FZ-5 跨组正交＋推导不出 fail-open");
  {
    const fx = mkFz();
    fx.groups["pg-x"] = { status: "active" };
    fx.groups["pg-y"] = { status: "active" };
    fx.svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "tx", body: "b", createdBy: "fz", gid: "pg-x", triggerAfterMs: 0, expiresInMs: 900_000 });
    fx.svc.arm({ predicate: { kind: "session_status", status: "ERROR" }, title: "ty", body: "b", createdBy: "fz", gid: "pg-y", triggerAfterMs: 0, expiresInMs: 900_000 });
    const orphan = { ...newWakeupRule({ predicate: { kind: "notification_pending", minCount: 5 }, title: "to", body: "b", createdBy: "free" }, fx.getNow()) }; // 无 gid 且推导不出
    saveWakeupRules(fx.DATA, [...loadWakeupRules(fx.DATA), orphan]);
    fx.groups["pg-x"] = { status: "parked" }; // 建规后翻挂起（真实序：park 边冻结）
    const out = await fx.svc.tick();
    const saved = loadWakeupRules(fx.DATA);
    const rx = saved.find((r) => r.title === "tx")!;
    const ry = saved.find((r) => r.title === "ty")!;
    const ro = saved.find((r) => r.id === orphan.id)!;
    ok(rx.frozenAt !== undefined && rx.state === "armed" && rx.checks === 0, "FZ5-a 挂起组规则冻结（pg-x）");
    ok(ry.frozenAt === undefined && ry.state === "fired", "FZ5-b 在办组规则照评照 fire（pg-y 不陪葬）");
    ok(ro.frozenAt === undefined && ro.checks === 1, `FZ5-c 推导不出 fail-open：不冻照评（checks=${ro.checks}——宁可多一声兜底）`);
    ok(out.fired === 1, `FZ5-d 本拍 fire 计数仅 pg-y（实得 ${out.fired}——pg-x 冻结不在内；orphan 事实未达照 wait）`);
  }

  console.log("FZ-6 内核集成（projects.setGroupStatus 状态转移边真钩子——park 冻结/arm 拒/revive 补偿）");
  {
    const fzDirs: string[] = [];
    const prev = { ...process.env } as Record<string, string | undefined>;
    const DATA = mkdtempSync(join(tmpdir(), "ccr-s4-k-data-"));
    const ORG = mkdtempSync(join(tmpdir(), "ccr-s4-k-org-"));
    const ANCHOR = mkdtempSync(join(tmpdir(), "ccr-s4-k-anchor-"));
    fzDirs.push(DATA, ORG, ANCHOR);
    process.env.CCR_STORAGE_READ_MODE = "json";
    process.env.CCR_ORG_DIR = ORG;
    process.env.CCR_DATA_DIR = DATA;
    process.env.CCR_CONFIG_FILE = join(mkdtempSync(join(tmpdir(), "ccr-s4-k-cfg-")), "config.json");
    process.env.CCR_NO_TITLE_GEN = "1";
    delete process.env.CCR_CWD;
    setLightConfirmTrusted(true);
    let clock = Date.now();
    const reports: string[] = [];
    const svc = new WakeupService({
      dataDir: DATA,
      push: async () => ({ delivered: true }),
      facts: () => ({ sessions: [], boardEntries: [], boardGroups: [], notificationPending: 0 }),
      now: () => clock,
      report: (l) => reports.push(l),
      groupStatus: (gid) => {
        const g = findGroup(gid);
        return g ? { status: g.status, frozenSince: g.parked_at ?? g.archived_at } : undefined;
      },
      deriveGid: () => undefined, // 内核用例全走显式 gid（推导面 FZ-4 已锁）
    });
    setWakeupService(svc); // 内核钩子经单例取用——真装配路径
    try {
      const cg = createGroup({ name: "S4 内核组", anchor_dir: ANCHOR, tier: "正经立项" });
      ok(cg.ok, "FZ6-a 前置：建组成功");
      const gid = cg.ok ? cg.group.id : "";
      setGroupStatus(gid, "active");
      const r = svc.arm({ predicate: { kind: "board_entry_status", status: "submitted", entryId: "t-k000001" }, title: "内核期望", body: "b", createdBy: "fz-k", gid, expiresInMs: 900_000 });
      const E0 = r.expiresAt!;
      clock = clock + 1_000;
      const pr = setGroupStatus(gid, "parked");
      if (!pr.ok) throw new Error(pr.error);
      ok(pr.group.status === "parked", "FZ6-b 组挂起转移成功");
      const parkedAt = pr.group.parked_at!; // 内核冻结锚＝组真挂起时刻（Date.now 落 projects.json——生产两钟同源；测试假钟与真钟的偏差不入断言）
      const s1 = loadWakeupRules(DATA).find((x) => x.id === r.id)!;
      ok(s1.frozenAt === parkedAt, `FZ6-c 内核钩子冻结（frozenAt=组 parked_at ${parkedAt}，实得 ${s1.frozenAt}）`);
      let threw = "";
      try { svc.arm({ predicate: { kind: "board_entry_status", status: "submitted", entryId: "t-k000002" }, title: "t2", body: "b", createdBy: "fz-k", gid }); }
      catch (e) { threw = e instanceof Error ? e.message : String(e); }
      ok(/组挂起中/.test(threw), `FZ6-d 挂起期 arm 拒（探针读真 projects.json）（实得「${threw.slice(0, 36)}」）`);
      const PARK = 3_600_000; // 挂起 1h（服务假钟对齐 parkedAt 起算——消除时钟源偏差）
      clock = parkedAt + PARK;
      const rv = setGroupStatus(gid, "active");
      if (!rv.ok) throw new Error(rv.error);
      ok(rv.group.status === "active", "FZ6-e 组恢复转移成功");
      const s2 = loadWakeupRules(DATA).find((x) => x.id === r.id)!;
      ok(s2.frozenAt === undefined && s2.expiresAt === E0 + PARK && s2.frozenAccumMs === PARK, `FZ6-f 内核钩子解冻＋墙钟补偿（expiresAt 平移 ${PARK}ms，frozenAccumMs=${s2.frozenAccumMs}）`);
      ok(s2.state === "armed", "FZ6-g 恢复后规则 armed（期望账原样解冻——M3 验收口径）");
      ok(reports.some((l) => l.includes("FROZEN")) && reports.some((l) => l.includes("THAWED")), "FZ6-h 冻结/解冻报告行落账（wakeup-report 可观测）");
    } finally {
      setWakeupService(null as unknown as WakeupService); // 单例复位（不污染后续用例）
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      for (const d of fzDirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 尽力而为 */ } }
    }
  }
  console.log("FZ-7 park 全链交互（orgCommand 序：先收口派单期望→后冻结——口径收窄锁行为，S4 反方 P1-1/P2-3）");
  {
    const fx = mkG();
    try {
      let clock = Date.now();
      const svc = new WakeupService({
        dataDir: fx.DATA,
        push: async () => ({ delivered: true }),
        facts: () => ({ sessions: [], boardEntries: [], boardGroups: [], notificationPending: 0 }),
        now: () => clock,
        report: () => {},
        groupStatus: (gid) => { const g = findGroup(gid); return g ? { status: g.status, frozenSince: g.parked_at ?? g.archived_at } : undefined; },
        deriveGid: (rule) => {
          const p = rule.predicate;
          if (p.kind === "children_done") return p.boardId;
          if (p.kind === "board_entry_status") {
            const key = p.entryId ?? p.textIncludes;
            if (!key) return undefined;
            for (const b of listBoards() ?? []) { for (const e of b.entries ?? []) { if (String(e.id ?? "") === key) return String(b.gid ?? "") || undefined; } }
          }
          return undefined;
        },
      });
      setWakeupService(svc);
      fx.ensureLeaderIdx();
      fx.dispatch("FZ7 派单期望任务");
      const expRule = loadWakeupRules(fx.DATA).find((r) => r.createdBy === EXPECT_RULE_CREATED_BY);
      ok(!!expRule && expRule!.gid === fx.gid, `FZ7-a 派单期望规则带组籍（S4 形状——arm-on-dispatch gid 补全实链；gid=${expRule?.gid}）`);
      const cw = svc.arm({ predicate: { kind: "children_done", boardId: fx.gid }, title: "FZ7 组守望", body: "b", createdBy: "fz7", gid: fx.gid, expiresInMs: 900_000 });
      ok(cw.state === "armed" && cw.gid === fx.gid, "FZ7-b 前置：组守望规则 armed（带 gid——冻结面实际覆盖类）");
      // orgCommand park 全链序复刻（session-manager:8701-8702）：先收成员（在途单
      // failed 收口→cancelExpectationRule 终局派单期望）再进状态机内核（冻结钩子）
      (fx.mgr as unknown as { parkGroupMembers(g: string): void }).parkGroupMembers(fx.gid);
      const pr = setGroupStatus(fx.gid, "parked");
      if (!pr.ok) throw new Error(pr.error);
      ok(pr.group.status === "parked", "FZ7-c 组挂起转移成功（全链序）");
      const parkedAt = pr.group.parked_at!;
      const s1 = loadWakeupRules(fx.DATA);
      const e1 = s1.find((r) => r.id === expRule!.id)!;
      const c1 = s1.find((r) => r.id === cw.id)!;
      ok(e1.state === "expired" && e1.firedReason === undefined && e1.frozenAt === undefined, `FZ7-d 派单期望＝收口终局（cancel 语义非冻结——挂起=收口不是暂停，死单期望冻结到 revive 只会放兜底噪声；state=${e1.state}）`);
      ok(c1.state === "armed" && c1.frozenAt === parkedAt, `FZ7-e 组守望规则＝冻结存活（frozenAt=组挂起时刻 ${c1.frozenAt}）`);
      clock = parkedAt + 3_600_000;
      const rv = setGroupStatus(fx.gid, "active");
      if (!rv.ok) throw new Error(rv.error);
      ok(rv.group.status === "active", "FZ7-f 组恢复（全链序）");
      const c2 = loadWakeupRules(fx.DATA).find((r) => r.id === cw.id)!;
      ok(c2.frozenAt === undefined && c2.frozenAccumMs === 3_600_000 && c2.expiresAt === cw.expiresAt! + 3_600_000, `FZ7-g 组守望解冻＋墙钟补偿（frozenAccumMs=${c2.frozenAccumMs}——冻结面类的复活链实锁）`);
      ok(loadWakeupRules(fx.DATA).find((r) => r.id === expRule!.id)!.state === "expired", "FZ7-h 派单期望不随 revive 复活（收口即终局——重派建新规则）");
    } finally {
      setWakeupService(null as unknown as WakeupService);
      fx.cleanup();
    }
  }

  console.log("FZ-8 C-1 回归（r-fix）：archive 边冻结锚新鲜度——park→revive→park→revive→archive→revive 全合法链");
  {
    // 真内核链（FZ-6 配方）：真 setGroupStatus＋真 WakeupService（服务假钟受控，组
    // 时间戳走真钟）。断言全走精确等值：锚=本边时间戳、补偿总量=各段冻结真值——
    // 旧「parked_at ?? archived_at」锚在 park→revive→archive 后取复活边未清的旧
    // parked_at（早于 archived_at），FZ8-c/FZ8-d 双断言即红（review-v8m3s4-c §三 C-1
    // 动态实证过补偿 600,004ms vs 真实冻结毫秒级）。真钟 busy-wait 保证 archived_at
    // 严格晚于 parked_at（真实时序构造，非 backdate 手法）。
    const c1Dirs: string[] = [];
    const c1Prev = { ...process.env } as Record<string, string | undefined>;
    const DATA = mkdtempSync(join(tmpdir(), "ccr-s4-c1-data-"));
    const ORG = mkdtempSync(join(tmpdir(), "ccr-s4-c1-org-"));
    const ANCHOR = mkdtempSync(join(tmpdir(), "ccr-s4-c1-anchor-"));
    c1Dirs.push(DATA, ORG, ANCHOR);
    process.env.CCR_STORAGE_READ_MODE = "json";
    process.env.CCR_ORG_DIR = ORG;
    process.env.CCR_DATA_DIR = DATA;
    process.env.CCR_CONFIG_FILE = join(mkdtempSync(join(tmpdir(), "ccr-s4-c1-cfg-")), "config.json");
    process.env.CCR_NO_TITLE_GEN = "1";
    delete process.env.CCR_CWD;
    setLightConfirmTrusted(true);
    let clock = Date.now();
    const svc = new WakeupService({
      dataDir: DATA,
      push: async () => ({ delivered: true }),
      facts: () => ({ sessions: [], boardEntries: [], boardGroups: [], notificationPending: 0 }),
      now: () => clock,
      report: () => {},
      groupStatus: (gid) => { const g = findGroup(gid); return g ? { status: g.status, frozenSince: g.status === "parked" ? g.parked_at : g.archived_at } : undefined; }, // r-fix C-1：探针同式（锚按状态取值）
      deriveGid: () => undefined,
    });
    setWakeupService(svc); // 内核钩子经单例取用——真装配路径（同 FZ-6）
    try {
      const cg = createGroup({ name: "C-1 回归组", anchor_dir: ANCHOR, tier: "正经立项" });
      if (!cg.ok) throw new Error(cg.error);
      const gid = cg.ok ? cg.group.id : "";
      setGroupStatus(gid, "active");
      const r = svc.arm({ predicate: { kind: "children_done", boardId: gid }, title: "C1 守望", body: "b", createdBy: "fz8", gid, expiresInMs: 86_400_000 });
      // ① park#1 → 锚=本边 parked_at（基线行为不变）
      const pr1 = setGroupStatus(gid, "parked"); if (!pr1.ok) throw new Error(pr1.error);
      const p1 = pr1.group.parked_at!;
      ok(loadWakeupRules(DATA).find((x) => x.id === r.id)!.frozenAt === p1, "FZ8-a park#1 边锚=本边 parked_at（基线）");
      // ② revive#1（假钟=p1+2s → 补偿恰 2s）＋park#2（parked_at 刷新）＋revive#2（假钟=p2+1s → 补偿恰 1s）
      clock = p1 + 2_000;
      if (!setGroupStatus(gid, "active").ok) throw new Error("revive#1 失败");
      const pr2 = setGroupStatus(gid, "parked"); if (!pr2.ok) throw new Error(pr2.error);
      const p2 = pr2.group.parked_at!;
      clock = p2 + 1_000;
      if (!setGroupStatus(gid, "active").ok) throw new Error("revive#2 失败");
      ok(loadWakeupRules(DATA).find((x) => x.id === r.id)!.frozenAccumMs === 3_000, "FZ8-b 前置：两段补偿恰 2s+1s（假钟受控——旧 parked_at 已历两次 revive 仍留档）");
      // ③ 真钟跨毫秒后 archive —— 保证 archived_at > 旧 parked_at（旧锚取 p2 即偏早）
      while (Date.now() <= p2) { /* 真钟推进 ≥1ms（真实时序构造，非 backdate） */ }
      const ar = setGroupStatus(gid, "archived"); if (!ar.ok) throw new Error(ar.error);
      const A = ar.group.archived_at!;
      const s4 = loadWakeupRules(DATA).find((x) => x.id === r.id)!;
      ok(A > p2, `FZ8-c 前置：archived_at(${A}) 严格晚于旧 parked_at(${p2})——锚可分辨`);
      ok(s4.frozenAt === A, `FZ8-d **C-1 主断言**：archive 边锚=新 archived_at（实得 ${s4.frozenAt}；旧「??」链会取旧 parked_at=${p2}——偏早即红）`);
      // ④ revive from archived（archived:["active"] 合法复活边；假钟=A+1h → 补偿恰 1h）
      clock = A + 3_600_000;
      const rv = setGroupStatus(gid, "active"); if (!rv.ok) throw new Error(rv.error);
      const s5 = loadWakeupRules(DATA).find((x) => x.id === r.id)!;
      ok(s5.frozenAt === undefined && s5.frozenAccumMs === 2_000 + 1_000 + 3_600_000, `FZ8-e 补偿总量=各段冻结真值 2s+1s+1h=${2_000 + 1_000 + 3_600_000}（实得 ${s5.frozenAccumMs}——旧锚会多出 A−p2=${A - p2}ms：park 段双计＋active 间隙，即红）`);
      ok(s5.state === "armed", "FZ8-f 复活后规则 armed（原样解冻语义保持——r-fix 零行为变更面）");
    } finally {
      setWakeupService(null as unknown as WakeupService);
      for (const [k, v] of Object.entries(c1Prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      for (const d of c1Dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 尽力而为 */ } }
    }
  }
}
await fzMain();

// ===== S2 组（v8-M3，t-ff4962f5）：timer＋quota_recovered 谓词＋executor 放行腿＋plan 命令 =====
async function s2Main() {
  const EMPTY_FACTS: WakeupFacts = { sessions: [], boardEntries: [], boardGroups: [], notificationPending: 0 };
  const quotaFacts = (pct5h: number | null): WakeupFacts => ({ ...EMPTY_FACTS, quota: { pct5h } });
  const mkRule = (predicate: WakeupPredicate) => newWakeupRule({ predicate, title: "S2", body: "b", createdBy: "s2" });
  const localMs = (h: number, mi = 0) => new Date(2026, 5, 15, h, mi, 0, 0).getTime();

  console.log("S2 谓词面（timer＋quota_recovered——evaluateWakeup 纯函数）");
  {
    const now = Date.now();
    ok(evaluateWakeup({ ...mkRule({ kind: "timer", at: now - 1_000 }) }, EMPTY_FACTS, now).action === "fire", "S2P-1 timer at 过去→fire");
    ok(evaluateWakeup({ ...mkRule({ kind: "timer", at: now + 60_000 }) }, EMPTY_FACTS, now).action === "wait", "S2P-2 timer at 未来→wait");
    ok(evaluateWakeup({ ...mkRule({ kind: "quota_recovered", maxPct: 60 }) }, quotaFacts(null), now).action === "wait", "S2Q-1 quota pct5h=null 恒 false（探针缺席/取数失败——fail-open 宁可漏）");
    ok(evaluateWakeup({ ...mkRule({ kind: "quota_recovered", maxPct: 60 }) }, quotaFacts(55), now).action === "fire", "S2Q-2 pct5h≤maxPct→fire（有值即真——链路锚②）");
    ok(evaluateWakeup({ ...mkRule({ kind: "quota_recovered", maxPct: 60 }) }, quotaFacts(61), now).action === "wait", "S2Q-3 pct5h>maxPct→wait");
    ok(evaluateWakeup({ ...mkRule({ kind: "quota_recovered", maxPct: 60, window: { fromHour: 22, toHour: 8 } }) }, quotaFacts(50), localMs(23, 30)).action === "fire", "S2Q-4 跨午夜窗 22→8：23:30 在窗内→fire");
    ok(evaluateWakeup({ ...mkRule({ kind: "quota_recovered", maxPct: 60, window: { fromHour: 22, toHour: 8 } }) }, quotaFacts(50), localMs(12)).action === "wait", "S2Q-5 跨午夜窗 22→8：正午 12 点窗外→wait（白天备料不放行）");
    ok(evaluateWakeup({ ...mkRule({ kind: "quota_recovered", maxPct: 60 }) }, quotaFacts(50), localMs(12)).action === "fire", "S2Q-6 window 缺席恒真（正午也真——窗策略缺省在 plan 命令层，谓词层正交）");
    ok(evaluateWakeup({ ...mkRule({ kind: "quota_recovered", maxPct: 60, window: { fromHour: 8, toHour: 22 } }) }, quotaFacts(50), localMs(9)).action === "fire", "S2Q-7 顺向窗 8-22：9 点在窗内→fire（含跨午夜外另一形态）");
    // anchor-winedge（DEV-177，#279 审查 P2-1）：谓词窗判定式 to 端边界锚——S2Q-4 的
    // 23:30 是深窗内形，全组此前无 to 端锚（判定式 to 端改闭 h<=to 全组不红）。
    ok(evaluateWakeup({ ...mkRule({ kind: "quota_recovered", maxPct: 60, window: { fromHour: 22, toHour: 8 } }) }, quotaFacts(50), localMs(8, 5)).action === "wait", "S2Q-8 跨午夜窗 22→8：08:05＝to 端外沿→wait（半开 to 不含——8 时不在 [22,24)∪[0,8)，pct 达标窗不进不放行）");
    // anchor-fromedge（DEV-185，#282 审查遗留同族）：谓词窗判定式 from 端边界正向锚——S2Q-4 的
    // 23:30 是深窗内形（from 端改排他 h>from 对 23 时仍窗内→全组不红），跨午夜形 from 端含入侧
    // 此前零正向锚（to 端外沿锚是 S2Q-8）。22:05 恰落 from 端内沿：22 时在 [22,24)∪[0,8)。
    ok(evaluateWakeup({ ...mkRule({ kind: "quota_recovered", maxPct: 60, window: { fromHour: 22, toHour: 8 } }) }, quotaFacts(50), localMs(22, 5)).action === "fire", "S2Q-9 跨午夜窗 22-8：22:05＝from 端内沿→fire（半开 from 含入——判定式 from 端改排他则本锚红）");
    // anchor-fromedge（DEV-185）：非跨午夜分支 to 端边界锚——S2Q-7 的 9 时是深窗内形，F2c/F4A
    // 执行器侧又全用跨午夜形（22-8），非 crossing 分支 to 端两侧全仓零锚。顺向窗 8-22 × 22:05
    // 恰落 to 端外沿：22 时不在 [8,22)。
    ok(evaluateWakeup({ ...mkRule({ kind: "quota_recovered", maxPct: 60, window: { fromHour: 8, toHour: 22 } }) }, quotaFacts(50), localMs(22, 5)).action === "wait", "S2Q-10 顺向窗 8-22：22:05＝to 端外沿→wait（非跨午夜分支 to 端不含——该端改闭则本锚红）");
  }

  console.log("S2 arm 互斥闸（timer×triggerAfterMs）");
  {
    const DATA = mkdtempSync(join(tmpdir(), "ccr-s2-arm-"));
    const svc = new WakeupService({ dataDir: DATA, push: async () => ({ delivered: true }), facts: () => EMPTY_FACTS });
    let armErr = "";
    try { svc.arm({ predicate: { kind: "timer", at: Date.now() + 60_000 }, triggerAfterMs: 5_000, title: "t", body: "b", createdBy: "s2" }); }
    catch (e) { armErr = e instanceof Error ? e.message : String(e); }
    ok(armErr.includes("互斥"), `S2P-3 timer+triggerAfterMs arm 拒（at 本身即时刻——误配反压合法触发）（实得「${armErr.slice(0, 30)}」）`);
    rmSync(DATA, { recursive: true, force: true });
    // HTTP 面（v8-M3-S2）：rule_action 键（顶层 action=路由字段，撞名教训在闸注释）＋
    // timer×triggerAfterMs HTTP 早拒。
    const hOk = armWakeupFromHttp({ action: "arm", title: "t", body: "b", predicate: { kind: "timer", at: Date.now() + 3_600_000 }, rule_action: { kind: "queue-release", batch: "b1", window: { fromHour: 22, toHour: 8 } } });
    ok(hOk.ok && hOk.rule?.action?.kind === "queue-release" && hOk.rule.action.batch === "b1" && hOk.rule.action.window?.fromHour === 22, "S2H-1 HTTP rule_action 合法透传（路由 action 与规则动作撞名分离）");
    ok(!armWakeupFromHttp({ action: "arm", title: "t", body: "b", predicate: { kind: "timer", at: Date.now() + 3_600_000 }, triggerAfterMs: 5_000 }).ok, "S2H-2 HTTP timer×triggerAfterMs 早拒（service.arm 同闸双保险）");
    ok(!armWakeupFromHttp({ action: "arm", title: "t", body: "b", predicate: { kind: "quota_recovered", maxPct: 60, window: { fromHour: 9, toHour: 9 } } }).ok, "S2H-3 HTTP quota window from==to 空窗拒");
  }

  console.log("S2 executor 放行腿（tick 内 dirty-save 后执行——P2-1 序）");
  {
    const DATA = mkdtempSync(join(tmpdir(), "ccr-s2-exec-"));
    let calls = 0;
    const svc = new WakeupService({
      dataDir: DATA, push: async () => ({ delivered: true }), facts: () => EMPTY_FACTS,
      executor: (rule) => { calls++; void rule; },
    });
    svc.arm({ predicate: { kind: "timer", at: Date.now() - 1_000 }, action: { kind: "queue-release", batch: "b1" }, title: "t1", body: "b", createdBy: "s2" });
    await svc.tick();
    ok(calls === 1, `S2EX-1 action 规则 fire→executor 恰调一次（实得 ${calls}）`);
    ok(loadWakeupRules(DATA).find((r) => r.action)?.state === "fired", "S2EX-1b action 规则终态 fired 落盘");
    svc.arm({ predicate: { kind: "timer", at: Date.now() - 1_000 }, title: "t2", body: "b", createdBy: "s2" }); // 无 action
    await svc.tick();
    ok(calls === 1, `S2EX-2 无 action 规则 fire→executor 不调（计数仍 1，实得 ${calls}）`);
    // EX-3：executor 抛错→tick 不炸＋执行时刻规则已 fired 落盘（P2-1：executor 在 save 后）
    const DATA2 = mkdtempSync(join(tmpdir(), "ccr-s2-exec2-"));
    let sawState = "";
    const svc2 = new WakeupService({
      dataDir: DATA2, push: async () => ({ delivered: true }), facts: () => EMPTY_FACTS,
      executor: () => { sawState = String(loadWakeupRules(DATA2).find((r) => r.action)?.state ?? "?"); throw new Error("executor 炸了（演练）"); },
    });
    svc2.arm({ predicate: { kind: "timer", at: Date.now() - 1_000 }, action: { kind: "queue-release" }, title: "t3", body: "b", createdBy: "s2" });
    const t3 = await svc2.tick(); // 不炸即过
    ok(sawState === "fired", `S2EX-3a executor 被调时规则已 fired 落盘（P2-1 序——实得 ${sawState}）`);
    ok(t3.fired === 1 && loadWakeupRules(DATA2).find((r) => r.action)?.state === "fired", "S2EX-3b executor 抛错→tick 不炸＋fired 态保持");
    rmSync(DATA, { recursive: true, force: true });
    rmSync(DATA2, { recursive: true, force: true });
  }

  console.log("S2 plan 命令面（orgAction plan-queue plan sub——真 SessionManager 装配链）");
  {
    const fx = mkG();
    try {
      const svc = new WakeupService({
        dataDir: fx.DATA, push: async () => ({ delivered: true }),
        facts: () => EMPTY_FACTS, report: () => {},
        groupStatus: (gid) => { const g = findGroup(gid); return g ? { status: g.status, frozenSince: g.status === "parked" ? g.parked_at : g.archived_at } : undefined; },
        deriveGid: () => undefined,
      });
      setWakeupService(svc);
      // PC-1：--cron 形状（at=nextRunAt＋action.cron/batch/window＋expiresAt=at+2h 缺省宽限）
      const r1 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "30 0 * * *", batch: "夜测" }) as { ok: boolean; data?: { rule_id: string; at: number }; error?: string };
      ok(r1.ok, `S2PC-1a plan --cron 过（${r1.ok ? "" : r1.error}）`);
      const rule1 = loadWakeupRules(fx.DATA).find((r) => r.id === (r1 as { data: { rule_id: string } }).data?.rule_id);
      const expAt = nextRunAt("30 0 * * *", Date.now());
      // A-P3（r-fix）：orgAction 内部与断言处两次 Date.now() 各自取时——跨分钟边界时 at 差
      // 60s 偶发红；放宽 ±60s 容差（1d 锚 rule 自身 at 精确断言——宽限是 at 的确定函数）。
      const rule1At = rule1?.predicate.kind === "timer" ? rule1.predicate.at : NaN;
      ok(!!rule1 && rule1.predicate.kind === "timer" && Math.abs(rule1At - expAt) <= 60_000, `S2PC-1b predicate=timer(at=nextRunAt 下一窗；±60s 取时容差——实得 Δ=${Math.abs(rule1At - expAt)}ms)`);
      ok(!!rule1?.action && rule1.action.kind === "queue-release" && rule1.action.cron === "30 0 * * *" && rule1.action.batch === "夜测", "S2PC-1c action 载荷落位（cron/batch）");
      ok(!!rule1?.action?.window && rule1.action.window.fromHour === 22 && rule1.action.window.toHour === 8, "S2PC-3 --window 缺省 22-8 落位（夜间窗纪律——编排层缺省）");
      ok(!!rule1 && rule1.predicate.kind === "timer" && rule1.expiresAt === rule1.predicate.at + 2 * 3_600_000, `S2PC-1d expiresAt=at+2h 缺省宽限（锚 rule 自身 at——取时容差随 1b）`);
      // PC-2：--quota 形状（谓词窗+执行器窗双层＋triggerAfterMs 防抖缺省 10min）
      const r2 = fx.mgr.orgAction("plan-queue", { sub: "plan", quota: 60, batch: "额度批" }) as { ok: boolean; data?: { rule_id: string }; error?: string };
      ok(r2.ok, `S2PC-2a plan --quota 过（${r2.ok ? "" : r2.error}）`);
      const rule2 = loadWakeupRules(fx.DATA).find((r) => r.id === r2.data?.rule_id);
      ok(rule2?.predicate.kind === "quota_recovered" && rule2.predicate.maxPct === 60 && rule2.predicate.window?.fromHour === 22 && rule2.predicate.window?.toHour === 8, "S2PC-2b predicate=quota_recovered(60, 窗 22-8)——双层保证其一");
      ok(rule2?.action?.window?.fromHour === 22 && rule2?.action?.window?.toHour === 8, "S2PC-2c action.window 同窗——双层保证其二（执行器窗闸）");
      ok(rule2?.triggerAfterMs === 10 * 60_000, `S2PC-2d triggerAfterMs 防抖缺省 10min（实得 ${rule2?.triggerAfterMs}）`);
      ok(!!rule2?.expiresAt && rule2.expiresAt > Date.now() + 6 * 24 * 3_600_000, "S2PC-2e expiresAt 缺省 7 天兜底");
      // RR-1（CLI 卫生二批 t-e68257f0）：quota 形去重态响应披露——并链阈值不一致形 hint 明示
      // 「计划已在链上（现行阈值 X/防抖 Yms…改阈值先撤旧链再重建）」（对照链头真值——cron 形
      // :9417 同款口径）；一致形维持原 hint 零变化（对照断言）。
      const r2b = fx.mgr.orgAction("plan-queue", { sub: "plan", quota: 50, batch: "额度批" }) as { ok: boolean; data?: { hint?: string } };
      ok(r2b.ok && !!r2b.data?.hint?.includes("计划已在链上（现行阈值 60/防抖 600000ms——与本次请求 50/600000ms 不一致，并链按旧值执行；改阈值先撤旧链再重建"), `S2PC-2f 并链阈值不一致形 hint 披露链头真值（${(r2b.data?.hint ?? "").slice(0, 44)}…）`);
      const r2c = fx.mgr.orgAction("plan-queue", { sub: "plan", quota: 60, batch: "额度批" }) as { ok: boolean; data?: { hint?: string } };
      ok(r2c.ok && !!r2c.data?.hint?.includes("额度恢复触发（triggerAfterMs=600000ms 防自反"), `S2PC-2g 并链一致形 hint 零变化（${(r2c.data?.hint ?? "").slice(0, 36)}…）`);
      ok(loadWakeupRules(fx.DATA).filter((r) => r.chainKey === "plan-quota:额度批").length === 1, "S2PC-2h 并链不重复建规则（盘上仍 1 条——披露面只改 hint 不改 arm 语义）");
      // RR-3（wq-hygiene3）：同批异写 cron 双链披露——`0 22-8 * * *` 与 `0 22-23,0-7 * * *`
      // 语义同集（wrap 段 22-8＝{22,23,0..7}＝闭段并集）而键按字面拼接比对不去重；披露形：
      // 键生成面零变化（arm 照旧建新链——磁盘如实双链），响应 hint 披露现行链键原文＋双链风险。
      const rc1 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "0 22-8 * * *", batch: "同义批" }) as { ok: boolean; data?: { hint?: string }; error?: string };
      ok(rc1.ok, `S2PC-RR3a plan 首形（0 22-8）过（${rc1.ok ? "" : rc1.error}）`);
      const rc2 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "0 22-23,0-7 * * *", batch: "同义批" }) as { ok: boolean; data?: { hint?: string }; error?: string };
      ok(rc2.ok && !!rc2.data?.hint?.includes("同批异写 cron 链并行：现行链键 plan-cron:同义批:0 22-8 * * *"), `S2PC-RR3b 同义异写重 plan 响应披露现行链键原文（实得 hint=${(rc2.data?.hint ?? JSON.stringify(rc2.error)).slice(0, 60)}…）`);
      ok(!!rc2.data?.hint?.includes("双链双放行"), "S2PC-RR3c 披露含双链风险提示（同义异写不去重＝双链双放行；先撤旧链再重建）");
      ok(loadWakeupRules(fx.DATA).filter((r) => (r.chainKey ?? "").startsWith("plan-cron:同义批:")).length === 2, "S2PC-RR3d 盘上如实双链（披露面只改 hint 不改 arm 语义——键生成面零变化）");
      const rc3 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "0 22-8 * * *", batch: "同义批" }) as { ok: boolean; data?: { hint?: string }; error?: string };
      ok(rc3.ok && !!rc3.data?.hint?.includes("现行链键 plan-cron:同义批:0 22-23,0-7 * * *"), "S2PC-RR3e 同字面重 plan（去重态）也披露并行异写链（对照面双向——两侧互见）");
      const rd1 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "0 23 * * *", batch: "独批" }) as { ok: boolean; data?: { hint?: string }; error?: string };
      const rd2 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "0 23 * * *", batch: "独批" }) as { ok: boolean; data?: { hint?: string }; error?: string };
      ok(rd1.ok && rd2.ok && !rd2.data?.hint?.includes("同批异写"), `S2PC-RR3f 一致形（唯一链）重 plan hint 零变化——无异写披露（实得=${(rd2.data?.hint ?? JSON.stringify(rd2.error)).slice(0, 30)}…）`);
      // RR-2（wq-hygiene3）：chainKey 160 帽切片比对——plan 层长载荷可构造 >160 键，修前
      // 比对侧用原串、存侧切片→同链永不去重双链；两侧同帽后命中。
      // plan-gate（DEV-176，池件①）：#280 互审 P2-1 探针（150 字批名＋两异 cron 静默并链）
      // 的根治=batch 长度闸（≤64）前置拒绝——该形不可构造，探针改验证闸拒绝路径；RR-2 的
      // 切片域去重覆盖改由合法形承载：64 字批名（闸内边界）＋长 cron（minute 显式列表）
      // 构造 >160 键，修前比对原串 vs 存侧切片同样失配。
      const longBatch = "帽".repeat(150); // P2-1 探针原形：键=10+150+1+9=170 字>160
      const rg0 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "*/5 * * * *", batch: longBatch }) as { ok: boolean; error?: string };
      ok(!rg0.ok && !!rg0.error?.includes("--batch 过长"), `S2PC-RR2a0 P2-1 探针形（150 字批名）被 batch 闸前置拒（${rg0.error?.slice(0, 44)}）`);
      ok(!loadWakeupRules(fx.DATA).some((r) => (r.chainKey ?? "").startsWith("plan-cron:帽")), "S2PC-RR2a1 拒先于 arm——盘上零规则（跨 cron 并链形不可构造）");
      const rr2Batch = "帽".repeat(64); // 闸内边界：前缀 plan-cron:+64+:=75 字
      const rr2Min = Array.from({ length: 45 }, (_, i) => i).join(","); // 0-44 显式列表=124 字（minute 词表合法形）
      const rr2Cron = `${rr2Min} 22 * * *`; // 124+1+2+6=133 字；键=10+64+1+133=208 字>160
      const rb1 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: rr2Cron, batch: rr2Batch }) as { ok: boolean; data?: { rule_id: string }; error?: string };
      ok(rb1.ok, `S2PC-RR2a plan 合法长键（批 64＋cron 133＝键 208 字）过（${rb1.ok ? "" : rb1.error}）`);
      const rb2 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: rr2Cron, batch: rr2Batch }) as { ok: boolean; data?: { rule_id: string }; error?: string };
      ok(rb2.ok && rb2.data?.rule_id === rb1.data?.rule_id, `S2PC-RR2b 重 plan 命中同链头（rule_id 同——修前比对原串 vs 存侧切片失配→双链；实得 ${rb1.data?.rule_id} vs ${rb2.data?.rule_id}）`);
      ok(loadWakeupRules(fx.DATA).filter((r) => r.chainKey === `plan-cron:${rr2Batch}:${rr2Cron}`.slice(0, 160)).length === 1, "S2PC-RR2c 盘上同链仅 1 规则（存侧 160 帽切片＝比对侧同切片——去重位闭合）");
      // F11（wq-hygiene3）：--expires-hours 整数闸——CLI 物化面 py int() 已拒小数，服务面
      //（orgAction/HTTP 直调）修前 Number() 只验有限/范围：2.5 直通 2.5h 宽限，与「须为
      // 整数」报错文案自相矛盾；补 Number.isInteger 两面同口径。
      const fe1 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "30 1 * * *", batch: "宽限批", expires_hours: 2.5 }) as { ok: boolean; error?: string };
      ok(!fe1.ok && !!fe1.error?.includes("整数"), `S2PC-F11a expires_hours=2.5 服务面拒（${fe1.error?.slice(0, 30)}）`);
      const fe2 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "30 1 * * *", batch: "宽限批", expires_hours: 3 }) as { ok: boolean; data?: { rule_id: string }; error?: string };
      ok(fe2.ok, `S2PC-F11b expires_hours=3 整数对照过（${fe2.ok ? "" : fe2.error}）`);
      const feRule = loadWakeupRules(fx.DATA).find((r) => r.id === (fe2 as { data: { rule_id: string } }).data?.rule_id);
      ok(!!feRule && feRule.predicate.kind === "timer" && feRule.expiresAt === feRule.predicate.at + 3 * 3_600_000, "S2PC-F11c 整数宽限 3h 落位（expiresAt=at+3h——锚 rule 自身 at）");
      // F11b（plan-gate，DEV-176，#280 互审 P3-2）：typeof 数值闸——Number(true)=1 类型穿透：
      // 修前 expires_hours:true（JSON 布尔）→ Number() 强转 1 → 整数+范围闸全过落 1h 假宽限；
      // 字符串 "3" 同穿（CLI 物化面 py int() 已转数值，此处拒手搓 HTTP/WS 直调形）。
      const fe3 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "30 1 * * *", batch: "宽限批", expires_hours: true }) as { ok: boolean; error?: string };
      ok(!fe3.ok && !!fe3.error?.includes("typeof boolean"), `S2PC-F11d expires_hours=true 拒（Number(true)=1 穿透——${fe3.error?.slice(0, 36)}）`);
      const fe4 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "30 1 * * *", batch: "宽限批", expires_hours: "3" }) as { ok: boolean; error?: string };
      ok(!fe4.ok && !!fe4.error?.includes("typeof string"), `S2PC-F11e expires_hours="3" 字符串拒（数值面严格同 F6 口径——${fe4.error?.slice(0, 36)}）`);
      // plan-gate（DEV-176，池件①）：batch 长度闸边界——65 字拒（具名指认参数与实长）/
      // 64 字过（边界内不截断）；cron 与 quota 两形共用同闸（闸位在分支前）。
      const gb1 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "*/5 * * * *", batch: "批".repeat(65) }) as { ok: boolean; error?: string };
      ok(!gb1.ok && !!gb1.error?.includes("--batch 过长: 65"), `S2PC-GATEa 65 字批名拒（响亮指认参数与长度——${gb1.error?.slice(0, 40)}）`);
      ok(!loadWakeupRules(fx.DATA).some((r) => (r.chainKey ?? "").startsWith("plan-cron:批") || (r.chainKey ?? "").startsWith("plan-quota:批")), "S2PC-GATEb 拒先于 arm——盘上零规则（cron/quota 两形都不建）");
      const gb2 = fx.mgr.orgAction("plan-queue", { sub: "plan", quota: 50, batch: "批".repeat(64) }) as { ok: boolean; data?: { rule_id: string }; error?: string };
      ok(gb2.ok, `S2PC-GATEc 64 字批名（边界）过——quota 形同闸（${gb2.ok ? "" : gb2.error}）`);
      ok(!!loadWakeupRules(fx.DATA).find((r) => r.id === gb2.data?.rule_id && r.chainKey === `plan-quota:${"批".repeat(64)}`), "S2PC-GATEd 边界批名规则如实落盘（64 字全量保留——闸不截断只拒超限）");
      // numkey（DEV-183，池件①）：--quota/--flap-ms typeof 数值闸——Number(true)=1 类型
      // 穿透 0..100／非负闸（手搓 HTTP/WS 直达；CLI 物化面 py int() 已拦非数值形）。
      // F11b 先例：先拒类型再谈值域。TY1e 数值对照：flap_ms 真数落位 triggerAfterMs。
      const ty1 = fx.mgr.orgAction("plan-queue", { sub: "plan", quota: true, batch: "类型批" }) as { ok: boolean; error?: string };
      ok(!ty1.ok && !!ty1.error?.includes("typeof boolean"), `S2PC-TY1a quota=true 拒（Number(true)=1 穿 0..100 闸——${ty1.error?.slice(0, 36)}）`);
      const ty2 = fx.mgr.orgAction("plan-queue", { sub: "plan", quota: "60", batch: "类型批" }) as { ok: boolean; error?: string };
      ok(!ty2.ok && !!ty2.error?.includes("typeof string"), `S2PC-TY1b quota="60" 字符串拒（数值面严格——${ty2.error?.slice(0, 36)}）`);
      const ty3 = fx.mgr.orgAction("plan-queue", { sub: "plan", quota: 60, flap_ms: true, batch: "类型批" }) as { ok: boolean; error?: string };
      ok(!ty3.ok && !!ty3.error?.includes("typeof boolean"), `S2PC-TY1c flap_ms=true 拒（Number(true)=1 穿非负闸——${ty3.error?.slice(0, 36)}）`);
      const ty4 = fx.mgr.orgAction("plan-queue", { sub: "plan", quota: 60, flap_ms: "300000", batch: "类型批" }) as { ok: boolean; error?: string };
      ok(!ty4.ok && !!ty4.error?.includes("typeof string"), `S2PC-TY1d flap_ms="300000" 字符串拒（${ty4.error?.slice(0, 36)}）`);
      ok(!loadWakeupRules(fx.DATA).some((r) => r.chainKey === "plan-quota:类型批"), "S2PC-TY1f 类型拒绝先于 arm——盘上零规则");
      const ty5 = fx.mgr.orgAction("plan-queue", { sub: "plan", quota: 60, flap_ms: 300_000, batch: "类型批" }) as { ok: boolean; data?: { rule_id: string }; error?: string };
      ok(ty5.ok, `S2PC-TY1e flap_ms=300000（真数）对照过（${ty5.ok ? "" : ty5.error}）`);
      ok(!!loadWakeupRules(fx.DATA).find((r) => r.id === ty5.data?.rule_id && r.triggerAfterMs === 300_000), "S2PC-TY1e2 数值形防抖如实落位（triggerAfterMs=300000——闸只拒类型不改数值语义）");
      // numkey（DEV-183，池件③）：batch 字符集闸拒 ':'——链键文法 plan-cron:<batch>:<cron>
      // 分隔符未转义：含 ':' 批名使 sib 前缀比对跨批误报（B 路 C3 探针：批 a:b 建链后
      // plan 批 a 被假指控「同批异写」）。闸与长度闸同位（分支前）＝cron/quota 两形一体。
      const cs1 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "*/5 * * * *", batch: "冒:号批" }) as { ok: boolean; error?: string };
      ok(!cs1.ok && !!cs1.error?.includes("--batch 含 ':'"), `S2PC-CS1a 含 ':' 批名拒（响亮指认分隔符冲突——${cs1.error?.slice(0, 40)}）`);
      const cs2 = fx.mgr.orgAction("plan-queue", { sub: "plan", quota: 60, batch: "冒:号批" }) as { ok: boolean; error?: string };
      ok(!cs2.ok && !!cs2.error?.includes("--batch 含 ':'"), `S2PC-CS1b quota 形同闸（闸位分支前＝批名一体规则——${cs2.error?.slice(0, 30)}）`);
      ok(!loadWakeupRules(fx.DATA).some((r) => (r.chainKey ?? "").startsWith("plan-cron:冒") || (r.chainKey ?? "").startsWith("plan-quota:冒")), "S2PC-CS1c 拒先于 arm——盘上零规则（跨批假指控形不可构造）");
      const cs3 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "*/7 * * * *", batch: "无冒号批" }) as { ok: boolean; data?: { hint?: string }; error?: string };
      ok(cs3.ok && !(cs3.data?.hint ?? "").includes("同批异写"), `S2PC-CS1d 无冒号批名对照过闸且无副作用（${cs3.ok ? "hint 干净" : cs3.error}）`);
      // plan-gate（DEV-176，池件① 配套）：切片域并链的 cron 对照披露——批 64（前缀 75 字）
      // ＋cron>85 字可构造「同批不同 cron、切片键相同」形：arm 去重并链（键面），链头
      // action.cron 与请求字面不一致 → hint 追加「链头 cron=X≠请求 Y」（修前 P2-1 形该态
      // 假称「同批同 cron 不重复建链」）；sib 排除键同帽切片后，刚并入的链头不再被误报为
      // 「并行异写链」（修前排除键用原串≠存侧切片永不等→自误报）。差异位=hour 段（cron 尾，
      // 键 208 字的切片外），minute 段前 160 字相同＝切片键同。
      const dupBatch = "重".repeat(64);
      const dupMin = Array.from({ length: 45 }, (_, i) => i).join(","); // 124 字——切片余量 85 字外
      const dupCronA = `${dupMin} 22 * * *`;
      const dupCronB = `${dupMin} 23 * * *`; // 仅 hour 段不同（hour 集 {22}/{23} 不相交→ruleAt≠at 恒成立不 flaky）
      const dp1 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: dupCronA, batch: dupBatch }) as { ok: boolean; data?: { rule_id: string; hint?: string }; error?: string };
      ok(dp1.ok, `S2PC-DUPa 并链探针首形过（批 64＋cron 133——${dp1.ok ? "" : dp1.error}）`);
      const dp2 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: dupCronB, batch: dupBatch }) as { ok: boolean; data?: { rule_id: string; hint?: string }; error?: string };
      ok(dp2.ok && dp2.data?.rule_id === dp1.data?.rule_id, `S2PC-DUPb 异 cron 切片同键→去重并链（rule_id 同；实得 ${dp1.data?.rule_id} vs ${dp2.data?.rule_id}）`);
      ok(!!dp2.data?.hint?.includes(`链头 cron=${dupCronA}≠请求 ${dupCronB}`), `S2PC-DUPc 并链态 hint 披露链头 cron≠请求（对照链头真值——实得=${(dp2.data?.hint ?? "").slice(0, 46)}…）`);
      ok(!dp2.data?.hint?.includes("同批同 cron 不重复建链"), "S2PC-DUPd 并链态不再假称「同批同 cron」（修前 P2-1 形 hint 假文案）");
      ok(!dp2.data?.hint?.includes("同批异写"), "S2PC-DUPe 排除键同帽切片——链头自身不被误报并行异写链（修前原串≠切片永不等→自误报）");
      ok(loadWakeupRules(fx.DATA).filter((r) => (r.chainKey ?? "").startsWith("plan-cron:重")).length === 1, "S2PC-DUPf 盘上如实单链（并链不建新规则——键生成面零变化）");
      // PC-4：cron+quota 双给拒
      const r3 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "30 0 * * *", quota: 60, batch: "x" }) as { ok: boolean; error?: string };
      ok(!r3.ok && !!r3.error?.includes("其一"), `S2PC-4 cron+quota 双给拒（${r3.error?.slice(0, 30)}）`);
      const r4 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "30 0 * * *", batch: "x", window: "9-9" }) as { ok: boolean; error?: string };
      ok(!r4.ok && !!r4.error?.includes("window"), `S2PC-5 窗 from==to 空窗拒（${r4.error?.slice(0, 36)}）`);
      // F4（plan-zombie，DEV-170）：僵尸计划闸——永不相交形具名拒绝（先于 arm＝盘上零规则）
      // ＋相交/跨午夜正反形＋半开边界（to 端不含，与执行器窗闸逐字同式）＋前瞻时间帽边界。
      const zf1 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "0 9 * * *", batch: "僵尸批" }) as { ok: boolean; error?: string };
      ok(!zf1.ok && !!zf1.error?.includes("cron 命中与窗永不相交——检查 --cron/--window"), `F4A-1 永不相交形具名拒绝（缺省窗 22-8 × cron 命中 9 时——${zf1.error?.slice(0, 30)}）`);
      ok(!loadWakeupRules(fx.DATA).some((r) => r.chainKey === "plan-cron:僵尸批:0 9 * * *"), "F4A-1b 拒绝先于 arm——盘上零规则（不建僵尸链）");
      const zf2 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "0 23 * * *", batch: "跨午夜正" }) as { ok: boolean; error?: string };
      ok(zf2.ok, `F4A-2 跨午夜窗相交形过（缺省窗 22-8 × 命中 23 时${zf2.ok ? "" : `——${zf2.error}`}）`);
      const zf3 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "0 9 * * *", batch: "x", window: "22-8" }) as { ok: boolean; error?: string };
      ok(!zf3.ok && !!zf3.error?.includes("永不相交"), `F4A-3 跨午夜窗显式负形拒（22-8 × 9 时）`);
      const zf4 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "0 23 * * *", batch: "x", window: "8-22" }) as { ok: boolean; error?: string };
      ok(!zf4.ok && !!zf4.error?.includes("永不相交"), `F4A-4 非回绕窗负形拒（8-22 × 23 时）`);
      const zf5 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "0 12 * * *", batch: "x", window: "8-22" }) as { ok: boolean; error?: string };
      ok(zf5.ok, `F4A-5 非回绕窗正形过（8-22 × 12 时${zf5.ok ? "" : `——${zf5.error}`}）`);
      // 半开边界：from 含 to 不含（执行器窗闸同式）——命中 8 时不在窗 22-8（8 是 to 端）。
      const zf6 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "0 7,8 * * *", batch: "x", window: "22-8" }) as { ok: boolean; error?: string };
      ok(zf6.ok, `F4A-6 半开正形：命中含 7 时即相交（8 时是 to 端不含，不碍判定）`);
      const zf7 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "0 8,9 * * *", batch: "x", window: "22-8" }) as { ok: boolean; error?: string };
      ok(!zf7.ok && !!zf7.error?.includes("永不相交"), `F4A-7 半开负形拒：命中仅 8/9 时全在窗外（to 端不含——判定式与窗闸逐字同式的边界锚）`);
      // 前瞻帽边界（时间帽 vs 次数帽判别形）：落窗命中（23 时）是每日第 14 拍——次数帽（如 3）
      // 在多数起相下会误拒；48h 时间帽 ≥ 完整重 arm 周期（1 本地日）恒过。注：起相在 22-23
      // 时段时首拍即落窗，判别力弱化（该 cron 相位性质，非闸缺陷），通过性恒成立不 flaky。
      const zf8 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "0 9,10,11,12,13,14,15,16,17,18,19,20,21,23 * * *", batch: "前瞻边界" }) as { ok: boolean; data?: { rule_id: string }; error?: string };
      ok(zf8.ok, `F4B-1 前瞻边界通过形：落窗命中在每日第 14 拍仍过（48h 时间帽≥完整周期——${zf8.ok ? "" : zf8.error}）`);
      ok(zf8.ok && !!loadWakeupRules(fx.DATA).find((r) => r.id === zf8.data?.rule_id), "F4B-1b 相交形正常入队建链（arm 面不受闸影响）");
      // W1：抽方法对照——case release sub 走 releasePlanQueue 全链（S1 五 sub 行为零变面）
      savePlanQueue([
        ...enqueueItem([], { slug: "s2-w1a", title: "W1a", anchor: fx.ANCHOR, brief: "## 任务步骤\n1. 见 relay/src/org.ts:1。\n## 验收点\n- ok", gid: fx.gid, batch: "夜测" }, Date.now()).items,
        ...enqueueItem([], { slug: "s2-w1b", title: "W1b", anchor: fx.ANCHOR, brief: "## 任务步骤\n1. 见 relay/src/org.ts:1。\n## 验收点\n- ok", gid: fx.gid, batch: "夜测" }, Date.now()).items,
      ]);
      const rel = fx.mgr.orgAction("plan-queue", { sub: "release", batch: "夜测" }) as { ok: boolean; data?: { released: number; skipped: number; failed: number } };
      const after = loadPlanQueue();
      ok(rel.ok && rel.data?.released === 2 && rel.data?.skipped === 0 && rel.data?.failed === 0, `S2W-1 orgAction release sub→releasePlanQueue 全链（released=${rel.data?.released}——抽方法纯重构零行为变更）`);
      ok(after.find((x) => x.slug === "s2-w1a")?.status === "dispatched" && after.find((x) => x.slug === "s2-w1b")?.status === "dispatched", "S2W-2 双单 dispatched 落队列（同锚双 gid 单批放行——r-fix 终态随方法走）");
      // colonchain（DEV-193，DEV-189 P3-1 残余）：plan 面 sib 扫描坏键过滤——预置 ':' 存量链
      //（arm 面已被上方 S2PC-CS1 闸断，saveWakeupRules 物化闸前遗留盘态）后 plan 批 a：
      // 修前 sibPrefix=plan-cron:a: 假命中坏键 → hint 假「同批异写」；修后消费侧过滤＋
      // 启动侧清扫（quarantineColonChainsOnBoot）双防线。
      const qzKey = "plan-cron:a:b:*/5 * * * *";
      saveWakeupRules(fx.DATA, [
        ...loadWakeupRules(fx.DATA),
        newWakeupRule({ predicate: { kind: "timer", at: Date.now() + 3_600_000 }, action: { kind: "queue-release", batch: "a:b", cron: "*/5 * * * *" }, chainKey: qzKey, title: "存量坏链", body: "b", createdBy: "v8-plan" }),
      ]);
      const qa = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "*/7 * * * *", batch: "a" }) as { ok: boolean; data?: { hint?: string; rule_id: string }; error?: string };
      ok(qa.ok && !(qa.data?.hint ?? "").includes("同批异写"), `S2QZ-P1 坏链在场 plan 批 a 无假「同批异写」（消费侧过滤——修前 sibPrefix plan-cron:a: 假命中坏键；实得 hint=${((qa.data?.hint ?? JSON.stringify(qa.error)) as string).slice(0, 40)}…）`);
      svc.quarantineColonChainsOnBoot();
      ok(!loadWakeupRules(fx.DATA).some((r) => r.chainKey === qzKey && r.state === "armed"), "S2QZ-P2 启动侧清扫出局（armed 面摘除——链亡不重 arm、tick 不再评估）");
      const qa2 = fx.mgr.orgAction("plan-queue", { sub: "plan", cron: "*/7 * * * *", batch: "a" }) as { ok: boolean; data?: { hint?: string; rule_id: string }; error?: string };
      ok(qa2.ok && qa2.data?.rule_id === qa.data?.rule_id && !(qa2.data?.hint ?? "").includes("同批异写"), `S2QZ-P3 清扫后真同批比对恢复（重 plan 去重命中同链头 ${qa.data?.rule_id}——hint 干净）`);
      ok(!!loadWakeupRules(fx.DATA).find((r) => r.id === qa.data?.rule_id && r.state === "armed" && r.chainKey === "plan-cron:a:*/7 * * * *"), "S2QZ-P4 批 a 净链 armed 在位（RR-3 sib 面只剩真同批——坏键不可见）");
    } finally {
      setWakeupService(null as unknown as WakeupService);
      fx.cleanup();
    }
  }

  // ---------- S2R（r-fix，t-841671fc）：F1 启动对账＋F2 风暴收口＋chainKey 去重＋F6 强转拒 ----------
  // executor 走 wakeup.ts mkPlanExecutor 真实现（单源直驱——非复刻，B P3-1 证据口径收口）；
  // releasePlanQueue/batchAlive 注入桩（放行编排链由 drill 与 S2W 组覆盖）。
  console.log("S2R r-fix（F1 启动对账＋F2 风暴收口＋chainKey 去重＋F6 强转拒）");
  {
    const mkExecSvc = (D: string, rep: string[], opts: { facts?: () => WakeupFacts; now?: () => number } = {}) => {
      const holder: { svc?: WakeupService } = {};
      const rel: { calls: number; lastBatch: string } = { calls: 0, lastBatch: "" };
      const alive: { flag: boolean } = { flag: true };
      const svc = new WakeupService({
        dataDir: D, push: async () => ({ delivered: true }), facts: opts.facts ?? (() => EMPTY_FACTS),
        ...(opts.now ? { now: opts.now } : {}),
        report: (l) => rep.push(l),
        executor: mkPlanExecutor({
          releasePlanQueue: (o) => { rel.calls++; rel.lastBatch = o.batch ?? "*"; return { ok: true, data: { released: 0, failed: 0, skipped: 0 } }; },
          batchAlive: () => alive.flag,
          report: (l) => rep.push(l),
          svc: () => holder.svc!,
        }),
      });
      holder.svc = svc;
      return { svc, rel, alive };
    };

    console.log("  F2a timer 无 cron＝one-shot 收口");
    {
      const D = mkdtempSync(join(tmpdir(), "ccr-s2r-f2a-"));
      const rep: string[] = [];
      const { svc } = mkExecSvc(D, rep);
      svc.arm({ predicate: { kind: "timer", at: Date.now() - 1_000 }, action: { kind: "queue-release", batch: "f2a" }, title: "R-f2a", body: "b", createdBy: "s2r" });
      await svc.tick();
      await svc.tick();
      await svc.tick();
      const rules = loadWakeupRules(D);
      ok(rules.filter((r) => r.title === "R-f2a" && r.state === "fired").length === 1, `S2R-F2a-1 timer 无 cron 3 tick 只 1 fire（旧=每拍 1 fire 滚雪球——C 演练 A：3 tick 3 fire，实得 ${rules.filter((r) => r.title === "R-f2a" && r.state === "fired").length}）`);
      ok(rules.filter((r) => r.title === "R-f2a" && r.state === "armed").length === 0, "S2R-F2a-2 无 armed 尾（one-shot 终态退场——旧恒余 1 尾跨重启存续）");
      ok(rep.some((l) => l.startsWith("EXECUTOR-ONESHOT")), "S2R-F2a-3 EXECUTOR-ONESHOT 有声退场（不静默）");
      ok(rules.find((r) => r.title === "R-f2a")?.actionDoneAt !== undefined, "S2R-F2a-4 动作腿完成标记落盘（actionDoneAt——F1 对账判据位）");
      rmSync(D, { recursive: true, force: true });
    }

    console.log("  F2b quota 重 arm 防抖下钳（缺席/≤0→600_000）");
    {
      const D = mkdtempSync(join(tmpdir(), "ccr-s2r-f2b-"));
      const rep: string[] = [];
      const quotaFacts = (): WakeupFacts => ({ ...EMPTY_FACTS, quota: { pct5h: 50 } });
      const { svc, alive } = mkExecSvc(D, rep, { facts: quotaFacts });
      alive.flag = true;
      // 缺席形（HTTP 面可省——C 演练 A2 构造）
      svc.arm({ predicate: { kind: "quota_recovered", maxPct: 80 }, action: { kind: "queue-release", batch: "f2b" }, title: "R-f2b", body: "b", createdBy: "s2r" });
      await svc.tick();
      let succ = loadWakeupRules(D).find((r) => r.title === "R-f2b" && r.state === "armed");
      ok(succ?.triggerAfterMs === PLAN_FLAP_DEFAULT_MS, `S2R-F2b-1 triggerAfterMs 缺席→重 arm 钳 ${PLAN_FLAP_DEFAULT_MS}ms（旧=undefined 每拍 fire，实得 ${succ?.triggerAfterMs}）`);
      // ≤0 形（显式零）
      svc.arm({ predicate: { kind: "quota_recovered", maxPct: 80 }, action: { kind: "queue-release", batch: "f2b0" }, triggerAfterMs: 0, title: "R-f2b0", body: "b", createdBy: "s2r" });
      await svc.tick();
      succ = loadWakeupRules(D).find((r) => r.title === "R-f2b0" && r.state === "armed");
      ok(succ?.triggerAfterMs === PLAN_FLAP_DEFAULT_MS, `S2R-F2b-2 triggerAfterMs=0→重 arm 同钳（防抖下钳含显式零，实得 ${succ?.triggerAfterMs}）`);
      rmSync(D, { recursive: true, force: true });
    }

    console.log("  F2c action.window 并入重 arm 谓词（窗外不再 fire）");
    {
      const D = mkdtempSync(join(tmpdir(), "ccr-s2r-f2c-"));
      const rep: string[] = [];
      // 钉死正午 12 点（22-8 窗外）——谓词走 opts.now、执行器窗闸走 Date.now（F8 测试缝），
      // 两处同钉（drill C 先例）
      const noon = new Date(2026, 5, 15, 12, 0, 0).getTime();
      const realNow = Date.now;
      Date.now = () => noon;
      const quotaFacts = (): WakeupFacts => ({ ...EMPTY_FACTS, quota: { pct5h: 50 } });
      const { svc, rel, alive } = mkExecSvc(D, rep, { facts: quotaFacts, now: () => noon });
      alive.flag = true;
      svc.arm({ predicate: { kind: "quota_recovered", maxPct: 80 }, action: { kind: "queue-release", batch: "f2c", window: { fromHour: 22, toHour: 8 } }, title: "R-f2c", body: "b", createdBy: "s2r" });
      await svc.tick(); // 谓词无窗→fire；执行器窗闸拒（12 时不在 22-8）→SKIPPED＋重 arm（窗并入）
      const succ = loadWakeupRules(D).find((r) => r.title === "R-f2c" && r.state === "armed");
      ok(!!succ && succ.predicate.kind === "quota_recovered" && succ.predicate.window?.fromHour === 22 && succ.predicate.window.toHour === 8, "S2R-F2c-1 重 arm 谓词带窗（原谓词无窗＋action.window 在场→并入——B P2-1 通知循环面收口）");
      ok(rep.some((l) => l.startsWith("EXECUTOR-SKIPPED")), "S2R-F2c-2 窗外首 fire 被 SKIPPED（不 release）");
      await svc.tick(); // 后继谓词窗外恒 false→不 fire 不 SKIPPED（循环面消）
      ok(rep.filter((l) => l.startsWith("EXECUTOR-SKIPPED")).length === 1 && loadWakeupRules(D).filter((r) => r.title === "R-f2c" && r.state === "fired").length === 1, "S2R-F2c-3 第二拍零 fire 零 SKIPPED（旧=窗外每拍 fire→SKIPPED→手机推送循环）");
      ok(succ?.state === "armed", "S2R-F2c-4 后继保持 armed（链不死——窗内自愈再放行）");
      // anchor-winedge（DEV-177，#279 审查 P2-1）：执行器窗闸 to 端边界锚——F2c 组此前的
      // 12 时是深窗外形（to 端改闭 h<=to 对 12 时仍窗外→全组不红，#279 互审变异 B 实锤
      // 执行器侧 to 端全仓零锚）。08:05 恰落 to 端外沿：timer 谓词 fire（now 钉正午 ≥ at）
      // →执行器闸 h=8 不在 [22,24)∪[0,8)→SKIPPED＋release 未调。复刻侧边界锚是 F4A-7
      // （planHitHourInWindow），本锚为执行器侧独立锚——两式逐字同式靠双侧对夹防漂移。
      const edge = new Date(2026, 5, 15, 8, 5, 0).getTime();
      Date.now = () => edge;
      svc.arm({ predicate: { kind: "timer", at: edge - 1_000 }, action: { kind: "queue-release", batch: "f2cb", window: { fromHour: 22, toHour: 8 } }, title: "R-f2cb", body: "b", createdBy: "s2r" });
      await svc.tick(); // 08:05 fire→执行器窗闸 to 端外沿拒放行（拒放行不 return 续走 ONESHOT 退场）
      ok(rep.some((l) => l.startsWith("EXECUTOR-SKIPPED") && l.includes("R-f2cb")), "S2R-F2c-5 08:05 fire × 窗 22-8：SKIPPED（to 端不含——8 时＝半开窗外沿，执行器侧独立锚非复刻侧 F4A-7）");
      ok(rel.calls === 0, `S2R-F2c-6 releasePlanQueue 零调用（to 端外沿不放行——判定式 to 端改闭则本锚红，实得 ${rel.calls} 次）`);
      Date.now = realNow;
      rmSync(D, { recursive: true, force: true });
    }

    console.log("  F2c2 from 端内沿＋非跨午夜 to 端边界锚（DEV-185 anchor-fromedge）");
    {
      const D = mkdtempSync(join(tmpdir(), "ccr-s2r-f2c2-"));
      const rep: string[] = [];
      // 钉死 22:05（跨午夜 22-8 窗 from 端内沿＝顺向 8-22 窗 to 端外沿）——谓词走 opts.now、
      // 执行器窗闸走 Date.now（F8 测试缝），两处同钉（F2c 组先例）。F2c/F4A 此前全用跨午夜
      // 形：from 端含入侧正向与非 crossing 分支 to 端两侧零锚。
      const edge = new Date(2026, 5, 15, 22, 5, 0).getTime();
      const realNow = Date.now;
      Date.now = () => edge;
      const { svc, rel } = mkExecSvc(D, rep, { now: () => edge });
      // ① from 端内沿正向：22:05 fire × 窗 22-8 → 放行（timer 无 cron＝one-shot，二拍不再放行）
      svc.arm({ predicate: { kind: "timer", at: edge - 1_000 }, action: { kind: "queue-release", batch: "f2c2a", window: { fromHour: 22, toHour: 8 } }, title: "R-f2c2a", body: "b", createdBy: "s2r" });
      await svc.tick();
      await svc.tick();
      ok(!rep.some((l) => l.startsWith("EXECUTOR-SKIPPED") && l.includes("R-f2c2a")) && rep.some((l) => l.startsWith("EXECUTED") && l.includes("R-f2c2a")), "S2R-F2c2-1 22:05 fire × 窗 22-8：非 SKIPPED 且 EXECUTED（from 端含入——22 时在 [22,24)∪[0,8)，执行器侧独立锚非复刻侧 S2Q-9）");
      ok(rel.calls === 1, `S2R-F2c2-2 releasePlanQueue 恰 1 次（from 端内沿放行＋one-shot 二拍不重复——判定式 from 端改排他则本锚红，实得 ${rel.calls} 次）`);
      // ② 非跨午夜 to 端外沿：22:05 fire × 窗 8-22 → SKIPPED 不放行
      svc.arm({ predicate: { kind: "timer", at: edge - 1_000 }, action: { kind: "queue-release", batch: "f2c2b", window: { fromHour: 8, toHour: 22 } }, title: "R-f2c2b", body: "b", createdBy: "s2r" });
      await svc.tick();
      ok(rep.some((l) => l.startsWith("EXECUTOR-SKIPPED") && l.includes("R-f2c2b")), "S2R-F2c2-3 22:05 fire × 窗 8-22：SKIPPED（非跨午夜分支 to 端不含——22 时不在 [8,22)，执行器侧独立锚非复刻侧 S2Q-10）");
      ok(rel.calls === 1, `S2R-F2c2-4 releasePlanQueue 仍恰 1 次（非跨午夜 to 端外沿不放行——该分支 to 端改闭则本锚红，实得 ${rel.calls} 次）`);
      Date.now = realNow;
      rmSync(D, { recursive: true, force: true });
    }

    console.log("  F1 启动对账腿（崩溃窗残骸接管）");
    {
      const D = mkdtempSync(join(tmpdir(), "ccr-s2r-f1-"));
      // svc1 无 executor：tick 落盘 fired＝「save 后 executor 前崩溃」的盘态精确等价（C 演练 B）
      const rep1: string[] = [];
      const svc1 = new WakeupService({ dataDir: D, push: async () => ({ delivered: true }), facts: () => EMPTY_FACTS, report: (l) => rep1.push(l) });
      svc1.arm({ predicate: { kind: "timer", at: Date.now() - 1_000 }, action: { kind: "queue-release", batch: "f1", cron: "*/5 * * * *" }, expiresAt: Date.now() + 3_600_000, title: "R-f1", body: "b", createdBy: "s2r" });
      await svc1.tick();
      ok(loadWakeupRules(D).find((r) => r.title === "R-f1")?.state === "fired", "S2R-F1-0 前置：svc1 落盘 fired、executor 未跑（崩溃残骸盘态）");
      // svc2「重启」：带 executor＋审计钩子，启动对账接管
      const rep2: string[] = [];
      const audit: string[] = [];
      const holder: { svc?: WakeupService } = {};
      const svc2 = new WakeupService({
        dataDir: D, push: async () => ({ delivered: true }), facts: () => EMPTY_FACTS, report: (l) => rep2.push(l),
        reconcileAudit: (l) => audit.push(l),
        executor: mkPlanExecutor({
          releasePlanQueue: () => ({ ok: true, data: { released: 0, failed: 0, skipped: 0 } }),
          batchAlive: () => true,
          report: (l) => rep2.push(l),
          svc: () => holder.svc!,
        }),
      });
      holder.svc = svc2;
      const recon = svc2.reconcileFiredOnBoot();
      ok(recon.length === 1, `S2R-F1-1 残骸识别（fired＋predicate＋action＋无标记——实得 ${recon.length}）`);
      ok(rep2.some((l) => l.startsWith("RECONCILED-START")) && rep2.some((l) => l.startsWith("RECONCILED-EXECUTOR")), "S2R-F1-2 补跑有声（RECONCILED-START/EXECUTOR 报告行——旧=零接管零痕迹计划静默亡）");
      ok(audit.length >= 2, `S2R-F1-3 审计帧先行（reconcileAudit 钩子 RECONCILED-* ≥2 帧——实得 ${audit.length}）`);
      ok(loadWakeupRules(D).find((r) => r.title === "R-f1")?.actionDoneAt !== undefined, "S2R-F1-4 补跑后标记落盘（幂等位闭合）");
      ok(loadWakeupRules(D).some((r) => r.state === "armed" && r.predicate.kind === "timer" && r.chainKey === undefined), "S2R-F1-5 补跑含重 arm（cron 形链接管续期——armed timer 后继在位）");
      ok(svc2.reconcileFiredOnBoot().length === 0, "S2R-F1-6 二次对账零残骸（幂等不循环重放）");
      // armed 态不进对账（照旧 EXPIRED 兜底）
      svc2.arm({ predicate: { kind: "timer", at: Date.now() + 3_600_000 }, title: "R-f1-armed", body: "b", createdBy: "s2r" });
      ok(svc2.reconcileFiredOnBoot().length === 0, "S2R-F1-7 armed 态不进对账（F1 只辖 fired 残骸——armed 照旧 EXPIRED 兜底）");
      rmSync(D, { recursive: true, force: true });
    }

    console.log("  chainKey 同链去重（F1 配套防双投）");
    {
      const D = mkdtempSync(join(tmpdir(), "ccr-s2r-ck-"));
      const rep: string[] = [];
      const svc = new WakeupService({ dataDir: D, push: async () => ({ delivered: true }), facts: () => EMPTY_FACTS, report: (l) => rep.push(l) });
      const key = "plan-cron:ckb:*/5 * * * *";
      const r1 = svc.arm({ predicate: { kind: "timer", at: Date.now() + 300_000 }, action: { kind: "queue-release", batch: "ckb", cron: "*/5 * * * *" }, chainKey: key, title: "R-ck", body: "b", createdBy: "s2r" });
      const r2 = svc.arm({ predicate: { kind: "timer", at: Date.now() + 400_000 }, action: { kind: "queue-release", batch: "ckb", cron: "*/5 * * * *" }, chainKey: key, title: "R-ck-dup", body: "b", createdBy: "s2r" });
      ok(r1.id === r2.id, "S2R-CK-1 同键 arm 返回既有链头（不新建）");
      ok(loadWakeupRules(D).length === 1, `S2R-CK-2 盘上仍 1 规则（实得 ${loadWakeupRules(D).length}——对账补跑「arm 后标记前」崩溃窗重放不双投，防链指数复制）`);
      ok(rep.some((l) => l.startsWith("REARM-DEDUPED")), "S2R-CK-3 REARM-DEDUPED 有声");
      svc.arm({ predicate: { kind: "timer", at: Date.now() + 500_000 }, title: "R-free", body: "b", createdBy: "s2r" });
      ok(loadWakeupRules(D).length === 2, "S2R-CK-4 自由规则（无 chainKey）不受辖——行为零变化");
      // RR-2（wq-hygiene3）：>160 帽键切片比对——存侧 newWakeupRule 帽 160、修前比对侧用
      // 原串：>160 键（plan 层 batch 长名可构造）比对永失配＝同链双建；两侧同帽后命中。
      const longKey = "plan-cron:" + "L".repeat(160) + ":*/5 * * * *"; // 10+160+1+9=180 字>160 帽
      const l1 = svc.arm({ predicate: { kind: "timer", at: Date.now() + 300_000 }, action: { kind: "queue-release", batch: "ckL", cron: "*/5 * * * *" }, chainKey: longKey, title: "R-ckL", body: "b", createdBy: "s2r" });
      const l2 = svc.arm({ predicate: { kind: "timer", at: Date.now() + 400_000 }, action: { kind: "queue-release", batch: "ckL", cron: "*/5 * * * *" }, chainKey: longKey, title: "R-ckL-dup", body: "b", createdBy: "s2r" });
      ok(l1.id === l2.id, `S2R-CK-6 >160 帽键两次 arm 返回同链头（修前：比对原串 vs 存侧切片失配→双链；实得 ${l1.id} vs ${l2.id}）`);
      ok(loadWakeupRules(D).filter((r) => r.chainKey === longKey.slice(0, 160)).length === 1, "S2R-CK-7 盘上同键（原键前 160 字）仅 1 规则（切片比对去重位闭合）");
      // 链透传：fire 后重 arm 后继带同键（真 executor 单源）
      const repE: string[] = [];
      const { svc: svcE } = mkExecSvc(D, repE);
      svcE.arm({ predicate: { kind: "timer", at: Date.now() - 1_000 }, action: { kind: "queue-release", batch: "ckt", cron: "*/5 * * * *" }, chainKey: "plan-cron:ckt:*/5 * * * *", expiresAt: Date.now() + 3_600_000, title: "R-ckt", body: "b", createdBy: "s2r" });
      await svcE.tick();
      const succ = loadWakeupRules(D).find((r) => r.state === "armed" && r.chainKey === "plan-cron:ckt:*/5 * * * *");
      ok(!!succ && succ.predicate.kind === "timer", "S2R-CK-5 重 arm 后继透传链键（对账补跑去重位成立——F1 幂等链闭合）");
      rmSync(D, { recursive: true, force: true });
    }

    console.log("  colonchain（DEV-193，DEV-189 P3-1 残余）：plan-cron ':' 存量链 load 侧防线");
    {
      // DEV-189 复现配方：预置 chainKey plan-cron:a:b:* 规则（charset 闸 DEV-183 前 arm 的
      // 存量形——arm 面已被 S2PC-CS1 闸断，saveWakeupRules 直接物化盘态=闸前遗留等价构造）。
      const badKey = "plan-cron:a:b:*/5 * * * *";
      const mkLegacy = (over: Partial<WakeupRule> = {}): WakeupRule => ({
        ...newWakeupRule({ predicate: { kind: "timer", at: Date.now() + 3_600_000 }, action: { kind: "queue-release", batch: "a:b", cron: "*/5 * * * *" }, chainKey: badKey, title: "存量坏链", body: "b", createdBy: "v8-plan" }),
        ...over,
      });
      // —— 纯函数面（坏形判定三态＋污染源实锤）
      ok(planCronChainBatchDefect(badKey) === "a:b", "S2QZ-1a 坏形判定：批名段 a:b 提取（余段 lastIndexOf ':' 分隔——cron 词表 `*`/数字/a-b/a,b 无冒号，末分隔符前即批名）");
      ok(planCronChainBatchDefect("plan-cron:净批:*/5 * * * *") === undefined, "S2QZ-1b 净键放行（单分隔符合法形零误报）");
      ok(planCronChainBatchDefect("plan-quota:a:b") === undefined && planCronChainBatchDefect("plan-cron:无段") === undefined, "S2QZ-1c 非 plan-cron 键／缺分隔符残形零辖（quota 形无前缀比对面；残形无 sib 污染面）");
      ok(badKey.startsWith("plan-cron:a:"), "S2QZ-1d 污染源实锤（坏键 startsWith 批 a 的 sib 前缀 plan-cron:a:——修前 plan 批 a 假「同批异写」的比对源）");
      // —— 清扫执行（armed 活链＋fired 残骸两态辖；terminal 残骸/净链零扰动）
      const D = mkdtempSync(join(tmpdir(), "ccr-s2qz-"));
      const rep: string[] = [];
      const audit: string[] = [];
      const rel = { calls: 0 };
      const holder: { svc?: WakeupService } = {};
      const svc = new WakeupService({
        dataDir: D, push: async () => ({ delivered: true }), facts: () => EMPTY_FACTS,
        report: (l) => rep.push(l), reconcileAudit: (l) => audit.push(l),
        executor: mkPlanExecutor({
          releasePlanQueue: () => { rel.calls++; return { ok: true, data: { released: 0, failed: 0, skipped: 0 } }; },
          batchAlive: () => true, report: (l) => rep.push(l), svc: () => holder.svc!,
        }),
      });
      holder.svc = svc;
      saveWakeupRules(D, [
        mkLegacy(),
        mkLegacy({ id: "wk-qz-debris", state: "fired", firedAt: Date.now() - 60_000, firedReason: "predicate" }), // 残骸（actionDoneAt 缺席）
        mkLegacy({ id: "wk-qz-done", state: "fired", firedAt: Date.now() - 60_000, firedReason: "predicate", actionDoneAt: Date.now() - 30_000 }), // terminal 残骸
        newWakeupRule({ predicate: { kind: "timer", at: Date.now() + 3_600_000 }, action: { kind: "queue-release", batch: "净批", cron: "*/5 * * * *" }, chainKey: "plan-cron:净批:*/5 * * * *", title: "净链", body: "b", createdBy: "v8-plan" }),
      ]);
      const hits = svc.quarantineColonChainsOnBoot();
      ok(hits.length === 2, `S2QZ-2a 清扫辖 armed 活链＋fired 残骸两态（terminal 残骸不辖——实得 ${hits.length}）`);
      const live = loadWakeupRules(D).find((r) => r.title === "存量坏链" && r.id !== "wk-qz-debris" && r.id !== "wk-qz-done");
      ok(live?.state === "expired" && live?.firedAt !== undefined && live?.firedReason === undefined, "S2QZ-2b 活链清扫=cancel 签名终态（expired＋firedAt＋firedReason 缺席——无外发、必达扫描跳过永不重发）");
      ok(loadWakeupRules(D).find((r) => r.id === "wk-qz-debris")?.state === "expired", "S2QZ-2c fired 残骸同清扫（reconcileFiredOnBoot 同形判据——先清防补跑腿 executor 以旧键重 arm 复活）");
      const doneRow = loadWakeupRules(D).find((r) => r.id === "wk-qz-done");
      ok(doneRow?.state === "fired" && doneRow?.actionDoneAt !== undefined, "S2QZ-2d terminal 残骸零扰动（已记 actionDoneAt 无复活面——惰性留档）");
      ok(loadWakeupRules(D).find((r) => r.title === "净链")?.state === "armed", "S2QZ-2e 净链零误伤（armed 照旧——过滤只认 ':' 坏形）");
      const qline = rep.find((l) => l.startsWith("QUARANTINED-COLONCHAIN"));
      ok(!!qline && qline.includes(badKey) && qline.includes("org queue plan"), `S2QZ-3a 具名告警（含 chainKey 原文＋修复动作指针——实得=${(qline ?? "无").slice(0, 60)}…）`);
      ok(audit.some((l) => l.startsWith("boot-quarantine 2 条")), "S2QZ-3b 审计帧落账（boot 处置族复用 reconcileAudit 通道——事件流可检索归因）");
      // —— 幂等＋链亡核验
      ok(svc.quarantineColonChainsOnBoot().length === 0 && rep.filter((l) => l.startsWith("QUARANTINED")).length === 1, "S2QZ-4 二次清扫零命中零噪声（幂等不循环）");
      await svc.tick();
      ok(rel.calls === 0 && !loadWakeupRules(D).some((r) => r.chainKey === badKey && r.state === "armed"), `S2QZ-5 清扫后 tick 零 fire 零 executor（链亡不重 arm——实得 executor ${rel.calls} 次）`);
      ok(!svc.list().some((r) => r.chainKey === badKey), "S2QZ-6 svc.list() armed 面摘除（plan 面 RR-3 sib 扫描数据源——真同批比对恢复）");
      // —— start() 全链序核验：清扫先于对账（残骸补跑不复活旧键）
      const D2 = mkdtempSync(join(tmpdir(), "ccr-s2qz-boot-"));
      saveWakeupRules(D2, [mkLegacy({ id: "wk-qz-boot", state: "fired", firedAt: Date.now() - 60_000, firedReason: "predicate" })]);
      const repB: string[] = [];
      const relB = { calls: 0 };
      const holderB: { svc?: WakeupService } = {};
      const svcB = new WakeupService({
        dataDir: D2, push: async () => ({ delivered: true }), facts: () => EMPTY_FACTS, report: (l) => repB.push(l),
        executor: mkPlanExecutor({ releasePlanQueue: () => { relB.calls++; return { ok: true, data: { released: 0, failed: 0, skipped: 0 } }; }, batchAlive: () => true, report: (l) => repB.push(l), svc: () => holderB.svc! }),
      });
      holderB.svc = svcB;
      svcB.start(); // 真 boot 腿（quarantine→reconcile 序）
      svcB.stop();
      ok(loadWakeupRules(D2).find((r) => r.id === "wk-qz-boot")?.state === "expired", "S2QZ-7a start() 全链：清扫腿先于对账腿（残骸被清=expired——对账 filter 只辖 fired）");
      ok(relB.calls === 0 && !loadWakeupRules(D2).some((r) => r.state === "armed" && r.chainKey === badKey), "S2QZ-7b 对账补跑不复活（executor 零调用＋盘上零 armed 旧键后继——修前对账先跑会以旧键重 arm 复活 ':' 链）");
      ok(repB.some((l) => l.startsWith("QUARANTINED-COLONCHAIN")), "S2QZ-7c boot 告警落报告行（真 start() 链路非直调）");
      rmSync(D, { recursive: true, force: true });
      rmSync(D2, { recursive: true, force: true });
    }

    console.log("  F12 EXECUTED 失败括注语境（wq-hygiene3——修前括注错安窗闸）");
    {
      const D = mkdtempSync(join(tmpdir(), "ccr-s2r-f12-"));
      const rep: string[] = [];
      const holder: { svc?: WakeupService } = {};
      const svc = new WakeupService({
        dataDir: D, push: async () => ({ delivered: true }), facts: () => EMPTY_FACTS, report: (l) => rep.push(l),
        // 失败形桩：releasePlanQueue 唯一 ok:false 返回形（session-manager 队列回写落盘失败）——
        // 本分支前提是执行器窗闸已过（!skippedByWindow），r.error 与窗闸无关。
        executor: mkPlanExecutor({
          releasePlanQueue: () => ({ ok: false, error: "放行已派发但队列回写落盘失败（重试中）——org queue list 核对 dispatched 态" }),
          batchAlive: () => true,
          report: (l) => rep.push(l),
          svc: () => holder.svc!,
        }),
      });
      holder.svc = svc;
      svc.arm({ predicate: { kind: "timer", at: Date.now() - 1_000 }, action: { kind: "queue-release", batch: "f12", cron: "*/5 * * * *" }, chainKey: "plan-cron:f12:*/5 * * * *", expiresAt: Date.now() + 3_600_000, title: "R-f12", body: "b", createdBy: "s2r" });
      await svc.tick();
      const line = rep.find((l) => l.startsWith("EXECUTED"));
      ok(!!line && line.includes("失败——放行已派发但队列回写落盘失败"), `S2R-F12-1 EXECUTED 失败行带 r.error 原文（实得=${(line ?? "无").slice(0, 60)}…）`);
      ok(!!line && !line.includes("窗闸防白天放行"), "S2R-F12-2 失败括注不再错安窗闸语境（修前：窗闸已过的分支里括「窗闸防白天放行」误导排障——窗闸语境属 EXECUTOR-SKIPPED 行）");
      ok(!!line && line.includes("REARMED/ONESHOT/RETIRED/EXECUTOR-PAUSED"), "S2R-F12-4 去向指针补列第四去向 EXECUTOR-PAUSED（重 arm 失败路径——plan-gate P3-1：修前三分支漏列，失败后若重 arm 也失败则指针空转）");
      ok(rep.some((l) => l.startsWith("REARMED")), "S2R-F12-3 链续期照旧（REARMED 行承「下一窗」语义——窗闸/放行腿行为零变化）");
      rmSync(D, { recursive: true, force: true });
    }

    console.log("  F6 parseHourWindow 严格数值面（HTTP 闸拒强转）");
    {
      const q = (window: unknown) => armWakeupFromHttp({ action: "arm", title: "t", body: "b", predicate: { kind: "quota_recovered", maxPct: 60, window } as unknown as Record<string, unknown> });
      ok(!q({ fromHour: null, toHour: 8 }).ok, "S2R-F6-1 null→0 强转拒（幽灵窗 0-8 不再合法化）");
      ok(!q({ fromHour: true, toHour: 8 }).ok, "S2R-F6-2 true→1 强转拒");
      ok(!q({ fromHour: [22], toHour: 8 }).ok, "S2R-F6-3 [22]→22 强转拒（数组单元素收下单值面）");
      ok(!q({ fromHour: "22", toHour: "8" }).ok, "S2R-F6-4 字符串数值拒（数值面严格——JSON 字符串形同拒）");
      ok(q({ fromHour: 22, toHour: 8 }).ok, "S2R-F6-5 合法数值对照仍过（回归锚）");
      ok(!armWakeupFromHttp({ action: "arm", title: "t", body: "b", predicate: { kind: "quota_recovered", maxPct: 60 }, rule_action: { kind: "queue-release", batch: "b", window: { fromHour: null, toHour: 8 } } as unknown as Record<string, unknown> }).ok, "S2R-F6-6 rule_action.window 同闸拒（parseHourWindow 单口双面）");
    }
  }
}
await s2Main();

// ===== B2 组 DEV-178 池件②：/api/wakeup 未装配两态分诊（boot 装配窗 vs CCR_WAKEUP=0） =====
// 真链路（startServer 真 HTTP 面）：①boot 窗态（env 未关＋登记空）②杀开关态（env=0＋
// 登记空）两态 503 文案可区分（验收锚）；③装配后 200 正常应答（红线对照：未装配态
// 照常应答不拒服务，装配闸/窗闸行为零变化）。env 与登记位用完还原，不渗其他组。
{
  const D2 = mkdtempSync(join(tmpdir(), "wakeup-bootexit-"));
  const prevWakeup = process.env.CCR_WAKEUP;
  const prevOrg = process.env.CCR_ORG_DIR;
  const prevData = process.env.CCR_DATA_DIR;
  const prevSweep = process.env.CCR_NO_DISPATCH_SWEEP;
  const prevHeadless = process.env.CCR_NO_HEADLESS_SPAWN;
  process.env.CCR_ORG_DIR = join(D2, "org");
  process.env.CCR_DATA_DIR = D2;
  process.env.CCR_NO_DISPATCH_SWEEP = "1";
  process.env.CCR_NO_HEADLESS_SPAWN = "1";
  process.env.CCR_NO_TITLE_GEN = "1";
  delete process.env.CCR_WAKEUP; // 态①前提：杀开关未关
  clearWakeupServiceForTest();
  const cfgB2: RelayConfig = {
    port: 19_100 + Math.floor(Math.random() * 800), token: "t-b2", tokenGenerated: false, defaultCwd: "",
    model: "m", bridgeToken: "bt", dataDir: D2, cloudUrls: [], cloudUrl: "", cloudToken: "", employeeConfigDir: null, accountToken: "",
  };
  const busB2 = new EventBus();
  const mgrB2 = new SessionManager(busB2, cfgB2);
  const srv = startServer(busB2, mgrB2, cfgB2, {});
  type WakeErr = { ok?: boolean; code?: string; error?: string };
  const post = (body: string) =>
    fetch(`http://127.0.0.1:${cfgB2.port}/api/wakeup?token=${cfgB2.token}`, { method: "POST", headers: { "content-type": "application/json" }, body })
      .then(async (r) => ({ status: r.status, j: await r.json().catch(() => null) as WakeErr | null }));
  try {
    const a = await post('{"action":"list"}');
    ok(a.status === 503 && a.j?.ok === false && a.j?.code === "wakeup_boot_pending" && !!a.j?.error?.includes("装配窗") && !(a.j.error ?? "").includes("CCR_WAKEUP=0"), `B2-1 boot 窗分诊：503+code/error 双明示（${a.status} ${a.j?.code}）`);
    process.env.CCR_WAKEUP = "0"; // 态②：杀开关真关
    const b = await post('{"action":"list"}');
    ok(b.status === 503 && b.j?.code === "wakeup_disabled" && !!b.j?.error?.includes("CCR_WAKEUP=0"), `B2-2 杀开关分诊：503+常驻态明示（${b.status} ${b.j?.code}）`);
    ok(a.j?.code !== b.j?.code && a.j?.error !== b.j?.error, "B2-3 两态 code+error 双区分（DEV-178 验收锚——不再共用一句误导文案）");
    delete process.env.CCR_WAKEUP;
    setWakeupService(new WakeupService({ dataDir: D2, push: async () => ({ delivered: true }), facts: () => FACTS, report: () => {} }));
    const c = await post('{"action":"list"}');
    ok(c.status === 200 && c.j?.ok === true, `B2-4 装配后正常应答 200（红线对照：装配位与本口解耦，${c.status}）`);
  } finally {
    if (prevWakeup === undefined) delete process.env.CCR_WAKEUP; else process.env.CCR_WAKEUP = prevWakeup;
    if (prevOrg === undefined) delete process.env.CCR_ORG_DIR; else process.env.CCR_ORG_DIR = prevOrg;
    if (prevData === undefined) delete process.env.CCR_DATA_DIR; else process.env.CCR_DATA_DIR = prevData;
    if (prevSweep === undefined) delete process.env.CCR_NO_DISPATCH_SWEEP; else process.env.CCR_NO_DISPATCH_SW = prevSweep;
    if (prevHeadless === undefined) delete process.env.CCR_NO_HEADLESS_SPAWN; else process.env.CCR_NO_HEADLESS_SPAWN = prevHeadless;
    clearWakeupServiceForTest();
    await srv.close().catch(() => {});
    rmSync(D2, { recursive: true, force: true });
  }
}

// ===== B3 组 hygiene2（DEV-200 件②）：rule_action.cron >64 具名拒真链路（HTTP arm 实跑） =====
// 配方同 B2（startServer 真 HTTP 面＋随机口＋沙盒三钉＋装配后真 arm）：修前 >64 cron
// 200 放行且 rule.action.cron 已是截断形（64 字）——截断形落表后 fire 重 arm 永续携带；
// 修后 422 具名拒（ws-server arm 校验失败统一 422 映射）。64 边界合法形 200 原样存（零扰动）。
{
  const D3 = mkdtempSync(join(tmpdir(), "wakeup-hygiene2-"));
  const prevOrg = process.env.CCR_ORG_DIR;
  const prevData = process.env.CCR_DATA_DIR;
  const prevSweep = process.env.CCR_NO_DISPATCH_SWEEP;
  const prevHeadless = process.env.CCR_NO_HEADLESS_SPAWN;
  process.env.CCR_ORG_DIR = join(D3, "org");
  process.env.CCR_DATA_DIR = D3;
  process.env.CCR_NO_DISPATCH_SWEEP = "1";
  process.env.CCR_NO_HEADLESS_SPAWN = "1";
  process.env.CCR_NO_TITLE_GEN = "1";
  clearWakeupServiceForTest();
  const cfgB3: RelayConfig = {
    port: 19_900 + Math.floor(Math.random() * 800), token: "t-b3", tokenGenerated: false, defaultCwd: "",
    model: "m", bridgeToken: "bt", dataDir: D3, cloudUrls: [], cloudUrl: "", cloudToken: "", employeeConfigDir: null, accountToken: "",
  };
  const busB3 = new EventBus();
  const mgrB3 = new SessionManager(busB3, cfgB3);
  const srv = startServer(busB3, mgrB3, cfgB3, {});
  type WakeArm = { ok?: boolean; error?: string; rule?: { action?: { cron?: string } } };
  const post = (body: string) =>
    fetch(`http://127.0.0.1:${cfgB3.port}/api/wakeup?token=${cfgB3.token}`, { method: "POST", headers: { "content-type": "application/json" }, body })
      .then(async (r) => ({ status: r.status, j: await r.json().catch(() => null) as WakeArm | null }));
  const armCron = (cron: string, nonce: string) => JSON.stringify({
    action: "arm", title: `hygiene2 件② ${nonce}`, body: ">64 cron 具名拒真链路",
    predicate: { kind: "timer", at: Date.now() + 3_600_000 },
    rule_action: { kind: "queue-release", cron },
  });
  try {
    setWakeupService(new WakeupService({ dataDir: D3, push: async () => ({ delivered: true }), facts: () => FACTS, report: () => {} }));
    const nonce = randomUUID().slice(0, 8);
    const x = await post(armCron("*".repeat(65), nonce));
    ok(x.status === 422 && x.j?.ok === false && !!x.j?.error?.includes("rule_action.cron 过长"), `B3-1 >64 cron arm 真 HTTP 具名 422 拒（实得 ${x.status} ${JSON.stringify(x.j?.error ?? x.j?.rule?.action?.cron?.length)}——修前 200 放行截断形）`);
    const y = await post(armCron("*".repeat(64), nonce));
    ok(y.status === 200 && y.j?.ok === true && y.j.rule?.action?.cron === "*".repeat(64), `B3-2 64 边界合法形 arm 200 且原样存（实得 ${y.status}，零扰动）`);
  } finally {
    if (prevOrg === undefined) delete process.env.CCR_ORG_DIR; else process.env.CCR_ORG_DIR = prevOrg;
    if (prevData === undefined) delete process.env.CCR_DATA_DIR; else process.env.CCR_DATA_DIR = prevData;
    if (prevSweep === undefined) delete process.env.CCR_NO_DISPATCH_SWEEP; else process.env.CCR_NO_DISPATCH_SWEEP = prevSweep;
    if (prevHeadless === undefined) delete process.env.CCR_NO_HEADLESS_SPAWN; else process.env.CCR_NO_HEADLESS_SPAWN = prevHeadless;
    clearWakeupServiceForTest();
    await srv.close().catch(() => {});
    rmSync(D3, { recursive: true, force: true });
  }
}

for (const d of [...gDirs, ...zDirs]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 尽力而为 */ } }

console.log(`\nwakeup: ${pass} ok / ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
