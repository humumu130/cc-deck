// W2-1 用量额度哨兵（DEV-71，borrow-wave2 选型卡 §W2-1/F7）：订阅额度采集＋阈值告警。
// 直接解 2026-11-29 凌晨 5h 上限断服实锤（DEV-66 额度纪律节）——「还剩多少」从打开
// 厂商后台猜变成面板一行微条＋告警一次触达。
//
// 数据源（与 ~/.claude/scripts/ccproxy.mjs 同源，密钥零第二事实源）：
//   ~/.claude/providers/.route.json 当前供应商名 → providers/<name>.json 的
//   ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN；@keychain:<名> 引用经 macOS security
//   解出（缓存，ccproxy 同款）。真实 key 只在内存拼 Authorization 头，绝不入快照/
//   日志/报告——对外帧只有百分比与重置时刻（UsageQuotaPayload 全数值）。
// 取数（cc-widget v2 QuotaClient.cs 先例平移，共享不重复造）：
//   glm（bigmodel.cn / z.ai）→ {host}/api/monitor/usage/quota/limit：limits 里
//   TOKENS_LIMIT（lite 档回落 CREDIT_LIMIT），unit=3 是 5h 窗、unit=6 是周窗，
//   各带 percentage 与 nextResetTime；CCR_QUOTA_API_BASE 覆盖端点（GLM 兼容网关/
//   自建 monitor——baseUrl 无厂商域名也按 glm 采）；
//   deepseek → /user/balance 余额（百分比无意义，balance 呈现）；
//   其余（含 Claude 官方订阅——无公开额度 API）kind=none：不采集不渲染不告警，
//   与 ctx 水位「无数据不渲染」同口径。
// 节拍：独立 5min 档（对齐 patrol 轻探针思路，厂商接口绝不轰炸；首拍相位 35s 与
// patrol 0s / pr-comment 20s 错峰）；CCR_QUOTA_MS 覆盖（0=关）。
// 告警（onset-only，每窗口期一条）：warn（≥80% 可配）=通知账 waiting 橙「需要你看」；
// stop（≥100% 可配，断服）=error 红＋云桥直推手机（DEV-43 通道——严守词表纪律
// 「红只给错误」，断服是真错误态合规）。窗口重置（reset5hMs 滚动）后重新武装；
// 回落走来源事件 resolved（恢复行不推送）。
// DEV-126① 风暴护栏：GLM 某拍不回 nextResetTime 时 epoch 降级为小时桶，onset-only
// 退化为「每小时桶重武装」（5h 窗持续越限最坏 5 条告警）——降级路径加最小重发
// 间隔 4h（同档），窗口真持续越限最坏收敛为 2 条；正常路径不受此窗约束。
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { SessionManager } from "./session-manager.js";
import type { EventBus } from "./event-bus.js";

/** providers/<name>.json 里我们关心的面（env 子集——密钥只在内存，不外流） */
export interface QuotaProviderProfile {
  name: string;
  baseUrl: string;
  token: string; // 已解析（@keychain: 展开后的真实 key）
}

export interface QuotaWatchOptions {
  dataDir: string;
  reportPath: string;            // dataDir/quota-report.md
  bus: EventBus;                 // QUOTA_UPDATED 瞬态帧广播（index 装配同 bus 实例）
  enabled: () => boolean;        // plugin-config usageQuota 键＋CCR_QUOTA=0 应急停（调用方聚合）
  warnPct: () => number;         // 警告阈值（plugin-config usageQuotaWarnPct，缺省 80）
  stopPct: () => number;         // 断服阈值（plugin-config usageQuotaStopPct，缺省 100）
  /** DEV-43 云桥直推腿（index.ts 装配 pushCloudAlertAll；缺席=无此腿，测试/旧装配零破坏） */
  cloudPush?: (title: string, body: string) => void;
  /** 测试缝：供应商档案注入（缺省读 ~/.claude/providers/ 真文件） */
  readProvider?: () => QuotaProviderProfile | null;
  /** 测试缝：fetch 注入（缺省全局 fetch） */
  fetchImpl?: typeof fetch;
}

/** 采集原值（UsageQuotaPayload 的前身——模块内部态，payload() 收口对外） */
interface QuotaRaw {
  kind: "glm" | "deepseek" | "none";
  pct5h: number | null;
  pctWeek: number | null;
  reset5hMs: number | null;
  balance: number | null;
  currency?: string;
  error: string | null;
}

/** #422：区分「未设」与「显式 0」——未设/空白/非数/负值不采信回缺省（缺省行为不变），
 *  显式 0 放行给 start() 的 ms<=0 逃生阀（0=停采集档）。修前 `n > 0` 对显式 0 回缺省，
 *  使该守卫成死码（docs/coverage-gap-2026-12-09.md §7.4 bug2）。空白先行拦截：
 *  Number("")/Number(" ") 均为 0，不挡会把这个 JS 坑误入显式 0 语义。 */
const num = (v: string | undefined, d: number): number => {
  if (v === undefined || v.trim() === "") return d;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : d;
};

// ---------- 供应商档案（ccproxy 同源解析；独立小函数面，测试可直测） ----------

const KC_SERVICE = "ccswitch";
const kcCache = new Map<string, string>();
/** @keychain:<名> → macOS 登录钥匙串真实值（缓存；非 darwin/解不出=空串，与 ccproxy 同口径） */
export function resolveKeychainToken(tok: string): string {
  const m = String(tok || "").match(/^@keychain:([A-Za-z0-9_.\-]+)$/);
  if (!m) return String(tok || "");
  if (process.platform !== "darwin") return "";
  if (!kcCache.has(m[1])) {
    try {
      kcCache.set(m[1], execFileSync("security", ["find-generic-password", "-s", KC_SERVICE, "-a", m[1], "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
    } catch {
      kcCache.set(m[1], "");
    }
  }
  return kcCache.get(m[1]) ?? "";
}

/** 当前供应商档案（.route.json → providers/<name>.json → token 解析）；读不到/缺字段=null */
export function readCurrentProvider(): QuotaProviderProfile | null {
  const dir = join(homedir(), ".claude", "providers");
  try {
    const route = JSON.parse(readFileSync(join(dir, ".route.json"), "utf-8")) as { name?: unknown };
    const name = typeof route.name === "string" ? route.name : "";
    if (!name) return null;
    const prof = JSON.parse(readFileSync(join(dir, `${name}.json`), "utf-8")) as { env?: Record<string, unknown> };
    const baseUrl = String(prof.env?.ANTHROPIC_BASE_URL ?? "");
    const token = resolveKeychainToken(String(prof.env?.ANTHROPIC_AUTH_TOKEN ?? ""));
    if (!baseUrl || !token) return null;
    return { name, baseUrl, token };
  } catch {
    return null;
  }
}

/** 厂商归一：base host → 采集类型（widget QuotaType 同判定面）。CCR_QUOTA_API_BASE
 * 显式覆盖=glm（GLM 兼容网关/自建 monitor 端点——oneapi 转发 monitor API 的形态，
 * baseUrl 不含厂商域名也能采；测试同缝指向本地桩） */
export function quotaKindOf(baseUrl: string): "glm" | "deepseek" | "none" {
  if (process.env.CCR_QUOTA_API_BASE) return "glm";
  const u = baseUrl.toLowerCase();
  if (u.includes("bigmodel.cn") || u.includes("z.ai")) return "glm";
  if (u.includes("deepseek.com")) return "deepseek";
  return "none";
}

// ---------- 取数（cc-widget v2 QuotaClient.cs 逻辑平移） ----------

async function fetchJson(url: string, token: string, fetchImpl: typeof fetch): Promise<{ status: number; body: unknown }> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8_000);
  try {
    const res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` }, signal: ctl.signal });
    const body = await res.text();
    return { status: res.status, body: safeJson(body) };
  } finally {
    clearTimeout(t);
  }
}

function safeJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

/** GLM monitor 窗口条目（unit 3=5h / 6=周；percentage 0-100；nextResetTime epoch ms） */
interface GlmLimit { type?: string; unit?: number; percentage?: number; nextResetTime?: number }

export async function fetchGlmQuota(baseUrl: string, token: string, fetchImpl: typeof fetch): Promise<QuotaRaw> {
  const host = process.env.CCR_QUOTA_API_BASE || (baseUrl.toLowerCase().includes("z.ai") ? "https://api.z.ai" : "https://open.bigmodel.cn");
  const { status, body } = await fetchJson(`${host}/api/monitor/usage/quota/limit`, token, fetchImpl);
  if (status === 401 || status === 403) return { kind: "glm", pct5h: null, pctWeek: null, reset5hMs: null, balance: null, error: "key 无效" };
  if (status < 200 || status >= 300) return { kind: "glm", pct5h: null, pctWeek: null, reset5hMs: null, balance: null, error: `HTTP ${status}` };
  const limits = (body as { data?: { limits?: GlmLimit[] } })?.data?.limits;
  if (!Array.isArray(limits) || limits.length === 0) return { kind: "glm", pct5h: null, pctWeek: null, reset5hMs: null, balance: null, error: "无套餐数据" };
  // 正式套餐 TOKENS_LIMIT；lite 档只有 CREDIT_LIMIT（结构同），取前者兜底后者（widget 同款）
  let src = limits.filter((l) => l?.type === "TOKENS_LIMIT");
  if (src.length === 0) src = limits.filter((l) => l?.type === "CREDIT_LIMIT");
  if (src.length === 0) return { kind: "glm", pct5h: null, pctWeek: null, reset5hMs: null, balance: null, error: "无套餐数据" };
  const w5 = src.find((l) => l.unit === 3) ?? src[0];
  const wk = src.find((l) => l.unit === 6);
  return {
    kind: "glm",
    pct5h: typeof w5?.percentage === "number" ? clampPct(w5.percentage) : null,
    pctWeek: typeof wk?.percentage === "number" ? clampPct(wk.percentage) : null,
    reset5hMs: typeof w5?.nextResetTime === "number" ? w5.nextResetTime : null,
    balance: null,
    error: null,
  };
}

export async function fetchDeepSeekBalance(token: string, fetchImpl: typeof fetch): Promise<QuotaRaw> {
  const { status, body } = await fetchJson("https://api.deepseek.com/user/balance", token, fetchImpl);
  if (status === 401 || status === 403) return { kind: "deepseek", pct5h: null, pctWeek: null, reset5hMs: null, balance: null, error: "key 无效" };
  if (status < 200 || status >= 300) return { kind: "deepseek", pct5h: null, pctWeek: null, reset5hMs: null, balance: null, error: `HTTP ${status}` };
  const info = (body as { balance_infos?: Array<{ total_balance?: string; currency?: string }> })?.balance_infos?.[0];
  const bal = Number(info?.total_balance);
  return {
    kind: "deepseek",
    pct5h: null,
    pctWeek: null,
    reset5hMs: null,
    balance: Number.isFinite(bal) ? bal : null,
    currency: info?.currency === "CNY" ? "¥" : info?.currency ? `${info.currency} ` : undefined,
    error: null,
  };
}

function clampPct(p: number): number {
  return Math.max(0, Math.min(100, Math.round(p)));
}

// ---------- 哨兵模块 ----------

/** DEV-126① 降级路径最小重发间隔：GLM 不回 nextResetTime 时 epoch 用取数时刻的
 *  小时桶，桶每小时一换会绕开 onset-only 的 firedEpoch 去重（键每小时翻新=每小时
 *  重武装）。护栏=同档距上次实发不足此窗不重发；取 4h 使 5h 窗持续越限最坏 5 条
 *  收敛为 2 条，窗口真滚动仍有触达。仅本拍 reset5hMs 缺席（降级路径）时消费此窗
 *  ——正常路径窗口 epoch 本身即去重单位，新窗口=真新告警条件，不受限。 */
const QUOTA_MIN_REFIRE_MS = 4 * 3600_000;

export class QuotaWatchModule {
  private timer: NodeJS.Timeout | null = null;
  /** 最近一次成功采集（error 态保上次值——条不闪、告警不抖） */
  private last: QuotaRaw | null = null;
  /** 最近一次取数错误（独立于 last——成功清空；失败时 last 数值照旧、error 面可见） */
  private lastError: string | null = null;
  private lastProvider = "";
  private fetchedAt = 0;
  /** onset-only 记账：level → 已告警的窗口 epoch（reset5hMs；null epoch 用取数时刻桶） */
  private firedEpoch = new Map<"warn" | "stop", string>();
  /** DEV-126① 风暴护栏记账：level → 上次实发时刻（ms）——仅降级路径消费（QUOTA_MIN_REFIRE_MS） */
  private lastFiredAt = new Map<"warn" | "stop", number>();

  constructor(
    private readonly mgr: SessionManager,
    private readonly opts: QuotaWatchOptions,
  ) {}

  start(): void {
    if (this.timer) return; // 幂等启动
    const ms = num(process.env.CCR_QUOTA_MS, 5 * 60_000);
    if (ms <= 0) return; // 逃生阀（显式 0=关）
    // sqlitefix（P0·三定时器错峰 3/3）：首拍相位 35s（patrol 0s / pr-comment 20s 之后）
    setTimeout(() => { if (this.timer) void this.cycleOnce(); }, 35_000).unref?.();
    this.timer = setInterval(() => { void this.cycleOnce(); }, ms);
    this.timer.unref?.(); // 不阻进程退出（测试/沙盒友好）
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 单拍采集＋告警判定（测试直调面；生产由 start 的档位驱动） */
  async cycleOnce(): Promise<void> {
    if (!this.opts.enabled()) return; // 总闸关=整拍 no-op（不采集不告警，payload 也停发）
    const provider = (this.opts.readProvider ?? readCurrentProvider)();
    if (!provider) {
      // 无供应商档案（未装 ccproxy 路由/Claude 官方直连形态）——能力缺席静默降级，
      // 报告留一行排障锚（不上通知账：不是故障，是没得采）
      this.appendReport("provider: 无可用供应商档案（.route.json/providers 缺席或 token 未配置）");
      return;
    }
    const kind = quotaKindOf(provider.baseUrl);
    if (kind === "none") {
      this.appendReport(`provider: ${provider.name} 无额度 API（${hostOf(provider.baseUrl)} 不在 glm/deepseek 支持面）`);
      return;
    }
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    let raw: QuotaRaw;
    try {
      raw = kind === "glm" ? await fetchGlmQuota(provider.baseUrl, provider.token, fetchImpl) : await fetchDeepSeekBalance(provider.token, fetchImpl);
    } catch (e) {
      raw = { kind, pct5h: null, pctWeek: null, reset5hMs: null, balance: null, error: e instanceof Error && /abort/i.test(e.message) ? "查询超时" : "连不上" };
    }
    if (raw.error) {
      this.lastError = raw.error; // 数值保上次（last 不动）——条不闪，端上 title 可见取数失败
      this.appendReport(`fetch: ${kind} ${raw.error}（保上次值）`);
      this.evaluateAlerts(provider.name); // 取数失败不动告警态（既不新发也不误恢复）
      this.opts.bus.emitTransient("QUOTA_UPDATED", this.payload());
      return;
    }
    this.last = raw;
    this.lastError = null;
    this.lastProvider = provider.name;
    this.fetchedAt = Date.now();
    this.appendReport(`fetch: ${kind} 5h=${raw.pct5h ?? "-"}% week=${raw.pctWeek ?? "-"}% reset=${raw.reset5hMs ? new Date(raw.reset5hMs).toISOString() : "-"}`);
    this.evaluateAlerts(provider.name);
    this.opts.bus.emitTransient("QUOTA_UPDATED", this.payload());
  }

  /** 阈值判定＋告警/恢复（onset-only：同窗口同档只发一次；回落 resolved 不推送） */
  private evaluateAlerts(providerName: string): void {
    const raw = this.last;
    if (!raw || raw.pct5h === null) return; // 余额类/无 5h 窗口数据不判阈值
    const warn = this.opts.warnPct();
    const stop = this.opts.stopPct();
    const epoch = String(raw.reset5hMs ?? Math.floor(this.fetchedAt / 3600_000)); // 无重置时刻按小时桶
    if (raw.pct5h >= stop) {
      if (this.firedEpoch.get("stop") !== epoch && !this.refireBlocked("stop")) {
        // 同窗口 warn 已发则先收口其账（断服已含警告语义，面板只留红一条）
        const warnEp = this.firedEpoch.get("warn");
        if (warnEp !== undefined) {
          this.mgr.quotaHealth({ level: "warn", epoch: warnEp, provider: providerName, pct: raw.pct5h, window: "5h", resetMs: raw.reset5hMs, recovered: true });
          this.firedEpoch.delete("warn");
          // warn 告警生命周期已被 stop 吸收——去重窗同步起步（审查 P3-4：否则降级形态
          // stop 后回落 warn 区，橙可越过刚发的红重出——红橙并存）
          this.lastFiredAt.set("warn", Date.now());
        }
        this.firedEpoch.set("stop", epoch);
        this.lastFiredAt.set("stop", Date.now());
        this.mgr.quotaHealth({ level: "stop", epoch, provider: providerName, pct: raw.pct5h, window: "5h", resetMs: raw.reset5hMs });
        const resetTxt = raw.reset5hMs ? `，${new Date(raw.reset5hMs).toLocaleTimeString("zh-CN", { hour12: false })} 重置` : "";
        this.opts.cloudPush?.("⛔ cc-deck 额度断服", `${providerName} 5h 窗口已用 ${raw.pct5h}%（断服阈值 ${stop}%）——新回合将拒发${resetTxt}。处理：等窗口重置或切换供应商。`);
        this.appendReport(`ALERT [quota-stop] ${raw.pct5h}% ≥ ${stop}%`);
      }
    } else if (raw.pct5h >= warn) {
      if (this.firedEpoch.get("warn") !== epoch && this.firedEpoch.get("stop") !== epoch && !this.refireBlocked("warn")) {
        this.firedEpoch.set("warn", epoch);
        this.lastFiredAt.set("warn", Date.now());
        this.mgr.quotaHealth({ level: "warn", epoch, provider: providerName, pct: raw.pct5h, window: "5h", resetMs: raw.reset5hMs });
        this.appendReport(`ALERT [quota-warn] ${raw.pct5h}% ≥ ${warn}%`);
      }
    } else {
      // 回落（窗口重置后用量清零是最常见路径）：已发告警收口 resolved（恢复行不推送）
      if (this.firedEpoch.size > 0) {
        for (const [level, ep] of [...this.firedEpoch]) {
          this.mgr.quotaHealth({ level, epoch: ep, provider: providerName, pct: raw.pct5h, window: "5h", resetMs: raw.reset5hMs, recovered: true });
        }
        this.firedEpoch.clear();
        this.appendReport(`RESOLVE [quota] 回落 ${raw.pct5h}% < ${warn}%`);
      }
    }
  }

  /** DEV-126① 降级路径风暴护栏：本拍无 reset5hMs（epoch 用小时桶）时，同档距上次
   *  实发不足 4h 则压住不发——小时桶每小时一换会绕开 onset-only 去重，此窗补位；
   *  正常路径（reset5hMs 在）恒 false（窗口即去重单位，跨窗口重武装是本义）。
   *  吞窗代价（备案口径）：回落清账只清 firedEpoch 不清本窗——降级形态恢复后
   *  4h 内再越限不发告警（防抖优先于即时性）。 */
  private refireBlocked(level: "warn" | "stop"): boolean {
    if (this.last?.reset5hMs != null) return false;
    return Date.now() - (this.lastFiredAt.get(level) ?? 0) < QUOTA_MIN_REFIRE_MS;
  }

  /** 对外帧（SNAPSHOT.usage_quota / QUOTA_UPDATED 同构；总闸关=null 键缺席=旧端降级） */
  payload(): import("./types.js").UsageQuotaPayload | null {
    if (!this.opts.enabled()) return null;
    const raw = this.last;
    return {
      kind: raw?.kind ?? "none",
      provider: this.lastProvider,
      enabled: true,
      pct5h: raw?.pct5h ?? null,
      pctWeek: raw?.pctWeek ?? null,
      reset5hMs: raw?.reset5hMs ?? null,
      balance: raw?.balance ?? null,
      ...(raw?.currency ? { currency: raw.currency } : {}),
      error: this.lastError,
      fetchedAt: this.fetchedAt,
      warnPct: this.opts.warnPct(),
      stopPct: this.opts.stopPct(),
    };
  }

  private appendReport(line: string): void {
    try {
      const ts = new Date().toLocaleString("zh-CN", { hour12: false });
      let prev = "";
      try { prev = readFileSync(this.opts.reportPath, "utf-8"); } catch {}
      const lines = [...prev.split("\n").filter(Boolean), `[${ts}] ${line}`];
      writeFileSync(this.opts.reportPath, lines.slice(-200).join("\n") + "\n");
    } catch { /* 报告落盘失败不影响采集 */ }
  }
}

function hostOf(baseUrl: string): string {
  try { return new URL(baseUrl).host; } catch { return baseUrl; }
}
