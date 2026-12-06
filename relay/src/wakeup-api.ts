// T1（DEV-43）：wakeup 服务进程内登记口 + HTTP 载荷校验——index.ts 装配、ws-server
// /api/wakeup 消费。WakeupService 实例由 index.ts 在 patrol 同闸内构造（mgr/cfg 在
// 手边），HTTP 面经此单例取用——不把服务塞进 StartServerOptions（装配序：ws-server
// 起在 patrol 之前，opts 传递时服务还不存在）。
import type { ArmWakeupInput, HourWindow, WakeupAction, WakeupPredicate, WakeupService, WakeTarget } from "./wakeup.js";
import { PLAN_BATCH_MAX, planBatchColonDeny } from "./org.js"; // numkey（DEV-183，池件②）：arm 面 rule_action.batch 长度帽单源（org.ts 头注权威——与 plan 面/CLI 物化面同口径；org 不依赖 wakeup 族，无环）。planBatchColonDeny=DEV-197 件②字符集闸同源（arm/plan 两 TS 面共引，防三面漂移）

let svc: WakeupService | null = null;

export function setWakeupService(s: WakeupService): void {
  svc = s;
}

/** 测试缝：清登记回未装配态（DEV-178 池件②两态分诊断言用——生产零调用；
 *  setWakeupService 只收非空实例，无法表达「回到 null」）。 */
export function clearWakeupServiceForTest(): void {
  svc = null;
}

export function getWakeupService(): WakeupService | null {
  return svc;
}

// 词表单点（types.ts SessionStatus / projects.ts D18 五态——HTTP 面只收已知值，
// 防拼写幽灵键进规则表后永远不满足）
const SESSION_STATUSES = new Set(["WORKING", "WAITING", "ERROR", "DONE"]);
const BOARD_STATUSES = new Set(["planned", "backlog", "claimed", "submitted", "ready_to_install", "done"]);
// E1（v8-M1）：wake 目标词表（pm/user/both——HTTP 面同词表闸口径，防幽灵档位）
const WAKE_TARGETS = new Set(["pm", "user", "both"]);
// v8-M3-S3：pr_checks expect 词表（与台账 pr_state 词表对齐子集，三值起步——防幽灵键）
const PR_CHECKS_EXPECTS = new Set(["ci_red", "merge_conflict", "merged"]);
// hygiene2（DEV-200 件②＝DEV-197 回执 P4-①）：rule_action.cron 长度帽——修前
// slice(0,64) 静默截断的历史帽显式化，超长具名拒（#290 batch 闸同哲学：拒优于静默
// 修正）。截断形 cron 落规则表，fire 后 nextRunAt 按截断形投影下一窗且重 arm 永续
// 携带（wakeup.ts 执行器）＝错窗计划；≤64（含 64 边界）零扰动。cron 无跨面共享口径
//（batch 有 plan 面 --batch 才做 PLAN_BATCH_MAX 单源），本帽只属 HTTP arm 面，不导出。
const RULE_ACTION_CRON_MAX = 64;

/** v8-M3-S2：小时窗载荷校验（0-23 整数对、from≠to——半开 [from,to) 下 from===to 为空窗
 *  拒收防「以为设了窗」的幽灵规则；from>to 跨午夜合法如 22→8）。返回 undefined=载荷缺席、
 *  对象=合法、string=错误文案（调用方判 typeof）。
 *  F6（r-fix，C P3，t-841671fc）：严格数值面——旧 Number() 强转把 null→0（幽灵窗 0-8
 *  合法化）/true→1/[22]→22/"22"→22 全收下（coerce-probe 实锤）；typeof number ＋
 *  Number.isInteger 双闸只认真数（字符串形同拒——HTTP 面载荷形状从严）。 */
function parseHourWindow(v: unknown): HourWindow | undefined | string {
  if (v === undefined) return undefined;
  if (!v || typeof v !== "object") return "window 须为 { fromHour, toHour } 对象（0-23，from≠to，跨午夜合法如 22→8）";
  const o = v as Record<string, unknown>;
  const f = o.fromHour, t = o.toHour;
  if (typeof f !== "number" || !Number.isInteger(f) || typeof t !== "number" || !Number.isInteger(t) || f < 0 || f > 23 || t < 0 || t > 23) {
    return "window.fromHour/toHour 须为 0-23 整数（小时，本地时区——数值面严格：null/布尔/数组/字符串强转一律拒）";
  }
  if (f === t) return `window from==to（${f}）为空窗（半开 [from,to)）——恒不满足的幽灵窗，拒`;
  return { fromHour: f, toHour: t };
}

/** POST /api/wakeup action=arm 载荷校验。合法返回 {ok:true, rule}，否则 {ok:false, error}。 */
export function armWakeupFromHttp(p: Record<string, unknown>): { ok: boolean; rule?: ArmWakeupInput; error?: string } {
  const title = typeof p.title === "string" ? p.title.trim() : "";
  const body = typeof p.body === "string" ? p.body.trim() : "";
  const createdBy = typeof p.createdBy === "string" && p.createdBy.trim() ? p.createdBy.trim().slice(0, 64) : "http";
  if (!title || !body) return { ok: false, error: "title/body 必填" };
  const pr = p.predicate;
  if (!pr || typeof pr !== "object") return { ok: false, error: "predicate 必填" };
  const o = pr as Record<string, unknown>;
  let predicate: WakeupPredicate;
  if (o.kind === "session_status") {
    const status = typeof o.status === "string" ? o.status : "";
    if (!SESSION_STATUSES.has(status)) return { ok: false, error: `session_status.status 必须是 ${[...SESSION_STATUSES].join("/")}` };
    predicate = {
      kind: "session_status",
      status,
      ...(typeof o.sessionId === "string" && o.sessionId ? { sessionId: o.sessionId.slice(0, 64) } : {}),
      ...(o.external === true ? { external: true } : {}),
    };
  } else if (o.kind === "board_entry_status") {
    const status = typeof o.status === "string" ? o.status : "";
    if (!BOARD_STATUSES.has(status)) return { ok: false, error: `board_entry_status.status 必须是 ${[...BOARD_STATUSES].join("/")}` };
    // E2（v8-M2）：entryId 精确键——非空串校验（空串=显式给键但无值，拒——防「以为
    // 锚了卡」的幽灵规则空等 expires）；长度帽 64 与 textIncludes 同档（卡 id 形态
    // t-8hex 远短于帽，帽防的是异常长载荷）。entryId 与 textIncludes 可同场（谓词 AND）。
    const entryId = typeof o.entryId === "string" ? o.entryId.trim() : "";
    if (o.entryId !== undefined && !entryId) return { ok: false, error: "board_entry_status.entryId 须为非空串（卡 id 精确键）" };
    predicate = {
      kind: "board_entry_status",
      status,
      ...(entryId ? { entryId: entryId.slice(0, 64) } : {}),
      ...(typeof o.textIncludes === "string" && o.textIncludes ? { textIncludes: o.textIncludes.slice(0, 64) } : {}),
    };
  } else if (o.kind === "children_done") {
    // E2（v8-M2）：children_done——boardId 必填（组 id 精确键；空/缺=无组可判的幽灵规则）
    const boardId = typeof o.boardId === "string" ? o.boardId.trim() : "";
    if (!boardId) return { ok: false, error: "children_done.boardId 必填（组 id）" };
    predicate = { kind: "children_done", boardId: boardId.slice(0, 64) };
  } else if (o.kind === "notification_pending") {
    // numkey（DEV-183，池件①＝B 路 P3）：typeof 数值闸——Number(true)=1 类型穿透可穿
    // 1..1000 整数闸（手搓 HTTP 直达；CLI 无此路径）。F11b 先例：先拒类型再谈值域。
    if (typeof o.minCount !== "number") return { ok: false, error: `notification_pending.minCount 须为数值（typeof ${typeof o.minCount}——布尔/字符串经 Number() 强转可穿 1..1000 闸，拒类型混淆）` };
    const n = Number(o.minCount);
    if (!Number.isInteger(n) || n < 1 || n > 1000) return { ok: false, error: "notification_pending.minCount 须为 1..1000 整数" };
    predicate = { kind: "notification_pending", minCount: n };
  } else if (o.kind === "pr_checks") {
    // v8-M3-S3：PR 真值谓词——expect 词表闸＋双锚至少其一（prUrl/dispatchId 全缺=无
    // 关联锚的幽灵规则空等 expires）；prUrl 须 https 头（board-truth 同口径轻校验）。
    const expect = typeof o.expect === "string" ? o.expect : "";
    if (!PR_CHECKS_EXPECTS.has(expect)) return { ok: false, error: `pr_checks.expect 必须是 ${[...PR_CHECKS_EXPECTS].join("/")}` };
    const prUrl = typeof o.prUrl === "string" ? o.prUrl.trim() : "";
    const dispatchId = typeof o.dispatchId === "string" ? o.dispatchId.trim() : "";
    if (!prUrl && !dispatchId) return { ok: false, error: "pr_checks 须给 prUrl 与 dispatchId 至少其一（关联锚）" };
    if (o.prUrl !== undefined && !prUrl) return { ok: false, error: "pr_checks.prUrl 须为非空 https PR 地址" };
    if (prUrl && !prUrl.startsWith("https://")) return { ok: false, error: "pr_checks.prUrl 须为 https PR 地址" };
    if (o.dispatchId !== undefined && !dispatchId) return { ok: false, error: "pr_checks.dispatchId 须为非空串" };
    predicate = {
      kind: "pr_checks",
      expect: expect as "ci_red" | "merge_conflict" | "merged",
      ...(prUrl ? { prUrl: prUrl.slice(0, 200) } : {}),
      ...(dispatchId ? { dispatchId: dispatchId.slice(0, 64) } : {}),
    };
  } else if (o.kind === "timer") {
    // v8-M3-S2：one-shot 闹钟——at=epoch-ms 绝对时刻（正有限数；与 triggerAfterMs 互斥
    // 在下方统一闸——词表闸只管形状，互斥属语义）。
    // numkey（DEV-183，池件①）：typeof 数值闸——Number(true)=1 类型穿透可穿正数闸落
    // epoch 1ms 的 1970 幽灵闹钟（Math.floor(1)=1 合法形）；先拒类型再谈值域（F11b）。
    if (typeof o.at !== "number") return { ok: false, error: `timer.at 须为数值（typeof ${typeof o.at}——布尔/字符串经 Number() 强转可穿正数闸，拒类型混淆）` };
    const at = Number(o.at);
    if (!Number.isFinite(at) || at <= 0) return { ok: false, error: "timer.at 须为 epoch-ms 毫秒时刻（正有限数）" };
    predicate = { kind: "timer", at: Math.floor(at) };
  } else if (o.kind === "quota_recovered") {
    // v8-M3-S2：额度恢复——maxPct=0..100 恢复阈值；window 可选（本地时区小时窗，缺省
    // 恒真——窗策略缺省在 plan 命令层，HTTP 高级用法可显式全窗）。
    // numkey（DEV-183，池件①）：typeof 数值闸——Number(true)=1 类型穿透可穿 0..100 闸
    //（B 路 P3 探针）；字符串形同拒（F6 数值面严格口径）。先拒类型再谈值域。
    if (typeof o.maxPct !== "number") return { ok: false, error: `quota_recovered.maxPct 须为数值（typeof ${typeof o.maxPct}——布尔/字符串经 Number() 强转可穿 0..100 闸，拒类型混淆）` };
    const maxPct = Number(o.maxPct);
    if (!Number.isFinite(maxPct) || maxPct < 0 || maxPct > 100) return { ok: false, error: "quota_recovered.maxPct 须为 0..100 数值（pct5h 回落阈值）" };
    const w = parseHourWindow(o.window);
    if (typeof w === "string") return { ok: false, error: `quota_recovered.${w}` };
    predicate = { kind: "quota_recovered", maxPct, ...(w ? { window: w } : {}) };
  } else {
    return { ok: false, error: "predicate.kind 必须是 session_status|board_entry_status|children_done|notification_pending|pr_checks|timer|quota_recovered" };
  }
  // numkey（DEV-183，池件①）：numField 强转族收口——修前 Number() 把 true→1 合法化/
  // "5000"→5000 强转/NaN·负数·null 静默吞为 undefined（防抖/兜底帽被无声抹掉＝显式给值
  // 被当缺席）。显式给值须为非负有限真数，否则具名拒（absent=undefined 语义不变）；
  // 返回 string=错误文案（parseHourWindow 同式，调用方判 typeof）。
  const numField = (name: string, v: unknown): number | undefined | string => {
    if (v === undefined) return undefined;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return `${name} 须为非负有限数（typeof ${typeof v}——布尔/字符串经 Number() 强转可穿值域或被静默吞值，拒类型混淆）`;
    return v;
  };
  const tAfter = numField("triggerAfterMs", p.triggerAfterMs);
  if (typeof tAfter === "string") return { ok: false, error: tAfter };
  const triggerAfterMs = tAfter;
  const eIn = numField("expiresInMs", p.expiresInMs);
  if (typeof eIn === "string") return { ok: false, error: eIn };
  const expiresInMs = eIn;
  const eAt = numField("expiresAt", p.expiresAt);
  if (typeof eAt === "string") return { ok: false, error: eAt };
  const expiresAt = eAt;
  // v8-M3-S2：timer 与 triggerAfterMs 互斥（HTTP 面早拒——service.arm 同闸双保险；
  // at 本身即时刻，误配反压合法触发）。
  if (predicate.kind === "timer" && triggerAfterMs !== undefined) {
    return { ok: false, error: "timer 与 triggerAfterMs 互斥（at 本身即时刻——误配反压合法触发）；防抖语义用 quota_recovered" };
  }
  if (p.wake !== undefined && !WAKE_TARGETS.has(String(p.wake))) {
    return { ok: false, error: `wake 必须是 ${[...WAKE_TARGETS].join("/")}` };
  }
  const wake = p.wake === undefined ? undefined : String(p.wake) as WakeTarget;
  // S4（v8-M3）：gid 可选（规则组籍——组挂起冻结键）。非空串校验同 entryId 口径
  //（空串=显式给键但无值，拒）；组冻结态的拒收在 service.arm（探针判——HTTP 面
  // 不直读 projects，分层不破）。
  const gid = typeof p.gid === "string" ? p.gid.trim() : "";
  if (p.gid !== undefined && !gid) return { ok: false, error: "gid 须为非空串（规则组籍）" };
  // v8-M3-S2：执行器动作腿闸——kind 词表起步单值 queue-release；batch/cron 非空串；
  // window 走 parseHourWindow 同式（0-23 整数对、from≠to）。**HTTP 载荷键=rule_action**
  //（非 action——POST body 顶层 action 是路由字段 arm|list|cancel，撞名即互踩：修前
  // 路由串 "arm" 会被本闸当动作对象拒掉合法 arm——Y8a/H1 四断言红的根因）。
  let action: WakeupAction | undefined;
  if (p.rule_action !== undefined) {
    const a = p.rule_action as Record<string, unknown>;
    if (!a || typeof a !== "object" || a.kind !== "queue-release") return { ok: false, error: "rule_action.kind 必须是 queue-release（词表起步单值——timer/quota fire 后的放行腿）" };
    const aBatch = typeof a.batch === "string" ? a.batch.trim() : "";
    if (a.batch !== undefined && !aBatch) return { ok: false, error: "rule_action.batch 须为非空串（放行批次）" };
    // numkey（DEV-183，池件②＝B 路 P3-1）：>64 具名拒（PLAN_BATCH_MAX 单源——与 plan 面
    // --batch 同口径）替代修前 slice(0,64) 静默截断：>64 手搓 arm 落「截断批名」规则，fire
    // 时按截断名放行＝放错批；本批哲学响亮拒绝优于静默修正（cron 截断另案已收口＝下方
    // cron 闸，DEV-200 件②）。
    if (aBatch.length > PLAN_BATCH_MAX) return { ok: false, error: `rule_action.batch 过长: ${aBatch.length} 字（帽 ${PLAN_BATCH_MAX}——与 plan 面 --batch 同口径单源；fire 按截断名放错批，拒优于静默截断）` };
    // DEV-197 件②（DEV-193 回执 P3）：batch 字符集闸——修前只闸长度不闸字符集，':' 批名
    // 可经手搓 HTTP arm 落规则（plan 面/CLI 物化面已闸，DEV-183/#285）：fire 腿与 plan 链
    // 共用键文法 plan-cron:<batch>:<cron>，跨面不闸=同批名绕行落库后 sib 前缀比对跨批
    // 误报。判定单源=planBatchColonDeny（与 plan 面 --batch 同函数同文案域）。
    const aColon = planBatchColonDeny(aBatch);
    if (aColon) return { ok: false, error: `rule_action.batch ${aColon}（与 plan 面 --batch 同口径单源——fire 腿与 plan 链共用键文法）` };
    const aCron = typeof a.cron === "string" ? a.cron.trim() : "";
    if (a.cron !== undefined && !aCron) return { ok: false, error: "rule_action.cron 须为非空 cron 表达式（fire 后重 arm 下一窗）" };
    // hygiene2（DEV-200 件②）：>64 具名拒替代修前 slice(0,64) 静默截断（batch 闸
    // 注释自认的「cron 截断另案」即此）——截断形落表 fire 后按截断形重 arm＝错窗计划。
    if (aCron.length > RULE_ACTION_CRON_MAX) return { ok: false, error: `rule_action.cron 过长: ${aCron.length} 字（帽 ${RULE_ACTION_CRON_MAX}——fire 后按截断形重 arm＝错窗计划，拒优于静默截断）` };
    const w = parseHourWindow(a.window);
    if (typeof w === "string") return { ok: false, error: `rule_action.${w}` };
    action = { kind: "queue-release", ...(aBatch ? { batch: aBatch } : {}), ...(aCron ? { cron: aCron } : {}), ...(w ? { window: w } : {}) };
  }
  return {
    ok: true,
    rule: {
      predicate,
      title: title.slice(0, 120),
      body: body.slice(0, 500),
      createdBy,
      ...(typeof p.level === "string" && p.level ? { level: p.level.slice(0, 16) } : {}),
      ...(triggerAfterMs !== undefined ? { triggerAfterMs } : {}),
      ...(expiresInMs !== undefined ? { expiresInMs } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(wake ? { wake } : {}),
      ...(gid ? { gid: gid.slice(0, 64) } : {}),
      ...(action ? { action } : {}),
    },
  };
}
