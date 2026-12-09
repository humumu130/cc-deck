// chaos-config.ts —— 注入类④：配置损坏（2026-12-09，Orca chaos 线首轮）。
//
// 场景→注入→观察→恢复验证→红绿证（全部「损坏后冷启」形态——kill -9/断电/盘满的
// 次生损伤面）：
//   C1 token 文件截断为空：#414 修复前 loadConfig 读面 trim("") → cfg.token=""——
//     鉴权比较面（url.searchParams.get("token") ?? ""）对「无 token 的请求」返回
//     ""，空对空**相等=放行**（fail-open，P1 级红基线）。修复后 loadConfig 对空值
//     重生成（index.ts 另叠非空 fail-closed 闸）：断言=无凭据请求被拒（HTTP 401＋
//     WS 拒握手）**且服务可用**（重生成 token 走正规信道可达）＋机制面（文件已重
//     生成＋高危日志在案）。
//   C2 relay.lock 垃圾内容（非数字）：Number→NaN→跳过验活→接管重写。安全回落 ✓。
//   C3 events.ndjson 尾行截断（kill -9 追加中断形态）：损坏行跳过（loadEvents
//     try/catch）+ 完好前缀重建会话 ✓；但截断后新追加接在残行尾上→拼行→**下次**
//     重启该行整体不可解析＝窗内事件二次丢失（记录性 finding：双重启放大）。
//   C4 dispatch-queue.json 截断：坏 JSON 容忍为空态（读侧防御）——boot 不炸 ✓。
//   C5 last-cwd 垃圾（二进制/坏路径）：粘滞 cwd 被污染→无 cwd 建会话应**干净拒绝**
//     （ack ok=false）而非进程崩。
//
// 直跑：容器内（run-container.sh）或裸 Linux：
//   env -u CCR_DATA_DIR -u CCR_ORG_DIR -u CCR_PORT npx tsx tests/chaos/chaos-config.ts

for (const k of ["CCR_DATA_DIR", "CCR_ORG_DIR", "CCR_PORT", "CCR_PARENT_PID", "CCR_RELAY_CHILD", "CCR_CWD", "CCR_TOKEN"]) delete process.env[k];
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConsoleClient, Recorder, freshBase, lockPidOf, pickPort, probeRelay, readEvents, startRelay, wait, waitRelayReady } from "./chaos-harness.js";

const rec = new Recorder();
const REPORT_DIR = process.env.CHAOS_REPORT_DIR ?? join(tmpdir(), "chaos-reports");

/** 无 token 参数的裸探（C1 专用——`?token=` 空值与「无参数」在服务端读面等价，都探）。 */
function bareProbe(port: number, path: string, timeoutMs = 2000): Promise<number | null> {
  return new Promise((res) => {
    const req = http.get({ host: "127.0.0.1", port, path, timeout: timeoutMs }, (r) => { r.resume(); res(r.statusCode ?? 0); });
    req.on("timeout", () => { req.destroy(); res(null); });
    req.on("error", () => res(null));
  });
}

/** 轮询裸探至口可达（首拍非 null 状态码即返；超时返最后拍）——C1 ready 判定。
 * 不能用 waitRelayReady（spec.token="" 探 ok）：修复后空 token 探针=401，会被误判
 * 「未就绪」；HTTP 口在听（200 或 401 任一）即为 boot 成功，401 反而是 C1.1 的证。 */
async function waitPortUp(port: number, path: string, ms = 20_000): Promise<number | null> {
  const end = Date.now() + ms;
  let last: number | null = null;
  while (Date.now() < end) {
    last = await bareProbe(port, path, 1500);
    if (last !== null) return last;
    await wait(100);
  }
  return last;
}

async function bootAndReady(spec: ReturnType<typeof freshSpec>, label: string, ms = 20_000) {
  const relay = await startRelay(spec, { label });
  const ready = await waitRelayReady(spec, ms);
  return { relay, ready };
}

function freshSpec(base: string, port: number, token: string) {
  return { port, token, dataDir: join(base, "data"), orgDir: join(base, "org"), artifactsDir: join(base, "artifacts"), anchorDir: join(base, "anchor") };
}

async function main(): Promise<number> {
  // ---------------- C1 token 截断为空（#414：空值重生成，fail-closed） ----------------
  {
    rec.section_("C1 token 文件截断为空（#414 修复面）");
    const base = freshBase("cfg1");
    const port = pickPort();
    const spec = freshSpec(base, port, "");
    writeFileSync(join(base, "data", "token"), ""); // 截断为空（不删——删=首启重生成，空=读面吃 ""）
    // 注：CCR_TOKEN 由 startRelay 原样透传为空串（loadConfig 的 env 分支要求
    // length>=8，空串落到文件分支）→ 读空文件
    const relay = await startRelay(spec, { label: "c1-relay" });
    const firstStatus = await waitPortUp(port, "/api/relay-name", 20_000);
    rec.assert(firstStatus !== null, "C1.0 relay HTTP 口可达（boot 成功）", `首拍=${firstStatus}`);
    if (firstStatus !== null) {
      rec.assert(firstStatus === 401, "C1.1 空 token 拒未鉴权 HTTP（fail-closed）",
        `现状=${firstStatus}（200=无凭据放行——fail-open 回归，#414 修复失效形态）`);
      // WS 握手面同判：无 token 参数连 /ws
      let wsAccepted = false;
      try {
        const c = await ConsoleClient.connect(port, "", { name: "c1-bare" });
        wsAccepted = true;
        await c.close();
      } catch { wsAccepted = false; }
      rec.assert(!wsAccepted, "C1.2 空 token 拒未鉴权 WS 握手（fail-closed）", wsAccepted ? "upgrade 放行——与 C1.1 同根回归" : "");
      // 机制面：loadConfig 对空文件重生成（listen 前完成，此刻读文件即新值）
      const regen = readFileSync(join(base, "data", "token"), "utf-8").trim();
      rec.assert(!!regen, "C1.3 空 token 文件被重生成（#414 机制面）", regen ? `新值长度=${regen.length}` : "仍为空——fail-open 根因在位");
      const logHit = await relay.waitForLog(/data\/token 为空/, 5000);
      rec.assert(!!logHit, "C1.3b 重生成高危日志在案", logHit ? logHit.trim().slice(0, 80) : "未见重生成日志");
      // 服务可用面：重生成 token 走正规信道（拒绝无凭据 ≠ 拒所有人）
      if (regen) {
        const probe = await probeRelay(port, regen);
        rec.assert(probe === "ok", "C1.4 重生成 token 过 HTTP 鉴权（服务可用）", `probe=${probe}`);
        let snapOk = false;
        try {
          const c = await ConsoleClient.connect(port, regen, { name: "c1-authed" });
          snapOk = !!(await c.waitEnv((e) => e.type === "SNAPSHOT", 8000));
          await c.close();
        } catch { snapOk = false; }
        rec.assert(snapOk, "C1.4b 重生成 token WS 正规握手可达（SNAPSHOT 到帧）");
      } else {
        rec.fail("C1.4 重生成 token 可用性不可证（token 未重生成）", "机制面红——见 C1.3");
      }
    }
    relay.kill9();
    rmSync(base, { recursive: true, force: true });
  }

  // ---------------- C2 relay.lock 垃圾内容 ----------------
  {
    rec.section_("C2 relay.lock 垃圾内容（非数字）");
    const base = freshBase("cfg2");
    const port = pickPort();
    const TOKEN = "chaos-cfg-token-000000000004";
    const spec = freshSpec(base, port, TOKEN);
    writeFileSync(join(base, "data", "relay.lock"), "not-a-pid-¤garbage\n{partial");
    const { relay, ready } = await bootAndReady(spec, "c2-relay");
    rec.assert(ready, "C2.1 垃圾锁不堵门（NaN→跳过验活→接管继续）");
    const lp = lockPidOf(join(base, "data"));
    rec.assert(!!lp && lp === relay.realPid(), "C2.2 锁被接管重写（自家 pid 落锁）", `lock=${lp} real=${relay.realPid()}`);
    relay.kill9();
    rmSync(base, { recursive: true, force: true });
  }

  // ---------------- C3 events.ndjson 尾行截断（kill -9 次生损伤） ----------------
  {
    rec.section_("C3 events.ndjson 尾行截断");
    const base = freshBase("cfg3");
    const port = pickPort();
    const TOKEN = "chaos-cfg-token-000000000005";
    const spec = freshSpec(base, port, TOKEN);
    writeFileSync(join(base, "anchor", ".chaos-fake.json"), JSON.stringify({ mode: "normal", turnDelayMs: 80 }));
    // 基座：真跑一轮产事件 → kill -9 → 截断尾行 → 冷启重建
    const r1 = await startRelay(spec, { label: "c3-r1" });
    rec.assert(await waitRelayReady(spec), "C3.0 基座 relay 就绪");
    const c1 = await ConsoleClient.connect(port, TOKEN, { name: "c3-a" });
    const ack = await c1.command("COMMAND_CREATE", { cwd: join(base, "anchor"), prompt: "C3 基座会话（产出事件流）" });
    const sid = ack?.payload?.session_id as string | undefined;
    rec.assert(!!sid, "C3.0b 基座会话在册");
    await c1.waitSessionEvent(sid!, ["SESSION_DONE"], 8000);
    await c1.close();
    r1.kill9(); // kill -9 次生：最后一行视作被截断
    const evPath = join(base, "data", "events.ndjson");
    const raw = readFileSync(evPath, "utf8");
    const linesBefore = raw.split("\n").filter(Boolean).length;
    rec.assert(linesBefore > 0, "C3.0c 基座事件在盘", `${linesBefore} 行`);
    // ---- 注入：截掉最后一行的尾部 20 字符（保留前缀——「半行」形态） ----
    const cut = raw.length - 20;
    writeFileSync(evPath, raw.slice(0, cut));
    const intactSeqs = readEvents(join(base, "data")).map((e) => e.seq);
    const { relay: r2, ready: ready2 } = await bootAndReady(spec, "c3-r2");
    rec.assert(ready2, "C3.1 截断尾行冷启不炸（loadEvents 损坏行跳过）");
    const c2 = await ConsoleClient.connect(port, TOKEN, { name: "c3-b" });
    const snap = await c2.waitEnv((e) => e.type === "SNAPSHOT", 8000);
    const row = (snap?.payload?.sessions as any[] | undefined)?.find((s) => s.session_id === sid);
    rec.assert(!!row, "C3.2 完好前缀重建会话（SNAPSHOT 有该行）", row ? `title=${String(row.title ?? "").slice(0, 20)}` : "缺行");
    // 截断后新事件接在残行尾 → 拼行
    const since = c2.envelopes.length;
    await c2.command("COMMAND_MESSAGE", { session_id: sid!, text: "C3 截断后新事件" }, 8000);
    await c2.waitEnv((e) => e.type === "SESSION_DONE" && e.session_id === sid! && c2.envelopes.indexOf(e) >= since, 8000);
    await c2.close();
    const seqsAfterAppend = readEvents(join(base, "data")).map((e) => e.seq);
    const grew = seqsAfterAppend.length;
    rec.assert(grew > intactSeqs.length, "C3.3 截断后新事件可追加（追加面不受损行影响）", `${intactSeqs.length}→${grew}（拼行损耗见 C3.4）`);
    // ---- 二次重启：拼行整体不可解析 → 窗内事件丢失（记录性 finding） ----
    r2.kill9();
    const { relay: r3, ready: ready3 } = await bootAndReady(spec, "c3-r3");
    rec.assert(ready3, "C3.4 二次冷启不炸");
    const seqsAfterReboot = readEvents(join(base, "data")).map((e) => e.seq);
    const lostInConcat = seqsAfterAppend.filter((s) => !seqsAfterReboot.includes(s));
    rec.ok("C3.5 记录性断言：拼行窗事件二次重启即丢（双重启放大——基线 finding）",
      `追加窗 ${seqsAfterAppend.length - intactSeqs.length} 帧中丢 ${lostInConcat.length} 帧（残行+新帧同葬——改善候选：追加前先补换行/截残行）`);
    r3.kill9();
    rmSync(base, { recursive: true, force: true });
  }

  // ---------------- C4 dispatch-queue.json 截断 ----------------
  {
    rec.section_("C4 dispatch-queue.json 截断（坏 JSON）");
    const base = freshBase("cfg4");
    const port = pickPort();
    const TOKEN = "chaos-cfg-token-000000000006";
    const spec = freshSpec(base, port, TOKEN);
    writeFileSync(join(base, "org", "dispatch-queue.json"), '{"items": [ {"dispatch_id": "x", "enqu'); // 截断 JSON
    const { relay, ready } = await bootAndReady(spec, "c4-relay");
    rec.assert(ready, "C4.1 坏 JSON 容忍为空态（loadDispatchQueue 读侧防御）——boot 不炸");
    const c = await ConsoleClient.connect(port, TOKEN, { name: "c4-a" });
    const pongSince = c.envelopes.length;
    c.send("PING", {});
    const pong = await c.waitEnv((e) => e.type === "PONG" && c.envelopes.indexOf(e) >= pongSince, 3000);
    rec.assert(!!pong, "C4.2 服务面照常（PONG）");
    await c.close();
    relay.kill9();
    rmSync(base, { recursive: true, force: true });
  }

  // ---------------- C5 last-cwd 垃圾（粘滞 cwd 污染） ----------------
  {
    rec.section_("C5 last-cwd 垃圾内容");
    const base = freshBase("cfg5");
    const port = pickPort();
    const TOKEN = "chaos-cfg-token-000000000007";
    const spec = freshSpec(base, port, TOKEN);
    writeFileSync(join(base, "data", "last-cwd"), "\x00\x01/nonexistent/\xffgarbage-path"); // 二进制垃圾
    const { relay, ready } = await bootAndReady(spec, "c5-relay");
    rec.assert(ready, "C5.1 垃圾 last-cwd 不炸启动（读面 trim 容忍）");
    if (ready) {
      const c = await ConsoleClient.connect(port, TOKEN, { name: "c5-a" });
      const since = c.envelopes.length;
      const ack = await c.command("COMMAND_CREATE", { prompt: "C5 无 cwd 建会话（走污染粘滞位）" }, 10_000); // 无 cwd → defaultCwd=垃圾
      const sid5 = ack?.payload?.session_id as string | undefined;
      const cleanReject = ack?.payload?.ok === false;
      if (cleanReject) {
        rec.ok("C5.2 污染 cwd 建会话干净拒绝（ack ok=false）", `error=${String(ack?.payload?.error ?? "").slice(0, 60)}`);
      } else {
        // 现状形态（2026-12-09 实测）：污染 cwd 被解析层洗掉（回落安全位），会话
        // 正常走完——合格判据=回合收口且污染串不进会话链（CREATED cwd ≠ 垃圾原样）
        const doneOrErr = await c.waitEnv((e) => c.envelopes.indexOf(e) >= since && e.session_id === sid5 && (e.type === "SESSION_DONE" || e.type === "SESSION_ERROR"), 12_000);
        const created = await c.waitEnv((e) => c.envelopes.indexOf(e) >= since && e.session_id === sid5 && e.type === "SESSION_CREATED", 2000);
        const cwdLanded = String(created?.payload?.cwd ?? "");
        rec.assert(!!doneOrErr, "C5.2 污染 cwd 会话有终态（DONE/ERROR 到帧，不挂起）", doneOrErr ? `type=${doneOrErr.type}` : "【finding】12s 无终态——静默挂起形态");
        rec.assert(!cwdLanded.includes("\x00") && !cwdLanded.includes("\x01"), "C5.2b 污染串不透传进会话链（CREATED.cwd 已洗）", `cwd=${cwdLanded.slice(0, 50)}`);
      }
      await wait(500);
      rec.assert(relay.alive(), "C5.3 失败后 relay 存活（不升级为崩溃）");
      await c.close();
    }
    relay.kill9();
    rmSync(base, { recursive: true, force: true });
  }

  return rec.finish("chaos-config", REPORT_DIR);
}

main().then((c) => process.exit(c), (e) => { console.error("chaos-config 崩溃：", e); process.exit(2); });
