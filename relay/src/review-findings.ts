// W2-6 审查回执结构化四段式（DEV-104，T5 最小版）——纯函数底座（org.ts 同纪律：
// 不 import session-manager/EventBus，坏行容忍，读写盘全 try）。
// 审查→返修映射从「人读自由文本」变「机械可解析」的三件事：
//   ① 格式：审查回执（artifacts/review-*.md 约定）markdown 内 fenced block，
//      info string = cc-review，每行一条四段式（模板见 CONTRIBUTING「审查回执
//      结构化四段式」节）：
//        P<0-3>|文件:行号|问题|建议
//   ② 解析：parseReviewFindings 扫全部 cc-review 块（多块合并、# 注释行跳过、
//      坏行隔离不炸好行）→ 机械返修单 buildReviewReworkMessage；
//   ③ 容错降级（卡面红线）：审查者不按格式写 → structured=false →
//      buildDegradedReworkMessage 原文摘录注入，不阻断——降级痕迹由调用方
//      （session-manager.injectReviewRework）落 chain-audit。
// 路由面：回执 → 交付会话。两键机械寻址（不猜归属，subfanout 同款「台账权威」）：
//   键1 PR URL：回执正文里的 PR 链接 × dispatch-log 末行 receipt 含同 URL 的单
//      （review-ledger begin 行嵌 URL——leader-harvest --review 落账口径）；
//   键2 分支名：回执正文里的分支 token × leader-dispatches 派单账 branch 字段。
//   两键都经 subFanTarget 终判（在途白名单 + 承接会话非空）——判定单点不复制。
// 幂等（I2 铁律，pr-comment-cursor 同款）：org 目录 review-rework-cursor.json
//   按回执绝对路径记一行——deliver 重放同文件只投一次。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { orgDir, readDispatchLogFile } from "./org.js";
import { resolveDataDir } from "./config.js"; // DEV-224：data 面单源收敛（DL-P1-9 第一口闸家族；acceptance.ts 同款底座直取，org.ts 为同闸镜像非直取）
import { subFanTarget } from "./subfanout.js";

/** fenced block info string（识别键——审查者按此写，解析器按此扫） */
export const REVIEW_BLOCK_INFO = "cc-review";

export type ReviewSeverity = "P0" | "P1" | "P2" | "P3";

/** 四段式一条：级别|位置|问题|建议（位置=文件:行号，行号可用范围/缺省宽容） */
export interface ReviewFinding {
  severity: ReviewSeverity;
  loc: string;
  problem: string;
  advice: string;
}

export interface ReviewFindingsParseResult {
  findings: ReviewFinding[];
  /** 命中的 cc-review fenced block 数（0=审查者未按模板写→降级） */
  blocks: number;
  /** 坏行原样保留（截断）——回执侧可观测，不炸好行 */
  malformed: string[];
  /** blocks>0 且至少解析出一条合法行 */
  structured: boolean;
}

const SEV_RE = /^P([0-3])$/;
const PR_URL_RE = /https:\/\/github\.com\/[^/\s"')]+\/[^/\s"')]+?\/pull\/\d+/g;
/** 分支 token：type/name 形态（type ∈ feat|fix|diag|build + agent 席位线）——含多段
 *  分支（agent/<席>/<单>，deck-fixer 实态），尾随标点/分隔符裁掉（`fix/demo。` 等 prose 形态） */
const BRANCH_RE = /(?:agent|feat|fix|diag|build)\/[A-Za-z0-9._/-]+/g;
function branchTokens(text: string): string[] {
  return [...new Set((text.match(BRANCH_RE) ?? []).map((t) => t.replace(/[./-]+$/, "")))].filter(Boolean);
}

/** 扫全部 fenced block（```cc-review … ```）——未闭合块容忍到文末（半写回执不丢尾部条目）。
 *  注：终止面用绝对文末 (?![\s\S]) 而非 $（/m 下 $ 是任意行尾，惰性体会被首行截断——
 *  「块数对、体为空」的解析空转即此因，测试 A 组钉住）。 */
function extractBlocks(text: string): string[] {
  const out: string[] = [];
  const re = /^```([^\n`]*)[ \t]*\r?\n([\s\S]*?)(?:^```[ \t]*\r?$|(?![\s\S]))/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1].trim() === REVIEW_BLOCK_INFO) out.push(m[2]);
  }
  return out;
}

/** 四段式解析：多块合并；# 注释行（表头/说明）跳过；坏行（级别非法/字段<4）入
 *  malformed 不炸好行。**永不抛**——降级语义的地基。 */
export function parseReviewFindings(text: string): ReviewFindingsParseResult {
  const res: ReviewFindingsParseResult = { findings: [], blocks: 0, malformed: [], structured: false };
  if (!text) return res;
  const blocks = extractBlocks(text);
  res.blocks = blocks.length;
  for (const body of blocks) {
    for (const raw of body.split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue; // 空行/表头注释行
      const cut = line.split("|"); // 段内 | 归第四段（建议文本含 | 不炸——余段 join 回）
      const sev = cut[0].trim().toUpperCase();
      if (cut.length < 4 || !SEV_RE.test(sev)) {
        res.malformed.push(line.slice(0, 120));
        continue;
      }
      const severity = `P${sev.slice(1)}` as ReviewSeverity;
      const loc = cut[1].trim();
      const problem = cut[2].trim();
      const advice = cut.slice(3).join("|").trim();
      if (!loc || !problem) { // 位置/问题空=条目无锚点，机械返修单无处挂
        res.malformed.push(line.slice(0, 120));
        continue;
      }
      res.findings.push({ severity, loc, problem, advice });
    }
  }
  res.structured = res.blocks > 0 && res.findings.length > 0;
  return res;
}

function sevCount(findings: ReviewFinding[]): string {
  const n: Record<string, number> = { P0: 0, P1: 0, P2: 0, P3: 0 };
  for (const f of findings) n[f.severity]++;
  return `P0 ${n.P0}/P1 ${n.P1}/P2 ${n.P2}/P3 ${n.P3}`;
}

/** 机械返修单（结构化路径）：逐条「级别 位置 — 问题 → 建议」＋行动指引——措辞对齐
 *  pr-comment-trigger 返修单语义（P0/P1 必修完再收割）。 */
export function buildReviewReworkMessage(receiptName: string, findings: ReviewFinding[]): string {
  const lines = findings.map((f) => `${f.severity} ${f.loc} — ${f.problem}${f.advice ? ` → ${f.advice}` : ""}`);
  return [
    `审查返修单｜${receiptName}（cc-review 结构化 ${findings.length} 条：${sevCount(findings)}）：`,
    ...lines,
    "按条返修（P0/P1 必修完再收割；P2+ 可随批修或报 PM 备案；修复重推分支后 PM 重跑审查）",
  ].join("\n");
}

/** 降级路径（卡面红线：不按格式写→原文注入不阻断）：摘录注入＋降级披露＋模板指路。
 *  降级痕迹的机器面=本函数返回文本的「降级」标记 + 调用方 chain-audit 行。 */
export function buildDegradedReworkMessage(receiptName: string, receiptText: string): string {
  const head = receiptText.replace(/\s+/g, " ").trim().slice(0, 400);
  return [
    `审查回执（降级原文注入）｜${receiptName}：`,
    "回执未含 cc-review 结构化块（审查者未按模板写）——返修映射退人读，原文摘录如下：",
    `「${head}」`,
    "按回执意见返修（P0/P1 必修完再收割）；结构化模板见仓库 CONTRIBUTING「审查回执结构化四段式」。",
  ].join("\n");
}

// ---------- 路由（回执 → 交付会话；纯读台账，subfanout 判定单点收口） ----------
export interface ReviewReworkTarget {
  dispatchId: string;
  sessionId: string;
  /** 命中键：pr-url（dispatch-log receipt 嵌同 PR URL）/ branch（派单账 branch 字段） */
  via: "pr-url" | "branch";
}

// DEV-224：原私有 dataDirOf() 内联（CCR_DATA_DIR || join(HOME ?? "~", ".cc-deck", "data")）
// 无闸且非单源（harvest.ts dataDir() 同型残留，同批收敛）——收敛到 config.resolveDataDir()。
// 语义注记：原 HOME??\"~\" 缺省在 HOME 未设的平台产出字面 \"~/.cc-deck/data\" 死路径（寻址
// 恒空=静默降级），单源 homedir() 跨平台取真值；生产 bundle 解析不变（~/.cc-deck/data）。

/** 派单账（leader-dispatches.ndjson）branch 寻址——字段缺省宽容（账在写侧演进；
 *  id 键 dispatch_id/id 双形态兼容——harvest.ts 同款不信任处理）。 */
function dispatchIdsByBranch(branches: Set<string>, dataDir: string): string[] {
  const p = join(dataDir, "leader-dispatches.ndjson");
  if (!existsSync(p) || branches.size === 0) return [];
  const out: string[] = [];
  try {
    for (const line of readFileSync(p, "utf-8").split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try {
        const row = JSON.parse(t) as { dispatch_id?: unknown; id?: unknown; branch?: unknown };
        const did = typeof row.dispatch_id === "string" ? row.dispatch_id : typeof row.id === "string" ? row.id : "";
        if (did && typeof row.branch === "string" && branches.has(row.branch)) out.push(did);
      } catch { /* 坏行跳过 */ }
    }
  } catch { /* 读失败=空（寻址退化，不阻断） */ }
  return out;
}

/** 回执 → 交付会话机械寻址：候选单两键收集 → subFanTarget 终判（在途白名单+承接
 *  会话非空+末行收敛）。无命中=null（调用方回落 PM——现行为，非故障）。 */
export function resolveReviewReworkTarget(receiptText: string, dir?: string, dataDir?: string): ReviewReworkTarget | null {
  const candidates: { did: string; via: "pr-url" | "branch" }[] = [];
  // 键1：PR URL × dispatch-log 末行 receipt（review-ledger begin 嵌 URL 口径）
  const prUrls = new Set<string>(receiptText.match(PR_URL_RE) ?? []);
  if (prUrls.size > 0) {
    const last = new Map<string, ReturnType<typeof readDispatchLogFile>[number]>();
    for (const e of readDispatchLogFile(dir)) last.set(e.id, e); // 末行赢（org 读账口径）
    for (const e of last.values()) {
      const url = (e.receipt ?? "").match(PR_URL_RE)?.[0];
      if (e.session_id && url && prUrls.has(url)) candidates.push({ did: e.id, via: "pr-url" });
    }
  }
  // 键2：分支 token × 派单账 branch
  for (const did of dispatchIdsByBranch(new Set(branchTokens(receiptText)), dataDir ?? resolveDataDir())) candidates.push({ did, via: "branch" });
  for (const c of candidates) {
    const fan = subFanTarget(c.did, dir);
    if (fan) return { dispatchId: fan.dispatchId, sessionId: fan.sessionId, via: c.via };
  }
  return null;
}

// ---------- 幂等账（I2 铁律：同回执路径只投一次；pr-comment-cursor 同款原子写） ----------
export interface ReviewReworkCursorRow {
  ts: number;
  mode: string;
  via?: string;
  findings?: number;
}

function cursorPath(dir?: string): string {
  return join(dir ?? orgDir(), "review-rework-cursor.json");
}

export function readReviewReworkCursor(dir?: string): Record<string, ReviewReworkCursorRow> {
  try {
    const raw = JSON.parse(readFileSync(cursorPath(dir), "utf-8")) as Record<string, unknown>;
    const out: Record<string, ReviewReworkCursorRow> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v === "object" && typeof (v as ReviewReworkCursorRow).ts === "number") out[k] = v as ReviewReworkCursorRow;
    }
    return out;
  } catch {
    return {}; // 无文件/坏 JSON=空态（首投全量，写穿自愈）
  }
}

export function appendReviewReworkCursor(receiptPath: string, row: ReviewReworkCursorRow, dir?: string): boolean {
  try {
    const d = dir ?? orgDir();
    mkdirSync(d, { recursive: true });
    const map = readReviewReworkCursor(d);
    map[receiptPath] = row;
    const p = cursorPath(d);
    const tmp = p + ".tmp";
    writeFileSync(tmp, JSON.stringify(map), "utf-8");
    renameSync(tmp, p); // 原子换名（半写不腐蚀）
    return true;
  } catch (e) {
    console.warn(`[review-rework] cursor 写失败（本单幂等账不进，重放将重投——at-least-once 容错）: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}
