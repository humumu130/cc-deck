// 覆盖批二·watch-feed 独立单测（coverage 批，先例 PR #417 范式）：
// 既有覆盖（test-watchagent ①~⑪＋test-sqlitefix C）厚在主投递链/确认卡/CLI 面；
// 本件补未触面：
//   §A REPORT_LINE_KEEP 词族矩阵（BREAKER-RETRY/CONVERGE/ALERT-NO-TARGET 首测＋边界负例）
//   §B 三锚水位之③全滚动兜底（签名也滚出窗 → lastTs 严格新过滤；同秒尾行漏投已知局限锁）
//   §C 水位档读侧坏值过滤（cursor 负值/非数、签名非 16hex、tsAnchor 非正、旧档无键、坏 JSON）
//   §D deliverDefault 双通道（external→bridge.extInput / managed→resumeAgent renewable）
//      ＋全失败 hold（水位不动下轮重投）＋bridge 缺席 false
//   §E patrol-config store 直面（坏 JSON/缺档回缺省＋applyPatrolOverride 写失败路＋成功落盘）
//   §F start() 档位选择（CCR_WATCH_FEED_MS 数值/垃圾/缺席三态＋首拍 40s 相位）
// 沙盒：mkdtemp＋fake mgr＋org fixture 直写，零口零 spawn 零网络。
// 直跑：cd relay && npx tsx tests/test-watchfeed-units.ts
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WatchFeedModule, readPatrolConfig, applyPatrolOverride,
} from "../src/watch-feed.js";

let pass = 0, fail = 0;
function ok(cond: boolean, name: string, extra = ""): void {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra ? "｜" + extra : ""}`); }
}
function section(s: string): void { console.log(s); }

const ROOT = mkdtempSync(join(tmpdir(), "ccr-wf-units-"));
const ORG = mkdtempSync(join(tmpdir(), "ccr-wf-units-org-"));
process.env.CCR_ORG_DIR = ORG; // listGroups 读侧隔离（call-time 读 env）
const WD = "wd-ext-01";
writeFileSync(join(ORG, "projects.json"), JSON.stringify({ groups: [
  { id: "pg-wf", name: "喂料单测组", status: "active", tier: "轻立项", anchor_dir: "/tmp/wf", headcount: [{ session_id: WD, role: "watchdog" }], single_card: false, created_at: Date.now(), updated_at: Date.now() },
], trust_light: null }));
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const mkSection = (name: string) => {
  const dir = join(ROOT, name);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const mkMgr = (extra: Record<string, unknown> = {}) => ({
  snapshot: () => [{ session_id: WD, external: true, status: "DONE" }],
  bridge: undefined as unknown,
  require: (sid: string) => ({ sid }),
  resumeAgent: (..._a: unknown[]) => { throw new Error("不应走托管路"); },
  pushExternalLog: (..._a: unknown[]) => {},
  emitChainAudit: () => {},
  ...extra,
});

// ---------- §A REPORT_LINE_KEEP 词族矩阵 ----------
section("\nA 异常行白名单词族：BREAKER-RETRY/CONVERGE/ALERT-NO-TARGET 首测＋边界负例");
{
  const dir = mkSection("a");
  const report = join(dir, "patrol-report.md");
  writeFileSync(report, [
    "[2026/11/4 16:00:00] ALERT-NO-TARGET [disk] 磁盘告警无目标",   // 命中：ALERT 前缀＋\b
    "[2026/11/4 16:01:00] BREAKER-RETRY [cloud] 桥断第 2 次重试",    // 命中
    "[2026/11/4 16:02:00] CONVERGE [board-flip] 2 张卡收敛翻正",     // 命中
    "[2026/11/4 16:03:00] ALERTED [board] 词边界外不应投",           // 不命中（ALERTED 无 \b）
    "[2026/11/4 16:04:00] light: disk=OK 心跳不投",                  // 不命中（心跳族）
    "[2026/11/4 16:05:00] 无头行不投",                               // 不命中（无 [ts] 头）
  ].join("\n") + "\n", "utf-8");
  const delivered: string[] = [];
  const feed = new WatchFeedModule(mkMgr() as never, { dataDir: dir, reportPath: report, enabled: () => true, deliver: (_sid, prompt) => { delivered.push(prompt); return true; } });
  feed.tick();
  const p = delivered.at(-1) ?? "";
  ok(delivered.length === 1, "§A 首轮一投");
  ok(p.includes("ALERT-NO-TARGET") && p.includes("BREAKER-RETRY") && p.includes("CONVERGE"), "§A 三词族首测全投（异常/动作族白名单）");
  ok(!p.includes("ALERTED") && !p.includes("light:") && !p.includes("无头行"), "§A ALERTED（无词边界）/心跳/无头行全滤");
}

// ---------- §B 三锚水位③：全滚动兜底（lastTs 严格新过滤）＋同秒尾行已知局限锁 ----------
section("\nB 全滚动兜底锚：签名滚出窗后按 ts 严格新投递");
{
  const dir = mkSection("b");
  const report = join(dir, "patrol-report.md");
  const delivered: string[] = [];
  const feed = new WatchFeedModule(mkMgr() as never, { dataDir: dir, reportPath: report, enabled: () => true, deliver: (_sid, prompt) => { delivered.push(prompt); return true; } });
  writeFileSync(report, [
    "[2026/11/4 16:00:00] ALERT [old-1] 旧行一",
    "[2026/11/4 16:05:00] ALERT [old-2] 旧行二",
  ].join("\n") + "\n", "utf-8");
  feed.tick();
  ok((delivered.at(-1) ?? "").includes("old-1") && (delivered.at(-1) ?? "").includes("old-2"), "B1 首投两行（快路径 cursor 对齐）");
  // 全滚动：老行全滚出窗（尾-200 截断），已投末行签名不在新报告 → 锚③ lastTs 过滤
  writeFileSync(report, [
    "[2026/11/4 17:00:00] ALERT [fresh-1] 滚动后新行一",
    "[2026/11/4 17:00:00] ALERT [fresh-2] 滚动后新行二（同秒）",
  ].join("\n") + "\n", "utf-8");
  feed.tick();
  const p2 = delivered.at(-1) ?? "";
  ok(p2.includes("fresh-1") && p2.includes("fresh-2") && !p2.includes("old-"), "B2 签名滚出窗 → lastTs 严格新过滤（新行全投旧行零重投）");
  feed.tick();
  ok(delivered.length === 2, "B3 同内容次轮静默（新水位签名对齐）");
  // 已知局限锁（R1-F3② audit 备案）：全滚动后同秒新尾行 ts 不严格大于锚 → 漏投
  writeFileSync(report, "[2026/11/4 17:00:00] ALERT [same-second] 同秒新尾行\n", "utf-8");
  feed.tick();
  ok(delivered.length === 2, "B4 同秒尾行不投（已知局限锁现行为：t>lastTs 严格比较——audit 面可见，修复单落地后此处改期待投递）");
  writeFileSync(report, [
    "[2026/11/4 17:00:00] ALERT [same-second] 同秒新尾行",
    "[2026/11/4 17:30:00] ALERT [later] 更晚新行",
  ].join("\n") + "\n", "utf-8");
  feed.tick();
  const p5 = delivered.at(-1) ?? "";
  ok(delivered.length === 3 && p5.includes("later") && !p5.includes("same-second"), "B5 严格更新的行恢复投递（> 锚即投，同秒仍滤）");
}

// ---------- §C 水位档读侧坏值过滤 ----------
section("\nC watch-feed-state.json 读侧坏值过滤（loadState 三桶校验）");
{
  const dir = mkSection("c");
  const report = join(dir, "patrol-report.md");
  writeFileSync(report, "[2026/11/4 16:00:00] ALERT [x] 行\n", "utf-8");
  writeFileSync(join(dir, "watch-feed-state.json"), JSON.stringify({
    schema_version: 1,
    cursors: { "patrol-report": -5, bad: "x", keep: 3 },
    signatures: { "patrol-report": "NOTHEXNOTHEXNOTHE", keep: "aabb001122334455" },
    tsAnchors: { "patrol-report": 0, bad2: "y" },
    updated_at: "x",
  }), "utf-8");
  const feed = new WatchFeedModule(mkMgr() as never, { dataDir: dir, reportPath: report, enabled: () => true, deliver: () => true });
  const st = (feed as unknown as { loadState: () => { cursors: Record<string, number>; signatures: Record<string, string>; tsAnchors: Record<string, number>; updated_at: number } }).loadState();
  ok(st.cursors.keep === 3 && st.cursors["patrol-report"] === undefined && st.cursors.bad === undefined, "C1 cursor 桶：负值/非数剔（≥0 有限数才收）");
  ok(st.signatures.keep === "aabb001122334455" && st.signatures["patrol-report"] === undefined, "C2 签名桶：非 16hex 剔（重定位锚完整性）");
  ok(Object.keys(st.tsAnchors).length === 0, "C3 tsAnchor 桶：0/非数剔（>0 才收）");
  ok(st.updated_at === 0, "C4 updated_at 非数归 0");
  writeFileSync(join(dir, "watch-feed-state.json"), "{bad json", "utf-8");
  const feed2 = new WatchFeedModule(mkMgr() as never, { dataDir: dir, reportPath: report, enabled: () => true, deliver: () => true });
  const st2 = (feed2 as unknown as { loadState: () => { cursors: Record<string, number>; signatures: Record<string, string>; tsAnchors: Record<string, number> } }).loadState();
  ok(Object.keys(st2.cursors).length === 0 && Object.keys(st2.signatures).length === 0 && Object.keys(st2.tsAnchors).length === 0, "C5 坏 JSON → 空水位缺省（首轮全量重投一次幂等无害）");
  writeFileSync(join(dir, "watch-feed-state.json"), JSON.stringify({ schema_version: 1, cursors: { "patrol-report": 1 } }), "utf-8");
  const feed3 = new WatchFeedModule(mkMgr() as never, { dataDir: dir, reportPath: report, enabled: () => true, deliver: () => true });
  const st3 = (feed3 as unknown as { loadState: () => { cursors: Record<string, number>; signatures: Record<string, string>; tsAnchors: Record<string, number> } }).loadState();
  ok(st3.cursors["patrol-report"] === 1 && Object.keys(st3.signatures).length === 0 && Object.keys(st3.tsAnchors).length === 0, "C6 旧档无 signatures/tsAnchors 键 → 空桶（首轮按 cursor 快路径重定位）");
}

// ---------- §D deliverDefault 双通道＋hold 重投 ----------
section("\nD deliverDefault 缺省投递出口：external/managed 双路＋hold＋桥缺席");
{
  const dir = mkSection("d");
  const report = join(dir, "patrol-report.md");
  writeFileSync(report, "[2026/11/4 16:00:00] ALERT [feed] 喂料行\n", "utf-8");
  const logs: unknown[][] = [];
  let extRet: { ok: boolean; error?: string } = { ok: true };
  const extInputCalls: unknown[][] = [];
  const resumeCalls: unknown[][] = [];
  const mkFeed = (mgrExtra: Record<string, unknown>) => new WatchFeedModule(mkMgr(mgrExtra) as never, { dataDir: dir, reportPath: report, enabled: () => true, ...mgrExtra });
  // external：bridge.extInput
  const feedA = mkFeed({ bridge: { extInput: (...a: unknown[]) => { extInputCalls.push(a); return extRet; } }, pushExternalLog: (...a: unknown[]) => logs.push(a) });
  feedA.tick();
  ok(extInputCalls.length === 1 && extInputCalls[0][0] === WD, "D1 external → bridge.extInput(sessionId, prompt)（feedPM 同源出口）");
  ok(logs.some((l) => l[1] === "system" && String(l[2]).includes("[巡查喂料]")), "D2 投递成功记 system 日志（时间线可见）");
  // hold：全失败 → 水位不动 → 下轮重投
  const dir2 = mkSection("d2");
  const report2 = join(dir2, "patrol-report.md");
  writeFileSync(report2, "[2026/11/4 16:00:00] ALERT [hold] 滞留行\n", "utf-8");
  extRet = { ok: false };
  let attempts = 0;
  const feedB = new WatchFeedModule(mkMgr({ bridge: { extInput: () => { attempts++; return extRet; } } }) as never, { dataDir: dir2, reportPath: report2, enabled: () => true });
  feedB.tick();
  const held = attempts === 1 && !existsSync(join(dir2, "watch-feed-state.json"));
  ok(held, "D3 全目标失败 → hold（水位不落盘）");
  extRet = { ok: true };
  feedB.tick();
  const stB = JSON.parse(readFileSync(join(dir2, "watch-feed-state.json"), "utf-8")) as { cursors: Record<string, number> };
  ok(attempts === 2 && stB.cursors["patrol-report"] === 1, "D4 hold 后下轮重投成功 → 水位前进（不丢事实）");
  // managed：resumeAgent renewable
  const dir3 = mkSection("d3");
  const report3 = join(dir3, "patrol-report.md");
  writeFileSync(report3, "[2026/11/4 16:00:00] ALERT [managed] 托管行\n", "utf-8");
  const feedC = new WatchFeedModule(mkMgr({
    snapshot: () => [{ session_id: WD, external: false, status: "DONE" }],
    require: (sid: string) => ({ sid, marker: "session-obj" }),
    resumeAgent: (...a: unknown[]) => { resumeCalls.push(a); },
  }) as never, { dataDir: dir3, reportPath: report3, enabled: () => true });
  feedC.tick();
  ok(resumeCalls.length === 1 && (resumeCalls[0][0] as { marker: string }).marker === "session-obj" && JSON.stringify(resumeCalls[0][5]) === '{"renewable":true}', "D5 managed → mgr.resumeAgent(session, prompt, …, {renewable:true})");
  // bridge 缺席 + external → deliverDefault false → hold
  const dir4 = mkSection("d4");
  const report4 = join(dir4, "patrol-report.md");
  writeFileSync(report4, "[2026/11/4 16:00:00] ALERT [nobridge] 无桥行\n", "utf-8");
  const audits: string[] = [];
  const feedD = new WatchFeedModule(mkMgr({ bridge: undefined, emitChainAudit: (_a: string, d: string) => audits.push(d) }) as never, { dataDir: dir4, reportPath: report4, enabled: () => true });
  feedD.tick();
  ok(audits.some((d) => d.includes("暂无人可投")), "D6 external 无 bridge → false → hold 审计（水位不动）");
}

// ---------- §E patrol-config store 直面 ----------
section("\nE patrol-config store：坏档回缺省＋applyPatrolOverride 双路");
{
  const dir = mkSection("e");
  ok(readPatrolConfig(dir).overrides["CCR_PATROL_LIGHT_MS"] === undefined && readPatrolConfig(dir).updated_at === 0, "E1 缺档 → 空缺省");
  writeFileSync(join(dir, "patrol-config.json"), "{broken", "utf-8");
  ok(Object.keys(readPatrolConfig(dir).overrides).length === 0, "E2 坏 JSON → 空缺省（boot 不炸）");
  const r = applyPatrolOverride("CCR_PATROL_LIGHT_MS", 60_000, dir);
  ok(r.ok === true && r.immediate === false, "E3 合法落盘 ok＋immediate=false（start() 缓存周期，重启预载承载）");
  const saved = JSON.parse(readFileSync(join(dir, "patrol-config.json"), "utf-8")) as { overrides: Record<string, number> };
  ok(saved.overrides["CCR_PATROL_LIGHT_MS"] === 60_000 && process.env.CCR_PATROL_LIGHT_MS === "60000", "E4 落盘＋process.env 即时面");
  delete process.env.CCR_PATROL_LIGHT_MS;
  const asFile = join(ROOT, "e-file-anchor");
  writeFileSync(asFile, "I am a file", "utf-8");
  const r2 = applyPatrolOverride("CCR_PATROL_LIGHT_MS", 60_000, asFile); // dataDir 指向普通文件 → mkdir/写失败
  ok(r2.ok === false && !!r2.error?.includes("写入失败"), "E5 写失败路 → ok:false 带错误（原子写 tmp+rename 异常收口）");
}

// ---------- §F start() 档位选择 ----------
section("\nF start() 档位：CCR_WATCH_FEED_MS 三态＋首拍 40s 相位");
{
  const wrap = (fn: () => void): { intervals: number[]; timeouts: number[] } => {
    const intervals: number[] = [];
    const timeouts: number[] = [];
    const oi = globalThis.setInterval, ot = globalThis.setTimeout;
    (globalThis as unknown as Record<string, unknown>).setInterval = ((_f: unknown, ms?: number) => { intervals.push(ms ?? 0); return oi(_f as never, ms); }) as typeof setInterval;
    (globalThis as unknown as Record<string, unknown>).setTimeout = ((_f: unknown, ms?: number) => { timeouts.push(ms ?? 0); return ot(_f as never, ms); }) as typeof setTimeout;
    try { fn(); } finally {
      (globalThis as unknown as Record<string, unknown>).setInterval = oi;
      (globalThis as unknown as Record<string, unknown>).setTimeout = ot;
    }
    return { intervals, timeouts };
  };
  const feed = new WatchFeedModule(mkMgr() as never, { dataDir: mkSection("f"), reportPath: "/tmp/wf-none.md", enabled: () => true });
  const saved = process.env.CCR_WATCH_FEED_MS;
  process.env.CCR_WATCH_FEED_MS = "12345";
  let cap = wrap(() => { feed.start(); feed.stop(); });
  ok(cap.intervals[0] === 12345, "F1 env 数值档 → interval=12345");
  process.env.CCR_WATCH_FEED_MS = "abc";
  cap = wrap(() => { feed.start(); feed.stop(); });
  ok(cap.intervals[0] === 300_000, "F2 env 垃圾 → 缺省 5min（对齐 patrol light）");
  delete process.env.CCR_WATCH_FEED_MS;
  const feed2 = new WatchFeedModule(mkMgr() as never, { dataDir: mkSection("f2"), reportPath: "/tmp/wf-none.md", enabled: () => true, intervalMs: 777 });
  cap = wrap(() => { feed2.start(); feed2.stop(); });
  ok(cap.intervals[0] === 777, "F3 env 缺席 → opts.intervalMs 兜底");
  process.env.CCR_WATCH_FEED_MS = "0";
  cap = wrap(() => { feed2.start(); feed2.stop(); });
  ok(cap.intervals[0] === 777, "F4 env=0 非正 → 不采信回落 opts（无 0=关语义，与文档一致）");
  delete process.env.CCR_WATCH_FEED_MS;
  if (saved !== undefined) process.env.CCR_WATCH_FEED_MS = saved;
  cap = wrap(() => { feed.start(); feed.stop(); });
  ok(cap.timeouts[0] === 40_000, "F5 首拍相位 40s（sqlitefix-R1 单段——patrol 0s/pr-comment 20s/quota 35s 错峰带）");
}

console.log(`\n${fail === 0 ? "✅ ALL PASS" : "❌ FAILURES"}: ${pass} passed, ${fail} failed`);
rmSync(ROOT, { recursive: true, force: true });
rmSync(ORG, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
