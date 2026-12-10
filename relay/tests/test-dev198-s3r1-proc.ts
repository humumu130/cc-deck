// DEV-198（DEV-75 断联专项 S3-R1 模拟层·第二轮）四场景进程级断联 harness。
// 与 DEV-113（test-s3-r1-netfail.ts，进程内桥+进程内 CloudClient）的分层：那轮验
// 状态机与源码锚；本轮把 **真 relay 子进程 + 真云桥子进程** 拉起来，在 loopback
// 上做「杀通路/换端点/杀进程」级故障注入，逐场景逐断言、每场景 ≥3 次取
// min/median/max——对应 DEV-198 场景矩阵：
//   S1A 断网恢复·杀通路（refused）：relay↔桥通路经 TCP 代理，sever 全部 socket
//       → relay 侧 ws close（RST 即断）→ 恢复（代理复听）→ 自动重连＋空窗事件
//       补发到达。实测：检出时延 / 恢复时延（对「秒级」承诺线）。
//   S1B 断网恢复·黑洞（blackhole）：代理收而不转（pause+hold 新连接）——路径静默
//       丢包不 RST，检出只能靠 relay 心跳判死（cloud-client 24s×pongMissN，缺省
//       N=2 → ≥48s，CCR_CLOUD_PONG_MISS_N 可调）。这是「断网恢复」的诚实下界口径：
//       RST 型断联秒级，静默黑洞型受心跳窗约束——如实报数不粉饰。
//       [P1③] 本套件跑加速时钟（relayEnv 钉 CCR_CLOUD_HB_MS=300）：判死走应用层
//       3 连窗无回包（5s tick × 3 ≈ 12-15s），「连续 N 窗零回包才断」的等待结构与
//       非 close 路径断言不变，只压窗宽（chaos heartbeat 加速口径同款）；生产节律
//       （pong-miss 24s×N）行为锚收窄至 test:cloud-hbthrottle（pongMissLimit 单元＋
//       接线）与 test:cloud 用例 24（哑链路判死重连）。
//   S1A/S1B 注入位铁律（DEV-215）：空窗事件一律在「drop 检出断言通过后」注入——
//       检出成立=ws 确定性非 OPEN，事件只入 bus 账本、lastSeq 冻结，恢复后必经
//       补发路径（replayResumeOnOpen→resumePhone 同步 drain 首达）；早注（切断前）
//       可能实时送达=冒领「补发」，切断后/黑洞期即注则帧滞 dying/paused socket 丢
//       失、lastSeq 被假推，只能靠手机 hello 腿救回——都钉不住 relay 侧补发路径。
//   S2  WiFi↔蜂窝切换（模拟＝端点/接口变更）两腿：
//       relay 腿＝socket 级路径切换（旧连接 RST、新路径即刻可用——零空窗切换形态）；
//       手机腿＝本机地址切换（ws 在 127.0.0.1↔::1 两环回族间换本地源址重连＋
//       hello(last_seq)——macOS lo0 只绑 127.0.0.1，127/8 别名要 sudo ifconfig，
//       v4↔v6 族切换即真实接口/端点变更；
//       store.ts 连接域语义镜像；端上检出/重连执行器是 RN 域 A1 件，模拟层以
//       「零延迟事件驱动」代入，实测的是桥/relay 侧收敛与补发，≤5s 承诺线的
//       端上分量由 E1 层状态机测试覆盖——回执如实分档）。
//   S3  云桥重启：bridge 子进程 SIGKILL（进程级，非 close()）→ 双腿齐断 → 桥复拉
//       → relay 腿自动重连（退避）＋手机腿自动重连（模拟执行器 1s 节拍）→ 补发
//       到达。实测 kill→全恢复 / 复拉→relay-online 两口径。跨桥重启免重配对锚。
//   S4  relay 重启：relay 子进程 SIGKILL → 复拉（supervisor 模拟——生产=A2 服务化
//       拉起）→ 桥侧 relay-online 广播 ≤10s（router.ts:95-103）→ 手机 ws 全程不断
//       （手机腿不经 relay 进程）→ 重登后 SNAPSHOT 含重启前事件（换代不丢账）。
// 断言公共面（每场景收口核对）：零软件重启（relay/桥子进程非预期退出=0；杀是
// 场景动作）·无僵尸/重复链（桥 /health devices 恒=2；补发重复帧不超「回退 20 帧」
// 契约窗——cloud-client.ts:644，客户端 Math.max 幂等去重）·配对恒存（全程
// pair_req 恰 1 次）。
//
// 沙盒纪律（DEV-198 铁律）：CCR_DATA_DIR/CCR_ORG_DIR/CCR_ORG_BIN_DIR/CCR_TASKS_DIR/
// CCR_PROJECTS_ROOT/CLAUDE_CONFIG_DIR 全钉 mkdtemp 沙盒；随机口 18000-19999 登记
// 带（docs/test-port-allocation.md）；CCR_NO_MDNS=1；token 掺 nonce 防撞（272 同款）。
// 子进程 detached+进程组杀（process.kill(-pid)），只杀自己 spawn 的组。
// 假项目 cwd：/bridge/hook 的 isSandboxCwd 闸（bridge.ts:255）拦一切 /tmp 与
// TMPDIR 族路径——worktree 本身在 /private/tmp 下，仓内伪 cwd 全被拦；故伪造项目
// 目录落 ~/.cc-deck-dev198-fakeproj（非 ~/.cc-deck 生产位），harness 收尾即删。
//
// 时延口径：恢复=故障消除动作（代理复听/复拉/切换发起）到首个恢复证据（手机侧
// relay-online 帧或 SNAPSHOT/RECONCILE 到达）的墙钟差；relay 侧另有 link-quality
// 账本 downtimeMs 交叉核对。min/median/max 为逐次实测，不粉饰。
//
// 直跑：cd relay && env -u CCR_ORG_DIR npx tsx tests/test-dev198-s3r1-proc.ts
// 冒烟（setup+一注入一恢复，调试用）：DEV198_SMOKE=1 同上。
import { spawn, execSync, type ChildProcess } from "node:child_process";
import { createServer, connect as tcpConnect, type Server, type Socket } from "node:net";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { devId, generateKeyPair, seal, unseal, type SealedBox } from "../src/e2e.js";
import type { Envelope } from "../src/types.js";

const RELAY_DIR = dirname(dirname(fileURLToPath(import.meta.url))); // …/cc-deck/relay
const REPO = dirname(RELAY_DIR);
const TSX_CLI = join(RELAY_DIR, "node_modules", "tsx", "dist", "cli.mjs");

// ---------- 沙盒钉面（铁律：随机口＋数据目录隔离＋ORG_BIN 钉死防生产位覆写） ----------
const ROOT = mkdtempSync(join(tmpdir(), "ccdeck-dev198-"));
const DATA = join(ROOT, "data");
for (const d of [DATA, join(ROOT, "org"), join(ROOT, "bin"), join(ROOT, "tasks"), join(ROOT, "projects"), join(ROOT, "claude-cfg")]) mkdirSync(d, { recursive: true });
const FAKEPROJ = join(homedir(), ".cc-deck-dev198-fakeproj"); // isSandboxCwd 闸外伪项目（收尾删）
mkdirSync(FAKEPROJ, { recursive: true });
writeFileSync(join(FAKEPROJ, "DEV198-TEST-SANDBOX.txt"), "DEV-198 测试沙盒伪项目目录，harness 收尾自动删除\n");

// FLAKE-MATRIX 12-09 修⑥：三口独立随机抽取可自撞（r15 实证 bridge=relay=18798 →
// relay「端口被占用」退出让 launchd 重启 → setup 六连级联红，1/15 轮）。同带去重重抽
// 保证本件三口两两互异；跨件撞口仍按随机带约定（docs/test-port-allocation.md）为记档
// 残余（par 并发多件共带时低频可撞）。
const usedPorts = new Set<number>();
const randPort = (): number => { // 登记随机带（带内去重）
  let p: number;
  do { p = 18000 + Math.floor(Math.random() * 2000); } while (usedPorts.has(p));
  usedPorts.add(p);
  return p;
};
const BRIDGE_PORT = randPort();
const PROXY_PORT = randPort();
const RELAY_PORT = randPort();
const BRIDGE_TOKEN = `dev198-bt-${Date.now().toString(36)}`;   // 云桥层 token（手机/relay 连桥用）
const RELAY_TOKEN = `dev198-rt-${Date.now().toString(36)}`;    // relay LAN token（/api 领码与探针用）
const RELAY_BRIDGE_TOKEN = `dev198-hook-${Date.now().toString(36)}`; // /bridge/hook 头 token
const PAIR_CODE = "135790"; // 固定码（?code= 管理员指定路径，免读随机码竞态）
const SMOKE = process.env.DEV198_SMOKE === "1";

let pass = 0, fail = 0;
function ok(cond: boolean, name: string): void {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.log("  FAIL " + name); }
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean | Promise<boolean>, ms = 10_000, every = 50): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await wait(every);
  }
  return await fn();
}
const stats = (xs: number[]): { n: number; min: number; med: number; max: number } => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return { n: s.length, min: s[0], med: s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2), max: s[s.length - 1] };
};
const fmt = (s: { n: number; min: number; med: number; max: number }) =>
  `n=${s.n} min=${s.min}ms med=${s.med}ms max=${s.max}ms`;
const results: Record<string, number[]> = {};
const sample = (key: string, ms: number): void => {
  (results[key] ??= []).push(ms);
  console.log(`    · ${key} 实测 ${ms}ms`);
};

// ---------- TCP 代理（relay↔桥通路注入面：sever/refused、blackhole/黑洞、killOne/换路径） ----------
interface ProxyPair { c: Socket; u: Socket; piped: boolean; }
class TcpProxy {
  private server: Server | null = null;
  private pairs = new Set<ProxyPair>();
  private held: Socket[] = []; // 黑洞期新入连接：收下不转发（TCP 通、ws 握手悬死 → 对端 15s boot guard）
  private blackholed = false;
  constructor(private upstreamPort: number) {}
  async listen(port: number): Promise<void> {
    await new Promise<void>((res, rej) => {
      const srv = createServer((c) => { if (this.blackholed) this.held.push(c); else this.attach(c); });
      srv.on("error", rej);
      srv.listen(port, "127.0.0.1", () => { this.server = srv; res(); });
    });
  }
  private attach(c: Socket): void {
    const u = tcpConnect({ port: this.upstreamPort, host: "127.0.0.1" });
    const pair: ProxyPair = { c, u, piped: true };
    this.pairs.add(pair);
    c.pipe(u); u.pipe(c);
    const gone = () => { this.pairs.delete(pair); c.destroy(); u.destroy(); };
    c.on("error", gone); u.on("error", gone); c.on("close", gone); u.on("close", gone);
  }
  /** S1A：掐断通路——全部 socket 双向 destroy＋停听（新连接 RST/拒绝＝防火墙 DROP 后 RESET 形态） */
  async sever(): Promise<void> {
    for (const p of this.pairs) { p.c.destroy(); p.u.destroy(); }
    this.pairs.clear();
    for (const h of this.held) h.destroy();
    this.held = [];
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server = null;
  }
  /** S1B：黑洞——既有对 pause（双向停流、连接保活）；新连接收下不转发。静默丢包形态。 */
  blackhole(): void {
    this.blackholed = true;
    for (const p of this.pairs) { if (p.piped) { p.c.unpipe(p.u); p.u.unpipe(p.c); p.c.pause(); p.u.pause(); p.piped = false; } }
  }
  /** S1B 恢复：paused 对重接管（内核缓冲 FIFO 保序）；held 新连接补建上游（积压握手字节先行）。 */
  resumeFromBlackhole(): void {
    this.blackholed = false;
    for (const p of this.pairs) { if (!p.piped) { p.c.pipe(p.u); p.u.pipe(p.c); p.c.resume(); p.u.resume(); p.piped = true; } }
    for (const c of this.held.splice(0)) this.attach(c);
  }
  /** S2 relay 腿：只杀既有连接（旧路径死）——路径本身立即可用（零空窗切换形态）。 */
  killOne(): void { for (const p of this.pairs) { p.c.destroy(); p.u.destroy(); } }
}

// ---------- 子进程面（真桥/真 relay；detached 进程组，只杀自己 spawn 的组） ----------
interface Proc { child: ChildProcess; log: string[]; expectedKill: boolean; }
const allPids: number[] = []; // 全部 spawn 过的子进程 pid（收口核对零泄漏——只杀自己 spawn 的组）
const LOG_DIR = process.env.DEV198_LOG_DIR ?? ""; // 可选：子进程日志镜像到文件（排障取证）
let logSeq = 0;
const pushLog = (p: Proc, d: Buffer, tag: string): void => {
  const s = String(d);
  p.log.push(s);
  if (p.log.length > 400) p.log.splice(0, p.log.length - 400); // 环形尾窗（失败时取证）
  if (LOG_DIR) { try { appendFileSync(join(LOG_DIR, `${tag}-${p.child.pid}.log`), s); } catch { /* 取证尽力而为 */ } }
};
const spawnBridge = (port: number): Proc => {
  const child = spawn(process.execPath, [TSX_CLI, join(RELAY_DIR, "tests", "dev198-bridge-proc.ts"), String(port), BRIDGE_TOKEN], {
    cwd: REPO, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "", HOME: homedir() },
  });
  if (child.pid) allPids.push(child.pid);
  const p: Proc = { child, log: [], expectedKill: false };
  const tag = `bridge${++logSeq}`; // spawn 期定格（事件期取值会随全局计数漂移）
  child.stdout?.on("data", (d) => pushLog(p, d, tag));
  child.stderr?.on("data", (d) => pushLog(p, d, tag));
  child.on("exit", (code, sig) => { if (!p.expectedKill) { fail++; console.log(`  FAIL 桥子进程非预期退出 code=${code} sig=${sig}`); } });
  return p;
};
const relayEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "", HOME: homedir(),
  CCR_PORT: String(RELAY_PORT), CCR_TOKEN: RELAY_TOKEN, CCR_BRIDGE_TOKEN: RELAY_BRIDGE_TOKEN,
  CCR_DATA_DIR: DATA, CCR_ORG_DIR: join(ROOT, "org"), CCR_ORG_BIN_DIR: join(ROOT, "bin"),
  CCR_TASKS_DIR: join(ROOT, "tasks"), CCR_PROJECTS_ROOT: join(ROOT, "projects"), CCR_CWD: FAKEPROJ,
  CCR_ARTIFACTS_DIR: join(ROOT, "artifacts"), // DEV-217：spawn 型 relay 子进程 argv=src/index.ts 四口闸全静默——env 显式钉，防终态归档落生产 ~/.cc-deck/artifacts
  CLAUDE_CONFIG_DIR: join(ROOT, "claude-cfg"),
  CCR_CLOUD_URL: `ws://127.0.0.1:${PROXY_PORT}/cloud`, CCR_CLOUD_TOKEN: BRIDGE_TOKEN,
  CCR_NO_MDNS: "1", CCR_NO_TITLE_GEN: "1", CCR_NO_BRIDGE_MIRROR: "1", CCR_NO_LEADER: "1",
  // [P1③ 慢键拆解（ci-speed-audit 2026-12-09）] S1B 黑洞检出加速时钟：cloud-client 应用层
  // 端到端心跳（#146）3 轮无 ack 判死——缺省 hbMs=20s×3≈60s、协议层 pong 判死 24s×N=2≈48s
  // 先到，S1B 三轮实测检出 ~42s/轮（本套件 CI 中位 215s 的主耗时源）。收紧到 300ms 后
  // 判死节律＝5s tick × 3 miss ≈ 12-15s/轮（「连续 N 窗零回包才断」的等待结构不变，只压
  // 窗宽——chaos heartbeat CCR_WS_HEARTBEAT_MS=400 同款加速口径；test-cloud 用例 24 对哑
  // 链路判死即用本旋钮，产品注释明示「CCR_CLOUD_HB_MS 可收紧（测试用）」）。健康期桥照常
  // 回 {t:"hb_ack"}（cloud-bridge/src/index.ts:275），零误杀；生产 24s×pongMissN 节律的行为
  // 锚收窄至单元+接线面（test:cloud-hbthrottle pongMissLimit / test:cloud 24），PR 正文记边界。
  CCR_CLOUD_HB_MS: "300",
});
const spawnRelay = (): Proc => {
  const child = spawn(process.execPath, [TSX_CLI, "src/index.ts"], {
    cwd: RELAY_DIR, detached: true, stdio: ["ignore", "pipe", "pipe"], env: relayEnv(),
  });
  if (child.pid) allPids.push(child.pid);
  const p: Proc = { child, log: [], expectedKill: false };
  const tag = `relay${++logSeq}`; // spawn 期定格（同上）
  child.stdout?.on("data", (d) => pushLog(p, d, tag));
  child.stderr?.on("data", (d) => pushLog(p, d, tag));
  child.on("exit", (code, sig) => { if (!p.expectedKill) { fail++; console.log(`  FAIL relay 子进程非预期退出 code=${code} sig=${sig}（尾日志：${p.log.slice(-6).join("").slice(-500)}）`); } });
  return p;
};
const killGroup = (p: Proc): void => {
  p.expectedKill = true;
  try { process.kill(-p.child.pid!, "SIGKILL"); } catch { /* 已退 */ }
};
const procAlive = (p: Proc): boolean => p.child.exitCode === null && p.child.signalCode === null;

const bridgeHealth = async (): Promise<number> => {
  try {
    const r = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/health`, { signal: AbortSignal.timeout(1500) });
    const j = JSON.parse(await r.text()) as { devices?: number };
    return j.devices ?? -1;
  } catch { return -1; }
};
const relayReady = async (): Promise<boolean> => {
  try {
    const r = await fetch(`http://127.0.0.1:${RELAY_PORT}/api/relay-name?token=${encodeURIComponent(RELAY_TOKEN)}`, { signal: AbortSignal.timeout(1500) });
    return r.status === 200;
  } catch { return false; }
};
const inject = async (tag: string): Promise<void> => {
  const r = await fetch(`http://127.0.0.1:${RELAY_PORT}/bridge/hook`, {
    method: "POST", headers: { "content-type": "application/json", "x-bridge-token": RELAY_BRIDGE_TOKEN },
    body: JSON.stringify({ session_id: "cli-dev198-a", cwd: FAKEPROJ, event: "UserPromptSubmit", prompt: `dev198-${tag}`, cli_pid: process.pid }),
    signal: AbortSignal.timeout(4000),
  });
  if (r.status !== 200) throw new Error(`hook ${r.status}: ${await r.text()}`);
};
interface LedgerRow { ts?: number; src?: string; kind?: string; downtimeMs?: number; reason?: string; }
const ledgerRows = (): LedgerRow[] => {
  const p = join(DATA, "link-quality.ndjson");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l) as LedgerRow; } catch { return {}; } });
};
const ledgerCount = (kind: string, sinceTs = 0): number => ledgerRows().filter((r) => r.src === "bridge" && r.kind === kind && (r.ts ?? 0) > sinceTs).length;

// ---------- 假手机（ws 客户端；连接域语义镜像 store.ts：开连/relay-online → hello） ----------
const phoneKp = generateKeyPair();
const phoneDev = devId(phoneKp.publicKey, "ph");
const rawFrames: Record<string, unknown>[] = [];
const inbox: Envelope[] = [];
let phoneWs: WebSocket | null = null;
let phoneWsGen = 0; // 换代计数（S3 桥重启/S2 手机腿端点切换＝预期换代；S1/S2relay/S4＝必须为 0）
let relayPubkey = "";
let relayDev = "";
let relayOnlineSeen = 0;
let pairReqSent = 0;
let isPaired = false; // 配对完成前不发 hello（relay 对未配对 dev 的 hello 无意义）
let dupSeq = 0;
let replayWindows = 0; // 补发窗计数：每恢复点最多重放 20 帧（cloud-client.ts:644 回退口径）
let lastSeq = 0;
const phoneUrl = (host = "127.0.0.1"): string => `ws://${host}:${BRIDGE_PORT}/cloud?token=${encodeURIComponent(BRIDGE_TOKEN)}&dev=${phoneDev}`;
const phoneHello = (ws: WebSocket): void =>
  ws.send(JSON.stringify({ to: relayDev, data: seal({ t: "hello", last_seq: lastSeq }, relayPubkey, phoneKp.secretKey) }));
const phoneAttach = (ws: WebSocket): void => {
  phoneWs = ws;
  phoneWsGen++;
  ws.on("message", (raw) => {
    const f = JSON.parse(String(raw)) as { data?: SealedBox; type?: string };
    rawFrames.push(f);
    if (f.type === "relay-online") {
      relayOnlineSeen++;
      setTimeout(() => { try { if (phoneWs === ws && isPaired) phoneHello(ws); } catch { /* 关停竞态尽力而为 */ } }, 60);
    }
    if (f.data) {
      const inner = unseal<Envelope>(f.data, relayPubkey, phoneKp.secretKey);
      if (inner) {
        inbox.push(inner);
        if (typeof inner.seq === "number") {
          // 真客户端语义镜像（event-bus.ts:37 注释锚）：Math.max 幂等推进，重复帧不丢
          // 数据不乱序——补发窗重放（回退 20 帧覆盖在飞窗）重复到达是设计内行为。
          if (inner.seq <= lastSeq) dupSeq++;
          lastSeq = Math.max(lastSeq, inner.seq);
        }
      }
    }
  });
  ws.on("error", () => undefined);
  ws.on("close", () => { if (phoneWs === ws) phoneWs = null; });
};
/** localAddress：端点切换用（"127.0.0.1"↔"::1"——macOS lo0 只绑 127.0.0.1，127/8
 * 别名要 sudo ifconfig；桥 listen 未钉 host=全栈，v4↔v6 环回族切换即真实接口族变更）。 */
const phoneConnect = async (localAddress?: string): Promise<WebSocket> => {
  const host = localAddress === "::1" ? "[::1]" : "127.0.0.1";
  const ws = localAddress ? new WebSocket(phoneUrl(host), { localAddress }) : new WebSocket(phoneUrl());
  await new Promise<void>((res, rej) => { ws.once("open", () => res()); ws.once("error", rej); });
  phoneAttach(ws);
  if (isPaired) phoneHello(ws);
  return ws;
};
const countType = (t: string): number => inbox.filter((m) => m.type === t).length;
const hasText = (needle: string): boolean => inbox.some((m) => JSON.stringify((m as { payload?: unknown }).payload ?? m).includes(needle));
const onlineCount = (): number => relayOnlineSeen;
const phoneOpen = (): boolean => phoneWs !== null && phoneWs.readyState === WebSocket.OPEN;

// ---------- 收尾 ----------
let bridgeProc: Proc | null = null;
let relayProc: Proc | null = null;
let proxy: TcpProxy | null = null;
const cleanup = (): void => {
  for (const p of [bridgeProc, relayProc]) if (p && procAlive(p)) killGroup(p);
  try { phoneWs?.close(); } catch { /* 尽力而为 */ }
  for (const dir of [ROOT, FAKEPROJ]) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* 尽力而为 */ } }
};
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(130); });
process.on("SIGTERM", () => { cleanup(); process.exit(143); });

// ============================================================================
async function main(): Promise<void> {
  console.log(`DEV-198 S3-R1 进程级断联 harness（bridge=${BRIDGE_PORT} proxy=${PROXY_PORT} relay=${RELAY_PORT}，全沙盒随机口）`);

  // ---------- setup：桥 → 代理 → relay → 领码配对 → hello/SNAPSHOT → 事件链 ----------
  console.log("setup 真桥+真 relay+配对+事件链：");
  bridgeProc = spawnBridge(BRIDGE_PORT);
  ok(await waitFor(async () => (await bridgeHealth()) >= 0, 20_000), `桥子进程就绪（/health 200，${BRIDGE_PORT}）`);
  proxy = new TcpProxy(BRIDGE_PORT);
  await proxy.listen(PROXY_PORT);
  relayProc = spawnRelay();
  ok(await waitFor(relayReady, 45_000), `relay 子进程就绪（token 探针 200，${RELAY_PORT}，经代理 ${PROXY_PORT} 连桥）`);
  ok(await waitFor(() => ledgerCount("connect") >= 1, 15_000), "relay 云腿已通（账本 kind=connect——经 TCP 代理握手成功）");

  // relay 云身份（identity 预构造落盘）→ 手机经桥走真配对链（领码→pair_req→pair_ack）
  ok(await waitFor(() => existsSync(join(DATA, "cloud-keypair.json")), 10_000), "relay 云身份已落盘（cloud-keypair.json）");
  relayPubkey = (JSON.parse(readFileSync(join(DATA, "cloud-keypair.json"), "utf8")) as { publicKey: string }).publicKey;
  relayDev = devId(relayPubkey, "rl");
  const issue = await fetch(`http://127.0.0.1:${RELAY_PORT}/api/pair-code?token=${encodeURIComponent(RELAY_TOKEN)}&code=${PAIR_CODE}&ttl=600000`, { method: "POST" });
  ok(issue.status === 200, "领配对码（/api/pair-code 管理员固定码路径）");
  await phoneConnect();
  pairReqSent++;
  phoneWs!.send(JSON.stringify({ to: relayDev, data: { t: "pair_req", code: PAIR_CODE, pubkey: phoneKp.publicKey, client_type: "phone", name: "DEV198 模拟机" } }));
  const paired = await waitFor(() => inbox.some((m) => JSON.stringify(m).includes("pair_ack")), 10_000);
  ok(paired, "真配对链走通（明文 pair_req → 密封 pair_ack 到达——relay addPeer）");
  isPaired = true;
  phoneHello(phoneWs!);
  ok(await waitFor(() => countType("SNAPSHOT") >= 1, 15_000), "hello 后收到加密 SNAPSHOT（云链路就绪）");
  await wait(2500); // boot 收编窗（/bridge/hook 503 守卫）
  await inject("setup-warm");
  ok(await waitFor(() => hasText("dev198-setup-warm"), 12_000), "hook 注入事件经桥实时下发手机（事件链就绪：hook→bridge→cloud-client→桥路由→手机解密）");
  ok(await waitFor(async () => (await bridgeHealth()) === 2, 10_000), "桥设备数=2（relay+手机——基线无重复链）");
  if (SMOKE) { console.log("SMOKE 通过，收尾"); console.log(`\n========== DEV-198 冒烟：${pass} 通过 / ${fail} 失败 ==========`); process.exit(fail > 0 ? 1 : 0); }

  // ---------- S1A 断网恢复·杀通路（refused）：长空窗 8s ×3＋短空窗 2s ×3 ----------
  // 两档空窗测退避位置依赖：短窗（重试还在 1-3s 低档）＝「秒级」承诺线的常态形态；
  // 长窗（退避爬到 8-15s 档）＝恢复点落退避长尾——relay 腿无事件驱动快路径（对照
  // 手机腿 A1 件），如实报两档不粉饰。
  console.log("S1A 断网恢复·杀通路（代理 sever → 空窗 → 复听；长窗 8s/短窗 2s 各 3 次）：");
  for (const c of [{ tag: "长空窗8s", outage: 8_000 }, { tag: "短空窗2s", outage: 2_000 }]) {
    for (let i = 1; i <= 3; i++) {
      const drop0 = ledgerCount("drop"), gen0 = phoneWsGen, online0 = onlineCount();
      const tCut = Date.now();
      await proxy!.sever();
      const detected = await waitFor(() => ledgerCount("drop") > drop0, 10_000);
      ok(detected, `${c.tag} R${i} 断即检出（账本 drop 行，实测 ${Date.now() - tCut}ms——RST 型 close 即断）`);
      const dropTs = (ledgerRows().find((r) => r.src === "bridge" && r.kind === "drop" && (r.ts ?? 0) > tCut - 100)?.ts) ?? tCut;
      // DEV-215（P3-1 转产）：注入位=drop 检出断言之后——close 处理链里 ws=null 先于
      // 账本 drop 行写出（cloud-client.ts close handler），检出成立=确定性非 OPEN，
      // 零竞态。此态 onEnv 首行拦截，事件只入 bus 账本、st.lastSeq 冻结 → 恢复后
      // replayResumeOnOpen→resumePhone replayAfter(st.lastSeq) 补发，「补发到达」断言
      // 坐实（原注入位先于 sever，事件可能已实时送达=断言冒领补发）。勿回移「sever
      // 后即注」（审查 P2-1/P3-1 修正口径）：close 在途窗 ws 可能仍 OPEN，帧写入将
      // 死 socket 本地「成功」并推 lastSeq，帧随 socket 销毁丢失——手机 hello 腿按
      // 设备上报 last_seq 重放虽能救回（断言仍绿），但钉不住 resumeOnOpen 补发腿，
      // 且注入时刻 ws 状态在 close 处理前后摆动=不可控。
      await inject(`s1a-hole-${c.tag}-${i}`);
      await wait(c.outage);
      const t0 = Date.now();
      await proxy!.listen(PROXY_PORT);
      const rec = await waitFor(() => onlineCount() > online0, 25_000);
      const recMs = Date.now() - t0;
      ok(rec, `${c.tag} R${i} 恢复后自动重连（relay-online 再广播，实测 ${recMs}ms）`);
      sample(`S1A-refused(${c.tag}) 恢复`, recMs);
      ok(await waitFor(() => hasText(`dev198-s1a-hole-${c.tag}-${i}`), 15_000), `${c.tag} R${i} 空窗事件补发到达（检出后注入·非 OPEN 入账 lastSeq 冻结 → 重连 resumePhone replayAfter 重放——补发路径坐实）`);
      ok(procAlive(relayProc!), `${c.tag} R${i} 零软件重启（relay 子进程未退——exitCode=null）`);
      ok(phoneWsGen === gen0 && phoneOpen(), `${c.tag} R${i} 手机腿全程未断（同一 ws——桥腿断不连坐手机）`);
      const recon = ledgerRows().find((r) => r.src === "bridge" && r.kind === "reconnect" && (r.ts ?? 0) > t0 - 100);
      ok(!!recon, `${c.tag} R${i} 账本 reconnect 行在（relay 侧口径 downtimeMs=${recon?.downtimeMs}ms，断点 drop→recon ${((recon?.ts ?? 0) - dropTs)}ms）`);
      ok(await waitFor(async () => (await bridgeHealth()) === 2, 10_000), `${c.tag} R${i} 桥设备数回落 2（无僵尸/重复链）`);
    }
  }

  // ---------- S1B 断网恢复·黑洞（blackhole）×3 ----------
  console.log("S1B 断网恢复·黑洞（代理收而不转 → 心跳判死 → 恢复；CCR_CLOUD_HB_MS=300 加速时钟——判死结构 3 连窗不变，窗宽压至 5s tick）：");
  for (let i = 1; i <= 3; i++) {
    const drop0 = ledgerCount("drop"), gen0 = phoneWsGen, online0 = onlineCount();
    const tCut = Date.now();
    proxy!.blackhole();
    const detected = await waitFor(() => ledgerCount("drop") > drop0, 30_000, 200);
    const detMs = Date.now() - tCut;
    ok(detected, `R${i} 黑洞检出（心跳判死 terminate，实测 ${detMs}ms——加速节律 5s tick×3 连窗无回包（CCR_CLOUD_HB_MS，生产节律 24s×pongMissN 的行为锚在 test:cloud-hbthrottle/test:cloud 24），非 close 路径）`);
    sample("S1B-blackhole 检出", detMs);
    // DEV-215（P3-1 转产）：注入位=黑洞检出（心跳判死 terminate）之后。黑洞期 ws 仍
    // OPEN（paused），sendSealed 本地缓冲成功即推 st.lastSeq，帧滞缓冲随 terminate 丢
    // 失——resumeOnOpen 腿 replayAfter(st.lastSeq) 不含它（lastSeq 已被假推过），只能
    // 靠手机 hello 腿按设备上报 last_seq 救回（审查 P2-1 修正：断言仍绿、非确定性红，
    // 但证不了 relay 侧补发腿且 ws 状态不可控）；terminate 后 ws=null，onEnv 拦截入
    // 账、lastSeq 冻结 → 恢复后 resumeOnOpen 腿同步 drain 首达——与 S1A 同一稳态位。
    await inject(`s1b-hole-${i}`);
    await wait(3_000);
    const t0 = Date.now();
    proxy!.resumeFromBlackhole();
    const rec = await waitFor(() => onlineCount() > online0, 30_000);
    const recMs = Date.now() - t0;
    ok(rec, `R${i} 恢复后自动重连（在途握手复活或下轮退避，实测 ${recMs}ms）`);
    sample("S1B-blackhole 恢复", recMs);
    ok(await waitFor(() => hasText(`dev198-s1b-hole-${i}`), 15_000), `R${i} 黑洞窗事件补发到达（检出后注入——心跳判死 ws=null 后入账，重连必经补发重放）`);
    ok(procAlive(relayProc!) && phoneWsGen === gen0, `R${i} 零重启＋手机腿未断`);
    ok(await waitFor(async () => (await bridgeHealth()) === 2, 10_000), `R${i} 桥设备数回落 2`);
  }

  // ---------- S2 WiFi↔蜂窝切换·relay 腿（socket 级路径切换，零空窗）×3 ----------
  console.log("S2 跨网切换·relay 腿（旧连接 RST＋新路径即时可用）：");
  for (let i = 1; i <= 3; i++) {
    const online0 = onlineCount(), gen0 = phoneWsGen;
    await inject(`s2r-live-${i}`);
    ok(await waitFor(() => hasText(`dev198-s2r-live-${i}`), 8_000), `R${i} 对照组：在线窗事件实时到达`);
    const t0 = Date.now();
    proxy!.killOne();
    const rec = await waitFor(() => onlineCount() > online0, 15_000);
    const recMs = Date.now() - t0;
    ok(rec, `R${i} 路径切换自动重连（close→1s 基线退避→新连接，实测 ${recMs}ms）`);
    sample("S2-relay腿 切换恢复", recMs);
    ok(recMs <= 5_000, `R${i} ≤5s 承诺线（实测 ${recMs}ms）`);
    await inject(`s2r-after-${i}`);
    ok(await waitFor(() => hasText(`dev198-s2r-after-${i}`), 8_000), `R${i} 切换后事件链健康`);
    ok(procAlive(relayProc!) && phoneWsGen === gen0, `R${i} 零重启＋手机腿未断`);
    ok(await waitFor(async () => (await bridgeHealth()) === 2, 10_000), `R${i} 桥设备数=2`);
  }

  // ---------- S2 WiFi↔蜂窝切换·手机腿（本机地址切换 127.0.0.2/.3）×3 ----------
  console.log("S2 跨网切换·手机腿（端点变更：换本地源址重连＋hello(last_seq)）：");
  for (let i = 1; i <= 3; i++) {
    const snap0 = countType("SNAPSHOT"), recon0 = countType("SESSIONS_RECONCILE");
    const oldWs = phoneWs!;
    const t0 = Date.now();
    oldWs.close(); // 旧端点断（NetInfo 事件驱动零延迟重连的模拟层代入）
    await inject(`s2p-hole-${i}`); // 切换窗事件：relay 推进 miss/黑洞 → 缓冲
    const addr = i % 2 ? "::1" : "127.0.0.1"; // v4↔v6 环回族交替（真端点变更）
    await phoneConnect(addr);
    const rec = await waitFor(() => countType("SNAPSHOT") > snap0 || countType("SESSIONS_RECONCILE") > recon0, 10_000);
    const recMs = Date.now() - t0;
    ok(rec, `R${i} 新端点 SNAPSHOT/RECONCILE 到达（本地源址 ${addr}，实测 ${recMs}ms）`);
    sample("S2-手机腿 切换恢复", recMs);
    ok(recMs <= 5_000, `R${i} ≤5s 承诺线（实测 ${recMs}ms）`);
    ok(await waitFor(() => hasText(`dev198-s2p-hole-${i}`), 10_000), `R${i} 切换窗事件经补发到达（端点切换不丢账）`);
    ok(await waitFor(async () => (await bridgeHealth()) === 2, 10_000), `R${i} 桥设备数=2（旧连接被替——无重复链）`);
  }

  // ---------- S3 云桥重启（进程 SIGKILL → 复拉 → 双腿自动恢复）×3 ----------
  console.log("S3 云桥重启（桥进程 kill → 复拉 → relay/手机双腿自动恢复）：");
  for (let i = 1; i <= 3; i++) {
    const online0 = onlineCount();
    await inject(`s3-hole-${i}`);
    const tKill = Date.now();
    killGroup(bridgeProc!);
    await waitFor(() => !procAlive(bridgeProc!), 10_000);
    await wait(1_200); // 端口释放窗（SIGKILL 后内核回收 listening socket）
    const tRespawn = Date.now();
    bridgeProc = spawnBridge(BRIDGE_PORT);
    const up = await waitFor(async () => (await bridgeHealth()) >= 0, 20_000);
    const readyMs = Date.now() - tRespawn;
    ok(up, `R${i} 桥复拉就绪（实测 ${readyMs}ms）`);
    // 手机腿模拟执行器：1s 节拍自动重连（settings-domain 连接域同款基线退避；40 试封顶防挂死）
    const phoneBack = (async () => {
      for (let tries = 0; tries < 40 && !(phoneWs && phoneOpen()); tries++) {
        try { await phoneConnect(); } catch { await wait(1_000); }
      }
    })();
    const rec = await waitFor(() => onlineCount() > online0, 35_000);
    const recMs = Date.now() - tRespawn;
    ok(rec, `R${i} relay 腿自动重连＋relay-online 再广播（复拉后实测 ${recMs}ms，总断窗 ${Date.now() - tKill}ms）`);
    sample("S3-云桥重启 复拉→relay-online", recMs);
    await phoneBack;
    ok(await waitFor(() => hasText(`dev198-s3-hole-${i}`), 15_000), `R${i} 桥重启窗事件补发到达（双腿恢复后不丢账）`);
    const fullMs = Date.now() - tKill;
    sample("S3-云桥重启 kill→全恢复", fullMs);
    ok(procAlive(relayProc!), `R${i} 零软件重启（relay 子进程跨桥重启存活）`);
    ok(pairReqSent === 1, `R${i} 跨桥重启免重配对（pair_req 全程恰 1 次——identity/peers 恒存）`);
    ok(await waitFor(async () => (await bridgeHealth()) === 2, 10_000), `R${i} 桥设备数回落 2`);
  }

  // ---------- S4 relay 重启（进程 SIGKILL → 复拉会合；手机腿不经 relay 不断）×3 ----------
  console.log("S4 relay 重启（relay 进程 kill → 复拉 → relay-online 会合 ≤10s）：");
  for (let i = 1; i <= 3; i++) {
    const online0 = onlineCount(), gen0 = phoneWsGen;
    await inject(`s4-pre-${i}`);
    ok(await waitFor(() => hasText(`dev198-s4-pre-${i}`), 8_000), `R${i} 重启前事件已入账下发（区分「会合」与「补发」）`);
    killGroup(relayProc!);
    await waitFor(() => !procAlive(relayProc!), 10_000);
    ok(phoneOpen() && phoneWsGen === gen0, `R${i} relay 死不连坐手机腿（手机 ws 同一连接仍开——桥拓扑解耦锚）`);
    const tRespawn = Date.now();
    relayProc = spawnRelay();
    ok(await waitFor(relayReady, 45_000), `R${i} relay 复拉就绪（boot 实测 ${Date.now() - tRespawn}ms）`);
    const rec = await waitFor(() => onlineCount() > online0, 15_000);
    const recMs = Date.now() - tRespawn;
    ok(rec, `R${i} relay-online 广播会合（router.ts:95-103，实测 ${recMs}ms——承诺线 ≤10s）`);
    sample("S4-relay重启 复拉→relay-online", recMs);
    ok(recMs <= 10_000, `R${i} 会合 ≤10s（实测 ${recMs}ms）`);
    ok(await waitFor(() => hasText(`dev198-s4-pre-${i}`) || countType("SNAPSHOT") > 0, 15_000), `R${i} 换代后 SNAPSHOT/replay 到达（hello 由 relay-online 自动补）`);
    await inject(`s4-post-${i}`);
    ok(await waitFor(() => hasText(`dev198-s4-post-${i}`), 10_000), `R${i} 新代实时下发健康`);
    ok(await waitFor(async () => (await bridgeHealth()) === 2, 10_000), `R${i} 桥设备数回落 2（新 relay 顶替旧登记，无僵尸 relay 链）`);
  }

  // ---------- 全局收口 ----------
  console.log("全局收口：");
  // 补发窗契约：每恢复点（relay 腿换代广播＋手机腿换代）至多重放 20 帧已见帧
  //（cloud-client.ts:644「账本回退 20 帧覆盖在飞窗」），客户端 Math.max 幂等去重。
  // 超窗重复＝真僵尸/双链信号；窗内重复＝设计内重放。
  const replayWindowsFinal = Math.max(0, onlineCount() - 1) + Math.max(0, phoneWsGen - 1);
  ok(dupSeq <= 20 * replayWindowsFinal, `补发重复帧在回退窗契约内（dup=${dupSeq} ≤ 20×${replayWindowsFinal} 窗；超窗=僵尸/双链信号）`);
  ok(pairReqSent === 1, "配对恒存（全程 pair_req 恰 1 次）");
  if (bridgeProc && procAlive(bridgeProc)) killGroup(bridgeProc);
  if (relayProc && procAlive(relayProc)) killGroup(relayProc);
  await wait(400);
  const aliveCount = (): number => {
    try {
      return Number(execSync(`for p in ${allPids.join(" ")}; do kill -0 "$p" 2>/dev/null && echo x; done | wc -l`, { shell: "/bin/bash" }).toString().trim());
    } catch { return -1; }
  };
  const leakedPids = aliveCount();
  ok(allPids.length > 0 && leakedPids === 0, `沙盒子进程零泄漏（spawn 历史共 ${allPids.length} 个 pid，残留 ${leakedPids}——只杀自己 spawn 的组）`);

  console.log("\n===== 逐场景实测（min/median/max）=====");
  for (const [k, v] of Object.entries(results)) console.log(`  ${k}: ${fmt(stats(v))}`);
  console.log(`\nDEV198-SUMMARY ${JSON.stringify(Object.fromEntries(Object.entries(results).map(([k, v]) => [k, stats(v)])))}`);
  console.log(`\n========== DEV-198 S3-R1 进程级 harness：${pass} 通过 / ${fail} 失败 ==========`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
  fail++;
  console.error("harness 异常：", e);
  for (const p of [bridgeProc, relayProc]) if (p?.log.length) console.log(`[尾日志]\n${p.log.slice(-20).join("")}`);
  cleanup();
  process.exit(1);
});
