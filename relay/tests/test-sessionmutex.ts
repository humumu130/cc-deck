// W-SESSIONMUTEX 断言件（1105 晨，撞车三部曲根治；**复活重放**——PR #29 裁决方案①
// 变体，从 dev a007e7e1 重放，非原分支 rebase）：
//   A 守卫单点：sessionTwinWhy 判据（resume-in-flight 窗内/orphan-alive 探测活/
//   内存 agent 在≠孪生[接管语义放行]/pid 已死放行/CCR_TWIN_PROBE=0 逃生阀/
//   **A6 活 pid×映像不符=放行**——复活重放必修点②：pid 探测映像校验）
//   B resumeAgent 兜底闸：同 sid 双进程（真链：fixture spawn→onInit 边回写
//     state.cli_pid[A 审 P0 修复面]→模拟重启 agent=null→孤儿 pid=本测试进程=必活）
//     →第二实例拒拉起+twinBlock 标记；autoRevive 选人跳过；reviveSaved 头部守卫
//     （R1 P1-1 单点）；target_sid 派单孪生拒=挂起待裁决（R1 P2-2）
//   C 树锁 pid 细粒度：cli_pid 透传三口（write/read/acquire）+pid 差异读侧可见
//   D R1 真链组：onInit 回写落盘帧（events.ndjson cli_pid 在=重启回放源）+树锁
//     pid 写入边（自己锁回写/他人锁不动/窗不续）+文本锚（D7/D8 钉两必修点在源）
// 事故锚：bootfast 1331/81905/2223 三活进程同 --resume 互踩（1104 夜实录——
// relay 重启后内存 agent 丢+外部进程活=autoRevive 叠加实例的真形态）。
// R1（t-d71f1382）：A 审 P0（managed pid 源缺失）+P1×2（reviveSaved 旁路/锁写入边）
// +P2 前两件（审计限频/熟手挂起）返修——B 组手工注入全部换真链。
// 复活重放两必修点（PR #29 裁决评论四节）：①setExternalCliPid×W-PMSEAT 交互复审
// （结论=合意保留，见 session-manager onInit 边注释+D7 文本锚）；②pid 探测映像校验
// （cliHostAlive 同源——A6 实证+D8 文本锚）。
// 复活重放适配（dev 两月漂移）：B 夹具从裸 anchor 派单改 gid 组派（dev 锚校验
// startsWith("/") 为 POSIX 面——组派锚取 g.anchor_dir 跨平台；test-dispatchfix 同款），
// 补 DEV-217 第四口闸的 CCR_ARTIFACTS_DIR 钉（dispatch 终态归档解析 artifactsDir()）。
// #390 后验批（P1×1+P2×2，承 PR #386 审查）：
//   E P1：renewable 换代对活孤儿做实——agent=null 面杀旧此前 no-op（killTree 不发+
//     零审计=叠第二实例），修后先 killTree(state.cli_pid) 再拉+session-twin-replace 审计
//   F P2①：recoverFromStall catch 对孪生拦截分类——twinBlockedError 此前与真失败同权
//     （翻 ERROR+noteResumeFailure 熔断记账），修后保持现态+recover_twin_block 观测帧
//     （守卫 throw 到达 catch 的 seam=reviveSaved 实例替身：当前调用图内 14636 让位闸
//     前置拦截 agent=null 形态，被测面是 catch 的分类记账本身）
//   G P2②：回收 pid 映像同款假阳——cliHostAlive 只验 claude|node 映像，回收 pid 落另一
//     node 进程仍判 orphan-alive（resume 永久堵死）；修后启动时间锚（cli_pid_started_at，
//     记录边捕获+随 pid 帧落盘）不符=按死放行；真孤儿/无锚旧记录语义回归锁
// 直跑：env -u CCR_DATA_DIR -u CCR_ORG_DIR -u CCR_PORT npx tsx tests/test-sessionmutex.ts
for (const k of ["CCR_DATA_DIR", "CCR_ORG_DIR", "CCR_PORT", "CCR_PARENT_PID", "CCR_RELAY_CHILD", "CCR_CWD"]) delete process.env[k];
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { spawn, execFileSync } from "node:child_process";
import { sessionTwinWhy, reviveEligible, twinBlockedError } from "../src/lifecycle/revive.js";
import { writeWorktreeLock, readWorktreeLock, acquireWorktreeLock } from "../src/dispatch-lock.js";
import { createGroup, setGroupStatus } from "../src/projects.js";
import type { AgentCallbacks, AgentLike } from "../src/agent-adapter.js";

// 复活重放适配（Windows 本机跑法）：fixture 路径一律正斜杠化——fs-safe 原子写与
// dispatch 锚校验的 basename/前缀解析都是 POSIX 分隔符口径（生产面 macOS/Linux CI，
// 本测试在 Windows 开发机上直跑需归一；node fs 对正斜杠路径跨平台等价）。
const P = (p: string) => p.replace(/\\/g, "/");
const ORG = P(mkdtempSync(join(tmpdir(), "sm-org-")));
const DATA = P(mkdtempSync(join(tmpdir(), "sm-data-")));
process.env.CCR_ORG_DIR = ORG;
process.env.CCR_DATA_DIR = DATA;
process.env.CCR_NO_TITLE_GEN = "1";
process.env.CCR_STORAGE_READ_MODE = "json";
process.env.CCR_ARTIFACTS_DIR = P(mkdtempSync(join(tmpdir(), "sm-art-"))); // DEV-217 第四口闸钉（dispatch 终态归档面）
process.env.CCR_ORG_HEADCOUNT_CAP = "8";
process.env.CCR_NO_HEADCOUNT_TRIM = "1";
process.env.CCR_NO_DISPATCH_SWEEP = "1";
process.env.CCR_NO_HEADLESS_SPAWN = "1";

let pass = 0, fail = 0;
const ok = (c: unknown, n: string) => { if (c) { pass++; console.log("  ok - " + n); } else { fail++; console.error("FAIL: " + n); } };

// ---------- A 守卫单点判据 ----------
{
  const MY_PID = process.pid; // 必活 pid（本测试进程=node 宿主，映像校验过）
  ok(sessionTwinWhy({ resumePending: Date.now() - 1000, agent: null, state: { cli_pid: MY_PID } }) === "resume-in-flight",
    "A1 resumePending 窗内=in-flight（统一互斥单点）");
  ok(sessionTwinWhy({ resumePending: undefined, agent: null, state: { cli_pid: MY_PID } }) === `orphan-alive:${MY_PID}`,
    "A2 孤儿面：无 agent+pid 活=orphan-alive（撞车三部曲根因形态；映像=node 宿主过校验）");
  ok(sessionTwinWhy({ resumePending: undefined, agent: { id: "a" }, state: { cli_pid: MY_PID } }) === null,
    "A3 内存 agent 在≠孪生（接管换代语义——renewable/reinjection 合法路径不拦）");
  ok(sessionTwinWhy({ resumePending: undefined, agent: null, state: { cli_pid: 999_999_999 } }) === null,
    "A4 pid 已死=无孤儿放行（探测失败）");
  const saved = process.env.CCR_TWIN_PROBE;
  process.env.CCR_TWIN_PROBE = "0";
  ok(sessionTwinWhy({ resumePending: undefined, agent: null, state: { cli_pid: MY_PID } }) === null,
    "A5 CCR_TWIN_PROBE=0 逃生阀（测试面关探测）");
  process.env.CCR_TWIN_PROBE = saved;
}
// A6（复活重放必修点②）：活 pid×非 CLI 宿主映像=放行。Windows pid 回收快，回收 pid
// 被无关进程（浏览器/资源管理器）复用时裸 kill(pid,0) 会误判孤儿-alive 把该会话的
// resume **永久堵死**（裁决四-2 定罪链）——映像校验（cliHostAlive 同源，tasklist/ps
// 验 claude|node）后归属无关进程即放行。fixture：平台各异的常驻非 node 进程。
{
  const sleeper = process.platform === "win32"
    ? spawn("ping", ["-n", "15", "127.0.0.1"], { windowsHide: true })
    : spawn("sleep", ["15"]);
  await wait(200); // 进程注册落位（tasklist/ps 可见窗）
  let alive = false;
  try { process.kill(sleeper.pid!, 0); alive = true; } catch { /* spawn 失败=前置失败 */ }
  ok(alive, "A6 前置：非宿主 fixture 进程活（ping/sleep）");
  ok(sessionTwinWhy({ resumePending: undefined, agent: null, state: { cli_pid: sleeper.pid } }) === null,
    "A6 活 pid×映像不符=放行（回收假阳根治——必修点②映像校验）");
  sleeper.kill();
}

// ---------- B resumeAgent 兜底闸+reviveEligible 前置 ----------
const { SessionManager } = await import("../src/session-manager.js");
const { EventBus } = await import("../src/event-bus.js");
const cfg = (await import("../src/config.js")).loadConfig();
const bus = new EventBus({ persistPath: join(DATA, "events.ndjson") });
const mgr = new SessionManager(bus, cfg as never);
// #390：链路审计观测面（E 组 session-twin-replace 断言源）
const chainAudits: { action: string; detail: string }[] = [];
bus.subscribe((e) => {
  const env = e as { type?: string; payload?: { action?: string; detail?: string } };
  if (env.type === "NOTIFY_CHAIN_AUDIT" && env.payload?.action) chainAudits.push({ action: env.payload.action, detail: env.payload.detail ?? "" });
});
// #390：WATCHDOG 观测帧收集（F 组 recover_twin_block 断言源）
const wdEvents: { sid: string; action: string }[] = [];
bus.subscribe((e) => {
  const env = e as { type?: string; session_id?: string; payload?: { action?: string } };
  if (env.type === "WATCHDOG" && env.payload?.action) wdEvents.push({ sid: env.session_id ?? "", action: env.payload.action });
});
// 测试本地启动时间探针（产品 procStartTime 的独立同法实现——测试自己的 oracle，
// 不 import 产品符号：红证阶段产品面尚不存在该锚）
function testProcStartTime(pid: number): number | null {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("powershell.exe", ["-NoProfile", "-Command",
        `[DateTimeOffset]::new((Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate).ToUnixTimeMilliseconds()`],
        { encoding: "utf8", timeout: 5000, windowsHide: true });
      const n = Number(out.trim());
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: 5000 });
    const t = Date.parse(out.trim());
    return Number.isFinite(t) ? t : null;
  } catch { return null; }
}
type Wrapper = { agent: unknown; state: { session_id: string; cli_pid?: number; cli_pid_started_at?: number; relay_session_id?: string; status?: string }; unacked: unknown[]; resumeFailStreak?: number };
const wrapOf = (sid: string): Wrapper | undefined =>
  (mgr as unknown as { sessions: Map<string, Wrapper> }).sessions.get(sid);
let spawnAttempts = 0;
let initSeq = 0;
mgr.setAgentFactory(((_cwd: string, _m: string, cb: AgentCallbacks): AgentLike => {
  spawnAttempts++;
  const n = spawnAttempts;
  // R1 真链 fixture：模拟真实 spawn 时序——childPid 就位（spawn 边）→ onInit（pid
  // 回写边=R1 P0 产品面）→ onTurnEnd（回合收口）。pid=本测试进程=必活（孤儿探测真阳）。
  const sdk = `sdk-sm-${++initSeq}`;
  setTimeout(() => {
    try {
      cb.onInit(sdk, "test-model");
      setTimeout(() => cb.onTurnEnd(true, "success", 10), 5);
    } catch { /* 产品面守卫 throw（孪生等）在此静默——由显式调用组断言 */ }
  }, 0);
  const a = {
    id: `agent-${n}`, startedAt: Date.now(), ended: false, childPid: process.pid,
    sendMessage: () => { setTimeout(() => cb.onTurnEnd(true, "success", 10), 5); },
    allow: () => false, deny: () => false, answer: () => false,
    stop: async () => { (a as { ended: boolean }).ended = true; cb.onSessionEnd("stopped"); },
    setPermissionMode: async () => {},
  } as never;
  return a;
}) as never);

{
  // 夹具：gid 组派拉起一会话（spawn→onInit 真链回写 cli_pid→回合收口）→ agent 置
  // null 模拟 relay 重启丢内存 → 孤儿 pid（本测试进程）活=撞车三部曲形态。零手工注入。
  const anchor = P(join(ORG, "anchor-sm"));
  mkdirSync(anchor, { recursive: true });
  const cg = createGroup({ name: "sessionmutex 组", anchor_dir: anchor, tier: "轻立项" });
  const gid = cg.ok && cg.group ? cg.group.id : "";
  ok(!!gid, `B0 组就绪（gid=${gid.slice(0, 8)}——复活重放：gid 组派适配 dev 锚校验）`);
  if (gid) setGroupStatus(gid, "active");
  const r = mgr.dispatchWorker({ anchor, gid, prompt: "B 夹具会话", title: "sm-b" });
  ok(r.ok === true && !(r as { queued?: boolean }).queued, `B1 夹具单派出（实 ${JSON.stringify(r).slice(0, 80)}）`);
  await wait(80);
  const snap = mgr.snapshot();
  const sid = snap.find((x) => x.title?.includes("sm-b"))?.session_id;
  ok(!!sid, "B2 夹具会话在册");
  const inner = (mgr as unknown as { sessions: Map<string, { agent: unknown; state: { session_id: string; cli_pid?: number; relay_session_id?: string } }> });
  const wrapper = sid ? inner.sessions.get(sid) : undefined;
  ok(!!wrapper, "B3 wrapper 在手");
  // B0 真链探针（R1 P0 核心——A 审「测试 B 组靠手工注入掩盖断链」的替换面）：
  // managed spawn 后 state.cli_pid 由 onInit 边产品代码回写（非注入），且 pid 帧落
  // 盘 events.ndjson（重启回放源）——判据对 managed 人群生产可达。
  ok(wrapper!.state.cli_pid === process.pid, `B0a managed spawn 真链回写 cli_pid（实 ${wrapper!.state.cli_pid}——onInit 边产品面，零手工注入）`);
  ok(!!wrapper!.state.relay_session_id, `B0b relay_session_id 真链回填（实 ${wrapper!.state.relay_session_id?.slice(0, 12)}）`);
  const ndjson = readFileSync(join(DATA, "events.ndjson"), "utf8");
  ok(ndjson.includes(`"cli_pid":${process.pid}`), "B0c pid 帧落盘 events.ndjson（重启回放源在——history.ts W-INJECT 链）");
  // 模拟撞车形态：内存 agent 丢（重启）——孤儿 pid 已由真链在册（活=本测试进程）
  wrapper!.agent = null;
  // B4 resumeAgent 拒拉起（throw+twinBlock 标记）
  let threw = "";
  let twinFlag = false;
  try {
    (mgr as unknown as { resumeAgent: (w: unknown, m: string) => void }).resumeAgent(wrapper, "[t] 双进程注入拉起");
  } catch (e) {
    threw = e instanceof Error ? e.message : String(e);
    twinFlag = !!(e as { twinBlock?: boolean })?.twinBlock;
  }
  ok(threw.includes("活进程") && threw.includes("W-SESSIONMUTEX"), `B4 第二实例拒拉起（throw 实证：${threw.slice(0, 50)}）`);
  ok(twinFlag, "B4b twinBlock 标记位在（dispatchWorker catch 面挂起分支的识别依据——R1 P2-2）");
  ok(spawnAttempts === 1, `B5 无新 spawn（实测 ${spawnAttempts}——autoRevive 叠加实例通道封死）`);
  // B6 reviveEligible 前置：候选即跳（session-twin）
  const why = reviveEligible(mgr, wrapper);
  ok(why === "session-twin", `B6 reviveEligible 前置拦截（why=${why}——autoRevive/#36 候选即跳）`);
  // B8 reviveSaved 头部守卫（R1 P1-1 单点——watchdog recoverFromStall/COMMAND_RESUME
  // 两旁路口自此受护；直调本体验守卫在 throw 出口）
  let threwRs = "";
  try {
    (mgr as unknown as { reviveSaved: (w: unknown) => void }).reviveSaved(wrapper);
  } catch (e) {
    threwRs = e instanceof Error ? e.message : String(e);
  }
  ok(threwRs.includes("活进程") && threwRs.includes("W-SESSIONMUTEX"), `B8 reviveSaved 头部守卫拒拉（R1 P1-1 单点：${threwRs.slice(0, 40)}）`);
  ok(spawnAttempts === 1, `B9 reviveSaved 拒后仍零新 spawn（实测 ${spawnAttempts}）`);
  // B10 孪生态派单=target_sid 定席路径：resumeAgent 撞守卫 throw→catch 面 twinBlock
  // 分支=挂起待裁决（不降级换作者续跑——R1 P2-2；定席面出口实证，plain 熟手面文本锚）
  const rTwin = mgr.dispatchWorker({ anchor, gid, prompt: "B10 孪生态派单", title: "sm-twin", target_sid: sid });
  ok(rTwin.ok === false && String((rTwin as { error?: string }).error ?? "").includes("孪生守卫拦"), `B10 定席派单撞孪生=挂起待裁决（实 ${(rTwin as { error?: string }).error ?? "?"}）`);
  ok(spawnAttempts === 1, `B11 挂起后仍零新 spawn（实测 ${spawnAttempts}——不换作者续跑）`);
  // B7 renewable 放行（有意换代语义——守卫不拦 renewable）；需真 sdkId（绕过
  // sdkId 检查到达 renewable 放行语义）——直接深改 state 双字段
  wrapper!.state.cli_pid = 999_999_998; // 死 pid
  wrapper!.state.relay_session_id = "sm-sdk-id-b7";
  ok((inner.sessions.get(sid!)?.state.relay_session_id ?? "") === "sm-sdk-id-b7", `B7 前置：sdkId 赋值在册（实 ${inner.sessions.get(sid!)?.state.relay_session_id}）`);
  try {
    (mgr as unknown as { resumeAgent: (w: unknown, m: string, i?: unknown, e?: unknown, r?: unknown, o?: { renewable?: boolean }) => void }).resumeAgent(wrapper, "[t] renewable", undefined, undefined, undefined, { renewable: true });
    ok(true, "B7 renewable 放行（有意换代——reinjection 引擎杀旧语义保留）");
  } catch (e) {
    ok(false, `B7 renewable 误拦：${e instanceof Error ? e.message : String(e)}`);
  }
}

// ---------- D R1 真链组：onInit 锁回写（P1-2）+文本锚 ----------
{
  // D1/D2 自己单的锁：claim 边形态（session_id 已归属、无 pid）→ spawn→onInit 后
  // 产品代码回写 cli_pid（P1-2 写入边——此前生产恒缺省的无源管线补源）
  const wtdir = P(mkdtempSync(join(tmpdir(), "sm-wt-")));
  const sidD = (mgr as unknown as { create: (c: string, p: string) => string }).create(wtdir, "");
  const expD = Date.now() + 3600_000;
  writeWorktreeLock(wtdir, { slug: "sm-d", dispatch_id: "d-sm-d", session_id: sidD, created_at: 1234, expires_at: expD });
  await wait(40); // onInit 定时器（factory 排 0ms）+回写边
  const lk = readWorktreeLock(wtdir);
  ok(lk?.cli_pid === process.pid, `D1 树锁 pid 写入边真链（onInit 回写，实 ${lk?.cli_pid}）`);
  ok(lk?.created_at === 1234 && lk?.expires_at === expD, `D2 锁窗不续（created_at/expires_at 原样保留：${lk?.created_at}/${lk?.expires_at}）`);
  // D3 他人锁不被动：session_id 不匹配→零动作（fail-closed，不越权写他人锁）
  const wtdir2 = P(mkdtempSync(join(tmpdir(), "sm-wt2-")));
  (mgr as unknown as { create: (c: string, p: string) => string }).create(wtdir2, "");
  writeWorktreeLock(wtdir2, { slug: "sm-d2", dispatch_id: "d-sm-d2", session_id: "sm-other-sid" });
  await wait(40);
  ok(readWorktreeLock(wtdir2)?.cli_pid === undefined, "D3 他人锁零动作（session_id 不匹配不回写——不越权）");
  // D4-D8 文本锚（B10 已实证定席面挂起出口；D4-D6 钉 plain 熟手面同分支+限频+写入边；
  // D7/D8 钉复活重放两必修点在源——①W-PMSEAT 交互复审结论注释、②映像校验注释）
  const smSrc = readFileSync(new URL("../src/session-manager.ts", import.meta.url), "utf8");
  const brSrc = readFileSync(new URL("../src/bridge.ts", import.meta.url), "utf8");
  const rvSrc = readFileSync(new URL("../src/lifecycle/revive.ts", import.meta.url), "utf8");
  ok(smSrc.includes("挂起待裁决（不换作者续跑"), "D4 文本锚：plain 熟手 twinBlock 挂起分支在源（P2-2——与 B10 定席出口同分支）");
  ok(smSrc.includes("树锁 pid 写入边"), "D5 文本锚：onInit 锁回写边注释在源（P1-2）");
  ok(brSrc.includes("孪生持续：pid 对"), "D6 文本锚：bridge 孪生审计限频刷新行在源（P2-1）");
  ok(smSrc.includes("复活重放必修点①"), "D7 文本锚：setExternalCliPid×W-PMSEAT 交互复审结论在源（必修点①——合意保留三论据）");
  ok(rvSrc.includes("复活重放必修点②"), "D8 文本锚：pid 探测映像校验注释在源（必修点②——cliHostAlive 同源）");
  rmSync(wtdir, { recursive: true, force: true });
  rmSync(wtdir2, { recursive: true, force: true });
}

// ---------- C 树锁 pid 细粒度 ----------
{
  const dir = P(mkdtempSync(join(tmpdir(), "sm-lock-")));
  writeWorktreeLock(dir, { slug: "sm", dispatch_id: "d-sm", session_id: "s-sm", cli_pid: 12345 });
  const lock = readWorktreeLock(dir);
  ok(lock?.cli_pid === 12345, "C1 锁内容含 cli_pid（write→read 透传）");
  const dir2 = P(mkdtempSync(join(tmpdir(), "sm-lock2-")));
  const r2 = acquireWorktreeLock(dir2, { slug: "sm2", dispatch_id: "d2", session_id: "s2", cli_pid: 54321 });
  ok(r2.ok && r2.lock.cli_pid === 54321, "C2 acquire 落 pid（原子获取面同透传）");
  rmSync(dir2, { recursive: true, force: true });
  // C3 同 sid 异 pid=读侧差异可见（裁决面）——worktreeHeldByOther 返回锁含对方 pid
  const { worktreeHeldByOther } = await import("../src/dispatch-lock.js");
  const held = worktreeHeldByOther(dir, "d-other");
  ok(held?.cli_pid === 12345 && held?.session_id === "s-sm", "C3 异单读锁见 sid+pid（孪生裁决身份可见——显式接管走 treegc takeover 口）");
  rmSync(dir, { recursive: true, force: true });
}

// ---------- E #390 P1：renewable 换代对活孤儿做实（先杀后拉+审计） ----------
{
  // 活孤儿 fixture：真 node 子进程（映像校验过；watchdogProcs 已换记录桩——不被真杀）
  const orphanProc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await wait(200); // 进程注册落位（ps 可见窗）
  const killedByStub: number[] = [];
  (mgr as unknown as { setWatchdogProcs: (p: unknown) => void }).setWatchdogProcs({
    snapshotTree: async () => new Map(),
    killTree: async (pid: number) => { killedByStub.push(pid); return "killed" as const; },
  });
  const anchorE2 = P(join(ORG, "anchor-sm-e"));
  mkdirSync(anchorE2, { recursive: true });
  const cgE = createGroup({ name: "sessionmutex E 组", anchor_dir: anchorE2, tier: "轻立项" });
  const gidE = cgE.ok && cgE.group ? cgE.group.id : "";
  ok(!!gidE, `E0 组就绪（gid=${gidE.slice(0, 8)}）`);
  if (gidE) setGroupStatus(gidE, "active");
  const spawnBeforeE = spawnAttempts;
  const rE = mgr.dispatchWorker({ anchor: anchorE2, gid: gidE, prompt: "E 夹具会话", title: "sm-e" });
  ok(rE.ok === true, `E1 夹具单派出（实 ${JSON.stringify(rE).slice(0, 60)}）`);
  await wait(80);
  const sidE = mgr.snapshot().find((x) => x.title?.includes("sm-e"))?.session_id;
  ok(!!sidE, "E2 夹具会话在册");
  const wE = sidE ? wrapOf(sidE) : undefined;
  ok(!!wE && !!wE!.state.relay_session_id, `E3 夹具 init 落位（sdk=${wE?.state.relay_session_id?.slice(0, 10)}）`);
  ok(typeof wE!.state.cli_pid === "number", `E4 夹具 pid 真链在册（${wE?.state.cli_pid}）`);
  // 91905 活僵尸形态：流断翻 ERROR/DONE 后 relay 重启丢内存（agent=null）但外部进程仍在跑
  wE!.agent = null;
  wE!.state.cli_pid = orphanProc.pid!;
  wE!.state.cli_pid_started_at = testProcStartTime(orphanProc.pid!) ?? undefined;
  const auditsBeforeE = chainAudits.length;
  try {
    (mgr as unknown as { resumeAgent: (w: unknown, m: string, i?: unknown, e?: unknown, r?: unknown, o?: { renewable?: boolean }) => void }).resumeAgent(wE, "[t] renewable 换代", undefined, undefined, undefined, { renewable: true });
    ok(true, "E5 renewable 换代放行（有意换代不 throw）");
  } catch (e) {
    ok(false, `E5 renewable 误拦：${e instanceof Error ? e.message : String(e)}`);
  }
  ok(killedByStub.includes(orphanProc.pid!), `E6 活孤儿先杀后拉（killTree 收到 pid=${orphanProc.pid}——#390 P1：agent=null 面杀旧此前 no-op=叠实例）`);
  ok(chainAudits.length > auditsBeforeE && chainAudits.slice(auditsBeforeE).some((a) => a.action === "session-twin-replace" && a.detail.includes(sidE!.slice(0, 12))), `E7 换代审计行在（session-twin-replace，实 ${JSON.stringify(chainAudits.slice(auditsBeforeE).map((a) => a.action))}）`);
  ok(spawnAttempts === spawnBeforeE + 2, `E8 换代后新实例拉起（spawn ${spawnBeforeE + 1}→${spawnAttempts}）`);
  orphanProc.kill();
  // 注：记录桩保持挂载穿过 F 组——F 的 recoverFromStall 会 killTree(childPid)（夹具
  // 假 agent 的 childPid=本测试进程 pid），真实现会反杀测试进程自身（首次红跑实锤）
}

// ---------- F #390 P2①：recoverFromStall catch 对孪生拦截分类（不进失败账） ----------
{
  const anchorF = P(join(ORG, "anchor-sm-f"));
  mkdirSync(anchorF, { recursive: true });
  const cgF = createGroup({ name: "sessionmutex F 组", anchor_dir: anchorF, tier: "轻立项" });
  const gidF = cgF.ok && cgF.group ? cgF.group.id : "";
  ok(!!gidF, `F0 组就绪（gid=${gidF.slice(0, 8)}）`);
  if (gidF) setGroupStatus(gidF, "active");
  const rF = mgr.dispatchWorker({ anchor: anchorF, gid: gidF, prompt: "F 夹具会话", title: "sm-f" });
  ok(rF.ok === true, "F1 夹具单派出");
  await wait(80);
  const sidF = mgr.snapshot().find((x) => x.title?.includes("sm-f"))?.session_id;
  const wF = sidF ? wrapOf(sidF) : undefined;
  ok(!!sidF && !!wF && !!wF!.state.relay_session_id, "F2 夹具就绪（init 落位）");
  // 看门狗接管语境：WORKING 停摆 + 空账（→ reviveSaved 分支）
  wF!.state.status = "WORKING";
  wF!.unacked = [];
  // 孪生拦截注入：reviveSaved 头守卫（session-manager :5173 邻域）的等价 throw。当前
  // 调用图内 agent=null 形态被 recoverFromStall 的让位闸（!s.agent → recover_abandon）
  // 前置拦截、到不了 resume 调用点——被测面是 catch 面对 twinBlockedError 的分类记账
  // （翻 ERROR＋noteResumeFailure 与否），实例替身是该 throw 到达 catch 的 seam。
  const hackF = mgr as unknown as { reviveSaved?: (w: unknown) => void };
  hackF.reviveSaved = () => { throw twinBlockedError("orphan-alive:424242"); };
  await (mgr as unknown as { recoverFromStall: (w: unknown, lane: string, stalled: number, cpu: number) => Promise<void> }).recoverFromStall(wF, "slow", 60000, 0);
  delete hackF.reviveSaved;
  ok(wF!.state.status !== "ERROR", `F3 孪生拦截不翻 ERROR（互斥正常生效≠恢复失败；实 ${wF?.state.status}）`);
  ok(!wF!.resumeFailStreak, `F4 不进熔断账（resumeFailStreak 实 ${wF?.resumeFailStreak ?? "无"}）`);
  ok(wdEvents.some((w) => w.sid === sidF && w.action === "recover_twin_block"), `F5 观测帧 recover_twin_block 在（实 ${JSON.stringify(wdEvents.filter((w) => w.sid === sidF).map((w) => w.action))}）`);
  (mgr as unknown as { setWatchdogProcs: (p: unknown) => void }).setWatchdogProcs(null);
}

// ---------- G #390 P2②：回收 pid 映像同款假阳（启动时间锚） ----------
{
  const recycled = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await wait(200);
  const actualStart = testProcStartTime(recycled.pid!);
  ok(actualStart !== null, "G0 前置：启动时间探针可得（ps lstart / CIM CreationDate）");
  ok(sessionTwinWhy({ resumePending: undefined, agent: null, state: { cli_pid: recycled.pid, cli_pid_started_at: (actualStart ?? 0) - 60_000 } }) === null,
    "G1 回收 pid×锚不符=放行（残余假阳根治——回收 pid 落另一 node.exe 不再堵死 resume）");
  ok(sessionTwinWhy({ resumePending: undefined, agent: null, state: { cli_pid: recycled.pid, cli_pid_started_at: actualStart ?? 0 } }) === `orphan-alive:${recycled.pid}`,
    "G2 锚相符=真孤儿仍拦（启动时间锚不放过真形态）");
  ok(sessionTwinWhy({ resumePending: undefined, agent: null, state: { cli_pid: recycled.pid } }) === `orphan-alive:${recycled.pid}`,
    "G3 无锚（升级前旧记录）回落映像级判定（fail-open 不堵死）");
  recycled.kill();
  // 记录边真链：onInit→setExternalCliPid 捕获锚+随 pid 帧落盘（重启回放源）
  const wtdirG = P(mkdtempSync(join(tmpdir(), "sm-wt-g-")));
  const sidG = (mgr as unknown as { create: (c: string, p: string) => string }).create(wtdirG, "");
  await wait(60); // factory 0ms 定时器 → onInit → 记录边
  const wG = wrapOf(sidG);
  ok(!!wG && typeof wG!.state.cli_pid === "number", `G4 前置：pid 记录边在位（${wG?.state.cli_pid}）`);
  const anchorG = wG?.state.cli_pid_started_at;
  const actualG = wG?.state.cli_pid ? testProcStartTime(wG.state.cli_pid) : null;
  ok(typeof anchorG === "number" && actualG !== null && Math.abs(anchorG - actualG) <= 2000, `G4 记录边捕获启动时间锚（记录 ${anchorG} vs 实测 ${actualG}，容差 2s）`);
  const ndjsonG = readFileSync(join(DATA, "events.ndjson"), "utf8");
  ok(ndjsonG.includes("cli_pid_started_at"), "G5 锚随 pid 帧落盘 events.ndjson（重启回放源——history.ts W-INJECT 链）");
  rmSync(wtdirG, { recursive: true, force: true });
}

console.log(`\n== test-sessionmutex 汇总：${pass} ok / ${fail} FAIL ==`);
rmSync(ORG, { recursive: true, force: true });
rmSync(DATA, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
