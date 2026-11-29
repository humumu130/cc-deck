// DEV-78（S2-A3，施工图 §3-A3）被杀保底自愈——决策纯函数层。
// R2 根因：App 被 ROM 杀/冻后无外力可唤（无推送通道）——本层把「永远连不上」
// 降级为「≤15min 自愈或一次性电池豁免」。三件中的两件经此决策：
//   ① FGS 重启即连（onStartCommand 重启路径 → wakePlanFor 逐源出动作）
//   ② 15min WorkManager 心跳探测（heartbeatShouldProbe 门控——全源死才发起）
// 纯函数零依赖（不 import RN/expo）＝ node 直测面（scripts/test-selfheal.ts，
// R1 验收锚）；原生 IO 与事件挂接在 notify.ts，store.ts 只挂一处。
// 卡点披露：ROM 级冻结/杀进程的根治＝厂商推送通道（FCM/厂商 SDK），本波不做；
// 进程全灭被系统拉起时 JS 不随进程自启（Expo JS 随 Activity 起跑），自动回线
// 仅覆盖「JS 存活」的场景——真机分档见 DEV-78 回执。

/** store.conn.state 的自愈视图子集（与 Snapshot["connState"] 同词表） */
export type HealConnState = "idle" | "connecting" | "online" | "reconnecting" | "offline" | "unpaired";

/**
 * 单源自愈视图：state=连接态；connectable=有无凭据可连（conn.cfg 且 token/cloud
 * 至少其一——与 connConnect 的门控同口径）；awaitWake=桥通/relay 离线的待唤醒态
 *（offline 的子态：桥 ws 还活着，补 hello 比拆链重连便宜且不丢桥连接）。
 */
export interface HealConnView {
  state: HealConnState;
  connectable: boolean;
  awaitWake?: boolean;
}

/** 唤醒源：fgs-restart=FGS onStartCommand 重启路径（系统拉起=最强外部信号）；
 *  heartbeat=15min WorkManager 周期探测（定时闹钟，弱信号须过门） */
export type WakeReason = "fgs-restart" | "heartbeat";

/**
 * A3-② 心跳门：仅当「全源 offline/unpaired」才发起探测（卡面原话——避免耗电争议）。
 * 规则：
 *   - 无 connectable 源 → false：没东西可连，探测无意义（防 JS 静默误判成全死）
 *   - 任一 connectable 源 online/connecting/reconnecting → false：有活链或连接
 *     周期在飞，插手只会拆活链/搅在飞周期＋白耗电
 *   - 其余（全部 offline/unpaired/idle）→ true：真·全源死，值得探测
 * 非 connectable 源（无凭据的展示条目）恒 idle，不算死源也不参与判定。
 */
export function heartbeatShouldProbe(conns: HealConnView[]): boolean {
  const live = conns.filter((c) => c.connectable);
  if (live.length === 0) return false;
  return live.every((c) => c.state === "offline" || c.state === "unpaired" || c.state === "idle");
}

/** 单源处置动作（wakePlanFor 产出，store 侧执行既有原语） */
export type WakeAction =
  | "probe-online" // online 复核（resumeProbe：>30s 无下行判死重连，否则 PING 确认）——不拆链
  | "reconnect-now" // 清退避 timer 立即重连（offline/孤儿 reconnecting/idle）
  | "reverify-pair" // unpaired 重验一次（幂等：真被踢只再吃一次 pair_nack 回本态）
  | "wake-ping" // awaitWake：桥 ws 还活着——补发 hello 问 relay 在不在，不拆链
  | "leave"; // 不动作

/**
 * A3-①/② 唤醒分诊：按（源态 × 唤醒源）出单源动作。
 * fgs-restart＝系统外力拉起（最强信号，近似回前台的强度）：
 *   online→复核不拆链；reconnecting→清长退避立即试；unpaired→重验一次；
 *   offline→awaitWake 补 hello / 否则直发；idle→有凭据即发起；
 *   connecting 不打断——在飞周期自会出结果，重启信号不构成拆它的理由。
 * heartbeat＝已过 heartbeatShouldProbe 门的死源集，只会遇到 offline/unpaired/idle：
 *   与 fgs-restart 同处置（门已保证不打扰活链与在飞周期）。
 */
export function wakePlanFor(conn: HealConnView, reason: WakeReason): WakeAction {
  switch (conn.state) {
    case "online":
      return reason === "fgs-restart" ? "probe-online" : "leave";
    case "reconnecting":
      return reason === "fgs-restart" ? "reconnect-now" : "leave";
    case "connecting":
      return "leave";
    case "unpaired":
      return "reverify-pair";
    case "offline":
      return conn.awaitWake ? "wake-ping" : "reconnect-now";
    case "idle":
      return conn.connectable ? "reconnect-now" : "leave";
  }
}

/**
 * 心跳报位计划：JS 周期把「全源死活」写给原生（WorkManager worker 的探测门数据
 * ——worker 无法读 JS 内存，只能读持久化的报位）。写位两条件：
 *   - 死活翻转（变化必写——worker 门控语义不能滞后）
 *   - 距上次落盘 ≥ refreshMs（默认 5min）：无变化也定期刷新时间戳，原生侧以
 *     「报位超 16min 未刷新＝JS 静默（被杀/被冻）」兜底触发探测——只写值不刷
 *     时间戳的话，健康 JS 的旧报位会被误判成静默。
 * @param prevDead 上次落盘值（null=从未报过——首报必写）
 * @param nextDead 本次观测值（heartbeatShouldProbe 的结果）
 * @param sinceWriteMs 距上次落盘经过的时间
 */
export interface LinkStateReportPlan {
  write: boolean;
  allDead: boolean;
}

export function linkStateReportPlan(
  prevDead: boolean | null,
  nextDead: boolean,
  sinceWriteMs: number,
  refreshMs = 300_000,
): LinkStateReportPlan {
  const changed = prevDead !== nextDead;
  const stale = sinceWriteMs >= refreshMs;
  return { write: changed || stale, allDead: nextDead };
}
