// W-CARDLIFE-R2 测试件：板卡生命周期强制化（1105 深夜用户令「不靠规则靠机制」）
//   A pr-report MERGED→当轮+同链前代自动翻（转移内建于动作）+资格闸（非 submitted 不翻+告警）
//   B 收口资格位（回执尾行合规才进 submitted；不合规板完全不动）+板写失败重试×3→degraded
//   C 静态锁（harvest 降级标注/relay 接线/词表）
// 真链：SessionManager 全链 orgAction pr-report/closeOpenDispatches→**板仓 JSON 断言**
//（不是 mock 返回值——design-cardlife「存状态」铁律：断言落盘实态）。三断链形态故障
// 注入：B2=回执缺失（证据误翻面）、A3=未过审 merged（矛盾态）、A2=同链滞留前代。
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
import { appendDispatch } from "../src/org.js";
import { loadBoard, upsertBoardEntry } from "../src/projects.js";
import type { RelayConfig } from "../src/config.js";

let pass = 0, fail = 0;
const ok = (c: unknown, n: string) => { if (c) { pass++; console.log("  ✓ " + n); } else { fail++; console.error("  ✗ " + n); } };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const dirs: string[] = [];
function mkEnv() {
  const ORG = mkdtempSync(join(tmpdir(), "clr2-org-"));
  const DATA = mkdtempSync(join(tmpdir(), "clr2-data-"));
  const ART = mkdtempSync(join(tmpdir(), "clr2-art-"));
  dirs.push(ORG, DATA, ART);
  const prev = { CCR_ORG_DIR: process.env.CCR_ORG_DIR, CCR_DATA_DIR: process.env.CCR_DATA_DIR, CCR_ARTIFACTS_DIR: process.env.CCR_ARTIFACTS_DIR, CCR_STORAGE_READ_MODE: process.env.CCR_STORAGE_READ_MODE, CCR_CONFIG_FILE: process.env.CCR_CONFIG_FILE };
  process.env.CCR_ORG_DIR = ORG; process.env.CCR_DATA_DIR = DATA; process.env.CCR_ARTIFACTS_DIR = ART;
  process.env.CCR_STORAGE_READ_MODE = "json";
  const cfgDir = mkdtempSync(join(tmpdir(), "clr2-cfg-")); dirs.push(cfgDir);
  process.env.CCR_CONFIG_FILE = join(cfgDir, "config.json");
  const cfg: RelayConfig = {
    port: 18000 + Math.floor(Math.random() * 2000), // 随机口约定 1（docs/test-port-allocation.md，旧 8890+random(60) 已迁）
    token: "t", tokenGenerated: false, defaultCwd: "",
    model: "test-model", bridgeToken: "bt", dataDir: DATA,
    cloudUrls: [], cloudUrl: "", cloudToken: "", employeeConfigDir: null, accountToken: "",
  };
  const bus = new EventBus({ persistPath: join(DATA, "events.ndjson") });
  const mgr = new SessionManager(bus, cfg);
  mgr.setAgentFactory(() => ({
    id: randomUUID(), startedAt: Date.now(), ended: true,
    sendMessage: () => {}, allow: () => false, deny: () => false, answer: () => false,
    stop: async () => {}, setPermissionMode: async () => {},
  }));
  return { ORG, DATA, ART, mgr, bus, cleanup: () => { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } } };
}

async function main() {
  try {
    // ===== A 组：pr-report MERGED 状态机 =====
    console.log("A pr-report MERGED→自动翻（转移内建于动作）:");
    {
      const f = mkEnv();
      const gid = "pg-clr2";
      const mk = (r: ReturnType<typeof mkEnv>) => r.mgr.orgAction("project-create", { name: "clr2 组", anchor: "/tmp/clr2", tier: "轻立项" });
      const pc = mk(f) as { ok: boolean; data?: { needsConfirm?: boolean; confirm?: { id: string }; group?: { id: string } } };
      const gidReal = pc.data?.group?.id ?? gid;
      if (pc.data?.needsConfirm) f.mgr.orgAction("confirm-decide", { confirm_id: pc.data.confirm?.id ?? "", approve: true, by: "u" });
      const boardUpsert = (text: string, status: string) =>
        f.mgr.orgAction("board", { op: "upsert", gid: gidReal, text, status });
      // submitted 建卡走 R2 内核同款路径（upsert submitted 直设被闸拒——完成候选只能由
      // claimed+done(review_required:true) 改道生成，测试与生产同漏斗）
      // submitted 建卡=收口同款内核路径直调（orgAction board 命令面不透传
      // review_required/dispatch_id 且 id 参数名=entry_id——三处命令面差异实测；内核
      // 直调与 relay 收口路径（closeOpenDispatches→upsertBoardEntry）完全同构）
      const mkSubmitted = (text: string, dispatchId: string) => {
        boardUpsert(text, "claimed");
        attachDispatch(gidReal, text.slice(0, text.indexOf("：") + 1), dispatchId); // 前缀含全角冒号止——防同基 slug 卡（W-CLR2CHAIN 与 -R1 前 10 字同）误挂
        const ent = loadBoard(gidReal).entries.find((x) => x.dispatch_id === dispatchId);
        if (!ent) throw new Error(`mkSubmitted 卡未找到: ${dispatchId}`);
        const r2 = upsertBoardEntry(gidReal, { id: ent.id, text: ent.text, status: "done", review_required: true });
        if (!r2.ok) throw new Error(`mkSubmitted step2: ${"error" in r2 ? r2.error : ""}`);
      };
      // dispatch_id 挂卡：orgAction 命令面不透传该键（派单建卡联动=relay 内部路径）——
      // 测试直写板文件（journal/status 面与生产同构，挂键等价派单联动结果）
      const attachDispatch = (gidX: string, textPrefix: string, dispatchId: string) => {
        const bp = join(f.ORG, "boards", `${gidX}.json`);
        const b = JSON.parse(readFileSync(bp, "utf-8")) as { entries: Array<{ id: string; text: string; dispatch_id?: string }> };
        const ent = b.entries.find((x) => x.text.startsWith(textPrefix));
        if (!ent) throw new Error(`attachDispatch 卡未找到: ${textPrefix}`);
        ent.dispatch_id = dispatchId;
        writeFileSync(bp, JSON.stringify(b), "utf-8");
      };
      // A1 当轮 submitted 卡 merged→自动翻 done（板仓 JSON 断言）
      mkSubmitted("W-CLR2A：生命周期强制化（当轮）", "d-clr2a");
      const r1 = f.mgr.orgAction("pr-report", { dispatch_id: "d-clr2a", pr_url: "https://github.com/x/y/pull/1", pr_state: "merged" }) as { ok: boolean; error?: string };
      ok(r1.ok, "A0 pr-report merged 受理");
      const b1 = loadBoard(gidReal);
      const c1 = b1.entries.find((x) => x.dispatch_id === "d-clr2a");
      ok(c1?.status === "done", "A1 submitted+merged→自动翻 done（无机械手参与）");
      ok((c1?.note ?? "").includes("PR merged 自动收口"), `A1b note 链闭留痕（${(c1?.note ?? "").slice(0, 40)}）`);
      // A2 同链前代：w-clr2chain（ts 早 1h，claimed）+终代 merged→前代一并 done
      boardUpsert("W-CLR2CHAIN：同链前代（返修首单）", "claimed");
      mkSubmitted("W-CLR2CHAIN-R1：同链终代", "d-chain1");
      attachDispatch(gidReal, "W-CLR2CHAIN：同链前代", "d-chain0");
      // 前代 ts 前移（ts 窗判据：前代 ts 早于终代）——直写板文件
      {
        const bp = join(f.ORG, "boards", `${gidReal}.json`);
        const b = JSON.parse(readFileSync(bp, "utf-8")) as { entries: Array<{ text: string; ts?: number }> };
        const e0 = b.entries.find((x) => x.text.startsWith("W-CLR2CHAIN："));
        if (e0) e0.ts = Date.now() - 3600_000;
        writeFileSync(bp, JSON.stringify(b), "utf-8");
      }
      f.mgr.orgAction("pr-report", { dispatch_id: "d-chain1", pr_url: "https://github.com/x/y/pull/2", pr_state: "merged" });
      const b2 = loadBoard(gidReal);
      const prevCard = b2.entries.find((x) => x.dispatch_id === "d-chain0");
      const termCard = b2.entries.find((x) => x.dispatch_id === "d-chain1");
      ok(prevCard?.status === "done" && (prevCard?.note ?? "").includes("同链闭卡"), `A2 同链前代自动闭（${prevCard?.status}——返修链滞留形态根治）`);
      ok(termCard?.status === "done", "A2b 终代同步 done");
      // A3 资格闸：claimed 卡（交付流程未走完）merged→不自动翻+告警卡
      boardUpsert("W-CLR2GATE：未过审交付（claimed）", "claimed");
      attachDispatch(gidReal, "W-CLR2GATE", "d-gate");
      f.mgr.orgAction("pr-report", { dispatch_id: "d-gate", pr_url: "https://github.com/x/y/pull/3", pr_state: "merged" });
      const b3 = loadBoard(gidReal);
      const g3 = b3.entries.find((x) => x.dispatch_id === "d-gate");
      ok(g3?.status === "claimed", "A3 资格闸：非 submitted 收 merged 不自动翻（矛盾态留人工）");
      const notif = await readNdjson<{ title?: string }>(join(f.DATA, "notifications.json")).catch(() => [] as { title?: string }[]);
      void notif;
      const audit = (() => { try { return readFileSync(join(f.DATA, "chain-audit.jsonl"), "utf-8"); } catch { return ""; } })();
      ok(audit.includes("cardlife-pr-merged-blocked"), "A3b 资格闸审计在（cardlife-pr-merged-blocked）");
      ok(audit.includes("cardlife-chain-close"), "A2c 链闭审计在（cardlife-chain-close）");
      ok(audit.split("\n").some((l) => { try { return (JSON.parse(l) as { action?: string }).action === "cardlife-pr-merged"; } catch { return false; } }), "A1c 自动收口审计在（action 精确匹配）");
      f.cleanup();
    }

    // ===== B 组：收口资格位+degraded =====
    console.log("B 收口资格位（回执合规才进 submitted）+板写失败 degraded:");
    {
      const f = mkEnv();
      const pc = f.mgr.orgAction("project-create", { name: "clr2b 组", anchor: "/tmp/clr2b", tier: "轻立项" }) as { ok: boolean; data?: { needsConfirm?: boolean; confirm?: { id: string }; group?: { id: string } } };
      const gid = pc.data?.group?.id ?? "pg-clr2b";
      if (pc.data?.needsConfirm) f.mgr.orgAction("confirm-decide", { confirm_id: pc.data.confirm?.id ?? "", approve: true, by: "u" });
      // 合规回执文件
      const receiptOk = join(f.ART, "w-clr2b.md");
      writeFileSync(receiptOk, "# 回执\n\n结果：测试交付成功｜改动文件：a.ts\n", "utf-8");
      const attachDispatchB = (textPrefix: string, dispatchId: string) => {
        const bp = join(f.ORG, "boards", `${gid}.json`);
        const b = JSON.parse(readFileSync(bp, "utf-8")) as { entries: Array<{ id: string; text: string; dispatch_id?: string }> };
        const ent = b.entries.find((x) => x.text.startsWith(textPrefix));
        if (!ent) throw new Error(`attachDispatchB 卡未找到: ${textPrefix}`);
        ent.dispatch_id = dispatchId;
        writeFileSync(bp, JSON.stringify(b), "utf-8");
      };
      // B1 合规→submitted（资格位放行）
      f.mgr.orgAction("board", { op: "upsert", gid, text: "W-CLR2B：合规交付卡", status: "claimed" });
      attachDispatchB("W-CLR2B", "d-b1");
      appendDispatch({ ts: Date.now(), id: "d-b1", tier: "轻立项", target: "manual", status: "running", session_id: "s-b1", title: "W-CLR2B 合规交付" });
      (f.mgr as unknown as { openDispatches: Map<string, unknown[]> }).openDispatches.set("s-b1", [{ id: "d-b1", tier: "轻立项", gid, receiptPath: receiptOk }]);
      (f.mgr as unknown as { closeOpenDispatches: (...a: unknown[]) => void }).closeOpenDispatches("s-b1", "done", "交付：测试");
      await sleep(100);
      const b1 = loadBoard(gid).entries.find((x) => x.dispatch_id === "d-b1");
      ok(b1?.status === "submitted" && b1?.review_required === true, `B1 合规回执→submitted+资格位（${b1?.status}/rr=${b1?.review_required}）`);
      // B2 断链①：回执缺失→板完全不动（不进 submitted 不裸翻 done）
      f.mgr.orgAction("board", { op: "upsert", gid, text: "W-CLR2B2：回执缺失卡", status: "claimed" });
      attachDispatchB("W-CLR2B2", "d-b2");
      appendDispatch({ ts: Date.now(), id: "d-b2", tier: "轻立项", target: "manual", status: "running", session_id: "s-b2", title: "W-CLR2B2 缺回执" });
      (f.mgr as unknown as { openDispatches: Map<string, unknown[]> }).openDispatches.set("s-b2", [{ id: "d-b2", tier: "轻立项", gid, receiptPath: join(f.ART, "w-不存在.md") }]);
      (f.mgr as unknown as { closeOpenDispatches: (...a: unknown[]) => void }).closeOpenDispatches("s-b2", "done", "交付：缺回执");
      await sleep(100);
      const b2 = loadBoard(gid).entries.find((x) => x.dispatch_id === "d-b2");
      ok(b2?.status === "claimed", `B2 断链①回执缺失→板不动（留 ${b2?.status}——终态≠交付的误翻总根封死）`);
      const audit2 = (() => { try { return readFileSync(join(f.DATA, "chain-audit.jsonl"), "utf-8"); } catch { return ""; } })();
      ok(audit2.includes("cardlife-receipt-gate"), "B2b 资格位审计在（cardlife-receipt-gate）");
      // B3 断链②（degraded）：板冻结注入+合规回执→重试×3 败→degraded 审计+告警
      f.mgr.orgAction("board", { op: "upsert", gid, text: "W-CLR2B3：冻结板卡", status: "claimed" });
      attachDispatchB("W-CLR2B3", "d-b3");
      appendDispatch({ ts: Date.now(), id: "d-b3", tier: "轻立项", target: "manual", status: "running", session_id: "s-b3", title: "W-CLR2B3 冻结" });
      const boardPath = join(f.ORG, "boards", `${gid}.json`);
      const frozenBoard = JSON.parse(readFileSync(boardPath, "utf-8")) as { frozen: boolean };
      frozenBoard.frozen = true;
      writeFileSync(boardPath, JSON.stringify(frozenBoard), "utf-8");
      (f.mgr as unknown as { openDispatches: Map<string, unknown[]> }).openDispatches.set("s-b3", [{ id: "d-b3", tier: "轻立项", gid, receiptPath: receiptOk }]);
      (f.mgr as unknown as { closeOpenDispatches: (...a: unknown[]) => void }).closeOpenDispatches("s-b3", "done", "交付：冻结板");
      await sleep(100);
      const audit3 = (() => { try { return readFileSync(join(f.DATA, "chain-audit.jsonl"), "utf-8"); } catch { return ""; } })();
      ok(audit3.includes("board-flip-degraded") && audit3.includes("3 次重试均败"), "B3 断链②板写失败→重试×3→degraded 审计留痕（不静默）");
      f.cleanup();
    }

    // ===== R3 组：资格位三洞返修（t-076acfc1，A 审 P1×3） =====
    console.log("R3 资格位三洞（400 窗误拦/converge 裸翻/迟写补翻）:");
    {
      const f = mkEnv();
      const pc = f.mgr.orgAction("project-create", { name: "clr2r3 组", anchor: "/tmp/clr2r3", tier: "轻立项" }) as { ok: boolean; data?: { needsConfirm?: boolean; confirm?: { id: string }; group?: { id: string } } };
      const gid = pc.data?.group?.id ?? "pg-clr2r3";
      if (pc.data?.needsConfirm) f.mgr.orgAction("confirm-decide", { confirm_id: pc.data.confirm?.id ?? "", approve: true, by: "u" });
      const attachR3 = (textPrefix: string, dispatchId: string) => {
        const bp = join(f.ORG, "boards", `${gid}.json`);
        const b = JSON.parse(readFileSync(bp, "utf-8")) as { entries: Array<{ id: string; text: string; dispatch_id?: string }> };
        const ent = b.entries.find((x) => x.text.startsWith(textPrefix));
        if (!ent) throw new Error(`attachR3 卡未找到: ${textPrefix}`);
        ent.dispatch_id = dispatchId;
        writeFileSync(bp, JSON.stringify(b), "utf-8");
      };
      const closeAs = (sid: string, dispatchId: string, receiptPath: string | undefined) => {
        appendDispatch({ ts: Date.now(), id: dispatchId, tier: "轻立项", target: "manual", status: "running", session_id: sid, title: `R3 ${dispatchId}` });
        (f.mgr as unknown as { openDispatches: Map<string, unknown[]> }).openDispatches.set(sid, [{ id: dispatchId, tier: "轻立项", gid, ...(receiptPath ? { receiptPath } : {}) }]);
        (f.mgr as unknown as { closeOpenDispatches: (...a: unknown[]) => void }).closeOpenDispatches(sid, "done", "交付：R3");
      };
      const cardOf = (dispatchId: string) => loadBoard(gid).entries.find((x) => x.dispatch_id === dispatchId);
      // R3-A1 >400 字长回执（A 审实锤形态：412 字被 400 窗切掉军规行）→行锚放行
      f.mgr.orgAction("board", { op: "upsert", gid, text: "W-CLR2R3A：长回执卡", status: "claimed" });
      attachR3("W-CLR2R3A", "d-r3a");
      const longReceipt = join(f.ART, "w-r3a.md");
      writeFileSync(longReceipt, "# 回执\n\n" + "正文段落。".repeat(120) + "\n\n结果：长回执交付（>400 字军规行仍在——行锚放行）｜改动文件：a.ts、b.ts\n", "utf-8");
      closeAs("s-r3a", "d-r3a", longReceipt);
      await sleep(100);
      const cA = cardOf("d-r3a");
      ok(cA?.status === "submitted", `R3-A1 >400 字长回执→行锚放行 submitted（实 ${cA?.status}——R2 slice(-400) 此形态误拦 27% 真实回执）`);
      // R4-B（A 审 P2-B）军规行本体 >400 字单行：老 400 窗（slice(-400)）把行首切掉=
      // 必拦（前缀「结果：」丢失形态识别失败）；行锚全行扫=必放——R3-A1（长正文+短军规
      // 行）对老窗零判别力（窗内完整含短行=老代码也放），本形态老必拦新必放=真判别。
      f.mgr.orgAction("board", { op: "upsert", gid, text: "W-CLR2R4B：超长军规行卡", status: "claimed" });
      attachR3("W-CLR2R4B", "d-r4b");
      const hugeLineReceipt = join(f.ART, "w-r4b.md");
      const hugeRule = "结果：超长军规行本体交付（" + "合规细节与影响面说明。".repeat(60) + "）｜改动文件：a.ts、b.ts、c.ts";
      writeFileSync(hugeLineReceipt, "# 回执\n\n" + hugeRule + "\n", "utf-8");
      closeAs("s-r4b", "d-r4b", hugeLineReceipt);
      await sleep(100);
      const cB = cardOf("d-r4b");
      ok((hugeRule.length > 400) && cB?.status === "submitted", `R4-B 军规行本体 ${hugeRule.length} 字（>400）单行→行锚放行 submitted（实 ${cB?.status}——老 slice(-400) 切掉行首必拦，本形态=新老真判别）`);
      // R3-A2 后置补记形态（军规行后有 PR 补记节——w-linkquality 先例）→末个合规行锚命中
      f.mgr.orgAction("board", { op: "upsert", gid, text: "W-CLR2R3A2：补记形态卡", status: "claimed" });
      attachR3("W-CLR2R3A2", "d-r3a2");
      const appendReceipt = join(f.ART, "w-r3a2.md");
      writeFileSync(appendReceipt, "# 回执\n\n结果：补记形态交付｜改动文件：c.ts\n\n---\n\n## PR 落地补记（后置节）\n\nhttps://github.com/x/y/pull/9 已 squash。\n", "utf-8");
      closeAs("s-r3a2", "d-r3a2", appendReceipt);
      await sleep(100);
      ok(cardOf("d-r3a2")?.status === "submitted", "R3-A2 军规行后置补记节→末个合规行命中（跳过补记扫全文行锚）");
      // R3-B converge 保护：不合规回执收口→台账 receipt_gate:true→converge 跳过+催收清单
      f.mgr.orgAction("board", { op: "upsert", gid, text: "W-CLR2R3B：拦中卡", status: "claimed" });
      attachR3("W-CLR2R3B", "d-r3b");
      const badReceipt = join(f.ART, "w-r3b.md");
      writeFileSync(badReceipt, "# 回执\n\n写了但没写军规行（尾行不合规形态）\n", "utf-8");
      closeAs("s-r3b", "d-r3b", badReceipt);
      await sleep(100);
      ok(cardOf("d-r3b")?.status === "claimed", "R3-B1 拦中卡留 claimed（板不动）");
      const logB = readFileSync(join(f.ORG, "dispatch-log.ndjson"), "utf-8").split("\n").filter((l) => l.includes('"d-r3b"'));
      const gatedRow = logB.filter((l) => { try { return (JSON.parse(l) as { status?: string; receipt_gate?: boolean }).status === "done"; } catch { return false; } });
      ok(gatedRow.some((l) => { try { return (JSON.parse(l) as { receipt_gate?: boolean }).receipt_gate === true; } catch { return false; } }), "R3-B2 台账收口行落 receipt_gate:true（拦截事实账面化）");
      const { convergeBoardsWithDispatchLog } = await import("../src/projects.js");
      const conv = convergeBoardsWithDispatchLog(f.ORG);
      ok(conv.receiptGated.some((x) => x.dispatchId === "d-r3b"), `R3-B3 converge 跳过拦中卡+催收清单（清单 ${conv.receiptGated.length} 张含 d-r3b——不再 ≤30min 裸翻 done）`);
      ok(cardOf("d-r3b")?.status === "claimed", "R3-B4 converge 后卡仍 claimed（零审查裸翻根除）");
      // R3-C 迟写补翻：回执补齐军规行→runReceiptCheck 复查→补翻 submitted
      writeFileSync(badReceipt, "# 回执\n\n补齐了。\n\n结果：迟写补齐交付｜改动文件：d.ts\n", "utf-8");
      (f.mgr as unknown as { runReceiptCheck: (e: { id: string; gid: string; title: string; receiptPath?: string }) => void }).runReceiptCheck({ id: "d-r3b", gid, title: "W-CLR2R3B", receiptPath: badReceipt });
      ok(cardOf("d-r3b")?.status === "submitted", `R3-C1 回执迟写补齐→90s 复查补翻 submitted（实 ${cardOf("d-r3b")?.status}——遗留项「回调翻卡未接」接上）`);
      const auditC = (() => { try { return readFileSync(join(f.DATA, "chain-audit.jsonl"), "utf-8"); } catch { return ""; } })();
      ok(auditC.includes("cardlife-receipt-late"), "R3-C2 补翻审计在（cardlife-receipt-late）");
      // R4-A（A 审 P2-A）rgate 告警解除双向闭环：补翻回调换独立键 receipt-gate-（出现）
      // +旧 rgate- 同键卡 transitionNotifications resolved（消除）——原同键重投被
      // upsertNotification 非 dispatch kind 静默 return=「已补齐」永不出现（A 审实锤）。
      type NoteRow = { key: string; resolved_at?: number };
      const emptyNotes: { notifications: NoteRow[] } = { notifications: [] };
      const noteAccount: { notifications: NoteRow[] } = (() => { try { return JSON.parse(readFileSync(join(f.DATA, "notifications.json"), "utf-8")) as { notifications: NoteRow[] }; } catch { return emptyNotes; } })();
      const newCard = noteAccount.notifications.find((n) => n.key.includes("receipt-gate-d-r3b"));
      const oldCard = noteAccount.notifications.find((n) => n.key.includes("rgate-d-r3b") && !n.key.includes("receipt-gate"));
      ok(!!newCard, `R4-A1 补翻后「已补齐」卡出现（独立键 receipt-gate- 在场——原同键静默 return 根除）`);
      ok(!!oldCard?.resolved_at, `R4-A2 旧「卡已拦」卡 resolved 消除（resolved_at 在场——告警解除双向闭环）`);
      // R3-D note 拼接：前代卡带旧打回 note→同链闭链不洗
      f.mgr.orgAction("board", { op: "upsert", gid, text: "W-CLR2R3D：带痕前代", status: "claimed" });
      attachR3("W-CLR2R3D", "d-r3d0");
      {
        const bp = join(f.ORG, "boards", `${gid}.json`);
        const b = JSON.parse(readFileSync(bp, "utf-8")) as { entries: Array<{ text: string; note?: string; ts?: number }> };
        const e0 = b.entries.find((x) => x.text.startsWith("W-CLR2R3D"));
        if (e0) { e0.note = "[R1 打回] 证据不足退回"; e0.ts = Date.now() - 3600_000; }
        writeFileSync(bp, JSON.stringify(b), "utf-8");
      }
      f.mgr.orgAction("board", { op: "upsert", gid, text: "W-CLR2R3D-R1：终代", status: "claimed" });
      attachR3("W-CLR2R3D-R1：", "d-r3d1");
      {
        const bp = join(f.ORG, "boards", `${gid}.json`);
        const b = JSON.parse(readFileSync(bp, "utf-8")) as { entries: Array<{ text: string; status?: string; dispatch_id?: string }> };
        const e1 = b.entries.find((x) => x.dispatch_id === "d-r3d1");
        if (e1) e1.status = "submitted";
        writeFileSync(bp, JSON.stringify(b), "utf-8");
      }
      f.mgr.orgAction("pr-report", { dispatch_id: "d-r3d1", pr_url: "https://github.com/x/y/pull/10", pr_state: "merged" });
      const cD = cardOf("d-r3d0");
      ok((cD?.note ?? "").includes("[R1 打回]") && (cD?.note ?? "").includes("同链闭卡"), `R3-D note 拼接保留（前代打回留痕不被闭链覆写洗掉：${(cD?.note ?? "").slice(0, 60)}）`);
      f.cleanup();
    }

    // ===== C 组：静态锁 =====
    console.log("C 静态锁（降级标注/接线/词表）:");
    {
      const hv = readFileSync(join(process.cwd(), "..", "cc-plugins", "plugins", "cc-deck", "bin", "leader-harvest"), "utf-8");
      ok(hv.includes("W-CARDLIFE-R2") && hv.includes("降级路径"), "C1 harvest 降级路径标注在（relay 在位后机械手=兼容兜底）");
      ok(hv.includes("同链悬空卡拒收割") && hv.includes("cardlife-pr-merged/chain-close"), "C1b harvest 硬闸功能锚（同链悬空卡拒收割+降级路径指向 relay 状态机——R1 行为不变）");
      const sm = readFileSync(new URL("../src/session-manager.ts", import.meta.url), "utf-8");
      ok(sm.includes("cardlife-pr-merged") && sm.includes("cardlife-chain-close") && sm.includes("cardlife-receipt-gate"), "C2 relay 三挂点接线（merged 翻/链闭/资格位）");
      const ty = readFileSync(new URL("../src/types.ts", import.meta.url), "utf-8");
      ok(["cardlife-pr-merged", "cardlife-chain-close", "cardlife-pr-merged-blocked", "cardlife-flip-degraded", "board-flip-degraded", "cardlife-receipt-gate", "cardlife-receipt-late"].every((k) => ty.includes(`"${k}"`)), "C3 审计词表七词在（R3 补 cardlife-receipt-late）");
    }

    // ================= W-CARDLIFE-R4（1107 第四现 20 卡）：审查单/无 PR 单 submitted 兜底出口 =================
    // R4-R1（双审 P0×2 返修）：判据换派单面打标 no_pr 白名单（原 pr_url 死面退役）——
    // 仅显式 no_pr:true 翻（缺省/未标/false=白名单外不翻，安全侧）；夹具全部生产可达形态。
    console.log("R4 组（no_pr 白名单 submitted 终态补路——三条件缺一不翻）:");
    {
      const { convergeBoardsWithDispatchLog } = await import("../src/projects.js"); // 本组独立 import（上组动态解构是块级作用域）
      const ORG2 = mkdtempSync(join(tmpdir(), "clr2-r4-org-")); dirs.push(ORG2);
      mkdirSync(join(ORG2, "boards"), { recursive: true });
      writeFileSync(join(ORG2, "projects.json"), JSON.stringify({
        groups: [{ id: "g-r4", name: "R4 组", anchor_dir: "/tmp/r4-anchor", status: "active", tier: "正经立项", headcount: [], single_card: false, created_at: Date.now(), updated_at: Date.now() }],
        trust_light: false,
      }));
      const now = Date.now();
      const H = 3600_000;
      const mkEntry = (id: string, dispatchId: string, updatedAt: number, extra: Record<string, unknown> = {}) => ({
        id, text: `W-R4-${id}`, status: "submitted", ts: updatedAt - 2 * H, updated_at: updatedAt,
        dispatch_id: dispatchId, owner_session: "s-r4",
        transitions: [{ status: "claimed", ts: updatedAt - 2 * H }, { status: "submitted", ts: updatedAt }],
        ...extra,
      });
      const entries = [
        mkEntry("e-ok", "d-r4ok", now - 5 * H),                                     // 全满足：done 5h+no_pr:true → 翻
        mkEntry("e-pr", "d-r4pr", now - 5 * H),                                      // 未标（PR 面/普通单缺省）→ 不翻（白名单外安全侧）
        mkEntry("e-prf", "d-r4prf", now - 5 * H),                                    // 显式 no_pr:false → 不翻
        mkEntry("e-fresh", "d-r4fresh", now - H),                                    // 缓冲未到（done 1h）→ 不翻
        mkEntry("e-gate", "d-r4gate", now - 5 * H),                                  // receipt_gate 拦中 → 不翻+催收清单
        mkEntry("e-hold", "d-r4hold", now - 5 * H, { hold: { reason: "等拍板", since: now - 5 * H } }), // hold 锁 → 不翻
      ];
      writeFileSync(join(ORG2, "boards", "g-r4.json"), JSON.stringify({ gid: "g-r4", entries, frozen: false, updated_at: now }));
      const logLine = (id: string, ts: number, extra: Record<string, unknown> = {}) => JSON.stringify({ ts, id, tier: "随手办", target: "w", status: "done", receipt: `结果：${id} 交付｜改动文件：a.ts`, session_id: "s-r4", ...extra });
      const dispatchLine = (id: string, extra: Record<string, unknown> = {}) => JSON.stringify({ ts: now - 6 * H, id, tier: "随手办", target: "w", status: "dispatched", session_id: "s-r4", ...extra });
      writeFileSync(join(ORG2, "dispatch-log.ndjson"), [
        dispatchLine("d-r4ok", { no_pr: true }),  // --no-pr 派单受理落标（R4-R1 打标链）
        logLine("d-r4ok", now - 5 * H, { no_pr: true }), // 终态行带标=appendDispatch 咽喉段链复制后的产出形态（R4⑫ 直测复制链）
        dispatchLine("d-r4pr"),                   // 未标（缺省=PR 面单形态，生产主流）
        logLine("d-r4pr", now - 5 * H),
        dispatchLine("d-r4prf", { no_pr: false }), // 显式 false（--no-pr 未用）
        logLine("d-r4prf", now - 5 * H),
        dispatchLine("d-r4fresh", { no_pr: true }),
        logLine("d-r4fresh", now - H, { no_pr: true }),
        dispatchLine("d-r4gate", { no_pr: true }),
        logLine("d-r4gate", now - 5 * H, { no_pr: true, receipt_gate: true }),
        dispatchLine("d-r4hold", { no_pr: true }),
        logLine("d-r4hold", now - 5 * H, { no_pr: true }),
      ].join("\n") + "\n");
      const audits: Array<{ action: string; detail: string }> = [];
      const convR4 = convergeBoardsWithDispatchLog(ORG2, (action, detail) => { audits.push({ action, detail }); });
      const boardR4 = JSON.parse(readFileSync(join(ORG2, "boards", "g-r4.json"), "utf8")) as { entries: Array<{ id: string; status: string; transitions?: Array<{ status: string }> }> };
      const stOf = (id: string) => boardR4.entries.find((e) => e.id === id)?.status;
      ok(stOf("e-ok") === "done", `R4① 全满足（done 5h+无 PR+无豁免）→ 兜底翻 done（实 ${stOf("e-ok")}）`);
      ok(stOf("e-pr") === "submitted", `R4② 未标单（no_pr 缺省=PR 面/普通单）不翻——白名单外安全侧·复核闸红线（R4-R1 真值面，实 ${stOf("e-pr")}）`);
      ok(stOf("e-prf") === "submitted", `R4②b 显式 no_pr:false 不翻（白名单仅认 true，实 ${stOf("e-prf")}）`);
      ok(stOf("e-fresh") === "submitted", `R4③ 4h 缓冲未到（done 1h）不翻（实 ${stOf("e-fresh")}）`);
      ok(stOf("e-gate") === "submitted" && convR4.receiptGated.some((x) => x.dispatchId === "d-r4gate"), `R4④ receipt_gate 拦中卡不翻+入催收清单（R3 红线，实 ${stOf("e-gate")}）`);
      ok(stOf("e-hold") === "submitted", `R4⑤ hold 锁不翻（人工在管豁免，实 ${stOf("e-hold")}）`);
      const jr4 = readFileSync(join(ORG2, "boards-journal.ndjson"), "utf8");
      ok(jr4.includes("auto-recon-review"), "R4⑥ journal 留痕 auto-recon-review（自愈翻可分辨）");
      ok(audits.some((x) => x.detail.includes("e-ok") && x.detail.includes("R4")), `R4⑦ board-force-close 审计带 R4 文案（实 ${audits.length} 条）`);
      const trOk = boardR4.entries.find((e) => e.id === "e-ok")?.transitions ?? [];
      ok(trOk.length === 3 && trOk[trOk.length - 1]?.status === "done", `R4⑧ 翻卡 transitions 留痕（claimed→submitted→done，实 ${trOk.map((t) => t.status).join("→")}）`);
      // dryRun：第二张同形态卡（e-ok2）干跑不落盘
      const ORG3 = mkdtempSync(join(tmpdir(), "clr2-r4-org3-")); dirs.push(ORG3);
      mkdirSync(join(ORG3, "boards"), { recursive: true });
      writeFileSync(join(ORG3, "projects.json"), JSON.stringify({ groups: [{ id: "g-r4", name: "R4 组", anchor_dir: "/tmp/r4-anchor", status: "active", tier: "正经立项", headcount: [], single_card: false, created_at: 1, updated_at: 1 }], trust_light: false }));
      writeFileSync(join(ORG3, "boards", "g-r4.json"), JSON.stringify({ gid: "g-r4", entries: [mkEntry("e-ok2", "d-r4ok2", now - 5 * H)], frozen: false, updated_at: now }));
      writeFileSync(join(ORG3, "dispatch-log.ndjson"), [dispatchLine("d-r4ok2", { no_pr: true }), logLine("d-r4ok2", now - 5 * H, { no_pr: true })].join("\n") + "\n");
      const convDry = convergeBoardsWithDispatchLog(ORG3, undefined, { dryRun: true });
      const stDry = (JSON.parse(readFileSync(join(ORG3, "boards", "g-r4.json"), "utf8")) as { entries: Array<{ id: string; status: string }> }).entries[0]?.status;
      ok(convDry.moved === 0 && convDry.wouldClose.length === 1 && stDry === "submitted", `R4⑨ dryRun：wouldClose 记账+板不动（moved=${convDry.moved}/would=${convDry.wouldClose.length}/态=${stDry}）`);
      // patrol 挂点（验收1）：converge 由 patrol 周期拍驱动——源码序锚
      const patrolSrc = readFileSync(new URL("../src/patrol.ts", import.meta.url), "utf8");
      ok(patrolSrc.includes("convergeBoardsWithDispatchLog"), "R4⑩ patrol 周期拍挂点在（兜底翻随拍生效——验收1 链路）");
      // R4⑫ 打标链段链传递（appendDispatch 咽喉真函数）：dispatched(no_pr) → done 行
      // 自动复制标（converge 读收敛投影，done 行不带标则白名单断链——R4① 首跑实锤）
      {
        const { appendDispatch } = await import("../src/org.js");
        const ORG4 = mkdtempSync(join(tmpdir(), "clr2-r4-org4-")); dirs.push(ORG4);
        // FLAKE-MATRIX 12-09 修③：本块跑在 f.cleanup() 之后（env 已还原），appendDispatch
        // 终态归档腿解析 artifactsDir() 落缺省生产家——冷 HOME（CI/新机）首跑静默并把
        // dispatch-runs/d-chain 写进真生产家（容器实测：r1 写入 → 同 HOME 复跑 r2 第四口闸
        // marker 冻结为真 → 硬闸拒跑红＝order/repeat 调制 flake；CI 每 job 冷 HOME 不可见、
        // 本地 sweep 二跑必红）。钉 CCR_ARTIFACTS_DIR 到一次性沙盒（guard 指引口径），断言零改动。
        const ART4 = mkdtempSync(join(tmpdir(), "clr2-r4-art4-")); dirs.push(ART4);
        const prevArt4 = process.env.CCR_ARTIFACTS_DIR;
        process.env.CCR_ARTIFACTS_DIR = ART4;
        try {
        appendDispatch({ ts: now - 6 * H, id: "d-chain", tier: "随手办", target: "w", status: "dispatched", session_id: "s-r4", no_pr: true } as never, ORG4);
        appendDispatch({ ts: now - 5 * H, id: "d-chain", tier: "随手办", target: "w", status: "done", session_id: "s-r4", receipt: "结果：链路｜改动文件：a" } as never, ORG4);
        const chainDone = readFileSync(join(ORG4, "dispatch-log.ndjson"), "utf8").split("\n").filter((l) => l.includes('"status":"done"')).map((l) => JSON.parse(l) as { no_pr?: boolean })[0];
        ok(chainDone?.no_pr === true, `R4⑫ 段链传递：done 行经 appendDispatch 自动带 no_pr:true（实 ${JSON.stringify(chainDone?.no_pr)}）`);
        appendDispatch({ ts: now - 6 * H, id: "d-chain2", tier: "随手办", target: "w", status: "dispatched", session_id: "s-r4" } as never, ORG4);
        appendDispatch({ ts: now - 5 * H, id: "d-chain2", tier: "随手办", target: "w", status: "done", session_id: "s-r4", receipt: "结果：无标｜改动文件：a" } as never, ORG4);
        const chain2Done = readFileSync(join(ORG4, "dispatch-log.ndjson"), "utf8").split("\n").filter((l) => l.includes('"status":"done"')).map((l) => JSON.parse(l) as { no_pr?: boolean })[1];
        ok(chain2Done?.no_pr === undefined, `R4⑫b 未标单段链不造标（done 行无 no_pr 键，实 ${JSON.stringify(chain2Done?.no_pr)}）`);
        } finally { if (prevArt4 === undefined) delete process.env.CCR_ARTIFACTS_DIR; else process.env.CCR_ARTIFACTS_DIR = prevArt4; }
      }
      // R4⑬ 打标链透传锚（payload→dispatchWorker→dispatched 行的直连环）：源码序锚
      //（直连口+编排面两组装处+两 dispatched 落值处——dispatchWorker 真函数调起需
      // SessionManager 全量环境，透传是纯直连赋值，锚断言足够硬）
      const smSrc = readFileSync(new URL("../src/session-manager.ts", import.meta.url), "utf8");
      ok(smSrc.includes("no_pr: p.no_pr === true ? true : undefined") && smSrc.includes("...(input.no_pr === true ? { no_pr: true } : {})"), `R4⑬ 打标链透传锚（直连口+dispatched 行落值，命中 ${smSrc.includes("no_pr: p.no_pr === true") ? 2 : 0}/2 环）`);
      // R4-R1 生产形态回归（P0-2 修正面；DEV-23 修过时断言 + DEV-21 解并并容）：原断言
      // 「真实台账零 no_pr:true」冻结的是上线前快照（3653 行零 no_pr）——特性投产后
      // dispatched/done 行合法带标（R4⑫ 段链复制的产出形态），生产 132 条真标单把它
      // 永久弄红。持久不变量两条：①**上线前存量零误翻**——ts 早于特性上线
      // （W-CARDLIFE-R4 第二轮，1106 并入）的行不得带 no_pr:true（存量误翻才是 converge
      // 白名单真要防的）；②**键形态合规**——no_pr 键只在 true 时落（存量无键/新行
      // 显式 true 合法，false/脏形态=落标纪律漂移），全量行可解析。CI 无生产目录
      // 条件跳过（本地跑即硬闸）。只读。
      try {
        const prodLog = readFileSync(join(homedir(), ".cc-deck", "org", "dispatch-log.ndjson"), "utf8");
        const LAUNCH_TS = Date.UTC(2026, 10, 6); // 2026-11-06：no_pr 打标链上线（1106 并入 dev）
        const lines = prodLog.split("\n").filter((l) => l.trim());
        let parsed = 0, marked = 0, legacy = 0, badShape = 0, preLaunchTagged = 0;
        for (const l of lines) {
          try {
            const r = JSON.parse(l) as { ts?: number; no_pr?: unknown };
            parsed++;
            if (r.no_pr === true) { marked++; if (typeof r.ts === "number" && r.ts < LAUNCH_TS) preLaunchTagged++; continue; }
            if (r.no_pr === undefined) legacy++;
            else badShape++; // false/非布尔——落标纪律是「只在 true 落键」，其他形态即漂移
          } catch { badShape++; }
        }
        ok(parsed === lines.length && badShape === 0, `R4⑪-a 生产回归：台账 ${lines.length} 行全量可解析且 no_pr 键形态合规（存量无键 ${legacy}/显式 true ${marked}，无 false/脏形态）`);
        ok(preLaunchTagged === 0, `R4⑪-b 生产回归：上线前（<2026-11-06）存量单零误翻（${lines.length} 行中 pre-launch no_pr:true=${preLaunchTagged}；投产后新单合法带标不计）`);
      } catch { console.log("  (skip) R4⑪ 生产台账不在场（CI 环境）——本地跑即硬闸"); }
    }

    console.log(`\ncardlifer2: ${pass}/${pass + fail}${fail ? "（有红）" : ""}`);
    return fail ? 1 : 0;
  } finally {
    for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 尽力 */ } }
  }
}
async function readNdjson<T>(p: string): Promise<T[]> { try { return readFileSync(p, "utf-8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as T); } catch { return []; } }
// [exit-finally-hygiene] exit 上提：main() 返回退出码、模块底单点退出——finally 清场（dirs）必经
main().then((c) => process.exit(c));
