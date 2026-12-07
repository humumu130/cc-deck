// DEV-237 断言（2026-12-07）：三脚本（relay-sentinel/version-sentinel/swap-nova）探活口
// 不再误读 bridge.json（hook 桥接配置，「最后启动者赢」——diag harness 曾把生产
// bridge.json 顶到死口 18925，relay-sentinel 死守望全聋多日）；relay-sentinel 另加分
// 形态判别——探不通但 relay 可证活着（relay.lock pid 活/候选口有 /health 200）时打
// 独立行型 PROBE-CONFIG-ERROR，与「relay 死」形态（原死守望逻辑）分开。
// 行为级沙盒验证：mkdtemp 数据目录＋毒化 bridge.json＋回环假 /health 服务（临时端
// 口），三脚本真跑断言。node 直跑（哨=部署脚本家族，与 ts 套件分离——test-swapguard
// / test-version-sentinel 同范式）。
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";

const ROOT = join(fileURLToPath(new URL("../../", import.meta.url)));
const SENTINEL = join(ROOT, "scripts", "relay-sentinel.sh");
const SWAP = join(ROOT, "scripts", "swap-nova.sh");
const VSENTINEL = join(ROOT, "scripts", "version-sentinel.sh");

let pass = 0, fail = 0;
const assert = (c, name) => { if (c) { pass++; console.log("  ok - " + name); } else { fail++; console.log("FAIL: " + name); } };

// 假 relay：/health 200（sentinel 的 healthy() 用 curl -f，2xx 才算过）。必须跑在
// **独立子进程**——本测试用 execFileSync 同步驱动哨兵，会阻塞本进程事件循环，进程
// 内 server 在哨兵运行窗内无法 accept（curl 3s 超时→healthy 恒假——首版实测踩坑）
const fakeRelay = spawn(process.execPath, ["-e", `
  const s = require("node:http").createServer((q, r) => { r.writeHead(200); r.end("ok"); });
  s.listen(0, "127.0.0.1", () => { process.stdout.write(String(s.address().port)); });
`]);
let HEALTHY_PORT = "";
fakeRelay.stdout.on("data", (d) => { HEALTHY_PORT += d.toString(); });
for (let i = 0; !HEALTHY_PORT && i < 100; i++) await new Promise((r) => setTimeout(r, 50));
HEALTHY_PORT = HEALTHY_PORT.trim();
if (!/^\d+$/.test(HEALTHY_PORT)) { console.error("FAIL: 假 relay 子进程未起（port 缺席）"); fakeRelay.kill(); process.exit(1); }

// 空闲口（bind 后即关——拿到「确认无监听者」的口做死口，避免硬编码撞生产 8787/8788）
const freePort = () => new Promise((res) => {
  const s = createServer();
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
});
const DEAD_A = await freePort();   // 当探活口用（哨打它必不通）
const DEAD_B = await freePort();   // 当候选口用（打不通的候选）

// 毒化 bridge.json：DEV-237 生产实锤形态（diag 口＋桥 token 占位——值不引用真 token）
const POISON = JSON.stringify({ port: 18925, token: "poisoned-placeholder" });
const mkSandbox = () => {
  const dir = mkdtempSync(join(tmpdir(), "sentinelport-"));
  mkdirSync(join(dir), { recursive: true });
  writeFileSync(join(dir, "bridge.json"), POISON + "\n");
  return dir;
};
const runSentinel = (dir, extraEnv) => {
  const env = { ...process.env, CCR_DATA_DIR: dir, CCR_APP_PATH: join(dir, "no-such-app.app"), CCR_APP_PROC: "no-such-proc-xyz", ...extraEnv };
  try {
    execFileSync("bash", [SENTINEL], { env, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
    return 0;
  } catch (e) { return e.status ?? -1; }
};
const logOf = (dir) => { const p = join(dir, "relay-sentinel.log"); return existsSync(p) ? readFileSync(p, "utf8") : null; };

// ── ① 端口解析纠偏：毒化 bridge.json 在场，CCR_PORT 指向活 relay → 健康静默退出 ──
// （旧码从 bridge.json 取 18925 → 必不健康 → 落噪声/复活分支；新码零日志零写）
{
  const dir = mkSandbox();
  const code = runSentinel(dir, { CCR_PORT: String(HEALTHY_PORT) });
  assert(code === 0, `① 毒化 bridge.json＋CCR_PORT 指活口 → exit 0（实测 ${code}）`);
  assert(logOf(dir) === null, "① 健康路径零日志（bridge.json 已不被读——读了必落配置错/死守望日志）");
  rmSync(dir, { recursive: true, force: true });
}

// ── ② 配置错形态·候选口证据：探活口死＋候选口有活 relay → PROBE-CONFIG-ERROR，不动作 ──
{
  const dir = mkSandbox();
  const code = runSentinel(dir, { CCR_PORT: String(DEAD_A), CCR_SENTINEL_CAND_PORTS: `${DEAD_B} ${HEALTHY_PORT}` });
  const log = logOf(dir) ?? "";
  assert(code === 0, `② 探死口＋候选口活 → exit 0（实测 ${code}——不动作，只告警）`);
  assert(log.includes("PROBE-CONFIG-ERROR"), "② 独立行型 PROBE-CONFIG-ERROR 落日志（可 grep）");
  assert(log.includes(`候选口 ${HEALTHY_PORT} 有活 relay`), "② 行内携带候选口证据（定位配置错）");
  assert(!log.includes("open -a"), "② 未尝试复活（relay 活着，无事可做）");
  rmSync(dir, { recursive: true, force: true });
}

// ── ③ 配置错形态·relay.lock pid 证据：探活口死＋lock pid 活（本测试进程）→ 同上 ──
{
  const dir = mkSandbox();
  writeFileSync(join(dir, "relay.lock"), `${process.pid}\n`);
  const code = runSentinel(dir, { CCR_PORT: String(DEAD_A), CCR_SENTINEL_CAND_PORTS: String(DEAD_B) });
  const log = logOf(dir) ?? "";
  assert(code === 0, `③ 探死口＋lock pid 活 → exit 0（实测 ${code}）`);
  assert(log.includes("PROBE-CONFIG-ERROR") && log.includes(`relay.lock pid=${process.pid}`), "③ 行内携带 lock pid 证据");
  assert(!log.includes("open -a"), "③ 未尝试复活");
  rmSync(dir, { recursive: true, force: true });
}

// ── ④ relay 死形态：无 lock、无候选应答、App 缺席 → 原死守望逻辑（exit 5），与配置错分开 ──
{
  const dir = mkSandbox();
  const code = runSentinel(dir, { CCR_PORT: String(DEAD_A), CCR_SENTINEL_CAND_PORTS: String(DEAD_B) });
  const log = logOf(dir) ?? "";
  assert(code === 5, `④ 全无活 relay 迹象＋App 不存在 → exit 5（实测 ${code}——原死守望路径未坏）`);
  assert(log.includes("App 不存在"), "④ 落「App 不存在」行（死形态语义不变）");
  assert(!log.includes("PROBE-CONFIG-ERROR"), "④ 不误报配置错（两形态判别不串）");
  rmSync(dir, { recursive: true, force: true });
}

// ── ⑤ swap-nova 端口解析：毒化 bridge.json＋无 CCR_PORT → 缺省 8787（dry-run 真跑）──
{
  const dir = mkSandbox();
  const appSrc = join(dir, "FakeApp.app");
  mkdirSync(join(appSrc, "Contents"), { recursive: true });
  writeFileSync(join(appSrc, "Contents", "Info.plist"), '<?xml version="1.0"?><plist version="1.0"><dict/></plist>');
  const env = { ...process.env, CCR_DATA_DIR: dir, CCR_APP_PATH: join(dir, "dst", "FakeApp.app"), CCR_APP_PROC: "no-such-proc-xyz" };
  delete env.CCR_PORT; // 缺省链：不设 env，旧码会从 bridge.json 取 18925
  try {
    execFileSync("bash", [SWAP, appSrc, "--dry-run"], { env, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
  } catch { /* dry-run 失败由下方日志断言兜住 */ }
  const log = readFileSync(join(dir, "swap-nova.log"), "utf8");
  assert(/port=8787\b/.test(log), "⑤ swap 缺省口=8787（bridge.json 的 18925 已不被读）");
  assert(!log.includes("port=18925"), "⑤ 无 18925 漂移");
  rmSync(dir, { recursive: true, force: true });
}

// ── ⑥ 静态锚：三脚本探活口权威链 + relay-sentinel 候选口缺省面 ──
{
  const srcs = { "relay-sentinel.sh": readFileSync(SENTINEL, "utf8"), "version-sentinel.sh": readFileSync(VSENTINEL, "utf8"), "swap-nova.sh": readFileSync(SWAP, "utf8") };
  for (const [name, src] of Object.entries(srcs)) {
    assert(src.includes('CCR_PORT:-8787'), `⑥ ${name} 探活口权威链 CCR_PORT→8787 在源码`);
    // 只盯非注释行（注释里的 DEV-237 禁读说明合法在场；version-sentinel 解析自家
    // STATE 用 python json.load 属正常面，不算 bridge.json 误读）
    const codeLines = src.split("\n").filter((l) => !/^\s*#/.test(l));
    assert(!codeLines.some((l) => l.includes("bridge.json")), `⑥ ${name} 非注释行无 bridge.json 读取`);
  }
  assert(srcs["relay-sentinel.sh"].includes("8787 8788 8800"), "⑥ 候选口缺省面 8787/8788/8800（doctor.mjs 同族）");
}

fakeRelay.kill();
console.log(`\n== test-sentinelport 汇总：${pass} ok / ${fail} FAIL ==`);
if (fail > 0) process.exit(1);
