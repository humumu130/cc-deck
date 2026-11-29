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
//                           断档 DL-P1-3 的观测位）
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
// ---------- 必达重试（DEV-52，对齐 patrol-standalone 必达位） ----------
// fired≠投达：外发带回执（WakeupPushOutcome），未达（手机离线桥 404）不终态——
// 每拍重发至任一目标 delivered 或必达窗耗尽（CCR_WAKEUP_RETRY_MS，缺省 24h——
// E4 防风暴 runaway 上限口径：one-shot 规则无 episode 恢复事件可闭合重试，须自
// 带硬上限；patrol 靠 relay 恢复关 episode，wakeup 靠窗）。投达即闭合不再重发
//（防刷屏）；窗尽/通道缺席转 PUSH-GAVEUP 报告行（触达降级不静默）。桥侧限流
//（突发 5/10s 回 1）天然节流超限重发——429 按未达计，下拍续试。
import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export type WakeupPredicate =
  | { kind: "session_status"; status: string; sessionId?: string; external?: boolean }
  | { kind: "board_entry_status"; status: string; textIncludes?: string }
  | { kind: "notification_pending"; minCount: number };

export type WakeupRuleState = "armed" | "fired" | "expired";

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
  /** 末次外发失败摘要（≤120 字；投达后清除） */
  lastPushError?: string;
  /** 必达终局放弃时刻（窗耗尽或通道缺席——不再扫描，规则留档不静默） */
  deliveryGaveUpAt?: number;
}

export interface WakeupFacts {
  sessions: Array<{ sessionId: string; status: string; external: boolean }>;
  boardEntries: Array<{ text: string; status: string }>;
  notificationPending: number;
}

export interface WakeupOutcome {
  action: "fire" | "wait" | "expire" | "noop";
}

function predicateHolds(p: WakeupPredicate, facts: WakeupFacts): boolean {
  switch (p.kind) {
    case "session_status":
      return facts.sessions.some(
        (s) =>
          (!p.sessionId || s.sessionId === p.sessionId) &&
          (!p.external || s.external) &&
          s.status === p.status,
      );
    case "board_entry_status":
      return facts.boardEntries.some(
        (e) => e.status === p.status && (!p.textIncludes || e.text.includes(p.textIncludes)),
      );
    case "notification_pending":
      return facts.notificationPending >= p.minCount;
  }
}

/** 评估单规则（纯函数）。顺序语义：过期检查先于事实成立（expires 是硬上限——
 * 到期那一拍即便事实同时成立也按过期走，防「永不满足的规则借过期窗尾触发」
 * 的边沿歧义；triggerAfter 窗内一律 wait）。 */
export function evaluateWakeup(rule: WakeupRule, facts: WakeupFacts, now: number): WakeupOutcome {
  if (rule.state !== "armed") return { action: "noop" };
  if (rule.expiresAt !== undefined && now >= rule.expiresAt) return { action: "expire" };
  if (rule.triggerAfterMs !== undefined && now < rule.createdAt + rule.triggerAfterMs) return { action: "wait" };
  return predicateHolds(rule.predicate, facts) ? { action: "fire" } : { action: "wait" };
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
}

export function newWakeupRule(input: ArmWakeupInput, now: number = Date.now()): WakeupRule {
  return {
    id: "wk-" + now.toString(36) + "-" + randomUUID().slice(0, 8),
    createdAt: now,
    createdBy: input.createdBy,
    predicate: input.predicate,
    triggerAfterMs: input.triggerAfterMs,
    expiresAt: input.expiresAt ?? (input.expiresInMs !== undefined ? now + input.expiresInMs : undefined),
    title: input.title.slice(0, 120),
    body: input.body.slice(0, 500),
    level: input.level,
    state: "armed",
    checks: 0,
  };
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
}

export class WakeupService {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private opts: WakeupServiceOptions) {}

  start(): void {
    if (this.timer) return;
    const ms = this.opts.checkMs ?? (Number(process.env.CCR_WAKEUP_CHECK_MS) || 30_000);
    if (ms <= 0) return; // 0=显式关
    this.timer = setInterval(() => void this.tick(), ms);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  arm(input: ArmWakeupInput): WakeupRule {
    const rules = loadWakeupRules(this.opts.dataDir);
    const rule = newWakeupRule(input, (this.opts.now ?? Date.now)());
    rules.push(rule);
    saveWakeupRules(this.opts.dataDir, rules);
    this.opts.report?.(`ARMED [${rule.id}] ${rule.title}（${rule.predicate.kind}，${rule.expiresAt ? "expires " + new Date(rule.expiresAt).toISOString() : "无兜底窗"}）`);
    return rule;
  }

  list(): WakeupRule[] {
    return loadWakeupRules(this.opts.dataDir).filter((r) => r.state === "armed");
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
      const retryMs = this.opts.retryMs ?? (Number(process.env.CCR_WAKEUP_RETRY_MS) || 86_400_000);
      const rules = loadWakeupRules(this.opts.dataDir);
      let dirty = false;
      let facts: WakeupFacts | null = null;
      const outbound: Array<{ id: string; title: string; body: string; level?: string }> = [];
      for (const rule of rules) {
        if (rule.state !== "armed") continue;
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
          outbound.push({ id: rule.id, ...outboundOf(rule) });
        } else if (out.action === "expire") {
          rule.state = "expired";
          rule.firedAt = now;
          rule.firedReason = "expired";
          expired++;
          // 兜底触达：过期≠静默死——到期仍发一条（低级别），等的人知道等完了
          this.opts.report?.(`EXPIRED [${rule.id}] ${rule.title}（事实未成立，兜底触达）`);
          outbound.push({ id: rule.id, ...outboundOf(rule) });
        }
      }
      // 必达扫描：终态未投达且未放弃的规则——窗内重发，窗外补记放弃（跨重启/
      // 长停机窗的规则也能落到终局报告行，不静默）。本拍新 fire 的已在 outbound。
      const fresh = new Set(outbound.map((o) => o.id));
      const gaveUpIds = new Set<string>();
      for (const rule of rules) {
        if (rule.state === "armed" || rule.firedReason === undefined) continue;
        if (rule.deliveredAt !== undefined || rule.deliveryGaveUpAt !== undefined) continue;
        if (fresh.has(rule.id)) continue;
        if (rule.firedAt !== undefined && now < rule.firedAt + retryMs) {
          outbound.push({ id: rule.id, ...outboundOf(rule) });
        } else {
          gaveUpIds.add(rule.id);
        }
      }
      if (dirty) saveWakeupRules(this.opts.dataDir, rules);
      // ---- 外发段：逐条投递并消费投达回执 ----
      const results: Array<{ id: string; outcome: WakeupPushOutcome }> = [];
      for (const m of outbound) {
        let outcome: WakeupPushOutcome;
        try {
          outcome = await this.opts.push(m.title, m.body, m.level);
        } catch (e) {
          outcome = { delivered: false, error: e instanceof Error ? e.message : String(e) };
        }
        results.push({ id: m.id, outcome });
      }
      if (results.length > 0 || gaveUpIds.size > 0) {
        // reload-merge：以盘上最新表为底合并投达态（P2-1 续防——不复用评估段数组）
        const cur = loadWakeupRules(this.opts.dataDir);
        let ddirty = false;
        const apply = (id: string, fn: (rule: WakeupRule) => void) => {
          const rule = cur.find((r) => r.id === id);
          if (!rule) return; // 外发窗内被外部移除（当前无删除口，防御性跳过）
          fn(rule);
          ddirty = true;
        };
        for (const { id, outcome } of results) {
          apply(id, (rule) => {
            rule.deliveryAttempts = (rule.deliveryAttempts ?? 0) + 1;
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
