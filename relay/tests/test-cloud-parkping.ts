// DEV-151：parked 设备 ping 路径 resumePhone 非静默补发专项（DEV-150 审查 P2 转修的
// 单测钉子）。缺陷形态：上行密封帧不受 park 门控（sendSealed 的 park 阻断只挡下行），
// parked 设备 ping 到达时 !st.active 成立 → ping 分支走非静默 resumePhone → 盲置
// active=true（parked+active 污染：hasActivePhones 谎言＋onEnv 把推送重新灌回黑洞）
// ＋touchPeer 污染设备清单 last_seen 证据链。与 DEV-150 修的定时器路径同族不同入口。
// 修法（reviewer 建议路线）：parked 守卫上提 resumePhone 入口——一处覆盖定时器回调／
// resumeOnOpen 重放／ping 三路；ping 分支补日志卫生前置检查（不打「说了没做」的
// resume 行）；close 加队侧补纵深防御。
// 纯单测级（手法镜像 test-cloud-parktimer.ts）：不 start()（零拨号/零心跳）、
// onFrame 直驱密封帧（真 seal/unseal 密码学面）、手搓 fake-timer 层、send 实例法
// 打Spy＝零网络观测面。修前红锚=P1/P2/P5/O1；H/U 组钉正向语义（合法恢复链不误杀）。
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { loadConfig } from "../src/config.js";
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
import { CloudClient } from "../src/cloud-client.js";
import { loadOrCreateIdentity } from "../src/cloud-identity.js";
import { generateKeyPair, seal, unseal, type BoxKeyPair, type SealedBox } from "../src/e2e.js";

let pass = 0, fail = 0;
const assert = (c: unknown, name: string) => { if (c) { pass++; console.log("  ok - " + name); } else { fail++; console.log("FAIL: " + name); } };

// ---------- 手搓 fake-timer 层（镜像 parktimer：enable 期间 setTimeout/clearTimeout 受控）----------
type FakeTimer = { id: number; cb: () => void; delay: number; cleared: boolean; fired: boolean };
const armedTimers: FakeTimer[] = [];
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
let timerSeq = 0;
const patchTimers = (): void => {
  armedTimers.length = 0;
  globalThis.setTimeout = ((cb: () => void, delay = 0) => {
    const h: FakeTimer = { id: ++timerSeq, cb, delay, cleared: false, fired: false };
    armedTimers.push(h);
    return h;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((h: unknown) => {
    if (h && typeof h === "object") (h as FakeTimer).cleared = true;
  }) as unknown as typeof clearTimeout;
};
const restoreTimers = (): void => {
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
};

// ---------- 日志捕获（tee 不吞输出）----------
const capturedLogs: string[] = [];
{
  const realLog = console.log;
  console.log = (...args: unknown[]) => { capturedLogs.push(args.map(String).join(" ")); realLog(...args); };
}

// ---------- 沙盒（镜像 test-cloud.ts 铁律：CCR_DATA_DIR 钉临时目录＋org/tasks 双源钉空）----------
const dataDir = mkdtempSync(join(tmpdir(), "cc-parkping-test-"));
process.env.CCR_DATA_DIR = dataDir;
mkdirSync(join(dataDir, "org"));
mkdirSync(join(dataDir, "tasks"));
process.env.CCR_ORG_DIR = join(dataDir, "org");
process.env.CCR_TASKS_DIR = join(dataDir, "tasks");
delete process.env.CC_DECK_PLUGIN;
delete process.env.CCR_EMPLOYEE_CONFIG_DIR;
process.env.CCR_CLOUD_URL = "ws://127.0.0.1:1/cloud"; // 占位（本套件不 start()，永不拨号）
process.env.CCR_NO_TITLE_GEN = "1";

const cfg = loadConfig();
const bus = new EventBus();
const mgr = new SessionManager(bus, cfg);
const identity = loadOrCreateIdentity(cfg.dataDir);
const cloud = new CloudClient(bus, mgr, cfg, identity);
// 不 start()：全场景 onFrame 直驱。ws 换哑开放句（sendSealed 的桥开放检查需要 OPEN；
// send 打 Spy 后永远不会走到 ws.send）
(cloud as any).ws = { readyState: WebSocket.OPEN };

// ---------- 驱动面 ----------
type PhoneState = { lastSeq: number; active: boolean; lastSeenAt: number };
const phones = () => (cloud as any).phones as Map<string, PhoneState>;
const parkedSet = () => (cloud as any).parkedDevices as Set<string>;
const resumeOnOpenSet = () => (cloud as any).resumeOnOpen as Set<string>;
const kps = new Map<string, BoxKeyPair>();
const pairDev = (dev: string): void => {
  const kp = generateKeyPair();
  kps.set(dev, kp);
  identity.addPeer(dev, { pubkey: kp.publicKey, name: "parkping-钉红机", paired_at: Date.now() });
};
const seedPhone = (dev: string, lastSeq = 30): void => { phones().set(dev, { lastSeq, active: true, lastSeenAt: Date.now() }); };
const miss = (dev: string): void => { (cloud as any).onFrame(JSON.stringify({ type: "ROUTE_MISS", to: dev })); };
const drive = (dev: string, inner: Record<string, unknown>): void => {
  (cloud as any).onFrame(JSON.stringify({ from: dev, data: seal(inner, identity.keypair.publicKey, kps.get(dev)!.secretKey) }));
};
// 下行观测面：send 实例法打 Spy（密封帧解回明文——pong/SNAPSHOT 交付判定）
const sentFrames: { to: string; data: SealedBox }[] = [];
(cloud as any).send = (frame: unknown) => { sentFrames.push(frame as { to: string; data: SealedBox }); };
const sentInner = (dev: string): Record<string, unknown>[] =>
  sentFrames.filter((f) => f.to === dev)
    .map((f) => unseal<Record<string, unknown>>(f.data, kps.get(dev)!.publicKey, identity.keypair.secretKey))
    .filter((x): x is Record<string, unknown> => !!x);
const resumePingLogFor = (dev: string): boolean => capturedLogs.some((l) => /resume via ping/.test(l) && l.includes(dev));

// ---------- P：parked 设备 ping → resumePhone 非静默补发污染（核心红锚——修前 P1/P2/P5 必红）----------
{
  const DEV = "ph-park-p";
  patchTimers();
  pairDev(DEV);
  seedPhone(DEV);
  miss(DEV); miss(DEV); miss(DEV); // 3×ROUTE_MISS → park＋置 inactive＋解除补发定时器武装
  assert(parkedSet().has(DEV) && phones().get(DEV)?.active === false, "P0 前置：3×miss 后 park 在位且 inactive");
  const peerEntry = identity.peers.get(DEV)!;
  const SENTINEL_SEEN = 1000; // 哨兵：park 路径不触 peers.last_seen，此后任何变动即污染
  peerEntry.last_seen = SENTINEL_SEEN;
  drive(DEV, { t: "ping", last_seq: 42 }); // 上行密封 ping 到达（不受 park 门控）
  assert(phones().get(DEV)?.active === false, "P1 parked 设备 ping 不盲置 active=true（修前=resumePhone 盲置，hasActivePhones 谎言）");
  assert(peerEntry.last_seen === SENTINEL_SEEN, "P2 parked 设备 ping 不 touchPeer（修前=last_seen 被刷新，设备清单证据链失真）");
  assert(parkedSet().has(DEV), "P3 ping 不解 park（hello 是唯一解 park 通道——语义锚，修前修后同形）");
  assert(sentInner(DEV).length === 0, "P4 parked 设备零下行交付（pong/补发全被 sendSealed park 阻断——修前修后同形的门控正控）");
  assert(!resumePingLogFor(DEV), "P5 parked 设备零「resume via ping」误导日志（修前=打了 resume 行却靠 sendSealed 兜底啥也没发）");
  assert((phones().get(DEV)?.lastSeenAt ?? 0) > SENTINEL_SEEN, "P6 上行活性锚保留：touchDev 照刷 phones.lastSeenAt（B1 证据链不受本修误伤）");
  restoreTimers();
}

// ---------- H：健康设备 ping 恢复链不误杀（正向回归——修前修后都绿）----------
{
  const DEV = "ph-healthy-h";
  pairDev(DEV);
  seedPhone(DEV);
  phones().set(DEV, { lastSeq: 30, active: false, lastSeenAt: Date.now() }); // 模拟桥重启后 inactive
  const peerEntry = identity.peers.get(DEV)!;
  peerEntry.last_seen = 1000;
  drive(DEV, { t: "ping", last_seq: 31 });
  assert(phones().get(DEV)?.active === true, "H1 非 parked inactive 设备 ping 照常复活（W-CLOUD resume-via-ping 语义保持）");
  assert(sentInner(DEV).some((x) => x.t === "pong"), "H2 ping 仍收 pong（心跳语义不变）");
  assert(peerEntry.last_seen !== 1000, "H3 非静默恢复照常 touchPeer（合法恢复链的 last_seen 推进不受误伤）");
  assert(resumePingLogFor(DEV), "H4 「resume via ping」日志照常打出（真实恢复不被吞）");
}

// ---------- U：hello 解 park 正常恢复链不误杀（守卫上提的正向锚——修前修后都绿）----------
{
  const DEV = "ph-park-u";
  patchTimers();
  pairDev(DEV);
  seedPhone(DEV);
  miss(DEV); miss(DEV); miss(DEV); // park
  assert(parkedSet().has(DEV), "U0 前置：park 在位");
  drive(DEV, { t: "hello", last_seq: 5 });
  assert(!parkedSet().has(DEV), "U1 hello 到达即解 park（正常恢复链——不受入口守卫影响）");
  assert(phones().get(DEV)?.active === true, "U2 hello 后 active=true（复活链保持）");
  assert(sentInner(DEV).some((x) => x.type === "SNAPSHOT" || x.seq !== undefined), "U3 hello 恢复补发有交付（SNAPSHOT/增量帧到达）");
  restoreTimers();
}

// ---------- O：resumeOnOpen 重放路径（桥重连 open 回调抽出面直驱——修前 O1 必红）----------
{
  const DEV = "ph-park-o";
  pairDev(DEV);
  // 纵深防御场景构造：设备在 resumeOnOpen 集合（close 时 active 入队）且已被 park
  //（当前拓扑不可能态——本组钉的是「重放路由必经守卫化入口」的接线面）
  resumeOnOpenSet().add(DEV);
  parkedSet().add(DEV);
  phones().set(DEV, { lastSeq: 10, active: false, lastSeenAt: Date.now() });
  const replayFn = (cloud as any).replayResumeOnOpen as (() => void) | undefined;
  if (typeof replayFn !== "function") {
    assert(false, "O1 resumeOnOpen 重放不可直驱（修前：open 回调内联无抽出方法——守卫上提后可测）");
  } else {
    replayFn.call(cloud);
    assert(phones().get(DEV)?.active === false, "O1 重放路径遇 park 不盲置 active（修前=经 resumePhone 盲置）");
    assert(!resumeOnOpenSet().has(DEV), "O2 重放后集合已清（记账语义不变）");
    assert(sentInner(DEV).length === 0, "O3 parked 设备重放零下行交付");
    assert(capturedLogs.some((l) => /auto-resume/.test(l) && l.includes(DEV)), "O4 重放批次日志照打（可观测性不回退）");
  }
}

console.log(`\n== test-cloud-parkping 汇总：${pass} ok / ${fail} FAIL ==`);
try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* 进程即退，残留 tmpdir 由系统清理 */ }
process.exit(fail > 0 ? 1 : 0);
