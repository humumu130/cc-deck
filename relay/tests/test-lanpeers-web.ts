// CONNV4 批D（connv4d）：源列表 LAN 段 web 探针——渲染链+发起动作+快照消费（行为级）。
// 范式：真源码抽取直跑（test-280-conn-page 同款 blockFrom+link），靶子
// web-console/js/settings-domain.js 的 lanPeersRows/lanConnectSend/fetchLanPeers/sourceListRows
// （datasrc-B 锚跟改：lanPeersRows 行装配上收 srcLanRowData——同款真源码抽取注入 deps）。
// testlock-wording（t-67fbfe05）起职责扩为 datasrc 系列源管理面 web 锚件：SRC_TRUST_TIP/SRC_TOAST
// 常量体直 eval（非手抄替身）＋W 段三口词形直跑锚（下拉/账号副行/sdel 副行——B-1 CI 锚补位）。
//
// 断言组：
//   L 渲染链：LAN 段在五段序段4 位（acct 之后、配对码源之前）· 组播不可用/空邻居/无数据=段隐藏
//   R 行渲染：四态（待连发起钮/等待确认/已同意+未验证灰标/对方已拒绝）· 「局域网」小标 ≤3 字
//             · 同账号设备不双列（acct 段已列）
//   A 发起动作：POST lan-connect-send {dev, op:"request"} · 响应态映射 toast · 发起后强刷
//   S 快照消费：5s 节流 · 无 token 不发 · 失败静默（段隐藏非报错）
//   T toast 称谓族（datasrc-F t-bb00bff8）：SRC_TOAST 单源——常量体直 eval 真源码注入（非
//             手抄替身：产品改词形即红）＋三态/发件消费改线静态锚＋名词短语退役负锚
// 直跑：env -u CCR_ORG_DIR npx tsx tests/test-lanpeers-web.ts
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const sd = readFileSync(join(root, "web-console", "js", "settings-domain.js"), "utf-8");

let pass = 0, fail = 0;
function ok(cond: boolean, name: string) {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.error("  FAIL " + name); }
}
function blockFrom(needle: string): string {
  const i = sd.indexOf(needle);
  if (i < 0) return "";
  const j = sd.indexOf("{", i);
  let depth = 0;
  for (let k = j; k < sd.length; k++) {
    if (sd[k] === "{") depth++;
    else if (sd[k] === "}") { depth--; if (depth === 0) return sd.slice(i, k + 1); }
  }
  return "";
}
function link(block: string, params: string[], deps: Record<string, unknown>, isAsync = false): (...a: unknown[]) => unknown {
  // async 源函数须用 AsyncFunction 构造（new Function 不认 body 里的 await）
  const Ctor = isAsync ? ((Object.getPrototypeOf(async function () {}) as unknown as { constructor: FunctionConstructor }).constructor) : Function;
  const f = new Ctor(...params, "__D", "with (__D) {" + block.slice(block.indexOf("{") + 1, block.lastIndexOf("}")) + "}");
  return (...a: unknown[]) => { const p = [...a]; while (p.length < params.length) p.push(undefined); return f(...p, deps); };
}

console.log("CONNV4 批D 源列表 LAN 段 web 探针");

// ---------- 公共依赖替身 ----------
const mkDeps = () => ({
  esc: (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c: string) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string),
  srcTagHtml: (kind: string, tip?: string) => '<span class="tag" title="来源：' + kind + (tip ? " · " + tip : "") + '">' + kind + "</span>", // datasrc-D：跟产品签名（可选信任级 tip）
  acctAcctRelays: () => [{ dev: "rl-sameacct0000", name: "同账号机", online: true }],
  acctApiBase: () => "http://127.0.0.1:8787",
  acctLanToken: () => "tok-123",
  showToast: (m: string) => { deps.toasts.push(m); },
  fetchLanPeers: () => { deps.refetch++; },
  window: {},
  Date,
  LAN_PEERS: { data: null, at: 0, busy: false, retry: false, ok: true } as { data: unknown; at: number; busy: boolean; retry: boolean; ok: boolean },
  toasts: [] as string[],
  refetch: 0,
  fetchCalls: [] as Array<{ url: string; body?: string }>,
  fetchReply: { status: 200, json: { ok: true, status: "pending" } } as { status: number; json: { ok?: boolean; status?: string; error?: string } },
});
const deps = mkDeps() as ReturnType<typeof mkDeps> & { fetch: unknown };
deps.fetch = (async (url: unknown, init?: { body?: string }) => {
  (deps.fetchCalls as Array<{ url: string; body?: string }>).push({ url: String(url), body: init?.body });
  return { ok: deps.fetchReply.status === 200, status: deps.fetchReply.status, json: async () => deps.fetchReply.json };
});

const lanPeersRows = link(blockFrom("function lanPeersRows()"), [], deps) as () => string;
const lanConnectSend = link(blockFrom("async function lanConnectSend(dev)"), ["dev"], deps, true) as (d: string) => Promise<void>;
const fetchLanPeers = link(blockFrom("async function fetchLanPeers(force)"), ["force"], deps, true) as (f?: boolean) => Promise<void>;
// datasrc-B（t-7595391d）：共享行装配真源码同链注入（lanPeersRows 体内消费——保行为级而非 mock）
const srcLanRowData = link(blockFrom("function srcLanRowData()"), [], deps) as () => Array<{ dev: string; name: string; conn: string }>;
(deps as Record<string, unknown>).srcLanRowData = srcLanRowData;
// datasrc-D（t-89066066）：四态副行单源真源码同链注入（lanPeersRows/lanPeersMobileRows 体内消费）
const srcLanSubText = link(blockFrom("function srcLanSubText(conn)"), ["conn"], deps) as (c: string) => string;
(deps as Record<string, unknown>).srcLanSubText = srcLanSubText;
// datasrc-F（t-bb00bff8）：toast 称谓族单源真源码同链注入（srcLanSubText/lanConnectSend 体内消费）
// ——常量体直 eval（非手抄替身）：产品改 SRC_TOAST 词形，L2b/M3/A3/T* 即红，锁零漂移。
const SRC_TOAST_RAW = blockFrom("const SRC_TOAST");
const SRC_TOAST = new Function("return (" + SRC_TOAST_RAW.slice(SRC_TOAST_RAW.indexOf("{"), SRC_TOAST_RAW.lastIndexOf("}") + 1) + ")")() as unknown as {
  aggregate: string;
  switchTo: (n: string) => string;
  sameSource: (n: string) => string;
  lanSend: { pending: string; confirmed: string; rejected: string; fallback: string };
};
(deps as Record<string, unknown>).SRC_TOAST = SRC_TOAST;
// testlock-wording（t-67fbfe05）：A-1 幻觉锁收敛——SRC_TRUST_TIP 手抄替身同化为常量体直 eval
// （SRC_TOAST 同款写法）：产品改任一信任级短语，L5/M6/W* 即红（手抄替身自带同串副本=改产品不红，
// 锁了个寂寞——datasrc-B 双审突变实验实证）。
const SRC_TRUST_TIP_RAW = blockFrom("const SRC_TRUST_TIP");
const SRC_TRUST_TIP = new Function("return (" + SRC_TRUST_TIP_RAW.slice(SRC_TRUST_TIP_RAW.indexOf("{"), SRC_TRUST_TIP_RAW.lastIndexOf("}") + 1) + ")")() as unknown as { acct: string; pair: string; lan: string };
(deps as Record<string, unknown>).SRC_TRUST_TIP = SRC_TRUST_TIP;

// ---------- L 渲染链 ----------
{
  const PEERS = [
    { dev: "rl-aaaa1111", name: "邻居甲", pk: "pkA", ip: "192.168.1.10", port: 8787, ts: 1, conn: "none" },
    { dev: "rl-bbbb2222", name: "邻居乙", pk: "pkB", ip: "192.168.1.11", port: 8787, ts: 1, conn: "pending" },
    { dev: "rl-cccc3333", name: "邻居丙", pk: "pkC", ip: "192.168.1.12", port: 8787, ts: 1, conn: "confirmed" },
    { dev: "rl-dddd4444", name: "邻居丁", pk: "pkD", ip: "192.168.1.13", port: 8787, ts: 1, conn: "rejected" },
    { dev: "rl-sameacct0000", name: "同账号机", pk: "pkS", ip: "192.168.1.14", port: 8787, ts: 1, conn: "none" },
  ];
  (deps.LAN_PEERS as { data: unknown }).data = { ok: true, mdns: true, peers: PEERS, self: "rl-self000000" };
  const html = lanPeersRows();
  ok(html.includes("邻居甲") && html.includes("发起连接"), "L1 待连行：名字+发起连接钮（data-lan-connect）");
  ok(/data-lan-connect="rl-aaaa1111"/.test(html), "L1b 发起钮锚 dev（data-lan-connect=dev）");
  ok(html.includes("等待对方确认"), "L2 pending 行：等待对方确认 tag");
  ok((html.match(/已发起 · 等待对方确认/g) ?? []).length === 1, "L2b pending 副行=统一词形（datasrc-D：桌面旧教学词退役——B 遗留分岔收敛，与发件 toast 同源）");
  ok((html.match(/同局域网设备 · 点「发起连接」，对方确认后建立/g) ?? []).length === 1, "L2c none 态教学副行仅 1 处（不再污染 pending 态）");
  ok(html.includes("已同意") && html.includes("未验证"), "L3 confirmed 行：已同意+未验证灰标（同意≠身份信任）");
  ok(html.includes("对方已拒绝"), "L4 rejected 行：对方已拒绝（拒绝记忆发起端可见）");
  ok((html.match(/<span class="tag" title="来源：局域网 · 同意≠身份信任，数据信任需配对码或同账号">局域网<\/span>/g) ?? []).length === 4, "L5 「局域网」小标逐行带信任级 title（≤3 字，中性灰 tag——datasrc-D）");
  ok(!html.includes("rl-sameacct0000"), "L6 同账号设备不双列（acct 段已列——LAN 段过滤）");
  ok((html.match(/data-lan-connect/g) ?? []).length === 1, "L7 仅待连态给发起钮（其余三态无钮——防重复发起骚扰）");
  // 段隐藏三态
  (deps.LAN_PEERS as { data: unknown }).data = { ok: true, mdns: false, peers: PEERS, self: "rl-self" };
  ok(lanPeersRows() === "", "L8 组播不可用（mdns:false）→ 段隐藏非报错（验收点2）");
  (deps.LAN_PEERS as { data: unknown }).data = { ok: true, mdns: true, peers: [], self: "rl-self" };
  ok(lanPeersRows() === "", "L9 无邻居 → 段隐藏");
  (deps.LAN_PEERS as { data: unknown }).data = null;
  ok(lanPeersRows() === "", "L10 未拉到数据（https 云形态/拉取失败）→ 段隐藏");
  // 五段序静态锚：lanHtml 在 acctHtml 与 serversHtml 之间
  const slr = blockFrom("function sourceListRows()");
  ok(slr.includes("acctHtml + lanHtml + serversHtml"), "L11 五段序：本机+acct（在线→离线）+LAN+配对码（1117 排序口径——段4 位）");
  ok(slr.includes("!acctHtml && !lanHtml && !serversHtml"), "L11b 空态判定含 LAN 段（三段全空才空态）");
}

// ---------- M mobile 形态（datasrc-D ③A P2-1：mobile LAN 面仓内锚补位——真源码抽取直跑） ----------
{
  const lanPeersMobileRows = link(blockFrom("function lanPeersMobileRows()"), [], deps) as () => string;
  const PEERS = [
    { dev: "rl-aaaa1111", name: "邻居甲", pk: "pkA", ip: "192.168.1.10", port: 8787, ts: 1, conn: "none" },
    { dev: "rl-bbbb2222", name: "邻居乙", pk: "pkB", ip: "192.168.1.11", port: 8787, ts: 1, conn: "pending" },
    { dev: "rl-cccc3333", name: "邻居丙", pk: "pkC", ip: "192.168.1.12", port: 8787, ts: 1, conn: "confirmed" },
    { dev: "rl-dddd4444", name: "邻居丁", pk: "pkD", ip: "192.168.1.13", port: 8787, ts: 1, conn: "rejected" },
    { dev: "rl-sameacct0000", name: "同账号机", pk: "pkS", ip: "192.168.1.14", port: 8787, ts: 1, conn: "none" },
  ];
  (deps.LAN_PEERS as { data: unknown }).data = { ok: true, mdns: true, peers: PEERS, self: "rl-self000000" };
  const html = lanPeersMobileRows();
  ok(/data-lan-connect-m="rl-aaaa1111"/.test(html), "M1 mobile 发起钮锚（data-lan-connect-m=dev——③A P2-1 兑现）");
  ok((html.match(/data-lan-connect-m/g) ?? []).length === 1, "M2 仅待连态给发起钮（mobile 与桌面 L7 同口径）");
  ok((html.match(/已发起 · 等待对方确认/g) ?? []).length === 1 && (html.match(/同局域网设备 · 点「发起连接」，对方确认后建立/g) ?? []).length === 1, "M3 四态副行与桌面同词（srcLanSubText 单源——pending 分岔收敛后零漂移）");
  ok(html.includes("对方已同意 · 数据信任待建立（配对码 / 同账号）"), "M4 confirmed 副行（先例口径不动）");
  ok(html.includes("对方已拒绝"), "M5 rejected tag");
  ok((html.match(/<span class="tag" title="来源：局域网 · 同意≠身份信任，数据信任需配对码或同账号">局域网<\/span>/g) ?? []).length === 4, "M6 「局域网」tag 逐行带信任级 title（mobile 与桌面 L5 同串）");
  ok(!html.includes("rl-sameacct0000"), "M7 同账号设备不双列（mobile 同源过滤）");
  // 点击委托静态锚（③A P2-1：mobile 面锚全链——钮到委托到单发器）
  ok(sd.includes('closest("[data-lan-connect-m]")'), "M8 mobile 点击委托挂载（data-lan-connect-m → lanConnectSend 单发器）");
}

// ---------- T toast 称谓族单源（datasrc-F：SRC_TOAST 逐字锁+消费改线静态锚——真源码直 eval 非替身） ----------
{
  ok(SRC_TOAST.aggregate === "已切换数据源 · 聚合（全部源）", "T1 聚合行点击=显式动作结果（「多源聚合」名词短语 toast 退役——survey P2-8；括注对齐 trigger 行名「聚合」）");
  ok(SRC_TOAST.switchTo("公司电脑") === "已切换数据源 · 公司电脑", "T2 切换源句式保持「已切换数据源 · X」（PM 口径①）");
  ok(SRC_TOAST.sameSource("公司电脑") === "当前源 · 公司电脑（添加新源走下方 ＋ 入口）", "T3 同源点击信息性保留（结构对齐——词形逐字不动）");
  ok(srcLanSubText("pending") === SRC_TOAST.lanSend.pending && SRC_TOAST.lanSend.pending === "已发起 · 等待对方确认", "T4 LAN pending 副行与发件 toast 同串单源（D 双审 P2-a 折入——两处硬编码收敛一处）");
  ok(SRC_TOAST.lanSend.confirmed === "对方已同意 · 数据信任待建立" && SRC_TOAST.lanSend.rejected === "对方此前已拒绝——对方解除忽略后可重新发起" && SRC_TOAST.lanSend.fallback === "已发起", "T4b 发件四态其余三态词形逐字保持（收编不改字——toast 变体与副行括注差是历史设计）");
  ok(!sd.includes('showToast("多源聚合")'), "T5 纯名词短语 toast 退役负锚（聚合行点击不再「多源聚合」开口——modeBtn 兜底句式不受此锚管辖）");
  ok(sd.includes("showToast(SRC_TOAST.aggregate)"), "T6 聚合行点击消费单源（aggregate 分支改线）");
  ok(sd.includes("showToast(wasActive ? SRC_TOAST.sameSource(name) : SRC_TOAST.switchTo(name))"), "T7 同源/切换两态消费单源（generic 分支改线）");
  ok((sd.match(/showToast\(d\.status === "pending" \? SRC_TOAST\.lanSend\.pending/g) ?? []).length === 1, "T8 发件 toast 四态收编单源（lanConnectSend 改线——pending 走同串键）");
}

// ---------- A 发起动作 ----------
{
  (deps.LAN_PEERS as { data: unknown }).data = null;
  deps.fetchCalls.length = 0;
  deps.fetchReply = { status: 200, json: { ok: true, status: "pending" } };
  void lanConnectSend("rl-aaaa1111");
  await new Promise((r) => setTimeout(r, 20));
  const call = deps.fetchCalls[deps.fetchCalls.length - 1];
  ok(call?.url.includes("/api/lan-connect-send?token=tok-123"), "A1 发起走本机 relay（token 鉴权）");
  ok(call?.body === JSON.stringify({ dev: "rl-aaaa1111", op: "request" }), "A2 请求体 {dev, op:request}");
  ok(deps.toasts[deps.toasts.length - 1]?.includes("等待对方确认"), "A3 pending 响应 → toast「已发起 · 等待对方确认」");
  deps.fetchReply = { status: 200, json: { ok: true, status: "rejected" } };
  await lanConnectSend("rl-aaaa1111");
  ok(deps.toasts[deps.toasts.length - 1]?.includes("已拒绝"), "A4 rejected 响应 → toast 拒绝文案");
  deps.fetchReply = { status: 502, json: { ok: false, error: "邻居不在发现缓存" } };
  await lanConnectSend("rl-aaaa1111");
  ok(deps.toasts[deps.toasts.length - 1]?.includes("发起失败"), "A5 失败响应 → toast 人话错误");
  ok(deps.refetch >= 3, "A6 发起后强刷（at=0+fetchLanPeers(true)——状态即时回显）");
  // 点击委托静态锚
  ok(sd.includes('t.closest("[data-lan-connect]")'), "A7 点击委托挂载（data-lan-connect → lanConnectSend）");
}

// ---------- S 快照消费 ----------
{
  deps.fetchCalls.length = 0;
  (deps.LAN_PEERS as { at: number }).at = Date.now(); // 刚拉过
  void fetchLanPeers();
  await new Promise((r) => setTimeout(r, 10));
  ok(deps.fetchCalls.length === 0, "S1 5s 节流（窗口内不重发）");
  void fetchLanPeers(true);
  await new Promise((r) => setTimeout(r, 10));
  ok(deps.fetchCalls.length === 1 && deps.fetchCalls[0]?.url.includes("/api/lan-peers?token="), "S2 强刷直发（force 越节流）");
  // 无 token 不发
  (deps.acctLanToken as unknown as () => string) = () => "";
  deps.fetchCalls.length = 0;
  (deps.LAN_PEERS as { at: number }).at = 0;
  void fetchLanPeers();
  await new Promise((r) => setTimeout(r, 10));
  ok(deps.fetchCalls.length === 0, "S3 无 LAN token 不发（壳探测未命中形态——段隐藏）");
}

// ---------- A8/S4/S5 datasrc-D 加固（③B P2-2：busy 短路补拍+失败毒化窗分档） ----------
{
  (deps.acctLanToken as unknown as () => string) = () => "tok-123"; // 还原 S3 的空 token 替身
  Object.assign(deps.LAN_PEERS, { data: null, at: 0, busy: false, retry: false, ok: false });
  deps.fetchCalls.length = 0;
  deps.fetchReply = { status: 502, json: { ok: false, error: "gate" } };
  const origFetch = deps.fetch;
  let gateResolve: (() => void) | null = null;
  deps.fetch = (async (url: unknown) => {
    (deps.fetchCalls as Array<{ url: string }>).push({ url: String(url) });
    await new Promise<void>((r) => { gateResolve = r; });
    return { ok: false, status: 502, json: async () => ({ ok: false }) };
  }) as typeof origFetch;
  const realFetchLanPeers = fetchLanPeers;
  (deps as Record<string, unknown>).fetchLanPeers = realFetchLanPeers; // finally 递归补拍走真函数（覆盖计数替身）
  const p1 = realFetchLanPeers(true); // 第一发（卡在 gate——busy 窗在位）
  await new Promise((r) => setTimeout(r, 10));
  ok((deps.LAN_PEERS as { busy: boolean }).busy === true, "A8a in-flight busy 窗在位（gate 挂起中）");
  void realFetchLanPeers(true); // 强拉被 busy 短路
  await new Promise((r) => setTimeout(r, 10));
  ok(deps.fetchCalls.length === 1 && (deps.LAN_PEERS as { retry: boolean }).retry === true, "A8b busy 短路不强发但记账 retry（强拉不被静默吞）");
  gateResolve!();
  await p1;
  await new Promise((r) => setTimeout(r, 20));
  ok(deps.fetchCalls.length === 2 && (deps.LAN_PEERS as { retry: boolean }).retry === false, "A8c 释放后补拍（retry 记账兑现——发起后状态不缺席至下次渲染）");
  // 失败毒化窗分档：失败 1.5s（短）vs 成功 5s（长）
  deps.fetch = origFetch; // 还原立即落定 fetch（S4/S5 用 fetchReply 分档）
  (deps as Record<string, unknown>).fetchLanPeers = () => { deps.refetch++; }; // 还原计数替身
  Object.assign(deps.LAN_PEERS, { at: Date.now() - 2000, busy: false, retry: false, ok: false }); // 2s 前失败
  deps.fetchCalls.length = 0;
  void fetchLanPeers();
  await new Promise((r) => setTimeout(r, 10));
  ok(deps.fetchCalls.length === 1, "S4 失败毒化窗 1.5s（2s 前的失败可重试——mobile lane 补拍不被 5s 长窗跳段缺席）");
  Object.assign(deps.LAN_PEERS, { at: Date.now() - 2000, busy: false, retry: false, ok: true }); // 2s 前成功
  deps.fetchCalls.length = 0;
  void fetchLanPeers();
  await new Promise((r) => setTimeout(r, 10));
  ok(deps.fetchCalls.length === 0, "S5 成功节流窗 5s（2s 前的成功不重发——原节流语义保持）");
}

// ---------- W 三口词形直跑锚（testlock-wording t-67fbfe05：B-1 收敛——下拉/账号/sdel 三口此前仅仓外探针） ----------
// 落点裁量：并入本件（非新 test-src-wording）——F 批 SRC_TOAST 先例已把本件职责扩为 datasrc 源管理面
// web 锚件；新文件需同步 package.json+relay.yml matrix 双处=触碰 matrix-guard 红线域，小批收益不成比例。
{
  // W1 账号副行单源（srcAcctTrustSub 直 eval 零依赖）＋两壳消费静态锚
  const srcAcctTrustSub = link(blockFrom("function srcAcctTrustSub()"), [], deps) as () => string;
  ok(srcAcctTrustSub() === "同账号 · 免配对码", "W1 账号 online 副行单源逐字（srcAcctTrustSub——桌面/mobile 两壳同串）");
  ok(sd.includes("connLastSeenText(r.ts) : srcAcctTrustSub()"), "W1b 桌面账号行消费单源（offline/online 统一 sub——D 批死代码消除形态保持）");
  ok(sd.includes('srcAcctTrustSub() + " · 点击连接切到这台电脑的视角"'), "W1c mobile 账号行消费单源（信任级+行动说明拼接形态保持）");

  // W2-W5 sdel 副行（sdelSubLine 直跑——cloudCtx/hostOf 轻替身；末段挂 deps 无后续消费者）
  (deps as Record<string, unknown>).cloudCtx = { cfg: null, transport: "ws" };
  (deps as Record<string, unknown>).hostOf = (u: unknown) => String(u).replace(/^wss?:\/\//, "").split("/")[0];
  const sdelSubLine = link(blockFrom("function sdelSubLine(s, isCur, paired, mobile)"), ["s", "isCur", "paired", "mobile"], deps) as (s: { wsUrl?: string }, isCur: boolean, paired: boolean, mobile?: boolean) => string;
  const SRV = { wsUrl: "wss://a.example.com/ws" };
  ok(sdelSubLine(SRV, false, true, true) === "a.example.com · 配对码亲授", "W2 sdel mobile 已配对副行=「host · 配对码亲授」（触摸无 tooltip 位——信任级进可见副行）");
  ok(sdelSubLine(SRV, false, false, true) === "待配对 · a.example.com", "W3 sdel mobile 待配对副行=「待配对 · host」（与桌面 tag「待配对」同词形）");
  ok(sdelSubLine(SRV, false, true, false) === "a.example.com", "W4 sdel 桌面副行纯地址（信任级在 tag title——禁双写先例）");
  ok(sdelSubLine({ wsUrl: "" }, false, false, true) === "未配置", "W5 未配置态两口同词（mobile/桌面分支同串）");

  // W6-W9 下拉（connv4fMenuSources 直跑——真源码链：srcAcctRowData/srcServerFacts 直 eval，显示名/桥夹具替身）
  (deps as Record<string, unknown>).acctCred = () => ({ user: "u" });
  (deps as Record<string, unknown>).ctxPool = new Map();
  (deps as Record<string, unknown>).cloudSharedCloudServers = () => [
    { id: 7, cloud: { paired: true }, name: "公司中继", wsUrl: "wss://a.example.com/ws" },
    { id: 8, cloud: { paired: false }, name: "备用机", wsUrl: "wss://b.example.com/ws" },
  ];
  (deps as Record<string, unknown>).homeCtx = { other: true }; // ≠cloudCtx → srcServerFacts.isFg=false（非前台分支）
  (deps as Record<string, unknown>).sdelDisplayName = (e: { name?: string }) => e.name || "云桥";
  (deps as Record<string, unknown>).connLastSeenText = (ts: unknown) => (Number(ts) > 0 ? "N 前在线" : "之前在线");
  const srcAcctRowData = link(blockFrom("function srcAcctRowData()"), [], deps) as () => Array<{ dev: string; name: string; offline: boolean; ts?: number }>;
  (deps as Record<string, unknown>).srcAcctRowData = srcAcctRowData;
  const srcServerFacts = link(blockFrom("function srcServerFacts(entry)"), ["entry"], deps) as (e: { id: number }) => { id: string; paired: boolean; idMatch: boolean; isFg: boolean };
  (deps as Record<string, unknown>).srcServerFacts = srcServerFacts;
  const connv4fMenuSources = link(blockFrom("function connv4fMenuSources()"), [], deps) as () => Array<{ key: string; choice: string; name: string; tag: string; sub: string; tip?: string; offline: boolean }>;
  const rows = connv4fMenuSources();
  ok(rows.length === 2 && rows[0]?.key === "acct:rl-sameacct0000" && rows[1]?.key === "srv:7", "W6 下拉行集：acct 在线 1＋已配对 srv 1（待配对不进下拉——paired 过滤不动）");
  ok(rows[0]?.tag === "账号" && rows[0]?.sub === "同账号 · 点击连接" && rows[0]?.tip === SRC_TRUST_TIP.acct, "W7 下拉账号行：sub=A 批称谓族逐字＋tip=信任级单源同串（直 eval——产品改短语即红）");
  ok(rows[1]?.tag === "配对" && rows[1]?.sub === "a.example.com" && rows[1]?.tip === SRC_TRUST_TIP.pair, "W8 下拉配对行：sub=host＋tip=信任级单源同串");
  ok(sd.includes('(d.tip ? " · " + esc(d.tip) : "")'), "W9 下拉 tag title 拼装消费 tip（来源：X · 信任级——渲染面改线保持）");
  // W10 字面锁（F 批 T1 同款「直 eval+字面双锚」）：W7/W8 的 tip===SRC_TRUST_TIP.* 是消费关系锁
  //（两边同吃直 eval 源——产品改词形两边同变，恒真）；词形本体必须字面断言锁（突变 M-2 实证）。
  ok(SRC_TRUST_TIP.acct === "同账号即身份信任，免配对码" && SRC_TRUST_TIP.pair === "配对码亲手输入，输码即授权" && SRC_TRUST_TIP.lan === "同意≠身份信任，数据信任需配对码或同账号", "W10 三通道信任级短语逐字锁（直 eval+字面双锚——产品改任一短语即红；与 L5/M6 正则锁互补）");
}

console.log(`\nLANPEERS-WEB TESTS: ${pass} pass / ${fail} fail`);
process.exit(fail ? 1 : 0);
