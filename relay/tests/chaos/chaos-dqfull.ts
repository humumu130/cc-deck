// chaos-dqfull.ts —— 注入类⑤：dispatch-queue 盘满面（2026-12-10，Orca chaos 线二轮）。
//
// 首轮 diskfull 只烧了 events 追加写面（DATA 目录）；本轮按首轮基线「二轮候选」补
// 派单队列路径：**编制触顶编排**（首轮明示留二轮的编制面）把排队单写穿打在
// <orgDir>/dispatch-queue.json 上——ORG 落限额 tmpfs，DATA 留正常盘（面隔离红证）。
//
// 触发链（session-manager.ts 全局并发帽路径）：CCR_WORKER_CONCURRENCY_CAP=3（帽下限
// 即 2——workerConcurrencyCap 对 v<2 回落 6；实测 **Leader 驻留席恒占 1 席**：空
// prompt 的 parked 形态=WORKING+agent 在即计帽）＋三个 stall 形态真 worker（fake-cli
// 只回 assistant 不回 result → 恒 WORKING=真活在忙）→ 第 4 笔派单撞帽走
// 「排队不拒收」分支 → saveDispatchQueue 写穿（W-RESTARTDESIGN ⑥：原子写 tmp+rename
// ＋指数退避 1s/4s/16s＋三次失败 error 高噪——本场景四段验证）。
//
// 场景→注入→观察→恢复验证→红绿证：
//   Q1 触顶编排成立：两 worker 真活在忙（/api/state real_active=2），队列空。
//   Q2 满盘排队：ORG 写穿 ENOSPC → ACK 仍 queued:true（内存权威受理，服务不拒）；
//     退避梯红证（第 1 次 warn…x3 error）＋盘上队列恒旧态（item 不落）＋
//     #427 影子副本红绿证（写穿失败即时落 dataDir 影子——重启补账的持久化地基）。
//   Q3 面隔离：同窗 DATA 面（events.ndjson/chain-audit.jsonl，正常盘）照写——
//     org 满≠data 满的落盘拓扑红证。
//   Q4 释放后重启零丢单（#427 修后绿证；修前红证=满盘窗单蒸发仅日志留痕）：梯尽
//     （x3 error 后无 timer）→释放→重启 → 影子对账补账——满盘窗受理单在队，
//     影子清账（盘面修复后影即删）。
//   Q5 重建触顶＋健康排队：重启后排队链完好＋满盘窗单**持续在场**（与 Q4 成对：
//     零丢单不是瞬态——影子补账后的盘面就是新的持久化基线）。
//   Q6 梯内恢复补写：再次满盘入队后**在 1s 首退避拍内**释放 → 重试定时器携最新
//     items 补写成功——无新派单、文件即含该单（W-RESTARTDESIGN ⑥ 绿证）。
//
// 红线落地：同 chaos-diskfull——只写 CHAOS_FULL_DIR（容器 --tmpfs size= 限额挂载），
// 绝不写真写满宿主盘；未提供限额目录＝整套红跳过（诚实红）。
//
// 直跑：容器内（run-container.sh）；裸 Linux 需 CHAOS_FULL_DIR 指向限额挂载。

for (const k of ["CCR_DATA_DIR", "CCR_ORG_DIR", "CCR_PORT", "CCR_PARENT_PID", "CCR_RELAY_CHILD", "CCR_CWD", "CCR_TOKEN"]) delete process.env[k];
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";
import { ConsoleClient, Recorder, eventsRawSize, freshBase, pickPort, startRelay, wait, waitFor, waitRelayReady, type RelayEnvSpec } from "./chaos-harness.js";

const TOKEN = "chaos-dq-token-000000000005";
const rec = new Recorder();
const REPORT_DIR = process.env.CHAOS_REPORT_DIR ?? join(tmpdir(), "chaos-reports");

/** 台账某 id 的末行状态（drain 消费判定——queue_replay 同 id 收敛，末行赢语义）。 */
function lastLedgerStatus(dir: string, id: string): string {
  try {
    const rows = readFileSync(join(dir, "dispatch-log.ndjson"), "utf-8").trim().split("\n")
      .map((l) => { try { return JSON.parse(l) as { id?: string; status?: string }; } catch { return null; } })
      .filter((r) => r && r.id === id);
    return rows.length ? String(rows[rows.length - 1]?.status ?? "") : "";
  } catch { return ""; }
}
/** 基线单跨重启存活判据（排水竞态容忍）：文件在队 ∨ 已被 boot 排水消费（running/dispatched/终态行）。 */
function queueItemSurvives(dir: string, id: string | undefined): boolean {
  if (!id) return false;
  if (queueIds(dir).includes(id)) return true;
  return ["running", "dispatched", "done", "failed"].includes(lastLedgerStatus(dir, id));
}

/** 填充目录至 ENOSPC（逐级缩块榨干——同 chaos-diskfull 口径）。 */
function fillToEnospc(dir: string): { bytes: number; enospc: boolean } {
  const filler = join(dir, "chaos-filler.bin");
  let bytes = 0;
  let hitEnospc = false;
  for (const size of [64 * 1024, 4 * 1024, 256, 16, 1]) {
    const chunk = Buffer.alloc(size, 0x63);
    try {
      for (;;) { appendFileSync(filler, chunk); bytes += size; }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOSPC") hitEnospc = true;
      else throw e;
    }
  }
  return { bytes, enospc: hitEnospc };
}
function canaryWrite(dir: string): boolean {
  const p = join(dir, `chaos-canary-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`);
  try { appendFileSync(p, "x"); rmSync(p, { force: true }); return true; } catch { return false; }
}

/** 队列文件读侧（坏/缺=空——loadDispatchQueue 同口径）。 */
function queueIds(dir: string): string[] {
  try {
    const raw = JSON.parse(readFileSync(join(dir, "dispatch-queue.json"), "utf-8")) as { items?: { dispatch_id?: string }[] };
    return Array.isArray(raw.items) ? raw.items.map((x) => String(x.dispatch_id ?? "")) : [];
  } catch { return []; }
}

/** #427 影子副本路径（与 src/dispatch-queue.ts dispatchQueueShadowPath 同式复算——
 * 命名契约钉在测试侧，漂移即红）。影子恒落 relay 的 dataDir（正常盘面）。 */
function shadowPath(dataDir: string, orgDirPath: string): string {
  const key = createHash("sha256").update(resolve(orgDirPath)).digest("hex").slice(0, 12);
  return join(dataDir, `dispatch-queue.shadow-${key}.json`);
}
/** 影子内容读侧：在队 dispatch_id 列表（缺/坏=空）。 */
function shadowIds(dataDir: string, orgDirPath: string): string[] {
  try {
    const raw = JSON.parse(readFileSync(shadowPath(dataDir, orgDirPath), "utf-8")) as { items?: { dispatch_id?: string }[] };
    return Array.isArray(raw.items) ? raw.items.map((x) => String(x.dispatch_id ?? "")) : [];
  } catch { return []; }
}

/** /api/state 轻端点（帽/在忙/队列深的只读观测面）。 */
function apiState(port: number, token: string): Promise<{ workers_running?: number; workers_real_active?: number; cap?: number; queued?: number } | null> {
  return new Promise((res) => {
    const req = http.get({ host: "127.0.0.1", port, path: `/api/state?token=${encodeURIComponent(token)}`, timeout: 2000 }, (r) => {
      let b = "";
      r.on("data", (c: Buffer) => (b += c));
      r.on("end", () => { try { res(JSON.parse(b)); } catch { res(null); } });
    });
    req.on("timeout", () => { req.destroy(); res(null); });
    req.on("error", () => res(null));
  });
}

interface DispatchAck { dispatch_id?: string; entity_id?: string; queued?: boolean; queue_reason?: string }

async function main(): Promise<number> {
  const FULL_DIR = process.env.CHAOS_FULL_DIR;
  rec.section_("Q 前置");
  if (!FULL_DIR || !existsSync(FULL_DIR)) {
    rec.skip("Q.0 限额目录能力面", "需 CHAOS_FULL_DIR 指向 size 限额挂载（容器 --tmpfs）——红线：绝不写满宿主盘，整套红跳过");
    return rec.finish("chaos-dqfull", REPORT_DIR);
  }
  const base = freshBase("dq");
  const orgFull = mkdtempSync(join(FULL_DIR, "chaos-org-")); // ORG 落限额盘（受注入面）
  const port = pickPort();
  const spec: RelayEnvSpec = {
    port, token: TOKEN,
    dataDir: join(base, "data"), // DATA 留正常盘（隔离对照面）
    orgDir: orgFull,
    artifactsDir: join(base, "artifacts"),
    anchorDir: join(base, "anchor"),
  };
  mkdirAnchors(base, 16); // a1..a15＋normal：两代触顶编排循环（帽口含 Leader/PM 驻留席的占位算术对场景透明——派到 queued 为止）
  const relayEnv = { CHAOS_LOG: join(base, "fake-cli.log"), CCR_WORKER_CONCURRENCY_CAP: "3" }; // 低帽快触顶（帽下限 2——workerConcurrencyCap 对 v<2 回落 6）

  // ---------------- Q1 触顶编排成立 ----------------
  rec.section_("Q1 编制触顶编排（stall worker 派到帽满排队）");
  const relay = await startRelay(spec, { extraEnv: relayEnv, label: "dq-relay1" });
  const ready = await waitRelayReady(spec);
  rec.assert(ready, "Q1.1 relay 就绪（盘满前）", `pid=${relay.pid}`);
  if (!ready) { relay.kill9(); return rec.finish("chaos-dqfull", REPORT_DIR); }
  const con = await ConsoleClient.connect(port, TOKEN, { name: "dq-console" });
  const g1 = await dispatchUntilQueued(con, port, base, 1, "dq-w", 6);
  const qBase = g1.q;
  rec.assert(qBase?.queued === true, "Q1.2 编制触顶排队成立（stall worker 逐笔直派至帽满，末笔 queued——ACK 内存受理面）", `spawned=${g1.spawned} queuedId=${String(qBase?.dispatch_id).slice(0, 8)}`);
  const state2 = await waitForState(port, TOKEN, (st) => (st.workers_real_active ?? 0) >= 2, 20_000);
  rec.assert(!!state2 && (state2.queued ?? -1) >= 1, "Q1.3 worker 真活在忙＋队列深度≥1（stall 不收口=占席）", state2 ? `running=${state2.workers_running} real=${state2.workers_real_active} queued=${state2.queued}` : "20s 未达");
  const baseIds = queueIds(orgFull);
  rec.assert(baseIds.includes(String(qBase?.dispatch_id)), "Q1.4 健康盘排队即落盘（基线排队单在 dispatch-queue.json）", `ids=[${baseIds.join(",").slice(0, 40)}]`);

  // ---------------- Q2 满盘排队（退避梯红证） ----------------
  rec.section_("Q2 ORG 盘满撞帽排队（ACK 受理＋退避梯）");
  const fill = fillToEnospc(FULL_DIR);
  rec.assert(fill.enospc && !canaryWrite(FULL_DIR), "Q2.1 注入生效红证：ORG 所在限额盘 ENOSPC（canary 拒写）", `filler=${(fill.bytes / 1024).toFixed(0)}KB enospc=${fill.enospc}`);
  const q3 = await dispatch(con, join(base, "anchor", `a${g1.nextAnchor}`), "dq-queued-3 满盘窗排队单（梯尽丢单红证对象）");
  rec.assert(q3?.queued === true && q3?.queue_reason === "seats-busy", "Q2.2 满盘期撞帽派单仍受理（ACK queued:true seats-busy——内存权威不拒单）", JSON.stringify(q3 ?? {}).slice(0, 120));
  const warn1 = await relay.waitForLog(/dispatch-queue\] 写穿失败（第 1 次/, 5000);
  rec.assert(!!warn1, "Q2.3 退避梯起步红证（第 1 次写穿失败 warn＋1s 后重试）");
  const err3 = await relay.waitForLog(/dispatch-queue\] 写穿失败 x3/, 15_000);
  rec.assert(!!err3, "Q2.4 三次退避耗尽 error 高噪（1s/4s 后 x3——W-RESTARTDESIGN ⑥ 静默弱化不可再现面）");
  const idsAfterFill = queueIds(orgFull);
  rec.assert(!idsAfterFill.includes(String(q3?.dispatch_id ?? "#")), "Q2.5 盘上队列恒旧态（满窗入队单不落盘——内存/盘面分叉红证）", `file=[${idsAfterFill.join(",").slice(0, 40)}]`);
  rec.assert(relay.alive(), "Q2.6 relay 满盘不崩");
  const pongSince = con.envelopes.length;
  con.send("PING", {});
  const pong = await con.waitEnv((e) => e.type === "PONG" && con.envelopes.indexOf(e) >= pongSince, 3000);
  rec.assert(!!pong, "Q2.7 满盘期 WS 服务照常（PONG 到）");
  // #427 影子副本：写穿失败即落 dataDir 影子（满盘窗受理单的持久化地基——修前红/修后绿）
  const shadowHasQ3 = await waitFor(() => shadowIds(spec.dataDir, orgFull).includes(String(q3?.dispatch_id ?? "#")), 5000);
  rec.assert(shadowHasQ3, "Q2.8 #427 影子副本即时落影：满盘窗受理单进 dataDir 影子（org 满≠data 满——重启补账地基）", `shadow=[${shadowIds(spec.dataDir, orgFull).join(",").slice(0, 40)}]`);

  // ---------------- Q3 面隔离（DATA 正常盘照写） ----------------
  rec.section_("Q3 面隔离：org 满 ≠ data 满（落盘拓扑红证）");
  const sizeBefore = eventsRawSize(spec.dataDir);
  const sinceN = con.envelopes.length;
  const ackN = await con.command("COMMAND_CREATE", { cwd: join(base, "anchor", "normal"), prompt: "dq-隔离对照会话（org 满窗 DATA 照写）" }, 15_000);
  const sidN = ackN?.payload?.session_id as string | undefined;
  await con.waitEnv((e) => e.type === "SESSION_DONE" && e.session_id === sidN && con.envelopes.indexOf(e) >= sinceN, 15_000).catch(() => null);
  const sizeAfter = eventsRawSize(spec.dataDir);
  rec.assert(!!sidN, "Q3.1 org 满窗普通会话照常建立收口（DATA/agent 链不受 org 满拖累）", `sid=${sidN?.slice(0, 10)}`);
  rec.assert(sizeAfter > sizeBefore, "Q3.2 events.ndjson（DATA，正常盘）同窗照写——面隔离红证", `${sizeBefore}B→${sizeAfter}B`);
  let chainAudit = "";
  try { chainAudit = readFileSync(join(spec.dataDir, "chain-audit.jsonl"), "utf-8"); } catch { /* 未建=空 */ }
  rec.assert(chainAudit.includes("worker-cap"), "Q3.3 撞帽审计帧落 DATA 面（chain-audit.jsonl 同窗照写）");

  // ---------------- Q4 释放后重启零丢单（#427：影子对账补账） ----------------
  rec.section_("Q4 梯尽后释放→重启零丢单（#427 影子补账绿证）");
  rmSync(join(FULL_DIR, "chaos-filler.bin"), { force: true });
  rec.assert(canaryWrite(FULL_DIR), "Q4.1 空间释放红证（canary 复写）");
  const idsAfterFree = queueIds(orgFull);
  rec.assert(!idsAfterFree.includes(String(q3?.dispatch_id ?? "#")) && idsAfterFree.includes(String(qBase?.dispatch_id)), "Q4.2 释放后无人补写（梯已尽无 timer——盘面仍旧态，文件只余健康盘期的基线单；补账在重启对账腿）", `ids=[${idsAfterFree.join(",").slice(0, 40)}]`);
  relay.kill9();
  await wait(500);
  const relay2 = await startRelay(spec, { extraEnv: relayEnv, label: "dq-relay2" });
  const ready2 = await waitRelayReady(spec, 25_000);
  rec.assert(ready2, "Q4.3 重启就绪（org 曾满不阻启动——读侧不受残局影响）");
  const st4 = await apiState(port, TOKEN);
  // 排水竞态容忍：基线单重启后「仍在队」或「已被 boot 排水消费（重放 running/终态行）」
  // 皆证持久化链完好（reloadDispatchQueue→drain 是队列的本职——queued 计数是瞬态）。
  // bootfast2 把数据步后台化（listen 先起）——就绪信号先于 reload，等补账落盘再读。
  const qBaseSurvives = queueItemSurvives(orgFull, qBase?.dispatch_id);
  // #427 核心期待（先红后绿）：满盘窗 ACK 受理的 queued 单跨梯尽重启**零丢单**——
  // boot reconcileDispatchQueueShadow 按影子补写盘面后照常回灌（修前红证：单蒸发仅
  // x3 error 日志留痕——docs/night-audit/chaos-baseline-2026-12-09.md ⑤ 梯尽重启丢单）。
  const q3Survives = await waitFor(() => queueItemSurvives(orgFull, q3?.dispatch_id), 10_000);
  const idsAfterRestart = queueIds(orgFull);
  rec.assert(qBaseSurvives && q3Survives,
    "Q4.4 #427 梯尽重启零丢单：基线单＋满盘窗单双双存活（在队或已排水消费——影子补账后回灌）", `queued=${st4?.queued} 基线末行=${lastLedgerStatus(orgFull, String(qBase?.dispatch_id))} 满窗末行=${lastLedgerStatus(orgFull, String(q3?.dispatch_id))} ids=[${idsAfterRestart.join(",").slice(0, 40)}]`);
  const shadowCleaned = await waitFor(() => !existsSync(shadowPath(spec.dataDir, orgFull)), 5000);
  rec.assert(shadowCleaned, "Q4.5 影子清账（盘面修复即删影——不留陈影复活面）", shadowPath(spec.dataDir, orgFull));
  const con2 = await ConsoleClient.connect(port, TOKEN, { name: "dq-console2" });

  // ---------------- Q5 重建触顶＋健康排队（零丢单持续在场对照） ----------------
  rec.section_("Q5 重建触顶→健康排队（零丢单持续在场对照）");
  const g2 = await dispatchUntilQueued(con2, port, base, g1.nextAnchor + 1, "dq-w2", 6);
  const q6 = g2.q;
  const fileHas6 = await waitFor(() => queueIds(orgFull).includes(String(q6?.dispatch_id)), 8000);
  const ids5 = queueIds(orgFull);
  rec.assert(q6?.queued === true && fileHas6, "Q5.1 重启后触顶排队链完好（健康盘排队即落盘）", `spawned=${g2.spawned} ids=[${ids5.join(",").slice(0, 60)}]`);
  rec.assert(queueItemSurvives(orgFull, qBase?.dispatch_id) && queueItemSurvives(orgFull, q3?.dispatch_id), "Q5.2 基线单＋满盘窗单持续在场（#427 零丢单非瞬态——影子补账后的盘面即新持久化基线，与 Q4.4 成对）", `ids=[${ids5.join(",").slice(0, 60)}]`);

  // ---------------- Q6 梯内恢复补写（W-RESTARTDESIGN ⑥ 绿证） ----------------
  rec.section_("Q6 梯内恢复补写（首退避拍内释放→重试携 items 补写）");
  const fill2 = fillToEnospc(FULL_DIR);
  rec.assert(fill2.enospc && !canaryWrite(FULL_DIR), "Q6.1 二次满盘红证", `filler=${(fill2.bytes / 1024).toFixed(0)}KB`);
  const q7 = await dispatch(con2, join(base, "anchor", `a${g2.nextAnchor}`), "dq-queued-7 梯内恢复补写单（绿证对象）");
  rec.assert(q7?.queued === true, "Q6.2 满盘期排队照常受理（同 Q2.2——回归面）");
  const warn7 = await relay2.waitForLog(/dispatch-queue\] 写穿失败（第 1 次/, 5000);
  rec.assert(!!warn7, "Q6.3 退避梯起步（1s timer 在飞）");
  rmSync(join(FULL_DIR, "chaos-filler.bin"), { force: true }); // 首退避拍（1s）内释放
  rec.assert(canaryWrite(FULL_DIR), "Q6.4 1s 拍内释放（canary 复写）");
  const fileHas7 = await waitFor(() => queueIds(orgFull).includes(String(q7?.dispatch_id)), 6000);
  rec.assert(fileHas7, "Q6.5 重试定时器补写成功（无新派单、文件即含该单——退避梯绿证）", `ids=[${queueIds(orgFull).join(",").slice(0, 60)}]`);
  const noX3After = !relay2.logs.some((l) => /写穿失败 x3/.test(l));
  rec.assert(noX3After, "Q6.6 梯内恢复不触发 x3 error（成功即清梯——dqRetry 复位）");
  rec.assert(relay2.alive(), "Q6.7 全程 relay 不崩（收尾健康面）");

  relay2.kill9();
  try { rmSync(base, { recursive: true, force: true }); } catch {}
  try { rmSync(orgFull, { recursive: true, force: true }); } catch {}
  try { rmSync(join(FULL_DIR, "chaos-filler.bin"), { force: true }); } catch {}
  return rec.finish("chaos-dqfull", REPORT_DIR);
}

/** 七个锚目录（6 派单锚＋1 对照锚），全 stall（除 normal）——占席 worker 不收口。 */
function mkdirAnchors(base: string, n: number): void {
  for (let i = 1; i <= n - 1; i++) {
    const d = join(base, "anchor", `a${i}`);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, ".chaos-fake.json"), JSON.stringify({ mode: "stall", turnDelayMs: 80 }));
  }
  const dn = join(base, "anchor", "normal");
  mkdirSync(dn, { recursive: true });
  writeFileSync(join(dn, ".chaos-fake.json"), JSON.stringify({ mode: "normal", turnDelayMs: 80 }));
}

/** 派单（COMMAND_ORG_ACTION dispatch——与 PM/手机同入口），返回 ACK data 裸形。 */
async function dispatch(con: ConsoleClient, anchorDir: string, title: string): Promise<DispatchAck | null> {
  const ack = await con.command("COMMAND_ORG_ACTION", { action: "dispatch", anchor_dir: anchorDir, prompt: `${title}：chaos-dqfull 编制触顶编排任务书`, title }, 20_000);
  if (!ack) return null;
  // COMMAND_ACK 的 data 字段在**帧顶层**（ws-server {...ack} 平铺面，harness 归一化只搬
  // command_id/ok/error——同 cloudb pairing 的 cloud 字段坑），读侧从 envelope 顶层取
  const env = ack as unknown as { payload?: { ok?: boolean; error?: string }; data?: DispatchAck };
  const p = env.payload ?? {};
  if (p.ok === false) return { queued: false, queue_reason: `ack-error:${String(p.error ?? "").slice(0, 80)}` };
  return env.data ?? (p as DispatchAck);
}

/** 派到触顶：逐笔派 stall worker（每笔后等 running 上涨防同拍双过帽），直到一笔
 *  queued 为止——帽口占位算术（Leader 驻留席/PM 等非场景会话）对场景透明。
 *  返回排队单 ACK、直派数、下一个可用锚号。 */
async function dispatchUntilQueued(con: ConsoleClient, port: number, base: string, anchorStart: number, tag: string, maxTries: number):
  Promise<{ q: DispatchAck | null; spawned: number; nextAnchor: number }> {
  let anchor = anchorStart;
  for (let i = 0; i < maxTries; i++) {
    const st0 = await apiState(port, TOKEN);
    const r = await dispatch(con, join(base, "anchor", `a${anchor}`), `${tag}-${i + 1} 编制触顶编排占席`);
    anchor++;
    if (r?.queued === true) return { q: r, spawned: i, nextAnchor: anchor };
    const running0 = st0?.workers_running ?? 0;
    await waitForState(port, TOKEN, (st) => (st.workers_running ?? 0) > running0, 10_000);
  }
  return { q: null, spawned: maxTries, nextAnchor: anchor };
}

async function waitForState(port: number, token: string, pred: (s: { workers_running?: number; workers_real_active?: number }) => boolean, ms: number): Promise<{ workers_running?: number; workers_real_active?: number; cap?: number; queued?: number } | null> {
  const end = Date.now() + ms;
  let last: { workers_running?: number; workers_real_active?: number; cap?: number; queued?: number } | null = null;
  while (Date.now() < end) {
    last = await apiState(port, token);
    if (last && pred(last)) return last;
    await wait(200);
  }
  return last && pred(last) ? last : null;
}

main().then((c) => process.exit(c), (e) => { console.error("chaos-dqfull 崩溃：", e); process.exit(2); });
