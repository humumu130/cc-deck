// conn-stability（t-bf6ec695，用户 1101 晚实锤 P0）：双端连接稳定性断言。
//   A 电脑端「断后连不上」：真进程实测——起 relay→kill -9（陈锁残留）→再起→lock pid 验活
//     放行接管（#37 链）+端口恢复+token 复用二连握手。壳 supervise（#66 重拉+指数退避）
//     代码链读码验证（无法脱离 cargo 测——结论锚进本文件注释供审查）
//   B 手机端「易断+重连慢」：退避表数字锚（BASE 1s/上限 60s/连上归零）+AppState 前台
//     零退避链（onForeground 清退避+看门狗 5s 拉立即）+connEvents 断连台账结构锚
//   C 打点：五分类挂点锚（net-drop/server-close/protocol/hb-timeout/resume-broken）
//     +环形 cap 20+复通 durMs 补写+关于页只读口
//   本批（conn-stability-probe-fix，2026-12-02）：①relayDir 直跑根修（原 /scripts/ 正则
//     是 scripts/ 时代残留，tests/ 下永不匹配 → relayDir=文件全路径 → spawn cwd ENOTDIR
//     直崩，自 DEV-130 起留单）；②就绪/空口断言挂「探针验身份」锚（docs 端口约定 1 /
//     PR #217 确立的约定），三层腿缺一不可：lock pid 活且 pgid==自家 spawn 组（进程
//     树归属）＋lsof 持口者==lock pid（口面归属）＋GET /api/relay-name 应答自家 token
//     （应用层应答归属——12-02 对抗实验归因两层分开标：实测主因＝macOS「specific+
//     wildcard 双 LISTEN」形态（lsof 也见自家 pid，727ms 假绿由此完全解释）；「lock
//     早写〔index.ts:110〕后撞口、EADDRINUSE 待崩」竞态窗＝理论面（代码面成立、
//     未被该实验直接实证），唯应用层应答分得清「127.0.0.1 路由到的应答者是谁」）。
//     他人占 8941 时探针红（环境实红非假绿）；kill 后断言以自家 lock pid 为对象
//     （ESRCH=死透），不误报他人持口者。
//   本批（conn-stability-hardening，2026-12-03，#228 互审C P2-2）：异常路径兜底——
//     relay 未及写锁即死（典型 worktree 缺 node_modules → tsx 模块缺失子进程秒死）
//     时旧形态裸读 lock 栈崩、跳过 kill/清理（DATA 残留＋极窄「活而未写锁挂起」
//     病理形态 detached 逃逸持 8941 毒化后续轮）。修法＝组合：up 假时 skip relay
//     依赖断言（诚实红名单）＋main try/catch/finally 无条件清杀+清盘+诚实退出码。
//     件3 措辞三处同批（401/404 订正、URL 上溯一级、727ms 归因分层见上）；-1 哨兵
//     显示修复在同批 web-console/index.html（#229 遗留①）。
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

let pass = 0, fail = 0;
function ok(cond: boolean, name: string): void {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.log("  FAIL " + name); }
}
// P2-2 兜底记账（#228 互审C，2026-12-03）：已 spawn relay 组登记——异常路径（relay
// 未及写锁即死：典型 worktree 缺 node_modules → tsx 模块缺失、子进程秒死不落 lock；
// 极窄病理形态 relay 活而未写锁挂起）下，旧形态裸 readFileSync(lock/token) 未捕获
// 栈崩 → 跳过 kill/清理 → DATA 残留＋detached relay 逃逸持 8941 毒化后续轮。主链
// 修法见 runSuite 内 skip 分支；本登记＋main 的 finally 构成无条件清杀清盘网。
const spawned: Array<{ pid: number; proc: ReturnType<typeof spawn> }> = [];
function killGroup(g: { pid: number; proc: ReturnType<typeof spawn> }): void {
  // 整组杀（杀 tsx 父不连坐孙=端口仍占，startRelay 同款）＋proc 兜底；死透 ESRCH
  // 双层捕获=幂等，正常路径 finally 重复清杀无害
  try { process.kill(-g.pid, "SIGKILL"); } catch { try { g.proc.kill("SIGKILL"); } catch {} }
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, ms = 10000, every = 100): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await wait(every); }
  return fn();
}
function portListening(port: number, host = "127.0.0.1"): Promise<boolean> {
  // connect 探（非 listen 绑）：listen 成功=端口空闲（探针自己绑上）会误报就绪。
  // 仅作「口通」观察腿——验不了身份（口被他人持有时探针假绿，11-30 夜 272 实锤），
  // 就绪判定一律走 ownRelayServes 三层身份锚（ownRelayAlive 进程腿在内）。
  return new Promise((resolve) => {
    const s = connect(port, host, () => { s.destroy(); resolve(true); });
    s.once("error", () => resolve(false));
    setTimeout(() => { try { s.destroy(); } catch {} resolve(false); }, 800);
  });
}

function pgidOf(pid: number): number | null {
  // pgid 探（ps -o pgid=，darwin/linux 双支持）：lock pid 是否属自家 spawn 组——
  // detached spawn 下 r.pid 即组长（pgid），孙进程继承之；他人/残留进程的 pgid
  // 必不等于自家组 id → 身份锚成立。
  try {
    const out = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" });
    const m = (out.stdout || "").trim().split(/\s+/)[0];
    return m && /^\d+$/.test(m) ? Number(m) : null;
  } catch { return null; }
}

function portHolderPids(): number[] {
  // 8941 LISTEN 持口者 pid 集（lsof -t；常规单持口一元素，多持有者返回全集）
  try {
    const out = spawnSync("lsof", ["-nP", "-iTCP:" + PORT, "-sTCP:LISTEN", "-t"], { encoding: "utf8" });
    return (out.stdout || "").trim().split(/\s+/).filter((s) => /^\d+$/.test(s)).map(Number);
  } catch { return []; }
}

function ownRelayAlive(groupPid: number): boolean {
  // 身份腿（进程面，同步）：① 自家隔离 DATA（tmpdir+Date.now()，他人不可写）落有
  // relay.lock ② lock pid 活 ③ lock pid 的 pgid==自家 spawn 组（detached 组长）。
  // 注意：这组腿有失真面（12-02 对抗实验归因订正——两层分开标，勿混归因）：①实测
  // 主因＝macOS「specific+wildcard 双 LISTEN」形态（假持有者绑 127.0.0.1，自家
  // wildcard listen 也成功——lsof 见自家 pid，但 127.0.0.1 connect 被路由到假持有
  // 者；假持有者占 8941 时 relay spawn 后 727ms 探针假绿由此完全解释）；②理论竞态
  // 窗（代码面成立〔lock 早写 index.ts:110、早于 listen〕、未被该实验直接实证）＝
  // 自身 EADDRINUSE→exit(1)〔ws-server:2051〕尚未及崩的窗口。故就绪判定必须再叠
  // 加 ownRelayServes 应用层腿（docs 端口约定 1 正典探针，272/lan-boot/xmsg-e2e 三
  // 先例同款）。
  const lockPath = join(DATA, "relay.lock");
  if (!existsSync(lockPath)) return false;
  const pid = Number(readFileSync(lockPath, "utf8").trim());
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); } catch { return false; }
  if (pgidOf(pid) !== groupPid) return false;
  return portHolderPids().includes(pid);
}

async function ownRelayServes(groupPid: number): Promise<boolean> {
  // 应用层腿（应答面）：GET /api/relay-name?token=自家 token——自家 relay 200 / 错
  // token 401（真他人 relay 持口亦 401——ws-server:767 token 精确等值闸；404 仅适
  // 用于无该路由的非 relay 服务）/ 超时。它分辨「127.0.0.1 连接路由到的应答者
  // 是不是自家」——specific+wildcard 双 LISTEN 形态下唯一可分辨层（判定只认非
  // 200，上述应答形态差异不影响布尔）。
  // 平台口径：ps -o pgid=/lsof -t darwin/linux 双支持；他平台 spawnSync 报错 →
  // 身份腿 false → 诚实红不崩（套件无 CI 矩阵〔docs 登记「无脚本直跑」〕，开发机
  // darwin 直跑为主）。残余复合窗（互审 A 路 P2-2）：双 LISTEN ∧ 应答器恰好裸回
  // 200 的盲形态下 up1 可假绿——同轮尾部 wsOk 断言（真 token 握手）必红兜底，
  // 套件总判定无假绿面。token 文件在 loadConfig 阶段落盘（进程启动早期、早于
  // listen——config.ts:88-97）：未落本轮 false，轮询自愈（自愈不了=自家 relay 真没
  // 起来，诚实红）。
  if (!ownRelayAlive(groupPid)) return false;
  const tokenPath = join(DATA, "token");
  if (!existsSync(tokenPath)) return false;
  const token = readFileSync(tokenPath, "utf8").trim();
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/relay-name?token=${encodeURIComponent(token)}`, { signal: AbortSignal.timeout(800) });
    return r.status === 200;
  } catch { return false; }
}

async function waitForOwnRelay(groupPid: number, rounds: number, everyMs = 100): Promise<boolean> {
  // 就绪等待：口通 && 进程身份腿 && 应用层应答腿（替换原裸 portListening 轮询——
  // 他人占口/竞态窗口/双 LISTEN 路由面假绿全根除）
  for (let i = 0; i < rounds; i++) {
    if ((await portListening(PORT)) && (await ownRelayServes(groupPid))) return true;
    await wait(everyMs);
  }
  return (await portListening(PORT)) && (await ownRelayServes(groupPid));
}

// relay/（cwd 无关锚——new URL("..", fileUrl) 目录层级上溯一级（文件自身再占一级，
// tests/ 文件→relay/ 按级数计两级），test-awaituser.ts:430 同款仓库先例；原
// /\/scripts\/.*$/ 是 scripts/ 时代拷贝残留，文件在 tests/ 下永不匹配 → relayDir=
// 文件自身全路径 → spawn cwd ENOTDIR，本套件自 DEV-130 起留单红断，本批根修）
const relayDir = fileURLToPath(new URL("..", import.meta.url));
const PORT = 8941;
const DATA = join(tmpdir(), "ccr-conn-stability-" + Date.now());

async function startRelay(): Promise<{ proc: ReturnType<typeof spawn>; pid: number }> {
  // detached=自成进程组：tsx 是 wrapper（真正 relay 是孙进程）——kill 必须杀整组
  // （杀 tsx 父不连坐孙=端口仍占，「kill 后端口空」假红——进程树坑实录）
  const proc = spawn(process.execPath, [join(relayDir, "node_modules", ".bin", "tsx"), "src/index.ts"], {
    cwd: relayDir,
    // 环境隔离三钉（互审 B 路 P1-1/P2-1＋272 先例）：①CCR_CLOUD_URL=""——空串完全禁用
    // 云桥（config.ts：不设默认连生产 wss://cc.humumu.online/cloud，每轮直跑都注册一次性
    // 云身份并持 WS 整轮——e2e 隔离军规，本套件 ENOTDIR 时代从未活跑过故未显形）；
    // ②CCR_TOKEN=""——防运行壳导出过 CCR_TOKEN（≥8 字符）时 relay 用 env token 不写
    // token 文件（config.ts:90-92）→ 本套件 existsSync(token) 断言链条件假红；
    // ③CCR_NO_BRIDGE_MIRROR="1"——隔离 DATA ≠ hookHome 时默认会把 hooks 配置镜像进
    // 用户真 ~/.claude（index.ts:543），测试不碰用户家目录（test-272:89 同款三钉先例）。
    env: { ...process.env, CCR_DATA_DIR: DATA, CCR_ORG_DIR: join(DATA, "org"), CCR_PORT: String(PORT), CCR_NO_TITLE_GEN: "1", CCR_STORAGE_READ_MODE: "json", CCR_CLOUD_URL: "", CCR_TOKEN: "", CCR_NO_BRIDGE_MIRROR: "1", CCR_ARTIFACTS_DIR: join(DATA, "artifacts") }, // DEV-223：CCR_ORG_DIR 显式钉（P3-③ org 面补齐——原先仅靠 org 随 data 联动，且 ...process.env 展开可把运行壳遗留 CCR_ORG_DIR 注入子进程，直跑头注 env -u 即此隐患）；钉法随 272/lan-boot 既有习语
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  proc.stdout!.on("data", () => {});
  proc.stderr!.on("data", () => {});
  return { proc, pid: proc.pid! };
}

async function runSuite(): Promise<void> {
  mkdirSync(DATA, { recursive: true });

  // ============ A 电脑端：真进程 kill 复活链 ============
  console.log("A 电脑端 relay 死亡→接管（真进程实测）:");
  const t0 = Date.now();
  const r1 = await startRelay();
  spawned.push(r1); // P2-2：组登记——异常路径 finally 按此清杀（含极窄挂起形态逃逸预防）
  const up1 = await waitForOwnRelay(r1.pid, 100);
  ok(up1, `relay 首起就绪（探针验身份：lsof 持口==lock pid+pgid=${r1.pid} 自家组+token 应答——${Date.now() - t0}ms 冷启动数字入回执）`);
  if (up1) {
    const lock1 = readFileSync(join(DATA, "relay.lock"), "utf8").trim();
    ok(Number(lock1) > 0, `单实例锁写入（lock=${lock1.slice(0, 6)}…——tsx 树孙进程 pid，非 wrapper pid）`);
    ok(await ownRelayServes(r1.pid), "身份锚显式断言：/api/relay-name 应答自家 token（lsof 持口+pgid 组+应用层应答三层——竞态与双 LISTEN 假绿面关死，他人占口时此断言红而非假绿，docs 约定 1/PR #217）");
    // kill -9：模拟崩溃/断电——不清锁（最坏形态：wipe 不执行的硬死）
    try { process.kill(-r1.pid, "SIGKILL"); } catch { try { r1.proc.kill("SIGKILL"); } catch {} } // 整组杀
    // 死透断言以自家 lock pid 为对象（原「端口空」裸探：他人占口时假红——断言对象换自家
    // 实例，pid ESRCH=真 relay 孙进程死透，即原「杀 tsx 父不连坐孙=端口仍占」坑的直接证据）
    let dead1 = false;
    for (let i = 0; i < 50; i++) {
      try { process.kill(Number(lock1), 0); await wait(100); } catch { dead1 = true; break; }
    }
    ok(dead1, "kill -9 后自家 lock pid 死透（posix kill ESRCH——以自家实例为对象，不误报他人持口者）");
    if (await portListening(PORT)) {
      // 自家 pid 已 ESRCH 仍口通 ⇒ 持口者非自家：他人/残留进程形态，定性记录不断言红
      // （固定口跨 worktree 无解=docs 留单第三条，任务书明示不根治、不改端带）
      const holders = portHolderPids();
      console.log(`  NOTE 8941 口通但自家 pid 已 ESRCH——持口者 pid=${holders.join(",") || "?"}（他人/残留进程持有，环境定性记录——r2 复起将撞口）`);
    } else {
      console.log("  ok kill -9 后 8941 释放（无他人持口）");
    }
    ok(existsSync(join(DATA, "relay.lock")), "陈锁残留（wipe 未及执行的断电形态——#37 场景）");
    // 再起：pid 验活应放行接管（posix kill(dead_pid,0)=ESRCH）
    const t2 = Date.now();
    const r2 = await startRelay();
    spawned.push(r2); // P2-2：组登记（同 r1）
    const up2 = await waitForOwnRelay(r2.pid, 150);
    ok(up2, `新 relay 起在陈锁上（pid 验活放行接管——断后连不上根因面排除；探针验身份三层全过；复活 ${Date.now() - t2}ms）`);
    if (up2) {
      const lock2 = readFileSync(join(DATA, "relay.lock"), "utf8").trim();
      ok(Number(lock2) > 0 && lock2 !== lock1, "锁被新进程接管覆写（孙 pid ≠ 旧锁 pid）");

      // token 复用：二连握手（supervise 重拉后 webview 用旧 token 直连的场景）
      const token = readFileSync(join(DATA, "token"), "utf8").trim();
      const wsOk = await new Promise<boolean>((resolve) => {
        try {
          const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${token}`);
          const timer = setTimeout(() => { try { ws.close(); } catch {} resolve(false); }, 4000);
          ws.on("open", () => { clearTimeout(timer); ws.close(); resolve(true); });
          ws.on("error", () => { clearTimeout(timer); resolve(false); });
        } catch { resolve(false); }
      });
      ok(wsOk, "旧 token 对新 relay 握手成功（#158-批3 token 无条件落库链——webview 无需重配）");
    } else {
      // r2 未就绪：skip r2 依赖断言（up2 已 FAIL 计数——诚实红）——lock2/token 裸读
      // 在此形态是栈崩面；r2 组不在此清杀，finally 统一清杀（逃逸预防同 r1）
      console.log("  SKIP r2 后续依赖断言（新 relay 未就绪——lock/token 裸读栈崩面由 skip 兜底；r2 组清杀见 finally）");
    }
    try { process.kill(-r2.pid, "SIGTERM"); } catch { try { r2.proc.kill("SIGTERM"); } catch {} } // 整组杀
    await wait(300);
  } else {
    // relay 未就绪（未及写锁即死——典型 worktree 缺 node_modules → tsx 模块缺失秒
    // 死；或极窄病理形态活而未写锁挂起）：skip A 段 relay 依赖断言——up1 已 FAIL
    // 计数（诚实红名单形态），后续 lock/token 裸读在此形态必栈崩；B/C 文件锚段不
    // 依赖 relay 照跑。r1 组不在此清杀——finally 统一清杀（含挂起形态逃逸持口预防）。
    console.log("  SKIP A 段 relay 依赖断言（relay 未就绪：未及写锁即死（典型缺 node_modules）或活而未写锁挂起——裸读栈崩面由 skip+finally 双兜底接管；r1 组清杀见 finally）");
  }
  // 壳侧 supervise 链（读码结论锚——cargo 测不可行，代码证据行号）：
  //   main.rs supervise_embedded_relay（#66）：1.5s 拍 try_wait 收割死句柄→端口空+WANT→
  //   重拉（2→32s 指数退避+60s 稳定清零+外部 relay 让位）；setup 尾部无条件常驻挂载。
  //   「断后连不上只能重启 app」在代码面无洞（watchdog/lock 验活/token 复用三链齐备）——
  //   真机若复现，嫌疑收敛到：pid 复用窗口（posix kill(pid,0) 对复用 pid 误判活）或
  //   node 路径环境变化（spawn 失败循环退避）。均列回执遗留。
  const mainrs = readFileSync(join(relayDir, "..", "desktop-tauri", "src-tauri", "src", "main.rs"), "utf8");
  ok(mainrs.includes("fn supervise_embedded_relay") && mainrs.includes("1500") && mainrs.includes("respawn"), "壳 supervise 锚（#66 watchdog 在：1.5s 拍+重拉——读码验证）");
  ok(mainrs.includes("takeover armed"), "启动让位分支 WANT 置真锚（外部 relay 退出后壳能接管）");

  // ============ B 手机端：退避表+前台零退避链（文件锚） ============
  console.log("B 手机端退避与恢复链（文件锚）:");
  const store = readFileSync(join(relayDir, "..", "expo-app", "src", "store.ts"), "utf8");
  ok(store.includes("const RECONNECT_BASE_MS = 1000;"), "退避起步 1s（1101 P0「重连慢」收敛——旧 3s）");
  ok(store.includes("const RECONNECT_MAX_MS = 60_000;"), "退避上限 60s 保持（后台省电+W-CLOUD② 整夜挂死死线论证仍立）");
  ok(store.includes("this.resetBackoff();"), "回前台清退避（#114 onForeground——AppState active 零退避首试）");
  ok(store.includes("retryAt - Date.now() > 6000"), "前台看门狗：>6s 后到点的重试拉立即（5s 巡检）");
  ok(store.includes("connectStartedAt && Date.now() - conn.connectStartedAt > 20_000"), "挂死 connect 20s 掐掉重发（#85 Android TCP 挂起）");
  ok(store.includes("fastRetry ? Math.min(conn.reconnectDelay, 800)"), "fastRetry 800ms 快试档在（成功即重置）");

  // ============ C 断连打点：五分类+台账+关于页 ============
  console.log("C 断连打点（connEvents 台账）:");
  for (const k of ["net-drop", "hb-timeout", "server-close", "protocol", "resume-broken"]) {
    ok(store.includes(`"${k}"`), `分类词 ${k} 在词表`);
  }
  ok(store.includes("conn.connEvents.length > 20"), "环形 cap 20（防长跑膨胀）");
  ok(store.includes("last.durMs = Date.now() - last.ts"), "复通补写 durMs（断→通时长——「重连慢」的实测数字）");
  ok((store.match(/recordConnEvent\(/g) || []).length >= 4, `记录挂点 ≥4（实测 ${(store.match(/recordConnEvent\(/g) || []).length} 处：LAN onclose/cloud onclose code 分类/connDead hb/resume）`);
  ok((store.match(/noteConnUp\(/g) || []).length >= 4, `复通挂点 ≥4（实测 ${(store.match(/noteConnUp\(/g) || []).length} 处：adoptLan/resume 恢复/云首帧）`);
  ok(store.includes("recentConnEvents(n = 3)"), "关于页只读口 recentConnEvents（private 破坏零——窄口断言）");
  const sp = readFileSync(join(relayDir, "..", "expo-app", "src", "screens", "SettingsPage.tsx"), "utf8");
  ok(sp.includes("最近断连（排障参考）") && sp.includes("s 恢复") && sp.includes("未恢复"), "关于弹窗「最近断连」段（时刻·分类·恢复时长三要素）");

}

async function main(): Promise<void> {
  // P2-2 兜底主网（#228 互审C，2026-12-03）：runSuite 任何未预期异常（含历史 ENOTDIR
  // 直崩形态、文件锚缺失）不再栈崩——catch 记诚实红，finally 无条件清杀全部已 spawn
  // 组＋清 DATA＋按 fail/errored 出退出码。异常路径退出形态三不：不栈崩、不残留
  // DATA、不逃逸持口进程（正常路径全绿时 finally 幂等无害——不改任何断言语义与
  // 输出；rmSync/汇总/退出码自 runSuite 尾部原位移入，正常路径行为等价）。
  let errored = false;
  try {
    await runSuite();
  } catch (e) {
    errored = true;
    console.error("  ERROR 套件异常路径触发（try/catch 兜底接管——非栈崩形态，证据入回执异常路径节）:", e instanceof Error ? (e.stack || e.message) : e);
  } finally {
    for (const g of spawned) killGroup(g);
    try { rmSync(DATA, { recursive: true, force: true }); } catch {}
    console.log(`\n========== conn-stability 套件：${pass} 通过 / ${fail} 失败 ==========`);
    process.exit(fail > 0 || errored ? 1 : 0);
  }
}
void main();
