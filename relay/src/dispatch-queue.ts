// P0 编制上限配套（2026-10-15 用户实锤「编制膨胀」）——派单排队底座。
// 语义：编制触顶（泛 worker 达 headcountCapOf）且组内无 idle worker 可复用时，新派单
// 不新建（不自动扩编）转排队；组内出现空闲名额（worker 回合收口/成员除名）时按 FIFO
// 接续派发。持久化 <orgDir>/dispatch-queue.json——relay 重启队列不丢（台账 "queued"
// 行只承载审计视图，重启断档补记 closeHungDispatchRows 白名单 running|dispatched
// 天然不碰 queued 行，两套账各管各的）。
// 本模块纯 fs 读写底座，projects.ts/routing.ts 同范式：坏 JSON 容忍为空态（读侧防御，
// 绝不抛）、写穿全量、不 import session-manager（无环）。drain 编排（重派/收口联动）
// 在 session-manager——本文件只管队列这份事实源。
// #427（梯尽重启零丢单）：写穿失败时同快照落 dataDir 影子副本（dispatch-queue.shadow-*.json），
// boot 由 reconcileDispatchQueueShadow 对账补写——见下方影子腿注释。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { orgDir } from "./org.js";
import { resolveDataDir } from "./config.js";

/** 排队单条目：input 原样保存（dispatchWorker 入参），drain 时带 queue_replay 原单 id
 * 重入 dispatchWorker（台账同 id 收敛：queued → dispatched/failed，读侧末行赢）。 */
export interface QueuedDispatch {
  dispatch_id: string;
  enqueued_at: number;
  /** dispatchWorker 入参快照（gid/prompt/title/skills/role/engine/...原样） */
  input: Record<string, unknown>;
}

interface QueueFile {
  items: QueuedDispatch[];
}

function queuePath(dir?: string): string {
  return join(dir ?? orgDir(), "dispatch-queue.json");
}

export function loadDispatchQueue(dir?: string): QueuedDispatch[] {
  try {
    const raw = JSON.parse(readFileSync(queuePath(dir), "utf-8")) as Partial<QueueFile>;
    return Array.isArray(raw.items) ? (raw.items as QueuedDispatch[]) : [];
  } catch {
    return []; // 无文件/坏 JSON：空态（读侧防御，写穿全量会把下一笔落盘修复回来）
  }
}

let dqRetry: { attempt: number; timer?: NodeJS.Timeout } | null = null;

// ---------- #427 影子持久化腿（梯尽重启零丢单） ----------
// 缺口（chaos 二轮 dqfull 红证）：内存权威在 session-manager（this.dispatchQueueItems），
// 盘文件只是投影；满盘窗梯尽（x3 后无 timer）→重启→loadDispatchQueue 读到旧态文件，
// 满盘窗 ACK 受理的 queued 单蒸发（仅 x3 error 日志留痕）。修法对齐 W-RESTARTDESIGN
// 案一 A 语义（受理过的事实必须跨重启存活）：**每次写穿失败**把最新 items 快照原子写
// 到 dataDir 影子文件（<dataDir>/dispatch-queue.shadow-<orgKey>.json）——与 orgDir 分
// 目录，org 面故障（限额挂载/权限/该文件损坏）时是幸存面；写成功即清影子。boot 由
// reconcileDispatchQueueShadow（reloadDispatchQueue 先行调用）对账：影携带落影时的
// 盘面内容签名 base_sig，现盘面签名未变（⟺ 落影后无成功写插队）→按影补写修复。
// 残余面（如实披露）：生产缺省 org/data 同盘全满时影子同样写不进——
// 全盘无可写位置，任何持久化都不可行，此窗重启仍丢（x3 error 高噪在案）。
// 影子键=org 目录路径哈希：多 org（CCR_ORG_DIR 切换/多实例）互不串影。
const dqShadowWritten = new Set<string>();

export function dispatchQueueShadowPath(dir?: string): string {
  const d = resolve(dir ?? orgDir());
  const key = createHash("sha256").update(d).digest("hex").slice(0, 12);
  return join(resolveDataDir(), `dispatch-queue.shadow-${key}.json`);
}

function writeDispatchQueueShadow(items: QueuedDispatch[], d: string): void {
  const p = dispatchQueueShadowPath(d);
  try {
    mkdirSync(dirname(p), { recursive: true });
    // base_sig=落影时盘面内容签名（内容因果锚，非 mtime——容器 overlayfs/ms 级截平的
    // 文件系统上时间戳平局会把新影误判陈，内容签名确定性地回答「影落后有没有成功写
    // 插队」：对账时盘面签名≠base_sig ⟹ 有成功写插过队 ⟹ 影陈作废）。
    const baseSig = itemsSignature(loadDispatchQueue(d));
    writeFileSync(p + ".tmp", JSON.stringify({ dir: resolve(d), base_sig: baseSig, items }, null, 2) + "\n", "utf-8");
    renameSync(p + ".tmp", p);
    dqShadowWritten.add(resolve(d));
  } catch (e) {
    console.warn(`[dispatch-queue] #427 影子副本写失败（dataDir 同盘满？——梯尽重启兜底失效面）: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function clearDispatchQueueShadow(d: string): void {
  const key = resolve(d);
  if (!dqShadowWritten.has(key)) return; // 本进程从未写影：零系统调用快路（boot 前残留影由 reconcile 收口）
  try { rmSync(dispatchQueueShadowPath(d), { force: true }); } catch { /* 删影尽力而为：残留由 mtime 对账兜底 */ }
  dqShadowWritten.delete(key);
}

function itemsSignature(items: QueuedDispatch[]): string {
  return items.map((x) => `${x.dispatch_id}@${x.enqueued_at}`).sort().join("|");
}

/** boot 影子对账（#427）：影子在且其 base_sig（落影时盘面签名）与现盘面签名一致
 *（⟺ 落影后没有任何成功写插队——影是落影后无盘面推进的幸存真相）→按影子补写修复
 * 盘面；盘面签名已变（成功写插过队、只是删影失败的罕见边）→影子陈旧作废删除。
 * 因果判据用内容签名不用 mtime：文件系统时间戳粒度（容器 overlayfs 毫秒截平）会让
 * 同 tick 的文件写与影写平局，把新影误判陈（容器实测 S4 红实证）；内容签名确定性
 * 无粒度问题。补写走 saveDispatchQueue 正口（原子写+清影+失败重挂退避梯）。
 * 返回 restored=影子找回的盘面缺席单数（0=无需补账）。 */
export function reconcileDispatchQueueShadow(dir?: string): { restored: number; repaired: boolean } {
  const d = resolve(dir ?? orgDir());
  const shadow = dispatchQueueShadowPath(d);
  if (!existsSync(shadow)) return { restored: 0, repaired: false }; // 无影=健康史，零动作
  let shadowItems: QueuedDispatch[] | null = null;
  let baseSig: string | null = null;
  try {
    const raw = JSON.parse(readFileSync(shadow, "utf-8")) as { dir?: string; base_sig?: unknown; items?: unknown };
    if (typeof raw.dir === "string" && resolve(raw.dir) !== d) shadowItems = null; // 键撞/手搬残影：不认领
    else {
      if (typeof raw.base_sig === "string") baseSig = raw.base_sig;
      if (Array.isArray(raw.items)) shadowItems = raw.items as QueuedDispatch[];
    }
  } catch { /* 坏影=无价值，下方删除 */ }
  const fileItems = loadDispatchQueue(dir);
  if (shadowItems === null || itemsSignature(shadowItems) === itemsSignature(fileItems)) {
    try { rmSync(shadow, { force: true }); } catch { /* 残影删除尽力而为 */ }
    return { restored: 0, repaired: false };
  }
  if (baseSig !== null && baseSig !== itemsSignature(fileItems)) {
    // 落影后盘面被成功写推进过（删影失败的罕见残影）——影是陈旧快照，作废
    try { rmSync(shadow, { force: true }); } catch { /* 尽力而为 */ }
    return { restored: 0, repaired: false };
  }
  const fileIds = new Set(fileItems.map((x) => x.dispatch_id));
  const restored = shadowItems.filter((x) => !fileIds.has(x.dispatch_id)).length;
  console.warn(`[dispatch-queue] #427 影子补账：盘面落后影子（盘 ${fileItems.length} 单 / 影 ${shadowItems.length} 单，缺 ${restored}）——按影子恢复并补写`);
  const repaired = saveDispatchQueue(shadowItems, dir); // 正口补写：原子写+退避梯；失败时其 catch 会以同 items 重写影（base_sig 同步刷新），下轮 boot 再对账
  if (repaired) {
    try { rmSync(shadow, { force: true }); } catch { /* 删影失败：内容签名对账兜底（盘面已新，下次 reconcile 作废此影） */ }
  }
  return { restored, repaired };
}

export function saveDispatchQueue(items: QueuedDispatch[], dir?: string): boolean {
  const target = queuePath(dir ?? orgDir());
  const tmp = target + ".tmp";
  try {
    const d = dir ?? orgDir();
    mkdirSync(d, { recursive: true });
    // W-RESTARTDESIGN ⑥：dispatch-queue 前科收编——原子写（tmp+rename，半写不落）+
    // 指数退避重试（1s/4s/16s）+ 三次失败 error 高噪（静默弱化不可再现：磁盘满时
    // 旧版 warn 一次重启丢单）。重试闭包带最新 items 引用（内存权威每次传参刷新）
    writeFileSync(tmp, JSON.stringify({ items }, null, 2) + "\n", "utf-8");
    renameSync(tmp, target);
    if (dqRetry) { if (dqRetry.timer) clearTimeout(dqRetry.timer); dqRetry = null; }
    clearDispatchQueueShadow(d); // #427：成功即清影（盘面已是权威，影子冗余）
    return true;
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    writeDispatchQueueShadow(items, dir ?? orgDir()); // #427：每次失败落影（闭包 items 同源最新快照）——梯尽重启零丢单的地基
    const attempt = (dqRetry?.attempt ?? 0) + 1;
    if (dqRetry?.timer) clearTimeout(dqRetry.timer);
    dqRetry = { attempt };
    if (attempt >= 3) {
      console.error(`[dispatch-queue] 写穿失败 x${attempt}（磁盘满/权限？）——内存队列权威；重启补账走 #427 影子副本（dataDir）：${why}`);
      return false;
    }
    const delay = attempt === 1 ? 1_000 : attempt === 2 ? 4_000 : 16_000;
    console.warn(`[dispatch-queue] 写穿失败（第 ${attempt} 次，${delay}ms 后重试）：${why}`);
    dqRetry.timer = setTimeout(() => { void saveDispatchQueue(items, dir); }, delay);
    dqRetry.timer.unref?.();
    return false;
  }
}

export function resetDispatchQueueRetryForTests(): void {
  if (dqRetry?.timer) clearTimeout(dqRetry.timer);
  dqRetry = null;
}

/** [CHAOS-G3 四轮] 队列持久化降级态（退避梯在飞＝最近一次写穿失败）：满盘窗内排水
 * 成功会把「已派发」事实只留在内存——dispatched/running 台账行与队列文件双双写不进
 *（ORG 同盘满），重启后单从队列蒸发且账面仍是 queued（dqfull 四轮实证：settle 排水
 * 满盘窗派发 qBase→影子只携余单→跨重启丢单）。消费面=drainQueuedBucketsOnSettle 的
 * 降级守卫：梯在飞＝跳过本边，等盘恢复（梯清）后下一收口边再排——排队单本身有
 * 内存权威＋#427 影子兜底，不因等待受损。 */
export function dispatchQueuePersistDegraded(): boolean {
  return dqRetry !== null;
}

/** 入队（FIFO 尾插）。上限护栏 200：防病态堆积（触顶全忙长期不解时给人看的问题，
 * 不是无限蓄水池）；超限拒收由调用方转 failed 收口。 */
export const DISPATCH_QUEUE_MAX = 200;

export function enqueueDispatch(item: QueuedDispatch, dir?: string): { ok: true; items: QueuedDispatch[] } | { ok: false; error: string } {
  const items = loadDispatchQueue(dir);
  if (items.length >= DISPATCH_QUEUE_MAX) {
    return { ok: false, error: `派单队列已满（${DISPATCH_QUEUE_MAX}）——编制触顶且长期全忙，请先清理编制或调 headcount_cap` };
  }
  items.push(item);
  return saveDispatchQueue(items, dir) ? { ok: true, items } : { ok: false, error: "队列写入失败" };
}

/** 出队：移除指定 dispatch_id（drain 成功/失败收口后调）。返回移除后的全量（写穿）。 */
export function dequeueDispatch(dispatchId: string, dir?: string): QueuedDispatch[] {
  const items = loadDispatchQueue(dir).filter((x) => x.dispatch_id !== dispatchId);
  saveDispatchQueue(items, dir);
  return items;
}

/** 某组当前排队数（派单闸/审计面展示用）。 */
export function queueDepthFor(gid: string, dir?: string): number {
  return loadDispatchQueue(dir).filter((x) => (x.input as { gid?: string }).gid === gid).length;
}
