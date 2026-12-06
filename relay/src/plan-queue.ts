// v8-M3-S1 plan-queue（t-b563dc2a）：上游规划队列底座——「提前规划、批量放行」的机制化
//（1029 手工 night-queue 14 单的产品化，PRD docs/specs/dispatch-queue-prd.md Q1 最小版）。
//
// 定名分家（PRD 开放 #1 按调研建议先行，PM 口径 1）：上游=本件 plan-queue（PM 规划的
// 任务书队列，入队过闸、放行派发）；下游=dispatch-queue.ts（编制触顶排队，语义不动）。
// 两队列接力：plan-queue release 调 dispatchWorker，触顶时 dispatchWorker 自动落下游
// 排队——接力面是消费不是改造（铁律：本单对 dispatch-queue.ts 零改动）。
//
// 本模块纯 fs 读写底座，projects.ts / dispatch-queue.ts 同范式：读侧防御绝不抛、写穿
// 全量 tmp+rename 原子落盘、不 import session-manager（无环）。r-fix（C P2-2）修订：
// 坏 JSON 不再静默空态——响亮告警（console.warn＋调用侧审计帧）＋坏文件改名备份
// .bad-<epoch> 后空态起步，杜绝「下一笔写穿把整队列无声抹掉」。
// release 编排（调 dispatchWorker）在 session-manager orgCommand 单点挂——本文件只管
// 队列这份事实源。S2 消费面（定时窗口 cron / 额度联动 / snapshot 自动快照 / condition
// 条件批）不在本批：cron/projection/snapshot 字段先占位不消费。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { orgDir } from "./org.js";

// ---------- QueueItem schema（PRD §3；anchor 为 dispatchWorker 必需的补充字段） ----------
export type QueueStatus = "draft" | "ready" | "queued" | "held" | "dispatched" | "done" | "failed";
export type QueuePriority = "P0" | "P1" | "P2";

export interface QueueItem {
  /** 队列内唯一 id（q-<8hex>） */
  id: string;
  /** 工作线身份键（worktree/分支/回执命名沿用——同 slug 重 write 覆盖 draft 项） */
  slug: string;
  title: string;
  /** 项目目录（dispatchWorker anchor；gid 单派发时被组锚覆盖——dispatchWorker gid 分支语义） */
  anchor: string;
  /** 项目组 id（r-fix B-2/C P1-1：release 组派通道——gid 透传豁免无 gid 面目录锁、恢复
   * 选席/编制/看板全链；write 时缺省按 anchor 解析组，解析不到响亮拒。旧队列项无此
   * 字段=前 r-fix 散单形态，release 走无 gid 旧通道（目录锁照拦——回归面保持）） */
  gid?: string;
  /** 任务书全文（release 时原样作 prompt） */
  brief: string;
  status: QueueStatus;
  /** 入队闸结果（三铁律机器化：必需节+行号锚——闸不过=draft 留修改） */
  gate: { checked_at: number; passed: boolean; errors: string[] };
  /** 拓扑依赖（slug 引用——人写任务书可读；依赖项到达 dispatched/done 才解锁） */
  depends_on: string[];
  priority?: QueuePriority;
  /** 分组标签（如「第一批·续作」）——release 可按批过滤 */
  batch?: string;
  /** 粗估 token（选填，额度预算用——Q3 消费；未填=无预算约束全额放行，PM 口径 4） */
  token_estimate?: number;
  /** S2 占位：定时窗口（cron 表达式）——本批只存不消费 */
  cron?: string;
  /** S4 占位：投影/看板标签——本批只存不消费 */
  projection?: string;
  /** Q2 占位：中断快照（snapshot-all 自动填）——本批只存不消费 */
  snapshot?: { worktree?: string; commits?: string; uncommitted_files?: string; resume_note?: string };
  hold_reason?: string;
  created_at: number;
  updated_at: number;
  /** release 回写：dispatchWorker 返回的台账对账键 */
  dispatch_id?: string;
  dispatched_at?: number;
  /** 单调因果版本号（pq-causal，#277 P3-1）：入队=1、draft 重写/每次状态迁移 +1——变更漏斗
   * 只有 enqueueItem/transitionItem 两口（session-manager 全部经此，无手搓项），逐次自增＝
   * 真因果序。同毫秒碰撞时 updated_at 只是选边（毫秒时间戳表达不了因果先后），腿 merge LWW
   * 先比 seq 再回落 updated_at。旧盘项无此字段（格式升级窗口）按 0 回落，下次写穿自然烙上。 */
  seq?: number;
}

// ---------- 状态机（PRD §3：draft→ready→queued→dispatched→(done|failed)；held=可逆暂停） ----------
// ready 为 PRD 保留中间态（外部编排器可分步入队）；本批 write 闸过直接 queued、闸不过 draft。
// held 非终态：hold=queued→held、unhold=held→queued（PRD 括号把 held 列终态组，但 unhold
// 命令语义要求可回——按命令面定，回执注裁量）。done/failed 终态无出边；dispatched→done/failed
// 的 worker 收割回写钩子不在本批（S2 台账联动），状态机先放行迁移。
export const QUEUE_TRANSITIONS: Record<QueueStatus, readonly QueueStatus[]> = {
  draft: ["queued", "ready"],
  ready: ["queued"],
  queued: ["dispatched", "held"],
  held: ["queued"],
  dispatched: ["done", "failed"],
  done: [],
  failed: [],
};

export function canTransition(from: QueueStatus, to: QueueStatus): boolean {
  return QUEUE_TRANSITIONS[from]?.includes(to) ?? false;
}

// ---------- 文件域（<orgDir>/plan-queue.json，boards 惯例同款） ----------
interface PlanQueueFile {
  items: QueueItem[];
}

function planQueuePath(dir?: string): string {
  return join(dir ?? orgDir(), "plan-queue.json");
}

export interface PlanQueueLoadNotice {
  items: QueueItem[];
  /** 坏 JSON/坏形状时携带（r-fix C P2-2）：path=原文件，backup=备份落点（改名失败=""）——
   * 调用侧（session-manager）据此发链审计帧；本域件无环不发审计（无 this 通道）。 */
  corrupted?: { path: string; backup: string };
}

/** 纯盘面读（重试腿 merge 用——不合并挂起快照，防腿自引用）。损坏通知语义同主口。 */
function loadPlanQueueDisk(dir: string): QueueItem[] {
  return loadPlanQueueDetailed(dir, true).items;
}

/** 读队列＋损坏通知（r-fix 主口）：坏 JSON/items 非数组＝文件域损坏——console.warn 告警
 * ＋rename 备份 .bad-<epoch> 后空态起步（原内容不再被下一笔写穿无声覆盖）。无文件=
 * 干净空态（F4 语义保持，不备份不告警）。
 * R3 读合并：失败重试腿在途时（同 dir）返回 merge(挂起快照, 盘面)——后续命令读到真值
 *（「已派发未落盘」的 dispatched 迁移可见），陈旧前提操作被状态机闸自然拒；diskOnly
 * 供重试腿自身取纯盘面（防合并自引用）。 */
export function loadPlanQueueDetailed(dir?: string, diskOnly = false): PlanQueueLoadNotice {
  const d = dir ?? orgDir();
  const target = planQueuePath(d);
  let raw: string;
  try {
    raw = readFileSync(target, "utf-8");
  } catch {
    return { items: diskOnly || !pqRetry || pqRetry.dir !== d ? [] : pqRetry.pending }; // 无文件：腿挂起时挂起快照即真值
  }
  let notice: PlanQueueLoadNotice;
  try {
    const parsed = JSON.parse(raw) as Partial<PlanQueueFile>;
    if (Array.isArray(parsed.items)) notice = { items: parsed.items as QueueItem[] };
    else throw new Error("items 非数组（文件形状损坏）");
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    const backup = `${target}.bad-${Date.now()}`;
    let backed = true;
    try { renameSync(target, backup); } catch { backed = false; }
    console.warn(`[plan-queue] 队列文件损坏（${why}）——${backed ? `已备份 ${backup}` : "备份失败（权限/并发改名？）"}；空态起步（原内容不再被无声覆盖，需人工从备份找回）`);
    notice = { items: [], corrupted: { path: target, backup: backed ? backup : "" } };
  }
  if (!diskOnly && pqRetry && pqRetry.dir === d) {
    return { ...notice, items: mergePending(pqRetry.pending, notice.items) };
  }
  return notice;
}

/** 兼容旧口（测试/纯函数面）：只取 items。 */
export function loadPlanQueue(dir?: string): QueueItem[] {
  return loadPlanQueueDetailed(dir).items;
}

// ---------- 失败重试腿（R2/R3 收口版——review-v8m3s1-a A 路 P2×2） ----------
// R2 真退避：timer 直调不置 null（dispatch-queue saveDispatchQueue 原版形态）——attempt
// 沿链递增、delay 1s→4s→16s 封顶；与原版「三次停手」**有意分叉**：原版有
// dispatchQueueItems 内存权威兜底（停手只丢盘面投影），plan-queue 无内存权威（每命令从
// 盘 load）——停手=真丢，故**永不停手**（attempt≥3 只升 error 高噪，腿继续）。timer
// .unref?.() 挂起腿不阻进程退出（原版有，S1 漏——本批补）。
// R3 防吞三件：①重试腿不重写失败时的快照原文，改 **merge 落盘**——load 纯盘面逐 slug
// LWW（seq 先比、updated_at 兜底——pq-causal）合并挂起快照后写（B 命令成功写的新增项不丢、A 的 dispatched
// 迁移也补回）；②**读合并**——腿挂起期间 loadPlanQueue 返回 merge(挂起快照, 盘面)（同
// dir 才合并）：后续命令读到真值，「对已派发单 hold」类陈旧前提操作被状态机闸自然拒；
// ③**成功写不静默取消腿**——只有本次成功写已涵盖挂起迁移（sig 判据：merge(pending,items)
// 与 items 逐项同签名）才清腿，否则腿保留下次触发补回；腿自身 merge 落盘成功必然涵盖
// →自清。失败话术弃「内存态仍权威」失实注记（本域无内存权威），改披露真态。
let pqRetry: { attempt: number; timer?: NodeJS.Timeout; dir: string; pending: QueueItem[] } | null = null;

/** R3 merge：挂起快照 × 盘面逐 slug LWW（**先比单调因果序号 seq**——pq-causal，#277 P3-1：
 * updated_at 毫秒粒度表达不了同毫秒内的因果先后，`>`/`>=` 只是选边——盘 queued@T → 同毫秒
 * 迁移 dispatched@T → 该次盘写失败腿挂：旧判据平局盘面赢＝在途派发对队列失明（dispatch_id
 * 丢失、后续 release 可重派，反方审查沙盒探针实锤）；seq 由变更漏斗逐次自增，严格大者＝
 * 因果更近，两方向（陈旧 dispatched 不复活盘面 done＝pq-tie-guard F1／合法迁移不被陈旧盘面
 * 压掉＝P3-1）同一序解决。seq 平局（双方均缺＝旧盘升级窗口按 0，或同值）回落 updated_at
 * LWW＋**同毫秒盘面赢**（F1：盘面已过状态机的版本在平局时更可信））＋盘面独有项保留。 */
function mergePending(pending: QueueItem[], disk: QueueItem[]): QueueItem[] {
  const diskBySlug = new Map(disk.map((x) => [x.slug, x]));
  const out = pending.map((p) => {
    const d = diskBySlug.get(p.slug);
    if (!d) return p;
    const ps = p.seq ?? 0, ds = d.seq ?? 0;
    if (ps !== ds) return ps > ds ? p : d; // 因果序号定序（不等＝有一侧多走漏斗）
    return p.updated_at > d.updated_at ? p : d; // seq 平局回落 LWW＋同毫秒盘面赢（F1）
  });
  const pSlugs = new Set(pending.map((x) => x.slug));
  for (const d of disk) if (!pSlugs.has(d.slug)) out.push(d);
  return out;
}

/** 涵盖判据签名：slug@updated_at:status#seq 全集一致（merge 产物与本次写同签名＝挂起迁移已
 * 全部进盘）。pq-causal：签名带 seq——仅 updated_at:status 同而 seq 不同的真内容差（同毫秒
 * 迁移）不再被判「已涵盖」而吞腿。幂等性保持：腿自身 merge 落盘产物 E 满足 merge(P,E)≡E
 * （逐 slug 同内容＝同 seq → 签名同）→ 自清路径不受影响。 */
function itemsSig(xs: QueueItem[]): string {
  return xs.map((x) => `${x.slug}@${x.updated_at}:${x.status}#${x.seq ?? 0}`).sort().join("|");
}

/** 原子写（tmp+rename 半写不落）＋指数退避重试腿（1s/4s/16s 封顶、永不停手、merge 落盘）——
 * dispatch-queue.ts W-RESTARTDESIGN ⑥ 前科收编的同族件（分叉点见 pqRetry 头注）。 */
export function savePlanQueue(items: QueueItem[], dir?: string): boolean {
  const d = dir ?? orgDir();
  const target = planQueuePath(d);
  const tmp = target + ".tmp";
  try {
    if (!existsSync(d)) mkdirSync(d, { recursive: true });
    writeFileSync(tmp, JSON.stringify({ items }, null, 2) + "\n", "utf-8");
    renameSync(tmp, target);
    if (pqRetry && pqRetry.dir === d && itemsSig(mergePending(pqRetry.pending, items)) === itemsSig(items)) {
      // R3：仅当本次成功写已涵盖挂起迁移才清腿（含腿自身 merge 落盘成功自清路径）——
      // 后续命令的成功写若未涵盖（理论上读合并下必涵盖，防御异路），腿保留下次补回。
      if (pqRetry.timer) clearTimeout(pqRetry.timer);
      pqRetry = null;
    }
    return true;
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    const attempt = (pqRetry?.attempt ?? 0) + 1; // R2：timer 直调不置 null——attempt 沿链递增（真退避）
    if (pqRetry?.timer) clearTimeout(pqRetry.timer);
    // 挂起快照升级：腿已在途时新失败快照与旧快照 merge（两边迁移都保）再挂。
    // F2 跨 dir 换岗守卫（pq-tie-guard）：pqRetry 单槽被异 dir 失败接管时不得直接 merge——
    // 那会把 dir1 的挂起项劫进 dir2 的腿（dir1 迁移丢失＋dir2 盘面污染，#275 B 路探针实锤）。
    // 旧腿先尽力直写自家 dir（恢复窗内可救回）；补写失败响亮弃腿（盘面停留最后成功态）。
    let pending: QueueItem[];
    if (pqRetry && pqRetry.dir !== d) {
      const oldDir = pqRetry.dir;
      try {
        const oldTarget = planQueuePath(oldDir);
        writeFileSync(oldTarget + ".tmp", JSON.stringify({ items: mergePending(pqRetry.pending, loadPlanQueueDisk(oldDir)) }, null, 2) + "\n", "utf-8");
        renameSync(oldTarget + ".tmp", oldTarget);
        console.warn(`[plan-queue] 跨 dir 失败接管：旧腿（${oldDir}）挂起迁移已补写落盘（新腿接管 ${d}）`);
      } catch (e2) {
        console.error(`[plan-queue] 跨 dir 失败接管：旧腿（${oldDir}）补写失败被弃（盘故障持续，盘面停留最后成功态）: ${e2 instanceof Error ? e2.message : String(e2)}`);
      }
      pending = items;
    } else {
      pending = pqRetry ? mergePending(pqRetry.pending, items) : items;
    }
    pqRetry = { attempt, dir: d, pending };
    const delay = attempt === 1 ? 1_000 : attempt === 2 ? 4_000 : 16_000;
    const inflight = pending.filter((x) => x.status === "dispatched" && x.dispatch_id).map((x) => x.slug);
    if (attempt >= 3) {
      console.error(`[plan-queue] 队列落盘失败 x${attempt}（持续盘故障？）——盘面可能陈旧；已派发未落盘单：${inflight.length ? inflight.join(",") : "（本批无在途派发）"}——重试腿在途（merge 落盘），勿据 org queue list 重放: ${why}`);
    } else {
      console.warn(`[plan-queue] 队列落盘失败（第 ${attempt} 次，${delay / 1000}s 后重试腿合并落盘）: ${why}`);
    }
    pqRetry.timer = setTimeout(() => {
      if (!pqRetry) return;
      const disk = loadPlanQueueDisk(pqRetry.dir);
      void savePlanQueue(mergePending(pqRetry.pending, disk), pqRetry.dir);
    }, delay);
    pqRetry.timer.unref?.();
    return false;
  }
}

// ---------- 三铁律闸（leader-dispatch 同款任务书结构闸的机器化，PRD §3 gate） ----------
// 机器可验的两检（会话侧三铁律的过程纪律不可机器化，闸取其「夜间派发零返工」的结构面）：
//   ①必需节：brief 必含「任务步骤」与「验收点」两节（缺任一=拦 draft——夜间派发前发现
//     任务书缺节，而不是 worker 跑完才发现没验收口径）；
//   ②行号锚：brief 至少含一处 file:line 形态锚（如 relay/src/org.ts:1141）——无锚任务书
//     在夜间派出去=worker 全程盲找落点（1029 手工队列的教训）。
const REQUIRED_SECTIONS = ["任务步骤", "验收点"];
const ANCHOR_RE = /[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|sh|yml|yaml|py):\d+/;

export interface GateResult { passed: boolean; errors: string[] }

export function gateCheckBrief(brief: string): GateResult {
  const errors: string[] = [];
  for (const sec of REQUIRED_SECTIONS) {
    if (!brief.includes(sec)) errors.push(`任务书缺「${sec}」节（leader-dispatch 模板必需节）`);
  }
  if (!ANCHOR_RE.test(brief)) errors.push("任务书无行号锚（至少一处 file:line，如 relay/src/org.ts:1141——夜间派发零盲找）");
  return { passed: errors.length === 0, errors };
}

// ---------- 入队（write：闸过=queued 可直接 release；闸不过=draft 留修改） ----------
export interface EnqueueInput {
  slug: string;
  title: string;
  anchor: string;
  brief: string;
  /** r-fix：组派通道（write 侧已解析落位——本域件不查组表，存在性/归属校验在编排层） */
  gid?: string;
  batch?: string;
  priority?: QueuePriority;
  depends_on?: string[];
  token_estimate?: number;
  cron?: string;
  projection?: string;
}

function newId(): string {
  return "q-" + Math.random().toString(16).slice(2, 10);
}

export function enqueueItem(items: QueueItem[], input: EnqueueInput, now = Date.now()):
  { items: QueueItem[]; item: QueueItem } {
  if (!input.slug?.trim()) throw new Error("slug 必填（工作线身份键——worktree/分支/回执命名沿用）");
  if (!input.title?.trim()) throw new Error("title 必填");
  if (!input.anchor?.trim()) throw new Error("anchor 必填（项目目录——release 派发落点）");
  if (typeof input.brief !== "string" || !input.brief.trim()) throw new Error("brief 必填（任务书全文）");
  if (input.priority && !["P0", "P1", "P2"].includes(input.priority)) throw new Error("priority 必须是 P0|P1|P2");
  if (input.depends_on?.includes(input.slug)) throw new Error(`depends_on 不能含自身（${input.slug} 自依赖=环）`);
  const gate = gateCheckBrief(input.brief);
  // 同 slug 重 write：draft 项覆盖（修任务书重过闸）；非 draft 态拒覆盖（在途单不可静默改写）
  const prevIdx = items.findIndex((x) => x.slug === input.slug);
  if (prevIdx >= 0 && items[prevIdx].status !== "draft") {
    throw new Error(`slug ${input.slug} 已在队（${items[prevIdx].status}）——非 draft 态不可覆盖；hold/收割后另起 slug`);
  }
  const item: QueueItem = {
    id: prevIdx >= 0 ? items[prevIdx].id : newId(),
    slug: input.slug, title: input.title, anchor: input.anchor, brief: input.brief,
    status: gate.passed ? "queued" : "draft",
    gate: { checked_at: now, passed: gate.passed, errors: gate.errors },
    depends_on: input.depends_on?.filter((x) => x && x.trim()) ?? [],
    ...(input.gid ? { gid: input.gid } : {}),
    ...(input.batch ? { batch: input.batch } : {}),
    ...(input.priority ? { priority: input.priority } : {}),
    ...(input.token_estimate !== undefined && Number.isFinite(input.token_estimate) ? { token_estimate: input.token_estimate } : {}),
    ...(input.cron ? { cron: input.cron } : {}),
    ...(input.projection ? { projection: input.projection } : {}),
    created_at: prevIdx >= 0 ? items[prevIdx].created_at : now,
    updated_at: now,
    // pq-causal：因果序号漏斗①——新入队=1，draft 重写（同 slug 覆盖）+1（旧盘前项无 seq 按 0 起）
    seq: prevIdx >= 0 ? (items[prevIdx].seq ?? 0) + 1 : 1,
  };
  const next = prevIdx >= 0 ? items.map((x, i) => (i === prevIdx ? item : x)) : [...items, item];
  return { items: next, item };
}

// ---------- 状态迁移（非法迁移响亮报错——绝不静默吞） ----------
export function transitionItem(items: QueueItem[], id: string, to: QueueStatus, now = Date.now(), patch?: Partial<QueueItem>):
  { items: QueueItem[]; item: QueueItem } {
  const idx = items.findIndex((x) => x.id === id || x.slug === id); // id 或 slug 均可寻址（CLI 手性友好）
  if (idx < 0) throw new Error(`队列项不存在: ${id}`);
  const cur = items[idx];
  if (!canTransition(cur.status, to)) {
    throw new Error(`非法迁移: ${cur.slug} ${cur.status} → ${to}（合法目标: [${(QUEUE_TRANSITIONS[cur.status] || []).join(", ") || "终态"}]）`);
  }
  // draft→queued 隐含重过闸（修完任务书再入队——闸不过仍拦 draft）
  let gate = cur.gate;
  if (cur.status === "draft" && to === "queued") {
    const g = gateCheckBrief(cur.brief);
    gate = { checked_at: now, passed: g.passed, errors: g.errors };
    if (!g.passed) throw new Error(`重过闸未过（仍拦 draft）: ${g.errors.join("；")}`);
  }
  // pq-causal：因果序号漏斗②——每次状态迁移 +1（末位＝权威值，patch 不可覆盖；旧项无 seq 按 0 起）
  const item: QueueItem = { ...cur, ...patch, status: to, gate, updated_at: now, seq: (cur.seq ?? 0) + 1 };
  return { items: items.map((x, i) => (i === idx ? item : x)), item };
}

// ---------- release 三序展开（拓扑序＋优先级＋批次序） ----------
// 候选=queued 态；依赖解锁判据=被依赖项 status ∈ {dispatched, done}（在途/已完成都算
// 已让路——最小版不等待完成，拓扑序保证派发先后）；环=响亮跳过不炸整批。
// r-fix（B-1 拓扑保序）：分层 Kahn——每轮只解锁「依赖已被此前各轮安放/已 dispatched|done」
// 的单成一层，优先级/批次/created_at 只做**层内**排序，层间次序恒拓扑先行（旧版全域终排
// 可把 P0 依赖单排到被依赖单之前=depends_on 语义静默失效，B 路 V1 实证 [b,a]）。
const PRIO_RANK: Record<QueuePriority, number> = { P0: 0, P1: 1, P2: 2 };

/** 层内序：优先级（P0 先）→批次字典序（稳定）→created_at（FIFO 稳定收尾）——只在层内适用。 */
const withinLayer = (a: QueueItem, b: QueueItem) =>
  (a.priority ? PRIO_RANK[a.priority] : 9) - (b.priority ? PRIO_RANK[b.priority] : 9)
  || String(a.batch ?? "").localeCompare(String(b.batch ?? ""))
  || a.created_at - b.created_at;

/** 依赖复查（r-fix A R1）：对 live items 判 depends_on 是否全部解锁（被依赖项 dispatched|done）。
 * 返回未解锁的依赖 slug 列表（空=可派）。与 Kahn 解锁判据同口径、但**不含**「本轮稍后会派」
 * 的弱满足——release 循环逐单调 dispatchWorker 前复查用：上游受理失败（保持 queued）时
 * 依赖者当场跳过保 queued，不批批照放。缺项依赖（不在队列）按未解锁计（保守）。 */
export function unmetDeps(items: QueueItem[], depends_on: string[]): string[] {
  return depends_on.filter((d) => {
    const dep = items.find((x) => x.slug === d);
    return !(dep && (dep.status === "dispatched" || dep.status === "done"));
  });
}

export function releaseOrder(items: QueueItem[], opts: { batch?: string } = {}): { order: QueueItem[]; blocked: Array<{ item: QueueItem; why: string }> } {
  const pool = items.filter((x) => x.status === "queued" && (!opts.batch || x.batch === opts.batch));
  const bySlug = new Map(items.map((x) => [x.slug, x]));
  const blocked: Array<{ item: QueueItem; why: string }> = [];
  const layers: QueueItem[][] = [];
  const placed = new Set<string>();
  const pending = new Map(pool.map((x) => [x.slug, x]));
  let progress = true;
  while (pending.size && progress) {
    progress = false;
    const round: QueueItem[] = [];
    for (const [slug, x] of [...pending]) {
      const deps = (x.depends_on ?? []).filter((d) => d !== slug);
      const missing = deps.filter((d) => !bySlug.has(d));
      if (missing.length) { blocked.push({ item: x, why: `依赖项不在队列: ${missing.join(", ")}` }); pending.delete(slug); continue; }
      // 只认「此前各层已安放」或「已 dispatched/done」——本轮同层不解锁后继（强拓扑）
      const blocking = deps.filter((d) => {
        const dep = bySlug.get(d)!;
        return !placed.has(d) && !(dep.status === "dispatched" || dep.status === "done");
      });
      if (blocking.length === 0) {
        round.push(x);
        pending.delete(slug);
        progress = true;
      }
    }
    if (round.length) {
      round.sort(withinLayer);
      for (const x of round) placed.add(x.slug);
      layers.push(round);
    }
  }
  // 残余=环或池内互锁
  for (const x of pending.values()) blocked.push({ item: x, why: "依赖成环或池内互锁（检查 depends_on）" });
  return { order: layers.flat(), blocked };
}

// ---------- S2（v8-M3，t-ff4962f5）：cron 投影纯函数（plan 命令重 arm 腿的下一窗推导） ----------
/** v8-M3-S2 r-fix（F2b，t-841671fc）：quota 形重 arm 防抖下钳常量（10min）——executor
 *  重 arm 腿 triggerAfterMs 缺席/≤0 时钳到此值，与 plan 命令层 --flap-ms 缺省同源单常量
 * （勿两处魔数；抽常量防两缺省漂移分叉）。 */
export const PLAN_FLAP_DEFAULT_MS = 10 * 60_000;
// 最小子集口径（PRD §5b 场景=每日/夜间窗）：5 字段（minute hour dom month dow），minute/hour
// 全支持（`*`／数字／`a-b` 区间（含跨零点回绕，22-8 ≡ 22,23,0..7）／`a,b` 列表／`*/n` 步进
// ／组合项如 `22-23,0-8`）；dom/month/dow 仅支持 `*`（其余响亮报错并列支持面——全量 cron
// 的 DST/周历复杂度不值）。本地时区（relay 本机——夜间窗语义即本机夜间）。返回严格晚于
// from 的下一可达时刻（分钟粒度）；dom/mon/dow=* 下 (minute,hour) 对必在 24h 内可达——
// 扫描上界 48h 纯防御。timer 精度=CCR_WAKEUP_CHECK_MS 拍粒度（缺省 30s，PRD 场景足够）。

function parseCronField(raw: string, label: string, lo: number, hi: number): Set<number> {
  const out = new Set<number>();
  if (raw === "*") {
    for (let i = lo; i <= hi; i++) out.add(i);
    return out;
  }
  for (const item of raw.split(",")) {
    const m = /^(\*|[0-9]+-[0-9]+|[0-9]+)(?:\/([0-9]+))?$/.exec(item);
    if (!m) throw new Error(`cron ${label} 字段项不可解析: "${item}"（支持 * / 数字 / a-b 区间（跨零点回绕）/ a,b 列表 / */n 步进）`);
    const base = m[1]!;
    const step = m[2] !== undefined ? parseInt(m[2], 10) : 1;
    if (step < 1) throw new Error(`cron ${label} 步进须 ≥1: "${item}"`);
    if (base === "*") {
      for (let i = lo; i <= hi; i += step) out.add(i);
    } else if (base.includes("-")) {
      const [as, bs] = base.split("-");
      const a = parseInt(as!, 10), b = parseInt(bs!, 10);
      if (a < lo || a > hi || b < lo || b > hi) throw new Error(`cron ${label} 区间越界（${lo}-${hi}）: "${item}"`);
      if (a <= b) {
        for (let i = a; i <= b; i += step) out.add(i);
      } else {
        // 跨零点回绕（22-8 ≡ 22,23,0..7）——等价于两段拼接（与「22-23,0-7」组合同集）。
        // F3（r-fix，C P2）：回绕段远端排他——旧 `i <= b` 闭区间（22-8 含 8）与本节头注
        // 宣称（≡22,23,0..7）及窗闸半开 [from,to)（wakeup.ts）三处口径不一：边界时（8 时
        // 整段）cron 命中×窗闸拒=逐拍空转，`30 22-8` 的 08:30 拍永久被拒。对齐半开：回绕
        // 目标端 b 不含（步进两段各起语义不变，仅段端点从含 b 改到 b-1 止；非回绕段
        // a<=b 仍闭区间——cron 惯例不动）。
        for (let i = a; i <= hi; i += step) out.add(i);
        for (let i = lo; i < b; i += step) out.add(i);
      }
    } else {
      const v = parseInt(base, 10);
      if (v < lo || v > hi) throw new Error(`cron ${label} 值越界（${lo}-${hi}）: "${item}"`);
      if (step !== 1) throw new Error(`cron ${label} 单值步进无意义: "${item}"（步进只配 * 或区间）`);
      out.add(v);
    }
  }
  if (!out.size) throw new Error(`cron ${label} 字段解析为空集: "${raw}"`);
  return out;
}

export function nextRunAt(cron: string, from: number): number {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron 须为 5 字段（minute hour dom month dow），实得 ${parts.length} 字段: "${cron}"`);
  const [mf, hf, domf, monf, dowf] = parts;
  for (const [label, v] of [["dom", domf], ["month", monf], ["dow", dowf]] as const) {
    if (v !== "*") throw new Error(`cron ${label} 字段仅支持 *（最小子集——PRD 场景=每日/夜间窗，全量 cron 的 DST/周历复杂度不值）: "${v}"`);
  }
  const minutes = parseCronField(mf, "minute", 0, 59);
  const hours = parseCronField(hf, "hour", 0, 23);
  const start = Math.floor(from / 60_000) * 60_000 + 60_000; // 严格晚于 from 的下一分钟边界
  for (let t = start; t <= start + 48 * 3_600_000; t += 60_000) {
    const d = new Date(t);
    if (minutes.has(d.getMinutes()) && hours.has(d.getHours())) return t;
  }
  throw new Error(`cron 无可达时刻（检查字段组合）: "${cron}"`);
}
