// 覆盖批二·quota-watch 独立单测（coverage 批，先例 PR #417 范式）：
// 既有 test-quota 厚在模块周期行为（告警/onset-only/降级护栏/阈值配置）；本件补未触面：
//   §A 供应商档案链（readCurrentProvider 首次行为测试：.route.json → providers/<name>.json
//      → baseUrl/token 校验；resolveKeychainToken 非 darwin 口径）——homedir 沙盒＝
//      进程首动设 USERPROFILE/HOME 再动态 import（Node homedir 缓存锚定沙盒；先例：
//      test-boot-env 动态 import 隔离范式）。前置断言 homedir()===沙盒——若未来 Node
//      缓存策略变化会响亮红而非读真家目录。
//   §B 厂商归一 override＋GLM/DeepSeek 取数矩阵（host 选择 URL 捕获/HTTP 错码/无套餐/
//      clampPct 越界钳位/非数值容错/unit3 缺席回落 src[0]）
//   §C cycleOnce 边路：无档案/无额度 API 零采集零帧＋abort→「查询超时」分类
//   §D start() 档位：CCR_QUOTA_MS=0 逃生阀期待（#422 修后＝显式 0 停采集零建档；
//      修前现行为锁已翻转——num() 对 0 回缺省致 ms<=0 死码）＋未设/垃圾/负值缺省
//      5min 兼容面＋自定义档＋首拍 35s 相位
//   §E cloudPush 云桥直推腿（DEV-43）：stop 首发一推/onset-only 不重推/warn 与恢复不推
// 沙盒：mkdtemp＋fetch 桩＋fake mgr（quotaHealth 记录器），零网络零 spawn。
// 直跑：cd relay && npx tsx tests/test-quota-units.ts
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

let pass = 0, fail = 0;
function ok(cond: boolean, name: string, extra = ""): void {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra ? "｜" + extra : ""}`); }
}
function section(s: string): void { console.log(s); }

const ROOT = mkdtempSync(join(tmpdir(), "ccr-quota-units-"));
// §A 前置：USERPROFILE/HOME 先于一切模块 import 设沙盒（动态 import 见下）
const HOME_SB = mkdtempSync(join(ROOT, "home-"));
const realProfile = process.env.USERPROFILE;
const realHome = process.env.HOME;
process.env.USERPROFILE = HOME_SB;
process.env.HOME = HOME_SB;
ok(homedir() === HOME_SB, "S0 homedir 沙盒锚定（env 先设→缓存指沙盒；若此红＝Node 缓存策略变化，勿读真家目录）");

const { EventBus } = await import(pathToFileURL(join(process.cwd(), "src/event-bus.ts")).href);
const qw = await import(pathToFileURL(join(process.cwd(), "src/quota-watch.ts")).href);
const { QuotaWatchModule, quotaKindOf, fetchGlmQuota, fetchDeepSeekBalance, readCurrentProvider, resolveKeychainToken } = qw as {
  QuotaWatchModule: new (mgr: unknown, opts: unknown) => {
    cycleOnce(): Promise<void>; payload(): unknown; start(): void; stop(): void;
  };
  quotaKindOf: (b: string) => "glm" | "deepseek" | "none";
  fetchGlmQuota: (b: string, t: string, f: typeof fetch) => Promise<{ kind: string; pct5h: number | null; pctWeek: number | null; reset5hMs: number | null; balance: number | null; error: string | null }>;
  fetchDeepSeekBalance: (t: string, f: typeof fetch) => Promise<{ kind: string; balance: number | null; currency?: string; error: string | null }>;
  readCurrentProvider: () => { name: string; baseUrl: string; token: string } | null;
  resolveKeychainToken: (t: string) => string;
};
// mgr 以最小 fake 注入（quotaHealth 记录器即全依赖面），构造签名经 never 网关
type EnvelopeLike = { type: string; payload: unknown };

// ---------- §A 供应商档案链（readCurrentProvider 首测） ----------
section("\nA readCurrentProvider 档案链＋resolveKeychainToken");
{
  const pdir = join(HOME_SB, ".claude", "providers");
  mkdirSync(pdir, { recursive: true });
  const route = (o: unknown) => writeFileSync(join(pdir, ".route.json"), JSON.stringify(o), "utf-8");
  const prof = (name: string, env: Record<string, unknown>) => writeFileSync(join(pdir, `${name}.json`), JSON.stringify({ env }), "utf-8");
  ok(readCurrentProvider() === null, "A1 沙盒空档案 → null（未装 ccproxy 路由形态）");
  route({ name: "p1" });
  ok(readCurrentProvider() === null, "A2 有路由无名档 → null");
  prof("p1", { ANTHROPIC_BASE_URL: "https://open.bigmodel.cn/api" });
  ok(readCurrentProvider() === null, "A3 名档缺 token → null（@keychain 非 darwin 解空）");
  prof("p1", { ANTHROPIC_BASE_URL: "https://open.bigmodel.cn/api", ANTHROPIC_AUTH_TOKEN: "tok-1" });
  const p = readCurrentProvider();
  ok(p?.name === "p1" && p?.baseUrl === "https://open.bigmodel.cn/api" && p?.token === "tok-1", "A4 全链命中 → {name, baseUrl, token}");
  prof("p1", { ANTHROPIC_AUTH_TOKEN: "tok-1" });
  ok(readCurrentProvider() === null, "A5 名档缺 baseUrl → null");
  route({ nope: 1 });
  ok(readCurrentProvider() === null, "A6 路由档无 name 键 → null");
  route("not-json{");
  ok(readCurrentProvider() === null, "A7 路由档坏 JSON → null（catch 收口不炸）");
  ok(resolveKeychainToken("plain-token") === "plain-token" && resolveKeychainToken("") === "", "A8 非 keychain 引用原样透传（含空串）");
  ok(resolveKeychainToken("@keychain:mykey") === "" && resolveKeychainToken("@keychain:bad key!") === "@keychain:bad key!", "A9 @keychain: 合法名非 darwin 解空；带空格不匹配词表原样透传（现行为锁）");
}

// ---------- §B 归一 override＋取数矩阵 ----------
section("\nB quotaKindOf override＋GLM/DeepSeek 取数错误矩阵");
{
  const glmBody = (lmts: unknown[]) => ({ data: { limits: lmts } });
  const seenUrls: string[] = [];
  const fetchUrl = (status: number, body: unknown): typeof fetch =>
    (async (url: unknown) => { seenUrls.push(String(url)); return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) }; }) as unknown as typeof fetch;
  seenUrls.length = 0;
  await fetchGlmQuota("https://api.z.ai/v1", "k", fetchUrl(200, glmBody([{ type: "TOKENS_LIMIT", unit: 3, percentage: 10 }])));
  ok(!!seenUrls.at(-1)?.startsWith("https://api.z.ai/"), "B1 z.ai 域 → https://api.z.ai 出口（host 派生）");
  await fetchGlmQuota("https://open.bigmodel.cn/api", "k", fetchUrl(200, glmBody([{ type: "TOKENS_LIMIT", unit: 3, percentage: 10 }])));
  ok(!!seenUrls.at(-1)?.startsWith("https://open.bigmodel.cn/"), "B2 bigmodel 域 → open.bigmodel.cn 出口");
  ok(quotaKindOf("https://my-gw.internal/v1") === "none", "B3 无 override 时自建网关 → none（不采）");
  process.env.CCR_QUOTA_API_BASE = "https://stub.local/monitor";
  ok(quotaKindOf("https://my-gw.internal/v1") === "glm", "B4 CCR_QUOTA_API_BASE 显式 override → glm（oneapi 转发形态）");
  await fetchGlmQuota("https://my-gw.internal/v1", "k", fetchUrl(200, glmBody([{ type: "TOKENS_LIMIT", unit: 3, percentage: 7 }])));
  ok(!!seenUrls.at(-1)?.startsWith("https://stub.local/monitor"), "B5 override 端点优先于域名派生（baseUrl 无厂商域名也能采）");
  delete process.env.CCR_QUOTA_API_BASE;

  const e1 = await fetchGlmQuota("https://open.bigmodel.cn", "k", fetchUrl(500, { e: 1 }));
  ok(e1.error === "HTTP 500" && e1.pct5h === null, "B6 GLM HTTP 500 → 「HTTP 500」错误面");
  const e2 = await fetchGlmQuota("https://open.bigmodel.cn", "k", fetchUrl(200, glmBody([])));
  ok(e2.error === "无套餐数据", "B7 GLM 空 limits → 无套餐数据");
  const e3 = await fetchGlmQuota("https://open.bigmodel.cn", "k", fetchUrl(200, glmBody([{ type: "OTHER", unit: 3, percentage: 5 }])));
  ok(e3.error === "无套餐数据", "B8 GLM 无 TOKENS/CREDIT 档 → 无套餐数据");
  const e4 = await fetchGlmQuota("https://open.bigmodel.cn", "k", fetchUrl(200, glmBody([{ type: "TOKENS_LIMIT", unit: 3, percentage: 250 }, { type: "TOKENS_LIMIT", unit: 6, percentage: -3 }])));
  ok(e4.pct5h === 100 && e4.pctWeek === 0, "B9 clampPct 越界钳位（250→100、-3→0，端上微条域稳定）");
  const e5 = await fetchGlmQuota("https://open.bigmodel.cn", "k", fetchUrl(200, glmBody([{ type: "TOKENS_LIMIT", unit: 3, percentage: 42.5 }, { type: "TOKENS_LIMIT", unit: 6 }])));
  ok(e5.pct5h === 43 && e5.pctWeek === null, "B10 非数值 percentage → null（week 键缺席同）");
  const e6 = await fetchGlmQuota("https://open.bigmodel.cn", "k", fetchUrl(200, glmBody([{ type: "TOKENS_LIMIT", unit: 6, percentage: 66, nextResetTime: 123 }])));
  ok(e6.pct5h === 66 && e6.reset5hMs === 123 && e6.pctWeek === 66, "B11 unit3 缺席 → w5 回落 src[0]（unit6 顶上，现行为锁——widget 同款兜底）");
  const e7 = await fetchGlmQuota("https://open.bigmodel.cn", "k", fetchUrl(200, "not-json{"));
  ok(e7.error === "无套餐数据", "B12 GLM 200 非 JSON 体 → safeJson(null) → 无套餐数据（不炸）");

  const d1 = await fetchDeepSeekBalance("k", fetchUrl(401, {}));
  ok(d1.error === "key 无效" && d1.balance === null, "B13 DeepSeek 401 → key 无效");
  const d2 = await fetchDeepSeekBalance("k", fetchUrl(502, {}));
  ok(d2.error === "HTTP 502", "B14 DeepSeek HTTP 502 → 错误面");
  const d3 = await fetchDeepSeekBalance("k", fetchUrl(200, { balance_infos: [] }));
  ok(d3.error === null && d3.balance === null && d3.currency === undefined, "B15 DeepSeek 空余额清单 → balance null＋无货币键");
  const d4 = await fetchDeepSeekBalance("k", fetchUrl(200, { balance_infos: [{ total_balance: "abc", currency: "CNY" }] }));
  ok(d4.balance === null && d4.currency === "¥", "B16 DeepSeek 非数余额 → null（货币照读）");
  const d5 = await fetchDeepSeekBalance("k", fetchUrl(200, { balance_infos: [{ total_balance: "3.5", currency: "USD" }] }));
  ok(d5.balance === 3.5 && d5.currency === "USD ", "B17 DeepSeek 非 CNY → 「USD 」前缀形态");
}

// ---------- §C cycleOnce 边路 ----------
section("\nC cycleOnce 边路：无档案/无 API 零采集＋abort 分类");
{
  const bus = new EventBus();
  const events: EnvelopeLike[] = [];
  bus.subscribe((e: unknown) => { const ev = e as EnvelopeLike; if (ev.type === "QUOTA_UPDATED") events.push(ev); });
  const health: unknown[][] = [];
  const mgr = { quotaHealth: (...a: unknown[]) => { health.push(a); } };
  const dir = mkdtempSync(join(ROOT, "c-"));
  const reportPath = join(dir, "quota-report.md");
  let fetchCalls = 0;
  const spyFetch: typeof fetch = (async () => { fetchCalls++; throw new Error("不应采集"); }) as unknown as typeof fetch;
  const mkMod = (prov: unknown) => new QuotaWatchModule(mgr as never, {
    dataDir: dir, reportPath, bus, enabled: () => true, warnPct: () => 80, stopPct: () => 100,
    readProvider: () => prov as never, fetchImpl: spyFetch,
  });
  const report = () => { try { return readFileSync(reportPath, "utf-8"); } catch { return ""; } };
  const mod1 = mkMod(null);
  await mod1.cycleOnce();
  ok(report().includes("无可用供应商档案") && fetchCalls === 0 && events.length === 0, "C1 无档案 → 报告一行排障锚＋零采集零帧（能力缺席静默降级）");
  const mod2 = mkMod({ name: "official", baseUrl: "https://api.anthropic.com", token: "t" });
  await mod2.cycleOnce();
  ok(report().includes("无额度 API") && fetchCalls === 0 && events.length === 0, "C2 kind=none → 报告指明＋零采集零帧不上通知账");

  // abort 分类：先一拍成功（建 last），再一拍 abort
  let pct = 50;
  const dynFetch: typeof fetch = (async () => {
    if (pct === -1) throw new Error("This operation was aborted");
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, percentage: pct, nextResetTime: 1770000000000 }] } }) };
  }) as unknown as typeof fetch;
  const mod3 = new QuotaWatchModule(mgr as never, {
    dataDir: dir, reportPath: join(dir, "r3.md"), bus, enabled: () => true, warnPct: () => 80, stopPct: () => 100,
    readProvider: () => ({ name: "glm-t", baseUrl: "https://open.bigmodel.cn", token: "k" }), fetchImpl: dynFetch,
  });
  await mod3.cycleOnce();
  pct = -1;
  await mod3.cycleOnce();
  const pl = mod3.payload() as { pct5h: number | null; error: string | null };
  ok(pl.error === "查询超时" && pl.pct5h === 50, "C3 abort 异常 → 「查询超时」分类＋数值保上次（条不闪）");
}

// ---------- §D start() 档位 ----------
section("\nD start() 档位：CCR_QUOTA_MS 逃生阀＋缺省兼容面＋首拍相位");
{
  const bus = new EventBus();
  const mgr = { quotaHealth: () => {} };
  const mod = new QuotaWatchModule(mgr as never, { dataDir: ROOT, reportPath: join(ROOT, "d.md"), bus, enabled: () => true, warnPct: () => 80, stopPct: () => 100 });
  const wrap = (fn: () => void): { intervals: number[]; timeouts: number[] } => {
    const intervals: number[] = []; const timeouts: number[] = [];
    const oi = globalThis.setInterval, ot = globalThis.setTimeout;
    (globalThis as unknown as Record<string, unknown>).setInterval = ((_f: unknown, ms?: number) => { intervals.push(ms ?? 0); return oi(_f as never, ms); }) as typeof setInterval;
    (globalThis as unknown as Record<string, unknown>).setTimeout = ((_f: unknown, ms?: number) => { timeouts.push(ms ?? 0); return ot(_f as never, ms); }) as typeof setTimeout;
    try { fn(); } finally {
      (globalThis as unknown as Record<string, unknown>).setInterval = oi;
      (globalThis as unknown as Record<string, unknown>).setTimeout = ot;
    }
    return { intervals, timeouts };
  };
  const saved = process.env.CCR_QUOTA_MS;
  process.env.CCR_QUOTA_MS = "21000";
  let cap = wrap(() => { mod.start(); mod.stop(); });
  ok(cap.intervals[0] === 21000 && cap.timeouts[0] === 35_000, "D1 自定义档 21000＋首拍 35s 相位（patrol 0s/pr-comment 20s 之后错峰）");
  process.env.CCR_QUOTA_MS = "0";
  cap = wrap(() => { mod.start(); mod.stop(); });
  ok(cap.intervals.length === 0 && cap.timeouts.length === 0, "D2 CCR_QUOTA_MS=0 逃生阀可达（#422 修后期待）：显式 0＝停采集档——零 interval＋零首拍相位（修前 num() 对 0 回缺省、ms<=0 成死码，仍建 5min 档）");
  delete process.env.CCR_QUOTA_MS;
  cap = wrap(() => { mod.start(); mod.stop(); });
  ok(cap.intervals[0] === 300_000 && cap.timeouts[0] === 35_000, "D3 未设 → 缺省 5min 档＋35s 相位（兼容面：#422 只修显式 0 语义，缺省行为不变）");
  process.env.CCR_QUOTA_MS = "abc";
  cap = wrap(() => { mod.start(); mod.stop(); });
  ok(cap.intervals[0] === 300_000, "D4 垃圾值 abc → 缺省 5min（非数不采信，兼容面不动）");
  process.env.CCR_QUOTA_MS = "-5";
  cap = wrap(() => { mod.start(); mod.stop(); });
  ok(cap.intervals[0] === 300_000, "D5 负值 -5 → 缺省 5min（逃生阀只认显式 0，负数不采信回落缺省）");
  process.env.CCR_QUOTA_MS = "";
  cap = wrap(() => { mod.start(); mod.stop(); });
  ok(cap.intervals[0] === 300_000, "D6 空串 → 缺省 5min（Number(\"\")===0 的 JS 坑不落入显式 0——空串按未设口径）");
  if (saved !== undefined) process.env.CCR_QUOTA_MS = saved; else delete process.env.CCR_QUOTA_MS;
}

// ---------- §E cloudPush 云桥直推腿 ----------
section("\nE cloudPush 直推腿（DEV-43）：stop 一推/warn·恢复不推/onset-only 不重推");
{
  const bus = new EventBus();
  const health: unknown[][] = [];
  const mgr = { quotaHealth: (...a: unknown[]) => { health.push(a); } };
  const pushes: string[] = [];
  let pct = 50;
  let resetMs = 1_770_000_000_000;
  const dynFetch: typeof fetch = (async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, percentage: pct, nextResetTime: resetMs }] } }) })) as unknown as typeof fetch;
  const mod = new QuotaWatchModule(mgr as never, {
    dataDir: ROOT, reportPath: join(ROOT, "e.md"), bus, enabled: () => true, warnPct: () => 80, stopPct: () => 100,
    readProvider: () => ({ name: "glm-push", baseUrl: "https://open.bigmodel.cn", token: "k" }), fetchImpl: dynFetch,
    cloudPush: (title: string, body: string) => { pushes.push(`${title}||${body}`); },
  });
  pct = 85;
  await mod.cycleOnce();
  ok(pushes.length === 0, "E1 warn 档不直推（橙=通知账 waiting，云推只留红）");
  pct = 100;
  await mod.cycleOnce();
  ok(pushes.length === 1 && pushes[0].includes("额度断服") && pushes[0].includes("glm-push") && pushes[0].includes("100%"), "E2 stop 首发云推一条（⛔ 断服＋供应商＋百分比）");
  await mod.cycleOnce();
  ok(pushes.length === 1, "E3 同窗口 onset-only 不重推");
  pct = 20;
  await mod.cycleOnce();
  ok(pushes.length === 1, "E4 回落 resolved 不推送（恢复行只在账面）");
  pct = 100; resetMs += 5 * 3600_000;
  await mod.cycleOnce();
  ok(pushes.length === 2, "E5 新窗口重武装再推（窗口 epoch 即去重单位）");
}

console.log(`\n${fail === 0 ? "✅ ALL PASS" : "❌ FAILURES"}: ${pass} passed, ${fail} failed`);
process.env.USERPROFILE = realProfile;
process.env.HOME = realHome;
rmSync(ROOT, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
