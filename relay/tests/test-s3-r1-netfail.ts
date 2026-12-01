// S3-R1 断联专项模拟层测试 harness（DEV-113，总控 DEV-112／专项 DEV-75）。
// 施工图 docs/design/reconnect-resilience.md；用例矩阵 docs/design/reconnect-resilience-test-matrix.md。
// 定位：R1 模拟层（自动化、可重复、非真机）——对 S2-A1/A2/A3 **已落地**行为先行断言，
// B 落地后补矩阵即开测（B1-B3 用例骨架在矩阵文档，行为断言 TODO 占位）。
//
// 场景×行为矩阵（对应 DEV-75 测试轮定义 R1 四场景）：
//   P1  A1 手机网络事件驱动重连（cc0644b6）：ctor 接线／翻真翻假分诊／NONE-UNKNOWN 排除／
//       按态分诊（online→resumeProbe，reconnecting|offline|idle|connecting→connConnect）／
//       awaitWake·unpaired 不抢——源码锚（store.ts 是 RN 域，node 直跑不可及，锚=防回归地基）
//   P2  A2 桌面服务化退壳不断线（59ae6b98）：relay_variant_env 双源同源（内嵌 spawn＋plist
//       渲染）／label 变体／挽留决策纯函数／活跃 ws 客户端判定——main.rs 是 Rust 域（cargo
//       测试不在本 harness 成本模型内），锚＋deploy 脚本在位断言
//   P3  A3 FGS 重启即连＋15min 心跳＋电池豁限引导（0ec49a52）：三入口分派（onForeground/
//       onNetEvent/onExternalWake）／Kotlin 三 Function＋两 Events／豁免边界文案——源码锚
//   E1  A1 决策层行为：复跑 expo-app/scripts/test-s2a1-netevent.ts（DEV-79 mock 网络事件
//       状态机：跨网互切／fastRetry／awaitWake 不抢／降级安全，WiFi↔蜂窝 ≤5s 的状态机底座）
//   E2  A3 决策层行为：复跑 expo-app/scripts/test-selfheal.mts（DEV-78 心跳门／分诊矩阵／
//       报位拍）。E 段需 expo-app/node_modules（CI 只装 relay+cloud-bridge，缺依赖时 SKIP
//       计数不红——矩阵自包含口径见 ci.json $comment；本地全量）。
//   S1  断网恢复（真桥+假手机+真 CloudClient）：手机腿断→黑洞窗事件→重连补 hello→
//       replay/SNAPSHOT 补发到达（重连执行器＋last_seq 续传已落地）；并断言手机腿断联在
//       link-quality 账本**无迹**（R5/遥测盲区现状——B3 落地后此锚翻转为「有 rn 行」）
//   S3  relay 重启会合：CloudClient 换代重启（同 identity）→ 桥 rl- 重登记 → 手机收
//       relay-online 广播 ≤10s（router.ts:95-103）→ hello → 新实例 SNAPSHOT——A2 场景腿
//      （relay 不随壳死：服务化后壳退 relay 在，重启即会合）
//   S4  云桥重启：桥关停→手机/relay 双腿齐断→黑洞窗事件→桥复拉→腿自动重连（退避 1s 起
//       15s 封顶）→ relay-online 再广播 → hello 补发到达；桥腿断连在账本**有迹**（drop/
//       reconnect 行带 downtimeMs——与 S1 手机腿盲区成对照）
// data 目录隔离在临时目录（test-lib pinSandbox），不污染 relay/data 的真实云身份。
// 直跑：cd relay && env -u CCR_ORG_DIR npx tsx tests/test-s3-r1-netfail.ts
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { startCloudServer } from "../../cloud-bridge/src/index.js";
import { loadConfig } from "../src/config.js";
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
import { CloudClient } from "../src/cloud-client.js";
import { loadOrCreateIdentity } from "../src/cloud-identity.js";
import { pinSandbox } from "./test-lib.js";
import { devId, generateKeyPair, seal, unseal, type SealedBox } from "../src/e2e.js";
import type { Envelope } from "../src/types.js";

// ---------- 环境（锚路径用 import.meta 定位，不依赖 cwd） ----------
const RELAY_DIR = dirname(dirname(fileURLToPath(import.meta.url))); // …/cc-deck/relay
const REPO = dirname(RELAY_DIR);
const ROOT = pinSandbox("s3r1");
const DATA = process.env.CCR_DATA_DIR as string;
delete process.env.CC_DECK_PLUGIN;
delete process.env.CCR_EMPLOYEE_CONFIG_DIR; // pinSandbox 已钉 DATA/ORG 双目录，防外层生产指向泄漏

let pass = 0, fail = 0, skip = 0;
function ok(cond: boolean, name: string): void {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.log("  FAIL " + name); }
}
function sk(name: string, why: string): void {
  skip++; console.log("  SKIP " + name + "（" + why + "）");
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, ms = 10_000, every = 50): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await wait(every);
  }
  return fn();
}
function readSrc(rel: string): string {
  return readFileSync(join(REPO, rel), "utf8");
}

// ============ P1｜A1 手机网络事件驱动重连（源码锚） ============
console.log("P1 A1 网络事件驱动重连（store.ts/net-watch.ts 源码锚）:");
{
  const store = readSrc("expo-app/src/store.ts");
  ok(store.includes('subscribeNetEvents((s) => this.onNetEvent(s))'), "ctor 订阅网络事件（唯一触点 net-watch 薄封装）");
  ok(store.includes("private netWasConnected: boolean | null = null"), "翻真判定基准状态在（null=首事件基线未立也算翻真）");
  ok(store.includes('const became = s.isConnected === true && was !== true'), "连通翻真判定（false→true 才触发）");
  ok(store.includes(`s.type !== "NONE" && s.type !== "UNKNOWN"`), "NONE/UNKNOWN 不算有效换型（防空事件误触）");
  ok(store.includes("if (!became && !switched) return;"), "翻假/无变化不动作（既有退避接管，不抢跑攒空转）");
  ok(store.includes("this.connResumeProbe(conn);"), "online 态分诊→resumeProbe（800ms 判死＋零延迟重连既有链）");
  ok(store.includes(`conn.state === "reconnecting" || conn.state === "offline" || conn.state === "idle" || conn.state === "connecting"`), "非 online 态分诊→connConnect（开头清退避 timer）");
  ok(store.includes("if (conn.awaitWake) continue;"), "awaitWake 不抢（桥 ws 活着等 relay-online 广播是秒级快路）");
  const nw = readSrc("expo-app/src/net-watch.ts");
  ok(nw.includes('require("expo-network")') && nw.includes("} catch {"), "事件源动态 require＋整体 try/catch（无原生层降级不炸加载链）");
  ok(nw.includes("return null;"), "无事件源返回 null（回落 55s 看门狗旧口径）");
}

// ============ P2｜A2 桌面服务化退壳不断线（源码锚） ============
console.log("P2 A2 桌面服务化（main.rs/deploy 源码锚）:");
{
  const rs = readSrc("desktop-tauri/src-tauri/src/main.rs");
  ok(rs.includes("fn relay_variant_env"), "G2 变体 env 同源构造函数在");
  ok(rs.includes("let extra_env: Vec<(String, String)> = relay_variant_env(&home, M2_BUILD);"), "内嵌 spawn env 走 relay_variant_env（同源①）");
  ok(rs.includes("let mut svc_env = relay_variant_env(&home, M2_BUILD);"), "launchd plist env 走 relay_variant_env（同源②——双变体三隔离不漂移）");
  ok(rs.includes("fn relay_service_label") && rs.includes(`"label": relay_service_label()`), "G1 label 变体化＋status 暴露 label 字段");
  ok(rs.includes("fn plist_env_fragment"), "plist EnvironmentVariables 渲染同源（G2 配套）");
  ok(rs.includes("fn exit_retention_decision") && rs.includes("fn show_exit_retention_dialog"), "C-b 退出挽留：决策纯函数＋原生弹窗在");
  ok(rs.includes("fn lsof_output_has_remote_peers"), "退壳挽留条件=活跃 ws 客户端（lsof 远端 peer 判定）");
  for (const f of ["enable.sh", "disable.sh", "graceful-restart.sh"]) {
    ok(existsSync(join(REPO, "deploy", "mac-relay-launchd", f)), `deploy/mac-relay-launchd/${f} 在位（服务化装机面）`);
  }
}

// ============ P3｜A3 FGS 重启即连＋15min 心跳＋豁免引导（源码锚） ============
console.log("P3 A3 被杀保底自愈（store/Kotlin/文案源码锚）:");
{
  const store = readSrc("expo-app/src/store.ts");
  ok(store.includes("private onExternalWake(reason: WakeReason)"), "onExternalWake 分诊入口在（onFgsRestart/onHeartbeatWake 汇流）");
  ok(store.includes('wake: (reason) => this.onExternalWake(reason)'), "原生 wake 桥接挂接（三入口互不挤占：onForeground/onNetEvent/onExternalWake）");
  const mod = readSrc("expo-app/modules/relay-notify/android/src/main/java/expo/modules/relaynotify/RelayNotifyModule.kt");
  ok(mod.includes('Events("onFgsRestart", "onHeartbeatWake")'), "两事件外发（FGS 重启／心跳唤醒）");
  ok(mod.includes('Function("fgsInfo")'), "fgsInfo 查询面在（JS 侧保活去抖的权威校验源）");
  ok(mod.includes('Function("scheduleHeartbeat")') && mod.includes('Function("cancelHeartbeat")'), "15min 心跳挂/收对称面在（KEEP 防重复链）");
  ok(mod.includes('"fgs_ever_started"') || mod.includes("fgs_ever_started"), "worker 复活门 fgs_ever_started（零配置新机不造幽灵常驻）");
  ok(mod.includes("onStartCommand") || readSrc("expo-app/modules/relay-notify/android/src/main/java/expo/modules/relaynotify/RelayNotifyModule.kt").includes("START"), "onStartCommand 重启路径触点在");
  const worker = readSrc("expo-app/modules/relay-notify/android/src/main/java/expo/modules/relaynotify/RelayHeartbeatWorker.kt");
  ok(worker.includes("onHeartbeatWake"), "worker 唤醒外发（进程被拉起即分诊重连）");
  const modAll = mod + worker;
  ok(modAll.includes("PeriodicWorkRequest"), "WorkManager 周期任务（最小周期即 15min——进程死亡唯一外力）");
  ok(modAll.includes("reportLinkState"), "reportLinkState 报位门（JS 内存 worker 读不到，只认持久化报位）");
  const ka = readSrc("expo-app/src/KeepAliveCard.tsx");
  ok(ka.includes("每 15 分钟自动探测") && ka.includes("忽略电池优化"), "电池豁限引导文案（自愈能力边界如实披露：冻结层代码绕不过）");
  ok(ka.includes("dumpsys deviceidle whitelist"), "adb 一次性豁免指引在（弹窗不生效的兜底路径）");
  const notify = readSrc("expo-app/src/notify.ts");
  ok(notify.includes("scheduleHeartbeat") && notify.includes("cancelHeartbeat"), "FGS start/stop 挂收心跳（保活诉求在自愈随行）");
}

// ============ E｜A1/A3 决策层行为（复跑既有 expo 单测） ============
console.log("E 决策层复跑（expo-app/scripts，需 expo node_modules）:");
{
  const expoDir = join(REPO, "expo-app");
  const hasDeps = existsSync(join(expoDir, "node_modules", "tsx"));
  const runExpo = (script: string, name: string) => {
    if (!hasDeps) { sk(name, "expo-app/node_modules 不在（CI 矩阵只装 relay+cloud-bridge）"); return; }
    const r = spawnSync(process.execPath, ["--import", "tsx", script], {
      cwd: expoDir, encoding: "utf8", timeout: 180_000,
      env: { ...process.env, CCR_DATA_DIR: DATA, CCR_NO_TITLE_GEN: "1" },
    });
    const tail = ((r.stdout ?? "") + (r.stderr ?? "")).trim().split("\n").slice(-6).join(" | ");
    ok(r.status === 0, `${name} 全绿（exit=${r.status}${r.status !== 0 ? `；尾输出：${tail.slice(0, 400)}` : ""}）`);
  };
  runExpo("scripts/test-s2a1-netevent.ts", "E1 A1 mock 网络事件状态机（翻真分诊/跨网互切/fastRetry/awaitWake 不抢/降级）");
  runExpo("scripts/test-selfheal.mts", "E2 A3 selfheal 决策矩阵（心跳门/分诊/报位拍）");
}

// ============ 行为段：真桥 + 假手机 + 真 CloudClient（四场景 S1/S3/S4） ============
const BRIDGE_PORT = 8823;
const BRIDGE_TOKEN = "cloud-token-s3r1";
process.env.CCR_CLOUD_URL = `ws://127.0.0.1:${BRIDGE_PORT}/cloud`;
process.env.CCR_CLOUD_TOKEN = BRIDGE_TOKEN;
process.env.CCR_NO_TITLE_GEN = "1";

console.log("行为段（真桥+假手机+真 CloudClient）:");
// 首拉三试守卫（DEV-113 P3-2，与 S4 复拉同款）：端口被占时干净 FAIL 计数退出，
// 不再首轮栈崩——并行夜跑多套件固定端口互撞的失败形态可判读
let bridge: ReturnType<typeof startCloudServer> | null = null;
for (let i = 0; i < 3 && !bridge; i++) {
  try { bridge = startCloudServer(BRIDGE_PORT, BRIDGE_TOKEN); } catch { await wait(500); }
}
if (!bridge) { console.error("FAIL: 桥首拉三次未成功（8823 被占/未释放——并行套件互撞形态）"); process.exit(1); }
const cfg = loadConfig();
const bus = new EventBus();
const mgr = new SessionManager(bus, cfg);
const identity = loadOrCreateIdentity(cfg.dataDir);
const cloud1 = new CloudClient(bus, mgr, cfg, identity);
cloud1.start();
await wait(300);

// 配对直入 identity（绕开 LAN 配对链——本单只验断联语义）
const phoneKp = generateKeyPair();
const phoneDev = devId(phoneKp.publicKey, "ph");
identity.addPeer(phoneDev, { pubkey: phoneKp.publicKey, name: "S3R1 模拟机", paired_at: Date.now() });

const relayPubkey = identity.keypair.publicKey;
// 假手机收件箱：rawFrames 收明文控制帧（relay-online 等），inbox 收解密业务帧。
// seq 跟踪镜像真手机（真机从下行 Envelope.seq 推进 last_seq——store.ts 连接域同语义）。
const rawFrames: Record<string, unknown>[] = [];
const inbox: Envelope[] = [];
let phoneWs: WebSocket | null = null;
let trackedSeq = 0;
const phoneHello = (ws: WebSocket, note: string) =>
  ws.send(JSON.stringify({ to: identity.relayDev, data: seal({ t: "hello", last_seq: trackedSeq, note }, relayPubkey, phoneKp.secretKey) }));
const connectPhone = async (): Promise<WebSocket> => {
  const ws = new WebSocket(`ws://127.0.0.1:${BRIDGE_PORT}/cloud?token=${BRIDGE_TOKEN}&dev=${phoneDev}`);
  ws.on("message", (raw) => {
    const f = JSON.parse(String(raw)) as { data?: SealedBox; type?: string; rd?: string };
    rawFrames.push(f);
    if (f.data) {
      const inner = unseal<Envelope>(f.data, relayPubkey, phoneKp.secretKey);
      if (inner) {
        inbox.push(inner);
        if (typeof inner.seq === "number" && inner.seq > trackedSeq) trackedSeq = inner.seq;
      }
    }
    // relay-online 广播同连接补 hello（store.ts:1669-1686 生产语义镜像）
    if (f.type === "relay-online") setTimeout(() => { try { if (phoneWs === ws) phoneHello(ws, "relay-online"); } catch { /* 关停竞态尽力而为 */ } }, 60);
  });
  ws.on("error", () => undefined);
  await new Promise<void>((r) => ws.on("open", r));
  phoneWs = ws;
  return ws;
};
const countType = (t: string) => inbox.filter((m) => m.type === t).length;
const hasText = (needle: string) => inbox.some((m) => JSON.stringify((m as { payload?: unknown }).payload ?? m).includes(needle));
const ledgerRows = (): Record<string, unknown>[] => {
  const p = join(DATA, "link-quality.ndjson");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {}; } });
};

// ---------- 基线：hello → SNAPSHOT（active） ----------
const wsFirst = await connectPhone();
phoneHello(wsFirst, "first");
ok(await waitFor(() => countType("SNAPSHOT") >= 1, 15_000), "hello 后收到加密 SNAPSHOT（云链路就绪）");
ok(cloud1.hasActiveDev(phoneDev), "relay 侧设备 active（配对链通）");
const snapAtBase = countType("SNAPSHOT");

// ---------- S1 断网恢复 ----------
console.log("S1 断网恢复（手机腿断→黑洞窗→重连补发）:");
// 在线热身一笔：让 last_seq 真立起来（trackedSeq>0）——重连走 replay 快路径，
// 覆盖「缓冲内补发」主形态（hello(last_seq=0) 只走 SNAPSHOT 全量重建，补发器空转）
bus.emit("sess-s3r1", "SESSION_LOG", { kind: "system", text: "s1-warm-e0（在线窗热身）" });
ok(await waitFor(() => hasText("s1-warm-e0"), 8_000), "在线窗事件实时下发（对照组——下发链健康）");
const seqBeforeDrop = trackedSeq;
ok(seqBeforeDrop > 0, `last_seq 已随在线窗事件立起（=${seqBeforeDrop}——replay 快路径前提）`);
phoneWs!.close();
await wait(400); // 桥清路由
const logsBeforeS1 = countType("SESSION_LOG");
bus.emit("sess-s3r1", "SESSION_LOG", { kind: "system", text: "s1-hole-e1（断网窗事件①）" });
bus.emit("sess-s3r1", "SESSION_LOG", { kind: "system", text: "s1-hole-e2（断网窗事件②）" });
await wait(300); // 推进失败入黑洞（R5 现状：active 恒真、lastSeq 照推）
let rnRows = ledgerRows().filter((r) => r["src"] === "rn");
ok(rnRows.length === 0, "手机腿断联在账本无迹（R5 遥测盲区现状锚——TODO(B3)：B3 合入后翻转为断言 rn 行存在）");
const wsResume = await connectPhone(); // 断网恢复：A1 事件驱动重连的模拟层等效——新 ws＋补 hello(last_seq)
phoneHello(wsResume, "s1-resume");
const s1Back = await waitFor(() => hasText("s1-hole-e1") && hasText("s1-hole-e2"), 15_000);
ok(s1Back, "黑洞窗两事件经补发链回放到达（replay 或 SNAPSHOT 日志内——重连执行器＋last_seq 续传）");
ok(trackedSeq > seqBeforeDrop, `手机 seq 推进到断网窗之后（${seqBeforeDrop}→${trackedSeq}——不丢账）`);

// ---------- S3 relay 重启会合（A2 场景腿） ----------
console.log("S3 relay 重启会合（换代重启→relay-online 广播→秒会合）:");
const onlineFramesBefore = rawFrames.filter((f) => f["type"] === "relay-online").length;
cloud1.close(); // 模拟 relay 进程退出（生产=服务化进程重启，壳退 relay 在）
await wait(400);
const cloud2 = new CloudClient(bus, mgr, cfg, identity); // 同 identity 新代（重启后拉起）
cloud2.start();
const onlineAt = Date.now();
const gotOnline = await waitFor(() => rawFrames.filter((f) => f["type"] === "relay-online").length > onlineFramesBefore, 10_000);
ok(gotOnline, `手机收到 relay-online 广播（换代重登记 router.ts:95-103；实测 ${Date.now() - onlineAt}ms——承诺线 ≤10s）`);
const snapsBeforeS3 = countType("SNAPSHOT");
const recBeforeS3 = countType("SESSIONS_RECONCILE");
// 新实例 resume 产物三形态任一即换代不丢账：有欠账=replay（SESSION_LOG）、无欠账=
// SESSIONS_RECONCILE 对账帧（replay 快路径恒补）、冷启/欠账超限=SNAPSHOT 全量重建
ok(
  await waitFor(() => countType("SNAPSHOT") > snapsBeforeS3 || countType("SESSIONS_RECONCILE") > recBeforeS3, 15_000),
  "hello 后新实例 resume 产物到达（replay/RECONCILE/SNAPSHOT 三形态任一——换代不丢账）",
);
ok(cloud2.hasActiveDev(phoneDev), "新 relay 侧设备重新 active");

// ---------- S4 云桥重启 ----------
console.log("S4 云桥重启（双腿齐断→桥复拉→自动重连→补发）:");
const rowsBeforeS4 = ledgerRows();
const dropRowsBefore = rowsBeforeS4.filter((r) => r["src"] === "bridge" && r["kind"] === "drop").length;
const reconRowsBefore = rowsBeforeS4.filter((r) => r["src"] === "bridge" && r["kind"] === "reconnect").length;
phoneWs!.close(); // 桥死连坐手机腿（真桥重启双端齐断）
await wait(200);
bus.emit("sess-s3r1", "SESSION_LOG", { kind: "system", text: "s4-hole-e1（桥重启窗事件）" });
const tBridgeDown = Date.now();
await bridge!.close();
await wait(500); // listening socket 收尾（close() 已 await，短垫防 EADDRINUSE 竞态）
let bridge2: ReturnType<typeof startCloudServer> | null = null;
for (let i = 0; i < 3 && !bridge2; i++) {
  try { bridge2 = startCloudServer(BRIDGE_PORT, BRIDGE_TOKEN); } catch { await wait(500); } // 桥复拉（生产=CF 部署/进程重启）
}
if (!bridge2) { console.error("FAIL: 桥复拉三次未成功（端口未释放）"); process.exit(1); }
// （bridge2 非空性由上行 process.exit 守卫，TS 对 never 调用后的 CFA 收窄不跨块——显式断言）
await connectPhone(); // 手机腿自动重连
const cloudReconAt = Date.now();
const gotOnline2 = await waitFor(() => rawFrames.filter((f) => f["type"] === "relay-online").length > onlineFramesBefore + (gotOnline ? 1 : 0), 30_000);
ok(gotOnline2, `relay 腿自动重连＋再广播（退避 1s 起 15s 封顶；桥窗实测 ${Date.now() - cloudReconAt}ms，总断窗 ${Date.now() - tBridgeDown}ms）`);
const s4Back = await waitFor(() => hasText("s4-hole-e1"), 15_000);
ok(s4Back, "桥重启窗事件经补发链到达（双腿恢复后不丢账）");
const rowsAfterS4 = ledgerRows();
ok(rowsAfterS4.filter((r) => r["src"] === "bridge" && r["kind"] === "drop").length > dropRowsBefore, "桥腿断连在账本有迹（src=bridge kind=drop——与 S1 手机腿盲区对照）");
ok(rowsAfterS4.filter((r) => r["src"] === "bridge" && r["kind"] === "reconnect").length > reconRowsBefore, "桥腿恢复在账本有迹（kind=reconnect 带 downtimeMs——恢复时长可回放）");

// ---------- 收尾 ----------
try { (phoneWs as WebSocket | null)?.close(); } catch { /* 尽力而为 */ }
cloud2.close();
await bridge2!.close();
try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* 收尾尽力而为 */ }

console.log(`\n========== S3-R1 断联模拟层 harness：${pass} 通过 / ${fail} 失败 / ${skip} 跳过 ==========`);
process.exit(fail > 0 ? 1 : 0);
