// DEV-218（DEV-75 断联专项 S3-R2 真机轮）relay 腿真机形态 harness。
// 与 R1（test-dev198-s3r1-proc.ts：tsx 源码 + 测试插桩 + TCP 代理注入）的增量：
//   被测对象 = **生产工件 bundle**（rebuild-bundle.mjs 同参构建，与换包进
//   /Applications/CC Deck Nova.app 的文件逐字节同 SHA）——不是源码 tsx 直跑；
//   真进程 / 真内核 TCP / 真定时器（probe 缺省 1s 档、退避 1→15s 封顶、唤醒闸、
//   link-quality 账本），生产同款 env 形态（CCR_* 全钉 mkdtemp 沙盒）。
//   边缘 = 本机受控 edge（CF edge 替身）：healthy（ws 全通）/ severed（ECONNREFUSED
//   = S1A 断网形态）/ falsePositive（TCP 收下 + HTTP 502 拒 upgrade = CF edge 通、
//   源站死形态）。生产真 CF edge 无法在本机无 root 制造 refused/502 窗（anycast
//   恒收 TCP），此为 R2 可达的最近形态——生产实例本身由换包 + 复连验证覆盖。
//
// 场景（DEV-211 放行判据 2/3 的对应面）：
//   S1A ×3：sever 8s → 复听 → 测恢复（复听→账本 reconnect 行 ts）＋账本 downtimeMs
//           同口径＋日志机制证据（probe ok / reconnecting early / connected）。
//   FP：502 窗 40s → 观察尝试节奏（退避档而非 ~1s/轮；reconnecting early 不逐拍）
//       → 翻 healthy → ≤1 档内回快路径。
//   S1A #4（FP 后复验快路径仍在）。
//
// 断言口径：恢复 ≤5000ms（机制可为 probe 快路径或恰好到拍的退避尝试——R1 实测同款
// 415ms 无 probe 轮；快路径在编以 ≥2/4 跑见 reconnecting early 断言）；FP 窗尝试间隔
// min ≥ 900ms（风暴形态 ~1000ms 逐拍、修前实测 14 次/14s——闸生效时间隔 ≈ 退避档
// 1/2/4/8/15s）；FP 恢复 ≤16000ms（≤1 档封顶 15s + 余量）；无风暴以 10s 滑窗 drop
// 密度 ≤5 断言（账本 drop 行=失败尝试逐行记账，密度才是节奏判据）。
//
// 直跑：node tests/dev218-r2-realform.mjs <bundle路径>（缺省取 ../relay-dev218.mjs）
// 沙盒纪律照 R1：随机口 18000-19999；CCR_DATA_DIR/ORG/BIN/TASKS/PROJECTS_ROOT/
// CLAUDE_CONFIG_DIR/CCR_ARTIFACTS_DIR（DEV-224 补钉）全钉 mkdtemp；
// CCR_RELAY_ENV_FILE 钉不存在路径防生产灰度键泄入；
// 伪项目 cwd 落 ~/.cc-deck-dev218-fakeproj（isSandboxCwd 闸拦 /tmp 族）；收尾全清。
import { spawn } from "node:child_process";
import { createServer as tcpCreateServer, connect as tcpConnect } from "node:net";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const RELAY_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const REPO = dirname(RELAY_DIR);
const BUNDLE = process.argv[2] ?? join(REPO, "relay-dev218.mjs");
const EVID = join(REPO, "dev218-evidence");
mkdirSync(EVID, { recursive: true });

const ROOT = mkdtempSync(join(tmpdir(), "ccdeck-dev218-"));
const DATA = join(ROOT, "data");
for (const d of [DATA, join(ROOT, "org"), join(ROOT, "bin"), join(ROOT, "tasks"), join(ROOT, "projects"), join(ROOT, "claude-cfg"), join(ROOT, "artifacts")]) mkdirSync(d, { recursive: true });
const FAKEPROJ = join(homedir(), ".cc-deck-dev218-fakeproj");
mkdirSync(FAKEPROJ, { recursive: true });
writeFileSync(join(FAKEPROJ, "DEV218-TEST-SANDBOX.txt"), "DEV-218 测试沙盒伪项目目录，harness 收尾自动删除\n");

const randPort = () => 18000 + Math.floor(Math.random() * 2000);
const EDGE_PORT = randPort();
const RELAY_PORT = randPort();
const RELAY_TOKEN = `dev218-rt-${Date.now().toString(36)}`;
const RELAY_BRIDGE_TOKEN = `dev218-hook-${Date.now().toString(36)}`;
const CLOUD_TOKEN = `dev218-bt-${Date.now().toString(36)}`;

const T0 = Date.now();
const now = () => Date.now();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (line) => console.log(`[${Math.round(now() - T0)}ms] ${line}`);
let pass = 0, fail = 0;
const ok = (cond, name) => { if (cond) { pass++; log(`  ok ${name}`); } else { fail++; log(`  FAIL ${name}`); } };

// ---------- 带时间戳的实例日志（机制证据：probe/reconnecting early/connected/disconnected） ----------
const relayLog = [];
const LOG_PATH = join(EVID, "dev218-relay-instance.log");
const pushLine = (s) => {
  const ts = now();
  for (const ln of s.split("\n")) {
    if (!ln.trim()) continue;
    relayLog.push({ at: ts, line: ln });
    try { appendFileSync(LOG_PATH, `${new Date(ts).toISOString()} ${ln}\n`); } catch { /* 取证尽力而为 */ }
  }
};

// ---------- edge（CF edge 替身）三态 ----------
class Edge {
  constructor(port) { this.port = port; this.wss = null; this.raw = null; this.socks = new Set(); this.fpRequests = 0; }
  async healthy() {
    await new Promise((res, rej) => {
      this.wss = new WebSocketServer({ host: "127.0.0.1", port: this.port }, res);
      this.wss.on("error", rej);
    });
    this.wss.on("connection", (ws, req) => {
      const sock = req.socket;
      this.socks.add(sock);
      sock.on("close", () => this.socks.delete(sock));
      ws.on("message", () => { try { ws.send(JSON.stringify({ t: "hb_ack" })); } catch { /* 已关 */ } });
      ws.on("error", () => undefined);
    });
  }
  async falsePositive() {
    // TCP 收下（probe 恒 ok）+ HTTP 502 拒 upgrade（ws 毫秒级速败）＝CF edge 通、源站死
    await new Promise((res, rej) => {
      this.raw = tcpCreateServer((c) => {
        c.on("error", () => undefined);
        c.on("data", () => {
          this.fpRequests++;
          try { c.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); } catch { /* 已关 */ }
          c.destroy();
        });
      });
      this.raw.on("error", rej);
      this.raw.listen(this.port, "127.0.0.1", res);
    });
  }
  async close() {
    const closing = [];
    if (this.wss) { closing.push(new Promise((r) => this.wss.close(() => r()))); for (const c of this.wss.clients) try { c.terminate(); } catch { /* 已关 */ } this.wss = null; }
    if (this.raw) { closing.push(new Promise((r) => this.raw.close(() => r()))); this.raw = null; }
    for (const s of this.socks) try { s.destroy(); } catch { /* 已关 */ }
    this.socks.clear();
    await Promise.allSettled(closing);
  }
}

// ---------- 账本 ----------
const ledger = () => {
  try {
    return readFileSync(join(DATA, "link-quality.ndjson"), "utf-8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  } catch { return []; }
};
const lastRow = (kind, afterTs) => [...ledger()].reverse().find((r) => r.kind === kind && r.ts > afterTs);

// ---------- relay 实例（生产工件 bundle + 生产 env 形态） ----------
const SBX = join(ROOT, "sbx");
mkdirSync(join(SBX, "node_modules"), { recursive: true });
// externals 运行时闭包随包携带（镜像 app 位布局：bundle 同目录 node_modules）。
// E1 v13 形态：better-sqlite3 单包闭包（lib+package.json+prebuilds 随包本体），
// v11 时代的 bindings/file-uri-to-path 已出闭包
for (const m of ["better-sqlite3"]) {
  await import("node:fs").then((fs) => fs.cpSync(join(RELAY_DIR, "node_modules", m), join(SBX, "node_modules", m), { recursive: true }));
}
const bundleInSbx = join(SBX, "relay.mjs");
await import("node:fs").then((fs) => fs.copyFileSync(BUNDLE, bundleInSbx));

const relayEnv = {
  PATH: process.env.PATH ?? "", HOME: homedir(),
  CCR_PORT: String(RELAY_PORT), CCR_TOKEN: RELAY_TOKEN, CCR_BRIDGE_TOKEN: RELAY_BRIDGE_TOKEN,
  CCR_DATA_DIR: DATA, CCR_ORG_DIR: join(ROOT, "org"), CCR_ORG_BIN_DIR: join(ROOT, "bin"),
  CCR_TASKS_DIR: join(ROOT, "tasks"), CCR_PROJECTS_ROOT: join(ROOT, "projects"), CCR_CWD: FAKEPROJ,
  CCR_ARTIFACTS_DIR: join(ROOT, "artifacts"), // DEV-224（223 test-cbs 同型补钉，审查 P3-2 漏网）：argv=bundle 非 test-* 四口闸全静默＋HOME 取 homedir() 真家——不钉则 artifacts 缺省落生产 ~/.cc-deck/artifacts（当前云桥重连场景不触 artifacts 写路径，钉为防漂移）
  CLAUDE_CONFIG_DIR: join(ROOT, "claude-cfg"),
  CCR_CLOUD_URL: `ws://127.0.0.1:${EDGE_PORT}/cloud`, CCR_CLOUD_TOKEN: CLOUD_TOKEN,
  CCR_NO_MDNS: "1", CCR_NO_TITLE_GEN: "1", CCR_NO_BRIDGE_MIRROR: "1", CCR_NO_LEADER: "1",
  CCR_RELAY_ENV_FILE: join(ROOT, "no-relay-env.json"), // 钉不存在路径：生产灰度 env 文件零泄入
  CCR_PARENT_PID: String(process.pid),
};
const child = spawn(process.execPath, [bundleInSbx], {
  cwd: SBX, detached: true, stdio: ["ignore", "pipe", "pipe"], env: relayEnv,
});
child.stdout.on("data", (d) => pushLine(String(d)));
child.stderr.on("data", (d) => pushLine(String(d)));
child.on("exit", (code, sig) => { if (!exiting) { fail++; log(`  FAIL relay 实例非预期退出 code=${code} sig=${sig}（尾日志：${relayLog.slice(-6).map((e) => e.line).join(" | ").slice(-400)}）`); } });
let exiting = false;

// 日志事件等待器（机制证据锚：等到含子串的首条新日志行）
const waitLog = async (sub, afterIdx, ms) => {
  const end = now() + ms;
  while (now() < end) {
    const i = relayLog.findIndex((e, idx) => idx >= afterIdx && e.line.includes(sub));
    if (i >= 0) return i;
    await wait(50);
  }
  return -1;
};

// ---------- 结果 ----------
const R = { s1a: [], fp: {}, meta: { bundle: BUNDLE, edgePort: EDGE_PORT, relayPort: RELAY_PORT, node: process.version } };

try {
  const edge = new Edge(EDGE_PORT);
  await edge.healthy();
  log(`edge healthy :${EDGE_PORT}；relay 实例 spawn pid=${child.pid}（生产工件 ${BUNDLE}）`);

  // —— 就绪：bridge connected（真实 ws open）＋账本首 connect 行 ——
  const bootIdx = relayLog.length;
  const readyLog = await waitLog("bridge connected", bootIdx, 30_000);
  ok(readyLog >= 0, "实例 boot 并连上 healthy edge（bridge connected）");
  let row;
  const tReady = now();
  while (now() - tReady < 10_000 && !(row = lastRow("connect", 0))) await wait(100);
  ok(!!row, `账本 connect 行在场（downtimeMs=${row?.downtimeMs}）`);
  await wait(5_000); // 稳定窗（心跳首轮 hb/hb_ack 完成）

  // ---------- S1A：长空窗断联→恢复 ×3 ----------
  const s1a = async (n, extraNote) => {
    const preIdx = relayLog.length;
    const tSever = now();
    await edge.close(); // 既有连接 RST + 停听（新连接 ECONNREFUSED）
    const t8 = tSever + 8_000;
    while (now() < t8) await wait(200);
    const tRecover = now(); // 恢复点：复听前一刻
    await edge.healthy();
    const endProbe = now() + 15_000;
    let rec = null;
    while (now() < endProbe && !(rec = lastRow("reconnect", tRecover))) await wait(50);
    const drops = ledger().filter((r) => r.kind === "drop" && r.ts >= tSever && r.ts <= (rec?.ts ?? now()));
    const recoveryMs = rec ? rec.ts - tRecover : null;
    const detectMs = drops.length ? drops[0].ts - tSever : null;
    const win = relayLog.slice(preIdx).filter((e) => /bridge (dis)?connected|probe ok|reconnecting early/.test(e.line));
    const hasEarly = win.some((e) => e.line.includes("reconnecting early"));
    R.s1a.push({ run: n, note: extraNote ?? "", severAt: tSever, recoverAt: tRecover, detectMs, recoveryMs, downtimeMs: rec?.downtimeMs ?? null, dropReason: drops[0]?.reason, hasEarly, evidence: win.map((e) => `${e.at - tRecover >= 0 ? "+" : ""}${Math.round((e.at - tRecover) / 100) / 10}s ${e.line.slice(0, 110)}`) });
    log(`S1A#${n}${extraNote ? `（${extraNote}）` : ""} 检出=${detectMs}ms 恢复=${recoveryMs}ms downtimeMs=${rec?.downtimeMs}ms 机制=${hasEarly ? "probe 快路径" : "退避拍对齐（无 probe 唤醒）"}`);
    ok(rec !== null, `S1A#${n} 恢复账本行在场`);
    ok(recoveryMs !== null && recoveryMs <= 5_000, `S1A#${n} 恢复 ≤5s（实测 ${recoveryMs}ms）`);
    // 机制证据逐跑记录、跨跑断言：恢复可由 probe 快路径或恰好到拍的退避尝试交付
    //（R1 实测同款：415ms 轮无 probe 日志），≥2/4 跑见到 reconnecting early 即证快路径在编。
    await wait(6_000); // 跑间稳定窗
  };
  await s1a(1);
  await s1a(2);
  await s1a(3);
  const earlyRuns = R.s1a.filter((s) => s.hasEarly).length;
  ok(earlyRuns >= 2, `S1A 机制证据：≥2/4 跑见 reconnecting early（实测 ${earlyRuns}/4）`);

  // ---------- FP：CF edge 通、源站死（TCP ok + 502）——唤醒闸节奏观察 ----------
  {
    const preIdx = relayLog.length;
    const tFp = now();
    await edge.close();
    await edge.falsePositive();
    const FP_WINDOW = 40_000;
    while (now() - tFp < FP_WINDOW) await wait(200);
    const tHeal = now();
    await edge.close();
    await edge.healthy();
    const endHeal = now() + 20_000;
    let rec = null;
    while (now() < endHeal && !(rec = lastRow("reconnect", tHeal))) await wait(50);
    const healMs = rec ? rec.ts - tHeal : null;

    // 尝试节奏：502 服务器收到的 upgrade 请求数 + 时刻（edge.fpRequests 快照不便逐个计时，
    // 以 relay 日志 close/disconnected + reconnecting early 时间戳重建尝试序列）
    const win = relayLog.slice(preIdx).filter((e) => e.line.includes("reconnecting early") || e.line.includes("bridge disconnected"));
    const attempts = win.filter((e) => e.line.includes("reconnecting early")).map((e) => e.at - tFp);
    const gaps = attempts.slice(1).map((a, i) => a - attempts[i]);
    const fpReqSnapshot = edge.fpRequests;
    R.fp = { fpAt: tFp, healAt: tHeal, windowMs: FP_WINDOW, earlyAttemptsAtMs: attempts, gaps, edge502Requests: fpReqSnapshot, healMs, evidence: win.map((e) => `+${Math.round((e.at - tFp) / 100) / 10}s ${e.line.slice(0, 110)}`) };
    log(`FP 窗 ${FP_WINDOW}ms：early 尝试 ${attempts.length} 次（间隔 ${JSON.stringify(gaps)}）、edge 502 请求数 ${fpReqSnapshot}；翻 healthy 后恢复=${healMs}ms`);
    ok(attempts.length >= 2, `FP 窗内 probe 唤醒尝试 ≥2 次（实测 ${attempts.length}）`);
    ok(gaps.length === 0 || Math.min(...gaps) >= 900, `FP 尝试间隔 min ≥900ms（退避档节奏，非 ~1s/轮风暴；实测 gaps=${JSON.stringify(gaps)}）`);
    ok(healMs !== null && healMs <= 16_000, `FP 真恢复 ≤1 档内回快路径（实测 ${healMs}ms ≤15s 档+余量）`);
    await wait(6_000);
  }

  // ---------- S1A #4：FP 后快路径仍在 ----------
  await s1a(4, "FP 后复验");

  // ---------- 风暴核对：全程账本行数与 10s 滑窗 drop 密度 ----------
  {
    const rows = ledger();
    const byKind = {};
    for (const r of rows) byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
    let maxDrops10s = 0;
    const drops = rows.filter((r) => r.kind === "drop").map((r) => r.ts).sort((a, b) => a - b);
    for (let i = 0; i < drops.length; i++) maxDrops10s = Math.max(maxDrops10s, drops.filter((t) => t >= drops[i] && t < drops[i] + 10_000).length);
    R.ledger = { total: rows.length, byKind, maxDropsPer10s: maxDrops10s };
    log(`账本：${JSON.stringify(byKind)}，10s 滑窗最大 drop 密度=${maxDrops10s}`);
    // 账本 drop 行=每次失败尝试各记一行（never-opened 尝试无 connectedMs）：计数=退避
    // 节奏的函数（8s 窗内 1+2+4s 档 ≈3-4 行、FP 40s 窗 ≈7 行），非风暴判据看密度：
    // 修前假阳风暴形态 ~14 次/14s（≈10 行/10s）；退避档节奏 10s 窗 ≤5 行且封顶后 1 行/15s。
    ok(maxDrops10s <= 5, `10s 滑窗 drop 密度 ≤5（退避档节奏；风暴形态 ~10/10s。实测 ${maxDrops10s}）`);
    ok((byKind.reconnect ?? 0) === 5 && (byKind.connect ?? 0) === 6, `恢复事件恰 5（S1A×4+FP）＋connect 恰 6（boot+5）：实测 reconnect=${byKind.reconnect} connect=${byKind.connect}`);
  }

  R.verdict = fail === 0 ? "PASS" : "FAIL";
} finally {
  exiting = true;
  try { process.kill(-child.pid, "SIGKILL"); } catch { /* 已退 */ }
  await wait(300);
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
  try { rmSync(FAKEPROJ, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
}

writeFileSync(join(EVID, "dev218-r2-results.json"), JSON.stringify(R, null, 2));
log(`—— 结果：pass=${pass} fail=${fail} → ${R.verdict ?? "FAIL"}；证据 ${EVID}/（results.json + 实例日志）`);
process.exit(fail === 0 ? 0 : 1);
