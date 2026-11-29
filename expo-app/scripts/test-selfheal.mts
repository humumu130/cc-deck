// DEV-78（S2-A3）R1 单测：FGS 重启挂接＋15min 心跳触发条件（fake timers／mock）
// 直跑：cd expo-app && npm run test:selfheal
//
// 三面：
//   A 纯决策层（selfheal.ts 直 import——零 RN 依赖，node 原生可载）：
//     heartbeatShouldProbe 心跳门矩阵 / wakePlanFor 分诊矩阵 /
//     linkStateReportPlan 报位节律（注入假时钟逐拍驱动）
//   B 挂接层（notify.ts 经 registerHooks 桩载入＋可控 mock 原生模块）：
//     事件→wake 分发、报位拍「变化必写/无变化不写」、FGS 去抖陈旧位纠偏、
//     schedule/cancel 对称
//   C 源锚（Kotlin/TS 挂接防回归）：null intent 重启路径、Events 声明、worker 门、
//     store ctor 挂接、KeepAliveCard 文案、package.json 测试键

// @ts-expect-error node:module 未进 expo tsconfig types 字段（既有测试同款）
import { registerHooks } from "node:module";
// @ts-expect-error 同上
import { readFileSync } from "node:fs";

let pass = 0;
let fail = 0;
const ok = (cond: boolean, name: string, extra = ""): void => {
  if (cond) {
    pass += 1;
    console.log("  ok " + name);
  } else {
    fail += 1;
    console.error("  FAIL " + name + (extra ? "｜" + extra : ""));
  }
};

// ---------- A 纯决策层 ----------

const { heartbeatShouldProbe, wakePlanFor, linkStateReportPlan } = await import("../src/selfheal");

console.log("== A1 heartbeatShouldProbe（心跳门：全源 offline/unpaired 才探测） ==");
const v = (state: "idle" | "connecting" | "online" | "reconnecting" | "offline" | "unpaired", connectable = true, awaitWake?: boolean) => ({ state, connectable, awaitWake });

ok(heartbeatShouldProbe([]) === false, "T1a 无源不探测（零配置新机——防 JS 静默误判全死）");
ok(heartbeatShouldProbe([v("idle", false)]) === false, "T1b 仅无凭据源不探测（展示条目不算死源）");
ok(heartbeatShouldProbe([v("online")]) === false, "T1c 有活链不探测（省电门）");
ok(heartbeatShouldProbe([v("online"), v("offline")]) === false, "T1d 一活一死不探测（any-online 即拦）");
ok(heartbeatShouldProbe([v("connecting")]) === false, "T1e connecting 不探测（周期在飞，插手=搅局）");
ok(heartbeatShouldProbe([v("reconnecting")]) === false, "T1f reconnecting 不探测（退避 timer 在跑）");
ok(heartbeatShouldProbe([v("offline")]) === true, "T1g 单源 offline 探测");
ok(heartbeatShouldProbe([v("offline", true, true)]) === true, "T1h awaitWake 属 offline 子态——过门（补 hello 而非拆链）");
ok(heartbeatShouldProbe([v("unpaired")]) === true, "T1i unpaired 过门（卡面口径：offline/unpaired 皆死态）");
ok(heartbeatShouldProbe([v("offline"), v("unpaired")]) === true, "T1j 混合死态过门");
ok(heartbeatShouldProbe([v("offline"), v("idle", false)]) === true, "T1k 死源＋无凭据源——按死源判定");
ok(heartbeatShouldProbe([v("idle")]) === true, "T1l 有凭据未启（idle）过门——探测可踢起");

console.log("== A2 wakePlanFor（单源分诊 × 唤醒源） ==");
ok(wakePlanFor(v("online"), "fgs-restart") === "probe-online", "T2a FGS重启×online→复核不拆链");
ok(wakePlanFor(v("online"), "heartbeat") === "leave", "T2b 心跳×online→不动（门已拦，纵深防御）");
ok(wakePlanFor(v("reconnecting"), "fgs-restart") === "reconnect-now", "T2c FGS重启×reconnecting→清长退避立即试");
ok(wakePlanFor(v("reconnecting"), "heartbeat") === "leave", "T2d 心跳×reconnecting→等自己的周期");
ok(wakePlanFor(v("connecting"), "fgs-restart") === "leave", "T2e FGS重启×connecting→不打断在飞周期");
ok(wakePlanFor(v("connecting"), "heartbeat") === "leave", "T2f 心跳×connecting→同上");
ok(wakePlanFor(v("unpaired"), "fgs-restart") === "reverify-pair", "T2g FGS重启×unpaired→重验一次（幂等 nack）");
ok(wakePlanFor(v("unpaired"), "heartbeat") === "reverify-pair", "T2h 心跳×unpaired→重验（10min 静默被 15min 拍截短）");
ok(wakePlanFor(v("offline", true, true), "heartbeat") === "wake-ping", "T2i 心跳×awaitWake→桥 ws 活着补 hello 不拆链");
ok(wakePlanFor(v("offline"), "heartbeat") === "reconnect-now", "T2j 心跳×offline→直发（connConnect 自清退避）");
ok(wakePlanFor(v("offline"), "fgs-restart") === "reconnect-now", "T2k FGS重启×offline→直发");
ok(wakePlanFor(v("idle"), "fgs-restart") === "reconnect-now", "T2l FGS重启×idle 有凭据→发起");
ok(wakePlanFor(v("idle", false), "fgs-restart") === "leave", "T2m idle 无凭据→无从连，不动");

console.log("== A3 linkStateReportPlan（报位节律：假时钟逐拍） ==");
// 假时钟序列：模拟 JS 存活 20min 的拍点（5min 定期刷新＝300_000ms）
{
  let prev: boolean | null = null;
  let writes: boolean[] = [];
  let lastWriteAt = -300_001; // 首拍即超刷新窗（等价从未写过）
  const clock = [0, 60_000, 120_000, 180_000, 240_000, 300_001, 360_000, 660_002];
  const deadSeq = [true, true, true, false, false, false, false, false];
  clock.forEach((now, i) => {
    const plan = linkStateReportPlan(prev, deadSeq[i]!, now - lastWriteAt);
    if (plan.write) {
      writes.push(plan.allDead);
      prev = plan.allDead;
      lastWriteAt = now;
    }
  });
  // 拍0 变化必写(true)；拍1-2 无变化不写；拍3 翻转写(false)；拍5 距写已达 300_000 刷新写(false)；拍6-7 不写
  ok(writes.length === 3 && writes[0] === true && writes[1] === false && writes[2] === false,
    "T3a 写位=变化必写＋5min 定期刷新", `writes=${JSON.stringify(writes)}`);
  ok(linkStateReportPlan(null, true, Number.POSITIVE_INFINITY).write === true, "T3b 从未报过（prev=null）首拍必写");
  const fresh = linkStateReportPlan(true, true, 299_999);
  ok(fresh.write === false, "T3c 未到刷新窗且无变化→不写（时间戳节流）");
}

// ---------- B 挂接层（mock 原生模块＋快速报位拍） ----------

console.log("== B notify.attachSelfHeal（mock 分发＋报位拍＋FGS 纠偏） ==");
type ResolveResult = { url: string; shortCircuit?: boolean };
type LoadResult = { format: string; source?: string; shortCircuit?: boolean };
interface ModuleHooks {
  resolve?(specifier: string, context: unknown, nextResolve: (s: string, c: unknown) => ResolveResult): ResolveResult;
  load?(url: string, context: unknown, nextLoad: (u: string, c: unknown) => LoadResult): LoadResult;
}

// 可控桩（非 magic proxy——要的是调用记账与状态翻转）：
// react-native 只需够 notify.ts import；expo 返回挂在 globalThis 的假 RelayNotify
const RN_SRC = `
export const Platform = { OS: "android", Version: 34, select: (o) => o?.android };
export const Linking = { openSettings: () => {} };
export const PermissionsAndroid = { check: async () => true, request: async () => "granted", RESULTS: { GRANTED: "granted" } };
export const Alert = { alert: () => {} };
`;
const EXPO_SRC = `
const calls = { start: 0, stop: 0, schedule: 0, cancel: 0, report: [] };
const listeners = {};
const state = { running: false };
const mod = {
  start() { calls.start += 1; state.running = true; return true; },
  stop() { calls.stop += 1; state.running = false; },
  reportLinkState(d) { calls.report.push(d); },
  scheduleHeartbeat() { calls.schedule += 1; },
  cancelHeartbeat() { calls.cancel += 1; },
  fgsInfo() { return { running: state.running, restarts: 0, lastRestartAt: 0, lastWorkerWakeAt: 0 }; },
  addListener(ev, fn) { (listeners[ev] ??= []).push(fn); },
};
globalThis.__selfhealTestHandles = { calls, listeners, state };
export function requireOptionalNativeModule(name) { return name === "RelayNotify" ? mod : null; }
export default {};
`;

const hooks: ModuleHooks = {
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-native" || specifier === "expo") return { url: `stub:${specifier}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:react-native") return { format: "module", source: RN_SRC, shortCircuit: true };
    if (url === "stub:expo") return { format: "module", source: EXPO_SRC, shortCircuit: true };
    return nextLoad(url, context);
  },
};
registerHooks(hooks);

const { attachSelfHeal, stopForegroundService } = await import("../src/notify");
const H = (globalThis as { __selfhealTestHandles?: { calls: { start: number; stop: number; schedule: number; cancel: number; report: boolean[] }; listeners: Record<string, Array<() => void>>; state: { running: boolean } } }).__selfhealTestHandles;
if (!H) throw new Error("mock 模块句柄缺失——stub 装载失败");

const wakeCalls: string[] = [];
let mockStates: { state: "idle" | "connecting" | "online" | "reconnecting" | "offline" | "unpaired"; connectable: boolean; awaitWake?: boolean }[] = [{ state: "offline", connectable: true }];
attachSelfHeal(
  {
    states: () => mockStates,
    wake: (reason) => {
      wakeCalls.push(reason);
    },
  },
  { reportMs: 20 },
);

await new Promise((r) => setTimeout(r, 70)); // ~3 拍：拍0 写 true，拍1-2 无变化不写
ok(H.calls.report.length === 1 && H.calls.report[0] === true, "T4a 报位拍：首拍写「全源死」，无变化不重写", `report=${JSON.stringify(H.calls.report)}`);
mockStates = [{ state: "online", connectable: true }]; // 翻转：有活链
await new Promise((r) => setTimeout(r, 70));
ok(H.calls.report.length === 2 && H.calls.report[1] === false, "T4b 死活翻转必写（worker 门控不滞后）", `report=${JSON.stringify(H.calls.report)}`);

ok((H.listeners["onFgsRestart"] ?? []).length === 1 && (H.listeners["onHeartbeatWake"] ?? []).length === 1, "T4c 两事件均已订阅");
const beforeStart = H.calls.start;
(H.listeners["onFgsRestart"] ?? []).forEach((f) => f());
ok(wakeCalls.at(-1) === "fgs-restart", "T4d onFgsRestart→wake(fgs-restart)");
ok(H.calls.start === beforeStart + 1 && H.calls.schedule === 1, "T4d' 唤醒路径 ensureForeground：FGS 重起＋心跳挂链", `start=${H.calls.start} schedule=${H.calls.schedule}`);
// ROM 只杀服务不杀进程：fgRunning 陈旧 true、原生 running=false → 下次唤醒纠偏重起
(H.listeners["onHeartbeatWake"] ?? []).forEach((f) => f());
ok(wakeCalls.at(-1) === "heartbeat", "T4e onHeartbeatWake→wake(heartbeat)");
stopForegroundService();
ok(H.calls.cancel >= 1, "T4f stopForegroundService→cancelHeartbeat 对称收链");

// ---------- C 源锚（挂接防回归） ----------

console.log("== C 源锚（Kotlin/TS 挂接） ==");
const srcOf = (p: string): string => readFileSync(new URL(p, import.meta.url), "utf8");
const kt = srcOf("../modules/relay-notify/android/src/main/java/expo/modules/relaynotify/RelayNotifyModule.kt");
const worker = srcOf("../modules/relay-notify/android/src/main/java/expo/modules/relaynotify/RelayHeartbeatWorker.kt");
const storeSrc = srcOf("../src/store.ts");
const notifySrc = srcOf("../src/notify.ts");
const kaSrc = srcOf("../src/KeepAliveCard.tsx");
const pkg = srcOf("../package.json");
const selfhealSrc = srcOf("../src/selfheal.ts");

ok(kt.includes('Events("onFgsRestart", "onHeartbeatWake")'), "T5a 模块声明两事件");
ok(kt.includes("if (intent == null)"), "T5b onStartCommand 重启路径（START_STICKY 系统拉起=null intent）");
ok(kt.includes('"onFgsRestart"') && kt.includes("SelfHealState.restarts += 1"), "T5c 重启路径广播＋计数");
ok(kt.includes("SelfHealState.serviceAlive = true") && kt.includes("SelfHealState.serviceAlive = false"), "T5d serviceAlive 生死维护（onCreate/onDestroy）");
ok(kt.includes("ExistingPeriodicWorkPolicy.KEEP"), "T5e 周期任务 KEEP（防重复链）");
ok(kt.includes("NetworkType.CONNECTED"), "T5f 网络约束（无网不探测——省电）");
ok(kt.includes("15, java.util.concurrent.TimeUnit.MINUTES"), "T5g 15min 周期");
ok(kt.includes("REPORT_STALE_MS = 16L * 60_000"), "T5h JS 静默窗 16min（15min 周期＋1min 松量）");
ok(kt.includes('"fgs_ever_started", true'), "T5i start() 播种报位＋FGS 史标记");
ok(worker.includes('if (!sp.getBoolean("fgs_ever_started", false)) return Result.success()'), "T5j worker 零配置安装直接空转（防幽灵通知）");
ok(worker.includes("if (!(allDead || stale)) return Result.success()"), "T5k worker 门：JS 健康报位零动作（耗电门）");
ok(worker.includes("if (!SelfHealState.serviceAlive)"), "T5l worker 兜底：进程全灭时重建 FGS");
ok(worker.includes('"onHeartbeatWake"'), "T5m worker 广播心跳唤醒");
ok(kt.includes("return START_STICKY"), "T5n START_STICKY 保持（系统拉起语义不变）");

ok(storeSrc.includes("attachSelfHeal({"), "T6a store ctor 挂接自愈（唯一触点）");
ok(storeSrc.includes("private onExternalWake(reason: WakeReason)"), "T6b 分诊执行器在 store");
ok(storeSrc.includes('case "reverify-pair"') && storeSrc.includes('case "wake-ping"'), "T6c unpaired 重验/awaitWake 补 hello 镜像分支");
ok(storeSrc.includes("this.connResumeProbe(conn); // 复核不拆链"), "T6d online 复核走既有 resumeProbe");

ok(notifySrc.includes("if (fgRunning) scheduleHeartbeat();"), "T7a 起 FGS 同时挂心跳");
ok(notifySrc.includes("cancelHeartbeat();"), "T7b 停 FGS 对称收心跳");
ok(notifySrc.includes("opts?.reportMs ?? 60_000"), "T7c 报位拍 60s 默认（测试可注入）");
ok(!selfhealSrc.includes('from "react') && !selfhealSrc.includes('from "expo'), "T7d 决策层零 RN/expo 依赖（node 直测面）");

ok(kaSrc.includes("每 15 分钟自动探测并恢复被系统掐断的连接"), "T8a 豁限卡：自愈能力如实（15min 口径）");
ok(kaSrc.includes("冻结层代码绕不过") && kaSrc.includes("这一层代码绕不过"), "T8b 豁限卡：冻结边界如实告知（代码无法绕过）");
ok(pkg.includes('"test:selfheal"'), "T8c package.json 注册 test:selfheal");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
