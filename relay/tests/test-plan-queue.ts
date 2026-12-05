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
// 直跑：env -u CCR_ORG_DIR npx tsx tests/test-plan-queue.ts
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  QUEUE_TRANSITIONS, canTransition, gateCheckBrief, enqueueItem, transitionItem, releaseOrder,
  loadPlanQueue, savePlanQueue, type QueueItem, type EnqueueInput,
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
  const items = enqueueItem([], mk({ slug: "f1", batch: "批一", priority: "P1", token_estimate: 12345, depends_on: ["f0"] }), t0).items;
  ok(savePlanQueue(items, dir), "F1 原子写成功");
  ok(!existsSync(join(dir, "plan-queue.json.tmp")), "F2 tmp 不残留（rename 落定）");
  const back = loadPlanQueue(dir);
  ok(back.length === 1 && back[0].slug === "f1" && back[0].batch === "批一" && back[0].priority === "P1" && back[0].token_estimate === 12345 && back[0].depends_on[0] === "f0", "F3 round-trip 字段保真（batch/priority/estimate/deps）");
  ok(loadPlanQueue(mkdtempSync(join(tmpdir(), "pq-empty-"))) .length === 0, "F4 无文件=空态");
  const badDir = mkdtempSync(join(tmpdir(), "pq-bad-"));
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(badDir, "plan-queue.json"), "{ 坏 json", "utf-8");
  ok(loadPlanQueue(badDir).length === 0, "F5 坏 JSON 容忍空态（读侧防御绝不抛）");
  const raw = JSON.parse(readFileSync(join(dir, "plan-queue.json"), "utf-8")) as { items: QueueItem[] };
  ok(Array.isArray(raw.items) && raw.items.length === 1, "F6 文件形状 {items:[...]}（boards 惯例同款）");
}

try { rmSync(dir, { recursive: true, force: true }); } catch {}
console.log(`\nPLAN-QUEUE TESTS: ${pass} pass / ${fail} fail`);
process.exit(fail ? 1 : 0);
