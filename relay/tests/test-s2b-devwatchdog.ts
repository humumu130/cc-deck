// B1（DEV-107 S2-B·R5 根修）设备活性看门狗行为测试：真桥（cloud-bridge）+ CloudClient
// + 假手机（tweetnacl），test-cloud 同范式。
// 覆盖：
//   W1  90s（测试收紧 CCR_DEV_STALE_MS=1500）无上行 → 置 inactive（onEnv 停推=停止向
//       黑洞推进 lastSeq——R5 静默丢失面的根修锚）
//   W2  看门狗补发一发 silent 探测（设备收得到 resume 帧，但 active 不置真——防探测
//       表象把推送重新灌回黑洞）
//   W3  park 账零触碰（风暴窗 parks 计数不涨的验收锚：miss 计数/park 集/退避史全空）
//   W4  hello/ping 即复位——活性锚刷新 + 正常恢复链复活（补发不丢账：静默窗事件回放）
//   W5  命令帧同样刷新活性锚（任何上行密封帧三形统一）
//   P1  deviceStaleMs 纯函数（env 覆盖/非法回落）
//   P2  接线源码锚（看门狗挂 hbTimer 5s tick + silent 语义在位）
// data 目录隔离在临时目录，不污染 relay/data 的真实云身份。
// 直跑：env -u CCR_ORG_DIR npx tsx tests/test-s2b-devwatchdog.ts
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { startCloudServer } from "../../cloud-bridge/src/index.js";
import { loadConfig } from "../src/config.js";
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
import { CloudClient, deviceStaleMs } from "../src/cloud-client.js";
import { loadOrCreateIdentity } from "../src/cloud-identity.js";
import { devId, generateKeyPair, seal, unseal, type SealedBox } from "../src/e2e.js";
import type { Envelope } from "../src/types.js";

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    failures++;
    process.exitCode = 1;
  } else {
    console.log(`ok - ${msg}`);
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, ms = 8000, every = 50): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await wait(every);
  }
  return fn();
}

// ---------- P1 deviceStaleMs 纯函数 ----------
{
  delete process.env.CCR_DEV_STALE_MS;
  assert(deviceStaleMs() === 90_000, "缺省 90s（手机 15s ping/网页后台节流窗内）");
  process.env.CCR_DEV_STALE_MS = "1500";
  assert(deviceStaleMs() === 1500, "env 覆盖生效（测试收紧口）");
  process.env.CCR_DEV_STALE_MS = "abc";
  assert(deviceStaleMs() === 90_000, "非法值回落缺省");
  process.env.CCR_DEV_STALE_MS = "0";
  assert(deviceStaleMs() === 90_000, "0/负值不收（0 会永不判静默，黑洞永推）");
  process.env.CCR_DEV_STALE_MS = "1500"; // 行为段沿用收紧值
}

// ---------- P2 接线源码锚 ----------
{
  const src = readFileSync(join(process.cwd(), "src", "cloud-client.ts"), "utf8");
  assert(src.includes("this.scanDeviceLiveness();"), "看门狗扫描挂入 5s tick（hbTimer 节拍复用）");
  assert(src.includes('scheduleRouteRetry(dev, Math.max(1, st.lastSeq - 20), "liveness stall", true)'), "看门狗探测走 miss 补发器（silent 腿）");
  assert(src.includes("const silent = opts?.silent === true"), "silent 语义在位（探测不置 active）");
  assert(src.includes("this.touchDev(f.from);"), "上行密封帧活性锚统一刷新");
}

// ---------- 行为段 ----------
const BRIDGE_PORT = 8813;
const BRIDGE_TOKEN = "cloud-token-b1";
const dataDir = mkdtempSync(join(tmpdir(), "cc-b1-watchdog-"));
process.env.CCR_DATA_DIR = dataDir;
delete process.env.CCR_EMPLOYEE_CONFIG_DIR;
process.env.CCR_CLOUD_URL = `ws://127.0.0.1:${BRIDGE_PORT}/cloud`;
process.env.CCR_CLOUD_TOKEN = BRIDGE_TOKEN;
process.env.CCR_NO_TITLE_GEN = "1";

const bridge = startCloudServer(BRIDGE_PORT, BRIDGE_TOKEN);
const cfg = loadConfig();
const bus = new EventBus();
const mgr = new SessionManager(bus, cfg);
const identity = loadOrCreateIdentity(cfg.dataDir);
const cloud = new CloudClient(bus, mgr, cfg, identity);
cloud.start();
await wait(300);

// 配对（直入 identity，绕开 LAN 配对链——本单只验活性语义）
const phoneKp = generateKeyPair();
const phoneDev = devId(phoneKp.publicKey, "ph");
identity.addPeer(phoneDev, { pubkey: phoneKp.publicKey, name: "看门狗测试机", paired_at: Date.now() });

const relayPubkey = identity.keypair.publicKey;
const phoneWs = new WebSocket(`ws://127.0.0.1:${BRIDGE_PORT}/cloud?token=${BRIDGE_TOKEN}&dev=${phoneDev}`);
const inbox: Record<string, unknown>[] = [];
phoneWs.on("message", (raw) => {
  const f = JSON.parse(String(raw)) as { data?: SealedBox };
  if (f.data) {
    const inner = unseal<Record<string, unknown>>(f.data, relayPubkey, phoneKp.secretKey);
    if (inner) inbox.push(inner);
  }
});
phoneWs.on("error", () => undefined);
await new Promise<void>((r) => phoneWs.on("open", r));

const sendSealed = (obj: unknown) =>
  phoneWs.send(JSON.stringify({ to: identity.relayDev, data: seal(obj, relayPubkey, phoneKp.secretKey) }));
const phonesMap = () => (cloud as unknown as { phones: Map<string, { lastSeq: number; active: boolean; lastSeenAt: number }> }).phones;
const parked = () => (cloud as unknown as { parkedDevices: Set<string> }).parkedDevices;
const parkAt = () => (cloud as unknown as { deviceParkAt: Map<string, number[]> }).deviceParkAt;
const missCnt = () => (cloud as unknown as { deviceMissCount: Map<string, number> }).deviceMissCount;
const countType = (t: string) => inbox.filter((m) => m.type === t).length;

// ---------- hello → SNAPSHOT（active 基线） ----------
sendSealed({ t: "hello", last_seq: 0 });
assert(await waitFor(() => countType("SNAPSHOT") >= 1, 15_000), "hello 后收到加密 SNAPSHOT");
assert(cloud.hasActiveDev(phoneDev), "hello 后设备 active");
const seen0 = phonesMap().get(phoneDev)?.lastSeenAt ?? 0;
assert(seen0 > 0, "lastSeenAt 活性锚随 hello 记账");

// ---------- W1 前半：active 窗内事件正常推（对照组） ----------
bus.emit("sess-b1", "SESSION_LOG", { kind: "system", text: "b1-active-e1" });
assert(
  await waitFor(() => inbox.some((m) => (m as unknown as Envelope).type === "SESSION_LOG"), 6_000),
  "active 窗内 SESSION_LOG 正常下发（对照）",
);
const seqAtActive = phonesMap().get(phoneDev)?.lastSeq ?? 0;
assert(seqAtActive > 0, "active 窗内 lastSeq 随推送推进");

// ---------- W1 后半：静默 → 看门狗置 inactive，黑洞停推 ----------
const logsBeforeSilence = countType("SESSION_LOG");
assert(
  await waitFor(() => !cloud.hasActiveDev(phoneDev), 12_000),
  "静默超窗后设备置 inactive（CCR_DEV_STALE_MS=1500 + 5s tick）",
);
const seqFrozen = phonesMap().get(phoneDev)?.lastSeq ?? 0;
bus.emit("sess-b1", "SESSION_LOG", { kind: "system", text: "b1-hole-e2" });
await wait(700);
assert(countType("SESSION_LOG") === logsBeforeSilence, "inactive 后 SESSION_LOG 不再下发（黑洞停推）");
assert((phonesMap().get(phoneDev)?.lastSeq ?? 0) === seqFrozen, "lastSeq 冻结——停止向黑洞推进（验收锚）");

// ---------- W2：看门狗补发一发 silent 探测（收得到帧、不置 active） ----------
const resumeFramesBefore = countType("SNAPSHOT") + countType("SESSIONS_RECONCILE");
assert(
  await waitFor(() => countType("SNAPSHOT") + countType("SESSIONS_RECONCILE") > resumeFramesBefore, 15_000),
  "看门狗按退避补发一发探测 resume（设备收到 SNAPSHOT/RECONCILE）",
);
assert(!cloud.hasActiveDev(phoneDev), "探测后设备仍 inactive（silent 腿——推送不回灌黑洞）");

// ---------- W3：park 账零触碰 ----------
assert(parked().size === 0, "parkedDevices 零增长（看门狗不经 miss 计数）");
assert(parkAt().size === 0, "deviceParkAt 零增长（退避史不污染）");
assert(!missCnt().has(phoneDev), "deviceMissCount 零增长");

// ---------- W4：ping 即复位 + 补发不丢账 ----------
// 生产节奏：ping 间隔 15s << 90s 窗——活设备不复静默。测试窗 1.5s < tick 5s 会复
// 静默，正好借它验 resume 路径（resume 补发只在 inactive→ping 时触发；active 态
// ping 只更新 last_seq，不发帧——既有机耳）。带 last_seq 的 ping 走 replay 快路径；
// boot 重灌事件若把 replay 推超 REPLAY_FAST_MAX，产品正确回落 SNAPSHOT 全量重建
//（黑洞窗事件应在其日志内）。双路径断言都认。
const logsBeforePing = countType("SESSION_LOG");
const snapsBeforePing = countType("SNAPSHOT");
sendSealed({ t: "ping", last_seq: 0 });
assert(await waitFor(() => cloud.hasActiveDev(phoneDev), 8_000), "ping 到达即复活（active 置真）");
await waitFor(() => !cloud.hasActiveDev(phoneDev), 10_000); // 复静默（测试窗效应）→ resume 路径武装
sendSealed({ t: "ping", last_seq: seqAtActive });
// waitFor 只回 boolean（真值即退出、返回 true）——路径判定用外置变量承接，
// 不能把 string 回调的返回值当路径名比（前任 W4 假红根因：replayPath 恒为 true）
let replayPath = "";
await waitFor(() => {
  if (countType("SESSION_LOG") > logsBeforePing) {
    replayPath = "replay";
    return true;
  }
  if (countType("SNAPSHOT") > snapsBeforePing) {
    const snap = [...inbox].reverse().find((m) => (m as unknown as Envelope).type === "SNAPSHOT") as Record<string, unknown> | undefined;
    const logsJson = JSON.stringify((snap?.payload as { logs?: unknown } | undefined)?.logs ?? {});
    if (logsJson.includes("b1-hole-e2")) {
      replayPath = "snapshot-logs";
      return true;
    }
  }
  return false;
}, 12_000);
assert(replayPath === "replay" || replayPath === "snapshot-logs", "复活后黑洞窗事件经补发链回放到达（replay 或 SNAPSHOT 日志内）");
assert((phonesMap().get(phoneDev)?.lastSeenAt ?? 0) > seen0, "活性锚随 ping 刷新");

// ---------- W5：命令帧刷新活性锚 ----------
const seenBeforeCmd = phonesMap().get(phoneDev)?.lastSeenAt ?? 0;
await wait(30);
sendSealed({ command_id: "b1-cmd-1", type: "COMMAND_RENAME", payload: { session_id: "nope", title: "x" }, ts: Date.now() });
assert(await waitFor(() => (phonesMap().get(phoneDev)?.lastSeenAt ?? 0) > seenBeforeCmd, 4_000), "命令帧刷新活性锚（任何上行密封帧三形统一）");

phoneWs.close();
cloud.close();
await bridge.close();
try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* 收尾尽力而为 */ }

console.log(`\n== test-s2b-devwatchdog 汇总：${failures === 0 ? "全绿" : `${failures} FAIL`} ==`);
if (failures > 0) process.exit(1);
