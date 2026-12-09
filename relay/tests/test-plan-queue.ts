// v8-M3-S1 plan-queue（t-b563dc2a）——上游规划队列 Q1 最小版测试锚。
// 分组：
//   G 组  三铁律闸（gateCheckBrief）：缺节×2 / 无行号锚 / 全过（brief 走 -stdin 的机器化闸面）
//   M 组  状态机（QUEUE_TRANSITIONS/canTransition/transitionItem）：全合法路径 + 非法迁移
//         响亮报错 + draft→queued 隐含重过闸（仍缺节=拦）+ id/slug 双寻址
//   E 组  入队（enqueueItem）：必填四闸 / 自依赖拒 / 非 draft 覆盖拒 / 同 slug draft 覆盖保 id
//   R 组  release 三序（releaseOrder）：拓扑序 / 优先级 / 批次字典序+created_at 稳定 /
//         环检测 blocked / 缺依赖 blocked / batch 过滤 / held·draft·dispatched 不入池
//   H 组  hold/unhold 往返（queued→held→queued，hold_reason 记/清）
//   F 组  文件域（loadPlanQueue/savePlanQueue）：tmp+rename 原子（落盘后无 .tmp 残留）/
//         坏 JSON 容忍空态 / round-trip 字段保真
//   r-fix 增组（t-9f318b29 三路审查收批修）：
//   E10  gid 入队落位＋round-trip；R9/R10 分层 Kahn 跨层不重排（B-1）/层内序仍生效；
//   D 组  依赖复查（unmetDeps，A R1）：上游受理失败（保持 queued）→依赖者判未解锁；
//   F7/F8 坏 JSON 告警备份（C P2-2：notice+备份文件+二次 load 干净）/逐单落盘中断恢复
//         语义（C P2-1：部分进度 dispatched 持久、未派单保持 queued）
// 直跑：env -u CCR_ORG_DIR npx tsx tests/test-plan-queue.ts
import { mkdtempSync, readFileSync, rmSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  QUEUE_TRANSITIONS, canTransition, gateCheckBrief, enqueueItem, transitionItem, releaseOrder,
  loadPlanQueue, loadPlanQueueDetailed, savePlanQueue, unmetDeps, nextRunAt, type QueueItem, type EnqueueInput,
} from "../src/plan-queue.js";

let pass = 0, fail = 0;
function ok(cond: boolean, name: string) {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.error("  FAIL " + name); }
}
function throws(fn: () => unknown, name: string, needle?: string) {
  try { fn(); ok(false, name + "（未抛）"); }
  catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    ok(!needle || msg.includes(needle), name + (needle ? `（含「${needle}」）` : `（${msg.slice(0, 50)}）`));
  }
}
const dir = mkdtempSync(join(tmpdir(), "plan-queue-test-"));

// 合格 brief（过闸模板：双必需节+file:line 锚）
const GOOD_BRIEF = `# 演练单

## 任务步骤
1. 实读 relay/src/org.ts:1141 邻域后动手。

## 验收点
- 回执末行格式正确。`;
// 缺验收点节
const NO_ACCEPT = `# 单\n## 任务步骤\n1. 见 relay/src/plan-queue.ts:1。`;
// 无行号锚
const NO_ANCHOR = `# 单\n## 任务步骤\n做点事\n## 验收点\n做好了`;

// ---------- G 三铁律闸 ----------
console.log("plan-queue G 闸");
{
  const g1 = gateCheckBrief(GOOD_BRIEF);
  ok(g1.passed && g1.errors.length === 0, "G1 合格 brief 过闸（任务步骤+验收点+file:line 锚）");
  const g2 = gateCheckBrief(NO_ACCEPT);
  ok(!g2.passed && g2.errors.some((e) => e.includes("验收点")), "G2 缺「验收点」节拦（" + g2.errors[0].slice(0, 24) + "…）");
  const g3 = gateCheckBrief("## 任务步骤\nx\n## 验收点\ny");
  ok(!g3.passed && g3.errors.some((e) => e.includes("行号锚")), "G3 无行号锚拦（夜间派发零盲找）");
  const g4 = gateCheckBrief(NO_ANCHOR);
  ok(!g4.passed && g4.errors.length === 1 && g4.errors[0].includes("行号锚"), "G4 双节全但无锚=单错拦");
}

// ---------- E 入队 ----------
console.log("plan-queue E 入队");
const t0 = 1_700_000_000_000;
const mk = (over: Partial<EnqueueInput>): EnqueueInput => ({
  slug: "s1", title: "T", anchor: "/tmp/proj", brief: GOOD_BRIEF, ...over,
});
{
  let { items, item } = enqueueItem([], mk({}), t0);
  ok(item.status === "queued" && item.gate.passed, "E1 闸过=直接 queued（可直接 release）");
  ok(items.length === 1 && item.id.startsWith("q-") && item.created_at === t0, "E1b id 前缀 q-+created_at 落位");
  throws(() => enqueueItem([], mk({ slug: "" })), "E2 slug 空拒");
  throws(() => enqueueItem([], mk({ title: "" })), "E3 title 空拒");
  throws(() => enqueueItem([], mk({ anchor: "" })), "E4 anchor 空拒");
  throws(() => enqueueItem([], mk({ brief: "" })), "E5 brief 空拒");
  throws(() => enqueueItem([], mk({ depends_on: ["s1"] })), "E6 自依赖拒（环防线前置）");
  const { items: items2, item: d1 } = enqueueItem(items, mk({ slug: "draft1", brief: NO_ACCEPT }), t0 + 1);
  ok(d1.status === "draft" && !d1.gate.passed, "E7 闸不过=draft 留修改");
  const { items: items3, item: cov } = enqueueItem(items2, mk({ slug: "draft1", title: "修好了", brief: GOOD_BRIEF }), t0 + 2);
  ok(cov.status === "queued" && cov.id === d1.id && cov.created_at === d1.created_at, "E8 同 slug 重 write 覆盖 draft（id/created_at 保持）");
  throws(() => enqueueItem(items3, mk({ slug: "s1" })), "E9 非 draft 态覆盖拒（在途单不可静默改写）", "非 draft");
  const { item: gItem } = enqueueItem([], mk({ slug: "sg", gid: "pg-test-1" }), t0);
  ok(gItem.gid === "pg-test-1", "E10 gid 入队落位（r-fix B-2：组派通道字段——release 透传 dispatchWorker）");
}

// ---------- M 状态机 ----------
console.log("plan-queue M 状态机");
{
  // 全合法路径逐条（表驱动）
  const legal: Array<[QueueItem["status"], QueueItem["status"]]> = [
    ["draft", "queued"], ["draft", "ready"], ["ready", "queued"],
    ["queued", "dispatched"], ["queued", "held"], ["held", "queued"],
    ["dispatched", "done"], ["dispatched", "failed"],
  ];
  let n = 0;
  for (const [from, to] of legal) { ok(canTransition(from, to), `M1.${++n} 合法 ${from}→${to}`); }
  const illegal: Array<[QueueItem["status"], QueueItem["status"]]> = [
    ["done", "queued"], ["failed", "queued"], ["done", "done"],
    ["draft", "dispatched"], ["queued", "done"], ["held", "dispatched"], ["queued", "failed"], ["ready", "held"],
  ];
  let m = 0;
  for (const [from, to] of illegal) { ok(!canTransition(from, to), `M2.${++m} 非法 ${from}→${to} 拒`); }
  // transitionItem：非法迁移响亮报错 + draft→queued 隐含重过闸
  const base = enqueueItem([], mk({ slug: "m1" }), t0).items;
  throws(() => transitionItem(base, "m1", "done"), "M3 queued→done 非法迁移响亮报错", "非法迁移");
  throws(() => transitionItem(base, "不存在", "held"), "M4 未知项报错", "不存在");
  const draftItems = enqueueItem([], mk({ slug: "md", brief: NO_ACCEPT }), t0).items;
  throws(() => transitionItem(draftItems, "md", "queued"), "M5 draft→queued 隐含重过闸（仍缺节=拦）", "重过闸未过");
  const readyItems = enqueueItem([], mk({ slug: "mr", brief: NO_ACCEPT }), t0).items;
  const { items: ready1 } = transitionItem(readyItems, "mr", "ready", t0 + 1);
  ok(ready1[0].status === "ready", "M6 draft→ready 合法（外部编排器分步入队保留位）");
  // id/slug 双寻址
  const { item: byId } = transitionItem(base, base[0].id, "held", t0 + 2);
  ok(byId.status === "held", "M7 id 寻址迁移");
  throws(() => transitionItem(transitionItem(base, base[0].id, "held", t0 + 2).items, base[0].slug, "dispatched"), "M8 slug 寻址+held→dispatched 非法拒", "非法迁移");
}

// ---------- R release 三序 ----------
console.log("plan-queue R 三序");
{
  const mkItem = (slug: string, over: Partial<QueueItem>): QueueItem => ({
    id: "q-" + slug, slug, title: slug, anchor: "/tmp/p", brief: GOOD_BRIEF,
    status: "queued", gate: { checked_at: t0, passed: true, errors: [] }, depends_on: [],
    created_at: t0, updated_at: t0, ...over,
  });
  // R1 拓扑序：B depends A → A 先
  const r1 = releaseOrder([mkItem("a", {}), mkItem("b", { depends_on: ["a"] })]);
  ok(r1.order.length === 2 && r1.order[0].slug === "a" && r1.order[1].slug === "b", "R1 拓扑序（依赖先行）");
  // R2 优先级：P0 先于无优先级先于 P2
  const r2 = releaseOrder([mkItem("p2", { priority: "P2" }), mkItem("none", {}), mkItem("p0", { priority: "P0" })]);
  ok(r2.order.map((x) => x.slug).join(",") === "p0,p2,none", "R2 优先级序（标注插队 P0→P2，无标注殿后 FIFO——缺省=常规不插队）");
  // R3 批次字典序+created_at 稳定
  const r3 = releaseOrder([mkItem("late", { batch: "b2", created_at: t0 + 9 }), mkItem("early", { batch: "b2", created_at: t0 }), mkItem("aa", { batch: "b1" })]);
  ok(r3.order.map((x) => x.slug).join(",") === "aa,early,late", "R3 批次字典序→created_at FIFO 稳定");
  // R4 环检测
  const r4 = releaseOrder([mkItem("x", { depends_on: ["y"] }), mkItem("y", { depends_on: ["x"] })]);
  ok(r4.order.length === 0 && r4.blocked.length === 2 && r4.blocked.every((b) => b.why.includes("环")), "R4 依赖成环=双双 blocked 不炸整批");
  // R5 缺依赖（池外）
  const r5 = releaseOrder([mkItem("z", { depends_on: ["ghost"] })]);
  ok(r5.order.length === 0 && r5.blocked[0].why.includes("不在队列"), "R5 依赖项不在队列=blocked（" + r5.blocked[0].why.slice(0, 16) + "…）");
  // R6 已 dispatched 依赖解锁后继
  const r6 = releaseOrder([mkItem("done-dep", { status: "dispatched" }), mkItem("c", { depends_on: ["done-dep"] })]);
  ok(r6.order.length === 1 && r6.order[0].slug === "c", "R6 依赖已 dispatched=解锁后继（在途即让路）");
  // R7 池过滤：held/draft/failed 不入池
  const r7 = releaseOrder([mkItem("h", { status: "held" }), mkItem("d", { status: "draft" }), mkItem("f", { status: "failed" }), mkItem("ok1", {})]);
  ok(r7.order.length === 1 && r7.order[0].slug === "ok1", "R7 held/draft/failed 不入 release 池");
  // R8 batch 过滤
  const r8 = releaseOrder([mkItem("in", { batch: "夜一" }), mkItem("out", { batch: "夜二" })], { batch: "夜一" });
  ok(r8.order.length === 1 && r8.order[0].slug === "in", "R8 --batch 过滤（夜一单放）");
  // R9 跨层不重排（r-fix B-1）：b(P0) depends a(P2)——分层 Kahn 层间恒拓扑先行，
  // 旧版全域优先级终排会出 [b,a]（B 路 V1 实证），修后 a 恒先
  const r9 = releaseOrder([mkItem("dep-b", { priority: "P0", depends_on: ["dep-a"] }), mkItem("dep-a", { priority: "P2" })]);
  ok(r9.order.map((x) => x.slug).join(",") === "dep-a,dep-b", "R9 跨层不重排（拓扑先行＞优先级——depends_on 语义强保证）");
  // R10 层内序仍生效：L1=[m1(P2), m2(P0)] 层内排 m2 先；m3(dep m1) 落 L2 殿后
  const r10 = releaseOrder([mkItem("m1", { priority: "P2" }), mkItem("m2", { priority: "P0" }), mkItem("m3", { depends_on: ["m1"] })]);
  ok(r10.order.map((x) => x.slug).join(",") === "m2,m1,m3", "R10 层内优先级生效+依赖单落次层（分层 Kahn 双保证）");
}

// ---------- D 依赖复查（r-fix A R1：unmetDeps——release 循环逐单复查用） ----------
console.log("plan-queue D 依赖复查");
{
  const mkQ = (slug: string, status: QueueItem["status"]): QueueItem => ({
    id: "q-" + slug, slug, title: slug, anchor: "/tmp/p", brief: GOOD_BRIEF,
    status, gate: { checked_at: t0, passed: true, errors: [] }, depends_on: [],
    created_at: t0, updated_at: t0,
  });
  ok(unmetDeps([mkQ("a", "queued")], ["a"]).length === 1, "D1 上游受理失败保持 queued=未解锁（依赖者跳过的判据）");
  ok(unmetDeps([mkQ("a", "dispatched")], ["a"]).length === 0, "D2 上游 dispatched=解锁（在途即让路——Kahn 同口径）");
  ok(unmetDeps([mkQ("a", "done")], ["a"]).length === 0, "D3 上游 done=解锁");
  ok(unmetDeps([mkQ("a", "dispatched")], []).length === 0, "D4 无依赖恒可派");
  ok(unmetDeps([mkQ("a", "dispatched"), mkQ("b", "queued")], ["a", "b"]).join(",") === "b", "D5 混合依赖只报未解锁项（b 保持 queued 拦后继）");
  ok(unmetDeps([mkQ("a", "dispatched")], ["ghost"]).length === 1, "D6 缺项依赖按未解锁计（保守——循环内不可达，pre-pass 已 blocked）");
}

// ---------- H hold/unhold ----------
console.log("plan-queue H hold");
{
  const items = enqueueItem([], mk({ slug: "h1" }), t0).items;
  const held = transitionItem(items, "h1", "held", t0 + 1, { hold_reason: "等拍板" });
  ok(held.item.status === "held" && held.item.hold_reason === "等拍板", "H1 hold 记原因");
  const back = transitionItem(held.items, "h1", "queued", t0 + 2, { hold_reason: "" });
  ok(back.item.status === "queued" && back.item.hold_reason === "", "H2 unhold 往返+原因清空");
  throws(() => transitionItem(held.items, "h1", "dispatched"), "H3 held→dispatched 拒（必须先 unhold）", "非法迁移");
}

// ---------- F 文件域 ----------
console.log("plan-queue F 文件域");
{
  const items = enqueueItem([], mk({ slug: "f1", gid: "pg-rt", batch: "批一", priority: "P1", token_estimate: 12345, depends_on: ["f0"] }), t0).items;
  ok(savePlanQueue(items, dir), "F1 原子写成功");
  ok(!existsSync(join(dir, "plan-queue.json.tmp")), "F2 tmp 不残留（rename 落定）");
  const back = loadPlanQueue(dir);
  ok(back.length === 1 && back[0].slug === "f1" && back[0].gid === "pg-rt" && back[0].batch === "批一" && back[0].priority === "P1" && back[0].token_estimate === 12345 && back[0].depends_on[0] === "f0", "F3 round-trip 字段保真（gid/batch/priority/estimate/deps）");
  ok(loadPlanQueue(mkdtempSync(join(tmpdir(), "pq-empty-"))) .length === 0, "F4 无文件=空态");
  const badDir = mkdtempSync(join(tmpdir(), "pq-bad-"));
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(badDir, "plan-queue.json"), "{ 坏 json", "utf-8");
  ok(loadPlanQueue(badDir).length === 0, "F5 坏 JSON 容忍空态（读侧防御绝不抛）");
  const raw = JSON.parse(readFileSync(join(dir, "plan-queue.json"), "utf-8")) as { items: QueueItem[] };
  ok(Array.isArray(raw.items) && raw.items.length === 1, "F6 文件形状 {items:[...]}（boards 惯例同款）");
  // F7 坏 JSON 告警备份（r-fix C P2-2）：notice 携带损坏事件+备份文件留原内容+二次 load 干净空态
  const badDir2 = mkdtempSync(join(tmpdir(), "pq-bad2-"));
  writeFileSync(join(badDir2, "plan-queue.json"), "{ 半写垃圾", "utf-8");
  const notice = loadPlanQueueDetailed(badDir2);
  ok(notice.items.length === 0 && !!notice.corrupted && notice.corrupted.backup.includes(".bad-"), "F7a 坏 JSON=notice 携带损坏事件（backup=.bad-<epoch> 路径）");
  ok(existsSync(notice.corrupted!.backup) && readFileSync(notice.corrupted!.backup, "utf-8") === "{ 半写垃圾", "F7b 备份文件留原内容（不再被下一笔写穿无声覆盖）");
  ok(!existsSync(join(badDir2, "plan-queue.json")) && loadPlanQueueDetailed(badDir2).corrupted === undefined, "F7c 原文件已挪走+二次 load 干净空态（无二次告警）");
  const badShape = mkdtempSync(join(tmpdir(), "pq-shape-"));
  writeFileSync(join(badShape, "plan-queue.json"), JSON.stringify({ items: "不是数组" }), "utf-8");
  ok(loadPlanQueueDetailed(badShape).corrupted !== undefined, "F7d 合法 JSON 但形状坏（items 非数组）同走损坏通道");
  // F8 逐单落盘中断恢复语义（r-fix C P2-1）：a 派发迁移即持久——「中断在 b 之前」重读，
  // a=dispatched 不回跳、b=queued 待放（stale-queued 重复派发窗口收窄到单笔的域件层根据）
  const crashDir = mkdtempSync(join(tmpdir(), "pq-crash-"));
  const two = [...enqueueItem([], mk({ slug: "ca", gid: "pg-rt" }), t0).items, ...enqueueItem([], mk({ slug: "cb", gid: "pg-rt" }), t0 + 1).items];
  savePlanQueue(two, crashDir); // 循环前全量落盘（基线）
  const afterA = transitionItem(loadPlanQueue(crashDir), "ca", "dispatched", t0 + 2, { dispatch_id: "d-ca", dispatched_at: t0 + 2 }).items;
  savePlanQueue(afterA, crashDir); // ← 逐单落盘：a 派发后立即写（循环中断点模拟）
  const reread = loadPlanQueue(crashDir);
  ok(reread.find((x) => x.slug === "ca")?.status === "dispatched" && reread.find((x) => x.slug === "ca")?.dispatch_id === "d-ca", "F8a 中断后 a 的 dispatched 态持久（不回跳 queued——重放不重复派发）");
  ok(reread.find((x) => x.slug === "cb")?.status === "queued", "F8b 未派单 b 保持 queued（重放从断点续派）");
}

// ---------- B 组（v8-M3 收口后批 t-a19f7ad1）：失败重试腿 R2/R3——退避真推进＋读合并＋成功写不吞腿 ----------
console.log("plan-queue B 重试腿");
{
  const bDir = mkdtempSync(join(tmpdir(), "pq-backoff-"));
  const mkQ = (slug: string, status: QueueItem["status"], updated_at: number, over: Partial<QueueItem> = {}): QueueItem => ({
    id: "q-" + slug, slug, title: slug, anchor: "/tmp/p", brief: GOOD_BRIEF, status,
    gate: { checked_at: t0, passed: true, errors: [] }, depends_on: [], created_at: t0, updated_at, ...over,
  });
  // 假时钟：截 setTimeout 记 delay 序（不自动触发——手动 fireNext 推进腿，防 0ms 风暴）＋记 unref。
  // pq-causal 加固（#277 审查 P4-2）：clearTimeout 功能化（标 cleared）而非 no-op——真
  // clearTimeout 语义=该 timer 已死，fireNext 跳过已清记录（陈旧腿不再被打出）；「clear 挪到
  // 新 setTimeout 之后清掉新腿 timer＝静默停摆」类回归会以活 timer 缺席/退避序断裂显形成红。
  const g = globalThis as unknown as { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
  const origST = g.setTimeout;
  const origCT = g.clearTimeout;
  const fired: Array<{ ms: number; unrefed: boolean }> = [];
  let unrefCalls = 0;
  interface FakeTimer { fn: () => void; rec: { ms: number; unrefed: boolean }; cleared: boolean; unref: () => void; ref: () => void; hasRef: () => boolean }
  const pendingTimers: FakeTimer[] = [];
  g.setTimeout = ((fn: () => void, ms?: number) => {
    const rec = { ms: ms ?? 0, unrefed: false };
    const holder: FakeTimer = { fn, rec, cleared: false, unref: () => { rec.unrefed = true; unrefCalls++; }, ref: () => {}, hasRef: () => true };
    pendingTimers.push(holder);
    return holder as unknown as NodeJS.Timeout;
  }) as typeof setTimeout;
  g.clearTimeout = ((h: unknown) => { const t = h as FakeTimer | undefined; if (t) t.cleared = true; }) as typeof clearTimeout;
  const fireNext = async () => {
    let t = pendingTimers.shift();
    while (t && t.cleared) t = pendingTimers.shift(); // 跳过已清（真 clearTimeout 语义——陈旧腿不打出）
    if (t) { fired.push(t.rec); t.fn(); }
    await new Promise((r) => origST(r, 3));
  };
  const warns: string[] = []; const errs: string[] = [];
  const origWarn = console.warn; const origErr = console.error;
  // FLAKE-MATRIX 12-09 修①（flake-matrix-sweep-2026-12-09.md §修法清单）：补丁窗内 ok(false)
  // 的「  FAIL …」行原被并入 errs 静默吞掉（root 跑法实测 24 红零诊断行）——诊断行直通
  // origErr，产品噪音仍捕获（B3/B3b 的 errs 断言不受污染：FAIL 行不再入 errs）
  const patchedErr = ((m: unknown) => { const s = String(m); if (s.startsWith("  FAIL ")) origErr(s); else errs.push(s); }) as typeof console.error;
  console.warn = ((m: unknown) => { warns.push(String(m)); }) as typeof console.warn;
  console.error = patchedErr;
  try {
    // B1-B4 R2 退避推进：chmod 0o555 模拟盘满（写 tmp 抛 EACCES）——连败 4 轮 delay 1s→4s→16s→16s
    chmodSync(bDir, 0o555);
    const itemsA = [mkQ("a1", "queued", t0), mkQ("a2", "dispatched", t0 + 5, { dispatch_id: "d-a2" })];
    ok(savePlanQueue(itemsA, bDir) === false && warns.length === 1, "B1 盘故障首写失败（false+warn 一条）");
    ok(pendingTimers.length === 1 && !pendingTimers[0]!.cleared, "B1b P4-2：失败挂腿 timer 存活未清（clearTimeout 功能化锚——同 dir 重挂若清掉新腿＝停摆，B2 退避序必断）");
    for (let i = 0; i < 3; i++) await fireNext(); // 腿触发→再败→重挂（3 轮）
    ok(fired.map((r) => r.ms).join(",") + "," + String(pendingTimers[pendingTimers.length - 1]?.rec.ms ?? fired[fired.length - 1]?.ms ?? 0) === "1000,4000,16000,16000", `B2 退避真推进（fire 序 ${fired.map((r) => r.ms).join(",")}＋挂起 ${pendingTimers[pendingTimers.length - 1]?.rec.ms}——R2 修复前恒 1s）`);
    ok(errs.length >= 1 && errs[errs.length - 1].includes("x4") && errs[errs.length - 1].includes("勿据 org queue list 重放"), "B3 attempt≥3 升 error 高噪＋真态披露（「内存态仍权威」失实话术退役）");
    ok(errs.some((e) => e.includes("已派发未落盘单：a2")), "B3b 披露在途派发单 ids（a2——重放防线的人话面）");
    ok(warns.every((w) => w.includes("重试腿合并落盘")) && fired.every((r) => r.unrefed) && unrefCalls >= 4, "B4 timer.unref 逐腿落位＋warn 文案含 merge 语义（挂起腿不阻进程退出）");
    // B5 R3 读合并：腿挂起期间 load 读到真值（a2 dispatched 可见——后续命令不基于陈旧盘操作）
    const seen = loadPlanQueue(bDir);
    ok(seen.some((x) => x.slug === "a2" && x.status === "dispatched") && seen.some((x) => x.slug === "a1"), "B5 读合并（腿挂起期 load 见 a1+a2 真值——「对已派发单 hold」类陈旧前提操作被状态机闸自然拒）");
    // B6-B7 R3 主断言：盘恢复→B 命令（独立项 b1）成功写→腿不被静默取消→触发后 A 迁移补回
    chmodSync(bDir, 0o755);
    const pendingBefore = pendingTimers.length; // 成功写前腿挂起数（≥1）
    ok(pendingBefore >= 1, "B6a 前置：腿在挂起（timer 未清）");
    ok(savePlanQueue([mkQ("b1", "queued", t0 + 10)], bDir) === true, "B6b 盘恢复后 B 命令成功写（b1——不含 a2 迁移）");
    ok(pendingTimers.length === pendingBefore, "B6c 成功写不静默取消在途腿（R3 修复前：clearTimeout 吞 A 的回写）");
    await fireNext(); // 触发挂起腿：merge 落盘
    const disk = JSON.parse(readFileSync(join(bDir, "plan-queue.json"), "utf-8")) as { items: QueueItem[] };
    ok(disk.items.some((x) => x.slug === "a2" && x.status === "dispatched" && x.dispatch_id === "d-a2") && disk.items.some((x) => x.slug === "b1"), "B7 腿 merge 落盘：A 的 dispatched 迁移补回＋B 的新增项不丢（R3 主断言——双向零吞）");
    ok(pendingTimers.length === 0, "B8 腿自清（merge 落盘成功涵盖挂起迁移——sig 判据）后无残留 timer");
    const after = loadPlanQueue(bDir);
    ok(after.some((x) => x.slug === "a2" && x.status === "dispatched"), "B9 腿清后 load 读纯盘（a2 dispatched 已真落盘——非合并虚影）");
  } finally {
    g.setTimeout = origST;
    g.clearTimeout = origCT;
    console.warn = origWarn; console.error = origErr;
    try { chmodSync(bDir, 0o755); } catch {}
    try { rmSync(bDir, { recursive: true, force: true }); } catch {}
  }
}

// ---------- N 组（v8-M3-S2）：nextRunAt cron 投影纯函数 ----------
console.log("plan-queue N cron 投影");
{
  const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo, d, h, mi, 0, 0).getTime();
  // N1 每日 00:30：从任一时刻算下一窗
  ok(nextRunAt("30 0 * * *", at(2026, 5, 15, 9, 0)) === at(2026, 5, 16, 0, 30), "N1a 每日 00:30——日间起点算到次日首窗");
  ok(nextRunAt("30 0 * * *", at(2026, 5, 15, 0, 0)) === at(2026, 5, 15, 0, 30), "N1b 当日窗前起点算到当日窗");
  ok(nextRunAt("30 0 * * *", at(2026, 5, 15, 0, 30)) === at(2026, 5, 16, 0, 30), "N1c 恰在窗上=严格晚于 from（下一窗）");
  // N2 跨午夜窗（组合段 0-8 闭区间语义不变；回绕 22-8 r-fix F3 后半开≡22-23,0-7——见 N5d）
  ok(nextRunAt("* 22-23,0-8 * * *", at(2026, 5, 15, 9, 0)) === at(2026, 5, 15, 22, 0), "N2a 跨午夜组合——日间 9 点起点→当日 22:00 开窗");
  ok(nextRunAt("* 22-23,0-8 * * *", at(2026, 5, 15, 23, 59)) === at(2026, 5, 16, 0, 0), "N2b 跨午夜组合——23:59 起点→次日 00:00（窗内续接过午夜）");
  ok(nextRunAt("* 22-8 * * *", at(2026, 5, 15, 9, 0)) === at(2026, 5, 15, 22, 0), "N2c 回绕区间 22-8（a>b 跨零点回绕，半开远端排他——≡22-23,0-7，见 N5d）");
  ok(nextRunAt("* 22-8 * * *", at(2026, 5, 15, 3, 0)) === at(2026, 5, 15, 3, 1), "N2d 窗内起点=下一分钟（窗内连拍）");
  // N3 非法域响亮拒
  throws(() => nextRunAt("* * 5 * *", 0), "N3a dom 非 * 拒（最小子集并列支持面）", "仅支持 *");
  throws(() => nextRunAt("* * * 3 *", 0), "N3b month 非 * 拒", "仅支持 *");
  throws(() => nextRunAt("* * * * 1", 0), "N3c dow 非 * 拒", "仅支持 *");
  throws(() => nextRunAt("30 0", 0), "N3d 字段数≠5 拒", "5 字段");
  throws(() => nextRunAt("61 0 * * *", 0), "N3e minute 越界拒", "越界");
  // N4 步进
  ok(nextRunAt("*/15 * * * *", at(2026, 5, 15, 9, 7)) === at(2026, 5, 15, 9, 15), "N4a 步进 */15——:07→:15");
  ok(nextRunAt("*/15 9-17 * * *", at(2026, 5, 15, 18, 0)) === at(2026, 5, 16, 9, 0), "N4b 小时区间+步进——17 点后起点→次日 9 点开窗");
  // N5（r-fix F3，t-841671fc）：回绕段远端排他——22-8 ≡ {22,23,0..7}（不含 8），与头注
  // 宣称及窗闸半开 [from,to)（wakeup.ts 谓词窗/执行器窗闸）三处对齐。旧闭区间：08:00
  // 起点投影 08:01（8 时整段 cron 命中×窗闸拒=逐拍空转）＋`30 22-8` 的 08:30 拍永久被拒。
  ok(nextRunAt("* 22-8 * * *", at(2026, 5, 15, 8, 0)) === at(2026, 5, 15, 22, 0), "N5a 主反例：08:00 起点→当日 22:00（旧闭区间=08:01——8 时不再命中，边界拍不丢不空转）");
  ok(nextRunAt("* 22-8 * * *", at(2026, 5, 15, 7, 59)) === at(2026, 5, 15, 22, 0), "N5b 07:59 起点→22:00（8 时整段跳过——端点 8 不含，与窗闸 [22,8) 同集）");
  ok(nextRunAt("30 22-8 * * *", at(2026, 5, 15, 8, 0)) === at(2026, 5, 15, 22, 30), "N5c `30 22-8`：08:30 拍不再存在→22:30（旧=08:30 cron 命中而被半开窗闸永久拒）");
  {
    let eq = true;
    for (const [h, mi] of [[8, 0], [7, 59], [3, 30], [9, 15], [21, 59], [23, 59], [0, 0], [22, 0]] as const) {
      const t = at(2026, 5, 15, h, mi);
      if (nextRunAt("* 22-8 * * *", t) !== nextRunAt("* 22-23,0-7 * * *", t)) { eq = false; break; }
    }
    ok(eq, "N5d 端点等价探针：* 22-8 ≡ * 22-23,0-7（八采样点投影一致——回绕半开与组合段同集）");
  }
  ok(nextRunAt("50-10/5 * * * *", at(2026, 5, 15, 12, 7)) === at(2026, 5, 15, 12, 50), "N5e 步进回绕两段各起＋远端排他：50-10/5={50,55,0,5}（不含 10）——:07→:50（旧闭区间含 10→:10）");
  ok(nextRunAt("* 22-0 * * *", at(2026, 5, 15, 0, 30)) === at(2026, 5, 15, 22, 0), "N5f 回绕 b==lo（22-0）＝{22,23} 第二段空——00:30→22:00（与窗闸 [22,0) 同集；旧闭区间=00:31）");
}

// ---------- C 组（pq-tie-guard · PM 亲接＋pq-causal · DEV-168）：F1 同毫秒平局盘面赢＋F2 跨 dir
// 防劫持＋P3-1 同毫秒合法迁移不被陈旧盘面压掉（seq 因果序）＋P4-2 接管 clearTimeout 时序锚 ----------
console.log("plan-queue C 平局/跨dir/因果序");
{
  const mkQ = (slug: string, status: QueueItem["status"], updated_at: number, over: Partial<QueueItem> = {}): QueueItem => ({
    id: "q-" + slug, slug, title: slug, anchor: "/tmp/p", brief: GOOD_BRIEF, status,
    gate: { checked_at: t0, passed: true, errors: [] }, depends_on: [], created_at: t0, updated_at, ...over,
  });
  const g = globalThis as unknown as { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
  const origST = g.setTimeout;
  const origCT = g.clearTimeout;
  // 假时钟同 B 组加固（#277 审查 P4-2）：clearTimeout 功能化（标 cleared）＋fireNext 跳过已清
  interface FakeTimer { fn: () => void; rec: { ms: number; unrefed: boolean }; cleared: boolean; unref: () => void; ref: () => void; hasRef: () => boolean }
  const pendingTimers: FakeTimer[] = [];
  g.setTimeout = ((fn: () => void, ms?: number) => {
    const rec = { ms: ms ?? 0, unrefed: false };
    const holder: FakeTimer = { fn, rec, cleared: false, unref: () => { rec.unrefed = true; }, ref: () => {}, hasRef: () => true };
    pendingTimers.push(holder);
    return holder as unknown as NodeJS.Timeout;
  }) as typeof setTimeout;
  g.clearTimeout = ((h: unknown) => { const t = h as FakeTimer | undefined; if (t) t.cleared = true; }) as typeof clearTimeout;
  const fireNext = async () => {
    let t = pendingTimers.shift();
    while (t && t.cleared) t = pendingTimers.shift();
    if (t) { t.fn(); }
    await new Promise((r) => origST(r, 3));
  };
  /** 场景隔离：前置场景的挂起 timer 全部标已清（模拟进程重启后新场景——pqRetry 槽继承但旧 timer 不再 fire） */
  const retireStale = () => { for (const y of pendingTimers) y.cleared = true; };
  const warns: string[] = []; const errs: string[] = [];
  const origWarn = console.warn; const origErr = console.error;
  // FLAKE-MATRIX 12-09 修①同款：C 组补丁窗内 FAIL 行直通（同 B 组，见上注）
  console.warn = ((m: unknown) => { warns.push(String(m)); }) as typeof console.warn;
  console.error = ((m: unknown) => { const s = String(m); if (s.startsWith("  FAIL ")) origErr(s); else errs.push(s); }) as typeof console.error;
  // F1：同毫秒平局——盘面 done 不被腿 pending dispatched 复活（B 路探针回归锚）
  const cDir = mkdtempSync(join(tmpdir(), "pq-tie-"));
  try {
    ok(savePlanQueue([mkQ("x", "done", 1000)], cDir) === true, "C1 前置：盘面落 x done@1000（经状态机的版本）");
    chmodSync(cDir, 0o555);
    ok(savePlanQueue([mkQ("x", "dispatched", 1000, { dispatch_id: "d-x" })], cDir) === false, "C2 前置：同毫秒 dispatched 写失败→腿挂起（pending dispatched@1000）");
    ok(pendingTimers.length === 1, "C2b 腿在挂起");
    chmodSync(cDir, 0o755);
    await fireNext(); // 腿触发：merge(pending dispatched@1000, disk done@1000)——平局
    const after = loadPlanQueue(cDir);
    ok(after.some((y) => y.slug === "x" && y.status === "done"), "C3 F1 主断言：同毫秒平局盘面赢——done 不复活回 dispatched（修复前 >= pending 胜出=复活）");
    ok(pendingTimers.length === 0, "C4 腿自清无残留");
    // F2-a：跨 dir 接管——旧腿补写失败被弃（dir1 持续盘故障），新腿只含 dir2 项
    const d1 = mkdtempSync(join(tmpdir(), "pq-xd1-"));
    const d2 = mkdtempSync(join(tmpdir(), "pq-xd2-"));
    try {
      ok(savePlanQueue([mkQ("a1", "queued", 2000)], d1) === true, "C5 前置：d1 落 a1");
      chmodSync(d1, 0o555);
      ok(savePlanQueue([mkQ("a1", "dispatched", 2005, { dispatch_id: "d-a1" })], d1) === false, "C6 d1 失败→腿挂 d1");
      chmodSync(d2, 0o555);
      ok(savePlanQueue([mkQ("b1", "queued", 2010)], d2) === false, "C7 d2 失败→跨 dir 接管（d1 补写仍 EACCES）");
      // P4-2（pq-causal，#277 审查）：「接管前 clearTimeout」时序锚——代码序必须 clear(旧 d1
      // timer)→跨 dir 补写→换槽→挂新 timer。回归把 clear 挪到新 setTimeout 之后（清掉新腿
      // timer＝静默停摆）：活 timer 数 0 → C7b 红；旧 timer 未清（dangling）→ C7b 排他半红。
      const liveAfterTakeover = pendingTimers.filter((y) => !y.cleared);
      ok(liveAfterTakeover.length === 1 && pendingTimers.some((y) => y.cleared), "C7b P4-2：接管后恰一活 timer（新 d2 腿）＋旧 d1 timer 已清（挪序清新腿→停摆必红）");
      const noiseBefore = warns.length + errs.length;
      await fireNext(); // 活 timer 直驱：d2 腿真的会重试（d2 仍 0o555→再败重挂）——停摆形此处无可 fire
      ok(warns.length + errs.length > noiseBefore && pendingTimers.filter((y) => !y.cleared).length === 1, "C7c P4-2：新腿 timer 可驱动（fire→d2 再败有声＋重挂活 timer 恰一）——静默停摆必红");
      ok(errs.some((e) => e.includes("跨 dir 失败接管") && e.includes("被弃")), "C8 F2：旧腿补写失败响亮弃腿（不静默）");
      const leg2 = loadPlanQueue(d2); // 无文件：读合并返回 d2 腿 pending 真值
      ok(leg2.some((y) => y.slug === "b1") && !leg2.some((y) => y.slug === "a1"), "C9 F2 主断言：d2 腿只含 b1——a1 未被劫进异 dir 腿（修复前 mergePending 直接并入=劫持）");
      // F2-b：旧腿补写成功形（d1 恢复窗）——a1 迁移救回落盘，新腿照常挂 d2
      const d3 = mkdtempSync(join(tmpdir(), "pq-xd3-"));
      try {
        chmodSync(d2, 0o755); // 先放行 d2（新失败改打到 d3 时 d2 腿可补写）
        ok(savePlanQueue([mkQ("c1", "dispatched", 2020, { dispatch_id: "d-c1" })], d2) === true, "C10 前置：d2 恢复成功写（c1 迁移落盘；腿仍挂 d2——sig 未涵盖 b1）");
        chmodSync(d3, 0o555);
        ok(savePlanQueue([mkQ("e1", "queued", 2030)], d3) === false, "C11 d3 失败→跨 dir 接管（d2 可写=旧腿补写应成功）");
        ok(pendingTimers.filter((y) => !y.cleared).length === 1, "C11b P4-2：二次接管同守（d3 腿活 timer 恰一——每跳接管先清旧腿再挂新）");
        ok(warns.some((w) => w.includes("跨 dir 失败接管") && w.includes("补写落盘")), "C12 F2：旧腿补写成功有声（warn 在案）");
        const d2Disk = loadPlanQueue(d2);
        ok(d2Disk.some((y) => y.slug === "c1" && y.status === "dispatched") && d2Disk.some((y) => y.slug === "b1"), "C13 F2：旧腿挂起迁移救回落盘（b1 补写＋c1 在盘）");
        const leg3 = loadPlanQueue(d3);
        ok(leg3.some((y) => y.slug === "e1") && !leg3.some((y) => y.slug === "c1"), "C14 F2：d3 腿只含 e1（无跨 dir 污染）");
      } finally { try { chmodSync(d3, 0o755); } catch {} try { rmSync(d3, { recursive: true, force: true }); } catch {} }
    } finally { try { chmodSync(d1, 0o755); chmodSync(d2, 0o755); } catch {} try { rmSync(d1, { recursive: true, force: true }); rmSync(d2, { recursive: true, force: true }); } catch {} }
    // P3-1（pq-causal，#277 反方审查沙盒探针实锤）：同毫秒合法迁移被陈旧盘面压掉——修复前
    //（updated_at 平局盘面赢＝`>` 选边）n.status=queued | dispatch_id=undefined（在途派发对
    // 队列失明，后续 release 可重派）；修复后（seq 先比）dispatched 态＋dispatch_id 存活。
    // 构造走真实漏斗（enqueueItem→transitionItem），与生产 release 循环（session-manager
    // 逐单 transitionItem+savePlanQueue）同链，非手搓项。
    retireStale(); // 场景隔离：d3 腿遗留 timer 标已清（其 dir 已随上文清理，fire 无落点）
    const pDir = mkdtempSync(join(tmpdir(), "pq-p31-"));
    try {
      const T = t0 + 3_000;
      const enq = enqueueItem([], mk({ slug: "n" }), T); // 盘 queued@T（seq=1）
      ok(savePlanQueue(enq.items, pDir) === true, "C15 前置：盘面落 n queued@T（enqueue 漏斗 seq=1）");
      chmodSync(pDir, 0o555);
      const disp = transitionItem(enq.items, "n", "dispatched", T, { dispatch_id: "d-n", dispatched_at: T }); // 同毫秒迁移（seq=2）
      ok(savePlanQueue(disp.items, pDir) === false, "C16 前置：同毫秒 dispatched 写失败→腿挂（pending dispatched@T seq=2）");
      chmodSync(pDir, 0o755);
      await fireNext(); // 腿 merge：merge(pending seq=2, disk seq=1)——修复前平局盘面赢＝迁移被压
      const n31 = loadPlanQueue(pDir).find((y) => y.slug === "n");
      ok(n31?.status === "dispatched" && n31?.dispatch_id === "d-n" && n31?.seq === 2, "C17 P3-1 主断言：同毫秒合法迁移不被陈旧盘面压掉（dispatched 态＋dispatch_id 存活＋seq=2 落盘——修复前 n.status=queued | dispatch_id=undefined）");
      ok(pendingTimers.filter((y) => !y.cleared).length === 0, "C18 P3-1 腿自清无残留活 timer（sig 带 seq 后涵盖判据幂等保持——merge(P,E)≡E）");
    } finally { try { chmodSync(pDir, 0o755); } catch {} try { rmSync(pDir, { recursive: true, force: true }); } catch {} }
    // C19（P3-1 对称面补证）：F1 语义不随 seq 降级——盘 done@T seq=3（真实流：dispatched 写
    // 失败腿挂→读合并见 dispatched(seq2)→收割 done 迁移 seq3 落盘）vs 腿 pending 陈旧
    // dispatched@T seq=2：seq 判盘面因果更近，done 不被复活（与 C3 同向、seq 域补证——两方向同序）。
    retireStale();
    const fDir = mkdtempSync(join(tmpdir(), "pq-f1seq-"));
    try {
      ok(savePlanQueue([mkQ("fx", "done", 3000, { seq: 3 })], fDir) === true, "C19a 前置：盘面落 fx done@T seq=3（经状态机的版本）");
      chmodSync(fDir, 0o555);
      ok(savePlanQueue([mkQ("fx", "dispatched", 3000, { dispatch_id: "d-fx", seq: 2 })], fDir) === false, "C19b 前置：陈旧 dispatched@T seq=2 写失败→腿挂");
      chmodSync(fDir, 0o755);
      await fireNext(); // 腿 merge：seq 3>2 盘面赢（updated_at 同毫秒旧判据亦盘面赢——两判据同向）
      const fx = loadPlanQueue(fDir).find((y) => y.slug === "fx");
      ok(fx?.status === "done" && fx?.dispatch_id === undefined, "C19c F1 seq 域：done 不被陈旧 dispatched 复活（seq 3>2 盘面因果更近）");
      ok(pendingTimers.filter((y) => !y.cleared).length === 0, "C19d F1 seq 域腿自清无残留活 timer");
    } finally { try { chmodSync(fDir, 0o755); } catch {} try { rmSync(fDir, { recursive: true, force: true }); } catch {} }
  } finally {
    g.setTimeout = origST;
    g.clearTimeout = origCT;
    console.warn = origWarn; console.error = origErr;
    try { chmodSync(cDir, 0o755); } catch {}
    try { rmSync(cDir, { recursive: true, force: true }); } catch {}
  }
}

try { rmSync(dir, { recursive: true, force: true }); } catch {}
console.log(`\nPLAN-QUEUE TESTS: ${pass} pass / ${fail} fail`);
process.exit(fail ? 1 : 0);
