import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync, rmSync, type Dirent } from "node:fs";
import { join, dirname, sep } from "node:path";
import { homedir, networkInterfaces } from "node:os";
import { detectLanIp } from "./lan-ip.js";
import { bootMark, bootDone } from "./boot-time.js"; // W-BOOTFAST：listen 打点+boot 分解汇总
import { permissionCapabilitiesSummary, permissionPolicyEnabled } from "./permission-policy.js";
import { engineCatalogSummary } from "./engine-catalog.js";
import { startEngineInstall, getEngineInstall } from "./engine-install.js"; // W-ENGDIST-A：/api/engine-install 两路由
import { listArtifacts, serveArtifact, validateDeliverablePath } from "./artifacts.js";
import { recallResolve } from "./recall.js"; // chainrecall MVP：只读链式召回（/api/recall）
import {
  serveAcceptancePage,
  loadAcceptance,
  saveResult,
  rateLimited,
  ACCEPTANCE_ID_RE,
  listAcceptances,
  applyCloudSubmits,
  type Acceptance,
  type CloudSubmit,
} from "./acceptance.js";
import { listDesignDocs, resolveDesignFile } from "./design-docs.js";
import { listDevices, touchDevice } from "./devices.js"; // conn-page-v2 件③：连接设备台账（relay_devices 数据源）
// CONNV4C1（t-49e6102c 模块三）：桥侧设备管理命令面——trust 同库同 StoragePort
// （device_admin_state=同域轻表，schema v12；trust=信任生命周期重语义，两者解耦见
// device-admin.ts 文件头），list 混源台账 + kick/ignore/unignore 三写动作
import { getDeviceTrust, listDeviceTrust, revokeDevice, trustStore, unRevokeDevice } from "./device-trust.js";
import { clearAdminMarks, KICK_COOLDOWN_MS, listAdminState, setCooldown, setIgnored } from "./device-admin.js";
import { LanPeersHub } from "./lan-peers.js"; // CONNV4 批D：LAN 邻居发现+同意流（三端点数据面；opts.lanPeers 注入）
import { listModels } from "./models.js";
// #26 M2 组织项目组：快照字段同源（索引 + 待决确认单）
import { listBoards, listGroups, listPendingConfirms, loadBoard } from "./projects.js";
import { getWakeupService, armWakeupFromHttp } from "./wakeup-api.js"; // T1 条件唤醒（DEV-43）：/api/wakeup 规则表 CRUD 口
import { appendDispatch, readDispatchLog, orgDir } from "./org.js"; // W-CMDIMPL T1-STAGE：阶段事件入台账（orgDir：F6 体检扫描面）
import { runFirstbootCheck } from "./firstboot-check.js"; // F6 首启自检（DEV-115）：/api/firstboot-check 数据源（只读扫描）
import { projectBoard } from "./board-projection.js"; // W-BOARDV2：看板读时投影（/api/board-projection 数据源）
import { subFanTarget } from "./subfanout.js"; // W-SUBFANOUT：订阅直通判定单点（架构升级期一①）
import { harvestCheck } from "./harvest.js";
import { reviewSeatSnapshotPayload } from "./review-seat.js"; // W-REVIEWSEAT：SNAPSHOT.review_seat 数据源 // W-CMDIMPL ①：收割机器闸
import { ReleaseModule } from "./release.js"; // W-CMDIMPL ③：发版编排
import { listExperience } from "./experience.js"; // W-EXPP2：SNAPSHOT.experience 锚定帧数据源
import { listRules } from "./team-rules.js"; // W-RULES2：SNAPSHOT.rules 锚定帧数据源
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { REPLAY_FAST_MAX, type EventBus } from "./event-bus.js";
import type { SessionManager } from "./session-manager.js";
import { workerConcurrencyCap } from "./session-manager.js"; // W-RATELIMIT429：/api/state 全局帽
import { SNAPSHOT_LOGS_LAN } from "./session-manager.js"; // W-INJECT④：LAN 快照宽窗（云端 CF 安全默认不动）
import type { RelayConfig } from "./config.js";
import { Bridge, parseGateTools } from "./bridge.js";
import { SNAPSHOT_SCHEMA_VERSION, type BridgeEvent, type Command, type CommandAckPayload, type Envelope } from "./types.js";

/** W-SRC2 #134：SNAPSHOT 会话自报 relay_source（本 relay 显示名；空名=零注入原样）。
 * per-session 打标根修——聚合端（web/expo）此前靠客户端三处补丁拼标，存量卡漏标
 * =用户两报根因；relay 侧单点下发后端上守卫（`|| srcTag` / `if (!s.relay_source)`）
 * 自动让位自带字段，旧端零改兼容 */
function withRelaySource(sessions: ReturnType<SessionManager["snapshot"]>, relayName: string | undefined): ReturnType<SessionManager["snapshot"]> {
  if (!relayName) return sessions;
  return sessions.map((s) => ({ ...s, relay_source: s.relay_source ?? relayName }));
}

/** 板摘要 FNV-1a 32 位核（boardfresh 双端对账公式锚——web team-domain/RN store 同式）：
 *  rev = fnv1a(entries.map(`${id}:${status}`).sort().join("|"))；有序防抖动，O(n) 单遍。 */
export function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** boardfresh（1104 用户令·板面说谎第三现·治本）：板内容摘要帧——resume 快路径
 *  （last_seq 在缓冲内→跳过 SNAPSHOT）补发 SESSIONS_RECONCILE 但 BOARD_UPDATED 是
 *  瞬态帧不进缓冲，断连窗口内的板变更（尤其 harvest 文件直写兜底路零帧场景）端上
 *  永远补不到（公司端板冻死 11:30 两小时实锤）。摘要=per-gid {n, rev}（KB 级载荷，
 *  与 detail ack 同源 loadBoard（viaReadMode 投影——R1-F3：sqlite 档不分叉），
 *  亦不受 SNAPSHOT 板全量守卫限）；端上对账失配即发
 *  COMMAND_PROJECT_DETAIL 重拉（既有通道）。seq:0 瞬态同 SESSIONS_RECONCILE 语义：
 *  不进缓冲、每次 resume 现算现发、天然幂等。LAN 快路径与云桥 resumePhone/resumeWan
 *  三出口共用。 */
export function buildBoardsDigest(): { seq: number; type: string; payload: { boards: Array<{ gid: string; n: number; rev: number }> } } | null {
  const out: Array<{ gid: string; n: number; rev: number }> = [];
  for (const g of listGroups()) {
    // boardfresh R1-F3（B 审）：与 detail ack 同源 loadBoard()——viaReadMode 投影
    //（sqlite 档 boardTaskEntriesFromDb）——原 loadBoardFile 直读 JSON 在 sqlite 档
    // 与 ack 投影形状分叉 → rev 恒假失配 → 每轮 resume 永久重拉（对账自喂养）
    const b = loadBoard(g.id);
    if (!b || !Array.isArray(b.entries)) continue;
    out.push({ gid: g.id, n: b.entries.length, rev: fnv1a(b.entries.map((e) => `${e.id}:${e.status ?? ""}`).sort().join("|")) });
  }
  return out.length ? { seq: 0, type: "BOARDS_DIGEST", payload: { boards: out } } : null;
}

/** #265 增量续传对账帧（瞬态）：last_seq 快路径只补漏事件，不建「哪些会话还活着」
 * 的权威清单——relay 侧已消失且无 SESSION_DELETED 事件的会话（重启历史回放未复活/
 * 外部 GC）在客户端增量态永久滞留（1026 用户 16 张死卡根因，PM 实测快照 12 活、
 * 16 死 sid 零命中）。replay 后补发在线会话 id 全集，端上集合外会话就地清卡。
 * seq:0 瞬态（PAIR_REQUEST 同语义）：不进缓冲、不落 ndjson、不补发——每次重连
 * 现算重发，天然幂等；session_ids 与 SNAPSHOT.sessions 同源（snapshot() 收口，
 * 含 no-leader 锚卡过滤）。LAN ws-server 与云桥 resumePhone/resumeWan 三出口共用 */
export function buildSessionsReconcile(mgr: SessionManager, relayName: string | undefined): Envelope {
  return {
    seq: 0,
    session_id: "",
    ts: Date.now(),
    type: "SESSIONS_RECONCILE",
    payload: {
      session_ids: mgr.snapshot().map((s) => s.session_id),
      relay_source: relayName ?? "",
    },
  };
}

import { ingestLinkEvents, linkPhoneSummary, linkSummary } from "./link-quality.js"; // [R1] 补报单口（校验+指纹去重；调试 HTTP 口与帧命令共用）；B3 phone 专面

function localIps(): Set<string> {
  const out = new Set<string>();
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) if (ni.family === "IPv4") out.add(ni.address);
  }
  return out;
}

// 浏览器 CORS 可信域白名单：网页控制台部署域。cc-deck.humumu.online 为新域（#411 根修）——
// 旧白名单只认 cc.humumu.online，网页开在新域时跨源读本机 /local-info、/api/pair-code
// 响应被浏览器静默拦截，「本机领码」必失败。新增部署域只需在此追加。
const TRUSTED_WEB_ORIGINS: readonly string[] = ["https://cc.humumu.online", "https://cc-deck.humumu.online"];

// #448 插件可选能力配置：~/.cc-deck/config.json 五键（guard-stop/guard-context hooks 与
// /api/plugin-config 端点共用）。P71 起读写落 src/plugin-config.ts 独立件（值守判定面
// session-manager 要读 duty 总闸，不许反向依赖 ws-server HTTP 面）；此处 re-export
// readPluginConfig 保 cloud-client 既有 import 不破，PLUGIN_CFG_KEYS/pluginConfigPath
// 本文件 /api/plugin-config 写面自用。
// #71 第五键 duty：值守总闸（019 §6.5 拍板），缺省 true 显式 false 才关（kill-switch）。
import { PLUGIN_CFG_KEYS, pluginConfigPath, readPluginConfig, readQuotaThresholds } from "./plugin-config.js";
export { readPluginConfig } from "./plugin-config.js";
// DEV-39：/health storage 段（清单4/arch R-3 降级可见性）+ abi 段（清单3/arch R-7
// 档位自比对）——两段定义见各自模块头注。
import { storageStatus } from "./storage/status.js";
import { buildRuntimeMatch } from "./build-info.js";

// #138 回填通知（LAN 直提与 #175 云回流共用）：按出单时盖进记录的 cwd 归因到会话，
// 推一条 system 行——「3✓ 1✗ 2未测」式摘要消掉人肉对账。归因不到（旧单没盖
// cwd / 会话已收摊）= 静默，不影响提交；通知异常也不影响调用方。
function notifyAcceptanceRefill(acc: Acceptance, rows: unknown, mgr: SessionManager): void {
  try {
    const cwd = (acc as { cwd?: unknown }).cwd;
    if (typeof cwd !== "string" || !cwd) return;
    const sid = mgr.matchSessionByCwd(cwd);
    if (!sid) return;
    const rs = Array.isArray(rows) ? (rows as { verdict?: unknown }[]) : [];
    const p = rs.filter((r) => r && r.verdict === "pass").length;
    const f = rs.filter((r) => r && r.verdict === "fail").length;
    const u = rs.length - p - f;
    const t = acc.title.length > 40 ? acc.title.slice(0, 40) + "…" : acc.title;
    mgr.pushExternalLog(sid, "system", `验收单已回填：《${t}》 ${p}✓ ${f}✗ ${u}未测`);
  } catch { /* 通知失败不影响提交/回流 */ }
}

// L-1029-4 拉回失败三分类：401/403=auth（token 两端不一致）；fetch 异常（超时/
// DNS/连接拒绝）=network；其余非 2xx=http（Worker/KV 侧异常）。分类意义：401 与
// 网络失败此前同走 catch 静默 continue，断流无人知——分类后才能给出对症建议动作
export type RefluxFailureKind = "auth" | "network" | "http";
export function classifyRefluxFailure(err: unknown, status: number | null): RefluxFailureKind {
  if (status !== null) return status === 401 || status === 403 ? "auth" : "http";
  return err !== null ? "network" : "http"; // throw 必有 err；status null 且无 err 视为响应异常归 http
}

// 连续失败追踪（纯逻辑，导出供单测）：同类连击计数，达到阈值（3 次）边沿触发一次
// 告警；成功清零。alertEpoch 每次「达到阈值」自增——恢复自清（resolve）后同 kind
// 再故障拿到新 epoch=新通知 key，绕开「已 resolved 的账同 key 重放不复活」的
// upsert 防重语义（每故障期一条新告警，旧账由通知上限收割）
export const REFLUX_ALERT_THRESHOLD = 3;
export class RefluxFailureTracker {
  private kind: RefluxFailureKind | null = null;
  private count = 0;
  epoch = 0;
  /** 记一次失败；返回 {alert}=本次达到告警阈值（边沿一次），{epoch}=该故障期号 */
  recordFailure(kind: RefluxFailureKind): { alert: boolean; epoch: number } {
    if (kind !== this.kind) { this.kind = kind; this.count = 0; }
    this.count += 1;
    if (this.count === REFLUX_ALERT_THRESHOLD) this.epoch += 1;
    return { alert: this.count === REFLUX_ALERT_THRESHOLD, epoch: Math.max(1, this.epoch) };
  }
  /** 成功边沿：清计数；返回告警态标记（≥阈值过）+ 清零前故障类，供恢复自清配对
   * （epoch 已入通知 key，kind 一并回传给 resolve 侧做语义完整性校验） */
  recordSuccess(): { wasAlarming: boolean; epoch: number; kind: RefluxFailureKind | null } {
    const wasAlarming = this.count >= REFLUX_ALERT_THRESHOLD;
    const epoch = this.epoch;
    const kind = this.kind; // 清零前留影（wasAlarming=true 时必有值：count≥3 必经 recordFailure）
    this.kind = null; this.count = 0;
    return { wasAlarming, epoch, kind };
  }
  get snapshot(): { kind: RefluxFailureKind | null; count: number } {
    return { kind: this.kind, count: this.count };
  }
}

// 告警正文（类名 + 对症建议动作，面板可见可行动）
export const REFLUX_KIND_ADVICE: Record<RefluxFailureKind, string> = {
  auth: "鉴权 401/403：云桥 token 两端不一致。重设：openssl rand -hex 16 生成新值 → wrangler secret put CLOUD_TOKEN → 写入 relay data/cloud-token 文件 → 重启 relay（三级回退 env→文件→默认）",
  network: "网络失败：本机到 cc.humumu.online 不可达（超时/DNS/代理），恢复后自动清警",
  http: "非预期 HTTP 状态：查 Worker 部署与 KV 绑定（deployments list / kv key list）",
};


// 待填卡要等重连才消失（用户实测：桌面填完手机卡滞留、点开已收摊的单）。提交/回流/
// 登记后 emitTransient 全量汇总——LAN 直播（ws-server 总线订阅）+ 云桥 onEnv 转发
// 两路同达，旧端未知类型自然跳过；seq:0 不落 ndjson，断线端由重连 SNAPSHOT 兜底。
function emitAcceptancesUpdated(bus: EventBus): void {
  bus.emitTransient("ACCEPTANCES_UPDATED", { acceptances: listAcceptances() });
}

// #175 验收单云通道回流：公司网浏览器打不开家庭 LAN，提交走 CF Worker
// （POST /view/acceptance-<id>.results.json → KV 数组 append）。这里每 60s 对
// 未完成单子拉云端结果、签名去重后落盘（applyCloudSubmits），有新增即推 #138 通知
//（按最后一条算摘要，多条新增不刷屏）。云端无提交/网络失败静默下次再试；单子
// 全部判完（done）即不再拉。启动延迟 20s 让云桥/收养广播先落地。
export function startAcceptanceCloudPoll(cfg: RelayConfig, mgr: SessionManager, bus: EventBus): void {
  let base = "";
  try {
    base = `https://${new URL(cfg.cloudUrl).host}`;
  } catch {
    return; // 云桥未配置（cloudUrl 空/非法）——云通道回流不启用
  }
  // #184 tick 签名对账：云回流落盘、新出单登记、删单都会改变 listAcceptances() 汇总，
  // 与上一拍不同即广播——在线端 ≤60s 内收到新态（LAN 提交另有 POST 落盘后的即时广播）
  let lastSig = JSON.stringify(listAcceptances());
  // L-1029-4 失败分流告警：拍级聚合（一拍内未完成单全失败取最高优先类记一次，
  // 任一单拉回成功即记成功拍）——results 读面同 token 同端点，一张 401 张张 401；
  // 连续 3 拍同类失败→告警（面板可见），恢复拍自动清警。auth>http>network 取类：
  // 401 是最可行动的（重设 token 即愈），同拍并见时优先报它
  const reflux = new RefluxFailureTracker();
  const tick = async (): Promise<void> => {
    let failKind: RefluxFailureKind | null = null;
    let failStatus: number | null = null;
    let anyOk = false;
    for (const s of listAcceptances()) {
      if (s.done) continue;
      let submits: CloudSubmit[] | null = null;
      let threw = false;
      let status: number | null = null;
      try {
        // #28 results 读面收紧：提交数组含全部勾选+备注，不该让任何拿到 id 的互联网
        // 读走——GET 携云桥 token（与 /cloud WS 同源密钥）。旧 Worker 忽略未知 header，
        // 新 Worker 验它——**必须新版 relay 先发、新 Worker 后发**，反序回流 401 断流
        const r = await fetch(`${base}/view/acceptance-${s.id}.results.json`, {
          headers: { authorization: `Bearer ${cfg.cloudToken}` },
          signal: AbortSignal.timeout(10_000),
        });
        status = r.status;
        if (r.ok) submits = (await r.json()) as CloudSubmit[];
      } catch {
        threw = true; // L-1029-4：网络失败不再静默——分类记账（见拍尾聚合）
      }
      // 拍级聚合（auth > http > network 优先级覆盖）：任一单 2xx 且解析出数组=成功拍
      if (Array.isArray(submits)) {
        anyOk = true;
      } else {
        const kind = threw ? "network" : classifyRefluxFailure(null, status);
        if (failKind === null || (failKind === "network" && kind !== "network")) { failKind = kind; failStatus = threw ? null : status; }
      }
      if (!Array.isArray(submits) || submits.length === 0) continue;
      const added = applyCloudSubmits(s.id, submits);
      if (added.length > 0) {
        const acc = loadAcceptance(s.id);
        if (acc) notifyAcceptanceRefill(acc, added[added.length - 1].rows, mgr);
        mgr.settleAcceptanceResult(s.id); // M12-7 收单归因回写（幂等，与 LAN 提交同口径）
      }
    }
    // L-1029-4 拍级健康边沿：本拍有未完成单且全失败 → 记失败（连击第 3 拍边沿告警）；
    // 有成功拍（或无未完成单=无事可失败）→ 记恢复，曾告警过则 resolve 同期通知。
    // 无未完成单记成功拍是刻意的：全收摊后残留告警也该自动清（健康=默认态）
    if (failKind !== null && !anyOk) {
      const { alert, epoch } = reflux.recordFailure(failKind);
      if (alert) {
        mgr.cloudRefluxHealth({
          epoch, kind: failKind,
          detail: `连续 ${REFLUX_ALERT_THRESHOLD} 拍拉取失败（${failKind}${failStatus != null ? `，HTTP ${failStatus}` : "，请求未达"}）：${REFLUX_KIND_ADVICE[failKind]}`,
        });
      }
    } else {
      const r = reflux.recordSuccess();
      if (r.wasAlarming && r.kind) mgr.cloudRefluxHealth({ epoch: r.epoch, kind: r.kind, detail: "", recovered: true });
    }
    try {
      const sig = JSON.stringify(listAcceptances());
      if (sig !== lastSig) {
        lastSig = sig;
        emitAcceptancesUpdated(bus);
        mgr.refreshPendingUserActions(); // [W-AWAITUSER] 源③挂点：云回流/新登记签名对账边聚合清单收敛
      }
    } catch { /* 汇总失败跳过本拍广播 */ }
  };
  setTimeout(() => void tick(), 20_000).unref?.();
  setInterval(() => void tick(), 60_000).unref?.();
}

// LAN 入口命令白名单（不在表内拒发 "unsupported command"）。导出供测试与 cloud-client
// 白名单做逐字一致断言（#117/#212 教训：加命令漏白名单=实机死路，mgr case 与单测全过、
// 唯独入口层挡死）
export const COMMAND_TYPES = new Set([
  "COMMAND_CREATE",
  "COMMAND_MESSAGE",
  "COMMAND_STOP",
  "COMMAND_CONTINUE",
  "COMMAND_REJECT",
  "COMMAND_EXT_MODE",
  "COMMAND_EXT_INPUT",
  "COMMAND_EXT_STOP",
  // X1 多机编排：密封 xmsg 发送命令面（ccops/org/会话卡按钮三口汇流；与 cloud-client
  // 白名单逐字一致纪律——#212 漏加=LAN 实机死路同款坑）
  "COMMAND_XMSG",
  // [W-LINKQUALITY-R1] 遥测补报帧命令（与 cloud-client COMMAND_TYPES 逐字一致纪律）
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
  // #212 允许并记住：设置页规则删除（漏加时 ws 入口白名单拒发 "invalid command
  // shape"，手机端删除必失败——mgr 的 case 与单测都过，唯独 ws 层挡死，实机首验抓到）
  "COMMAND_ALLOW_RULE_REMOVE",
  // #26 M2 组织：确认单决议（用户端确认卡）+ 项目组详情拉取
  "COMMAND_ORG_CONFIRM",
  "COMMAND_PROJECT_DETAIL",
  // #018-R1b：org 命令真链路（立项 create；与云通道同走 mgr.orgCommand 咽喉——
  // 漏加时 ws 白名单在此拒发，mgr 的 case 与单测都过、唯独 LAN 实机死路，#212 同款坑）
  "COMMAND_ORG_ACTION",
  // #018-R1c：通知生命周期 ACK（handled/dismissed；与云通道同走 mgr）
  "COMMAND_NOTIFICATION_ACK",
  // #17 第二批：雇员独立家开关切换（三端设置项）
  "COMMAND_SETTINGS_UPDATE",
  // #272 源名称改名（连接与设备页「本源名称」；与云通道白名单逐字一致纪律）
  "COMMAND_RELAY_NAME_SET",
  // M12-1 四新命令（v2-m10-freeze §3.1）：经 orgCommand 咽喉→orgAction 单漏斗
  "COMMAND_TASK_CREATE",
  "COMMAND_TASK_UPDATE",
  "COMMAND_DISPATCH",
  "COMMAND_LESSON_APPEND",
  // #102 批 B 引擎登录引导（把饭喂到嘴里）：起登录 pane/查状态/我已完成登录/取消
  //（漏加白名单=LAN 实机死路，#212 同款坑——mgr case 与单测全过唯独入口层挡死）
  "COMMAND_ENGINE_LOGIN",
]);

// #85 心跳容忍度（2026-09-21，与 cloud-bridge 同款）：单轮无 pong 即 terminate 会把
// 手机后台停摆（doze/冻结，持续几分钟是常态）全误杀，且 terminate 硬掐 TCP 不发
// close 帧，客户端冻结期间无从感知（回前台成假在线）。踢人只是服务端清死连接的
// 卫生动作（客户端恢复靠自身探测）——容忍 20 轮（10 分钟）：停摆 <10min 的连接
// 解冻后 OkHttp 补 pong 即原地复活；ping 节奏不变（保 NAT 不掐 idle TCP）
//
// env 化（2026-12-10，chaos 二轮·10min 心跳全程面）：缺省 30s×20 轮=10min 容忍窗不变，
// CCR_WS_HEARTBEAT_MS / CCR_WS_HEARTBEAT_MISS_LIMIT 仅供测试收紧（cloud-client 的
// pongMissLimit/deviceStaleMs 同款「纯函数导出供测试直测」先例）。chaos 加速时钟口径：
// 压缩的只有 tick 间隔，miss 计数/判死/terminate 逻辑零改动——400ms tick×20 轮≈8.4s
// 烧穿等价 10min 窗全程（口径详见 relay/tests/chaos/chaos-heartbeat.ts 头注）。
export function wsHeartbeatMs(): number {
  const v = Number(process.env.CCR_WS_HEARTBEAT_MS);
  return Number.isFinite(v) && v >= 50 ? Math.floor(v) : 30_000;
}
export function wsHeartbeatMissLimit(): number {
  const v = Number(process.env.CCR_WS_HEARTBEAT_MISS_LIMIT);
  return Number.isFinite(v) && v >= 1 ? Math.floor(v) : 20;
}

// 内置 slash 命令表（手机/网页输入联想）：只列稳定核心集，desc 仅作提示文案
const BUILTIN_COMMANDS: { name: string; desc: string }[] = [
  { name: "compact", desc: "压缩对话历史，释放上下文" },
  { name: "clear", desc: "清空当前会话历史" },
  { name: "help", desc: "查看帮助" },
  { name: "model", desc: "查看/切换模型" },
  { name: "cost", desc: "当前会话 token 用量" },
  { name: "context", desc: "上下文使用概况" },
  { name: "memory", desc: "编辑项目记忆 CLAUDE.md" },
  { name: "init", desc: "为当前项目初始化 CLAUDE.md" },
  { name: "review", desc: "审查 PR / 代码变更" },
  { name: "resume", desc: "恢复历史会话" },
  { name: "rename", desc: "重命名当前会话" },
  { name: "export", desc: "导出当前会话记录" },
  { name: "todos", desc: "查看当前任务清单" },
  { name: "permissions", desc: "权限规则管理" },
  { name: "config", desc: "打开配置面板" },
  { name: "mcp", desc: "MCP 服务器管理" },
  { name: "statusline", desc: "状态栏配置" },
  { name: "output-style", desc: "切换输出风格" },
  { name: "add-dir", desc: "添加额外工作目录" },
  { name: "vim", desc: "切换 vim 按键模式" },
  { name: "doctor", desc: "Claude Code 健康检查" },
  { name: "login", desc: "切换账号" },
  { name: "bug", desc: "报告问题" },
  { name: "release-notes", desc: "查看更新日志" },
];

interface SlashCommand {
  name: string;
  desc: string;
  source: "builtin" | "user" | "project";
}

// 扫描自定义命令目录（~/.claude/commands 或 <cwd>/.claude/commands）：
// 文件名=命令名，子目录一层 namespace:name；desc 取 frontmatter description 或首个非空行
function listCustomCommands(dir: string, source: "user" | "project"): SlashCommand[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true }) as unknown as Dirent[];
  } catch {
    return [];
  }
  const descOf = (p: string): string => {
    try {
      const head = readFileSync(p, "utf-8").slice(0, 400);
      const m = /^description:\s*(.+)$/m.exec(head);
      if (m) return m[1].trim().slice(0, 80);
      const line = head.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("---"));
      return line ? line.trim().slice(0, 80) : "";
    } catch {
      return "";
    }
  };
  const out: SlashCommand[] = [];
  for (const e of entries) {
    if (e.isFile() && e.name.endsWith(".md")) {
      out.push({ name: e.name.slice(0, -3), desc: descOf(join(dir, e.name)), source });
    } else if (e.isDirectory()) {
      try {
        for (const g of readdirSync(join(dir, e.name))) {
          if (g.endsWith(".md")) out.push({ name: `${e.name}:${g.slice(0, -3)}`, desc: descOf(join(dir, e.name, g)), source });
        }
      } catch {}
    }
  }
  return out;
}

// W-CMDIMPL ③（#216）：发版编排模块单例（进程级——单飞互斥跨请求生效）
let releaseModuleSingleton: { bus: EventBus | null; dataDir: string | null; mod: ReleaseModule | null } = { bus: null, dataDir: null, mod: null };
let releaseInitDone = false;
function getReleaseModule(bus: EventBus, dataDir: string): ReleaseModule {
  const s = releaseModuleSingleton;
  if (!s.mod || s.bus !== bus || s.dataDir !== dataDir) {
    s.mod = new ReleaseModule(bus, dataDir);
    s.bus = bus;
    s.dataDir = dataDir;
  }
  return s.mod;
}

export interface StartServerOptions {
  gateToolsRaw?: string;    // CCR_GATE_TOOLS，逗号分隔门控工具名
  holdMs?: number;          // PreToolUse 挂起上限（测试用短值）
  questionHoldMs?: number;  // AskUserQuestion 挂起窗口（测试用短值）
  cloudHasPhones?: () => boolean; // 云通道是否有活跃手机（计入"手机在线"门控）
  pairCodes?: { issue(opts?: { code?: string; ttlMs?: number }): { code: string; expires_in: number } }; // 云桥配对码（网页端领码；管理员可指定码值/时长）
  cloudRelayDev?: () => string; // 云桥设备 id：随 SNAPSHOT relay_dev 下发，客户端据此合并同机 LAN/云条目
  cloudWanDev?: () => string; // F7 /wan 手表凭据 dev：随 SNAPSHOT wan_dev 下发，手机据此拼手表连接配置
  relayName?: () => string; // #100 relay 自定义名称（dataDir/relay-name）：随 SNAPSHOT 下发，客户端默认显示名
  // #95 云身份 LAN 握手：同网云配对设备凭回箱挑战换 LAN token（免输码直连）。
  // lanHint 给 SNAPSHOT（ip:port）；authHello/authHandle 由 index 注入（持 identity）
  lanHint?: () => string;
  lanAuthHello?: () => { relay_dev: string; nonce: string } | null;
  lanAuthHandle?: (dev: string, box: { n: string; c: string }) => { ok: true; box: { n: string; c: string } } | { ok: false; error: string };
  // CONNV4C1：已配对设备快照（identity.peers ⊕ 各桥在线判定，index.ts 注入）——
  // /api/device-admin list 混源台账的设备名/配对时刻/最近活跃数据源（bootfast2-r1
  // P1-4 口径：恒展开+闭包内判空，云桥后台段构造完成前返回 []）
  cloudPeers?: () => Array<{ dev: string; name: string; paired_at: number; last_seen: number; online: boolean }>;
  // CONNV4 批D：LAN 邻居发现+同意流 hub（index.ts 装配；null=未启用——CCR_NO_MDNS/无
  // identity 形态，三端点降级：lan-peers 回 mdns:false、两写端点 501）
  lanPeers?: LanPeersHub | null;
  onReady?: () => void;     // listen 成功后回调（daemon 模式在此时写 pid 文件，防端口被占时留下死 pid）
}

// 连接策略：
//  - 新客户端（无 last_seq）：发 SNAPSHOT 全量会话快照，之后收实时事件
//  - 重连客户端（last_seq 在缓冲内）：只补发 seq > last_seq 的事件
//  - last_seq 落后到缓冲外：退化为 SNAPSHOT 重建（客户端应重置本地状态）
export function startServer(
  bus: EventBus,
  mgr: SessionManager,
  cfg: RelayConfig,
  opts: StartServerOptions = {},
): { port: number; close: () => Promise<void>; bridge: Bridge } {
  // 静态根（#150 复发根治，2026-09-24）：不再依赖 esbuild define / 运行时 env——按候选探测，
  // 谁的 web-console/index.html 存在用谁：CCR_WEB_ROOT 显式指定 > bundle 上级（插件 scripts/../
  // 与桌面 app Resources/ 同构）> 仓库根（dev：src/../../）。旧表达式（CC_DECK_PLUGIN 三元）
  // 在桌面 app 无人设 env、手敲 esbuild 又漏 --define 时走 src/../../ 分支 = Contents/ 下无
  // web-console → `/` 恒 503（#150 同款事故复发，实测 2026-09-24 热替换后）
  const webRootCandidates = [
    process.env.CCR_WEB_ROOT,
    fileURLToPath(new URL("../", import.meta.url)),
    fileURLToPath(new URL("../../", import.meta.url)),
  ];
  const webRoot =
    webRootCandidates.find((p) => p && existsSync(join(p, "web-console", "index-005.html"))) ??
    webRootCandidates[1]!;
  // tauritrust（1104 用户实锤·版本拼盘守卫）：壳二进制/relay.mjs/web-console 三时间戳
  // 拼盘（19:34/12:22/12:18）是「永远连接中」的放大器——热换单件不校验即带病上线。
  // 守卫=启动自检（告警档不拒启：拒启把用户锁死在外比连接中更糟）+/health 暴露三指纹
  //（壳侧/手机端可拉取比对）。读法：index-005 的 __ccDeck005Version 与 index 的
  // CONSOLE_VERSION（build-plugin 双回写应恒同版）+relay 烙印（bundle define
  // CCR_RELAY_VERSION，见 bundle-options.mjs；tsx 源码跑无 define=缺席降级双 console 校）。
  const readVer = (p: string, re: RegExp): string => {
    try {
      const m = readFileSync(p, "utf-8").match(re);
      return m?.[1] ?? "";
    } catch {
      return "";
    }
  };
  const ver005Path = join(webRoot, "web-console", "index-005.html");
  const verLegacyPath = join(webRoot, "web-console", "index.html");
  const ver005 = readVer(ver005Path, /__ccDeck005Version\s*=\s*"([^"]+)"/);
  const verLegacy = readVer(verLegacyPath, /CONSOLE_VERSION\s*=\s*"([^"]+)"/);
  // tauritrust R1 随批②：热换活指纹（/health 每请求现算；启动值供启动自检 warn 用）
  const ver005Live = (): string => readVer(ver005Path, /__ccDeck005Version\s*=\s*"([^"]+)"/);
  const verLegacyLive = (): string => readVer(verLegacyPath, /CONSOLE_VERSION\s*=\s*"([^"]+)"/);
  const verRelay = process.env.CCR_RELAY_VERSION ?? "";
  if (ver005 && verLegacy && ver005 !== verLegacy) {
    console.error(`[pallette] ⚠️ 版本拼盘：双壳 console 不同版（005=${ver005} / legacy=${verLegacy}）——热换单件带病上线的高危形态（1104 Nova 事故放大器），请整批重布`);
  }
  if (verRelay && ((ver005 && ver005 !== verRelay) || (verLegacy && verLegacy !== verRelay))) {
    console.error(`[pallette] ⚠️ 版本拼盘：relay=${verRelay} 与 console 不一致（005=${ver005} / legacy=${verLegacy}）——relay.mjs 与 web-console 非同批，请整批重布`);
  }
  // 新旧壳共存（用户拍板，2026-10-07）：`/` 主路径 = 旧版稳定壳，`/app2` = 005 新壳对照体验
  const consoleHtml005 = join(webRoot, "web-console", "index-005.html");
  const naclJs = join(webRoot, "web-console", "nacl.js");
  const qrJs = join(webRoot, "web-console", "qr.js");
  const mobileDir = join(webRoot, "mobile") + sep;
  // web-console PWA 资产白名单（manifest 引用的文件；此前 404 → 加主屏无图标/无 manifest）
  const PWA_ASSETS: Record<string, string> = {
    "/manifest.json": "application/manifest+json; charset=utf-8",
    "/apple-touch-icon.png": "image/png",
    "/icon-192.png": "image/png",
    "/icon-512.png": "image/png",
    "/maskable-512.png": "image/png",
  };

  const MIME: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".apk": "application/vnd.android.package-archive",
  };
  // /m 静态托管（移动端 App 壳），仅允许 mobile/ 目录内已知扩展
  const serveMobile = (url: URL, res: ServerResponse): boolean => {
    if (url.pathname !== "/m" && !url.pathname.startsWith("/m/")) return false;
    const rel = url.pathname === "/m" ? "index.html" : url.pathname.slice(3).replace(/^\/+/, "");
    if (!/^[\w.-]+$/.test(rel)) {
      res.writeHead(400).end("bad path");
      return true;
    }
    const file = mobileDir + rel;
    // #29（A-P3）：existsSync 对目录也真——rel 形如 "." 或命中子目录时 readFileSync
    // 抛 EISDIR 炸 request 回调，必须 isFile 收口
    let isFile = false;
    try { isFile = statSync(file).isFile(); } catch {}
    if (!isFile) {
      res.writeHead(404).end("not found");
      return true;
    }
    const ext = rel.slice(rel.lastIndexOf("."));
    res.writeHead(200, { "content-type": MIME[ext] ?? "application/octet-stream" }).end(readFileSync(file));
    return true;
  };

  // W-DESIGNHUB：/design/<相对路径> 系统设计图纸静态服务（docs/system-design/ 两层）。
  // 原样渲染红线：readFileSync 直出，无容器页无加工（archify 图纸自带深浅主题与交互，
  // 新窗直开）。遍历防护 = resolveDesignFile（resolve 后必须仍在 designDir 内 + 扩展
  // 白名单 + decodeURIComponent 后校验）；目录缺失（旧部署形态）自然 404——清单侧
  // 同步为空、端上入口隐藏。cache-control：图纸随包分发低频换代，给短缓存即可（与
  // no-store 的控制台不同——图纸大，避免每次重开全量拉 6MB）
  const serveDesign = (url: URL, res: ServerResponse): boolean => {
    if (!url.pathname.startsWith("/design/")) return false;
    const rel = url.pathname.slice("/design/".length).replace(/^\/+/, "");
    const file = resolveDesignFile(webRoot, rel);
    if (!file) {
      res.writeHead(rel ? 400 : 404).end(rel ? "bad design path" : "not found");
      return true;
    }
    let isFile = false;
    try {
      isFile = statSync(file).isFile();
    } catch {}
    if (!isFile) {
      res.writeHead(404).end("not found");
      return true;
    }
    const ext = file.slice(file.lastIndexOf(".")).toLowerCase();
    res.writeHead(200, { "content-type": MIME[ext] ?? "application/octet-stream", "cache-control": "max-age=300" }).end(readFileSync(file));
    return true;
  };

  // #29（A-P2）：ws 接收缓冲上限 1MB——此前无 maxPayload，恶意/失控客户端单帧可把
  // relay 内存吃到上限（ws 默认 100MB/帧）。合法上行帧远小于此：命令帧 KB 级、
  // 导入回发帧（ccdeck-import-resp 含连接条目列表）实测几十 KB
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  // conn-page-v2 件③：连接设备台账——upgrade 面记录 UA（WeakMap 随 ws 回收），
  // connection 面 touchDevice（UA 族分类+可选 dev_name+last_seen 持久化），
  // onlineDeviceIds=活连接设备集（SNAPSHOT.online 标注源；close 即离线）
  const connUa = new WeakMap<WebSocket, string>();
  const onlineDeviceIds = new Map<WebSocket, string>();
  // DEV-41 #117 同源挂口：云通道 SNAPSHOT 与 LAN 同键（relay_devices/design_docs）——
  // 两数据源本层私有（onlineDeviceIds 连接集/webRoot 探测），cloud-client 无从取；
  // 沿 __ccAcctRelays 先例挂 globalThis 读口，云手机与 LAN console 同判（此前云通道
  // 缺键=设置页客户端模块/设计文档页在云通道端恒空，字段集 parity 红）。
  (globalThis as any).__ccRelayDevices = () => listDevices(cfg.dataDir, new Set([...onlineDeviceIds.values()]));
  (globalThis as any).__ccDesignDocs = () => listDesignDocs(webRoot);
  // awaituser R1（A 审 P1-1）：全端在线判定口注回 mgr——emitUserNote 投递真值回报用
  //（零端在线 return false，decision-notify 不记 user_pushed_at 下轮重推）。与下方
  // hasClients 同源同表达式（wss OPEN 非 pairing ∨ 云手机 active；#316 口径）——两处
  // 字面并列是防漂移注锚：改判定式必须两处一起改。
  mgr.liveFrontends = () =>
    [...wss.clients].some((c) => c.readyState === WebSocket.OPEN && !(c as ClientWs).pairing) ||
    !!opts.cloudHasPhones?.();
  let bridgeBootScanned = false; // bootfast2 刀④：booting 空挡守卫位（runBootScan 完成置 true）
  const bridge = new Bridge(bus, mgr, {
    gateTools: parseGateTools(opts.gateToolsRaw ?? process.env.CCR_GATE_TOOLS),
    dataDir: cfg.dataDir,
    rules: mgr.allowRules, // #212 允许并记住：与 AgentSession 同一份规则存储
    // #316 审查修复：待配对手表连接未鉴权，不计入"手机在线"——否则配对连接会让
    // 提问/权限门控误判有手机在场，挂起等一个不存在的审批方
    hasClients: () =>
      [...wss.clients].some((c) => c.readyState === WebSocket.OPEN && !(c as ClientWs).pairing) ||
      !!opts.cloudHasPhones?.(),
    holdMs: opts.holdMs,
    questionHoldMs: opts.questionHoldMs,
  });
  mgr.setBridge(bridge);

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "POST" && url.pathname === "/bridge/hook") {
      // bootfast2（移交刀④）：booting 空挡守卫——listen 先起后 hook 可能早于 boot 扫描
      // 到达（收养/自愈未完，early hook 会把状态写进未收养形态）——503 让 hook 端重试
      if (!bridgeBootScanned) {
        res.writeHead(503, { "content-type": "application/json", "retry-after": "1" }).end(JSON.stringify({ ok: false, error: "relay booting" }));
        return;
      }
      void handleBridgeHook(req, res, bridge, cfg);
      return;
    }
    if (req.method === "GET" && serveMobile(url, res)) return;
    if (req.method === "GET" && serveDesign(url, res)) return;
    // 手机浏览器不再跳 /m：web-console 自带 720px 移动端布局（#169 PWA 路线），
    // /m 仅保留给旧主屏图标，页面自身跳回根路径
    if (req.method === "GET" && url.pathname === "/") {
      // W-P0-FIX P0-1 双壳收口（2026-10-13 架构审查 P0，用户点名）：主路径切 005 新壳，
      // 旧壳 index.html 冻结退役——不再被任何路由服务（文件留仓一个版本周期后删，
      // 见 web-console/index.html 头部冻结注释）。2026-10-07「新旧共存」口径就此收口
      if (!existsSync(consoleHtml005)) {
        res.writeHead(503).end("web-console/index-005.html 不存在（005 新壳未生成/未随包）");
        return;
      }
      // no-store：控制台是单文件全量替换（无哈希资产名），浏览器启发式缓存会
      // 让 relay 升级后的 LAN 用户一直看旧页（token 换代 → 莫名 401）
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(readFileSync(consoleHtml005));
      return;
    }
    // 005 新壳入口（/app2 历史书签兼容：与 / 同文件，保留防外链断链）
    if (req.method === "GET" && url.pathname === "/app2") {
      if (!existsSync(consoleHtml005)) {
        res.writeHead(503).end("web-console/index-005.html 不存在（005 新壳未生成/未随包）");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(readFileSync(consoleHtml005));
      return;
    }
    // 预览页白名单：web-console/preview/<name>.html（A/B 双轨对比页等临时产物，
    // 不进 bundle 打包清单）——同源 http 天然连 relay，替代 file://+硬编码 ws hack。
    // name 白名单字符防目录穿越；文件缺席 404（预览属临时物，不报 503）
    if (req.method === "GET" && url.pathname.startsWith("/preview/")) {
      const name = url.pathname.slice("/preview/".length);
      if (!/^[a-z0-9-]+\.html$/.test(name)) {
        res.writeHead(404).end("not found");
        return;
      }
      const previewPath = join(webRoot, "web-console", "preview", name);
      if (!existsSync(previewPath)) {
        res.writeHead(404).end("preview 不存在: " + name);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(readFileSync(previewPath));
      return;
    }
    if (req.method === "GET" && url.pathname === "/nacl.js") {
      // web-console 云桥模式依赖的 tweetnacl（页面 <script src="/nacl.js">）
      if (!existsSync(naclJs)) {
        res.writeHead(503).end("web-console/nacl.js 不存在（cp node_modules/tweetnacl/nacl-fast.min.js）");
        return;
      }
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" }).end(readFileSync(naclJs));
      return;
    }
    if (req.method === "GET" && url.pathname === "/qr.js") {
      // #325 扫码登录的二维码编码器（页面 <script src="/qr.js">）；此前白名单漏了
      // 此路由 → 404 → QRCode 未定义 → 点击按钮静默抛错不弹窗（2026-09-07 用户实测踩中）
      if (!existsSync(qrJs)) {
        res.writeHead(503).end("web-console/qr.js 不存在");
        return;
      }
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" }).end(readFileSync(qrJs));
      return;
    }
    // W-SPLIT-S4a/S4b：CSS/JS 外置资产的静态路由（web-console/css/* 和 web-console/js/*）
    // 安全：路径遍历防——pathname 只允许 [a-z0-9._-]，前缀限 css/ 或 js/
    if (req.method === "GET" && (url.pathname.startsWith("/css/") || url.pathname.startsWith("/js/"))) {
      const rel = url.pathname.slice(1).replace(/^\/+/, "");
      if (!/^[a-z0-9._\-\/]+\.(css|js)$/.test(rel) || rel.includes("..")) {
        res.writeHead(404).end("not found");
        return;
      }
      const assetPath = join(webRoot, "web-console", rel);
      if (!existsSync(assetPath)) { res.writeHead(404).end("not found"); return; }
      const ct = rel.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8";
      res.writeHead(200, { "content-type": ct, "cache-control": "no-store" }).end(readFileSync(assetPath));
      return;
    }
    if (req.method === "GET" && PWA_ASSETS[url.pathname]) {
      const file = join(webRoot, "web-console", url.pathname.slice(1));
      if (!existsSync(file)) { res.writeHead(404).end("not found"); return; }
      res.writeHead(200, { "content-type": PWA_ASSETS[url.pathname] }).end(readFileSync(file));
      return;
    }
    // #95 云身份 LAN 握手（同网直连，详见 opts.lanAuth* 注释）
    if (url.pathname === "/api/lan-hello" && req.method === "GET") {
      const hello = opts.lanAuthHello?.();
      if (!hello) { res.writeHead(501).end(); return; }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "*" })
        .end(JSON.stringify({ ok: true, relay_dev: hello.relay_dev, nonce: hello.nonce }));
      return;
    }
    if (url.pathname === "/api/lan-auth" && req.method === "POST") {
      // #29（A-P2）：无鉴权端点（挑战密文落盘前）——body 8KB 帽防内存放大
      //（合法挑战帧恒 <1KB：dev 路由键+box 密文几十字节），超限直接掐连接
      if (rateLimited(`lan-auth:${req.socket.remoteAddress ?? "?"}`)) {
        res.writeHead(429, { "content-type": "application/json" }).end('{"ok":false,"error":"太频繁"}');
        return;
      }
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (c) => {
        body += c;
        if (body.length > 8192) req.destroy();
      });
      req.on("end", () => {
        try {
          // #95 修正：nacl.box 需发送者公钥解密，dev 藏密文里则无从获取——dev 提为
          // 明文路由键（伪造无用：box 须用 peers[dev] 公钥+真私钥才能构造/解开）
          const { dev, box } = JSON.parse(body) as { dev?: string; box?: { n: string; c: string } };
          if (!dev || !box || !opts.lanAuthHandle) { res.writeHead(400).end('{"error":"bad request"}'); return; }
          const r = opts.lanAuthHandle(dev, box);
          if (r.ok) res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "*" }).end(JSON.stringify({ ok: true, box: r.box }));
          else res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: r.error }));
        } catch { res.writeHead(400).end(); }
      });
      return;
    }
    // #100 relay 自定义名称读写：GET 回显 / POST 保存（dataDir/relay-name，SNAPSHOT 随发）
    if (url.pathname === "/api/relay-name") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) { res.writeHead(401).end(); return; }
      const file = join(cfg.dataDir, "relay-name");
      if (req.method === "GET") {
        let name = "";
        try { name = readFileSync(file, "utf8").trim().slice(0, 40); } catch {}
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ ok: true, name }));
        return;
      }
      if (req.method === "POST") {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          try {
            const { name } = JSON.parse(body) as { name?: string };
            const clean = (name ?? "").trim().slice(0, 40);
            if (!clean || /[\r\n<>]/.test(clean)) { res.writeHead(400).end('{"error":"名称需 1-40 字且不含换行/尖括号"}'); return; }
            writeFileSync(file, clean, "utf8");
            res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, name: clean }));
          } catch { res.writeHead(400).end(); }
        });
        return;
      }
    }
    // W-ACCOUNT 件二：账号绑定口（LAN token 鉴权，relay-name 先例；P2-3 三合规：
    // ①写 data/account-token 文件 ②运行时 cfg 即时更新 ③触发重连——CloudClient 重挂
    // 读新 token 才带 acct 上桥。POST {token:""}=登出（空串清除绑定）
    if (url.pathname === "/api/account-set") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) { res.writeHead(401).end(); return; }
      // W-ACCOUNT 件三补（自审 P0）：Nova 壳（tauri.localhost）跨源读写本口——pair-code
      // 同款可信 origin CORS（#397/#411 先例；console 侧同时去掉 content-type 免预检）
      const acctOrigin = (req.headers.origin ?? "").trim();
      const acctIps = localIps();
      const acctHostOk = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "tauri.localhost" || acctIps.has(h);
      let acctAcao = "";
      if (acctOrigin) {
        try {
          const au = new URL(acctOrigin);
          if (TRUSTED_WEB_ORIGINS.includes(au.origin) || acctHostOk(au.hostname)) acctAcao = acctOrigin;
        } catch { /* 非法 origin 不放行 */ }
      }
      const acctHeaders: Record<string, string> = { "content-type": "application/json" };
      if (acctAcao) acctHeaders["access-control-allow-origin"] = acctAcao;
      if (req.method === "POST") {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          try {
            const { token: acct, user } = JSON.parse(body) as { token?: string; user?: string };
            const clean = (acct ?? "").trim();
            if (clean && !/^[a-f0-9]{64}$/.test(clean)) { res.writeHead(400).end('{"error":"账号 token 格式不对"}'); return; }
            const file = join(cfg.dataDir, "account-token");
            // 凭据再水化配套：显示名同文件对（data/account-user——纯显示，LAN token 已鉴权面）
            const userFile = join(cfg.dataDir, "account-user");
            try {
              if (clean) { writeFileSync(file, clean, "utf8"); writeFileSync(userFile, String(user ?? "").slice(0, 24), "utf8"); }
              else { try { rmSync(file); } catch {} try { rmSync(userFile); } catch {} }
            } catch { res.writeHead(500).end(); return; }
            cfg.accountToken = clean; // ②运行时即时更新（loadConfig 只启动读——不更新=重连仍带旧值）
            (globalThis as any).__ccAccountChanged?.(); // ③重连触发口（index.ts 挂：cloudClients forEach reconnect）
            res.writeHead(200, acctHeaders).end(JSON.stringify({ ok: true, bound: !!clean }));
          } catch { res.writeHead(400).end(); }
        });
        return;
      }
      if (req.method === "GET") {
        // 凭据再水化（件三补）：console 侧 localStorage 清空/新装浏览器时按 relay 绑定
        // 重建 ccr_acct——LAN token 鉴权内回吐（持 LAN token 者本就全权，无新增面）
        let user = "";
        try { user = readFileSync(join(cfg.dataDir, "account-user"), "utf8").slice(0, 24); } catch { /* 未写名 */ }
        res.writeHead(200, { ...acctHeaders, "cache-control": "no-store" }).end(JSON.stringify({ ok: true, bound: !!cfg.accountToken, token: cfg.accountToken || "", user }));
        return;
      }
    }
    // CONNV4C1（t-49e6102c 模块三）：桥侧设备管理命令面。LAN token 鉴权（relay-name
    // 口径）。POST {action, dev, note}，action ∈ list/kick/ignore/unignore。语义分型
    //（评审 R2 定案）：
    //   kick ph-（手机）＝断连+吊销配对信任（重入需重新配对——配对码即授权门）；
    //   kick wb-/wt-（账号类，sa=1 免码自动重连故静默期才有意义）＝断连+24h 冷却
    //   （device_admin_state，不动 trust），期满自动回正常；
    //   ignore＝吊销+断连+忽略清单常驻（adminVerdict 拒入口恒拒，直到 unignore）；
    //   unignore＝清忽略+清冷却+清吊销回 pending（不自动复活——重走配对/首联确认）。
    // 「断连」在桥模型下的等价实现＝peerKicker（identity.removePeer 写穿落盘+各桥
    // CloudClient.kickPeer 发 pair_nack 停其重连+清 phones/wanWatches）——relay 出站
    // 单 ws 连桥无法逐设备断物理连接；重入封锁由 cloud-client pair_req 入口的
    // adminVerdict 静默拒承担（sa=1 免码分支与正码路径都在其后）。
    if (req.method === "POST" && url.pathname === "/api/device-admin") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) { res.writeHead(401).end(); return; }
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        try {
          const { action, dev, note } = JSON.parse(body) as { action?: unknown; dev?: unknown; note?: unknown };
          const adminPort = trustStore(cfg.dataDir); // device_trust 同库（ensureStore 缓存复用）；null=驱动缺失，读面空/写面 fail-closed
          const peers = opts.cloudPeers?.() ?? [];
          // fix1（P1-2，R1 §二/R2 P1-1 双审定谳）：kindOf 扩 rl- → "lan"（LAN 邻居
          // 中继域——✗ 决议写 rl- 行的忽略+吊销，list 混源台账本就带这些行）
          const kindOf = (d: string) => (d.startsWith("ph-") ? "phone" : d.startsWith("wt-") ? "watch" : d.startsWith("wb-") ? "web" : d.startsWith("rl-") ? "lan" : "other");
          if (action === "list") {
            // 混源台账：identity peers（设备名/配对时刻/在线）⊕ trust（信任态）⊕ admin_state（冷却/忽略）
            const trustMap = new Map(listDeviceTrust(adminPort).map((r) => [r.dev, r] as const));
            const adminMap = new Map(listAdminState(adminPort).map((r) => [r.dev, r] as const));
            const peerMap = new Map(peers.map((p) => [p.dev, p] as const));
            const all = new Set<string>([...peerMap.keys(), ...trustMap.keys(), ...adminMap.keys()]);
            const devices = [...all]
              .map((d) => {
                const p = peerMap.get(d);
                const t = trustMap.get(d);
                const a = adminMap.get(d);
                return {
                  dev: d,
                  kind: kindOf(d),
                  name: p?.name ?? "",
                  paired_at: p?.paired_at ?? t?.first_seen_at ?? 0,
                  last_seen: p?.last_seen ?? 0,
                  online: p?.online ?? false,
                  trust: t ? (t.revoked_at !== null ? "revoked" : t.confirmed_at !== null ? "confirmed" : "pending") : "none",
                  cooldown_until: a?.cooldown_until ?? null,
                  ignored_at: a?.ignored_at ?? null,
                  note: a?.note ?? t?.note ?? null,
                };
              })
              .sort((x, y) => y.paired_at - x.paired_at);
            res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ ok: true, devices }));
            return;
          }
          // 写动作公共校验：dev 设备号形态+前缀可识别（COMMAND_PEER_KICK 同款正则）。
          // fix1（P1-2）：rl-（LAN 邻居中继域）分型放行——unignore 必须通（✗ 决议写
          // rl- 忽略清单，「恢复」钮此前被本 gate 恒 400 拒=拒绝记忆单行道永久拉黑）；
          // ignore 同放（预拒=与 ✗ 决议同一条忽略+吊销链，peerKicker 对 rl- 幂等空转）；
          // kick 拒（LAN 邻居无持久连接可断、24h 冷却对 LAN 受理面无消费方——放行即
          // 假动作，UI 已按 kind=lan 隐藏踢钮）。其余未知前缀维持 400。
          const d = String(dev ?? "");
          const kind = kindOf(d);
          const lanKick = kind === "lan" && action === "kick";
          if (!/^[a-z]{2}-[0-9a-f]{6,64}$/.test(d) || kind === "other" || lanKick) {
            res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: lanKick ? "LAN 邻居不支持踢出（无持久连接）——忽略/恢复可用" : "dev 需为 ph-/wb-/wt- 前缀设备号" }));
            return;
          }
          const cleanNote = typeof note === "string" ? note.trim().slice(0, 120) : undefined;
          if (action === "kick" || action === "ignore") {
            if (adminPort === null) { res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "存储不可用，管理态写入失败（fail-closed）" })); return; }
            // CONNV4C1 返修 fix2（C1R1 P1）：写面返检——fail-closed 补 exec 级半边。存储
            // exec 抛（表锁/磁盘满/表损坏）被 device-admin/device-trust catch 吞成
            // false/{ok:false}，此前返回值全丢弃=200 假成功+回显内存值而库没写（UI 说踢
            // 了、verdict 读库无行放行=踢除静默失效——1117 用户令处置必须真生效）。
            // 策略：存储写全成才断连+200；任一失败 500 带人话不回显成功值不踢（拒入口
            // 没写上时断连=断连与静默拒脱节更糟）。容忍路径保留（C1R1 定谳语义）：ph- 无
            // trust 行（纯身份面配对）的 revoke {ok:false}=预期形态——hasTrust 预判区分
            // 「无行容忍」与「有行写失败」，不误伤合法 kick。
            const hasTrust = getDeviceTrust(adminPort, d) !== null;
            const writeFail = (msg: string) => res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: msg }));
            let cooldownUntil: number | null = null;
            if (action === "kick") {
              if (kind === "phone") {
                // 手机类：作废配对信任（trust 行缺席=纯身份面配对，容忍——主语义在 removePeer）
                const rv = revokeDevice(adminPort, d, cleanNote ?? "设备管理 kick");
                if (hasTrust && !rv.ok) { writeFail(`管理态写入失败：吊销未落库（${rv.error ?? "存储写失败"}）——kick 未生效，请重试`); return; }
              } else {
                cooldownUntil = Date.now() + KICK_COOLDOWN_MS; // 账号类：24h 冷却，不动 trust
                if (!setCooldown(adminPort, d, cooldownUntil, cleanNote ?? "设备管理 kick")) { writeFail("管理态写入失败：冷却未落库——kick 未生效，请重试"); return; }
              }
            } else {
              if (!setIgnored(adminPort, d, cleanNote)) { writeFail("管理态写入失败：忽略未落库——ignore 未生效，请重试"); return; } // 忽略清单常驻
              const rv = revokeDevice(adminPort, d, cleanNote ?? "设备管理 ignore"); // + trust 吊销（无行同款容忍）
              if (hasTrust && !rv.ok) { writeFail(`管理态写入失败：忽略已落库但吊销未落库（${rv.error ?? "存储写失败"}）——半写态，忽略常驻已生效；重试可幂等收敛`); return; }
            }
            // 断连等价实现（幂等：不在 peers/phones 的 dev 无副作用）；ignore 与两类 kick 同走
            (mgr as unknown as { peerKicker?: (dev: string) => void }).peerKicker?.(d);
            res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, action, dev: d, kind, ...(cooldownUntil !== null ? { cooldown_until: cooldownUntil } : {}) }));
            return;
          }
          if (action === "unignore") {
            if (adminPort === null) { res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "存储不可用，管理态写入失败（fail-closed）" })); return; }
            // fix2：clearAdminMarks 返检（clear exec 失败不得 200 假成功——标记没清=
            // verdict 恒拒继续，unignore 静默失效同型；无行=幂等 true 既有语义不误报）
            if (!clearAdminMarks(adminPort, d)) { res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "管理态写入失败：管理标记未清除——unignore 未生效，请重试" })); return; } // 清忽略+清冷却
            const r = unRevokeDevice(adminPort, d); // 清吊销回 pending（不自动复活 confirmed；无行幂等 ok——ph- 纯身份面形态不误报）
            if (!r.ok) { res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: `管理态写入失败：吊销未清除（${r.error ?? "存储写失败"}）——半写态，忽略/冷却已清；重试可幂等收敛` })); return; }
            // 不自动 re-add peer：设备已被断连（removePeer），恢复连接需设备侧重走配对/首联
            res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, action, dev: d }));
            return;
          }
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "action 需为 list/kick/ignore/unignore" }));
        } catch { res.writeHead(400).end(); }
      });
      return;
    }
    // CONNV4 批D（connv4d）：LAN 邻居发现+一键发起+对端同意流三端点。安全口径全在
    // lan-peers.ts 头注（评审 R5 红线：同意只授权传输层准入；名字=不可信展示层；
    // 拒绝记忆/冷却键于公钥派生 dev；请求帧 sealed box 持钥证明+ts 防重放）。
    //   GET  /api/lan-peers        （本机 web 面，token）：发现快照+发起端状态缓存
    //   POST /api/lan-connect-send （本机 web 面，token）：{dev, op}→hub 密封出站
    //   POST /api/lan-connect      （外来受理面，无 token）：对端 relay 的请求帧——
    //        rateLimited 防洪+body 8KB 帽（lan-auth 同款），帧校验失败不回状态（防探测）
    if (req.method === "GET" && url.pathname === "/api/lan-peers") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) { res.writeHead(401).end(); return; }
      if (!opts.lanPeers) { res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ ok: true, mdns: false, peers: [], self: "" })); return; }
      opts.lanPeers.refreshPendingAsync(); // pending 且 >10s 未刷的邻居异步补一拍（节流，响应不带新值）
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ ok: true, ...opts.lanPeers.snapshot() }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/lan-connect-send") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) { res.writeHead(401).end(); return; }
      if (!opts.lanPeers) { res.writeHead(501, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "LAN 发现未启用" })); return; }
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        void (async () => {
          try {
            const { dev, op } = JSON.parse(body) as { dev?: unknown; op?: unknown };
            const d = String(dev ?? "");
            const o = op === "status" ? "status" : "request";
            if (!/^rl-[0-9a-f]{4,64}$/.test(d)) { res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "dev 需为 rl- 前缀设备号" })); return; }
            const r = await opts.lanPeers!.sendConnect(d, o);
            res.writeHead(r.ok ? 200 : 502, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(r));
          } catch { res.writeHead(400).end(); }
        })();
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/lan-connect") {
      // 外来受理面：无鉴权端点（对端发起端无本机 token）——防洪三件套（lan-auth 同款：
      // rateLimited 按 remoteAddress+body 8KB 帽+全链 try）。帧本身须过 sealed box
      // 持钥证明才有任何状态回显（lan-peers.handleIncoming）
      if (!opts.lanPeers) { res.writeHead(501, { "content-type": "application/json" }).end('{"ok":false,"error":"LAN 发现未启用"}'); return; }
      if (rateLimited(`lan-connect:${req.socket.remoteAddress ?? "?"}`)) {
        res.writeHead(429, { "content-type": "application/json" }).end('{"ok":false,"error":"太频繁"}');
        return;
      }
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (c) => {
        body += c;
        if (body.length > 8192) req.destroy();
      });
      req.on("end", () => {
        try {
          const r = opts.lanPeers!.handleIncoming(JSON.parse(body));
          res.writeHead(r.http, { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "*" }).end(JSON.stringify(r.body));
        } catch { res.writeHead(400).end(); }
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/health") {
      // tauritrust：/health 附版本拼盘指纹（壳/手机端可比对三件套是否同批——拼盘自检见
      // startServer 头部；空串=该件缺席（tsx 源码跑无 relay 烙印/console 未布）不判拼盘）。
      // R1 随批②：热换逃逸——原启动快照（ver005/verLegacy 启动时一次）热换单件后 /health
      // 仍旧值。修=每请求现算（readVer 内一次 stat+读 ~µs 级——轻量取舍：不引入 mtime
      // 监视/文件 watch 的进程面，代价=每 /health 两次小文件读，换恒真指纹）。
      //
      // DEV-39 清单4（arch R-3）：storage 段——sqlite 降级态外部可见（11-24 降级多日
      // 无人知的盲区本体；mode/degraded/原因/灰度四键档位）。清单3（arch R-7）：abi
      // 段——构建烙印 vs 运行时档位自比对结果。两段均每请求现算（纯函数/缓存面，轻量）。
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          ok: true,
          versions: { relay: verRelay, console005: ver005Live(), consoleLegacy: verLegacyLive() },
          storage: storageStatus(),
          abi: buildRuntimeMatch(),
        }),
      );
      return;
    }
    // F6 首启自检＋存量只读扫描（DEV-115）：桌面 web-console 首启/升级后自动拉一次体检
    // 报告（设置→通用卡展示；异常退出项另出会话列表横幅）。只读铁律：runFirstbootCheck
    // 对存量数据零写（文件头/逐行 JSON 只读，不开库不调导入器不落缓存），报告现算现回
    // （/health 同款口径）。token 闸同 /api/lan-peers 款——报告含文件基名级存储实况，
    // 不做无鉴权 /health 同款裸奔。
    if (req.method === "GET" && url.pathname === "/api/firstboot-check") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) { res.writeHead(401).end(); return; }
      try {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(
          JSON.stringify({ ok: true, report: runFirstbootCheck({ dataDir: cfg.dataDir, orgDir: orgDir() }) }),
        );
      } catch (e) {
        res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
      }
      return;
    }
    // 同机零配置直连：本机浏览器打开 CC Deck 网页时探测本机 relay，直接拿连接参数。
    // 仅 loopback 请求放行；token 只回给可信 origin（我们的部署域/本机/本机 LAN IP 托管页），
    // 防止任意网页从 loopback 套取 token。Safari 不豁免 loopback 混合内容，会探测失败（回退手动）。
    if (req.method === "GET" && url.pathname === "/local-info") {
      const remote = req.socket.remoteAddress ?? "";
      const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
      const origin = (req.headers.origin ?? "").trim();
      const ips = localIps();
      // tauritrust（1104 用户实锤「Nova 桌面永远连接中」）：tauri.localhost 收口进可信 host。
      // 裁决（R1 随批③平台归属订正）：Tauri 壳 WebView 官方虚拟域名——Windows=WebView2
      // http(s)://tauri.localhost；macOS=Tauri1 tauri://localhost（scheme 自定义但 hostname
      // 同为 tauri.localhost——下方 hostname 判定 scheme 无关，两形态同覆盖；Tauri2 macOS
      // http://tauri.localhost 同判）。判定用 hostname 不用 origin=天然覆盖全 scheme 变体。
      // 浏览语义上恒绑定 loopback（Tauri 2 自定义协议解析到 127.0.0.1，非任意 *.localhost 通配——
      // 显式只收精确值，勿静默扩大到子域通配：*.localhost 在公共后缀表外，任意子域可被本地
      // DNS 劫持者注册形似名）。壳源特征=Origin 的 scheme∈{http,https} 且 host 恒 tauri.localhost。
      // 病灶链：Tauri 页面 fetch /local-info → hostTrusted 三不中 → 404 → 页面拿不到 token →
      // 「正在连接本机 relay」死循环（手机端 relay 健康对照实锤——桌面专属）。
      const hostTrusted = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "tauri.localhost" || ips.has(h);
      // 带 Origin（跨源页面）：白名单回显放行；无 Origin：同源 fetch / 本机进程，认 Host。
      // Host 浏览器不可伪造；能伪造的非浏览器进程本来就能直接读 token 文件，非此端点威胁面。
      let allowOrigin = "";
      // Origin:"null" 豁免已删除（P1FIX 2026-10-10，安全审计 W-AUDIT-SEC P1-1 实锤）：
      // 沙箱 iframe 的 fetch 恒带 Origin:null，豁免 = 任意网页可经 loopback 读走
      // {token,…}=主 token 连 ws 全权（Safari/Firefox 无 PNA 拦截）。桌面端自 #43 起
      // 改走 tauri command 注入 token（壳进程 reqwest 无 Origin、不经浏览器 CORS），
      // 豁免无合法消费方；合法来源仍走下方白名单（部署域/本机/LAN IP 托管页）
      if (origin) {
        try {
          const u = new URL(origin);
          if (TRUSTED_WEB_ORIGINS.includes(u.origin) || hostTrusted(u.hostname)) allowOrigin = origin;
        } catch {}
      } else {
        const host = (req.headers.host ?? "").split(":")[0];
        if (hostTrusted(host)) allowOrigin = `http://${req.headers.host}`;
      }
      if (!isLoopback || !allowOrigin) { res.writeHead(404).end(); return; }
      // #25：探测抽到 lan-ip.ts（两段式）——用户公司机实测 lan_ip:""（网卡名撞过滤词
      // 吃光全部地址），回退段无视网卡名取私网 IP。单测 tests/test-lanip.mjs
      const lanIp = detectLanIp(networkInterfaces());
      res.writeHead(200, {
        "content-type": "application/json",
        "access-control-allow-origin": allowOrigin,
        "cache-control": "no-store",
      }).end(JSON.stringify({ ok: true, port: cfg.port, token: cfg.token, lan_ip: lanIp }));
      return;
    }
    // 领取配对码（--pair CLI / /cc-deck-pair 用）：loopback + bridgeToken，
    // 与 /bridge/hook 同信任模型（能读本机 bridge.json 的进程本就可信）
    if (req.method === "POST" && url.pathname === "/api/pair-issue") {
      const remote = req.socket.remoteAddress ?? "";
      const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
      if (!isLoopback || (req.headers["x-bridge-token"] ?? "") !== cfg.bridgeToken) {
        res.writeHead(403).end();
        return;
      }
      if (!opts.pairCodes) {
        res.writeHead(501).end("pairing not enabled");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(opts.pairCodes.issue()));
      return;
    }
    // 云桥配对码（网页端首次配对用）：LAN token 鉴权，码一次性短时效
    //（pairing.ts 默认 5 分钟/CCR_PAIR_TTL_MS 可配；expires_in 随响应下发，端上动态渲染）
    if (req.method === "POST" && url.pathname === "/api/pair-code") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) {
        res.writeHead(401).end("unauthorized");
        return;
      }
      if (!opts.pairCodes) {
        res.writeHead(501).end("pairing not enabled");
        return;
      }
      // #397 CORS：网页端「本机显示配对码」从云桥域页面跨源读本机响应——
      // 与 /local-info 同款可信 origin 白名单（我们的部署域/本机/本机 LAN IP），
      // 否则浏览器静默拦截响应，领码在部署域页面必失败（#411：新域 cc-deck.* 已入白名单）
      const origin = (req.headers.origin ?? "").trim();
      const ips = localIps();
      const hostOk = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "tauri.localhost" || ips.has(h); // tauritrust：同 /local-info 收口（裁决见彼处注释）
      let acao = "";
      // Origin:"null" 豁免已删除（同 /local-info，P1FIX 2026-10-10：沙箱 iframe 可造
      // Origin:null；本端点另有 token 鉴权在前，豁免纯属多余攻击面）
      if (origin) {
        try {
          const u = new URL(origin);
          if (TRUSTED_WEB_ORIGINS.includes(u.origin) || hostOk(u.hostname)) acao = origin;
        } catch {}
      }
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (acao) headers["access-control-allow-origin"] = acao;
      // 管理员可指定码值/时长（2026-09-09）：?code=789321&ttl=1200000（毫秒，下限 60s）
      const qCode = url.searchParams.get("code") ?? undefined;
      const qTtlRaw = Number(url.searchParams.get("ttl"));
      const qTtl = Number.isFinite(qTtlRaw) && qTtlRaw > 0 ? qTtlRaw : undefined;
      res
        .writeHead(200, headers)
        .end(JSON.stringify(opts.pairCodes.issue(qCode || qTtl ? { code: qCode, ttlMs: qTtl } : undefined)));
      return;
    }
    // #393 手动通知（LAN token 鉴权）：body {session_id?, done: string[]} → 该会话（缺省
    // 取最新 WORKING/外部会话）悬浮框弹 TASK_DONE。答疑/联调实测悬浮框用
    if (req.method === "POST" && url.pathname === "/api/notify") {
      void handleNotify(req, res, mgr, cfg);
      return;
    }
    // T1 条件唤醒（DEV-43）：POST /api/wakeup——规则表 CRUD 口（arm/list/cancel），
    // token 同 /api/notify 族（LAN 面）。谓词语义与 expires 兜底见 src/wakeup.ts。
    // 服务未装配回 503 不静默。DEV-178 池件②：未装配两态分诊——旧文案宣称「唯一成因
    // CCR_WAKEUP=0」误导排障：装配已解耦 patrol 闸（DEV-54；云桥禁用只空挂外发腿不阻
    // 装配），但装配序上 ws-server 起服先于 index.ts 装配块（wakeup-api.ts 头注释同
    // 事实），boot 窗内打本口同样落此分支。按 env 分诊：CCR_WAKEUP=0=杀开关真关
    //（常驻态，启用需清 env 重启）；否则=boot 装配窗（瞬态，稍候重试即好）。
    // 可用性红线（DEV-178）：两态都照常应答本口（/health 不受此分支影响），不因
    // 未装配拒绝服务——只分诊 code/error 文案，HTTP 状态维持 503 不变。
    if (url.pathname === "/api/wakeup") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) { res.writeHead(401).end("unauthorized"); return; }
      if (req.method !== "POST") { res.writeHead(405).end("method not allowed"); return; }
      const svc = getWakeupService();
      if (!svc) {
        const notReady = process.env.CCR_WAKEUP === "0"
          ? { ok: false as const, code: "wakeup_disabled", error: "wakeup service disabled: CCR_WAKEUP=0（杀开关关闭，常驻态——启用需清该 env 并重启 relay）" }
          : { ok: false as const, code: "wakeup_boot_pending", error: "wakeup service not ready: relay 启动装配窗内（瞬态——稍候重试即可；杀开关未关，非禁用态）" };
        res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify(notReady));
        return;
      }
      let body = "";
      req.on("data", (c: Buffer) => { body += c; if (body.length > 65536) req.destroy(); });
      req.on("end", () => {
        try {
          const p = JSON.parse(body || "{}") as Record<string, unknown>;
          const action = typeof p.action === "string" ? p.action : "";
          if (action === "list") {
            // v8-M2 期望账：list 返回全量（armed＋fired/expired 留档——三态同屏可见）；
            // armed-only 语义消费方（session-manager cancel 边）走 svc.list() 不受影响
            res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, rules: svc.listAll() }));
            return;
          }
          if (action === "cancel") {
            const id = typeof p.id === "string" ? p.id : "";
            const ok = !!id && svc.cancel(id);
            res.writeHead(ok ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify({ ok }));
            return;
          }
          if (action === "arm") {
            const r = armWakeupFromHttp(p);
            if (!r.ok) { res.writeHead(422, { "content-type": "application/json" }).end(JSON.stringify(r)); return; }
            try {
              const rule = svc.arm(r.rule!);
              res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, rule }));
            } catch (e) {
              // S4（v8-M3）：组冻结态拒 arm（「组挂起中，恢复后再设期望」）——422 JSON
              // 明示拒因（外层 catch 的笼统 400 bad json 会吞拒单语义）
              res.writeHead(422, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
            }
            return;
          }
          res.writeHead(400).end('{"ok":false,"error":"action 必须是 arm|list|cancel"}');
        } catch {
          res.writeHead(400).end("bad json");
        }
      });
      return;
    }
    // [W-LINKQUALITY]（1104 用户实锤×N）链路分段遥测：POST /api/telemetry/link=端侧
    //（web/RN）断连/重连事件批量补报（断连时 ws 已死无法即时上行——补报是唯一可靠
    // 通道；token 同 /api/artifacts 口径）；GET=24h 摘要（诊断面数据源）。src 白名单
    // 收口（bridge 段 relay 自记——端侧伪造拒收），ts 越界（>7 天）拒行。
    if (url.pathname === "/api/telemetry/link") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) { res.writeHead(401).end("unauthorized"); return; }
      if (req.method === "POST") {
        let lqBody = "";
        req.on("data", (c: Buffer) => { lqBody += c; });
        req.on("end", () => {
          try {
            // [W-LINKQUALITY-R1]（A审 P0）：主链已改 ws 帧命令（COMMAND_TELEMETRY_LINK，
            // web-lan/web-cloud/rn 四形态一条链）；本 HTTP 口降级为**调试口**——校验/
            // 去重/落账与帧命令共用 ingestLinkEvents 单口（含 connect 形态收编+指纹去重）
            const body = JSON.parse(lqBody || "{}") as { events?: unknown[] };
            const r = ingestLinkEvents(cfg.dataDir, body.events);
            res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(r));
          } catch (e) {
            res.writeHead(400).end("bad request: " + String(e instanceof Error ? e.message : e).slice(0, 80));
          }
        });
        return;
      }
      if (req.method === "GET") {
        const winMs = Math.min(Math.max(Number(url.searchParams.get("windowMs")) || 86_400_000, 3_600_000), 7 * 86_400_000);
        // B3（DEV-107）：加挂手机腿（src=rn）7 天窗专面——全源聚合里手机问题被桥腿
        // 噪声稀释；channel 分键定罪＋tail 事件断网/切网直接回放（取证基建）
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ ...linkSummary(cfg.dataDir, winMs), phone: linkPhoneSummary(cfg.dataDir) }),
        );
        return;
      }
      res.writeHead(405).end("method not allowed");
      return;
    }
    // W-CMDIMPL ③（#216，设计 §3.2）：POST /api/release——发版编排三 action（主 token
    // 鉴权与 /api/org 同级）。仅本机语义：无发版环境返回 no_release_env+relay_source
    //（UI 置灰）。RELEASE_PROGRESS/DONE/FAILED 三事件经 bus 出（PROGRESS 段落级节流）。
    if (req.method === "POST" && url.pathname === "/api/release") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) { res.writeHead(401).end("unauthorized"); return; }
      let body = "";
      req.on("data", (c: Buffer) => {
        body += c;
        if (body.length > 262144) req.destroy();
      });
      req.on("end", () => {
        try {
        const payload = JSON.parse(body) as Record<string, unknown>;
        const action = typeof payload.action === "string" ? payload.action : "";
        const rel = getReleaseModule(bus, cfg.dataDir);
        if (!releaseInitDone) {
          releaseInitDone = true;
          rel.markInterrupted(); // §7：relay 重启时进行中 run 标 interrupted（不复活子进程）
          rel.notifyConfirmHook = (text) => {
            try { mgr.notifyLeaderSystem(`[发版失败] ${text}`); } catch {}
          };
        }
        if (action === "config-get") {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, data: { ...rel.configGet().data, relay_source: (opts.relayName?.() ?? "") } }));
          return;
        }
        if (action === "config-set") {
          const r = rel.configSet(payload);
          res.writeHead(r.ok ? 200 : 422, { "content-type": "application/json" }).end(JSON.stringify(r));
          return;
        }
        if (action === "run") {
          const r = rel.run(payload);
          if (r.ok) { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, data: { ...r.data, relay_source: (opts.relayName?.() ?? "") } })); }
          else {
            const noEnv = r.error === "no_release_env";
            res.writeHead(noEnv ? 503 : 422, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: r.error, ...(noEnv ? { relay_source: (opts.relayName?.() ?? "") } : {}) }));
          }
          return;
        }
        res.writeHead(400).end('{"ok":false,"error":"action 必须是 config-get|config-set|run"}');
        } catch {
          res.writeHead(400).end("bad json");
        }
      });
      return;
    }
    // #199 A 对端：CLI Stop 钩子外报（~/.claude/hooks/turn-report.mjs）。LAN 本机回环
    // 专用（钩子只打 127.0.0.1），无 token 面（回环即信任边界——与 /api/notify 同款
    // 本机口径）；body {sid, key, transcript_size, at}。PM→重跑值守+三账对账；
    // worker→60s 去重+worker_done 边沿。失败 relay 侧不回 5xx（钩子已 spool，回 200
    // 防重报风暴——接受窗语义：收到即受理）
    if (req.method === "POST" && url.pathname === "/api/turn-report") {
      // R3-P2-a③（r2-a 审随批建议）：回环校验——线二复活后该端点升值为「PM 注入触发
      // 器+去重占坑器」，托管 worker 群全打此口；钩子只打 127.0.0.1（回环即信任边界），
      // 非回环来源拒 403（原「绑全网卡+零校验」面随端点升值放大）
      const ra = req.socket.remoteAddress ?? "";
      const isLoop = ra === "127.0.0.1" || ra === "::1" || ra === "::ffff:127.0.0.1";
      if (!isLoop) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "loopback only" }));
        return;
      }
      let trBody = "";
      req.on("data", (c: Buffer) => { trBody += c; });
      req.on("end", () => {
        try {
          const body = JSON.parse(trBody || "{}") as { sid?: string; key?: string };
          const sid = String(body.sid ?? "");
          const key = String(body.key ?? "");
          if (sid && key) (mgr as unknown as { handleTurnReport(s: string, k: string): boolean }).handleTurnReport(sid, key);
        } catch { /* 受理即 200 */ }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    // Artifacts 产物中心（2026-09-14）：CLI 把输出物写 ~/.cc-deck/artifacts/ 即对全部
    // 客户端可见——列表 JSON + 静态服务（ui-review 汇总页亦由此分发，外网经 ECS 转发）
    if (req.method === "GET" && url.pathname === "/api/artifacts") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) {
        res.writeHead(401).end("unauthorized");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ ok: true, artifacts: listArtifacts() }));
      return;
    }
    // chainrecall MVP（1104 用户令，架构升级期二）：只读链式召回——上下文当缓存管，
    // 任务书/回执写「见 recall:<id>」，端上按 id 取回 {kind, 摘要≤80, 关联[]}。
    // id 路由四类对象（会话/板卡/派单/回执文件），关联只用既有账面事实（零写账、
    // 权限走既有 token——与 /api/artifacts 同款）。hop=2 展开第二跳（板卡→派单→回执）。
    // W-BOARDV2（1111 定调「看板=查表投影」）：单板投影只读端点——PM/端上按需拉取
    // 每卡投影泳道+黑板全链生命周期。token 鉴权同 /api/artifacts 族（读面既有口径）。
    // 投影失败=空卡清单+error 键（不 5xx：读面降级安全，端上回落 base_status）。
    if (req.method === "GET" && url.pathname === "/api/board-projection") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) {
        res.writeHead(401).end("unauthorized");
        return;
      }
      const gid = (url.searchParams.get("gid") ?? "").trim();
      if (!gid) {
        res.writeHead(400, { "content-type": "application/json" })
          .end(JSON.stringify({ ok: false, error: "缺 gid 参数（?gid=<组id>&token=…）" }));
        return;
      }
      try {
        const projection = projectBoard(gid);
        res.writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ ok: true, projection }));
      } catch (e) {
        res.writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e), projection: { gid, generated_at: 0, source: "dispatch-log-projection", cards: [] } }));
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/recall") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) {
        res.writeHead(401).end("unauthorized");
        return;
      }
      const q = (url.searchParams.get("id") ?? "").trim();
      if (!q) {
        res.writeHead(400, { "content-type": "application/json" })
          .end(JSON.stringify({ ok: false, error: "缺 id 参数（?id=<对象id>，可加 &kind=session|card|dispatch|receipt&hop=1|2）" }));
        return;
      }
      const hop = url.searchParams.get("hop") === "2" ? 2 : 1;
      const node = recallResolve(q, {
        kind: url.searchParams.get("kind") ?? undefined,
        hop,
        sessions: () => mgr.snapshot(),
      });
      if (!node) {
        res.writeHead(404, { "content-type": "application/json" })
          .end(JSON.stringify({ ok: false, error: `id 未命中四类对象（session/card/dispatch/receipt）：${q}` }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ ok: true, hop, node }));
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith("/artifacts/")) {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) {
        res.writeHead(401).end("unauthorized");
        return;
      }
      // #29（A-P2）：%ZZ 畸形编码让 decodeURIComponent 抛 URIError——未捕获会炸掉整个
      // http server request 回调（进程级风险），400 兜底
      let artName: string;
      try {
        artName = decodeURIComponent(url.pathname.slice("/artifacts/".length));
      } catch {
        res.writeHead(400).end("bad encoding");
        return;
      }
      if (!serveArtifact(artName, res)) {
        res.writeHead(404).end("not found");
      }
      return;
    }
    // 2026-09-19 输出物原地登记（意图声明制）：交付物写到它本该在的地方（项目
    // docs/ 等），agent 完成交付后 POST 登记原路径——文件不搬动，看板只记
    // path/size/时间。归因：#227 起 session_id 优先（deliver 脚本自动携带 Bash 环境的
    // CLAUDE_CODE_SESSION_ID，hook 上下文经 CC_DECK_SESSION_ID 透传）——精确挂账；
    // 无身份（手动终端调用）回落 cwd 前缀匹配最近活跃会话（见 deliverByCwd）
    if (req.method === "POST" && url.pathname === "/api/deliver") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) {
        res.writeHead(401).end("unauthorized");
        return;
      }
      let body = "";
      req.on("data", (c: Buffer) => {
        body += c;
        if (body.length > 8192) req.destroy();
      });
      req.on("end", () => {
        try {
          const { path: p, cwd, session_id: sid } = JSON.parse(body) as {
            path?: unknown; cwd?: unknown; session_id?: unknown;
          };
          if (typeof p !== "string" || !p.trim()) {
            res.writeHead(400, { "content-type": "application/json" }).end('{"ok":false,"error":"path 必填"}');
            return;
          }
          const validated = validateDeliverablePath(p);
          if (!validated.ok) {
            res.writeHead(400, { "content-type": "application/json" })
              .end(JSON.stringify({ ok: false, error: validated.error }));
            return;
          }
          const c = typeof cwd === "string" && cwd ? cwd : p;
          // #72A0FIX2：校验闸快照随签名穿透进登记侧——mgr 不再二次 stat（TOCTOU
          // 剩余段收口），unverified 标记由登记侧落账（deliverables.json + 账面）
          const r = typeof sid === "string" && /^[A-Za-z0-9-]{8,64}$/.test(sid)
            ? mgr.deliverBySession(sid, c, validated.path, validated)
            : mgr.deliverByCwd(c, validated.path, validated);
          // #72A0（P1-1B）：校验闸已在 open+fstat 同一时刻采集 stat 快照并标记
          // symlink 分量（unverified——原地交付合法不拒绝，目标元数据不当文件本体
          // 口径）；标记随响应回传供调用方核对
          const respBody = r.ok && validated.unverified ? { ...r, unverified: true } : r;
          // [W-DUTYWIRE]（1105 断档第三现）：审查回执落盘边（review-*.md 登记成功）→
          // duty feed——值守 PM 被唤醒读审查（派单审查闸 P0/P1 修复后才收割，回执到
          // =PM 该动了）；空位入 pending。尽力而为不阻断登记响应。
          if (r.ok && /(^|\/)review-[^/]+\.md$/i.test(validated.path.replace(/\\/g, "/"))) {
            try { mgr.emitDutyFeedEvent("review-receipt", `审查回执落盘：${validated.path.split("/").pop()}`); } catch { /* 尽力而为 */ }
            // W2-6（DEV-104）：结构化四段式解析→机械返修单注入交付会话（notifyConfirm
            // 既有通道）；审查者不按格式写→降级原文注入不阻断，全模式 chain-audit 留痕。
            // 尽力而为：注入链任何结果不影响登记响应。
            try { mgr.injectReviewRework(validated.path); } catch { /* 尽力而为 */ }
          }
          res.writeHead(r.ok ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(respBody));
        } catch {
          res.writeHead(400).end("bad json");
        }
      });
      return;
    }
    // #26 M2 分诊指令通道（Leader 会话有 Bash，分诊决策 = 执行 org CLI → 此处）：
    // POST /api/org?token=...  body { action, ...payload }，action 全集见
    // session-manager.orgAction（status/project-create/project-status/project-tier/
    // suggest-hold/dispatch/board/project-detail；M3 追加 rate/tag——路由表评鉴，
    // Leader 手动记 good/bad 与技能标签；#26 补章追加 member-retire/member-add——
    // 编制面执行动作）。鉴权循 deliver 先例（主 token）。
    // 用户端决议不经此（走 WS COMMAND_ORG_CONFIRM）——Leader 只提案不决议。
    // M1/M2 审查轮：白名单强制上述口径——confirm-decide 属人类决议面，HTTP 放行
    // 等于允许读过 token 的进程（含 Leader/被注入的 worker）自批确认卡，绕过
    // 「用户是指挥/验收者」的确认门槛（此前只是注释声明，未强制）
    // W-RATELIMIT429：轻量状态端点（token 鉴权）——bin 侧 leader-dispatch 派单前
    // 并发提示数据源（workers_running=在编活 worker 数；cap=全局帽）。只读无副作用。
    // W-DISPATCHFIX（1120 治本单·验收①）：真活性分叉下发——workers_running 是 status
    // 口径（含死透滞留 WORKING 的假位），workers_real_active 是进程/帧复合真值（0=池
    // 空窗，排队即死等形态——leader-dispatch/PM 据此预判，不再被「都在忙」表象骗）。
    if (req.method === "GET" && url.pathname === "/api/state") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) {
        res.writeHead(401).end("unauthorized");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        ok: true,
        workers_running: mgr.activeManagedCount(),
        workers_real_active: mgr.realActiveManagedCount(),
        cap: workerConcurrencyCap(),
        queued: mgr.dispatchQueueSize(),
      }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/org") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) {
        res.writeHead(401).end("unauthorized");
        return;
      }
      let body = "";
      req.on("data", (c: Buffer) => {
        body += c;
        if (body.length > 65536) req.destroy(); // 派单 prompt 可长，64KB 上限
      });
      req.on("end", () => {
        try {
          const { action, ...payload } = JSON.parse(body) as { action?: unknown };
          if (typeof action !== "string" || !action.trim()) {
            res.writeHead(400, { "content-type": "application/json" }).end('{"ok":false,"error":"action 必填"}');
            return;
          }
          // 决议类动作不开放 HTTP（Leader 提案面）；未来新增 orgAction 动作默认
          // 也不放行，需显式加白名单（防决议面被新动作意外扩大）
          const ORG_HTTP_ACTIONS = new Set([
            "status", "project-create", "project-status", "project-tier", "suggest-hold",
            "dispatch", "board", "project-detail", "rate", "tag",
            "chain", // #92 W-NOTIFY2 D：派发回执链时间线只读查询（非决议类）
            "member-retire", "member-add", // #26 补章：编制面执行动作（可逆：复拉走 member-add），非决议类
            "cap-set", // [CHAOS-G1 修]（chaos 三轮实锤，#212 坑同族）：组级帽上调——编制面执行动作（可逆+case 内自带排水），与 WS 咽喉同步放行；未放行前「先调 headcount_cap」指引在生产无路可走
            "dissolve", // [W-TEAMDISSOLVE]：团队解散（非决议类——确认门槛在 UI 输组名弹窗=用户主权面；在途/防自毁闸在 case 内；项目保留仅团队层解除，非结项）
            // W-EXPP1 经验库动作（非决议类：写入面走经验库自身硬校验+软上限+漏斗审计
            // 行，无用户决策卡语义；exp-list/exp-export 只读——org exp 子命令的 HTTP 面）
            "exp-append", "exp-bump", "exp-retire", "exp-restore", "exp-list",
            "auth-bypass", // W-PERMERR：授权位写入口（org CLI 专用；on/off 均非决议类——写/撤授权文件）
            // W-EXPP2 面板组合动作（D1-6 补申报/改归组）：HTTP 面与 WS 面同权开放
            "exp-regroup",
            // W-EXPP1 追加：导出备份/导入恢复（导入整读校验+零半写在 store 层）
            "exp-export", "exp-import",
            // W-KWP1 件三：岗位模板库只读查看（org role list/show 的 HTTP 面）+
            // W-ROLE-BUILDER 写面（role-upsert：缺省=建岗提案出确认卡零写入，用户 ✓ 后
            // applyConfirmEffects 落库——HTTP 面不认 direct，直写仅 org CLI 用户主权面）
            "role-list", "role-show", "role-upsert",
            // W-RULES1 团队规则库（org/rules.json 的 HTTP 面 = org rule 子命令）：直写
            // 面带 direct 标记（用户 CLI 主权面，org exp append 同款信任级）；缺省=
            // 提案出确认卡（零写入，决议仍走用户端——rule-append 不给 HTTP 开直批口，
            // 入库动作在用户 ✓ 后 applyConfirmEffects 落，Leader 无法自批）
            "rule-append", "rule-list", "rule-retire", "rule-supersede",
            // W-RULES1 升格（经验→规则复制，拍板 #5；org rule promote 的 HTTP 面）
            "exp-promote",
            // W-CMDIMPL ①（#216，设计 §1.1）：收割机器闸——纯机械只读+命令建议打印，
            // 零写入/无确认卡语义，信任级低于 dispatch（写面）非决议类，可开 HTTP。
            // WS 面同权开放（orgAction 单漏斗 case 同名——W-RULES2 的 P1 教训不复发）
            "harvest-check",
            // X0 建队完善批（PRD v0.3 §4.6/§4.7，org CLI 新面）：join=自荐入编只出
            // member-join 待确认卡（零直写，决议仍走用户端——非决议类）；pm-claim=
            // 值守位接管写 duty.json（信任级同 dispatch 写面：token 已鉴权的本机
            // CLI）；log-append=台账补录审计行（exp-append 同级）；agent-teams=
            // 实验特性协助（check 只读，on 写 settings env 段——CLI 由用户亲手运行）
            "join", "pm-claim", "pm-release", "log-append", "agent-teams", "dispatch-remote", "xmsg-status",
            // W-ORG-DEFECTS 件3（2026-11-01）：held 卡上锁/破锁（board-hold/board-release
            // 的 HTTP/WS 面）——hold=流程扣留位写面（PM 工具/通知一键破锁），非决议类
            //（无确认卡语义；破锁动作有 hold-release 审计帧全链可查）。
            "board-hold", "board-release",
            // W-REVIEWSEAT（1105 用户拍板）：评审池配置读写面（get=设置页数据源含模型
            // 分布；set=动态调整热生效——非决议类，配置语义同 rules 直写档）
            "review-seat-get", "review-seat-set",
            // W-PRREVIEW（期一④ PR 互审，1104 拍板）：review-route=互审员路由**只读查询**
            //（零派发零台账，同 chain 信任级）；review-ledger=PR 审查期台账段行写面
            //（leader-harvest PM 工具调用，log-append 同级审计行——非决议类：审查/收割
            // 决议仍留 PM 与用户端，本动作只记时序）。HTTP+WS 同权（orgAction 单漏斗）。
            "review-route", "review-ledger",
            // W-PMRESOURCE-V1（#106 件2）：PM 子代理任务台账单口（register/done/fail/
            // list——PM 工具面非决议类，review-route 同信任级；断档处置卡由件3 扫描面
            // notifyConfirm 推送不经此）。leader-subagent 工具与 org CLI 共用本口。
            "subagent-report",
            // W-WATCHAGENT R1（1104 用户令）：巡查阈值调整建议——恒出确认卡（零直写：
            // HTTP 面剥 direct，巡查员/PM/CLI 提案统一「建议+人批」，决议走用户端
            // confirm-decide；词表+值域闸在 orgAction case 内）。非决议类（本动作自身
            // 零副作用，副作用在 ✓ 后 applyConfirmEffects）。
            "patrol-suggest",
            // prchip（1104 用户问「pr 审查在泳道里有体现吗」）：PR 徽章上报——PM 收割/
            // worker 交付时把 PR URL+状态快照写板卡+台账（板面 chip 数据源）。快照值
            // 语义（relay 不查 GitHub），board-hold 同级写面非决议类。
            "pr-report",
            // v8-M3-S1（t-b563dc2a）：上游规划队列（org queue write/list/hold/unhold/
            // release 的 HTTP 面）——队列管理写面非决议类（无确认卡语义：入队过闸/查
            // 视图/暂停恢复都是文件域记账）；release=派发动作 dispatch 同级信任（token
            // 已鉴权的本机 CLI；下游触顶自动落编制排队=既有链）。非决议类注释惯例同
            // member-add/exp 族。
            "plan-queue",
          ]);
          if (!ORG_HTTP_ACTIONS.has(action.trim())) {
            res.writeHead(403, { "content-type": "application/json" }).end(
              JSON.stringify({ ok: false, error: `action「${action.trim()}」不开放 HTTP 通道（决议类只走用户端确认卡）` }),
            );
            return;
          }
          const httpPayload: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
          delete httpPayload.direct; // P1-①修：HTTP 面剥 direct——role-upsert 恒走确认卡（原注释宣称的边界现在成立，CLI 用户主权面不受影响）
          const r = mgr.orgAction(action.trim(), httpPayload);
          res.writeHead(r.ok ? 200 : 422, { "content-type": "application/json" }).end(JSON.stringify(r));
        } catch {
          res.writeHead(400).end("bad json");
        }
      });
      return;
    }
    // #125 验收单在线表单：GET /acceptance/<id> 出自包含表单页，POST /api/acceptance
    // 收勾选结果落 data/acceptances/<id>.results.json。鉴权=登记白名单（id 32hex 必须
    // 命中已登记文件）+ 限流；不使用 relay 主 token——填表链接永不携带主 token。
    if (req.method === "GET" && url.pathname.startsWith("/acceptance/")) {
      const id = url.pathname.slice("/acceptance/".length).replace(/\/+$/, "");
      if (!serveAcceptancePage(id, res)) res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    // #175 云版表单页：apiPath 烙成 CF Worker 的 /view/acceptance-<id>.results.json
    //（提交落 KV、relay 回流），出单工具 curl 本端点拿 HTML 后上传 KV——公司网浏览器
    // 经 https://cc.humumu.online/view/acceptance-<id>.html 打开填写。页面无密钥可公开。
    if (req.method === "GET" && url.pathname.startsWith("/acceptance-cloud/")) {
      const id = url.pathname.slice("/acceptance-cloud/".length).replace(/\/+$/, "");
      const apiPath = `/view/acceptance-${id}.results.json`;
      if (!serveAcceptancePage(id, res, apiPath)) res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/acceptance") {
      let body = "";
      req.on("data", (c: Buffer) => {
        body += c;
        if (body.length > 65536) req.destroy();
      });
      req.on("end", () => {
        try {
          const { id, rows } = JSON.parse(body) as { id?: unknown; rows?: unknown };
          const acc =
            typeof id === "string" && ACCEPTANCE_ID_RE.test(id) ? loadAcceptance(id) : null;
          if (typeof id !== "string" || !acc) {
            res.writeHead(404, { "content-type": "application/json" }).end('{"ok":false,"error":"验收单不存在"}');
            return;
          }
          if (rateLimited(id)) {
            res.writeHead(429, { "content-type": "application/json" }).end('{"ok":false,"error":"提交太频繁"}');
            return;
          }
          const ua = String(req.headers["user-agent"] ?? "");
          const err = saveResult(id, { rows }, ua);
          if (err) {
            res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: err }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
          // #138 回填自动回流：按出单时盖进记录的 cwd 归因到会话推 system 行（详见
          // notifyAcceptanceRefill；与 #175 云回流共用同一条通知路径）
          notifyAcceptanceRefill(acc, rows, mgr);
          mgr.settleAcceptanceResult(id); // M12-7 收单归因回写（幂等，与云回流同口径）
          // #184 状态即时广播：LAN 提交落盘即推（云回流走 poll tick 的签名对账）
          emitAcceptancesUpdated(bus);
          mgr.refreshPendingUserActions(); // [W-AWAITUSER] 源③挂点：回填即出聚合清单（帧驱动减项）
        } catch {
          res.writeHead(400, { "content-type": "application/json" }).end('{"ok":false,"error":"bad json"}');
        }
      });
      return;
    }
    // #448 插件可选能力配置（设置「插件」页三开关）：读写 ~/.cc-deck/config.json 的
    // taskGuard/qNotify/restorePoint。hooks（guard-stop/guard-context）与本端点共用该
    // 文件为单一事实源；缺省 taskGuard=false / qNotify=true / restorePoint=false。
    // 鉴权与 CORS 与 /api/pair-code 同款（LAN token + 部署域白名单 + #43 回环豁免）；
    // POST 参数走 query（?taskGuard=1）避免跨源 JSON body 触发预检。
    // W-ENGDIST-A 件①：引擎一键安装（POST 启动/GET 轮询进度）——npm 三引擎+trae 全链
    // （含补丁自动应用）；同引擎 running 拒重复启动（409 语义返回现态）。鉴权同 plugin-config。
    if (url.pathname === "/api/engine-install" && (req.method === "POST" || req.method === "GET")) {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) {
        res.writeHead(401).end("unauthorized");
        return;
      }
      if (req.method === "GET") {
        const engine = url.searchParams.get("engine") ?? "";
        const st = engine ? getEngineInstall(engine) : null;
        if (!st) { res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "无该引擎的安装记录" })); return; }
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ ok: true, state: st }));
        return;
      }
      let body = "";
      req.on("data", (c) => { body += c; if (body.length > 4096) req.destroy(); });
      req.on("end", () => {
        try {
          const { engine } = JSON.parse(body || "{}") as { engine?: string };
          if (!engine) { res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "缺 engine" })); return; }
          const r = startEngineInstall(String(engine));
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
            .end(JSON.stringify({ ok: true, started: r.started, state: r.state }));
        } catch (e) {
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
        }
      });
      return;
    }
    if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/plugin-config") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) {
        res.writeHead(401).end("unauthorized");
        return;
      }
      void handlePluginConfig(req, res, bus, mgr);
      return;
    }
    // Slash 命令列表（手机/网页输入联想）：内置表 + 用户级 ~/.claude/commands +
    // 项目级 <cwd>/.claude/commands（cwd 经 LAN token 鉴权后信任，与 WS 命令同信任级）
    if (req.method === "GET" && url.pathname === "/api/commands") {
      if ((url.searchParams.get("token") ?? "") !== cfg.token) {
        res.writeHead(401).end("unauthorized");
        return;
      }
      const cwd = url.searchParams.get("cwd") ?? "";
      const custom = [
        ...listCustomCommands(join(homedir(), ".claude", "commands"), "user"),
        ...(cwd ? listCustomCommands(join(cwd, ".claude", "commands"), "project") : []),
      ];
      // 自定义命令同名覆盖内置
      const seen = new Set(custom.map((c) => c.name));
      const commands: SlashCommand[] = [
        ...custom,
        ...BUILTIN_COMMANDS.filter((c) => !seen.has(c.name)).map((c) => ({ ...c, source: "builtin" as const })),
      ];
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
        .end(JSON.stringify({ ok: true, commands }));
      return;
    }
    res.writeHead(404).end("not found");
  });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    console.log(`[ws-upgrade] from=${req.socket.remoteAddress} path=${url.pathname}`);
    if (url.pathname !== "/ws") {
      console.log(`[ws-upgrade] reject: bad path`);
      socket.destroy();
      return;
    }
    // #316 手表配对信道：?pair=1 无 token（手表 mDNS 发现后走此路，等手机比对 6 位码授权）。
    // 连接标记 pairing=true：不订事件、不收命令，授权通过才把 token 发给它自行重连正规信道
    const pairing = url.searchParams.get("pair") === "1";
    if (!pairing && (url.searchParams.get("token") ?? "") !== cfg.token) {
      console.log(`[ws-upgrade] reject: token mismatch`);
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    console.log(`[ws-upgrade] accepted${pairing ? " (pairing)" : ""}`);
    const connUaStr = String(req.headers["user-agent"] ?? ""); // conn-page-v2 件③：UA 供连接设备台账分类
    wss.handleUpgrade(req, socket, head, (ws) => {
      connUa.set(ws, connUaStr);
      wss.emit("connection", ws, url);
    });
  });

  // ── #316 手表配对池：PAIR_REQUEST/PAIR_RESOLVED 是瞬态帧（seq:0 不进 EventBus，
  // 不落 events.ndjson），只直播给 LAN 已鉴权客户端；授权命令同样只在 ws-server 层消化
  const PAIR_TTL_MS = 120_000;
  const watchPairings = new Map<
    string,
    { name: string; code: string; ws: WebSocket; timer: ReturnType<typeof setTimeout> }
  >();
  const lanBroadcast = (obj: unknown): void => {
    const text = JSON.stringify(obj);
    for (const client of wss.clients) {
      if ((client as ClientWs).pairing) continue;
      if (client.readyState === WebSocket.OPEN) client.send(text);
    }
  };
  const pairResolvedFrame = (requestId: string, decision: "allow" | "deny" | "timeout") =>
    lanBroadcast({ seq: 0, session_id: "", ts: Date.now(), type: "PAIR_RESOLVED", payload: { request_id: requestId, decision } });
  function resolvePairing(requestId: string, decision: "allow" | "deny" | "timeout"): void {
    const p = watchPairings.get(requestId);
    if (!p) return;
    watchPairings.delete(requestId);
    clearTimeout(p.timer);
    try {
      if (decision === "allow") p.ws.send(JSON.stringify({ type: "PAIR_OK", token: cfg.token }));
      else if (decision === "deny") p.ws.send(JSON.stringify({ type: "PAIR_DENY" }));
      else p.ws.send(JSON.stringify({ type: "PAIR_TIMEOUT" }));
    } catch {}
    // 给帧留出 flush 时间再关；watch 拿到 token 自行断开重连正规信道
    setTimeout(() => {
      try {
        p.ws.close();
      } catch {
        try {
          p.ws.terminate();
        } catch {}
      }
    }, 400);
    pairResolvedFrame(requestId, decision);
    console.log(`[pair] watch pairing ${requestId} -> ${decision}`);
  }
  function startWatchPairing(ws: WebSocket, url: URL): void {
    // 未鉴权标记必须最先打：池满拒绝路径也要带着它走（close 握手可被扣住 ~30s，
    // 期间 bus/lanBroadcast 会把全部会话事件漏给这条连接——#316 审查 Critical）
    (ws as ClientWs).pairing = true;
    if (watchPairings.size >= 5) {
      // 并发待配对池上限：防 LAN 内恶意设备刷请求轰炸手机弹窗
      try { ws.send(JSON.stringify({ type: "PAIR_DENY", reason: "配对请求过多，请稍后再试" })); } catch {}
      try { ws.close(); } catch {}
      return;
    }
    const requestId = randomUUID();
    const name = (url.searchParams.get("name") ?? "手表").slice(0, 24);
    const code = String(Math.floor(100000 + Math.random() * 900000));
    const entry = { name, code, ws, timer: setTimeout(() => resolvePairing(requestId, "timeout"), PAIR_TTL_MS) };
    watchPairings.set(requestId, entry);
    ws.on("close", () => {
      // 手表放弃（断开）：清池并通知手机收弹窗
      if (watchPairings.get(requestId)?.ws === ws) {
        watchPairings.delete(requestId);
        clearTimeout(entry.timer);
        pairResolvedFrame(requestId, "timeout");
      }
    });
    try {
      ws.send(JSON.stringify({ type: "PAIR_PENDING", request_id: requestId, code, expires_in: Math.floor(PAIR_TTL_MS / 1000) }));
    } catch {}
    lanBroadcast({
      seq: 0, session_id: "", ts: Date.now(), type: "PAIR_REQUEST",
      payload: { request_id: requestId, name, code, expires_in: Math.floor(PAIR_TTL_MS / 1000) },
    });
    console.log(`[pair] watch pairing request id=${requestId} name=${name}`);
  }

  wss.on("connection", (ws: WebSocket, url: URL) => {
    const clientId = `web-${connectionCounter++}`;
    (ws as ClientWs).isAlive = true;
    (ws as ClientWs).clientId = clientId;
    ws.on("pong", () => {
      (ws as ClientWs).isAlive = true;
    });
    ws.on("error", () => undefined);

    if (url.searchParams.get("pair") === "1") {
      startWatchPairing(ws, url);
      return;
    }

    // conn-page-v2 件③：已鉴权客户端入设备台账（写盘尽力而为不炸连接主链）
    try {
      const dev = touchDevice(cfg.dataDir, connUa.get(ws) ?? "", url.searchParams.get("dev_name") ?? undefined);
      onlineDeviceIds.set(ws, dev.id);
      ws.on("close", () => onlineDeviceIds.delete(ws));
    } catch { /* 台账尽力而为 */ }

    const lastSeq = Number(url.searchParams.get("last_seq") ?? "0") || 0;
    // W-MODE：replay 补发同样滤锚卡 SESSION_CREATED（no-leader 态重连不复活锚卡；
    // 其余帧端上无卡自然无操作）
    const replay = lastSeq > 0 && !bus.isBeyondBuffer(lastSeq) ? bus.replayAfter(lastSeq).filter((env) => !mgr.suppressLeaderEvent(env)) : null;
    // 落后太多 = 客户端冷启动（内存空但 localStorage 存着旧 seq）：增量事件只能更新
    // 已知会话、建不出列表，且上千帧补发挤占带宽——超过阈值直接 SNAPSHOT 全量重建
    if (replay && replay.length <= REPLAY_FAST_MAX) {
      for (const env of replay) ws.send(JSON.stringify(env));
      // #265 增量续传对账：快路径无 SNAPSHOT，补发 SESSIONS_RECONCILE 清集合外陈旧卡
      ws.send(JSON.stringify(buildSessionsReconcile(mgr, opts.relayName?.())));
      // boardfresh 治本：板摘要对账（BOARD_UPDATED 瞬态不进缓冲，断连窗板变更补不到）
      const bd = buildBoardsDigest();
      if (bd) ws.send(JSON.stringify(bd));
    } else {
      // #408 大帧根治：日志不再全量内联（随历史膨胀，实测 3 会话即 0.63MiB，规模
      // 上去必撞 CF 桥 1MiB 单帧硬限），改预算装配（每会话最近 K 条 + 总字节上限，
      // 与云通道同一构建）。客户端 timelines 接受截断语义；logs_truncated 标记供 UI 提示
      // W-INJECT 问题④：LAN 直连走宽窗（4MB/1200）——重启/冷启动后面板转录不再被
      // #408 云端安全窗口（50 条/会话）替换出「历史回滚数小时」；云端 buildSnapshotLogs()
      // 默认值不动（CF 桥 1MiB 单帧硬限）
      const snapLogs = mgr.buildSnapshotLogs(SNAPSHOT_LOGS_LAN.budgetBytes, SNAPSHOT_LOGS_LAN.perSessionCap);
      const snapshot: Envelope = {
        seq: bus.lastSeq(),
        session_id: "",
        ts: Date.now(),
        type: "SNAPSHOT",
        payload: {
          // W-SRC2 #134：每条会话随 SNAPSHOT 自报 relay_source（=本 relay 显示名）——
          // 聚合端零拼装（此前全靠客户端三处补丁打标：t25fix/B4 桥/B2 建卡，存量卡/
          // 打标时序竞态漏标=用户 1016/1021 两报根因）。旧客户端 session.relay_source
          // 客户端打标有 `|| srcTag`/`if (!s.relay_source)` 守卫=自带字段自动优先，
          // 向前兼容零改
          sessions: (() => { const sessionsArr = withRelaySource(mgr.snapshot(), opts.relayName?.()); (globalThis as any).__bootSnapSessions = sessionsArr; return sessionsArr; })(),
          // conn-page-v2 件③：客户端台账随快照（设置页「客户端」模块渲染源；旧端
          // 无消费面零影响——端上以字段存在性判能力）
          relay_devices: listDevices(cfg.dataDir, new Set([...onlineDeviceIds.values()])),
          acct_relays: ((globalThis as any).__ccAcctRelays?.() ?? []), // W-ACCOUNT：同账号电脑（其他电脑卡自动行数据源——index.ts 挂口注入 CloudClient.acctRelays）
          acct_bound: !!cfg.accountToken, // W-ACCOUNT 件三补：relay 已绑账号标记（console 无 localStorage 凭据时触发再水化——SSH 装机/清存储/新浏览器免手登）
          logs: snapLogs.logs,
          ...(Object.keys(snapLogs.logs_truncated).length ? { logs_truncated: snapLogs.logs_truncated } : {}),
          server_time: Date.now(),
          schema_version: SNAPSHOT_SCHEMA_VERSION,
          // bootfast2（移交§三）：boot 相位——listen 先起后数据渐进加载期端上可感
          //（「已连接，数据加载中」替代「relay 未启动」空屏）；loaded=当前会话数
          boot: { phase: mgr.bootDataReady ? ("ready" as const) : ("loading" as const), loaded: ((globalThis as any).__bootSnapSessions as unknown[] | undefined)?.length ?? 0 },
          // W-REVIEWSEAT：评审池配置+池现状随 SNAPSHOT（设置页首屏数据源；REVIEW_SEAT_UPDATED 增量）
          review_seat: reviewSeatSnapshotPayload(), // P2-1：复用上 sessions 数组（snapshot() 全量 clone 成本×2 根除）
          homedir: homedir(),
          // relay 本机平台（#8：手机端 NewSessionModal 自适应路径文案/盘符拦截依据；
          // #117 教训——云通道快照同名字段必须同步，云桥手机才收得到）
          platform: process.platform,
          models: listModels(mgr.cfg.model),
          // #71 输出物开关：恒布尔随快照下发（旧客户端忽略未知键），三端 tab 据此显隐
          deliverables: readPluginConfig().deliverables,
          // W2-1 用量额度（DEV-71）：订阅额度快照（quota-watch 采集，index.ts 挂
          // __ccQuotaPayload 读口——云通道 cloud-client 同源读，#117 教训）。null=
          // 总闸关（端上微条隐藏）；缺席=旧 relay（能力位语义，deliverables 同口径）
          usage_quota: ((globalThis as any).__ccQuotaPayload?.() ?? null),
          // #137 三步方案②：验收单待填态汇总（云通道 cloud-client 同步携带）
          acceptances: listAcceptances(),
          // #212 允许并记住：已记规则全量（设置页「记住的规则」列表数据源；
          // 空数组也下发——端上以字段存在性判断能力，与 deliverables 同口径）
          allow_rules: mgr.allowRules.list(),
          // #26 M2 组织：项目组索引 + 待决确认单（cloud-client 云通道快照同步携带，
          // #117 教训）；X0 件6：pm 值守面随快照（org pm claim 接管后远端即时感知）
          projects: listGroups(),
          org_confirms: listPendingConfirms(),
          pm_duty: mgr.pmDutyStatus(),
          // P0 板持久信道（夜审 B2-F1）：板全量随 SNAPSHOT——断连端重连即追平
          //（BOARD_UPDATED 瞬态不补发+板此前不随快照=断连窗口变更全丢的根治）；
          // web 消费面 6896 行早已锚 payload.boards（本批只补 relay 下发）；
          // 体积守卫与 lessons 摘除口径见 listBoards；detail 按需拉保留为旧 relay
          //（boards 缺省）与超守卫规模的回退路
          ...(() => { const b = listBoards(); return b === null ? {} : { boards: b }; })(), // 守卫弃发=键缺席（旧 relay 形态，单次读盘）；空数组也下发=能力位
          // W-EXPP2 经验库：全量条目锚定帧 + 总开关（空数组也下发——端上以字段存在性
          // 判断能力；cloud-client 云通道快照同步携带，#117 教训）
          experience: listExperience(),
          experience_enabled: readPluginConfig().experience,
          // W-RULES2 团队铁律库：全量条目锚定帧 + 总开关（experience 同款口径——空数组
          // 也下发，端上以字段存在性判断能力；cloud-client 云通道快照同步携带，#117 教训）
          rules: listRules(),
          rules_enabled: readPluginConfig().rules,
          // #018-R1c 决策通知账（cloud-client 云通道同步携带，#117 教训；空数组也
          // 下发——端上以字段存在性判断能力）
          notifications: mgr.notificationsList(),
          // [W-AWAITUSER] 待拍板三源聚合清单（mgr.pendingUserActionsList() 单口构建
          // ——cloud-client 云通道快照同键同步，#117 教训；空数组也下发=能力位）
          pending_user_actions: mgr.pendingUserActionsList(),
          // W-AGGREGATE-V2 刀1：目录→归一 origin 映射（PCS 多 clone 簇归一信号——端上桶
          // 元数据消费；空对象也下发=能力位，旧端忽略未知键零影响）
          dir_origins: mgr.dirOriginsList(),
          // #17 第二批：雇员独立家开关（设置页数据源；cloud-client 云通道同步携带，
          // #117 教训）
          settings: mgr.employeeHomeState(),
          // W-MODE 协作模式（设置-团队域开关数据源；no-leader 时 sessions 已由
          // snapshot() 过滤锚卡；cloud-client 云通道快照同步携带，#117 教训）
          collab_mode: mgr.collabMode(),
          // #240 W-LEADERHIDE：锚 Leader 会话 id 随快照下发（空串=无锚/旧 relay 缺席）
          // ——端上列表滤 Leader 卡唯一可靠识别（锚不在团队编制 headcount，反查失效）
          leader_session_id: mgr.leaderSessionId(),
          // [W-RETIRED] 退休成员会话名单（空数组也下发=能力位）——端上会话列表默认
          // 隐藏/沉「已退休成员」归档组（用户 1029 反馈根治）；sessions 照常全量下发
          // 不滤（历史可查，编制退休≠会话删除）。增量面走 RETIRED_SESSIONS_UPDATED
          retired_session_ids: mgr.retiredMemberSids(),
          retired_entries: mgr.retiredMemberEntries(), // [W-SEAT-SEMANTICS] 富化双载（旧端读 ids 零破坏）
          // DEV-254 收纳来源开关（双出口同源——cloud-client 云快照同键同步，#117 教训）：
          // collect 开关态 + 第三方隐藏集（现算派生不持久化，翻开自动恢复）。
          // R2 纪律：隐藏集止步下发面——sessions 照常全量不滤（retired 同款）。
          // WAN 手表极简集不带（cloud-client wan 面同款缺席）
          collect: mgr.collectSwitches(),
          client_hidden_session_ids: mgr.clientHiddenSessionIds(),
          // W-DESIGNHUB 系统设计图纸清单（设置-关于「系统设计图纸」区 + 项目域总览
          // 「设计图纸」区数据源；空数组/缺键 = 入口隐藏——旧 relay 与缺 docs 部署
          // 自动降级。移动端暂缓，云通道不带）
          design_docs: listDesignDocs(webRoot),
          // M13-2 v2 投影协议能力位：端上（expo/Tauri/Web）据此启用五态渲染与
          // PROJECTS/BOARD_UPDATED delta merge 分支；phone 出口同发（#117，M13-1 闸），
          // WAN 手表极简集不带（M13-1 断言 WAN ⊆ 核心+截断）
          // P81-9 kill-switch off：permission 摘要停发（端上经 P81-8 双端 undefined
          // 降级面自动隐藏=三端自动还原）；engine_catalog 属 #75 线不受开关影响
          source_capabilities: { projection_v2: true, ...(permissionPolicyEnabled() ? { permission: permissionCapabilitiesSummary() } : {}), engine_catalog: engineCatalogSummary(mgr.cfg.model) },
          // 云桥启用的 relay 附带自身设备 id（= CloudConfig.relayDev 同源值）：
          // 客户端据此密码学匹配"LAN 直连条目"与"云桥条目"是同一台 relay，自动合并。
          // wan_dev（F7）：手表 /wan 透传通道的凭据 dev，手机侧写进手表连接配置
          ...(opts.cloudRelayDev?.() ? { relay_dev: opts.cloudRelayDev() } : {}),
          ...(opts.cloudWanDev?.() ? { wan_dev: opts.cloudWanDev() } : {}),
          ...(opts.relayName?.() ? { relay_name: opts.relayName() } : {}), // #100
          ...(opts.lanHint?.() ? { lan_hint: opts.lanHint() } : {}), // #95 同网直连提示
        },
      };
      ws.send(JSON.stringify(snapshot));
    }

    ws.on("message", (data) => {
      let cmd: Command;
      try {
        cmd = JSON.parse(String(data)) as Command;
      } catch {
        ws.send(JSON.stringify({ type: "COMMAND_ACK", command_id: "?", ok: false, error: "invalid JSON" }));
        return;
      }
      if (cmd && (cmd as { type?: string }).type === "PING") {
        // 手机应用层心跳（云/LAN 同协议）：探测 NAT 半开
        ws.send('{"type":"PONG"}');
        return;
      }
      // #45 三码体系·客户端间转发：手机「从手机导入」的回发帧（t=ccdeck-import-resp）
      // 不是命令——原样转发给同 relay 的其他已认证 ws 客户端（网页/exe 的导入监听器）。
      // #29（A-P1）：pairing 未鉴权连接必须跳过——该帧含 LAN 主 token/云桥凭据，
      // 转给待配对手表连接等于把全部凭据喂给任意 LAN 设备（2 分钟配对窗常驻可收）
      if (cmd && (cmd as { t?: string }).t === "ccdeck-import-resp") {
        const raw = JSON.stringify(cmd);
        for (const c of wss.clients) {
          if (c === ws || (c as ClientWs).pairing) continue;
          if (c.readyState === WebSocket.OPEN) c.send(raw);
        }
        ws.send('{"t":"ccdeck-import-resp-ack"}');
        return;
      }
      if (
        !cmd ||
        typeof cmd.command_id !== "string" ||
        typeof cmd.type !== "string" ||
        typeof cmd.payload !== "object" ||
        cmd.payload === null
      ) {
        ws.send(
          JSON.stringify({
            type: "COMMAND_ACK",
            command_id: typeof cmd?.command_id === "string" ? cmd.command_id : "?",
            ok: false,
            error: "invalid command shape",
          }),
        );
        return;
      }
      if (!COMMAND_TYPES.has(cmd.type)) {
        ws.send(JSON.stringify({ type: "COMMAND_ACK", command_id: cmd.command_id, ok: false, error: "unsupported command" }));
        return;
      }
      // #316 手表配对授权：ws-server 层消化（持有待配对池），不进 mgr
      if (cmd.type === "COMMAND_WATCH_GRANT") {
        const p = cmd.payload as { request_id?: unknown; allow?: unknown };
        const rid = typeof p.request_id === "string" ? p.request_id : "";
        if (!watchPairings.has(rid)) {
          ws.send(JSON.stringify({ type: "COMMAND_ACK", command_id: cmd.command_id, ok: false, error: "配对请求不存在或已过期" }));
          return;
        }
        resolvePairing(rid, p.allow ? "allow" : "deny");
        ws.send(JSON.stringify({ type: "COMMAND_ACK", command_id: cmd.command_id, ok: true }));
        return;
      }
      const ack = mgr.handleCommand(cmd, clientId);
      // S4 uncertain 三分（relfix-s 批，MUL-4257 语义）：上面 shape/unsupported 分支
      // =明确失败（客户端换新 command_id 重试安全）；此处写已执行——socket 开放=
      // 成功；非开放（客户端发完命令即断的窄窗/CLOSING）=成功未知（uncertain）：
      // readyState 守卫防 CLOSING 态 send 抛错炸连接，回执丢弃**不重执行**——客户端
      // 重连同 id 重发由 handleCommand 幂等重放首回执承接（duplicate 标记可辨）。
      // LAN 直连面无桥中转，ack 无法跨连接缓存重投，幂等重放即收敛面
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "COMMAND_ACK", ...ack }));
      } else {
        console.warn(`[ws] S4 uncertain ack（成功未知）：${cmd.type} ${cmd.command_id} 已执行但 socket=${ws.readyState}——回执丢弃，待客户端同 id 重试幂等重放`);
      }
    });
  });

  // 全局事件广播（#316：待配对手表未鉴权，不收事件）。
  // #79 定向瞬态帧（env.to）：只发给命令来源连接——大流量分块不殃及同 relay 的
  // 其他在线端（否则一次 20MB 拉取会向所有客户端广播 ~27MB base64）
  const unsubscribe = bus.subscribe((env) => {
    // W-MODE：no-leader 态锚卡 SESSION_CREATED 不下发（端上唯一建卡帧；UPDATED 等
    // 对无卡端无操作——suppressLeaderEvent 内部非 CREATED 帧零读盘短路）
    if (mgr.suppressLeaderEvent(env)) return;
    const text = JSON.stringify(env);
    for (const client of wss.clients) {
      const cw = client as ClientWs;
      if (cw.pairing) continue;
      if (env.to && cw.clientId !== env.to) continue;
      if (client.readyState === WebSocket.OPEN) client.send(text);
    }
  });

  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      const c = client as ClientWs;
      if (!c.isAlive) {
        c.miss = (c.miss ?? 0) + 1;
        if (c.miss >= wsHeartbeatMissLimit()) {
          client.terminate();
          continue;
        }
      } else {
        c.miss = 0;
      }
      c.isAlive = false;
      client.ping();
    }
  }, wsHeartbeatMs());

  // #2025-10 架构审查 C 路发现：无 error 监听 → EADDRINUSE 被吞 → 僵尸 relay
  // （已持锁但不监听端口不退出）。加 error 监听器：端口冲突时打日志并 process.exit(1)，
  // 让 launchd KeepAlive 重启出干净实例（而非僵尸共存）。
  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(`[relay] 端口 ${cfg.port} 被占用（可能已有实例），退出让 launchd 重启。`);
      process.exit(1);
    }
    console.error(`[relay] server error: ${err.message}`);
    process.exit(1);
  });
  server.listen(cfg.port, () => {
    // W-BOOTFAST：listen=HTTP 可用时刻（硬指标①终点）——boot 分解汇总在此出 stdout 一行
    bootMark("listen");
    bootDone();
    opts.onReady?.();
    // bootfast2（移交刀④）：扫描族在 listen 后首轮跑（构造器已零扫描——runBootScan
    // 单口承载 pid 三源/自愈/孤儿/引擎+两 timer；setTimeout(0) 让 listen 回调先完）
    setTimeout(() => {
      try { bridge.runBootScan(); } catch (e) { console.warn(`[bridge] boot 扫描族失败: ${e instanceof Error ? e.message : String(e)}`); }
      bridgeBootScanned = true;
    }, 0);
  });

  return {
    port: cfg.port,
    bridge,
    close: () =>
      new Promise((resolve) => {
        clearInterval(heartbeat);
        bridge.close();
        unsubscribe();
        for (const client of wss.clients) client.terminate();
        wss.close(() => server.close(() => resolve()));
      }),
  };
}

// #448 /api/plugin-config：GET 读三键；POST query/body 布尔值合并写（未知键保留、
// 无效值忽略）。token 鉴权在路由层完成；CORS 与 /api/pair-code 同款。
// DEV-254：收纳来源双键（collectClientSessions/collectCliSessions）翻转时广播
// SETTINGS_UPDATED（settingsState 单口取值，LAN+云桥在线端即时跟随——三采集闸与
// 隐藏集都读 config.json 现算，广播只是通知面不是生效面）
async function handlePluginConfig(req: IncomingMessage, res: ServerResponse, bus: EventBus, mgr: SessionManager): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const origin = (req.headers.origin ?? "").trim();
  const ips = localIps();
  const hostOk = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "tauri.localhost" || ips.has(h); // tauritrust：同 /local-info 收口（裁决见彼处注释）
  let acao = "";
  // Origin:"null" 豁免已删除（同 /local-info，P1FIX 2026-10-10：沙箱 iframe 可造
  // Origin:null；本端点已持 LAN token 才可达，豁免无合法消费方）
  if (origin) {
    try {
      const u = new URL(origin);
      if (TRUSTED_WEB_ORIGINS.includes(u.origin) || hostOk(u.hostname)) acao = origin;
    } catch {}
  }
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...(acao ? { "access-control-allow-origin": acao } : {}),
  };
  if (req.method === "GET") {
    res.writeHead(200, headers).end(JSON.stringify({ ok: true, config: readPluginConfig() }));
    return;
  }
  // POST：吸掉 body（可能为空/JSON）后合并 query 参数写入；只认白名单键布尔（PLUGIN_CFG_KEYS），其余忽略
  let body = "";
  req.setEncoding("utf-8");
  for await (const chunk of req) body += chunk;
  let parsed: Record<string, unknown> = {};
  try {
    if (body.trim()) parsed = JSON.parse(body) as Record<string, unknown>;
  } catch {}
  const next = readPluginConfig();
  const beforeCollect = { clients: next.collectClientSessions, cli: next.collectCliSessions }; // DEV-254：翻转检测基线
  let changed = false;
  // query 值只认 1/true/0/false（缺参/空串/垃圾值视为未传），body 值必须是布尔
  const parseQBool = (v: string): boolean | undefined => {
    if (v === "1" || v === "true") return true;
    if (v === "0" || v === "false") return false;
    return undefined;
  };
  for (const k of PLUGIN_CFG_KEYS) {
    const raw = url.searchParams.get(k);
    const qb = raw === null ? undefined : parseQBool(raw);
    const bv = parsed[k];
    if (qb !== undefined) {
      next[k] = qb;
      changed = true;
    } else if (typeof bv === "boolean") {
      next[k] = bv;
      changed = true;
    }
  }
  // W2-1 数值键面（DEV-71）：用量额度阈值双键——query/body 都认 1..100 整数
  //（钳位语义与 readQuotaThresholds 同源：warn ≥ stop 由读侧矫正，写侧只验域）
  const numKeys = ["usageQuotaWarnPct", "usageQuotaStopPct"] as const;
  const numNext: Partial<Record<(typeof numKeys)[number], number>> = {};
  for (const k of numKeys) {
    const qn = Number(url.searchParams.get(k));
    const bn = Number(parsed[k]);
    const v = Number.isFinite(qn) && qn > 0 ? Math.round(qn) : Number.isFinite(bn) && bn > 0 ? Math.round(bn) : undefined;
    if (v !== undefined && v >= 1 && v <= 100) {
      numNext[k] = v;
      changed = true;
    }
  }
  if (changed) {
    try {
      // 保留文件里的未知键（前向兼容），写完回读返回生效值。
      // dev 形态 dataDir=relay/data，~/.cc-deck 可能还不存在——先建目录再写
      let full: Record<string, unknown> = {};
      try {
        full = JSON.parse(readFileSync(pluginConfigPath(), "utf-8")) as Record<string, unknown>;
      } catch {}
      for (const k of PLUGIN_CFG_KEYS) full[k] = next[k];
      for (const k of numKeys) if (numNext[k] !== undefined) full[k] = numNext[k];
      mkdirSync(dirname(pluginConfigPath()), { recursive: true });
      writeFileSync(pluginConfigPath(), JSON.stringify(full, null, 2) + "\n", "utf-8");
    } catch {
      res.writeHead(500, headers).end(JSON.stringify({ ok: false, error: "config.json 写入失败" }));
      return;
    }
  }
  res.writeHead(200, headers).end(JSON.stringify({ ok: true, config: readPluginConfig(), quotaThresholds: readQuotaThresholds() }));
  // DEV-254：收纳来源双键翻转 → SETTINGS_UPDATED 广播（LAN 直连 + 云桥镜像，
  // seq:0 瞬态不落盘；载荷走 settingsState 单口，含 collect_clients/collect_cli）。
  // 隐藏集不进本帧——端上以开关态自行现算或等下次快照（R2：隐藏集只随 SNAPSHOT）
  {
    const after = readPluginConfig();
    if (after.collectClientSessions !== beforeCollect.clients || after.collectCliSessions !== beforeCollect.cli) {
      bus.emitTransient("SETTINGS_UPDATED", mgr.employeeHomeState());
    }
  }
}

// #393 /api/notify：手动注入 TASK_DONE（悬浮框通知），LAN token 鉴权
// bus（#52）：mode=confirm 时除注入 [待确认] todo 外，同步 emitTransient USER_NOTE
// 直播全部在线端（web/exe/手机弹通知；seq:0 不落盘不补发，离线端由 todo 兜底）
async function handleNotify(
  req: IncomingMessage,
  res: ServerResponse,
  mgr: SessionManager,
  cfg: RelayConfig,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if ((url.searchParams.get("token") ?? "") !== cfg.token) {
    res.writeHead(401).end("unauthorized");
    return;
  }
  let body = "";
  req.setEncoding("utf-8");
  for await (const chunk of req) body += chunk;
  try {
    const p = JSON.parse(body) as { session_id?: string; done?: unknown; mode?: string; text?: unknown; dispatch_id?: unknown; stage?: unknown; stage_detail?: unknown };
    // W-CMDIMPL T1-STAGE（#216，设计 §1.5）：mode=stage——worker 阶段事件入派单台账
    //（STAGE:{task, stage, detail} 语义）。纯记账面：同 id 追加行，status 保持 running
    //（阶段事件不改终态语义）；stages 历史由 harvest-check 读侧扫描。词表（拍板 #9）：
    // 基表 merged|bumped|tagged|ci-green|distributed|receipt-filed + custom.<名> 前缀
    //——reducer schema 校验拒词表外（appendDispatch 内 applyOrgChange）。
    if (p.mode === "stage") {
      const did = typeof p.dispatch_id === "string" ? p.dispatch_id.trim() : "";
      const stage = typeof p.stage === "string" ? p.stage.trim() : "";
      const detail = typeof p.stage_detail === "string" ? p.stage_detail.trim().slice(0, 200) : undefined;
      if (!did || !stage) { res.writeHead(400).end('{"error":"dispatch_id 与 stage 必填"}'); return; }
      const last = readDispatchLog().find((x) => x.id === did);
      if (!last) { res.writeHead(404).end('{"error":"台账无此 dispatch_id（阶段事件依附已有派单行）"}'); return; }
      const row = {
        ts: Date.now(),
        id: last.id,
        tier: last.tier,
        target: last.target,
        ...(last.project_anchor ? { project_anchor: last.project_anchor } : {}),
        status: "running" as const, // 阶段事件不改终态语义（§1.5）
        session_id: last.session_id,
        ...(last.title ? { title: last.title } : {}),
        ...(last.actor ? { actor: last.actor } : {}),
        ...(last.engine ? { engine: last.engine } : {}),
        ...(last.provider ? { provider: last.provider } : {}),
        ...(last.model ? { model: last.model } : {}),
        stage,
        ...(detail ? { stage_detail: detail } : {}),
      };
      if (!appendDispatch(row)) { res.writeHead(422).end('{"error":"stage 行校验拒写（词表外？）"}'); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, mode: "stage", dispatch_id: did, stage }));
      return;
    }
    // #393 mode=confirm：黄框 [待确认] 推送（text 单条），否则绿框 TASK_DONE（done 列表）
    if (p.mode === "confirm") {
      const text = typeof p.text === "string" ? p.text.trim().slice(0, 120) : "";
      if (!text) { res.writeHead(400).end('{"error":"text 不能为空"}'); return; }
      // W-SUBFANOUT（架构升级期一①，DS Subscription fan-out 对位）：订阅直通——
      // dispatch 在途（dispatched/running/queued）时，面向该任务的确认/审查意见按
      // dispatch_id→session_id 直投承接会话（台账权威），1 跳直达不过 PM 分诊；
      // 终态/无归属/直通目标不在册 → 回落下方既有分诊路径（PM 分诊不删）。判定单点
      // =subFanTarget（下位改路由只动一处）。直通≠不留账：notifyConfirm 送达痕 +
      // noteSubFanout 审计痕（通知账）双落。
      const fan = subFanTarget(p.dispatch_id);
      if (fan) {
        const sessions0 = mgr.snapshot();
        // session_id 兼容裸 CLI id：外部会话 relay id = "ext-"+<cli_sid>（#448 同款口径）
        const hit =
          sessions0.find((s) => s.session_id === fan.sessionId) ??
          sessions0.find((s) => s.session_id === "ext-" + fan.sessionId);
        if (hit) {
          mgr.notifyConfirm(hit.session_id, text);
          mgr.noteSubFanout(hit.session_id, fan, text);
          // 切换日志一句话可观测（回落路径不打——默认路径不值得噪音）
          console.log(`[subfanout] dispatch ${fan.dispatchId.slice(0, 8)}（${fan.status}）在途，待确认消息直通 worker ${hit.session_id.slice(0, 12)}（跳过 PM 分诊）`);
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, mode: "confirm", subfanout: true, dispatch_id: fan.dispatchId, session_id: hit.session_id }));
          return;
        }
        console.log(`[subfanout] dispatch ${fan.dispatchId.slice(0, 8)} 在途但承接会话 ${fan.sessionId.slice(0, 12)} 不在册，回落 PM 分诊`);
      }
      const sessions = mgr.snapshot();
      // session_id 兼容裸 CLI id：外部会话 relay id = "ext-"+<cli_sid>（#448 守卫 hook 直传裸 sid）
      const target =
        (p.session_id
          ? (sessions.find((s) => s.session_id === p.session_id) ??
            sessions.find((s) => s.session_id === "ext-" + p.session_id))
          : undefined) ||
        sessions.find((s) => s.status === "WORKING" && s.external) ||
        sessions.find((s) => s.external) ||
        sessions[0];
      // W-RESTARTDESIGN 案二（F6）：无在线会话不再 503 即丢——notifyConfirm 只吃在册
      // session，此处无 target 时落 ledger（system/task-done 条目，离线重载不丢）后
      // 200+queued（通知语义=最终被看到，非此刻弹窗；调用脚本无 -f 无 body 解析零改动）
      if (!target) {
        mgr.notifyLeaderSystem(`[待确认·排队] ${text}`);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, mode: "confirm", queued: true }));
        return;
      }
      mgr.notifyConfirm(target.session_id, text);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, mode: "confirm", session_id: target.session_id }));
      return;
    }
    const items = Array.isArray(p.done) ? p.done.filter((x): x is string => typeof x === "string" && !!x).slice(0, 10) : [];
    if (!items.length) { res.writeHead(400).end('{"error":"done 不能为空"}'); return; }
    const sessions = mgr.snapshot();
    const target =
      (p.session_id ? sessions.find((s) => s.session_id === p.session_id) : undefined) ||
      sessions.find((s) => s.status === "WORKING" && s.external) ||
      sessions.find((s) => s.external) ||
      sessions[0];
    // W-RESTARTDESIGN 案二（F6）：TASK_DONE 同款——无会话落 ledger 后 200+queued（不 503 即丢）
    if (!target) {
      mgr.notifyLeaderSystem(`[任务完成·排队] ${items.slice(0, 3).join("；")}${items.length > 3 ? ` 等 ${items.length} 项` : ""}`);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, queued: true }));
      return;
    }
    const remaining = target.todos ? target.todos.filter((t) => t.status !== "completed").length : 0;
    mgr.notifyDone(target.session_id, items, remaining);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, session_id: target.session_id }));
  } catch {
    res.writeHead(400).end('{"error":"bad json"}');
  }
}

// hooks 桥接入口：仅本机回环 + bridge token；PreToolUse 可能长轮询挂起
async function handleBridgeHook(
  req: IncomingMessage,
  res: ServerResponse,
  bridge: Bridge,
  cfg: RelayConfig,
): Promise<void> {
  const remote = req.socket.remoteAddress ?? "";
  const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  if (!isLoopback || (req.headers["x-bridge-token"] ?? "") !== cfg.bridgeToken) {
    res.writeHead(403, { "content-type": "application/json" }).end('{"error":"forbidden"}');
    return;
  }
  let body = "";
  req.setEncoding("utf-8");
  for await (const chunk of req) body += chunk;
  try {
    const ev = JSON.parse(body) as BridgeEvent;
    const decision = await bridge.handleEvent(ev);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(decision));
  } catch (e) {
    res.writeHead(400, { "content-type": "application/json" }).end(
      JSON.stringify({ error: e instanceof Error ? e.message : String(e) }),
    );
  }
}

interface ClientWs extends WebSocket {
  isAlive: boolean;
  miss?: number; // #85 连续未回 pong 轮数（达到 HEARTBEAT_MISS_LIMIT 才 terminate）
  pairing?: boolean; // #316 待配对手表（/ws?pair=1）：未鉴权，不收事件、不发命令
  clientId?: string; // #79 本连接的命令来源 id（web-N）：定向瞬态帧（to 字段）的过滤键
}

let connectionCounter = 0;
