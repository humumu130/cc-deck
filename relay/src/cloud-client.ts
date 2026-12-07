import WebSocket from "ws";
import { connect as tcpConnect } from "node:net"; // DEV-205：退避期桥口 TCP probe（快路径事件源）
import { homedir } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks"; // B2③（DEV-107）：事件循环滞胀实测直方图
import { appendLinkEvent } from "./link-quality.js"; // [W-LINKQUALITY] 段②遥测（家 Mac↔CF 桥生命周期记账）
import { REPLAY_FAST_MAX, type EventBus } from "./event-bus.js";
import type { SessionManager } from "./session-manager.js";
import type { RelayConfig } from "./config.js";
import type { CloudIdentity } from "./cloud-identity.js";

/** DL-P1-6（2026-11-27 台账·云桥心跳节律性断连）：协议层判死连续窗数 N——缺省 2
 *（~48s 无任何回包才 terminate），CCR_CLOUD_PONG_MISS_N=1 回到旧单窗行为（逃生门）。
 * 纯函数导出供测试直测（套件断言缺省值/env 覆盖/非法回落）。 */
export function pongMissLimit(): number {
  const v = Number(process.env.CCR_CLOUD_PONG_MISS_N);
  return Number.isFinite(v) && v >= 1 ? Math.floor(v) : 2;
}

/** DL-P1-6：route-miss 补发退避——设备三振出局（park）史越厚，miss 后的 resume 补发
 * 等得越久（生产实证 wb-c896f2f3699b9e94 全天 miss→parked→retry→unparked ≥6 轮：立即
 * 补发喂出乒乓循环）。base 8s × 2^min(史,4) 封顶 128s；纯函数导出供测试直测。 */
export function routeRetryDelayMs(parkCount: number): number {
  const base = 8_000;
  return Math.min(base * 2 ** Math.min(Math.max(parkCount, 0), 4), 128_000);
}

/** B1（DEV-107 S2-B·R5 根修）设备活性看门狗：per-dev 上行静默判定窗——缺省 90s
 *（手机 15s PING、网页 20s 密封 ping，后台浏览器节流 1/min 最坏 ~65s 间隔仍留窗内；
 * 桥重连 p95 6.5s 低一个量级，闪断窗不误伤）。CCR_DEV_STALE_MS 可收紧（测试用）。
 * 纯函数导出供测试直测（test-cloud-hbthrottle 同范式）。 */
export function deviceStaleMs(): number {
  const v = Number(process.env.CCR_DEV_STALE_MS);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 90_000;
}

/** B2①（DEV-107 W2/P1·R4 缓解面）resume replay 分块让路——每块帧数。快路径同步整段
 * send 在 460 帧上界下是持续事件循环滞胀源（重连风暴窗 resume×N 同拍叠加自放大）；
 * 客户端按 seq 幂等应用（store.ts 只 Math.max 推进 lastSeq，无乱序丢弃守卫），
 * 分块间隙插入的实时推送不致丢帧。导出供测试直测。 */
export const REPLAY_YIELD_EVERY = 25;

/** B2① 让路泵启用下限：≤100 帧的 replay 全同步直发（不进泵）。百帧内的同步 send
 * 滞胀 ~几十 ms（<100ms 滞胀段阈值），而让路拍在重载机上每拍摊 ~百毫秒级调度延迟
 *（2026-11-30 压测 load-140 实测）——中小 resume（miss 腿回退 20 帧窗口的典型 20-40
 * 帧）进泵反而劣化重连 downtime（验收锚 2）。只有大 drain（冷启动风暴 100-460 帧）
 * 才值得用拍换喘息。 */
export const REPLAY_SYNC_MAX = 100;

/** W-SRC2 #134：云通道 SNAPSHOT 会话自报 relay_source（与 ws-server LAN 快照同源同构，
 * #117 教训——两出口必须同键）。空名零注入原样；s.relay_source 已带（理论不发生）不覆盖 */
function withRelaySource(sessions: ReturnType<SessionManager["snapshot"]>, relayName: string | undefined): ReturnType<SessionManager["snapshot"]> {
  if (!relayName) return sessions;
  return sessions.map((x) => ({ ...x, relay_source: x.relay_source ?? relayName }));
}
import type { PairingCodes } from "./pairing.js";
import { devId, seal, unseal, type SealedBox } from "./e2e.js";
import { buildBoardsDigest, buildSessionsReconcile, readPluginConfig } from "./ws-server.js";
import { listAcceptances } from "./acceptance.js";
import { listBoards, listGroups, listPendingConfirms } from "./projects.js";
import { listExperience } from "./experience.js"; // W-EXPP2：SNAPSHOT.experience 云通道同源携带
import { listRules } from "./team-rules.js"; // W-RULES2：SNAPSHOT.rules 云通道同源携带
import { reviewSeatSnapshotPayload } from "./review-seat.js";
import { listModels } from "./models.js";
import { permissionCapabilitiesSummary, permissionPolicyEnabled } from "./permission-policy.js";
import { engineCatalogSummary } from "./engine-catalog.js";
// CONNV4C1 模块三：设备管理静默拒数据面（device_admin_state 与 device_trust 同库
// 同 StoragePort——trustStore 单口取端，ensureStore 缓存复用无重复开销）
import { adminVerdict } from "./device-admin.js";
import { trustStore } from "./device-trust.js";
import { SNAPSHOT_SCHEMA_VERSION, type Command, type CommandAckPayload, type Envelope, type PeerMeta } from "./types.js";

interface PhoneState {
  lastSeq: number; // hello 时上报，用于补发
  active: boolean; // 桥连接期间是否已 hello（断线后置 false 等重新 hello）
  lastSeenAt: number; // B1（DEV-107）：最近一次上行帧到达时刻（活性看门狗静默判定的证据锚）
}

interface CloudFrame {
  to?: string;
  from?: string;
  data?: SealedBox;
  type?: string;
}

// #42 设备身份元数据校验：pair_req 的 meta 由配对方自报（浏览器 UA 摘要 / App 型号
// 版本），桥不解析透传，入库前的唯一防线在这里——只认四个已知键，值 trim 后非空且
// 为字符串才收，超长（>120 字符）截断；全部无效则视为不带 meta（旧客户端等价）
// 云通道命令白名单（phone 密封/wan 明文两 intake 共用，不在表内拒发 "unsupported
// command"，与 ws-server LAN 口径同构）。M12-1 立：与 ws-server COMMAND_TYPES 逐字
// 一致（#117/#212 教训——加命令漏白名单=mgr case 与单测全过、唯独入口层挡死的实机
// 死路）；test-m12-commands 断言两处列表 diff 为空
export const COMMAND_TYPES = new Set([
  "COMMAND_CREATE",
  "COMMAND_MESSAGE",
  "COMMAND_STOP",
  "COMMAND_CONTINUE",
  "COMMAND_REJECT",
  "COMMAND_EXT_MODE",
  "COMMAND_EXT_INPUT",
  "COMMAND_EXT_STOP",
  // X1 多机编排：密封 xmsg 发送命令面（三口汇流；与 ws-server 白名单逐字一致纪律）
  "COMMAND_XMSG",
  // [W-LINKQUALITY-R1] 遥测补报帧命令（与 ws-server COMMAND_TYPES 逐字一致纪律）
  "COMMAND_TELEMETRY_LINK",
  "COMMAND_DELETE",
  "COMMAND_RENAME",
  "COMMAND_ANSWER",
  "COMMAND_PAIR_START",
  "COMMAND_PAIR_CODE",
  "COMMAND_LOGIN_GRANT",
  "COMMAND_WATCH_GRANT",
  "COMMAND_PEERS",
  "COMMAND_PEER_KICK",
  "COMMAND_PEERS_IMPORT",
  "COMMAND_CLOUD_INFO",
  "COMMAND_PERM",
  "COMMAND_MODEL",
  "COMMAND_REFRESH_TODOS",
  "COMMAND_TODO_HIDE",
  "COMMAND_PIN_SESSION",
  "COMMAND_RESUME_SESSION",
  "COMMAND_IMPORT_PUSH",
  "COMMAND_ARTIFACT_FETCH",
  "COMMAND_ALLOW_RULE_REMOVE",
  "COMMAND_ORG_CONFIRM",
  "COMMAND_PROJECT_DETAIL",
  "COMMAND_ORG_ACTION",
  "COMMAND_NOTIFICATION_ACK",
  "COMMAND_SETTINGS_UPDATE",
  "COMMAND_RELAY_NAME_SET",
  "COMMAND_TASK_CREATE",
  "COMMAND_TASK_UPDATE",
  "COMMAND_DISPATCH",
  "COMMAND_LESSON_APPEND",
  // #102 批 B 引擎登录引导（与 ws-server COMMAND_TYPES 逐字一致纪律）
  "COMMAND_ENGINE_LOGIN",
]);

const PEER_META_MAX = 120;
// 0.4.4 出码端在场证明 TTL：覆盖合并码浮层 120s 生命周期 + 重连空档（180s）
const SIGHTING_TTL_MS = 180_000;
const PEER_META_KEYS = ["name", "platform", "ua", "app"] as const;
function sanitizePeerMeta(raw: unknown): PeerMeta | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: PeerMeta = {};
  let n = 0;
  for (const k of PEER_META_KEYS) {
    const v = src[k];
    if (typeof v !== "string") continue;
    const s = v.trim();
    if (!s) continue;
    out[k] = s.length > PEER_META_MAX ? s.slice(0, PEER_META_MAX) : s;
    n++;
  }
  return n > 0 ? out : undefined;
}

// 云桥上行客户端：出站连桥（CCR_CLOUD_URL，公司网络友好），把 EventBus 事件
// E2E 加密转发给每个已 hello 的手机，手机命令解密后交给 handleCommand。
// resume 语义与 ws-server 完全相同：hello.last_seq 在缓冲内补发，否则 SNAPSHOT。
export class CloudClient {
  private ws: WebSocket | null = null;
  private phones = new Map<string, PhoneState>();
  // #373 /wan 手表明文透传设备（wt-*）：桥可信通道，无密钥对；状态机与 phones 同构
  private wanWatches = new Map<string, { lastSeq: number; active: boolean }>();
  // W-CLOUD①：route miss 后的单次补发 resume 定时器（防环：补发成功→active→不再叠加）
  private routeRetryTimers = new Map<string, NodeJS.Timeout>();
  // B2①（DEV-107）：per-dev replay 分块让路泵在飞表——值=本次 drain 的泵函数（身份
  // 锚）：同设备重入 resume 时 set 新泵，旧泵下一拍发现身份失配自然失效（宁多勿漏，
  // 客户端 seq 去重兜底）。phone 密封面与 wan 明文面共用（dev 全型唯一）
  private replayDrains = new Map<string, () => void>();
  // B2③（DEV-107）：事件循环滞胀实测探针（60s 一拍直方图行进 stdout=embedded-relay.log
  // 捕获面）——滞胀此前只能从桥断连日志间接推断（DL-P1-6 pong-miss 扩窗即其产物），
  // 本探针把自放大环剪断后的「剩余滞胀」变成可回放的实测账
  private lagTimer: ReturnType<typeof setInterval> | null = null;
  private unpairedNotice = new Map<string, number>();
  // 0.4.4 跨网回传的出码端在线判定：未配对网页端不发 hello（phones 无记录），但
  // 连接 onopen 必发一帧 pair_req（空码=在场信标）。TTL 取 180s：覆盖合并码浮层的
  // 120s 生命周期 + 重连空档（看门狗 32s 放弃→退避重连→再发信标）；过期 sighting
  // 由 pair_req 路径与 pushImportTo 的超限清扫回收
  private wbSightings = new Map<string, number>();
  // 配对码爆破限流（双层）：①按 dev——10 分钟窗口内连续 5 次错码的 dev 静默丢弃；
  // ②全局预算（2026-09-09 F2 修复）——按 dev 计数可被「每 5 次换一个密钥对」绕过，
  // 故全部 dev 合计错码超预算后本窗口内任何 pair_req（含正码）一律静默丢弃，
  // 在线穷举速率坍缩到预算值（50 次/10min ≈ 0.083rps，任何码空间都安全）。
  // 窗口过期自动重置：正常用户偶尔输错远够不着预算
  private pairFails = new Map<string, { n: number; until: number }>();
  private pairBudgetN = 0;
  private pairBudgetStart = 0;
  private pairBudgetUntil = 0;
  // 实例字段而非常量：测试可收紧（test-cloud.ts 全局预算用例）
  private pairBudgetMax = 50;
  // S4 uncertain 三分（relfix-s 批，multica MUL-4257 语义）：写命令已执行但回执
  // 投递失败（桥断开/park/无 peer）=成功未知——**不重执行**（mgr.handleCommand 按
  // command_id 幂等重放首回执，客户端同 id 重发拿 duplicate 标记），回执入队待确认，
  // 设备 hello/ping 恢复链 flush 重投。有界：入队时 TTL(10min) 修剪 + cap 200 条
  //（防桥长断期间堆积；超限丢最旧——客户端超时重发仍能从幂等重放拿到回执）。
  private pendingAcks = new Map<string, { dev: string; wan: boolean; ack: CommandAckPayload; queuedAt: number }>();
  private pairBudgetWindowMs = 600_000;
  // F7 /wan 拒绝日志限频：未持凭据手表的帧在严格模式下静默丢弃，日志 30s 一条防刷屏
  private wanDropLoggedAt = 0;
  // CONNV4C1：管理态静默拒日志限频（wanDropLoggedAt 同款样板）——冷却/忽略期内设备
  // 持续重发 pair_req 也只 30s 一条，防被踢设备刷屏
  private adminBarLoggedAt = 0;
  private delayMs = 1000;
  // [W-LINKQUALITY] 段②记账态：connect 计时/断点/存活起点/断因标注（boot-guard 等非 close 路径）
  private lqConnectAt = 0;
  private lqDropAt = 0;
  private lqOpenAt = 0;
  private lqDropReason = "";
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  // DEV-205（DEV-198 P2-1 转产）：退避等待期 TCP probe 快路径——见 startProbe
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private probeBusy = false;
  // 审查修 R2（P1）：链世代号——stopProbe/startProbe 换代，旧链 tick/done 闭包持旧号
  // 自灭，杜绝「在飞探针 done 复排 timer 复活旧链/覆盖新链句柄」的单飞击穿面
  private probeGen = 0;
  // 审查修 R1（P1）：唤醒闸——probe 唤醒的尝试失败时刻。TCP 通而 ws 速败的假阳形态
  //（CF edge 恒通、源站死——生产主拓扑最常见的中间态断连）下若放任每次 probe-ok 都
  // 唤醒，退避封顶被架空成 ~1s/轮握手风暴；闸=距上次「唤醒失败」满当前退避档才许再
  // 唤醒，稳态精确回落修前节奏。通路翻死（probe 失败）即清零——旧唤醒债作废，恢复
  // 点零延迟唤醒，S1A ~1s 主目标不受损
  private lastWakeFailAt = 0;
  private wokeByProbe = false; // 本次在飞 connect 是否 probe 唤醒所起（失败折算入闸）
  private lastRecv = 0;
  private lastPingAt = 0;
  // #146 应用层端到端心跳：协议层 ping/pong 被 CF edge 代答（控制帧不透传），后段
  // 回收时半开 TCP 骗过 pong 检测——见 startHeartbeat 的 hb 块
  private lastHbAt = 0;
  private hbMiss = 0;
  // W-CLOUDFIX（#149）：ROUTE_MISS 风暴计数——桥侧路由表对多设备持续 miss（手机 WS
  // 半死占位/桥实例路由烂掉）时，relay 守着这条 bridge WS 盲推无意义。连续 miss 计数
  // （任何成功手机交互/hello 清零）到阈值即 terminate 换桥落点：重连 register 会广播
  // relay-online，手机 awaitWake 在原连接补发 hello 会合——「错峰永不开会」的根治
  private routeMissStreak = 0;
  private lastMissKickAt = 0;
  // P0 云桥三号（test.41 实锤）：per-device miss 计数与 park 集——失联旧身份（重装
  // 前测试机）永久 miss 会绑架换桥风暴：每轮 terminate 把健康设备的下行一起踢断
  // （41s 一轮循环）。park 后停推（sendSealed 跳过）+不再计入风暴——hello 到达即
  // unpark 恢复正常推送。
  // W-ZOMBIPARK：park 阈值前置——per-device 连续 miss≥3 直接触发（不经换桥：换桥
  // 本身会踢健康设备下行）。原「风暴窗内 dm≥4」改为 miss 入口无条件计数（parked
  // 除外），僵尸从第 1 秒被隔离、健康设备零误伤；风暴 terminate 保留给桥级信号
  private deviceMissCount = new Map<string, number>();
  private parkedDevices = new Set<string>();
  // DL-P1-6：per-device park 时刻账（30min 滑窗）——route miss 补发退避的史厚依据
  //（反复三振出局的设备补发等更久，防 miss→park→unpark→miss 乒乓；时间自衰减，
  // hello 恢复 30min 后史清零重新信任）
  private deviceParkAt = new Map<string, number[]>();
  // W-ZOMBIEx ②（派单收紧口径）：dev 最近 hello 时刻——风暴统计只认「近 5min 有
  // hello」的设备（cloudfix3 只排除 parked；未达 park 阈值但长期零 hello 的僵尸
  // 同样不该绑架换桥——hello 是「设备还活着」的唯一铁证）
  private lastHelloAt = new Map<string, number>();
  private hbTimer: ReturnType<typeof setInterval> | null = null;
  private acctDiscTimer: ReturnType<typeof setInterval> | null = null; // W-ACCOUNT：30min 周期重发现（acctRelays 新鲜度兜底）
  // 桥闪断时记录断线前 active 的设备，重连后主动补发（见 connect 的 open 处理）
  private resumeOnOpen = new Set<string>();
  // #384b 近 60s 内 grant 过的登录设备：桥断连丢 ack 后重连补发（定时整体清空）
  private pendingGrantAcks = new Map<string, number>();
  private unsubscribe: () => void;

  constructor(
    private bus: EventBus,
    private mgr: SessionManager,
    private cfg: RelayConfig,
    private identity: CloudIdentity,
    private pairCodes?: PairingCodes,
    private url?: string,
    // #117 云侧快照补充字段（与 ws-server 直连快照同源）：lan_hint 驱动手机 #95
    // LAN 升级（角标切 LAN）、relay_name 驱动 #100 默认显示名
    private extra?: { lanHint?: () => string; relayName?: () => string },
  ) {
    this.unsubscribe = bus.subscribe((env) => this.onEnv(env));
  }

  start(): void {
    this.connect();
    this.startHeartbeat();
    this.ensureAcctDiscTimer();
    this.startLoopLagProbe();
  }

  // B2③（DEV-107 R4 记账面）：monitorEventLoopDelay 直方图 60s 一拍出账。>100ms 段
  // 计数由分位数反推（histogram 不暴露段计数——取「最小超阈分位数」以上占比 ×样本数，
  // ≈ 号入账；分位网格 50/75/90/95/99 拐点以下低估不掩盖量级）。R4 卡点披露：单进程
  // 滞胀无法根治（relay 与用户桌面同机），本探针只负责把剩余滞胀变成实测账。
  private startLoopLagProbe(): void {
    if (this.lagTimer) return;
    const h = monitorEventLoopDelay({ resolution: 20 });
    h.enable();
    const windowMs = (() => {
      // CCR_LOOP_LAG_MS 可收紧（测试用）；0/负/非法回落 60s 缺省
      const v = Number(process.env.CCR_LOOP_LAG_MS);
      return Number.isFinite(v) && v >= 1_000 ? Math.floor(v) : 60_000;
    })();
    this.lagTimer = setInterval(() => {
      const ms = (ns: number): number => Math.round((ns / 1e6) * 10) / 10;
      let overPct = -1; // 最大超阈分位数（-1=p99 仍 ≤100ms，超阈样本 ≤1%，按 0 入账）
      for (const pct of [50, 75, 90, 95, 99]) {
        if (h.percentile(pct) > 100e6) overPct = pct;
        else break; // 分位单调递增，首个未超阈即停
      }
      const over100ms = overPct < 0 ? 0 : Math.round(((100 - overPct) / 100) * h.count);
      console.log(
        `[loop-lag] window=60s count=${h.count} p50=${ms(h.percentile(50))}ms p95=${ms(h.percentile(95))}ms p99=${ms(h.percentile(99))}ms max=${ms(h.max)}ms over100ms≈${over100ms}`,
      );
      h.reset();
    }, windowMs);
    this.lagTimer.unref?.();
  }

  // B2①（DEV-107）：replay 分块让路泵。快路径同步整段 send 在 460 帧上界下把事件循环
  // 压出百毫秒级滞胀（重连风暴窗 resume×N 同拍叠加自放大——R4 缓解面剪此环）；每
  // REPLAY_YIELD_EVERY 帧 setImmediate 让路一拍。≤1 块的小批量走原同步直发（常见小
  // resume 零延迟回归）。sendTail 在全部 replay 帧之后执行（RECONCILE/板摘要的对账
  // 语义依赖「补发在前」顺序）。phone 密封面（sendSealed）与 wan 明文面（sendWan）
  // 共用，两通道对账尾巴各自传入。
  private startReplayDrain(dev: string, frames: Envelope[], sendFrame: (f: Envelope) => void, sendTail: () => void): void {
    if (frames.length <= REPLAY_SYNC_MAX) {
      for (const env of frames) sendFrame(env);
      sendTail();
      return;
    }
    const pump = (): void => {
      if (this.replayDrains.get(dev) !== pump) return; // 重入 resume 已换泵：旧泵残拍失效
      let sent = 0;
      while (sent < REPLAY_YIELD_EVERY && frames.length > 0) {
        sendFrame(frames.shift() as Envelope);
        sent++;
      }
      if (frames.length === 0) {
        this.replayDrains.delete(dev);
        sendTail();
        return;
      }
      setImmediate(pump);
    };
    // 首块同步直发（resume 调用拍内）——中批 resume（26..50 帧）只剩 1 个让路拍：
    // 让路拍在重载机上每拍摊 ~百毫秒级调度延迟（2026-11-30 压测 load-140 实测），
    // 首块不占拍直接砍掉常见 resume 的一半 downtime 开销
    let sent = 0;
    while (sent < REPLAY_YIELD_EVERY && frames.length > 0) {
      sendFrame(frames.shift() as Envelope);
      sent++;
    }
    this.replayDrains.set(dev, pump);
    setImmediate(pump);
  }

  // B2②（DEV-107）：快照预算三级夹紧（phone/wan 两面共用）——sessions 引用由调用方
  // 传入（与实发同一次构建），只对 sessions+logs 两大键实测（原口径）。夹紧语义原样：
  // >700KB 先砍半日志预算重装；仍超则裸快照（会话状态必达，logs_truncated 全量标记，
  // 客户端本就接受截断语义）。
  private clampSnapshotLogs(
    snapSessions: ReturnType<SessionManager["snapshot"]>,
    full: ReturnType<SessionManager["buildSnapshotLogs"]>,
  ): ReturnType<SessionManager["buildSnapshotLogs"]> {
    const probeSize = (l: ReturnType<SessionManager["buildSnapshotLogs"]>): number =>
      Buffer.byteLength(
        JSON.stringify({
          sessions: snapSessions,
          logs: l.logs,
          ...(Object.keys(l.logs_truncated).length ? { logs_truncated: l.logs_truncated } : {}),
        }),
      );
    if (probeSize(full) <= 700 * 1024) return full;
    const tight = this.mgr.buildSnapshotLogs(256 * 1024, 25);
    if (probeSize(tight) <= 700 * 1024) return tight;
    return { logs: {}, logs_truncated: { "*": -1 } };
  }
  // W-ACCOUNT：30min 周期重发现（对端后上线/桥 DO 休眠唤醒丢内存账后自愈——事件驱动
  // relay-online 之外的新鲜度兜底）。审查修（P3①）：运行时经 /api/account-set 登录走
  // reconnect() 不经 start()——ensure 化，start/reconnect 两路都建
  private ensureAcctDiscTimer(): void {
    if (!this.cfg.accountToken || this.acctDiscTimer) return;
    this.acctDiscTimer = setInterval(() => {
      try { if (this.ws?.readyState === WebSocket.OPEN) this.send({ to: "*", data: { t: "disc" } }); } catch { /* 下一周期兜底 */ }
    }, 30 * 60_000);
    this.acctDiscTimer.unref?.();
  }

  private bridgeUrl(): string {
    const base = this.url ?? this.cfg.cloudUrl;
    const sep = base.includes("?") ? "&" : "?";
    // rk=公钥上报给桥：桥发现帧（网页 to:"*" disc）下发 {dev,rk}，浏览器无需预知 relay 指纹
    let u = `${base}${sep}token=${encodeURIComponent(this.cfg.cloudToken)}&dev=${this.identity.relayDev}&rk=${encodeURIComponent(this.identity.keypair.publicKey)}`;
    // T1a 租户登录态：已登录设备带 dtok（桥验签绑租户——revoked/伪造即 401）
    const cred = this.identity.loadTenantCred();
    if (cred) u += `&dtok=${encodeURIComponent(cred.token)}`;
    // W-ACCOUNT 件二：账号 token 在场即带 acct（桥验签→RELAYS/pair_req 同账号过滤+sa 信封——免码互连）
    if (this.cfg.accountToken) u += `&acct=${encodeURIComponent(this.cfg.accountToken)}`;
    // W-ACCOUNT：显示名上报（#100 relayName 单源——自定义名缺省主机名；RELAYS 条目携带，
    // 同账号「其他电脑」行免 dev 裸串）
    const rn = (this.extra?.relayName?.() ?? "").slice(0, 24);
    if (rn) u += `&rn=${encodeURIComponent(rn)}`;
    return u;
  }

  // T1a 租户握手（PRD §4.4/§4.5，G6 密钥发现配套）：CCR_TENANT=1 才活动。
  // ① 无凭证 + CCR_TENANT_INVITE 在场 → login_req（携本机公钥；桥侧验邀请后签发
  //    设备 token 入名册——relay 从此不再依赖「配对码换公钥」旧链）
  // ② 已有凭证 → cloud-peers.json 存量上报一次每进程（桥主 import-approve 收编）
  // 幂等：登录成功后 invite 失效由桥侧预算闸兜底；上报重复由桥侧同 relay pending 替换
  private tenantHandshake(): void {
    if (process.env.CCR_TENANT !== "1") return;
    const cred = this.identity.loadTenantCred();
    if (!cred) {
      const invite = (process.env.CCR_TENANT_INVITE ?? "").trim();
      if (!invite) {
        console.log("[cloud] CCR_TENANT=1 但无登录凭证且未设 CCR_TENANT_INVITE——租户层未激活（向租户主索取邀请码后写入 env 重启）");
        return;
      }
      this.send({ to: "*", data: { t: "login_req", invite, dev: this.identity.relayDev, pubkey: this.identity.keypair.publicKey } });
      console.log("[cloud] tenant login_req sent (invite attached)");
      return;
    }
    // 已登录：存量上报（cloud-peers.json 全量——桥侧 pending 记录，桥主确认入租户）
    const peers = [...this.identity.peers.entries()].map(([dev, e]) => ({ dev, pubkey: e.pubkey, name: e.name }));
    this.send({ to: "*", data: { t: "peers_report", peers } });
    if (peers.length) console.log(`[cloud] tenant peers_report sent (${peers.length} devices, pending bridge-owner approval)`);
  }

  /** W-ACCOUNT：账号绑定变更后的手动重连（account-set 口触发——立即断旧建新带 acct） */
  reconnect(): void {
    this.ensureAcctDiscTimer(); // W-ACCOUNT 审查修（P3①）：运行时登录后周期发现兜底同建
    try { this.ws?.close(1000, "account changed"); } catch { /* 已关 */ }
    this.connect();
  }
  private connect(): void {
    if (this.stopped) return;
    this.stopProbe(); // DEV-205：任何 connect（定时器到点/探测唤醒/手动 reconnect）都终结探测链
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.bridgeUrl());
    } catch (err) {
      // 构造即抛（URL 异常等）：不修补会断掉 close→重试链，relay 从此离线到重启
      console.log(`[cloud] bridge connect throw: ${err instanceof Error ? err.message : err}, retry in ${this.delayMs}ms`);
      this.timer = setTimeout(() => this.connect(), this.delayMs);
      this.delayMs = Math.min(this.delayMs * 2, 15_000) /* [W-LINKQUALITY] 提速②：封顶 30→15s（断连风暴防护由 hookloop 限频兜底，退避长尾是「重连慢」主源之二） */;
      if (this.wokeByProbe) { this.wokeByProbe = false; this.lastWakeFailAt = Date.now(); } // DEV-205 审查修 R1：唤醒失败折算入闸
      this.startProbe(); // DEV-205：退避等待期照常探路（构造抛多为配置异常，探测目标解析不出会自让路）
      try { appendLinkEvent(this.cfg.dataDir, { ts: Date.now(), src: "bridge", kind: "retry-fail", reason: ("construct-throw: " + String(err instanceof Error ? err.message : err)).slice(0, 120) }); } catch { /* 遥测尽力而为 */ }
      return;
    }
    this.lqConnectAt = Date.now(); // [W-LINKQUALITY] connect 计时起点
    this.ws = ws;
    // CONNECT 悬死看门狗（2026-09-17）：公司网络丢 SYN/防火墙黑洞时 close 永不
    // 触发，readyState 停在 CONNECTING——心跳跳过（非 OPEN）、重试链断，relay
    // 离线到重启为止（桥日志实测：公司 relay 掉线 2 分钟才回来的嫌疑路径）。
    // 15s 未 open 即 terminate，走统一 close→重连
    const bootGuard = setTimeout(() => {
      if (this.ws === ws && ws.readyState === WebSocket.CONNECTING) {
        console.log("[cloud] bridge connect timeout (15s CONNECTING), terminating for retry");
        this.lqDropReason = "boot-guard-15s"; // [W-LINKQUALITY] 断因标注（CONNECT 悬死非 close 路径）
        ws.terminate();
      }
    }, 15_000);
    ws.on("open", () => {
      clearTimeout(bootGuard);
      this.delayMs = 1000;
      this.wokeByProbe = false; // DEV-205 审查修 R1：链路真建立——唤醒债清零（lastWakeFailAt 同步作废）
      this.lastWakeFailAt = 0;
      // [W-LINKQUALITY] 段②记账：connect 耗时（链路建立质量代理——无应用层 RTT 探针的
      // 降级口径）+ 断后恢复（downtime+断因；首连只记 connect）
      try {
        const now = Date.now();
        if (this.lqConnectAt > 0) appendLinkEvent(this.cfg.dataDir, { ts: now, src: "bridge", kind: "connect", downtimeMs: now - this.lqConnectAt });
        if (this.lqDropAt > 0) appendLinkEvent(this.cfg.dataDir, { ts: now, src: "bridge", kind: "reconnect", downtimeMs: now - this.lqDropAt, ...(this.lqDropReason ? { reason: this.lqDropReason } : {}) });
        this.lqDropAt = 0; this.lqDropReason = ""; this.lqOpenAt = now;
      } catch { /* 遥测尽力而为 */ }
      this.lastRecv = Date.now();
      this.lastHbAt = 0; // #146：新连接立即发首枚 hb（同时清 miss 计数）
      this.hbMiss = 0;
      console.log(`[cloud] bridge connected ${this.tag} (dev=${this.identity.relayDev})`);
      // 闪断自愈：桥链路闪断不该连累每台设备重新 hello——后台网页标签会被浏览器
      // 冻结定时器发不出 ping，下行将黑洞到手动刷新。重连后立即按各设备 lastSeq
      // 主动补发；设备自身已掉线时桥回 ROUTE_MISS，走原有下线标记路径。
      // DEV-151：重放循环抽出 replayResumeOnOpen（单测直驱面）。
      this.replayResumeOnOpen();
      // #384b 扫码登录 ack 补发：grant 命令到达时若本桥恰好断连（桥闪断/部署踢连接），
      // pair_ack 静默丢失，电脑端永远等不到。桥重连 open 后对近 60s 的 grant 补发一次
      // （幂等：手机重复授权/网页重复收 ack 都无害）
      if (this.pendingGrantAcks.size) {
        const acks = [...this.pendingGrantAcks.keys()];
        console.log(`[cloud] replay ${acks.length} login ack(s) after bridge reconnect`);
        for (const dev of acks) this.sendSealed(dev, {
          t: "pair_ack",
          relay_dev: this.identity.relayDev,
          relay_pubkey: this.identity.keypair.publicKey,
        });
      }
      // T1a 租户握手（CCR_TENANT=1 时）：未登录且持有邀请码→login_req（携公钥，
      // 桥侧校验后签发设备 token）；已登录→cloud-peers.json 上报一次每进程
      //（存量迁移数据源，PRD §4.5——桥主确认收编入租户）
      this.tenantHandshake();
      // X1 密封 xmsg（CCR_XMSG=1 时）：桥（重）连即发现对端 relay 公钥（disc→RELAYS）
      // + outbox 补发泵（断线补发零重——对端 msg_id seen 幂等承接，PRD §4.8）
      if (process.env.CCR_XMSG === "1") {
        this.send({ to: "*", data: { t: "disc" } });
        try { this.mgr.xmsgFlush?.(); } catch { /* 尽力而为 */ }
      } else if (this.cfg.accountToken) {
        // W-ACCOUNT 件二补（件三实施审查实锤）：账号模式开门即发现——acctRelays 全靠
        // RELAYS sa 条目驱动，不发 disc=同账号互见死链（XMSG 门外的账号 relay 零发现）
        this.send({ to: "*", data: { t: "disc" } });
      }
    });
    ws.on("message", (raw) => {
      this.lastRecv = Date.now();
      // #146：任何应用层文本帧（hb_ack/事件/ROUTE_MISS/旧桥的 bad frame ERROR）都
      // 证明端到端通路活着——协议层 pong 不算（CF edge 会代答，恰是事故根因）
      this.hbMiss = 0;
      // 帧处理整体兜底（L3）：onFrame 内任意 throw（如非法 base64 公钥进 devId）
      // 会沿 ws 回调裸抛崩进程（公共桥上一帧即可触发重启循环）——吞掉并记日志
      try {
        this.onFrame(String(raw));
      } catch (err) {
        console.log(`[cloud] frame handler error via ${this.tag}:`, err);
      }
    });
    ws.on("pong", () => {
      this.lastRecv = Date.now();
    });
    ws.on("error", () => undefined); // close 会跟着触发，统一在那处理
    ws.on("close", () => {
      clearTimeout(bootGuard);
      if (this.ws === ws) {
        console.log(`[cloud] bridge disconnected ${this.tag}, retry in ${this.delayMs}ms`);
        // DEV-151 纵深防御：parked 设备不入重放队（当前拓扑 parked 必 inactive，此为
        // active 谎言态的双保险——重放侧 resumePhone 入口守卫统一承保）
        for (const [dev, st] of this.phones) {
          if (st.active && !this.parkedDevices.has(dev)) this.resumeOnOpen.add(dev);
          st.active = false;
        }
        for (const [dev, st] of this.wanWatches) {
          if (st.active && !this.parkedDevices.has(dev)) this.resumeOnOpen.add(dev);
          st.active = false;
        }
        this.ws = null;
        this.timer = setTimeout(() => this.connect(), this.delayMs);
        this.delayMs = Math.min(this.delayMs * 2, 15_000) /* [W-LINKQUALITY] 提速②：断线重试封顶同 15s */;
        if (this.wokeByProbe) { this.wokeByProbe = false; this.lastWakeFailAt = Date.now(); } // DEV-205 审查修 R1：唤醒失败折算入闸（假阳形态不再 1s/轮空转）
        this.startProbe(); // DEV-205：退避等待期 TCP probe——通路恢复即提前唤醒 connect
        // [W-LINKQUALITY] 段②记账：drop（断因优先 lqDropReason——boot-guard 等；否则
        // ws-close）+存活时长
        try {
          const now = Date.now();
          appendLinkEvent(this.cfg.dataDir, { ts: now, src: "bridge", kind: "drop", reason: this.lqDropReason || "ws-close", ...(this.lqOpenAt > 0 ? { connectedMs: now - this.lqOpenAt } : {}) });
          if (this.lqDropAt === 0) this.lqDropAt = now;
          this.lqOpenAt = 0;
        } catch { /* 遥测尽力而为 */ }
      }
    });
  }

  // DEV-205（DEV-198 S3-R1 回执 P2-1 转产）：relay 腿网络恢复事件驱动快路径。
  // 根因：CloudClient 重连纯定时退避 1→2→4→8→15s 封顶，长空窗断联（refused 8s 级）
  // 恢复点落在退避长尾——harness 实测 6992/7017/7020ms，超「恢复 ≤5s」承诺线；手机腿
  // 有 A1 对等件（expo-app store.ts NetInfo 连通翻真→清退避直连），relay 腿（无头守护
  // 进程，无 NetInfo 类事件源）此前缺位。补齐口径＝把「网络恢复」变成事件：退避等待期
  // 对桥 host:port 周期 TCP probe（缺省 1s 档，CCR_CLOUD_PROBE_MS 可调），三次握手
  // 即通 → 提前唤醒 connect，恢复压回 ~1s 级。
  // 不变量（防抖动风暴）：probe 只做「提前唤醒」，绝不改退避档位——delayMs 的置 1000
  // 只在 ws open（真链路建立）处，翻倍只在失败处，本块零触碰；探测失败（拒连/DNS 悬/
  // 超时）静默复探不产日志噪音——退避原节奏照跑，probe 快路径失效即回到修前行为。
  // 假阳两形态（审查修后均有界，勿只记其一）：
  // ① 快失败形态（CF edge 恒通、源站死——生产主拓扑最常见的中间态）：TCP probe 恒
  //    ok 而 ws upgrade 毫秒级速败。由「唤醒闸」治理（lastWakeFailAt，见字段注）：
  //    probe 唤醒的尝试失败后，须等满当前退避档才许再唤醒——尝试率稳态精确回落修前
  //    （修前实测该形态 14 次/14s 的 1s/轮风暴即此根因）；真恢复点的首次唤醒不受影响
  //    （refused 断联期 probe 恒败，闸债已被「通路翻死清零」冲销）。
  // ② 挂死形态（黑洞：accept 不转发）：probe 假阳唤醒的 connect 悬在 CONNECTING 由
  //    既有 15s bootGuard 掐掉走统一 close→重连，~16s/轮（修前挂 15s+退避 15s≈30s/轮，
  //    反而更快）且单在飞挂死 socket 有界；真恢复时在途握手直接复活（S1B 实测 52ms）。
  private probeTarget(): { host: string; port: number } | null {
    try {
      const u = new URL(this.url ?? this.cfg.cloudUrl);
      if (!u.hostname) return null;
      const port = Number(u.port) || (u.protocol === "wss:" ? 443 : 80);
      // 审查修（P3）：WHATWG URL 对 IPv6 字面量的 hostname 保留方括号（"[::1]"），而
      // net.connect 对带括号 host 走 dns.lookup 即 ENOTFOUND——剥壳后与 ws 库同源可达
      return { host: u.hostname.replace(/^\[/, "").replace(/\]$/, ""), port };
    } catch {
      return null; // URL 解析不出（配置异常）——探测自让路，退避原样
    }
  }
  private startProbe(): void {
    if (this.probeBusy || this.stopped) return; // 单飞：close 重入/多路唤起不叠链
    if (Number(process.env.CCR_CLOUD_PROBE_MS) === 0) return; // 显式 0=关闭（止血开关——应急时砍快路径回修前行为）
    const target = this.probeTarget();
    if (!target) return;
    this.probeBusy = true;
    const gen = ++this.probeGen; // 审查修 R2：链世代号——本链身份，换代即自灭
    const rawMs = Number(process.env.CCR_CLOUD_PROBE_MS);
    // 下限 250ms 防误配自伤（=1 实测千次/s 桥口连接）、上限 60s 防静默失效
    const probeMs = Math.min(Math.max(rawMs > 0 ? rawMs : 1_000, 250), 60_000);
    const tick = (): void => {
      this.probeTimer = null;
      if (gen !== this.probeGen) return; // 旧链残拍：换代即退场，不碰新链状态/不复活
      if (this.stopped || this.ws !== null) { this.probeBusy = false; return; } // 已在连/已收工——探测让位
      const sock = tcpConnect({ host: target.host, port: target.port });
      let settled = false;
      const done = (reachable: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(kill);
        try { sock.destroy(); } catch { /* 已关 */ }
        if (gen !== this.probeGen) return; // 旧链在飞探针：销毁即退场，绝不复排 timer（审查修 R2 击穿面）
        // stopProbe 残拍分诊：close()（stopped）／connect() 已接管（ws 在场）——链就此终结
        if (this.stopped || this.ws !== null) { this.probeBusy = false; return; }
        if (reachable) {
          // 唤醒闸（审查修 R1）：距上次「probe 唤醒失败」未满当前退避档＝TCP 通而 ws 速败
          // 的假阳形态——不唤醒（退避拍照跑，封顶节奏不被架空），静默续探承载真恢复点
          if (Date.now() - this.lastWakeFailAt < this.delayMs) {
            this.probeTimer = setTimeout(tick, probeMs);
            this.probeTimer.unref?.();
            return;
          }
          this.probeBusy = false;
          if (this.timer) { clearTimeout(this.timer); this.timer = null; } // 只取消未触发的退避拍，档位语义不动
          console.log(`[cloud] bridge probe ok (${target.host}:${target.port}), reconnecting early (backoff ${this.delayMs}ms skipped)`);
          this.wokeByProbe = true;
          this.connect();
          return;
        }
        // 静默复探：拒连/超时＝通路未恢复，属退避期常态，不产日志噪音；通路翻死同时
        // 冲销唤醒闸债（上一轮假阳的失败不该记到新一轮恢复头上——S1A 恢复点零延迟）
        this.lastWakeFailAt = 0;
        this.probeTimer = setTimeout(tick, probeMs);
        this.probeTimer.unref?.();
      };
      const kill = setTimeout(() => done(false), 2_000); // 整体看门狗：DNS 悬/丢包型黑洞兜底，防探针挂死叠仓
      kill.unref?.(); // 审查修（P3）：与 probeTimer 对称 unref，不拖进程退出
      sock.once("connect", () => done(true));
      sock.once("error", () => done(false));
    };
    this.probeTimer = setTimeout(tick, probeMs); // 首探不抢 close 同拍：断点刚失败，1s 后再探
    this.probeTimer.unref?.();
  }
  private stopProbe(): void {
    this.probeGen++; // 换代：在编链与其在飞探针全部失势（done/tick 比对 gen 不匹配即退场）
    if (this.probeTimer) { clearTimeout(this.probeTimer); this.probeTimer = null; }
    this.probeBusy = false;
  }

  // 出站链路心跳：10s 协议层 ping 保活 NAT 映射；无任何回包说明对端/路径已死
  // （半开 TCP 不触发 close），主动 terminate 走统一重连路径。
  // DL-P1-6（2026-11-27 台账·云桥节律性断连）：判死分支的可达面=**事件循环滞胀**
  //（5s tick 发不出 ping → lastPingAt 停走 + 零收包双条件齐）——CF edge 会自动代答
  // 协议层 pong，真半开/CF 回收链路一直由 #146 应用层端到端探活（连续 3 轮 hb 无
  // ack）承载，不经本分支。原单窗 24s 滞胀即 terminate：生产实证每 15-20min 一次
  // heartbeat timeout 节律断连（terminate-reconnect downtime ~4.8s/次且触发设备表
  // auto-resume，与恢复死循环互为放大器）。改连续 N 窗才断（缺省 N=2 → 滞胀容忍
  // 24s→48s）：瞬时滞胀不再斩断健康链路，真死链路由应用层探活照常兜底。
  // CCR_CLOUD_PONG_MISS_N 可调（1=旧行为）。
  private startHeartbeat(): void {
    if (this.hbTimer) return;
    this.hbTimer = setInterval(() => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      // 只在「ping 出去但 pong 没回来」时判死：业务空闲（手机挂另一座桥、网页后台
      // 冻结）不算链路死——此前按任意收包计时，安静 25s 即掐线，CF 桥闪断循环根因。
      // DL-P1-6：判死阈值=24s×N（连续 N 窗无回包才断）——单窗尖峰容忍
      const missN = pongMissLimit();
      const silenceMs = Date.now() - this.lastRecv;
      if (this.lastPingAt > 0 && Date.now() - this.lastPingAt > 24_000 && silenceMs > 24_000 * missN) {
        console.log(`[cloud] heartbeat timeout (pong missing ${Math.round(silenceMs / 1000)}s > 24s×${missN}), terminating for reconnect`);
        ws.terminate();
        return;
      }
      if (this.lastPingAt === 0 || Date.now() - this.lastPingAt >= 10_000) {
        this.lastPingAt = Date.now();
        ws.ping();
      }
      // #146 应用层端到端探活：CF edge 代答协议层 ping/pong（控制帧不透传源站），
      // 业务空闲时 edge→cloudflared→桥 后段被回收，上面的 pong 检测被半开 TCP 骗过
      // ——手机 hello 全部 ROUTE_MISS 而本机毫不知情（2026-09-22 输出物栏断粮事故：
      // 桥 connected 后 2 分钟桥侧零连接、本侧 TCP 仍 ESTABLISHED 无断连日志）。
      // 文本帧 CF 必透传：周期发 {t:"hb"}，桥回 {t:"hb_ack"}（旧桥回 bad frame ERROR
      // 同样是端到端文本帧，检测等效）；任何应用层收包即清零 miss。连续 3 轮无任何
      // 回包 = 链路已死，terminate 走统一重连（新握手即重建 CF 后段路由，open 时
      // resumeOnOpen 自动向设备补发）。CCR_CLOUD_HB_MS 可收紧（测试用）
      const hbMs = Number(process.env.CCR_CLOUD_HB_MS) > 0 ? Number(process.env.CCR_CLOUD_HB_MS) : 20_000;
      if (this.lastHbAt === 0 || Date.now() - this.lastHbAt >= hbMs) {
        this.lastHbAt = Date.now();
        this.hbMiss += 1;
        this.send({ t: "hb" });
        if (this.hbMiss >= 3) {
          console.log("[cloud] app heartbeat dead (3x hb unacked), terminating for reconnect");
          ws.terminate();
          return;
        }
      }
      // B1：桥链路健康时才扫设备活性——断线窗 active 已被 close 处理置 false、
      // resumeOnOpen 接管（90s 窗远大于桥重连 p95 6.5s，闪断不误伤）；探测对死桥无意义
      this.scanDeviceLiveness();
    }, 5_000);
    this.hbTimer.unref?.();
  }

  private send(frame: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
  }

  // 多桥并行时的日志标签（桥 host）
  private get tag(): string {
    try {
      return new URL(this.url ?? this.cfg.cloudUrl).host;
    } catch {
      return "?";
    }
  }

  // 云通道是否有已 hello 的手机（提问/权限门控的"手机在线"判定要计入）
  hasActivePhones(): boolean {
    for (const st of this.phones.values()) if (st.active) return true;
    return false;
  }

  private sendSealed(dev: string, obj: unknown): boolean {
    // P0 云桥三号：parked 设备停推（每帧必 miss 的僵尸不烧桥——健康设备的下行
    // 不再被它引发的换桥踢断；hello 到达 unpark 即恢复）
    if (this.parkedDevices.has(dev)) return false;
    const peer = this.identity.peers.get(dev);
    if (!peer) return false;
    this.send({ to: dev, data: seal(obj, peer.pubkey, this.identity.keypair.secretKey) });
    return true;
  }

  // B1（DEV-107）：任何上行密封帧（hello/ping/命令三形）到达即刷新设备活性证据锚。
  // 解封失败/未配对帧不刷——「密钥对不上」的设备不算到达（看门狗应尽快停推）
  private touchDev(dev: string): void {
    const st = this.phones.get(dev);
    if (st) st.lastSeenAt = Date.now();
  }

  // B1（DEV-107 S2-B·R5 根修）：设备活性看门狗。R5 形态：手机 TCP 被边缘静默回收/
  // ROM 杀进程后桥路由位仍在，relay 下行 ws.send 入黑洞**不回 ROUTE_MISS**——
  // active 恒 true、lastSeq 照推（诊断报告 ph-6b8774 断联 50 天的静默丢失面）。
  // 判定：仅凭「上行帧静默」——hello/ping/命令任何密封帧到达即 touchDev 刷新。
  // 动作：置 inactive（onEnv 停推=停止向黑洞推进 lastSeq）+ 复用 miss 补发器按
  // routeRetryDelayMs 退避补发一发 silent 探测（resumePhone silent=true：不置
  // active 不 touchPeer——防「探测已发」表象把推送重新灌回黑洞；设备真活着靠
  // 下一拍 hello/ping 走正常恢复链复活）。
  // park 账零触碰（本路径不经 miss 计数——风暴窗 parks 计数不涨的验收锚）。
  private scanDeviceLiveness(): void {
    const staleMs = deviceStaleMs();
    const now = Date.now();
    for (const [dev, st] of this.phones) {
      if (!st.active || this.parkedDevices.has(dev)) continue;
      if (now - st.lastSeenAt <= staleMs) continue;
      st.active = false;
      console.log(`[cloud] device stale (${Math.round((now - st.lastSeenAt) / 1000)}s no upstream), mark inactive: ${dev}`);
      // 补发起点与 miss 腿同口径：账本回退 20 帧覆盖在飞窗，客户端按 last_seq 去重
      this.scheduleRouteRetry(dev, Math.max(1, st.lastSeq - 20), "liveness stall", true);
    }
  }

  // S4（relfix-s）：桥连接是否开放——send() 对非 OPEN 是静默 no-op，sendSealed 在
  // 桥断开时会**假成功**（pushImportTo 注释同款陷阱）；uncertain 判定必须实查状态
  private bridgeOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** S4 uncertain 回执入队待确认（写已执行+回执未达=成功未知）：恢复链 flush 重投。 */
  private queueUncertainAck(dev: string, commandId: string, ack: CommandAckPayload, wan = false): void {
    const now = Date.now();
    if (this.pendingAcks.size > 200) {
      for (const [id, e] of this.pendingAcks) if (now - e.queuedAt > 600_000) this.pendingAcks.delete(id);
      while (this.pendingAcks.size >= 200) this.pendingAcks.delete(this.pendingAcks.keys().next().value as string);
    }
    this.pendingAcks.set(commandId, { dev, wan, ack, queuedAt: now });
    console.warn(`[cloud] S4 uncertain ack 入队待确认：${commandId}（写已执行，回执未达 dev=${dev}${wan ? "/wan" : ""}，恢复链重投）`);
  }

  /** S4 恢复链 flush：hello/ping 恢复时重投该设备全部待确认回执——投出即出队；
   * 桥仍断则留队等下次。与客户端同 id 超时重发并存时由 mgr 幂等重放承接
   * （duplicate 标记），无双重执行面（MUL-4257 防双 claim 的 cc-deck 形态）。 */
  private flushUncertainAcks(dev: string): void {
    if (this.pendingAcks.size === 0) return;
    for (const [id, e] of this.pendingAcks) {
      if (e.dev !== dev) continue;
      const sent = e.wan ? this.sendWan(dev, { type: "COMMAND_ACK", ...e.ack }) : this.sendSealed(dev, { type: "COMMAND_ACK", ...e.ack });
      if (sent && this.bridgeOpen()) {
        this.pendingAcks.delete(id);
        console.log(`[cloud] S4 uncertain ack 重投确认：${id} → dev=${dev}`);
      }
    }
  }

  // 未配对设备的帧此前静默丢弃：对端不知道自己已被除名，只能永远卡"连接中"
  // 并按心跳节奏刷帧。回一帧明文 pair_nack（此时不知道对方公钥、无法加密），
  // 浏览器据此显示"未配对"并停止重试。每设备 60s 限一帧，防心跳放大成刷屏。
  private notifyUnpaired(dev: string, reason: string): void {
    const now = Date.now();
    if (now - (this.unpairedNotice.get(dev) ?? 0) < 60_000) return;
    this.unpairedNotice.set(dev, now);
    this.send({ to: dev, data: { t: "pair_nack", error: reason } });
  }

  // 0.4.4 跨网回传（COMMAND_IMPORT_PUSH 的云层执行器）：把手机挑的连接条目密封后
  // 投给出示合并码的网页/exe 端。目标端此时多半未配对——没有 peer 条目，但码内
  // 公钥就是收件人钥匙（手机侧已校验 dev=pk 派生），直接对 pk 密封。在线判定 =
  // phones 活跃（已 hello）或 SIGHTING_TTL_MS 内有 pair_req 信标；离线返回 false 让
  // 手机端 ACK 得到人话错误。多桥排序由 index.ts 两遍扫描负责（活跃桥优先）
  pushImportTo(dev: string, pubkey: string, payload: Record<string, unknown>): boolean {
    // 桥断开时 send() 是静默 no-op——不检查就返回 true 会让多桥循环短路出假成功
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    const st = this.phones.get(dev);
    const seen = this.wbSightings.get(dev) ?? 0;
    const online = !!st?.active || Date.now() - seen < SIGHTING_TTL_MS;
    if (!online) return false;
    if (this.wbSightings.size > 200) {
      const now = Date.now();
      for (const [d, ts] of this.wbSightings) if (now - ts > SIGHTING_TTL_MS) this.wbSightings.delete(d);
    }
    this.send({ to: dev, data: seal(payload, pubkey, this.identity.keypair.secretKey) });
    return true;
  }

  // 多桥投递排序用（index.ts 两遍扫描）：目标是否在本桥持有活跃 hello 连接——
  // 活跃桥必发必达，sighting 桥只代表"近期见过"，排后兜底
  hasActiveDev(dev: string): boolean {
    return this.phones.get(dev)?.active === true;
  }

  // #325 扫码登录：已配对手机扫了网页端出示的二维码后，经此方法把会话公钥升格为
  // 新已配对 peer 并主动推 pair_ack（与 6 位码 pair_req 成功路径同构——网页端
  // 收到即落成云源，全程免输码）。多桥场景各桥都发：页面只连了其中一座，
  // 未命中桥的帧自然丢弃；addPeer 在共享 identity 上做幂等
  grantLogin(dev: string, pubkey: string, name: string): boolean {
    if (!this.identity.peers.get(dev)) {
      this.identity.addPeer(dev, { pubkey, name, paired_at: Date.now() });
      console.log(`[cloud] login granted dev=${dev} name=${name} via ${this.tag}`);
      // 议题①/§6.3 补偿：扫码授权也是新设备获得全权——同样广播提醒持有者
      this.bus.emitTransient("PAIRED_DEVICE", { dev, name, action: "add" });
    }
    this.pendingGrantAcks.set(dev, Date.now());
    if (this.pendingGrantAcks.size > 50) {
      const now = Date.now();
      for (const [d, ts] of this.pendingGrantAcks) if (now - ts > 60_000) this.pendingGrantAcks.delete(d);
    }
    this.sendSealed(dev, {
      t: "pair_ack",
      relay_dev: this.identity.relayDev,
      relay_pubkey: this.identity.keypair.publicKey,
    });
    return true;
  }

  // 议题①踢除联动：先发明文 pair_nack 让设备立即「失联 + 停止重连」（复用未配对
  // 提示协议，但不吃 notifyUnpaired 的 60s 节流——管理员动作必须直达；设备此刻
  // 离线则帧自然丢失，它下次心跳会落入 drop-frame 分支再收一条），再停发下行。
  // peers 移除在 index.ts 的 kicker 里先做（identity.removePeer），这里只管通道侧。
  // 幂等：对不在 peers/phones 的 dev 调用无副作用（桥回 ROUTE_MISS 丢弃）
  kickPeer(dev: string): void {
    this.send({ to: dev, data: { t: "pair_nack", error: "已被管理员移除，请重新配对" } });
    this.phones.delete(dev);
    this.wanWatches.delete(dev);
    this.resumeOnOpen.delete(dev);
  }

  // DEV-151：桥重连补发重放抽出为独立方法——原在 connect() 的 open 回调内联，单测
  // 不可直驱；抽出后 O 组直驱面钉「重放路由必经守卫化入口」的接线（park 守卫在
  // resumePhone 入口统一承保，见下）。
  private replayResumeOnOpen(): void {
    if (!this.resumeOnOpen.size) return;
    const devs = [...this.resumeOnOpen];
    this.resumeOnOpen.clear();
    console.log(`[cloud] auto-resume ${devs.length} device(s) after bridge reconnect: ${devs.join(",")}`);
    for (const dev of devs) {
      if (this.phones.has(dev)) this.resumePhone(dev, this.phones.get(dev)?.lastSeq ?? 0);
      else if (this.wanWatches.has(dev)) this.resumeWan(dev, this.wanWatches.get(dev)?.lastSeq ?? 0);
    }
  }

  // 手机激活/恢复：缓冲内按 last_seq 补发，否则全量 SNAPSHOT（hello 与 ping-resume 共用）。
  // 全量恢复 = 单帧 SNAPSHOT 携带预算内日志（每会话最近 K 条 + 总字节上限，与 LAN 的
  // ws-server 同一构建）。#408（2026-09-09 断连死循环根因）：此前日志逐条 SESSION_LOG
  // 密文流式补发，历史涨到数千条时恢复即洪峰——CF 桥限流器把 relay 连接踢掉 → 重连 →
  // auto-resume 再补 → 自喂养死循环；更早版本全量内联单帧则撞 CF Workers ws 1MiB 单帧
  // 硬限。预算单帧两头都封死：无洪峰、帧有界（明文 ≤512KB → 密文 ~700KB < 900KB）。
  private resumePhone(dev: string, lastSeq: number, opts?: { silent?: boolean }): void {
    // DEV-151（DEV-150 审查 P2 转修）：parked 守卫上提入口——一处覆盖定时器回调／
    // resumeOnOpen 重放／ping 三路（原仅定时器回调侧有守卫）。park 语义 = 下行路由
    // 已判死，一切补发与状态复活停摆；上行密封帧（ping）不受 sendSealed 的 park
    // 门控，若照走非静默补发会盲置 active=true（hasActivePhones 谎言＋onEnv 把推送
    // 重新灌回黑洞）＋touchPeer 污染设备清单 last_seen 证据链。hello 是唯一解 park
    // 通道（调用前已 parkedDevices.delete，不受本守卫影响）；parked 设备真活靠 pong
    // 饥饿→重连→hello 正常恢复链自愈。
    if (this.parkedDevices.has(dev)) return;
    // B1：silent=true = 看门狗探测腿（R5 静默黑洞形态无任何反馈）。补发后**不置
    // active**：置真会把 onEnv 推送重新灌回黑洞，90s 一轮永远停不下来（验收锚
    // 「真机杀 App 后 ≤2min 停止向黑洞推进 lastSeq」会被自证伪）。设备真活着会在
    // 下一拍 hello/ping 走正常恢复链复活；touchPeer 同理跳过——探测≠设备到达，
    // 设备清单 last_seen 证据链不失真
    const silent = opts?.silent === true;
    this.phones.set(dev, { lastSeq, active: !silent, lastSeenAt: Date.now() });
    if (!silent) this.identity.touchPeer(dev); // 议题①：last_seen 内存态更新（设备清单在线点）
    this.flushUncertainAcks(dev); // S4（relfix-s）：恢复链先重投待确认回执（成功未知收敛）
    const replay = lastSeq > 0 && !this.bus.isBeyondBuffer(lastSeq) ? this.bus.replayAfter(lastSeq) : null;
    // 落后太多 = 设备冷启动（内存空但持久化了旧 seq）：增量事件只能更新已知会话、
    // 建不出列表，且上千帧补发挤占桥带宽——超过阈值直接 SNAPSHOT 全量重建
    if (replay && replay.length <= REPLAY_FAST_MAX) {
      // B2①：分块让路泵——RECONCILE/板摘要对账尾巴在全部 replay 帧之后（补发在前的
      // 对账语义依赖此顺序，泵内 sendTail 承接）
      this.startReplayDrain(
        dev,
        replay,
        (env) => this.sendSealed(dev, env),
        () => {
          // #265 增量续传对账：快路径无 SNAPSHOT，补发 SESSIONS_RECONCILE 清集合外陈旧卡
          this.sendSealed(dev, buildSessionsReconcile(this.mgr, this.extra?.relayName?.()));
          // boardfresh 治本：板摘要对账（云桥腿断窗板变更/relay 重启直写兜底路零帧补不到）
          const bd = buildBoardsDigest();
          if (bd) this.sendSealed(dev, bd as unknown as Parameters<typeof this.sendSealed>[1]);
        },
      );
      return;
    }
    // W-CLOUD③：快照总量自适应夹紧。#408 只给日志上了预算（512KB），快照其余载荷
    //（sessions/experience/rules/projects/acceptances…）不受它管——随数据增长单帧
    // 会顶穿 CF 桥 1MiB 硬限，手机整帧收不到=hello 循环（2026-10-12 凌晨生产实锤：
    // 手机 hello last_seq=0 反复、lastSeq 永不推进）。三级夹紧：序列化实测 >700KB
    // 先砍半日志预算重装；仍超则裸快照（会话状态必达，日志放弃，logs_truncated
    // 全量标记——客户端本就接受截断语义）。串行化成本 ~400KB×至多 2 次，恢复是
    // 低频动作，可接受
    const snapSeq = this.bus.lastSeq();
    // B2②（DEV-107）：sessions 单次构建、探测/实发同引用——此前 probe/probe2/实发
    // payload 各自 withRelaySource(mgr.snapshot()) 重算重序列化同内容（#408 注「至多
    // 2 次」实为 ×3）；快照路径在恢复链上是热路径，三遍全量序列化本身就把事件循环
    // 压出滞胀（B2① 剪 replay 环，本件剪快照环）。夹紧语义不变，探测口径不变
    //（sessions+logs 两大键实测）
    const snapSessions = withRelaySource(this.mgr.snapshot(), this.extra?.relayName?.());
    (this as any).__lastSnapSessions = snapSessions; // boot.loaded 计数源（原 IIFE 同款）
    const snapLogs = this.clampSnapshotLogs(snapSessions, this.mgr.buildSnapshotLogs());
    const snapshot: Envelope = {
      seq: snapSeq,
      session_id: "",
      ts: Date.now(),
      type: "SNAPSHOT",
      // relay_dev 随云通道快照自报（与 ws-server 的 LAN 快照同源，#401 补强）：客户端
      // 据此确认/补齐条目身份标记——云桥在线时同机的 LAN/云桥双条目也能归并。
      // wan_dev（F7）：手机据此拼手表 /wan 连接配置的 dev 段（凭据即 dev）；
      // 旧客户端忽略多余字段，向前兼容
      payload: {
        // W-SRC2 #134：per-session relay_source 根修（与 ws-server LAN 快照同源，#117 教训）
        sessions: snapSessions, // B2②：与探测同一次构建（原三遍重算收口）
        logs: snapLogs.logs,
        ...(Object.keys(snapLogs.logs_truncated).length ? { logs_truncated: snapLogs.logs_truncated } : {}),
        server_time: Date.now(),
        schema_version: SNAPSHOT_SCHEMA_VERSION,
        boot: { phase: this.mgr.bootDataReady ? "ready" : "loading", loaded: snapSessions.length }, // bootfast2-r1 P2-3
        review_seat: reviewSeatSnapshotPayload(), // W-REVIEWSEAT：云通道快照同键（#117 教训——云桥手机同享评审池配置面）：云通道快照补 boot 相位（#117 同步教训——云桥手机/网页同享 loading 可感）
        relay_dev: this.identity.relayDev,
        wan_dev: this.identity.wanDev,
        acct_relays: [...this.acctRelays.values()].map((x) => ({ dev: x.dev, name: x.name || x.dev, rk: x.rk, online: true })), // W-ACCOUNT：phone 云通道同键（#117 教训——与 LAN 口同源；rk 供手机端点连免码配对）
        acct_bound: !!this.mgr.cfg.accountToken, // DEV-41 #117 补齐：relay 已绑账号标记（LAN 口同源同式——console 云通道端无 localStorage 凭据时触发再水化）
        relay_devices: ((globalThis as any).__ccRelayDevices?.() ?? []), // DEV-41 #117 补齐：连接设备台账（ws-server 挂口同源——云通道端设置页「客户端」模块数据源）
        design_docs: ((globalThis as any).__ccDesignDocs?.() ?? []), // DEV-41 #117 补齐：设计文档清单（ws-server 挂口同源）
        pm_duty: this.mgr.pmDutyStatus(), // DEV-41 #117 补齐：pm 值守面（org pm claim 接管后云手机即时感知——X0 件6）
        // #71 输出物开关（与 ws-server 直连快照同源）：云通道手机 tab 同样跟随
        deliverables: readPluginConfig().deliverables,
        // W2-1 用量额度（DEV-71）：与 ws-server 直连快照同源同步（#117 教训——云桥
        // 手机同享额度面；index.ts 挂 __ccQuotaPayload 读口）
        usage_quota: ((globalThis as any).__ccQuotaPayload?.() ?? null),
        // #137 三步方案②：验收单待填态汇总（与 ws-server 直连快照同源同步）
        acceptances: listAcceptances(),
        // #212 允许并记住：规则全量（与 ws-server 直连快照同源同步，#117 教训）
        allow_rules: this.mgr.allowRules.list(),
        // #17 第二批：雇员独立家设置（与 ws-server 直连快照同源同步，#117 教训——
        // 云桥手机设置页同样要读 source 判锁定态）
        settings: this.mgr.employeeHomeState(),
        // W-MODE 协作模式（与 ws-server 直连快照同源同步，#117 教训——云桥手机
        // 设置页开关回显；no-leader 时 sessions 已由 mgr.snapshot() 过滤锚卡）
        collab_mode: this.mgr.collabMode(),
        // #240 W-LEADERHIDE：锚 Leader 会话 id（与 ws-server 直连快照同源同步）
        leader_session_id: this.mgr.leaderSessionId(),
        // [W-RETIRED] 退休成员会话名单（与 ws-server 直连快照同源同步，#117 教训）
        // ——端上会话列表默认隐藏/归档分组；sessions 照常全量下发不滤（历史可查）
        retired_session_ids: this.mgr.retiredMemberSids(),
        retired_entries: this.mgr.retiredMemberEntries(), // [W-SEAT-SEMANTICS] 富化双载（云通道同步带成因）
        // DEV-254 收纳来源开关（与 ws-server 直连快照同源同步，#117 教训——云桥手机
        // 同享开关态与隐藏集；R2：sessions 照常全量不滤，隐藏集止步下发面）
        collect: this.mgr.collectSwitches(),
        client_hidden_session_ids: this.mgr.clientHiddenSessionIds(),
        // M13-2 v2 投影协议能力位（与 ws-server 直连快照同源同步，#117 教训——云桥
        // 手机与 LAN 端同判五态渲染/delta merge 分支；WAN 极简集不带）
        // P81-9 kill-switch off：permission 摘要停发（与 ws-server 直连快照同源同步，
        // #117 教训）；engine_catalog 属 #75 线不受开关影响
        source_capabilities: { projection_v2: true, ...(permissionPolicyEnabled() ? { permission: permissionCapabilitiesSummary() } : {}), engine_catalog: engineCatalogSummary(this.mgr.cfg.model) },
        // #26 M2 组织：项目组索引 + 待决确认单（与 ws-server 直连快照同源同步，#117 教训）
        projects: listGroups(),
        org_confirms: listPendingConfirms(),
        // P0 板持久信道（夜审 B2-F1）：与 ws-server 直连快照同源同步（#117 教训）——
        // 云桥手机端断连重连同样靠快照全量追平；体积守卫见 listBoards（云帧 1MiB 硬限，
        // 42KB 实测远安全）
        ...(() => { const b = listBoards(); return b === null ? {} : { boards: b }; })(), // 守卫弃发=键缺席（旧 relay 形态，单次读盘）；空数组也下发=能力位
        // W-EXPP2 经验库：全量条目锚定帧 + 总开关（与 ws-server 直连快照同源同步，
        // #117 教训——云桥手机经验分节同样靠快照兜底；空数组也下发）
        experience: listExperience(),
        experience_enabled: readPluginConfig().experience,
        // W-RULES2 团队铁律库：全量条目锚定帧 + 总开关（与 ws-server 直连快照同源同步，
        // #117 教训——云桥手机规则分节同样靠快照兜底；空数组也下发）
        rules: listRules(),
        rules_enabled: readPluginConfig().rules,
        // #018-R1c 决策通知账（与 ws-server 直连快照同源同步，#117 教训——云桥手机
        // 通知列表同样靠快照兜底；空数组也下发）
        notifications: this.mgr.notificationsList(),
        // [W-AWAITUSER] 待拍板三源聚合清单（与 ws-server 直连快照同源同步，#117
        // 教训；mgr.pendingUserActionsList() 单口构建，空数组也下发=能力位）
        pending_user_actions: this.mgr.pendingUserActionsList(),
        // W-AGGREGATE-V2 刀1：目录→归一 origin（云通道快照同步携带，#117 教训；空对象=能力位）
        dir_origins: this.mgr.dirOriginsList(),
        // relay 本机平台（#8）：与 ws-server 直连快照同源同步（#117 教训：云桥手机
        // 建会话的路径文案/盘符拦截同样需要；旧客户端忽略未知键）
        platform: process.platform,
        homedir: homedir(),
        models: listModels(this.mgr.cfg.model),
        // #117：云通道快照补 lan_hint/relay_name——#95/#100 此前只挂在 ws-server
        // 直连快照上，云通道手机收不到（LAN 角标恒☁️、默认名不生效的根因）
        ...(this.extra?.lanHint?.() ? { lan_hint: this.extra.lanHint() } : {}),
        ...(this.extra?.relayName?.() ? { relay_name: this.extra.relayName() } : {}),
      },
    };
    this.sendSealed(dev, snapshot);
  }

  // 单次补发 resume 定时器（B1 抽出共用）：W-CLOUD① 的 miss 反馈路径与 B1 看门狗
  // 主动探测路径同机——退避史/park 账/防环守卫（补发成功→active→不再叠加）单源。
  // reason 仅供日志对表（"miss"=桥回 ROUTE_MISS；"liveness stall"=B1 看门狗）。
  private scheduleRouteRetry(to: string, retryFrom: number, reason: string, silent = false): void {
    const prev = this.routeRetryTimers.get(to);
    if (prev) clearTimeout(prev);
    // DL-P1-6：三振史厚退避（30min 滑窗内 park 次数）——首犯 8s 照旧，反复
    // 出局设备 16s/32s/64s/128s 封顶：立即补发喂出的 miss→park→unpark→miss
    // 乒乓（wb-c896f2f3699b9e94 全天 ≥6 轮）降温
    const parks = (this.deviceParkAt.get(to) ?? []).filter((ts) => Date.now() - ts < 30 * 60_000);
    const delay = routeRetryDelayMs(parks.length);
    const t = setTimeout(() => {
      this.routeRetryTimers.delete(to);
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const s2 = this.phones.get(to);
      if (!s2 || s2.active) return; // hello/ping 已激活：无事可做
      // DEV-150：残余窗守卫——clearTimeout 挡不住「定时器已出队将执行」的腿；park 设备
      // 一律不补发（sendSealed 的 park 阻断只挡帧，挡不住 resumePhone 盲置 active 的
      // 状态污染）
      if (this.parkedDevices.has(to)) return;
      console.log(`[cloud] route retry after ${reason} (${Math.round(delay / 1000)}s backoff, parks=${parks.length}): resume ${to} from_seq=${retryFrom}${silent ? " (silent probe)" : ""}`);
      this.resumePhone(to, retryFrom, silent ? { silent: true } : undefined);
    }, delay);
    t.unref?.();
    this.routeRetryTimers.set(to, t);
  }

  private onFrame(text: string): void {
    let f: CloudFrame;
    try {
      f = JSON.parse(text) as CloudFrame;
    } catch {
      return;
    }
    // T1a 租户登录回帧（桥侧终结帧，非密封中转）：login_ok 落凭证（后续重连带
    // dtok）；login_err 人话指引（邀请码失效/限速/换钥冒名）；peers_report_ok 静默
    if (f.type === "login_ok") {
      const p = f as unknown as { token?: unknown; tenant?: unknown; exp?: unknown };
      if (typeof p.token === "string" && typeof p.tenant === "string" && typeof p.exp === "number") {
        this.identity.saveTenantCred({ tenant: p.tenant, token: p.token, exp: p.exp });
        console.log(`[cloud] tenant login ok tenant=${p.tenant} exp=${new Date(p.exp).toISOString()}（后续连接携带 dtok）`);
        // 同连接补一拍存量上报（G6：首登即可见 pending 面他设备——不等下次重连；
        // 幂等由桥侧「同 relay pending 替换」承接）
        const peers = [...this.identity.peers.entries()].map(([dev, e]) => ({ dev, pubkey: e.pubkey, name: e.name }));
        if (peers.length) this.send({ to: "*", data: { t: "peers_report", peers } });
      }
      return;
    }
    if (f.type === "login_err") {
      const p = f as unknown as { error?: unknown };
      console.log(`[cloud] tenant login rejected: ${String(p.error ?? "?")}——检查 CCR_TENANT_INVITE 邀请码（15min 时效/一码一设备），或向租户主重新索取`);
      return;
    }
    if (f.type === "peers_report_ok") return;
    // 桥告知目标手机不在线：标记下线等对方 ping/hello 恢复，避免持续向虚空加密下发
    if (f.type === "ROUTE_MISS" && f.to) {
      const to = f.to; // 窄化捕获（setTimeout 闭包内 TS 不保 string）
      const st = this.phones.get(to) ?? this.wanWatches.get(to);
      // W-CLOUDFIX（#149）：miss 风暴检测——30s 窗内第 3 个 miss 且期间零成功交互 →
      // 这条 bridge WS 的路由面已烂（手机 WS 半死占位/桥实例态异常），terminate 换
      // 落点。节流 30s 一脚（风暴期不连环踢）；阈值前手机真离线（正常 miss 1-2 次/
      // 设备级）不受影响——正常离线设备的 miss 由设备级 inactive 标记承接
      const nowMs = Date.now();
      // W-ZOMBIPARK：per-device 连续 miss 计数前置（miss 入口无条件——parked 除外；
      // 不看风暴窗/zombie 静默：僵尸第 1 秒就该被隔离）。阈值 3 直接触发 park，
      // 不经换桥——换桥 terminate 会把健康设备的下行一起踢断（本补丁的根因面）。
      // 「连续」语义：hello 到达清零（设备→relay 方向活=路由必通）；park 后残余
      // miss 不再计数（静默丢弃）
      if (!this.parkedDevices.has(to)) {
        const dm = (this.deviceMissCount.get(to) ?? 0) + 1;
        this.deviceMissCount.set(to, dm);
        if (dm >= 3) {
          this.parkedDevices.add(to);
          // DL-P1-6：park 史记账（30min 滑窗——补发退避依据）
          this.deviceParkAt.set(to, [...(this.deviceParkAt.get(to) ?? []).filter((ts) => nowMs - ts < 30 * 60_000), nowMs]);
          // DEV-150（DEV-149 §三-M2 根修）：只删 Map 条目=假清——已武装的补发定时器
          // 穿 park 照发，对 park 设备盲置 active=true（hasActivePhones 谎言＋桥重连被
          // active 谎言抬进 resumeOnOpen 纯空转）。先 clearTimeout 再删条目才是解除武装
          const pendingRetry = this.routeRetryTimers.get(to);
          if (pendingRetry) clearTimeout(pendingRetry);
          this.routeRetryTimers.delete(to); // 清 pending resume（park 后不补发）
          console.log(`[cloud] device parked early (miss x${dm}, pre-rotation): ${to}`);
        }
      }
      // 风暴统计（桥级信号）：parked/zombie 静默不进（残余 miss 只做静默丢弃）
      const lastHello = this.lastHelloAt.get(to) ?? 0;
      const zombieSilent = nowMs - lastHello > 5 * 60_000; // W-ZOMBIEx ②：5min 零 hello=僵尸静默
      if (!this.parkedDevices.has(to) && !zombieSilent && nowMs - this.lastMissKickAt > 30_000) {
        this.routeMissStreak += 1;
        // W-ZOMBIPARK：per-device park 已前置到 miss 入口（阈值 3 不经换桥）——此处
        // 只保留桥级风暴 terminate（hbDead/多设备持续 miss 的桥实例落点切换）
        if (this.routeMissStreak >= 3) {
          this.routeMissStreak = 0;
          this.lastMissKickAt = nowMs;
          const parkedList = [...this.parkedDevices];
          console.log(`[cloud] route-miss storm (${3}x no-ack in 30s), rotating bridge connection${parkedList.length ? ` (parked: ${parkedList.join(",")})` : ""}`);
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            try { this.ws.terminate(); } catch { /* close 链随后统一处理 */ }
          }
        }
      }
      if (st?.active) {
        st.active = false;
        console.log(`[cloud] route miss dev=${to}, mark inactive`);
        // W-CLOUD①：miss 后单次主动补发 resume。手机侧 fastRetry 断桥 800ms 重连 +
        // open 即 hello——miss 常落在「手机旧连接刚死、新连接尚未注册（或刚注册但本帧
        // 已按旧路由投递）」的窄窗；8s 后补发一发，彼时路由多半已重建，手机无需等
        // 下一拍 hello/ping 才拿到 SNAPSHOT/补发（明早「服务端健康⇒手机必连上」语义
        // 的服务端侧兜底）。只在仍 inactive 时补，天然防环（补发成功→active→后续
        // miss 不再叠加；真离线设备至多多收这一帧，无风暴面）
        //
        // W-CLOUD①-补：账本回退。onEnv 在帧交付桥即推进 st.lastSeq（此时无法感知
        // 桥侧路由失败），ROUTE_MISS 异步回来时 in-flight 帧已黑洞但账本已记「达」——
        // 按账本重放=空集，miss 窗口内事件永久丢失（005 测试实测：probe seq=5、账本
        // 5、replayAfter(5)=∅）。重放起点回退 20 帧：覆盖多帧在飞窗，客户端按自身
        // last_seq 去重，多发无害。下限钳 1：0 会落 resumePhone 的「全量重建」语义
        //（SNAPSHOT 的 logs 来自 mgr 会话，直发 bus 的事件不在其中，照样丢）；钳 1
        // 走 replay 路径（整段缓冲 ≤500 帧有界）——缓冲为空的极端由 replay 空集
        // 自然无害（无历史可补即无可丢）
        const retryFrom = Math.max(1, st.lastSeq - 20);
        if (this.phones.has(to)) this.scheduleRouteRetry(to, retryFrom, "miss");
      }
      // 0.4.4：sighting 也一并作废——目标已不在线，别让 180s 窗口内的推送假成功
      //（页面 pending 期会重发信标，误删可快速自愈）
      this.wbSightings.delete(to);
      return;
    }
    // X1 密封 xmsg/xack（云桥 rl- 对端来帧；桥定向帧不检内层类型原样透传，解封与
    // 策略全在 xmsg 控制器）。明文体（v/spk/env）在本层只做形状解封；未启用
    //（CCR_XMSG off）时控制器返回 false → 回落既有路径（unpaired drop）=纯现状
    if (f.from && f.from.startsWith("rl-") && f.data && typeof f.data === "object") {
      const xt = (f.data as { t?: unknown }).t;
      if (xt === "xmsg" || xt === "xack") {
        const w = f.data as { spk?: unknown; env?: unknown };
        let inner: unknown = null;
        if (typeof w.spk === "string" && w.spk && w.env && typeof w.env === "object"
          && typeof (w.env as SealedBox).n === "string" && typeof (w.env as SealedBox).c === "string") {
          inner = unseal(w.env as SealedBox, w.spk, this.identity.keypair.secretKey);
        }
        let handled = false;
        try { handled = this.mgr.xmsgReceive?.(f.from, inner, f.data) === true; } catch { handled = false; }
        if (handled) return;
      }
    }
    // X1 disc 应答：在线 relay 清单（T1a 触点③租户过滤后下发）——xmsg 发送侧公钥发现源
    // W-ACCOUNT：同桥 relay 上线广播=刷新信号（#34 广播复用——30min 周期之外对端
    // 上线即刻可见）。无账号模式零行为变化（纯旁路）
    if (f.type === "relay-online" && this.cfg.accountToken) {
      try { this.send({ to: "*", data: { t: "disc" } }); } catch { /* 下一周期兜底 */ }
      return;
    }
    if (f.type === "RELAYS") {
      const relays = (f as unknown as { relays?: unknown }).relays;
      if (Array.isArray(relays)) {
        for (const r of relays) {
          const e = r as { dev?: unknown; rk?: unknown };
          if (e && typeof e.dev === "string" && e.dev.startsWith("rl-") && typeof e.rk === "string" && e.rk) {
            this.relayKeys.set(e.dev, e.rk);
          }
        }
      }
      const waiters = this.discWaiters;
      this.discWaiters = [];
      for (const w of waiters) w();
      // W-ACCOUNT 件二：sa 条目（同账号 relay，桥算标记）→ acctRelays 内存表 + 总线增量帧
      //（console/手机 SNAPSHOT 或 ACCT_RELAYS 增量驱动「其他电脑」自动出现）
      {
        const relaysArr = relays as unknown[];
        const next = new Map<string, { dev: string; rk: string; name: string; ts: number }>();
        for (const r of relaysArr) {
          const e = r as { dev?: unknown; rk?: unknown; name?: unknown; sa?: unknown };
          if (e && e.sa === 1 && typeof e.dev === "string" && e.dev.startsWith("rl-")) next.set(e.dev, { dev: e.dev, rk: typeof e.rk === "string" ? e.rk : "", name: typeof e.name === "string" ? e.name.slice(0, 24) : "", ts: Date.now() });
        }
        const prevKeys = new Set(this.acctRelays.keys());
        let changed = false;
        for (const k of prevKeys) if (!next.has(k)) { this.acctRelays.delete(k); changed = true; }
        for (const [k, v] of next) if (!prevKeys.has(k) || this.acctRelays.get(k)?.rk !== v.rk || this.acctRelays.get(k)?.name !== v.name) { this.acctRelays.set(k, v); changed = true; }
        if (changed) this.bus.emitTransient("ACCT_RELAYS", { relays: [...this.acctRelays.values()].map((x) => ({ dev: x.dev, name: x.name || x.dev, rk: x.rk })) });
      }
      return;
    }
    // #373 /wan 手表明文透传信封（桥可信通道）：{t:"wan", from, frame:"<relay协议明文JSON文本>"}
    const wanEnv = f.data as { t?: unknown; frame?: unknown } | undefined;
    if (f.from && wanEnv && typeof wanEnv === "object" && wanEnv.t === "wan" && typeof wanEnv.frame === "string") {
      this.handleWan(f.from, wanEnv.frame);
      return;
    }
    // 网页端等远端设备的一次性配对：data 为明文 {t:"pair_req", code, pubkey}（未配对设备
    // 尚无法加密；公钥本就公开，码一次性 10 分钟）。dev 必须与公钥派生值一致（防冒名），
    // 校验通过即 addPeer 并回密封 pair_ack。
    // bc=true 为配对码定位广播（多台 relay 挂同一座桥，手机不预知 rd、凭码找持码者）：
    // 码不归本机管 ≠ 错码——未持码时静默丢弃，绝不回 nack（桥上每台各回一份会把手机
    // 淹没）；错码计数照常累计（广播若不计错会被当爆破旁路）。旧手机/网页不发 bc，
    // 单播路径行为与从前完全一致。
    const pairReq = f.data as { t?: unknown } | undefined;
    if (f.from && pairReq && typeof pairReq === "object" && pairReq.t === "pair_req") {
      const pr = f.data as unknown as { code?: unknown; pubkey?: unknown; name?: unknown; bc?: unknown; meta?: unknown; client_type?: unknown };
      const bc = pr.bc === true;
      const pubkey = typeof pr.pubkey === "string" ? pr.pubkey : "";
      // #29（C-P0-1 配套）：无钥空码信标放行——新版网页端扫码登录/合并码的在场帧不再
      // 携带 pubkey（公共桥上假 relay 读到 web 公钥即可不经手机授权、直接密封 pair_ack
      // 冒充授权），sighting 记 f.from（桥侧连接 dev）。伪造 sighting 至多骗出码端一次
      // 回传尝试：回传帧按 wb 公钥密封，假 dev 无对应私钥解不开，风险止于浪费。
      // 带码帧仍必须带公钥（addPeer 需随帧公钥，码配对语义=码担保公钥）
      if (!pubkey && !String(pr.code ?? "")) {
        this.wbSightings.set(f.from, Date.now());
        if (this.wbSightings.size > 200) {
          const sweep = Date.now();
          for (const [d, ts] of this.wbSightings) if (sweep - ts > SIGHTING_TTL_MS) this.wbSightings.delete(d);
        }
        return;
      }
      // 身份自报（2026-09-14）：客户端可带 client_type（phone|web|watch）声明终端类型，
      // dev 前缀随之派生（ph-/wb-/wt-）——缺省 web 兼容旧客户端。f.from 校验天然防冒名
      // （from 必须等于自报身份派生值，冒名者需持有对应私钥）。修正：云桥配对的手机
      // 曾被一律登记为 wb-/网页（前缀语义过时），设备列表标签失真
      const clientType = pr.client_type === "phone" ? "phone" : pr.client_type === "watch" ? "watch" : "web";
      const prefix = clientType === "phone" ? "ph" : clientType === "watch" ? "wt" : "wb";
      const dev = pubkey ? devId(pubkey, prefix) : "";
      if (!pubkey || dev !== f.from) {
        console.log(`[cloud] pair_req rejected dev=${f.from}`);
        return;
      }
      // CONNV4C1 模块三：设备管理静默拒——冷却期内（kick wb-/wt- 后 24h）与忽略清单
      //（ignore 常驻）的 dev 一切 pair_req 静默丢弃，含下方 sa=1 免码直入与正码路径
      //（都必经此处）：桥模型下 relay 无法逐设备断物理连接，「踢」的封锁等价实现=
      // 断连时的 removePeer+kickPeer（此刻设备已不在 peers）+此处拒重入。日志 30s
      // 限频（wanDropLoggedAt 样板）。无管理态/冷却已过=adminVerdict 返回 null 直放过。
      const barred = adminVerdict(trustStore(this.cfg.dataDir), dev);
      if (barred) {
        const bNow = Date.now();
        if (bNow - this.adminBarLoggedAt > 30_000) {
          this.adminBarLoggedAt = bNow;
          console.log(`[cloud] pair_req admin-barred dev=${dev}（${barred.barred === "ignored" ? "已忽略" : "冷却中"}${barred.until ? `，约 ${Math.ceil((barred.until - bNow) / 60_000)} 分钟后到期` : ""}）`);
        }
        return;
      }
      // 0.4.4 出码端 sighting：pair_req 到达（码对错不论）= 该 wb- 设备此刻连着本桥，
      // pushImportTo 的在线判定据此放行（见 wbSightings 注释）。
      // 空码 pair_req（0.4.4 起）= 纯在场信标：网页端合并码/登录态的 onopen 例行帧（该态
      // 看门狗不重发），只记 sighting 即收——不计错码、不烧全局预算、不回 nack（nack 会
      // 让网页端清掉 pendingPair，之后的跨网回传帧就没人接了）。正常配对永远带真码
      this.wbSightings.set(dev, Date.now());
      if (this.wbSightings.size > 200) {
        const sweep = Date.now();
        for (const [d, ts] of this.wbSightings) if (sweep - ts > SIGHTING_TTL_MS) this.wbSightings.delete(d);
      }
      // W-ACCOUNT 件二（P0-1 定案；件三实施审查修正两处）：信封 sa=1（桥侧算的同账号
      // 标记——帧内自报不可信）且发起方为 wb-（同账号电脑的浏览器视角）→ 跳码验直入
      // addPeer。修正①：分支必须在下方 !code 空码门前——空码 account pair_req 原先
      // 死于该门永不可达；安全不降（sa=1=桥升级口 token 验证+dev 公钥自洽双门已过）。
      // 修正②：必须 sendSealed 回发 pair_ack——对端配对看门狗等的是 ack 帧，addPeer
      // 副作用对端不可见（grant 密封回发=E2E 不削弱：同账号只省码不省密钥交换）。
      // PAIRED_DEVICE 广播保留（自动配对持有者屏幕可见）
      if ((f as unknown as { sa?: unknown }).sa === 1 && dev.startsWith("wb-")) {
        this.identity.addPeer(dev, {
          pubkey,
          name: typeof pr.name === "string" ? pr.name : "电脑",
          paired_at: Date.now(),
          meta: { via: "account" },
        });
        console.log(`[cloud] account-paired web dev=${dev}${bc ? " via broadcast" : ""}`);
        this.bus.emitTransient("PAIRED_DEVICE", { dev, name: typeof pr.name === "string" ? pr.name : "电脑", action: "add" });
        this.sendSealed(f.from, { t: "pair_ack", relay_dev: this.identity.relayDev, relay_pubkey: this.identity.keypair.publicKey });
        return;
      }
      if (!String(pr.code ?? "")) return;
      const now = Date.now();
      const pf = this.pairFails.get(dev);
      if (pf && pf.until > now) {
        console.log(`[cloud] pair_req throttled dev=${dev}（连续错码）`);
        return;
      }
      if (pf) this.pairFails.delete(dev); // 静默期满：计数归零重来（否则手误 5 次后永久一触即锁）
      // 全局预算（F2）：耗尽后窗口内静默丢弃一切 pair_req（含正码——否则爆破第 51
      // 次猜中就穿门），且必须先于 consume 判定（否则会把用户的正码烧掉）
      if (now - this.pairBudgetStart >= this.pairBudgetWindowMs) {
        this.pairBudgetStart = now;
        this.pairBudgetN = 0;
      }
      if (this.pairBudgetUntil > now) {
        console.log(`[cloud] pair_req dropped dev=${dev}（全局错码预算耗尽，${Math.ceil((this.pairBudgetUntil - now) / 1000)}s 后重置）`);
        return;
      }
      if (this.pairCodes?.consume(String(pr.code ?? ""))) {
        // #42 可选自报 meta：校验/截断后随条目持久化（旧客户端无 meta = 字段缺省）
        const meta = sanitizePeerMeta(pr.meta);
        this.identity.addPeer(dev, {
          pubkey,
          name: typeof pr.name === "string" ? pr.name : clientType === "phone" ? "手机" : "web",
          paired_at: Date.now(),
          ...(meta ? { meta } : {}),
        });
        console.log(`[cloud] paired ${clientType} dev=${dev}${bc ? " via broadcast" : ""}`);
        // 议题①/§6.3 补偿告警：新设备获得全权的瞬间通知全部在线已配对设备——
        // 公共桥广播定位的 race 攻击即便得手，攻击设备立刻出现在持有者屏幕上
        this.bus.emitTransient("PAIRED_DEVICE", {
          dev,
          name: typeof pr.name === "string" ? pr.name : "web",
          action: "add",
        });
      } else if (!this.identity.peers.get(dev)) {
        // 码无效且未配对过：真拒绝；连续 5 次错码进入 10 分钟静默期（防爆破枚举），
        // 同时计入全局预算（广播 miss 同样计入——把广播当爆破旁路的路也封掉）。
        // 清理只删已过期条目，不清仍在静默期内的（全清会给爆破者开窗）
        const n = (pf?.n ?? 0) + 1;
        this.pairFails.set(dev, { n, until: n >= 5 ? now + 600_000 : 0 });
        if (++this.pairBudgetN >= this.pairBudgetMax) {
          this.pairBudgetUntil = this.pairBudgetStart + this.pairBudgetWindowMs;
          console.log(`[cloud] 全局错码预算耗尽（${this.pairBudgetMax} 次/窗口），静默至预算窗口结束`);
        }
        if (this.pairFails.size > 100) {
          for (const [d, v] of this.pairFails) if (v.until <= now) this.pairFails.delete(d);
        }
        console.log(`[cloud] pair_req ${bc ? "broadcast miss" : "rejected"} dev=${f.from}`);
        // 广播未命中静默：码是别的 relay 签发的，与本机无关
        if (!bc) this.send({ to: f.from, data: seal({ t: "pair_nack", error: "配对码无效或已过期" }, pubkey, this.identity.keypair.secretKey) });
        return;
      }
      // 码已消费但设备已配对：幂等补发 ack——首包 ack 可能随桥连接闪断一起丢失，
      // 浏览器重试/F5 即自愈，不必重新领配对链接
      this.sendSealed(f.from, { t: "pair_ack", relay_dev: this.identity.relayDev, relay_pubkey: this.identity.keypair.publicKey });
      return;
    }
    if (!f.from || !f.data || typeof f.from !== "string") return;
    let peer = this.identity.peers.get(f.from);
    let peerDev = f.from;
    if (!peer) {
      // 双身份兼容（2026-09-16）：#105 起手机持久连接用 ph-（同设备密钥派生，为修
      // "手机被标网页"），而配对入列 dev=wb-——peers 按 dev 查必 miss，新配对的云源
      // 永久卡"连接中"（公司机扫码实测）。按公钥试解定位真实身份：解得开即认。
      // 路由回发仍用 f.from（手机当前注册 dev），peers 记账用 peerDev。
      for (const [d, p2] of this.identity.peers) {
        if (unseal(f.data, p2.pubkey, this.identity.keypair.secretKey)) {
          peer = p2;
          peerDev = d;
          // 下行 sendSealed 同样按 dev 查 peers——当前连接 dev 不登记别名，
          // SNAPSHOT/命令回执全部静默丢失（hello 都"处理"了手机也收不到一帧）
          this.identity.addPeer(f.from, { ...p2, paired_at: p2.paired_at ?? Date.now() });
          console.log(`[cloud] dev ${f.from.slice(0, 12)}… resolved to paired peer ${d.slice(0, 12)}…（双身份兼容，已登记别名）`);
          break;
        }
      }
      if (!peer) {
        console.log(`[cloud] drop frame from unpaired dev=${f.from}`);
        this.notifyUnpaired(f.from, "设备不在 relay 配对列表中（relay 侧配对信息已丢失），请重新打开配对链接");
        return;
      }
    }
    const inner = unseal<Record<string, unknown>>(f.data, peer.pubkey, this.identity.keypair.secretKey);
    if (!inner) {
      console.log(`[cloud] decrypt failed from dev=${f.from}（对端密钥已换，需重新配对）`);
      this.notifyUnpaired(f.from, "设备密钥对不上（浏览器或 relay 已换密钥），请重新打开配对链接");
      return;
    }
    this.touchDev(f.from); // B1：上行帧活性证据锚（hello/ping/命令三形统一刷新）
    if (inner.t === "hello") {
      this.routeMissStreak = 0; // W-CLOUDFIX：手机→relay 方向活——miss 风暴计数清零
      // P0 云桥三号：parked 设备 hello 到达即复活（正常恢复链——真回网的旧身份
      // 设备自动恢复推送；per-device 计数清零重新观察）
      if (this.parkedDevices.delete(f.from) || this.deviceMissCount.has(f.from)) {
        this.deviceMissCount.delete(f.from);
        console.log(`[cloud] device unparked on hello: ${f.from}`);
      }
      this.lastHelloAt.set(f.from, Date.now()); // W-ZOMBIEx ②：风暴过滤锚
      const lastSeq = Number(inner.last_seq ?? 0) || 0;
      // dev 前缀即终端类型（ph-手机 App / wb-网页 / wt-手表）——旧模板硬编码 "phone"，
      // 网页端设备也被打成 phone，#135 排查被误导过一轮
      console.log(`[cloud] ${f.from} hello last_seq=${lastSeq}`);
      // #42 hello 顺带实名化：新版 App 每次连接上报机型名（旧版无 name 字段=不动）。
      // 存量「手机」硬编码名在设备更新后首次连接即替换为实名，无需重新配对
      const helloName = typeof inner.name === "string" ? inner.name.trim().slice(0, 32) : "";
      if (helloName) this.identity.renamePeer(peerDev, helloName);
      this.resumePhone(f.from, lastSeq);
      return;
    }
    if (inner.t === "ping") {
      // 手机应用层心跳：探测 NAT 半开（TCP 超时需分钟级，这里压到 <1 分钟）。
      // 兼作 resume：relay 侧断线重连/重启会把手机置 active=false，但手机 ws 存活
      // 不会再发 hello，下行将永久黑洞（上行命令/ACK 不受门控，极难察觉）——
      // ping 到达即链路通，顺手按 ping.last_seq 恢复补发（旧版无字段则全量 SNAPSHOT）。
      const st = this.phones.get(f.from);
      const lastSeq = Number(inner.last_seq ?? 0) || 0;
      if (!st || !st.active) {
        // DEV-151：parked 设备 ping 只保活上行活性锚（touchDev），不打「resume via
        // ping」行——resumePhone 入口守卫会静默吞掉补发，日志打了就是「说了没做」的
        // 误导行（DEV-149 取证曾被同型行误导因果读序）
        if (!this.parkedDevices.has(f.from)) {
          console.log(`[cloud] ${f.from} resume via ping last_seq=${lastSeq}`);
          this.resumePhone(f.from, lastSeq);
        }
      } else {
        st.lastSeq = lastSeq;
        this.identity.touchPeer(peerDev); // 议题①：活跃心跳同样推进 last_seen
      }
      this.sendSealed(f.from, { t: "pong", ts: Date.now() });
      return;
    }
    // 普通命令（COMMAND_ACK 加密回发，与 ws-server 的直发 ACK 同构）
    const cmd = inner as unknown as Command;
    if (typeof cmd.command_id !== "string" || typeof cmd.type !== "string" || typeof cmd.payload !== "object" || !cmd.payload) {
      this.sendSealed(f.from, { type: "COMMAND_ACK", command_id: "?", ok: false, error: "invalid command shape" });
      return;
    }
    if (!COMMAND_TYPES.has(cmd.type)) {
      this.sendSealed(f.from, { type: "COMMAND_ACK", command_id: cmd.command_id, ok: false, error: "unsupported command" });
      return;
    }
    const ack: CommandAckPayload = this.mgr.handleCommand(cmd, `cloud-${f.from}`);
    // S4 uncertain 三分（relfix-s 批，MUL-4257 语义）：上面 shape/unsupported 分支=
    // **明确失败**（客户端换新 command_id 重试安全）；走到这里=写已执行——回执投
    // 出且桥开放=**成功**；投递失败（parked/无 peer）或桥非开放（sendSealed 假成功
    // 面实查 bridgeOpen）=**成功未知（uncertain）**：不重执行（handleCommand 按
    // command_id 幂等重放首回执），回执入队待确认，hello/ping 恢复链重投
    if (!this.sendSealed(f.from, { type: "COMMAND_ACK", ...ack }) || !this.bridgeOpen()) {
      this.queueUncertainAck(f.from, cmd.command_id, ack);
    }
  }

  private onEnv(env: Envelope): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    // W-MODE：no-leader 态锚卡 SESSION_CREATED 不镜像云端（手机端 upsert 建卡口径
    // 与 LAN 端一致；快照侧已由 mgr.snapshot() 过滤收口）
    if (this.mgr.suppressLeaderEvent(env)) return;
    for (const [dev, st] of this.phones) {
      // #79 定向瞬态帧（env.to）：只发给命令来源端——大流量分块不广播给全部云手机
      if (env.to && env.to !== `cloud-${dev}`) continue;
      // 推进 lastSeq：桥闪断后 auto-resume 按 seq 补发，服务端必须知道已推到哪
      // （否则只能等设备 ping 上报，回补会重复下发已收事件）。
      // seq 单调守卫：瞬态帧（seq:0，如 PAIRED_DEVICE）不回拨 lastSeq
      if (st.active && this.sendSealed(dev, env) && env.seq > st.lastSeq) st.lastSeq = env.seq;
    }
    for (const [dev, st] of this.wanWatches) {
      if (env.to && env.to !== `wan-${dev}`) continue;
      if (st.active) {
        this.sendWan(dev, env);
        if (env.seq > st.lastSeq) st.lastSeq = env.seq;
      }
    }
  }

  // ---------- #373 /wan 手表明文透传 ----------
  // S4（relfix-s）：返回值化——桥断开时 send 是静默 no-op，调用面（命令回执）需要
  // 知道「未投出」以走 uncertain 入队；既有忽略返回值的调用面行为不变
  private sendWan(dev: string, obj: unknown): boolean {
    if (!this.bridgeOpen()) return false;
    this.send({ to: dev, data: { t: "wan", frame: JSON.stringify(obj) } });
    return true;
  }

  // ---------- X1 密封 xmsg 传输面（策略在 commands/xmsg-commands.ts；本层只做密封/发现/帧收发） ----------
  // W-ACCOUNT：同账号 relay 内存表（RELAYS sa 条目驱动；SNAPSHOT acct_relays 数据源——不落盘，会话态）
  public acctRelays = new Map<string, { dev: string; rk: string; name: string; ts: number }>();
  // disc/RELAYS 发现的 rl- 公钥缓存（桥 register 时上报 rk；T1a 触点③租户过滤下发）
  private relayKeys = new Map<string, string>();
  private discWaiters: (() => void)[] = [];

  /** 密封发送 xmsg（false=本桥未连接；目标离线由桥回 ROUTE_MISS→补发腿承接）。 */
  xmsgSend(dev: string, inner: Record<string, unknown>, theirPubkey: string): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      const env = seal(inner, theirPubkey, this.identity.keypair.secretKey);
      this.send({ to: dev, data: { t: "xmsg", v: 1, spk: this.identity.keypair.publicKey, env } });
      return true;
    } catch {
      return false;
    }
  }

  /** 密封回执 xack（公钥=来帧 spk / 互信表钉扎）。 */
  xmsgAck(dev: string, theirPubkey: string, inner: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      const env = seal(inner, theirPubkey, this.identity.keypair.secretKey);
      this.send({ to: dev, data: { t: "xack", v: 1, spk: this.identity.keypair.publicKey, env } });
      return true;
    } catch {
      return false;
    }
  }

  /** 目标 relay 公钥发现（缓存→disc→RELAYS→缓存；null=未发现：离线/异租户被桥过滤）。 */
  async xmsgDiscover(dev: string, timeoutMs = 3_000): Promise<string | null> {
    const hit = this.relayKeys.get(dev);
    if (hit) return hit;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return null;
    this.send({ to: "*", data: { t: "disc" } });
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, timeoutMs);
      t.unref?.();
      this.discWaiters.push(resolve);
    });
    return this.relayKeys.get(dev) ?? null;
  }

  // F7 收口：公共桥（token 公开，任意人可注册任意 dev）上 /wan 明文通道等于无鉴权
  // 全权信道——默认拒绝未持本机 wan 凭据（identity.wanDev，data/wan-secret 派生）
  // 的手表；自建桥维持「桥可信」原语义（手表仍可用 wt-app1 等任意 dev）。
  // CCR_WAN_STRICT=1 强制全桥严格 / =0 强制全桥放开（自建公共桥运营者可选严格）
  private get wanStrict(): boolean {
    const v = process.env.CCR_WAN_STRICT;
    if (v === "1") return true;
    if (v === "0") return false;
    try {
      const h = new URL(this.url ?? this.cfg.cloudUrl).hostname;
      return h === "cc.humumu.online" || h === "cc-deck.humumu.online";
    } catch {
      return true;
    }
  }

  // 手表上行帧：hello（连接/重连，带 last_seq 增量恢复）或 Command（ACK 明文信封回发）
  private handleWan(dev: string, frameText: string): void {
    if (!dev.startsWith("wt-")) {
      console.log(`[cloud] wan frame from non-watch dev=${dev}, drop`);
      return;
    }
    if (this.wanStrict && dev !== this.identity.wanDev) {
      // 默认拒绝：不回包（不确认凭据有效性）、不烧任何状态；日志限频防刷屏
      const now = Date.now();
      if (now - this.wanDropLoggedAt > 30_000) {
        this.wanDropLoggedAt = now;
        console.log(`[cloud] wan frame from untrusted watch dev=${dev} dropped（严格模式，凭据 dev=${this.identity.wanDev}，bridge=${this.tag}）`);
      }
      return;
    }
    let obj: unknown;
    try {
      obj = JSON.parse(frameText);
    } catch {
      this.sendWan(dev, { type: "COMMAND_ACK", command_id: "?", ok: false, error: "bad json" });
      return;
    }
    const o = obj as { t?: unknown; last_seq?: unknown };
    if (o && o.t === "hello") {
      this.resumeWan(dev, typeof o.last_seq === "number" ? o.last_seq : 0);
      return;
    }
    const cmd = obj as Command;
    if (typeof cmd === "object" && cmd && typeof cmd.command_id === "string" && typeof cmd.type === "string") {
      if (!COMMAND_TYPES.has(cmd.type)) {
        this.sendWan(dev, { type: "COMMAND_ACK", command_id: cmd.command_id, ok: false, error: "unsupported command" });
        return;
      }
      const ack: CommandAckPayload = this.mgr.handleCommand(cmd, `wan-${dev}`);
      // S4 uncertain 三分（relfix-s）：同云手机路径——写已执行+回执未达=成功未知，
      // 不重执行、入队待确认（wan 通道），resumeWan 恢复链 flush 重投
      if (!this.sendWan(dev, { type: "COMMAND_ACK", ...ack })) {
        this.queueUncertainAck(dev, cmd.command_id, ack, true);
      }
      return;
    }
    this.sendWan(dev, { type: "COMMAND_ACK", command_id: "?", ok: false, error: "invalid command shape" });
  }

  // 手表恢复：与 resumePhone 同构（缓冲内增量补发 / 全量 SNAPSHOT 单帧带预算日志），
  // 明文信封下发。#408：流式日志洪峰在 /wan 通道同样会踢桥，与云手机路径一并根治
  private resumeWan(dev: string, lastSeq: number): void {
    const known = this.wanWatches.has(dev);
    this.wanWatches.set(dev, { lastSeq, active: true });
    this.flushUncertainAcks(dev); // S4（relfix-s）：wan 恢复链同样先重投待确认回执
    if (!known) console.log(`[cloud] watch ${dev} online via wan`);
    const replay = lastSeq > 0 && !this.bus.isBeyondBuffer(lastSeq) ? this.bus.replayAfter(lastSeq) : null;
    if (replay && replay.length <= REPLAY_FAST_MAX) {
      // B2①：wan 明文面同泵（sendWan 通道；对账尾巴同序依赖补发在前）
      this.startReplayDrain(
        dev,
        replay,
        (env) => this.sendWan(dev, env),
        () => {
          // #265 增量续传对账：快路径无 SNAPSHOT，补发 SESSIONS_RECONCILE 清集合外陈旧卡
          this.sendWan(dev, buildSessionsReconcile(this.mgr, this.extra?.relayName?.()));
          // boardfresh 治本：板摘要对账（wan 路同 seal 路——瞬态板变更断连窗补不到）
          const bdw = buildBoardsDigest();
          if (bdw) this.sendWan(dev, bdw as unknown as Parameters<typeof this.sendWan>[1]);
        },
      );
      return;
    }
    // W-CLOUD③：快照总量自适应夹紧。#408 只给日志上了预算（512KB），快照其余载荷
    //（sessions/experience/rules/projects/acceptances…）不受它管——随数据增长单帧
    // 会顶穿 CF 桥 1MiB 硬限，手机整帧收不到=hello 循环（2026-10-12 凌晨生产实锤：
    // 手机 hello last_seq=0 反复、lastSeq 永不推进）。三级夹紧：序列化实测 >700KB
    // 先砍半日志预算重装；仍超则裸快照（会话状态必达，日志放弃，logs_truncated
    // 全量标记——客户端本就接受截断语义）。串行化成本 ~400KB×至多 2 次，恢复是
    // 低频动作，可接受
    const snapSeq = this.bus.lastSeq();
    // B2②（DEV-107）：sessions 单次构建、探测/实发同引用——此前 probe/probe2/实发
    // payload 各自 withRelaySource(mgr.snapshot()) 重算重序列化同内容（#408 注「至多
    // 2 次」实为 ×3）；快照路径在恢复链上是热路径，三遍全量序列化本身就把事件循环
    // 压出滞胀（B2① 剪 replay 环，本件剪快照环）。夹紧语义不变，探测口径不变
    //（sessions+logs 两大键实测）
    const snapSessions = withRelaySource(this.mgr.snapshot(), this.extra?.relayName?.());
    (this as any).__lastSnapSessions = snapSessions; // boot.loaded 计数源（原 IIFE 同款）
    const snapLogs = this.clampSnapshotLogs(snapSessions, this.mgr.buildSnapshotLogs());
    const snapshot: Envelope = {
      seq: snapSeq,
      session_id: "",
      ts: Date.now(),
      type: "SNAPSHOT",
      payload: {
        // W-SRC2 #134（本批②③）：wan resume 快照与 phone 密封面同键——per-session
        // relay_source + relay_name/lan_hint（#117 两键此前只挂密封面，wan 直连端
        // 收不到=源标链在此面全断）；旧客户端忽略未知键，向前兼容
        sessions: snapSessions, // B2②：与探测同一次构建（原三遍重算收口）
        logs: snapLogs.logs,
        ...(Object.keys(snapLogs.logs_truncated).length ? { logs_truncated: snapLogs.logs_truncated } : {}),
        server_time: Date.now(),
        schema_version: SNAPSHOT_SCHEMA_VERSION,
        boot: { phase: this.mgr.bootDataReady ? "ready" : "loading", loaded: snapSessions.length }, // bootfast2-r1 P2-3
        review_seat: reviewSeatSnapshotPayload(), // W-REVIEWSEAT：云通道快照同键（#117 教训——云桥手机同享评审池配置面）：云通道快照补 boot 相位（#117 同步教训——云桥手机/网页同享 loading 可感）
        models: listModels(this.mgr.cfg.model),
        ...(this.extra?.lanHint?.() ? { lan_hint: this.extra.lanHint() } : {}),
        ...(this.extra?.relayName?.() ? { relay_name: this.extra.relayName() } : {}),
      },
    };
    this.sendWan(dev, snapshot);
  }

  close(): void {
    this.stopped = true;
    this.unsubscribe();
    if (this.timer) clearTimeout(this.timer);
    this.stopProbe(); // DEV-205：探测链随实例收口（残拍分诊见 startProbe.done）
    if (this.hbTimer) clearInterval(this.hbTimer);
    if (this.acctDiscTimer) clearInterval(this.acctDiscTimer);
    if (this.lagTimer) clearInterval(this.lagTimer); // B2③：滞胀探针随实例收口
    for (const t of this.routeRetryTimers.values()) clearTimeout(t);
    this.routeRetryTimers.clear();
    this.replayDrains.clear(); // B2①：在飞 drain 泵残拍失配自然失效
    this.ws?.close();
  }
}
