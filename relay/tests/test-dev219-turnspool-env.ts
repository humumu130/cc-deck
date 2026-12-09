// DEV-219（案 B，issue #347）：turn-spool 写点环境感知锚——写读两头同落点。
// 病灶（修前实锤，DEV-216 审查 P2）：turn-report.mjs SPOOL_DIR 恒写家
//（~/.cc-deck/data/turn-spool），独立部署形态（#199：不设 CCR_DATA_DIR→relay
// dataDir=cwd/data）DEV-216 修后 drain 落点=自家 cwd/data/turn-spool——写读分叉：
// 断电窗补账回放丢失＋家 spool 无消费者缓慢积压。
// 修法（案 B，沿 DEV-216「随实例走」范式）：relay childEnv 下发
// CCR_TURN_SPOOL_DIR=resolve(<本实例 dataDir>/turn-spool)，钩子写点随实例走；
// env 缺席（外部用户会话/旧 relay）回落家缺省——主力形态（Tauri 内嵌/plugin）
// dataDir 即家，语义不变。
//
// 三腿（写点/注入点/全链）：
//   L1 钩子腿（进程级，真 turn-report.mjs spawn）：500 relay 强制落 spool——
//      托管沃克 env 形态（CCR_RELAY_CHILD=1+CCR_TURN_REPORT=1，唯一会落 spool 的
//      托管面）带 CCR_TURN_SPOOL_DIR 落 env 位、不碰家；外部形态（env 缺席）回落
//      替身家（兼容锚——修前后都绿）。
//   L2 注入腿（childEnv 单位）：CCR_DATA_DIR 钉沙盒 → CCR_TURN_SPOOL_DIR=
//      resolve(dataDir/turn-spool)；相对 CCR_DATA_DIR 也绝对化（cwd drift 闸，
//      parseEmployeeConfigDir 同款）；独立形态（无 CCR_DATA_DIR+cwd 钉独立目录）
//      → cwd/data/turn-spool。
//   L3 全链腿（进程级×2，独立形态主锚）：真钩子（env=独立形态 childEnv 口径，
//      即 resolve(cwd/data)/turn-spool）断联落档 → 真 Relay（不钉 CCR_DATA_DIR、
//      cwd=独立目录）起 → 5s drain 消费钩子落档——写读两头同落点，链闭合；
//      替身家 spool 全程零接触。SDK env→CLI→钩子继承跳（CCR_RELAY_CHILD 自环闸
//      生产实证的同一条 env 通路）不在进程级复现面内，由 L2+L3 同公式对接闭合。
//
// 沙盒纪律（DEV-216 同款铁律）：全 env 钉 mkdtemp（ORG/ORG_BIN/TASKS/
// CLAUDE_CONFIG_DIR/CWD）＋替身家 HOME/USERPROFILE（双钉——win32 homedir 走
// USERPROFILE）；随机口 18000-19999 登记带（docs/test-port-allocation.md）＋
// token 探针验身份；CCR_CLOUD_URL 空串禁云桥；CCR_NO_LEADER/NO_MDNS/
// NO_TITLE_GEN/NO_BRIDGE_MIRROR 全开；子进程 detached+进程组杀，只杀自己
// spawn 的组。
//
// 直跑：cd relay && npx tsx tests/test-dev219-turnspool-env.ts
import { spawn, execSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const RELAY_DIR = dirname(dirname(fileURLToPath(import.meta.url))); // …/cc-deck/relay
const TSX_CLI = join(RELAY_DIR, "node_modules", "tsx", "dist", "cli.mjs");
const HOOK = resolve(RELAY_DIR, "..", "scripts", "hooks", "turn-report.mjs");

// ---------- 沙盒钉面 ----------
const ROOT = mkdtempSync(join(tmpdir(), "ccdeck-dev219-"));
const HOME_C = join(ROOT, "homeC");    // 主替身家（托管/独立形态腿——必须全程零 spool 写入）
const HOME_E = join(ROOT, "homeE");    // 外部兼容腿专用替身家（该腿刻意写家——与主家隔离）
const INDEP = join(ROOT, "indep");     // 独立部署形态安装目录（relay cwd=dataDir 根）
const SBX_DATA = join(ROOT, "sbx-data"); // L2 显式隔离形态 dataDir
mkdirSync(join(HOME_C, "claude-cfg"), { recursive: true });
mkdirSync(INDEP, { recursive: true });
const homeSpool = join(HOME_C, ".cc-deck", "data", "turn-spool");
const indepSpool = resolve(join(INDEP, "data", "turn-spool")); // 独立形态 spool 落点（drain 同款公式）

const randPort = (): number => 18000 + Math.floor(Math.random() * 2000); // 登记随机带
const TOKEN = `dev219-rt-${Date.now().toString(36)}`;

let pass = 0, fail = 0;
function ok(cond: boolean, name: string): void {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.log("  FAIL " + name); }
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean | Promise<boolean>, ms = 10_000, every = 50): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await wait(every);
  }
  return await fn();
}

// 假 transcript（带 uuid——transcriptKey 幂等键稳定；delivercb T6 同款）
const fakeTr = join(ROOT, "fake-transcript.json");
writeFileSync(fakeTr, JSON.stringify({ uuid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", m: "x".repeat(100) }), "utf-8");

// 500 relay（强制钩子走 spool 落档分支——r.ok=false → spoolOne）
const posts: string[] = [];
const hsrv = createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => { posts.push(req.url + "|" + b); res.writeHead(500); res.end("down"); });
});
await new Promise<void>((r) => hsrv.listen(0, "127.0.0.1", () => r()));
const DEAD_RELAY = `http://127.0.0.1:${(hsrv.address() as { port: number }).port}`;

/** 跑真 turn-report.mjs（stdin 喂 hook 输入契约）。managed=true → 托管沃克 env 形态。 */
const runHook = (sid: string, env: Record<string, string | undefined>): Promise<number> =>
  new Promise((res) => {
    const c = spawn(process.execPath, [HOOK], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: HOME_C, USERPROFILE: HOME_C, // 双钉：win32 homedir() 走 USERPROFILE
        CCR_RELAY_URL: DEAD_RELAY,
        ...env,
      },
    });
    c.stdin.write(JSON.stringify({ session_id: sid, transcript_path: fakeTr }));
    c.stdin.end();
    c.on("close", (code) => res(code ?? 1));
  });

// ---------- 子进程面（真 relay；detached 进程组，只杀自己 spawn 的组） ----------
interface Proc { child: ChildProcess; log: string; expectedKill: boolean; }
const allPids: number[] = [];
const spawnRelay = (port: number, cwd: string): Proc => {
  const child = spawn(process.execPath, [TSX_CLI, join(RELAY_DIR, "src", "index.ts")], {
    cwd, detached: true, stdio: ["ignore", "pipe", "pipe"],
    // 独立部署形态主锚：**不设 CCR_DATA_DIR**（dataDir 落 cwd/data——config.ts 缺省），
    // 其余沙盒钉面与 DEV-216 套件同款
    env: {
      PATH: process.env.PATH ?? "",
      HOME: HOME_C, USERPROFILE: HOME_C,
      CCR_PORT: String(port), CCR_TOKEN: TOKEN,
      CCR_ORG_DIR: join(ROOT, "org"), CCR_ORG_BIN_DIR: join(ROOT, "bin"),
      CCR_TASKS_DIR: join(ROOT, "tasks"), CLAUDE_CONFIG_DIR: join(HOME_C, "claude-cfg"),
      CCR_CWD: ROOT, CCR_CLOUD_URL: "", // 空串=云桥完全禁用
      CCR_NO_BRIDGE_MIRROR: "1", CCR_NO_MDNS: "1", CCR_NO_TITLE_GEN: "1", CCR_NO_LEADER: "1",
    },
  });
  if (child.pid) allPids.push(child.pid);
  const p: Proc = { child, log: "", expectedKill: false };
  child.stdout?.on("data", (d) => (p.log += String(d)));
  child.stderr?.on("data", (d) => (p.log += String(d)));
  child.on("exit", (code, sig) => {
    if (!p.expectedKill) { fail++; console.log(`  FAIL relay 子进程非预期退出 code=${code} sig=${sig}（尾日志：${p.log.slice(-400)}）`); }
  });
  return p;
};
const killGroup = (p: Proc): void => {
  p.expectedKill = true;
  try { process.kill(-p.child.pid!, "SIGKILL"); } catch { /* 已退 */ }
};
const procAlive = (p: Proc): boolean => p.child.exitCode === null && p.child.signalCode === null;
const relayReady = async (port: number): Promise<boolean> => {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/relay-name?token=${encodeURIComponent(TOKEN)}`, { signal: AbortSignal.timeout(1500) });
    return r.status === 200;
  } catch { return false; }
};

// ---------- 收尾 ----------
let procs: Proc[] = [];
const cleanup = (): void => {
  for (const p of procs) if (procAlive(p)) killGroup(p);
  try { hsrv.close(); } catch { /* 已关 */ }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
};
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(130); });
process.on("SIGTERM", () => { cleanup(); process.exit(143); });

// ============================================================================
async function main(): Promise<void> {
  console.log(`DEV-219 turn-spool 写点环境感知锚（替身家=${ROOT}）`);

  // ---------- L1 钩子腿：真 turn-report.mjs spawn，写点随 CCR_TURN_SPOOL_DIR 走 ----------
  console.log("L1 钩子腿（真脚本 spawn，500 relay 强制落 spool）:");
  const sidW = "dev219-l1w-" + randomUUID().slice(0, 8);
  const rcW = await runHook(sidW, {
    CCR_RELAY_CHILD: "1", CCR_TURN_REPORT: "1", // 托管沃克白名单形态（唯一落 spool 的托管面）
    CCR_TURN_SPOOL_DIR: join(ROOT, "envspool"),
  });
  const envSpoolFile = join(ROOT, "envspool", `${sidW}.jsonl`);
  ok(rcW === 0 && existsSync(envSpoolFile), `托管沃克形态：spool 落 CCR_TURN_SPOOL_DIR 位（${envSpoolFile}）`);
  ok(existsSync(envSpoolFile) && String(readFileSync(envSpoolFile, "utf-8")).includes(sidW), "落档内容含 sid（payload 完整）");
  ok(!existsSync(homeSpool), "替身家 spool 零接触（写点不落家——独立形态断链根源已封）");

  const sidE = "dev219-l1e-" + randomUUID().slice(0, 8);
  const rcE = await runHook(sidE, { HOME: HOME_E, USERPROFILE: HOME_E }); // 外部用户会话形态：env 缺席（独立替身家——本腿刻意写家，不污主家）
  const homeSpoolFile = join(HOME_E, ".cc-deck", "data", "turn-spool", `${sidE}.jsonl`);
  ok(rcE === 0 && existsSync(homeSpoolFile), "外部形态：env 缺席回落家缺省（主力形态 drain 落点即家——兼容锚）");

  // ---------- L2 注入腿：childEnv 下发本实例 spool 落点 ----------
  console.log("L2 注入腿（childEnv 单位）:");
  const { childEnv } = await import("../src/agent-adapter.js");
  const prevData = process.env.CCR_DATA_DIR, prevCwd = process.cwd();
  try {
    process.env.CCR_DATA_DIR = SBX_DATA;
    ok(childEnv().CCR_TURN_SPOOL_DIR === resolve(join(SBX_DATA, "turn-spool")), `显式隔离形态：=resolve(dataDir/turn-spool)（实=${childEnv().CCR_TURN_SPOOL_DIR}）`);
    process.env.CCR_DATA_DIR = "reldata"; // 相对 CCR_DATA_DIR（config 允许）
    process.chdir(ROOT);
    ok(childEnv().CCR_TURN_SPOOL_DIR === resolve(join(ROOT, "reldata", "turn-spool")), "相对 dataDir 绝对化（CLI 子进程 cwd≠relay cwd，drift 闸）");
    delete process.env.CCR_DATA_DIR; // 独立部署形态：不钉 + cwd=安装目录
    process.chdir(INDEP);
    ok(childEnv().CCR_TURN_SPOOL_DIR === indepSpool, `独立形态：=resolve(cwd/data/turn-spool)（实=${childEnv().CCR_TURN_SPOOL_DIR}，期望=${indepSpool}）`);
    ok(childEnv().CCR_RELAY_CHILD === "1", "既有 childEnv 键面不动（CCR_RELAY_CHILD 仍在）");
  } finally {
    if (prevData === undefined) delete process.env.CCR_DATA_DIR; else process.env.CCR_DATA_DIR = prevData;
    process.chdir(prevCwd);
  }

  // ---------- L3 全链腿（独立形态主锚）：真钩子断联落档 → 真 Relay drain 消费 ----------
  console.log("L3 全链腿（独立形态：钩子落档 → relay drain 回放）:");
  const sid3 = "dev219-l3-" + randomUUID().slice(0, 8);
  const rc3 = await runHook(sid3, {
    CCR_RELAY_CHILD: "1", CCR_TURN_REPORT: "1",
    CCR_TURN_SPOOL_DIR: indepSpool, // 独立形态 childEnv 口径（L2 已证公式同源）
  });
  const spool3 = join(indepSpool, `${sid3}.jsonl`);
  ok(rc3 === 0 && existsSync(spool3), `钩子落档在独立形态落点（${spool3}——修前此断言红：落替身家）`);
  ok(!existsSync(homeSpool), "断联窗全程替身家零积压（修前此断言红：家 spool 无消费者累积）");

  const port = randPort();
  console.log(`  起独立形态 relay：port=${port} cwd=${INDEP}（不设 CCR_DATA_DIR）`);
  const p = spawnRelay(port, INDEP);
  procs.push(p);
  const t0 = Date.now();
  ok(await waitFor(() => relayReady(port), 45_000), `独立形态 relay 就绪（/api/relay-name 200，boot 实测 ${Date.now() - t0}ms）`);
  await wait(9_000); // 5s drain 定时器（index.ts 启动序）＋余量——必穿过定时窗
  ok(!existsSync(spool3), "drain 消费钩子落档（写读两头同落点——补账链闭合，修前红：drain 空转）");
  const drainLine = /\[chain2\] turn-spool drain (\d+) 条/.exec(p.log);
  ok(!!drainLine && Number(drainLine[1]) >= 1, `drain 行在档（${drainLine ? drainLine[0] : "无"}——修前红：独立形态 drain 0 条静默）`);
  ok(!existsSync(homeSpool), "drain 后替身家仍零接触（不伸手家——DEV-216 隔离语义不回退）");
  killGroup(p);
  await wait(400); // 端口释放窗

  // 收口：零泄漏（只杀自己 spawn 的组）
  let leaked = -1;
  try {
    leaked = Number(execSync(`for p in ${allPids.join(" ")}; do kill -0 "$p" 2>/dev/null && echo x; done | wc -l`, { shell: "/bin/bash" }).toString().trim());
  } catch { /* 计数失败按 -1 报 */ }
  ok(allPids.length > 0 && leaked === 0, `子进程零泄漏（spawn 历史共 ${allPids.length} 个 pid，残留 ${leaked}）`);

  console.log(`\n========== DEV-219 turn-spool 写点环境感知锚：${pass} 通过 / ${fail} 失败 ==========`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
  fail++;
  console.error("harness 异常：", e);
  for (const p of procs) if (p.log) console.log(`[尾日志]\n${p.log.slice(-600)}`);
  cleanup();
  process.exit(1);
});
