// S3-R3 压测面 bench（DEV-138，总控 DEV-112／专项 DEV-75）：重连风暴×同机满载——
// B2-压测锚（loop-lag P95 −30% ＋ downtime p95 不劣化）。
// 与 bench-s2b-resume.ts（DEV-132 口径）的区别：本脚本对齐 R3 任务书 §1——
//   ① 风暴注入带轮间隔抖动（20-60s 随机），N 轮（默认 30）；
//   ② 每轮独立输出 per-round downtime 分布（raw 行入台账，N≥30 验收面）；
//   ③ loop-lag 不只看进程内直方图汇总——CloudClient 自带 B2③ 60s 一拍 [loop-lag]
//      行照发（两侧同口径：基线机为「仅接线」临时分支，见任务书铁律）；
//   ④ 轮间空档持续低频喂帧（模拟桌面日常节律，保 loop-lag 窗非空转）。
// 同口径 A/B：同一脚本分别跑在基线工作树（e552c930+B2③-only）与 dev tip 工作树，
// 压测负载两侧完全同构（CPU burn 路数/构建循环由外层驱动，两侧同参）。
// 手动压测脚本（不入 ci.json——数字随机器相关）：
//   env -u CCR_ORG_DIR npx tsx tests/bench-s3-r3-storm.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { WebSocket } from "ws";
import { startCloudServer } from "../../cloud-bridge/src/index.js";
import { loadConfig } from "../src/config.js";
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
import { CloudClient } from "../src/cloud-client.js";
import { loadOrCreateIdentity } from "../src/cloud-identity.js";
import { devId, generateKeyPair, seal, unseal, type SealedBox } from "../src/e2e.js";

const PHONES = 8; // 并发假手机（与 DEV-132 同规模）
const ROUNDS = Number(process.env.S3R3_ROUNDS ?? 30); // 风暴轮数（任务书 N≥30）
const PRELOAD = 300; // 预灌事件数（replay 体量，与 DEV-132 同构）
const GAP_MIN_MS = Number(process.env.S3R3_GAP_MIN_MS ?? 20_000); // 轮间隔抖动下界
const GAP_MAX_MS = Number(process.env.S3R3_GAP_MAX_MS ?? 60_000); // 轮间隔抖动上界
const CHATTER_EVERY_MS = 5_000; // 轮间空档低频喂帧节律
const BRIDGE_PORT = 8821; // 避 8819(b2-bench)/8797(test-cloud)/8823(s3r1)/8941(conn-stab)/8787(生产)
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (min: number, max: number) => min + Math.floor(Math.random() * (max - min));

const dataDir = mkdtempSync(join(tmpdir(), "cc-s3r3-storm-"));
process.env.CCR_DATA_DIR = dataDir;
delete process.env.CCR_EMPLOYEE_CONFIG_DIR;
process.env.CCR_CLOUD_URL = `ws://127.0.0.1:${BRIDGE_PORT}/cloud`;
process.env.CCR_CLOUD_TOKEN = "cloud-token-s3r3";
process.env.CCR_NO_TITLE_GEN = "1";
process.env.CCR_DEV_STALE_MS = "600000"; // 压测窗内 B1 看门狗不干扰（与 DEV-132 同参）
process.env.CCR_LOOP_LAG_MS = "15000"; // B2③ 探针收紧到 15s 一拍（60s 太稀，30 轮窗内样本更多；两侧同参）

const t0Wall = Date.now();
const bridge = startCloudServer(BRIDGE_PORT, "cloud-token-s3r3");
const cfg = loadConfig();
const bus = new EventBus();
const mgr = new SessionManager(bus, cfg);
const identity = loadOrCreateIdentity(cfg.dataDir);
const cloud = new CloudClient(bus, mgr, cfg, identity);
cloud.start();
await wait(300);

// 预灌：300 帧重载荷（每帧 2KB 文本——与 DEV-132 同构：近似真实日志帧的 seal+序列化成本）
const PAD = "x".repeat(2048);
for (let i = 0; i < PRELOAD; i++) bus.emit(`sess-s3r3-${i % 5}`, "SESSION_LOG", { kind: "system", text: `s3r3-${i}:${PAD}` });

interface Phone {
  dev: string;
  kp: ReturnType<typeof generateKeyPair>;
  ws?: WebSocket;
  inbox: { type?: string; seq?: number }[];
  downtimeMs: number[];
}
const phones: Phone[] = [];
for (let p = 0; p < PHONES; p++) {
  const kp = generateKeyPair();
  const dev = devId(kp.publicKey, "ph");
  identity.addPeer(dev, { pubkey: kp.publicKey, name: `s3r3-${p}`, paired_at: Date.now() });
  phones.push({ dev, kp, inbox: [], downtimeMs: [] });
}

function connect(ph: Phone, lastSeq: number): Promise<void> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    ph.inbox.length = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${BRIDGE_PORT}/cloud?token=cloud-token-s3r3&dev=${ph.dev}`);
    ph.ws = ws;
    ws.on("message", (raw) => {
      const f = JSON.parse(String(raw)) as { data?: SealedBox };
      if (!f.data) return;
      const inner = unseal<Record<string, unknown>>(f.data, identity.keypair.publicKey, ph.kp.secretKey);
      if (!inner) return;
      ph.inbox.push(inner as { type?: string; seq?: number });
      const t = (inner as { type?: string }).type;
      if (t === "SESSIONS_RECONCILE" || t === "SNAPSHOT") {
        ph.downtimeMs.push(Date.now() - t0);
        resolve();
      }
    });
    ws.on("error", () => undefined);
    ws.on("open", () => {
      ws.send(JSON.stringify({ to: identity.relayDev, data: seal({ t: "hello", last_seq: lastSeq }, identity.keypair.publicKey, ph.kp.secretKey) }));
    });
  });
}

// 进程内直方图（与 B2③ 行互为印证——同进程第二采样源，resolution 与 B2③ 一致 20ms）
const lag = monitorEventLoopDelay({ resolution: 20 });
lag.enable();

const p = (arr: number[], q: number): number => {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((q / 100) * s.length))];
};
const lagMs = (ns: number): number => Math.round((ns / 1e6) * 10) / 10;

console.log(`[s3r3-storm] start wall=${new Date(t0Wall).toISOString()} rounds=${ROUNDS} phones=${PHONES} preload=${PRELOAD} gap=[${GAP_MIN_MS},${GAP_MAX_MS}]ms`);

let chatterSeq = 0;
const chatter = (): void => {
  bus.emit(`sess-s3r3-${chatterSeq % 5}`, "SESSION_LOG", { kind: "system", text: `chatter-${chatterSeq}` });
  chatterSeq++;
};

const ROUND_TIMEOUT_MS = Number(process.env.S3R3_ROUND_TIMEOUT_MS ?? 180_000); // 重载下 cloud 腿心跳超时→silent probe 退避可闸死一轮——弃轮记账不挂段
for (let r = 0; r < ROUNDS; r++) {
  const lastSeq = r % 2 === 0 ? 0 : 2; // 偶数轮 SNAPSHOT 全量重建（B2② 面）；奇数轮 replay（B2① 面）
  const tRound = Date.now();
  const timedOut = await Promise.race([
    Promise.all(phones.map((ph) => connect(ph, lastSeq))).then(() => false),
    wait(ROUND_TIMEOUT_MS).then(() => true),
  ]);
  const roundMs = Date.now() - tRound;
  if (timedOut) console.log(`[s3r3-storm] round=${r + 1}/${ROUNDS} TIMEOUT after ${roundMs}ms（弃轮：liveness/heartbeat 退避未收敛）`);
  const downs = phones.flatMap((ph) => ph.downtimeMs.slice(-1));
  // raw 行：轮号｜轮墙钟｜per-connect downtime 分布（8 手机各一行收敛为分位）＋累计
  // loop-lag p95（全程不重置——与 B2③ 15s 连续拍同语义，末轮行=全程序列）
  console.log(
    `[s3r3-storm] round=${r + 1}/${ROUNDS} mode=${lastSeq === 0 ? "SNAPSHOT" : "replay"} wallMs=${roundMs} ` +
      `dt n=${downs.length} p50=${p(downs, 50)} p95=${p(downs, 95)} max=${downs.length ? Math.max(...downs) : -1} ` +
      `lagCum p95=${lagMs(lag.percentile(95))}ms count=${lag.count}`,
  );
  for (const ph of phones) ph.ws?.close();
  if (r < ROUNDS - 1) {
    // 轮间隔抖动（20-60s）——期间低频喂帧保节律；Ctrl-C 安全（外层可截断）
    const gap = jitter(GAP_MIN_MS, GAP_MAX_MS);
    console.log(`[s3r3-storm] gap=${(gap / 1000).toFixed(1)}s`);
    const until = Date.now() + gap;
    while (Date.now() < until) {
      chatter();
      await wait(CHATTER_EVERY_MS);
    }
  }
}

const stormMs = Date.now() - t0Wall;
let overPct = -1;
for (const pct of [50, 75, 90, 95, 99]) {
  if (lag.percentile(pct) > 100e6) overPct = pct;
  else break;
}
const over100 = overPct < 0 ? 0 : Math.round(((100 - overPct) / 100) * lag.count);
const allDowns = phones.flatMap((ph) => ph.downtimeMs);
console.log(`\n== s3r3-storm 汇总 ==`);
console.log(`stormWall=${stormMs}ms rounds=${ROUNDS} phones=${PHONES} preload=${PRELOAD}`);
console.log(`loop-lag(inproc): count=${lag.count} p50=${lagMs(lag.percentile(50))}ms p95=${lagMs(lag.percentile(95))}ms p99=${lagMs(lag.percentile(99))}ms max=${lagMs(lag.max)}ms over100ms≈${over100}`);
console.log(`downtime(all rounds): n=${allDowns.length} p50=${p(allDowns, 50)}ms p95=${p(allDowns, 95)}ms max=${Math.max(...allDowns)}ms`);
const replayDowns = allDowns; // 全轮（含 SNAPSHOT 轮——与 DEV-132「all-round」口径一致）
console.log(`downtime replay+snapshot: n=${replayDowns.length} p50=${p(replayDowns, 50)}ms p95=${p(replayDowns, 95)}ms`);
console.log(`[s3r3-storm] end wall=${new Date().toISOString()}`);

cloud.close();
await bridge.close();
try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* 尽力 */ }
process.exit(0);
