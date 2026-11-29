// S2-A1（DEV-75 W1·R1 根修）网络事件驱动重连测试：store ctor 注册 expo-network
// 监听（net-watch.ts 薄封装），「连通翻真/网络换型」按态分诊——此前 WiFi↔蜂窝切换
// 只能靠 55s 无下行看门狗发现（前台跨网 ≈57s 黑屏期，「重连特别慢」主源）。
//
// 覆盖面：
//   A. ctor 接线：store 加载即订阅（listener 落 globalThis.__s2a1Net）
//   B. 翻真分诊：reconnecting 长退避 → connConnect 立即重试（退避 timer 清、
//      state=connecting、epoch 递增）——跨网 ≤5s 承诺的状态机底座
//   C. 翻假不动作：WIFI→NONE（connected false）状态/退避 timer/retryAt 原样
//   D. 跨网互切主形态：WIFI→NONE→CELLULAR 翻真 → 立即重连
//   E. online 换型：CELLULAR→WIFI（持续连通）→ connResumeProbe 补 PING；
//      800ms 无回判死 → connDead＋零延迟重连（state=connecting、旧 ws 收尸）
//   F. fastRetry 既有语义回归：fastRetry=true 断连 → scheduleReconnect 800ms 快发
//   G. awaitWake 不抢：待唤醒 conn 收网络事件不 connConnect（保 relay-online 广播快路）
//   H. 单源过滤：aggregate=false 且非活动源 → 不分诊（onForeground 同口径）
//   I. 降级安全：无 expo-network（resolve 抛）→ subscribeNetEvents 返回 null 不抛
//
// 桩层同 test-lanfix-wsurl.ts（registerHooks 家族）；expo-network 桩为可控事件源
//（listener 落 globalThis.__s2a1Net，测试侧 fire 驱动）。net-watch.ts 的裸 require
// 在 tsx/ESM 下走 globalThis 回落——本文件 import store 前先备好 createRequire。
// 夹具 wsUrl 故意非法（s2a1:// 协议头）：probeLan 的 new WebSocket 同步抛 → 探测
// 链在微任务拍内确定性失败回落重连——零真网络、零悬挂 timer（可达地址在代理 TUN
// 环境下秒拒/悬挂不定，connCycle 异步尾巴会翻状态成竞态）。
// 直跑：cd expo-app && node --import tsx scripts/test-s2a1-netevent.ts
// store.ts 顶层 new RelayStore() 起 5s 巡检 interval——末尾必须 process.exit。

// @ts-expect-error node:module 未进 expo tsconfig types 字段
import { registerHooks, createRequire } from "node:module";

type RequireLike = ReturnType<typeof createRequire> & { cache: Record<string, unknown> };
// net-watch 的 require 回落垫（须在 import store 之前备好）
(globalThis as unknown as { require: RequireLike }).require = createRequire(new URL("./test-s2a1-netevent.ts", import.meta.url) as never) as RequireLike;

type ResolveResult = { url: string; shortCircuit?: boolean };
type LoadResult = { format: string; source?: string; shortCircuit?: boolean };
interface ModuleHooks {
  resolve?(specifier: string, context: unknown, nextResolve: (s: string, c: unknown) => ResolveResult): ResolveResult;
  load?(url: string, context: unknown, nextLoad: (u: string, context: unknown) => LoadResult): LoadResult;
}

const STUB_BASES = new Set([
  "react",
  "react-native",
  "@react-native-async-storage",
  "react-native-safe-area-context",
  "react-native-svg",
  "react-native-webview",
  "expo",
  "expo-constants",
  "expo-crypto",
  "expo-clipboard",
  "expo-file-system",
  "expo-intent-launcher",
  "expo-sharing",
  "expo-linear-gradient",
  "expo-image-picker",
  "expo-image-manipulator",
  "expo-document-picker",
  "expo-camera",
]);

const STUB_NAMES = [
  "Alert", "Animated", "AppState", "DeviceEventEmitter", "Dimensions", "FlatList",
  "Fragment", "Image", "Keyboard", "Linking", "Modal", "PanResponder",
  "PermissionsAndroid", "Platform", "Pressable", "RefreshControl", "SafeAreaView",
  "ScrollView", "Share", "StyleSheet", "Switch", "Text", "TextInput", "Vibration",
  "View", "useSafeAreaInsets", "requireOptionalNativeModule", "fetch",
  "getRandomBytes", "getStringAsync", "setStringAsync", "CameraView",
  "BarcodeScanningResult", "LinearGradient", "WebView", "Svg", "Circle", "Rect",
];

const MAGIC_SRC = `
const magic = (() => {
  let m;
  const fn = function () { return m; };
  m = new Proxy(fn, {
    get(_t, p) {
      if (p === "then") return () => new Promise(() => {});
      if (p === "catch" || p === "finally") return () => new Promise(() => {});
      if (p === "prototype") return fn.prototype;
      if (p === "length") return 0;
      if (p === "name") return "stub";
      if (p === Symbol.toPrimitive || p === "toString") return () => "";
      if (p === Symbol.toStringTag) return "Stub";
      if (p === Symbol.iterator) return () => ({ next: () => ({ done: true, value: undefined }) });
      return m;
    },
    apply() { return m; },
    construct() { return {}; },
  });
  return m;
})();
export default magic;
${STUB_NAMES.map((n) => `export const ${n} = magic;`).join("\n")}
`;

// 可控 expo-network 桩：listener 收进 globalThis.__s2a1Net，测试侧 fire 驱动；
// __s2a1NetBroken=true 时 resolve 抛（降级路径 I 用）
const NET_SRC = `
const L = ((globalThis.__s2a1Net) ??= []);
export function addNetworkStateListener(l) { L.push(l); return { remove() { const i = L.indexOf(l); if (i >= 0) L.splice(i, 1); } }; }
`;

const hooks: ModuleHooks = {
  resolve(specifier, context, nextResolve) {
    if (specifier === "expo-network") {
      if ((globalThis as unknown as { __s2a1NetBroken?: boolean }).__s2a1NetBroken) {
        throw new Error("Cannot find module 'expo-network'（桩拔除：降级路径）");
      }
      return { url: "stub:expo-network", shortCircuit: true };
    }
    const base = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
    if (STUB_BASES.has(base)) return { url: `stub:${specifier}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:expo-network") return { format: "module", source: NET_SRC, shortCircuit: true };
    if (url.startsWith("stub:")) return { format: "module", source: MAGIC_SRC, shortCircuit: true };
    if (url.endsWith(".png") || url.endsWith(".ttf")) return { format: "module", source: "export default null;", shortCircuit: true };
    return nextLoad(url, context);
  },
};
registerHooks(hooks);

let pass = 0, fail = 0;
const ok = (c: boolean, n: string) => { if (c) { pass++; console.log(`  ok ${n}`); } else { fail++; console.error(`  FAIL ${n}`); } };

interface ConnLike { id: string; [k: string]: unknown }
type Timer = ReturnType<typeof setTimeout>;

function makeConn(id: string, over: Record<string, unknown> = {}): ConnLike {
  const sends: string[] = [];
  const ws = {
    readyState: 1, // WebSocket.OPEN
    send: (m: string) => sends.push(m),
    close: () => {},
  };
  return {
    id,
    name: `源-${id}`,
    entry: { id, name: id, wsUrl: "s2a1://deterministic-fail" },
    cfg: { wsUrl: "s2a1://deterministic-fail", token: "t" },
    cloudCfg: null,
    ws,
    channel: "lan",
    state: "offline",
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
    acceptances: [],
    allowRules: null,
    empHome: null,
    projects: null,
    orgConfirms: [],
    boards: new Map(),
    boardFreshAt: new Map(),
    leaderSessionId: "",
    experiences: null,
    experienceEnabled: true,
    rules: null,
    rulesEnabled: true,
    anchoredBoards: new Set(),
    boardResync: new Set(),
    authFlow: null,
    sessions: new Map(),
    timelines: new Map(),
    reconnectDelay: 1000,
    reconnectTimer: null,
    connEvents: [],
    countdownTimer: null,
    retryAt: 0,
    relayName: "",
    lanHint: "",
    lanToken: "",
    lanUpgrading: false,
    lanUpgradeCool: 0,
    lanProbeCool: 0,
    fastRetry: false,
    hbTimer: setInterval(() => {}, 1_000_000), // truthy 即满足 connResumeProbe 的在场守卫
    probeTimer: null,
    lastDownAt: Date.now(),
    connectStartedAt: 0,
    epoch: 0,
    pendingCmds: new Map(),
    awaitWake: false,
    wakePings: 0,
    resumeCheck: false,
    wanDev: null,
    artPool: "no",
    artPoolData: [],
    artPoolProbing: false,
    sends,
    ...over,
  } as ConnLike;
}

async function main(): Promise<void> {
  // @ts-expect-error The direct test runner loads TypeScript through tsx.
  const storeMod = await import("../src/store.ts");
  const { store } = storeMod as { store: unknown };
  // @ts-expect-error 同上
  const netWatch = await import("../src/net-watch.ts") as { subscribeNetEvents: (l: (s: { type?: string; isConnected?: boolean }) => void) => (() => void) | null };

  const iv = store as unknown as {
    conns: Map<string, ConnLike>;
    aggregate: boolean;
    activeId: string;
    onNetEvent: (s: { type?: string; isConnected?: boolean }) => void;
    scheduleReconnect: (c: ConnLike) => void;
  };
  iv.aggregate = true; // 聚合模式：分诊遍历全部 conns（单源过滤另测 H）
  iv.activeId = "";

  type NetListener = (s: { type?: string; isConnected?: boolean }) => void;
  const netListeners = (): NetListener[] => (globalThis as unknown as { __s2a1Net?: NetListener[] }).__s2a1Net ?? [];
  const fire = (type: string, isConnected: boolean): void => netListeners().forEach((l) => l({ type, isConnected }));
  const num = (c: ConnLike, k: string): number => c[k] as number;

  console.log("== S2-A1：网络事件驱动重连（mock 网络事件 × 状态机）==");

  // ---------- A. ctor 接线 ----------
  ok(netListeners().length === 1, "A1 store 加载即订阅网络事件（ctor 注册落地）");

  // ---------- 夹具 ----------
  // A：reconnecting 长退避（跨网黑屏的主角形态）；B：online 假在线复核对象；C：待唤醒
  const connA = makeConn("s2a1A");
  const connB = makeConn("s2a1B");
  const connC = makeConn("s2a1C", { awaitWake: true });
  iv.conns.set("s2a1A", connA);
  iv.conns.set("s2a1B", connB);
  iv.conns.set("s2a1C", connC);

  const armReconnecting = (c: ConnLike): Timer => {
    c.state = "reconnecting";
    c.retryAt = Date.now() + 60_000;
    c.reconnectDelay = 60_000;
    const t: Timer = setTimeout(() => { throw new Error("不应触发：长退避 timer 该被 connConnect 清掉"); }, 60_000);
    c.reconnectTimer = t;
    return t;
  };

  // ---------- B. 翻真（含首事件基线扫）→ 立即重连 ----------
  armReconnecting(connA);
  const epochBefore = num(connA, "epoch");
  fire("WIFI", true);
  ok(connA.state === "connecting", "B1 reconnecting 收翻真事件 → connConnect 立即重试（state=connecting，不等 60s 退避）");
  ok(connA.reconnectTimer === null, "B2 退避 timer 已清（不残留双连）");
  ok(num(connA, "epoch") === epochBefore + 1, "B3 epoch 递增（旧探测链作废）");
  ok(connC.state === "offline" && connC.awaitWake === true && num(connC, "connectStartedAt") === 0, "B4 awaitWake 收翻真事件不抢连（保 relay-online 广播快路）——G 前置锚");

  // ---------- C. 翻假不动作 ----------
  const timerC = armReconnecting(connA);
  const retryAtC = num(connA, "retryAt");
  const bSend0 = (connB.sends as string[]).length;
  fire("NONE", false);
  ok(connA.state === "reconnecting" && connA.reconnectTimer === timerC && num(connA, "retryAt") === retryAtC, "C1 断网翻假不动作（状态/退避 timer/retryAt 原样，既有退避接管）");
  ok((connB.sends as string[]).length === bSend0 && connB.probeTimer === null, "C2 online 收翻假事件不探测（NONE 非有效换型不触发）");

  // ---------- D. 跨网互切主形态：WIFI→NONE→CELLULAR 翻真 ----------
  fire("CELLULAR", true);
  ok(connA.state === "connecting" && connA.reconnectTimer === null, "D1 蜂窝翻真 → 立即重连（跨网切换 ≤5s 的状态机底座）");

  // ---------- E. online 换型 → resumeProbe 800ms 判死＋零延迟重连 ----------
  // 复原在线形态：真在线 conn 的 ws 必在场（此前 sweep 的 connCycle 会置 null——
  // 那是探测中的连接形态，不是 online）；清掉回落残留 timer，重新挂 fake ws
  if (connB.reconnectTimer) clearTimeout(connB.reconnectTimer as Timer);
  connB.reconnectTimer = null;
  connB.state = "online";
  const probeSends: string[] = [];
  connB.ws = { readyState: 1, send: (m: string) => probeSends.push(m), close: () => {} }; // 新挂 OPEN 假 ws
  connB.lastDownAt = Date.now() - 60_000; // 陈旧：判死后走零延迟重连
  connB.fastRetry = true;
  const epochAtFire = num(connB, "epoch");
  fire("WIFI", true); // CELLULAR→WIFI 持续连通：换型触发（非翻真）
  ok(probeSends.length >= 1 && probeSends[probeSends.length - 1].includes('"PING"'), "E1 online 换型 → connResumeProbe 补 PING（800ms 判死窗开跑）");
  ok(connB.probeTimer !== null, "E2 probeTimer 在场（复用既有 resumeProbe 探测链）");
  await new Promise((r) => setTimeout(r, 950)); // 800ms 无 PONG → connDead＋零延迟 connConnect
  ok(num(connB, "epoch") > epochAtFire, "E3 800ms 无回判死 → 零延迟重连（epoch 递增=connConnect 已发起，非退避空等）");
  ok(connB.ws === null, "E4 旧 ws 已收尸（killWs 同步收口）");
  ok(((connB.connEvents as Array<{ kind: string }>)[0] ?? {}).kind === "hb-timeout", "E5 判死入账 connEvents（hb-timeout 打点）");

  // ---------- F. fastRetry 既有语义回归（scheduleReconnect 路径） ----------
  connA.state = "offline";
  connA.fastRetry = true;
  connA.reconnectDelay = 60_000;
  iv.scheduleReconnect(connA);
  ok(connA.state === "reconnecting" && num(connA, "retryAt") - Date.now() <= 900, "F1 fastRetry=true → 800ms 快发（既有语义不因本批漂移）");
  if (connA.reconnectTimer) clearTimeout(connA.reconnectTimer as Timer);
  connA.reconnectTimer = null;

  // ---------- G. awaitWake 不抢（显式重扫） ----------
  ok(connC.state === "offline" && connC.awaitWake === true && num(connC, "connectStartedAt") === 0, "G1 待唤醒 conn 历经 B/D/E 全部网络事件未被抢连（connConnect 从未发起）");

  // ---------- H. 单源模式过滤（onForeground 同口径） ----------
  iv.aggregate = false;
  iv.activeId = "不存在的活动源";
  const timerH = armReconnecting(connA);
  fire("WIFI", true);
  ok(connA.state === "reconnecting" && connA.reconnectTimer === timerH, "H1 单源模式非活动源不分诊（过滤口径与 onForeground 一致）");
  iv.aggregate = true;
  iv.activeId = "";
  clearTimeout(timerH);

  // ---------- I. 降级安全：无 expo-network 环境 ----------
  (globalThis as unknown as { __s2a1NetBroken?: boolean }).__s2a1NetBroken = true;
  const req = (globalThis as unknown as { require: RequireLike }).require;
  const cacheKey = Object.keys(req.cache).find((k) => k.includes("expo-network"));
  if (cacheKey) delete req.cache[cacheKey]; // 清缓存让 require 重走 resolve（桩拔除抛）
  ok(netWatch.subscribeNetEvents(() => {}) === null, "I1 无事件源 → subscribeNetEvents 返回 null 不抛（降级=维持 55s 看门狗旧口径）");

  console.log(`\n${fail === 0 ? "ok" : "FAIL"} - ${pass} passed, ${fail} failed（S2-A1 网络事件驱动重连）`);
  if (fail > 0) process.exit(1);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("FAIL:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
