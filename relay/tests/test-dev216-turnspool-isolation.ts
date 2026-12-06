// DEV-216（DEV-214 F2 转产·P2）：drainTurnSpool 生产家硬编码删除通道的进程级复现锚。
// 病灶（修前 2d329a0a 已实锤）：session-manager drainTurnSpool 硬编码
// join(homedir(), ".cc-deck", "data", "turn-spool") 无视 CCR_DATA_DIR——沙盒 env 全钉
// 起 src/index.ts 子进程，5s 定时 drain 直删生产家 spool（#199 断电窗补账被抢删＋
// 外报内容泄入沙盒实例）。双护盲：路径不经任何被闸解析器；spawn 生产入口
// argv[1]=src/index.ts → looksLikeTestRunner 恒 false——进程级是唯一忠实复现层。
// 修法：drain 落点改本实例 cfg.dataDir（生产内嵌形态与钩子 SPOOL_DIR 重合，语义不变）。
//
// 两场景（与 DEV-214 取证步骤同款，替身家=mkdtemp 假 HOME，真实生产家零接触）：
//   A 沙盒形态（负向·主 repro）：CCR_DATA_DIR 钉沙盒 + 替身家放 spool → 修后替身家
//     spool 必须存活、无 drain 行（修前此断言红：文件被删＋[chain2] turn-spool drain 1 条）。
//   B 生产形态（正向·语义不损）：CCR_DATA_DIR=替身家/.cc-deck/data（生产内嵌同构）
//     + 替身家放 spool → 照常 drain（文件被消费＋drain 行在档）——证修法没把 #199
//     补账链路修死。
//
// 沙盒纪律（DEV-198 S3-R1 同款铁律）：全 env 钉 mkdtemp（DATA/ORG/ORG_BIN/TASKS/
// CLAUDE_CONFIG_DIR/CWD）+ 替身家 HOME；随机口 18000-19999 登记带
//（docs/test-port-allocation.md）；CCR_CLOUD_URL 空串禁云桥（config.ts:127 空串=完全
// 禁用——进程级测试不碰生产公共桥）；CCR_NO_LEADER/NO_MDNS/NO_TITLE_GEN/
// NO_BRIDGE_MIRROR 全开；子进程 detached+进程组杀，只杀自己 spawn 的组。
//
// 直跑：cd relay && npx tsx tests/test-dev216-turnspool-isolation.ts
import { spawn, execSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RELAY_DIR = dirname(dirname(fileURLToPath(import.meta.url))); // …/cc-deck/relay
const TSX_CLI = join(RELAY_DIR, "node_modules", "tsx", "dist", "cli.mjs");

// ---------- 沙盒钉面 ----------
const ROOT = mkdtempSync(join(tmpdir(), "ccdeck-dev216-"));
const SANDBOX = join(ROOT, "sandbox");
const HOME_A = join(ROOT, "homeA"); // 场景 A 替身家（沙盒形态下扮演「生产家」）
const HOME_B = join(ROOT, "homeB"); // 场景 B 替身家（生产形态本体：data 即其 dataDir）
for (const d of [join(SANDBOX, "data"), join(SANDBOX, "org"), join(SANDBOX, "bin"), join(SANDBOX, "tasks"), join(SANDBOX, "claude-cfg")]) mkdirSync(d, { recursive: true });
const spoolUnder = (home: string): string => {
  const d = join(home, ".cc-deck", "data", "turn-spool");
  mkdirSync(d, { recursive: true });
  return d;
};
const SPOOL_A = join(spoolUnder(HOME_A), "sid-dev216aaaa.jsonl");
const SPOOL_B = join(spoolUnder(HOME_B), "sid-dev216bbbb.jsonl");
const spoolLine = (sid: string, key: string): string => JSON.stringify({ sid, key, at: Date.now() }) + "\n";
writeFileSync(SPOOL_A, spoolLine("dev216-aaaa-1111", "k-dev216a"));
writeFileSync(SPOOL_B, spoolLine("dev216-bbbb-2222", "k-dev216b"));

const randPort = (): number => 18000 + Math.floor(Math.random() * 2000); // 登记随机带
const TOKEN = `dev216-rt-${Date.now().toString(36)}`;

// ---------- 子进程面（真 relay；detached 进程组，只杀自己 spawn 的组） ----------
interface Proc { child: ChildProcess; log: string; expectedKill: boolean; }
const allPids: number[] = [];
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

/** spawn 真 relay（src/index.ts 生产入口）。home=替身家；dataDir=本场景 dataDir 落点。 */
const spawnRelay = (port: number, home: string, dataDir: string): Proc => {
  const child = spawn(process.execPath, [TSX_CLI, "src/index.ts"], {
    cwd: RELAY_DIR, detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home, // 替身家：homedir() 全落此处，真实生产家（含 ~/.cc-deck spool）零接触
      CCR_PORT: String(port), CCR_TOKEN: TOKEN,
      CCR_DATA_DIR: dataDir, CCR_ORG_DIR: join(SANDBOX, "org"), CCR_ORG_BIN_DIR: join(SANDBOX, "bin"),
      CCR_TASKS_DIR: join(SANDBOX, "tasks"), CLAUDE_CONFIG_DIR: join(SANDBOX, "claude-cfg"),
      CCR_CWD: SANDBOX, CCR_CLOUD_URL: "", // 空串=云桥完全禁用（config.ts:127）——测试不碰生产公共桥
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
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
};
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(130); });
process.on("SIGTERM", () => { cleanup(); process.exit(143); });

/** 单场景：起 relay → 等就绪 → 穿过 5s drain 定时窗 → 断言 spool 终态与 drain 行。 */
async function runScenario(tag: string, home: string, dataDir: string, spoolPath: string, expectDrained: boolean): Promise<void> {
  const port = randPort();
  console.log(`场景 ${tag}：port=${port} HOME=${home} CCR_DATA_DIR=${dataDir}`);
  const p = spawnRelay(port, home, dataDir);
  procs.push(p);
  const t0 = Date.now();
  ok(await waitFor(() => relayReady(port), 45_000), `${tag} relay 子进程就绪（/api/relay-name 200，boot 实测 ${Date.now() - t0}ms）`);
  await wait(9_000); // 5s drain 定时器（index.ts 启动序）＋余量——必穿过定时窗
  const drained = !existsSync(spoolPath);
  const drainLine = /\[chain2\] turn-spool drain (\d+) 条/.exec(p.log);
  if (expectDrained) {
    ok(drained, `${tag} 生产形态 spool 照常 drain（文件被消费——#199 补账链路活着）`);
    ok(!!drainLine && Number(drainLine[1]) >= 1, `${tag} drain 行在档（${drainLine ? drainLine[0] : "无"}）`);
  } else {
    ok(!drained, `${tag} 替身家 spool 存活（沙盒实例不删生产家档——DEV-214 F2 病灶已封）`);
    ok(!drainLine, `${tag} 无 drain 行（沙盒自家 turn-spool 为空，drain 0 条静默——${drainLine ? "出现即泄入：" + drainLine[0] : "干净"}）`);
  }
  killGroup(p);
  await wait(400); // 端口释放窗
}

// ============================================================================
async function main(): Promise<void> {
  console.log(`DEV-216 drainTurnSpool 隔离锚（进程级；替身家=${ROOT}）`);

  // 场景 A（负向·主 repro）：沙盒 env 全钉 + 替身家放 spool → 替身家必须存活。
  // 修前（硬编码 homedir 落点）此两断言红：文件被删＋[chain2] turn-spool drain 1 条。
  await runScenario("A/沙盒形态", HOME_A, join(SANDBOX, "data"), SPOOL_A, false);

  // 场景 B（正向·生产语义不损）：CCR_DATA_DIR=替身家/.cc-deck/data（生产内嵌同构，
  // 钩子 turn-report.mjs SPOOL_DIR 与 dataDir/turn-spool 重合）→ 照常 drain 清档。
  await runScenario("B/生产形态", HOME_B, join(HOME_B, ".cc-deck", "data"), SPOOL_B, true);

  // 收口：零泄漏（只杀自己 spawn 的组）
  await wait(400);
  let leaked = -1;
  try {
    leaked = Number(execSync(`for p in ${allPids.join(" ")}; do kill -0 "$p" 2>/dev/null && echo x; done | wc -l`, { shell: "/bin/bash" }).toString().trim());
  } catch { /* 计数失败按 -1 报 */ }
  ok(allPids.length > 0 && leaked === 0, `沙盒子进程零泄漏（spawn 历史共 ${allPids.length} 个 pid，残留 ${leaked}——只杀自己 spawn 的组）`);

  console.log(`\n========== DEV-216 turn-spool 隔离锚：${pass} 通过 / ${fail} 失败 ==========`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
  fail++;
  console.error("harness 异常：", e);
  for (const p of procs) if (p.log) console.log(`[尾日志]\n${p.log.slice(-600)}`);
  cleanup();
  process.exit(1);
});
