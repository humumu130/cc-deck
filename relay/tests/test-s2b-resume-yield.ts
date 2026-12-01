// B2（DEV-107 W2/P1·R4 缓解面）resume 序列化让路＋快照探测收口行为测试：真桥
//（cloud-bridge）+ CloudClient + 假手机，test-s2b-devwatchdog 同范式。
// 覆盖：
//   P1  REPLAY_YIELD_EVERY=25（分块粒度锚）
//   P2  接线源码锚（phone/wan 两面快路径走泵；快照探测单次构建；滞胀探针挂 start）
//   W1  大 replay（>25 帧）分块让路下全部帧到达＋对账尾巴在补发之后（顺序语义保持）
//   W2  小 replay（≤25 帧）同步直发（常见小 resume 零延迟回归）
//   W3  重入 resume——drain 在飞时新 resume 到达，帧并集完备（不丢不漏）
//   W4  滞胀探针（CCR_LOOP_LAG_MS 收紧窗出一行实测账；close 随实例收口）
//   W5  快照路径（last_seq=0）正常 SNAPSHOT（B2②重构面行为不变；boot.loaded 直取）
// data 目录隔离在临时目录，不污染真实云身份。
// 直跑：env -u CCR_ORG_DIR npx tsx tests/test-s2b-resume-yield.ts
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { startCloudServer } from "../../cloud-bridge/src/index.js";
import { loadConfig } from "../src/config.js";
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
import { CloudClient, REPLAY_SYNC_MAX, REPLAY_YIELD_EVERY } from "../src/cloud-client.js";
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

// ---------- P1 分块粒度 ----------
assert(REPLAY_YIELD_EVERY === 25, "REPLAY_YIELD_EVERY=25（每 25 帧让路一拍）");
assert(REPLAY_SYNC_MAX === 100, "REPLAY_SYNC_MAX=100（≤100 帧全同步——中小 resume 不吃让路拍开销）");

// ---------- P2 接线源码锚 ----------
{
  const src = readFileSync(join(process.cwd(), "src", "cloud-client.ts"), "utf8");
  const phoneFace = src.indexOf("private resumePhone");
  const wanFace = src.indexOf("private resumeWan");
  assert(phoneFace > 0 && wanFace > phoneFace, "resumePhone/resumeWan 两面在位");
  assert(
    src.slice(phoneFace).includes("this.startReplayDrain(") && src.slice(wanFace).includes("this.startReplayDrain("),
    "两面快路径都走分块让路泵",
  );
  assert(src.includes("const snapSessions = withRelaySource(this.mgr.snapshot()"), "快照 sessions 单次构建（B2②）");
  assert(src.includes("this.clampSnapshotLogs(snapSessions,"), "探测/实发共用 clampSnapshotLogs（原三遍重算收口）");
  assert(src.includes('monitorEventLoopDelay({ resolution: 20 })') && src.includes("this.startLoopLagProbe();"), "滞胀探针接线（B2③）");
  assert(src.includes("frames.length <= REPLAY_SYNC_MAX"), "≤100 帧全同步直发（不进泵）");
  assert(src.includes("this.replayDrains.clear();"), "close() 收口在飞 drain");
}

// ---------- 行为段 ----------
const BRIDGE_PORT = 8816;
const BRIDGE_TOKEN = "cloud-token-b2";
const dataDir = mkdtempSync(join(tmpdir(), "cc-b2-yield-"));
process.env.CCR_DATA_DIR = dataDir;
delete process.env.CCR_EMPLOYEE_CONFIG_DIR;
process.env.CCR_CLOUD_URL = `ws://127.0.0.1:${BRIDGE_PORT}/cloud`;
process.env.CCR_CLOUD_TOKEN = BRIDGE_TOKEN;
process.env.CCR_NO_TITLE_GEN = "1";
process.env.CCR_DEV_STALE_MS = "15000"; // 行为段不与 B1 看门狗竞态（窗宽于全部用例时长）
process.env.CCR_LOOP_LAG_MS = "1000"; // W4 收紧滞胀探针窗

const bridge = startCloudServer(BRIDGE_PORT, BRIDGE_TOKEN);
const cfg = loadConfig();
const bus = new EventBus();
const mgr = new SessionManager(bus, cfg);
const identity = loadOrCreateIdentity(cfg.dataDir);
const cloud = new CloudClient(bus, mgr, cfg, identity);
const logLines: string[] = [];
const origLog = console.log;
console.log = (...a: unknown[]) => {
  const line = a.join(" ");
  logLines.push(line);
  origLog(...a);
};
cloud.start();
await wait(300);

// 配对＋假手机（直入 identity，绕开 LAN 配对链）
const phoneKp = generateKeyPair();
const phoneDev = devId(phoneKp.publicKey, "ph");
identity.addPeer(phoneDev, { pubkey: phoneKp.publicKey, name: "让路测试机", paired_at: Date.now() });
const relayPubkey = identity.keypair.publicKey;
const phoneWs = new WebSocket(`ws://127.0.0.1:${BRIDGE_PORT}/cloud?token=${BRIDGE_TOKEN}&dev=${phoneDev}`);
const inbox: { type?: string; seq?: number }[] = [];
phoneWs.on("message", (raw) => {
  const f = JSON.parse(String(raw)) as { data?: SealedBox };
  if (f.data) {
    const inner = unseal<Record<string, unknown>>(f.data, relayPubkey, phoneKp.secretKey);
    if (inner) inbox.push(inner as { type?: string; seq?: number });
  }
});
phoneWs.on("error", () => undefined);
await new Promise<void>((r) => phoneWs.on("open", r));

const sendSealed = (obj: unknown) =>
  phoneWs.send(JSON.stringify({ to: identity.relayDev, data: seal(obj, relayPubkey, phoneKp.secretKey) }));
const phonesMap = () => (cloud as unknown as { phones: Map<string, { lastSeq: number; active: boolean }> }).phones;
const countType = (t: string) => inbox.filter((m) => m.type === t).length;

// ---------- W5 基线：hello→SNAPSHOT（B2② 快照重构面行为不变） ----------
sendSealed({ t: "hello", last_seq: 0 });
assert(await waitFor(() => countType("SNAPSHOT") >= 1, 15_000), "hello 后收到 SNAPSHOT（快照路径重构不回归）");
const bootSnap = inbox.find((m) => m.type === "SNAPSHOT") as { payload?: { boot?: { loaded?: number } } } | undefined;
assert(typeof bootSnap?.payload?.boot?.loaded === "number", "boot.loaded 直取 snapSessions.length 在位");

// ---------- W1/W2 准备：灌大 replay（>25 帧）再置 inactive 触发 resume 补发 ----------
const BIG = REPLAY_SYNC_MAX + REPLAY_YIELD_EVERY + 7; // 132 帧：首块同步 + 泵 4 拍（25/25/25/7）
for (let i = 0; i < BIG; i++) bus.emit(`sess-b2-${i % 3}`, "SESSION_LOG", { kind: "system", text: `b2-bulk-${i}` });
phonesMap().get(phoneDev)!.active = false; // 直拨状态（单元口径）：下一拍 ping 走 resume 补发
await wait(50);
// 计数锚＝replayable 精确值（BIG-1）：灌 BIG 帧占 seq 1..BIG，replayAfter(1) 只含
// seq 2..BIG——CI 返修教训（#196 首红）：按 BIG 计的锚在本地被 read-mode 重灌的
// 额外 SESSION_LOG 噪声喂出假绿（重载机重灌与 W1 窗重叠），干净 runner 上差一即露
const REPLAYABLE = BIG - 1;
const logBefore = countType("SESSION_LOG");
sendSealed({ t: "ping", last_seq: 1 }); // replayAfter(1) = REPLAYABLE 帧 → 快路径分块泵
assert(
  await waitFor(() => countType("SESSION_LOG") >= logBefore + REPLAYABLE, 15_000),
  `大 replay（${REPLAYABLE} 帧）分块让路下全部到达（不丢帧）`,
);
assert(await waitFor(() => countType("SESSIONS_RECONCILE") > 0, 8_000), "对账尾巴在补发末块后到达（泵 sendTail）");
const reconcileIdx = inbox.findIndex((m) => m.type === "SESSIONS_RECONCILE");
const lastBulkIdx = inbox.map((m) => m.seq ?? 0).lastIndexOf(BIG); // 补发段最末帧 seq
assert(reconcileIdx > lastBulkIdx, "SESSIONS_RECONCILE 对账尾巴在全部补发帧之后（顺序语义保持）");
const seqs = inbox.filter((m) => m.type === "SESSION_LOG" && (m.seq ?? 0) >= 2 && (m.seq ?? 0) <= BIG).map((m) => m.seq ?? 0);
const uniq = new Set(seqs);
assert(uniq.size === REPLAYABLE && Math.min(...uniq) === 2 && Math.max(...uniq) === BIG, `补发段 seq 连续完备（2..${BIG}，${uniq.size}/${REPLAYABLE}）`);

// ---------- W2 小 replay 同步直发 ----------
phonesMap().get(phoneDev)!.active = false;
await wait(30);
bus.emit("sess-b2-x", "SESSION_LOG", { kind: "system", text: "b2-small-1" });
bus.emit("sess-b2-x", "SESSION_LOG", { kind: "system", text: "b2-small-2" });
const smallBefore = countType("SESSION_LOG");
sendSealed({ t: "ping", last_seq: BIG }); // replayAfter(BIG)=[seq BIG+1,BIG+2] 2 帧 ≤SYNC_MAX → 同步直发路径
assert(await waitFor(() => countType("SESSION_LOG") >= smallBefore + 2, 8_000), "小 replay 同步直发两帧到达");

// ---------- W3 重入 resume：drain 在飞时新 resume 到达，帧并集完备 ----------
const BIG2 = REPLAY_SYNC_MAX + REPLAY_YIELD_EVERY * 2 + 3; // 153 帧重入压力
for (let i = 0; i < BIG2; i++) bus.emit("sess-b2-y", "SESSION_LOG", { kind: "system", text: `b2-re-${i}` });
phonesMap().get(phoneDev)!.active = false;
await wait(30);
const reBefore = countType("SESSION_LOG");
sendSealed({ t: "ping", last_seq: 1 }); // 启动大 drain（多块在飞）
await wait(5); // 泵出首块后立刻重入
sendSealed({ t: "ping", last_seq: 1 }); // 重入 resume——重启泵（新起点同旧：并集必须完备）
assert(
  await waitFor(() => countType("SESSION_LOG") >= reBefore + BIG2, 15_000),
  `重入 resume 后帧并集完备（${BIG2} 帧不丢不漏）`,
);

// ---------- W4 滞胀探针出账 ----------
await wait(1_300); // CCR_LOOP_LAG_MS=1000 → 至少一拍
const lagLine = logLines.find((l) => l.includes("[loop-lag]") && l.includes("over100ms"));
assert(!!lagLine, "滞胀探针 60s 窗出一行实测账（[loop-lag] p50/p95/p99/max/over100ms）");

phoneWs.close();
cloud.close();
console.log = origLog;
await bridge.close();
try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* 收尾尽力而为 */ }

console.log(`\n== test-s2b-resume-yield 汇总：${failures === 0 ? "全绿" : `${failures} FAIL`} ==`);
if (failures > 0) process.exit(1);
