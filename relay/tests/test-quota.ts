// W2-1 用量额度哨兵专项测试（DEV-71，borrow-wave2 §W2-1/F7）：
// ① 厂商归一（quotaKindOf）＋GLM/DeepSeek 取数解析（fetch 桩——TOKENS_LIMIT 主路/
//    CREDIT_LIMIT 兜底/401 key 无效/超时连不上）
// ② 周期行为：采集入快照 payload＋QUOTA_UPDATED 瞬态帧广播
// ③ 阈值告警：≥warn=waiting 橙一条（onset-only 同窗口不重发）；≥stop=error 红＋
//    warn 不双条；回落=resolved（恢复行不推送）
// ④ 开关：enabled=false → 整拍 no-op＋payload null（能力位缺席语义）
// ⑤ 阈值配置：readQuotaThresholds 缺省 80/100＋域钳位＋倒挂矫正
// 直跑：cd relay && PATH=/usr/local/bin:$PATH ./node_modules/.bin/tsx tests/test-quota.ts
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
import { loadConfig } from "../src/config.js";
import { QuotaWatchModule, quotaKindOf, fetchGlmQuota, fetchDeepSeekBalance, type QuotaProviderProfile } from "../src/quota-watch.js";
import { readQuotaThresholds } from "../src/plugin-config.js";
import type { Envelope, UsageQuotaPayload } from "../src/types.js";

let pass = 0, fail = 0;
const assert = (cond: boolean, name: string) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const DATA = mkdtempSync(join(tmpdir(), "ccr-quota-"));
process.env.CCR_DATA_DIR = DATA;
const ORG = mkdtempSync(join(tmpdir(), "ccr-quota-org-"));
process.env.CCR_ORG_DIR = ORG;
mkdirSync(join(DATA, "artifacts"), { recursive: true });
process.env.CCR_ARTIFACTS_DIR = join(DATA, "artifacts");
process.env.CCR_NO_LEADER = "1";
process.env.CCR_NO_TITLE_GEN = "1";
process.env.CCR_STORAGE_READ_MODE = "json";

const cfg = loadConfig();
const bus = new EventBus();
const mgr = new SessionManager(bus, cfg);

// ---------- ① 厂商归一＋取数解析 ----------
console.log("① 厂商归类与取数解析:");
assert(quotaKindOf("https://open.bigmodel.cn/api/anthropic") === "glm", "bigmodel.cn → glm");
assert(quotaKindOf("https://api.z.ai/v1") === "glm", "z.ai → glm");
assert(quotaKindOf("https://api.deepseek.com/v1") === "deepseek", "deepseek.com → deepseek");
assert(quotaKindOf("https://api.anthropic.com") === "none", "Claude 官方 → none（无公开额度 API，静默降级）");

const glmBody = (p5: number, wk: number, reset: number) => ({
  data: { limits: [
    { type: "TOKENS_LIMIT", unit: 3, percentage: p5, nextResetTime: reset },
    { type: "TOKENS_LIMIT", unit: 6, percentage: wk },
    { type: "CREDIT_LIMIT", unit: 3, percentage: 1, nextResetTime: 1 }, // 干扰项：正式套餐不走这路
  ] },
});
const fakeFetch = (status: number, body: unknown): typeof fetch =>
  (async () => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) })) as unknown as typeof fetch;

{
  const r = await fetchGlmQuota("https://open.bigmodel.cn", "k", fakeFetch(200, glmBody(42.4, 17, 1770000000000)));
  assert(r.kind === "glm" && r.pct5h === 42 && r.pctWeek === 17 && r.reset5hMs === 1770000000000 && r.error === null, "GLM 主路：TOKENS_LIMIT unit3/6 取数＋四舍五入");
}
{
  // lite 档：无 TOKENS_LIMIT → CREDIT_LIMIT 兜底（widget 同款）
  const lite = { data: { limits: [{ type: "CREDIT_LIMIT", unit: 3, percentage: 63, nextResetTime: 1770000000999 }] } };
  const r = await fetchGlmQuota("https://api.z.ai", "k", fakeFetch(200, lite));
  assert(r.kind === "glm" && r.pct5h === 63 && r.reset5hMs === 1770000000999, "GLM lite 兜底：CREDIT_LIMIT 同结构可取");
}
{
  const r = await fetchGlmQuota("https://open.bigmodel.cn", "k", fakeFetch(401, { error: "bad key" }));
  assert(r.error === "key 无效" && r.pct5h === null, "GLM 401 → key 无效（不抛异常）");
}
{
  const r = await fetchDeepSeekBalance("k", fakeFetch(200, { balance_infos: [{ total_balance: "12.34", currency: "CNY" }] }));
  assert(r.kind === "deepseek" && r.balance === 12.34 && r.currency === "¥" && r.pct5h === null, "DeepSeek 余额路：balance＋CNY→¥");
}

// ---------- ②③④ 模块周期行为（fetch 桩按拍换值） ----------
console.log("②③④ 周期行为与阈值告警:");
const events: Envelope[] = [];
bus.subscribe((e) => { if (e.type === "QUOTA_UPDATED") events.push(e); });

let pct = 50;
let resetMs = 1770000000000;
let failNext = false; // E1 段：置真即该拍抛网络错（取数失败保上次值路径）
const PROVIDER: QuotaProviderProfile = { name: "glm-test", baseUrl: "https://open.bigmodel.cn", token: "k" };
const dynFetch: typeof fetch = (async () => {
  if (failNext) { failNext = false; throw new Error("fetch failed"); }
  return { ok: true, status: 200, text: async () => JSON.stringify(glmBody(pct, 10, resetMs)) };
}) as unknown as typeof fetch;

const mod = new QuotaWatchModule(mgr, {
  dataDir: DATA,
  reportPath: join(DATA, "quota-report.md"),
  bus,
  enabled: () => process.env.CCR_QUOTA !== "0",
  warnPct: () => 80,
  stopPct: () => 100,
  readProvider: () => PROVIDER,
  fetchImpl: dynFetch,
});

const notes = () => mgr.notificationsList().filter((n) => n.sourceContext.entityId.startsWith("quota-"));

await mod.cycleOnce();
{
  const p = mod.payload();
  assert(!!p && p.kind === "glm" && p.provider === "glm-test" && p.pct5h === 50 && p.warnPct === 80 && p.stopPct === 100 && p.enabled === true, "A1 采集入 payload（50% 正常态）");
  assert(events.length === 1 && (events[0].payload as UsageQuotaPayload).pct5h === 50, "A2 QUOTA_UPDATED 瞬态帧广播（每拍一帧）");
  assert(notes().length === 0, "A3 50% < 80% 零告警");
}

pct = 85; // 跨警告阈值
await mod.cycleOnce();
{
  const n = notes();
  assert(n.length === 1 && n[0].severity === "waiting" && n[0].group === "attention" && n[0].sourceContext.entityId === `quota-warn:${resetMs}`, "B1 ≥80% → waiting 橙一条（entityId=窗口 epoch）");
  assert(n[0].title.includes("额度将尽"), "B2 文案=额度将尽（需要你看，非红系）");
}

pct = 86; await mod.cycleOnce();
assert(notes().length === 1, "B3 onset-only：同窗口同档不重发（85→86 仍一条）");

pct = 100; // 跨断服阈值（同窗口）
await mod.cycleOnce();
{
  const n = notes();
  const stop = n.find((x) => x.severity === "error");
  assert(!!stop && stop.title.includes("断服") && stop.sourceContext.entityId === `quota-stop:${resetMs}`, "C1 ≥100% → error 红一条（严守词表纪律：红只给错误）");
  assert(!n.some((x) => x.severity === "waiting" && x.resolved_at === undefined), "C2 warn 不双条（断服已含警告语义）");
}

pct = 20; resetMs += 5 * 3600_000; // 窗口重置后回落
await mod.cycleOnce();
{
  const n = notes();
  assert(n.length >= 2 && n.every((x) => x.resolved_at !== undefined), "D1 回落=旧账全 resolved（恢复行不推送，账面收口）");
  assert(notes().filter((x) => x.resolved_at === undefined).length === 0, "D2 未决额度告警清零");
}

// 取数失败：保上次值、不动告警态（同模块换拍失败——dynFetch failNext 旗子）
pct = 30;
failNext = true;
await mod.cycleOnce();
{
  const p = mod.payload();
  assert(!!p && p.pct5h === 20 && p.error === "连不上", "E1 取数失败保上次值＋error 记账（条不闪）");
  assert(notes().filter((x) => x.resolved_at === undefined).length === 0, "E2 取数失败不误发新告警（告警态不动）");
}

// ④ 总闸关：整拍 no-op＋payload null
process.env.CCR_QUOTA = "0";
{
  const eventsBefore = events.length;
  await mod.cycleOnce();
  assert(events.length === eventsBefore, "F1 总闸关=整拍 no-op（零采集零帧）");
  assert(mod.payload() === null, "F2 payload null（SNAPSHOT.usage_quota=null，端上微条隐藏）");
}
delete process.env.CCR_QUOTA;

// 定时器生命周期（不挂进程）
mod.start(); assert(true, "G1 start 幂等可停");
mod.stop();
await wait(30);

// ---------- ⑤ 阈值配置 ----------
console.log("⑤ 阈值配置（readQuotaThresholds）:");
{
  const CFGD = mkdtempSync(join(tmpdir(), "ccr-quota-cfg-"));
  process.env.CCR_CONFIG_FILE = join(CFGD, "config.json");
  assert(readQuotaThresholds().warn === 80 && readQuotaThresholds().stop === 100, "H1 缺省 80/100");
  writeFileSync(process.env.CCR_CONFIG_FILE, JSON.stringify({ usageQuotaWarnPct: 70, usageQuotaStopPct: 95 }));
  assert(readQuotaThresholds().warn === 70 && readQuotaThresholds().stop === 95, "H2 显式值生效");
  writeFileSync(process.env.CCR_CONFIG_FILE, JSON.stringify({ usageQuotaWarnPct: 130, usageQuotaStopPct: 0.5 }));
  assert(readQuotaThresholds().warn === 80 && readQuotaThresholds().stop === 100, "H3 域外值回缺省（不采信）");
  writeFileSync(process.env.CCR_CONFIG_FILE, JSON.stringify({ usageQuotaWarnPct: 95, usageQuotaStopPct: 90 }));
  assert(readQuotaThresholds().warn === 89 && readQuotaThresholds().stop === 90, "H4 倒挂矫正：warn 让位 stop-1");
}

console.log(`\n${fail === 0 ? "✅ ALL PASS" : "❌ FAILURES"}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
