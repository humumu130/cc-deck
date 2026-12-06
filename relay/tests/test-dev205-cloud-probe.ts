// DEV-205 单测件：CloudClient 退避期 TCP probe 快路径（进程内直驱——真桥 + 可注
// 入 TCP 代理 + 真 CloudClient，压缩时序不改被测逻辑）。四个行为面：
//   P1 唤醒快路径：refused 断联退避爬档后通路恢复——probe 唤醒先于退避拍到点，
//      恢复 ~probe 档（快路径存在性＋不靠退避拍的判别式证明）
//   P2 快败假阳闸（审查修 R1）：TCP 通而 ws 速败形态（CF edge 恒通、源站死）下
//      probe-ok 不再逐拍唤醒——尝试率被唤醒闸压回退避档节奏（修前无闸实测 ~1s/轮
//      风暴）；闸期内通路真恢复仍由退避拍承载（无死锁）
//   P3 IPv6 剥括号（审查修 P3）：ws://[::1]:port 形态 probeTarget 剥壳可达（未剥
//      则 net.connect ENOTFOUND、快路径静默失效——恢复只能等退避拍，断言可判别）
//   P4 关闭开关：CCR_CLOUD_PROBE_MS=0 显式关（止血开关）——零 probe-ok、恢复走
//      退避拍；回 300ms 后快路径复活
// 时序判别式：sever→re-listen 窗口选在退避拍间隙中段（拍距 ≥1.8s），唤醒恢复断言
// ≤1s——退避拍解释不了，只有 probe 唤醒能。probe 档钉 300ms（CCR_CLOUD_PROBE_MS）
// 压缩时序；缺省 1s 档的行为由 DEV-198 进程级 harness（test-dev198-s3r1-proc）承载。
// 直跑：cd relay && env -u CCR_ORG_DIR npx tsx tests/test-dev205-cloud-probe.ts
import { createServer, connect as tcpConnect, type Server, type Socket } from "node:net";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startCloudServer } from "../../cloud-bridge/src/index.js";
import { loadConfig } from "../src/config.js";
import { EventBus } from "../src/event-bus.js";
import { SessionManager } from "../src/session-manager.js";
import { CloudClient } from "../src/cloud-client.js";
import { loadOrCreateIdentity } from "../src/cloud-identity.js";
import { pinSandbox } from "./test-lib.js";

const ROOT = pinSandbox("dev205probe");
const DATA = process.env.CCR_DATA_DIR as string;

let pass = 0, fail = 0;
function ok(cond: boolean, name: string): void {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.log("  FAIL " + name); }
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, ms = 10_000, every = 25): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await wait(every);
  }
  return fn();
}

// probe-ok 日志捕获（唤醒行为的可观测面；不动其他日志）
const probeLogs: string[] = [];
const origLog = console.log;
console.log = (...a: unknown[]): void => {
  const s = a.map(String).join(" ");
  if (s.includes("probe ok")) probeLogs.push(s);
  origLog(...a);
};

interface LedgerRow { ts?: number; kind?: string; src?: string; }
const ledgerRows = (): LedgerRow[] => {
  const p = join(DATA, "link-quality.ndjson");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l) as LedgerRow; } catch { return {}; } });
};
const rowsSince = (kind: string, since: number): LedgerRow[] =>
  ledgerRows().filter((r) => r.src === "bridge" && r.kind === kind && (r.ts ?? 0) > since);

// 可注入 TCP 代理（dev198 harness TcpProxy 的进程内精简版）：upstream 可切换（P2 形态
// 注入面：指死口=「TCP 通而 ws 速败」的 CF edge 假阳形态）；sever/re-listen 即断网恢复。
class SwitchProxy {
  private server: Server | null = null;
  private pairs = new Set<{ c: Socket; u: Socket }>();
  constructor(public upstreamPort: number, private host: "127.0.0.1" | "::1") {}
  async listen(port: number): Promise<void> {
    await new Promise<void>((res, rej) => {
      const srv = createServer((c) => {
        const u = tcpConnect({ port: this.upstreamPort, host: "127.0.0.1" });
        const pair = { c, u };
        this.pairs.add(pair);
        c.pipe(u); u.pipe(c);
        const gone = (): void => { this.pairs.delete(pair); c.destroy(); u.destroy(); };
        c.on("error", gone); u.on("error", gone); c.on("close", gone); u.on("close", gone);
      });
      srv.on("error", rej);
      srv.listen(port, this.host, () => { this.server = srv; res(); });
    });
  }
  async sever(): Promise<void> {
    for (const p of this.pairs) { p.c.destroy(); p.u.destroy(); }
    this.pairs.clear();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server = null;
  }
}
const randPort = (): number => 18000 + Math.floor(Math.random() * 2000); // 登记随机带（docs/test-port-allocation.md）

/** 近似必死口：绑 0 领临时口→即刻释放（P2 假阳形态注入面——比裸 randPort 少一个撞活口的面） */
async function freedDeadPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function main(): Promise<void> {
  process.env.CCR_NO_TITLE_GEN = "1";
  process.env.CCR_CLOUD_PROBE_MS = "300"; // 压缩时序（≥250ms 下限内）；缺省档由 dev198 harness 承载
  const BRIDGE_TOKEN = `dev205-bt-${Date.now().toString(36)}`;
  let bridge: ReturnType<typeof startCloudServer> | null = null;
  let BRIDGE_PORT = 0;
  for (let i = 0; i < 3 && !bridge; i++) {
    try { BRIDGE_PORT = randPort(); bridge = startCloudServer(BRIDGE_PORT, BRIDGE_TOKEN); } catch { await wait(300); }
  }
  if (!bridge) { console.error("FAIL: 桥三拉未成（随机口互撞形态）"); process.exit(1); }
  process.env.CCR_CLOUD_TOKEN = BRIDGE_TOKEN;
  const proxyPort = randPort();
  const proxy = new SwitchProxy(BRIDGE_PORT, "127.0.0.1");
  await proxy.listen(proxyPort);
  process.env.CCR_CLOUD_URL = `ws://127.0.0.1:${proxyPort}/cloud`;

  const cfg = loadConfig();
  const bus = new EventBus();
  const mgr = new SessionManager(bus, cfg);
  const identity = loadOrCreateIdentity(cfg.dataDir);
  const cloud = new CloudClient(bus, mgr, cfg, identity);
  cloud.start();
  ok(await waitFor(() => rowsSince("connect", 0).length >= 1, 15_000), "基线：经代理连上真桥（账本 connect 行）");

  // ---------- P1 唤醒快路径 ----------
  console.log("P1 唤醒快路径（refused 断联 → 退避爬档 → 通路恢复 → probe 先醒）：");
  {
    await proxy.sever();
    ok(await waitFor(() => rowsSince("drop", 0).length >= 1, 10_000), "sever 即断（账本 drop 行）");
    // 退避拍日程：t0 断 → t1 试（拒）→ t3 试（拒）→ t7 试。窗口选 t5.2 复听：
    // 距最近退避拍（t3）2.2s、距下拍（t7）1.8s——≤1s 的恢复只有 probe 唤醒能解释。
    await wait(5_200);
    const t0 = Date.now();
    await proxy.listen(proxyPort);
    const rec = await waitFor(() => rowsSince("reconnect", t0 - 100).length >= 1, 4_000);
    const recMs = Date.now() - t0;
    ok(rec && recMs <= 1_000, `恢复 ≤1s 且落在退避拍间隙（实测 ${recMs}ms——下拍 1.8s 外，probe 唤醒判别式）`);
    ok(probeLogs.length >= 1, `probe ok 日志在（唤醒路径实证：${probeLogs.at(-1) ?? "无"}）`);
  }

  // ---------- P2 快败假阳闸 ----------
  console.log("P2 快败假阳闸（TCP 通而 ws 速败形态——唤醒失败后闸住，尝试率退回档节奏）：");
  {
    await proxy.sever();
    await waitFor(() => rowsSince("drop", 0).length >= 1, 10_000);
    await wait(1_100); // 让 t1 拍吃掉一次拒连（进入 2s 档）
    proxy.upstreamPort = await freedDeadPort(); // 指死口：代理收连（=TCP 通）、上游拒（=ws 速败）——CF edge 假阳形态
    await proxy.listen(proxyPort);
    const t0 = Date.now();
    await wait(10_000); // 风暴窗：无闸时 ~300ms/轮（30+ 次 drop）；有闸应 ≤ 退避档节奏
    const drops = rowsSince("drop", t0).length;
    ok(drops >= 1, `风暴窗内仍在尝试（drops=${drops}——闸不是死锁）`);
    ok(drops <= 8, `尝试率被闸压回退避节奏（10s 内 drops=${drops} ≤8；无闸 ~300ms/轮将 30+）`);
    proxy.upstreamPort = BRIDGE_PORT; // 通路真恢复：闸期内由退避拍承载
    ok(await waitFor(() => rowsSince("reconnect", t0).length >= 1, 15_000), "闸期内真恢复仍到点重连（无死锁——退避拍承载）");
  }

  // ---------- P3 IPv6 剥括号 ----------
  console.log("P3 IPv6 剥括号（ws://[::1] 形态 probe 可达——未剥则 ENOTFOUND 快路径静默失效）：");
  {
    const DATA2 = join(ROOT, "data2");
    mkdirSync(DATA2, { recursive: true });
    const cfg2 = { ...cfg, dataDir: DATA2 };
    const identity2 = loadOrCreateIdentity(DATA2);
    const proxy6Port = randPort();
    const proxy6 = new SwitchProxy(BRIDGE_PORT, "::1");
    await proxy6.listen(proxy6Port);
    const cloud2 = new CloudClient(bus, mgr, cfg2, identity2, undefined, `ws://[::1]:${proxy6Port}/cloud`);
    cloud2.start();
    // v6 客户端的账本落 DATA2（cfg2.dataDir 隔离）
    const rows2 = (): LedgerRow[] => {
      const p = join(DATA2, "link-quality.ndjson");
      if (!existsSync(p)) return [];
      return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l) as LedgerRow; } catch { return {}; } });
    };
    const rows2Since = (kind: string, since: number): LedgerRow[] => rows2().filter((r) => r.kind === kind && (r.ts ?? 0) > since);
    ok(await waitFor(() => rows2Since("connect", 0).length >= 1, 15_000), "v6 形态基线连上真桥（ws 路径本身通）");
    await proxy6.sever();
    await waitFor(() => rows2Since("drop", 0).length >= 1, 10_000);
    await wait(5_200); // 同 P1 窗口法：退避拍 t3/t7 间隙
    const probeLogBefore = probeLogs.length;
    const t0 = Date.now();
    await proxy6.listen(proxy6Port);
    const rec = await waitFor(() => rows2Since("reconnect", t0 - 100).length >= 1, 4_000);
    const recMs = Date.now() - t0;
    ok(rec && recMs <= 1_000, `v6 恢复 ≤1s（实测 ${recMs}ms——未剥括号则 probe 恒 ENOTFOUND、只能等 ≥1.8s 外的退避拍）`);
    ok(probeLogs.length > probeLogBefore, "v6 probe ok 日志在（剥括号后 net.connect 可达）");
    cloud2.close();
  }

  // ---------- P4 关闭开关 ----------
  console.log("P4 关闭开关（CCR_CLOUD_PROBE_MS=0——止血：零唤醒、退避原样；回 300ms 复活）：");
  {
    process.env.CCR_CLOUD_PROBE_MS = "0";
    await proxy.sever();
    await waitFor(() => rowsSince("drop", 0).length >= 1, 10_000);
    await wait(5_200);
    const probeLogBefore = probeLogs.length;
    const t0 = Date.now();
    await proxy.listen(proxyPort);
    await wait(1_600); // 关闭态：快路径不存在，1.6s 内（退避拍 ≥1.8s 外）不应有任何恢复
    ok(probeLogs.length === probeLogBefore && rowsSince("reconnect", t0).length === 0, "关闭态零 probe-ok 且 1.6s 内零恢复（退避拍间隙判别式）");
    ok(await waitFor(() => rowsSince("reconnect", t0).length >= 1, 6_000), "关闭态仍由退避拍到点重连（无死锁）");
    process.env.CCR_CLOUD_PROBE_MS = "300";
    await proxy.sever();
    await waitFor(() => rowsSince("drop", 0).length >= 1, 10_000);
    await wait(5_200);
    const t1 = Date.now();
    await proxy.listen(proxyPort);
    const rec = await waitFor(() => rowsSince("reconnect", t1 - 100).length >= 1, 4_000);
    ok(rec && Date.now() - t1 <= 1_000 && probeLogs.length > probeLogBefore, "回 300ms 后快路径复活（≤1s 恢复＋probe-ok 在）");
  }

  cloud.close();
  await bridge.close();
  console.log(`\n========== DEV-205 cloud-probe 单测：${pass} 通过 / ${fail} 失败 ==========`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => { console.error("test 异常：", e); process.exit(1); });
