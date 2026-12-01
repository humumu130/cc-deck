// S3-R3 通宵 soak 驱动（DEV-138，总控 DEV-112／专项 DEV-75）：低强度持续故障注入 ≥6h。
// 形态适配（与压测面同族）：dev tip 工作树 in-proc 真链路（真 CloudClient＋真桥＋假手机，
// R1 harness 同款）——不触生产 embedded relay / ~/.cc-deck/data（mkdtemp 沙盒）。
// 剧本（任务书 §2 适配）：
//   - 断网窗 30-90s（随机）→ 恢复（新 ws＋hello）；窗内发 2-3 笔黑洞窗事件验补发；
//   - 轮间隔 4-8min 随机抖动（防节律固化）；「后台/锁屏时段」由通宵无人值守窗等效覆盖；
//   - 每 2h 一轮自愈验证（02:00 桥腿回收＝R1 S4 场景；04:00 relay 腿换代＝R1 S3 场景）；
//   - 每 30min 采样 RSS＋loop-lag p95（B2③ 探针 15s 拍，CCR_LOOP_LAG_MS 钉死）；
//   - 每轮核 seq 连续性＋黑洞窗事件到达（S1-3 不丢账语义）。
// 产物（RUNS 目录）：soak-summary.jsonl（事件流）＋ soak-final.json（聚合）＋ soak.log（stdout）。
// 直跑：env -u CCR_ORG_DIR S3R3_SOAK_DIR=<dir> npx tsx tests/soak-s3-r3.ts 00:00 06:15
// （参数＝开始/结束钟点；进程须 nohup 脱离会话跑——深夜无人工值守。）
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";
import { WebSocket } from "ws";
import { startCloudServer } from "../../cloud-bridge/src/index.js";
import { loadConfig } from "../src/config.js";
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
import { CloudClient } from "../src/cloud-client.js";
import { loadOrCreateIdentity } from "../src/cloud-identity.js";
import { devId, generateKeyPair, seal, unseal, type SealedBox } from "../src/e2e.js";

// ---------- 参数与环境 ----------
const [startArg, endArg] = [process.argv[2] ?? "00:00", process.argv[3] ?? "06:15"];
const hhmm = (s: string): number => {
  const [h, m] = s.split(":").map(Number);
  const d = new Date();
  d.setHours(h, m, 0, 0);
  if (d.getTime() < Date.now() - 60_000) d.setDate(d.getDate() + 1); // 已过点→明天
  return d.getTime();
};
const T_START = hhmm(startArg);
const T_END = hhmm(endArg);
if (T_END <= T_START) throw new Error(`end ${endArg} must be after start ${startArg}`);

const RUNS = process.env.S3R3_SOAK_DIR;
if (!RUNS) throw new Error("S3R3_SOAK_DIR required (durable output dir)");
mkdirSync(RUNS, { recursive: true });
const SUMMARY = join(RUNS, "soak-summary.jsonl");
const FINAL = join(RUNS, "soak-final.json");
const emit = (obj: Record<string, unknown>): void => {
  appendFileSync(SUMMARY, JSON.stringify({ ts: new Date().toISOString(), ...obj }) + "\n");
};
const log = (s: string): void => console.log(`[soak ${new Date().toISOString().slice(11, 19)}] ${s}`);

const BRIDGE_PORT = Number(process.env.S3R3_SOAK_PORT ?? 8821); // 缺省与压测面同端口（串行不撞；避 8797/8823/8941/8787）
const HOLE_MIN_MS = Number(process.env.S3R3_SOAK_HOLE_MIN_MS ?? 30_000);
const HOLE_MAX_MS = Number(process.env.S3R3_SOAK_HOLE_MAX_MS ?? 90_000);
const GAP_MIN_MS = Number(process.env.S3R3_SOAK_GAP_MIN_MS ?? 4 * 60_000);
const GAP_MAX_MS = Number(process.env.S3R3_SOAK_GAP_MAX_MS ?? 8 * 60_000);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (min: number, max: number) => min + Math.random() * (max - min);
const p = (arr: number[], q: number): number => {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((q / 100) * s.length))];
};

const dataDir = mkdtempSync(join(tmpdir(), "cc-s3r3-soak-"));
process.env.CCR_DATA_DIR = dataDir;
delete process.env.CCR_EMPLOYEE_CONFIG_DIR;
process.env.CCR_CLOUD_URL = `ws://127.0.0.1:${BRIDGE_PORT}/cloud`;
process.env.CCR_CLOUD_TOKEN = "cloud-token-s3r3soak";
process.env.CCR_NO_TITLE_GEN = "1";
process.env.CCR_DEV_STALE_MS = "600000"; // soak 窗内 B1 看门狗不干扰（与压测面同参——自愈轮自带活性验证）
process.env.CCR_LOOP_LAG_MS = "15000"; // B2③ 探针 15s 一拍（注：行内 window=60s 为硬编码文案，实际拍长取本 env）

// ---------- 指纹 ----------
const fingerprint = {
  devTipSha: execSync("git rev-parse HEAD", { cwd: join(import.meta.dirname, "..", "..") }).toString().trim(),
  soakDriver: execSync("shasum soak-s3-r3.ts", { cwd: import.meta.dirname }).toString().split(" ")[0],
  node: process.version,
  form: "in-proc harness（devtip worktree，真 CloudClient＋真桥＋假手机；不触生产）",
  startArg, endArg,
};
log(`fingerprint ${JSON.stringify(fingerprint)}`);
emit({ type: "start", fingerprint, wallStart: new Date(T_START).toISOString(), wallEnd: new Date(T_END).toISOString() });

// ---------- 组件起拉 ----------
let bridge: ReturnType<typeof startCloudServer> | null = startCloudServer(BRIDGE_PORT, "cloud-token-s3r3soak");
const cfg = loadConfig();
const bus = new EventBus();
const mgr = new SessionManager(bus, cfg);
const identity = loadOrCreateIdentity(cfg.dataDir);
let cloud = new CloudClient(bus, mgr, cfg, identity);
cloud.start();
await wait(300);

// B2③ 探针行拦截（stdout 解析不可靠——直接订阅同源数据：探针在 CloudClient 内部，
// 本驱动以 15s 拍的 [loop-lag] stdout 行回读；这里只挂 rss 采样器＋行采集）
const lagBeats: { t: number; p95: number; max: number }[] = [];
const origLog = console.log.bind(console);
console.log = (...a: unknown[]) => {
  const line = a.join(" ");
  const m = line.match(/\[loop-lag\].*p50=([\d.]+)ms p95=([\d.]+)ms p99=([\d.]+)ms max=([\d.]+)ms/);
  if (m) lagBeats.push({ t: Date.now(), p95: +m[2], max: +m[4] });
  origLog(...a);
};

// 假手机（单机——低强度剧本；配对直入 identity）
const phoneKp = generateKeyPair();
const phoneDev = devId(phoneKp.publicKey, "ph");
identity.addPeer(phoneDev, { pubkey: phoneKp.publicKey, name: "S3R3 soak 机", paired_at: Date.now() });
const relayPubkey = identity.keypair.publicKey;
const inbox: { type?: string; seq?: number; text?: string }[] = [];
const seqSeen = new Set<number>();
let phoneWs: WebSocket | null = null;
let trackedSeq = 0;
let phoneHello = (ws: WebSocket, note: string): void => {
  ws.send(JSON.stringify({ to: identity.relayDev, data: seal({ t: "hello", last_seq: trackedSeq, note }, relayPubkey, phoneKp.secretKey) }));
};
const connectPhone = (): Promise<WebSocket> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${BRIDGE_PORT}/cloud?token=cloud-token-s3r3soak&dev=${phoneDev}`);
    const to = setTimeout(() => reject(new Error("phone ws connect timeout")), 30_000);
    ws.on("message", (raw) => {
      const f = JSON.parse(String(raw)) as { data?: SealedBox; type?: string };
      if (f.type === "relay-online") setTimeout(() => { try { if (phoneWs === ws) phoneHello(ws, "relay-online"); } catch { /* 关停竞态 */ } }, 60);
      if (!f.data) return;
      const inner = unseal<{ type?: string; seq?: number } & Record<string, unknown>>(f.data, relayPubkey, phoneKp.secretKey);
      if (!inner) return;
      inbox.push(inner as { type?: string; seq?: number });
      if (typeof inner.seq === "number") { seqSeen.add(inner.seq); if (inner.seq > trackedSeq) trackedSeq = inner.seq; }
    });
    ws.on("error", () => undefined);
    ws.on("open", () => { clearTimeout(to); phoneWs = ws; resolve(ws); });
  });
const hasText = (needle: string): boolean =>
  inbox.some((m) => JSON.stringify(m).includes(needle));

// 基线在线（hello→SNAPSHOT 就绪；重载机上 SNAPSHOT 可达十余秒——waitFor 20s 兜底）
let ws0 = await connectPhone();
phoneHello(ws0, "soak-first");
const tBase = Date.now();
while (Date.now() - tBase < 20_000 && !inbox.some((m) => m.type === "SNAPSHOT")) await wait(500);
emit({ type: "baseline-ready", inboxCount: inbox.length, snapshot: inbox.some((m) => m.type === "SNAPSHOT"), trackedSeq });
log(`baseline-ready inbox=${inbox.length} snap=${inbox.some((m) => m.type === "SNAPSHOT")}`);

// ---------- 30min 采样器 ----------
let rssSamples: { t: number; rss: number; p95med: number; p95max: number }[] = [];
const sampler = setInterval(() => {
  const cut = Date.now() - 30 * 60_000;
  const beats = lagBeats.filter((b) => b.t >= cut);
  const s = {
    t: Date.now(),
    rss: process.memoryUsage().rss,
    p95med: beats.length ? p(beats.map((b) => b.p95), 50) : NaN,
    p95max: beats.length ? Math.max(...beats.map((b) => b.max)) : NaN,
  };
  rssSamples = [...rssSamples.slice(-13), s]; // 滚动留 14 点（7h）
  emit({ type: "sample30", ...s, rssMB: +(s.rss / 1048576).toFixed(1), beatCount: beats.length });
  log(`sample30 rss=${(s.rss / 1048576).toFixed(1)}MB p95med=${s.p95med}ms p95max=${s.p95max}ms beats=${beats.length}`);
}, 30 * 60_000);
sampler.unref?.();

// ---------- 注入轮 ----------
let rounds = 0, holesOk = 0, holesFail = 0, seqGapTotal = 0, unplannedAnomalies = 0;
const downtimeHistory: number[] = [];
let evCounter = 0;
const emitEvent = (): string => {
  const tag = `soak-hole-${evCounter++}`;
  bus.emit("sess-soak", "SESSION_LOG", { kind: "system", text: tag });
  return tag;
};

const oneRound = async (): Promise<void> => {
  const tags: string[] = [];
  const t0 = Date.now();
  try {
    phoneWs?.close(); // 断网窗开始（手机腿）
    phoneWs = null;
  } catch { /* 尽力 */ }
  const holeMs = jitter(HOLE_MIN_MS, HOLE_MAX_MS);
  // 窗内 2-3 笔黑洞窗事件
  const nHole = 2 + (Math.random() < 0.5 ? 1 : 0);
  for (let i = 0; i < nHole; i++) {
    await wait(holeMs / (nHole + 1));
    tags.push(emitEvent());
  }
  await wait(holeMs - (holeMs / (nHole + 1)) * nHole);
  // 恢复：新 ws＋hello（last_seq 续传）→ 停表至补发到达
  const tRecon = Date.now();
  const ws = await connectPhone();
  phoneHello(ws, "soak-resume");
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && !tags.every((t) => hasText(t))) await wait(500);
  const downtimeMs = Date.now() - tRecon;
  const allBack = tags.every((t) => hasText(t));
  // seq 连续性（replay 路径送达序号无洞）
  const sorted = [...seqSeen].sort((a, b) => a - b);
  let gaps = 0;
  for (let i = 1; i < sorted.length; i++) if (sorted[i] - sorted[i - 1] > 1) gaps += sorted[i] - sorted[i - 1] - 1;
  seqGapTotal += gaps;
  rounds++;
  if (allBack) holesOk++; else { holesFail++; unplannedAnomalies++; }
  downtimeHistory.push(downtimeMs);
  const missing = allBack ? "" : tags.filter((t) => !hasText(t)).join(",");
  emit({ type: "round", n: rounds, holeMs: Math.round(holeMs), nHole, downtimeMs, allBack, missing, seqGaps: gaps, trackedSeq, tags: tags.join(",") });
  log(`round=${rounds} hole=${Math.round(holeMs / 1000)}s dt=${downtimeMs}ms back=${allBack ? "ALL" : "MISS"} seqGaps=${gaps} lastSeq=${trackedSeq}`);
};

// ---------- 自愈轮（每 2h）----------
const selfHeal = async (which: "bridge" | "relay"): Promise<void> => {
  const t0 = Date.now();
  try {
    if (which === "bridge") {
      await bridge!.close();
      await wait(500);
      bridge = null;
      for (let i = 0; i < 5 && !bridge; i++) {
        try { bridge = startCloudServer(BRIDGE_PORT, "cloud-token-s3r3soak"); } catch { await wait(1_000); }
      }
      if (!bridge) throw new Error("bridge restart failed x5");
      // 双腿自动重连（桥侧拉起后 CloudClient 退避重连＋手机腿由下轮 connectPhone 兜底）
      await wait(15_000);
      const ws = await connectPhone();
      phoneHello(ws, "selfheal-bridge");
    } else {
      cloud.close(); // relay 腿换代（同 identity 新代——R1 S3 场景）
      await wait(500);
      cloud = new CloudClient(bus, mgr, cfg, identity);
      cloud.start();
      await wait(15_000);
      const ws = await connectPhone();
      phoneHello(ws, "selfheal-relay");
    }
    const ok = Date.now() - t0;
    emit({ type: "selfheal", which, ms: ok, ok: true });
    log(`selfheal ${which} ok in ${ok}ms`);
  } catch (e) {
    unplannedAnomalies++;
    emit({ type: "selfheal", which, ok: false, err: String(e) });
    log(`selfheal ${which} FAILED: ${e}`);
  }
};

// ---------- 主循环 ----------
log(`waiting until start ${startArg} (${Math.round((T_START - Date.now()) / 1000)}s)`);
while (Date.now() < T_START) await wait(1_000);
log(`soak window open — until ${endArg}`);

type HealKind = "bridge" | "relay";
let nextHeal: { at: number; which: HealKind } = { at: T_START + 2 * 3600_000, which: "bridge" };
while (Date.now() < T_END) {
  try { await oneRound(); } catch (e) { unplannedAnomalies++; emit({ type: "round-error", err: String(e) }); log(`round error: ${e}`); }
  if (Date.now() >= nextHeal.at) {
    await selfHeal(nextHeal.which);
    nextHeal = { at: nextHeal.at + 2 * 3600_000, which: (nextHeal.which === "bridge" ? "relay" : "bridge") as HealKind };
  }
  const remain = T_END - Date.now();
  if (remain <= 5_000) break;
  const gap = jitter(GAP_MIN_MS, GAP_MAX_MS); // 轮间隔抖动（env 可调）
  await wait(Math.min(gap, Math.max(remain - 1_000, 0)));
}

// ---------- 收尾聚合 ----------
const durationMs = Date.now() - T_START;
const first = rssSamples[0], last = rssSamples[rssSamples.length - 1];
const beatsAll = lagBeats.filter((b) => b.t >= T_START);
const half1 = beatsAll.filter((b) => b.t < T_START + durationMs / 2).map((b) => b.p95);
const half2 = beatsAll.filter((b) => b.t >= T_START + durationMs / 2).map((b) => b.p95);
const final = {
  fingerprint,
  startedAt: new Date(T_START).toISOString(),
  endedAt: new Date().toISOString(),
  durationMin: Math.round(durationMs / 60_000),
  rounds, holesOk, holesFail, seqGapTotal, unplannedAnomalies,
  downtime: { p50: p(downtimeHistory, 50), p95: p(downtimeHistory, 95), max: downtimeHistory.length ? Math.max(...downtimeHistory) : NaN },
  rss: first && last ? { firstMB: +(first.rss / 1048576).toFixed(1), lastMB: +(last.rss / 1048576).toFixed(1), driftPct: +(((last.rss - first.rss) / first.rss) * 100).toFixed(1) } : null,
  loopLag: {
    p95FirstHalfMed: p(half1, 50), p95SecondHalfMed: p(half2, 50),
    maxFirstHalf: half1.length ? Math.max(...beatsAll.filter((b) => b.t < T_START + durationMs / 2).map((b) => b.max)) : NaN,
    maxSecondHalf: half2.length ? Math.max(...beatsAll.filter((b) => b.t >= T_START + durationMs / 2).map((b) => b.max)) : NaN,
    beatCount: beatsAll.length,
  },
};
writeFileSync(FINAL, JSON.stringify(final, null, 2));
emit({ type: "end", ...final });
log(`DONE ${JSON.stringify(final)}`);

// 清理（沙盒数据目录；桥/云客户端随进程退出）
try { (phoneWs as WebSocket | null)?.close(); } catch { /* 尽力 */ }
try { (cloud as unknown as CloudClient | null)?.close(); } catch { /* 尽力 */ }
try { await (bridge as unknown as { close: () => Promise<void> } | null)?.close(); } catch { /* 尽力 */ }
try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* 尽力 */ }
process.exit(0);
