              (() => {
                "use strict";
                // #143-B4 项目域（只读聚合）域内脚本：订阅地基帧总线（#150 R1 去 B4-D2 劫持，
                // R2 B2 并轨，全页唯一 WS）+ SNAPSHOT/增量帧本地聚合 + 只读渲染。边界：只操作
                // #d-project 内部 DOM 与共享桥全局；不改 <style>、不改底部地基脚本（偏差与契约见 specs/005-port-B4-report.md）。

                // #150 R1 帧总线：本 IIFE 是全页最早需要总线的脚本，在此幂等创建并挂 window——
                // 地基脚本（文件更靠后）持唯一主连接，经总线 fan-out 原始帧与 ws 事件；域脚本
                // 一律订阅总线取帧，不再劫持 window.WebSocket。B2 并轨（R2）时同样判空复用本实例。
                if (!window.__ccDeck005Frames) {
                  window.__ccDeck005Frames = (() => {
                    const subs = new Set();
                    return {
                      subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
                      emit(ev) { for (const fn of subs) { try { fn(ev); } catch (_) {} } }, // ev = {kind:"frame", frame} | {kind:"ws", state:"connecting"|"open"|"close"}
                    };
                  })();
                }
                const section = document.getElementById("d-project");
                if (!section) return;

                // ---------- 通用工具（转义/相对时间/引擎徽标/toast 均按地基同款口径） ----------
                const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
                const relTime = (ts) => {
                  const t = Number(ts || 0);
                  if (!t) return "";
                  const sec = Math.max(0, Math.floor((Date.now() - t) / 1000));
                  if (sec < 60) return "刚刚";
                  const min = Math.floor(sec / 60);
                  if (min < 60) return min + " 分钟前";
                  const hr = Math.floor(min / 60);
                  if (hr < 24) return hr + " 小时前";
                  const day = Math.floor(hr / 24);
                  if (day < 30) return day + " 天前";
                  const dt = new Date(t);
                  return String(dt.getMonth() + 1).padStart(2, "0") + "-" + String(dt.getDate()).padStart(2, "0");
                };
                const uuid = () => (window.crypto && crypto.randomUUID ? crypto.randomUUID() : "cmd-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10));
                // W-UIV3 C6：绝对时间（相对时间 hover 提示/验收单全格式共用）；空 ts 返回空串与 relTime 同口径
                const absTime = (ts) => {
                  const t = Number(ts || 0);
                  if (!t) return "";
                  const d = new Date(t);
                  const p = (n) => String(n).padStart(2, "0");
                  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
                };
                const ENGINES = { claude: ["Claude", "claude"], codex: ["Codex", "codex"], trae: ["Trae", "trae"], "qwen-code": ["Qwen Code", "qwen"], codebuddy: ["CodeBuddy", "codebuddy"], zcode: ["ZCode", "zcode"] };
                const engineIcon = (cls) => cls === "claude" ? "chat" : cls === "codex" ? "code" : cls === "trae" ? "sliders" : "server";
                const engineBadge = (engineKey) => {
                  const key = engineKey || "claude";
                  const pair = ENGINES[key] || [key, ""];
                  // UI 精修二批：品牌单表借道（session-domain 单口；旧 sprite 映射降级兜底）
                  if (window.__ccDeck005EngineBadgeHtml) return window.__ccDeck005EngineBadgeHtml(pair[1], escapeHtml(pair[0]));
                  return '<span class="engine-badge ' + escapeHtml(pair[1]) + '"><svg class="engine-icon" aria-hidden="true"><use href="#icon-' + engineIcon(pair[1]) + '"></use></svg>' + escapeHtml(pair[0]) + "</span>";
                };
                const toast = (() => {
                  // W-PROJP1：node 惰性获取——#toast 节点在本域 script 块之后才入 DOM（:5988），
                  // 初始化时一次性 getElementById 恒为 null，域内 toast 全链哑火（含本批快捷钮容错提示）
                  let node = null;
                  let timer = null;
                  return (message, kind) => {
                    node = node || document.getElementById("toast");
                    // [W-NOTIFYDEAD]（1127）：#toast 缺席（极端时序/宿主形态差）不再静默 return——
                    // 与 settings-domain sharedToast 同款 body 自挂兜底（W-NOTIFYFIX「任何降级必须
                    // 可见」纪律补齐到桥面），节点后续复用。
                    if (!node) {
                      try {
                        node = document.createElement("div");
                        node.id = "toast";
                        node.className = "toast";
                        node.setAttribute("role", "status");
                        (document.body || document.documentElement).appendChild(node);
                      } catch (_) { return; }
                    }
                    const host = document.querySelector("#stage-mobile.active") ? document.querySelector(".mobile-frame") : document.querySelector(".desktop-frame");
                    if (host && node.parentElement !== host) host.append(node);
                    node.textContent = (kind === "error" ? "⚠ " : "") + message; // W3P-P2-5：错误级前置警示符（样式随 toast-error 类）
                    node.classList.toggle("toast-error", kind === "error"); // W3P-P2-5：错误语义样式（警示描边+可点关）
                    node.onclick = kind === "error" ? () => node.classList.remove("show") : null; // 错误级可点关闭（中性 toast 维持不可点原行为）
                    node.classList.add("show");
                    clearTimeout(timer);
                    timer = setTimeout(() => node.classList.remove("show"), 2200);
                  };
                })();

                // ---------- 帧总线订阅 + 共享桥（#d-notify 域脚本消费同一实例） ----------
                // #150 R1：#143 B4-D2 的 window.WebSocket 劫持面退役（分接类/sockets 集合/
                // activeSocket/原生构造捕获全删），桥改订阅地基帧总线取帧（订阅在本段文末），
                // 此处只留桥自身状态。sendCommand 收紧为仅走地基主连接（见下）。
                const subscribers = new Set();
                const ackWaiters = new Map();

                const doneOfNotification = (n) => !!(n && (n.resolved_at || n.handled_at || n.dismissed_at));
                const normalizeNotification = (item) => {
                  if (!item || typeof item !== "object" || typeof item.key !== "string" || !item.key) return null;
                  return {
                    key: item.key,
                    kind: typeof item.kind === "string" ? item.kind : "system",
                    group: item.group === "action" || item.group === "attention" || item.group === "activity" ? item.group : "activity",
                    severity: typeof item.severity === "string" ? item.severity : "info",
                    title: typeof item.title === "string" && item.title ? item.title : (item.kind || "通知"),
                    body: typeof item.body === "string" ? item.body : "",
                    sourceContext: item.sourceContext && typeof item.sourceContext === "object" ? item.sourceContext : {},
                    actionable: item.actionable === true,
                    created_at: Number(item.created_at) || 0,
                    resolved_at: item.resolved_at,
                    handled_at: item.handled_at,
                    dismissed_at: item.dismissed_at,
                    snoozed_until: item.snoozed_until, // W-INBOX-V1 刀1：「稍后」到点回箱锚（relay 权威，端上只消费）
                  };
                };

                const bridge = {
                  hasSnapshot: false,
                  snapshot: null,
                  sessions: new Map(),
                  notifications: [],
                  notificationsSupported: false,
                  pendingConfirms: [],
                  accepts: [],
                  projects: [],
                  // [W-AWAITUSER] 待拍板三源聚合清单（SNAPSHOT.pending_user_actions 增量
                  // PENDING_USER_ACTIONS_UPDATED 维护；null=旧 relay 能力缺席——聚合面
                  //（通知顶格 chip/团队待办入口）降级隐藏，会话列表等输入浮顶不受影响
                  //（那走会话帧自身状态）。单源权威：端上消费此键，不从三源各自拼）
                  pendingUserActions: null,
                  dirOrigins: {}, // W-AGGREGATE-V2 刀1：normDir→归一 origin（SNAPSHOT 下发——PCS 多 clone 簇归一信号）
                  // W-SRCMENU2 ⑥：设计图纸目录（SNAPSHOT.design_docs——W-DESIGNHUB 契约；
                  // 缺键/空数组=旧 relay 或无 docs 部署，图纸 tab 自动隐藏）
                  designDocs: [],
                  designDocsSeen: false,
                  relayName: location.host || "relay",
                  homedir: "",
                  // P0 连接接线：http 页面统一 connecting 起步（无 token 时地基异步探测本机 relay，
                  // 探测全败由 bootstrapConnection 经 markUnconfigured 回落引导文案）
                  connection: location.protocol.startsWith("http") ? "connecting" : "unconfigured",
                  notifyAckUnsupported: false,
                  escapeHtml, relTime, toast, engineBadge, doneOfNotification,
                  waitingText() {
                    // 云形态占位走云链模块文案（未配对引导输码 / 云桥状态），B4 帧路由零改动
                    if (window.__ccDeck005CloudUI && window.__ccDeck005CloudUI.active()) { const t = window.__ccDeck005CloudUI.waitingText(); if (t) return t; }
                    if (this.connection === "unconfigured") return (window.__ccDeck005DesktopForm && window.__ccDeck005DesktopForm()) ? "正在连接本机 relay…（内置服务启动中，连接后自动同步）" : "未配置 · 请通过带 ?token= 的 relay 同源链接打开";
                    if (this.hasSnapshot) return "";
                    if (this.connection === "online") return "已连接 · 等待 relay SNAPSHOT…";
                    if (this.connection === "connecting") return "连接 relay 中…";
                    return "relay 已断开 · 等待地基重连后同步快照";
                  },
                  railJump(domain) {
                    const safe = String(domain || "").replace(/[^a-z-]/g, "");
                    const button = safe && document.querySelector('.rail-btn[data-domain="' + safe + '"]');
                    if (button) button.click();
                  },
                  clickTab(selector, label) {
                    const bar = document.querySelector(selector);
                    if (!bar) return;
                    [...bar.querySelectorAll("button")].find((button) => button.textContent.includes(label))?.click();
                  },
                  selectSessionCard(sessionId) {
                    const sid = String(sessionId || "");
                    if (!sid) return;
                    const card = document.querySelector('#d-session [data-session-card="' + (window.CSS && CSS.escape ? CSS.escape(sid) : sid.replace(/"/g, '\\"')) + '"]');
                    if (card) card.click();
                    // boardlife R2-P1（A 审）：slim 态兜底——roster worker 会话被瘦身收起
                    //（t-7e0c6189 slimIsHidden，生产态列表仅剩 PM）DOM 无卡即 toast 返回，
                    // 板卡执行者/处理者 chip 与成员卡消息钮/通知/artifact 行跳转全部落空。
                    // 会话在快照（has 口）→ SlimUi.open 直选展开（renderMyList 临时出列）；
                    // 不在才 toast。单点修全消费面（team-domain 委托链/通知中心/artifact 同愈）。
                    else if (typeof window.__ccDeck005SlimUi?.open === "function" && window.__ccDeck005SlimUi?.has?.(sid)) window.__ccDeck005SlimUi.open(sid);
                    else toast("来源会话不在当前列表");
                  },
                  openAcceptance(id) {
                    const safe = String(id || "").replace(/[^a-zA-Z0-9_-]/g, "");
                    if (!safe) return;
                    // #158-批4a：绝对地址基于 relay 实连信息推导（桌面形态 location 是 tauri.localhost、
                    // 云通道是 cc.humumu.online 代理——相对解析/硬编码端口在这些形态必断链）；
                    // 地基维护 __ccDeck005HttpOrigin()（wsUrl→http origin，推导不出回落 location.origin；
                    // [W-NOTIFYDEAD] 活连接 mainWs.url 兜底——cfg 空窗不再回落死源 tauri.localhost）
                    const origin = (typeof window.__ccDeck005HttpOrigin === "function" && window.__ccDeck005HttpOrigin()) || location.origin;
                    const url = String(origin).replace(/\/+$/, "") + "/acceptance/" + safe;
                    // [W-NOTIFYDEAD]（1127 二现）：void 吞 Promise=任一降级段静默死钮——改 return
                    // 交调用方观测（notify 侧成功/失败/超时全程可见；链内各失败段自带 toast 不变）
                    return window.__ccDeck005OpenUrl(url); // 统一 Promise 化打开链：桌面 openExternal（6s 悬挂竞速）/ 浏览器被拦降级复制+toast
                  },
                  bannerOf(text) { return bannerNode(text); },
                  subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); },
                  // P0 连接接线：探测全败时由地基脚本回调——回落 unconfigured 并广播 connection 事件
                  markUnconfigured() { bridge.connection = "unconfigured"; for (const fn of subscribers) { try { fn("connection"); } catch (_) {} } },
                  sendCommand(type, payload, timeoutMs = 8000) {
                    return new Promise((resolve) => {
                      // #150 R1 收紧（承 #143 盲评A-1 口径）：劫持拆除后无 sockets 借道面，命令只走
                      // 地基主连接（window.__ccDeck005MainWs，readyState===1），ACK 经帧总线回本桥结算；
                      // 无可用连接 resolve(null)——消费域按未送达处理（B4/notify 同口径）；
                      // W-WINPAIR-R7①：带会话的命令按会话源路由（聚合下远程会话走云链）
                      const mainWs = window.__ccDeck005RouteWs ? window.__ccDeck005RouteWs(payload) : window.__ccDeck005MainWs;
                      const socket = mainWs && mainWs.readyState === 1 ? mainWs : null;
                      if (!socket) { resolve(null); return; }
                      const command_id = uuid();
                      const timer = setTimeout(() => { ackWaiters.delete(command_id); resolve(null); }, timeoutMs);
                      ackWaiters.set(command_id, { resolve, timer });
                      try { socket.send(JSON.stringify({ command_id, type, ts: Date.now(), payload })); }
                      catch (_) { clearTimeout(timer); ackWaiters.delete(command_id); resolve(null); }
                    });
                  },
                };
                window.__ccDeck005B4 = bridge;

                function applySnapshot(payload, evSource) {
                  const p = payload && typeof payload === "object" ? payload : {};
                  // T10 修复：快照会话打帧通道标（relay_channel）——RouteWs B4 兜底按真实归属路由，
                  // 不再盲投视角通道（地基 onEvent 只吃 SNAPSHOT、实时帧建的会话两源表恒 miss，
                  // 云视角下错投云 relay → 「会话不存在: <完整id>」——1015 用户实测实锤链）
                  const chan = evSource === "cloud" ? "cloud" : "lan";
                  // 1123 用户实锤（test.28 项目页/聚合缺源标）：桥层会话打 per-session 源名——relay
                  // 不发 relay_source，地基 S.sessions 有 t25fix#5 打标而桥缓存恒缺 → 项目页
                  // deriveEntries 吃 bridge.sessions=分组卡无源可显。快照整体替换语义下按本快照
                  // relay_name 打标即真值归属（聚合并集时各源各名）； displayName/配色在渲染端统一。
                  const snapSrcName = typeof p.relay_name === "string" && p.relay_name ? p.relay_name : "";
                  bridge.sessions = new Map();
                  for (const session of Array.isArray(p.sessions) ? p.sessions : []) {
                    if (session && typeof session.session_id === "string") bridge.sessions.set(session.session_id, { ...session, relay_channel: chan, ...(snapSrcName ? { relay_source: snapSrcName } : {}) }); // #150 R3：桥持会话浅拷贝，与 B2/地基切断共享别名（R3b P2——桥 merge 以信封 ts 覆写 updated_at 不得越权污染他域）
                  }
                  bridge.notifications = Array.isArray(p.notifications) ? p.notifications.map(normalizeNotification).filter(Boolean) : [];
                  bridge.notificationsSupported = Object.prototype.hasOwnProperty.call(p, "notifications");
                  bridge.pendingConfirms = Array.isArray(p.org_confirms) ? p.org_confirms.filter((c) => c && typeof c.id === "string") : [];
                  bridge.accepts = Array.isArray(p.acceptances) ? p.acceptances.filter((a) => a && typeof a.id === "string") : [];
                  // [W-AWAITUSER] 聚合清单（缺键=旧 relay→null 维持能力缺席态）
                  bridge.dirOrigins = (p.dir_origins && typeof p.dir_origins === "object") ? p.dir_origins : {}; // W-AGGREGATE-V2 刀1：目录→origin（旧 relay 缺键=空对象零影响）
                  bridge.pendingUserActions = Array.isArray(p.pending_user_actions)
                    ? p.pending_user_actions.filter((x) => x && typeof x.key === "string" && typeof x.kind === "string" && typeof x.entity_id === "string")
                    : null;
                  bridge.projects = Array.isArray(p.projects) ? p.projects.filter((g) => g && typeof g.id === "string") : [];
                  // W-SRCMENU2 ⑥：图纸清单（鸭子校验——path 字符串在场才算；缺键维持 []，能力位由 seen 判）
                  const dd = Array.isArray(p.design_docs) ? p.design_docs.filter((d) => d && typeof d.path === "string" && typeof d.title === "string") : null;
                  if (dd) { bridge.designDocs = dd; bridge.designDocsSeen = true; }
                  bridge.relayName = typeof p.relay_name === "string" && p.relay_name ? p.relay_name : (location.host || "relay");
                  bridge.homedir = typeof p.homedir === "string" ? p.homedir : "";
                  // W-ACCTMULTI P0（1117 用户三台实锤「连了公司的再连家里的，公司的行就没了」）：
                  // acct_relays 的真相源=**本机视角表**（本机 relay 的同账号全集，去自见=去本机）。
                  // 云口 SNAPSHOT 的同名键是「当前视角主体的去自见差集」（切到公司 Win 视角=公司
                  // 表不含公司自己→行消失；cloud-client.ts:637 同键异义），对源列表是视角污染——
                  // 丢弃不学习；LAN SNAPSHOT 携本机权威表=唯一更新口（union 合并，下线标灰不删——
                  // 账号域无「删除设备」操作，表行消失=对端下线=灰显常驻语义）。缓存挂
                  // bridge.acctRelaysCache 跨快照携带（ACCT_RELAYS 增量帧同规则合并，见下段）。
                  // CONNV4 批A：条目带 ts（该 dev 最后在线时刻）——fresh 命中即刷新 ts=现在
                  //（在线真值时点）；下线保留项 ts 不动（「上次在线 N 分钟前」数据源——源列表
                  // 离线行文案消费；PRD v2 批A 排序/灰显段的 ts 衔接点）。
                  if (Array.isArray(p.acct_relays) && p.acct_relays.length && evSource !== "cloud") {
                    const fresh = p.acct_relays.filter((r) => r && typeof r.dev === "string");
                    const prev = Array.isArray(bridge.acctRelaysCache) ? bridge.acctRelaysCache : [];
                    const freshDevs = new Set(fresh.map((r) => r.dev));
                    const nowTs = Date.now();
                    bridge.acctRelaysCache = fresh.map((r) => ({ dev: r.dev, name: typeof r.name === "string" ? r.name : "", rk: typeof r.rk === "string" ? r.rk : "", online: r.online !== false, ts: r.online !== false ? nowTs : (Number(r.ts) || 0) }))
                      .concat(prev.filter((r) => !freshDevs.has(r.dev)).map((r) => ({ ...r, online: false })));
                    p.acct_relays = bridge.acctRelaysCache; // 快照与缓存同源（union 后的下线保留项落进 snapshot——原始 payload 会把下线机挤掉）
                  }
                  if (evSource === "cloud" && Array.isArray(bridge.acctRelaysCache)) p.acct_relays = bridge.acctRelaysCache;
                  bridge.snapshot = p;
                  bridge.hasSnapshot = true;
                  // bootfast2（移交§三）：boot 相位记账——listen 先起后数据渐进加载，
                  // banner 文案随相位（loading→「已连接，数据加载中」；ready→常态清空）
                  bridge.bootPhase = payload && payload.boot && typeof payload.boot.phase === "string" ? payload.boot.phase : null;
                  bridge.bootLoaded = payload && payload.boot && typeof payload.boot.loaded === "number" ? payload.boot.loaded : 0;
                  const version = typeof p.schema_version === "number" ? p.schema_version : 0;
                  if (version >= 1) bridge.notifyAckUnsupported = false;
                }

                const SESSION_MERGE_TYPES = new Set(["SESSION_UPDATED", "SESSION_HEARTBEAT", "SESSION_DONE", "SESSION_ERROR", "SESSION_WAITING", "SESSION_WAITING_RESOLVED"]);
                // DL-P1-7（DEV-22 批 B·空闲跳序四现 saga 结构性收口）：updated_at 单点守卫（桥持
                // 会话副本同法；与 session-domain.js 同口径的本地副本——两 IIFE 互不 import）。
                // 语义：ts 缺载不推进、同值/回拨不洗、force 真态变必推进。本域洗点唯一
                // （SESSION_MERGE_TYPES 合并处），新写手禁止绕口裸赋值（test-updated-at-guard 锚锁）。
                function touchUpdatedAt(sess, ts, force) {
                  if (!sess) return false;
                  const t = Number(ts) || 0;
                  if (!t) return false;
                  if (!force && (Number(sess.updated_at) || 0) >= t) return false;
                  sess.updated_at = t;
                  return true;
                }
                function handleFrame(frame, evSource) {
                  if (!frame || typeof frame.type !== "string") return;
                  if (frame.type === "COMMAND_ACK") {
                    const waiter = ackWaiters.get(frame.command_id);
                    if (waiter) { ackWaiters.delete(frame.command_id); clearTimeout(waiter.timer); waiter.resolve(frame); }
                    return;
                  }
                  let changed = false;
                  if (frame.type === "SNAPSHOT") {
                    // W-WINPAIR-R2：聚合视角 SNAPSHOT 不清场——两源会话并存（另一源的重连快照
                    // 不得把本源会话从聚合视图里抹掉）；W-WINPAIR-R4：org 面（projects/确认卡/
                    // 验收/通知）同口径按 id 并集——通知卡与项目卡聚合可见两源（用户实测空卡修复）
                    if ((window.__ccDeck005SourceView && window.__ccDeck005SourceView()) === "aggregate" && evSource) {
                      const keepSessions = new Map(bridge.sessions);
                      const keepLists = { projects: bridge.projects.slice(), pendingConfirms: bridge.pendingConfirms.slice(), accepts: bridge.accepts.slice(), notifications: bridge.notifications.slice(), designDocs: bridge.designDocs.slice(), pendingUserActions: (bridge.pendingUserActions || []).slice() };
                      applySnapshot(frame.payload, evSource);
                      for (const [id, v] of keepSessions) if (!bridge.sessions.has(id)) bridge.sessions.set(id, v);
                      const byId = (keep, cur, idOf) => { const seen = new Set(cur.map((x) => x && idOf(x))); for (const x of keep) { const k = x && idOf(x); if (k !== undefined && k !== null && !seen.has(k)) { cur.push(x); seen.add(k); } } };
                      byId(keepLists.projects, bridge.projects, (x) => x.id);
                      byId(keepLists.pendingConfirms, bridge.pendingConfirms, (x) => x.id);
                      byId(keepLists.accepts, bridge.accepts, (x) => x.id);
                      byId(keepLists.notifications, bridge.notifications, (x) => x.key); // 通知归一化后判重键=key
                      byId(keepLists.designDocs, bridge.designDocs, (x) => x.path); // W-SRCMENU2 ⑥：图纸按 path 去重并集（聚合两源）
                      if (Array.isArray(bridge.pendingUserActions)) byId(keepLists.pendingUserActions, bridge.pendingUserActions, (x) => x && x.key); // [W-AWAITUSER] 聚合两源按 key 并集（null 能力缺席不补集——另一源旧 relay 时保持缺席口径）
                    } else applySnapshot(frame.payload, evSource);
                    changed = true;
                  }
                  else if (frame.type === "REVIEW_SEAT_UPDATED") {
                    // W-REVIEWSEAT-R1 P2-2：评审席配置帧合并进快照缓存——他端设置卡即时
                    // 刷新（原无消费者=空闲系统无 SNAPSHOT 时他端无限期陈旧；操作端靠
                    // set 后显式 get 自愈只通半程）。payload=reviewSeatSnapshotPayload 同构。
                    if (bridge.snapshot && typeof bridge.snapshot === "object") bridge.snapshot.review_seat = frame.payload || null;
                    changed = true;
                  }
                  else if (frame.type === "QUOTA_UPDATED") {
                    // W2-1（DEV-71）：额度帧合并进快照缓存（SNAPSHOT.usage_quota 同构）——
                    // 会话域 head 微条/设置卡读快照面即时刷新；断线端由 SNAPSHOT 兜底。
                    if (bridge.snapshot && typeof bridge.snapshot === "object") bridge.snapshot.usage_quota = (frame.payload && typeof frame.payload === "object") ? frame.payload : null;
                    changed = true;
                  }
                  else if (frame.type === "COLLAB_MODE_UPDATED") {
                    // W-MODE：协作模式帧（leader/no-leader）合并进快照缓存——「协作模式≠数据源」：
                    // 本帧只回显设置域协作模式开关（SNAPSHOT.collab_mode），与数据源切换/源真值无关
                    // （源真值时点在 :245 SNAPSHOT acct_relays 段——勿在此读源状态；datasrc survey 锚曾误读本区）；
                    // bridge.sessions 同步增删防锚卡残留——通知域跳转/selectSessionCard 消费桥缓存）
                    const cm = frame.payload || {};
                    const mode = cm.mode === "no-leader" ? "no-leader" : "leader";
                    if (bridge.snapshot && typeof bridge.snapshot === "object") bridge.snapshot.collab_mode = mode;
                    if (mode === "no-leader" && typeof cm.leader_session_id === "string") bridge.sessions.delete(cm.leader_session_id);
                    else if (mode === "leader" && cm.leader_session && typeof cm.leader_session.session_id === "string") bridge.sessions.set(cm.leader_session.session_id, { ...cm.leader_session });
                    changed = true;
                  }
                  else if (frame.type === "NOTIFICATIONS_UPDATED") {
                    const items = frame.payload && Array.isArray(frame.payload.items) ? frame.payload.items : [];
                    const next = items.map(normalizeNotification).filter(Boolean);
                    // W-WINPAIR-R4：聚合视角通知按 key 并集（全量形态不清另一源——通知卡聚合两源；归一化判重键=key）
                    if ((window.__ccDeck005SourceView && window.__ccDeck005SourceView()) === "aggregate" && evSource) {
                      const seen = new Set(next.map((n) => n && n.key));
                      for (const n of bridge.notifications) if (n && n.key && !seen.has(n.key)) { next.push(n); seen.add(n.key); }
                    }
                    bridge.notifications = next;
                    bridge.notificationsSupported = true;
                    changed = true;
                  } else if (frame.type === "ORG_CONFIRM_UPDATED") {
                    const pending = frame.payload && Array.isArray(frame.payload.pending) ? frame.payload.pending.filter((c) => c && typeof c.id === "string") : [];
                    // W-WINPAIR-R4：聚合视角确认卡同 id 并集
                    if ((window.__ccDeck005SourceView && window.__ccDeck005SourceView()) === "aggregate" && evSource) {
                      const seen = new Set(pending.map((c) => c.id));
                      for (const c of bridge.pendingConfirms) if (c && c.id !== undefined && !seen.has(c.id)) pending.push(c);
                    }
                    bridge.pendingConfirms = pending;
                    changed = true;
                  } else if (frame.type === "ACCEPTANCES_UPDATED") {
                    bridge.accepts = frame.payload && Array.isArray(frame.payload.acceptances) ? frame.payload.acceptances.filter((a) => a && typeof a.id === "string") : [];
                    changed = true;
                  } else if (frame.type === "PENDING_USER_ACTIONS_UPDATED") {
                    // [W-AWAITUSER] 聚合清单增量帧（全量替换语义；消费掉立即减项=帧驱动）。
                    // 聚合视角按 key 并集同 notifications 口径；帧到达即能力在（非 null）
                    const items = frame.payload && Array.isArray(frame.payload.items)
                      ? frame.payload.items.filter((x) => x && typeof x.key === "string" && typeof x.kind === "string" && typeof x.entity_id === "string")
                      : [];
                    if ((window.__ccDeck005SourceView && window.__ccDeck005SourceView()) === "aggregate" && evSource) {
                      const seen = new Set(items.map((x) => x.key));
                      for (const x of bridge.pendingUserActions || []) if (x && x.key && !seen.has(x.key)) { items.push(x); seen.add(x.key); }
                    }
                    bridge.pendingUserActions = items;
                    changed = true;
                  } else if (frame.type === "AUTH_REQUIRED") {
                    // #102 批 B：登录流程帧 → 引导卡（二维码/浏览器引导/转绿收卡）
                    if (window.__ccDeck005LoginCard) window.__ccDeck005LoginCard.onFlow(frame.payload);
                    changed = true;
                  } else if (frame.type === "PROJECTS_UPDATED") {
                    bridge.projects = frame.payload && Array.isArray(frame.payload.groups) ? frame.payload.groups.filter((g) => g && typeof g.id === "string") : [];
                    changed = true;
                  } else if (frame.type === "SESSION_DELETED") {
                    if (typeof frame.session_id === "string" && bridge.sessions.delete(frame.session_id)) changed = true;
                  } else if (frame.type === "SESSION_CREATED") {
                    if (typeof frame.session_id === "string" && !bridge.sessions.has(frame.session_id) && frame.payload && typeof frame.payload === "object") {
                      // T10 修复：实时帧建卡打帧通道标（relay_channel）——RouteWs B4 兜底按真实
                      // 归属路由的锚（无此标时新会话在两源表恒 miss，兜底盲投视角通道错投云）
                      bridge.sessions.set(frame.session_id, { ...frame.payload, session_id: frame.session_id, started_at: frame.ts, updated_at: frame.ts, status: frame.payload.status || "WORKING", relay_channel: evSource === "cloud" ? "cloud" : "lan" });
                      changed = true;
                    }
                  } else if (frame.type === "BOOT_PHASE") {
                    // bootfast2-r1 P1-3：data-ready 相位翻转帧（markBootDataReady 广播）——
                    // loading 期连入的端不再需要重连，banner「已连接，数据加载中」就地清位
                    const bp = frame.payload || {};
                    if (typeof bp.phase === "string") { bridge.bootPhase = bp.phase; bridge.bootLoaded = typeof bp.loaded === "number" ? bp.loaded : (bridge.bootLoaded || 0); changed = true; }
                  } else if (frame.type === "ACCT_RELAYS") {
                    // W-ACCOUNT 审查修（ux P1-1）：同账号电脑表增量帧合并进快照缓存——
                    // LAN ws 快路径（replay ≤ REPLAY_FAST_MAX）不回 SNAPSHOT，不消费本帧
                    // =「其他电脑」行冷启可见/刷新即没/对端上线永不出现（brief 明令根除项）。
                    // 订阅者 fan-out（changed）触发设置域 live 重渲
                    const relays = frame.payload && Array.isArray(frame.payload.relays) ? frame.payload.relays.filter((r) => r && typeof r.dev === "string") : [];
                    // W-ACCTMULTI P0：union 合并（帧表=权威在线集；缓存旧项不在帧表=对端下线→
                    // online:false 保留行不删——「行不该消失」验收；恢复在线=下帧回 true）。
                    const prev = Array.isArray(bridge.acctRelaysCache) ? bridge.acctRelaysCache : [];
                    const freshDevs = new Set(relays.map((r) => r.dev));
                    bridge.acctRelaysCache = relays.map((r) => ({ dev: r.dev, name: typeof r.name === "string" ? r.name : "", rk: typeof r.rk === "string" ? r.rk : "", online: r.online !== false }))
                      .concat(prev.filter((r) => !freshDevs.has(r.dev)).map((r) => ({ ...r, online: false })));
                    if (bridge.snapshot && typeof bridge.snapshot === "object") bridge.snapshot.acct_relays = bridge.acctRelaysCache;
                    changed = true;
                  } else if (SESSION_MERGE_TYPES.has(frame.type)) {
                    const session = typeof frame.session_id === "string" ? bridge.sessions.get(frame.session_id) : null;
                    if (session && frame.payload && typeof frame.payload === "object") {
                      // DEV-30 ④（DEV-22 审查 P3-1 备案）：assign 前剥 updated_at——载荷自带
                      // 旧键若随 assign 先落盘，下行走守卫时 sess.updated_at 已被洗成载荷旧值，
                      // touchUpdatedAt 同值守卫视为「无变化」放行=回拨既成（守卫后跑救不回）。
                      // 时刻只能经守卫口进（含心跳缺载不推进口径）。
                      const { updated_at: _stripTs, ...rest } = frame.payload;
                      Object.assign(session, rest, { session_id: frame.session_id });
                      // DL-P1-7：载荷时刻优先、信封 ts 兜底；同值/回拨不洗——relay 同值守卫
                      // （上游）失守时的端上末道防线，防桥副本排序面（:569/:620/:687 按
                      // updated_at 排序）随同值帧反复跳序。心跳帧（PM 常驻保活每拍）不推进
                      // updated_at——session-domain onHeartbeat 三现同法（t31 实锤），桥副本
                      // 此前随信封 ts 每拍洗=同病第五写手，本口收编。
                      if (frame.type !== "SESSION_HEARTBEAT") touchUpdatedAt(session, (frame.payload && frame.payload.updated_at) || frame.ts);
                      changed = true;
                    }
                  }
                  if (changed) for (const fn of subscribers) { try { fn(frame.type); } catch (_) {} }
                }

                // #150 R1：window.WebSocket 分接劫持退役，桥订阅地基帧总线——地基 connectLan 持唯一主
                // 连接，onmessage 已 parse，总线直传帧对象（本桥不再 JSON.parse）；ws 事件维持
                // connection 状态机（open→online / close→offline）并照旧 fan-out 订阅者。
                window.__ccDeck005Frames.subscribe((ev) => {
                  if (!ev || typeof ev !== "object") return;
                  if (ev.kind === "ws") {
                    bridge.connection = ev.state === "open" ? "online" : ev.state === "connecting" ? "connecting" : "offline"; // #150 R2：补 connecting 三态（R1 遗留修正——重连窗口曾显未连接）
                    for (const fn of subscribers) { try { fn("connection"); } catch (_) {} }
                    return;
                  }
                  if (ev.kind === "frame" && window.__ccDeck005FrameAllowed(ev)) handleFrame(ev.frame, ev.source); // W-WINPAIR-R2：按视角门控（aggregate 放行全部+merge）
                });

                // ---------- #102 批 B 引擎登录引导卡（把饭喂到嘴里——用户 1014 定调） ----------
                // AUTH_REQUIRED 瞬态事件驱动：relay 登录 pane 提取到授权 URL 即渲染二维码，
                // 扫码/点链接完成登录，「我已完成登录」触发 relay 直探（结果走事件回推）。
                // 覆盖三入口：创建拦截 ACK（needs_auth）/引擎菜单与设置区「立即登录」/
                // 事件直推（同 relay 其他端发起也能看到）。QR 渲染复用 FB3 配对同款
                // qr.js（QRCode 类 + canvas），不引外链。
                window.__ccDeck005LoginCard = (() => {
                  const ENGINE_NAME = { claude: "Claude", codex: "Codex", trae: "Trae", "qwen-code": "Qwen", codebuddy: "CodeBuddy", zcode: "ZCode" };
                  const oneLineLc = (t) => { const v = String(t ?? "").replace(/\s+/g, " ").trim(); return v.length > 120 ? v.slice(0, 120) + "…" : v; };
                  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
                  let flow = null;      // 当前流程（AUTH_REQUIRED payload 形状）
                  let verifying = false;
                  let card = null;
                  const ensureCard = () => {
                    if (card) return card;
                    card = document.createElement("div");
                    card.className = "englogin-card";
                    card.addEventListener("click", (ev) => {
                      const b = ev.target.closest("button[data-elc-act]");
                      if (!b) return;
                      const act = b.dataset.elcAct;
                      if (act === "verify" && flow) { verifying = true; render(); void bridge.sendCommand("COMMAND_ENGINE_LOGIN", { engine: flow.engine, action: "verify" }); }
                      else if (act === "cancel" && flow) { void bridge.sendCommand("COMMAND_ENGINE_LOGIN", { engine: flow.engine, action: "cancel" }).then(() => hide()); }
                      else if (act === "retry" && flow) { verifying = false; onFlow({ ...flow, state: "starting", url: undefined }); void bridge.sendCommand("COMMAND_ENGINE_LOGIN", { engine: flow.engine, action: "start" }); }
                      else if (act === "close") hide();
                    });
                    document.body.appendChild(card);
                    return card;
                  };
                  const hide = () => { flow = null; verifying = false; if (card) card.remove(); card = null; };
                  // state=ready → 本地 catalog patch（引擎目录黄点转绿无需重连；下次 SNAPSHOT 归真）
                  const patchCatalog = (engine) => {
                    const snap = bridge.snapshot;
                    const cat = snap && snap.source_capabilities && Array.isArray(snap.source_capabilities.engine_catalog) ? snap.source_capabilities.engine_catalog : null;
                    if (!cat) return;
                    const hit = cat.find((e) => e && e.id === engine);
                    if (hit && hit.state !== "ready") { hit.state = "ready"; if ("auth_hint" in hit) delete hit.auth_hint; for (const fn of subscribers) { try { fn("AUTH_REQUIRED"); } catch (_) {} } }
                  };
                  function drawQr(canvas, text) {
                    try {
                      const q = new QRCode(0, QRErrorCorrectLevel.M);
                      q.addData(text);
                      q.make();
                      const n = q.getModuleCount(), pad = 2, scale = 4;
                      canvas.width = canvas.height = (n + pad * 2) * scale;
                      const g = canvas.getContext("2d");
                      if (!g) return false;
                      g.fillStyle = "#fff"; g.fillRect(0, 0, canvas.width, canvas.height);
                      g.fillStyle = "#10151C";
                      for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) g.fillRect((c + pad) * scale, (r + pad) * scale, scale, scale);
                      return true;
                    } catch (_) { return false; }
                  }
                  function render() {
                    if (!flow) return hide();
                    const el = ensureCard();
                    const name = ENGINE_NAME[flow.engine] || flow.engine;
                    const stateText = flow.state === "ready" ? "已登录" : flow.state === "starting" ? "拉起登录面板…" : flow.state === "timeout" ? "等待超时" : flow.state === "error" ? "拉起失败" : flow.state === "cancelled" ? "已取消" : verifying ? "验证中…" : "等待登录";
                    el.classList.toggle("ready", flow.state === "ready");
                    let html = '<div class="elc-head"><span class="elc-title">🔑 ' + esc(name) + ' 登录</span><span class="elc-state">' + esc(stateText) + "</span></div>";
                    if (flow.state === "ready") {
                      html += '<p class="elc-note">' + esc(name) + " 已登录，引擎目录已点亮，现在可以用它创建会话了。</p>";
                      html += '<div class="elc-actions"><button class="primary" data-elc-act="close">好</button></div>';
                    } else if (flow.state === "timeout" || flow.state === "error" || flow.state === "cancelled") {
                      html += '<p class="elc-note">' + esc(oneLineLc(flow.hint || "登录未完成")) + "</p>";
                      html += '<div class="elc-actions"><button class="primary" data-elc-act="retry">重新发起</button><button data-elc-act="close">关闭</button></div>';
                    } else {
                      // starting/pending：QR 卡（mode=qr 有 url）→ 二维码字符画 → 浏览器卡 → hint 卡
                      if (flow.mode === "qr" && flow.url) {
                        html += '<div class="elc-qrwrap"><canvas class="elc-qr" role="img" aria-label="登录二维码"></canvas></div>';
                        html += '<a class="elc-link" href="' + esc(flow.url) + '" target="_blank" rel="noopener">或点此在浏览器打开授权页</a>';
                      } else if (flow.mode === "qr" && flow.qr_text) {
                        html += '<pre class="elc-art">' + esc(flow.qr_text) + "</pre>";
                        if (flow.url) html += '<a class="elc-link" href="' + esc(flow.url) + '" target="_blank" rel="noopener">或点此在浏览器打开授权页</a>';
                      } else if (flow.mode === "browser") {
                        html += '<p class="elc-note">已在这台电脑上为你打开浏览器完成授权；手机端看到本卡时，请回到这台电脑前完成。</p>';
                        if (flow.url) html += '<a class="elc-link" href="' + esc(flow.url) + '" target="_blank" rel="noopener">浏览器没打开？点此手动打开授权页</a>';
                      } else {
                        html += '<p class="elc-note">' + esc(oneLineLc(flow.hint || "请完成引擎登录")) + "</p>";
                      }
                      const busy = flow.state === "starting" || verifying;
                      html += '<div class="elc-actions"><button class="primary" data-elc-act="verify"' + (busy ? " disabled" : "") + '>我已完成登录</button><button data-elc-act="cancel"' + (busy ? " disabled" : "") + ">取消</button></div>";
                    }
                    el.innerHTML = html;
                    const cv = el.querySelector("canvas.elc-qr");
                    if (cv && flow.url) drawQr(cv, flow.url);
                  }
                  function onFlow(payload) {
                    if (!payload || typeof payload !== "object" || typeof payload.engine !== "string") return;
                    flow = payload;
                    if (payload.state !== "pending" && payload.state !== "starting") verifying = false;
                    render();
                    if (payload.state === "ready") {
                      patchCatalog(payload.engine);
                      setTimeout(() => { if (flow && flow.state === "ready") hide(); }, 2200);
                    }
                  }
                  return {
                    onFlow,
                    // 手动入口（设置区/创建弹窗/ACK 拦截）：幂等 start——relay 侧活流程复用，
                    // ACK data 即流程投影直接渲染（事件后至增量更新 url）
                    open(engine) {
                      if (typeof engine !== "string" || engine === "claude") return;
                      verifying = false;
                      void bridge.sendCommand("COMMAND_ENGINE_LOGIN", { engine, action: "start" }).then((ack) => {
                        if (ack && ack.ok && ack.data && typeof ack.data === "object" && ack.data.engine) onFlow(ack.data);
                      });
                    },
                  };
                })();

                // ---------- 项目域聚合与渲染 ----------
                const els = {
                  queue: section.querySelector("[data-project-queue]"),
                  name: section.querySelector("[data-project-name]"),
                  source: section.querySelector("[data-project-source]"),
                  body: section.querySelector("[data-project-body]"),
                  riskCount: section.querySelector("[data-project-risk-count]"),
                  riskCopy: section.querySelector("[data-project-risk-copy]"),
                  artifactCount: section.querySelector("[data-project-artifact-count]"),
                  artifactRows: section.querySelector("[data-project-artifact-rows]"),
                  waterline: section.querySelector("[data-project-waterline]"),
                };
                let selectedKey = "";

                // W-PROJP1 P1-2：「未立项」置底折叠组——纯端上视图态不上 relay（同键位自定义的存储层级），
                // localStorage 记忆折叠态；键 null/缺省=折叠（默认），"0"=展开（B11 collapsedGroups 同思路单键化）
                const PROJECT_UNFILED_KEY = "cc-deck-005-project-unfiled-collapsed";
                let unfiledCollapsed = (() => { try { return localStorage.getItem(PROJECT_UNFILED_KEY) !== "0"; } catch (_) { return true; } })();

                // ── W-AGGREGATE-V1（1105 用户令 PCS 场景；PRD prd-aggregate-recommend.md +
                // 时机决策表 research-aggregate-product-C）：未入项目桶内联聚合推荐 ──
                // 主时机=同目录桶会话≥3 且最旧龄≥30min，桶卡副行内联「聚合为团队 →」
                // （零弹窗零 badge——看见了才在）；不推闸（决策表）：桶内有 WORKING（专注期
                // 不推）/同桶指纹 24h 内已忽略/累计忽略≥3 次进静默名单/设置域总开关关。
                // 证据行常显不藏 hover（审计美学）：cwd 前缀（桶本身）+initial_prompt/title
                // 共享词——「同目录 ×N · 提及『词』×M」；提不出共享词只显目录维度不硬造。
                // 推荐≠自动建（三防）：主钮=预填 openTeamCreate（team-domain ⑭ 参数位），
                // 落点仍走既有确认/提交流程。指纹=normDir 桶键（同目录=同指纹）。
                const AGG_MIN_SESSIONS = 3, AGG_MIN_AGE_MS = 30 * 60_000, AGG_COOLDOWN_MS = 24 * 3600_000, AGG_MAX_REJECTS = 3;
                const AGG_PREF_KEY = "cc-deck-005-agg-prefs";
                const aggPrefs = (() => { try { return JSON.parse(localStorage.getItem(AGG_PREF_KEY) || "{}") || {}; } catch (_) { return {}; } })();
                const aggPrefsSave = () => { try { localStorage.setItem(AGG_PREF_KEY, JSON.stringify(aggPrefs)); } catch (_) {} };
                const AGG_STOPWORDS = new Set(["的", "了", "和", "与", "在", "是", "一个", "这个", "以及", "然后", "任务", "会话", "问题", "修复", "处理", "继续", "推进", "进行", "需要", "请", "帮我", "任务书", "claude", "claude"]);
                // 共享词提取：桶内各会话 title||initial_prompt 抽词（CJK 2-6 字/ASCII ≥3 字母数字），
                // 取「出现于 ≥半数会话」的最高频词——证据行用；无则 null（不硬造）
                const aggSharedWord = (sessions) => {
                  const perDoc = sessions.map((s) => String(s.title || s.initial_prompt || ""));
                  const freq = new Map();
                  for (const doc of perDoc) {
                    const words = new Set((doc.match(/[一-龥]{2,6}|[A-Za-z][A-Za-z0-9_-]{2,}/g) || []).map((w) => w.toLowerCase()));
                    for (const w of words) { if (AGG_STOPWORDS.has(w)) continue; freq.set(w, (freq.get(w) || 0) + 1); }
                  }
                  const need = Math.max(2, Math.ceil(perDoc.length / 2));
                  let best = null, bestN = 0;
                  for (const [w, n] of freq) { if (n >= need && n > bestN) { best = w; bestN = n; } }
                  return best ? { word: best, n: bestN } : null;
                };
                // 推荐判定：null=不显；对象=显（evidence 供证据行）
                function aggregateHintOf(entry, now = Date.now()) {
                  if (entry.group || entry.key.indexOf("c:") !== 0) return null; // 只挂未立项桶
                  const sessions = entry.sessions;
                  if (sessions.length < AGG_MIN_SESSIONS) return null;
                  if (sessions.some((s) => s.status === "WORKING")) return null; // 专注期不推
                  const oldest = Math.min(...sessions.map((s) => Number(s.updated_at) || 0));
                  if (!oldest || now - oldest < AGG_MIN_AGE_MS) return null; // 最旧龄≥30min
                  const fp = entry.anchor; // 桶键=normDir 目录=指纹
                  const pref = aggPrefs[fp];
                  if (pref && (pref.rejects >= AGG_MAX_REJECTS)) return null; // 静默名单
                  if (pref && pref.ignoredAt && now - pref.ignoredAt < AGG_COOLDOWN_MS) return null; // 24h 冷却
                  if (!pref || !pref.firstSeenAt) { aggPrefs[fp] = { ...(pref || {}), firstSeenAt: now }; aggPrefsSave(); } // 首见记账（升级时机判据用）
                  const shared = aggSharedWord(sessions);
                  return { dir: fp, name: basename(fp), n: sessions.length, word: shared && shared.word, wordN: shared ? shared.n : 0, firstSeenAt: aggPrefs[fp].firstSeenAt };
                }
                const aggEvidenceLine = (h) => "同目录 ×" + h.n + (h.word ? " · 提及「" + h.word + "」×" + h.wordN : "") + " · 未建项目";
                // 升级时机（决策表二阶）：静默位 ≥3 天从未交互（未点建团/未忽略）且桶仍
                // 达阈值 → 通知面「注意」组单条（琥珀非红）。清单在 renderQueue 尾部刷新
                // （window.__ccDeck005AggUpgrades），notify 域 synth 消费——永不进需行动组/
                // 永不计 badge（synth 行 active=false）。
                const AGG_UPGRADE_MS = 3 * 86400_000;
                function aggUpgradeOf(entry, hint, now = Date.now()) {
                  if (!hint) return null;
                  const pref = aggPrefs[hint.dir] || {};
                  if (pref.actedAt || pref.ignoredAt) return null; // 交互过（点建团/忽略）不升级
                  if (!pref.firstSeenAt || now - pref.firstSeenAt < AGG_UPGRADE_MS) return null;
                  return { dir: hint.dir, name: hint.name, n: hint.n, evidence: aggEvidenceLine(hint), ts: pref.firstSeenAt };
                }

                // ── W-AGGREGATE-V2 刀2（t-1c86f110，PCS 多 clone 簇归一）：未立项桶按归一
                // origin 跨目录聚簇——同源 ≥2 目录且总会话 ≥AGG_MIN_SESSIONS 出**归一推荐卡**
                //（挂最大桶：主桶同目录证据+簇同 origin 证据+共享词加分沿用）；V1 同目录推荐
                // 保留（无 origin/不成簇桶降级路径原样）；拒绝冷却/静默语义沿用 V1（簇指纹
                // =「o:」+origin，目录指纹=V1 原键——互不串扰）。闸沿用：簇内任一 WORKING
                // 专注期不推；最旧龄 ≥30min。
                function aggregateClusters(unfiledEntries) {
                  const byOrigin = new Map();
                  for (const e of unfiledEntries) {
                    const o = bridge.dirOrigins && bridge.dirOrigins[e.anchor];
                    if (!o) continue; // 无信号（非 git/未探测）=V1 同目录路径
                    if (!byOrigin.has(o)) byOrigin.set(o, []);
                    byOrigin.get(o).push(e);
                  }
                  const hostOf = new Map(); // 主桶锚(normDir) -> cluster
                  for (const [origin, entries] of byOrigin) {
                    if (entries.length < 2) continue; // 单目录簇=V1 已覆盖，不出归一卡
                    const sessions = entries.flatMap((e) => e.sessions);
                    if (sessions.length < AGG_MIN_SESSIONS) continue;
                    entries.sort((a, b) => b.sessions.length - a.sessions.length);
                    hostOf.set(entries[0].anchor, { origin, entries, sessions, totalN: sessions.length });
                  }
                  return hostOf;
                }
                function aggregateClusterHint(entry, cluster, now = Date.now()) {
                  if (!entry || !cluster) return null;
                  if (cluster.sessions.some((s) => s.status === "WORKING")) return null;
                  const oldest = Math.min(...cluster.sessions.map((s) => Number(s.updated_at) || 0));
                  if (!oldest || now - oldest < AGG_MIN_AGE_MS) return null;
                  const fp = "o:" + cluster.origin; // 簇指纹=origin（目录指纹 V1 原键不串）
                  const pref = aggPrefs[fp];
                  if (pref && pref.rejects >= AGG_MAX_REJECTS) return null;
                  if (pref && pref.ignoredAt && now - pref.ignoredAt < AGG_COOLDOWN_MS) return null;
                  if (!pref || !pref.firstSeenAt) { aggPrefs[fp] = { ...(pref || {}), firstSeenAt: now }; aggPrefsSave(); }
                  const shared = aggSharedWord(cluster.sessions);
                  return { dir: entry.anchor, name: basename(entry.anchor), n: cluster.totalN, hostN: entry.sessions.length, dirs: cluster.entries.map((e) => e.anchor), origin: cluster.origin, word: shared && shared.word, wordN: shared ? shared.n : 0, cluster: true, firstSeenAt: aggPrefs[fp].firstSeenAt };
                }
                const aggClusterEvidenceLine = (h) => "同目录 ×" + h.hostN + " · 同 origin ×" + h.n + (h.word ? " · 提及「" + h.word + "」×" + h.wordN : "") + " · 未建项目（" + h.dirs.length + " 个 clone 目录）";

                // #158-批4a：目录归一比较兼容 \ 分隔（Windows 数据 \ 与拼 / 不匹配会让项目前缀
                // 归组/子目录匹配失效）；展示输出统一 displayPath（桌面 Windows 形态反斜杠）
                const displayPath = window.__ccDeck005PathUi.displayPath;
                const normDir = (dir) => String(dir || "").replace(/[\\/]/g, "/").replace(/\/+$/, "");
                const underAnchor = (cwd, anchor) => { const c = normDir(cwd), a = normDir(anchor); return !!a && (c === a || c.startsWith(a + "/")); };
                const shortenDir = (dir) => {
                  const d = normDir(dir), h = normDir(bridge.homedir);
                  if (h && (d === h || d.startsWith(h + "/"))) return "~" + displayPath(d.slice(h.length));
                  return displayPath(d) || "/";
                };
                // W-UIV3 A4/A5 项目卡路径元信息行：全正斜杠 + ~ 家目录缩写 + 末两级目录优先
                //（末段=目录名/中文目录名恒完整，超出前缀以 …/ 截断——全量原生路径在卡 title 悬停）
                const pathMeta = (dir) => {
                  const d = normDir(dir), h = normDir(bridge.homedir);
                  const inHome = !!h && (d === h || d.startsWith(h + "/"));
                  const rel = inHome ? d.slice(h.length) : d;
                  const segs = rel.split("/").filter(Boolean);
                  if (!segs.length) return inHome ? "~/" : "/";
                  let tail = segs.slice(-2).join("/");
                  if (segs.length > 2) tail = "…/" + tail;
                  return (inHome ? "~/" : "") + tail;
                };
                const basename = (path) => window.__ccDeck005PathUi.baseName(path);
                const STATUS_WORD = { WORKING: "运行中", WAITING: "待处理", ERROR: "错误", DONE: "完成" };
                const STATUS_DOT = { WORKING: "working", WAITING: "waiting", ERROR: "error", DONE: "done" };
                const STATUS_TAG = { WORKING: "st-working", WAITING: "st-waiting", ERROR: "st-error", DONE: "st-done" }; // DEV-40 T4：对齐状态胶囊族（词表 §三；本图当前无消费面=防复活漂移种）

                // W-PROJTEAM1 期一（1109 用户拍板「项目⊇团队」）：团队层读侧派生——relay
                // teamStateOf 同口径端上镜像。三态：键缺席=存量组自动升格有团队（formedAt
                // 派生 created_at）；null=显式无团队（「仅立项目」产物）；dissolved_at 在场
                // =已解散（期三恢复链前只展示留档）。
                const teamStateOf = (g) => {
                  const t = g && g.team;
                  if (!t || typeof t !== "object") return { has: true, formedAt: Number(g && g.created_at) || 0 }; // 键缺席=存量组
                  if (!Number(t.formed_at)) return { has: false }; // formed_at=0 哨兵=未组队（仅立项目）
                  return { has: !t.dissolved_at, formedAt: Number(t.formed_at) || 0, dissolvedAt: Number(t.dissolved_at) || undefined };
                };
                function deriveEntries() {
                  const sessions = [...bridge.sessions.values()].filter((s) => s && typeof s.session_id === "string" && typeof s.cwd === "string");
                  // W-AGGREGATE-V2 刀3：多锚组 some 匹配（anchor_dirs 任一锚下会话归组——
                  // 单锚组 anchorsOf 兜 [anchor_dir]，V1 行为逐字节不变）
                  const anchorsOfGroup = (g) => (Array.isArray(g.anchor_dirs) && g.anchor_dirs.length ? g.anchor_dirs : [g.anchor_dir]);
                  const entries = bridge.projects.map((group) => ({ key: "g:" + group.id, group, name: String(group.name || group.id), anchor: String(group.anchor_dir || ""), sessions: sessions.filter((s) => anchorsOfGroup(group).some((a) => underAnchor(s.cwd, a))) }));
                  const matched = new Set(sessions.filter((s) => entries.some((e) => underAnchor(s.cwd, e.anchor))).map((s) => s.session_id));
                  // W-PROJP1 P1-2：未立项分桶保留首个会话原始 cwd（nativeCwd）。路径三口径（设计 §0.5/1.4/附录 2）：
                  // dir(normDir 产物)=分桶 key 与比较口径；entry.anchor 沿用 dir 供展示/前缀逻辑；
                  // nativeCwd=壳桥调用口径——openPath/probePath 吃原生形态（Windows 反斜杠），不 display 化不归一化
                  const byCwd = new Map();
                  for (const session of sessions) {
                    if (matched.has(session.session_id)) continue;
                    const dir = normDir(session.cwd) || "/";
                    if (!byCwd.has(dir)) byCwd.set(dir, { list: [], nativeCwd: String(session.cwd || "") });
                    byCwd.get(dir).list.push(session);
                  }
                  for (const [dir, bucket] of byCwd) entries.push({ key: "c:" + dir, group: null, name: basename(dir) || dir, anchor: dir, nativeCwd: bucket.nativeCwd, sessions: bucket.list });
                  const latest = (entry) => Math.max(0, ...entry.sessions.map((s) => Number(s.updated_at) || 0));
                  return entries.sort((a, b) => latest(b) - latest(a) || (Number(b.group?.updated_at) || 0) - (Number(a.group?.updated_at) || 0));
                }

                function projectActionItems(entry) {
                  const items = [];
                  if (!entry) return items;
                  const sids = new Set(entry.sessions.map((s) => s.session_id));
                  for (const n of bridge.notifications) {
                    if (doneOfNotification(n) || n.actionable !== true) continue;
                    if (n.sourceContext && sids.has(n.sourceContext.sessionId)) items.push(n.title || n.kind);
                  }
                  if (entry.group) {
                    for (const confirm of bridge.pendingConfirms) {
                      if (!confirm.payload || confirm.payload.gid !== entry.group.id) continue;
                      const covered = bridge.notifications.some((n) => n.kind === "org-confirm" && !doneOfNotification(n) && n.sourceContext && n.sourceContext.entityId === confirm.id);
                      if (!covered) items.push(confirm.title || "组织确认单");
                    }
                  }
                  return items;
                }

                function artifactsOf(entry) {
                  if (!entry) return [];
                  const seen = new Map();
                  const ordered = [...entry.sessions].sort((a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0));
                  for (const session of ordered) {
                    for (const artifact of Array.isArray(session.artifacts) ? session.artifacts : []) {
                      if (!artifact || typeof artifact.path !== "string" || artifact.exists === false) continue;
                      if (!seen.has(artifact.path)) seen.set(artifact.path, { path: artifact.path, last_at: Number(artifact.last_at) || Number(artifact.first_at) || 0, session });
                    }
                  }
                  return [...seen.values()].sort((a, b) => b.last_at - a.last_at);
                }

                function bannerNode(text) {
                  const node = document.createElement("div");
                  node.className = "readonly-banner";
                  node.setAttribute("role", "status");
                  node.textContent = text;
                  return node;
                }
                function nodesFrom(markup) {
                  const template = document.createElement("template");
                  template.innerHTML = markup;
                  return template.content;
                }

                // #282 三批 N2（清单 §2.4）：项目域队列/长页/检查器签名跳帧——帧驱动 replaceChildren
                // 整树重建收口（队列折叠态/长页滚动位逐帧存活）；等待分支清签防陈旧跳帧（P1-2 同型防线）
                const bSigOf = (str) => { let h = 5381; for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0; return "b" + (h >>> 0).toString(36); };
                function renderQueue(entries) {
                  // 1123 用户实锤（test.28 项目页缺源标）：页级源集合>1 时卡内显源胶囊（单源不显噪——
                  // 与会话卡 W-SRCPILL「仅异源显示」同口径；多源时每卡标自己会话所属源）
                  const pageSrcNames = new Set();
                  for (const e of entries) for (const s of e.sessions) { const r = String((s && s.relay_source) || ""); if (r) pageSrcNames.add(r); }
                  const srcCapOf = (n) => {
                    const disp = window.__ccDeck005SourceDisplayName ? window.__ccDeck005SourceDisplayName(n) : n;
                    const col = (window.__ccDeck005SourceColor && window.__ccDeck005SourceColor(disp)) || "#6b7280";
                    return '<span class="src-cap" title="来自 ' + escapeHtml(disp) + '" style="background:' + col + 'E6;border-radius:4.5px;padding:1px 5.5px;color:#fff;font-weight:700;letter-spacing:.3px;margin-left:6px;vertical-align:1px"><svg width="9" height="9" viewBox="0 0 24 24" aria-hidden="true" style="vertical-align:-1px;margin-right:2px"><rect x="2" y="3.5" width="20" height="13.5" rx="2" fill="rgba(255,255,255,0.92)"/><path d="M8 21h8" stroke="rgba(255,255,255,0.92)" stroke-width="2.4" stroke-linecap="round"/></svg>' + escapeHtml(disp) + "</span>";
                  };
                  // W-PROJP1 P1-2：未立项（group:null）从活跃项目拆出置底折叠组（设计 §3 方案 a），
                  // 组序：活跃项目 → 待确认立项 → 挂起/归档 → 未立项。降噪靠折叠不靠过滤，所有卡始终可回。
                  const activeList = entries.filter((e) => e.group && e.group.status === "active");
                  const pendingList = entries.filter((e) => e.group && e.group.status === "pending");
                  const parkedList = entries.filter((e) => e.group && (e.group.status === "parked" || e.group.status === "archived"));
                  const unfiledList = entries.filter((e) => !e.group);
                  const card = (entry) => {
                    // W-UIV3 项目卡 v3（用户 1030「问题很多」三路审查合并 8 条）——在 pc2 骨架上
                    // 加 pc3 皮肤层（pc2 基类留给移动端同源词表，不拆交互钩子）：
                    // ①统计去胶囊（用户点名）：r3 三胶囊（N 会话/活跃/进行中）→纯文本元信息行
                    //   「N 会话 · W 进行中」（12px 次级色 · 分隔）；组态词（活跃/待确认/已挂起/未立项）
                    //   退役——组归属已由分组头（活跃项目/待确认/挂起归档/未入项目）表达，卡内不重复。
                    // ②点语言三态一套（全卡 ≤3 色）：需行动=红 / 进行中=蓝 / 其余灰；未立项=灰空心点
                    //   （「未立项」胶囊退役，降为标题前小圆点语义）。
                    // ③需行动徽章唯一胶囊位：降饱和红（cc-badge is-alert）、>9 显 9+、为 0 隐藏。
                    // ④⑤路径行：pathMeta 全正斜杠+~缩写+末两级优先（末段中文目录名恒完整）。
                    // 数据钩子（data-project-key/open/title/选择类）零变化=交互零回归。
                    const hot = entry.sessions.some((s) => s.status === "WAITING" || s.status === "ERROR");
                    const actions = projectActionItems(entry).length;
                    const working = entry.sessions.filter((s) => s.status === "WORKING").length;
                    const unfiled = !entry.group;
                    // 点语言（状态先于活动）：组态优先——未立项=灰空心/挂起归档=灰（组态主导：
                    // 非活跃组的活动不改点色）；活跃组内 需行动（含 WAITING/ERROR）=红、有进行中=蓝、其余=灰
                    const parked = !!entry.group && (entry.group.status === "parked" || entry.group.status === "archived");
                    const dot = unfiled ? "is-idle-o" : parked ? "is-idle" : (actions > 0 || hot) ? "is-act" : working > 0 ? "is-run" : "is-idle";
                    // W-PROJP1 P1-1：快捷链接（reveal 定位高亮）。openPath/probePath 吃原生路径（#158-批4a 口径）：
                    // 组卡 anchor 即 anchor_dir 原值；未立项卡 anchor 是 normDir 产物（分桶 key），必须取分桶保留的
                    // nativeCwd（设计 §1.4/附录 2 坑）。显隐沿 :3684 惯例——恒渲染按钮、无壳桥或无原生路径时
                    // display:none（浏览器端不动作），title 悬浮展示全路径（displayPath 原生形态）。
                    const nativePath = entry.group ? String(entry.anchor || "") : String(entry.nativeCwd || "");
                    const shellOpen = !!(window.ccDeck && typeof window.ccDeck.openPath === "function");
                    const openBtn = '<button class="project-open-btn" type="button" data-project-open="' + escapeHtml(nativePath) + '" aria-label="在文件夹中定位" title="在文件夹中定位 · ' + escapeHtml(displayPath(nativePath)) + '"' + (nativePath && shellOpen ? "" : ' style="display:none"') + '><svg class="icon-inline" aria-hidden="true"><use href="#icon-folder"></use></svg></button>';
                    const metaBits = [entry.sessions.length + " 会话"];
                    if (working > 0) metaBits.push(working + " 进行中");
                    // W-AGGREGATE-V1：未立项桶卡内联推荐条（主时机静默位——零弹窗零 badge，
                    // 看见了才在）。证据行常显（审计美学不藏 hover）：目录维度+共享词维度。
                    // W-AGGREGATE-V2 刀2：同源簇桶吃归一卡（不成簇/无信号桶 V1 原样降级）。
                    // 簇被冷却/静默时**不吃 V1 回落**（用户已对该簇说不——同会话集弱形态顶回=骚扰）
                    const aggClusterHintObj = unfiled ? aggregateClusterHint(entry, aggClusterMap.get(entry.anchor)) : null;
                    const aggHint = unfiled ? (aggClusterMap.has(entry.anchor) ? aggClusterHintObj : (aggClusterHintObj || aggregateHintOf(entry))) : null;
                    const aggHtml = aggHint
                      ? '<div class="agg-hint" data-agg-hint="' + escapeHtml(aggHint.dir) + '">'
                        // W-PROJTEAM1 件③（1109 拍板）：「聚合为团队」改两步「立为项目」——
                        // 主钮=并组队（预填弹窗链行为保持，AGGBUG 源判定零影响）；副钮=
                        // 仅立项目（轻立项基座可无团队，直建 no_team——sendCommand 骨架）。
                        + '<button class="agg-btn" type="button" data-agg-create="' + escapeHtml(aggHint.dir) + '" title="先立项目再组队——打开预填好的组队弹窗（推荐只预填不代创建）">立为项目（并组队）→</button>'
                        + '<button class="agg-mini-btn" type="button" data-agg-solo="' + escapeHtml(aggHint.dir) + '" title="只立项目（轻立项基座，暂不组队）——项目可独立存在，之后可在项目卡上「组建团队」">仅立项目</button>'
                        + '<span class="agg-evidence">' + escapeHtml(aggHint.cluster ? aggClusterEvidenceLine(aggHint) : aggEvidenceLine(aggHint)) + "</span>"
                        + '<button class="agg-ignore" type="button" data-agg-ignore="' + escapeHtml(aggHint.cluster ? "o:" + aggHint.origin : aggHint.dir) + '" title="本目录 24 小时内不再推荐（累计 3 次永久静默）">忽略</button>'
                        + "</div>"
                      : "";
                    // W-PROJTEAM1 件②：项目卡「团队」区两态——有团队=编制摘要+去团队跳转；
                    // 无团队=「为此项目组建团队」入口（先有项目再组队——挂靠模式 gid 预填，
                    // 不经 create=零一锚一组冲突）。挂起/归档组只读摘要不进组队口。
                    const teamInfo = entry.group ? teamStateOf(entry.group) : null;
                    const teamSeats = entry.group && Array.isArray(entry.group.headcount) ? entry.group.headcount.length : 0;
                    const teamRow = !entry.group ? "" : teamInfo.has
                      ? '<div class="pc3-team"><span class="pc3-team-sum">团队 ' + teamSeats + " 席" + (working > 0 ? " · " + working + " 在跑" : "") + '</span><button class="pc3-team-btn" type="button" data-team-go="' + escapeHtml(entry.group.id) + '" title="切到团队域看协作面">去团队 →</button></div>'
                      : (teamInfo.dissolvedAt
                        ? '<div class="pc3-team"><span class="pc3-team-sum none">团队已解散（项目留档）</span></div>'
                        : (entry.group.status === "active"
                          ? '<div class="pc3-team"><span class="pc3-team-sum none">暂无团队（项目可独立）</span><button class="pc3-team-btn" type="button" data-team-form="' + escapeHtml(entry.key) + '" title="打开预填好的组队弹窗（挂靠本项目——推荐只预填不代创建）">组建团队 →</button></div>'
                          : '<div class="pc3-team"><span class="pc3-team-sum none">暂无团队</span></div>'));
                    return '<div class="queue-card pc2 pc3' + (entry.key === selectedKey ? " selected" : "") + '" data-project-key="' + escapeHtml(entry.key) + '" title="' + escapeHtml(displayPath(entry.group ? String(entry.anchor || "") : String(entry.nativeCwd || entry.anchor || ""))) + '">'
                      + '<div class="pc2-r1"><i class="pc3-dot ' + dot + '"></i><strong class="pc2-name">' + escapeHtml(entry.name) + "</strong>" + (actions > 0 ? '<span class="cc-badge is-alert">需行动 ' + (actions > 9 ? "9+" : actions) + "</span>" : "") + "</div>"
                      + '<div class="pc2-r2"><span class="pc3-path">' + escapeHtml(pathMeta(entry.group ? entry.anchor : (entry.nativeCwd || entry.anchor))) + "</span>" + openBtn + "</div>"
                      + '<div class="pc3-meta">' + escapeHtml(metaBits.join(" · ")) + (pageSrcNames.size > 1 ? (() => { const names = []; for (const s of entry.sessions) { const r = String((s && s.relay_source) || ""); if (r && !names.includes(r)) names.push(r); } return names.slice(0, 3).map(srcCapOf).join("") + (names.length > 3 ? '<span class="pc3-src-more" title="' + escapeHtml(names.slice(3).join(" · ")) + '">+' + (names.length - 3) + " 源</span>" : ""); })() : "") + "</div>"
                      + teamRow
                      + aggHtml
                      + "</div>";
                  };
                  const group = (label, list) => list.length ? '<div class="queue-group" data-count="' + list.length + '">' + escapeHtml(label) + "</div>" + list.map(card).join("") : ""; // W-UIV3 A7：计数右对齐（CSS ::after 消费 data-count）
                  // 未立项组头：折叠箭头 + 「未立项 · N」（贴卡副行既有徽标词汇，D2-2）+ hot 点——
                  // 折叠态下组内有 WAITING/ERROR 时亮「抽屉里有要处理的」，不强行展开（卡状态点同词汇）
                  const unfiledHot = unfiledList.some((entry) => entry.sessions.some((s) => s.status === "WAITING" || s.status === "ERROR"));
                  // W-AGGREGATE-V2 刀2：簇图一次算好（card 闭包消费；deriveEntries 只读现算）
                  const aggClusterMap = aggregateClusters(unfiledList.filter((e) => e.key.indexOf("c:") === 0));
                  const unfiledMarkup = unfiledList.length
                    ? '<button class="queue-group project-unfiled-toggle" type="button" data-project-unfiled-toggle data-count="' + unfiledList.length + '" aria-expanded="' + (!unfiledCollapsed) + '"><span class="unfiled-chev">▸</span>未入项目' + (unfiledCollapsed && unfiledHot ? '<i class="status-dot waiting"></i>' : "") + "</button>" /* W-UIV3 A7：计数改 ::after 右对齐（与三组组头同款，探针目测不一致收口） */
                      + (unfiledCollapsed ? "" : unfiledList.map(card).join(""))
                    : "";
                  const markup = group("活跃项目", activeList) + group("待确认新建项目", pendingList) + group("挂起/归档", parkedList) + unfiledMarkup;
                  // W-AGGREGATE-V1 升级清单刷新（notify 域 synth 消费——注意组单条）
                  try {
                    window.__ccDeck005AggUpgrades = unfiledList
                      .map((e) => aggUpgradeOf(e, aggregateHintOf(e)))
                      .filter(Boolean);
                  } catch (_) { window.__ccDeck005AggUpgrades = []; }
                  const qSig = "q:" + bSigOf(markup); // #282 三批 N2：未变帧零重建（折叠态/hover 存活）
                  const moFirstQueue = els.queue.dataset.b2qSig === undefined; // W-UI-MOTION-BATCH：首装沿判（仅首帧 stagger，后续整队重建不重排）
                  if (els.queue.dataset.b2qSig !== qSig || !els.queue.childElementCount) {
                    els.queue.dataset.b2qSig = qSig;
                    els.queue.replaceChildren(nodesFrom(markup));
                    if (moFirstQueue && els.queue.querySelector("[data-project-key]")) window.__ccDeck005MoStagger?.(els.queue); // W-UI-MOTION-BATCH：项目队列首装 stagger（session 域单口复用）
                  }
                }

                function renderHead(entry) {
                  els.name.textContent = entry ? entry.name : "项目";
                  els.source.textContent = window.__ccDeck005SourceDisplayName ? window.__ccDeck005SourceDisplayName(bridge.relayName) : bridge.relayName; // 件十三：命名映射统一
                  // W-PROJIA 案C（v8 dhead 语言）：live 徽标 + meta 行——替代四大卡与两条蓝条
                  const liveNode = section.querySelector("[data-project-live]");
                  const metaNode = section.querySelector("[data-project-meta]");
                  if (entry) {
                    const hot = projectActionItems(entry).length;
                    const artifacts = artifactsOf(entry);
                    if (liveNode) {
                      // W-UIV3 C8：页头 live 行——文字 ● 字符与基线不齐，改结构化圆点 span（flex 对齐）
                      liveNode.hidden = false;
                      liveNode.innerHTML = '<i class="live-dot" aria-hidden="true"></i>' + entry.sessions.length + " 会话 · " + (entry.group ? 1 : 0) + " 团队" + (hot ? ' · <span class="live-hot">' + hot + " 需行动</span>" : "");
                    }
                    if (metaNode) {
                      const open = bridge.accepts.filter((a) => !a.submitted).length;
                      metaNode.hidden = false;
                      metaNode.innerHTML = '<span>只读聚合 · 目录 ' + escapeHtml(shortenDir(entry.anchor)) + '</span><span class="sep">·</span>'
                        + "<span>输出物 " + artifacts.length + "</span>" + '<span class="sep">·</span>'
                        + "<span>验收单 " + bridge.accepts.length + (open ? " · " + open + " 张未闭环" : "") + "</span>";
                    }
                    // W-WBARSLIM：project 域 hint 写点退役（目录/realpath 摘要已在项目卡与 head 源名在场）
                  } else {
                    if (liveNode) liveNode.hidden = true;
                    if (metaNode) metaNode.hidden = true;
                  }
                }

                // W-PROJIA 案C（2026-10-13 用户定版：v8 原型为桌面 UI 美学基准，
                // docs/mockups/v8-ui-interactive-v2.html「V8 项目域局部」）：主区 = v8 的
                // psec 分区 + vrow 代表条目语言——每分区默认 3 条代表，超量出「全部 N 条 ▾」
                // 就地展开（不跳页、不丢上下文）；条目点击跳来源域（v8 语义：项目域=只读
                // 观测面板，编辑回源域）。头部 live 徽标 + meta 行替代四大卡与两条蓝条（见
                // renderHead）；任务分区退役（原 tab 内容本就是「去团队域」跳转占位——正是
                // 用户判定重叠的复制品）；图纸分区能力位判 designDocsSeen。案A/案B 的
                // overviewMarkup 与六个 *TabMarkup 机制整体退役。
                const PSEC_TAKE = 3;
                const expandedSections = new Set(); // 分区展开态（域内会话态，切项目/刷新回落默认收起）
                const VROW_K = { WORKING: ["运行中", " run"], WAITING: ["待处理", " wait"], ERROR: ["错误", " err"], DONE: ["完成", ""] };
                // W-UIV3 C1-C6 聚合两行制 vrow v3：标题行（b 两行 line-clamp+ellipsis+title 全量）+
                // 元信息行（s 独占一行，团队卡不再与标题同行）；k=右侧固定 72px 徽章列（cc-badge
                // pill：运行中黄软底（S1——B2 每屏实底语义仅此态，DEV-40 审查B P1-1 绿→黄
                // 已归位）/待填待处理橙（is-warn）/错误降饱和红（is-alert）/其余幽灵灰）。
                // opts：{idTitle:标题本是裸 UUID（前 8 位等宽+title 全量）, absTs:元信息行的绝对时间
                // hover, titleHint:行 title 后缀动作提示, subExtra:.s 内追加的原始 HTML（验收单进度条）}
                const vrow = (attrs, title, sub, kText, kCls, opts) => {
                  const o = opts || {};
                  const shownTitle = o.idTitle ? String(title).slice(0, 8) : title;
                  const rowTitle = String(o.rowTitle || title) + (o.titleHint ? " · " + o.titleHint : "");
                  const subTitle = o.absTs ? absTime(o.absTs) : "";
                  return '<div class="vrow v3"' + (attrs ? " " + attrs : "") + ' title="' + escapeHtml(rowTitle) + '">'
                    + '<div class="t"><b class="' + (o.idTitle ? "v3-id" : "") + '">' + escapeHtml(shownTitle) + "</b>"
                    + (sub || o.subExtra ? '<span class="s"' + (subTitle ? ' title="' + escapeHtml(subTitle) + '"' : "") + ">" + escapeHtml(sub || "") + (o.subExtra || "") + "</span>" : "")
                    + "</div>"
                    + (kText ? '<span class="k cc-badge ' + (kCls === " run" ? "is-run" : kCls === " wait" ? "is-warn" : kCls === " err" ? "is-alert" : "is-neutral") + '">' + escapeHtml(kText) + "</span>" : "")
                    + "</div>";
                };
                function psecMarkup(id, icon, name, rows, emptyText, emptyAttrs) {
                  const expanded = expandedSections.has(id);
                  const shown = expanded ? rows : rows.slice(0, PSEC_TAKE);
                  const toggle = rows.length > PSEC_TAKE
                    ? '<button class="jump" type="button" data-psec-toggle="' + id + '">' + (expanded ? "收起 ▴" : "全部 " + rows.length + " 条 ▾") + "</button>"
                    : "";
                  const body = rows.length
                    ? shown.join("")
                    : '<div class="vrow" style="cursor:default"' + (emptyAttrs ? " " + emptyAttrs : "") + '><div class="t"><b style="color:var(--faint)">' + escapeHtml(emptyText) + "</b></div></div>";
                  return '<section class="proj-section psec" id="proj-sec-' + id + '" data-proj-section="' + id + '">'
                    + '<h5><svg class="icon-inline" aria-hidden="true"><use href="#icon-' + icon + '"></use></svg>' + escapeHtml(name) + ' <span class="cnt">' + rows.length + "</span>" + toggle + "</h5>"
                    + body + "</section>";
                }
                function sessionsRows(entry) {
                  const sessions = [...entry.sessions].sort((a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0));
                  return sessions.map((s) => {
                    const ctx = Number(s.context_limit) > 0 ? " · 上下文 " + Math.max(1, Math.min(100, Math.round((Number(s.context_usage) / Number(s.context_limit)) * 100))) + "%" : ""; // W-CTXCLAMP：999→100 与全仓口径对齐（越窗帧 129% 违直觉=显示层缺陷；其余 pct 点均已 min(100)）
                    const k = VROW_K[s.status] || ["完成", ""];
                    const bareId = !s.title && !s.initial_prompt; // C3 裸 UUID 标题降级（前 8 位等宽+hover 全量）
                    return vrow('data-domain-jump="session" data-jump-session="' + escapeHtml(s.session_id) + '"', s.title || s.initial_prompt || s.session_id, relTime(s.updated_at) + ctx, k[0], k[1], { idTitle: bareId, titleHint: "在会话域打开", absTs: s.updated_at });
                  });
                }
                function teamRows(entry) {
                  if (!entry.group) return [];
                  const g = entry.group;
                  const headcount = Array.isArray(g.headcount) ? g.headcount : [];
                  return headcount.map((m) => {
                    const sid = m && typeof m.session_id === "string" ? m.session_id : "";
                    const s = sid ? bridge.sessions.get(sid) : null;
                    const bareId = !s || (!s.title && !s.initial_prompt);
                    const title = s ? (s.title || s.initial_prompt || sid) : sid || "空席位";
                    const sub = (m && m.role ? m.role : "角色未标注") + (m && m.model ? " · " + m.model : "");
                    const k = s ? (VROW_K[s.status] || ["完成", ""]) : ["离线", ""]; /* DEV-40 T4 审查B P1-1：离线徽章橙→中性灰（词表 S6 离席=灰；原 " wait" 借 is-warn 橙=waiting 相违律①） */
                    return vrow((sid ? 'data-domain-jump="session" data-jump-session="' + escapeHtml(sid) + '"' : 'style="cursor:default"'), title, sub, k[0], k[1], { idTitle: !!sid && bareId, titleHint: "在会话域打开该成员", absTs: s ? s.updated_at : 0 });
                  });
                }
                function artifactsRows(entry) {
                  const anchor = normDir(entry.anchor);
                  return artifactsOf(entry).map((a) => {
                    const pN = normDir(a.path);
                    const rel = pN !== anchor && pN.startsWith(anchor + "/") ? displayPath(pN.slice(anchor.length + 1)) : basename(a.path);
                    const eng = ENGINES[a.session && a.session.engine] ? ENGINES[a.session.engine][0] : "";
                    return vrow('data-domain-jump="session" data-jump-session="' + escapeHtml(a.session.session_id) + '"', rel, relTime(a.last_at), eng, "", { titleHint: "查看来源会话", absTs: a.last_at });
                  });
                }
                function acceptsRows() {
                  // W-UIV3 C6/C8：验收单行——日期全格式（正式单据语境）+ 回填迷你进度条；k 徽章
                  // （已提交 neutral 幽灵/待填 warn 橙——DEV-61 归轴外登记：验收单回填生命周期非
                  // 会话运行态六轴，橙=「等你交卷」行动指向，词表 §四 豁免清单在案〔B P3-B5〕）
                  return bridge.accepts.map((a) => {
                    const judged = Number(a.judged) || 0, total = Number(a.total) || 0;
                    const pct = total > 0 ? Math.round((judged / total) * 100) : 0;
                    return vrow('data-open-acceptance="' + escapeHtml(a.id) + '"', a.title,
                      "已回填 " + judged + "/" + total + " · " + absTime(a.created_at),
                      a.submitted ? "已提交" : "待填", a.submitted ? "" : " wait",
                      { titleHint: "打开验收表单页", subExtra: '<span class="v3-prog" aria-hidden="true"><i style="width:' + pct + '%"></i></span>' });
                  });
                }
                function designRows() {
                  return bridge.designDocs.map((d) =>
                    vrow('data-design-open="' + escapeHtml(d.path) + '"', d.title, (Array.isArray(d.tags) && d.tags.length ? d.tags.slice(0, 4).map((t) => "#" + t).join(" ") : ""), d.group, "", { titleHint: "新窗打开" }));
                }

                function renderInspector(entry) {
                  // web3p R2-P2-1（B 审 P1-2 footer 时序）：恢复下沉——正常路径与 !entry 早退都经过本函数
                  //（原恢复仅挂 waiting&&hasData 分支，快照到达 waiting 归空后永不执行=主流冷载 footer 丢失）
                  const footR = section.querySelector(".workspace-footer");
                  if (footR) footR.style.display = "";
                  const actions = projectActionItems(entry);
                  if (actions.length) {
                    els.riskCount.style.display = "";
                    els.riskCount.textContent = "需行动 " + actions.length;
                    els.riskCopy.innerHTML = actions.slice(0, 3).map((line) => escapeHtml(line)).join("<br>");
                  } else {
                    els.riskCount.style.display = "none";
                    els.riskCopy.textContent = entry ? "无待行动项" : "—";
                  }
                  const artifacts = artifactsOf(entry);
                  els.artifactCount.textContent = String(artifacts.length);
                  const artRowsHtml = artifacts.slice(0, 4).map((a) => '<div class="artifact-row">' + escapeHtml(basename(a.path)) + "<span>" + escapeHtml(relTime(a.last_at)) + "</span></div>").join("");
                  const arSig = "ar:" + bSigOf(artRowsHtml); // #282 三批 N2：未变帧零重建（relTime 分钟粒度翻转才重建）
                  if (els.artifactRows.dataset.b2arSig !== arSig || !els.artifactRows.childElementCount) {
                    els.artifactRows.dataset.b2arSig = arSig;
                    els.artifactRows.innerHTML = artRowsHtml;
                  }
                  // ⑥a-4 最活跃会话水位块：项目内 context 用量占比最高会话（原型 data-context-waterline 终态）
                  if (els.waterline) {
                    const withCtx = (entry ? entry.sessions : []).filter((s) => Number(s && s.context_usage) > 0 && Number(s && s.context_limit) > 0);
                    const busiest = withCtx.sort((a, b) => Number(b.context_usage) / Number(b.context_limit) - Number(a.context_usage) / Number(a.context_limit))[0];
                    if (busiest) {
                      const pct = Math.max(1, Math.min(100, Math.round((Number(busiest.context_usage) / Number(busiest.context_limit)) * 100)));
                      els.waterline.hidden = false;
                      const wlHtml = '<div class="inspector-title"><span>最活跃会话水位</span><span>' + pct + "%</span></div>"
                        + '<div class="mini-context-meter"><i><b style="width:' + pct + '%"></b></i><span>聚合水位</span></div>'
                        + '<div class="inspector-copy">' + escapeHtml(busiest.title || busiest.initial_prompt || busiest.session_id) + " · 当前会话上下文</div>";
                      const wlSig = "wl:" + bSigOf(wlHtml); // #282 三批 N2：未变帧零重建
                      if (els.waterline.dataset.b2wlSig !== wlSig || !els.waterline.childElementCount) {
                        els.waterline.dataset.b2wlSig = wlSig;
                        els.waterline.innerHTML = wlHtml;
                      }
                    } else {
                      els.waterline.hidden = true;
                      els.waterline.textContent = "";
                    }
                  }
                }

                // W-PROJIA 案B：tab 栏移除后地基 setupStubTabs 不再为项目域建 pane——
                // workspace-body 退化为单一长页容器：总览摘要区 + 六分区（分区头带锚点，
                // 四卡点击 scrollIntoView 平滑滚动定位）。bodyPanes/setPaneContents 的
                // 多 pane 分发机制退役，统一走 renderLongPage。
                function renderLongPage(entry) {
                  if (!els.body) return;
                  // W-PROJIA 案C：v8 psec 分区长页（四区 + 图纸能力区）；任务分区退役（原 tab
                  // 内容即「去团队域」跳转占位，属用户判定的复制品）；头部摘要见 renderHead
                  let html = '<div class="psec-grid">'; // W-UIV3 C7：宽窗两列网格容器（minmax 420px；窄窗单列，CSS 媒询裁定）
                  html += psecMarkup("sessions", "chat", "会话", sessionsRows(entry), "该项目目录暂无会话，新会话由会话域发起。");
                  html += psecMarkup("team", "users", "团队", teamRows(entry), entry.group ? "编制为空，成员在团队域维护。" : "该目录未入项目，新建项目确认在团队域发起。");
                  html += psecMarkup("artifacts", "package", "输出物", artifactsRows(entry), "暂无输出物登记，输出物由会话域实时产生。");
                  html += psecMarkup("accepts", "check", "验收单", acceptsRows(), "暂无验收单登记。");
                  if (bridge.designDocsSeen && bridge.designDocs.length > 0) html += psecMarkup("design", "layers", "图纸", designRows(), "图纸目录为空。");
                  html += "</div>";
                  const lSig = "lp:" + bSigOf(html); // #282 三批 N2：未变帧零重建（长页滚动位存活）
                  if (els.body.dataset.b2lSig !== lSig || !els.body.childElementCount) {
                    els.body.dataset.b2lSig = lSig;
                    els.body.replaceChildren(nodesFrom(html));
                  }
                }

                function render() {
                  const waiting = bridge.waitingText();
                  els.queue.dataset.relayState = bridge.hasSnapshot ? "snapshot" : bridge.connection;
                  // W3P-P1-1（1104 视觉补审定罪）：waiting 早退整页=桌面项目页 90% 空白根因——
                  // 数据在场（SNAPSHOT 已到，仅 connection 态滞后/重连窗）时手机端照常渲染而桌面
                  // 吞页。修=数据优先：有 projects/sessions 就走正常渲染（与手机端同源行为）；
                  // 真无数据才进占位分支，且主区给骨架（连接态文案以左栏 banner+顶栏 hint 为
                  // 权威位，不再三重重复），footer 收起防孤悬。
                  const hasData = (Array.isArray(bridge.projects) && bridge.projects.length > 0) || bridge.sessions.size > 0;
                  if (waiting && !hasData) {
                    els.queue.dataset.b2qSig = ""; // #282 三批 N2：降级分支清签（回数据态不误跳帧）
                    if (els.body) els.body.dataset.b2lSig = "";
                    const bootBanner = bridge.bootPhase === "loading" && bridge.connection === "online" ? "已连接，数据加载中（" + (bridge.bootLoaded || 0) + " 会话已到——relay 启动渐进同步）" : waiting;
                    els.queue.replaceChildren(bannerNode(bootBanner));
                    els.name.textContent = "项目";
                    els.source.textContent = window.__ccDeck005SourceDisplayName ? window.__ccDeck005SourceDisplayName(bridge.relayName) : bridge.relayName; // 件十三：命名映射统一
                    // W-WBARSLIM：project 等待态 hint 写点退役——bootBanner（下行 replaceChildren）已承载同文案
                    if (els.body) els.body.replaceChildren(nodesFrom('<div class="proj-skel" role="status" aria-label="项目数据等待同步"><div class="skel-line w40"></div><div class="skel-line w90"></div><div class="skel-line w70"></div><div class="skel-cards"><div class="skel-card"></div><div class="skel-card"></div><div class="skel-card"></div></div></div>'));
                    const foot = section.querySelector(".workspace-footer");
                    if (foot) foot.style.display = "none"; // W3P-P1-1④：desktop-only-note 等数据到位再显（防孤悬）
                    els.riskCount.style.display = "none";
                    els.riskCopy.textContent = waiting;
                    els.artifactCount.textContent = "0";
                    els.artifactRows.replaceChildren();
                    return;
                  }
                  /* web3p R2-P2-1/P2-4（A+B converge）：本分支删除——SNAPSHOT 到达后 waitingText() 归 ""
                     （hasSnapshot 门），主流冷载时序（占位收 footer → 快照到 → waiting=""）两分支都不进
                     =footer 永久 display:none；且 hint 行被 renderHead :614/:618 同 tick 无条件覆写=死行。
                     footer 恢复下沉 renderInspector 头（null 与 entry 两路全覆盖——A 审处方） */
                  const entries = deriveEntries();
                  if (!selectedKey || !entries.some((e) => e.key === selectedKey)) {
                    // W-PROJP1：默认选中优先有行动项 → 立项组卡（未立项卡默认收在折叠组里，选中看不见）
                    const hot = entries.find((e) => projectActionItems(e).length > 0) || entries.find((e) => e.group) || entries[0];
                    selectedKey = hot ? hot.key : "";
                  }
                  renderQueue(entries);
                  const entry = entries.find((e) => e.key === selectedKey) || null;
                  renderHead(entry);
                  if (!entry) {
                    if (els.body) {
                      els.body.dataset.b2lSig = ""; // #282 三批审查 P2（review-282c-a）：空聚合分支清签——防「非空→空→同形非空」残留陈旧横幅
                      els.body.replaceChildren(nodesFrom('<div class="readonly-banner">暂无项目可聚合：SNAPSHOT 无项目组，也无会话目录可归组。</div>'));
                    }
                    renderInspector(null);
                    return;
                  }
                  renderLongPage(entry); // W-PROJIA 案B：单长页（图纸分区能力位在函数内判）
                  renderInspector(entry);
                }

                section.addEventListener("click", (event) => {
                  const target = event.target;
                  if (target.closest("[data-project-create]")) {
                    bridge.railJump("team");
                    toast("新建项目确认在团队域发起 · 项目页只读聚合");
                    return;
                  }
                  // W-DESIGNHUB 项目图纸打开：HttpOrigin 拼绝对地址新窗直开（关于页同款口径）
                  const designOpen = target.closest("[data-design-doc]");
                  if (designOpen) {
                    const origin = (typeof window.__ccDeck005HttpOrigin === "function" && window.__ccDeck005HttpOrigin()) || location.origin;
                    void window.__ccDeck005OpenUrl(origin.replace(/\/+$/, "") + designOpen.dataset.designDoc);
                    return;
                  }
                  const open = target.closest("[data-open-acceptance]");
                  if (open) { bridge.openAcceptance(open.dataset.openAcceptance); return; }
                  // W-PROJP1 P1-2：未立项折叠组头开关——先于卡片选中分支（组头不是卡，stopPropagation 防外溢）
                  const unfiledToggle = target.closest("[data-project-unfiled-toggle]");
                  if (unfiledToggle) {
                    event.stopPropagation();
                    unfiledCollapsed = !unfiledCollapsed;
                    try { localStorage.setItem(PROJECT_UNFILED_KEY, unfiledCollapsed ? "1" : "0"); } catch (_) {}
                    render();
                    return;
                  }
                  // W-PROJP1 P1-1：快捷链接——先于卡片选中分支，点击不触发选卡（选卡会切第三列总览，误触代价高）
                  const openBtn = target.closest("[data-project-open]");
                  // W-SRCMENU2 ⑥：图纸行点击 → 新窗直开 relay /design/<rel>（W-DESIGNHUB 红线：
                  // 图纸自带主题与交互，无容器页）。地址=主连接源 origin+path
                  const designBtn = target.closest("[data-design-open]");
                  if (designBtn) {
                    event.stopPropagation();
                    const p = designBtn.dataset.designOpen || "";
                    if (p) window.open(p, "_blank", "noopener");
                    return;
                  }
                  if (openBtn) {
                    event.stopPropagation();
                    const native = openBtn.dataset.projectOpen || "";
                    if (!native) { toast("无目录可定位"); return; }
                    if (!window.ccDeck || typeof window.ccDeck.openPath !== "function") return; // 浏览器端按钮应已隐藏，兜底不动作
                    // #106 先探后开（产物域同款）：probePath 微秒级只读 stat——目录不在本机（已删/外置盘未挂载/
                    // 远程源）明确提示，不给 openPath 报错上屏；旧壳无 probePath（升级窗口期）按「在」回落 openPath
                    const probe = typeof window.ccDeck.probePath === "function" ? window.ccDeck.probePath(native).catch(() => true) : Promise.resolve(true);
                    probe.then((ok) => {
                      if (!ok) { toast("目录不存在（可能已删除或未挂载）"); return; }
                      window.ccDeck.openPath(native, true).catch((er) => toast(String((er && er.message) || er).slice(0, 80)));
                    });
                    return;
                  }
                  const queueCard = target.closest("[data-project-key]");
                  if (queueCard) {
                    // W-AGGREGATE-V1：推荐条动作先行于选卡（条在卡内——点钮不选卡）
                    // W-PROJTEAM1 件②：项目卡「去团队」跳转（rail 切域+ccDeckTeam.select
                    // 定组——同实体两面投影，纯视图切换零数据动作）
                    const teamGo = target.closest("[data-team-go]");
                    if (teamGo) {
                      const gid = String(teamGo.dataset.teamGo || "");
                      document.querySelector('.rail-btn[data-domain="team"]')?.click();
                      const sel = window.ccDeckTeam && typeof window.ccDeckTeam.select === "function" ? window.ccDeckTeam.select : null;
                      if (sel && gid) { try { sel(gid); } catch { /* 域挂载竞态——下帧 onFrame 收敛 */ } }
                      return;
                    }
                    // W-PROJTEAM1 件②：无团队项目卡「组建团队」——挂靠模式 gid 预填
                    //（弹窗提交走 create+gid 分支=formTeamOnGroup，不经 createGroup=零
                    // 一锚一组冲突）；预填链与 agg-create 同构（成员=项目下会话活跃序）。
                    const teamForm = target.closest("[data-team-form]");
                    if (teamForm) {
                      const key = String(teamForm.dataset.teamForm || "");
                      const entry2 = deriveEntries().find((e) => e.key === key);
                      if (entry2 && entry2.group) {
                        const open = window.ccDeckTeam && typeof window.ccDeckTeam.openTeamCreate === "function" ? window.ccDeckTeam.openTeamCreate : null;
                        if (!open) { toast("团队域未就绪，稍后再试"); return; }
                        open({
                          gid: entry2.group.id,
                          name: entry2.group.name,
                          anchor: entry2.group.anchor_dir,
                          ...(Array.isArray(entry2.group.anchor_dirs) && entry2.group.anchor_dirs.length ? { dirs: entry2.group.anchor_dirs } : {}),
                          tier: entry2.group.tier === "正经立项" ? "正经立项" : "轻立项",
                          members: [...entry2.sessions].sort((a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0)).map((s) => s.session_id),
                          origin: "来自项目页 · 为此项目组建团队",
                        });
                      }
                      return;
                    }
                    // W-PROJTEAM1 件③：两步入口副钮「仅立项目」——直建轻立项基座
                    //（no_team，无弹窗）；命令通道离线时响亮失败不静默。
                    const aggSolo = target.closest("[data-agg-solo]");
                    if (aggSolo) {
                      const dir = String(aggSolo.dataset.aggSolo || "");
                      const entry3 = deriveEntries().find((e) => e.key === "c:" + dir);
                      const clusterHint3 = entry3 ? aggregateClusterHint(entry3, aggregateClusters(deriveEntries().filter((e) => e.key.indexOf("c:") === 0)).get(dir)) : null;
                      const hint3 = clusterHint3 || (entry3 ? aggregateHintOf(entry3) : null);
                      if (!hint3) { toast("目录信息已变化，稍后再试"); return; }
                      // 记账形态刻意用 Object.assign（同义异形）：test-aggbug ④ 组的源文
                      // 切片以主钮 handler 内的展开记账行为 end 锚取首现——本块位于主钮
                      // handler 之前，若同形会先命中致切片窗塌（end<start 恒空串四断言齐崩）
                      aggPrefs[dir] = Object.assign(aggPrefs[dir] || {}, { actedAt: Date.now() }); aggPrefsSave();
                      bridge.sendCommand("COMMAND_ORG_ACTION", { action: "create", name: hint3.name, anchor_dir: dir, tier: "轻立项", headcount: [], no_team: true, ...(hint3.cluster && hint3.dirs ? { anchor_dirs: hint3.dirs } : {}) })
                        .then((ack) => {
                          if (ack && ack.ok) toast(ack.data && ack.data.needsConfirm ? "项目已提交，等确认卡 ✓" : "项目已立（暂无团队）——可在项目卡「组建团队」");
                          else toast("仅立项目失败：" + ((ack && ack.error) || "未知错误"));
                        })
                        .catch(() => toast("命令通道未接入，无法立项目"));
                      return;
                    }
                    const aggCreate = target.closest("[data-agg-create]");
                    if (aggCreate) {
                      const dir = String(aggCreate.dataset.aggCreate || "");
                      const entry = deriveEntries().find((e) => e.key === "c:" + dir);
                      // W-AGGREGATE-V2 刀2：簇卡点击=簇形态预填（锚列表 dirs+全簇成员）
                      const clusterHint = entry ? aggregateClusterHint(entry, aggregateClusters(deriveEntries().filter((e) => e.key.indexOf("c:") === 0)).get(dir)) : null;
                      const hint = clusterHint || (entry ? aggregateHintOf(entry) : null);
                      if (entry && hint) {
                        const open = window.ccDeckTeam && typeof window.ccDeckTeam.openTeamCreate === "function" ? window.ccDeckTeam.openTeamCreate : null;
                        if (!open) { toast("团队域未就绪，稍后再试"); return; }
                        // 成员源一致性（W-AGGBUG）：全簇/全桶成员 relay_source 一致且能对位某源名
                        // → 弹窗源随成员预选（消灭云视角下 defSrc=cloud 而成员全本机的错位）；
                        // 混源/无名册/对不上=不传（弹窗回落视角判定，旧行为）
                        const prefillSessions = (hint.cluster
                          ? deriveEntries().filter((e) => e.key.indexOf("c:") === 0 && hint.dirs.indexOf(e.anchor) >= 0).flatMap((e) => [...e.sessions])
                          : [...entry.sessions]
                        ).sort((a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0));
                        let prefillSource = null;
                        try {
                          const ss = window.__ccDeck005SourceState ? window.__ccDeck005SourceState() : null;
                          const srcs = new Set(prefillSessions.map((s) => String(s.relay_source || s.source || "")));
                          if (ss && srcs.size === 1) {
                            const only = [...srcs][0];
                            if (only && only === String(ss.cloudRelayName || "")) prefillSource = "cloud";
                            else if (only && only === String(ss.lanRelayName || "")) prefillSource = "local";
                          }
                        } catch (_) { prefillSource = null; }
                        // 预填五位（teampolish ⑭ 参数位）：名=目录 basename/锚=桶目录/
                        // 成员=活跃序预勾（含野生——观察位语义在弹窗行内标注）/
                        // 档=轻立项（低摩擦缺省，正经立项留给用户主动升）/origin=溯源小注
                        open({
                          name: hint.name,
                          anchor: dir,
                          ...(hint.cluster && hint.dirs ? { dirs: hint.dirs } : {}), // V2：簇预填锚列表（建团弹窗 anchor_dirs 消费）
                          tier: "轻立项",
                          ...(prefillSource ? { source: prefillSource } : {}), // W-AGGBUG：源随成员对齐
                          members: prefillSessions.map((s) => s.session_id),
                          origin: hint.cluster ? aggClusterEvidenceLine(hint) : aggEvidenceLine(hint),
                        });
                        aggPrefs[dir] = { ...(aggPrefs[dir] || {}), actedAt: Date.now() }; aggPrefsSave(); // 已交互记账（升级时机不再打扰）
                      }
                      return;
                    }
                    const aggIgnore = target.closest("[data-agg-ignore]");
                    if (aggIgnore) {
                      const dir = String(aggIgnore.dataset.aggIgnore || "");
                      const prev = aggPrefs[dir] || {};
                      aggPrefs[dir] = { ...prev, ignoredAt: Date.now(), rejects: (prev.rejects || 0) + 1 };
                      aggPrefsSave();
                      toast(prev.rejects && (prev.rejects + 1) >= AGG_MAX_REJECTS ? "本目录已静默（累计忽略 " + AGG_MAX_REJECTS + " 次）" : "已忽略 · 本目录 24 小时内不再推荐");
                      render();
                      return;
                    }
                    selectedKey = queueCard.dataset.projectKey || ""; render(); return;
                  }
                  // W-PROJIA 案C：分区「全部 N 条 ▾」就地展开/收起（超量分区才有；
                  // 展开态域内会话态记忆，render 后滚动位置随内容自然保持）
                  const psecToggle = target.closest("[data-psec-toggle]");
                  if (psecToggle) {
                    const id = psecToggle.dataset.psecToggle || "";
                    if (expandedSections.has(id)) expandedSections.delete(id);
                    else expandedSections.add(id);
                    render();
                    return;
                  }
                  const jump = target.closest("[data-domain-jump]");
                  if (jump) {
                    bridge.railJump(jump.dataset.domainJump);
                    if (jump.dataset.jumpSession) bridge.selectSessionCard(jump.dataset.jumpSession);
                  }
                });

                // W-DESKNOTIFY：project 域渲染走桌面可见性门+rAF 合并（原唯一直渲重域——
                // 手机端 project 列表由 mobile.js renderProject 独立驱动，本 render 纯桌面）
                bridge.subscribe(() => { const g = window.__ccDeck005DeskRender; if (g) g.run(render); else render(); });
                setTimeout(() => { const g = window.__ccDeck005DeskRender; if (g) g.run(render); else render(); }, 0);
              })();
            
// ---------- #282 定向渲染共享单口：keyed 子项 reconcile ----------
// 渲染热点问题族（#281 附清单）根因=整容器重建（innerHTML/replaceChildren）→ 浏览器侧
// 一切瞬态（滚动位/焦点/选区/动画/输入草稿）归零。本单口按 key 对齐新旧子项：
//   · html 未变的子项 → 节点零触碰（身份保住 ⇒ 焦点/选区/输入草稿天然存活）
//   · 变化的子项 → 单节点替换；新增/删除 → 定点插删；乱序 → 就地搬移
// 节点上记 __rkHtml 缓存做 O(1) 等值比较。首次运行把容器内无 data-rk 的存量子节点
// 整体迁移为 keyed（旧全量渲染语义无痛过渡）。调用方负责容器本体复用（不重建容器
// ⇒ scrollTop 天然保持；#281 类 scrollTop 记录/恢复补丁继续作兜底）。
window.__ccDeck005Reconcile = function reconcileKeyed(container, desired) {
  if (!container) return { kept: 0, replaced: 0, added: 0, removed: 0 };
  const doc = container.ownerDocument || document;
  const parse = (html) => {
    const t = doc.createElement("template");
    t.innerHTML = html;
    return t.content.firstElementChild;
  };
  const existing = new Map();
  for (const el of Array.from(container.children)) {
    const k = el.getAttribute && el.getAttribute("data-rk");
    if (k != null) existing.set(k, el);
  }
  const stats = { kept: 0, replaced: 0, added: 0, removed: 0 };
  const seen = new Set();
  let prev = null;
  const place = (node) => container.insertBefore(node, prev ? prev.nextSibling : container.firstChild);
  for (const pair of desired) {
    const key = pair[0], html = pair[1];
    // 同键守卫（#282 四批审查 B3，review-282d-b 真浏览器坐实）：重复键 desired 后续跳过
    //（首键胜出）——无守卫时 existing Map 同键 last-wins → replaceChild 摘离节点 → 后续同
    // 键对以 __rkHtml 匹配走 kept 分支 place() 把离体节点再插回=每帧+1 无上界静默增殖。
    // 单口一处守卫，全部八个调用点免疫（比改各调用方键公式便宜）。
    if (seen.has(key)) continue;
    seen.add(key);
    const cur = existing.get(key);
    if (cur && cur.__rkHtml === html) {
      const at = prev ? prev.nextSibling : container.firstChild;
      if (at !== cur) place(cur); // 乱序搬移（不重建节点）
      prev = cur; stats.kept++; continue;
    }
    const node = parse(html);
    if (!node) continue;
    node.setAttribute("data-rk", key);
    node.__rkHtml = html;
    if (cur) { container.replaceChild(node, cur); stats.replaced++; }
    else { place(node); stats.added++; }
    prev = node;
  }
  for (const [k, el] of existing) if (!seen.has(k)) { el.remove(); stats.removed++; }
  // 非 keyed 残留清场（首跑迁移/零散节点）——keyed 体系语义=容器子集完全由 desired 组成
  for (const el of Array.from(container.children)) if (!(el.getAttribute && el.getAttribute("data-rk"))) { el.remove(); stats.removed++; }
  return stats;
};

// ======================= follow-up UI 批（1029）bridge 层基建 =======================
// 件E：徽章底色自定义——引擎/源徽章底色 CSS 变量化消费端。存储=localStorage
// cc-deck-005-badge-colors = { engines: {<engineId>: "#hex"}, sources: {<源显示名>: "#hex"} }；
// 件E 徽章配色：1117 用户令整功能移除——应用器/存储键/启动恢复退役；残留 localStorage 数据一次性清理
try { localStorage.removeItem("cc-deck-005-badge-colors"); } catch (_) {}
try { document.getElementById("cc-badge-custom-style")?.remove(); document.documentElement.removeAttribute("data-badge-custom"); } catch (_) {}

// 件F 滚动条「滚动才显」——随 base.css 件F 段同裁决退役（被 dev 微信式滚动条 wx-sb 取代，
// session-scrollbar.js 承载），scrolling 类监听一并移除防死代码（无消费方的全局捕获监听）。
