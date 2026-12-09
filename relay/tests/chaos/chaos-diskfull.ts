// chaos-diskfull.ts —— 注入类③：盘满（2026-12-09，Orca chaos 线首轮）。
//
// 红线落地：绝不写真写满宿主盘。可写满目录必须由容器 runner 以 --tmpfs size= 限额
// 提供（CHAOS_FULL_DIR 环变量指路）；未提供＝整套红跳过（诚实红）——本场景自带
// 硬闸，任何误直跑都写不坏宿主（填充上限=该目录自身限额，容器内存页背书）。
// 活教材：2026-12-09 20:0x 宿主 C: 0MB 可用事件（生产实况形态＝追加写静默弱化）；
// docs/pipeline-audit.md:158 已录 dispatch-queue 落盘失败「warn 后无重试」旧账
// （W-RESTARTDESIGN ⑥ 后已改原子写+指数退避——本场景同时验证新面）。
//
// 场景→注入→观察→恢复验证→红绿证：
//   D1 运行中写满：DATA 落在限额 tmpfs 上，会话事件流跑起来后填充至 ENOSPC
//     （canary 红证=写确实以 ENOSPC 落败）。观察：在线广播照发（console 收到帧
//     ＝服务连续性），events.ndjson 尺寸冻结（追加静默弱化——EventBus.emit 的
//     catch 吞面，event-bus.ts:50 锚），relay 不崩。
//   D2 释放自愈：删填充物 → canary 写恢复 → 新事件重新落盘（零重启自愈）。
//     记录性断言：满窗内广播的帧不回补（静默丢失形态——基线 finding，非崩溃）。
//   D3 满盘冷启（无 token 面）：满盘 + 空 DATA → 首启 token writeFileSync 以
//     ENOSPC 崩——启动失败面=fail-fast（进程退出非僵尸）。
//   D4 满盘热启（存量 token 面）：满盘 + 有 token/lock 等 → 启动容忍面（锁写
//     失败被 try/catch 吞、追加写走 D1 静默面）——记录「能起」的现状基线。
//
// 直跑：容器内（run-container.sh 挂 --tmpfs）；裸 Linux 需预先把 CHAOS_FULL_DIR
// 指到限额挂载（tmpfs/loop/quota 任一），本场景不自行 mount。

for (const k of ["CCR_DATA_DIR", "CCR_ORG_DIR", "CCR_PORT", "CCR_PARENT_PID", "CCR_RELAY_CHILD", "CCR_CWD", "CCR_TOKEN"]) delete process.env[k];
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ConsoleClient, Recorder, eventsRawSize, freshBase, pickPort, startRelay, wait, waitRelayReady } from "./chaos-harness.js";

const TOKEN = "chaos-disk-token-000000000003";
const rec = new Recorder();
const REPORT_DIR = process.env.CHAOS_REPORT_DIR ?? join(tmpdir(), "chaos-reports");

/** 填充目录至 ENOSPC（**逐级缩块榨干**：64KB→4KB→256B→16B→1B——单级 64KB 停手会
 *  留下最多 63.9KB 活缝，后续小写入成功＝假红）。只写 CHAOS_FULL_DIR 下的 filler。 */
function fillToEnospc(dir: string): { bytes: number; enospc: boolean } {
  const filler = join(dir, "chaos-filler.bin");
  let bytes = 0;
  let hitEnospc = false;
  for (const size of [64 * 1024, 4 * 1024, 256, 16, 1]) {
    const chunk = Buffer.alloc(size, 0x63);
    try {
      for (;;) { appendFileSync(filler, chunk); bytes += size; }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOSPC") hitEnospc = true;
      else throw e;
    }
  }
  return { bytes, enospc: hitEnospc };
}
function canaryWrite(dir: string): boolean {
  // 每次用**新文件名**探（tmpfs 按 4KB 页分配：复用旧文件会落进其尾页余量——满盘
  // 假绿）；成功即删，不留垃圾。
  const p = join(dir, `chaos-canary-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`);
  try { appendFileSync(p, "x"); rmSync(p, { force: true }); return true; } catch { return false; }
}

async function main(): Promise<number> {
  const FULL_DIR = process.env.CHAOS_FULL_DIR;
  rec.section_("D 前置");
  if (!FULL_DIR || !existsSync(FULL_DIR)) {
    rec.skip("D.0 限额目录能力面", "需 CHAOS_FULL_DIR 指向 size 限额挂载（容器 --tmpfs）——红线：绝不写满宿主盘，整套红跳过");
    return rec.finish("chaos-diskfull", REPORT_DIR);
  }
  // 运行基座（DATA 之外的 org/anchor 放正常盘——故障面聚焦 DATA 写路径）
  const base = freshBase("disk");
  const dataDir = mkdtempSync(join(FULL_DIR, "chaos-data-"));
  const port = pickPort();
  const spec = { port, token: TOKEN, dataDir, orgDir: join(base, "org"), artifactsDir: join(base, "artifacts"), anchorDir: join(base, "anchor") };
  writeFileSync(join(base, "anchor", ".chaos-fake.json"), JSON.stringify({ mode: "normal", turnDelayMs: 100 }));

  // ---------------- D1 运行中写满 ----------------
  rec.section_("D1 运行中盘满（DATA 落限额目录）");
  const relay = await startRelay(spec, { extraEnv: { CHAOS_LOG: join(base, "fake-cli.log") }, label: "d1-relay" });
  const ready = await waitRelayReady(spec);
  rec.assert(ready, "D1.1 relay 就绪（盘满前）", `pid=${relay.pid}`);
  if (!ready) { relay.kill9(); return rec.finish("chaos-diskfull", REPORT_DIR); }
  const con = await ConsoleClient.connect(port, TOKEN, { name: "d-console" });
  const ack = await con.command("COMMAND_CREATE", { cwd: join(base, "anchor"), prompt: "D1 盘满基座会话" });
  const sid = ack?.payload?.session_id as string | undefined;
  rec.assert(!!sid, "D1.2 会话建立+首回合完成（事件流在写）", `sid=${sid?.slice(0, 12)}`);
  if (!sid) { await con.close(); relay.kill9(); return rec.finish("chaos-diskfull", REPORT_DIR); }
  await con.waitSessionEvent(sid, ["SESSION_DONE"], 8000);
  const sizeBefore = eventsRawSize(dataDir);
  rec.assert(sizeBefore > 0, "D1.3 events.ndjson 在写", `${sizeBefore}B`);

  // ---- 注入：填充至 ENOSPC ----
  // tmpfs 页粒度语义：榨干后**既有文件尾页余量**仍可吃少量追加（events.ndjson 的
  // 尾页 ≤4KB 缓冲）——驱赶回合直到尺寸稳定，稳定那拍的帧=广播到而落不下的静默
  // 丢失形态（红证对象）。
  const fill = fillToEnospc(FULL_DIR);
  rec.assert(fill.enospc && !canaryWrite(FULL_DIR), "D1.4 注入生效红证：ENOSPC 落败（新名 canary 同拒）", `filler=${(fill.bytes / 1024).toFixed(0)}KB enospc=${fill.enospc}`);

  let frozenAtTurn = 0;
  let lostSeq = 0;
  let sizeDuring = eventsRawSize(dataDir);
  for (let i = 1; i <= 6; i++) {
    const s0 = eventsRawSize(dataDir);
    const since = con.envelopes.length; // 本拍新到帧才有断言资格（历史 DONE 帧防陈旧匹配）
    await con.command("COMMAND_MESSAGE", { session_id: sid, text: `D1 满盘期消息 #${i}` }, 10_000);
    const doneEnv = await con.waitEnv((e) => e.type === "SESSION_DONE" && e.session_id === sid && con.envelopes.indexOf(e) >= since, 10_000);
    if (!doneEnv) break;
    const s1 = eventsRawSize(dataDir);
    if (s1 === s0) { frozenAtTurn = i; lostSeq = doneEnv.seq; sizeDuring = s1; break; }
    sizeDuring = s1;
  }
  rec.assert(frozenAtTurn > 0, "D1.5 满盘期回合仍收口＋追加写跨尾页后冻结（静默弱化坐实）", frozenAtTurn ? `第 ${frozenAtTurn} 拍尺寸冻结（尾页缓冲期 ${frozenAtTurn - 1} 拍）` : "6 拍未冻结（每拍都写进？）");
  const lostOnDisk = lostSeq > 0 && !readFileSync(join(dataDir, "events.ndjson"), "utf8").includes(`"seq":${lostSeq},`);
  rec.assert(frozenAtTurn > 0 && lostOnDisk, "D1.6 广播到而未落盘（console 收帧×盘上无 seq——静默丢失红证）", lostSeq ? `lostSeq=${lostSeq}` : "");
  rec.assert(relay.alive(), "D1.7 relay 满盘不崩（uncaughtException 兜底不触发）");
  // 满盘期 WS 服务照常：PING→PONG（应用层心跳，非 COMMAND_ACK——只认本次之后新到的）
  const pongSince = con.envelopes.length;
  con.send("PING", {});
  const pong = await con.waitEnv((e) => e.type === "PONG" && con.envelopes.indexOf(e) >= pongSince, 3000);
  rec.assert(!!pong, "D1.8 满盘期 WS 服务照常（PONG 到）");

  // ---------------- D2 释放自愈 ----------------
  rec.section_("D2 释放空间自愈（零重启）");
  rmSync(join(FULL_DIR, "chaos-filler.bin"), { force: true });
  rec.assert(canaryWrite(FULL_DIR), "D2.1 canary 写恢复（盘满解除红证）");
  const since3 = con.envelopes.length;
  const ack3 = await con.command("COMMAND_MESSAGE", { session_id: sid, text: "D2 释放后续跑" }, 10_000);
  const done3 = await con.waitEnv((e) => e.type === "SESSION_DONE" && e.session_id === sid && con.envelopes.indexOf(e) >= since3, 10_000);
  rec.assert(!!done3 || ack3?.payload?.ok !== false, "D2.2 释放后回合收口");
  const sizeAfter = eventsRawSize(dataDir);
  rec.assert(sizeAfter > sizeDuring, "D2.3 events.ndjson 恢复增长（自愈）", `during=${sizeDuring} after=${sizeAfter}`);
  // 记录性：满窗内广播的帧不回补（D1.6 已证丢失的 seq 释放后也不回来）——基线
  // finding（静默丢失不可逆，锚 docs/pipeline-audit.md:158 同族）
  const stillLost = lostSeq > 0 && !readFileSync(join(dataDir, "events.ndjson"), "utf8").includes(`"seq":${lostSeq},`);
  rec.assert(stillLost, "D2.4 记录性断言：满窗帧释放后不回补（静默丢失不可逆——基线 finding）", `lostSeq=${lostSeq}`);
  await con.close();
  relay.kill9();

  // ---------------- D3/D4 满盘启动面（冷启=fail-fast；热启=容忍） ----------------
  // D4 的存量 token **先于填充**落盘（热启语义=盘满但凭据已在）。
  const dataDir4 = mkdtempSync(join(FULL_DIR, "chaos-boot4-"));
  writeFileSync(join(dataDir4, "token"), TOKEN);
  rec.section_("D3 满盘冷启：空 DATA（首启 token 写入面）");
  const fill3 = fillToEnospc(FULL_DIR);
  rec.assert(fill3.enospc && !canaryWrite(FULL_DIR), "D3.1 红证：盘再次满（逐级榨干后 canary 拒写）", `filler=${(fill3.bytes / 1024).toFixed(0)}KB enospc=${fill3.enospc}`);
  const dataDir3 = mkdtempSync(join(FULL_DIR, "chaos-boot-"));
  const spec3 = { ...spec, dataDir: dataDir3, port: pickPort() };
  const relay3 = await startRelay(spec3, { label: "d3-relay" });
  const exit3 = await Promise.race([relay3.exited, wait(15_000).then(() => null)]);
  rec.assert(exit3 !== null, "D3.2 满盘冷启 fail-fast（进程退出非僵尸）", exit3 ? `code=${exit3.code} signal=${exit3.signal}` : "15s 未退出（挂着）");
  const crashLog = relay3.logs.join("\n");
  rec.assert(/ENOSPC|no space|write/i.test(crashLog), "D3.3 失败面可见（栈/日志含 ENOSPC 面）", crashLog.slice(-160).replace(/\n/g, " | "));

  rec.section_("D4 满盘热启：存量 DATA（启动面现状记录）");
  const spec4 = { ...spec, dataDir: dataDir4, port: pickPort() };
  const relay4 = await startRelay(spec4, { label: "d4-relay" });
  const readyOrExit4 = await Promise.race([relay4.exited, waitRelayReady(spec4, 20_000).then((r) => (r ? "ready" : null))]);
  if (readyOrExit4 === "ready") {
    rec.ok("D4.1 存量 token 面满盘可启（容忍形态）", "现状记录：锁写失败被吞、追加写静默");
  } else if (readyOrExit4) {
    const l4 = relay4.logs.join("\n");
    rec.ok("D4.1 存量 token 面满盘仍 fail-fast（现状记录）", `exit=${readyOrExit4.code}/${readyOrExit4.signal} ENOSPC面=${/ENOSPC/i.test(l4)}——启动期种子写（雇员家/settings）无吞面，改善候选`);
  } else {
    rec.fail("D4.1 满盘热启结果未定（20s 无退出无就绪）");
  }
  relay4.kill9();

  rmSync(base, { recursive: true, force: true });
  try { rmSync(join(FULL_DIR, "chaos-filler.bin"), { force: true }); } catch {}
  return rec.finish("chaos-diskfull", REPORT_DIR);
}

main().then((c) => process.exit(c), (e) => { console.error("chaos-diskfull 崩溃：", e); process.exit(2); });
