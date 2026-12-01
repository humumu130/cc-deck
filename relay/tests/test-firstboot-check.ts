// F6 首启自检＋存量会话只读扫描（DEV-115）回归锁。
// 三块：①扫描判级（绿基线/红负例/黄档/新装基线/预算帽）②exit-marker 证据链语义
// （boot 轮换/优雅退出/崩溃形态）③只读铁律机器证明（扫描前后目录树逐字节快照一致）。
// 沙盒纪律：全部 mkdtemp 隔离（test-data-guard 同款），不触生产 ~/.cc-deck。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { runFirstbootCheck, type FirstbootReport, type FirstbootCheckItem } from "../src/firstboot-check.js";
import { rotateBootMarkers, writeCleanExit, readRunExitEvidence } from "../src/exit-marker.js";
import type { StorageStatus } from "../src/storage/status.js";

let pass = 0, fail = 0;
function assert(cond: unknown, name: string) {
  if (cond) { pass++; console.log("  ok - " + name); }
  else { fail++; console.log("FAIL: " + name); }
}
function section(name: string) { console.log("\n── " + name + " ──"); }

function sandbox(tag: string): string {
  return mkdtempSync(join(tmpdir(), `f6check-${tag}-`));
}

const OK_STORAGE: StorageStatus = {
  readMode: "sqlite", effectiveReadMode: "sqlite", driver: "ok", degraded: null,
  writeMode: "shadow", sessionImport: "on", bootFrom: "events", envFile: { file: "", keys: [] },
};
const jsonStorage = (): StorageStatus => ({
  ...OK_STORAGE, readMode: "json", effectiveReadMode: "json", driver: "json-mode",
});
const degradedStorage = (): StorageStatus => ({
  ...OK_STORAGE, effectiveReadMode: "json", driver: "failed",
  degraded: { reason: "driver load failed (fake)", code: "ERR_FAKE", context: "boot-probe", at: 1 },
});

function item(report: FirstbootReport, id: string): FirstbootCheckItem | undefined {
  return report.checks.find((c) => c.id === id);
}

/** 绿基线夹具：token/bridge-token/settings/事件流/org 账/库头全在位全合法。 */
function greenFixture(dir: string): void {
  writeFileSync(join(dir, "token"), "tok-123\n");
  writeFileSync(join(dir, "bridge-token"), "brg-456\n");
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ employeeHome: false }));
  writeFileSync(join(dir, "events.ndjson"), '{"t":1}\n{"t":2}\n{"t":3}\n');
  writeFileSync(join(dir, "cc-deck.sqlite3"), Buffer.concat([Buffer.from("SQLite format 3\0", "latin1"), Buffer.alloc(240)]));
  writeFileSync(join(dir, "notifications.json"), JSON.stringify({ notifications: [] }));
  mkdirSync(join(dir, "org"));
  writeFileSync(join(dir, "org", "org.json"), JSON.stringify({ members: [] }));
  writeFileSync(join(dir, "org", "confirms.json"), JSON.stringify([]));
  writeFileSync(join(dir, "org", "dispatch-queue.json"), JSON.stringify({ queue: [] }));
  writeFileSync(join(dir, "org", "dispatch-log.ndjson"), '{"id":"d1"}\n');
}

/** 目录树逐字节快照（路径→sha256+size；目录→marker）——只读铁律的机器证明。 */
function treeSnapshot(root: string): Map<string, string> {
  const snap = new Map<string, string>();
  const walk = (p: string, rel: string) => {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      const full = join(p, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { snap.set(r + "/", "dir"); walk(full, r); }
      else {
        const buf = readFileSync(full);
        snap.set(r, createHash("sha256").update(buf).digest("hex") + ":" + statSync(full).size);
      }
    }
  };
  walk(root, "");
  return snap;
}

// ═══ ① 扫描判级 ═══

section("绿基线：全绿报告一次");
{
  const dir = sandbox("green");
  greenFixture(dir);
  // 优雅退出证据：prev boot t=1000，clean t=2000（晚于 prev → 正常）
  rotateBootMarkers(dir, 500); // 首启（无 prev）
  rotateBootMarkers(dir, 1000); // 第二次 boot（prev=500 那次）
  writeCleanExit(dir, 2000);
  rotateBootMarkers(dir, 3000); // 第三次 boot：prev=1000，clean=2000>1000 → 正常
  const r = runFirstbootCheck({ dataDir: dir, orgDir: join(dir, "org"), storage: OK_STORAGE, now: 4000 });
  assert(r.summary.red === 0 && r.summary.warn === 0, `绿基线零红零黄（实得 ok=${r.summary.ok} warn=${r.summary.warn} red=${r.summary.red}）`);
  assert(r.freshInstall === false, "存量环境 freshInstall=false");
  assert(item(r, "storage-mode")?.level === "ok", "storage-mode ok");
  assert(item(r, "sqlite-file")?.level === "ok", "sqlite-file ok（合法魔数）");
  assert(item(r, "events-ndjson")?.level === "ok", "events-ndjson ok");
  assert(item(r, "session-stores")?.level === "ok", "session-stores ok");
  assert(item(r, "org-store")?.level === "ok", "org-store ok");
  assert(item(r, "config-keys")?.level === "ok", "config-keys ok");
  assert(item(r, "last-exit")?.level === "ok", "last-exit ok（clean>prev）");
  assert(r.lastExit?.abnormal === false && r.lastExit.lastCleanExitAt === 2000, "lastExit 载荷：clean=2000");
  assert(r.checks.every((c) => c.level === "red" ? !!c.advice : true), "红项必配建议（绿基线无红，恒真）");
  rmSync(dir, { recursive: true, force: true });
}

section("红负例①：截断/损坏的事件流");
{
  const dir = sandbox("bad-events");
  greenFixture(dir);
  writeFileSync(join(dir, "events.ndjson"), '{"t":1}\n{"t":2}\nBROKEN-LINE-NO-JSON\n{"t":4}\n');
  const r = runFirstbootCheck({ dataDir: dir, orgDir: join(dir, "org"), storage: OK_STORAGE });
  const it = item(r, "events-ndjson");
  assert(it?.level === "red", "events-ndjson 红");
  assert((it?.detail ?? "").includes("第 3 行"), "detail 定位首个坏行（第 3 行）");
  assert(!!it?.advice && it.advice.includes("备份"), "红项带可执行建议（备份先行）");
  assert(r.summary.red === 1, `恰一红（实得 ${r.summary.red}）`);
  rmSync(dir, { recursive: true, force: true });
}

section("红负例②：库文件头损坏（人为截断形态）");
{
  const dir = sandbox("bad-sqlite");
  greenFixture(dir);
  writeFileSync(join(dir, "cc-deck.sqlite3"), "NOT A SQLITE FILE--TRUNCATED!!!");
  const r = runFirstbootCheck({ dataDir: dir, orgDir: join(dir, "org"), storage: OK_STORAGE });
  const it = item(r, "sqlite-file");
  assert(it?.level === "red", "sqlite-file 红");
  assert((it?.title ?? "").includes("损坏"), "标题点名损坏");
  assert((it?.advice ?? "").includes("备份"), "建议先备份");
  rmSync(dir, { recursive: true, force: true });
}

section("红负例③：关键配置键缺失");
{
  const dir = sandbox("no-token");
  greenFixture(dir);
  rmSync(join(dir, "token"));
  const r = runFirstbootCheck({ dataDir: dir, orgDir: join(dir, "org"), storage: OK_STORAGE });
  const it = item(r, "config-keys");
  assert(it?.level === "red", "config-keys 红");
  assert((it?.detail ?? "").includes("token"), "detail 点名 token");
  assert((it?.advice ?? "").includes("重新配对"), "建议覆盖补生成后果（需重新配对）");
  assert(r.freshInstall === false, "bridge-token 在位→非新装（不误入新装豁免）");
  rmSync(dir, { recursive: true, force: true });
}

section("红负例④：存储降级为 json（注入态）");
{
  const dir = sandbox("degraded");
  greenFixture(dir);
  const r = runFirstbootCheck({ dataDir: dir, orgDir: join(dir, "org"), storage: degradedStorage() });
  const it = item(r, "storage-mode");
  assert(it?.level === "red", "storage-mode 红");
  assert((it?.title ?? "").includes("降级"), "标题点名降级");
  assert((it?.advice ?? "").includes("重启 relay"), "任务锚建议：建议重启 relay");
  assert((it?.detail ?? "").includes("driver load failed"), "detail 带降级原因");
  rmSync(dir, { recursive: true, force: true });
}

section("黄档①：读档显式钉 json（回退通道）+ sqlite 检查跳过");
{
  const dir = sandbox("jsonpin");
  greenFixture(dir);
  const r = runFirstbootCheck({ dataDir: dir, orgDir: join(dir, "org"), storage: jsonStorage() });
  const it = item(r, "storage-mode");
  assert(it?.level === "warn", "显式 json 钉档=黄");
  assert(item(r, "sqlite-file") === undefined, "json 档不做库文件检查（不重复判级）");
  assert((it?.advice ?? "").includes("CCR_STORAGE_READ_MODE"), "建议给出去钉路径");
  rmSync(dir, { recursive: true, force: true });
}

section("黄档②：上次退出异常（崩溃/强杀形态）");
{
  const dir = sandbox("crash");
  greenFixture(dir);
  rotateBootMarkers(dir, 1000);
  rotateBootMarkers(dir, 2000); // 第二次 boot 时 clean 缺席（第一次运行未优雅退出）
  const r = runFirstbootCheck({ dataDir: dir, orgDir: join(dir, "org"), storage: OK_STORAGE, now: 3000 });
  const it = item(r, "last-exit");
  assert(it?.level === "warn", "异常退出=黄（红只给当前坏态——词表纪律）");
  assert(r.lastExit?.abnormal === true && r.lastExit.prevBootAt === 1000, "lastExit 载荷：abnormal+prevBootAt");
  assert((it?.detail ?? "").includes("1970"), "detail 带时间锚（epoch 秒级可读）");
  rmSync(dir, { recursive: true, force: true });
}

section("新装基线：全绿即基线");
{
  const dir = sandbox("fresh");
  mkdirSync(join(dir, "org"));
  const r = runFirstbootCheck({ dataDir: dir, orgDir: join(dir, "org"), storage: OK_STORAGE });
  assert(r.freshInstall === true, "空目录 freshInstall=true");
  assert(r.summary.red === 0, `新装零红（实得 red=${r.summary.red}）`);
  assert(item(r, "config-keys")?.level === "ok", "令牌未生成在新装不判红");
  assert((item(r, "events-ndjson")?.title ?? "").includes("新装"), "事件流缺在新装=常态不判缺");
  rmSync(dir, { recursive: true, force: true });
}

section("预算帽：超帽如实「未验」（不谎报 ok）");
{
  const dir = sandbox("cap");
  greenFixture(dir);
  const r = runFirstbootCheck({ dataDir: dir, orgDir: join(dir, "org"), storage: OK_STORAGE, maxScanBytes: 8 });
  assert(item(r, "events-ndjson")?.level === "warn", "events 超帽=黄");
  assert((item(r, "events-ndjson")?.title ?? "").includes("未验") || (item(r, "events-ndjson")?.title ?? "").includes("预算"), "标题如实「未验」");
  assert(item(r, "session-stores")?.level === "warn", "json 组超帽=黄");
  rmSync(dir, { recursive: true, force: true });
}

section("org 账损坏：红 + 建议在");
{
  const dir = sandbox("bad-org");
  greenFixture(dir);
  writeFileSync(join(dir, "org", "confirms.json"), "{ oops truncated");
  const r = runFirstbootCheck({ dataDir: dir, orgDir: join(dir, "org"), storage: OK_STORAGE });
  const it = item(r, "org-store");
  assert(it?.level === "red", "org-store 红");
  assert((it?.detail ?? "").includes("confirms.json"), "detail 点名坏文件");
  assert(!!it?.advice && it.advice.includes("备份"), "org-store 红例 advice 在位（二审 P2-3 补钉）");
  rmSync(dir, { recursive: true, force: true });
}

section("审查 P2 补钉：shadow 健康档/空事件流/空白令牌");
{
  // shadow 健康档：ok 且标题点名影子比对期
  {
    const dir = sandbox("shadow-ok");
    greenFixture(dir);
    const shadowStorage: StorageStatus = { ...OK_STORAGE, readMode: "shadow", effectiveReadMode: "shadow" };
    const r = runFirstbootCheck({ dataDir: dir, orgDir: join(dir, "org"), storage: shadowStorage });
    const it = item(r, "storage-mode");
    assert(it?.level === "ok" && (it?.title ?? "").includes("影子比对期"), "shadow 健康档=ok（标题含影子比对期）");
    assert(item(r, "sqlite-file")?.level === "ok", "shadow 档照常做库文件检查");
    rmSync(dir, { recursive: true, force: true });
  }
  // 0 字节 events.ndjson：存在且合法（不是新装——token 在）
  {
    const dir = sandbox("empty-events");
    greenFixture(dir);
    writeFileSync(join(dir, "events.ndjson"), "");
    const r = runFirstbootCheck({ dataDir: dir, orgDir: join(dir, "org"), storage: OK_STORAGE });
    assert(item(r, "events-ndjson")?.level === "ok", "0 字节事件流=ok（存在+零坏行）");
    assert(r.freshInstall === false, "token 在位→非新装（0 字节事件流不误判新装）");
    rmSync(dir, { recursive: true, force: true });
  }
  // 全空行事件流：容忍 ok（尾部换行/空行合法）
  {
    const dir = sandbox("blank-events");
    greenFixture(dir);
    writeFileSync(join(dir, "events.ndjson"), "\n\n\n");
    const r = runFirstbootCheck({ dataDir: dir, orgDir: join(dir, "org"), storage: OK_STORAGE });
    assert(item(r, "events-ndjson")?.level === "ok", "全空行事件流=ok（空行不判损坏）");
    rmSync(dir, { recursive: true, force: true });
  }
  // 纯空白 token：trim 判缺失 → 红（与文件缺席同径）
  {
    const dir = sandbox("blank-token");
    greenFixture(dir);
    writeFileSync(join(dir, "token"), "   \n");
    const r = runFirstbootCheck({ dataDir: dir, orgDir: join(dir, "org"), storage: OK_STORAGE });
    assert(item(r, "config-keys")?.level === "red", "空白 token=缺失判红");
    rmSync(dir, { recursive: true, force: true });
  }
  // 密钥纪律：损坏 JSON 的错误串不得携带绝对路径/原始 e.message
  {
    const dir = sandbox("sanitize");
    greenFixture(dir);
    writeFileSync(join(dir, "notifications.json"), '{"x":"');
    const r = runFirstbootCheck({ dataDir: dir, orgDir: join(dir, "org"), storage: OK_STORAGE });
    const it = item(r, "session-stores");
    assert(it?.level === "red", "损坏 JSON 判红");
    assert(!(it?.detail ?? "").includes("Unexpected"), "detail 不含原始 V8 错误串（密钥纪律）");
    assert(!(it?.detail ?? "").includes(dir), "detail 不含绝对路径（密钥纪律）");
    rmSync(dir, { recursive: true, force: true });
  }
}

section("审查 P1-1 静态锚：证据链轮换必须在 CLI 辅助分发之后");
{
  // 防回归：rotateBootMarkers 若回到 CLI 分发（--daemon/--qr/--pair/--stop）之前，
  // launcher 瞬态 boot 会系统性制造「上次退出异常」假阳性（二审沙盒实锤）
  const indexSrc = readFileSync(join(fileURLToPath(import.meta.url), "..", "..", "src", "index.ts"), "utf-8");
  const rotAt = indexSrc.indexOf("rotateBootMarkers(cfg.dataDir)");
  const daemonAt = indexSrc.indexOf('cliArgs.has("--daemon")');
  const stopAt = indexSrc.indexOf('cliArgs.has("--stop")');
  assert(rotAt > 0, "index.ts 存在轮换调用");
  assert(rotAt > daemonAt && rotAt > stopAt, "轮换位于 --daemon/--stop 分发之后（真 boot 路径才轮换）");
  assert(rotAt > indexSrc.indexOf('process.on("SIGHUP"'), "轮换位于锁块（信号注册）之后的模块流程");
}

// ═══ ② exit-marker 证据链语义 ═══

section("exit-marker：boot 轮换/优雅退出/崩溃形态全链");
{
  const dir = sandbox("marker");
  rotateBootMarkers(dir, 100); // 首启
  assert(readRunExitEvidence(dir) === null, "首启无 prev → 无证据（不判）");
  assert(JSON.parse(readFileSync(join(dir, "relay-boot-cur.json"), "utf8")).at === 100, "cur 落笔");

  rotateBootMarkers(dir, 200); // 第二次 boot（首启那次没走优雅退出=被强杀）
  let ev = readRunExitEvidence(dir);
  assert(ev?.abnormal === true && ev.prevBootAt === 100, "首启未优雅退出 → 第二次 boot 判异常");

  writeCleanExit(dir, 300); // 第二次运行优雅退出
  ev = readRunExitEvidence(dir);
  assert(ev?.abnormal === false && ev.lastCleanExitAt === 300, "clean 晚于 prev → 正常");

  rotateBootMarkers(dir, 400); // 第三次 boot（第二次正常退出后）
  ev = readRunExitEvidence(dir);
  assert(ev?.abnormal === false && ev.prevBootAt === 200, "轮换推进：prev=上次 boot(200)");

  rotateBootMarkers(dir, 500); // 第四次 boot——第三次运行(400)崩溃无 clean
  ev = readRunExitEvidence(dir);
  assert(ev?.abnormal === true && ev.prevBootAt === 400 && ev.lastCleanExitAt === 300, "崩溃形态：clean(300) < prev(400) → 异常");

  writeFileSync(join(dir, "relay-boot-prev.json"), "CORRUPT{");
  assert(readRunExitEvidence(dir) === null, "证据文件损坏 → 无证据不臆造");
  rmSync(dir, { recursive: true, force: true });
}

// ═══ ③ 只读铁律机器证明 ═══

section("只读铁律：扫描前后目录树逐字节一致");
{
  const dir = sandbox("readonly");
  const org = join(dir, "org");
  greenFixture(dir);
  rotateBootMarkers(dir, 1000);
  writeCleanExit(dir, 2000);
  rotateBootMarkers(dir, 3000);
  const before = treeSnapshot(dir);
  // 连扫三遍（幂等性+只读性双证；第三遍不带注入=真 storageStatus()/loadSqliteDriver
  // 实调路径——审查 P2：驱动探测若将来引入盘写，此遍即红）
  runFirstbootCheck({ dataDir: dir, orgDir: org, storage: OK_STORAGE, now: 4000 });
  runFirstbootCheck({ dataDir: dir, orgDir: org, storage: OK_STORAGE, now: 4001 });
  runFirstbootCheck({ dataDir: dir, orgDir: org, now: 4002 });
  const after = treeSnapshot(dir);
  assert(before.size === after.size, `快照条目数一致（${before.size} vs ${after.size}）`);
  let diff = 0;
  for (const [k, v] of before) if (after.get(k) !== v) diff++;
  for (const k of after.keys()) if (!before.has(k)) diff++;
  assert(diff === 0, `零增删改（差异 ${diff} 处）——扫描对存量数据零写`);
  rmSync(dir, { recursive: true, force: true });
}

console.log(fail === 0 ? `\nPASS test-firstboot-check (${pass} assertions)` : `\nFAIL test-firstboot-check: ${fail} failed / ${pass} passed`);
process.exit(fail === 0 ? 0 : 1);
