// ---------- T1 条件唤醒基建最小版（DEV-43，multica --until-* 语义对齐） ----------
// 「平台替你验事实，事实成立才叫人」（竞品调研 F1）：唤醒规则存 relay 侧规则表，
// 周期验谓词——事实成立才外发（云桥直推手机，cloud-push.ts 同通道）；事实一直
// 不成立则 expiresAt 兜底（到期发一条「规则过期未满足」的触达后死亡，绝不静默
// 消失——multica --expires-in 的语义是兜底不是哑火）。
//
// 谓词最小集（relay 已有域对象的状态类）：
//   · session_status     —— 会话状态到位（如「某会话转 ERROR」「任一 external 转
//                           WORKING」；PM 候命位死亡=leader/duty 会话离场侧的等价
//                           观测位，当前 no-leader 态下先供排产/演练用）
//   · board_entry_status —— 板卡状态到位（如「某卡 submitted/done」——验收回流
//                           断档 DL-P1-3 的观测位）；E2（v8-M2）增 entryId 精确键
//                           （替 textIncludes 弱锚——期望规则锚=实卡 id 等值）
//   · children_done    —— 组内全卡终态（done）——E2（v8-M2）新谓词，W2「组内卡
//                           全终态」唤醒源（设计 §2.3）；空组恒 false
//   · notification_pending —— 通知账 pending 数越线（告警积压=无人消费的观测位）
//
// 存储形态：data/wakeup-rules.json（relay 原生状态文件——同 cloud-peers.json 族，
// 非导入域；升 sqlite 随存储收口批走，本件最小版不动 schema）。写盘 tmp+rename
// 原子替换；读失败按空表起（规则丢了炸不掉 relay）。
//
// 外发：pushAll 注入（index.ts 装配 pushCloudAlertAll；测试注入桩）。一次触发
// one-shot——fired 后不再评；expired 同理。评估纯函数化（evaluateWakeup）供
// 测试锚：事实成立触发/不成立不触发/expires 兜底三负向见 tests/test-wakeup.ts。
//
// ---------- 必达重试（DEV-52，对齐 patrol-standalone 必达位；E4 v8-M2 收编退避） ----------
// fired≠投达：外发带回执（WakeupPushOutcome），未达（手机离线桥 404）不终态——
// 重发至任一目标 delivered 或必达窗耗尽（CCR_WAKEUP_RETRY_MS，缺省 24h——
// E4 防风暴 runaway 上限口径：one-shot 规则无 episode 恢复事件可闭合重试，须自
// 带硬上限；patrol 靠 relay 恢复关 episode，wakeup 靠窗）。投达即闭合不再重发
//（防刷屏）；窗尽/通道缺席转 PUSH-GAVEUP 报告行（触达降级不静默）。
// E4（v8-M2）DEV-52 收编：重发节奏由「每拍重发（30s×2880/窗，全靠桥侧限流 5/10s
// 节流）」改客户端退避梯（retryBackoffMs 缺省 1→5→15→30→60min 封顶，对齐
// patrol 限流/退避族——429 按未达计，退避后续试）；24h 窗内至多 ~25 次尝试。
//
// ---------- S4 组挂起 × 规则冻结（v8-M3，设计 §6 M3） ----------
// 挂起是「时间暂停」不是「等待期照烧」：组 parked/archived 期间该组期望规则整组
// 冻结（不评、不 checks、不 expire），恢复边墙钟补偿（expiresAt 平移冻结时长
// ——剩余等待不变，非墙钟到期）。冻结键＝projects.json 组状态（SSOT），非会话级
// org_parked 标（单会话消息复活清标不触发解冻）；frozenAt 落盘持久（org_parked
// 内存态过不了重启关的教训——rehydrateParkedMembers 同款约束）。tick 每拍按组
// 状态幂等重验（补冻结覆盖重启/停机窗；解冻覆盖 revive 漏钩边）。arm 边组冻结
// 态拒收（边缘防御——核心闸是 tick 跳过）。存量无 gid 规则经推导器回填组籍
//（推导不出＝不冻——fail-open，宁可多一声兜底不可静默错冻）。
//
// **冻结面实际覆盖（口径收窄备案，S4 反方审查 P1-1 实锤）**：派单类期望规则
//（arm-on-dispatch 建的 board_entry_status/submitted——expectRuleId 挂在途单）
// 在 park 全链的**更早一跳**已被终局——session-manager orgCommand 先跑
// parkGroupMembers→closeOpenDispatches("failed")→cancelExpectationRule，然后才进
// setGroupStatus 冻结钩子：挂起=收口不是暂停（worker 已停流，回执永不再来，把死单
// 期望冻结到 revive 只会放「等完了」兜底噪声）。故本模块的冻结/补偿链实际罩的是
// **非派单类 gid 规则**：children_done 组守望、HTTP arm 显式带 gid 的规则、park 边
// 仍在 armed 的存量可推导规则——及全部规则的跨窗复活场景（FZ-7 全链锁此行为）。
import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { nextRunAt, PLAN_FLAP_DEFAULT_MS } from "./plan-queue.js"; // v8-M3-S2 r-fix：mkPlanExecutor 的 cron 下一窗投影＋F2b 防抖常量——plan-queue 只依赖 org，无环

export type WakeupPredicate =
  | { kind: "session_status"; status: string; sessionId?: string; external?: boolean }
  | { kind: "board_entry_status"; status: string; textIncludes?: string; entryId?: string }
  | { kind: "children_done"; boardId: string }
  | { kind: "notification_pending"; minCount: number }
  /** v8-M3-S3（t-b42f7a20）：PR 真值谓词（调研 §三——CI 红/merge 冲突/merged 唤醒
   *  对应派单）。prUrl 与 dispatchId 至少其一（arm 面校验）；dispatchId 经 facts 的
   *  prDispatchUrl 关联账解析（板卡优先/台账兜底/回执正则第三——pr-truth.ts 采集）。
   *  expect 与台账 pr_state 词表对齐子集（ci_red/merge_conflict/merged 三值起步）；
   *  事实面=fresh prChecks（fail-open：gh 失败/缓存陈旧>2 拍→条目缺席→恒 false）。 */
  | { kind: "pr_checks"; prUrl?: string; dispatchId?: string; expect: "ci_red" | "merge_conflict" | "merged" }
  /** v8-M3-S2（t-ff4962f5）：定时谓词（PRD §5b——cron 投影为一条条 one-shot timer，
   *  fire 后执行器重 arm 下一窗；重复语义不进谓词——cron 是编排属性）。at=绝对时刻
   *  epoch-ms，now >= at 即真。与 triggerAfterMs 互斥（arm 面拒——at 本身即时刻，
   *  误配反压合法触发）；expiresAt 允许＝放行窗宽限兜底（缺省 at+2h 由 plan 命令层
   *  填，服务层不强加）。 */
  | { kind: "timer"; at: number }
  /** v8-M3-S2：额度恢复谓词（PRD §5c——探针 pct5h 回落阈值触发）。facts.quota 缺席/
   *  pct5h=null（探针关/取数失败）恒 false——宁可漏不可错（fail-open 同 prChecks 口径）。
   *  window=本地时区小时窗（0-23，from>to 跨午夜合法如 22→8；半开 [from,to)）；缺席恒真
   *  （正交可选——HTTP 高级用法可显式全窗，缺省窗策略在 plan 命令层）。复用
   *  triggerAfterMs 防自反＋expiresAt 防永挂（语义同既有字段）。 */
  | { kind: "quota_recovered"; maxPct: number; window?: { fromHour: number; toHour: number } };

export type WakeupRuleState = "armed" | "fired" | "expired";

/** v8-M3-S2：小时窗（本地时区，0-23，from>to 跨午夜合法如 22→8；半开 [from,to)——
 *  22-8 含 22/23/0..7 时。from===to 为空窗（词表闸拒）。 */
export interface HourWindow { fromHour: number; toHour: number }

/** RR-2（wq-hygiene3）：chainKey 长度帽——存侧（newWakeupRule）与比对侧（arm 去重闸）
 *  单一常量。修前存侧切片、比对侧原串：>160 键（plan 层 batch 长名可构造）比对永失配
 *  ＝同链永不去重双链；两处同帽后命中（>160 键的重 plan/对账补跑去重位成立）。
 *  plan-gate（DEV-176）：导出——plan 面 RR-3 sib 扫描前缀/排除键同帽切片（消费方
 *  session-manager；批闸收口后长 cron 仍可构造 >160 键，披露域须与存侧同切片）。 */
export const CHAIN_KEY_MAX = 160;

/** colonchain（DEV-193，DEV-189 P3-1 残余）：plan-cron 链键坏形判定＋批名段提取——
 *  键文法 plan-cron:<batch>:<cron> 两段以 ':' 分隔且段内均无 ':'（batch=DEV-183 字符集闸
 *  保障；cron=parseCronField 词表——`*`、数字、`a-b` 区间、`a,b` 列表、步进形——天然无
 *  冒号），故分隔符=余段最后一个 ':'，其前的批名段含 ':' 即 charset 闸前 arm 的存量坏链。
 *  返回坏批名段（truthy=坏形），干净 plan-cron 键／非 plan-cron 键（quota 形无前缀比对
 *  面）／缺 ':' 的残形键（无分隔符即无 sib 前缀污染面，不辖）一律 undefined。消费方：
 *  plan 面 RR-3 sib 扫描过滤（session-manager——坏键 startsWith 任意前缀批的 sibPrefix
 *  ＝跨批假「同批异写」源）＋本侧 boot 清扫腿 quarantineColonChainsOnBoot（单源两用）。 */
export function planCronChainBatchDefect(chainKey: string): string | undefined {
  if (!chainKey.startsWith("plan-cron:")) return undefined;
  const rest = chainKey.slice("plan-cron:".length);
  const sep = rest.lastIndexOf(":");
  if (sep <= 0) return undefined;
  const batchSeg = rest.slice(0, sep);
  return batchSeg.includes(":") ? batchSeg : undefined;
}

/** v8-M3-S2：执行器动作腿——fire 后要执行的动作（对象非扁平串：kind 词表起步单值
 *  queue-release；batch/cron/window 是重 arm 与窗闸的载荷位，扁平串装不下）。
 *  消费挂点=tick 内 dirty 落盘后（P2-1 先落盘再外发）、E4 注入腿之前——E4 三闸
 *  只辖 wake=pm/both 注入腿，不辖本腿（铁律：E4 块零改动）。 */
export interface WakeupAction {
  kind: "queue-release";
  /** 放行批次（org queue release --batch 载荷）；缺省=全队列 queued */
  batch?: string;
  /** cron 表达式（fire 后执行器重 arm 下一窗 timer——计划存续=活规则链） */
  cron?: string;
  /** 执行器窗闸（窗外 fire 不放行——revive 补火/时钟漂移场景防白天放行） */
  window?: HourWindow;
}

/** E1 wake-session 外发腿（v8-M1，设计 §3.1 M4 分级路由）：规则 fire 的事实该叫醒谁。
 *  user=推手机（缺省＝DEV-43 现状，零变化）；pm=注入 Leader 会话（唤醒卡——本单新腿，
 *  手机腿由注入结果决定：注入成功即替代、失败回落手机兜底）；both=双投先到先投。
 *  expire 一律不过期叫醒（「等完了」不是「出事了」——W5 兜底语义只走手机腿）。 */
export type WakeTarget = "pm" | "user" | "both";

export interface WakeupRule {
  id: string;
  createdAt: number;
  createdBy: string;
  predicate: WakeupPredicate;
  /** 触发窗下限（ms）：创建后须满窗才可触发——防「创建即满足」的自反噪声 */
  triggerAfterMs?: number;
  /** 兜底过期（epoch-ms）：到期未满足 → 发过期触达后转 expired */
  expiresAt?: number;
  title: string;
  body: string;
  level?: string;
  /** E1（v8-M1）：fire 目标分档；缺省 "user"（旧规则零变化——向后兼容） */
  wake?: WakeTarget;
  state: WakeupRuleState;
  firedAt?: number;
  /** 触发原因：predicate=事实成立；expired=兜底过期。undefined=cancel 撤销
   * （无外发产生——必达扫描跳过，永不重发） */
  firedReason?: "predicate" | "expired";
  /** 评估次数（诊断面：谓词器活着但一直不满足的可见位） */
  checks: number;
  // ---- 投达维度（DEV-52 必达重试；与 state（评估生命周期）正交：fired≠投达） ----
  /** 投达位：任一目标 delivered 的 epoch-ms。undefined=未投达（重试中/已放弃） */
  deliveredAt?: number;
  /** 外发尝试次数（fire 拍 +1、每次重发拍 +1——观测面） */
  deliveryAttempts?: number;
  /** 末次外发时刻（E4 v8-M2 DEV-52 收编：退避梯计时锚——下次重发须满
   *  backoff[deliveryAttempts]；缺省（旧规则/首拍前）按 firedAt 计） */
  lastPushAt?: number;
  /** 末次外发失败摘要（≤120 字；投达后清除） */
  lastPushError?: string;
  /** 必达终局放弃时刻（窗耗尽或通道缺席——不再扫描，规则留档不静默） */
  deliveryGaveUpAt?: number;
  // ---- S4（v8-M3）：组挂起冻结维度（org_parked × wakeup 规则冻结） ----
  /** 规则所属项目组（gid）——arm-on-dispatch/HTTP arm 带；存量规则经谓词锚推导
   *  回填（deriveGid）。组 parked/archived 时该组规则整组冻结。 */
  gid?: string;
  /** 冻结起点（epoch-ms）。在场即冻结态（tick 跳过评估）；解冻边清零并做墙钟
   *  补偿。落盘持久——重启后冻结态不丢（org_parked 内存态的反面教材）。 */
  frozenAt?: number;
  /** 累计冻结时长（ms）——每次解冻 += (now-frozenAt)。triggerAfter 窗按
   *  createdAt+frozenAccumMs 计（冻结期不烧最小工期窗）；expiresAt 补偿直接落
   *  字段（UI/API 剩余窗真值）。 */
  frozenAccumMs?: number;
  /** v8-M3-S2：执行器动作腿——fire 后执行的动作（缺省=纯谓词规则零动作，行为不变；
   *  消费挂点见 WakeupAction 头注）。 */
  action?: WakeupAction;
  /** v8-M3-S2 r-fix（F1 配套，t-841671fc）：计划链键——plan 命令层生成（cron 形=
   *  plan-cron:<batch>:<cron>／quota 形=plan-quota:<batch>），executor 重 arm 腿透传；
   *  arm 面同键 armed 去重（REARM-DEDUPED）。防线语义：启动对账补跑在「重 arm 落盘后、
   *  actionDoneAt 标记前」崩溃窗重放时不双投（否则同链双规则每窗双 fire 双 re-arm＝
   *  指数复制）；兼防重复 plan 同批同形误开双链。自由规则不带（零辖，行为不变）。 */
  chainKey?: string;
  /** v8-M3-S2 r-fix（F1）：动作腿完成标记（epoch-ms）——executor 执行后记（attempted
   *  即终态：抛错也记，失败语义同 tick 有声不回滚不重试）。undefined=fire 落盘后
   *  executor 未跑完＝崩溃窗残骸，启动对账腿（reconcileFiredOnBoot）据此补跑一轮。 */
  actionDoneAt?: number;
}

export interface WakeupFacts {
  sessions: Array<{ sessionId: string; status: string; external: boolean }>;
  /** E2（v8-M2）：id 一等字段（entry_id 精确键的事实面）；text 回纯卡文本（M1 弱锚
   *  「text｜id」拼接已退役——index.ts 采集处不再拼）。id 可选：生产采集恒传；测试
   *  手写 facts 允许缺省（谓词侧 id 匹配对缺 id 事实按不匹配处理）。 */
  boardEntries: Array<{ id?: string; text: string; status: string }>;
  /** E2（v8-M2）：children_done 组级事实——listBoards() 推导（不新增存储）：total=卡数、
   *  terminal=done 终态计数（「done 是终态无复核态」projects.ts 口径，与 computeReady
   *  依赖判定同源）。谓词判 total>0 && terminal===total（空组恒 false——防自反噪声，
   *  与 triggerAfterMs 语义对齐）。 */
  boardGroups: Array<{ id: string; total: number; terminal: number }>;
  notificationPending: number;
  /** v8-M3-S3：pr_checks 事实面——pr-truth 采集腿的**新鲜**真值（陈旧阈 2 拍，采集
   *  侧已过滤；此处可选＝旧装配/测试缺省空集→谓词恒 false，fail-open 不炸）。
   *  prDispatchUrl=dispatchId→prUrl 关联账（身份映射非事实，不参与新鲜度过滤）。 */
  prChecks?: Array<{ prUrl: string; merged: boolean; ciRed: boolean; mergeConflict: boolean }>;
  prDispatchUrl?: Record<string, string>;
  /** v8-M3-S2：额度事实面——QuotaWatchModule payload 的数值切片（可选=旧装配/测试
   *  缺省→谓词恒 false，fail-open 同 prChecks；token 原文永不出 quota-watch 内存，
   *  此处只消费 pct5h 数值面——quota-watch :5-9 军规同款）。pct5h=null=探针关/取数
   *  失败（quota-watch :246 取数失败落 null——谓词侧无需另做陈旧闸）。 */
  quota?: { pct5h: number | null };
}

export interface WakeupOutcome {
  action: "fire" | "wait" | "expire" | "noop";
}

function predicateHolds(p: WakeupPredicate, facts: WakeupFacts, now: number): boolean {
  switch (p.kind) {
    case "session_status":
      return facts.sessions.some(
        (s) =>
          (!p.sessionId || s.sessionId === p.sessionId) &&
          (!p.external || s.external) &&
          s.status === p.status,
      );
    case "board_entry_status":
      // E2（v8-M2）：entryId 在场时按卡 id 严格等值（精确键——事实缺 id 字段按不匹配
      // 处理）；textIncludes 同场时与 id 键 AND。textIncludes 匹配面保留 M1 兼容兜底：
      // 规则无 entryId 且 textIncludes 恰等于某卡 id 时按等值命中（M1 期「text｜id」
      // 拼接退役后，存量 id 锚规则——v8-expectation M1 形态——不猝死；题名子串锚
      // DEV-42 类本就走 text.includes 零变化。过渡兼容：存量 id 锚规则清零后可移除）。
      return facts.boardEntries.some(
        (e) =>
          e.status === p.status &&
          (p.entryId === undefined || (e.id !== undefined && e.id === p.entryId)) &&
          (!p.textIncludes || e.text.includes(p.textIncludes) || (p.entryId === undefined && e.id === p.textIncludes)),
      );
    case "children_done":
      // E2（v8-M2）：组内全卡终态（done）才真；空组恒 false（防「创建即满足」自反
      // 噪声——与 triggerAfterMs 语义对齐）；组缺席（boardId 无对应组）同 false。
      return facts.boardGroups.some((g) => g.id === p.boardId && g.total > 0 && g.terminal === g.total);
    case "notification_pending":
      return facts.notificationPending >= p.minCount;
    case "pr_checks": {
      // v8-M3-S3：URL 解析序=显式 prUrl 优先→dispatchId 经关联账；两锚全缺/关联不到/
      // 事实面无该条目（gh 失败/缓存陈旧已被采集侧剔除）→false（fail-open 宁可漏）。
      const url = p.prUrl ?? (p.dispatchId !== undefined ? facts.prDispatchUrl?.[p.dispatchId] : undefined);
      if (!url) return false;
      const e = facts.prChecks?.find((x) => x.prUrl === url);
      if (!e) return false;
      return p.expect === "merged" ? e.merged : p.expect === "ci_red" ? e.ciRed : e.mergeConflict;
    }
    case "timer":
      // v8-M3-S2：one-shot 闹钟——绝对时刻到即真（重复语义在编排层：executor 重 arm）。
      return now >= p.at;
    case "quota_recovered": {
      // v8-M3-S2：探针缺席/取数失败（pct5h=null/非有限）恒 false——宁可漏不可错；
      // 恢复判据=pct5h 回落到 maxPct 及以下。窗=本地时区小时窗（夜间窗语义即本机
      // 夜间——与 plan 命令层口径一致）；半开 [from,to)，from>to 跨午夜（22→8）合法。
      const pct = facts.quota?.pct5h;
      if (pct == null || !Number.isFinite(pct)) return false;
      if (pct > p.maxPct) return false;
      if (p.window) {
        const h = new Date(now).getHours();
        const inWin = p.window.fromHour <= p.window.toHour
          ? (h >= p.window.fromHour && h < p.window.toHour)
          : (h >= p.window.fromHour || h < p.window.toHour);
        if (!inWin) return false;
      }
      return true;
    }
  }
}

/** 评估单规则（纯函数）。顺序语义：过期检查先于事实成立（expires 是硬上限——
 * 到期那一拍即便事实同时成立也按过期走，防「永不满足的规则借过期窗尾触发」
 * 的边沿歧义；triggerAfter 窗内一律 wait）。 */
export function evaluateWakeup(rule: WakeupRule, facts: WakeupFacts, now: number): WakeupOutcome {
  if (rule.state !== "armed") return { action: "noop" };
  if (rule.expiresAt !== undefined && now >= rule.expiresAt) return { action: "expire" };
  // S4（v8-M3）：triggerAfter 窗以「有效创建时刻」计（createdAt+累计冻结时长）——
  // 挂起期不烧最小工期窗（「原样解冻」＝剩余等待时长不变；expiresAt 的补偿在解冻
  // 边直接落在字段上，此处同源不改字段——纯函数纪律）
  const createdEff = rule.createdAt + (rule.frozenAccumMs ?? 0);
  if (rule.triggerAfterMs !== undefined && now < createdEff + rule.triggerAfterMs) return { action: "wait" };
  return predicateHolds(rule.predicate, facts, now) ? { action: "fire" } : { action: "wait" };
}

// ---------- 存储 ----------

export function loadWakeupRules(dataDir: string): WakeupRule[] {
  try {
    const f = join(dataDir, "wakeup-rules.json");
    if (!existsSync(f)) return [];
    const raw = JSON.parse(readFileSync(f, "utf-8")) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter((x): x is WakeupRule => !!x && typeof x === "object" && typeof (x as WakeupRule).id === "string");
  } catch {
    return [];
  }
}

export function saveWakeupRules(dataDir: string, rules: WakeupRule[]): void {
  const f = join(dataDir, "wakeup-rules.json");
  const tmp = f + ".tmp";
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(tmp, JSON.stringify(rules, null, 1));
  renameSync(tmp, f);
}

export interface ArmWakeupInput {
  predicate: WakeupPredicate;
  title: string;
  body: string;
  createdBy: string;
  level?: string;
  triggerAfterMs?: number;
  /** 相对过期（ms）——与 expiresAt 二选一，都给以 expiresAt 为准 */
  expiresInMs?: number;
  expiresAt?: number;
  /** E1（v8-M1）：fire 目标分档，缺省 "user" */
  wake?: WakeTarget;
  /** S4（v8-M3）：规则组籍（gid）——组挂起/结项冻结键。缺省=自由规则（不冻结，
   *  fail-open）。组冻结态拒收（arm 边边缘防御，见 WakeupService.arm）。 */
  gid?: string;
  /** v8-M3-S2：执行器动作腿（fire 后执行；见 WakeupAction 头注）。 */
  action?: WakeupAction;
  /** v8-M3-S2 r-fix（F1 配套）：计划链键（见 WakeupRule.chainKey——arm 面同键去重）。 */
  chainKey?: string;
}

export function newWakeupRule(input: ArmWakeupInput, now: number = Date.now()): WakeupRule {
  // P3-4（r2）：expiresInMs 非有限值（Infinity/NaN）防御——now+Infinity 落盘时
  // JSON.stringify→null（重载后永不过期）；负数同滤（倒挂窗=arm 即过期一声⏰噪声）。
  // 零窗（0）按意图直通：expiresAt=now=创建即满窗（下一拍 expire 兜底——显式零窗
  // 语义）。绝对值 expiresAt 显式给出时不在此面。
  const eim = input.expiresInMs !== undefined && Number.isFinite(input.expiresInMs) && input.expiresInMs >= 0 ? input.expiresInMs : undefined;
  // S4：gid 净化（空白视同未设——与 envMs 纯空白口径一致；长度帽 64 同 entryId 档）
  const gid = input.gid && input.gid.trim() ? input.gid.trim().slice(0, 64) : undefined;
  return {
    id: "wk-" + now.toString(36) + "-" + randomUUID().slice(0, 8),
    createdAt: now,
    createdBy: input.createdBy,
    predicate: input.predicate,
    triggerAfterMs: input.triggerAfterMs,
    expiresAt: input.expiresAt ?? (eim !== undefined ? now + eim : undefined),
    title: input.title.slice(0, 120),
    body: input.body.slice(0, 500),
    level: input.level,
    wake: input.wake,
    ...(gid ? { gid } : {}),
    ...(input.action ? { action: input.action } : {}),
    ...(input.chainKey ? { chainKey: input.chainKey.slice(0, CHAIN_KEY_MAX) } : {}),
    state: "armed",
    checks: 0,
  };
}

// ---------- env 数值安全解析（P3-4，r2 审查返修） ----------
/** 旧 `Number(env) || def` 三洞：①负数 truthy 直通（WAKE_GAP 负=频控恒假全关；
 * EXPECT_BASE/MIN 负=triggerAfter/expires 倒挂，arm 即过期一声⏰噪声）；②显式 "0"
 * 的关频控/关窗意图被 falsy 静默回缺省；③"Infinity" 直通 → expiresAt=Infinity，
 * JSON.stringify(Infinity)=null 落盘 → 重载后永不过期＋注入体文案「预计工期
 * Infinitymin」。统一口径：undefined/空/纯空白/非数字/负数/非有限（NaN/Infinity）→
 * 回落缺省；显式 "0" 按意图返回（0 语义各消费位自定义：GAP=关频控、CHECK=关服务、
 * RETRY=不重试窗、EXPECT=零窗立即兜底）。纯空白视同未设（v8-M1 r2 反方 P3-a：
 * 旧 `Number(" ")===0` 把 CCR_WAKEUP_CHECK_MS=" " 当显式 0——CHECK 位 0=静默关
 * 服务）；两端空白夹值 trim 后可解析即按值返回（" 3000 "→3000，宽松化新语义）。 */
export function envMs(name: string, def: number): number {
  const raw = process.env[name];
  if (raw === undefined) return def;
  const t = raw.trim(); // 纯空白（空格/制表符等）视同未设，不当显式 0
  if (t === "") return def;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) return def;
  return n;
}

/** E4（v8-M2）：计数族 env 解析——语义与 envMs 同（未设/空白/非数字/负/非有限→
 *  缺省，显式 0 按意图返回）；次数/条数量纲键（RATE_MAX/RUNAWAY_MAX 族）复用
 *  同口径，不另立第二套解析器。 */
export function envCount(name: string, def: number): number {
  return envMs(name, def);
}

// ---------- S4（v8-M3）：组挂起冻结的判定注入口 ----------

/** 组状态探针结果：status=projects.json 组状态；frozenSince=组挂起/结项时刻
 *  （parked_at/archived_at——重验补冻结时作 frozenAt 锚，relay 停机跨挂起窗
 *  也能全窗补偿）。 */
export interface GroupFreezeState {
  status: string;
  frozenSince?: number;
}

export type GroupStatusProbe = (gid: string) => GroupFreezeState | undefined;

/** 存量无 gid 规则的组籍推导器（taskRef→板卡→组）：board_entry_status 按 entryId
 *  （M1 存量 textIncludes==卡 id 兼容口径同款——等值非子串）找卡所在组；
 *  children_done 的 boardId 即组 id。题名子串锚/会话通知类推导不出 → undefined
 *  ＝不冻（fail-open）。 */
export type RuleGidResolver = (rule: WakeupRule) => string | undefined;

/** 冻结态组判定：parked/archived 冻结；active 评估；pending=确认前态（无挂起
 *  语义，规则照评——现实中 pending 组无派单无期望，防御性放行）。 */
export function isFrozenGroupStatus(status: string): boolean {
  return status === "parked" || status === "archived";
}

// ---------- 服务（周期评估 + 外发） ----------

/** 外发投达回执（DEV-52 必达语义）。delivered=任一目标确认投达（patrol 必达位
 * 同口径——「到达任一在线手机」）；permanent=true 标不可重试失败（通道缺席类，
 * 如云桥未配置）——置位即放弃必达（仍落报告行，不静默）。 */
export interface WakeupPushOutcome {
  delivered: boolean;
  error?: string;
  permanent?: boolean;
}

export type WakeupPushFn = (title: string, body: string, level?: string) => Promise<WakeupPushOutcome>;

/** E1 唤醒卡批次项（v8-M1）：本拍 fire 的 wake=pm/both 规则聚合投给注入腿。
 *  taskRef=谓词锚（期望规则带 task_ref；自由规则缺省）。 */
export interface WakeBatchItem {
  id: string;
  title: string;
  body: string;
  taskRef?: string;
  createdBy?: string;
  /** v8-M3-S3：pr_checks fire 的定向唤醒锚——dispatchId 在场且单在途（subFanTarget
   *  台账权威）时 injectWakeupCard 直投交付 worker；终态/无归属留 PM 聚合卡。 */
  dispatchId?: string;
  /** v8-M3-S3 r-fix（审查 C-3.5）：pr_checks 的 expect 旁注——merged=收割面归 Leader
   *  （PM 聚合卡，即使单还在途：merge→收割窗内 in_review 单错投 worker 会把 one-shot
   *  唤醒错向消耗）；ci_red/merge_conflict=干活人的事（定向直投）。 */
  expect?: string;
}

/** v8-M3-S3 r-fix 定向分组（审查 A-P2-1/B-P1-F1 返修）：同会话聚合一张卡 */
export interface WakeDirectGroup {
  sessionId: string;
  items: WakeBatchItem[];
}

/** v8-M3-S3 r-fix（审查返修）：定向分区纯函数——
 *  ① **按 sessionId 聚合**（B-P1-F1）：同拍多条规则解析到同一 worker（redispatch 复用
 *   veteran／同单 ci_red＋merge_conflict 双规则齐 fire——CONFLICTING 常伴红）时合成
 *   一张卡一次注入，防连发双 resumeAgent 竞态（#189 spawn childPid 异步填充窗内二次
 *   调用的 killTree 跳过/杀树=双子进程竞写同一 transcript）；
 *  ② **running 态不直投**（A-P2-1）：托管 WORKING 会话 resumeAgent=接管换流
 *  （stop+killTree）会打断在途回合——破坏性；worker 回合终了自会见面，事实进 PM
 *   聚合卡。queued/dispatched/in_review 直投（未开工/审查等待期=唤醒无损且最对症）；
 *  ③ **expect=merged 恒走 PM**（C-3.5）：merged=收割面归 Leader——merge→收割窗内单
 *   仍 in_review，按在途直投会把 one-shot 唤醒错向消耗给 worker。
 *  resolveTarget 缺席/终态/无归属 → toPm（口径6：推导不出走 Leader）。 */
export function partitionWakeBatch(
  batch: WakeBatchItem[],
  resolveTarget: (dispatchId: string) => { sessionId: string; status: string } | null,
): { direct: WakeDirectGroup[]; toPm: WakeBatchItem[] } {
  const bySid = new Map<string, WakeBatchItem[]>();
  const toPm: WakeBatchItem[] = [];
  for (const b of batch) {
    const directable = b.dispatchId && b.expect !== "merged";
    const t = directable ? resolveTarget(b.dispatchId!) : null;
    if (t && t.status !== "running") {
      const g = bySid.get(t.sessionId);
      if (g) g.push(b);
      else bySid.set(t.sessionId, [b]);
    } else {
      toPm.push(b);
    }
  }
  return { direct: [...bySid.entries()].map(([sessionId, items]) => ({ sessionId, items })), toPm };
}

/** E1 注入腿回调（v8-M1，index.ts 装配接 mgr.injectWakeupCard）：同拍多规则聚合
 *  一次（digest 合并——「合并单条推」纪律）；抛错=注入失败（手机腿回落兜底，
 *  不阻断）。expire 不进本腿（§3.1 M4：过期满兜底走手机，不过期叫醒）。 */
export type WakeInjectFn = (batch: WakeBatchItem[]) => void;

export interface WakeupServiceOptions {
  dataDir: string;
  push: WakeupPushFn;
  /** 事实采集（缺域=空集，不炸） */
  facts: () => WakeupFacts;
  checkMs?: number;
  /** 必达窗（ms）：fire 后未投达的重发上限，超窗转放弃（runaway 上限）。
   * 缺省 env CCR_WAKEUP_RETRY_MS，再缺省 24h。 */
  retryMs?: number;
  now?: () => number;
  report?: (line: string) => void;
  /** E1（v8-M1）：wake=pm/both 规则 fire 时注入 Leader 的外发半边；缺席=纯手机腿
   *  （wake="pm" 规则回落手机——触达降级不静默）。 */
  wake?: WakeInjectFn;
  /** E1 频控（v8-M1）：同一唤醒目标注入间隔下限（ms）。缺省 env
   *  CCR_WAKEUP_WAKE_GAP_MS，再缺省 60s。 */
  wakeGapMs?: number;
  /** E4（v8-M2）频控：同目标滑动窗注入上限——窗内注入次数达上限→W5 路由（注入
   *  挂起＋pm 档回落手机腿必达，不删规则不丢触达账）。缺省 env
   *  CCR_WAKEUP_WAKE_RATE_MAX，再缺省 6（设计 §4.2「同目标 1h ≤N」；0=显式全禁
   *  注入＝恒转 W5）。 */
  wakeRateMax?: number;
  /** E4（v8-M2）频控：滑动窗长（ms）。缺省 env CCR_WAKEUP_RATE_WINDOW_MS，再
   *  缺省 1h。 */
  wakeRateWindowMs?: number;
  /** E4（v8-M2）runaway：相邻注入间隔 ≤wakeRunawayGapMs 的连击达上限→暂停注入
   *  至连击链滑出窗（multica loop 三连暂停对齐）。缺省 env
   *  CCR_WAKEUP_RUNAWAY_MAX，再缺省 3。 */
  wakeRunawayMax?: number;
  /** E4（v8-M2）runaway：连击判定相邻间隔阈值（ms）。缺省 env
   *  CCR_WAKEUP_RUNAWAY_GAP_MS，再缺省 10min。 */
  wakeRunawayGapMs?: number;
  /** E4（v8-M2）DEV-52 收编：必达重发退避梯（ms 升序；尝试次数超出取末档封顶）。
   *  缺省 [1min,5min,15min,30min,60min]——替代每拍重发（原 30s×2880/窗全靠桥侧
   *  限流节流；patrol 限流/退避族对齐）。 */
  retryBackoffMs?: number[];
  /** S4（v8-M3）：组状态探针——冻结/解冻/arm 阻断的判定源（冻结键=projects.json
   *  组状态 SSOT）。缺席＝判不可用：不冻结不阻断（fail-open，arm-on-dispatch
   *  照常——独立单测/沙盒无组面时的形态）。 */
  groupStatus?: GroupStatusProbe;
  /** S4：存量无 gid 规则的组籍推导器（重验/冻结边回填落盘——推导一次后续拍直用）。 */
  deriveGid?: RuleGidResolver;
  /** v8-M3-S2：执行器动作腿——fire 且带 action 的规则在终态落盘后（dirty-save 后、
   *  E4 注入腿前——P2-1 先落盘再外发）调一次。异常 catch 进 report 不炸 tick；缺席
   *  ＝零动作（纯谓词规则行为不变）。装配同 wake 腿注入模式（index.ts 经 mkPlanExecutor）。 */
  executor?: (rule: WakeupRule) => void;
  /** v8-M3-S2 r-fix（F1，t-841671fc）：启动对账审计钩子——崩溃窗残骸补跑动作有声
   *  （RECONCILED-* 审计帧先行于补跑——事件流/镜像账可检索归因）。colonchain（DEV-193）：
   *  boot 清扫腿（quarantineColonChainsOnBoot）复用同通道（boot 处置族单审计口，不另立
   *  平行钩子）。服务层无审计通道，回调注入同 executor/wake 腿装配模式（index.ts 接
   *  mgr.emitChainAudit）；缺席=仅报告行（测试/独立装配形态）。 */
  reconcileAudit?: (line: string) => void;
}

export class WakeupService {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** E1 频控位（v8-M1）：上次唤醒卡注入时刻（同目标 ≥gap 间隔——防注入面风暴） */
  private lastWakeInjectAt = 0;
  /** E4（v8-M2）频控位：注入时刻环（滑动窗计数＋runaway 连击链尾——同目标） */
  private wakeInjects: number[] = [];
  /** S4（v8-M3）P2-1（反方审查）：deriveGid 负缓存（rule id 集——本 boot 内推导
   *  miss 过的不再每拍重扫板）。安全性依据：组挂起期间板被 freezeBoard 焊死，
   *  新卡不可能出现——miss 在挂起窗内是恒态；内存态（重启清零＝一次性重扫可忍）。 */
  private gidMissCache = new Set<string>();

  constructor(private opts: WakeupServiceOptions) {}

  start(): void {
    if (this.timer) return;
    const ms = this.opts.checkMs ?? envMs("CCR_WAKEUP_CHECK_MS", 30_000);
    if (ms <= 0) return; // 0=显式关（P3-4：负数已回落缺省，不再误当「关」处理）
    this.quarantineColonChainsOnBoot(); // colonchain（DEV-193）：load 侧防线先行——':' 批名存量链清扫出局，防下方对账补跑腿 executor 以旧键重 arm 复活
    this.reconcileFiredOnBoot(); // F1（r-fix）：启动对账腿——常规 tick 轮开跑前补跑崩溃窗残骸（零残骸=零动作零噪声）
    this.timer = setInterval(() => void this.tick(), ms);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  arm(input: ArmWakeupInput): WakeupRule {
    const rules = loadWakeupRules(this.opts.dataDir);
    // F1 配套（r-fix）：同链去重闸——chainKey 在场且盘上已有同键 armed 规则→不重复建链，
    // 返回既有链头（REARM-DEDUPED 有声）。置顶于冻结/形状闸之前：对账补跑命中时链头
    // 已在位（哪怕组已冻结——链头冻结续存是真态，不该以 PAUSED 噪声误导「链断」）。
    if (input.chainKey) {
      // RR-2（wq-hygiene3）：比对侧同切片——存侧 newWakeupRule 帽 CHAIN_KEY_MAX，比对用
      // 原串则 >160 键永失配（同链双建）；两侧同帽后长键重 plan/对账补跑命中同链。
      const key = input.chainKey.slice(0, CHAIN_KEY_MAX);
      const dup = rules.find((r) => r.state === "armed" && r.chainKey === key);
      if (dup) {
        this.opts.report?.(`REARM-DEDUPED [${dup.id}] 同链计划已在位（chainKey=${key}）——不重复建链（启动对账补跑/重复 plan 的幂等位）`);
        return dup;
      }
    }
    // S4（v8-M3）：组冻结态拒 arm（边缘防御——核心闸是 tick 冻结跳过；阻断防
    // 「挂起期新设期望」即挂即冻的语义歧义）。探针缺席/无 gid＝fail-open 照常。
    if (input.gid && this.opts.groupStatus) {
      const gidKey = input.gid.trim().slice(0, 64);
      const gs = this.opts.groupStatus(gidKey);
      if (gs && isFrozenGroupStatus(gs.status)) {
        throw new Error(`组挂起中，恢复后再设期望（gid=${gidKey}）`);
      }
    }
    // v8-M3-S2：timer 与 triggerAfterMs 互斥（arm 面拒——at 本身即时刻，误配反压
    // 合法触发；防抖语义属 quota_recovered）。at 非有限数同拒（幽灵时刻规则空等）。
    if (input.predicate.kind === "timer") {
      if (input.triggerAfterMs !== undefined) throw new Error("timer 谓词与 triggerAfterMs 互斥（at 本身即时刻——误配反压合法触发）；防抖语义用 quota_recovered");
      if (!Number.isFinite(input.predicate.at)) throw new Error("timer.at 须为有限 epoch-ms 时刻");
    }
    if (input.predicate.kind === "quota_recovered" && (!Number.isFinite(input.predicate.maxPct) || input.predicate.maxPct < 0 || input.predicate.maxPct > 100)) {
      throw new Error("quota_recovered.maxPct 须为 0..100 数值");
    }
    const rule = newWakeupRule(input, (this.opts.now ?? Date.now)());
    rules.push(rule);
    saveWakeupRules(this.opts.dataDir, rules);
    this.opts.report?.(`ARMED [${rule.id}] ${rule.title}（${rule.predicate.kind}，${rule.expiresAt ? "expires " + new Date(rule.expiresAt).toISOString() : "无兜底窗"}）`);
    return rule;
  }

  list(): WakeupRule[] {
    return loadWakeupRules(this.opts.dataDir).filter((r) => r.state === "armed");
  }

  /** v8-M2 UI 期望账（列表序列化邻域纯新增，不动 list() 的 armed 语义——session-manager
   * cancel 边的 armed 集依赖该 filter）：全量含 fired/expired——「哪些在睡、等过什么」同屏
   * 对账需要终态留档可见（fire/expire 后规则留档 wakeup-rules.json，DEV-52 投达维度同返）。 */
  listAll(): WakeupRule[] {
    return loadWakeupRules(this.opts.dataDir);
  }

  cancel(id: string): boolean {
    const rules = loadWakeupRules(this.opts.dataDir);
    const hit = rules.find((r) => r.id === id && r.state === "armed");
    if (!hit) return false;
    hit.state = "expired";
    hit.firedAt = (this.opts.now ?? Date.now)();
    saveWakeupRules(this.opts.dataDir, rules);
    this.opts.report?.(`CANCELLED [${id}]`);
    return true;
  }

  // ---------- S4（v8-M3）：组挂起冻结面（park/revive 边挂点＋墙钟补偿） ----------

  /** 单规则解冻（墙钟补偿）：expiresAt 平移冻结时长（剩余等待不变——UI/API 剩余
   *  窗恢复真值）；frozenAccumMs 累计（triggerAfter 有效创建时刻用）；frozenAt
   *  清零。就地改（调用方负责 load/save 时序）。备案（S4 反方 P3-2/P3-3）：停机
   *  跨 revive 的解冻在重启后首拍发生，frozenMs 含停机段（过补偿——符合「以解冻
   *  观测时刻计」字面语义，且优于非冻结规则的停机照烧窗）；时钟回拨被 max(0,·)
   *  钳到零补偿（不产生负窗）。 */
  private thawRuleInPlace(rule: WakeupRule, now: number): void {
    const frozenMs = Math.max(0, now - (rule.frozenAt ?? now));
    if (rule.expiresAt !== undefined) rule.expiresAt += frozenMs;
    rule.frozenAccumMs = (rule.frozenAccumMs ?? 0) + frozenMs;
    rule.frozenAt = undefined;
  }

  /** 冻结指定组的 armed 规则（组状态转移边调用——projects.ts setGroupStatusInner
   *  freezeBoard 同跳；幂等）。无 gid 规则经 deriveGid 推导并回填组籍；frozenSince
   *  （组挂起时刻）早于规则创建时取 createdAt——冻结不先于存在。 */
  freezeRulesForGroup(gid: string, frozenSince?: number): number {
    const rules = loadWakeupRules(this.opts.dataDir);
    const now = (this.opts.now ?? Date.now)();
    let n = 0;
    for (const rule of rules) {
      if (rule.state !== "armed" || rule.frozenAt !== undefined) continue;
      let g = rule.gid;
      if (!g && this.opts.deriveGid) {
        g = this.opts.deriveGid(rule);
        if (g) rule.gid = g; // 推导回填（落盘——后续拍免重推导）
      }
      if (g !== gid) continue; // 跨组正交：只冻本组
      rule.frozenAt = Math.max(frozenSince ?? now, rule.createdAt);
      n++;
    }
    if (n > 0) {
      saveWakeupRules(this.opts.dataDir, rules);
      this.opts.report?.(`FROZEN ${n} 条期望规则随组 ${gid} 冻结（不评不 expire；恢复时墙钟补偿）`);
    }
    return n;
  }

  /** 解冻指定组的冻结规则（revive 边调用；幂等——无冻结规则零动作）。墙钟补偿见
   *  thawRuleInPlace。 */
  thawRulesForGroup(gid: string): number {
    const rules = loadWakeupRules(this.opts.dataDir);
    const now = (this.opts.now ?? Date.now)();
    let n = 0;
    for (const rule of rules) {
      if (rule.state !== "armed" || rule.frozenAt === undefined) continue;
      if (rule.gid !== gid) continue; // 跨组正交：只解本组
      this.thawRuleInPlace(rule, now);
      n++;
    }
    if (n > 0) {
      saveWakeupRules(this.opts.dataDir, rules);
      this.opts.report?.(`THAWED ${n} 条期望规则随组 ${gid} 解冻（expiresAt 已平移冻结时长——剩余等待不变）`);
    }
    return n;
  }

  /** 单轮评估（幂等可直调——测试/演练用）。串行锁防重入（周期拍与手动 tick 撞车）。
   *
   * P2-1（DEV-51）：状态变更先落盘再外发。评估段零 await（整段同步执行），
   * 终态+checks 一次落盘后才进外发段——push 的 await 窗口内 arm()/cancel()（HTTP
   * 同步路径 load→改→save）读到与写回的都是已含本拍终态的新表，不存在被 tick
   * 陈旧快照整表覆盖的窗口（逐分支「落盘→push」也不行：多规则连发时后一分支
   * 的 save 仍会抹掉前一 push 窗内 arm 的新规则——所以外发整体后置）。
   *
   * DEV-52 必达段：外发消费投达回执（fired≠投达）——未达规则次拍起重发至投达
   * /必达窗尽；投达落账的 save 采用「重读表→按 id 合并→写回」（reload-merge），
   * 不复用评估段的内存数组，外发窗内并发 arm()/cancel() 的写不被抹（P2-1 同型
   * 竞争面的续防）。cancel 的规则（firedReason=undefined）无外发语义，永不重发。 */
  async tick(): Promise<{ fired: number; expired: number; delivered: number; gaveUp: number }> {
    if (this.running) return { fired: 0, expired: 0, delivered: 0, gaveUp: 0 };
    this.running = true;
    let fired = 0;
    let expired = 0;
    let delivered = 0;
    let gaveUp = 0;
    try {
      const now = (this.opts.now ?? Date.now)();
      const retryMs = this.opts.retryMs ?? envMs("CCR_WAKEUP_RETRY_MS", 86_400_000);
      const rules = loadWakeupRules(this.opts.dataDir);
      let dirty = false;
      let facts: WakeupFacts | null = null;
      const outbound: Array<{ id: string; title: string; body: string; level?: string; wake?: WakeTarget }> = [];
      const wakeFired: WakeupRule[] = []; // E1：本拍 predicate-fire 且 wake=pm/both 的规则（聚合注入腿）
      const actionFired: WakeupRule[] = []; // v8-M3-S2：本拍 predicate-fire 且带 action 的规则（executor 放行腿）
      // ---- S4（v8-M3）冻结重验（幂等对账——重启窗/漏钩兜底）：按组状态（projects.json
      // SSOT）校每条 armed 规则的冻结位：组非 active→补冻结（frozenAt 取组挂起时刻
      // 与规则创建时刻较大者——冻结不先于存在）；组 active→解冻＋墙钟补偿（revive 边
      // 漏钩/relay 停机跨挂起-恢复窗在此闭环）。无 gid 且推导不出→不冻（fail-open）。
      // 本段纯同步（零 await），与评估段同落盘时序（P2-1 口径）。----
      if (this.opts.groupStatus) {
        for (const rule of rules) {
          if (rule.state !== "armed") continue;
          let g = rule.gid;
          if (!g && this.opts.deriveGid && !this.gidMissCache.has(rule.id)) {
            // P2-1：miss 负缓存——board_entry_status 的推导要扫全量板（listBoards），
            // 永久 miss 形态（题名子串锚/卡已删）每拍重扫是 CPU 慢烧（W-PERF 前科同型）
            g = this.opts.deriveGid(rule);
            if (g) { rule.gid = g; dirty = true; } // 推导回填（落盘——后续拍免重推导）
            else this.gidMissCache.add(rule.id);
          }
          if (!g) continue;
          const gs = this.opts.groupStatus(g);
          if (!gs) continue; // 组不可知（已删档？）→ 不动（保守——冻结规则保持冻结）
          if (isFrozenGroupStatus(gs.status)) {
            if (rule.frozenAt === undefined) {
              rule.frozenAt = Math.max(gs.frozenSince ?? now, rule.createdAt);
              dirty = true;
              this.opts.report?.(`FROZEN [${rule.id}] 组 ${g} 非 active——重验补冻结（挂起组期望不烧窗）`);
            }
          } else if (rule.frozenAt !== undefined) {
            this.thawRuleInPlace(rule, now);
            dirty = true;
            this.opts.report?.(`THAWED [${rule.id}] 组 ${g} 已恢复——解冻＋墙钟补偿（剩余等待不变）`);
          }
        }
      }
      for (const rule of rules) {
        if (rule.state !== "armed") continue;
        if (rule.frozenAt !== undefined) continue; // S4：冻结规则不评不 checks 不 expire（不评即不 fire——抑制腿天然不需要）
        if (facts === null) facts = this.opts.facts();
        rule.checks = (rule.checks ?? 0) + 1;
        dirty = true;
        const out = evaluateWakeup(rule, facts, now);
        if (out.action === "fire") {
          rule.state = "fired";
          rule.firedAt = now;
          rule.firedReason = "predicate";
          fired++;
          this.opts.report?.(`FIRED [${rule.id}] ${rule.title}`);
          outbound.push({ id: rule.id, wake: rule.wake, ...outboundOf(rule) });
          if (rule.wake === "pm" || rule.wake === "both") wakeFired.push(rule);
          if (rule.action) actionFired.push(rule);
        } else if (out.action === "expire") {
          rule.state = "expired";
          rule.firedAt = now;
          rule.firedReason = "expired";
          expired++;
          // 兜底触达：过期≠静默死——到期仍发一条（低级别），等的人知道等完了
          this.opts.report?.(`EXPIRED [${rule.id}] ${rule.title}（事实未成立，兜底触达）`);
          outbound.push({ id: rule.id, wake: rule.wake, ...outboundOf(rule) }); // expire 不进注入腿（§3.1 M4：过期满兜底走手机）
        }
      }
      // 必达扫描：终态未投达且未放弃的规则——窗内按退避梯重发（E4 v8-M2 DEV-52
      // 收编：原「每拍重发」全靠桥侧限流节流，改客户端退避——attempts 驱动档位，
      // lastPushAt 为计时锚），窗外补记放弃（跨重启/长停机窗的规则也能落到终局
      // 报告行，不静默）。本拍新 fire 的已在 outbound（fresh 排除）。
      const backoffLadder = this.opts.retryBackoffMs ?? [60_000, 300_000, 900_000, 1_800_000, 3_600_000];
      const fresh = new Set(outbound.map((o) => o.id));
      const gaveUpIds = new Set<string>();
      for (const rule of rules) {
        if (rule.state === "armed" || rule.firedReason === undefined) continue;
        if (rule.deliveredAt !== undefined || rule.deliveryGaveUpAt !== undefined) continue;
        if (fresh.has(rule.id)) continue;
        if (rule.firedAt !== undefined && now < rule.firedAt + retryMs) {
          // E4 退避档位：第 1 次失败后等梯[0]（1min），第 2 次后梯[1]（5min）……超出末档恒末档
          const idx = Math.min(Math.max((rule.deliveryAttempts ?? 1) - 1, 0), backoffLadder.length - 1);
          const step = backoffLadder[idx]!;
          if (now >= (rule.lastPushAt ?? rule.firedAt) + step) {
            outbound.push({ id: rule.id, ...outboundOf(rule) }); // 退避满档才重发（档内静默跳过——不推不发不记）
          }
        } else {
          gaveUpIds.add(rule.id);
        }
      }
      if (dirty) saveWakeupRules(this.opts.dataDir, rules);
      // ---- v8-M3-S2：executor 放行腿——fire 且带 action 的规则在终态落盘后执行动作
      //（P2-1 先落盘再外发：执行器属外发段动作，crash 在执行器内不丢 fired 态；重 arm
      // 由执行器闭包负责）。异常 catch 进 report 不炸 tick（腿缺席=零动作——纯谓词规则
      // 行为不变）。E4 三闸不辖本腿（只辖 wake=pm/both 注入腿——块零改动铁律）。
      // F1（r-fix，t-841671fc）：执行后 markActionDone 落标记（finally——attempted 即
      // 终态）；save 落盘后 executor 未跑完的崩溃残骸由启动对账腿接管（见
      // reconcileFiredOnBoot——armed 态照旧 EXPIRED 兜底，不进对账）。----
      for (const rule of actionFired) {
        if (!this.opts.executor) break;
        try {
          this.opts.executor(rule);
        } catch (e) {
          // F7（r-fix，C P3）：旧文案宣称「重 arm 由兜底窗/expired 兜底语义接管」不实——
          // EXPIRED 兜底只辖 armed 态，fired 规则无任何接管。实际行为（本批起）＝动作腿
          // 失败不回滚不重试（attempted 即终态，markActionDone 照记）；链续期看执行器内
          // 重 arm 腿自身成败（失败=EXECUTOR-PAUSED 有声，链断即计划亡不静默）；进程崩溃
          // 的未跑完残骸由启动对账腿补跑（F1）。
          this.opts.report?.(`EXECUTOR-FAILED [${rule.id}] ${rule.title}: ${e instanceof Error ? e.message : String(e)}（规则已 fired 落盘——动作腿失败不回滚不重试，attempted 即终态；链续期看执行器内重 arm 腿成败（PAUSED 有声）；崩溃残骸由启动对账腿接管）`);
        } finally {
          this.markActionDone(rule.id, now);
        }
      }
      // ---- E1 wake-session 注入腿（v8-M1）：本拍 fire 的 wake=pm/both 规则聚合一次注入
      // Leader（同窗多事实 digest 合并）；频控=同目标 ≥wakeGapMs（默认 60s——通知面频控
      // 扩到注入面）。注入成功的 pm 规则从手机 outbound 摘除（注入腿替代手机腿）；
      // 注入失败/回调缺席/频控并窗保留手机外发（触达降级不静默，双投先到先投）。
      // P1-1（r2 审查返修）：并窗≠投达。原实现把并窗 pm 规则记投达（摘手机腿＋闭合
      // deliveredAt）→ 事实既没进 Leader 会话也没进手机——静默丢失且账面记已投达；
      // 「digest 下次唤醒重推导」辩护不成立（leader-duty 候选仅 receipt/dispatch/todo/
      // stale_doing/worker_done 五类，board submitted 等事实不在重推导面）。修法=并窗
      // 视为本拍注入未发生，pm 规则回落手机腿必达兜底（同注入失败路径——「失败回落
      // 手机兜底」既有语义；桥侧限流天然节流，必达重试保证终达，窗尽转 PUSH-GAVEUP
      // 报告行——降级不静默）。 ----
      const wakeDelivered = new Set<string>();
      if (wakeFired.length > 0) {
        // ---- E4（v8-M2）防风暴两闸（设计 §4.2：频控＋runaway，超限转 W5——注入挂起、
        // pm 档回落手机腿必达，不删规则不丢触达账）。闸序：rate/runaway（窗级）→ gap
        // （M1 的 60s 突发闸）→ 注入。窗滑动自然恢复（验收：恢复行为）。----
        const rateWindow = this.opts.wakeRateWindowMs ?? envMs("CCR_WAKEUP_RATE_WINDOW_MS", 3_600_000);
        const rateMax = this.opts.wakeRateMax ?? envCount("CCR_WAKEUP_WAKE_RATE_MAX", 6);
        const runawayMax = this.opts.wakeRunawayMax ?? envCount("CCR_WAKEUP_RUNAWAY_MAX", 3);
        const runawayGap = this.opts.wakeRunawayGapMs ?? envMs("CCR_WAKEUP_RUNAWAY_GAP_MS", 600_000);
        this.wakeInjects = this.wakeInjects.filter((t) => now - t < rateWindow);
        let chain = this.wakeInjects.length > 0 ? 1 : 0; // 尾起连击链长（相邻间隔 ≤runawayGap）
        for (let i = this.wakeInjects.length - 2; i >= 0; i--) {
          if (this.wakeInjects[i + 1]! - this.wakeInjects[i]! <= runawayGap) chain++;
          else break;
        }
        const gap = this.opts.wakeGapMs ?? envMs("CCR_WAKEUP_WAKE_GAP_MS", 60_000);
        if (rateMax <= 0 || this.wakeInjects.length >= rateMax) {
          this.opts.report?.(`WAKE-RATE-LIMITED ${wakeFired.length} 条规则命中事实但注入挂起（同目标 ${Math.round(rateWindow / 60_000)}min 窗内已注入 ${this.wakeInjects.length}/${rateMax} 达上限）——E4 转 W5：pm 档回落手机腿必达（不删规则），窗滑出自然恢复`);
        } else if (this.wakeInjects.length > 0 && chain >= runawayMax) {
          this.opts.report?.(`WAKE-RUNAWAY-PAUSED ${wakeFired.length} 条规则命中事实但注入暂停（相邻 ≤${Math.round(runawayGap / 60_000)}min 连击 ${chain}/${runawayMax}——multica 三连暂停对齐）——E4 转 W5：pm 档回落手机腿必达（不删规则），连击链滑出窗自然恢复`);
        } else if (now - this.lastWakeInjectAt < gap) {
          this.opts.report?.(`WAKE-THROTTLED ${wakeFired.length} 条规则并窗（目标 ${Math.round(gap / 1000)}s 内已注入，不二次叫醒）——pm 档回落手机腿必达兜底（并窗≠投达）`);
        } else if (!this.opts.wake) {
          this.opts.report?.(`WAKE-NOLEG ${wakeFired.length} 条 pm/both 规则 fire 但注入腿缺席（回调未装配）——手机腿兜底`);
        } else {
          const batch: WakeBatchItem[] = wakeFired.map((r) => ({
            id: r.id, title: r.title, body: r.body,
            // E2（v8-M2）：taskRef 旁注对 entryId 规则同款补齐（可观测性不降级——entryId
            // 优先，textIncludes 兜底——旧规则旁注不变）
            ...(r.predicate.kind === "board_entry_status" && (r.predicate.entryId || r.predicate.textIncludes) ? { taskRef: r.predicate.entryId ?? r.predicate.textIncludes! } : {}),
            // v8-M3-S3：pr_checks 规则带 dispatchId（定向唤醒锚）＋expect 旁注（r-fix
            // C-3.5：merged 恒走 PM 收割面）＋taskRef 旁注（dispatchId 优先，prUrl 兜底）
            ...(r.predicate.kind === "pr_checks" ? { taskRef: r.predicate.dispatchId ?? r.predicate.prUrl, expect: r.predicate.expect, ...(r.predicate.dispatchId ? { dispatchId: r.predicate.dispatchId } : {}) } : {}),
            ...(r.createdBy ? { createdBy: r.createdBy } : {}),
          }));
          try {
            this.opts.wake(batch);
            this.lastWakeInjectAt = now;
            this.wakeInjects.push(now); // E4：入窗记账（rate 计数＋runaway 连击链）
            for (const r of wakeFired) if (r.wake === "pm") wakeDelivered.add(r.id);
            this.opts.report?.(`WAKE-INJECTED ${batch.length} 条规则聚合注入 Leader（${batch.map((b) => `[${b.id}] ${b.title}`).join("；").slice(0, 200)}）`);
          } catch (e) {
            this.opts.report?.(`WAKE-INJECT-FAILED ${batch.length} 条规则注入失败（${e instanceof Error ? e.message : String(e)}）——手机腿回落兜底`);
          }
        }
      }
      const phoneOutbound = outbound.filter((m) => !(m.wake === "pm" && wakeDelivered.has(m.id)));
      // ---- 外发段：逐条投递并消费投达回执 ----
      const results: Array<{ id: string; outcome: WakeupPushOutcome }> = [];
      for (const m of phoneOutbound) {
        let outcome: WakeupPushOutcome;
        try {
          outcome = await this.opts.push(m.title, m.body, m.level);
        } catch (e) {
          outcome = { delivered: false, error: e instanceof Error ? e.message : String(e) };
        }
        results.push({ id: m.id, outcome });
      }
      if (results.length > 0 || gaveUpIds.size > 0 || wakeDelivered.size > 0) {
        // reload-merge：以盘上最新表为底合并投达态（P2-1 续防——不复用评估段数组）
        const cur = loadWakeupRules(this.opts.dataDir);
        let ddirty = false;
        const apply = (id: string, fn: (rule: WakeupRule) => void) => {
          const rule = cur.find((r) => r.id === id);
          if (!rule) return; // 外发窗内被外部移除（当前无删除口，防御性跳过）
          fn(rule);
          ddirty = true;
        };
        // E1（v8-M1）：注入腿真注入成功的 pm 规则闭合必达位（会话面投达——不落
        // deliveryAttempts：那是手机外发尝试的观测位，注入腿无尝试语义。P1-1 后
        // 并窗路径不再进本集：并窗≠投达，手机腿必达兜底）
        for (const id of wakeDelivered) {
          apply(id, (rule) => {
            rule.deliveredAt = now;
            rule.lastPushError = undefined;
            delivered++;
            this.opts.report?.(`WAKE-DELIVERED [${id}] 注入腿投达——必达位闭合（会话面，pm 档规则）`);
          });
        }
        for (const { id, outcome } of results) {
          apply(id, (rule) => {
            rule.deliveryAttempts = (rule.deliveryAttempts ?? 0) + 1;
            rule.lastPushAt = now; // E4：退避梯计时锚（投达即闭合不再重发——锚只为未达续用）
            if (outcome.delivered) {
              rule.deliveredAt = now;
              rule.lastPushError = undefined;
              delivered++;
              this.opts.report?.(`PUSH-DELIVERED [${id}] 投达（第 ${rule.deliveryAttempts} 次尝试）——必达位闭合`);
            } else {
              rule.lastPushError = (outcome.error ?? "unknown").slice(0, 120);
              const exhausted = outcome.permanent || (rule.firedAt !== undefined && now >= rule.firedAt + retryMs);
              if (exhausted) {
                rule.deliveryGaveUpAt = now;
                gaveUp++;
                this.opts.report?.(`PUSH-GAVEUP [${id}] ${outcome.permanent ? "外发通道缺席" : "必达窗耗尽"}（${rule.deliveryAttempts} 次尝试，err：${rule.lastPushError}）——触达降级不静默，规则留档`);
              } else if (rule.deliveryAttempts === 1) {
                this.opts.report?.(`PUSH-PENDING [${id}] 外发未达（err：${rule.lastPushError}）——必达重试中`);
              }
            }
          });
        }
        for (const id of gaveUpIds) {
          apply(id, (rule) => {
            rule.deliveryGaveUpAt = now;
            gaveUp++;
            this.opts.report?.(`PUSH-GAVEUP [${id}] 必达窗耗尽（${rule.deliveryAttempts ?? 0} 次尝试，err：${rule.lastPushError ?? "无"}）——触达降级不静默，规则留档`);
          });
        }
        if (ddirty) saveWakeupRules(this.opts.dataDir, cur);
      }
    } finally {
      this.running = false;
    }
    return { fired, expired, delivered, gaveUp };
  }

  /** F1（r-fix）：动作腿完成标记——reload-merge 落盘（外发/重 arm 窗内并发 arm 的写
   *  不被抹，P2-1 同型竞争面续防）。attempted 即终态：executor 抛错也记（补跑只辖
   *  「未跑」不辖「跑了但失败」——失败语义同 tick：有声报告不回滚不重试）。标记失败
   *  尽力而为：代价=下次启动对账多补跑一轮（releasePlanQueue 幂等＋chainKey 去重使
   *  补跑安全）。 */
  private markActionDone(id: string, now: number): void {
    try {
      const cur = loadWakeupRules(this.opts.dataDir);
      const hit = cur.find((r) => r.id === id);
      if (!hit || hit.actionDoneAt !== undefined || hit.action === undefined) return;
      hit.actionDoneAt = now;
      saveWakeupRules(this.opts.dataDir, cur);
    } catch { /* 尽力而为——见头注 */ }
  }

  /** F1（r-fix，C P2）：启动对账腿——崩溃窗兜底接管。P2-1 序把「fire 态落盘后、
   *  executor 前」的崩溃窗压到微秒级，但 executor 执行中（releasePlanQueue 长段）的
   *  崩溃窗是秒级；relay 热重启是常态操作（夜间放行窗恰是高撞率时段），重启后无对账
   *  ＝计划无声亡（C 演练 B 实锤：零接管零痕迹）。本腿在服务启动、常规 tick 轮开跑前
   *  扫盘：`fired 且 firedReason=predicate 且带 action 且 actionDoneAt 未记`＝残骸
   *  （executor 未跑完的崩溃残骸）→ 补跑 executor 一轮（releasePlanQueue 幂等＋
   *  chainKey 去重防「arm 后标记前」窗重放双投；审计帧 RECONCILED-* 先行于补跑＋
   *  报告行留痕＝对账有声），补跑后按 executor 正常终态走（标记落盘——幂等一次，
   *  不跨重启循环重放）。`armed` 态照旧走 EXPIRED 兜底不动（F1 只辖 fired 残骸）。
   *  返回补跑规则清单（空/无执行器=零动作零噪声；幂等可直调——测试/演练用）。 */
  reconcileFiredOnBoot(): WakeupRule[] {
    const debris = loadWakeupRules(this.opts.dataDir).filter(
      (r) => r.state === "fired" && r.firedReason === "predicate" && r.action !== undefined && r.actionDoneAt === undefined,
    );
    if (debris.length === 0 || !this.opts.executor) return debris;
    const now = (this.opts.now ?? Date.now)();
    this.opts.report?.(`RECONCILED-START ${debris.length} 条 fired 残骸规则启动对账（崩溃窗=fire 落盘后 executor 未跑完；补跑 executor 一轮——releasePlanQueue 幂等＋chainKey 去重防双投）`);
    this.opts.reconcileAudit?.(`boot-reconcile ${debris.length} 条残骸补跑（${debris.map((r) => r.id).join(",")}）`);
    for (const rule of debris) {
      this.opts.reconcileAudit?.(`rule=${rule.id} 补跑 executor（${rule.predicate.kind}→${rule.action?.kind ?? "?"}${rule.action?.batch ? ` batch=${rule.action.batch}` : ""}）`);
      try {
        this.opts.executor(rule);
        this.opts.report?.(`RECONCILED-EXECUTOR [${rule.id}] ${rule.title}: 补跑完成（executor 正常终态——标记落盘）`);
      } catch (e) {
        this.opts.report?.(`RECONCILED-EXECUTOR-FAILED [${rule.id}] ${rule.title}: ${e instanceof Error ? e.message : String(e)}（补跑失败不回滚不重试——attempted 即终态，同 tick 内语义）`);
      } finally {
        this.markActionDone(rule.id, now);
      }
    }
    return debris;
  }

  /** colonchain（DEV-193，DEV-189 P3-1 残余）：load 侧防线——启动扫盘处置 plan-cron 键
   *  批名含 ':' 的存量链（charset 闸 DEV-183 只断新生成；闸前 arm 的 ':' 链在计划存续期
   *  存活——cron 形 fire 后重 arm 透传旧键续链，期间①前缀批名 plan 命中 sib 假并链
   *  （RR-1 同级危害）②自身照窗放行）。处置取舍（回执披露）：**清扫重建**（去 ':' 重 arm）
   *  不取——重建键的批名与 plan-queue 项的 batch 失配＝活链放空批（穿活衣的静默死计划），
   *  且须跨域改写 plan-queue.json 批名（爆炸半径大）；**纯拒载**（loadWakeupRules 过滤）
   *  不取——全部写口（arm/tick/freeze/markActionDone）都是 load→改→save 整表回写，被滤
   *  行随任意一次 save 从盘上静默消失（无终态无留档的数据丢失），且 listAll 期望账不可
   *  见、cancel 不可达。取**清扫出局**：cancel 签名终态（state=expired＋firedAt 落时刻、
   *  firedReason 缺席=无外发必达扫描跳过永不重发——与 cancel() 撤销语义同签名），行留档
   *  listAll 可见可归因；具名告警（报告行＋审计帧）指认修复动作=org queue plan --batch
   *  <去冒号批名> 重建。辖两态：**armed**（活链——终态后 tick 不再评估即不再 fire/重 arm，
   *  svc.list() armed 面摘除=sib 比对恢复真同批）＋**fired 残骸**（reconcileFiredOnBoot
   *  同形判据——先于对账清扫防补跑腿 executor 以旧键重 arm 复活 ':' 链，故 start() 序=
   *  本腿先行）。terminal 行（fired 已记 actionDoneAt／expired）不辖——惰性留档零扰动
   *  （其 fire 窗内可能已重 arm 的后继 armed 链由本腿 armed 面统一清扫）。幂等可直调
   *  （测试/演练用）；零命中=零动作零噪声。返回清扫清单。 */
  quarantineColonChainsOnBoot(): WakeupRule[] {
    const rules = loadWakeupRules(this.opts.dataDir);
    const hits = rules.filter((r) => {
      if (!r.chainKey || planCronChainBatchDefect(r.chainKey) === undefined) return false;
      return r.state === "armed"
        || (r.state === "fired" && r.firedReason === "predicate" && r.action !== undefined && r.actionDoneAt === undefined);
    });
    if (hits.length === 0) return hits;
    const now = (this.opts.now ?? Date.now)();
    for (const r of hits) {
      r.state = "expired";
      r.firedAt = now;
      r.firedReason = undefined; // cancel 签名（残骸形原 firedReason=predicate——清位防必达扫描把清扫当 fire 外发）
    }
    saveWakeupRules(this.opts.dataDir, rules);
    const named = hits.map((r) => `[${r.id}] chainKey=${r.chainKey}`).join("；");
    this.opts.report?.(`QUARANTINED-COLONCHAIN ${hits.length} 条 plan-cron ':' 批名存量链清扫出局（${named}）——tick 不再评估＝链亡不重 arm、sib 前缀比对恢复真同批；修复=org queue plan --batch <去冒号批名> 重建计划（':' 批名使同批前缀比对跨批误报——DEV-183 闸前遗留）`);
    this.opts.reconcileAudit?.(`boot-quarantine ${hits.length} 条 ':' 批名存量链拒载（${hits.map((r) => r.id).join(",")}）——cancel 签名终态留档；修复=去冒号批名重新 org queue plan`);
    return hits;
  }
}

// ---------- v8-M3-S2 r-fix（t-841671fc）：executor 放行腿编排单源 ----------
// 原 index.ts executor 闭包内联体抽此（行为三分支不变＋F2 三刀落位）：index.ts 装配消费
// （mkPlanExecutor 薄接线），测试/演练直驱真实现——收口复刻漂移面（B P3-1 证据口径）。
// 序：①窗闸（窗外不 release——revive 补火/时钟漂移场景防白天放行；拒放行不 return 续走
// 重 arm＝A-② 裁定合规口径）②releasePlanQueue（编排单点——org CLI case 同链）③重 arm
// （cron→nextRunAt 投影下一窗 timer，计划存续=活规则链；quota 一次性→批未空同形续期/
// 批空退役；timer 无 cron＝one-shot 终态退场——F2a）。arm 失败（如 S4 冻结组拒收）catch
// 进报告「计划暂停」——链断即计划亡（有声不静默），恢复=重新 org queue plan。
export interface PlanExecutorDeps {
  /** 放行编排单点（session-manager releasePlanQueue——HTTP/CLI/executor 三入口同链） */
  releasePlanQueue: (opts: { batch?: string }) => { ok: boolean; data?: unknown; error?: string };
  /** 批次存活判据（quota 退役用——装配处注入 loadPlanQueue 切片） */
  batchAlive: (batch?: string) => boolean;
  /** 报告单口（wakeup-report.md 追加行） */
  report: (line: string) => void;
  /** 重 arm 目标服务（装配处滞后绑定——svc 构造中自引用，执行期才解引用） */
  svc: () => WakeupService;
}

export function mkPlanExecutor(deps: PlanExecutorDeps): (rule: WakeupRule) => void {
  return (rule) => {
    const act = rule.action!;
    const now = Date.now();
    // ①窗闸（裁量注记：拒放行不 return——继续走重 arm 腿，否则窗外 fire=计划猝死，
    // 与「计划存续=活规则链」矛盾；cron 的下一窗天然落窗内（cron 本身即窗），quota
    // 同形重 arm 后由谓词窗挡到窗内再 fire——窗外拒放行链不亡，自愈到下一窗）。
    let skippedByWindow = false;
    if (act.window) {
      const h = new Date(now).getHours();
      const inWin = act.window.fromHour <= act.window.toHour
        ? (h >= act.window.fromHour && h < act.window.toHour)
        : (h >= act.window.fromHour || h < act.window.toHour);
      if (!inWin) {
        skippedByWindow = true;
        deps.report(`EXECUTOR-SKIPPED [${rule.id}] ${rule.title}: 窗口已过（本地 ${h} 时不在 ${act.window.fromHour}-${act.window.toHour}）——未放行（revive 补火/时钟漂移场景防白天放行；计划链续期到下一窗）`);
      }
    }
    if (!skippedByWindow) {
      const r = deps.releasePlanQueue(act.batch ? { batch: act.batch } : {});
      const rd = r.ok ? (r.data as { released?: number; failed?: number; skipped?: number } | undefined) : undefined;
      // F12（wq-hygiene3）：失败括注收紧——本分支前提是窗闸已过（!skippedByWindow），
      // r.error 是 releasePlanQueue 自身失败（如队列回写落盘失败），旧括注「窗闸防白天
      // 放行」把失败语境错安到窗闸上误导排障；改陈链去向指针（REARMED/ONESHOT/RETIRED
      // 行在其后必然发声——cron 续链/one-shot 退场/quota 退役三分支全覆盖）。
      // plan-gate（DEV-176，#280 互审 P3-1）：补列第四去向 EXECUTOR-PAUSED——cron 形重 arm
      // 失败路径（非必然行，arm 抛错才发声；三分支是必然发声、四分支是可能去向全集）。
      deps.report(`EXECUTED [${rule.id}] ${rule.title}: releasePlanQueue ${r.ok ? `released=${rd?.released ?? 0} failed=${rd?.failed ?? 0} skipped=${rd?.skipped ?? 0}${act.batch ? `（batch=${act.batch}）` : ""}` : `失败——${r.error}（本窗不重试；链去向见后续 REARMED/ONESHOT/RETIRED/EXECUTOR-PAUSED 行）`}`);
    }
    if (act.cron) {
      try {
        const at = nextRunAt(act.cron, now);
        // 宽限沿用 fired 规则的 (expiresAt − at)（首 arm 由 plan 命令填；钳 1h..24h 防
        // 陈旧规则/手改文件带出离谱窗）
        const graceMs = rule.predicate.kind === "timer" && rule.expiresAt !== undefined
          ? Math.min(Math.max(rule.expiresAt - rule.predicate.at, 3_600_000), 24 * 3_600_000)
          : 2 * 3_600_000;
        deps.svc().arm({
          predicate: { kind: "timer", at },
          action: { kind: "queue-release", ...(act.batch ? { batch: act.batch } : {}), cron: act.cron, ...(act.window ? { window: act.window } : {}) },
          expiresAt: at + graceMs,
          ...(rule.chainKey ? { chainKey: rule.chainKey } : {}), // F1 配套：链键透传——arm 面同键去重（对账补跑幂等位）
          ...(rule.gid ? { gid: rule.gid } : {}),
          title: rule.title, body: rule.body, createdBy: rule.createdBy,
        });
        deps.report(`REARMED [${rule.id}] → 下一窗 ${new Date(at).toLocaleString("zh-CN", { hour12: false })}（cron ${act.cron}——计划存续=活规则链）`);
      } catch (e) {
        deps.report(`EXECUTOR-PAUSED [${rule.id}] 计划暂停：重 arm 失败（${e instanceof Error ? e.message : String(e)}）——规则链断即计划亡（有声不静默）；恢复=重新 org queue plan`);
      }
    } else if (rule.predicate.kind === "timer") {
      // F2a（r-fix，C P2）：timer 形无 cron＝one-shot 终态退场。timer 谓词 now>=at 恒真，
      // 旧版落 quota 同形重 arm 腿＝无上界每拍循环（30s 粒度 fire/报告/规则重写/审计帧
      // 每拍一发，armed 尾持久化跨重启存续——C 演练 A：3 tick 3 fire）。重复语义只属
      // cron（编排属性）；one-shot 放行即止，有声退场不静默。
      deps.report(`EXECUTOR-ONESHOT [${rule.id}] ${rule.title}: timer 无 cron＝one-shot 终态退场（不重 arm——timer 谓词恒真，重 arm=每拍重放风暴）`);
    } else {
      // quota 一次性：批未空才重 arm 同形（triggerAfterMs 续用防抖）；批空=退役
      if (deps.batchAlive(act.batch)) {
        try {
          // F2c（r-fix，B P2-1 同族）：action.window 并入重 arm 谓词——原谓词无窗且执行器
          // 窗在场时挂窗（窗外谓词 false→不 fire→EXECUTOR-SKIPPED/手机推送每拍循环面消）；
          // 原谓词有窗保留原窗（双层保证其一已在场）。
          const p = rule.predicate;
          let rearmPredicate: WakeupPredicate = p;
          let winMerged = false;
          if (p.kind === "quota_recovered" && !p.window && act.window) {
            rearmPredicate = { ...p, window: act.window };
            winMerged = true;
          }
          // F2b（r-fix，C P2-A2）：quota 重 arm 防抖下钳——triggerAfterMs 缺席/≤0（HTTP 面
          // 可省/显式零）钳到 PLAN_FLAP_DEFAULT_MS（与 plan 命令层 --flap-ms 缺省同源常量
          // ——单常量不两处魔数）：堵「无 flap＝每拍 fire」构造面。
          const flap = rule.triggerAfterMs !== undefined && rule.triggerAfterMs > 0 ? rule.triggerAfterMs : PLAN_FLAP_DEFAULT_MS;
          deps.svc().arm({
            predicate: rearmPredicate,
            action: { kind: "queue-release", ...(act.batch ? { batch: act.batch } : {}), ...(act.window ? { window: act.window } : {}) },
            triggerAfterMs: flap,
            expiresAt: now + 7 * 24 * 3_600_000,
            ...(rule.chainKey ? { chainKey: rule.chainKey } : {}), // F1 配套：链键透传（同上）
            ...(rule.gid ? { gid: rule.gid } : {}),
            title: rule.title, body: rule.body, createdBy: rule.createdBy,
          });
          deps.report(`REARMED [${rule.id}] quota 同形重 arm（批 ${act.batch ?? "*"} 未空——额度计划续期，7d 兜底窗重置；防抖 ${Math.round(flap / 60_000)}min${winMerged ? "＋执行器窗并入谓词" : ""}）`);
        } catch (e) {
          deps.report(`EXECUTOR-PAUSED [${rule.id}] 计划暂停：重 arm 失败（${e instanceof Error ? e.message : String(e)}）`);
        }
      } else {
        deps.report(`EXECUTOR-RETIRED [${rule.id}] 额度计划退役（批 ${act.batch ?? "*"} 已空——不再重 arm）`);
      }
    }
  };
}

// ---------- v8-M1 E3 期望联动参数推导（纯函数——session-manager dispatchWorker 建卡成功边消费） ----------
// 设计 §3.1 M3：arm-on-dispatch——谓词 board_entry_status{status:"submitted",
// entryId: 卡id}（v8-M2 E2 切换：M1 期 textIncludes 弱锚（零谓词扩展）→ entry_id
// 精确键，textIncludes 从期望规则绝迹）；expiresInMs=预计工期×K（K=3 对齐
// patrol-escalate 时敏余量口径）；triggerAfterMs=最小工期（防「创建即满足」自反
// ——DEV-43 字段语义）。status 取 "submitted"＝交付边（claimed→submitted 是
// 「worker 干完了」的板面信号；直接翻 done 的形态由收口边 cancel 闭环＋expires
// 兜底覆盖）。随手办/无 gid 不进本面（期望账只覆盖 leader 派单）。
export const EXPECT_RULE_CREATED_BY = "v8-expectation";

export function expectationArmParams(
  taskRef: string,
  opts: { dispatchId: string; workerSid: string; title?: string; baseMs?: number; minMs?: number; gid?: string },
  _now: number = Date.now(),
): ArmWakeupInput {
  const baseMs = opts.baseMs ?? envMs("CCR_EXPECT_BASE_MS", 90 * 60_000); // 预计工期：缺省 90min（worker 批常态）。P3-4：显式 0 按意图=零预计窗（立即兜底）
  const minMs = opts.minMs ?? envMs("CCR_EXPECT_MIN_MS", 5 * 60_000); // 最小工期：缺省 5min（防创建即满足）。P3-4：显式 0 按意图=无自反防护窗
  const k = 3; // K=3 口径（设计 §3.1 M3）
  const t = (opts.title ?? "").slice(0, 40);
  return {
    // E2（v8-M2）：entryId 精确键（taskRef 入参=建卡边实际落板卡 id——M1 r2 P2-3 起
    // 锚已收敛实卡 id，与 task_ref 四处同键不变，仅匹配方式子串→等值）
    predicate: { kind: "board_entry_status", status: "submitted", entryId: taskRef.slice(0, 64) },
    title: `期望卡 ${taskRef} 回报窗${t ? `（${t}）` : ""}`.slice(0, 120),
    body: `派单 ${opts.dispatchId.slice(0, 8)} 已派发（worker ${opts.workerSid.slice(0, 8)}）——板卡 submitted 即回报到达；预计工期 ${Math.round(baseMs / 60_000)}min，超窗（×${k}＝${Math.round((baseMs * k) / 60_000)}min）未回报则兜底触达处置`,
    createdBy: EXPECT_RULE_CREATED_BY,
    triggerAfterMs: minMs,
    expiresInMs: baseMs * k,
    wake: "both", // E1 分级：fire 即唤醒 Leader（W2 边沿）＋expires 兜底走手机（M4 口径）
    ...(opts.gid ? { gid: opts.gid } : {}), // S4（v8-M3）：组籍补全——派单建规则即带 gid（冻结键挂规则形状）
  };
}

// ---------- v8-M1 S1 收敛判据（纯函数——feedPM 非 actionable 分支消费） ----------
// 设计 §2.2 三判据全满足 → S1（打盹：零回合驻留，relay 不注入；唤醒边沿＝W1/W2/W4）：
//   ① 候选清空：evaluateLeaderActionableWork 四值 reason 非 actionable；
//   ② 期望覆盖完备：名下在途 gid 派单每笔都有 armed 期望规则（wakeup 禁用＝覆盖
//      不可证 → 不进 S1，值守回到收敛前语义——回滚位）；
//   ③ 无 pending_user_confirms：等用户拍板＝真挂起，走通知面升级不空转。
export interface S1Coverage {
  /** wakeup 服务缺席（CCR_WAKEUP=0）时 false——覆盖不可证，S1 不进 */
  complete: boolean;
  total: number;
  uncovered: string[];
}

export function evaluateS1Convergence(
  reason: string,
  pendingUserConfirms: number,
  coverage: S1Coverage,
): { s1: boolean; why: string } {
  if (reason === "actionable") return { s1: false, why: "candidates_nonempty" };
  if (pendingUserConfirms > 0) return { s1: false, why: "pending_user_confirms" };
  if (!coverage.complete) return { s1: false, why: `expectation_gap:${coverage.uncovered.length}/${coverage.total}` };
  return { s1: true, why: `covered:${coverage.total}` };
}

/** 规则的外发内容（fire=规则原文；expire=⏰ 兜底包装——重发拍复用同款文案，
 * 手机侧看到的是同一条告警的重试投达，不是新事件）。 */
function outboundOf(rule: WakeupRule): { title: string; body: string; level?: string } {
  if (rule.firedReason === "expired") {
    return {
      title: `⏰ 唤醒规则过期：${rule.title}`.slice(0, 120),
      body: `等待窗已结束，事实未成立——${rule.body}`.slice(0, 500),
      level: "info",
    };
  }
  return { title: rule.title, body: rule.body, level: rule.level };
}
