// ---------- W2-6（DEV-104）：审查回执结构化四段式测试件 ----------
//
// 覆盖（任务书验收点全量）：
//   A 组·解析正例：cc-review 块多级条目（P0-P3 全）/多块合并/# 表头注释行跳过/
//     段内含 | 的建议文本不截断
//   B 组·降级负例：自由文本回执（无块）→ structured=false → 降级原文注入文本
//     （不阻断＋降级标记＋模板指路）；垃圾输入永不抛
//   C 组·坏行隔离：好行幸存、坏行入 malformed（半套模板回执不整体失效）
//   D 组·路由：键1 PR URL × dispatch-log in_review 行 → 命中；键2 分支 × 派单账
//     → 命中；终态单/双键未命中 → null（PM 回落）；判定单点 subFanTarget 复用
//   E 组·幂等账：cursor 写读回环＋原子写
//   F 组·真链 E2E：真 relay HTTP /api/deliver 登记 review-*.md（含 cc-review 块）
//     → 解析 → 机械返修单注入交付会话（notifyConfirm [待确认] todo）；降级回执
//     → 原文注入；无归属回执 → PM 回落；chain-audit 全模式一行留痕；重放幂等跳过
//
// 沙盒：test-dutywire 同款（CCR_ORG_DIR/CCR_DATA_DIR/CCR_ARTIFACTS_DIR 隔离）。
// 跑法：cd relay && env -u CCR_ORG_DIR -u CCR_TOKEN -u CCR_STUB_MODE npx tsx tests/test-reviewfindings.ts
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
import { startServer } from "../src/ws-server.js";
import { writeCollabMode } from "../src/settings.js";
import { appendDispatch } from "../src/org.js";
import {
  parseReviewFindings, buildReviewReworkMessage, buildDegradedReworkMessage,
  resolveReviewReworkTarget, readReviewReworkCursor, appendReviewReworkCursor,
} from "../src/review-findings.js";
import type { RelayConfig } from "../src/config.js";

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string, extra = ""): void {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra ? "｜" + extra : ""}`); }
}

const mkCfg = (port: number, dataDir: string): RelayConfig => ({
  port, token: "t", tokenGenerated: false, defaultCwd: "",
  model: "test-model", bridgeToken: "bt", dataDir,
  cloudUrls: [], cloudUrl: "", cloudToken: "", employeeConfigDir: null, accountToken: "",
});

function sandbox(tag: string): { dataDir: string; orgDir: string; prev: Record<string, string | undefined> } {
  const dataDir = mkdtempSync(join(tmpdir(), `ccr-revfind-${tag}-`));
  const orgDir = mkdtempSync(join(tmpdir(), `ccr-revfind-org-${tag}-`));
  const prev: Record<string, string | undefined> = { ...process.env } as Record<string, string | undefined>;
  process.env.CCR_ORG_DIR = orgDir;
  process.env.CCR_DATA_DIR = dataDir;
  process.env.CCR_ACCEPTANCE_DIR = join(dataDir, "acceptances");
  process.env.CCR_ARTIFACTS_DIR = join(dataDir, "artifacts");
  process.env.CCR_STORAGE_READ_MODE = "json";
  process.env.CCR_NO_TITLE_GEN = "1";
  process.env.CCR_CLOUD_URL = "";
  process.env.CCR_PROJECTS_ROOT = mkdtempSync(join(tmpdir(), `ccr-revfind-proj-${tag}-`));
  delete process.env.CC_DECK_PLUGIN;
  delete process.env.CCR_PARENT_PID;
  delete process.env.CCR_RELAY_CHILD;
  delete process.env.CCR_EMPLOYEE_CONFIG_DIR;
  return { dataDir, orgDir, prev };
}
function restore(prev: Record<string, string | undefined>): void {
  const keep = new Set(Object.keys(prev));
  for (const k of Object.keys(process.env)) if (!keep.has(k) && k.startsWith("CCR_")) delete process.env[k];
  for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}

/** 样例审查回执（真实形态——deck-reviewer 产出 + 结构化块尾随） */
function structuredReceipt(prUrl: string, branch: string): string {
  return [
    "# 独立审查回执（W2-6 样例）",
    "",
    "- 审查人：deck-reviewer",
    `- 对象：PR ${prUrl}，分支 \`${branch}\``,
    "",
    "## 审查结论：有条件通过（P1×1 必修）",
    "",
    "## 一、核验过程",
    "（自由文本叙事……）",
    "",
    "## 二、问题清单",
    "",
    "```cc-review",
    "# 级别|位置|问题|建议（W2-6 四段式，CONTRIBUTING）",
    "P1|relay/src/harvest.ts:151|尾行检查误伤多行结果摘录|取最后一行 结果： 行判断",
    "P2|web-console/css/base.css:806|灯相覆写波及子灯点|补一行复位 --st-working:#FFB020",
    "P3|relay/src/harvest.ts:40|LeaderDispatchRow 字段形态与派单账不一致|兼容 dispatch_id 双键",
    "P0|relay/src/harvest.ts:98|入参未 trim 直接匹配台账|trim 后再寻址",
    "```",
    "",
    "结果：有条件通过｜改动文件：review-findings.ts（新）",
  ].join("\n");
}

const PR_URL = "https://github.com/humumu130/cc-deck/pull/199";
const BRANCH = "agent/deck-fixer-1/w26-review-struct";

async function main(): Promise<void> {
  // ---------- A 解析正例 ----------
  console.log("A 解析正例:");
  {
    const text = structuredReceipt(PR_URL, BRANCH);
    const r = parseReviewFindings(text);
    assert(r.structured === true, "A① structured=true（块在+合法行≥1）");
    assert(r.blocks === 1, `A② 命中块数=1（实得 ${r.blocks}）`);
    assert(r.findings.length === 4, `A③ 四条全解析（实得 ${r.findings.length}）`);
    assert(r.malformed.length === 0, `A④ 零坏行（实得 ${r.malformed.length}）`);
    const [f1, f2, f3, f4] = r.findings;
    assert(f1.severity === "P1" && f1.loc === "relay/src/harvest.ts:151", "A⑤ 首条字段逐位（级别+位置）", JSON.stringify(f1));
    assert(f1.problem.includes("尾行检查") && f1.advice.includes("最后一行"), "A⑥ 问题/建议段完整");
    assert(f2.severity === "P2" && f3.severity === "P3" && f4.severity === "P0", "A⑦ P0-P3 分级字段全可解析");
    assert(f2.advice.includes("#FFB020") || f2.advice.includes("--st-working"), "A⑧ 建议文本含 #/var 特殊字符不炸（段内无 | 语境）");
    // 多块合并 + # 表头跳过 + 段内 | 不截断
    const multi = [
      "正文",
      "```cc-review",
      "# 表头行（跳过）",
      "P2|a.ts:1|问题一|建议含竖线|此处非第四段",
      "```",
      "```cc-review",
      "P1|b.ts:2|问题二|建议二",
      "```",
    ].join("\n");
    const r2 = parseReviewFindings(multi);
    assert(r2.blocks === 2 && r2.findings.length === 2, `A⑨ 多块合并（块 ${r2.blocks} 条 ${r2.findings.length}）`);
    assert(r2.findings[0].advice.includes("此处非第四段"), "A⑩ 段内 | 归建议段（split 上限 4）");
    assert(r2.malformed.length === 0 && !r2.findings.some((f) => f.problem.includes("级别|")), "A⑪ # 注释行不误入条目");
  }

  // ---------- B 降级负例（卡面红线） ----------
  console.log("B 降级负例（不按格式写→原文注入不阻断）:");
  {
    const freeText = [
      "# 独立审查回执（自由文本形态——审查者未按模板）",
      "",
      "## 审查结论：通过",
      "整体不错，发现两处小问题：",
      "1. `base.css:806` 灯相覆写波及子灯点，建议复位。",
      "2. `harvest.ts:151` 尾行检查可放宽。",
    ].join("\n");
    const r = parseReviewFindings(freeText);
    assert(r.structured === false && r.blocks === 0 && r.findings.length === 0, "B① 无块回执 structured=false（零块零条目）");
    const msg = buildDegradedReworkMessage("review-demo.md", freeText);
    assert(msg.includes("降级原文注入"), "B② 降级标记在（可观测）");
    assert(msg.includes("review-demo.md") && msg.includes("base.css:806"), "B③ 回执名+原文摘录在（人读映射保底）");
    assert(msg.includes("CONTRIBUTING"), "B④ 模板指路在（下次按格式写）");
    // 垃圾输入永不抛
    const garbage = "```cc-review\n\x00\x01垃圾行\nP9|超界级别\n只有三段|没有第四|也不够\n```\n";
    const rg = parseReviewFindings(garbage);
    assert(Array.isArray(rg.findings) && rg.malformed.length >= 3, `B⑤ 垃圾输入不抛且坏行入账（malformed ${rg.malformed.length}）`);
    assert(parseReviewFindings("").structured === false, "B⑥ 空文本安全");
  }

  // ---------- C 坏行隔离 ----------
  console.log("C 坏行隔离:");
  {
    const mixed = [
      "```cc-review",
      "P1|good.ts:10|好行|修这里",
      "P9|bad-sev.ts:1|级别超界|修这里",
      "X1|bad-prefix.ts:1|级别不合法|修这里",
      "P2|c.ts:20|另一好行|也修这里",
      "```",
    ].join("\n");
    const r = parseReviewFindings(mixed);
    assert(r.findings.length === 2, `C① 好行幸存（实得 ${r.findings.length}）`);
    assert(r.malformed.length === 2, `C② 坏行隔离入账（实得 ${r.malformed.length}）`);
    assert(r.findings.every((f) => f.loc !== "bad-sev.ts:1"), "C③ 坏行不误入条目");
    assert(r.structured === true, "C④ 半套模板回执 structured=true（好行≥1——不整体失效）");
  }

  // ---------- D 路由（台账权威两键） ----------
  console.log("D 路由（键1 PR URL / 键2 分支 → subFanTarget 终判）:");
  {
    const sb = sandbox("route");
    try {
      const workerSid = "w-revfind-route-01";
      // 键1：dispatch-log in_review 行，receipt 嵌同 PR URL（review-ledger begin 口径）
      appendDispatch({ ts: Date.now(), id: "dp-revfind-prurl-1", tier: "正经立项", target: "w1", status: "in_review", session_id: workerSid, receipt: `PR 互审发起：${PR_URL}（review-ledger begin）`, title: "路由演示单A" }, sb.orgDir);
      const t1 = resolveReviewReworkTarget(structuredReceipt(PR_URL, BRANCH));
      assert(t1?.dispatchId === "dp-revfind-prurl-1" && t1?.sessionId === workerSid && t1?.via === "pr-url", "D① 键1 命中：in_review 单×PR URL→交付会话", JSON.stringify(t1));
      // 终态单不投（subFanTarget 白名单外）
      appendDispatch({ ts: Date.now() + 1, id: "dp-revfind-done-2", tier: "正经立项", target: "w1", status: "done", session_id: workerSid, receipt: `PR 互审发起：${PR_URL}` }, sb.orgDir);
      const t2 = resolveReviewReworkTarget(structuredReceipt("https://github.com/humumu130/cc-deck/pull/999", BRANCH));
      assert(t2 === null, "D② 无 URL 命中单→null（终态/无归属不猜）");
      // 键2：派单账 branch（dispatch-log 行不带 branch——两本账分工）
      const did2 = "dp-revfind-branch-3";
      writeFileSync(join(sb.dataDir, "leader-dispatches.ndjson"), JSON.stringify({ dispatch_id: did2, title: "路由演示单B", session_id: workerSid, branch: "fix/route-demo-2" }) + "\n", "utf-8");
      appendDispatch({ ts: Date.now() + 2, id: did2, tier: "正经立项", target: "w1", status: "running", session_id: workerSid }, sb.orgDir);
      const receiptB = structuredReceipt("https://github.com/humumu130/cc-deck/pull/998", "fix/route-demo-2");
      const t3 = resolveReviewReworkTarget(receiptB);
      assert(t3?.dispatchId === did2 && t3?.sessionId === workerSid && t3?.via === "branch", "D③ 键2 命中：派单账 branch→交付会话", JSON.stringify(t3));
      // 多段分支（agent/<席>/<单> 实态）——截断失配回归钉
      const did3 = "dp-revfind-branch-4";
      const MULTI = "agent/deck-fixer-2/w26-demo";
      writeFileSync(join(sb.dataDir, "leader-dispatches.ndjson"), [
        JSON.stringify({ dispatch_id: did2, title: "路由演示单B", session_id: workerSid, branch: "fix/route-demo-2" }),
        JSON.stringify({ dispatch_id: did3, title: "路由演示单C（多段分支）", session_id: workerSid, branch: MULTI }),
      ].join("\n") + "\n", "utf-8");
      appendDispatch({ ts: Date.now() + 3, id: did3, tier: "正经立项", target: "w1", status: "running", session_id: workerSid }, sb.orgDir);
      const t3b = resolveReviewReworkTarget(structuredReceipt("https://github.com/humumu130/cc-deck/pull/997", MULTI));
      assert(t3b?.dispatchId === did3 && t3b?.sessionId === workerSid, "D③b 多段分支 token 全段命中（不截到首段）", JSON.stringify(t3b));
      // 键1 优先（同回执双键同在）
      const t4 = resolveReviewReworkTarget(structuredReceipt(PR_URL, "fix/route-demo-2"));
      assert(t4?.dispatchId === "dp-revfind-prurl-1" && t4?.via === "pr-url", "D④ 键1 优先于键2（PR URL 权威性）");
      // 全空回执
      assert(resolveReviewReworkTarget("无键自由文本回执") === null, "D⑤ 双键皆空→null（PM 回落）");
    } finally {
      restore(sb.prev);
    }
  }

  // ---------- E 幂等账 ----------
  console.log("E 幂等账（I2 铁律）:");
  {
    const sb = sandbox("cursor");
    try {
      assert(Object.keys(readReviewReworkCursor()).length === 0, "E① 空态（无文件=空账）");
      const ok = appendReviewReworkCursor("/x/review-a.md", { ts: 1, mode: "structured", via: "pr-url", findings: 4 });
      assert(ok && readReviewReworkCursor()["/x/review-a.md"]?.findings === 4, "E② 写读回环（原子写）");
      appendReviewReworkCursor("/x/review-b.md", { ts: 2, mode: "degraded" });
      const m = readReviewReworkCursor();
      assert(m["/x/review-a.md"] && m["/x/review-b.md"]?.mode === "degraded", "E③ 多行共存（追加不覆盖）");
    } finally {
      restore(sb.prev);
    }
  }

  // ---------- F 真链 E2E（deliver → 解析 → 注入） ----------
  console.log("F 真链 E2E（HTTP /api/deliver → 机械返修单注入交付会话）:");
  {
    const sb = sandbox("e2e");
    try {
      writeCollabMode(sb.dataDir, "no-leader");
      const bus = new EventBus({ persistPath: join(sb.dataDir, "events.ndjson") });
      const mgr = new SessionManager(bus, mkCfg(18855, sb.dataDir));
      const WORKER = "w-revfind-worker-1";
      const REVIEWER = "ext-revfind-reviewer-1";
      const mkExt = (id: string, cwd: string, name: string) => mgr.ensureExternal(id, cwd, name, `sdk-${id.slice(4, 10)}`);
      mkExt(WORKER, "/Users/u/dev/worker", "交付 worker（E2E）");
      mkExt(REVIEWER, "/Users/u/dev/reviewer", "审查席（E2E）");
      // 台账夹具：in_review 单 × 交付会话（键1）
      appendDispatch({ ts: Date.now(), id: "dp-revfind-e2e-1", tier: "正经立项", target: "w1", status: "in_review", session_id: WORKER, receipt: `PR 互审发起：${PR_URL}`, title: "E2E 演示单" }, sb.orgDir);

      const port = 18800 + Math.floor(Math.random() * 400);
      const cfg = mkCfg(port, sb.dataDir);
      const server = startServer(bus, mgr, cfg, {});
      await new Promise((r) => setTimeout(r, 300));
      const artDir = join(sb.dataDir, "artifacts");
      mkdirSync(artDir, { recursive: true });
      const tok = cfg.token;
      const deliver = async (path: string) => fetch(`http://127.0.0.1:${port}/api/deliver?token=${tok}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, cwd: "/Users/u", session_id: REVIEWER }) });

      // F1 结构化正例：登记 → 解析 → 返修单注入交付会话
      const revPath = join(artDir, "review-dev199-e2e.md");
      writeFileSync(revPath, structuredReceipt(PR_URL, BRANCH), "utf-8");
      const res1 = await deliver(revPath);
      assert(res1.status === 200, "F① 登记响应 200（注入链不阻断主路径）", String(res1.status));
      const workerTodos = (mgr.snapshot().find((x) => x.session_id === WORKER)?.todos ?? []).map((t) => t.content);
      assert(workerTodos.some((t) => t.includes("[待确认] 审查返修单")), "F② 交付会话收到机械返修单（notifyConfirm 既有通道——[待确认] todo）", JSON.stringify(workerTodos.map((t) => t.slice(0, 40))));
      const reworkTodo = workerTodos.find((t) => t.includes("审查返修单")) ?? "";
      assert(reworkTodo.includes("P1 relay/src/harvest.ts:151") && reworkTodo.includes("P0") && reworkTodo.includes("P3"), "F③ 四段式逐条行完整（分级+位置+问题）", reworkTodo.slice(0, 160));
      assert(reworkTodo.includes("P0/P1 必修完再收割"), "F④ 行动指引在（收割闸口径同 PR 评论回流）");
      // chain-audit 留痕
      const audit1 = readFileSync(join(sb.dataDir, "chain-audit.jsonl"), "utf-8");
      assert(audit1.includes('"review-rework-inject"') && audit1.includes("structured") && audit1.includes("via pr-url"), "F⑤ chain-audit 留痕（structured+via）");
      // 幂等：重放同回执零重投
      const todosBefore = workerTodos.length;
      await deliver(revPath);
      const workerTodos2 = (mgr.snapshot().find((x) => x.session_id === WORKER)?.todos ?? []).map((t) => t.content);
      assert(workerTodos2.filter((t) => t.includes("审查返修单")).length === 1 && workerTodos2.length === todosBefore, "F⑥ 重放幂等（cursor 在册零重投）", `实得 ${workerTodos2.length} vs 前 ${todosBefore}`);

      // F2 降级负例：自由文本回执（无结构化块但带 PR URL 路由键——真实形态：审查者
      // 不按模板写时正文仍会提到对象 PR）→ 原文注入（不阻断）
      const degradedPath = join(artDir, "review-dev199-free.md");
      writeFileSync(degradedPath, `# 自由文本审查回执\n\n对象：PR ${PR_URL}\n\n发现 base.css:806 灯相覆写问题，建议复位。\n`, "utf-8");
      const res2 = await deliver(degradedPath);
      assert(res2.status === 200, "F⑦ 降级回执登记响应 200（不阻断）");
      const workerTodos3 = (mgr.snapshot().find((x) => x.session_id === WORKER)?.todos ?? []).map((t) => t.content);
      assert(workerTodos3.some((t) => t.includes("降级原文注入") && t.includes("base.css:806")), "F⑧ 降级原文注入达交付会话（审查者不按格式写不丢意见）");
      const audit2 = readFileSync(join(sb.dataDir, "chain-audit.jsonl"), "utf-8");
      assert(audit2.includes("degraded"), "F⑨ 降级路径 chain-audit 留痕（机器可观测）");
      const cursorAfter = readReviewReworkCursor();
      assert(cursorAfter[degradedPath]?.mode === "degraded", "F⑩ 降级投递也进幂等账");

      // F3 无归属回执 → PM 回落（寻址未命中，返回 null；真链经 mgr 直调——HTTP 主链已由 F1/F2 验证）
      const orphan = join(artDir, "review-dev999-orphan.md");
      writeFileSync(orphan, structuredReceipt("https://github.com/humumu130/cc-deck/pull/777", "feat/orphan-demo"), "utf-8");
      const inj = mgr.injectReviewRework(orphan);
      assert(inj.mode === "pm-fallback", `F⑪ 无归属→pm-fallback（实得 ${inj.mode}）`, inj.detail);
      const audit3 = readFileSync(join(sb.dataDir, "chain-audit.jsonl"), "utf-8");
      assert(audit3.includes("pm-fallback"), "F⑫ PM 回落留痕（寻址未命中不静默）");
      const workerTodos4 = (mgr.snapshot().find((x) => x.session_id === WORKER)?.todos ?? []).map((t) => t.content);
      assert(!workerTodos4.some((t) => t.includes("review-dev999-orphan")), "F⑬ 无归属回执不误投交付会话");

      // F4 不可读路径 → skip 不炸
      const ghost = mgr.injectReviewRework(join(artDir, "review-ghost-not-exist.md"));
      assert(ghost.mode === "skip" || ghost.mode === "fail", `F⑭ 不可读回执安全跳过（实得 ${ghost.mode}）`);
      await server.close();
    } finally {
      restore(sb.prev);
    }
  }

  console.log(`\n========== reviewfindings 套件：${pass} 通过 / ${fail} 失败 ==========`);
  if (fail > 0) process.exit(1);
}

void main().catch((e: unknown) => { console.error("SUITE CRASH:", e); process.exit(1); });
