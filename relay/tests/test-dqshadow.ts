// test-dqshadow.ts —— #427 dispatch-queue 影子持久化腿（梯尽重启零丢单）单测。
//
// 缺口（chaos 二轮 dqfull 红证，docs/night-audit/chaos-baseline-2026-12-09.md ⑤）：
// 满盘窗写穿退避梯（1s/4s/16s×3）耗尽后无 timer，内存权威（session-manager
// dispatchQueueItems）重启即灭——ACK 恒 queued 受理但梯尽重启丢单。修法：写穿失败
// 即落 dataDir 影子副本（dispatch-queue.shadow-<orgKey>.json），boot
// reconcileDispatchQueueShadow 对账补写。本套直测纯 fs 底座（不起 relay——全链红绿证
// 在 chaos-dqfull Q2.8/Q4.4/Q4.5）：
//   S1 健康路径零影：成功写不落影（无副作用面）
//   S2 失败即落影：写穿失败→影子=最新 items 快照；梯尽（x3）后每笔失败仍刷新影
//   S3 治愈即清影：盘恢复后成功写→影删（不留陈影复活面）
//   S4 boot 补账：影比盘面新→按影补写修复＋删影＋restored 计数（含空影=排水真相
//      不复活已消费单）；幂等（无影零动作）
//   S5 陈影作废：盘面更新（成功写后删影失败边）→mtime 对账判陈→影删不认领
//   S6 坏影/异键影：不认领直接删；多 org 键隔离互不串影
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dispatchQueueShadowPath, loadDispatchQueue, reconcileDispatchQueueShadow, resetDispatchQueueRetryForTests, saveDispatchQueue, type QueuedDispatch } from "../src/dispatch-queue.js";

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string, detail?: string) {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? `（${detail}）` : ""}`); }
  else { fail++; console.error(`  ✗ ${name}${detail ? `（${detail}）` : ""}`); }
}
const item = (id: string): QueuedDispatch => ({ dispatch_id: id, enqueued_at: Date.now(), input: { prompt: `dqshadow-${id}` } });
const ids = (xs: QueuedDispatch[]) => xs.map((x) => x.dispatch_id).join(",");

async function main(): Promise<number> {
  const DATA = mkdtempSync(join(tmpdir(), "ccr-data-dqshadow-"));
  const ORG = mkdtempSync(join(tmpdir(), "ccr-org-dqshadow-"));
  const ORG_B = mkdtempSync(join(tmpdir(), "ccr-org-dqshadow-b-"));
  const prevData = process.env.CCR_DATA_DIR;
  process.env.CCR_DATA_DIR = DATA; // 影子落点钉沙盒（缺省 cwd/data 会污染开发目录）
  const queueFile = join(ORG, "dispatch-queue.json");
  const shadow = dispatchQueueShadowPath(ORG);
  /** 失败注入：tmp 占位为目录 → writeFileSync(tmp) 抛（EISDIR/EPERM 跨平台确定性失败）。 */
  const injectFail = () => mkdirSync(queueFile + ".tmp", { recursive: true });
  const heal = () => rmSync(queueFile + ".tmp", { recursive: true, force: true });
  try {
    // ---------------- S1 健康路径零影 ----------------
    console.log("S1 健康路径零影（成功写不落影）");
    assert(saveDispatchQueue([item("a1")], ORG) === true, "S1.1 成功写返回 true");
    assert(ids(loadDispatchQueue(ORG)) === "a1", "S1.2 盘面即写即读");
    assert(!existsSync(shadow), "S1.3 无失败史零影文件（成功路径零副作用）");

    // ---------------- S2 失败即落影 ----------------
    console.log("S2 失败即落影（最新 items 快照）");
    injectFail();
    assert(saveDispatchQueue([item("a1"), item("b2")], ORG) === false, "S2.1 写穿失败返回 false（tmp 占位注入）");
    assert(existsSync(shadow), "S2.2 失败即落影（dataDir 影子文件在）");
    const raw1 = JSON.parse(readFileSync(shadow, "utf-8")) as { dir?: string; items?: QueuedDispatch[]; base_sig?: string };
    assert(typeof raw1.dir === "string" && resolve(raw1.dir) === resolve(ORG), "S2.3 影子自述 org 键（dir 字段）", `dir=${raw1.dir}`);
    assert(ids((raw1.items ?? [])) === "a1,b2", "S2.4 影子内容=失败笔的完整 items 快照");
    assert(typeof raw1.base_sig === "string" && raw1.base_sig.length > 0, "S2.4b 影带 base_sig（落影时盘面签名——对账因果锚）");
    // 烧穿退避梯（1s/4s/16s 三败=x3），再一笔失败=梯尽后新写尝试（attempt≥3 早退无 timer）
    assert(saveDispatchQueue([item("a1"), item("b2")], ORG) === false, "S2.5a 退避梯第 2 败");
    assert(saveDispatchQueue([item("a1"), item("b2")], ORG) === false, "S2.5b 退避梯第 3 败（x3 error 高噪）");
    resetDispatchQueueRetryForTests(); // 清在飞 timer（计时器闭包与主路径同源，另证）
    assert(saveDispatchQueue([item("a1"), item("b2"), item("c3")], ORG) === false, "S2.5c 梯尽后（x3 已过）新写尝试照常失败返回 false");
    resetDispatchQueueRetryForTests();
    const raw2 = JSON.parse(readFileSync(shadow, "utf-8")) as { items?: QueuedDispatch[] };
    assert(ids((raw2.items ?? [])) === "a1,b2,c3", "S2.6 影随最新 items（梯尽后每笔失败仍刷新——闭包同源快照）");
    assert(ids(loadDispatchQueue(ORG)) === "a1", "S2.7 盘面恒旧态（写穿失败不动盘）");

    // ---------------- S3 治愈即清影 ----------------
    console.log("S3 治愈即清影（盘恢复→成功写→影删）");
    heal();
    assert(saveDispatchQueue([item("a1"), item("b2"), item("c3")], ORG) === true, "S3.1 盘恢复后成功写回 true");
    assert(!existsSync(shadow), "S3.2 成功写即清影（不留陈影复活面）");
    assert(ids(loadDispatchQueue(ORG)) === "a1,b2,c3", "S3.3 盘面补齐（内存权威全量落盘）");

    // ---------------- S4 boot 补账（影子恢复主路径） ----------------
    console.log("S4 boot 补账（影比盘面新→按影修复）");
    // 重演满盘窗：盘面停留 a1（健康期），影子吃到 a1+b2（满盘窗受理）
    rmSync(queueFile, { force: true });
    writeFileSync(queueFile, JSON.stringify({ items: [item("a1")] }, null, 2) + "\n", "utf-8");
    injectFail();
    assert(saveDispatchQueue([item("a1"), item("b2")], ORG) === false, "S4.1 满盘窗写穿失败（影=a1+b2，盘=a1）");
    resetDispatchQueueRetryForTests();
    heal(); // 释放空间但无人补写（梯尽无 timer）——模拟 kill+重启前夜
    const rec1 = reconcileDispatchQueueShadow(ORG);
    assert(rec1.restored === 1 && rec1.repaired === true, "S4.2 对账补账：restored=1 且补写成功", JSON.stringify(rec1));
    assert(ids(loadDispatchQueue(ORG)) === "a1,b2", "S4.3 盘面按影修复（满盘窗单找回——梯尽重启零丢单）");
    assert(!existsSync(shadow), "S4.4 补账成功即删影");
    const rec2 = reconcileDispatchQueueShadow(ORG);
    assert(rec2.restored === 0 && rec2.repaired === false, "S4.5 对账幂等（无影零动作）");
    // 空影语义：排水后空队列的影=真相（不复活已消费单）
    injectFail();
    assert(saveDispatchQueue([], ORG) === false, "S4.6 满盘窗排水至空（影=[]）");
    resetDispatchQueueRetryForTests();
    heal();
    const rec3 = reconcileDispatchQueueShadow(ORG);
    assert(rec3.repaired === true && ids(loadDispatchQueue(ORG)) === "", "S4.7 空影补账=盘面清空（排水真相不复活已消费单——防重放）", JSON.stringify(rec3));

    // ---------------- S5 陈影作废（内容签名对账） ----------------
    console.log("S5 陈影作废（盘面更新→影陈旧→不认领）");
    assert(saveDispatchQueue([item("z9")], ORG) === true, "S5.1 成功写 z9（盘面推进）");
    // 手造删影失败边：陈影仍在——base_sig 是落影时的旧盘面签名（≠ 现盘面签名 ⟹ 落影后
    // 有成功写插队），内容因果判陈（mtime 粒度在容器 overlayfs 会平局误判，弃用）
    writeFileSync(shadow, JSON.stringify({ dir: ORG, base_sig: "stale-sig-of-old-file", items: [item("a1"), item("b2")] }, null, 2) + "\n", "utf-8");
    const rec4 = reconcileDispatchQueueShadow(ORG);
    assert(rec4.restored === 0 && rec4.repaired === false, "S5.2 陈影不认领（base_sig≠现盘面签名——成功写插队过，内容签名对账）");
    assert(ids(loadDispatchQueue(ORG)) === "z9", "S5.3 盘面保持新值（影被弃）");
    assert(!existsSync(shadow), "S5.4 陈影即删");
    // 旧形态影（无 base_sig）：无法证伪「盘面未动」⟹ 采纳（宁补不丢——缺锚保守取信影）
    writeFileSync(shadow, JSON.stringify({ dir: ORG, items: [item("z9"), item("k8")] }, null, 2) + "\n", "utf-8");
    const recLegacy = reconcileDispatchQueueShadow(ORG);
    assert(recLegacy.repaired === true && ids(loadDispatchQueue(ORG)) === "z9,k8", "S5.5 无 base_sig 旧形态影被采纳（内容不同即补——缺锚保守取信）", JSON.stringify(recLegacy));

    // ---------------- S6 坏影/异键影/键隔离 ----------------
    console.log("S6 坏影·异键影·多 org 键隔离");
    writeFileSync(shadow, "{not-json", "utf-8");
    const rec5 = reconcileDispatchQueueShadow(ORG);
    assert(rec5.restored === 0 && !existsSync(shadow), "S6.1 坏影不认领直接删（读侧防御）");
    // 异键影（dir 字段与现 org 不符）：不认领
    writeFileSync(shadow, JSON.stringify({ dir: "/some/other/org", items: [item("x1")] }, null, 2) + "\n", "utf-8");
    const rec6 = reconcileDispatchQueueShadow(ORG);
    assert(rec6.restored === 0 && !existsSync(shadow), "S6.2 异键影不认领（键撞/手搬残影防御）");
    // 多 org 隔离：ORG 的影不影响 ORG_B
    injectFail();
    assert(saveDispatchQueue([item("a1")], ORG) === false, "S6.3 ORG 落影");
    resetDispatchQueueRetryForTests();
    heal();
    const recB = reconcileDispatchQueueShadow(ORG_B);
    const shadowB = dispatchQueueShadowPath(ORG_B);
    assert(recB.restored === 0 && !existsSync(shadowB), "S6.4 ORG_B 对账零动作（键隔离不串影）");
    assert(existsSync(shadow), "S6.5 ORG 影不受 ORG_B 对账波及");
    const rec7 = reconcileDispatchQueueShadow(ORG);
    assert(rec7.repaired === true, "S6.6 ORG 自对账照常补账（多 org 并存）");

    console.log(`\n dqshadow: pass=${pass} fail=${fail}`);
    return fail === 0 ? 0 : 1;
  } finally {
    resetDispatchQueueRetryForTests();
    heal();
    if (prevData === undefined) delete process.env.CCR_DATA_DIR; else process.env.CCR_DATA_DIR = prevData;
    for (const d of [DATA, ORG, ORG_B]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 尽力而为 */ } }
  }
}

main().then((c) => process.exit(c), (e) => { console.error("test-dqshadow 崩溃：", e); process.exit(2); });
