// DEV-150：park 假清定时器专项（DEV-149 §三-M2 实锤转修的单测钉子，§四-1 M2 路线）。
// 缺陷形态：ROUTE_MISS 连续 3 次 park 设备时，park 清除路径只删 routeRetryTimers 的
// Map 条目不 clearTimeout——已武装的补发定时器穿 park 照发，回调只查 s2.active 不查
// parked，对 park 设备盲置 active=true（hasActivePhones() 说谎＋桥重连被 active 谎言
// 抬进 resumeOnOpen 纯空转；生产日志 L469-471 即其产物，曾误导 DEV-149 原回执因果读序）。
// 修法两腿：①park 清除路径补 clearTimeout（真解除武装）；②回调侧补 parked 守卫
// （clearTimeout 挡不住「定时器已出队将执行」的残余窗）。
// 纯单测级：不 start()（零拨号/零心跳/零 lag 探针）、onFrame 直驱 ROUTE_MISS、
// 手搓 fake-timer 层（捕获句柄+可强制执行「已出队」腿）、sendSealed 对 parked/无
// peer 双早退＝零网络面。修前红锚=A4/A5（假清）/C2（守卫缺位）；D 组钉正向语义
// （W-CLOUD① 合法补发不被误杀）。
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { loadConfig } from "../src/config.js";
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
import { CloudClient } from "../src/cloud-client.js";
import { loadOrCreateIdentity } from "../src/cloud-identity.js";

let pass = 0, fail = 0;
const assert = (c: unknown, name: string) => { if (c) { pass++; console.log("  ok - " + name); } else { fail++; console.log("FAIL: " + name); } };

// ---------- 手搓 fake-timer 层（零依赖）：enable 期间 setTimeout/clearTimeout 受控 ----------
// 回调不自动跑，由用例显式 fireDue()（时间到）/ forceFire()（模拟「定时器已出队将
// 执行」——clearTimeout 挡不住的那条腿，守卫面的复现钥匙）。cleared 标记即
// 「clearTimeout 是否真被调用过」的直接观测面。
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
const fireDue = (): void => { for (const h of [...armedTimers]) if (!h.cleared && !h.fired) { h.fired = true; h.cb(); } };
const forceFire = (h: FakeTimer | undefined): void => { if (h) { h.fired = true; h.cb(); } };

// ---------- 日志捕获（tee 不吞输出）----------
const capturedLogs: string[] = [];
{
  const realLog = console.log;
  console.log = (...args: unknown[]) => { capturedLogs.push(args.map(String).join(" ")); realLog(...args); };
}

// ---------- 沙盒（镜像 test-cloud.ts 铁律：CCR_DATA_DIR 钉临时目录＋org/tasks 双源钉空）----------
const dataDir = mkdtempSync(join(tmpdir(), "cc-parktimer-test-"));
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
// 不 start()：全场景 onFrame 直驱。ws 换哑开放句（定时器回调的桥开放守卫需要 OPEN；
// sendSealed 对 parked/无 peer 双早退，永远不会走到 ws.send）
(cloud as any).ws = { readyState: WebSocket.OPEN };

// ---------- 驱动面 ----------
type PhoneState = { lastSeq: number; active: boolean; lastSeenAt: number };
const phones = () => (cloud as any).phones as Map<string, PhoneState>;
const parkedSet = () => (cloud as any).parkedDevices as Set<string>;
const retryTimers = () => (cloud as any).routeRetryTimers as Map<string, unknown>;
const seedPhone = (dev: string, lastSeq = 30): void => { phones().set(dev, { lastSeq, active: true, lastSeenAt: Date.now() }); };
const miss = (dev: string): void => { (cloud as any).onFrame(JSON.stringify({ type: "ROUTE_MISS", to: dev })); };
const retryLogFor = (dev: string): boolean => capturedLogs.some((l) => /route retry after miss/.test(l) && l.includes(dev));

// ---------- A：定时器穿 park 盲置 active（核心红锚——修前 A4/A5 必红）----------
{
  const DEV = "ph-park-a";
  patchTimers();
  seedPhone(DEV);
  miss(DEV); // dm=1：st.active → 置 inactive＋排 8s 补发（首犯无前科）
  miss(DEV); // dm=2
  miss(DEV); // dm=3 → park
  const h = armedTimers[0];
  assert(parkedSet().has(DEV), "A1 3×ROUTE_MISS → park（W-ZOMBIPARK 阈值 3）");
  assert(!retryTimers().has(DEV), "A2 park 后 routeRetryTimers 条目已删（账面清——修前修后同形，仅此不构成解除武装）");
  assert(h?.delay === 8_000, "A3 补发定时器 8s 退避（首犯 parks=0，DL-P1-6 阶梯锚）");
  assert(h?.cleared === true, "A4 park 即 clearTimeout 真解除武装（修前=假清：cleared 恒 false）");
  fireDue();
  assert(phones().get(DEV)?.active === false, "A5 定时器不再发射：park 设备不被盲置 active=true（修前=穿 park 照发，DEV-149 L469-471 形态）");
  assert(!retryLogFor(DEV), "A6 park 设备零补发日志（不再打出「route retry … resume」误导行）");
  restoreTimers();
}

// ---------- B：unpark 前提下账面隔离（Map 无残留＝后续新 miss 重新武装的干净起点）----------
{
  const DEV = "ph-park-a";
  assert(armedTimers.length === 0 || armedTimers.every((x) => x.fired || x.cleared), "B1 场景间无未处置定时器（隔离卫生）");
  assert(!retryTimers().has(DEV), "B2 park 设备无 pending 补发条目（hello 解 park 后新 miss 从零武装）");
}

// ---------- C：回调侧 parked 守卫（残余窗——clearTimeout 挡不住「已出队将执行」的腿）----------
{
  const DEV = "ph-park-b";
  patchTimers();
  seedPhone(DEV);
  miss(DEV); miss(DEV); miss(DEV); // park＋（修后）解除武装
  const h = armedTimers[0];
  assert(parkedSet().has(DEV) && h?.cleared === true, "C1 park 在位且定时器已解除武装（同 A4 前置）");
  forceFire(h); // 残余窗模拟：定时器回调已出队——clearTimeout 迟了一步的腿
  assert(phones().get(DEV)?.active === false, "C2 已出队的补发回调遇 park 不盲置 active（守卫锚——修前/仅清不定守卫时必红）");
  assert(!retryLogFor(DEV), "C3 残余窗零补发日志（守卫在回调入口拦截）");
  restoreTimers();
}

// ---------- D：正向回归（W-CLOUD① 合法补发不被误杀）----------
{
  const DEV = "ph-healthy-d";
  patchTimers();
  seedPhone(DEV);
  miss(DEV); // dm=1：不 park，仅排一发补发
  const h = armedTimers[0];
  assert(!parkedSet().has(DEV) && !!h && !h.cleared, "D1 单次 miss 不 park、补发定时器武装在位");
  fireDue();
  assert(phones().get(DEV)?.active === true, "D2 健康设备 8s 补发恢复 active（miss→补发→复活语义保持）");
  assert(retryLogFor(DEV), "D3 补发日志照常打出（正向锚——修复不吞合法补发）");
  restoreTimers();
}

console.log(`\n== test-cloud-parktimer 汇总：${pass} ok / ${fail} FAIL ==`);
try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* 进程即退，残留 tmpdir 由系统清理 */ }
process.exit(fail > 0 ? 1 : 0);
