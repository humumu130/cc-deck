// B2（DEV-107）验收锚压测：重连风暴模拟 × 同机满载——loop-lag P95 与重连 downtime。
// 基线 vs 改后对比口径：同一脚本分别跑在改前/改后工作树（in-process CloudClient，
// 本进程事件循环即测量对象；压测负载两侧完全同构，差值即 B2 效果）。
// 手动压测脚本（不入 ci.json——数字随机器/机器相关）：
//   env -u CCR_ORG_DIR npx tsx tests/bench-s2b-resume.ts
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

const PHONES = 8; // 并发假手机
const ROUNDS = 14; // 风暴轮数（偶数轮走 SNAPSHOT 全量重建，奇数轮走 replay 快路径）
const PRELOAD = 300; // 预灌事件数（replay 体量）
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const BRIDGE_PORT = 8819;
const dataDir = mkdtempSync(join(tmpdir(), "cc-b2-bench-"));
process.env.CCR_DATA_DIR = dataDir;
delete process.env.CCR_EMPLOYEE_CONFIG_DIR;
process.env.CCR_CLOUD_URL = `ws://127.0.0.1:${BRIDGE_PORT}/cloud`;
process.env.CCR_CLOUD_TOKEN = "cloud-token-bench";
process.env.CCR_NO_TITLE_GEN = "1";
process.env.CCR_DEV_STALE_MS = "600000"; // 压测窗内看门狗不干扰

const bridge = startCloudServer(BRIDGE_PORT, "cloud-token-bench");
const cfg = loadConfig();
const bus = new EventBus();
const mgr = new SessionManager(bus, cfg);
const identity = loadOrCreateIdentity(cfg.dataDir);
const cloud = new CloudClient(bus, mgr, cfg, identity);
cloud.start();
await wait(300);

// 预灌：300 帧重载荷（每帧带 2KB 文本——近似真实日志帧的 seal+序列化成本）
const PAD = "x".repeat(2048);
for (let i = 0; i < PRELOAD; i++) bus.emit(`sess-bench-${i % 5}`, "SESSION_LOG", { kind: "system", text: `bench-${i}:${PAD}` });

interface Phone {
  dev: string;
  kp: ReturnType<typeof generateKeyPair>;
  ws?: WebSocket;
  inbox: { type?: string; seq?: number }[];
  downtimeMs: number[];
  framesSeen: number;
}
const phones: Phone[] = [];
for (let p = 0; p < PHONES; p++) {
  const kp = generateKeyPair();
  const dev = devId(kp.publicKey, "ph");
  identity.addPeer(dev, { pubkey: kp.publicKey, name: `bench-${p}`, paired_at: Date.now() });
  phones.push({ dev, kp, inbox: [], downtimeMs: [], framesSeen: 0 });
}

function connect(ph: Phone, lastSeq: number): Promise<void> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    ph.inbox.length = 0;
    ph.framesSeen = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${BRIDGE_PORT}/cloud?token=cloud-token-bench&dev=${ph.dev}`);
    ph.ws = ws;
    ws.on("message", (raw) => {
      const f = JSON.parse(String(raw)) as { data?: SealedBox };
      if (!f.data) return;
      const inner = unseal<Record<string, unknown>>(f.data, identity.keypair.publicKey, ph.kp.secretKey);
      if (!inner) return;
      ph.inbox.push(inner as { type?: string; seq?: number });
      ph.framesSeen++;
      // 本轮 resume 完成锚：replay 路径=对账尾巴；SNAPSHOT 路径（last_seq=0，无尾巴）=SNAPSHOT 帧本身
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

const lag = monitorEventLoopDelay({ resolution: 20 });
lag.enable();
const tStormStart = Date.now();

for (let r = 0; r < ROUNDS; r++) {
  const lastSeq = r % 2 === 0 ? 0 : 2; // 偶数轮 SNAPSHOT 全量重建（B2② 面）；奇数轮 replay 298 帧（B2① 面）
  await Promise.all(phones.map((ph) => connect(ph, lastSeq)));
  if (r % 2 === 1) await wait(120); // 奇数轮后小歇——模拟真实风暴节律
  for (const ph of phones) ph.ws?.close();
}

const stormMs = Date.now() - tStormStart;
const p = (arr: number[], q: number): number => {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((q / 100) * s.length))];
};
const lagMs = (ns: number): number => Math.round((ns / 1e6) * 10) / 10;
let overPct = -1;
for (const pct of [50, 75, 90, 95, 99]) {
  if (lag.percentile(pct) > 100e6) overPct = pct;
  else break;
}
const over100 = overPct < 0 ? 0 : Math.round(((100 - overPct) / 100) * lag.count);

const downs = phones.flatMap((ph) => ph.downtimeMs);
console.log(`\n== bench-s2b-resume 汇总 ==`);
console.log(`storm=${stormMs}ms rounds=${ROUNDS} phones=${PHONES} preload=${PRELOAD}`);
console.log(`loop-lag: count=${lag.count} p50=${lagMs(lag.percentile(50))}ms p95=${lagMs(lag.percentile(95))}ms p99=${lagMs(lag.percentile(99))}ms max=${lagMs(lag.max)}ms over100ms≈${over100}`);
console.log(`replay-round downtime: n=${downs.length} p50=${p(downs, 50)}ms p95=${p(downs, 95)}ms max=${Math.max(...downs)}ms`);
const snapDowns = phones.flatMap((ph) => ph.downtimeMs); // 全量（含 SNAPSHOT 轮）
console.log(`all-round downtime: n=${snapDowns.length} p50=${p(snapDowns, 50)}ms p95=${p(snapDowns, 95)}ms`);

cloud.close();
await bridge.close();
try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* 尽力 */ }
process.exit(0);
