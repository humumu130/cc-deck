// chaos-cloudb.ts —— 注入类⑥：本地假云桥全链（2026-12-10，Orca chaos 线二轮）。
//
// 首轮红线「云桥恒禁用（CCR_CLOUD_URL=""）」保住了生严隔离；本轮按「二轮候选」
// 把云桥面补上——**本地 stub 假桥**（进程内 ws 服务器，协议同形 cloud-bridge：
// /cloud?token=&dev= 升级＋{to,data} 不透明转发＋{t:hb}→{t:hb_ack} 回显＋
// ROUTE_MISS 回发）替代真桥跑全链。可控故障钮：
//   mode=route      正常路由（缺省）
//   mode=blackhole  吞掉一切**应用层**帧（不回 hb_ack/不路由），协议层 ping/pong
//                   照答——「CF edge 活着、源站死了」的半开形态（#146 事故原型）
//   mode=miss       一切定向帧回 ROUTE_MISS（桥路由表烂掉形态）
//   down()/up()     停止/恢复监听（TCP refused——退避爬档＋DEV-205 probe 快路径面）
//   terminateAll()  硬掐全部连接（桥部署踢连接形态）
//   delayMs         帧转发延迟（可控延迟面）
//
// 场景→注入→观察→恢复验证→红绿证：
//   CB1 基线全链：relay 连桥→LAN 配对→假手机 hello→密封 SNAPSHOT 到达＋ping/pong。
//   CB2 断连降级：terminateAll→relay 退避重试不崩、**LAN 面零受累**（PING/会话照常）
//     ——云桥死≠relay 死的降级红证。
//   CB3 恢复＋补账：down 窗退避爬到 8s 档→up→probe 快路径提前唤醒（DEV-205：
//     「probe ok, reconnecting early」＜退避剩余）→手机重连 hello last_seq→
//     断窗事件 replay 补投（补账链：缓冲内 seq 不丢）。
//   CB4 错误面（miss/park）：mode=miss→手机 ping×3→route miss 计数→「device
//     parked early (miss x3)」→恢复 route→hello unpark＋快照恢复。
//   CB5 黑洞面：blackhole→协议 pong 照答但 hb 无 ack→「app heartbeat dead (3x hb
//     unacked), terminating」→恢复后重连复活（#146 应用层端到端探活红证）。
//   CB6 延迟面：delayMs=1200→ping/pong 往返 ≥1.2s 仍达（降级容忍，不丢）。
//
// 红线兑现：假桥=本场景进程内 127.0.0.1 ws 服务器（CCR_CLOUD_URL 指向它）——
// 全程零出网、零接触生产桥；relay/手机腿全是本套件自起子进程/自造连接。
//
// 直跑：纯进程/文件面，裸 Linux 可直跑（无 iptables/tmpfs 依赖）。

for (const k of ["CCR_DATA_DIR", "CCR_ORG_DIR", "CCR_PORT", "CCR_PARENT_PID", "CCR_RELAY_CHILD", "CCR_CWD", "CCR_TOKEN"]) delete process.env[k];
import { createServer, type IncomingMessage } from "node:http";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { ConsoleClient, Recorder, freshBase, pickPort, startRelay, wait, waitFor, waitRelayReady, type RelayEnvSpec } from "./chaos-harness.js";
import { devId, generateKeyPair, seal, unseal, type SealedBox } from "../../src/e2e.js";

const TOKEN = "chaos-cloud-relay-0000000006";
const BRIDGE_TOKEN = "chaos-bridge-token-0006";
const rec = new Recorder();
const REPORT_DIR = process.env.CHAOS_REPORT_DIR ?? join(tmpdir(), "chaos-reports");

// ---------------------------------------------------------------------------
// 本地假云桥（stub）——协议同形 cloud-bridge（src/index.ts+router.ts），故障钮注入面
// ---------------------------------------------------------------------------
type BridgeMode = "route" | "blackhole" | "miss";
class StubBridge {
  private wss = new WebSocketServer({ noServer: true });
  private server = createServer((req, res) => { res.writeHead(404).end("chaos stub bridge"); });
  private conns = new Map<WebSocket, string>(); // ws → dev
  private byDev = new Map<string, WebSocket>();
  private nextConn = 0;
  mode: BridgeMode = "route";
  delayMs = 0;
  listening = false;
  /** 观测账：转发/miss/黑断吞帧计数（红证辅助）。 */
  stats = { forwarded: 0, missReplies: 0, blackholed: 0, hbAcks: 0, rejected: 0 };

  constructor(readonly port: number) {
    this.server.on("upgrade", (req: IncomingMessage, socket, head) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const dev = url.searchParams.get("dev") ?? "";
      if ((url.searchParams.get("token") ?? "") !== BRIDGE_TOKEN || url.pathname !== "/cloud" || !dev || dev.length > 64) {
        this.stats.rejected++;
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, dev));
    });
  }
  private attach(ws: WebSocket, dev: string): void {
    const old = this.byDev.get(dev);
    if (old && old !== ws) { try { old.close(4000, "replaced"); } catch { /* 已死 */ } this.conns.delete(old); }
    this.conns.set(ws, dev);
    this.byDev.set(dev, ws);
    ws.on("error", () => undefined);
    ws.on("close", () => {
      if (this.conns.get(ws) === dev) { this.conns.delete(ws); if (this.byDev.get(dev) === ws) this.byDev.delete(dev); }
      else this.conns.delete(ws);
    });
    ws.on("message", (raw, isBinary) => {
      if (isBinary) return;
      const text = String(raw);
      if (this.mode === "blackhole") { this.stats.blackholed++; return; } // 半开形态：应用帧全吞
      try {
        if ((JSON.parse(text) as { t?: unknown }).t === "hb") {
          this.stats.hbAcks++;
          ws.send(JSON.stringify({ t: "hb_ack" }));
          return;
        }
      } catch { /* 非 JSON 照走路由 */ }
      const m = JSON.parse(text) as { to?: unknown; data?: unknown };
      if (typeof m.to !== "string" || !("data" in m)) { ws.send(JSON.stringify({ type: "ERROR", error: "bad frame" })); return; }
      const to = m.to; // 窄化捕获（闭包内 TS 不保 unknown→string）
      const from = this.conns.get(ws) ?? "";
      const deliver = (): void => {
        if (this.mode === "miss") {
          this.stats.missReplies++;
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ROUTE_MISS", to }));
          return;
        }
        const target = this.byDev.get(to);
        if (!target || target.readyState !== WebSocket.OPEN) {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ROUTE_MISS", to }));
          return;
        }
        this.stats.forwarded++;
        target.send(JSON.stringify({ to, from, data: m.data }));
      };
      if (this.delayMs > 0) setTimeout(deliver, this.delayMs);
      else deliver();
    });
  }
  /** 停止监听（TCP refused 形态；在飞连接全 terminate）。 */
  down(): void {
    this.listening = false;
    for (const ws of this.conns.keys()) { try { ws.terminate(); } catch { /* 已死 */ } }
    this.conns.clear();
    this.byDev.clear();
    this.server.close();
  }
  up(): Promise<void> {
    this.listening = true;
    return new Promise((res) => this.server.listen(this.port, "127.0.0.1", () => res()));
  }
  terminateAll(): void {
    for (const ws of this.conns.keys()) { try { ws.terminate(); } catch { /* 已死 */ } }
  }
  close(): Promise<void> {
    this.listening = false;
    for (const ws of this.conns.keys()) { try { ws.terminate(); } catch { /* 已死 */ } }
    return new Promise((res) => { this.wss.close(() => this.server.close(() => res())); });
  }
}

// ---------------------------------------------------------------------------
// 假手机腿：tweetnacl 密封（与 test-cloud.ts 同款范式），hello/ping/收密封帧
// ---------------------------------------------------------------------------
class FakePhone {
  readonly dev: string;
  readonly inbox: Record<string, unknown>[] = [];
  private ws: WebSocket | null = null;
  closed = false;
  constructor(readonly kp: ReturnType<typeof generateKeyPair>, readonly relayPubkey: string) { this.dev = devId(this.kp.publicKey, "ph"); }
  get lastSeq(): number { return Math.max(0, ...this.inbox.filter((x) => typeof x.seq === "number").map((x) => Number(x.seq))); }

  async connect(port: number): Promise<void> {
    this.closed = false;
    await new Promise<void>((res, rej) => {
      this.ws = new WebSocket(`ws://127.0.0.1:${port}/cloud?token=${BRIDGE_TOKEN}&dev=${this.dev}`);
      this.ws.once("open", () => res());
      this.ws.once("error", (e) => rej(e));
      setTimeout(() => { if (this.ws?.readyState !== WebSocket.OPEN) rej(new Error("phone connect timeout")); }, 6000);
    });
    this.ws!.on("message", (raw) => {
      try {
        const f = JSON.parse(String(raw)) as { data?: SealedBox; type?: string; to?: string };
        if (f.type === "ROUTE_MISS") { this.inbox.push({ __route_miss: true, to: f.to }); return; }
        if (f.data) {
          const inner = unseal<Record<string, unknown>>(f.data, this.relayPubkey, this.kp.secretKey);
          if (inner) this.inbox.push(inner);
        }
      } catch { /* 桥杂帧忽略 */ }
    });
    this.ws!.on("close", () => { this.closed = true; });
    this.ws!.on("error", () => undefined);
  }
  sendSealed(obj: unknown, to: string): void {
    this.ws?.send(JSON.stringify({ to, data: seal(obj, this.relayPubkey, this.kp.secretKey) }));
  }
  hello(to: string, lastSeq = 0): void { this.sendSealed({ t: "hello", last_seq: lastSeq }, to); }
  ping(to: string, lastSeq?: number): void { this.sendSealed({ t: "ping", ...(lastSeq !== undefined ? { last_seq: lastSeq } : {}) }, to); }
  async waitInbox(pred: (x: Record<string, unknown>) => boolean, ms = 8000): Promise<Record<string, unknown> | null> {
    const hit = [...this.inbox].reverse().find(pred);
    if (hit) return hit;
    const r = await waitFor(() => this.inbox.some(pred), ms, 50);
    return r ? [...this.inbox].reverse().find(pred) ?? null : null;
  }
  async close(): Promise<void> { await new Promise<void>((res) => { this.ws?.close(); setTimeout(res, 1500); }); }
}

async function main(): Promise<number> {
  const base = freshBase("cb");
  const bridgePort = pickPort();
  const port = pickPort();
  const spec: RelayEnvSpec = {
    port, token: TOKEN,
    dataDir: join(base, "data"), orgDir: join(base, "org"),
    artifactsDir: join(base, "artifacts"), anchorDir: join(base, "anchor"),
  };
  writeFileSync(join(base, "anchor", ".chaos-fake.json"), JSON.stringify({ mode: "normal", turnDelayMs: 80 }));

  const bridge = new StubBridge(bridgePort);
  await bridge.up();

  // ---------------- CB1 基线全链 ----------------
  rec.section_("CB1 假桥基线全链（relay 连桥＋LAN 配对＋手机 hello）");
  const relay = await startRelay(spec, {
    label: "cb-relay",
    extraEnv: {
      CHAOS_LOG: join(base, "fake-cli.log"),
      CCR_CLOUD_URL: `ws://127.0.0.1:${bridgePort}/cloud`,
      CCR_CLOUD_TOKEN: BRIDGE_TOKEN,
      CCR_CLOUD_HB_MS: "1500", // 收紧应用层 hb（黑洞面 3x miss ≈5s 出账；缺省 20s 烧不起墙钟）
      CCR_CLOUD_PROBE_MS: "250", // probe 快路径加速拍（缺省 1s 与退避拍同瞬相撞时 retry 定时器恒先注册恒先跑——250ms 拍在退避档间必有多拍，恢复点 ≤250ms 内唤醒）
    },
  });
  const ready = await waitRelayReady(spec);
  rec.assert(ready, "CB1.1 relay 就绪", `pid=${relay.pid}`);
  if (!ready) { relay.kill9(); await bridge.close(); return rec.finish("chaos-cloudb", REPORT_DIR); }
  const connected1 = await relay.waitForLog(/\[cloud\] bridge connected/, 15_000);
  rec.assert(!!connected1, "CB1.2 relay 出站连上假桥（dev 注册）");
  const con = await ConsoleClient.connect(port, TOKEN, { name: "cb-console" });
  const phoneKp = generateKeyPair();
  const phoneId = await pairViaLan(con, phoneKp.publicKey);
  const phone = new FakePhone(phoneKp, phoneId.relayPubkey);
  rec.assert(!!phoneId.relayDev, "CB1.3 LAN 配对成功（PAIR_START ack 携 relay_dev/pubkey）", `relay_dev=${phoneId.relayDev}`);
  await phone.connect(bridgePort);
  const seq0 = 0;
  phone.hello(phoneId.relayDev, seq0);
  const snap = await phone.waitInbox((x) => x.type === "SNAPSHOT", 25_000); // 首帧窗放宽：SNAPSHOT 组装含 engineCatalog 同步探测（test-cloud #258 同族的偶发事件循环阻塞面），25s 容忍
  if (!snap) console.error("[dbg] inbox空 bridgeStats=" + JSON.stringify(bridge.stats) + " relayTail=" + relay.logs.slice(-6).join(" | "));
  rec.assert(!!snap, "CB1.4 手机 hello→密封 SNAPSHOT 到达（E2E 链通）");
  const helloLog = await relay.waitForLog(new RegExp(`hello last_seq=`), 8000);
  rec.assert(!!helloLog, "CB1.5 relay 侧 hello 入账日志");
  phone.ping(phoneId.relayDev);
  const pong0 = await phone.waitInbox((x) => x.t === "pong", 6000);
  rec.assert(!!pong0, "CB1.6 应用层 ping→密封 pong 往返");

  // ---------------- CB2 断连降级（terminateAll） ----------------
  rec.section_("CB2 桥硬掐连接（部署踢连接形态）→降级面");
  const eventsBefore = phone.inbox.length;
  const dropWait = relay.waitForLog(/\[cloud\] bridge disconnected/, 10_000);
  bridge.terminateAll();
  const dropLog = await dropWait;
  rec.assert(!!dropLog, "CB2.1 relay 感知断连（bridge disconnected＋退避重试）");
  rec.assert(relay.alive(), "CB2.2 云桥断连不连累 relay 本体（不崩不退）");
  const pongSince = con.envelopes.length;
  con.send("PING", {});
  const lanPong = await con.waitEnv((e) => e.type === "PONG" && con.envelopes.indexOf(e) >= pongSince, 3000);
  rec.assert(!!lanPong, "CB2.3 断窗 LAN 面零受累（PING/PONG 照答——降级红证）");
  // 断窗造事件（进 bus 缓冲——补账对象）
  const sinceO = con.envelopes.length;
  const ackO = await con.command("COMMAND_CREATE", { cwd: join(base, "anchor"), prompt: "cb-断窗事件会话（补账对象）" }, 15_000);
  const sidO = ackO?.payload?.session_id as string | undefined;
  const doneO = await con.waitEnv((e) => e.type === "SESSION_DONE" && e.session_id === sidO && con.envelopes.indexOf(e) >= sinceO, 15_000);
  rec.assert(!!doneO, "CB2.4 断窗内 relay 照常开会话收口（服务面完整）", `sid=${sidO?.slice(0, 10)}`);

  // ---------------- CB3 down 窗退避爬档→probe 快路径恢复＋补账 ----------------
  rec.section_("CB3 down 窗（refused）退避爬档→probe 提前唤醒→补账");
  const logsBefore3 = relay.logs.length; // 断言只认本窗新日志（历史 connected/disconnected 防陈旧匹配）
  bridge.down(); // TCP refused：在飞重试全拒，退避 1→2→4→8s
  await wait(6500); // 爬到 8s 档（1/2/4s 三拍已烧完）
  const refusedN = relay.logs.slice(logsBefore3).filter((l) => /bridge disconnected|bridge connect throw/.test(l)).length;
  rec.assert(refusedN >= 2, "CB3.1 down 窗重试持续受拒（退避爬档——≥2 拍断连/拒连日志）", `n=${refusedN}`);
  const connectedBefore = relay.logs.filter((l) => /bridge connected/.test(l)).length;
  const tUp = Date.now();
  await bridge.up();
  const reconnected = await waitFor(() => relay.logs.filter((l) => /bridge connected/.test(l)).length > connectedBefore, 12_000, 100);
  const recoverMs = reconnected ? Date.now() - tUp : -1;
  rec.assert(reconnected, "CB3.2 桥恢复后 relay 重连（监听面复活——只认恢复后新 connected 拍）", recoverMs >= 0 ? `${(recoverMs / 1000).toFixed(1)}s` : "12s 未回");
  const probeLog = relay.logs.slice(logsBefore3).find((l) => /bridge probe ok.*reconnecting early/.test(l));
  rec.assert(!!probeLog, "CB3.3 probe 快路径提前唤醒（DEV-205：TCP 通即连，不等退避长尾）", probeLog?.slice(0, 110) ?? "");
  // 手机重连＋hello last_seq → 断窗事件补投
  await phone.close();
  await phone.connect(bridgePort);
  const mark3 = phone.inbox.length; // 防陈旧匹配：只认重连后新到的 SNAPSHOT（CB1 期旧快照 sessions 必无断窗会话）
  phone.hello(phoneId.relayDev, 0); // 冷启动语义：SNAPSHOT 全量（含断窗会话）
  const snapO = await phone.waitInbox((x) => x.type === "SNAPSHOT" && Array.isArray((x.payload as { sessions?: unknown[] } | undefined)?.sessions) && phone.inbox.indexOf(x) >= mark3, 15_000);
  const sessionsO = ((snapO?.payload as { sessions?: unknown[] } | undefined)?.sessions) ?? [];
  const hasO = sessionsO.some((s) => JSON.stringify(s).includes(String(sidO))); // 键名形态鲁棒匹配（sdk id/relay id 双形皆中）
  const idsDump = sessionsO.map((s) => String((s as { session_id?: unknown }).session_id ?? "?")).join(",").slice(0, 80);
  rec.assert(!!snapO && hasO, "CB3.4 补账链：断窗会话在恢复后 SNAPSHOT 里（缓冲/回放源不丢）", `sessions=${sessionsO.length} ids=[${idsDump}] want=${String(sidO).slice(0, 18)}`);
  // 增量补发面：先记当前 lastSeq，再造一轮断窗，重连后带 last_seq 增量 replay
  const seqBefore2 = phone.lastSeq;
  bridge.down();
  await wait(2600); // 退避 1→2s 两拍（短窗即可——补账面不依赖长窗）
  const sinceO2 = con.envelopes.length;
  const ackO2 = await con.command("COMMAND_MESSAGE", { session_id: sidO, text: "cb-断窗二拍消息（增量补发对象）" }, 15_000);
  const doneO2 = await con.waitEnv((e) => e.type === "SESSION_DONE" && e.session_id === sidO && con.envelopes.indexOf(e) >= sinceO2, 15_000);
  rec.assert(!!doneO2 && !!ackO2, "CB3.5 二次断窗消息照常收口");
  await bridge.up();
  await relay.waitForLog(/\[cloud\] bridge connected/, 12_000);
  await phone.close();
  await phone.connect(bridgePort);
  const inboxMark = phone.inbox.length; // 防 陈旧匹配：只认重连后新到的帧
  phone.hello(phoneId.relayDev, seqBefore2); // 增量语义：带 last_seq
  const replayDone = await phone.waitInbox((x) => x.type === "SESSION_DONE" && x.session_id === sidO && phone.inbox.indexOf(x) >= inboxMark, 15_000);
  rec.assert(!!replayDone, "CB3.6 增量补账：hello last_seq=N→断窗 DONE 帧 replay 补投（seq 缺口闭合）", `seqBefore=${seqBefore2}→${phone.lastSeq}`);

  // ---------------- CB4 错误面：ROUTE_MISS→park→unpark ----------------
  rec.section_("CB4 桥路由烂（miss 模式）→三振 park→hello unpark");
  bridge.mode = "miss";
  for (let i = 0; i < 3; i++) { phone.ping(phoneId.relayDev, phone.lastSeq); await wait(400); }
  const missLog = await relay.waitForLog(/route miss dev=.*mark inactive/, 8000);
  rec.assert(!!missLog, "CB4.1 ROUTE_MISS 回发→relay 标记手机 inactive");
  const parkLog = await relay.waitForLog(/device parked early \(miss x3/, 12_000);
  rec.assert(!!parkLog, "CB4.2 连续三振 park（per-device 隔离，miss 风暴不外溢换桥）");
  bridge.mode = "route";
  const mark4 = phone.inbox.length;
  phone.hello(phoneId.relayDev, phone.lastSeq);
  const unparkLog = await relay.waitForLog(/device unparked on hello/, 10_000);
  const snapAfterPark = await phone.waitInbox((x) => phone.inbox.indexOf(x) >= mark4
    && (x.type === "SNAPSHOT" || x.type === "SESSION_DONE" || x.type === "SESSION_UPDATED" || x.type === "SESSIONS_RECONCILE"), 15_000); // SESSIONS_RECONCILE=replay 尾帧（无新事件的恢复链只发对账尾——补账链闭环的合法形态）
  if (!unparkLog || !snapAfterPark) console.error(`[dbg] CB4.3 unpark=${!!unparkLog} frame=${!!snapAfterPark} phoneClosed=${phone.closed} inboxSince=${JSON.stringify(phone.inbox.slice(mark4).map((x) => String(x.type ?? x.t ?? "?")))} stats=${JSON.stringify(bridge.stats)} relayTail=` + relay.logs.slice(-12).join(" | "));
  rec.assert(!!unparkLog && !!snapAfterPark, "CB4.3 hello 解 park＋推送恢复（错误面自愈链）", `unpark=${!!unparkLog} 推送帧=${!!snapAfterPark}`);

  // ---------------- CB5 黑洞面：协议 pong 照答、应用 hb 无 ack ----------------
  rec.section_("CB5 黑洞（CF edge 活/源站死形态）→app hb 判死 terminate");
  bridge.mode = "blackhole";
  const hbDead = await relay.waitForLog(/app heartbeat dead \(3x hb unacked\), terminating for reconnect/, 15_000);
  rec.assert(!!hbDead, "CB5.1 协议 pong 照答骗不过应用层探活（3x hb 无 ack→terminate——#146 红证）");
  const pongMissDead = !relay.logs.some((l) => /heartbeat timeout \(pong missing/.test(l));
  rec.assert(pongMissDead, "CB5.2 协议层 pong 分支不触发（半开形态正确分诊——两探活各司其职）");
  bridge.mode = "route";
  const revived = await relay.waitForLog(/\[cloud\] bridge connected/, 12_000);
  // 多次 connected 日志（断连-重连循环后恢复）——取恢复后最后一拍
  const lastConnected = relay.logs.filter((l) => /bridge connected/.test(l)).length;
  rec.assert(!!revived && lastConnected >= 3, "CB5.3 黑洞解除后重连复活（断连-判死-重连闭环）", `connected 拍数=${lastConnected}`);
  await phone.close();
  await phone.connect(bridgePort);
  phone.hello(phoneId.relayDev, phone.lastSeq);
  const snapRevive = await phone.waitInbox((x) => x.type === "SNAPSHOT" || x.type === "SESSION_DONE", 12_000);
  rec.assert(!!snapRevive, "CB5.4 复活后手机链路完好（hello 恢复推送）");

  // ---------------- CB6 延迟面 ----------------
  rec.section_("CB6 可控延迟（delayMs=1200）→往返延迟但达");
  bridge.delayMs = 1200;
  const tPing = Date.now();
  phone.ping(phoneId.relayDev, phone.lastSeq);
  const pongD = await phone.waitInbox((x) => x.t === "pong" && Number(x.ts) >= tPing, 10_000);
  const rtt = pongD ? Date.now() - tPing : -1;
  rec.assert(!!pongD && rtt >= 1000, "CB6.1 延迟注入生效（ping/pong 往返 ≥1s 且不丢——降级容忍面）", `rtt=${rtt}ms`);
  bridge.delayMs = 0;

  relay.kill9();
  await phone.close();
  await bridge.close();
  try { rmSync(base, { recursive: true, force: true }); } catch {}
  return rec.finish("chaos-cloudb", REPORT_DIR);
}

/** LAN 腿配对（COMMAND_PAIR_START——手机公钥经 LAN 上报，ack 带回 relay 云身份）。
 *  注：ack 的 cloud 字段在**帧顶层**（ws-server 的 {...ack} 平铺面——payload 只承载
 *  command_id/ok/error 归一化字段），读侧从 envelope 顶层取。 */
async function pairViaLan(con: ConsoleClient, phonePubkey: string): Promise<{ relayDev: string; relayPubkey: string }> {
  const ack = await con.command("COMMAND_PAIR_START", { pubkey: phonePubkey, name: "chaos 假手机" }, 10_000);
  const cloud = (ack as unknown as { cloud?: { relay_dev?: string; relay_pubkey?: string } } | null)?.cloud;
  return { relayDev: String(cloud?.relay_dev ?? ""), relayPubkey: String(cloud?.relay_pubkey ?? "") };
}

main().then((c) => process.exit(c), (e) => { console.error("chaos-cloudb 崩溃：", e); process.exit(2); });
