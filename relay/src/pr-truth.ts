// v8-M3-S3（t-b42f7a20，设计 docs/design/v8-orchestration-semantics.md §6 M3＋调研
// w-v8-m3-slicing.md §三）：pr_checks 谓词的 **PR 真值采集腿**。
//
// 背景缺口：台账 pr_state 词表（open/merged/ci_green/ci_red/ci_unknown）是上报方带的
// 快照（prchip pr-report 写入，relay 不主动查 GitHub——session-manager 既有注释明示）；
// pr_checks 要「事实驱动」必须 relay 主动查真值。本模块=受查集轮询＋缓存＋新鲜度过滤，
// 轮询路线四条论证已定（单机事实源路线/gh CLI 既定认证面/patrol 刀3 同源采集可合流/
// CI 事件分钟级容忍 5min 档），webhook 不做（需公网入口，与自建云桥「只承载触达不承载
// 事实检查」路线冲突）。
//
// 事实源：`gh pr view <url> --json state,mergeable,statusCheckRollup`（借道 gh CLI 自身
// 认证——零新增密钥面；代理走 CCR_GH_PROXY 单源 env（ghSpawnEnv，本批四处统一））。
//
// fail-open 军规（任务书口径4）：gh 查询失败＝该条目不更新（旧值随陈旧阈自动出事实面）；
// 缓存陈旧（距上次成功采集 >2 拍）＝事实面剔除 → 谓词恒 false——**禁止旧真值触发唤醒**
//（宁可漏不可错）。关联账 byDispatch 是身份映射非事实，不参与新鲜度过滤。
//
// 受查集防护（任务书口径5）：集＝在途/审查中派单关联 PR（小集——台账末行收敛在途态
// ×pr_url 三源：行字段→板卡 pr_url+dispatch_id→回执正则）；单拍并发上限 CCR_PR_TRUTH_MAX
//（缺省 8，集膨胀时最陈旧优先、余量下拍续查）；集外不查。
//
// 挂档纪律（patrol 族）：独立 5min 档（CCR_PR_TRUTH_MS，0=显式关）；首拍相位 50s
//（patrol 0s / pr-comment 20s / quota 35s 之后错峰——sqlitefix 三定时器错峰同款）；
// 周期捕获不炸（单条失败跳过保旧值）；timer.unref（不阻进程退出）；报告行落
// dataDir/pr-truth-report.md（quota-watch appendReport 同款 200 行帽）。纯数据采集腿
// 无投递动作，不走 auto-tiers 三档（档位语义只辖「自主研判投递」面——pr-comment 先例
// 的 observe/auto 分档在投递侧，不在采集侧）。
//
// 模块分层（board-truth 同哲学）：判定纯函数化（ciOfRollup/parsePrViewJson/
// collectPrTruthTargets/prTruthChecks/freshPrTruthChecks——测试直测免 mock 子进程）；
// IO（gh 调用/缓存写/域读）在集成面（PrTruthModule）。
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { orgDir, readDispatchLogFile, type DispatchEntry } from "./org.js";
import { listGroups, loadBoardFile } from "./projects.js";
import { ghSpawnEnv } from "./gh-repo.js";
import { PR_URL_FULL_RE } from "./pr-comment-trigger.js";

/** 受查台账态白名单——subFanTarget ACTIVE_STATUSES 同源口径（dispatched/running/
 *  queued/in_review：在途+审查期。done/failed 终态单不入受查集——收割后的事实归
 *  patrol 刀3 对账兜底，不走唤醒面）。改词表两处同步（本处注释锚）。 */
const PR_TRUTH_ACTIVE_STATUSES: ReadonlySet<string> = new Set(["dispatched", "running", "queued", "in_review"]);
/** 板卡受查态：审查中泳道（board-truth prStaleBoardActions 同口径） */
const PR_TRUTH_BOARD_STATUSES: ReadonlySet<string> = new Set(["submitted", "ready_to_install"]);

/** 单 PR 真值缓存条目（gh 原值＋归一 ci；state/mergeable 归一大写——boardtruth R1
 *  P0-1 教训：gh 返回大写，双侧归一比较防大小写两形态恒不中） */
export interface PrTruthEntry {
  prUrl: string;
  fetchedAt: number;
  /** gh pr view state：OPEN/MERGED/CLOSED（归一大写） */
  state: string;
  /** gh pr view mergeable：MERGEABLE/CONFLICTING/UNKNOWN（缺省 undefined=gh 未回） */
  mergeable?: string;
  /** statusCheckRollup 归一：red=存在失败检查；green=至少一绿且零红；unknown=无结论/全 pending */
  ci: "green" | "red" | "unknown";
}

/** 缓存文件形状（org 目录 pr-truth-cache.json，pr-comment-cursor.json 同惯例） */
export interface PrTruthCache {
  savedAt: number;
  /** dispatchId → prUrl 关联账（板卡优先/台账兜底/回执正则第三——身份映射非事实，
   *  不参与新鲜度过滤；谓词 dispatchId 键经此解析） */
  byDispatch: Record<string, string>;
  /** prUrl → 真值条目 */
  entries: Record<string, PrTruthEntry>;
}

// ---------- 纯函数面（测试直测） ----------

/** statusCheckRollup → ci 归一。条目两形态：check run（conclusion）与 commit status
 *  （state）。红=FAILURE/TIMED_OUT/ACTION_REQUIRED/ERROR（存在即红——CI 红唤醒的本义）；
 *  绿=SUCCESS（至少一绿且零红）；SKIPPED/NEUTRAL/CANCELLED 既不红也不绿（取消/跳过
 *  不是失败也不是通过）；无任何结论（全 pending/空数组）=unknown（宁可漏不可错——
 *  pending 不当绿也不当红，防「开查即绿」与「排队中误红」两头误判）。 */
export function ciOfRollup(rollup: unknown): "green" | "red" | "unknown" {
  if (!Array.isArray(rollup) || rollup.length === 0) return "unknown";
  let green = 0;
  for (const c of rollup) {
    if (!c || typeof c !== "object") continue;
    const raw = (c as { conclusion?: unknown; state?: unknown }).conclusion ?? (c as { state?: unknown }).state;
    if (typeof raw !== "string" || !raw) continue;
    const s = raw.toUpperCase();
    if (s === "FAILURE" || s === "TIMED_OUT" || s === "ACTION_REQUIRED" || s === "ERROR") return "red";
    if (s === "SUCCESS") green++;
  }
  return green > 0 ? "green" : "unknown";
}

/** gh pr view --json state,mergeable,statusCheckRollup 的 stdout 解析。坏 JSON/缺
 *  state → null（调用方按查询失败处理：不更新条目——fail-open）。 */
export function parsePrViewJson(stdout: string): { state: string; mergeable?: string; ci: "green" | "red" | "unknown" } | null {
  try {
    const o = JSON.parse(stdout) as { state?: unknown; mergeable?: unknown; statusCheckRollup?: unknown };
    if (typeof o.state !== "string" || !o.state) return null;
    return {
      state: o.state.toUpperCase(),
      ...(typeof o.mergeable === "string" && o.mergeable ? { mergeable: o.mergeable.toUpperCase() } : {}),
      ci: ciOfRollup(o.statusCheckRollup),
    };
  } catch {
    return null;
  }
}

/** 真值条目 → 谓词消费面三布尔（expect 语义互斥面：merged 与态位开门——终态 PR 的
 *  历史 CI 红/陈旧冲突不再当事实；ci_red/merge_conflict 仅 OPEN 态成立） */
export function prTruthChecks(e: Pick<PrTruthEntry, "state" | "mergeable" | "ci">): { merged: boolean; ciRed: boolean; mergeConflict: boolean } {
  const open = e.state === "OPEN";
  return {
    merged: e.state === "MERGED",
    ciRed: open && e.ci === "red",
    mergeConflict: open && e.mergeable === "CONFLICTING",
  };
}

/** 板卡受查面最小形状（projects BoardEntry 的读侧子集——pr_url/dispatch_id/status） */
export interface PrTruthBoardFace {
  gid: string;
  entries: Array<{ dispatch_id?: string; pr_url?: string; status?: string }>;
}

/** 受查集收集（纯读）：台账末行收敛在途行 × pr_url（行字段优先→回执正则第三兜底）
 *  ＋ 板卡审查中条目（pr_url+dispatch_id）。板卡优先于台账（同 dispatchId 板卡值
 *  覆盖——板卡 prchip 是收割链实时落值面）；按 prUrl 去重保序（多单同 PR 只查一次）。 */
export function collectPrTruthTargets(
  rows: DispatchEntry[],
  boards: PrTruthBoardFace[],
): Array<{ dispatchId: string; prUrl: string; source: "ledger" | "board" }> {
  const byId = new Map<string, DispatchEntry>();
  for (const e of rows) {
    if (e && typeof e.id === "string" && e.id) byId.set(e.id, e); // 末行赢（append-only 状态机）
  }
  const out = new Map<string, { dispatchId: string; prUrl: string; source: "ledger" | "board" }>(); // key=dispatchId
  for (const e of byId.values()) {
    if (!PR_TRUTH_ACTIVE_STATUSES.has(e.status)) continue;
    const url = (typeof e.pr_url === "string" && e.pr_url.startsWith("https://") && e.pr_url)
      || (typeof e.receipt === "string" ? (e.receipt.match(PR_URL_FULL_RE)?.[0] ?? "") : "");
    if (!url || !e.id) continue;
    out.set(e.id, { dispatchId: e.id, prUrl: url, source: "ledger" });
  }
  for (const b of boards) {
    for (const ent of b.entries ?? []) {
      if (!ent || !PR_TRUTH_BOARD_STATUSES.has(String(ent.status ?? ""))) continue;
      const url = String(ent.pr_url ?? "");
      const did = String(ent.dispatch_id ?? "");
      if (!url.startsWith("https://") || !did) continue;
      out.set(did, { dispatchId: did, prUrl: url, source: "board" }); // 板卡优先（覆盖台账值）
    }
  }
  return [...out.values()];
}

/** 新鲜度过滤（fail-open 核心）：fetchedAt 距 now 超 staleMs 的条目剔除——旧真值
 *  不进事实面（谓词恒 false），宁可漏唤醒不可用陈旧事实误唤醒。 */
export function freshPrTruthChecks(
  cache: PrTruthCache,
  now: number,
  staleMs: number,
): Array<{ prUrl: string; merged: boolean; ciRed: boolean; mergeConflict: boolean }> {
  const out: Array<{ prUrl: string; merged: boolean; ciRed: boolean; mergeConflict: boolean }> = [];
  for (const e of Object.values(cache.entries)) {
    if (now - e.fetchedAt > staleMs) continue;
    out.push({ prUrl: e.prUrl, ...prTruthChecks(e) });
  }
  return out;
}

// ---------- 缓存 IO（原子写＋坏 JSON 容忍空态——dispatch-queue.ts 同范式） ----------

function truthCachePath(dir?: string): string {
  return join(dir ?? orgDir(), "pr-truth-cache.json");
}

export function loadPrTruthCache(dir?: string): PrTruthCache {
  try {
    const raw = JSON.parse(readFileSync(truthCachePath(dir), "utf-8")) as Partial<PrTruthCache>;
    return {
      savedAt: typeof raw.savedAt === "number" ? raw.savedAt : 0,
      byDispatch: raw.byDispatch && typeof raw.byDispatch === "object" ? raw.byDispatch : {},
      entries: raw.entries && typeof raw.entries === "object" ? raw.entries : {},
    };
  } catch {
    return { savedAt: 0, byDispatch: {}, entries: {} };
  }
}

export function writePrTruthCache(cache: PrTruthCache, dir?: string): boolean {
  try {
    const d = dir ?? orgDir();
    mkdirSync(d, { recursive: true });
    const p = truthCachePath(d);
    const tmp = p + ".tmp";
    writeFileSync(tmp, JSON.stringify(cache), "utf-8");
    renameSync(tmp, p); // 原子换名（半写不腐蚀）
    return true;
  } catch (e) {
    console.warn(`[pr-truth] 缓存写失败（内存态权威，本拍事实面仍可用，下拍重写）: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

// ---------- 集成面（周期采集腿） ----------

/** 生产 gh 调用（execFile 异步＋超时＋代理单源 env；借道 gh CLI 认证零新增密钥面） */
function ghPrView(prUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "gh",
      ["pr", "view", prUrl, "--json", "state,mergeable,statusCheckRollup"],
      { timeout: 10_000, maxBuffer: 4 * 1024 * 1024, env: ghSpawnEnv() },
      (err, stdout) => {
        if (err) reject(new Error(`gh pr view 失败（${prUrl}）: ${err.message.slice(0, 120)}`));
        else resolve(String(stdout));
      },
    );
  });
}

export interface PrTruthOptions {
  /** org 目录（缓存/台账/板卡读根；缺省 orgDir()——env 跟随） */
  dir?: string;
  /** 周期（ms；缺省 env CCR_PR_TRUTH_MS 再缺省 5min；0=显式关）。显式传入优先（测试/装配） */
  intervalMs?: number;
  /** 单拍查询上限（缺省 env CCR_PR_TRUTH_MAX 再缺省 8——集膨胀防护） */
  maxPerTick?: number;
  /** 陈旧阈（拍数：fetchedAt 距今 >N×周期 → 出事实面；缺省 2——任务书口径4「2-3 实测定」取 2） */
  staleTicks?: number;
  /** gh 执行缝（缺省生产 ghPrView；测试注入桩） */
  execGh?: (prUrl: string) => Promise<string>;
  now?: () => number;
  report?: (line: string) => void;
}

export class PrTruthModule {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private cache: PrTruthCache = { savedAt: 0, byDispatch: {}, entries: {} };

  constructor(private readonly opts: PrTruthOptions) {}

  private intervalMs(): number {
    if (this.opts.intervalMs !== undefined) return this.opts.intervalMs;
    const raw = process.env.CCR_PR_TRUTH_MS;
    if (raw === undefined || raw.trim() === "") return 300_000;
    const n = Number(raw.trim());
    return Number.isFinite(n) && n >= 0 ? n : 300_000;
  }
  private maxPerTick(): number {
    if (this.opts.maxPerTick !== undefined) return this.opts.maxPerTick;
    const raw = process.env.CCR_PR_TRUTH_MAX;
    if (raw === undefined || raw.trim() === "") return 8;
    const n = Number(raw.trim());
    return Number.isInteger(n) && n >= 1 ? n : 8;
  }
  private staleMs(): number {
    const ticks = this.opts.staleTicks ?? 2;
    return Math.max(ticks, 1) * this.intervalMs();
  }
  private dir(): string {
    return this.opts.dir ?? orgDir();
  }
  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** 启动时读缓存（重启不冷启动——条目新鲜度自然裁决可用性，陈旧自动出事实面） */
  loadFromDisk(): void {
    this.cache = loadPrTruthCache(this.dir());
  }

  start(): void {
    if (this.timer) return; // 幂等启动
    const ms = this.intervalMs();
    if (ms <= 0) return; // 显式 0=关（逃生阀）
    setTimeout(() => { if (this.timer) void this.cycleOnce(); }, 50_000).unref?.(); // 相位 50s 错峰
    this.timer = setInterval(() => { void this.cycleOnce(); }, ms);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 受查集收集（IO 面：台账尾窗＋在办组板卡——patrol 刀3 同口径只扫 active 组） */
  targets(): Array<{ dispatchId: string; prUrl: string; source: "ledger" | "board" }> {
    const boards: PrTruthBoardFace[] = [];
    for (const g of listGroups(this.dir()).filter((x) => x.status === "active")) {
      const b = loadBoardFile(g.id, this.dir());
      if (b) boards.push({ gid: g.id, entries: (b.entries ?? []) as unknown as PrTruthBoardFace["entries"] });
    }
    return collectPrTruthTargets(readDispatchLogFile(this.dir()), boards);
  }

  /** 单拍采集（测试直调面；生产由 start 档位驱动）。串行锁防重入；单条失败跳过保旧值
   *  （fail-open：陈旧自动出事实面，不误唤醒）；最陈旧优先查（fetchedAt asc——集膨胀
   *  时轮转覆盖，不是恒查头部几条）。 */
  async cycleOnce(): Promise<{ targets: number; polled: number; ok: number; fail: number }> {
    if (this.running) return { targets: 0, polled: 0, ok: 0, fail: 0 };
    this.running = true;
    let ok = 0, fail = 0, polled = 0;
    let targetsN = 0;
    try {
      const now0 = this.now();
      const targets = this.targets();
      targetsN = targets.length;
      // byDispatch 全量刷新（关联账=身份映射，随受查集演进；离集单的关联保留到下一拍覆盖——
      // 谓词侧新鲜度只辖真值条目，关联不存在误唤醒面）
      for (const t of targets) this.cache.byDispatch[t.dispatchId] = t.prUrl;
      // 去重 URL＋最陈旧优先＋单拍上限
      const uniq = new Map<string, number>(); // prUrl → fetchedAt（排序键）
      for (const t of targets) {
        const prev = uniq.get(t.prUrl);
        const at = this.cache.entries[t.prUrl]?.fetchedAt ?? 0;
        if (prev === undefined || at < prev) uniq.set(t.prUrl, at);
      }
      const queue = [...uniq.entries()].sort((a, b) => a[1] - b[1]).map(([u]) => u).slice(0, this.maxPerTick());
      const exec = this.opts.execGh ?? ghPrView;
      for (const url of queue) {
        polled++;
        try {
          const parsed = parsePrViewJson(await exec(url));
          if (parsed) {
            this.cache.entries[url] = { prUrl: url, fetchedAt: this.now(), state: parsed.state, ...(parsed.mergeable ? { mergeable: parsed.mergeable } : {}), ci: parsed.ci };
            ok++;
          } else {
            fail++; // 解析失败＝本条不更新（旧值留用，陈旧自动出事实面）
          }
        } catch {
          fail++; // gh 失败同上——单条跳过不炸周期
        }
      }
      this.cache.savedAt = now0;
      writePrTruthCache(this.cache, this.dir());
      if (targets.length > 0 || fail > 0) {
        this.opts.report?.(`cycle: 受查 ${targets.length}（板卡+台账）→ 查 ${polled}（ok ${ok}/fail ${fail}），新鲜条目 ${this.truthFacts().prChecks.length}`);
      }
    } finally {
      this.running = false;
    }
    return { targets: targetsN, polled, ok, fail };
  }

  /** 事实面（wakeup facts 消费——新鲜条目＋关联账；fail-open：腿关/无数据=空集） */
  truthFacts(): { prChecks: Array<{ prUrl: string; merged: boolean; ciRed: boolean; mergeConflict: boolean }>; prDispatchUrl: Record<string, string> } {
    return {
      prChecks: freshPrTruthChecks(this.cache, this.now(), this.staleMs()),
      prDispatchUrl: this.cache.byDispatch,
    };
  }
}

/** 缓存文件存在性（演练/排障面） */
export function prTruthCacheExists(dir?: string): boolean {
  return existsSync(truthCachePath(dir));
}
