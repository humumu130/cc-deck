// #26 矩阵式 M1 —— org.ts 单元测试：orgDir 覆盖 / 锚读写 / CLAUDE.md 幂等种子 / 台账追加与回读
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, chmodSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  orgDir, ensureOrgDir, ensureOrgClaudeMd, ORG_CLAUDE_MD_SEED, ORG_CLAUDE_MD_M2_MARKER,
  ORG_CLAUDE_MD_M2P1_MARKER, ORG_CLAUDE_MD_M2P1_SECTION,
  readOrgAnchor, writeOrgAnchor, clearOrgAnchor,
  appendDispatch, readDispatchLog, dispatchLogPath, type DispatchEntry, type OrgAnchor,
  ensureOrgCli, ensureUserClaudeBroadcast, USER_CLAUDE_BROADCAST_MARKER, planBatchColonDeny,
} from "../src/org.js";

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}`); }
}

const dir = mkdtempSync(join(tmpdir(), "cc-deck-org-"));

// DEV-217（DEV-214 F1 转产·P2）：artifacts 面钉档——appendDispatch 终态钩子
//（dispatch-run-archive.ts runDir）解析 artifactsDir()，未钉时缺省=~/.cc-deck/artifacts
//（生产）。本套件 d1 段（running→done）实锤覆写生产 dispatch-runs/d1/{events-slice.
// ndjson.gz,terminal-stats.json}（mtime 01:14:04→01:16:16）。test-m-observ:29 同款
// 手法钉 mkdtemp；第四口闸挂起后本钉档是本套件在开发机（生产家在场）能跑的前提。
const artDir = mkdtempSync(join(tmpdir(), "cc-deck-org-art-"));
process.env.CCR_ARTIFACTS_DIR = artDir;

// ---------- orgDir：默认路径 + env 覆盖逐次求值 ----------
console.log("orgDir:");
// DL-P1-9：缺省解析断言是纯字符串比对（零生产读写）——豁免窗只包这一行（开发机
// 生产家在场时，test-* 语境界内的 orgDir() 缺省解析被硬闸拒跑；后续段落全部显式
// dir=tmpdir 夹具，不受影响）
process.env.CCR_TEST_PROD_DATA_OK = "1";
assert(orgDir() === join(process.env.HOME ?? "", ".cc-deck", "org"), "默认 ~/.cc-deck/org");
delete process.env.CCR_TEST_PROD_DATA_OK;
process.env.CCR_ORG_DIR = "/tmp/cc-deck-org-env-a";
assert(orgDir() === "/tmp/cc-deck-org-env-a", "CCR_ORG_DIR 覆盖即时生效");
process.env.CCR_ORG_DIR = "/tmp/cc-deck-org-env-b";
assert(orgDir() === "/tmp/cc-deck-org-env-b", "覆盖逐次求值（非启动时快照）");
delete process.env.CCR_ORG_DIR;

// ---------- 锚读写 ----------
console.log("锚（org.json）:");
assert(readOrgAnchor(dir) === null, "无锚 → null");
assert(ensureOrgDir(dir) === dir, "ensureOrgDir 幂等");
const a1: OrgAnchor = { version: 1, leader_session_id: "relay-uuid-1", leader_sdk_id: "", created_at: 111, updated_at: 111 };
assert(writeOrgAnchor(a1, dir) === true, "写入成功");
const r1 = readOrgAnchor(dir);
assert(!!r1 && r1.leader_session_id === "relay-uuid-1" && r1.leader_sdk_id === "", "往返：sdk_id 空串合法（首建窗口）");
const r1b = readOrgAnchor(dir);
assert(!!r1b && r1b.leader_sdk_id === "" && r1b.version === 1, "缺省字段补齐不漂移");
writeFileSync(join(dir, "org.json"), "{not json", "utf-8");
assert(readOrgAnchor(dir) === null, "坏 JSON → null");
writeFileSync(join(dir, "org.json"), JSON.stringify({ version: 1, created_at: 1, updated_at: 1 }), "utf-8");
assert(readOrgAnchor(dir) === null, "缺 leader_session_id → null");
writeFileSync(join(dir, "org.json"), JSON.stringify({ version: 2, leader_session_id: "x", leader_sdk_id: "y", created_at: 1, updated_at: 1 }), "utf-8");
assert(readOrgAnchor(dir) === null, "version≠1 → null");
writeOrgAnchor({ version: 1, leader_session_id: "relay-uuid-2", leader_sdk_id: "sdk-xyz", created_at: 222, updated_at: 333 }, dir);
const r2 = readOrgAnchor(dir);
assert(!!r2 && r2.leader_session_id === "relay-uuid-2" && r2.leader_sdk_id === "sdk-xyz" && r2.updated_at === 333, "覆盖写入后读到新值");
clearOrgAnchor(dir);
assert(readOrgAnchor(dir) === null, "clearOrgAnchor 清锚");
// 旧锚缺 leader_sdk_id 字段 → 容忍为空串
writeFileSync(join(dir, "org.json"), JSON.stringify({ version: 1, leader_session_id: "relay-uuid-3", created_at: 1, updated_at: 1 }), "utf-8");
const r3 = readOrgAnchor(dir);
assert(!!r3 && r3.leader_sdk_id === "", "旧锚缺 sdk_id 容忍为空串");

// ---------- CLAUDE.md 幂等种子（M2 起带分诊通道增量段，标记幂等追加） ----------
console.log("CLAUDE.md 种子:");
const orgMd = () => readFileSync(join(dir, "CLAUDE.md"), "utf-8");
assert(ensureOrgClaudeMd(dir) === "created", "首建 → created（种子 + M2 分诊段一体）");
assert(ensureOrgClaudeMd(dir) === "exists", "再跑 → exists（标记在，零写入）");
assert(orgMd().startsWith(ORG_CLAUDE_MD_SEED) && orgMd().includes(ORG_CLAUDE_MD_M2_MARKER), "内容 = M1 种子 + M2 分诊段");
// 冲刺 F-11：种子不再含 M1 过渡段（新装不进矛盾文本）；补强段（分诊执行口径）一并落
assert(!ORG_CLAUDE_MD_SEED.includes("过渡期纪律"), "种子无 M1 过渡段（F-11：小事可直接办 vs 派 worker 打架源已除）");
assert(orgMd().includes(ORG_CLAUDE_MD_M2P1_MARKER), "首建含补强段（F-11 分诊执行口径）");
// M1 时代已落地的文件（无 M2 标记）：增量追加不回播、不丢既有记忆
const dirM1 = mkdtempSync(join(tmpdir(), "cc-deck-org-"));
const m1Content = ORG_CLAUDE_MD_SEED + "\n2026-09-26 用户偏好测试条目\n";
writeFileSync(join(dirM1, "CLAUDE.md"), m1Content, "utf-8");
assert(ensureOrgClaudeMd(dirM1) === "upgraded", "M1 旧档 → upgraded（补 M2 段）");
const upgraded = readFileSync(join(dirM1, "CLAUDE.md"), "utf-8");
assert(upgraded.includes("用户偏好测试条目") && upgraded.includes(ORG_CLAUDE_MD_M2_MARKER), "既有记忆保留 + M2 段就位");
assert(upgraded.includes(ORG_CLAUDE_MD_M2P1_MARKER), "M1 旧档一次升级补齐 M2 + 补强段（两段一体）");
// 冲刺 F-11 存量形态（已有 M2 段、无补强段——当前沙盒即此形状）：只补缺段，不重播 M2
const dirM2Only = mkdtempSync(join(tmpdir(), "cc-deck-org-"));
writeFileSync(join(dirM2Only, "CLAUDE.md"),
  ORG_CLAUDE_MD_SEED + "\n" + "## M2 分诊通道（旧版存量）\n\n- 旧文案占位\n\n2026-09-27 Leader 记忆条目\n", "utf-8");
assert(ensureOrgClaudeMd(dirM2Only) === "upgraded", "M2 存量档 → upgraded（只补补强段）");
const m2Only = readFileSync(join(dirM2Only, "CLAUDE.md"), "utf-8");
assert(m2Only.split("## M2 分诊通道").length === 2, "M2 段不重播（标记只出现一次）");
assert(m2Only.includes("Leader 记忆条目") && m2Only.includes(ORG_CLAUDE_MD_M2P1_MARKER), "记忆保留 + 补强段追加在尾");
assert(m2Only.indexOf(ORG_CLAUDE_MD_M2P1_MARKER) > m2Only.indexOf("Leader 记忆条目"), "补强段追加在既有内容之后");
assert(m2Only.includes(ORG_CLAUDE_MD_M2P1_SECTION.trim().split("\n")[0]), "补强段标题行原样");
rmSync(dirM2Only, { recursive: true, force: true });
assert(ensureOrgClaudeMd(dirM1) === "exists", "已 upgraded 再跑 → exists");
rmSync(dirM1, { recursive: true, force: true });
// 手改（有标记）后仍 exists
writeFileSync(join(dir, "CLAUDE.md"), orgMd() + "\n2026-09-27 新增记忆条目\n", "utf-8");
assert(ensureOrgClaudeMd(dir) === "exists", "手改后仍 exists");
assert(orgMd().includes("新增记忆条目"), "手改内容不被覆盖（幂等不回播种子）");
// 空目录再建
const dir2 = mkdtempSync(join(tmpdir(), "cc-deck-org-"));
assert(ensureOrgClaudeMd(dir2) === "created", "新目录首建");
rmSync(dir2, { recursive: true, force: true });

// ---------- 台账 ----------
console.log("台账（dispatch-log.ndjson）:");
assert(readDispatchLog(dir).length === 0, "无文件 → 空");
const mkEntry = (id: string, status: DispatchEntry["status"], receipt?: string): DispatchEntry =>
  ({ ts: Date.now(), id, tier: "咨询", target: "org-leader", status, ...(receipt !== undefined ? { receipt } : {}), session_id: "relay-uuid-9" });
assert(appendDispatch(mkEntry("d1", "running"), dir) === true, "追加 running");
assert(appendDispatch(mkEntry("d1", "done", "success"), dir) === true, "追加同 id done");
assert(appendDispatch(mkEntry("d2", "running"), dir) === true, "追加第二条 d2");
let log = readDispatchLog(dir);
assert(log.length === 2, "同 id 收敛视图 = 2 条分单");
assert(log.find((e) => e.id === "d1")?.status === "done" && log.find((e) => e.id === "d1")?.receipt === "success", "d1 收敛到 done+receipt");
assert(log.find((e) => e.id === "d2")?.status === "running", "d2 仍 running");
// 垃圾行容忍
writeFileSync(dispatchLogPath(dir), "{{garbage\n\nnot-json\n", { flag: "a" });
log = readDispatchLog(dir);
assert(log.length === 2, "垃圾行/空行跳过不炸");
// max 截尾
for (let i = 0; i < 100; i++) appendDispatch(mkEntry(`bulk-${i}`, "running"), dir);
log = readDispatchLog(dir, 10);
assert(log.length === 10 && log[9].id === "bulk-99" && log[0].id.startsWith("bulk-"), "max 截尾取最后 N 条分单");
// 连续追加顺序性
const dir3 = mkdtempSync(join(tmpdir(), "cc-deck-org-"));
mkdirSync(dir3, { recursive: true });
let allOk = true;
for (let i = 0; i < 100; i++) if (!appendDispatch(mkEntry(`seq-${String(i).padStart(3, "0")}`, "done", `r${i}`), dir3)) allOk = false;
const log3 = readDispatchLog(dir3);
assert(allOk && log3.length === 100, "连续 append 100 次全部成功");
assert(log3.every((e, i, arr) => i === 0 || arr[i - 1].id < e.id), "顺序性：id 按写入序");
rmSync(dir3, { recursive: true, force: true });

// ---------- F5（v8-M3-S2 r-fix，t-841671fc）：CLI 悬空 flag 响亮报错（queue plan 七 flag） ----------
// H2（CLI 卫生二批，t-e68257f0）：同病面扩全——queue write/list/hold/release 四 case 九 flag
// 同款守卫（S2 r-fix 回执「不入本批」节 F5 同病面收敛；write 含 S2 新增 --gid 共 5 flag）。
// 真物化脚本实跑（CCR_ORG_BIN_DIR 沙盒）：旧裸 `shift 2` 在 set -u 下悬空 flag 死于
// 「$2: unbound variable」密码学错误（隔离复刻不带 set -u 时=死循环）；修后=具名「缺值」
// 报错 exit 1。守卫先于 curl——无需活 relay（CCR_TOKEN/CCR_PORT 环境旁路 token/port 闸）。
console.log("CLI 悬空 flag（queue plan 七 flag 守卫）:");
{
  const binDir = mkdtempSync(join(tmpdir(), "ccr-org-bin-"));
  const prevBin = process.env.CCR_ORG_BIN_DIR;
  process.env.CCR_ORG_BIN_DIR = join(binDir, "org"); // 落点=文件路径（ensureOrgCli 直写目标文件，非目录）
  const cli = ensureOrgCli();
  if (prevBin === undefined) delete process.env.CCR_ORG_BIN_DIR; else process.env.CCR_ORG_BIN_DIR = prevBin;
  assert(typeof cli === "string" && !!cli, "CLI 物化成功（CCR_ORG_BIN_DIR 沙盒落点）");
  if (typeof cli === "string" && cli) {
    for (const f of ["cron", "quota", "batch", "window", "expires-hours", "flap-ms", "gid"]) {
      const r = spawnSync("bash", [cli, "queue", "plan", "--batch", "b", `--${f}`], {
        env: { ...process.env, CCR_TOKEN: "t", CCR_PORT: "1", CCR_DATA_DIR: binDir },
        encoding: "utf8", timeout: 15_000,
      });
      assert(r.status === 1 && new RegExp(`--${f} 缺值`).test(r.stderr ?? ""), `--${f} 悬空→具名响亮报错 exit 1（status=${r.status}，err=${(r.stderr ?? "").split("\n")[0]?.slice(0, 48) ?? ""}）`);
    }
    // plan-gate（DEV-176，池件①）：CLI 物化面 batch 长度闸——与服务面（session-manager plan
    // sub / PLAN_BATCH_MAX 单源）同口径：>64 字批名 python 组装段具名拒绝 exit 1（先于 curl
    // ——无需活 relay）；≤64 边界对照过闸（无「过长」报错即证不拦，进到 curl 连接拒为预期）。
    const pg1 = spawnSync("bash", [cli, "queue", "plan", "--cron", "*/5 * * * *", "--batch", "x".repeat(65)], {
      env: { ...process.env, CCR_TOKEN: "t", CCR_PORT: "1", CCR_DATA_DIR: binDir },
      encoding: "utf8", timeout: 15_000,
    });
    assert(pg1.status === 1 && /batch 名过长（帽 64 字/.test(pg1.stderr ?? ""), `queue plan 65 字批名→CLI 闸具名拒绝 exit 1（status=${pg1.status}，err=${(pg1.stderr ?? "").split("\n")[0]?.slice(0, 48) ?? ""}）`);
    const pg2 = spawnSync("bash", [cli, "queue", "plan", "--cron", "*/5 * * * *", "--batch", "x".repeat(64)], {
      env: { ...process.env, CCR_TOKEN: "t", CCR_PORT: "1", CCR_DATA_DIR: binDir },
      encoding: "utf8", timeout: 15_000,
    });
    assert(!(pg2.stderr ?? "").includes("过长"), `queue plan 64 字批名（边界）过闸——无「过长」报错（status=${pg2.status}——进到 curl 连接拒为预期，闸不拦边界值）`);
    // numkey（DEV-183，池件④）：pg2 过闸侧补「真到 curl」证据——CLI 尾 exec curl，连接拒
    // =exit 7＋stderr 含 curl:；非 7 且无 curl: = python 组装段早夭（如 unbound/编码错），
    // 「无过长报错」就可能是死得早而非过闸。与 pg1 拒绝侧对齐，两侧都有终态证据。
    assert(pg2.status === 7 || (pg2.stderr ?? "").includes("curl:"), `queue plan 64 字批名真过闸到 curl（status=7 连接拒或 stderr 含 curl:——实得 status=${pg2.status}，err=${(pg2.stderr ?? "").split("\n")[0]?.slice(0, 48) ?? ""}；非 7 且无 curl: ＝ python 段早夭，过闸证据不成立）`);
    // numkey（DEV-183，池件③）：CLI 物化面 batch 字符集闸——含 ':' 批名 python 组装段具名
    // 拒 exit 1（与服务面同口径：链键 plan-cron:<batch>:<cron> 以 ':' 为分隔符，含冒号批名
    // 使 sib 前缀比对跨批误报）；无冒号对照批名过闸到 curl（charset 闸不拦合法分隔符）。
    const pg3 = spawnSync("bash", [cli, "queue", "plan", "--cron", "*/5 * * * *", "--batch", "a:b"], {
      env: { ...process.env, CCR_TOKEN: "t", CCR_PORT: "1", CCR_DATA_DIR: binDir },
      encoding: "utf8", timeout: 15_000,
    });
    assert(pg3.status === 1 && /batch 名含 ':'/.test(pg3.stderr ?? ""), `queue plan 含 ':' 批名→CLI 闸具名拒绝 exit 1（status=${pg3.status}，err=${(pg3.stderr ?? "").split("\n")[0]?.slice(0, 48) ?? ""}）`);
    const pg4 = spawnSync("bash", [cli, "queue", "plan", "--cron", "*/5 * * * *", "--batch", "a-b"], {
      env: { ...process.env, CCR_TOKEN: "t", CCR_PORT: "1", CCR_DATA_DIR: binDir },
      encoding: "utf8", timeout: 15_000,
    });
    assert(!(pg4.stderr ?? "").includes("含 ':'") && (pg4.status === 7 || (pg4.stderr ?? "").includes("curl:")), `queue plan 无冒号批名（a-b）过闸到 curl（status=${pg4.status}——charset 闸不拦合法分隔符）`);
    // H2：write/list/hold/release 九 flag 同款（悬空=末位无值；write/hold 前置位置参走通入口闸）
    const h2Cases: Array<[string[], string]> = [
      [["queue", "write", "s", "t", "/tmp", "-", "--gid"], "--gid"],
      [["queue", "write", "s", "t", "/tmp", "-", "--batch"], "--batch"],
      [["queue", "write", "s", "t", "/tmp", "-", "--priority"], "--priority"],
      [["queue", "write", "s", "t", "/tmp", "-", "--deps"], "--deps"],
      [["queue", "write", "s", "t", "/tmp", "-", "--estimate"], "--estimate"],
      [["queue", "list", "--status"], "--status"],
      [["queue", "list", "--batch"], "--batch"],
      [["queue", "hold", "some-id", "--reason"], "--reason"],
      [["queue", "release", "--batch"], "--batch"],
    ];
    for (const [args, flag] of h2Cases) {
      const r = spawnSync("bash", [cli, ...args], {
        env: { ...process.env, CCR_TOKEN: "t", CCR_PORT: "1", CCR_DATA_DIR: binDir },
        encoding: "utf8", timeout: 15_000,
      });
      assert(r.status === 1 && new RegExp(`${flag} 缺值`).test(r.stderr ?? ""), `${args.slice(0, 2).join(" ")} ${flag} 悬空→具名响亮报错 exit 1（status=${r.status}，err=${(r.stderr ?? "").split("\n")[0]?.slice(0, 48) ?? ""}）`);
    }
  }
  try { rmSync(binDir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
}

// ---------- DEV-178 池件③：通用尾 ok:false 映射 exit 码（真物化脚本实跑） ----------
// 两层证法（同 test-watchagent ⑤-d 先例——本 CC 执行环境网络层吞 spawn-curl 对监听
// 端口的流量，活服务真链路不可靠）：
//   ①curl 桩（PATH 前置 stub，零网络）：真 CLI 真尾部逻辑对三种响应体映射 exit 码
//     ＋stdout 恒透传（leader-harvest 判 '"ok":true' 在 stdout 的消费面零破坏锚）；
//   ②真 curl 死端口（拒连 rc=7）：网络层失败 exit 原码直通（维持现状非 0）。
console.log("CLI 通用尾 ok:false 映射 exit 码（DEV-178 池件③）:");
{
  const binDir = mkdtempSync(join(tmpdir(), "ccr-org-bin3-"));
  const stubDir = mkdtempSync(join(tmpdir(), "ccr-org-curlstub-"));
  const prevBin = process.env.CCR_ORG_BIN_DIR;
  process.env.CCR_ORG_BIN_DIR = join(binDir, "org");
  const cli = ensureOrgCli();
  if (prevBin === undefined) delete process.env.CCR_ORG_BIN_DIR; else process.env.CCR_ORG_BIN_DIR = prevBin;
  assert(typeof cli === "string" && !!cli, "CLI 物化成功（③ 沙盒落点）");
  if (typeof cli === "string" && cli) {
    // curl 桩：响应体走 env 进、stdout 出、exit 码可调（零网络——尾部判定逻辑真跑）
    writeFileSync(join(stubDir, "curl"), '#!/bin/sh\nprintf \'%s\' "$ORG_STUB_BODY"\nexit "${ORG_STUB_RC:-0}"\n', "utf-8");
    chmodSync(join(stubDir, "curl"), 0o755);
    const runStub = (body: string, rc = 0) => {
      const env = {
        ...process.env, CCR_TOKEN: "t", CCR_PORT: "1", CCR_DATA_DIR: binDir,
        ORG_STUB_BODY: body, ORG_STUB_RC: String(rc),
        PATH: `${stubDir}:${process.env.PATH ?? ""}`,
      } as Record<string, string>;
      return spawnSync("bash", [cli, "status"], { env, encoding: "utf8", timeout: 15_000 });
    };
    // ①-a ok:true → exit 0，stdout 原样透传
    const okBody = '{"ok":true,"data":{"projects":[]}}';
    const ra = runStub(okBody);
    assert(ra.status === 0, `①-a ok:true → exit 0（status=${ra.status}）`);
    assert((ra.stdout ?? "") === okBody, `①-b stdout 恒透传响应体（stdout 消费方零破坏；实得 ${(ra.stdout ?? "").slice(0, 40)}）`);
    // ①-c ok:false → exit 2，stderr 保留服务端 error 原文，stdout 仍透传
    const denyBody = '{"ok":false,"error":"action「x」不开放 HTTP 通道"}';
    const rb = runStub(denyBody);
    assert(rb.status === 2, `①-c ok:false → exit 2 非 0（status=${rb.status}——旧尾 exec curl 此处 0=误判成功）`);
    assert((rb.stderr ?? "").includes("不开放 HTTP 通道"), `①-d stderr 保留服务端 error 原文（实得 ${(rb.stderr ?? "").slice(0, 60)}）`);
    assert((rb.stdout ?? "") === denyBody, "①-e ok:false stdout 仍透传（stdout 消费方双态都在）");
    // ①-f 非 JSON（网关错页）→ exit 3
    const rc3 = runStub("<html>502 Bad Gateway</html>");
    assert(rc3.status === 3 && (rc3.stderr ?? "").includes("响应非 JSON"), `①-f 非 JSON → exit 3（status=${rc3.status}）`);
    // ①-g curl 层失败（rc 5 模拟代理拒）→ 原码直通非 0
    const rnet = runStub("", 5);
    assert(rnet.status === 5, `①-g curl 层失败 exit 原码直通（status=${rnet.status}）`);
    // ② 真 curl 死端口（PATH 无桩）：拒连 rc=7 直通（现状维持锚）
    const envReal = { ...process.env, CCR_TOKEN: "t", CCR_PORT: "1", CCR_DATA_DIR: binDir, no_proxy: "*", NO_PROXY: "*" } as Record<string, string>;
    for (const k of ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"]) delete envReal[k];
    const r7 = spawnSync("bash", [cli, "status"], { env: envReal, encoding: "utf8", timeout: 15_000 });
    assert(r7.status === 7, `② 真拒连 rc=7 原码直通（status=${r7.status}——网络层失败维持非 0）`);
  }
  try { rmSync(binDir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
  try { rmSync(stubDir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
}

// ---------- DEV-188（DEV-182 正审 F2＋F3）：物化模板 bash 语义断言（转义层坏形） ----------
// 现有测试只到 bash -n 语法闸（watchagent ⑩）与执行轨迹层，拦不住「TS 模板里的 \"
// 物化成裸引号」这类语法合法但 bash 语义坏的坏形。本段物化模板到临时位实跑两行：
//   ①log-append 无参路径：usage 文案必须可见（echo >&2 走 stderr）且无重定向失败报错
//     ——坏形下 <做了什么> 被 bash 解析成输入重定向，usage 丢失，只剩
//     「No such file or directory」困惑报错（参数守卫仍 exit 1）；
//   ②dispatch --remote 轮询腿 xmsg-status：伪服务端（curl 桩 PATH 前置收数——本 CC
//     执行环境网络层吞 spawn-curl 对监听端口流量，同 DEV-178 池件③两层证法先例）
//     按真 relay 口径校验请求体，请求 JSON 必须可被 python3 json.loads 解析且字段
//     完整——坏形下引号被剥成 {action:xmsg-status,...} 非法 JSON，服务端恒拒 →
//     25s 挂满误报「在途」exit 4（伪服务端复刻该口径，坏形下本断言直接见到 exit 4）。
console.log("CLI 物化模板 bash 语义（DEV-188）:");
{
  const binDir = mkdtempSync(join(tmpdir(), "ccr-org-bin4-"));
  const stubDir = mkdtempSync(join(tmpdir(), "ccr-org-xmsgstub-"));
  const cwdDir = mkdtempSync(join(tmpdir(), "ccr-org-cwd-"));
  const prevBin = process.env.CCR_ORG_BIN_DIR;
  process.env.CCR_ORG_BIN_DIR = join(binDir, "org");
  const cli = ensureOrgCli();
  if (prevBin === undefined) delete process.env.CCR_ORG_BIN_DIR; else process.env.CCR_ORG_BIN_DIR = prevBin;
  assert(typeof cli === "string" && !!cli, "CLI 物化成功（DEV-188 沙盒落点）");
  if (typeof cli === "string" && cli) {
    // ① log-append 无参：usage 可见 + 无「No such file」重定向失败（cwd=空临时目录，
    //    杜绝文件名恰为「做了什么」的文件在场干扰坏形复刻）
    const r1 = spawnSync("bash", [cli, "log-append"], {
      env: { ...process.env, CCR_TOKEN: "t", CCR_PORT: "1", CCR_DATA_DIR: binDir },
      encoding: "utf8", timeout: 15_000, cwd: cwdDir,
    });
    const err1 = r1.stderr ?? "";
    assert(r1.status === 1, `①-a 无参 exit 1（参数守卫两形都在；status=${r1.status}）`);
    assert(err1.includes("用法: org log-append"), `①-b usage 文案可见（echo >&2 落 stderr——坏形被重定向吞；实得「${err1.split("\n")[0]?.slice(0, 48) ?? ""}」）`);
    assert(err1.includes("<做了什么>"), `①-c 占位符 <做了什么> 完整在案（坏形=被解析成输入重定向文件名）`);
    assert(!err1.includes("No such file or directory"), `①-d 无「No such file or directory」困惑报错（坏形实得「${err1.split("\n")[0]?.slice(0, 48) ?? ""}」）`);
    // ② dispatch --remote 轮询腿：伪服务端收数断言请求 JSON（stub 同真 relay 口径：
    //    非法 JSON → ok:false 无 state → CLI 25 轮挂满 exit 4）
    const capture = join(stubDir, "capture.ndjson");
    writeFileSync(join(stubDir, "curl"), [
      "#!/bin/sh",
      'payload=""; prev=""',
      'for a in "$@"; do if [ "$prev" = "--data-binary" ]; then payload="$a"; fi; prev="$a"; done',
      'if [ -n "${ORG_STUB_CAPTURE:-}" ]; then printf \'%s\\n\' "$payload" >> "$ORG_STUB_CAPTURE"; fi',
      "if printf '%s' \"$payload\" | python3 -c 'import json,sys; json.load(sys.stdin)' 2>/dev/null; then",
      '  case "$payload" in',
      "    *xmsg-status*) printf '%s' '{\"ok\":true,\"data\":{\"state\":\"injected\"}}' ;;",
      "    *) printf '%s' '{\"ok\":true,\"data\":{\"msg_id\":\"mid-stub-7\"}}' ;;",
      "  esac",
      "else",
      "  printf '%s' '{\"ok\":false,\"error\":\"stub: request body is not valid JSON\"}'",
      "fi",
      "exit 0",
    ].join("\n"), "utf-8");
    chmodSync(join(stubDir, "curl"), 0o755);
    const r2 = spawnSync("bash", [cli, "dispatch", "--remote", "dev-stub", "/tmp/anchor-x", "DEV-188 夜间验证任务"], {
      env: {
        ...process.env, CCR_TOKEN: "t", CCR_PORT: "1", CCR_DATA_DIR: binDir,
        ORG_STUB_CAPTURE: capture, PATH: `${stubDir}:${process.env.PATH ?? ""}`,
      } as Record<string, string>,
      encoding: "utf8", timeout: 60_000,
    });
    assert(r2.status === 0 && (r2.stdout ?? "").includes("xmsg injected"), `②-a 轮询腿到达 injected 终态 exit 0（坏形=伪服务端同真 relay 口径恒拒 → 25s 挂满误报在途；实得 status=${r2.status} out「${(r2.stdout ?? "").split("\n")[0]?.slice(0, 48) ?? ""}」）`);
    const lines = readFileSync(capture, "utf-8").split("\n").filter(Boolean);
    assert(lines.length === 2, `②-b 伪服务端收到两笔请求（dispatch-remote ＋ xmsg-status；实得 ${lines.length} 笔）`);
    // ②-c~②-e：xmsg-status 请求体 python3 json.loads 真解析 ＋ 字段完整（与真 relay 同判据）
    const py = spawnSync("python3", ["-c", "import json,sys\nd = json.loads(sys.stdin.read())\nprint(d.get('action'), d.get('msg_id'))"], { input: lines[1] ?? "", encoding: "utf8", timeout: 10_000 });
    assert(py.status === 0, `②-c xmsg-status 请求体可被 python3 json.loads 解析（坏形=引号被剥 {action:xmsg-status,...} 非法 JSON；stderr「${(py.stderr ?? "").trim().slice(0, 60)}」）`);
    const pyFields = (py.stdout ?? "").trim().split(" ");
    assert(pyFields[0] === "xmsg-status", `②-d action 字段完整（实得「${pyFields[0]}」）`);
    assert(pyFields[1] === "mid-stub-7", `②-e msg_id 字段完整往返（实得「${pyFields[1]}」）`);
  }
  try { rmSync(binDir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
  try { rmSync(stubDir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
  try { rmSync(cwdDir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
}

// ---------- DEV-192：ensureOrgCli 沙盒隔离闸（CCR_DATA_DIR-only 禁写生产位） ----------
// 修前红锚：CCR_DATA_DIR-only 沙盒（无 CCR_ORG_DIR/CCR_ORG_BIN_DIR——常见测试 relay
// 形态）触发物化时，落点仍解析到生产位 ~/.cc-deck/bin/org 且整文件覆写为进程自带模板
// ——12-06 21:09:05 生产位被 DEV-176 时代模板覆写回坏形即此机制（DEV-191 反方 P2-2）。
// 生产位全程零接触：HOME 覆写到 mkdtemp 替身家，「生产位」＝替身家内路径，断言锚定
// 替身字节/mtime 不变（修前红=①②③：基线上替身被覆写/落点=替身而非沙盒）。
// 修后口径与 orgDir() 的 W-SANDBOXFIX 联动同构：物化随 data 目录走（<CCR_DATA_DIR>/bin/org）。
console.log("ensureOrgCli 沙盒隔离闸（DEV-192）:");
{
  const prevHome = process.env.HOME;
  const prevData = process.env.CCR_DATA_DIR;
  const prevOrgDir = process.env.CCR_ORG_DIR;
  const prevBin = process.env.CCR_ORG_BIN_DIR;
  const prodHome = mkdtempSync(join(tmpdir(), "ccr-org-prodhome-"));
  const dataDir = mkdtempSync(join(tmpdir(), "ccr-org-data-"));
  const prodStandin = join(prodHome, ".cc-deck", "bin", "org");
  const SENTINEL = "PROD-STANDIN-SENTINEL\n";
  mkdirSync(join(prodHome, ".cc-deck", "bin"), { recursive: true });
  writeFileSync(prodStandin, SENTINEL, "utf-8");
  const mtimeBefore = statSync(prodStandin).mtimeMs;
  process.env.HOME = prodHome; // os.homedir() 读 $HOME——生产位随替身家走（真生产位零接触）
  process.env.CCR_DATA_DIR = dataDir;
  delete process.env.CCR_ORG_DIR;
  delete process.env.CCR_ORG_BIN_DIR;
  const sandboxCli = ensureOrgCli();
  assert(readFileSync(prodStandin, "utf-8") === SENTINEL, "① 生产位替身零触碰（字节不变——修前红：整文件被进程模板覆写）");
  assert(statSync(prodStandin).mtimeMs === mtimeBefore, "② 生产位替身 mtime 不变（零写动作）");
  assert(sandboxCli === join(dataDir, "bin", "org"), `③ 物化落点=沙盒 <CCR_DATA_DIR>/bin/org（实得 ${sandboxCli}）`);
  assert(!!sandboxCli && readFileSync(sandboxCli, "utf-8").includes("矩阵式团队分诊 CLI"), "④ 沙盒位物化出真模板（CLI 可用不失联——模板经 CCR_DATA_DIR env 自发现）");
  // 对照 A：CCR_DATA_DIR=生产缺省同值（内嵌 relay 显式 set 形态）→ 非隔离，仍物化生产位
  process.env.CCR_DATA_DIR = join(prodHome, ".cc-deck", "data");
  writeFileSync(prodStandin, SENTINEL, "utf-8"); // 替身重置哨兵（隔离态断言已收，此段验非隔离态）
  const prodCli = ensureOrgCli();
  assert(prodCli === prodStandin, `⑤ CCR_DATA_DIR=生产缺省同值 → 非隔离，落点仍生产位（isDataDirIsolated 同口径；实得 ${prodCli}）`);
  assert(readFileSync(prodStandin, "utf-8").includes("矩阵式团队分诊 CLI"), "⑥ 非隔离形态物化成功（正常形态对照——同值不算隔离不误伤生产内嵌 relay）");
  // 对照 B：显式 CCR_ORG_BIN_DIR 优先于沙盒重定向（既有口径不变）
  const explicitDir = mkdtempSync(join(tmpdir(), "ccr-org-explicit-"));
  process.env.CCR_DATA_DIR = dataDir;
  process.env.CCR_ORG_BIN_DIR = join(explicitDir, "org");
  assert(ensureOrgCli() === join(explicitDir, "org"), "⑦ CCR_ORG_BIN_DIR 显式指定优先于沙盒重定向（既有测试口径不变）");
  // 对照 C：CCR_ORG_DIR 在场仍跳过（原口径不动，与 CCR_DATA_DIR 并存时同）
  delete process.env.CCR_ORG_BIN_DIR;
  process.env.CCR_ORG_DIR = join(dataDir, "org-x");
  assert(ensureOrgCli() === null, "⑧ CCR_ORG_DIR 覆盖态仍跳过物化（不碰任何家目录——原口径零改动）");
  // 还原（后续段零波及）
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  if (prevData === undefined) delete process.env.CCR_DATA_DIR; else process.env.CCR_DATA_DIR = prevData;
  if (prevOrgDir === undefined) delete process.env.CCR_ORG_DIR; else process.env.CCR_ORG_DIR = prevOrgDir;
  if (prevBin === undefined) delete process.env.CCR_ORG_BIN_DIR; else process.env.CCR_ORG_BIN_DIR = prevBin;
  try { rmSync(prodHome, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
  try { rmSync(explicitDir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
}

// ---------- DEV-197 件①：ensureUserClaudeBroadcast 隔离对齐（CCR_DATA_DIR-only 禁写真用户家） ----------
// 修前红锚（DEV-192 回执 P3-新①）：跳过条件只认 CCR_ORG_DIR||CCR_ORG_BIN_DIR，不认
// isDataDirIsolated()——CCR_DATA_DIR-only 沙盒 relay 在未种子机器（无 marker）上写真
// 用户 ~/.claude/CLAUDE.md 广播段。生产位全程零接触：HOME 覆写到 mkdtemp 替身家，
// 「用户家」＝替身家内路径（os.homedir() 读 $HOME）。处置口径＝跳过＋once 告警（非
// ensureOrgCli 的随沙盒走——广播段唯一消费通道是真用户家文件，写沙盒=死字节）。
console.log("ensureUserClaudeBroadcast 隔离闸（DEV-197 件①）:");
{
  const prevHome = process.env.HOME;
  const prevData = process.env.CCR_DATA_DIR;
  const prevOrgDir = process.env.CCR_ORG_DIR;
  const prevBin = process.env.CCR_ORG_BIN_DIR;
  const standin = mkdtempSync(join(tmpdir(), "ccr-org-bcast-home-"));
  const dataDir = mkdtempSync(join(tmpdir(), "ccr-org-bcast-data-"));
  const standinMd = join(standin, ".claude", "CLAUDE.md");
  const standinMarker = join(standin, ".claude", ".cc-deck-org-broadcast-seeded");
  mkdirSync(join(standin, ".claude"), { recursive: true });
  writeFileSync(standinMd, "用户既有内容\n", "utf-8");
  const mtimeBefore = statSync(standinMd).mtimeMs;
  process.env.HOME = standin; // os.homedir() 读 $HOME——用户家随替身家走（真家零接触）
  process.env.CCR_DATA_DIR = dataDir;
  delete process.env.CCR_ORG_DIR;
  delete process.env.CCR_ORG_BIN_DIR;
  const r1 = ensureUserClaudeBroadcast();
  assert(readFileSync(standinMd, "utf-8") === "用户既有内容\n", "① CCR_DATA_DIR-only 隔离态：替身 ~/.claude/CLAUDE.md 零触碰（字节不变——修前红：广播段被追加）");
  assert(!existsSync(standinMarker), "② 隔离态不落种子 marker（修前红：marker 被写入）");
  assert(r1 === false, `③ 隔离态返回 false（跳过不种子——实得 ${r1}）`);
  // 已种子形态（marker 在场）行为不变：隔离分支与其早退等价（均 false 零写），锚死语义
  writeFileSync(standinMarker, "123", "utf-8");
  const mtimeBefore2 = statSync(standinMd).mtimeMs;
  assert(ensureUserClaudeBroadcast() === false && statSync(standinMd).mtimeMs === mtimeBefore2, "④ 已种子形态（marker 在场）零写动作不变（早退口径不动）");
  rmSync(standinMarker, { force: true });
  // 正常形态对照：CCR_DATA_DIR 未设 → 非隔离，种子正常落替身家（隔离闸不误伤生产形态）
  delete process.env.CCR_DATA_DIR;
  const r2 = ensureUserClaudeBroadcast();
  assert(r2 === true && readFileSync(standinMd, "utf-8").includes(USER_CLAUDE_BROADCAST_MARKER), "⑤ 非隔离正常形态仍正常种子（广播段落替身家——生产形态不误伤）");
  assert(existsSync(standinMarker), "⑥ 正常形态种子 marker 落盘");
  // 显式形态对照：CCR_ORG_DIR / CCR_ORG_BIN_DIR 在场仍跳过（既有口径零改动——与 CCR_DATA_DIR 并存时同）
  writeFileSync(standinMd, "用户既有内容\n", "utf-8");
  rmSync(standinMarker, { force: true });
  const mtimeBefore3 = statSync(standinMd).mtimeMs;
  process.env.CCR_DATA_DIR = dataDir;
  process.env.CCR_ORG_DIR = join(dataDir, "org-x");
  assert(ensureUserClaudeBroadcast() === false && statSync(standinMd).mtimeMs === mtimeBefore3, "⑦ CCR_ORG_DIR 覆盖态仍跳过（零写——原口径不动）");
  delete process.env.CCR_ORG_DIR;
  process.env.CCR_ORG_BIN_DIR = join(dataDir, "bin", "org");
  assert(ensureUserClaudeBroadcast() === false && statSync(standinMd).mtimeMs === mtimeBefore3, "⑧ CCR_ORG_BIN_DIR 显式形态仍跳过（零写——原口径不动）");
  // 还原（后续段零波及）
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  if (prevData === undefined) delete process.env.CCR_DATA_DIR; else process.env.CCR_DATA_DIR = prevData;
  if (prevOrgDir === undefined) delete process.env.CCR_ORG_DIR; else process.env.CCR_ORG_DIR = prevOrgDir;
  if (prevBin === undefined) delete process.env.CCR_ORG_BIN_DIR; else process.env.CCR_ORG_BIN_DIR = prevBin;
  try { rmSync(standin, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
}

// ---------- DEV-197 件②：planBatchColonDeny 单源判定（plan 面 --batch 与 HTTP arm rule_action.batch 同源） ----------
console.log("planBatchColonDeny 批名字符集单源（DEV-197 件②）:");
{
  const d1 = planBatchColonDeny("a:b");
  assert(d1 !== null && d1.includes("含 ':'") && d1.includes("位置 2 字起"), `① 拒 ':' 批名且位置具名（实得 ${JSON.stringify(d1?.slice(0, 24))}）`);
  assert(planBatchColonDeny("a-b.c_1") === null && planBatchColonDeny("") === null, "② 合法批名（'-'/'.'/'_'）与空串过闸返回 null");
  // 单源锚：plan 面 / HTTP arm 面 consume 同一函数（改判定只动 org.ts 一处——防三面漂移）
  const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  const smSrc = readFileSync(join(srcDir, "session-manager.ts"), "utf-8");
  assert(smSrc.includes("planBatchColonDeny(batch)"), "③ plan 面（session-manager --batch）消费同一判定函数（单源不漂移）");
  const waSrc = readFileSync(join(srcDir, "wakeup-api.ts"), "utf-8");
  assert(waSrc.includes("planBatchColonDeny(aBatch)"), "④ HTTP arm 面（wakeup-api rule_action.batch）消费同一判定函数");
}


// ---------- hygiene2（DEV-200 件①）：ensureOrgCli 缺省分支测试硬闸镜像 ----------
// DEV-195 反方 P3-①：orgDir 缺省分支（org.ts :136）有 assertTestNotTouchingProd
//（DL-P1-9），同 env 下 ensureOrgCli 缺省分支（非隔离、无 CCR_ORG_DIR/CCR_ORG_BIN_DIR）
// 静默物化生产位 ~/.cc-deck/bin/org——测试语境无钉形态仍敞开。补镜像后锚两态：
//   ①抛闸态：test-* runner × 替身生产家（data 标记在场＝productionDataPresent 真）
//     × 缺省形态 → 抛错拒跑且零写动作（fail-fast 先于 mkdir/write——真生产位全程
//     零接触，HOME 覆写替身家）；
//   ②静默态：替身家空壳（无数据标记，CI runner 自建家同构）→ 硬闸静默、缺省物化
//     照常落替身家（既有钉档/空壳形态零扰动）。
console.log("ensureOrgCli 缺省分支测试硬闸镜像（DEV-200 件①）:");
{
  const prevHome = process.env.HOME;
  const prevData = process.env.CCR_DATA_DIR;
  const prevOrgDir = process.env.CCR_ORG_DIR;
  const prevBin = process.env.CCR_ORG_BIN_DIR;
  const prevExempt = process.env.CCR_TEST_PROD_DATA_OK;
  // ① 抛闸态：替身生产家带数据标记 + 缺省形态（三无：CCR_DATA_DIR/CCR_ORG_DIR/CCR_ORG_BIN_DIR）
  const gateHome = mkdtempSync(join(tmpdir(), "ccr-orgcli-gate-"));
  mkdirSync(join(gateHome, ".cc-deck", "data"), { recursive: true });
  writeFileSync(join(gateHome, ".cc-deck", "data", "cc-deck.sqlite3"), "PROD-DATA-MARKER", "utf-8");
  process.env.HOME = gateHome; // os.homedir() 读 $HOME——生产位随替身家走（真生产位零接触）
  delete process.env.CCR_DATA_DIR;
  delete process.env.CCR_ORG_DIR;
  delete process.env.CCR_ORG_BIN_DIR;
  delete process.env.CCR_TEST_PROD_DATA_OK;
  const thrown = (() => { try { ensureOrgCli(); return null; } catch (e) { return e instanceof Error ? e.message : String(e); } })();
  assert(thrown !== null && thrown.includes("ensureOrgCli") && thrown.includes("测试进程解析"), `① 测试语境缺省形态抛闸拒跑（orgDir :136 同款镜像；实得 ${thrown ? thrown.slice(0, 60) : "未抛——静默物化生产位"}）`);
  assert(!existsSync(join(gateHome, ".cc-deck", "bin")), "①-b 抛闸不带写动作（bin 零物化——fail-fast 先于 mkdirSync/writeFileSync）");
  // ② 静默态：替身家空壳（无数据标记）→ 硬闸静默，缺省物化照常（CI/钉档形态零扰动）
  const shellHome = mkdtempSync(join(tmpdir(), "ccr-orgcli-shell-"));
  process.env.HOME = shellHome;
  const cli = ensureOrgCli();
  assert(cli === join(shellHome, ".cc-deck", "bin", "org"), `② 空壳替身家硬闸静默、缺省物化照常（实得 ${cli}）`);
  assert(!!cli && readFileSync(cli, "utf-8").includes("矩阵式团队分诊 CLI"), "②-b 物化出真模板（合法形态不受扰——P1-1 返修口径：空壳家不是生产数据）");
  // 还原（后续段零波及）
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  if (prevData === undefined) delete process.env.CCR_DATA_DIR; else process.env.CCR_DATA_DIR = prevData;
  if (prevOrgDir === undefined) delete process.env.CCR_ORG_DIR; else process.env.CCR_ORG_DIR = prevOrgDir;
  if (prevBin === undefined) delete process.env.CCR_ORG_BIN_DIR; else process.env.CCR_ORG_BIN_DIR = prevBin;
  if (prevExempt === undefined) delete process.env.CCR_TEST_PROD_DATA_OK; else process.env.CCR_TEST_PROD_DATA_OK = prevExempt;
  try { rmSync(gateHome, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
  try { rmSync(shellHome, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
}

// ---------- hygiene4（DEV-207＝DEV-203 反方 P2/P3 转产）：org 家族生产写旋钮收口 ----------
// 修前红锚（探针 K1/K2a/K2b 实锤转正式）：CCR_ORG_BIN_DIR 显式分支与 isDataDirIsolated
// 分支（orgDir/ensureOrgCli 双镜像）是 org 家族仅存的无闸生产写旋钮——测试语境 × 生产
// 数据在场 × env 指进生产家时无抛直写（K1：bin/org 模板整文件覆写；K2a：org 台账落
// 生产 org；K2b：bin/org 落生产家），同 env 下 resolveDataDir 有闸（K2c）＝三写口不同判。
// 修后口径：三处镜像 assertTestNotTouchingProd（件①=orgDir 显式 CCR_ORG_DIR 分支 :124
// 同款；件②=resolveDataDir 同闸），K2c 一致性锚三写口同 env 同判。生产位全程零接触：
// HOME 覆写到带数据标记的替身生产家（DEV-200 手法——productionDataPresent 真判，
// 不豁免不 waiver），哨兵锚定替身字节/mtime 不变。
console.log("org 家族生产写旋钮收口（DEV-207）:");
{
  const prevHome = process.env.HOME;
  const prevData = process.env.CCR_DATA_DIR;
  const prevOrgDir = process.env.CCR_ORG_DIR;
  const prevBin = process.env.CCR_ORG_BIN_DIR;
  const prevExempt = process.env.CCR_TEST_PROD_DATA_OK;
  const { resolveDataDir } = await import("../src/config.js");
  const thrownBy = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e) { return e instanceof Error ? e.message : String(e); } };
  // 替身生产家：data 承载物在场（productionDataPresent 真判）＋ bin/org 哨兵（零触碰锚）
  const gateHome = mkdtempSync(join(tmpdir(), "ccr-org-h4-gate-"));
  mkdirSync(join(gateHome, ".cc-deck", "data"), { recursive: true });
  writeFileSync(join(gateHome, ".cc-deck", "data", "cc-deck.sqlite3"), "PROD-DATA-MARKER", "utf-8");
  mkdirSync(join(gateHome, ".cc-deck", "bin"), { recursive: true });
  const prodBinOrg = join(gateHome, ".cc-deck", "bin", "org");
  writeFileSync(prodBinOrg, "PROD-BIN-SENTINEL\n", "utf-8");
  const mtimeBefore = statSync(prodBinOrg).mtimeMs;
  process.env.HOME = gateHome; // os.homedir() 读 $HOME——生产位随替身家走（真生产位零接触）
  delete process.env.CCR_ORG_DIR;
  delete process.env.CCR_ORG_BIN_DIR;
  delete process.env.CCR_TEST_PROD_DATA_OK;

  // K1（件① P2）：CCR_ORG_BIN_DIR 显式指（替身）生产家 → 抛闸拒跑＋零写动作
  process.env.CCR_ORG_BIN_DIR = prodBinOrg;
  const k1 = thrownBy(() => ensureOrgCli());
  assert(k1 !== null && k1.includes("ensureOrgCli") && k1.includes("测试进程解析"), `K1 显式 CCR_ORG_BIN_DIR 指生产家抛闸拒跑（修前红：无抛直写覆写模板；实得 ${k1 ? k1.slice(0, 60) : "未抛"}）`);
  assert(readFileSync(prodBinOrg, "utf-8") === "PROD-BIN-SENTINEL\n" && statSync(prodBinOrg).mtimeMs === mtimeBefore, "K1-b 生产位替身零触碰（字节+mtime 不变——修前红：哨兵被进程模板覆写；抛须先于 writeFileSync）");
  // K1-对照①：同旋钮钉沙盒路径（test-watchagent.ts:49 合法钉档形态）→ 闸静默、物化照常
  const okBin = mkdtempSync(join(tmpdir(), "ccr-org-h4-okbin-"));
  process.env.CCR_ORG_BIN_DIR = join(okBin, "bin", "org");
  assert(ensureOrgCli() === join(okBin, "bin", "org"), "K1-c 钉沙盒路径不受扰、物化照常（拦的是钉错位置，不是旋钮本身）");
  // K1-对照②：空串=禁用语义（原口径）→ 不受闸扰仍返回 null
  process.env.CCR_ORG_BIN_DIR = "";
  assert(ensureOrgCli() === null, "K1-d 空串禁用语义不变（闸不吞原语义——空串非生产家路径本就静默）");
  delete process.env.CCR_ORG_BIN_DIR;

  // K2a/K2b/K2c（件② P3）：CCR_DATA_DIR 指生产家内但≠缺省值 → 三写口同 env 同判
  process.env.CCR_DATA_DIR = join(gateHome, ".cc-deck", "data-misplaced");
  const k2a = thrownBy(() => orgDir());
  assert(k2a !== null && k2a.includes("orgDir") && k2a.includes("测试进程解析"), `K2a orgDir 隔离分支抛闸（修前红：直写生产 org；实得 ${k2a ? k2a.slice(0, 60) : "未抛"}）`);
  const k2b = thrownBy(() => ensureOrgCli());
  assert(k2b !== null && k2b.includes("ensureOrgCli") && k2b.includes("测试进程解析"), `K2b ensureOrgCli 隔离分支抛闸（修前红：直写生产 bin/org；实得 ${k2b ? k2b.slice(0, 60) : "未抛"}）`);
  const k2c = thrownBy(() => resolveDataDir());
  assert(k2c !== null && k2c.includes("dataDir"), "K2c resolveDataDir 同 env 已有闸（既有口径锚）");
  assert(k1 !== null && k2a !== null && k2b !== null && k2c !== null, "K2c-b 一致性锚：三写口同 env 同判（dataDir/orgDir/ensureOrgCli 全抛；修前红：org 家族两口无闸）");
  assert(readFileSync(prodBinOrg, "utf-8") === "PROD-BIN-SENTINEL\n" && statSync(prodBinOrg).mtimeMs === mtimeBefore, "K2-b 生产位替身零触碰（两口全抛＝零写动作）");
  // K2-对照：CCR_DATA_DIR 钉真沙盒（合法隔离形态）→ 三口全静默、联动照常
  const sandData = mkdtempSync(join(tmpdir(), "ccr-org-h4-sanddata-"));
  process.env.CCR_DATA_DIR = sandData;
  assert(orgDir() === join(sandData, "org"), "K2-c 隔离沙盒 orgDir 联动照常（W-SANDBOXFIX 口径零回归）");
  assert(ensureOrgCli() === join(sandData, "bin", "org"), "K2-d 隔离沙盒物化照常（DEV-192 联动口径零回归）");
  assert(resolveDataDir() === sandData, "K2-e resolveDataDir 沙盒照常（三口同判不误伤合法形态）");

  // 还原（后续段零波及）
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  if (prevData === undefined) delete process.env.CCR_DATA_DIR; else process.env.CCR_DATA_DIR = prevData;
  if (prevOrgDir === undefined) delete process.env.CCR_ORG_DIR; else process.env.CCR_ORG_DIR = prevOrgDir;
  if (prevBin === undefined) delete process.env.CCR_ORG_BIN_DIR; else process.env.CCR_ORG_BIN_DIR = prevBin;
  if (prevExempt === undefined) delete process.env.CCR_TEST_PROD_DATA_OK; else process.env.CCR_TEST_PROD_DATA_OK = prevExempt;
  try { rmSync(gateHome, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
  try { rmSync(okBin, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
  try { rmSync(sandData, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
}

// ---------- DEV-217 件①：artifactsDir 第四口闸镜像（appendDispatch 终态钩子咽喉） ----------
// DEV-214 F1 转产：artifacts 落点缺省=~/.cc-deck/artifacts（生产家内、同 CCR_* env
// 旋钮家族、原无闸且 artifacts 写不算 productionDataPresent marker＝结构性盲区）；
// 本套件 d1 段实锤经 appendDispatch 终态归档覆写生产 dispatch-runs/d1/*。补闸后锚
// 两态（ensureOrgCli 段同款手法，HOME 替身家——真生产位零接触）：
//   ①抛闸态：test-* runner × 替身生产家（data 标记在场）× CCR_ARTIFACTS_DIR 未钉
//     → 终态行在 appendDispatch 咽喉处抛错拒跑（闸穿出 archiveDispatchTerminal 的
//     尽力而为吞错——真拦=红，不是 warn 后静默跳归档）且替身家 artifacts 零物化；
//   ②静默态：替身家空壳（无数据标记，CI runner 自建家同构）→ 闸静默、终态归档
//     照常落替身家（run_ref 回填——合法形态不受扰，CI 恒绿口径锚死）。
console.log("artifactsDir 第四口闸镜像（DEV-217 件①）:");
{
  const prevHome = process.env.HOME;
  const prevArt = process.env.CCR_ARTIFACTS_DIR;
  const prevData = process.env.CCR_DATA_DIR;
  const prevExempt = process.env.CCR_TEST_PROD_DATA_OK;
  // ① 抛闸态：替身生产家带数据标记 + CCR_ARTIFACTS_DIR 未钉（缺省解析形态）
  const gateHome = mkdtempSync(join(tmpdir(), "ccr-art-gate-"));
  mkdirSync(join(gateHome, ".cc-deck", "data"), { recursive: true });
  writeFileSync(join(gateHome, ".cc-deck", "data", "cc-deck.sqlite3"), "PROD-DATA-MARKER", "utf-8");
  process.env.HOME = gateHome; // os.homedir() 读 $HOME——生产位随替身家走（真生产位零接触）
  delete process.env.CCR_ARTIFACTS_DIR;
  delete process.env.CCR_TEST_PROD_DATA_OK;
  const gateOrg = mkdtempSync(join(tmpdir(), "ccr-art-gate-org-"));
  const thrown = (() => { try { appendDispatch(mkEntry("dev217-gate", "done", "success"), gateOrg); return null; } catch (e) { return e instanceof Error ? e.message : String(e); } })();
  assert(thrown !== null && thrown.includes("artifactsDir") && thrown.includes("测试进程解析"), `① 终态行咽喉抛闸拒跑（artifactsDir 面，穿出尽力而为吞错；实得 ${thrown ? thrown.slice(0, 60) : "未抛——直写生产 artifacts"}）`);
  assert(!existsSync(join(gateHome, ".cc-deck", "artifacts")), "①-b 抛闸不带写动作（artifacts 零物化——fail-fast 先于 mkdirSync/writeFileSync）");
  // ② 静默态：替身家空壳（无数据标记）→ 闸静默，终态归档照常（CI/钉档形态零扰动）
  const shellHome = mkdtempSync(join(tmpdir(), "ccr-art-shell-"));
  const shellOrg = mkdtempSync(join(tmpdir(), "ccr-art-shell-org-"));
  const shellData = mkdtempSync(join(tmpdir(), "ccr-art-shell-data-"));
  process.env.HOME = shellHome;
  process.env.CCR_DATA_DIR = shellData; // 归档链 events 切片源随沙盒走（缺省 cwd/data 也可，钉死防漂）
  appendDispatch(mkEntry("dev217-shell", "running"), shellOrg);
  appendDispatch(mkEntry("dev217-shell", "done", "success"), shellOrg);
  const shellRun = join(shellHome, ".cc-deck", "artifacts", "dispatch-runs", "dev217-shell");
  assert(existsSync(join(shellRun, "terminal-stats.json")) && existsSync(join(shellRun, "events-slice.ndjson.gz")), "② 空壳替身家硬闸静默、终态归档照常落替身家（terminal-stats+events-slice 真产出）");
  assert(readDispatchLog(shellOrg).find((e) => e.id === "dev217-shell")?.run_ref === "dispatch-runs/dev217-shell", "②-b 终态行 run_ref 回填（归档链完整——P1-1 口径：空壳家不是生产数据）");
  // 还原（后续段零波及）
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  if (prevArt === undefined) delete process.env.CCR_ARTIFACTS_DIR; else process.env.CCR_ARTIFACTS_DIR = prevArt;
  if (prevData === undefined) delete process.env.CCR_DATA_DIR; else process.env.CCR_DATA_DIR = prevData;
  if (prevExempt === undefined) delete process.env.CCR_TEST_PROD_DATA_OK; else process.env.CCR_TEST_PROD_DATA_OK = prevExempt;
  for (const t of [gateHome, gateOrg, shellHome, shellOrg, shellData]) { try { rmSync(t, { recursive: true, force: true }); } catch { /* 尽力而为 */ } }
}

// ---------- 收尾 ----------
rmSync(dir, { recursive: true, force: true });
rmSync(artDir, { recursive: true, force: true });
console.log(`\n${fail === 0 ? "PASS" : "FAIL"}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
