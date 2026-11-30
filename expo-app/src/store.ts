import { useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import Constants from "expo-constants";
import { getRandomBytes } from "expo-crypto";
import { hasActivityCapability, normalizeActivityCapabilities, normalizeAuthFlow, normalizeNotifications, normalizeSnapshotPayload, parseSessionActivityPayload, reduceSessionActivity } from "./protocol";
import type { AllowRule, AuthRequiredPayload, CloudPairInfo, CommandAck, DispatchReceipt, EmployeeHomeSettings, Envelope, ExperienceEntry, LogEntry, NotificationItem, NotificationsUpdatedPayload, PairedDeviceInfo, ProjectBoard, ProjectGroup, OrgConfirm, RoutingPoolEntry, RuleEntry, SessionState, SnapshotPayload, SourceCapabilities } from "./protocol";
export { hasActivityCapability, normalizeActivityCapabilities, normalizeNotifications, normalizeSnapshotPayload, parseSessionActivityPayload, reduceSessionActivity } from "./protocol";
import { uuid } from "./fmt";
import { applyBoardFrame, applyProjectsFrame, isExperienceEntry, isRuleEntry, mergeById } from "./org-delta";
import { currentVersion } from "./updates";
import { devId, generateKeyPair, seal, unseal, setRandomBytes, type BoxKeyPair, type SealedBox } from "./e2e";
import nacl from "tweetnacl";
import { fgSupported, notifyAlert, startForegroundService, stopForegroundService, attachSelfHeal } from "./notify";
import { wakePlanFor, type HealConnView, type WakeReason } from "./selfheal";
import { parseBridgeAlert } from "./bridge-alert";
import { httpBaseOf } from "./slash";
import { artPoolItemsOf, artPoolListUrl, artPoolUrl, poolNameOk, type ArtPoolItem } from "./artpool";
import { subscribeNetEvents, type NetStateEvent } from "./net-watch";

// #42 设备实名上报（配对时）：expo-constants 的 deviceName（Android = Build.MODEL，
// 如 "Find X8"）优先，回落 RN Platform.constants.Model；都无 → "手机"。
// 旧版硬编码「手机」是设备列表无实名的根因
export function deviceDisplayName(): string {
  const dn = (Constants as { deviceName?: string | null }).deviceName;
  if (dn && dn.trim()) return dn.trim();
  const model = (Platform.constants as { Model?: string } | undefined)?.Model;
  return (model && model.trim()) || "手机";
}

export interface ConnConfig {
  wsUrl: string;
  token: string;
}

// 云桥配置（配对成功后落盘，LAN 不可达时走这条通道）
export interface CloudConfig {
  url: string;
  token: string;
  relayDev: string;
  relayPubkey: string;
  // 本机在桥上的设备 id（relay peers 里的键）。relay 对 pair_req 有防冒名校验
  //（from 必须 = devId(pubkey,"wb")），凭配对码远程配对的条目以 "wb-" 身份入列，
  // openCloud 必须用同一身份 hello 才会被认；LAN 配对（COMMAND_PAIR_START）落的是
  // "ph-" 身份，缺省回落之——0.7 批 1 件 3 起回落值不再是全设备共用的
  // devId(pubkey,"ph")，改为按（本机公钥, relayDev）派生（cloudDevFor），
  // 跨 relay 并发云连接在桥上互不顶替
  dev?: string;
}

export interface ServerEntry {
  id: string;
  name: string;
  wsUrl: string;
  token: string;
  cloud?: CloudConfig | null;
  // LAN 直连身份标记（#401 补强）：从 SNAPSHOT relay_dev 学到的 relay 设备 id（与
  // cloud.relayDev 同源同值）。纯 LAN 条目（从未配对云桥）也能凭它与云桥条目密码学
  // 对上同一台 relay。单源模式下闲置 LAN 条目永不建连、收不到快照，靠身份探测补盖
  relayDev?: string | null;
}

// 待填验收单摘要（#137，SNAPSHOT acceptances 携带；relay 侧 relay/src/acceptance.ts
// listAcceptances 同形）：#195 消失条件 = submitted（提交过即消，留空行也算）；
// done = judged ≥ total 降级为统计口径。submitted 可选——旧 relay 无该字段，
// 消费方回退 done。上限 20 张、新的在前
export interface AcceptanceSummary {
  id: string;
  title: string;
  created_at: number;
  total: number;
  judged: number;
  submitted?: boolean;
  done: boolean;
  key?: string; // #28 云通道 per-sheet 密钥（旧 relay 无字段；云卡链接拼 #key 用）
  gid?: string; // #198 W1：项目归属归因键（relay 汇总下发；旧 relay/NULL 档无字段）——项目详情验收分节精确筛
}

// 源运行态（#294 批1，对齐网页端 ensureCtx 的 ctx）：单连接状态机按源实例化。
// conn.cfg = 该源最后一次实际建连参数（幂等比较基准；区别于 entry 持久化字段——
// 勾了"不记住令牌"时 entry.token 为空而 cfg.token 是本次连接用的令牌）
export interface SourceConn {
  id: string;            // = ServerEntry.id
  name: string;
  entry: ServerEntry;    // 最新条目（saveCloudPairing 回写 / 建连参数来源）
  cfg: ConnConfig | null;
  cloudCfg: CloudConfig | null; // 取自 entry.cloud
  ws: WebSocket | null;
  channel: "lan" | "cloud" | null;
  state: Snapshot["connState"];
  stateText: string | null; // 单源模式下透出的动态文案（"重试中…下次 5s"），非 reconnecting 时为 null
  // 失败诊断备注（三态拆分 ④）：最近一轮失败的原因（桥不可达/电脑端 relay 离线/未配对
  // 原因等），连上即清。UI 据此给诊断文案，而非一律引导输码
  failNote: string | null;
  lastSeq: number;
  // halfconn R1（P2①·A审）：LAN 强制全量重同步竞态闸——forceFullResync 置位后到
  // SNAPSHOT 到达前，close 握手期间在途帧的 lastSeq 回填被抑制（防旧 seq 抬回→重连
  // URL 带高 last_seq→relay 快路径→全量重建落空）；SNAPSHOT 装配拍解除
  resyncArmed?: boolean;
  activitySeq: Map<string, number>;
  models: string[];    // #388 该源 SNAPSHOT.models 携带的可用模型清单
  platform: string;    // SNAPSHOT.platform（relay 本机平台，旧 relay 无字段 = ""）
  deliverables: boolean; // #71 该源 SNAPSHOT.deliverables（输出物看板开关，旧 relay 无字段 = false）
  schemaVersion?: number; // SNAPSHOT.schema_version；缺省表示 legacy relay
  sourceCapabilities?: SourceCapabilities; // SNAPSHOT.source_capabilities；旧 relay 缺省
  notifications: NotificationItem[] | null; // null = 旧 relay 未提供通知能力
  acceptances: AcceptanceSummary[]; // #137 该源 SNAPSHOT.acceptances（待填验收单，旧 relay 无字段 = 空表）
  // #212 记住规则（SNAPSHOT.allow_rules / ALLOW_RULES_UPDATED，覆盖式）：null = 旧
  // relay 不支持（无字段），设置抽屉据此显示「升级后可用」；删除按源路由
  allowRules: AllowRule[] | null;
  // #17 第二批 雇员独立家设置（SNAPSHOT.settings / SETTINGS_UPDATED，覆盖式）：
  // null = 旧 relay 无字段（设置行隐藏）；开关命令按活动源路由
  empHome: EmployeeHomeSettings | null;
  // #26 M2 组织域（SNAPSHOT.projects/org_confirms 覆盖式；PROJECTS_UPDATED /
  // ORG_CONFIRM_UPDATED 增量）：projects null = 旧 relay 不支持，组织区不渲染。
  // boards 为项目组任务板缓存（BOARD_UPDATED 增量维护；详情按需拉全量）
  projects: ProjectGroup[] | null;
  orgConfirms: OrgConfirm[];
  boards: Map<string, ProjectBoard>;
  // boardfresh（1104 用户令·板面说谎第三现）：板数据最近落地时刻（帧/resyncBoard ack
  // 两写点；板不随 SNAPSHOT 走所以无快照写点）——端上「数据是几点的」可感知锚
  boardFreshAt: Map<string, number>;
  leaderSessionId: string; // #240 W-LEADERHIDE：组织锚 Leader 会话 id（SNAPSHOT.leader_session_id，空串=无锚/旧 relay）——列表滤 Leader 卡
  // W-EXPP2 经验域（SNAPSHOT.experience 覆盖式锚定 + EXPERIENCE_UPDATED 帧双载）：
  // null = 旧 relay 不支持（orgZone 经验分节不渲染）；experienceEnabled=false=总开关
  // 关（分节置灰说明）。手机只读——操作面在 web/桌面端
  experiences: ExperienceEntry[] | null;
  experienceEnabled: boolean;
  // W-RULES2 铁律域（SNAPSHOT.rules 覆盖式锚定 + RULES_UPDATED 帧双载）：null = 旧
  // relay 不支持（团队详情铁律节不渲染）；rulesEnabled=false=总开关关。手机只读——
  // 写面在电脑端，rule-append 类实时决议走确认卡（design-expo-mobile-v2 A1-15）
  rules: RuleEntry[] | null;
  rulesEnabled: boolean;
  // M13-4ADD 板 delta 锚定集：gid 消费过覆盖式全量帧（含重拉 ack）才允许后继 delta
  // merge；未锚定 delta 一律丢弃+重拉（瞬态帧无缺口检测，差分应用在错误基线=静默错乱）
  anchoredBoards: Set<string>;
  // M13-4ADD 重拉防抖：in-flight gid（orgDetail ack 回调必达，Set 必清理）
  boardResync: Set<string>;
  // #102 批 B 引擎登录流程（AUTH_REQUIRED 瞬态帧，覆盖式）：null = 无活流程（卡收）；
  // state=ready 时 UI 先本地 patch engine_catalog（黄点转绿）再收卡。断线重连后
  // 可发 COMMAND_ENGINE_LOGIN status 重查（瞬态帧不补发）
  authFlow: AuthRequiredPayload | null;
  sessions: Map<string, SessionState>;
  timelines: Map<string, LogEntry[]>;
  reconnectDelay: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  // conn-stability（1101 P0）：断连事件台账（环形 cap 20）——kind 分类+复通记
  // 断→通持续时长。设置关于页「最近断连」消费；用户「易断/重连慢」从此有数字可归因
  connEvents: Array<{ ts: number; kind: "net-drop" | "hb-timeout" | "server-close" | "protocol" | "resume-broken"; detail: string; durMs?: number }>;
  // 自动重试倒计时（③）：reconnecting 期间每秒刷新 stateText（"重试中…下次 Ns"）
  countdownTimer: ReturnType<typeof setInterval> | null;
  retryAt: number; // 下次自动重试时刻（倒计时基准）
  // #100 relay 侧自定义名称（SNAPSHOT relay_name）：连接列表的默认显示名——端上
  // 手动改过名（name ≠ 默认 hostOf）时优先本地名
  relayName: string;
  // #95 同网直连：SNAPSHOT lan_hint（relay 的 LAN ip:port）与换到的 LAN token
  lanHint: string;
  lanToken: string;
  lanUpgrading: boolean; // #95 云→LAN 升级切换进行中（防重复握手）
  lanUpgradeCool: number; // #103 升级失败冷却至（10min 内不再试，防断云-回云循环）
  lanProbeCool: number; // 断网提速：LAN-first 探测失败冷却至——冷却内 connCycle 跳过 LAN 串行探测直连云桥（Wi-Fi 断后每轮省 2~6s；云在线后 #95 SNAPSHOT 升级路径会在 LAN 恢复时自动换回直连）
  fastRetry: boolean; // 刚在线过又断（突发断网）：首轮重试快发（800ms），不空等 3s 基线
  hbTimer: ReturnType<typeof setInterval> | null;
  probeTimer: ReturnType<typeof setTimeout> | null;
  lastDownAt: number;
  // #114 最近一次进入 connecting 的时刻：回前台判「挂死的 TCP connect」（后台期
  // 发起、系统冻结后永悬 CONNECTING）——超 20s 掐掉重发
  connectStartedAt: number;
  epoch: number;
  pendingCmds: Map<string, PendingCmd>;
  // #34 待唤醒（云通道专属）：桥通但 relay 离线（ROUTE_MISS）——不断桥 ws、停重连
  // 循环，等桥广播 relay-online（rd 匹配）再在同连接补发 hello 恢复；桥 ws 断开
  // （onclose）才回落旧重连。心跳照跑（ROUTE_MISS 回帧兼当桥活性探测，55s 无
  // 任何下行=桥死 → 自动断开走重连）。wakePings 为待唤醒期心跳计数（旧桥无广播
  // 的混跑兜底：40 拍无唤醒强制断开回落重连）
  awaitWake?: boolean;
  wakePings?: number;
  // #85 假在线修正（2026-09-21 用户实测）：回前台把陈旧 online 降级为「校验连接…」
  // 时置位——探测期收到任何真帧即恢复 online（onMessage 顶部），判死/换连时清
  resumeCheck?: boolean;
  // F7（2026-09-09）手表 /wan 透传凭据 dev（wt-<hash>，随 SNAPSHOT wan_dev 下发）：
  // 手表网关拼手表连接配置用（旧 relay 无字段 = 回落 wt-app1，自建宽松桥不受影响）
  wanDev?: string | null;
  // #72 E 线 产物池探测三态（W 线 _artPool 同构镜像）：pending=未探明（入口隐藏），
  // yes=fetch /api/artifacts 首连探测成功（入口可见），no=探测失败（404/401/网络错/
  // 云通道——入口整体隐藏，降级=下线不灰置）。**判据=fetch 探测，禁 schema 版本**
  // （artifacts 端点始于 09-14 早于 schema_version 首现，版本判据会误杀该窗口 relay）。
  // 每 conn 生命周期探一次（SNAPSHOT 挂点 + pending 去重，重连不重试不循环打爆）；
  // 新鲜度由进池视图时 refreshArtPool 重拉承载
  artPool: "yes" | "no" | "pending";
  artPoolData: ArtPoolItem[]; // 探测顺带缓存的首份清单（web W 线同款）；进入池视图时重拉
  artPoolProbing: boolean; // 探测 in-flight 去重（探测期间再收 SNAPSHOT 不重复发）
}

// 已发出未回执的命令（ACK 追踪，按源隔离）：断开时静默清空，靠重连快照对账
interface PendingCmd {
  type: string;
  // #265 删除幂等兜底：命令目标 sid（payload.session_id 为 string 时随单携带）——
  // ACK 失败路径要本地清卡时从这取（失败路径无从回读 payload）
  sid?: string;
  tries: number;
  timer: ReturnType<typeof setTimeout>;
  wire: () => boolean;
  // 0.4.4 跨网回传等需要结果语义的调用方注入（send 第 4 参）：ACK 到达/超时收摊时回调，
  // 断连清场不回调（调用方自带兜底超时）。#79：artifact 仅 COMMAND_ARTIFACT_FETCH
  // 成功 ACK 携带（mime/size，分级预览用）；#26 M2：data 仅 COMMAND_PROJECT_DETAIL
  // 成功 ACK 携带（{ group, board, receipts }）
  onAck?: (r: {
    ok: boolean;
    err: string | null;
    artifact?: { size: number; mime: string };
    data?: unknown;
    // P81-5 开卡权限求值回执（COMMAND_CREATE 成功时携带）：effective≠normalized=降级
    //（端上显调整提示）；forbidden 拒绝走 ok:false+error 不带本字段
    permission?: { normalized: string; effective: string; native_mode: string | null; reason: string };
    // 75-E COMMAND_CREATE 成功 ACK 的实际引擎（75-R relay 落地才有；旧 relay 不带 =
    // undefined，端上 engineDowngradeNote 字段存在性消费不误报）
    engine?: string;
    // 议题① COMMAND_PEERS 成功 ACK 携带：已配对设备清单（设备列表页数据源）
    peers?: PairedDeviceInfo[];
  }) => void;
}

// #79 输出物拉取重组状态（fetchArtifact/artFetches/maybeSettleArtFetch 共用）：
// relay 数据帧+done 尾帧先于 ACK 到达，ackSeen+doneSeen 双条件齐了才收口（mime 在 ACK 里）
interface ArtFetchState {
  parts: (string | undefined)[]; // 按 seq 归位的 base64 块（undefined 判缺失，空串是合法空块）
  total: number;
  mime: string;
  size: number;
  ackSeen: boolean;
  doneSeen: boolean;
  resolve: (v: { b64s: string[]; mime: string; size: number }) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

// 按源连接状态（#294 批1：聚合视图数据源；单源模式仅活动源在连，UI 暂不消费）
/** #conn-ux-P0-1 六态→四态用户词映射（纯函数，测试直跑）：connecting/idle=连接中、
 * online=已连接、reconnecting/offline=已断开、unpaired=配对失效。呈现层专用，
 * 不改任何连接机制状态机。
 * halfconn（1104 用户实锤「显示未连接但消息还在到」）扩第五词「重连中」：offline/
 * reconnecting 但下行帧近期（45s，盖 relay 20s 心跳两拍）仍在到 = 半连接（重连窗/
 * 桥抖动/HTTP 降级轮询），徽标不再谎报「已断开」——状态面与真实收发能力一致。 */
export type ConnStateText = "连接中" | "已连接" | "已断开" | "配对失效" | "重连中";
export function connStateTextOf(state: Snapshot["connState"]): ConnStateText {
  switch (state) {
    case "online": return "已连接";
    case "unpaired": return "配对失效";
    case "reconnecting":
    case "offline": return "已断开";
    default: return "连接中"; // connecting/idle
  }
}
/** halfconn 徽标诚实判定（纯函数，测试直跑）：下行近期仍活则「已断开」让位「重连中」 */
export const HALFCONN_GRACE_MS = 45_000;
export function connStateTextWithDown(state: Snapshot["connState"], lastDownAt: number, now = Date.now()): ConnStateText {
  const base = connStateTextOf(state);
  if (base !== "已断开") return base;
  return lastDownAt > 0 && now - lastDownAt < HALFCONN_GRACE_MS ? "重连中" : base;
}
/**
 * DL-P1-7（DEV-40·R4 立即件）：updated_at 端上单点守卫——expo 面与 web-console
 * （js/session-domain.js / js/bridge-core.js 双 IIFE）同口径三律，三端同答案：
 * ①ts 缺载/非数不伪造不推进（#271 口径：不拿接收时刻冒充活动时刻）
 * ②同值/回拨不洗（空闲卡跳序根因形态——relay 侧同值守卫为上游防线，此为端上末道）
 * ③force=真态变（WAITING/ERROR/DONE 等状态翻转）必推进。
 * 本域洗点=SESSION_UPDATED 载荷消费一处；新写手禁止绕口裸赋值
 * （relay/scripts/test-updated-at-guard.ts X 组源码锚+行为断言锁死）。返回是否推进。
 */
export function touchUpdatedAt(sess: { updated_at?: number } | null | undefined, ts: unknown, force?: boolean): boolean {
  if (!sess) return false;
  const t = Number(ts) || 0;
  if (!t) return false;
  if (!force && (Number(sess.updated_at) || 0) >= t) return false;
  sess.updated_at = t;
  return true;
}
/** failNote 首句（≤ 首个句号/分号前，呈现层截断口径） */
export function failNoteBriefOf(note: string | null): string | null {
  if (!note) return null;
  const first = note.split(/[。；;.]/)[0] ?? note;
  return first.length > 40 ? first.slice(0, 40) + "…" : first;
}

export interface SourceStatus {
  id: string;
  name: string;
  state: Snapshot["connState"];
  channel: "lan" | "cloud" | null;
  // 跨端稳定配色键（#294 审查修复）：云源 = relay 设备 id（cloud.relayDev）、LAN 源
  // = wsUrl——同一台服务器在手机/网页两端取到同色（本地 uuid 两端各异不可用）
  colorKey: string;
  relayName?: string; // #100 relay 侧自定义名（客户端未手动改名时的默认显示）
  // #conn-ux-P0-1 每源四态呈现字段（纯搬运，机制零改动）：六态压四态的用户词
  // （连接中/已连接/已断开/配对失效）+failNote 首句——源胶囊副行与空态共用，
  // 消灭「蓝点看不出连没连上」
  stateText: ConnStateText;
  failNoteBrief: string | null;
  // relay 平台（SNAPSHOT platform，0.5.3 起）：新建会话表单据此自适应工作目录
  // 文案/示例并拦截盘符路径（Windows 手机端填 D:\ 发到 mac relay 的 /C: 回落问题）
  platform?: string;
  // #146 per-源 输出物开关（SNAPSHOT.deliverables，conn 级持久——收到过快照的源
  // 保留最后已知值，离线不丢）：聚合模式下详情页 tab 按「会话所属源」取此值
  // （旧口径一律取活动源，活动源指向从未上线的离线源时其他源会话被误藏）
  deliverables?: boolean;
  // #137 待填验收单（SNAPSHOT.acceptances，conn 级同上）：列表顶部 badge 跨源
  // 汇总，!done 的单显示；lanHint 供构造表单 LAN 链接（无则回落云通道链接）
  acceptances?: AcceptanceSummary[];
  lanHint?: string;
  // #212 记住规则（conn.allowRules 透出）：null = 旧 relay 不支持（设置抽屉显示
  // 「升级后可用」）；[]/数组 = 已收到。非 SESSION_LOG 帧统一走 connStatusPatch
  // 发布，ALLOW_RULES_UPDATED 到达即重渲（同 acceptances 口径）
  allowRules?: AllowRule[] | null;
  // #26 M2 组织域（SNAPSHOT.projects / PROJECTS_UPDATED 覆盖式）：null = 旧 relay
  // 不支持（列表组织区不渲染）；orgConfirms = 待决议确认卡（✓/✗ 决议入口）
  projects?: ProjectGroup[] | null;
  orgConfirms?: OrgConfirm[];
  leaderSessionId?: string; // #240 W-LEADERHIDE：SNAPSHOT.leader_session_id 透出
  // W-EXPP2 经验域透出（conn.experiences 同名）：null = 旧 relay 不支持；
  // experienceEnabled = SNAPSHOT.experience_enabled（总开关关=分节置灰）
  experiences?: ExperienceEntry[] | null;
  experienceEnabled?: boolean;
  // W-RULES2 铁律域透出（conn.rules 同名）：null = 旧 relay 不支持；rulesEnabled =
  // SNAPSHOT.rules_enabled（总开关关=铁律节置灰说明）
  rules?: RuleEntry[] | null;
  rulesEnabled?: boolean;
  // M13-6E 任务板缓存透出（conn.boards 对象化）：通知回跳 dispatch 域归因反查
  //（dispatch_id → gid+entryId）数据面，与 web 端 ctx.boards 同构。缓存语义=增量
  // 维护（M13-4 锚定纪律），反查只出「线索」——最终呈现以 GroupModal orgDetail
  // 现拉全量为准（gid 悬空=打开失败示错，entry 缺=不高亮），不出假数据
  boards?: Record<string, ProjectBoard>;
  schemaVersion?: number;
  sourceCapabilities?: SourceCapabilities;
  notifications?: NotificationItem[] | null;
  notificationsLegacy?: boolean;
  // #72 E 线 产物池三态与清单透出（conn.artPool/artPoolData 同名透出）：UI 三重门
  // （artPoolGate：yes && deliverables && online）据此判定入口显隐。清单仅 yes 源
  // 有值；pending/no 源 UI 不消费（入口隐藏，与探测数据面无关）
  artPool?: "yes" | "no" | "pending";
  artPoolData?: ArtPoolItem[];
}

export interface Snapshot {
  version: number;
  connected: boolean;
  connText: string;
  // 连接阶段（供 UI 配色/文案判断，不靠 connText 字符串匹配）。
  // 三态拆分（④）：connecting/reconnecting/offline 都是传输层问题（杀网/断桥/断电），
  // 自动重试自愈，绝不引导输码；unpaired = relay 明确回 pair_nack（未配对/被踢/
  // 身份失效），是唯一该进配对引导的态，且不再自动重试（重试只会反复吃 nack）
  connState: "idle" | "connecting" | "online" | "reconnecting" | "offline" | "unpaired";
  channel: "lan" | "cloud" | null;
  // 活动源失败诊断（④）：reconnecting/unpaired 时的原因备注（桥不可达/电脑端 relay
  // 离线/配对失效原因），online/idle 为 null——失败 UI 据此分流诊断文案 vs 配对引导
  failNote: string | null;
  sources: SourceStatus[];
  // 活动源 id（#294 批3）：单源 = 唯一在连源；聚合 = 当前"主"源（无 sid 命令的
  // 默认去向、配对/connInfo 口径）。NewSessionModal 选源默认值，批4 空态提示可复用
  activeSourceId: string | null;
  // 聚合模式开关透出（#294 批2）：UI 据此切换聚合口径（源角标/统计行/空态提示）；
  // 持久化键 cc.display.aggregate，抽屉开关（批4）经 display-settings 写入、
  // loadConfig 启动读取
  aggregate: boolean;
  // #388 可用模型清单（活动源 SNAPSHOT.models：厂商配置聚合，详情页下拉切换）
  models: string[];
  schemaVersion?: number;
  sourceCapabilities?: SourceCapabilities;
  notifications: NotificationItem[] | null;
  notificationsLegacy: boolean;
  // #71 输出物看板开关（活动源 SNAPSHOT.deliverables，relay 插件配置）：false/缺省
  // （旧 relay 无字段）= 详情页隐藏「输出物」tab；true 才显示
  deliverables?: boolean;
  // #72 E 线 产物池（活动源口径）：三态 + 探测顺带缓存的首份清单。UI 经 artPoolGate
  // （yes && deliverables && online）判入口显隐；清单是池视图初始面，进入时 refreshArtPool 重拉
  artPool?: "yes" | "no" | "pending";
  artPoolData?: ArtPoolItem[];
  // #17 第二批 雇员独立家设置（活动源 SNAPSHOT.settings）：null = 旧 relay 无字段
  // （设置抽屉行隐藏）；开关命令按活动源路由（对齐 models 口径）
  empHome: EmployeeHomeSettings | null;
  sessions: SessionState[];
  lastErrorCmd: string | null;
  cloudBusy: boolean;
  cloudMsg: string | null;
  pairCode: { code: string; expiresAt: number } | null;
  taskDoneQueue: TaskDoneReport[];
  // #300/#306 [待确认] 已读记忆（内存级）：已读条目指纹集合（U+0001 控制字符分隔）拼接存
  // 此字段（fp = sid + status + encodeURIComponent(content)）。条目内容一变
  // （新增/完成/去标记）指纹不匹配即自动重现。不落盘——进程重启后重新提醒，
  // 符合"常驻提醒直到确认"语义
  confirmDismissedKey: string | null;
  // #316 手表配对请求（LAN 源瞬态事件）：非空 = 全局弹窗显示名称+6 位比对码
  watchPair: { requestId: string; name: string; code: string; sourceId: string } | null;
  // #102 批 B 引擎登录流程（活动源 AUTH_REQUIRED 覆盖式）：非空 = EngineLoginModal
  // 显示（QR/浏览器引导/转绿）；state 终态后 UI 自行收卡（store 不清——重连快照清）
  authFlow: AuthRequiredPayload | null;
  // 议题①设备清单版本号（PAIRED_DEVICE 瞬态帧驱动，add/kick 均自增）：设备列表页
  // 打开期间据此自动重拉（配对/踢出由任一端发起都即时收敛，不靠手动刷新）
  peersRev: number;
}

// 任务完成汇报（#204/#254）：relay TASK_DONE 事件驱动，悬浮框 + 系统通知共用。
// 队列化：未读报告累积（按钮计数=未点开的完成项总数），点开标 viewed、清除/查看才出队
export interface TaskDoneReport {
  id: number;        // 报告标识（新报告 id 变，驱动浮层动画）
  sid: string;
  title: string;
  done: string[];    // 本次完成的任务
  remaining: number; // 完成后剩余未完数
  ts: number;
  viewed?: boolean;  // false = 尚未点开（计入按钮计数）
}

const emptySnapshot: Snapshot = {
  version: 0,
  connected: false,
  connText: "未配置",
  connState: "idle",
  channel: null,
  failNote: null,
  sources: [],
  activeSourceId: null,
  aggregate: false,
  models: [],
  notifications: null,
  notificationsLegacy: true,
  deliverables: false,
  artPool: "pending", // #72 E 线：未配置态无池入口（三重门 online 不过）
  artPoolData: [],
  empHome: null,
  authFlow: null, // #102 批 B 引擎登录流程（无流程 = 卡收）
  sessions: [],
  lastErrorCmd: null,
  cloudBusy: false,
  cloudMsg: null,
  pairCode: null,
  taskDoneQueue: [],
  confirmDismissedKey: null,
  watchPair: null,
  peersRev: 0,
};

const LAN_PROBE_MS = 4000;

// 自动重试退避（连接状态机 ③）：失败后起步、指数 ×2、上限封顶；连上即归零。
// 覆盖杀网/断桥/电脑端断电的长故障窗口，低频重试也避免与桥侧限流互相放大成风暴
// conn-stability（1101 晚 P0「重连特别慢」）：3s→1s——回前台体检已清退避（#114）+
// 前台看门狗 5s 拉立即（双兜底在前），BASE 只是**首断到首试**的空窗；3s 起步叠加
// LAN 探测 4s/桥握手时延=用户体感「连很久」。1s 首试不放大风暴（指数 ×2 很快回
// 上限档；上限 60s 保持——W-CLOUD② 整夜挂死死线论证仍立，后台省电语义不变）
const RECONNECT_BASE_MS = 1000;
// #33（2026-09-10 用户反馈重连太频）：上限 30s→300s——云通道断的是「桥 ws」，
// relay 长时间关机（下班/合盖）时 30s 一轮纯属空转；300s 对齐 relay 云客户端口径
// #110（务实版）：云源退避上限 300s→900s——#34 唤醒广播已保证 relay 上线秒级
// 唤回（拉长退避不牺牲及时性），离线期手机尝试频率降 2/3；桥侧 rd 在线轻探
// 端点（/api/relay-online）待后续迭代
// W-CLOUD②（2026-10-12 用户死线「服务端健康⇒手机必连上」）：900s→60s。#110 的
// 唤醒广播前提是「桥 ws 还活着」——广播本身就经这条 ws 送达；桥 ws 自己断（运营商
// NAT 回收/Doze 冻结后 socket 半死/网络切换）时广播到不了，900s 退避=整夜挂死、
// 早上要等最长 15 分钟才碰一次重试。退避循环只在「桥不可达」态跑，60s 一轮 TCP
// dial 成本可忽略；relay 离线但桥在线的场景由 #34 待唤醒态兜住（不进重连循环），
// 不会退回 #33 的空转风暴
const RECONNECT_MAX_MS = 60_000;

// [W-LINKQUALITY]（1104 用户实锤×N）RN 段遥测：断连/重连事件本地记（recordConnEvent
// 统一断因口挂点）。R1（A审 P0/P1-1/P1-2）：补报不再 POST /api/telemetry/link（云通道
// entry.wsUrl 常为家 LAN 地址/蜂窝不可达+纯云条目 token 空=恒早退）——改由 store 经该
// 通道 ws 帧（COMMAND_TELEMETRY_LINK，云路 dispatchCmd 密封）上行，onAck 失败回队；
// attempts/dropAt 按通道分键（LAN/云各自计时，跨通道不再污染 downtimeMs/attempts）。
type LinkqEvent = { ts: number; src: "rn"; channel: "lan" | "cloud"; kind: string; reason?: string; code?: number; downtimeMs?: number; attempts?: number; connectedMs?: number };
const linkqRn = (() => {
  const q: LinkqEvent[] = [];
  const st = { lan: { openAt: 0, dropAt: 0, attempts: 0 }, cloud: { openAt: 0, dropAt: 0, attempts: 0 } };
  const note = (ch: "lan" | "cloud", ev: Partial<LinkqEvent>) => {
    q.push({ ts: Date.now(), src: "rn", channel: ch, ...ev } as LinkqEvent);
    if (q.length > 300) q.splice(0, q.length - 300);
  };
  return {
    onOpen(ch: "lan" | "cloud") {
      const s = st[ch]; const now = Date.now();
      if (s.dropAt > 0) note(ch, { kind: "reconnect", downtimeMs: now - s.dropAt, attempts: Math.max(1, s.attempts) });
      else note(ch, { kind: "connect" });
      s.openAt = now; s.dropAt = 0; s.attempts = 0;
    },
    onDrop(ch: "lan" | "cloud", reason: string) {
      const s = st[ch]; const now = Date.now();
      if (s.openAt > 0) { note(ch, { kind: "drop", reason: reason.slice(0, 100), connectedMs: now - s.openAt }); s.openAt = 0; }
      if (s.dropAt === 0) s.dropAt = now;
      s.attempts += 1;
    },
    attempts(ch: "lan" | "cloud") { return st[ch].attempts; },
    take(n: number): LinkqEvent[] { return q.splice(0, n); },
    restore(batch: LinkqEvent[]) { q.unshift(...batch); if (q.length > 300) q.splice(0, q.length - 300); },
    pending(): number { return q.length; },
  };
})();

// 命令 ACK 追踪：无回执超时（首等 4s）→ 重发同 id 一次（relay 按 command_id 幂等去重，
// 重复送达回 ok:true "duplicate"，不会双执行）→ 再等 6s 仍无回执才报失败。
// LAN 回执 <100ms、云链路 <1s，4s 已是宽裕值，避免把慢处理误判成丢包。
const ACK_TIMEOUT_MS = 4000;
const ACK_RETRY_TIMEOUT_MS = 6000;

const CMD_LABEL: Record<string, string> = {
  COMMAND_MESSAGE: "消息",
  COMMAND_EXT_INPUT: "注入消息",
  COMMAND_EXT_STOP: "打断",
  COMMAND_STOP: "停止",
  COMMAND_CONTINUE: "允许",
  COMMAND_REJECT: "拒绝",
  COMMAND_ANSWER: "作答",
  COMMAND_CREATE: "新建会话",
  COMMAND_RENAME: "重命名",
  COMMAND_DELETE: "删除",
  COMMAND_PERM: "权限切换",
  COMMAND_MODEL: "模型切换",
  COMMAND_REFRESH_TODOS: "任务刷新",
  COMMAND_TODO_HIDE: "任务隐藏",
  COMMAND_PAIR_CODE: "配对码",
  COMMAND_PAIR_START: "云桥配对",
  COMMAND_WATCH_GRANT: "手表配对",
  COMMAND_LOGIN_GRANT: "扫码授权",
  COMMAND_IMPORT_PUSH: "连接回传",
  COMMAND_ORG_CONFIRM: "团队确认", // #26 M2 确认卡决议（失败 toast 用；2026-09-27 去「组织」化）
  COMMAND_PROJECT_DETAIL: "项目组详情", // #26 M2 详情按需拉取
  COMMAND_SETTINGS_UPDATE: "雇员独立家", // #17 第二批 设置切换
};

class RelayStore {
  // #294 批1：单连接状态机按源实例化（conns），activeId 单源模式下唯一在连源；
  // aggregate=false 时行为与旧单源逐字节等价。sidIndex 维护 sid→源路由（send/timelineOf）
  private conns = new Map<string, SourceConn>();
  private sidIndex = new Map<string, SourceConn>();
  private activeId: string | null = null;
  private aggregate = false;
  private listeners = new Set<() => void>();
  private snap: Snapshot = emptySnapshot;
  private servers: ServerEntry[] = [];
  private devKeys: BoxKeyPair | null = null; // 设备级共用（同网页端 ckp 跨源共用）
  private taskDoneSeq = 0;
  // 任务汇报去重/防复活（#254）：reported=已入队最新 ts（内存，挡 replay+SNAPSHOT 双投递）；
  // taskSeen=用户已清除的最新 ts（AsyncStorage 持久，挡进程重启后 SNAPSHOT 复活旧汇报）；
  // taskViewed=用户点开看过的最新 ts（持久，挡重启后已看过项重新计未读）。
  // 均按 sid 键，sid 为 uuid 全局唯一，跨源无碰撞
  private reportedTaskTs = new Map<string, number>();
  // 已被 user_message 回显消费的排队消息指纹（sid → keys）：拦截 SESSION_UPDATED 状态帧灌回（#323）
  private consumedPending = new Map<string, Set<string>>();
  private taskSeen: Record<string, number> = {};
  private taskViewed: Record<string, number> = {};
  private taskDoneQueue: TaskDoneReport[] = [];

  onWaiting: ((s: SessionState) => void) | null = null;
  // [W-AWAITUSER]（1104 用户令）用户推送回调：relay 侧待拍板项滞留超阈值推一次
  //（USER_NOTE 全端通道——web 旧壳/桌面既有消费；手机端本批接入）。text ≤120 字
  onUserNote: ((text: string) => void) | null = null;
  onTaskDone: ((r: TaskDoneReport) => void) | null = null;
  // 议题①/④补偿告警（2026-09-09）：relay 侧新设备配对成功（输码/扫码/手机授权）时
  // 经 PAIRED_DEVICE 瞬态帧广播，App 弹本地通知——公共桥广播定位的 race 攻击即便
  // 得手，攻击设备立刻出现在持有者手机上。kick 动作不回调（无需打扰）
  onPairedDevice: ((p: { dev: string; name: string }) => void) | null = null;

  // S2-A1：最近一次网络事件快照（null=尚未收到过任何事件）——「翻真/换型」判定基准
  private netWasConnected: boolean | null = null;
  private netLastType: string | null = null;

  constructor() {
    this.startLinkqTick(); // [W-LINKQUALITY-R1] P2③：补报周期拍（30s——onOpen 单次触发之外，长断连积压不清滞留）
    // #114 后台恢复秒连：store 级 AppState→onForeground。App.tsx 既有监听（#90）有
    // 三个盲区：①聚合模式 connect() 被「任一源在线=connected」挡住，卡死源的长退避
    // 无人清；②resetBackoff 只改字段，已排定的长退避 timer 不取消照跑；③监听闭包
    // 的 snap 可能陈旧（后台期连接已死、快照仍 online）→ connect 被跳过。此处按
    // conn 实时状态分诊，不依赖渲染快照
    AppState.addEventListener("change", (st) => {
      if (st === "active") this.onForeground();
    });
    // S2-A1（DEV-75 W1·R1 根修）：网络事件驱动重连——此前 expo-app 零 NetInfo 类监听，
    // WiFi↔蜂窝切换只能靠 55s 无下行看门狗发现（前台跨网 ≈57s 黑屏期，「重连特别慢」
    // 主源）。连通翻真/网络换型即按态分诊（onNetEvent）；无事件源环境（node 桩/降级）
    // 订阅得 null，维持旧看门狗口径。事件源薄封装见 net-watch.ts
    subscribeNetEvents((s) => this.onNetEvent(s));
    // 前台重连看门狗（2026-09-17）：部分国产 ROM 回前台不派发 AppState change
    // （或迟滞数秒），reconnecting 的长退避 timer 在用户已回到 app 时仍按原时刻
    // 空等（上限 900s）。每 5s 巡检：前台态下把 >6s 后才到点的重试拉到立即执行
    // 挂死 connect 看门狗（2026-09-20 #85）：云桥 ws 的 new WebSocket 无 connect
    // 超时，Android 后台切网后 TCP connect 可无限挂在 CONNECTING（onopen/onclose/
    // onerror 全不来）；旧注释称「connecting 由 connCycle 自身 20s 看门狗负责」——
    // connectStartedAt 只写不读，该看门狗从未存在，回前台重启的那次 connect 恰逢
    // 网络未就绪就会永远卡死（用户实测"回前台重连很久"，杀 App 冷启动反而秒连）。
    // 前台态下超 20s 的 connecting 一律掐掉重发：正常链最坏 ~9s（LAN 握手 4.5s +
    // tryWs 1.8s 或 probeLan 4s + 桥握手），20s 只杀真挂死不误伤慢网；桥开门等
    // relay 首帧的 connecting 若 20s 无响应也一并重启——ROUTE_MISS 会先到（置
    // offline 不在本分支），20s 连桥都不回即真空异常，掐掉合理
    setInterval(() => {
      if (AppState.currentState !== "active") return;
      for (const conn of this.conns.values()) {
        // #85 孤儿 reconnecting 兜底（2026-09-24）：回前台体检手动置 reconnecting
        //（「校验连接…」）不走 scheduleReconnect——无 timer、retryAt 陈旧在过去，
        // 原条件永远不满足，探测链再失联即无限黄条。凡 reconnecting 却无 timer
        // 一律立即接管
        if (conn.state === "reconnecting" && (!conn.reconnectTimer || conn.retryAt - Date.now() > 6000)) this.connConnect(conn);
        if (conn.state === "connecting" && conn.connectStartedAt && Date.now() - conn.connectStartedAt > 20_000) this.connConnect(conn);
      }
    }, 5000);
    // DEV-78（S2-A3）被杀保底自愈：FGS onStartCommand 重启路径（onFgsRestart 事件）
    // → 即连；15min WorkManager 心跳（onHeartbeatWake 事件，原生侧已过「全源死」
    // 门）→ 探测。事件订阅与 60s 报位在 notify.attachSelfHeal，决策纯函数在
    // selfheal.ts（node 直测面）。store 触点仅此一处＋下方分诊执行器——S2-A1
    // 并行单动 ctor/conn* 连接域，本件不碰（合入序 A1 先、本件 rebase 让路）
    attachSelfHeal({
      states: () => this.healView(),
      wake: (reason) => this.onExternalWake(reason),
    });
  }

  // 回前台体检（#114）：清全部退避 + 按态分诊——假在线（>30s 无下行）立即断开、
  // 等待中的长退避立即重试、挂死的 connect（>20s）掐掉重发、离线态直接发起
  private onForeground() {
    this.resetBackoff();
    for (const conn of this.conns.values()) {
      if (!this.aggregate && conn.id !== this.activeId) continue;
      if (conn.state === "online") {
        // #85 假在线修正（2026-09-21 用户实测反馈）：回前台瞬间 UI 先信陈旧的
        // connected 显示「在线」，探测判死流程走完才翻黄——用户看到的就是「一开始
        // 显示在线，过了几秒才变黄重连」。探测发起前，lastDownAt 已超 20s（>一个
        // 心跳周期 15s+PONG 往返，前台活跃连接必新鲜、后台冻结必陈旧）先把状态降为
        // 「校验中」让 UI 立即翻黄；探测通过（2.5s 内有下行）由 onMessage 恢复 online
        if (Date.now() - conn.lastDownAt > 20_000) {
          conn.resumeCheck = true;
          conn.state = "reconnecting";
          conn.stateText = "校验连接…";
          this.emit();
        }
        this.connResumeProbe(conn); // 假在线复核：>30s 无下行断开走重连，否则 PING 2.5s 确认
        continue;
      }
      if (conn.state === "reconnecting") {
        this.connConnect(conn); // 清长退避 timer，网络已随前台恢复，立即重试
        continue;
      }
      if (conn.state === "connecting") {
        // 回前台立即重启 connecting：后台期发起的 TCP connect 冻结永悬，等 20s 看门狗
        // 就是用户看到的"回前台十几二十秒才连上"（2026-09-16 实测反馈）——resume 时刻
        // 它必是冻结残骸，掐掉直接重连
        killWs(conn.ws);
        conn.ws = null;
        this.connConnect(conn);
        continue;
      }
      if (conn.state === "unpaired") {
        // 回前台立即重验一次配对（2026-09-17）：pair_nack 有桥抖动期的瞬时误判类，
        // 10 分钟静默重试不该挡住前台——重验被真踢也只是再吃一次幂等 nack 回本态
        if (conn.reconnectTimer) {
          clearTimeout(conn.reconnectTimer);
          conn.reconnectTimer = null;
        }
        conn.state = "offline";
        this.connConnect(conn);
        continue;
      }
      if (conn.state === "offline" && conn.awaitWake) {
        // 待唤醒回前台立即补发一拍 hello 问 relay 在不在（2026-09-17）：原逻辑等
        // 15s 心跳拍甚至 40 拍（≈10min）强制断开兜底——relay 已恢复时这就是用户
        // 眼里的"回前台半天连不上"。桥 ws 健康时原连接补问零成本；问早了也只是
        // 再吃一条 ROUTE_MISS 原路回待唤醒
        const ws = conn.ws;
        const cloud = conn.cloudCfg;
        const keys = this.devKeys;
        conn.wakePings = 0;
        if (ws && cloud && keys && ws.readyState === WebSocket.OPEN) {
          conn.state = "connecting";
          conn.stateText = "等待电脑端响应";
          this.emit();
          try {
            ws.send(JSON.stringify({ to: cloud.relayDev, data: seal({ t: "hello", last_seq: conn.lastSeq }, cloud.relayPubkey, keys.secretKey) }));
          } catch {}
        }
        continue;
      }
      // 🔥P0：offline/idle 且非待唤醒——直接发起（末分支本已有；connConnect 开头
      // 清残留退避 timer，后台期排定的长退避到点即被掐）
      // offline/idle 且非待唤醒：直接发起
      if ((conn.state === "offline" || conn.state === "idle") && conn.cfg && !conn.awaitWake) this.connConnect(conn);
    }
    this.probeIdleLanIdentity();
  }

  // S2-A1（DEV-75 W1·R1）：网络事件分诊（ctor 注册；事件源 net-watch.ts / expo-network）。
  // 触发口径=连通翻真（false→true；首事件基线未立也算——多扫一轮被 connConnect 的
  // epoch 幂等吸收，漏扫才是跨网黑屏）或网络换型（WiFi↔蜂窝互切主形态；NONE/UNKNOWN
  // 不算有效换型）；断网翻真→假不动作（既有退避接管，这里抢跑只攒空转轮次）。
  // 按态分诊（onForeground 同构裁剪）：online→resumeProbe 假在线复核（800ms 判死+
  // 零延迟重连既有链）；reconnecting/offline/idle/connecting→connConnect（开头清
  // 退避 timer，换网后旧 socket 由 connCycle 的 killWs 收尸）。awaitWake 不抢——
  // 桥 ws 活着等 relay-online 广播是秒级快路，事件抢连=白扔；unpaired 不抢——
  // 配对流自有 10min 重验节律（connConnect 的 unpaired 门也天然拦）
  private onNetEvent(s: NetStateEvent) {
    const was = this.netWasConnected;
    const prevType = this.netLastType;
    // isConnected 可能 undefined（部分平台不报）——按未知处理：不更新基准、不参与翻真判定
    this.netWasConnected = s.isConnected === undefined ? was : s.isConnected === true;
    this.netLastType = s.type ?? prevType;
    const became = s.isConnected === true && was !== true;
    const switched = !!s.type && s.type !== "NONE" && s.type !== "UNKNOWN" && s.type !== prevType;
    if (!became && !switched) return;
    for (const conn of this.conns.values()) {
      if (!this.aggregate && conn.id !== this.activeId) continue; // 单源模式同 onForeground 口径
      if (conn.state === "online") {
        this.connResumeProbe(conn);
        continue;
      }
      if (conn.awaitWake) continue;
      if (conn.state === "reconnecting" || conn.state === "offline" || conn.state === "idle" || conn.state === "connecting") {
        this.connConnect(conn);
      }
    }
  }

  // DEV-78（S2-A3）外部唤醒视图：在域源（聚合=全部、单源=活动源，口径同
  // onForeground）压成 selfheal 决策视图——connectable 与 connConnect 门控同口径
  //（cfg 且 token/cloud 至少其一）
  private healView(): HealConnView[] {
    const views: HealConnView[] = [];
    for (const conn of this.conns.values()) {
      if (!this.aggregate && conn.id !== this.activeId) continue;
      views.push({
        state: conn.state,
        connectable: !!(conn.cfg && (conn.cfg.token || conn.cloudCfg)),
        awaitWake: !!conn.awaitWake,
      });
    }
    return views;
  }

  // DEV-78（S2-A3）外部唤醒分诊：wakePlanFor 出单源动作，执行复用既有原语
  //（connConnect/connResumeProbe）——不新建连接域路径，S2-A1 冲突面最小
  private onExternalWake(reason: WakeReason) {
    for (const conn of this.conns.values()) {
      if (!this.aggregate && conn.id !== this.activeId) continue;
      const plan = wakePlanFor(
        {
          state: conn.state,
          connectable: !!(conn.cfg && (conn.cfg.token || conn.cloudCfg)),
          awaitWake: !!conn.awaitWake,
        },
        reason,
      );
      switch (plan) {
        case "probe-online":
          this.connResumeProbe(conn); // 复核不拆链（>30s 无下行判死才重连）
          break;
        case "reconnect-now":
          this.connConnect(conn); // connConnect 开头自带清退避 timer
          break;
        case "reverify-pair":
          // 镜像 onForeground 的 unpaired 重验（上方 :649 分支）：清 10min 静默
          // timer → offline → connConnect；真被踢只再吃一次幂等 pair_nack 回本态
          if (conn.reconnectTimer) {
            clearTimeout(conn.reconnectTimer);
            conn.reconnectTimer = null;
          }
          conn.state = "offline";
          this.connConnect(conn);
          break;
        case "wake-ping":
          // 镜像 onForeground 的 awaitWake 补 hello（上方 :660 分支）：桥 ws 还
          // 活着——不拆链补发一拍 hello 问 relay 在不在，问早了只再吃一条
          // ROUTE_MISS 原路回待唤醒
          {
            const ws = conn.ws;
            const cloud = conn.cloudCfg;
            const keys = this.devKeys;
            conn.wakePings = 0;
            if (ws && cloud && keys && ws.readyState === WebSocket.OPEN) {
              try {
                ws.send(JSON.stringify({ to: cloud.relayDev, data: seal({ t: "hello", last_seq: conn.lastSeq }, cloud.relayPubkey, keys.secretKey) }));
              } catch {}
            }
          }
          break;
        default:
          break; // leave：online(心跳不该到)/connecting(在飞周期)/idle 无凭据
      }
    }
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  //（W-RNDRAGSUSPEND 拖拽挂起机制已随 PanResponder 翻页器退役整体删除——
  //  W-PAGERFIX 清扫：suspendNotify/resumeNotify 调用方零处=notifySuspended 恒
  //  false，emit 早退分支不可达死码；快照引用稳定性现由 snapshotSessions 的
  //  src 懒盖章与未变会话对象复用保障）

  getSnapshot = (): Snapshot => this.snap;

  timelineOf(sid: string): LogEntry[] {
    const conn = this.sidIndex.get(sid) ?? this.activeConn();
    return conn?.timelines.get(sid) ?? [];
  }

  private emit(patch: Partial<Snapshot> = {}) {
    // 直接 emit 意味着全部状态（含已写入 timelines 的流式块）对监听者可见：
    // 取消挂起的日志合帧补发，避免随后再多通知一次（后续流式块会按新窗口重排）
    if (this.logEmitTimer) {
      clearTimeout(this.logEmitTimer);
      this.logEmitTimer = null;
    }
    const active = this.activeConn();
    this.snap = {
      ...this.snap,
      ...patch,
      version: this.snap.version + 1,
      // #294 批2：聚合时平铺全部源会话并写 src（源 id，角标/详情页标注/批3 路由用）；
      // 单源仍只装活动源且不写 src（watch 网关直发 sessions，保持快照字节不变）
      sessions: this.snapshotSessions(active),
      ...this.connStatusPatch(),
    };
    for (const fn of this.listeners) fn();
  }

  // 快照会话装配（#294 批2）：聚合 = 全源平铺（源内/源间排序由 ListScreen 同一比较器
  // 完成——活跃置顶 + updated_at 倒序作用于合并列表即全局混排）；单源 = 活动源直出。
  // src 懒盖章：仅缺失/不符时就地写入，对象引用跨 emit 稳定——SessionCard memo 的
  // 行级重渲（#282）依赖"未变会话引用不变"，逐对象展开会让每次 emit 全列表重渲
  private snapshotSessions(active: SourceConn | null): SessionState[] {
    if (!this.aggregate) return active ? [...active.sessions.values()] : [];
    const out: SessionState[] = [];
    for (const conn of this.conns.values()) {
      for (const s of conn.sessions.values()) {
        if (s.src !== conn.id) s.src = conn.id;
        out.push(s);
      }
    }
    return out;
  }

  // 连接状态聚合（#294 批1）：单源 = 活动源直出（既有文案/字段逐字不变）；
  // 聚合 = any-online 派生，connText `${online}/${total} 在线`（connected/connState 供
  // App.tsx 通知权限/前台服务/回前台重连取此口径，调用方零改动）
  private connStatusPatch(): Pick<Snapshot, "connected" | "connText" | "connState" | "channel" | "failNote" | "sources" | "activeSourceId" | "aggregate" | "models" | "deliverables" | "empHome" | "authFlow" | "schemaVersion" | "sourceCapabilities" | "notifications" | "notificationsLegacy" | "artPool" | "artPoolData"> {
    const sources: SourceStatus[] = [...this.conns.values()].map((c) => ({
      id: c.id,
      name: c.name,
      state: c.state,
      stateText: connStateTextWithDown(c.state, c.lastDownAt), // #conn-ux-P0-1 四态用户词 + halfconn 半连接「重连中」修正（1104 用户实锤：显示未连接但下行仍在收=状态面说谎）
      failNoteBrief: failNoteBriefOf(c.failNote), // P0-1 失败原因首句
      channel: c.channel,
      relayName: c.relayName || undefined, // #100 relay 侧自定义名（未手动改名时的默认显示）
      colorKey: c.entry.cloud?.relayDev || c.entry.wsUrl,
      platform: c.platform || undefined,
      deliverables: c.deliverables, // #146 per-源 输出物开关（详情页按会话源取数）
      acceptances: c.acceptances, // #137 待填验收单（列表 badge 跨源汇总）
      lanHint: c.lanHint || undefined, // #137 表单 LAN 链接构造（同网时用）
      allowRules: c.allowRules, // #212 记住规则（设置抽屉列表 + 按源路由删除）
      projects: c.projects, // #26 M2 项目组（列表组织区 + 组详情）
      orgConfirms: c.orgConfirms, // #26 M2 待决议确认卡
      leaderSessionId: c.leaderSessionId, // #240 W-LEADERHIDE：列表滤 Leader 卡识别源
      experiences: c.experiences, // W-EXPP2 经验域（orgZone 分节只读消费）
      experienceEnabled: c.experienceEnabled,
      rules: c.rules, // W-RULES2 铁律域（团队详情铁律节只读消费）
      rulesEnabled: c.rulesEnabled,
      boards: Object.fromEntries(c.boards), // M13-6E 板缓存对象化（回跳 dispatch 反查）
      artPool: c.artPool, // #72 E 线 产物池三态透出（artPoolGate 三重门数据面）
      artPoolData: c.artPoolData,
      schemaVersion: c.schemaVersion,
      sourceCapabilities: c.sourceCapabilities,
      notifications: c.notifications,
      notificationsLegacy: c.notifications === null,
    }));
    // #388 模型清单取活动源口径（模型切换命令无 sid 路由也走活动源）
    const activeModels = this.activeConn()?.models ?? [];
    // #71 输出物开关同口径取活动源（详情页 tab 显隐）
    const activeDeliverables = this.activeConn()?.deliverables ?? false;
    // #17 第二批 雇员独立家设置同口径取活动源（设置抽屉开关行）
    const activeEmpHome = this.activeConn()?.empHome ?? null;
    const inPlay: SourceConn[] = this.aggregate
      ? [...this.conns.values()]
      : this.activeId
        ? [this.conns.get(this.activeId)].filter((c): c is SourceConn => !!c)
        : [];
    if (!inPlay.length) return { connected: false, connText: "未配置", connState: "idle", channel: null, failNote: null, sources, activeSourceId: this.activeId, aggregate: this.aggregate, models: [], deliverables: false, empHome: null, authFlow: null, schemaVersion: undefined, sourceCapabilities: undefined, notifications: null, notificationsLegacy: true, artPool: "pending", artPoolData: [] };
    if (this.aggregate) {
      const online = inPlay.filter((c) => c.state === "online");
      const connState = online.length
        ? "online"
        : inPlay.some((c) => c.state === "connecting")
          ? "connecting"
          : inPlay.some((c) => c.state === "reconnecting")
            ? "reconnecting"
            : inPlay.some((c) => c.state === "unpaired")
              ? "unpaired"
              : "offline";
      const ref = online.find((c) => c.id === this.activeId) ?? online[0] ?? null;
      return {
        connected: online.length > 0,
        connText: `${online.length}/${inPlay.length}`,
        connState,
        channel: ref ? ref.channel : null,
        failNote: (inPlay.find((c) => c.state !== "online") ?? null)?.failNote ?? null,
        sources,
        activeSourceId: this.activeId,
        aggregate: this.aggregate,
        models: activeModels,
        deliverables: activeDeliverables,
        empHome: activeEmpHome,
        authFlow: inPlay.find((x) => x.authFlow)?.authFlow ?? null, // #102 批 B 聚合取任一活流程
        artPool: this.activeConn()?.artPool ?? "pending", // #72 E 线 活动源口径（deliverables 同款）
        artPoolData: this.activeConn()?.artPoolData ?? [],
        schemaVersion: this.activeConn()?.schemaVersion,
        sourceCapabilities: this.activeConn()?.sourceCapabilities,
        notifications: this.activeConn()?.notifications ?? null,
        notificationsLegacy: this.activeConn()?.notifications === null,
      };
    }
    const c = inPlay[0];
    return {
      connected: c.state === "online",
      // 单元模式与多元同口径：1/1（在线与否由文案颜色承载，#52 精简延续）
      connText: `${c.state === "online" ? 1 : 0}/1`,
      connState: c.state,
      channel: c.state === "online" ? c.channel : null,
      failNote: c.failNote,
      sources,
      activeSourceId: this.activeId,
      aggregate: this.aggregate,
      models: c.models,
      deliverables: c.deliverables,
      empHome: c.empHome,
      authFlow: c.authFlow, // #102 批 B 登录流程直出
      artPool: c.artPool, // #72 E 线 单源直出（聚合 return 同款活动源口径）
      artPoolData: c.artPoolData,
      schemaVersion: c.schemaVersion,
      sourceCapabilities: c.sourceCapabilities,
      notifications: c.notifications,
      notificationsLegacy: c.notifications === null,
    };
  }

  // 流式日志合帧（#282）：SESSION_LOG 流式块高频到达，逐块 emit 会让列表/详情整树
  // 重渲占满 JS 线程——bridgeless 下硬件 back 事件异步排队后无超时兜底，被持续挤压
  // 即表现为详情页连按返回无响应/积压齐发塌缩退出。数据仍同步写入 timelines
  // （不丢块、不乱序），仅通知按窗口合并：距上次通知 ≥LOG_FRAME_MS 的首块立即发
  // （保住首块跟手），窗口内的后续块合并为窗口末的一次补发（末帧 flush）。
  // 多源共用全局一个合帧窗口，通知频率反而更低
  private static readonly LOG_FRAME_MS = 200;
  private logEmitAt = 0;
  private logEmitTimer: ReturnType<typeof setTimeout> | null = null;

  private emitLogFrame() {
    const now = Date.now();
    const elapsed = now - this.logEmitAt;
    if (elapsed >= RelayStore.LOG_FRAME_MS) {
      this.logEmitAt = now;
      this.emit();
      return;
    }
    if (!this.logEmitTimer) {
      this.logEmitTimer = setTimeout(() => {
        this.logEmitTimer = null;
        this.logEmitAt = Date.now();
        this.emit();
      }, RelayStore.LOG_FRAME_MS - elapsed);
    }
  }

  // ---------- 设备密钥（AsyncStorage 设备级，云通道 E2E 身份，跨源共用） ----------

  private async deviceKeys(): Promise<BoxKeyPair> {
    if (this.devKeys) return this.devKeys;
    setRandomBytes(getRandomBytes); // Hermes 无全局 crypto，注入 expo-crypto
    try {
      const raw = await AsyncStorage.getItem("ccr_device_keys");
      if (raw) {
        const kp = JSON.parse(raw) as BoxKeyPair;
        if (kp.publicKey && kp.secretKey) {
          this.devKeys = kp;
          return kp;
        }
      }
    } catch {}
    const kp = generateKeyPair();
    this.devKeys = kp;
    try {
      await AsyncStorage.setItem("ccr_device_keys", JSON.stringify(kp));
    } catch {}
    return kp;
  }

  // ---------- 设备列表（0.7 批 2 议题①消费面） ----------

  // 本机在某源 peers 表里的身份（设备列表「本机」行判定）：云源 = 派生 dev
  //（cloudDevFor 同款口径），LAN 源 = devId(pubkey,"ph")。密钥未就绪/源不存在
  // 回 null（调用方不显示本机标记——不猜测）
  localPeerId(sourceId: string): { dev: string; name: string } | null {
    const conn = this.conns.get(sourceId);
    const keys = this.devKeys;
    if (!conn || !keys) return null;
    const dev = conn.cloudCfg
      ? resolveCloudDev(conn.cloudCfg, keys.publicKey)
      : devId(keys.publicKey, "ph");
    return { dev, name: deviceDisplayName() };
  }

  // ---------- 多服务器配置（ccr_conns 列表 + ccr_active 指针；旧 ccr_conn 自动迁移） ----------

  private async readServers(): Promise<ServerEntry[]> {
    try {
      const raw = await AsyncStorage.getItem("ccr_conns");
      if (raw !== null) {
        const list = JSON.parse(raw) as ServerEntry[];
        if (Array.isArray(list)) return list.filter((e) => e && e.wsUrl);
      }
    } catch {}
    // 旧单条配置迁移
    try {
      const raw = await AsyncStorage.getItem("ccr_conn");
      if (raw) {
        const cfg = JSON.parse(raw) as ConnConfig;
        if (cfg.wsUrl && cfg.token) {
          // W-LANFIX：老单条迁移落多条列表时路径补全（直连形态，裸 host 一并升级）
          const entry: ServerEntry = { id: uuid(), name: hostOf(cfg.wsUrl), wsUrl: withWsPath(cfg.wsUrl), token: cfg.token };
          await AsyncStorage.setItem("ccr_conns", JSON.stringify([entry]));
          await AsyncStorage.setItem("ccr_active", entry.id);
          await AsyncStorage.removeItem("ccr_conn");
          return [entry];
        }
      }
    } catch {}
    return [];
  }

  async loadServers(): Promise<ServerEntry[]> {
    this.servers = await this.readServers();
    return this.servers;
  }

  async activeServerId(): Promise<string | null> {
    return (await AsyncStorage.getItem("ccr_active")) ?? null;
  }

  // entry 持久化（token 可为空 = 不记住令牌）；connectToken = 本次实际连接用的令牌。
  // #398 同目标归并（addCloudByInvite 落盘也经此入口）：id 命中照旧整条替换；
  // id 未命中但目标等价（127.0.0.1/localhost/内网 IP 写法差异、同机重复添加/重复
  // 扫码）时复用既有条目——刷新名称/token/cloud 并沿用旧 id，不再 push 新条目，
  // 连接缓存与活动指针因 id 不变天然连续
  async connectServer(entry: ServerEntry, connectToken?: string): Promise<void> {
    const list = await this.readServers();
    let target = entry;
    const idx = list.findIndex((e) => e.id === entry.id);
    if (idx >= 0) {
      list[idx] = entry;
    } else {
      const dup = list.findIndex((e) => sameTargetEntry(e, entry));
      if (dup >= 0) {
        const old = list[dup];
        // 身份等价但地址形态不同（桥地址 ↔ 内网直连）：wsUrl/token 是配套对（内网地址
        // 配 LAN 令牌、桥地址配桥令牌），保留既有地址对、只吸收名称与云桥配置，防
        // 「LAN 地址挂桥令牌」的错配；同地址（写法差异/重复添加）则照旧 token 互补
        const la = lanTargetOf(entry.wsUrl);
        const lb = lanTargetOf(old.wsUrl);
        const crossKind = !(la && lb && la.host === lb.host && la.port === lb.port);
        target = {
          ...old,
          name: entry.name || old.name,
          // W-LANFIX：同 host:port（直连写法差异/重复添加）时吸收新提交的路径形态——
          // 存量裸条目（无 /ws）在下次添加/扫码等价命中时自动升级为带路径写法，
          // 迁移保留路径（已有路径原样透传，见 withWsPath）
          ...(crossKind ? {} : { token: entry.token || old.token, wsUrl: withWsPath(entry.wsUrl) }),
          cloud: entry.cloud ?? old.cloud ?? null,
        };
        list[dup] = target;
      } else {
        list.push(entry);
      }
    }
    this.servers = list;
    await AsyncStorage.setItem("ccr_conns", JSON.stringify(list));
    await AsyncStorage.setItem("ccr_active", target.id);
    this.activeId = target.id;
    const tk = connectToken ?? target.token;
    const conn = this.ensureConn(target);
    if (tk || target.cloud) {
      // 纯云桥条目（公共桥 token 留空）也在此建连：tk 为空串但 target.cloud 存在，
      // applyConfig→connConnect 按 cloudCfg 走云通道（connConnect 门控同步放行）。
      // 聚合时只建/换该源不拆其他源并设 active（applyConfig 天然满足）；活动源
      // 目标一致且在连则被幂等跳过，不拆重建
      this.applyConfig(conn, target, tk);
      // #27（2026-09-10 用户定则）：单源模式切源不再拆旧源连接——「单源」是视图
      // 过滤（列表只显示选中源），不是连接独占。旧实现（#291/#294 防僵尸）拆掉
      // 其他源致用户切源后家里失连；僵尸风险由 deleteServer/换绑地址的显式
      // connDisconnect 兜底，普通切源留下的连接是活跃 socket 不是僵尸
    }
  }

  async deleteServer(id: string): Promise<void> {
    const list = (await this.readServers()).filter((e) => e.id !== id);
    this.servers = list;
    await AsyncStorage.setItem("ccr_conns", JSON.stringify(list));
    // 聚合时销毁该源（killWs + 清缓存 + 出 Map）；其余源不受扰
    this.destroyConn(id);
    if ((await AsyncStorage.getItem("ccr_active")) === id) {
      const next = list[0];
      await AsyncStorage.setItem("ccr_active", next ? next.id : "");
      this.activeId = next ? next.id : null;
      if (next) {
        const nc = this.ensureConn(next);
        if (next.token || next.cloud) this.applyConfig(nc, next, next.token);
      } else {
        // 删光全部服务器：清空全局汇报状态，避免列表空了却仍显示"已连接"的幽灵连接
        this.taskDoneQueue = [];
        this.reportedTaskTs.clear();
        // #85：源全删即无保活对象——停常驻前台服务（通知随之消失），不再空挂
        if (fgSupported()) stopForegroundService();
        this.emit({ taskDoneQueue: [] });
        return;
      }
    }
    this.emit();
  }

  // 编辑服务器条目（名称/地址/令牌/云桥）：不切活动指针；连接相关字段变化时只重连被改的源
  async updateServer(
    id: string,
    patch: { name?: string; wsUrl?: string; token?: string; cloud?: CloudConfig | null; relayDev?: string | null },
  ): Promise<void> {
    const list = await this.readServers();
    const idx = list.findIndex((e) => e.id === id);
    if (idx < 0) return;
    const before = list[idx];
    // 改地址 = 可能换指另一台 relay：旧 LAN 身份标记随之失效，清掉防凭旧身份误并（#401）
    const eff: typeof patch =
      patch.wsUrl !== undefined && patch.wsUrl !== before.wsUrl ? { ...patch, relayDev: null } : patch;
    list[idx] = { ...before, ...eff };
    this.servers = list;
    await AsyncStorage.setItem("ccr_conns", JSON.stringify(list));
    const conn = this.conns.get(id);
    if (conn) {
      conn.entry = list[idx];
      conn.name = list[idx].name;
    }
    const changed =
      (patch.wsUrl !== undefined && patch.wsUrl !== before.wsUrl) ||
      (patch.token !== undefined && patch.token !== before.token) ||
      (patch.cloud !== undefined && JSON.stringify(patch.cloud ?? null) !== JSON.stringify(before.cloud ?? null));
    if (!changed || !conn) return;
    // 单源模式只重连活动源（非活动源本就不在连）；聚合模式重连被改源
    if (!this.aggregate && id !== this.activeId) return;
    const tk = list[idx].token;
    if (tk || list[idx].cloud) this.applyConfig(conn, list[idx], tk);
  }

  async loadConfig(): Promise<ConnConfig | null> {
    // 启动时先读"已清除/已看过汇报"水位（#254）：SNAPSHOT 恢复要用它们挡复活与重复计数，
    // 须赶在首次快照前就绪
    try {
      const v = await AsyncStorage.getItem("ccr_task_seen");
      if (v) this.taskSeen = JSON.parse(v) as Record<string, number>;
      const v2 = await AsyncStorage.getItem("ccr_task_viewed");
      if (v2) this.taskViewed = JSON.parse(v2) as Record<string, number>;
    } catch {}
    // 聚合开关（#294 批4）：抽屉「显示」区开关经 display-settings.setAggregate 持久化，
    // 这里启动读取（早于 connect 分发，见 display-settings 同键注释）
    try {
      this.aggregate = (await AsyncStorage.getItem("cc.display.aggregate")) === "1";
    } catch {}
    // #398 启动归并清理（同目标：历史多写法/重复添加）+ #401 补强同源身份归并（跨
    // LAN/云桥双条目）：先按身份合一——「云桥条目 + 曾连过的 LAN 条目」凭 relay_dev
    // 等价追溯合并（在线/已配对者优先保留，字段互补）；再走同目标归并。结果一次
    // 落盘，活动指针指向被并条目时改指幸存者
    const read = await this.readServers();
    const ident = mergeByIdentity(read);
    const dedup = dedupeServers(ident.list);
    const remap = new Map([...ident.remap, ...dedup.remap]);
    const list = dedup.list;
    if (list !== read) {
      await AsyncStorage.setItem("ccr_conns", JSON.stringify(list));
      const aid = await AsyncStorage.getItem("ccr_active");
      const fixed = aid ? remap.get(aid) : undefined;
      if (fixed) await AsyncStorage.setItem("ccr_active", fixed);
    }
    this.servers = list;
    const activeId = await AsyncStorage.getItem("ccr_active");
    const active = list.find((e) => e.id === activeId) ?? list[0];
    this.activeId = active ? active.id : null;
    // 无标记的 LAN 闲置条目主动补身份（同一 WiFi 下即能把「云桥 + LAN 直连」存量双条目并掉；
    // 探测异步进行，不阻塞启动连接）
    this.probeIdleLanIdentity();
    // 活动服务器没记令牌（勾了不记住）：单源停在设置页，列表里点它补输令牌；
    // 已配对云桥的条目例外——桥 token 本就允许留空（公共桥），cloud 配置即建连凭据。
    // 聚合模式回落任一可连源（#294 审查修复——聚合本就逐源建连，不能因活动源
    // 缺令牌把整个 App 卡在设置页；活动指针仍指向用户选的源）
    const connectable = (e: ServerEntry) => !!e.token || !!e.cloud;
    if (!active || !connectable(active)) {
      if (!this.aggregate) return null;
      const any = list.find(connectable);
      if (!any) return null;
      const fc = this.ensureConn(any);
      fc.cfg = { wsUrl: any.wsUrl, token: any.token };
      fc.cloudCfg = any.cloud ?? null;
      return fc.cfg;
    }
    const conn = this.ensureConn(active);
    conn.cfg = { wsUrl: active.wsUrl, token: active.token };
    conn.cloudCfg = active.cloud ?? null;
    return conn.cfg;
  }

  // 聚合开关切换（#294）：true→逐源建连（活动源目标一致且在连，被幂等跳过不拆重建）；
  // false→其余源拆连接清 timer，保留 sessions/timelines/lastSeq 内存缓存——再开时按
  // last_seq 续传无感恢复，只有 deleteServer 才彻底清
  setAggregate(v: boolean) {
    if (this.aggregate === v) return;
    this.aggregate = v;
    if (v) {
      for (const e of this.servers) {
        if (!e.token && !e.cloud) continue;
        this.applyConfig(this.ensureConn(e), e, e.token);
      }
    }
    // 多元→单元不拆非活动源（2026-09-16 保活原则）：切模式/切源都只切画面展示。
    // 旧实现在此断开后台源，切回时必须从零重连（"连接中"迟迟不在线，用户实测）
    this.emit();
  }

  // ---------- 源连接管理 ----------

  private ensureConn(entry: ServerEntry): SourceConn {
    let conn = this.conns.get(entry.id);
    if (!conn) {
      conn = {
        id: entry.id,
        name: entry.name,
        entry,
        cfg: null,
        cloudCfg: entry.cloud ?? null,
        ws: null,
        channel: null,
        state: "idle",
        stateText: null,
        failNote: null,
        lastSeq: 0,
        activitySeq: new Map(),
        models: [],
        platform: "",
        deliverables: false,
        schemaVersion: undefined,
        sourceCapabilities: undefined,
        notifications: null,
        artPool: "pending", // #72 E 线：未探明（首个 SNAPSHOT 到达且 online 时探测一次）
        artPoolData: [],
        artPoolProbing: false,
        acceptances: [], // #137 SNAPSHOT 覆盖式更新（收到快照前为空）
        allowRules: null, // #212 SNAPSHOT 覆盖式更新（null = 旧 relay 无 allow_rules 字段）
        empHome: null, // #17 第二批 SNAPSHOT 覆盖式更新（null = 旧 relay 无 settings 字段）
        projects: null, // #26 M2 SNAPSHOT 覆盖式更新（null = 旧 relay 无团队字段）
        orgConfirms: [],
        leaderSessionId: "", // #240 W-LEADERHIDE：SNAPSHOT 覆盖式更新（空串=未收到/无锚/旧 relay）
        boards: new Map(),
      boardFreshAt: new Map(),
        experiences: null, // W-EXPP2 SNAPSHOT 覆盖式锚定（null = 旧 relay 无经验域）
        experienceEnabled: true, // 缺省开（第七键缺省 true；SNAPSHOT.experience_enabled 收敛）
        rules: null, // W-RULES2 同款覆盖式锚定（null = 旧 relay 无铁律域）
        rulesEnabled: true,
        anchoredBoards: new Set(), // M13-4ADD 板 delta 锚定集（覆盖式帧/重拉 ack 确立）
        boardResync: new Set(), // M13-4ADD 重拉 in-flight 防抖
        authFlow: null, // #102 批 B 引擎登录流程（AUTH_REQUIRED 覆盖式；null = 卡收）
        sessions: new Map(),
        timelines: new Map(),
        reconnectDelay: RECONNECT_BASE_MS,
        connEvents: [],
        reconnectTimer: null,
        countdownTimer: null,
        retryAt: 0,
        relayName: "",
        lanHint: "",
        lanToken: "",
        lanUpgrading: false,
        lanUpgradeCool: 0,
        lanProbeCool: 0,
        fastRetry: false,
        hbTimer: null,
        probeTimer: null,
        lastDownAt: 0,
        connectStartedAt: 0,
        epoch: 0,
        pendingCmds: new Map(),
      };
      this.conns.set(entry.id, conn);
    } else {
      conn.entry = entry;
      conn.name = entry.name;
    }
    return conn;
  }

  private activeConn(): SourceConn | null {
    return this.activeId ? this.conns.get(this.activeId) ?? null : null;
  }

  // 换连入口（#291 纪律：所有重建路径必经 connDisconnect→killWs，含 probeLan 失败分支）。
  // 幂等降级为 conn 级：目标与该源最后建连参数一致且 connecting/online → 跳过重建；
  // 目标一致但已断 → 保留缓存直接续连（last_seq 续传）；目标变化 → 清缓存全量重建
  private applyConfig(conn: SourceConn, entry: ServerEntry, token: string) {
    const sameTarget =
      !!conn.cfg &&
      conn.cfg.wsUrl === entry.wsUrl &&
      conn.cfg.token === token &&
      sameCloud(conn.cloudCfg, entry.cloud ?? null);
    if (sameTarget && (conn.state === "connecting" || conn.state === "online")) return;
    if (sameTarget && conn.state === "unpaired") {
      // 未配对终态下的显式重连（重新配对完成/用户点选连接）：强制重走连接周期验证
      // 身份——connDisconnect 把状态复位 offline，connConnect 的 unpaired 门放行
      this.connDisconnect(conn);
      this.connConnect(conn);
      return;
    }
    if (!sameTarget) {
      for (const sid of conn.sessions.keys()) {
        if (this.sidIndex.get(sid) === conn) this.sidIndex.delete(sid);
      }
      conn.sessions.clear();
      conn.timelines.clear();
      conn.activitySeq.clear();
      conn.lastSeq = 0;
      conn.schemaVersion = undefined;
      conn.sourceCapabilities = undefined;
      conn.notifications = null;
      conn.cfg = { wsUrl: entry.wsUrl, token };
      conn.cloudCfg = entry.cloud ?? null;
    }
    this.connDisconnect(conn);
    this.connConnect(conn);
  }

  // 拆单个源：掐周期/timer/在途命令 + killWs；不动 sessions/timelines/lastSeq 缓存。
  // hbTimer 不在此清（对齐旧 disconnect）：残留一拍后由 startHb 的 ws 守卫自清
  private connDisconnect(conn: SourceConn) {
    conn.epoch++;
    conn.reconnectDelay = RECONNECT_BASE_MS;
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    this.clearCountdown(conn);
    if (conn.probeTimer) {
      clearTimeout(conn.probeTimer);
      conn.probeTimer = null;
    }
    this.clearPendingCmds(conn);
    killWs(conn.ws);
    conn.ws = null;
    conn.channel = null;
    conn.state = "offline";
    conn.stateText = null;
    conn.failNote = null;
  }

  private clearCountdown(conn: SourceConn) {
    if (conn.countdownTimer) {
      clearInterval(conn.countdownTimer);
      conn.countdownTimer = null;
    }
  }

  // 彻底销毁（仅 deleteServer 触达）：拆连接 + 清缓存 + 出 Map + 摘 sidIndex
  private destroyConn(id: string) {
    const conn = this.conns.get(id);
    if (!conn) return;
    this.connDisconnect(conn);
    for (const sid of conn.sessions.keys()) {
      if (this.sidIndex.get(sid) === conn) this.sidIndex.delete(sid);
    }
    conn.sessions.clear();
    conn.timelines.clear();
    conn.activitySeq.clear();
    conn.lastSeq = 0;
    this.conns.delete(id);
  }

  // 断开即清空该源在途命令。halfconn R1（P2①·双审）：原「在途命令由各自超时兜底」
  // 注释不实——timer 已清无人回调（fetchArtifact 自带 90s 外全部悬置），改为逐项
  // onAck 收口；已发出的命令可能实际送达（ACK 随断链丢），措辞按「结果未知」不谎报
  // 失败，重连快照对账语义保留；残留 timer 只会在离线窗口误报、甚至把重发打到新连接上
  private clearPendingCmds(conn: SourceConn) {
    for (const p of conn.pendingCmds.values()) {
      clearTimeout(p.timer);
      try { p.onAck?.({ ok: false, err: "连接断开，命令结果未知（可能已送达，重连后对账）" }); } catch { /* 回调异常不阻清场 */ }
    }
    conn.pendingCmds.clear();
  }

  // #90 回前台退避重置：后台期间累积的长退避（可达 300s）在用户回到前台后不应
  // 继续生效——重置为起步值，配合 connect() 的清 timer 语义实现「回前台即快连」
  resetBackoff() {
    for (const conn of this.conns.values()) conn.reconnectDelay = RECONNECT_BASE_MS;
  }

  // 对外连接入口（启动自动连/回前台重连/手动重连按钮共用）：内部按 aggregate 分发
  // 聚合逐源建连 / 单源只连活动源。unpaired 终态不自动重试（relay 已明确不认此
  // 身份，重试只会反复吃 pair_nack）——重配对走 applyConfig 的强制重连分支
  connect() {
    if (this.aggregate) {
      for (const e of this.servers) {
        if (!e.token && !e.cloud) continue;
        if (this.conns.get(e.id)?.state === "unpaired") continue;
        this.applyConfig(this.ensureConn(e), e, e.token);
      }
      return;
    }
    const conn = this.activeConn();
    if (conn && conn.state !== "unpaired") this.connConnect(conn);
  }

  // 手动重试（②：失败态「立即重试」按钮）：重置退避到起步值并立刻重走连接周期，
  // 之后失败仍按 3s→30s 指数退避续跑。unpaired 终态不受理——配对问题重试无解，
  // UI 在该态显示重新配对引导而非重试钮
  retryNow() {
    if (this.aggregate) {
      for (const e of this.servers) {
        if (!e.token && !e.cloud) continue;
        const conn = this.ensureConn(e);
        conn.reconnectDelay = RECONNECT_BASE_MS;
        if (conn.state === "unpaired") continue;
        this.applyConfig(conn, e, e.token);
      }
      return;
    }
    const conn = this.activeConn();
    if (!conn || conn.state === "unpaired") return;
    conn.reconnectDelay = RECONNECT_BASE_MS;
    this.connConnect(conn);
  }

  disconnect() {
    if (this.logEmitTimer) {
      clearTimeout(this.logEmitTimer);
      this.logEmitTimer = null;
    }
    if (this.aggregate) {
      for (const conn of this.conns.values()) this.connDisconnect(conn);
      return;
    }
    const conn = this.activeConn();
    if (conn) this.connDisconnect(conn);
  }

  // 连接周期：先 LAN 直连（探测超时），失败且已配对云桥则本轮转云通道。每源独立循环。
  // unpaired 门：未配对终态不再发起（自动路径 connect/scheduleReconnect 均已拦；
  // 显式重连经 applyConfig→connDisconnect 先复位 offline 再进来，不受影响）
  private connConnect(conn: SourceConn) {
    if (!conn.cfg) return;
    // 无令牌的纯云桥条目（公共桥 token 留空）也放行：凭 cloudCfg 走云通道；
    // 既无令牌也无云桥配置才无从建连
    if (!conn.cfg.token && !conn.cloudCfg) return;
    if (conn.state === "unpaired") return;
    conn.resumeCheck = false; // #85 新连接周期：上一轮校验作废
    // #85 后台保活（2026-09-21）：任一源发起连接即 ensure 常驻前台服务（notify 侧
    // 已去抖，重连周期高频触达无副作用）。此前 FGS 只有下载更新时被复用，日常根本
    // 没人启动：进程入 cached 池被 freezer 冻结 → 15s 心跳停 → WS 空闲被断，回前台
    // 才发现断线重连（"后台老是断开/回前台特别慢"的根因）。挂 connConnect 收口全
    // 路径（启动恢复 connect()/手动添加 connectServer()/重连 scheduleReconnect）；
    // FGS 被杀自愈也靠这条。ColorOS 等 ROM 冻 FGS 仍需电池豁免（设置→后台保活卡）
    if (fgSupported()) startForegroundService();
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    this.clearCountdown(conn);
    const ep = ++conn.epoch;
    conn.connectStartedAt = Date.now();
    conn.state = "connecting";
    conn.stateText = null;
    this.emit();
    if (conn.cloudCfg && !this.devKeys) void this.deviceKeys();
    void this.connCycle(conn, ep);
  }

  // #85 密钥读取竞速兜底：AsyncStorage.getItem 无超时——原生层偶发挂死（冷启动
  // 高压/低端机实测）时 await deviceKeys() 永久悬置，connCycle 卡 connecting 零
  // 流量，20s 看门狗重试也只能再挂一轮。5s 竞速：未就绪返回 null，调用方按
  // 「云凭据未就绪」回落常规退避重试；in-flight 读取照常完成并缓存，下轮即就绪。
  // 绝不能在超时后现场生成新密钥顶替——身份（公钥）一换 relay 侧 peers 对不上，
  // 直接变未配对
  private keysSoon(ms = 5000): Promise<BoxKeyPair | null> {
    return Promise.race([
      this.deviceKeys(),
      new Promise<null>((r) => setTimeout(() => r(null), ms)),
    ]);
  }

  // #95 云身份 LAN 回箱握手：hello 拿 nonce（校验 relay_dev 防连错机）→
  // box{dev,nonce} 给 relay → 回箱（用本机 dev 公钥加密的 token）解开
  private async lanHandshake(conn: SourceConn): Promise<string> {
    if (!conn.lanHint || !conn.cloudCfg) return "";
    const keys = await this.keysSoon();
    if (!keys) return "";
    // dev 身份与云通道 openCloud 同口径：显式登记（配对落库 stamp）优先，否则按
    // （本机公钥, relayDev）派生（0.7 批 1 件 3——跨 relay 并发不互踢，见 cloudDevFor）
    const dev = resolveCloudDev(conn.cloudCfg, keys.publicKey);
    try {
      const base = `http://${conn.lanHint}`;
      const h = await (await fetch(`${base}/api/lan-hello`, { signal: AbortSignal.timeout(2000) })).json() as { ok?: boolean; relay_dev?: string; nonce?: string };
      if (!h?.ok || !h.nonce || h.relay_dev !== conn.cloudCfg.relayDev) return "";
      // #95 修正：dev 明文路由键 + box 内只放 nonce（relay 用 peers[dev] 公钥验解）
      const box = seal({ nonce: h.nonce }, conn.cloudCfg.relayPubkey, keys.secretKey);
      const r = await (await fetch(`${base}/api/lan-auth`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ dev, box }), signal: AbortSignal.timeout(2500),
      })).json() as { ok?: boolean; box?: { n: string; c: string } };
      if (!r?.ok || !r.box) return "";
      // 回箱发送方是 relay：unseal 用 relay 公钥（rk）配本机私钥——曾误传自己公钥
      const out = unseal<{ token?: string }>(r.box, conn.cloudCfg!.relayPubkey, keys.secretKey);
      return out?.token ?? "";
    } catch { return ""; }
  }

  // 短超时 WS 试连（握手换 token 后的同网直连探测；失败抛异常由调用方回落）
  private tryWs(url: string, token: string, timeoutMs: number): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      let ws: WebSocket;
      const timer = setTimeout(() => { try { ws?.close(); } catch {} reject(new Error("timeout")); }, timeoutMs);
      try { ws = new WebSocket(`${url}?token=${encodeURIComponent(token)}`); } catch { clearTimeout(timer); reject(new Error("bad url")); return; }
      ws.onopen = () => { clearTimeout(timer); resolve(ws); };
      ws.onerror = () => { clearTimeout(timer); reject(new Error("ws error")); };
      ws.onclose = () => { clearTimeout(timer); reject(new Error("closed")); };
    });
  }

  private async connCycle(conn: SourceConn, ep: number) {
    const cfg = conn.cfg!;
    killWs(conn.ws);
    conn.ws = null;
    conn.channel = null;
    // #95 云条目同网直连：SNAPSHOT lan_hint 指路，云身份回箱握手换 LAN token 后
    // 直连（channel=lan 低延迟）。握手/探测任一步失败静默回落云桥——行为与旧版一致
    let lanWs: WebSocket | null = null;
    if (conn.cloudCfg && !isLanUrl(cfg.wsUrl)) {
      if (conn.lanHint && conn.cloudCfg && Date.now() >= conn.lanProbeCool) {
        const token = conn.lanToken || await this.lanHandshake(conn);
        if (token) {
          conn.lanToken = token;
          try {
            lanWs = await this.tryWs(`ws://${conn.lanHint}/ws`, token, 1800);
          } catch { lanWs = null; }
          if (!lanWs) conn.lanToken = ""; // 握到的 token 连不上（relay 关了/换网段）→ 下轮重握手
        }
        // 断网提速：LAN 握手/试连整链失败 → 60s 冷却内下轮直连云桥，不再每轮串行空探
        //（Wi-Fi 断后 2~6s/轮 × 指数退避轮次 = 用户实测 20~30s"连接中"的主因之一）
        if (!lanWs) conn.lanProbeCool = Date.now() + 60_000;
      }
    } else {
      lanWs = await this.probeLan(conn, cfg);
    }
    if (ep !== conn.epoch) {
      try {
        lanWs?.close();
      } catch {}
      return;
    }
    if (lanWs) {
      this.adoptLan(conn, lanWs);
      return;
    }
    if (conn.cloudCfg && !this.devKeys) {
      // 冷启动首轮 keys 还没从 AsyncStorage 就绪（connConnect 里是 fire-and-forget 预取，
      // 微任务级）：等一拍再判，消除「首轮必 offline」的假失败（旧版靠下一轮重连兜底，
      // 退避起步 3s 后这个空窗会被放大成可见的假诊断）。#85：改 keysSoon 竞速——
      // 原生存储挂死时这里曾永久悬置（见 keysSoon 注释）
      await this.keysSoon();
      if (ep !== conn.epoch) return;
    }
    if (conn.cloudCfg && this.devKeys) {
      this.openCloud(conn, conn.cloudCfg);
      return;
    }
    conn.state = "offline";
    conn.stateText = null;
    // LAN 探测失败且无云通道可转：纯 LAN 条目不可达（PC 离线/不在同一 WiFi）
    conn.failNote = conn.cloudCfg ? "云桥凭据未就绪，稍后自动重试" : "直连失败：确认 PC 在线且与手机同一 WiFi，远程请用云桥";
    this.emit();
    this.scheduleReconnect(conn);
  }

  // LAN 探测：open 即成功（返回活连接，由调用方接管）；超时/出错返回 null
  private probeLan(conn: SourceConn, cfg: ConnConfig): Promise<WebSocket | null> {
    return new Promise((resolve) => {
      // W-LANFIX：存量裸 host 条目（无 /ws 路径）在此补全——path=/ 会被 relay 拒成
      // 5s 重连死循环，防御层让坏条目立即复活（写入端根修见 SetupScreen/归并吸收）
      const url =
        withWsPath(cfg.wsUrl) +
        "?token=" + encodeURIComponent(cfg.token) +
        (conn.lastSeq > 0 ? "&last_seq=" + conn.lastSeq : "");
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        resolve(null);
        return;
      }
      let settled = false;
      const timer = setTimeout(() => done(null), LAN_PROBE_MS);
      const done = (result: WebSocket | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!result) killWs(ws);
        resolve(result);
      };
      ws.onopen = () => done(ws);
      ws.onerror = () => done(null);
      ws.onclose = () => done(null);
    });
  }

  private adoptLan(conn: SourceConn, ws: WebSocket) {
    conn.ws = ws;
    conn.channel = "lan";
    conn.reconnectDelay = RECONNECT_BASE_MS;
    conn.fastRetry = true;
    this.noteConnUp(conn); // conn-stability：复通记断→通时长
    conn.state = "online";
    conn.stateText = null;
    conn.failNote = null;
    this.emit();
    try { linkqRn.onOpen("lan"); } catch { /* 遥测尽力而为 */ } // [W-LINKQUALITY-R1]（A审 P1-2）LAN 通道恢复也记账——原仅 openCloud 挂点=RN LAN 闪断只有 drop 无 reconnect
    setTimeout(() => { try { this.flushLinkq(conn); } catch { /* 尽力而为 */ } }, 2500);
    this.drainHalfconn(); // halfconn：LAN 源回在线——自愈队列重路由重发（B 类等的就是这一拍）
    this.startHb(conn, ws);
    ws.onclose = () => {
      if (conn.ws !== ws) return;
      this.stopHb(conn);
      this.clearPendingCmds(conn);
      this.recordConnEvent(conn, "net-drop", "LAN 直连断开（onclose 无 code——网络切换/后台冻结/电脑端断电）"); // conn-stability 打点
      conn.state = "offline";
      conn.stateText = null;
      conn.channel = null;
      this.emit();
      this.scheduleReconnect(conn);
    };
    ws.onerror = () => {};
    ws.onmessage = (ev: WebSocketMessageEvent) => {
      if (conn.ws !== ws) return;
      conn.lastDownAt = Date.now();
      let msg: Envelope | CommandAck;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      this.safeOnMessage(conn, msg, "lan");
    };
  }

  private openCloud(conn: SourceConn, cloud: CloudConfig) {
    const keys = this.devKeys!;
    // 本机在桥上的身份：显式登记（配对落库 stamp）优先，否则按（本机公钥,
    // relayDev）派生。0.7 批 1 件 3：不再全条目共用 devId(本机公钥,"ph")——跨
    // relay 并发连接在桥上互不顶替；存量条目换 dev 首连经 relay 双身份兼容
    // （cloud-client.ts peers 查 miss 逐公钥试解）自动登记别名，无需重新配对
    const dev = resolveCloudDev(cloud, keys.publicKey);
    const url =
      cloud.url +
      (cloud.url.includes("?") ? "&" : "?") +
      "token=" + encodeURIComponent(cloud.token) +
      "&dev=" + encodeURIComponent(dev);
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      conn.state = "offline";
      conn.stateText = null;
      conn.failNote = "云桥地址无效";
      this.emit();
      this.scheduleReconnect(conn);
      return;
    }
    conn.ws = ws;
    conn.channel = "cloud";
    // 开门标记：区分「桥都连不上」（地址错/断网/封锁 → 传输层，自动重试）与开门后的
    // 各种断开（relay 离线/桥闪断）。三态拆分 ④c 的诊断依据
    let opened = false;
    // #85 开门超时（2026-09-21 用户实测：回前台重连 20 多秒，冷启动反而 5 秒）：
    // new WebSocket 无 connect 超时，回前台瞬间 ColorOS 网络栈还在从后台限网恢复，
    // TCP connect 挂死要等满 20s 看门狗才被掐——用户全程看着「连接中」干等。
    // CF 桥握手正常 <3s，6s 未开门即判挂死：killWs（CONNECTING 期 close 是 no-op，
    // 必须摘 handler + 晚开门补刀）+ fastRetry 800ms 快发（此时网络基本已恢复，
    // 第二轮秒连）。最坏 20s 压到 ~9s。LAN 探测/握手 fetch 均自带超时，唯此环节裸奔
    const openTimer = setTimeout(() => {
      if (conn.ws !== ws) return;
      killWs(ws);
      conn.ws = null;
      conn.channel = null;
      conn.state = "offline";
      conn.stateText = null;
      conn.failNote = "云桥连接超时，自动重试中";
      conn.fastRetry = true;
      this.emit();
      this.scheduleReconnect(conn);
    }, 6000);
    ws.onopen = () => {
      if (conn.ws !== ws) return;
      clearTimeout(openTimer);
      opened = true;
      conn.reconnectDelay = RECONNECT_BASE_MS;
      conn.fastRetry = true;
      try { linkqRn.onOpen("cloud"); } catch { /* 遥测尽力而为 */ } // [W-LINKQUALITY] RN 段恢复（downtime+attempts 随补报上行；R1 通道分键+帧上行）
      setTimeout(() => { try { this.flushLinkq(conn); } catch { /* 尽力而为 */ } }, 2500);
      // #33 假在线修正：桥 ws 开门 ≠ relay 在线（手机云通道连的是桥，relay 关机时
      // 桥照样开门）。真在线 = 收到 relay 首帧（SNAPSHOT/pong，onMessage 置位）；
      // 开门态标 connecting + 「等待电脑端响应」，用户不再看到关机电脑「在线」
      conn.state = "connecting";
      conn.stateText = "等待电脑端响应";
      conn.failNote = null;
      this.emit();
      this.startHb(conn, ws, cloud, keys);
      ws.send(
        JSON.stringify({
          to: cloud.relayDev,
          data: seal({ t: "hello", last_seq: conn.lastSeq }, cloud.relayPubkey, keys.secretKey),
        }),
      );
      // #401 补强：云通道在线（自身身份已知）即主动为无标记的 LAN 闲置条目补身份——
      // 同一 WiFi 时探测可达，「云桥 + LAN 直连」双条目无需用户点选即自动合一
      this.probeIdleLanIdentity();
    };
    ws.onclose = (ev: WebSocketMessageEvent & { code?: number; reason?: unknown }) => {
      if (conn.ws !== ws) return;
      clearTimeout(openTimer); // #85 开门超时器：正常终态即清（防误杀后续新连接）
      this.stopHb(conn);
      this.clearPendingCmds(conn);
      conn.awaitWake = false; // #34 桥 ws 断了：待唤醒作废，回落旧重连循环
      conn.state = "offline";
      conn.stateText = null;
      // W-CLOUDFIX2（#149 续）：close code/reason 进 failNote（开门后才断=服务端/链路
      // 侧断——4000=被顶替/4291=限流/1006=异常断；手机侧排产肉眼可察，与桥侧
      // [do-life] close 成对印证）
      const ccode = Number((ev as { code?: number }).code) || 0;
      const creason = String((ev as { reason?: unknown }).reason ?? "");
      if (opened) {
        // conn-stability 打点：close code 四分类（复用 #149 判定面——net-drop/server-close/protocol）
        this.recordConnEvent(conn, ccode === 1006 || !ccode ? "net-drop" : ccode >= 4000 ? "server-close" : "protocol", `云桥断开 code=${ccode}${creason ? " reason=" + creason.slice(0, 60) : ""}`);
        // #conn-ux-P0-2 段2 人话：close=桥已连但断开——最常见因是电脑端 relay 离线
        //（上线自动恢复），文案直说；顶替/限流等特例保留原语义
        conn.failNote = ccode === 4000 ? "云桥连接被顶替（同设备另开了连接）"
          : ccode === 4291 ? "云桥限流（连接过频）"
          : ccode === 1006 ? "网络异常断开，正在自动重连"
          : "电脑端可能离线，上线后自动恢复" + (ccode && ccode !== 1006 ? `（code ${ccode}${creason ? " · " + creason : ""}）` : "");
        console.log(`[cloud] phone ws closed code=${ccode} reason=${creason} opened=${opened}`);
      } else {
        // 从未开过门 = 桥不可达（桥地址错/网络断/封锁），不是配对问题——继续自动重试
        conn.failNote = "连不上云桥：检查网络或桥地址";
      }
      conn.channel = null;
      this.emit();
      this.scheduleReconnect(conn);
    };
    ws.onerror = () => {};
    ws.onmessage = (ev: WebSocketMessageEvent) => {
      if (conn.ws !== ws) return;
      conn.lastDownAt = Date.now();
      let frame: { type?: string; data?: SealedBox };
      try {
        frame = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (frame.type === "ROUTE_MISS") {
        // #34 待唤醒：桥通、relay 离线。旧版断 ws 盲目重连（每轮开门→hello→
        // ROUTE_MISS→断开循环空耗，relay 关机整夜手机跟着跑整夜）。现保持桥连接
        // 置待唤醒，等桥广播 relay-online 再补 hello 恢复；桥 ws 自身断开才走
        // 旧重连。心跳照跑——ROUTE_MISS 回帧刷新 lastDownAt 兼当桥活性探测。
        // P2：仅首次进入重置计数——每 15s ping 都会回一条 ROUTE_MISS 走到这里，
        // 重复进待唤醒不能把 wakePings 累穿（否则二次窗口被首次已计拍数挤占）
        if (!conn.awaitWake) {
          conn.awaitWake = true;
          conn.wakePings = 0;
        }
        conn.state = "offline";
        conn.stateText = null;
        conn.failNote = "已连上云桥，电脑端离线（上线后自动恢复）";
        this.emit();
        return;
      }
      // #34 桥广播 relay 上线：待唤醒态且 rd 匹配本源 relay → 同连接补发 hello
      // 恢复（非待唤醒态忽略——在线连接由 relay 侧 auto-resume 补帧，无需动作）
      if (frame.type === "relay-online") {
        const rd = (frame as { rd?: unknown }).rd;
        if (conn.awaitWake && rd === cloud.relayDev) {
          conn.awaitWake = false;
          conn.state = "connecting";
          conn.stateText = "等待电脑端响应";
          conn.failNote = null;
          this.emit();
          try {
            ws.send(
              JSON.stringify({
                to: cloud.relayDev,
                data: seal({ t: "hello", last_seq: conn.lastSeq }, cloud.relayPubkey, keys.secretKey),
              }),
            );
          } catch {}
        }
        return;
      }
      // P0-3（DEV-43）桥直推告警：明文帧（桥侧 /alert 注入），unseal 之前识别——
      // relay 死亡时恰是本帧唯一出场时机（E2E 密文通道随 relay 消失）。只展示不执行
      if (frame.type === "bridge_alert") {
        const a = parseBridgeAlert(frame);
        if (a) {
          console.log(`[cloud] bridge_alert level=${a.level} title=${a.title}`);
          notifyAlert(a.title, a.body);
        }
        return;
      }
      if (!frame.data) return;
      // 明文 pair_nack（无 n 字段 = 未密封）：relay 明确不认本机身份——未配对/被踢/
      // relay 侧配对信息丢失（判定同 pairViaBridge 的 nack 处理）。进未配对终态并停
      // 止重试：这是三态里唯一该输码解决的态，网络类失败永远到不了这里
      const plain = frame.data as { t?: unknown; error?: unknown; n?: unknown };
      if (typeof plain === "object" && plain.t === "pair_nack" && plain.n === undefined) {
        this.markUnpaired(conn, typeof plain.error === "string" && plain.error ? plain.error : "设备不在 relay 配对列表中");
        return;
      }
      const inner = unseal<Envelope | CommandAck>(frame.data, cloud.relayPubkey, keys.secretKey);
      if (!inner) return;
      // 密文 nack（防御位：现行 relay 对已建连设备只发明文，预留同判定）
      const sealedNack = inner as { t?: unknown; error?: unknown };
      if (sealedNack.t === "pair_nack") {
        this.markUnpaired(conn, typeof sealedNack.error === "string" && sealedNack.error ? sealedNack.error : "设备不在 relay 配对列表中");
        return;
      }
      this.safeOnMessage(conn, inner, "cloud");
    };
  }

  // 未配对终态（④b）：relay 明确回 pair_nack（新装未配对用例不会走到这——那是没
  // 配置；这里是「曾有身份但 relay 不认了」= 被踢/relay 侧丢失）。停自动重试、拆
  // 连接置 unpaired，等用户重新配对（addCloudManual/点选连接会经 applyConfig 复位）
  private markUnpaired(conn: SourceConn, reason: string) {
    conn.epoch++;
    conn.state = "unpaired";
    conn.stateText = "未配对";
    conn.failNote = `配对已失效，需重新配对（${reason}）`; // P0-2 段3 一段式：状态+动作一句说清
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    this.clearCountdown(conn);
    if (conn.probeTimer) {
      clearTimeout(conn.probeTimer);
      conn.probeTimer = null;
    }
    this.stopHb(conn);
    this.clearPendingCmds(conn);
    // 未配对不永久停车（2026-09-16）：瞬时误判（桥抖动期 nack）曾致重连永久停摆、
    // 只能杀 App——改 10 分钟静默慢速重试（真被踢时重试无害：nack 幂等限频），
    // 可见状态仍显示未配对引导输码
    if (!conn.reconnectTimer) {
      conn.reconnectTimer = setTimeout(() => {
        if (conn.state === "unpaired") { conn.state = "offline"; this.connConnect(conn); }
      }, 600_000);
    }
    killWs(conn.ws);
    conn.ws = null;
    conn.channel = null;
    this.emit();
  }

  // 应用层心跳：15s 一拍保持链路流量（防公司网络 idle 掐 NAT），55s 无任何下行
  // 判半开强制断开重连（否则要等 TCP 重传超时，分钟级黑洞）。每源独立计时
  private startHb(conn: SourceConn, ws: WebSocket, cloud?: CloudConfig, keys?: BoxKeyPair) {
    this.stopHb(conn);
    conn.lastDownAt = Date.now();
    conn.wakePings = 0;
    conn.hbTimer = setInterval(() => {
      if (conn.ws !== ws) {
        this.stopHb(conn);
        return;
      }
      if (Date.now() - conn.lastDownAt > 55_000) {
        // #85 前台：55s 无下行判半开黑洞，快速 close 重连（不等 TCP 重传超时）。
        // 后台不掐（2026-09-21 用户质疑推动）：服务端心跳容忍已放宽到 10 分钟，
        // 长停摆（doze/冻结）解冻后连接可能仍活着——这里掐掉就白扔一条可无缝
        // 恢复的连接。落到下方照发 PING：连接活着 PONG 回来即原地复活；真死的
        // 由服务端 terminate（解冻后 RST 到达走 onclose）或回前台体检兜底，后台
        // 每 15s 一拍空 PING 成本可忽略
        if (AppState.currentState === "active") {
          // #85 同步收尸：裸 ws.close() 赌 onclose 在静默死 TCP 上可能等 peer ack
          // 悬到 TCP 重传超时（Android 默认 ~15 分钟）——判死分支一律 connDead 立即重连
          this.connDead(conn, ws);
          return;
        }
      }
      // #34 旧桥兼容兜底：待唤醒态下 ROUTE_MISS 回帧会持续刷新 lastDownAt，
      // 55s 判死永不触发；桥不升级就没有 relay-online 广播 → 永久卡待唤醒。
      // 待唤醒累计 40 拍（≈10 分钟）无唤醒即强制断开，回落旧重连循环（新版
      // 桥下正常秒级唤醒，此路径只在混跑期走到）
      if (conn.awaitWake && ++conn.wakePings! >= 40) {
        conn.awaitWake = false;
        this.connDead(conn, ws); // #85 同步收尸（同 55s 分支，不赌 onclose）
        return;
      }
      try {
        ws.send(cloud && keys
          ? JSON.stringify({ to: cloud.relayDev, data: seal({ t: "ping", last_seq: conn.lastSeq }, cloud.relayPubkey, keys.secretKey) })
          : JSON.stringify({ type: "PING" }));
      } catch {}
    }, 15_000);
  }

  private stopHb(conn: SourceConn) {
    if (conn.hbTimer) {
      clearInterval(conn.hbTimer);
      conn.hbTimer = null;
    }
  }

  // 回前台即时体检（#258）：后台冻结/断网期间 socket 可能已被系统杀死而
  // connected 仍真——AppState active 不能只信 connected 干等 15s 心跳拍。
  // 先按心跳同口径判死（>55s 无下行直接断开），否则补发一拍 PING 等 4s，
  // 仍无任何下行（PONG 也算）即判死。断开走既有 onClose→重连→replay/SNAPSHOT
  // 恢复链，错过的 TASK_DONE 由 last_task_done 状态兜回。
  // 聚合模式遍历 conns 逐个体检
  resumeProbe() {
    // 2026-09-16 单元模式保活：非活动源同样体检——「单源」是视图过滤不是连接独占
    //（#27 同则），后台源的假在线僵尸此前无人探测，切回时才暴露
    for (const conn of this.conns.values()) {
      this.connResumeProbe(conn);
    }
    // #401 补强：回前台顺带为无标记的 LAN 闲置条目补身份（到家抬腕即触发归并，
    // 10 分钟冷却防反复探测）
    this.probeIdleLanIdentity();
  }

  // #85 判死同步收尸（2026-09-24 三轮）：所有「确认死链」分支统一走这里，立即
  // 摘 socket/心跳/在途命令并排重连——此前各分支裸 ws.close() 赌 onclose 事件回收，
  // 但静默死 TCP（后台冻结期对端消失、无 RST 到达）上 OkHttp 的关闭走优雅握手，
  // 要等 peer ack / TCP 重传超时（Android 默认 ~15 分钟）才派发 onclose；期间连接
  // 状态无人接管（回前台「校验连接…」手动置的 reconnecting 无重连 timer、retryAt
  // 陈旧使看门狗原条件不满足）= 用户实测「回前台偶现卡死、冷启动却秒连」的无界
  // 等待路径——冷启动无僵尸 socket 可赌，故秒连。收尾与 onclose 处理器等价
  //（offline + scheduleReconnect），fastRetry 语义保留（最近开过门的连接 800ms 快发）
  // conn-stability：断连事件入账（环形 cap 20）。kind 分类口径——net-drop=异常断
  // （1006/无 code，网络切换/后台冻结/断电）；server-close=服务端主动（4xxx 顶替/限流
  // 或 relay 重启）；hb-timeout=前台 55s 无下行判死（半开黑洞）；protocol=其他 close
  // code（握手/协议层）；resume-broken=resume 校验失败。durMs 由复通点补写（断→通时长）
  private recordConnEvent(conn: SourceConn, kind: "net-drop" | "hb-timeout" | "server-close" | "protocol" | "resume-broken", detail: string) {
    try {
      conn.connEvents.push({ ts: Date.now(), kind, detail: detail.slice(0, 120) });
      if (conn.connEvents.length > 20) conn.connEvents.splice(0, conn.connEvents.length - 20);
    } catch { /* 台账尽力而为 */ }
    try { linkqRn.onDrop(conn.channel === "cloud" ? "cloud" : "lan", kind + ": " + detail); } catch { /* 遥测尽力而为 */ } // [W-LINKQUALITY] RN 段 drop（五类断因统一口；R1 按通道分键防跨通道污染）
  }
  // conn-stability：关于页只读口——聚合/单源各自取 connEvents 尾 N 条（跨 conns 按时刻排）
  recentConnEvents(n = 3): Array<{ ts: number; kind: string; detail: string; durMs?: number }> {
    try {
      const all = (this as unknown as { aggregate: boolean; conns: Map<string, { connEvents?: Array<{ ts: number; kind: string; detail: string; durMs?: number }> }>; activeId: string });
      const src = all.aggregate
        ? [...all.conns.values()].flatMap((x) => x.connEvents ?? [])
        : (all.conns.get(all.activeId)?.connEvents ?? []);
      return [...src].sort((a, b) => b.ts - a.ts).slice(0, n);
    } catch { return []; }
  }

  // conn-stability：复通记账——末条断连补 durMs（「重连慢」的实测数字来源）
  private noteConnUp(conn: SourceConn) {
    try {
      const last = conn.connEvents[conn.connEvents.length - 1];
      if (last && last.durMs === undefined) last.durMs = Date.now() - last.ts;
    } catch { /* 同上 */ }
  }

  private connDead(conn: SourceConn, ws: WebSocket, evtKind: "hb-timeout" | "resume-broken" = "hb-timeout") {
    killWs(ws); // 摘 handlers + close + 晚开门补刀——不依赖任何事件回来
    if (conn.ws !== ws) return; // 已被更新的连接取代：只收尸体，不动现行连接状态
    conn.ws = null;
    this.stopHb(conn);
    this.clearPendingCmds(conn);
    this.recordConnEvent(conn, evtKind, evtKind === "hb-timeout" ? "前台 55s 无下行判死（半开黑洞——网络切换/NAT 回收）" : "回前台 resume 校验失败（服务已重启/会话换代）"); // conn-stability 打点
    conn.awaitWake = false;
    conn.resumeCheck = false;
    conn.state = "offline";
    conn.stateText = null;
    conn.channel = null;
    this.emit();
    this.scheduleReconnect(conn);
  }

  private connResumeProbe(conn: SourceConn) {
    const ws = conn.ws;
    // readyState 守卫：disconnect 后 hbTimer 残留 ≤15s（下一拍自清）+ 新 socket
    // 尚在 CONNECTING 的窗口内，hbTimer 判存活不可靠——无 socket 直接不探
    if (!ws || !conn.hbTimer) return;
    // #85 僵尸 socket（2026-09-21）：online 态的 ws 非 OPEN = 冻结/断网期连接已被
    // 掐死而 onclose 事件丢失（状态卡「假在线」绿）——旧守卫直接 return 会让它
    // 永远没人收尸（心跳 send 异常也被 catch 吞）。按 onclose 同语义判死走重连
    if (ws.readyState !== WebSocket.OPEN) {
      this.connDead(conn, ws);
      // 🔥P0 前台即时重连：探测语境=用户刚回前台（onForeground/看门狗），判死即
      // 零延迟重连——不走 scheduleReconnect 的 3s 基线（connDead 已排的 timer 由
      // connConnect 开头清掉；connConnect 自带 cfg/unpaired 守卫）
      this.connConnect(conn);
      return;
    }
    if (conn.probeTimer) {
      clearTimeout(conn.probeTimer);
      conn.probeTimer = null;
    }
    // #85 长停摆连接可能仍活（2026-09-21）：服务端容忍放宽（10 分钟）+ 30s ping
    // 保 NAT，后台冻结几分钟的连接解冻后未必死——旧「>30s 停摆即死透直接 close」
    // 是服务端 30s 单轮踢时代的假设，现在会把活连接误杀。一律发 PING 探测 2.5s：
    // 有回即无缝保连（resumeCheck 翻绿），无回再 close 走重连，最坏多等 2.5s
    const t0 = conn.lastDownAt;
    const cloud = conn.channel === "cloud" && conn.cloudCfg ? conn.cloudCfg : undefined;
    const keys = this.devKeys;
    try {
      ws.send(cloud && keys
        ? JSON.stringify({ to: cloud.relayDev, data: seal({ t: "ping", last_seq: conn.lastSeq }, cloud.relayPubkey, keys.secretKey) })
        : JSON.stringify({ type: "PING" }));
    } catch {
      // #85 send 异常 = socket 已坏：此时状态可能已被回前台体检置「校验连接…」
      //（无 timer 的 reconnecting），同步收尸才能保证有人接管重连；🔥P0 判死即
      // 零延迟重连（前台语境不等 3s 基线）
      this.connDead(conn, ws);
      this.connConnect(conn);
      return;
    }
    conn.probeTimer = setTimeout(() => {
      conn.probeTimer = null;
      if (conn.ws === ws && conn.lastDownAt === t0) {
        // #85 无任何下行 = 确认死链：同步收尸（有回则 lastDownAt 已被 onMessage
        // 刷新，此处自然跳过）。原裸 ws.close() 在静默死 TCP 上等 onclose 可悬
        // ~15 分钟——回前台卡死的最后一条无界路径。🔥P0（2026-10-12 用户提级：
        // 重连速度=最高频痛点）：超时 2.5s→800ms + 判死零延迟重连——探测语境=
        // 前台回访（心跳 15s 一拍，前台活跃连接 lastDownAt 恒新鲜；>20s 陈旧 +
        // 800ms 无 PONG = 冻结实锤），云 PONG <1s、LAN PONG 即时，800ms 容差足够；
        // 活连接误杀成本=一次 ~2s 重连，冻结漏杀成本=用户盯着旧状态 5.5s+，取前者
        this.connDead(conn, ws);
        this.connConnect(conn);
      }
    }, 800);
  }

  // 失败后自动重试调度（③）：3s 起指数退避至 30s 封顶，重试等待期每秒刷新倒计时
  // 文案（"重试中…下次 Ns"）——用户能看到系统在自愈，而不是误以为要去输码。
  // 连上（adoptLan/openCloud onopen）即把 reconnectDelay 归零重来
  private scheduleReconnect(conn: SourceConn) {
    if (!conn.cfg) return;
    if (conn.state === "unpaired") return;
    // 断网提速：刚在线过又断（fastRetry）→ 首轮 800ms 快发——突发断网（Wi-Fi 切换/
    // 桥闪断）多为瞬时故障，快发一轮即恢复；失败后回落常规指数退避不受影响
    const delay = conn.fastRetry ? Math.min(conn.reconnectDelay, 800) : conn.reconnectDelay;
    conn.fastRetry = false;
    conn.reconnectDelay = Math.min(conn.reconnectDelay * 2, RECONNECT_MAX_MS);
    conn.state = "reconnecting";
    conn.retryAt = Date.now() + delay;
    conn.stateText = `重试中…下次 ${Math.round(delay / 1000)}s`;
    this.emit();
    if (conn.reconnectTimer) clearTimeout(conn.reconnectTimer);
    conn.reconnectTimer = setTimeout(() => this.connConnect(conn), delay);
    this.clearCountdown(conn);
    conn.countdownTimer = setInterval(() => {
      if (conn.state !== "reconnecting") {
        this.clearCountdown(conn);
        return;
      }
      const left = Math.ceil((conn.retryAt - Date.now()) / 1000);
      if (left <= 0) {
        // 计时归零：重试定时器已触发/即将触发，等状态翻 connecting 由 connConnect 清理
        this.clearCountdown(conn);
        return;
      }
      const text = `重试中…下次 ${left}s`;
      if (text !== conn.stateText) {
        conn.stateText = text;
        this.emit();
      }
    }, 1000);
  }

  // ---------- 下行处理（LAN 与云通道共用，云侧已解密；按源隔离） ----------

  // #135 遗留防御（2026-09-22 随 #146 排查落地，与 web-console onCloudText 同款）：
  // 单帧处理异常隔离——毒帧（畸形字段进 onEvent 某分支抛 TypeError 等）会沿
  // ws.onmessage 裸抛被 RN 原生层吞掉，表现为帧无痕丢失：lastSeq 已推进（赋值在
  // onEvent 之前）但 emit 没跑，UI 停留旧状态。SNAPSHOT 帧中毒时会话列表/输出物
  // tab 全不更新，而连接与心跳一切正常（2026-09-22 输出物栏断粮表象与此吻合）。
  // 处理：跳过毒帧 + console.error 留毒帧摘要（adb logcat 可见，凭摘要定位字段），
  // 并补一次 emit 把帧内已突变的状态（deliverables/seq 等）刷出去；其余帧照常，
  // SNAPSHOT 中毒时下一次 hello/ping 恢复会重取快照
  private safeOnMessage(conn: SourceConn, msg: Envelope | CommandAck, tag: string): void {
    try {
      this.onMessage(conn, msg);
    } catch (err) {
      const brief = `${String((msg as { type?: unknown }).type ?? "?")} sid=${String((msg as { session_id?: unknown }).session_id ?? "").slice(0, 8)} seq=${String((msg as { seq?: unknown }).seq ?? "-")}`;
      const stack = err instanceof Error ? `${err.message} @ ${(err.stack ?? "").split("\n")[1]?.trim() ?? ""}` : String(err);
      console.error(`[store] ${tag} 帧处理异常 ${brief}: ${stack.slice(0, 300)}`);
      try {
        this.emit();
      } catch {}
    }
  }

  private onMessage(conn: SourceConn, msg: Envelope | CommandAck) {
    // #85 假在线修正：resumeCheck 期间收到任何真帧（SNAPSHOT/pong/信封）= 链路
    // 活着，立即恢复在线——回前台降级的「校验连接…」翻回绿（LAN/云通道共用入口，
    // ROUTE_MISS/pair_nack 等桥层帧在进这里前已各自 return，不会误恢复）
    if (conn.resumeCheck) {
      conn.resumeCheck = false;
      if (conn.state !== "online") {
        this.noteConnUp(conn); // conn-stability：resume 复通记时长
        conn.state = "online";
        conn.stateText = null;
        conn.failNote = null;
        this.emit();
        this.drainHalfconn(); // halfconn：源回在线——自愈队列重路由重发（B 类等的就是这一拍）
      }
    }
    // #33：relay 首帧 = 真在线（云通道开门只标 connecting）。LAN adoptLan 无此问题
    // （ws 直连 relay，开门即在线），只在云通道补位
    if (conn.channel === "cloud" && conn.state !== "online") {
      this.noteConnUp(conn); // conn-stability：云首帧复通记时长
      conn.state = "online";
      conn.stateText = null;
      this.drainHalfconn(); // halfconn：云源首帧回在线——自愈队列重路由重发
      // #34 P1：relay 首帧也是"已恢复在线"的证明（旧桥无广播时靠 ping-pong 自愈
      // 走到这里）——清待唤醒标记与计数，否则 wakePings 继续累计会在 40 拍后
      // 把一条已恢复健康的连接强断（白挨一次断连+重连+快照重建）
      if (conn.awaitWake) {
        conn.awaitWake = false;
        conn.wakePings = 0;
        conn.failNote = null;
      }
    }
    if ((msg as CommandAck).type === "COMMAND_ACK") {
      const ack = msg as CommandAck;
      const p = conn.pendingCmds.get(ack.command_id);
      if (p) {
        clearTimeout(p.timer);
        conn.pendingCmds.delete(ack.command_id);
      }
      // 0.4.4 结果语义回调：duplicate（重发命中幂等去重=早已执行过）按成功口径回，
      // 其余按 ACK 原样；p 不存在（已被超时收摊）则丢弃
      if (p?.onAck) {
        const dup = !ack.ok && !!ack.error && ack.error.startsWith("duplicate");
        try { p.onAck({ ok: ack.ok === true || dup, err: ack.ok || dup ? null : String(ack.error ?? "未知错误"), ...(ack.artifact ? { artifact: ack.artifact } : {}), ...(ack.data !== undefined ? { data: ack.data } : {}), ...(ack.permission ? { permission: ack.permission } : {}), ...(typeof ack.engine === "string" && ack.engine ? { engine: ack.engine } : {}), ...(Array.isArray(ack.peers) ? { peers: ack.peers } : {}) }); } catch {}
      }
      if (ack.cloud) void this.saveCloudPairing(conn, ack.cloud);
      if (ack.pair_code) {
        this.emit({ pairCode: { code: ack.pair_code.code, expiresAt: Date.now() + ack.pair_code.expires_in * 1000 } });
      }
      if (!ack.ok && ack.error && ack.error.startsWith("duplicate")) {
        // 重发命中 relay 幂等去重：命令早已执行过，但结果数据（云桥参数）不随
        // duplicate 回传。云桥配对首条回执丢失时会永远转圈，这里解除并提示重试
        if (p && p.type === "COMMAND_PAIR_START") {
          this.emit({ cloudBusy: false, cloudMsg: "配对回执丢失，请重新配对" });
        }
        return;
      }
      // 结果语义命令（p.onAck）的错误由调用方回调接管展示，不叠全局 toast（#17 第二批
      // 审查 P3：empHomeSet 的 Alert 与 lastErrorCmd toast 同文案双弹；对齐 web-console
      // ackWaiters 命中即 return 的口径。fetchArtifact/orgDetail 调用方均有本地错误 UI）
      // #265 删除幂等兜底（老 relay 兼容窗）：COMMAND_DELETE 报「会话不存在」= 目标已
      // 不在（新 relay 幂等返 ok + SESSION_DELETED 双路，此分支仅旧版触达）——本地清卡
      // 即达成，不再弹错误 toast 把残留卡钉死在列表（滑删 3s 兜底还会把卡闪回）
      if (!ack.ok && ack.error && p?.type === "COMMAND_DELETE" && p.sid && /会话不存在/.test(ack.error)) {
        conn.sessions.delete(p.sid);
        conn.timelines.delete(p.sid);
        if (this.sidIndex.get(p.sid) === conn) this.sidIndex.delete(p.sid);
        this.emit();
        return;
      }
      if (!ack.ok && ack.error && !p?.onAck) {
        this.emit({ lastErrorCmd: ack.error });
      }
      return;
    }
    const env = msg as Envelope;
    // halfconn R1（P2①）：resyncArmed 期间不回填——close 握手窗内到达的在途帧不把旧
    // seq 抬回 lastSeq（抬回=重连 URL 带 last_seq→快路径→强制全量落空），SNAPSHOT 到达解除
    if (env.seq !== undefined && !conn.resyncArmed) conn.lastSeq = Math.max(conn.lastSeq, env.seq);
    this.onEvent(conn, env);
    // 流式日志走合帧通知；其余事件（状态/快照/汇报等）照常即时通知——
    // 即时 emit 同时会把窗口内积着的流式块一并冲出（会话切换天然 flush）
    if (env.type === "SESSION_LOG") this.emitLogFrame();
    else this.emit();
  }

  // 配对 ACK：relay 经可信 LAN 信道回传云桥参数，按 conn.entry 定位条目落盘
  private async saveCloudPairing(conn: SourceConn, info: CloudPairInfo) {
    const cloud: CloudConfig = {
      url: info.url,
      token: info.token,
      relayDev: info.relay_dev,
      relayPubkey: info.relay_pubkey,
    };
    conn.cloudCfg = cloud;
    try {
      const list = await this.readServers();
      const entry = list.find((e) => e.id === conn.id);
      if (entry) {
        entry.cloud = cloud;
        this.servers = list;
        conn.entry = entry;
        await AsyncStorage.setItem("ccr_conns", JSON.stringify(list));
      }
    } catch {}
    this.emit({ cloudBusy: false, cloudMsg: "云桥配对成功，外出时自动经云通道连接" });
  }

  // ---------- #401 补强：同源身份归并（规则化，无论条目何时产生） ----------
  // relay 启用云桥时把自身设备 id（devId(relayPubkey,"rl")，= CloudConfig.relayDev
  // 同源值）随 SNAPSHOT 下发（LAN 快照 0.3.30+，云通道快照 0.3.32+）。条目身份 =
  // cloud.relayDev ?? relayDev 标记：同身份 = 同一台 relay 的密码学证明 → 合一。
  // 旧实现只在「本连接快照 relay_dev 与另一条目 cloud.relayDev 相同」时合并，漏了
  // 两个场景：a) 单源模式下闲置 LAN 条目永不建连，收不到快照、标记无从盖章；
  // b) 云通道快照此前不带 relay_dev，云在线时证据链断裂。这里改为规则化归并 +
  // 主动身份探测补盖

  // SNAPSHOT 学到 relay_dev：盖章本源条目并按身份归并（preferId=本在线源，保留其
  // 连接/会话上下文连续）。快照重复到达时 applyIdentity 幂等（已盖章且无组可并即
  // 空转）。合并可能销毁别的源连接，须在 conn.sessions 清空重建前发起（调用点保证）
  private learnRelayDev(conn: SourceConn, relayDev: string): void {
    void this.applyIdentity(conn.id, relayDev, conn.id);
    // 在线身份确认后顺手为无标记的 LAN 闲置条目补身份（同一 WiFi 下即自动合并双条目）
    this.probeIdleLanIdentity();
  }

  private onlineConnId(): string | null {
    for (const c of this.conns.values()) if (c.state === "online") return c.id;
    return null;
  }

  // 身份盖章 + 归并公共尾巴：给条目记下 relay 身份（必要时），再按身份合一（无论
  // 条目何时产生——加载/快照/探测三处共用）。落盘一次；活动指针与被并条目的连接
  // 上下文重映射到幸存者；幸存连接刷新条目（LAN 源并入云桥后 cloudCfg 即时生效：
  // 掉线当轮即可转云通道，不必等重连读 entry）
  private async applyIdentity(entryId: string, relayDev: string, preferId: string | null): Promise<void> {
    let stamped = false;
    const stampedList = this.servers.map((e) => {
      if (e.id !== entryId || e.relayDev === relayDev) return e;
      stamped = true;
      return { ...e, relayDev };
    });
    const { list, remap } = mergeByIdentity(stampedList, preferId);
    if (list === stampedList && !stamped) return;
    this.servers = list;
    try {
      await AsyncStorage.setItem("ccr_conns", JSON.stringify(list));
      const aid = await AsyncStorage.getItem("ccr_active");
      const fixed = aid ? remap.get(aid) : undefined;
      if (fixed) await AsyncStorage.setItem("ccr_active", fixed);
    } catch {}
    if (this.activeId && remap.has(this.activeId)) this.activeId = remap.get(this.activeId)!;
    for (const gone of remap.keys()) this.destroyConn(gone);
    for (const c of this.conns.values()) {
      const ent = this.servers.find((e) => e.id === c.id);
      if (!ent) continue;
      if (c.entry !== ent) {
        c.entry = ent;
        c.name = ent.name;
      }
      if (ent.cloud && !c.cloudCfg) c.cloudCfg = ent.cloud;
    }
    this.emit();
    const pairs = [...remap.entries()].map(([from, to]) => `${from}→${to}`).join("、");
    console.log(`[merge] relay_dev=${relayDev} 同源归并${pairs ? `：${pairs}` : "（仅盖章）"}`);
  }

  // 主动身份探测入口（启动/云在线/快照学身份后调用）：扫「无 cloud、无标记、有令牌、
  // 内网直连」且当前不在连的条目——它们在单源模式下永不建连、快照身份永不到达（旧
  // 机制漏盖根因）。每条目 10 分钟冷却，防重连风暴下反复探测
  private probeTriedAt = new Map<string, number>();

  probeIdleLanIdentity(): void {
    for (const e of this.servers) {
      if (e.cloud || e.relayDev || !e.token || !isLanUrl(e.wsUrl)) continue;
      const c = this.conns.get(e.id);
      if (c?.ws && c.ws.readyState === WebSocket.OPEN) continue; // 在连：它自己的快照会盖章
      if (Date.now() - (this.probeTriedAt.get(e.id) ?? 0) < 600_000) continue;
      this.probeTriedAt.set(e.id, Date.now());
      void this.probeLanIdentity(e.id, e.wsUrl, e.token);
    }
  }

  // 一次性身份探测：连目标条目的 LAN 地址，等首帧 SNAPSHOT（服务端连上即推）读
  // relay_dev 后立即断开——不建 SourceConn、不进事件装配。同身份即归并（preferId=
  // 当前在线源），不同只落标记，连不上（非同一网络/旧版 relay 无字段）静默
  private async probeLanIdentity(id: string, wsUrl: string, token: string): Promise<void> {
    const relayDev = await new Promise<string | null>((resolve) => {
      let ws: WebSocket;
      try {
        // W-LANFIX：与 probeLan 同口径——裸 host 条目补 /ws，防身份探测恒败
        ws = new WebSocket(withWsPath(wsUrl) + "?token=" + encodeURIComponent(token));
      } catch {
        resolve(null);
        return;
      }
      let settled = false;
      const timer = setTimeout(() => done(null), LAN_PROBE_MS);
      const done = (v: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        killWs(ws);
        resolve(v);
      };
      ws.onerror = () => done(null);
      ws.onclose = () => done(null);
      ws.onmessage = (ev: WebSocketMessageEvent) => {
        try {
          const m = JSON.parse(String(ev.data)) as { type?: string; payload?: { relay_dev?: unknown } };
          if (m.type === "SNAPSHOT") {
            const rd = m.payload?.relay_dev;
            done(typeof rd === "string" && rd ? rd : null);
          }
        } catch {}
      };
    });
    if (relayDev) void this.applyIdentity(id, relayDev, this.onlineConnId());
  }

  // 在已连接的 LAN 信道上发起云桥配对（信任锚 = LAN token）。配对是 per-server
  // 行为：走活动源，语义与单源时代一致
  async pairCloud(): Promise<void> {
    this.clearCloudMsg();
    const conn = this.activeConn();
    if (!conn || !conn.ws || conn.ws.readyState !== WebSocket.OPEN || conn.channel !== "lan") {
      this.emit({ cloudMsg: "请先在同一局域网内连接" });
      return;
    }
    this.emit({ cloudBusy: true });
    let keys: BoxKeyPair;
    try {
      keys = await this.deviceKeys();
    } catch {
      this.emit({ cloudBusy: false, cloudMsg: "设备密钥生成失败" });
      return;
    }
    const sent = this.send("COMMAND_PAIR_START", { pubkey: keys.publicKey, name: deviceDisplayName() });
    if (!sent) this.emit({ cloudBusy: false, cloudMsg: "配对命令发送失败" });
  }

  clearCloudMsg() {
    if (this.snap.cloudBusy || this.snap.cloudMsg) {
      this.emit({ cloudBusy: false, cloudMsg: null });
    }
  }

  // 为网页端等新设备签发一次性配对码（LAN/云任一已连接信道均可）：走活动源
  async requestPairCode(): Promise<string | null> {
    const conn = this.activeConn();
    if (!conn || !conn.ws || conn.ws.readyState !== WebSocket.OPEN) return "请先连接服务器";
    if (this.send("COMMAND_PAIR_CODE", {})) return null;
    return "命令发送失败";
  }

  // #316 手表配对授权：回给发 PAIR_REQUEST 的那个源（多源下不串台），发完收弹窗
  decideWatchPair(allow: boolean): void {
    const w = this.snap.watchPair;
    if (!w) return;
    const sent = this.send("COMMAND_WATCH_GRANT", { request_id: w.requestId, allow }, w.sourceId);
    this.emit({ watchPair: null });
    if (!sent) this.emit({ lastErrorCmd: "未能回复手表配对（连接已断开）" });
  }

  // #329 扫码登录路由：找 relayDev 与登录码 rd 匹配的已连接云源（授权发给目标服务器
  // 本体而非凑合活动源）；找不到返回 undefined 由调用方回落活动源——扫码即登录，不阻断
  sourceIdForRelay(rd: string): string | undefined {
    for (const [id, conn] of this.conns) {
      if (conn.entry.cloud?.relayDev === rd && conn.ws && conn.ws.readyState === WebSocket.OPEN) return id;
    }
    return undefined;
  }

  // ---------- 云桥配对码远程接入（输码 / 扫邀请码共用链路） ----------
  // 临时连桥完成 pair_req → pair_ack：手机以 "wb-" 身份注册（relay 对 pair_req 有
  // 防冒名校验：帧 from 必须 = devId(pubkey,"wb")，"ph-" 身份会被静默丢弃——手机旧
  // 实现栽在这里）；rd/rk 未知时先发发现帧（{to:"*",t:"disc"} → 桥回在线 relay 列表）
  // 运行时定位目标 relay。pair_req 6s 一拍最多发 3 次（pair_ack 随桥闪断丢失时 relay
  // 幂等补 ack，重发即自愈），~24s 无果报超时。成功返回 {rd, rk, dev}（dev = 本次
  // 配对身份，落 CloudConfig.dev 供 openCloud 沿用），失败返回错误文案。
  // 码只在 relay 校验通过时才消耗：输错可改码重试；连续错 5 次进 relay 侧 10 分钟静默期。
  // 多台 relay 同时在线且无可信 rd 时走「配对码即定位凭据」：pair_req 以 to:"*" 广播
  //（data 带 bc:true），持码 relay 才回 pair_ack、其余静默——不再要求扫码。
  // 广播态不知道目标公钥，ack 用发现列表里的 rk 逐个试解，且 ack 身份必须落在列表内。
  private async pairViaBridge(o: {
    bridge: string; bt: string; code: string; rd?: string; rk?: string;
  }): Promise<{ rd: string; rk: string; dev: string } | string> {
    const keys = await this.deviceKeys();
    const dev = devId(keys.publicKey, "wb");
    const url =
      o.bridge + (o.bridge.includes("?") ? "&" : "?") +
      "token=" + encodeURIComponent(o.bt) + "&dev=" + encodeURIComponent(dev);
    return new Promise((resolve) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        resolve("云桥地址无效");
        return;
      }
      let settled = false;
      let rd = o.rd ?? "";
      let rk = o.rk ?? "";
      // 广播定位态：在线 relay 候选（ack 试解公钥 + 身份核对），进入即不再猜单一目标
      let bc = false;
      let cands: { dev: string; rk: string }[] = [];
      let timer: ReturnType<typeof setInterval> | null = null;
      let beat = 0;
      const done = (r: { rd: string; rk: string; dev: string } | string) => {
        if (settled) return;
        settled = true;
        if (timer) clearInterval(timer);
        try { ws.close(); } catch {}
        resolve(r);
      };
      const sendPairReq = () => {
        // #42 设备身份元数据自报（可选字段，旧 relay 忽略未知字段天然兼容）：
        // platform=OS+型号（"android·Pixel 8"），app=应用+版本（"CC Deck 0.3.35"），
        // name=服务器条目名（配对落库后条目就叫这个，hostOf(bridge) 同源）。relay 校验
        // 各字段 ≤120 字符后随 addPeer 持久化，设备清单据此展示型号/版本
        const ver = currentVersion();
        const meta = {
          name: hostOf(o.bridge),
          platform: [Platform.OS, Constants.deviceName].filter(Boolean).join("·"),
          app: ver ? "CC Deck " + ver : "CC Deck",
        };
        ws.send(JSON.stringify({
          to: rd || "*",
          data: rd
            ? { t: "pair_req", code: o.code, pubkey: keys.publicKey, name: "手机-" + dev.slice(3, 9), meta }
            // bc 标记：未持码 relay 静默（码不归它管），持码者照常 ack
            : { t: "pair_req", code: o.code, pubkey: keys.publicKey, name: "手机-" + dev.slice(3, 9), bc: true, meta },
        }));
      };
      const sendDisc = () => {
        ws.send(JSON.stringify({ to: "*", data: { t: "disc" } }));
      };
      // 看门狗：缺 rd/rk 补发现帧，齐了补发 pair_req；广播态持续广播并刷新候选
      //（晚连上的 relay 也要能收到/应答）；换目标时 kick() 重置拍数
      const kick = () => {
        beat = 0;
        if (timer) clearInterval(timer);
        timer = setInterval(() => {
          if (settled) return;
          if (++beat > 3) {
            done(
              rd ? "云桥长时间无应答，请重试"
                : bc ? "未找到持有该配对码的 relay：请核对配对码，或确认目标电脑已连上云桥"
                  : "未能定位电脑端的 relay，请重试",
            );
            return;
          }
          if (rd && rk) sendPairReq();
          else if (bc) {
            sendPairReq();
            sendDisc();
          } else sendDisc();
        }, 6000);
      };
      ws.onopen = () => {
        if (!rd || !rk) sendDisc();
        else sendPairReq();
        kick();
      };
      ws.onerror = () => done("连不上云桥（检查网络与云桥令牌）");
      ws.onclose = () => done("连接中断，请重试");
      ws.onmessage = (ev: WebSocketMessageEvent) => {
        let f: {
          type?: string;
          relays?: unknown;
          data?: SealedBox | { t?: unknown; error?: unknown; n?: unknown };
        };
        try {
          f = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (f.type === "ROUTE_MISS") {
          // pair_req 目标不在线：码未被 relay 消费，可稍后原码重试
          done("目标 relay 不在线（配对码未消耗），确认电脑端 CC Deck 已连上云桥后再试");
          return;
        }
        if (f.type === "RELAYS") {
          // 发现回包：桥下发在线 relay {dev, rk}。可信 rd 命中或唯一在线即采信；
          // 多台且无可信 rd 时不再拒绝——配对码即定位凭据，广播 pair_req 由持码者应答
          const all = (Array.isArray(f.relays) ? f.relays : []).filter(
            (x): x is { dev: string; rk?: string } =>
              !!x && typeof (x as { dev?: unknown }).dev === "string" &&
              String((x as { dev?: unknown }).dev).startsWith("rl-"),
          )
            // #29（B 路纵深，与网页端同款）：上报 rk 的条目必须自洽 dev===devId(rk,"rl")
            //（公钥前 8 字节派生=64bit 原象碰撞不可行）——桥侧 rl- 注册无鉴权，防「冒
            // 真 dev 上报假 rk」经命中把假 rk 写进目标（后续密封永久指向攻击者公钥）；
            // 无 rk 条目=旧版 relay 保留（rk 回落记忆真值，无私钥封不出能解开的 ack）
            .filter((x) => !x.rk || devId(x.rk, "rl") === x.dev);
          // #29（C-P1-1，与网页端同构）：码携带的 rd 是信任锚（出码端身份），不允许被
          // 「列表唯一」覆盖——公共桥假 relay 注册成唯一在线会被当「换代新身份」采信，
          // rd 被改写后 pair_ack 身份比对恒真（码与手机公钥一起交给攻击者，此后输入的
          // 每条指令都流向攻击者）。「唯一采信」只服务无锚点新配对；锚定流程目标不在
          // 线=明示离线（码未消耗可重试），多台在线仍走码广播定位（持码者应答）
          const anchored = !!o.rd;
          const pick = all.find((x) => x.dev === rd) ?? (!anchored && all.length === 1 ? all[0] : null);
          if (!pick) {
            if (all.length > 1) {
              // 广播定位态：记候选（ack 试解 + 身份核对），立即广播一拍；仅首次进入
              // 时 kick()——后续发现刷新若再 kick 会把看门狗拍数清零、永不超时
              const fresh = !bc;
              bc = true;
              cands = all.filter((x): x is { dev: string; rk: string } => !!x.rk);
              sendPairReq();
              if (fresh) kick();
              return;
            }
            done(anchored
              ? "目标电脑不在线（配对码未消耗），确认电脑端 CC Deck 已连上云桥后再试"
              : "云桥上没有在线的 relay（电脑端离线）");
            return;
          }
          const changed = pick.dev !== rd || (!!pick.rk && pick.rk !== rk);
          rd = pick.dev;
          rk = pick.rk || rk;
          bc = false; // 拿到确定目标即回单播路径
          // 无条件立即发 pair_req（relay 幂等，多发无害）——别让首次发现也干等一拍
          sendPairReq();
          if (changed) kick();
          return;
        }
        if (!f.data) return;
        // 明文 nack（无 n 字段）：码无效/过期——relay 不知道我方公钥无法加密。
        // 广播态忽略：新 relay 未持码时静默、旧 relay 的密文 nack 此处本就解不开，
        // 真到得了明文 nack 的只有单播态
        if (typeof f.data === "object" && (f.data as { t?: unknown }).t === "pair_nack" && (f.data as { n?: unknown }).n === undefined) {
          if (!rd) return;
          const err = (f.data as { error?: unknown }).error;
          done(typeof err === "string" && err ? `配对失败：${err}` : "配对码无效或已过期");
          return;
        }
        // 广播态不知道 ack 由哪台 relay 密封（rk 未知），拿候选公钥逐个试解
        let inner: { t?: string; relay_dev?: string; relay_pubkey?: string; error?: string } | null =
          rk ? unseal(f.data as SealedBox, rk, keys.secretKey) : null;
        if (!inner && !rd) {
          for (const c of cands) {
            inner = unseal(f.data as SealedBox, c.rk, keys.secretKey);
            if (inner) break;
          }
        }
        if (!inner) return;
        if (inner.t === "pair_ack" && inner.relay_dev && inner.relay_pubkey) {
          // 身份比对（与网页端同款）：能解开封 ≠ 目标 relay（公共桥假 relay 可自演自唱），
          // 回执身份须与配对目标一致，错位丢弃；广播态无 rd 可比，至少要求 ack 来自
          // 发现列表内的 relay（只有桥上 rl- 收得到广播）
          if (rd && inner.relay_dev !== rd) return;
          if (!rd && !cands.some((c) => c.dev === inner!.relay_dev)) return;
          done({ rd: inner.relay_dev, rk: inner.relay_pubkey, dev });
          return;
        }
        if (inner.t === "pair_nack") {
          // 广播态的密文 nack 全是噪音：未持码 relay（含旧版）的例行拒绝，不是错码
          if (!rd) return;
          done(inner.error ? `配对失败：${inner.error}` : "配对失败，请重新领码");
        }
      };
    });
  }

  // 配对成功后的统一落库：桥地址即条目地址（纯云源，无 LAN 前置），cloud 携全量
  // 身份（rd/rk/dev），connectServer 负责落盘 + 设活动指针 + 立即建连
  private async saveCloudEntry(
    bridge: string, bt: string, id: string | undefined, r: { rd: string; rk: string; dev: string },
  ): Promise<string | null> {
    // #26：扫码接入新源时若单源模式，自动转聚合——旧实现 connectServer 单源切源会
    // 同步拆掉原活动源（家里被下线，用户实测）。扫码接入的本质是"多加一台电脑"，
    // 多源并存才是预期；聚合开启后 connectServer 不再拆其他源
    if (!id && !this.aggregate) {
      const list = await this.readServers();
      if (list.length > 0) {
        await AsyncStorage.setItem("cc.display.aggregate", "1");
        this.aggregate = true;
      }
    }
    try {
      await this.connectServer({
        id: id ?? uuid(),
        name: hostOf(bridge),
        wsUrl: bridge,
        token: bt,
        cloud: {
          url: bridge,
          token: bt,
          relayDev: r.rd,
          relayPubkey: r.rk,
          // 0.7 批 1 件 3：落库即登记（本机公钥, relayDev）派生身份（cloudDevFor）
          //——与本机其他 relay 的云条目互不共用桥 dev，聚合多源并发不再互踢；
          // relay 侧首连经双身份兼容登记别名，无需重新配对
          dev: cloudDevFor(r.rd, this.devKeys!.publicKey),
        },
      });
      return null;
    } catch {
      return "已配对，但连接失败（稍后自动重连）";
    }
  }

  // #330 云源扫码接入：扫电脑端 ccdeck-add 码——码里已带桥地址/桥 token/relay 身份
  //（rd/rk），pairViaBridge 配对后落成云源条目自动连接。
  // 返回 null=成功；字符串=错误文案（码错/过期 relay 回 pair_nack）
  async addCloudByInvite(inv: {
    bridge: string; bt: string; rd: string; rk: string; code: string;
  }): Promise<string | null> {
    const r = await this.pairViaBridge({
      bridge: inv.bridge, bt: inv.bt, code: inv.code, rd: inv.rd, rk: inv.rk,
    });
    if (typeof r === "string") return r;
    return this.saveCloudEntry(inv.bridge, inv.bt, undefined, r);
  }

  // 纯远程添加云桥（无「同一 WiFi」前置）：手机直接填桥地址 + 电脑端 CC Deck 领取的 6 位配对码。
  // rd/rk 未知 → pairViaBridge 先向桥发现在线 relay 身份。reuseId = 编辑模式复用既有
  // 条目（原 id 整条替换，不另起新条目）。返回 null=成功；字符串=错误文案
  async addCloudManual(bridge: string, bt: string, code: string, reuseId?: string): Promise<string | null> {
    const r = await this.pairViaBridge({ bridge, bt, code });
    if (typeof r === "string") return r;
    return this.saveCloudEntry(bridge, bt, reuseId, r);
  }

  private onEvent(conn: SourceConn, msg: Envelope) {
    const sid = msg.session_id;
    switch (msg.type) {
      case "SNAPSHOT": {
        const snapshot = normalizeSnapshotPayload(msg.payload as SnapshotPayload);
        if ((msg.payload as { relay_name?: string }).relay_name) conn.relayName = (msg.payload as { relay_name?: string }).relay_name!; // #100
        const lanHint = (msg.payload as { lan_hint?: string }).lan_hint; // #95
        if (lanHint && conn.lanHint !== lanHint) { conn.lanHint = lanHint; conn.lanToken = ""; conn.lanProbeCool = 0; }
        // #95 升级切换（#103 修正版）：预握手+LAN 试连**全部成功**才断云切换——
        // 首版只握手成功就断云，LAN 试连失败时回云→SNAPSHOT→再断云死循环
        // （实测手机反复 hello 云通道）。失败进 10min 冷却（lanUpgradeCool），
        // 到期前不再尝试；异网/握手失败零扰动云连接
        if (lanHint && conn.channel === "cloud" && !conn.lanToken && !conn.lanUpgrading
            && Date.now() - (conn.lanUpgradeCool || 0) > 600_000) {
          conn.lanUpgrading = true;
          void (async () => {
            const token = await this.lanHandshake(conn);
            if (token) {
              const probe = await this.tryWs(`ws://${conn.lanHint}/ws`, token, 2500).then((w) => { try { w.close(); } catch {} return true; }).catch(() => false);
              if (probe) {
                conn.lanToken = token;
                conn.lanUpgrading = false;
                try { conn.ws?.close(); } catch {}
                return;
              }
            }
            conn.lanUpgrading = false;
            conn.lanUpgradeCool = Date.now();
          })();
        }
        // relay_dev（云桥设备 id，云桥启用的 relay 随快照下发，LAN/云通道均携）：
        // 盖章本源条目身份并按身份归并同机重复条目——先归并再装配会话（合并可能
        // 销毁别的源连接，须在 conn.sessions 清空重建前发起）
        const relayDev = (msg.payload as { relay_dev?: unknown } | undefined)?.relay_dev;
        if (typeof relayDev === "string" && relayDev) this.learnRelayDev(conn, relayDev);
        // F7 手表凭据 dev：仅云桥启用的 relay 携带；LAN/云快照同源同值，学到即存
        const wanDev = (msg.payload as { wan_dev?: unknown } | undefined)?.wan_dev;
        if (typeof wanDev === "string" && wanDev) conn.wanDev = wanDev;
        // relay 本机平台（0.5.3 起）：新建会话表单自适应文案/盘符拦截用；旧 relay
        // 无字段 = 保持空串（UI 按「PC 上的路径」旧口径展示，行为零变化）
        const plat = (msg.payload as { platform?: unknown } | undefined)?.platform;
        if (typeof plat === "string" && plat) conn.platform = plat;
        // #137 待填验收单清单随快照携带（relay 5801c11 起双通道同源下发；旧 relay
        // 无字段 = 空表，列表 badge 不显示）。覆盖式更新——relay 侧每次现算
        const accs = (msg.payload as { acceptances?: unknown }).acceptances;
        conn.acceptances = Array.isArray(accs)
          ? accs.filter((a): a is AcceptanceSummary => !!a && typeof (a as AcceptanceSummary).id === "string" && !!(a as AcceptanceSummary).id)
          : [];
        // #212 记住规则随快照携带（覆盖式；旧 relay 无字段 = null，UI 显示「升级后可用」）
        const rules = (msg.payload as { allow_rules?: unknown }).allow_rules;
        conn.allowRules = Array.isArray(rules)
          ? rules.filter((r): r is AllowRule => !!r && typeof (r as AllowRule).id === "string" && typeof (r as AllowRule).tool === "string")
          : null;
        // #26 M2 组织域随快照携带（覆盖式；旧 relay 无字段 = projects null 不支持，
        // orgConfirms 空表）。畸形条目过滤（同 allowRules 口径，防御而已）
        const projs = (msg.payload as { projects?: unknown }).projects;
        conn.projects = Array.isArray(projs)
          ? projs.filter((g): g is ProjectGroup => !!g && typeof (g as ProjectGroup).id === "string" && !!(g as ProjectGroup).name)
          : null;
        // #240 W-LEADERHIDE：锚 Leader 会话 id 随快照覆盖式更新（旧 relay 缺席=空串）
        conn.leaderSessionId = typeof (msg.payload as { leader_session_id?: unknown }).leader_session_id === "string"
          ? (msg.payload as { leader_session_id: string }).leader_session_id
          : "";
        // M13-4ADD→P0 板持久信道（夜审 B2-F1，2026-10-14）：快照带 boards（relay 本批
        // 起）——断连重连直接全量追平（多变更窗口收敛为最新盘态），并整体重锚；键缺席
        //（旧 relay / 体积守卫弃发）保留原自愈：清板锚定，后继首帧 delta → drop+重拉
        //（基线自愈）；projects 由本段覆盖式重置天然重锚，无需处理
        const snapBoards = (msg.payload as { boards?: unknown }).boards;
        if (Array.isArray(snapBoards)) {
          const valid = snapBoards.filter((b): b is ProjectBoard => !!b && typeof (b as ProjectBoard).gid === "string" && Array.isArray((b as ProjectBoard).entries));
          const gids = new Set(valid.map((b) => b.gid));
          for (const gid of [...conn.boards.keys()]) if (!gids.has(gid)) conn.boards.delete(gid); // 覆盖式=断连窗口内删板/散团也追平
          for (const b of valid) { conn.boards.set(b.gid, b); conn.boardFreshAt.set(b.gid, Date.now()); conn.anchoredBoards.add(b.gid); } // boardfresh B-P2：快照板落地=龄戳第三写点（B 审锚）
        } else {
          conn.anchoredBoards.clear();
        }
        const cfs = (msg.payload as { org_confirms?: unknown }).org_confirms;
        conn.orgConfirms = Array.isArray(cfs)
          ? cfs.filter((c): c is OrgConfirm => !!c && typeof (c as OrgConfirm).id === "string" && !!(c as OrgConfirm).kind)
          : [];
        // W-EXPP2 经验域随快照锚定（覆盖式；空数组也下发=支持位，缺席=旧 relay null
        // 不渲染分节；畸形条目过滤 isExperienceEntry 一把尺）
        const exps = (msg.payload as { experience?: unknown }).experience;
        conn.experiences = Array.isArray(exps) ? exps.filter(isExperienceEntry) : null;
        conn.experienceEnabled = (msg.payload as { experience_enabled?: unknown }).experience_enabled !== false;
        // W-RULES2 铁律域锚定（experience 同款覆盖式口径：空数组也锚定=空库在册）
        const rls = (msg.payload as { rules?: unknown }).rules;
        conn.rules = Array.isArray(rls) ? rls.filter(isRuleEntry) : null;
        conn.rulesEnabled = (msg.payload as { rules_enabled?: unknown }).rules_enabled !== false;
        // #102 批 B：重连快照清登录流程卡（瞬态帧不补发——活流程由 relay 侧轮询继续
        // 推新帧重建；需要即时态可发 COMMAND_ENGINE_LOGIN status 查询）
        conn.authFlow = null;
        for (const old of conn.sessions.keys()) {
          if (this.sidIndex.get(old) === conn) this.sidIndex.delete(old);
        }
        conn.sessions.clear();
        conn.timelines.clear();
        conn.activitySeq.clear();
        // #388 模型清单随快照携带（旧版 relay 无此字段 = 空表，UI 藏入口）
        conn.models = Array.isArray(msg.payload.models)
          ? msg.payload.models.filter((m: unknown): m is string => typeof m === "string" && !!m)
          : [];
        // #71 输出物看板开关随快照携带（旧版 relay 无此字段 = 关，详情页藏 tab）
        conn.deliverables = snapshot.deliverables;
        // #72 E 线 产物池首连探测挂点（W 线 updateArtPoolBtn 同语义）：快照到达且在线
        // 时探一次（pending 去重 + in-flight 防并发，重连不重试不循环打爆）。fire-and-forget
        // 不挡快照装配，探测完 emit。云通道源直接 no（池静态服务仅 LAN 可达——web W 线
        // 「云源 slashHttpBase 不可达 → 池仅 LAN 源出节」同款，不发必败请求）
        if (conn.state === "online" && conn.artPool === "pending" && !conn.artPoolProbing) {
          void this.probeArtPool(conn);
        }
        conn.schemaVersion = snapshot.schemaVersion;
        conn.sourceCapabilities = snapshot.sourceCapabilities;
        conn.notifications = snapshot.notifications;
        // #17 第二批 雇员独立家设置随快照携带（覆盖式；旧 relay 无字段/畸形 = null，
        // 设置行隐藏）。形状校验与 SETTINGS_UPDATED 共用一把尺（parseEmpHome，审查 P3）
        conn.empHome = parseEmpHome((msg.payload as { settings?: unknown }).settings);
        for (const s of snapshot.sessions) {
          conn.sessions.set(s.session_id, s);
          // logs 可选链（#146 排查加固）：字段缺省/畸形时 TypeError 会中断快照装配
          //（deliverables 已赋值但 emit 未跑，UI 停留旧态）——回落空时间线继续
          conn.timelines.set(s.session_id, msg.payload.logs?.[s.session_id] ?? []);
          this.sidIndex.set(s.session_id, conn);
        }
        conn.lastSeq = Math.max(conn.lastSeq, msg.seq);
        if (conn.resyncArmed) conn.resyncArmed = false; // halfconn R1（P2①）：强制全量重达到达——回填抑制闸解除（此后增量帧恢复 lastSeq 推进）
        this.recoverTaskDone(snapshot.sessions);
        this.drainHalfconn(); // halfconn：SNAPSHOT 装配后 sidIndex 已整替重建——A 类自愈队列重路由重发
        break;
      }
      case "SESSION_ACTIVITY": {
        const activity = parseSessionActivityPayload(msg.payload);
        if (conn.state === "online" && activity?.session_id === sid) {
          reduceSessionActivity(conn.sessions, conn.activitySeq, activity);
        }
        break;
      }
      case "SESSION_CREATED": {
        conn.sessions.set(sid, {
          session_id: sid,
          relay_session_id: "",
          cwd: msg.payload.cwd,
          initial_prompt: msg.payload.initial_prompt,
          title: msg.payload.title || msg.payload.initial_prompt.slice(0, 24),
          model: msg.payload.model,
          status: "WORKING",
          action_summary: "启动中",
          external: msg.payload.external || false,
          remote_mode: false,
          engine: msg.payload.engine, // #27 引擎标记（codex 徽标数据源）
          started_at: msg.ts,
          updated_at: msg.ts,
          stats: { files_changed: 0, lines_added: 0, lines_deleted: 0 },
        });
        conn.timelines.set(sid, []);
        this.sidIndex.set(sid, conn);
        this.pushLog(conn, sid, { ts: msg.ts, kind: "system", text: msg.payload.external ? "外部会话接入 (hooks)" : "会话创建" });
        break;
      }
      case "SESSION_UPDATED": {
        let s = conn.sessions.get(sid);
        if (!s) break;
        // #91 状态更新走对象替换而非原地突变：卡行是 memo（浅比较 props.s 引用），
        // 突变不触发重渲——统计行 5s 变而卡灯拖 30-40s 的根因
        s = { ...s };
        conn.sessions.set(sid, s);
        // #93 防御（与 web-console 同款）：部分帧（compacting 等）不带 status/summary
        // ——undefined 不采信，覆写会 undefined 会让状态灯/等待判定全线失真
        if (msg.payload.status !== undefined) s.status = msg.payload.status;
        if (msg.payload.action_summary !== undefined) s.action_summary = msg.payload.action_summary;
        // 审批弹窗死锁根治（与网页端同款）：新 relay 恒随 UPDATE 帧携带 waiting_request
        // 权威值（null = 已清）直接采信；旧 relay 不带时保持原自愈——状态离开 WAITING
        // 就地清残留，防"列表按钮在、详情弹窗永不出现"的脱钩死锁
        // #192 drainfix 返修 fix1：UPDATE 帧 PATCH 化后可整帧不含 status 键（diff 闸丢
        // 同值键），自愈分支须加在场守卫——缺 status 键≠离开等待（等待期置顶/改名等
        // PATCH 帧不得误清审批条；relay 不重发 WAITING，误清=手机审批断到下轮状态转移）
        if (msg.payload.waiting_request !== undefined) s.waiting_request = msg.payload.waiting_request;
        else if (msg.payload.status !== undefined && msg.payload.status !== "WAITING") s.waiting_request = null;
        if (msg.payload.stats) s.stats = msg.payload.stats;
        if (msg.payload.remote_mode !== undefined) s.remote_mode = msg.payload.remote_mode;
        if (msg.payload.title) s.title = msg.payload.title;
        if (msg.payload.title_locked !== undefined) s.title_locked = msg.payload.title_locked;
        if (msg.payload.turn_started_at) s.turn_started_at = msg.payload.turn_started_at;
        if (msg.payload.usage) s.usage = msg.payload.usage;
        if (msg.payload.context_usage !== undefined) s.context_usage = msg.payload.context_usage;
        if (msg.payload.context_limit !== undefined) s.context_limit = msg.payload.context_limit;
        if (msg.payload.model) s.model = msg.payload.model;
        if (msg.payload.todos) s.todos = msg.payload.todos;
        if (msg.payload.relay_session_id) s.relay_session_id = msg.payload.relay_session_id;
        if (msg.payload.permission_mode) s.permission_mode = msg.payload.permission_mode;
        // #52 historical 必须随增量帧合并：relay 恒带该布尔（旧 relay 不带则 undefined
        // 不覆盖）。漏并会让恢复后的会话一直挂着"历史会话"横幅（本地值只在快照写过）
        if (msg.payload.historical !== undefined) s.historical = msg.payload.historical;
        // #49 保存恢复标记随帧合并（relay 恒带布尔，旧 relay 不带则不动）：手机端据此
        // 渲染休眠卡（saved 且非运行态 → 点击发 COMMAND_RESUME_SESSION，#139）
        if (msg.payload.pinned !== undefined) s.pinned = msg.payload.pinned;
        if (msg.payload.saved !== undefined) s.saved = msg.payload.saved;
        // 排队消息：已被 user_message 回显消费过的不再被状态帧灌回（#323 底部闪烁根因——
        // relay 侧 pending 直到 CLI 晋升才清，期间每个 WORKING 状态帧都会把本地刚删的条目复原）
        if (msg.payload.pending_inputs) {
          const eaten = this.consumedPending.get(sid);
          const list = eaten?.size
            ? msg.payload.pending_inputs.filter((p: { text?: string }) => !eaten.has((p.text ?? "").trim().replace(/\s+/g, " ").slice(0, 200)))
            : msg.payload.pending_inputs;
          s.pending_inputs = list.length ? list : undefined;
        }
        if (msg.payload.subagents) s.subagents = msg.payload.subagents;
        if (msg.payload.cron_tasks) s.cron_tasks = msg.payload.cron_tasks;
        // #35 输出物：relay 整表替换下发（[] = 清空）；截断标记同帧或快照携带
        if (msg.payload.artifacts) s.artifacts = msg.payload.artifacts;
        if (msg.payload.artifacts_truncated !== undefined) s.artifacts_truncated = msg.payload.artifacts_truncated;
        if (msg.payload.compacting !== undefined) s.compacting = msg.payload.compacting;
        // #26 M2 组织归属（组徽标/档位数据源；旧 relay 不带 = undefined 不覆盖）
        if (msg.payload.project_gid !== undefined) s.project_gid = msg.payload.project_gid;
        if (msg.payload.dispatch_tier !== undefined) s.dispatch_tier = msg.payload.dispatch_tier;
        // #27 引擎标记（codex 徽标；引擎创建后不变，防御性合并）
        if (msg.payload.engine !== undefined) s.engine = msg.payload.engine;
        // DEV-50：活性键仅 WORKING/WAITING 有义（relay displayLivenessOf 同口径）——
        // 翻终态清陈标（增量帧不带此键，merge 不自清），防下轮翻活起手窗误显停摆
        if (s.status !== "WORKING" && s.status !== "WAITING") s.liveness = undefined;
        // #157 最后活跃时间优先采信载荷显式值：relay 重启后的水合帧（任务清单/用量/
        // 输出物回放重建）不是真实活动，信 envelope ts 会把重启时刻当活动时刻（全表
        // 不置灰根因）。#271 收紧：缺载回落**既有值**而非 msg.ts——定位补水/扫描校正等
        // 部分帧缺 updated_at 时，接收时刻被伪造为活动时刻（置灰失效同根）；本批起
        // relay 侧全部 SESSION_UPDATED 载荷恒带该字段，缺载只剩旧 relay 窗，保旧值零洗。
        // DEV-40 补律②（R4 立即件）：同值/回拨不洗——乱序旧转录 ts / 重放帧不得回拨
        // 排序面（空闲卡跳序根因形态，对齐 web touchUpdatedAt 三律，守卫口收编）
        touchUpdatedAt(s, (msg.payload as { updated_at?: number }).updated_at);
        break;
      }
      case "SESSION_HEARTBEAT": {
        const s = conn.sessions.get(sid);
        if (!s) break;
        s.elapsed_hint = msg.payload.elapsed_ms;
        // DEV-50：心跳捎带真活性入账（relay displayLivenessOf 每 5s 现算——「心跳在
        // 跳」不是活证据，liveness 才是）。三值白名单防畸形帧；#91 对象替换仅值变时做
        //（心跳 5s/拍，全量替换会把整列卡每拍重渲；elapsed_hint 就地突变既有口径不破）
        const lv = msg.payload.liveness;
        if ((lv === "alive" || lv === "between-turns" || lv === "dead") && lv !== s.liveness) {
          conn.sessions.set(sid, { ...s, liveness: lv });
        }
        break;
      }
      case "SESSION_WAITING": {
        let s = conn.sessions.get(sid);
        if (!s) break;
        s = { ...s }; // #91 同款替换
        conn.sessions.set(sid, s);
        s.status = "WAITING";
        s.waiting_request = { ...msg.payload, received_at: msg.ts };
        if (msg.payload.decidable !== false && this.onWaiting) this.onWaiting(s);
        break;
      }
      case "SESSION_WAITING_RESOLVED": {
        let s = conn.sessions.get(sid);
        if (!s) break;
        s = { ...s }; // #91 同款替换
        conn.sessions.set(sid, s);
        // 仅当决议针对当前挂起的请求才动状态：孤儿请求补发的 superseded 可能晚于
        // 下一个 WAITING 到达（多端并发时序窗口），无差别收口会打掉新请求的审批横幅
        if (!s.waiting_request || s.waiting_request.request_id === msg.payload.request_id) {
          s.status = "WORKING";
          s.waiting_request = null;
        }
        const d = msg.payload.decision;
        const dText = d === "allow" ? "已允许" : d === "deny" ? "已拒绝" : d === "answer" ? "已作答" : d === "answered" ? "电脑端已作答" : d === "superseded" ? "请求已失效（CLI 已继续）" : "远程审批超时，回退本地";
        this.pushLog(conn, sid, { ts: msg.ts, kind: "system", text: dText + (d === "timeout" || d === "superseded" ? "" : ` (by ${msg.payload.by})`) });
        break;
      }
      case "SESSION_ERROR": {
        const s = conn.sessions.get(sid);
        if (!s) break;
        s.status = "ERROR";
        s.last_error = msg.payload.message;
        this.pushLog(conn, sid, { ts: msg.ts, kind: "system", text: "错误: " + msg.payload.message });
        break;
      }
      case "SESSION_DONE": {
        const s = conn.sessions.get(sid);
        if (!s) break;
        s.status = "DONE";
        s.done_reason = msg.payload.terminal_reason;
        s.duration_ms = msg.payload.duration_ms;
        if (msg.payload.stats) s.stats = msg.payload.stats;
        this.pushLog(conn, sid, { ts: msg.ts, kind: "system", text: `完成: ${msg.payload.terminal_reason} · ${(msg.payload.duration_ms / 1000).toFixed(1)}s` });
        break;
      }
      // W-STREAMDELTA：流块撤除（终态收敛——timelines 删条，正文以转录终条为准）
      case "SESSION_LOG_PATCH": {
        const rid = (msg.payload as { remove_id?: unknown }).remove_id;
        if (typeof rid === "string" && rid) this.removeTimelineEntry(sid, rid);
        break;
      }
      case "SESSION_LOG": {
        // W-MSGFIX：兜底对账 key 用 full 优先（text=截断版时 includes(pk) 对长文恒失配）
        if (msg.payload.kind === "user_message") this.consumePendingByUserMsg(conn, sid, String(msg.payload.full || msg.payload.text || ""));
        // #291 帧分类判活（增量面）：工具帧本地刷新 last_tool_use_at（relay 增量帧
        // 不带此键，SNAPSHOT 全量权威；与 web onLog 同口径，心跳类不刷）。
        // 审查 B-P2-2：对象替换而非原地突变（#91 口径）——SessionCard 是 memo，
        // 突变不触发重渲，standby→working 翻转原先要等下一个 SESSION_UPDATED
        if (msg.payload.kind === "tool_use" || msg.payload.kind === "tool_result") {
          const s = conn.sessions.get(sid);
          if (s) conn.sessions.set(sid, { ...s, last_tool_use_at: (typeof msg.payload.occurred_at === "number" ? msg.payload.occurred_at : msg.payload.ts) || Date.now() });
        }
        this.pushLog(conn, sid, msg.payload);
        break;
      }
      case "TASK_DONE": {
        const s = conn.sessions.get(sid);
        if (!s) break;
        const tdTs = typeof msg.payload.ts === "number" ? msg.payload.ts : msg.ts;
        if (tdTs <= (this.reportedTaskTs.get(sid) ?? 0)) break; // 重连 replay 重复投递
        this.reportedTaskTs.set(sid, tdTs);
        if (tdTs <= (this.taskSeen[sid] ?? 0)) break; // 用户已清除过的汇报不再入队
        const r: TaskDoneReport = {
          id: ++this.taskDoneSeq,
          sid,
          title: s.title || s.action_summary || "会话",
          done: Array.isArray(msg.payload.done) ? msg.payload.done.slice(0, 10) : [],
          remaining: Array.isArray(msg.payload.remaining) ? msg.payload.remaining.length : 0,
          ts: tdTs,
          viewed: tdTs <= (this.taskViewed[sid] ?? 0),
        };
        this.taskDoneQueue = [...this.taskDoneQueue, r].slice(-8);
        this.emit({ taskDoneQueue: this.taskDoneQueue });
        if (this.onTaskDone) this.onTaskDone(r);
        break;
      }
      case "SESSION_DELETED": {
        conn.sessions.delete(sid);
        conn.timelines.delete(sid);
        if (this.sidIndex.get(sid) === conn) this.sidIndex.delete(sid);
        break;
      }
      // #265 增量续传对账（PM 1026 实测定根因）：relay last_seq 快路径只补漏事件不带
      // 快照——relay 侧已消失且无 SESSION_DELETED 事件的会话（重启历史回放未复活/
      // 外部 GC）在手机增量态永久滞留。SESSIONS_RECONCILE 携带在线 id 全集（瞬态帧，
      // 每次重连现算重发），集合外本源会话就地清（conn 按源隔离，天然无跨源误伤）。
      // SNAPSHOT 全量重建（conn.sessions.clear()）已覆盖慢路径，本分支只补快路径窗
      case "SESSIONS_RECONCILE": {
        const ids = (msg.payload as { session_ids?: unknown } | undefined)?.session_ids;
        if (!Array.isArray(ids)) break;
        const live = new Set(ids.filter((x): x is string => typeof x === "string"));
        for (const gone of [...conn.sessions.keys()]) {
          if (live.has(gone)) continue;
          conn.sessions.delete(gone);
          conn.timelines.delete(gone);
          if (this.sidIndex.get(gone) === conn) this.sidIndex.delete(gone);
        }
        break;
      }
      // #316 手表配对（瞬态帧，不落 seq 账本）：请求 → 全局弹窗比对 6 位码；
      // 结果（allow/deny/timeout，含手表放弃断开）→ 收弹窗
      case "PAIR_REQUEST": {
        const p = msg.payload as { request_id?: unknown; name?: unknown; code?: unknown; expires_in?: unknown };
        if (typeof p.request_id === "string" && typeof p.code === "string" && /^\d{6}$/.test(p.code)) {
          const rid = p.request_id;
          this.emit({
            watchPair: {
              requestId: rid,
              name: typeof p.name === "string" ? p.name.slice(0, 24) : "手表",
              code: p.code,
              sourceId: conn.entry.id,
            },
          });
          // 本地过期兜底：瞬态帧不重放，断线瞬间的 PAIR_RESOLVED 丢了弹窗会滞留——
          // 到 relay 给的过期时间自行收起（只清同 id，新请求顶旧计时）
          const ttl = typeof p.expires_in === "number" ? p.expires_in * 1000 : 120_000;
          setTimeout(() => {
            if (this.snap.watchPair?.requestId === rid) this.emit({ watchPair: null });
          }, ttl + 3000);
        }
        break;
      }
      case "PAIR_RESOLVED": {
        const p = msg.payload as { request_id?: unknown };
        // 严格匹配当前弹窗才清：畸形帧（缺 request_id）不响应，别的请求的结果不误伤
        if (typeof p.request_id === "string" && this.snap.watchPair?.requestId === p.request_id) {
          this.emit({ watchPair: null });
        }
        break;
      }
      // 议题①（2026-09-09）配对设备变更（瞬态帧，seq:0 不补发）：add = 新设备获得
      // 全权的瞬间，回调通知持有者；kick = 管理员移除设备，手机端无需动作。
      // 0.7 批 2：add/kick 均自增 peersRev——设备列表页打开期间自动重拉清单
      case "PAIRED_DEVICE": {
        const p = msg.payload as { dev?: unknown; name?: unknown; action?: unknown };
        if (p.action === "add" && typeof p.dev === "string" && p.dev) {
          this.onPairedDevice?.({ dev: p.dev, name: typeof p.name === "string" ? p.name : "" });
        }
        if (p.action === "add" || p.action === "kick") this.emit({ peersRev: this.snap.peersRev + 1 });
        break;
      }
      // #40 M4 派单完成回调（瞬态 seq:0 不补发）：worker 派单收口（回合 done/failed）
      // 时广播——谁派活谁收通知。落两处：①承接会话时间线 system 行（详情页可查，
      // 会话在本端快照内才落——TASK_DONE 同款守卫）②系统通知（notifyAlert：自有
      // Android 构建原生模块，Expo Go/iOS 无模块静默）。离线端由台账/重连快照
      // 兜底，不重复弹；旧 relay 不发此帧，case 缺失也无副作用
      case "DISPATCH_DONE": {
        const p = msg.payload as { status?: unknown; tier?: unknown; receipt?: unknown; worker_session_id?: unknown };
        if (p.status !== "done" && p.status !== "failed") break;
        const head = p.status === "done" ? "派单完成" : "派单失败";
        const tier = typeof p.tier === "string" && p.tier ? p.tier : "任务";
        const rc = typeof p.receipt === "string" ? p.receipt : "";
        const text = head + " · " + tier + (rc ? "：" + (rc.length > 120 ? rc.slice(0, 120) + "…" : rc) : "");
        if (typeof p.worker_session_id === "string" && conn.sessions.has(p.worker_session_id)) {
          this.pushLog(conn, p.worker_session_id, { ts: msg.ts, kind: "system", text });
        }
        notifyAlert(head + " · " + tier, rc.length > 60 ? rc.slice(0, 60) + "…" : rc);
        break;
      }
      // #184 验收单状态推送（瞬态 seq:0）：他端提交/新出单后 relay 全量重发汇总——
      // 覆盖式更新（同 SNAPSHOT 口径），待填卡据此秒收，不再等重连换快照。
      // 旧 relay 无此事件 = 收不到帧，行为同前（重连兜底）。UI 刷新走分发层
      // 非 SESSION_LOG 帧的统一 emit（connStatusPatch 读 conn.acceptances）
      case "ACCEPTANCES_UPDATED": {
        const accs = (msg.payload as { acceptances?: unknown }).acceptances;
        if (Array.isArray(accs)) {
          conn.acceptances = accs.filter((a): a is AcceptanceSummary => !!a && typeof (a as AcceptanceSummary).id === "string" && !!(a as AcceptanceSummary).id);
        } // 畸形帧不动既有清单（relay 侧必发合法数组，防御而已）
        break;
      }
      // [W-AWAITUSER] 用户推送（瞬态 seq:0 不补发）：relay DecisionNotificationWatcher
      // 对滞留超阈值的待拍板项推一次（通知中心顶格是「看见」面，这是错过 N 分钟后的
      // 升级腿——手机此前无 USER_NOTE 消费=推送链断点，本批接通）。离线端由通知
      // 中心/聚合清单兜底（重连 SNAPSHOT），不重复弹
      case "USER_NOTE": {
        const p = msg.payload as { text?: unknown };
        const text = typeof p?.text === "string" ? p.text.trim().slice(0, 120) : "";
        if (text && this.onUserNote) this.onUserNote(text);
        break;
      }
      case "NOTIFICATIONS_UPDATED": {
        const items = (msg.payload as NotificationsUpdatedPayload | undefined)?.items;
        const notifications = normalizeNotifications(items);
        if (notifications !== null) conn.notifications = notifications;
        break;
      }
      // #26 M2 组织态（瞬态广播）：项目组/待决议确认卡覆盖式更新（同 SNAPSHOT 口径，
      // 旧 relay 无事件 = 收到帧，重连快照兜底）；任务板增量进 boards 缓存。
      // M13-4 delta 投影消费：v2 relay（projection_v2）且帧带 delta → 增量 merge；
      // M13-4ADD 锚定纪律：projects 锚定=快照/覆盖式消费过（prev 非 null），未锚定
      // delta 丢弃（SNAPSHOT.projects 天然锚定兜底，无重拉面）；缺席/旧 relay → 覆盖式
      case "PROJECTS_UPDATED": {
        const eff = applyProjectsFrame(conn.projects, msg.payload, conn.sourceCapabilities?.projection_v2 === true);
        if (eff.projects) conn.projects = eff.projects;
        break;
      }
      case "ORG_CONFIRM_UPDATED": {
        const cfs = (msg.payload as { pending?: unknown }).pending;
        if (Array.isArray(cfs)) {
          conn.orgConfirms = cfs.filter((c): c is OrgConfirm => !!c && typeof (c as OrgConfirm).id === "string" && !!(c as OrgConfirm).kind);
        }
        break;
      }
      // W-EXPP2 经验域帧（帧双载：entries 恒全量 + delta 已知时并出）。优先 delta merge
      // （v2 且已锚定=消费过 SNAPSHOT.experience/覆盖式帧）；缺席 delta → 覆盖式吃
      // entries 并锚定（空数组也锚定=空库在册）。未锚定纯 delta 丢弃（SNAPSHOT 自愈，
      // M13-4ADD 锚定纪律同款）
      case "EXPERIENCE_UPDATED": {
        const p = msg.payload as { entries?: unknown; delta?: unknown };
        const deltaOk =
          !!p.delta &&
          typeof p.delta === "object" &&
          Array.isArray((p.delta as { upserts?: unknown }).upserts) &&
          Array.isArray((p.delta as { removes?: unknown }).removes);
        if (deltaOk && conn.experiences !== null) {
          const d = p.delta as { upserts: unknown[]; removes: unknown[] };
          conn.experiences = mergeById(
            conn.experiences,
            {
              upserts: d.upserts.filter(isExperienceEntry),
              removes: d.removes.filter((id): id is string => typeof id === "string"),
            },
            isExperienceEntry,
          );
        } else if (Array.isArray(p.entries)) {
          conn.experiences = (p.entries as unknown[]).filter(isExperienceEntry);
        }
        break;
      }
      // W-RULES2 铁律域帧（EXPERIENCE_UPDATED 同构：帧双载 entries 恒全量 + delta 已知
      // 时并出；delta merge 仅在锚定后，缺席 delta → 覆盖式吃 entries 并锚定）
      case "RULES_UPDATED": {
        const p = msg.payload as { entries?: unknown; delta?: unknown };
        const deltaOk =
          !!p.delta &&
          typeof p.delta === "object" &&
          Array.isArray((p.delta as { upserts?: unknown }).upserts) &&
          Array.isArray((p.delta as { removes?: unknown }).removes);
        if (deltaOk && conn.rules !== null) {
          const d = p.delta as { upserts: unknown[]; removes: unknown[] };
          conn.rules = mergeById(
            conn.rules,
            {
              upserts: d.upserts.filter(isRuleEntry),
              removes: d.removes.filter((id): id is string => typeof id === "string"),
            },
            isRuleEntry,
          );
        } else if (Array.isArray(p.entries)) {
          conn.rules = (p.entries as unknown[]).filter(isRuleEntry);
        }
        break;
      }
      // #17 第二批 雇员独立家开关热切换广播（瞬态 seq:0）：本端/他端任一处切换都
      // 实时收敛（覆盖式，同 SNAPSHOT 口径）；旧 relay 无事件 = 收不到帧，重连快照兜底。
      // 畸形帧忽略不覆盖（parseEmpHome 共用校验——防未来新 source 值让设置行忽隐忽现）
      case "SETTINGS_UPDATED": {
        const eh = parseEmpHome(msg.payload);
        if (eh) conn.empHome = eh;
        break;
      }
      // BOARD_UPDATED：M13-4 delta 投影消费 + M13-4ADD 锚定纪律——delta 仅在锚定后
      // merge（该 gid 消费过覆盖式全量帧）；未锚定 delta 丢弃+重拉（resyncBoard ack
      // 回全量重锚定）；覆盖式帧消费成功即锚定。断连重连后 SNAPSHOT 清锚（见 SNAPSHOT
      // 段）——首帧 delta 触发重拉，基线自愈
      case "BOARD_UPDATED": {
        const p = msg.payload as { gid?: unknown };
        const gid = typeof p.gid === "string" ? p.gid : null;
        const eff = applyBoardFrame(
          gid !== null ? conn.boards.get(gid) : undefined,
          gid !== null && conn.anchoredBoards.has(gid),
          msg.payload,
          conn.sourceCapabilities?.projection_v2 === true,
        );
        if (eff.board) {
          conn.boards.set(eff.board.gid, eff.board);
          conn.boardFreshAt.set(eff.board.gid, Date.now()); // boardfresh：帧落地记戳
          if (eff.anchor) conn.anchoredBoards.add(eff.board.gid);
        }
        if (eff.resyncGid) this.resyncBoard(conn, eff.resyncGid);
        break;
      }
      // boardfresh 治本：板摘要对账（resume 快路径补发——断连窗瞬态板变更补不到的
      // 根治）。失配 gid → resyncBoard 重拉（既有通道）；公式=ws-server fnv1a 同式
      case "BOARDS_DIGEST": {
        const list = (msg.payload as { boards?: unknown }).boards;
        if (!Array.isArray(list)) break;
        const fnv = (str: string): number => { let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h >>> 0; };
        for (const d of list as Array<{ gid?: unknown; n?: unknown; rev?: unknown }>) {
          if (!d || typeof d.gid !== "string") continue;
          const local = conn.boards.get(d.gid);
          if (!local) continue; // 未拉过——进组时自然拉
          const rev = fnv((local.entries ?? []).map((e) => `${e.id}:${e.status ?? ""}`).sort().join("|"));
          if (rev !== d.rev || local.entries.length !== d.n) this.resyncBoard(conn, d.gid);
        }
        break;
      }
      // #212 记住规则变更推送（瞬态 seq:0）：删规则后 relay 全量重发——覆盖式更新，
      // 设置抽屉列表实时收敛。旧 relay 无此事件 = 收不到帧，重连 SNAPSHOT 兜底
      case "ALLOW_RULES_UPDATED": {
        const rules = (msg.payload as { rules?: unknown }).rules;
        if (Array.isArray(rules)) {
          conn.allowRules = rules.filter((r): r is AllowRule => !!r && typeof (r as AllowRule).id === "string" && typeof (r as AllowRule).tool === "string");
        }
        break;
      }
      // #102 批 B 引擎登录流程帧（瞬态 seq:0，覆盖式）：relay 登录 pane 提取到授权
      // URL/登录态转 ready/超时取消时推——UI 弹登录卡渲染二维码（把饭喂到嘴里）。
      // state=ready 先本地 patch engine_catalog（黄点转绿不等重连）；终态后 UI 收卡。
      // 畸形帧忽略不覆盖（normalizeAuthFlow null 防御）
      case "AUTH_REQUIRED": {
        const flow = normalizeAuthFlow(msg.payload);
        if (flow) {
          conn.authFlow = flow;
          if (flow.state === "ready") {
            const caps = conn.sourceCapabilities;
            const cat = caps && Array.isArray(caps.engine_catalog) ? caps.engine_catalog : null;
            const hit = cat ? cat.find((e) => e.id === flow.engine) : undefined;
            if (hit && hit.state !== "ready") {
              hit.state = "ready";
              delete hit.auth_hint;
            }
          }
        }
        break;
      }
      // #79 输出物拉取数据帧（瞬态 seq:0）：ref = 本端预生成的 command_id。其他设备
      // 同拉时全播帧也会到本端——查无此 ref 直接忽略（单用户多端语义可接受）。
      // relay 先发数据帧+done 尾帧、ACK 最后到（execCommand 同步 emit 后才回执），
      // doneSeen+ackSeen 双条件齐了才算完成（见 fetchArtifact）
      case "ARTIFACT_CHUNK": {
        const p = msg.payload as { ref?: unknown; seq?: unknown; total?: unknown; b64?: unknown; done?: unknown; error?: unknown };
        const ref = typeof p.ref === "string" ? p.ref : "";
        const st = ref ? this.artFetches.get(ref) : undefined;
        if (!st) break;
        if (typeof p.error === "string" && p.error) {
          this.artFetches.delete(ref);
          clearTimeout(st.timer);
          st.reject(new Error(p.error));
          break;
        }
        if (typeof p.seq === "number" && typeof p.b64 === "string") {
          if (st.parts[p.seq] === undefined) st.parts[p.seq] = p.b64;
          if (typeof p.total === "number" && p.total > st.total) st.total = p.total;
        }
        if (p.done === true) {
          st.doneSeen = true;
          this.maybeSettleArtFetch(ref, st);
        }
        break;
      }
    }
  }

  // ---------- #79 输出物远程拉取（实时 E2E 传输，不落云存储） ----------
  // command_id 由本方法预生成（ARTIFACT_CHUNK 帧的 ref 锚定它，必须先登记等待器再
  // 发命令）；≤20MB、512KB 明文分块。缺帧/超时不自动重试——relay 幂等重放不重发
  // 数据帧，重试必须换新 command_id（由用户重点按钮触发）
  private artFetches = new Map<string, ArtFetchState>();

  fetchArtifact(sessionId: string, path: string): Promise<{ b64s: string[]; mime: string; size: number }> {
    return new Promise((resolve, reject) => {
      const id = uuid();
      const st = {
        parts: [] as (string | undefined)[], total: 0,
        mime: "application/octet-stream", size: 0,
        ackSeen: false, doneSeen: false,
        resolve, reject,
        timer: null as unknown as ReturnType<typeof setTimeout>,
      };
      st.timer = setTimeout(() => {
        this.artFetches.delete(id);
        reject(new Error("拉取超时（连接可能中断），请重试"));
      }, 90_000);
      this.artFetches.set(id, st);
      const ok = this.send("COMMAND_ARTIFACT_FETCH", { session_id: sessionId, path }, undefined, (r) => {
        if (!r.ok) {
          this.artFetches.delete(id);
          clearTimeout(st.timer);
          st.reject(new Error(r.err || "拉取失败"));
          return;
        }
        if (r.artifact) {
          st.mime = r.artifact.mime || st.mime;
          st.size = r.artifact.size ?? 0;
        }
        st.ackSeen = true;
        this.maybeSettleArtFetch(id, st);
      }, id);
      // send 同步失败（未连接/会话不存在）不回调 onAck，这里收口
      if (!ok) {
        this.artFetches.delete(id);
        clearTimeout(st.timer);
        st.reject(new Error("未连接，命令未发送"));
      }
    });
  }

  // 成功收口：完整性与 mime 都就位才放行（空文件 = 1 个空 b64 块也成立，判 undefined）
  private maybeSettleArtFetch(id: string, st: ArtFetchState): void {
    if (!st.ackSeen || !st.doneSeen) return;
    clearTimeout(st.timer);
    this.artFetches.delete(id);
    for (let i = 0; i < st.total; i++) {
      if (st.parts[i] === undefined) { st.reject(new Error("传输不完整（缺块），请重试")); return; }
    }
    st.resolve({ b64s: st.parts as string[], mime: st.mime, size: st.size });
  }

  // 兜底：user_message 晋升日志到达时本地移除被覆盖的排队条目
  // （正常路径靠 SESSION_UPDATED.pending_inputs 清空；该帧丢失/旧版 relay 不发时由此兜底，
  // 排队气泡才不会在消息已处理后一直闪烁）
  private consumePendingByUserMsg(conn: SourceConn, sid: string, text: string) {
    const s = conn.sessions.get(sid);
    if (!s?.external || !s.pending_inputs?.length) return;
    const key = text.trim().replace(/\s+/g, " ");
    if (!key) return;
    const eaten = this.consumedPending.get(sid) ?? new Set<string>();
    const kept = s.pending_inputs.filter((p) => {
      const pk = (p.text ?? "").trim().replace(/\s+/g, " ").slice(0, 200);
      if (pk && key.includes(pk)) {
        eaten.add(pk);
        return false;
      }
      return true;
    });
    if (eaten.size) {
      if (eaten.size > 60) for (const k of eaten) { eaten.delete(k); break; } // 粗截断防膨胀
      this.consumedPending.set(sid, eaten);
    }
    if (kept.length !== s.pending_inputs.length) {
      s.pending_inputs = kept.length ? kept : undefined;
      this.emit();
    }
  }

  // 时间线不可变更新：数组引用一变，渲染层的 useMemo/依赖比较才能感知新条目
  /** W-STREAMDELTA：流块撤除（pushLog 的删除对位——同 id 条目移除，正文以转录终条为准） */
  private removeTimelineEntry(sid: string, entryId: string): void {
    const conn = this.sidIndex.get(sid) ?? this.activeConn();
    if (!conn) return;
    const arr = conn.timelines.get(sid);
    if (Array.isArray(arr)) {
      const i = arr.findIndex((e) => e && e.id === entryId);
      if (i >= 0) arr.splice(i, 1);
    }
  }

  private pushLog(conn: SourceConn, sid: string, entry: LogEntry) {
    const list = conn.timelines.get(sid) ?? [];
    const e: LogEntry = {
      ts: entry.ts || Date.now(),
      kind: entry.kind,
      text: entry.text,
      tool: entry.tool,
      full: entry.full,
      id: entry.id,
      streaming: entry.streaming,
      detail: entry.detail,
      diff: entry.diff,
    };
    if (e.id) {
      const i = list.findIndex((x) => x.id === e.id);
      if (i >= 0) {
        const next = [...list];
        next[i] = e;
        conn.timelines.set(sid, next);
        return;
      }
    }
    const next = [...list, e];
    if (next.length > 500) next.splice(0, next.length - 500);
    conn.timelines.set(sid, next);
  }

  // 当前连接参数（slash 联想 fetch /api/commands 等只读 HTTP 端点用）：活动源口径
  get connInfo(): { wsUrl: string; token: string } | null {
    const conn = this.activeConn();
    return conn?.cfg ? { ...conn.cfg } : null;
  }

  // 按源查连接参数与通道（#294 审查修复）：slash 联想等按"会话所属源"取数，
  // 不再一律走活动源口径（聚合下活动源走云时会误判会话源不可拉命令表）；
  // 源未知/从未建连（无 cfg）返回 null
  sourceInfoOf(srcId: string): { wsUrl: string; token: string; channel: "lan" | "cloud" | null; cloudUrl?: string; cloudToken?: string; relayDev?: string; wanDev?: string } | null {
    const conn = this.conns.get(srcId);
    if (!conn?.cfg) return null;
    const c = conn.cloudCfg;
    return {
      wsUrl: conn.cfg.wsUrl, token: conn.cfg.token, channel: conn.channel,
      ...(c ? { cloudUrl: c.url, cloudToken: c.token, relayDev: c.relayDev } : {}),
      ...(conn.wanDev ? { wanDev: conn.wanDev } : {}),
    };
  }

  // #212 删除规则的本地即时收敛：COMMAND_ALLOW_RULE_REMOVE ack 成功后调用，
  // 先把该源 conn.allowRules 里的条目滤掉再发快照（UI 秒收，不等
  // ALLOW_RULES_UPDATED 推送——事件随后到达再全量替换一次，幂等不冲突）
  dropAllowRuleLocal(sourceId: string, ruleId: string): void {
    const conn = this.conns.get(sourceId);
    if (!conn || !Array.isArray(conn.allowRules)) return;
    const next = conn.allowRules.filter((r) => r.id !== ruleId);
    if (next.length === conn.allowRules.length) return;
    conn.allowRules = next;
    this.emit({});
  }

  // 命令路由（#294 批1/批3）：按 payload.session_id 经 sidIndex 定位源（sid 为 uuid
  // 全局唯一，可作跨源主键）——会话命令永远发往该会话的源，不改协议；无 sid 时取
  // 显式 sourceId（批3 新建会话选目标源），再退活动源（COMMAND_CREATE / PAIR_*）。
  // ACK 追踪按源隔离（pendingCmds 在 conn 上）：超时重发同源同 command_id，
  // relay 幂等去重兜底，不跨源串扰。onAck（0.4.4）：需要结果语义的调用方注入
  send(type: string, payload: Record<string, unknown>, sourceId?: string, onAck?: (r: { ok: boolean; err: string | null; artifact?: { size: number; mime: string }; data?: unknown; permission?: { normalized: string; effective: string; native_mode: string | null; reason: string }; engine?: string; peers?: PairedDeviceInfo[] }) => void, cmdId?: string): boolean {
    const sid = typeof payload.session_id === "string" ? (payload.session_id as string) : null;
    // halfconn A 类（1104 用户实锤「收得到发不出」）：sid 已给但 sidIndex 未命中——
    // #294 原判「会话已删」只对了一半：relay 重启后 resume 快路径无 SNAPSHOT，sidIndex
    // 停在旧集合同样 miss（会话在 relay 活着、下行帧照收，唯独发不出）。不再一步死错：
    // 触发强制全量重连（lastSeq=0 → relay 判冷启动推全量 SNAPSHOT → sidIndex 整替重建）
    // + 挂自愈队列，8s 窗内重路由重发（command_id 复用，relay 幂等去重）；窗尽才报原
    // 用户错（会话真删了也在此时如实报，不再回落活动源——回落会把命令发给另一台服务器）
    if (sid && !this.sidIndex.has(sid)) {
      const ac = this.activeConn();
      if (ac && this.enqueueHalfconn(type, payload, cmdId || uuid(), sid, onAck, "会话不存在，命令未发送", sourceId)) {
        this.forceFullResync(ac);
        return true;
      }
      this.emit({ lastErrorCmd: "会话不存在，命令未发送" });
      return false;
    }
    const conn =
      (sid ? this.sidIndex.get(sid) : undefined) ??
      (sourceId ? this.conns.get(sourceId) : undefined) ??
      this.activeConn();
    // halfconn B 类：源在册但 ws 未 OPEN（重连窗/后台冻结恢复中）——自动重连链已在途，
    // 挂自愈队列等 OPEN drain 重发（command_id 复用）；窗尽才报「未连接」
    if (!conn || !conn.ws || conn.ws.readyState !== WebSocket.OPEN) {
      if (conn && this.enqueueHalfconn(type, payload, cmdId || uuid(), sid, onAck, "未连接，命令未发送", conn.id)) return true; // halfconn R1（P1-②）：B 类入队带本源 id——drain 按源投递不丢源
      this.emit({ lastErrorCmd: "未连接，命令未发送" });
      return false;
    }
    // cmdId（#79）：预生成的 command_id——fetchArtifact 需要在命令发出前登记
    // ARTIFACT_CHUNK 等待器（帧 ref=command_id）；不传则照旧自生成
    const cmd = { command_id: cmdId || uuid(), type, payload, ts: Date.now() };
    if (!this.dispatchCmd(conn, cmd, sid, onAck)) {
      this.emit({ lastErrorCmd: "未连接，命令未发送" });
      return false;
    }
    return true;
  }

  // halfconn 发送登记+首发（send 与 drainHalfconn 共用）——原 send 尾部等价抽取：
  // PendingCmd 登记序保持（先登记后 wire——ACK 竞态安全；首发失败清登记返 false）
  private dispatchCmd(conn: SourceConn, cmd: { command_id: string; type: string; payload: Record<string, unknown>; ts: number }, sid: string | null, onAck?: PendingCmd["onAck"]): boolean {
    const wire = (): boolean => {
      if (!conn.ws || conn.ws.readyState !== WebSocket.OPEN) return false;
      if (conn.channel === "cloud" && conn.cloudCfg && this.devKeys) {
        conn.ws.send(
          JSON.stringify({
            to: conn.cloudCfg.relayDev,
            data: seal(cmd, conn.cloudCfg.relayPubkey, this.devKeys.secretKey),
          }),
        );
      } else {
        conn.ws.send(JSON.stringify(cmd));
      }
      return true;
    };
    const entry: PendingCmd = {
      type: cmd.type,
      ...(sid ? { sid } : {}), // #265 删除幂等兜底：失败路径本地清卡取目标 sid
      tries: 0,
      timer: null as unknown as ReturnType<typeof setTimeout>,
      wire,
      ...(onAck ? { onAck } : {}),
    };
    entry.timer = setTimeout(() => this.onCmdTimeout(conn, cmd.command_id), ACK_TIMEOUT_MS);
    conn.pendingCmds.set(cmd.command_id, entry);
    // 首发立即上线（cd7c6fb 起曾缺失：wire() 只在 4s 超时重发里被调——所有命令先空等
    // ACK_TIMEOUT_MS 才真正发出，用户实测"排队显示慢 3~4 秒"的根因）。timer 只兜丢 ACK
    if (!wire()) {
      clearTimeout(entry.timer);
      conn.pendingCmds.delete(cmd.command_id);
      return false;
    }
    return true;
  }

  // halfconn（#38 族四现·1104 用户实锤「收得到发不出」）：发送失配自愈队列——A 类
  //（sidIndex miss=源表陈旧，relay 重启后 resume 快路径无 SNAPSHOT）触发强制全量
  // 重建、B 类（ws 未 OPEN=重连窗）等自动重连；队列项在 conn OPEN / SNAPSHOT 到达
  //（sidIndex 重建）时重路由重发（command_id 复用，relay 幂等去重）；8s 窗尽才把原
  // 用户错 emit 出去。与 web sendCmd 的 halfconnRetrySend 双端同构。
  //
  // 【sidIndex 更新路径账本（与 web RouteWs 账本同口径）——新增写路径必须挂同步】
  // ① SNAPSHOT 装配（快照到达整替 conn.sessions + sidIndex.set）
  // ② SESSION_CREATED 建卡（relay 运行期新建；relay 重启收养会话只广播
  //    SESSION_UPDATED 不走此路——收养帧对未持卡端 `if (!s) break` 静默丢）
  // ③ SESSIONS_RECONCILE 清卡（只清不建）
  // ④ 连接关闭/删源/重路由清缓存（onclose delete / destroyConn / 帧路由换源）
  // ⑤ resume 快路径不重建（relay 侧 last_seq 在缓冲内只补发增量无 SNAPSHOT）——
  //    本队列 A 类自愈兜底：lastSeq=0 强制全量重建①
  private halfconnQueue: Array<{ type: string; payload: Record<string, unknown>; cmdId: string; sid: string | null; sourceId?: string; onAck?: PendingCmd["onAck"]; at: number; giveUp: string }> = [];

  // 强制全量重同步：云源不断链（ping last_seq=0 即强制全量 SNAPSHOT——relay
  // resumePhone(0) 语义，在途 ACK 不扰）；LAN 源断链重连（URL 不带 last_seq →
  // relay 判新客户端推全量；fastRetry 秒级回连，在途命令经 clearPendingCmds 逐项
  // onAck 收口——halfconn R1 后「各自超时兜底」旧注释不实已改；重建源表的收益大于
  // 瞬断代价，A 类本就是「发不出」的罕见态）
  // halfconn R1（P2①·双审）：per-source 5s 节流（对齐 web resync 单点口径）——A 类
  // 风暴（多条并发失配=每条各触发一次）不再 N 次全量快照过 CF 桥+N 次全量 UI 重建；
  // 节流窗内已有一次在途全量，SNAPSHOT 整替源表覆盖面相同
  private resyncGateAt = new Map<string, number>();
  private forceFullResync(conn: SourceConn) {
    const gateAt = this.resyncGateAt.get(conn.id) ?? 0;
    if (Date.now() - gateAt < 5000) return;
    this.resyncGateAt.set(conn.id, Date.now());
    conn.lastSeq = 0; // 下次 hello/URL 均不带旧 seq → relay 推全量 SNAPSHOT
    if (conn.channel === "cloud" && conn.ws && conn.ws.readyState === WebSocket.OPEN && conn.cloudCfg && this.devKeys) {
      try {
        conn.ws.send(JSON.stringify({ to: conn.cloudCfg.relayDev, data: seal({ t: "ping", last_seq: 0 }, conn.cloudCfg.relayPubkey, this.devKeys.secretKey) }));
        return;
      } catch { /* 发送异常：落到断链重连 */ }
    }
    if (conn.ws) {
      // halfconn R1（P2①）：LAN 断链竞态闸——close 握手期间在途帧的 lastSeq 回填被
      // 抑制（resyncArmed），重连 URL 必不带旧 last_seq=全量重建必发生；SNAPSHOT 到达解除
      conn.resyncArmed = true;
      try { conn.ws.close(); } catch {} // 走既有 onclose → scheduleReconnect 链
    }
  }

  // [W-LINKQUALITY-R1]（A审 P0/P1-1）：RN 补报帧上行——经 conn 的 ws 发 COMMAND_TELEMETRY_LINK
  //（dispatchCmd 云路密封/超时重发同 id），onAck ok 即确认（事件已 take 出队）；失败/超时回队
  // at-least-once，服务端事件指纹去重兜底（重发不双记账）。整队分批 200×4 拍（长断连积压不清滞留）
  private flushLinkq(conn: SourceConn) {
    if (!conn.ws || conn.ws.readyState !== WebSocket.OPEN) return;
    for (let guard = 0; guard < 4 && linkqRn.pending() > 0; guard += 1) {
      const batch = linkqRn.take(200);
      if (!batch.length) return;
      const cmdId = "lq-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
      const ok = this.dispatchCmd(conn, { command_id: cmdId, type: "COMMAND_TELEMETRY_LINK", payload: { events: batch } as Record<string, unknown>, ts: Date.now() }, null,
        (r) => { if (!r.ok) linkqRn.restore(batch); });
      if (!ok) { linkqRn.restore(batch); return; }
    }
  }
  private linkqTimer: ReturnType<typeof setInterval> | null = null;
  private startLinkqTick() {
    if (this.linkqTimer) return;
    this.linkqTimer = setInterval(() => {
      try { for (const c of this.conns.values()) { if (c.ws && c.ws.readyState === WebSocket.OPEN) { this.flushLinkq(c); if (linkqRn.pending() === 0) break; } } } catch { /* 尽力而为 */ }
    }, 30_000); // RN timer 为 number 无 unref（relay 侧同款拍；App 生命周期内常驻）
  }
  private enqueueHalfconn(type: string, payload: Record<string, unknown>, cmdId: string, sid: string | null, onAck: PendingCmd["onAck"], giveUp: string, sourceId?: string): boolean {
    if (this.halfconnQueue.length >= 8) return false; // 风暴闸：链路级故障多命令同挂不失控
    // halfconn R1（P1-②·双审）：队列项带 sourceId——无 sid 的源寻址命令（orgConfirm/
    // watchGrant/notificationAck 类）入队不丢源，drain 按源投递（原丢源=多源下恒路由
    // activeConn=误投他 relay，relay NACK 兜底不跨服但用户决议按失败收场）
    this.halfconnQueue.push({ type, payload, cmdId, sid, ...(onAck ? { onAck } : {}), ...(sourceId ? { sourceId } : {}), at: Date.now(), giveUp });
    setTimeout(() => this.drainHalfconn(), 8100); // 窗尽兜底收割（连接事件不来也要收口）
    return true;
  }

  private drainHalfconn() {
    if (!this.halfconnQueue.length) return;
    const now = Date.now();
    const keep: typeof this.halfconnQueue = [];
    for (const it of this.halfconnQueue) {
      // halfconn R1（P1-②·双审）：解析序 sidIndex → 队列 sourceId →（sid 与 sourceId
      // 皆空才许活动源兜底）。sid 在册但重同步后仍 miss=会话真删/源属他人——不回落
      // activeConn（#294 废弃路径：回落=把命令发给另一台服务器），留队至窗尽 giveUp
      // 如实报；sourceId 在场按源投递（B 类源回线即达本源）
      const conn =
        (it.sid ? this.sidIndex.get(it.sid) : undefined) ??
        (it.sourceId ? this.conns.get(it.sourceId) : undefined) ??
        (it.sid || it.sourceId ? undefined : this.activeConn());
      if (conn && conn.ws && conn.ws.readyState === WebSocket.OPEN && this.dispatchCmd(conn, { command_id: it.cmdId, type: it.type, payload: it.payload, ts: Date.now() }, it.sid, it.onAck)) continue; // 已发出：ACK 生命周期归 pendingCmds
      if (now - it.at >= 8000) {
        // halfconn R1（P2②·双审）：窗尽回调 onAck（结果语义契约——onAck 在场的错误由
        // 调用方回调接管展示，不叠全局 emit）；无 onAck 保持全局 lastErrorCmd
        if (it.onAck) it.onAck({ ok: false, err: it.giveUp });
        else this.emit({ lastErrorCmd: it.giveUp });
        continue;
      }
      keep.push(it);
    }
    this.halfconnQueue = keep;
  }

  // ---------- #26 M2 组织域动作（v3.1 矩阵式） ----------
  // 确认卡决议（✓/✗）：relay 单漏斗 orgAction（决议与执行分离），决议后
  // ORG_CONFIRM_UPDATED 瞬态帧回推收敛清单——不做本地乐观更新，双端同源权威
  orgConfirm(sourceId: string, confirmId: string, approve: boolean, onAck?: (r: { ok: boolean; err: string | null }) => void): boolean {
    // E2b：onAck 透传（E2b 判定门用）——ACK ok 才算成功，失败/超时经回调可见可重试
    return this.send("COMMAND_ORG_CONFIRM", { confirm_id: confirmId, approve }, sourceId, onAck);
  }

  // #17 第二批 雇员独立家开关（relay 三层合成的用户面写入口）：ack 带最新状态由
  // SETTINGS_UPDATED 广播统一收敛（覆盖式，不本地乐观更新）；失败（env 锁定/写盘
  // 失败）经 onDone 回传可读指引。relay 端幂等（command_id 去重）。
  // 断连兜底（审查 P3）：断开清场静默清 pendingCmds 不回调 onAck（契约「调用方自带
  // 兜底超时」），12s 到点仍无回执时按当下快照分流——SETTINGS_UPDATED 已先到收敛
  // 到目标态则按成功收口（防「连接中断」误报掩盖已生效），否则提示重连自动同步
  // #102 批 B 引擎登录引导命令面：start=幂等起登录 pane（ACK data=流程投影，非空
  // 直接喂 authFlow 开卡——AUTH_REQUIRED 事件后至增量更新 url）；verify=「我已完成
  // 登录」（结果走事件）；cancel=收卡。命令按活动源路由（engine 无 sid）。
  engineLogin(engine: string, action: "start" | "status" | "verify" | "cancel", onAck?: (r: { ok: boolean; err: string | null; data?: unknown }) => void): boolean {
    return this.send("COMMAND_ENGINE_LOGIN", { engine, action }, undefined, onAck ? (r) => onAck({ ok: r.ok, err: r.err, data: r.data }) : undefined);
  }

  // W2-7 主题偏好上报（borrow-wave2 §2 D4「主题配置全端生效」）：用户显式切换 →
  // COMMAND_SETTINGS_UPDATE{theme} → relay settings.json 落盘 + SETTINGS_UPDATED
  // 全扇出（本端/他端收敛模型与 empHomeSet 同款——不本地乐观，广播即真相；主题的
  // 本地即时生效由 theme-context 自理，本命令只管上报）。失败静默（弱一致非阻断面）。
  themeSet(theme: "dark" | "light"): boolean {
    return this.send("COMMAND_SETTINGS_UPDATE", { theme });
  }

  empHomeSet(enabled: boolean, onDone?: (r: { ok: boolean; err: string | null }) => void): boolean {    if (!onDone) return this.send("COMMAND_SETTINGS_UPDATE", { employee_home: enabled });
    let settled = false;
    const sent = this.send("COMMAND_SETTINGS_UPDATE", { employee_home: enabled }, undefined, (r) => {
      settled = true;
      onDone({ ok: r.ok, err: r.err });
    });
    if (!sent) return false;
    // ack 超时链（4s 重发 + 6s 收摊）最坏 10s 必回调 → settled；12s 仍 false 只有断连
    // 清场一种路径（clearPendingCmds 不调 onAck）
    setTimeout(() => {
      if (settled) return;
      settled = true;
      const cur = this.snap.empHome;
      if (cur && cur.employee_home === enabled) onDone({ ok: true, err: null });
      else onDone({ ok: false, err: "连接中断，未确认是否生效；重连后将自动同步最新状态" });
    }, 12_000);
    return true;
  }

  // 项目组详情：{ group, board, receipts }（编制/任务板/回执流数据源；板不随快照）
  orgDetail(
    sourceId: string,
    gid: string,
    onDone: (r: { group?: ProjectGroup; board?: ProjectBoard; receipts?: DispatchReceipt[]; pool?: RoutingPoolEntry[] } | null) => void,
  ): boolean {
    return this.send("COMMAND_PROJECT_DETAIL", { gid }, sourceId, (r) => {
      if (!r.ok) { onDone(null); return; }
      onDone((r.data as { group?: ProjectGroup; board?: ProjectBoard; receipts?: DispatchReceipt[]; pool?: RoutingPoolEntry[] } | undefined) ?? null);
    });
  }

  // M13-4ADD 未锚定板 delta 的重拉重锚定：COMMAND_PROJECT_DETAIL ack 回 board 全量
  // → 覆盖式消费+锚定（基线确立后继 delta 才可 merge）。in-flight 防抖：同 gid 重拉
  // 未回期间再收 drop 帧不重复发（send 的 ACK 机制保证回调恒达——成功/失败/超时收摊，
  // Set 必清理；send 立即失败（未连/排队满）时同步放行防抖位）。失败不锚定——后继
  // delta 继续丢弃+重拉，防抖挡频率，不自旋
  // boardfresh：最近在看板的（源,组）——AppState active 强刷的落点（TeamDetailPage 挂载记）
  lastBoard: { sourceId: string; gid: string } | null = null;
  private boardFreshLastAt = 0; // 三时机强刷 5s 节流（帧本身即新鲜，强刷兜底防抖）
  /** boardfresh 三时机强刷公开口：走既有 resyncBoard（COMMAND_PROJECT_DETAIL 拉取
   *  通道，in-flight 防抖内含）——禁新建旁路协议；离线/未连不空转 */
  refreshBoard(reason: string): void {
    const lb = this.lastBoard;
    if (!lb) return;
    const conn = this.conns.get(lb.sourceId);
    if (!conn || conn.state !== "online") return; // 在线才强刷（离线走重连 SNAPSHOT 链）
    const now = Date.now();
    if (now - this.boardFreshLastAt < 5000) return;
    this.boardFreshLastAt = now;
    this.resyncBoard(conn, lb.gid);
    console.log("[store] boardfresh 强刷：" + reason);
  }
  /** boardfresh：板龄戳读口（TeamDetailPage 板头行消费——store 私有 conn 的公开读） */
  boardFreshOf(sourceId: string, gid: string): number {
    return this.conns.get(sourceId)?.boardFreshAt.get(gid) ?? 0;
  }
  private resyncBoard(conn: SourceConn, gid: string) {
    if (conn.boardResync.has(gid)) return;
    conn.boardResync.add(gid);
    const release = () => { conn.boardResync.delete(gid); };
    const sent = this.orgDetail(conn.id, gid, (r) => {
      release();
      const b = r?.board;
      if (b && Array.isArray(b.entries)) {
        conn.boards.set(gid, b); // ack 全量 = 覆盖式消费（现状口径原样）
        conn.boardFreshAt.set(gid, Date.now()); // boardfresh：detail ack 落地记戳
        conn.anchoredBoards.add(gid); // 基线确立
      }
      // 失败/无板：不锚定——后继 delta 帧继续 drop+重拉（防抖挡频率）
    });
    if (!sent) release();
  }

  // ---------- #72 E 线 产物池（池 A 单源：/api/artifacts 只读 + /artifacts/<name> HTTP 直取） ----------

  // 池 HTTP 面地址与凭据：LAN 直连源 = cfg.wsUrl 的 http base + cfg.token；云升级源
  //（#95 云→LAN 握手后 channel=lan）= lanHint 的 http base + lanToken。云通道源无
  // LAN HTTP 面（云桥只做信令，无 /api/artifacts 静态服务）→ null（调用方定 no，
  // 与 web W 线「云源仅 LAN 源出节」同语义）。token 只在 store 内部使用，不进 UI
  private artPoolHttp(conn: SourceConn): { base: string; token: string } | null {
    if (!conn.cfg) return null;
    if (conn.channel !== "lan") return null;
    const upgraded = !!conn.lanToken && !!conn.lanHint;
    const base = httpBaseOf(upgraded ? `ws://${conn.lanHint}` : conn.cfg.wsUrl);
    const token = upgraded ? conn.lanToken : conn.cfg.token;
    return base && token ? { base, token } : null;
  }

  // 首连探测（SNAPSHOT 挂点，每 conn 一次）：fetch /api/artifacts 探测 + 顺带缓存首份
  // 清单（web W 线 probeArtPool 同构）。判定=HTTP 语义：200 且 ok===true → yes（清单
  // 入缓存）；404 → no（旧 relay 无此端点）；401 → no（凭据问题不当空池）；网络错/
  // 超时 → no。**判据=fetch 探测，禁 schema 版本**（端点早于 schema_version 首现，
  // 版本判据会误杀 09-14~09-27 窗口 relay——72W0 裁定勘误）。AbortSignal 8s 兜底
  private async probeArtPool(conn: SourceConn): Promise<void> {
    conn.artPoolProbing = true;
    try {
      const http = this.artPoolHttp(conn);
      if (!http) { conn.artPool = "no"; return; }
      const r = await fetch(artPoolListUrl(http.base, http.token), { signal: AbortSignal.timeout?.(8000) });
      if (!r.ok) { conn.artPool = "no"; return; } // 404=端点不存在 / 401=token 失效，同 no
      const j = (await r.json()) as { ok?: unknown; artifacts?: unknown };
      if (!j || j.ok !== true) { conn.artPool = "no"; return; }
      conn.artPoolData = artPoolItemsOf(j.artifacts);
      conn.artPool = "yes";
    } catch {
      conn.artPool = "no"; // 网络错/超时：池不可达，入口隐藏（降级=下线不灰置）
    } finally {
      conn.artPoolProbing = false;
      this.emit();
    }
  }

  // 进入池视图时重拉（web openArtPool「每次进入重拉保新鲜」同语义）：仅 yes 源可调。
  // 成功覆盖清单并 emit；失败 throw 由调用方（ArtPoolModal）显错误文案——门态不变
  //（探测已过，瞬时拉取失败不推翻入口可见性），404（列表后文件被清理）由池动作面
  // 单文件兜底
  async refreshArtPool(sourceId: string): Promise<ArtPoolItem[]> {
    const conn = this.conns.get(sourceId);
    if (!conn || conn.artPool !== "yes") throw new Error("产物池不可用");
    const http = this.artPoolHttp(conn);
    if (!http) throw new Error("产物池不可达（仅同网直连可用）");
    const r = await fetch(artPoolListUrl(http.base, http.token), { signal: AbortSignal.timeout?.(8000) });
    if (!r.ok) throw new Error(`拉取失败（HTTP ${r.status}）`);
    const j = (await r.json()) as { ok?: unknown; artifacts?: unknown };
    if (!j || j.ok !== true) throw new Error("拉取失败（响应格式异常）");
    conn.artPoolData = artPoolItemsOf(j.artifacts);
    this.emit();
    return conn.artPoolData;
  }

  // 池文件 HTTP 直取（web W 线池动作通道同款；/artifacts/<name> 静态服务）：
  // - 池条目是全局扫描相对名，不在会话账授权锚点内——不可走 ws 的
  //   COMMAND_ARTIFACT_FETCH（该通道校验 path 必须命中该会话 artifacts 账，防任意读），
  //   必须 HTTP 直取（LAN only，云通道源在 artPoolHttp 已挡）
  // - unknown 护栏（#28/#29 安全口径）：名字客户端先拒（poolNameOk 镜像 relay
  //   ARTIFACT_NAME_RE——防穿越段/反斜杠/深嵌套/隐藏文件），畸形名不发请求；
  //   404（列表后被清理）显错不假预览
  // - token 只在本方法内部拼 URL，不出 store 不进 UI
  async fetchPoolFile(sourceId: string, name: string): Promise<{ u8: Uint8Array; mime: string }> {
    const conn = this.conns.get(sourceId);
    if (!conn || conn.artPool !== "yes") throw new Error("产物池不可用");
    if (!poolNameOk(name)) throw new Error("文件名不合法");
    const http = this.artPoolHttp(conn);
    if (!http) throw new Error("产物池不可达（仅同网直连可用）");
    const r = await fetch(artPoolUrl(http.base, name, http.token), { signal: AbortSignal.timeout?.(15_000) });
    if (r.status === 404) throw new Error("文件已不存在（可能已被清理）"); // web W 线同文案
    if (!r.ok) throw new Error(`拉取失败（HTTP ${r.status}）`);
    const mime = (r.headers.get("content-type") || "").split(";")[0].trim();
    return { u8: new Uint8Array(await r.arrayBuffer()), mime };
  }

  // ---------- E3b 通知消费（R1c 面端侧接线） ----------
  // 通知 ACK（B0 冻结 action 词表 handled|dismissed）：乐观本地点亮 handled_at
  //（镜像 relay transitionNotification「只填空位」语义），不等帧；NOTIFICATIONS_UPDATED
  // 值替换帧到即对账（权威账整体覆盖，乐观账时间戳差异无视觉翻转）。失败/旧 relay
  // 命令拒（unsupported）→ 回滚乐观账 + onDone 报错，不重试风暴（沿用全局 ACK 纪律：
  // 4s 重发一次、6s 收摊回调一次，用户重试=重点按钮）。路由按持账源定位（key 是源域
  // 稳定键），跨源不串扰。
  // 协议缺口备案：dismissed_at 为 relay 侧 lifecycle 扩展字段，protocol.ts 冻结面
  // NotificationItem 暂无——本地对象按运行时形状带上（cast），帧到对账后以权威为准
  ackNotification(key: string, action: "handled" | "dismissed", onDone?: (r: { ok: boolean; err: string | null }) => void): boolean {
    let owner: SourceConn | null = null;
    let idx = -1;
    for (const c of this.conns.values()) {
      const i = (c.notifications ?? []).findIndex((n) => n.key === key);
      if (i >= 0) { owner = c; idx = i; break; }
    }
    const list = owner?.notifications ?? null;
    if (!owner || !list || idx < 0) {
      onDone?.({ ok: false, err: "通知不存在或已同步" });
      return false;
    }
    const prev = list[idx];
    const at = Date.now();
    const prevExtra = prev as NotificationItem & { dismissed_at?: number };
    // 只填空位（镜像 relay）：handled_at 已在/账已 resolved → 不做乐观突变（ACK 照发，
    // relay 幂等 ok）
    const optimistic = prev.resolved_at === undefined
      && (prev.handled_at === undefined || (action === "dismissed" && prevExtra.dismissed_at === undefined));
    let optimisticItem: NotificationItem | null = null;
    let settled = false;
    const rollback = (): void => {
      if (settled) return;
      settled = true;
      const cur = owner?.notifications;
      if (!cur || !optimisticItem) return;
      const i = cur.findIndex((n) => n.key === key);
      // 引用同一对象才回滚：期间若值替换帧已到（权威账覆盖），本地以帧为准不动
      if (i >= 0 && cur[i] === optimisticItem) {
        owner!.notifications = [...cur.slice(0, i), prev, ...cur.slice(i + 1)];
        this.emit({});
      }
    };
    if (optimistic) {
      optimisticItem = {
        ...prev,
        ...(action === "dismissed" ? { dismissed_at: prevExtra.dismissed_at ?? at } : {}),
        ...(prev.handled_at === undefined ? { handled_at: at } : {}),
      } as NotificationItem;
      owner.notifications = [...list.slice(0, idx), optimisticItem, ...list.slice(idx + 1)];
      this.emit({});
    }
    const sent = this.send("COMMAND_NOTIFICATION_ACK", { notification_key: key, action }, owner.id, (r) => {
      if (r.ok) { settled = true; onDone?.({ ok: true, err: null }); return; }
      rollback();
      onDone?.({ ok: false, err: r.err });
    });
    if (!sent) {
      rollback();
      onDone?.({ ok: false, err: this.snap.lastErrorCmd || "命令未发送" });
      return false;
    }
    return true;
  }

  // 回执超时：先重发一次同 id（幂等）；再超时才报失败。连接中途断开由 disconnect 清场
  private onCmdTimeout(conn: SourceConn, id: string) {
    const p = conn.pendingCmds.get(id);
    if (!p) return;
    if (p.tries === 0 && p.wire()) {
      p.tries = 1;
      p.timer = setTimeout(() => this.onCmdTimeout(conn, id), ACK_RETRY_TIMEOUT_MS);
      return;
    }
    conn.pendingCmds.delete(id);
    if (p.onAck) {
      // 结果语义命令：回调已接管反馈（ACK 失败路径同口径，见 onMessage），不叠全局 toast
      try { p.onAck({ ok: false, err: "服务器未确认，可能未送达" }); } catch {}
      return;
    }
    this.emit({ lastErrorCmd: `${CMD_LABEL[p.type] ?? "命令"}重发后仍未确认，可能未送达` });
  }

  clearCmdError() {
    if (this.snap.lastErrorCmd) this.emit({ lastErrorCmd: null });
  }

  // 完整句错误直显（#207）：界面层主动报错复用 App 全局 toast 通道
  //（文案已是完整句，App 渲染端不套「命令失败:」前缀）
  notifyCmdError(msg: string) {
    this.emit({ lastErrorCmd: msg });
  }

  // #207 删除前置检查：会话数据存在源机器上，源离线时 COMMAND_DELETE 必然
  // 送不达——旧版照走乐观删除舞步（隐藏 4s + 提交后 3s 兜底），到期卡片静默
  // 回归，用户感知为「删除后十几秒复活」（实发场景：删除关机的公司电脑上的
  // 历史会话）。改为滑删当下拦截并点名源，不进舞步。返回 null=源可达可删；
  // 否则返回完整句提示（toast 直显）。路由未知（快照重建瞬间等）返回 null，
  // 交给 send 既有的「会话不存在/未连接」分支兜底
  deleteBlockReason(sid: string): string | null {
    const conn = this.sidIndex.get(sid);
    if (!conn) return null;
    if (conn.state === "online" && conn.ws && conn.ws.readyState === WebSocket.OPEN) return null;
    return `「${conn.name}」离线中，该设备开机联网后才能删除`;
  }

  // 快照恢复未读汇报（#254）：瞬态 TASK_DONE 在断线/进程被杀期间丢失，relay 把最近
  // 汇报随会话状态下发；仅恢复 2h 内、未入过队、未被用户清除过的（防重启翻旧账）
  private recoverTaskDone(list: SessionState[]): void {
    const now = Date.now();
    let changed = false;
    for (const s of list) {
      const td = s.last_task_done;
      if (!td || !Array.isArray(td.done) || td.done.length === 0) continue;
      if (typeof td.ts !== "number" || now - td.ts > 2 * 3600_000) continue;
      if (td.ts <= (this.reportedTaskTs.get(s.session_id) ?? 0)) continue;
      if (td.ts <= (this.taskSeen[s.session_id] ?? 0)) continue;
      this.reportedTaskTs.set(s.session_id, td.ts);
      this.taskDoneQueue = [
        ...this.taskDoneQueue,
        {
          id: ++this.taskDoneSeq,
          sid: s.session_id,
          title: s.title || s.action_summary || "会话",
          done: td.done.slice(0, 10),
          remaining: typeof td.remaining_count === "number" ? td.remaining_count : 0,
          ts: td.ts,
          viewed: td.ts <= (this.taskViewed[s.session_id] ?? 0),
        },
      ].slice(-8);
      changed = true;
    }
    if (changed) this.emit({ taskDoneQueue: this.taskDoneQueue });
  }

  // 点开悬浮按钮 = 已读：计数清零，报告留在卡里直到清除/查看会话。
  // viewed 落水位持久化：进程重启后 SNAPSHOT 恢复不再把已看过的项重新计未读
  markTaskDoneViewed() {
    if (!this.taskDoneQueue.some((r) => !r.viewed)) return;
    this.taskDoneQueue = this.taskDoneQueue.map((r) => {
      if (!r.viewed && (this.taskViewed[r.sid] ?? 0) < r.ts) this.taskViewed[r.sid] = r.ts;
      return { ...r, viewed: true };
    });
    this.taskViewed = this.pruneWatermark(this.taskViewed);
    void AsyncStorage.setItem("ccr_task_viewed", JSON.stringify(this.taskViewed));
    this.emit({ taskDoneQueue: this.taskDoneQueue });
  }

  // 清除汇报并落"已清除"水位。带 sid 时只清该会话的报告（查看会话跳转用，
  // 其他会话的未读汇报保留），不带 sid 清全部（清除按钮）
  clearTaskDone(sid?: string) {
    const out = sid ? this.taskDoneQueue.filter((r) => r.sid === sid) : this.taskDoneQueue;
    if (!out.length) return;
    for (const r of out) {
      if ((this.taskSeen[r.sid] ?? 0) < r.ts) this.taskSeen[r.sid] = r.ts;
    }
    this.taskDoneQueue = sid ? this.taskDoneQueue.filter((r) => r.sid !== sid) : [];
    this.taskSeen = this.pruneWatermark(this.taskSeen);
    void AsyncStorage.setItem("ccr_task_seen", JSON.stringify(this.taskSeen));
    this.emit({ taskDoneQueue: this.taskDoneQueue });
  }

  // 水位表裁剪：按 ts 留最新 60 条防无限增长（被挤出的旧水位仅在 2h 恢复窗口内
  // 有理论复活风险，会话数超 60 且近期全有汇报时才可能触发）
  private pruneWatermark(m: Record<string, number>): Record<string, number> {
    const entries = Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 60);
    return Object.fromEntries(entries);
  }

  // #306 待确认已读：调用方把当前已读指纹集合（U+0001 分隔）拼好传入——逐条 ✕
  // 与"全部已读"都走这里；条目数据变化后指纹不匹配自动重现
  dismissConfirm(key: string) {
    if (this.snap.confirmDismissedKey === key) return;
    this.emit({ confirmDismissedKey: key });
  }
}

export const store = new RelayStore();

// 单源模式连接文案（conn.state → connText，逐字保持旧版语义；unpaired 新增）

// 弃用旧 socket 统一走这里（#291 泄漏根因）：RN Android 原生侧只把已完成 onOpen 的
// socket 登记进连接表，CONNECTING 期调 close() 是静默 no-op——握手照样完成，旧连接
// 开门后无人再关，表现为切源后双连接并存、旧连接持续收事件。除立即 close 外，
// 摘掉全部 handlers，并留一个「晚开门就补刀」的 onopen 哨兵（届时已在原生表内，close 生效）
function killWs(ws: WebSocket | null | undefined) {
  if (!ws) return;
  try {
    ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null;
  } catch {}
  try {
    ws.close();
  } catch {}
  ws.onopen = () => {
    try {
      ws.close();
    } catch {}
  };
}

function sameCloud(a: CloudConfig | null, b: CloudConfig | null): boolean {
  return (
    a === b ||
    (!!a && !!b && a.url === b.url && a.token === b.token && a.relayDev === b.relayDev && a.relayPubkey === b.relayPubkey)
  );
}

// #17 第二批 settings 帧归一化（SNAPSHOT.settings / SETTINGS_UPDATED / ack.data 共用）：
// employee_home 布尔 + source 三态才采信并归一 value，否则 null（调用方按需隐藏/忽略）。
// 两条路径同一把尺——未来 relay 若加新 source 值，设置行统一隐藏而非一条路径折叠成
// 可编辑形态（审查 P3）
function parseEmpHome(st: unknown): EmployeeHomeSettings | null {
  if (!st || typeof st !== "object") return null;
  const s = st as Record<string, unknown>;
  if (typeof s.employee_home !== "boolean") return null;
  if (s.source !== "env" && s.source !== "file" && s.source !== "default") return null;
  // W2-7：theme 白名单收窄（dark/light 之外含缺键 = null 未表态——端上本地默认）
  return { employee_home: s.employee_home, value: typeof s.value === "string" ? s.value : null, source: s.source, theme: s.theme === "dark" || s.theme === "light" ? s.theme : null };
}

// ---------- 云桥设备身份（0.7 批 1 件 3：互踢残留根治） ----------
// 旧口径：所有云条目回落同一 devId(本机公钥,"ph")——聚合模式多条云连接并发时在
// 桥上同 dev 相互顶替（cloud-bridge router 一设备一连接，新连接 close(4000) 顶掉
// 旧的），被踢方退避重连再顶回，互踢死循环（设计文档 §2.2）。同 relay 重复条目
// 已由 #401b mergeByIdentity 在加载/快照/探测三处归并；本修复消除跨 relay 残留：
// dev 按（本机公钥, relayDev）二元派生——每台 relay 一条独立桥身份，并发连接互
// 不顶替，互踢失去前提。
//
// relay 侧兼容性（零 relay 改动的前提，cloud-client.ts「双身份兼容」2026-09-16
// #105）：peers 按连接上报 dev 查不到时，逐 peer 公钥试解 hello 密文，解得开即认
// 并把新 dev 登记为别名——本机密钥未换，存量条目换 dev 首连自动完成登记，无需
// 重新配对。边界：relay < #105 的旧版会把未知 dev 拒为未配对——多源云用户在该
// 版本本就被互踢锁死（无回归面），单源旧版用户不在 0.7 支持面（legacy/v0.6）。
//
// 哈希：SHA-512（nacl.hash 纯 JS，node 测试直跑可用，不经 expo-crypto 原生层）
// 前 8 字节 hex——与 devId 同长度口径；输入全 ASCII（base64 公钥 + "|" + rl- hex），
// 按字节直编无需 UTF-8 层。桥侧 dev ≤64 字符约束（MAX_DEV）内。
function devHash16(s: string): string {
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i) & 0xff;
  return [...nacl.hash(bytes).slice(0, 8)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// 云条目的桥上设备身份：ph-<hash(本机公钥|relayDev) 前 16 hex>。确定性纯函数
//（同设备同 relay 恒同值），无需持久化；relayDev 是 relay 全局唯一身份即条目的
// 规范化目标——同 relay 条目（#401b 已归并为一条）恒得同 dev，跨 relay 必不同，
// 不同设备对同一 relay 也必不同（公钥入串）
export function cloudDevFor(relayDev: string, publicKeyB64: string): string {
  return "ph-" + devHash16(publicKeyB64 + "|" + relayDev);
}

// 连接时取用身份：条目已显式登记（配对落库 stamp）优先，否则按上式派生。
// 显式 dev 为空串/缺失一律走派生（旧数据兼容）
export function resolveCloudDev(cloud: CloudConfig | null | undefined, publicKeyB64: string): string {
  return cloud?.dev || cloudDevFor(cloud?.relayDev ?? "", publicKeyB64);
}

// ---------- 服务器条目归并（#398 同目标写法归并 + #401 补强同源身份归并） ----------

// wsUrl → LAN 目标（host 归一化：localhost / ::1 / [::1] 与 127.0.0.1 视为同一回环；
// 端口缺省按协议补齐，ws://x 与 ws://x:80 等价）。解析失败返回 null（不可比）
function lanTargetOf(wsUrl: string): { host: string; port: string } | null {
  try {
    const u = new URL(wsUrl);
    const host =
      u.hostname === "localhost" || u.hostname === "::1" || u.hostname === "[::1]"
        ? "127.0.0.1"
        : u.hostname;
    return { host, port: u.port || (u.protocol === "wss:" ? "443" : "80") };
  } catch {
    return null;
  }
}

// 条目的 relay 身份：云桥配对 id 优先（配对即证明），LAN 直连标记（SNAPSHOT
// relay_dev 学到，见 ServerEntry.relayDev 注释）次之。两者同源同值——relay 设备
// id 全局唯一，等价即可断定同一台 relay（跨 LAN/云桥双条目合并的密码学依据）
export function identityOf(e: ServerEntry): string | null {
  return e.cloud?.relayDev || e.relayDev || null;
}

// 内网直连地址（身份探测/归并取 LAN 写法用）：RFC1918 + 回环 + localhost
export function isLanUrl(wsUrl: string): boolean {
  return /^wss?:\/\/(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|localhost)/i.test(wsUrl);
}

// 直连路径补全（W-LANFIX 1016）：relay upgrade 只认 pathname=/ws（ws-server 拒
// path=/），裸 host 条目（手输 192.168.x.x:8787 → ws://host:port 无路径）拼上
// ?token 后 path=/ 必被拒——手机每 5s 重连死循环（生产实锤：换 IP 后新条目）。
// 路径空或 / → 补 /ws（query/hash 保留）；已有实质路径（/ws、桥路径）原样；
// 非 ws(s) 形态原样返回（不添乱）。写入端（SetupScreen/归并吸收）与消费端
// （probeLan/probeLanIdentity）共用此单口
export function withWsPath(wsUrl: string): string {
  const m = /^(wss?:\/\/[^/?#]+)(\/[^?#]*)?(\?.*)?(#.*)?$/.exec(wsUrl);
  if (!m) return wsUrl;
  const path = m[2];
  if (path && path !== "/") return wsUrl;
  return m[1] + "/ws" + (m[3] || "") + (m[4] || "");
}

// 两个条目是否指向同一台服务器（名称不参与——同机改名/换写法仍算重复）：
// - 双方身份已知（云桥配对或 LAN 标记）→ relay 设备 id 相同即同源（最强证据）
// - 否则按 LAN 口径：wsUrl 的 host+port 相同（回环三写法归一后比较）
// - 一方只有 LAN、另一方只有云桥：无法证明同一台机器，不算等价（宁漏勿误删；
//   LAN 条目连上/被探测拿到标记后，connectServer/启动清理即能并掉）
function sameTargetEntry(a: ServerEntry, b: ServerEntry): boolean {
  const rdA = identityOf(a);
  const rdB = identityOf(b);
  if (rdA && rdB) return rdA === rdB;
  const la = lanTargetOf(a.wsUrl);
  const lb = lanTargetOf(b.wsUrl);
  return !!la && !!lb && la.host === lb.host && la.port === lb.port;
}

// 同源身份归并（规则化，无论条目何时产生；加载/快照/探测三处执行）：identityOf
// 相同的条目合一。幸存者优先级 = preferId 命中（在线方，保连接/会话连续）> 已配对
// 云桥者 > 组内先出现。字段合成：wsUrl/token 取 LAN 直连写法（同一 WiFi 下走 LAN 低延迟，
// 跨网落云通道——桥地址条目的 wsUrl 本探不了 LAN）；cloud 取幸存者优先的组内
// 首个非空；幸存者名是自动 host 名而组内另有具名时取具名。remap 记录被并条目
// id → 幸存者 id；无归并时原样返回同一引用（调用方据此跳过落盘）
// 导出仅测试用途（scripts/test-401c-clouddev.ts 回归断言）；生产调用走三处内联
export function mergeByIdentity(list: ServerEntry[], preferId?: string | null): { list: ServerEntry[]; remap: Map<string, string> } {
  const remap = new Map<string, string>();
  const survivorOf = new Map<string, ServerEntry>();
  const dropped = new Set<string>();
  const groups = new Map<string, ServerEntry[]>();
  for (const e of list) {
    const id = identityOf(e);
    if (!id) continue;
    const g = groups.get(id);
    if (g) g.push(e);
    else groups.set(id, [e]);
  }
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const prefer =
      (preferId ? g.find((e) => e.id === preferId) : undefined) ??
      g.find((e) => !!e.cloud) ??
      g[0];
    const lanSrc = isLanUrl(prefer.wsUrl) ? prefer : g.find((e) => isLanUrl(e.wsUrl)) ?? prefer;
    const cloud = prefer.cloud ?? g.find((e) => e.cloud)?.cloud ?? null;
    const autoNamed = !prefer.name || prefer.name === hostOf(prefer.wsUrl);
    const named = autoNamed ? g.find((e) => e.name && e.name !== hostOf(e.wsUrl)) : undefined;
    survivorOf.set(prefer.id, {
      ...prefer,
      name: named?.name ?? prefer.name,
      wsUrl: lanSrc.wsUrl,
      token: lanSrc.token,
      cloud,
      relayDev: identityOf(prefer),
    });
    for (const e of g) {
      if (e.id === prefer.id) continue;
      dropped.add(e.id);
      remap.set(e.id, prefer.id);
    }
  }
  if (!dropped.size) return { list, remap };
  const out: ServerEntry[] = [];
  for (const e of list) {
    if (dropped.has(e.id)) continue;
    out.push(survivorOf.get(e.id) ?? e);
  }
  return { list: out, remap };
}

// 启动归并清理：同目标重复条目只保留先出现的（列表序稳定），后出现的 token/cloud
// 补进幸存者（幸存者已有值不覆盖）后丢弃。remap 记录被并条目 id → 幸存者 id，
// 供调用方修正 ccr_active 指针；无重复时原样返回同一引用（调用方据此跳过落盘）
// 导出仅测试用途（同上）
export function dedupeServers(list: ServerEntry[]): { list: ServerEntry[]; remap: Map<string, string> } {
  const out: ServerEntry[] = [];
  const remap = new Map<string, string>();
  for (const e of list) {
    const hit = out.find((x) => sameTargetEntry(x, e));
    if (!hit) {
      out.push(e);
      continue;
    }
    remap.set(e.id, hit.id);
    if (!hit.token) hit.token = e.token;
    if (!hit.cloud) hit.cloud = e.cloud ?? null;
  }
  return { list: out.length === list.length ? list : out, remap };
}

// ws://192.168.0.105:8787/ws -> 192.168.0.105
function hostOf(wsUrl: string): string {
  try {
    return new URL(wsUrl).host;
  } catch {
    return wsUrl;
  }
}

export function useRelay(): Snapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
