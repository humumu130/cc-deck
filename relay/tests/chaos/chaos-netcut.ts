// chaos-netcut.ts —— 注入类②：断网/半开连接（2026-12-09，Orca chaos 线首轮）。
//
// 能力面前置：iptables + NET_ADMIN（容器 --cap-add=NET_ADMIN 口径）。不可用时整套
// 红跳过（诚实红——不假绿），不静默绕过。
//
// 场景→注入→观察→恢复验证→红绿证：
//   N0 前置：relay + console A（受害腿）+ console B（对照腿）双连通。
//   N1 半开（silent DROP，无 RST）：对 A 的 TCP 四元组按源端口精确插两条 DROP
//     （lo 面）——A 的既有连接被静默黑洞（无 close/error 上抛），B 全程不受影响
//     （对照腿隔离证明）。红证：黑洞期 A 的 PING 无 ack、B 的 PING 有 ack。
//     观察：跨 ≥2 个心跳轮（65s）后 relay 未 terminate A（HEARTBEAT_MISS_LIMIT=20
//     ＝10min 容忍设计，ws-server.ts:369 锚）——摘规则后 A 原地复活（ping/pong 通道
//     恢复、无需重连），黑洞期发出的消息延迟送达不丢。
//   N2 黑断（端口级 DROP）：对 relay 端口插双向 DROP——新连接 SYN 静默丢弃
//     （connect 超时，非 ECONNREFUSED 快失败）。红证：黑洞期新 connect 超时。
//     恢复验证：摘规则后新连接立刻成功且拿到 SNAPSHOT；B 的旧连接跨黑断窗存活
//     且恢复收发。
//
// 注入安全边界：规则只作用于容器内 lo 面的指定端口/四元组，finally 必摘——本套件
// 自起进程自净，不越界。
//
// 直跑：容器内（run-container.sh）；裸 Linux 需 iptables+NET_ADMIN。

for (const k of ["CCR_DATA_DIR", "CCR_ORG_DIR", "CCR_PORT", "CCR_PARENT_PID", "CCR_RELAY_CHILD", "CCR_CWD", "CCR_TOKEN"]) delete process.env[k];
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ConsoleClient, Recorder, freshBase, pickPort, startRelay, wait, waitRelayReady } from "./chaos-harness.js";

const TOKEN = "chaos-netcut-token-0000000002";
const rec = new Recorder();
const REPORT_DIR = process.env.CHAOS_REPORT_DIR ?? join(tmpdir(), "chaos-reports");

// ---- iptables 薄封装（失败=能力面红跳过） ----
function ipt(args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("iptables", args, { encoding: "utf8", timeout: 5000 });
  return { ok: r.status === 0, out: (r.stderr || r.stdout || "").trim().slice(0, 120) };
}

async function pingRoundtrip(con: ConsoleClient, ms = 2500): Promise<boolean> {
  // PING 的回帧是 {"type":"PONG"}（应用层心跳，ws-server PING 分支——非 COMMAND_ACK）。
  // 只认**本次调用之后**新到的 PONG（envelopes 历史里的旧 PONG 不算——黑洞期断言
  // 的防假绿关键）。
  const since = con.envelopes.length;
  con.send("PING", {});
  const pong = await con.waitEnv((e) => e.type === "PONG" && con.envelopes.indexOf(e) >= since, ms);
  return !!pong;
}

async function main(): Promise<number> {
  // 能力面：iptables 可用性（无参 -L 即能力探）
  const cap = ipt(["-L", "-n"]);
  if (!cap.ok) {
    rec.section_("N 前置");
    rec.skip("N.0 iptables 能力面", `容器需 --cap-add=NET_ADMIN（iptables: ${cap.out || "不可用"}）——整套红跳过不假绿`);
    return rec.finish("chaos-netcut", REPORT_DIR);
  }

  const base = freshBase("net");
  const port = pickPort();
  const spec = { port, token: TOKEN, dataDir: join(base, "data"), orgDir: join(base, "org"), artifactsDir: join(base, "artifacts"), anchorDir: join(base, "anchor") };
  writeFileSync(join(base, "anchor", ".chaos-fake.json"), JSON.stringify({ mode: "normal", turnDelayMs: 100 }));
  const relay = await startRelay(spec, { extraEnv: { CHAOS_LOG: join(base, "fake-cli.log") }, label: "net-relay" });
  const ready = await waitRelayReady(spec);
  rec.section_("N0 前置");
  rec.assert(ready, "N0.1 relay 就绪", `pid=${relay.pid} port=${port}`);
  if (!ready) { relay.kill9(); return rec.finish("chaos-netcut", REPORT_DIR); }
  const A = await ConsoleClient.connect(port, TOKEN, { name: "A-受害腿" });
  const B = await ConsoleClient.connect(port, TOKEN, { host: "127.0.0.2", name: "B-对照腿" });
  rec.assert(await pingRoundtrip(A), "N0.2 A 连通");
  rec.assert(await pingRoundtrip(B), "N0.3 B 连通（127.0.0.2 对照腿）");

  // console ws 的本地源端口（_socket.remotePort 是对端=relay 端口；本地口=localPort）
  const aSrc = (A as any).ws?._socket?.localPort as number | undefined;
  rec.assert(typeof aSrc === "number" && aSrc! > 0, "N0.4 A 本地源端口可得", `src=${aSrc}`);
  if (!aSrc) { await A.close(); await B.close(); relay.kill9(); return rec.finish("chaos-netcut", REPORT_DIR); }

  // ---------------- N1 半开：四元组精确 DROP ----------------
  rec.section_("N1 半开连接（silent DROP）");
  const r1 = ipt(["-I", "OUTPUT", "-o", "lo", "-p", "tcp", "--sport", String(aSrc), "-j", "DROP"]);
  const r2 = ipt(["-I", "INPUT", "-i", "lo", "-p", "tcp", "--dport", String(aSrc), "-j", "DROP"]);
  rec.assert(r1.ok && r2.ok, "N1.1 注入生效：四元组 DROP 双向插入", r1.ok && r2.ok ? `A src=${aSrc}` : `${r1.out};${r2.out}`);

  const aPingDuring = await pingRoundtrip(A, 2500);
  const bPingDuring = await pingRoundtrip(B, 2500);
  rec.assert(!aPingDuring, "N1.2 红证：A 黑洞期 PING 无 ack（通道死）");
  rec.assert(bPingDuring, "N1.3 对照：B 全程健康（单连接黑洞不外溢——事件循环不堵）");
  rec.assert(!A.closed, "N1.4 A 零 close/error 上抛（静默半开形态——无 RST 无 FIN）", `closed=${A.closed}`);
  // 黑洞期发出的消息：进 TCP 缓冲——记录在案等 N1 摘规则后验「延迟送达」
  const envCountAtSend = A.envelopes.length;
  A.send("PING", {});

  // 跨 ≥2 个心跳轮（HEARTBEAT_MS=30s）：relay 不得 terminate A（容忍设计 ≤20 轮）
  await wait(65_000);
  rec.assert(!A.closed, "N1.5 跨 2 心跳轮后 relay 未 terminate A（10min 容忍设计面——ws-server.ts:369 锚）");
  rec.assert(relay.alive(), "N1.6 relay 本体健康");

  // 摘规则 → 原地复活
  ipt(["-D", "OUTPUT", "-o", "lo", "-p", "tcp", "--sport", String(aSrc), "-j", "DROP"]);
  ipt(["-D", "INPUT", "-i", "lo", "-p", "tcp", "--dport", String(aSrc), "-j", "DROP"]);
  // 黑洞窗 ~65s 期间未 ACK 的 TCP 数据靠重传退避补投（RTO 指数回退后单次可达
  // 数十秒）——等待窗给足 60s，实到时延记进基线。
  const tRemove = Date.now();
  const lateAck = await A.waitEnv((e) => e.type === "PONG" && A.envelopes.indexOf(e) >= envCountAtSend, 60_000);
  rec.assert(!!lateAck, "N1.7 黑洞期消息延迟送达不丢（摘规则后 PONG 到）", lateAck ? `延迟送达耗时 ${((Date.now() - tRemove) / 1000).toFixed(1)}s（TCP 重传退避形态）` : "60s 未到");
  rec.assert(await pingRoundtrip(A), "N1.8 A 原地复活（不重连即恢复收发——miss 归零语义）");
  rec.assert(!A.closed, "N1.9 全程零重连（复活≠重建）");

  // ---------------- N2 黑断：端口级 DROP ----------------
  rec.section_("N2 黑断（端口级 silent DROP）");
  const p1 = ipt(["-I", "INPUT", "-i", "lo", "-p", "tcp", "--dport", String(port), "-j", "DROP"]);
  const p2 = ipt(["-I", "OUTPUT", "-o", "lo", "-p", "tcp", "--sport", String(port), "-j", "DROP"]);
  rec.assert(p1.ok && p2.ok, "N2.1 注入生效：端口双向 DROP", `port=${port}`);
  let connectTimedOut = false;
  try {
    const doomed = await ConsoleClient.connect(port, TOKEN, { name: "doomed" });
    await doomed.close();
  } catch { connectTimedOut = true; }
  rec.assert(connectTimedOut, "N2.2 红证：黑洞期新连接超时（静默丢弃——非 ECONNREFUSED 快失败）");
  await wait(2500);
  rec.assert(relay.alive(), "N2.3 黑断期 relay 本体健康");
  ipt(["-D", "INPUT", "-i", "lo", "-p", "tcp", "--dport", String(port), "-j", "DROP"]);
  ipt(["-D", "OUTPUT", "-o", "lo", "-p", "tcp", "--sport", String(port), "-j", "DROP"]);
  const C = await ConsoleClient.connect(port, TOKEN, { name: "C-恢复腿" });
  const snap = await C.waitEnv((e) => e.type === "SNAPSHOT", 8000);
  rec.assert(!!snap, "N2.4 恢复：新连接立即成功且拿到 SNAPSHOT");
  rec.assert(await pingRoundtrip(B), "N2.5 B 旧连接跨黑断窗存活且恢复收发（连接韧性）");
  await C.close();
  await A.close();
  await B.close();
  relay.kill9();
  rmSync(base, { recursive: true, force: true });
  return rec.finish("chaos-netcut", REPORT_DIR);
}

main().then((c) => process.exit(c), (e) => { console.error("chaos-netcut 崩溃：", e); process.exit(2); });
