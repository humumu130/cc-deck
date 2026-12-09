// chaos-heartbeat.ts —— 注入类⑦：10min 心跳容忍窗全程烧穿（2026-12-10，Orca chaos 线二轮）。
//
// 首轮 netcut N1 只验了「跨 2 心跳轮不 terminate」（65s 半开窗）；「二轮候选」明示
// 10min 全程未烧墙钟——本轮补上：#85 心跳容忍（HEARTBEAT_MISS_LIMIT=20 × 30s 拍
// = 10min 容忍窗，手机后台停摆不误杀的设计面）的**全程烧穿＋中途恢复**两态。
//
// 注入口径（与首轮 iptables DROP 的差异）：本轮不砍网——客户端 TCP/ws 恒通，用
// `new WebSocket(url, { autoPong: false })` 压掉协议层自动 pong，模拟「App 冻结/
// 后台停摆」形态（OS 活、TCP 活、事件循环死——正是 #85 注释里 OkHttp doze 的
// 原型）。这是与 N1（网络黑洞）互补的另一条 miss 路径。
//
// 加速时钟口径（注明）：ws-server 的 HEARTBEAT_MS/MISS_LIMIT 已 env 化
// （CCR_WS_HEARTBEAT_MS / CCR_WS_HEARTBEAT_MISS_LIMIT，缺省 30s×20 不变——本套
// 2026-12-10 随本场景落的口，cloud-client pongMissLimit 同款先例）。压缩的**只有
// tick 间隔**（30s→400ms，75×）：miss 计数、判死阈值（LIMIT=20 不动）、terminate
// 行为逐字同源——20 轮烧穿在压缩钟下 ≈8.4s。另配 H0 真节律锚（缺省 30s 拍直跑
// 65s=2 轮不杀）把压缩结果钉回真实节奏。
//
// 场景→注入→观察→恢复验证→红绿证：
//   H0 真节律锚：缺省 30s 拍下静默腿 2 轮（65s）不杀——容忍面在真钟下成立。
//   H1 全程烧穿（压缩钟）：静默腿 17+ 轮存活（不早杀）→ 第 21 拍 terminate
//     （close 1006=硬掐无 close 帧——冻结端无从感知的形态本体）；对照组全程存活。
//   H2 中途复活：静默 12 轮后恢复 pong → miss 归零不杀，跨过 21 拍线仍活＋
//     应用层功能完好（PING/PONG）——「解冻原地复活」语义（#85 注释承诺面）。
//   H3 烧穿后重连：被 terminate 的腿重连即得 SNAPSHOT——服务端清场不毒化恢复。
//
// 红线兑现：纯本套件自起 relay 子进程＋自造 ws 连接，零容器能力面依赖。
// 直跑：裸 Linux 可直跑（同 kill9/config 档）。

for (const k of ["CCR_DATA_DIR", "CCR_ORG_DIR", "CCR_PORT", "CCR_PARENT_PID", "CCR_RELAY_CHILD", "CCR_CWD", "CCR_TOKEN"]) delete process.env[k];
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { Recorder, freshBase, pickPort, startRelay, wait, waitRelayReady, type RelayEnvSpec } from "./chaos-harness.js";

const TOKEN = "chaos-hb-token-000000000007";
const rec = new Recorder();
const REPORT_DIR = process.env.CHAOS_REPORT_DIR ?? join(tmpdir(), "chaos-reports");

/** 控腿：可压 pong（App 冻结形态）/解冻（复活形态），收 SNAPSHOT/PONG，记 close code。 */
class HeartbeatLeg {
  private ws: WebSocket | null = null;
  readonly frames: { type: string; sid: string }[] = [];
  closed = false;
  closeCode: number | null = null;
  closedAt = 0;
  constructor(readonly name: string, readonly port: number, readonly silent: boolean) {}
  get open(): boolean { return !!this.ws && this.ws.readyState === WebSocket.OPEN; }

  async connect(): Promise<void> {
    this.closed = false;
    this.closeCode = null;
    await new Promise<void>((res, rej) => {
      this.ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws?token=${encodeURIComponent(TOKEN)}`, { autoPong: !this.silent });
      this.ws.once("open", () => res());
      this.ws.once("error", (e) => rej(e));
      setTimeout(() => { if (this.ws?.readyState !== WebSocket.OPEN) rej(new Error(`${this.name} connect timeout`)); }, 8000);
    });
    this.ws!.on("message", (raw) => {
      try {
        const env = JSON.parse(String(raw)) as { type?: string; session_id?: string };
        if (env.type) this.frames.push({ type: String(env.type), sid: String(env.session_id ?? "") });
      } catch { /* 杂帧 */ }
    });
    this.ws!.on("close", (code) => { this.closed = true; this.closeCode = code; this.closedAt = Date.now(); });
    this.ws!.on("error", () => undefined);
  }
  /** 解冻：恢复自动 pong（App 回前台形态——receiverOnPing 逐帧读 _autoPong，可动态翻）。 */
  revive(): void { if (this.ws) (this.ws as unknown as { _autoPong: boolean })._autoPong = true; }
  appPing(): void { this.ws?.send(JSON.stringify({ type: "PING" })); }
  async waitPong(ms = 4000): Promise<boolean> {
    const n = this.frames.length;
    this.appPing();
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (this.frames.slice(n).some((f) => f.type === "PONG")) return true;
      await wait(50);
    }
    return this.frames.slice(n).some((f) => f.type === "PONG");
  }
  async waitSnapshot(ms = 8000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (this.frames.some((f) => f.type === "SNAPSHOT")) return true;
      await wait(50);
    }
    return this.frames.some((f) => f.type === "SNAPSHOT");
  }
  async close(): Promise<void> { await new Promise<void>((res) => { this.ws?.close(); setTimeout(res, 1500); }); }
}

async function main(): Promise<number> {
  const base = freshBase("hb");
  writeFileSync(join(base, "anchor", ".chaos-fake.json"), JSON.stringify({ mode: "normal", turnDelayMs: 80 }));
  const mk = (tag: string): { spec: RelayEnvSpec; extra: Record<string, string> } => {
    const port = pickPort();
    const d = join(base, tag);
    return {
      spec: { port, token: TOKEN, dataDir: join(d, "data"), orgDir: join(d, "org"), artifactsDir: join(d, "artifacts"), anchorDir: join(base, "anchor") },
      extra: { CHAOS_LOG: join(base, `fake-cli-${tag}.log`) },
    };
  };

  // ---------------- H0 真节律锚（缺省 30s 拍） ----------------
  rec.section_("H0 真节律锚：缺省 30s 拍×2 轮不杀（65s 墙钟）");
  const h0 = mk("r0");
  const relay0 = await startRelay(h0.spec, { extraEnv: h0.extra, label: "hb-relay0" });
  const ready0 = await waitRelayReady(h0.spec);
  rec.assert(ready0, "H0.1 relay 就绪（缺省心跳参数）");
  if (!ready0) { relay0.kill9(); return rec.finish("chaos-heartbeat", REPORT_DIR); }
  const legCtl0 = new HeartbeatLeg("ctl0", h0.spec.port, false);
  const legSilent0 = new HeartbeatLeg("silent0", h0.spec.port, true);
  await legCtl0.connect();
  await legSilent0.connect();
  await wait(65_000); // >2 轮（30s 拍）——首轮 N1 等价面（本场景注入=pong 压制）
  rec.assert(legSilent0.open, "H0.2 真钟 2 轮静默不杀（容忍面真节律锚——衔接首轮 N1）");
  rec.assert(legCtl0.open && (await legCtl0.waitPong()), "H0.3 对照腿健康且功能完好");
  await legCtl0.close();
  await legSilent0.close();
  relay0.kill9();
  await wait(600);

  // ---------------- H1 全程烧穿（压缩钟 400ms×20 轮） ----------------
  rec.section_("H1 压缩钟全程烧穿（400ms tick×LIMIT 20≈8.4s）");
  const h1 = mk("r1");
  const relay1 = await startRelay(h1.spec, {
    extraEnv: { ...h1.extra, CCR_WS_HEARTBEAT_MS: "400" },
    label: "hb-relay1",
  });
  const ready1 = await waitRelayReady(h1.spec);
  rec.assert(ready1, "H1.1 relay 就绪（压缩钟 400ms——LIMIT/判死逻辑零改动）");
  const legCtl = new HeartbeatLeg("ctl", h1.spec.port, false);
  const legSilent = new HeartbeatLeg("silent", h1.spec.port, true);
  const legFreeze = new HeartbeatLeg("freeze", h1.spec.port, true);
  await legCtl.connect();
  await legSilent.connect();
  await legFreeze.connect();
  const t0 = Date.now();
  await wait(4_800); // t≈4.8s：冻结腿已静默 ~12 轮（H2 解冻点须在第 21 拍=8.4s 前）
  legFreeze.revive();
  await wait(2_200); // t≈7.0s：静默腿 ~17.5 轮仍在容忍窗内（不早杀红证）
  rec.assert(legSilent.open, "H1.2 静默腿 17+ 轮不被早杀（容忍窗宽度红证）", `t+${((Date.now() - t0) / 1000).toFixed(1)}s 仍开`);
  const end = Date.now() + 12_000;
  while (Date.now() < end && !legSilent.closed) await wait(200);
  const burnMs = legSilent.closed ? legSilent.closedAt - t0 : -1;
  rec.assert(legSilent.closed, "H1.3 第 21 拍 terminate 烧穿（20 轮容忍尽——10min 窗全程行为）", burnMs >= 0 ? `t+${(burnMs / 1000).toFixed(1)}s（21 拍×400ms≈8.4s 档）` : "19s 未断");
  rec.assert(legSilent.closeCode === 1006, "H1.4 硬掐形态（close 1006 无 close 帧——冻结端无从感知，#85 注释本体）", `code=${legSilent.closeCode}`);
  rec.assert(legCtl.open, "H1.5 对照腿全程存活（同窗互不外溢）");
  rec.assert(legFreeze.open, "H2.1 中途解冻腿跨过烧穿线仍活（12 轮静默后 revive——miss 归零）");
  rec.assert(await legFreeze.waitPong(), "H2.2 解冻腿功能完好（App PING/PONG——原地复活语义）");
  rec.assert(legCtl.open && (await legCtl.waitPong()), "H2.3 对照腿功能完好");

  // ---------------- H3 烧穿后重连 ----------------
  rec.section_("H3 烧穿后重连恢复");
  await legSilent.connect();
  const snap3 = await legSilent.waitSnapshot(8000);
  rec.assert(snap3 && legSilent.open, "H3.1 被 terminate 的腿重连即得 SNAPSHOT（清场不毒化）");
  rec.assert(await legSilent.waitPong(), "H3.2 重连腿功能完好");
  rec.assert(relay1.alive(), "H3.3 relay 全程不崩（terminate 是卫生动作非故障）");

  await legCtl.close();
  await legFreeze.close();
  await legSilent.close();
  relay1.kill9();
  try { rmSync(base, { recursive: true, force: true }); } catch {}
  return rec.finish("chaos-heartbeat", REPORT_DIR);
}

main().then((c) => process.exit(c), (e) => { console.error("chaos-heartbeat 崩溃：", e); process.exit(2); });
