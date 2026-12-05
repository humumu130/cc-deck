// DEV-39 清单1：灰度 env 覆盖文件必须首位 import——模块体先于一切业务模块执行
//（storage/config 各模块已核无顶层 env 读，函数内现读现用；文件补位后所有读点即见）。
// 机制与白名单见 boot-env.ts 头注。
import "./boot-env.js";
import { bootMark, bootDone } from "./boot-time.js"; // W-BOOTFAST：boot 分段打点（首行锚定 t0）
import { randomBytes } from "node:crypto";
import { seal, unseal } from "./e2e.js";
import { networkInterfaces, homedir, hostname, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { writeFileSync, openSync, readFileSync, rmSync, existsSync, readdirSync, statSync } from "node:fs";
import { execSync } from "node:child_process";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { attachAgentActivator } from "./agent-activator.js";
import { loadConfig } from "./config.js";
import { resolveEmployeeHome, writeSettingsFile, ensureEmployeeHomeSeed, ensureEmployeeHomeStopHook, effectiveRelayName } from "./settings.js";
import { detectLanIp } from "./lan-ip.js";
import { EventBus } from "./event-bus.js";
import { SessionManager } from "./session-manager.js";
import { startServer, startAcceptanceCloudPoll } from "./ws-server.js";
import { PatrolModule } from "./patrol.js";
import { WakeupService, envMs } from "./wakeup.js"; // T1 条件唤醒基建（DEV-43）；envMs=P2-2 装配日志真值收口（与 wakeup.ts 服务腿同源，防 Number()|| 口径分叉）
import { setWakeupService } from "./wakeup-api.js"; // T1：/api/wakeup 消费登记
import { PrTruthModule } from "./pr-truth.js"; // v8-M3-S3（t-b42f7a20）：pr_checks 谓词的 PR 真值采集腿（独立 5min 档，patrol 族挂档纪律）
import { pushCloudAlertAll } from "./cloud-push.js"; // P0-3/DL-P1-5：云桥直推外发单口
import { findGroup, listBoards } from "./projects.js"; // T1 facts：板卡状态谓词数据源；findGroup=S4 组状态探针
import { loadPlanQueue, nextRunAt } from "./plan-queue.js"; // v8-M3-S2：executor 重 arm 腿的批次存活判据（loadPlanQueue）＋cron 下一窗投影（nextRunAt）——plan-queue 只依赖 org，无环
import { appendFileSync } from "node:fs";
// W-WATCHAGENT（1104 用户令）巡查员 Agent 化：喂料模块（巡查域事实定时摘要→在编巡查员
// 会话）+ patrol overrides 启动预载（确认卡拍板过的阈值重启后持续生效——预载在前，
// PatrolModule.start 在后，周期阈值同吃到）
import { WatchFeedModule, preloadPatrolOverrides } from "./watch-feed.js";
import { warmEngineAuthCacheAsync } from "./engine-auth.js";
import { readDispatchLog } from "./org.js"; // M4：SIGTERM 退出诊断（活派单留档，graceful-restart 屏障的 relay 侧对称面）
import { gracefulExitLines } from "./graceful-exit.js"; // W-RELDEATH：SIGTERM/SIGINT 告别行（治静默死排障盲区）
import { rotateBootMarkers, writeCleanExit } from "./exit-marker.js"; // F6 首启自检（DEV-115）：上次退出证据链（写面仅生命周期钩子）
import { readPluginConfig, readQuotaThresholds } from "./plugin-config.js";
import { QuotaWatchModule } from "./quota-watch.js"; // W2-1 用量额度哨兵（DEV-71）
import { bootReplayFile, compactEvents, compactEventsFile, loadEvents, reduceHistory, rewriteFile, rewriteFileArchiving } from "./history.js";
import { loadOrCreateIdentity } from "./cloud-identity.js";
import { CloudClient } from "./cloud-client.js";
import { createPairingCodes } from "./pairing.js";
import { printQr } from "./qr.js";
import { advertiseRelay } from "./mdns.js";
import { LanPeersHub } from "./lan-peers.js"; // CONNV4 批D：LAN 邻居发现+同意流 hub（index 装配：发现生命周期+ws-server opts 注入）
import { ensureTodoToolsEnv, TODO_TOOLS_ENV_KEY } from "./todo-tools-env.js";
import { orgDir } from "./org.js";
import { listConfirms } from "./projects.js";
import { listAcceptances } from "./acceptance.js"; // [W-AWAITUSER] 推送扫描源③（watcher listAcceptances）
// W-EXPP1 角色经验回流 P1：迁移器与 GC 调度（store 纯 fs 无环；test/沙盒隔离靠 CCR_ORG_DIR）
import { migrateLessonsToExperience, startExperienceGc } from "./experience.js";
import { DecisionNotificationWatcher } from "./decision-notify.js";
import { probeSqliteDriverAtBoot } from "./storage/read-mode.js";
import { abiSentinelAtBoot } from "./build-info.js"; // DEV-39 清单3：ABI 烙印自比对（boot 横幅+/health/patrol）
import { storageStatus } from "./storage/status.js"; // DEV-39 清单4：存储灰度态单点画像（boot 行+/health/patrol）

// 内嵌模式（桌面壳 CCR_PARENT_PID 标记）：日志加时间戳——embedded-relay.log 此前
// 全是裸行，云桥翻动/断连这类时序问题无从对表排障（2026-09-18 电脑端排查之痛）
if (process.env.CCR_PARENT_PID) {
  const ts = () => new Date().toISOString().replace("T", " ").slice(0, 19) + " ";
  for (const m of ["log", "error", "warn"] as const) {
    const orig = console[m].bind(console);
    console[m] = (...a: unknown[]) => orig(ts() + a.join(" "));
  }
}

const cfg = loadConfig();

// #29（A 路补刀）：进程级兜底——HTTP/WS 回调里漏网的 throw（畸形输入触发解析异常等，
// 如 /artifacts 的 %ZZ URIError 旧例）默认行为是杀掉整个 relay，全部会话陪葬。
// 已知 throw 点都在源头修（try/catch 400），这里只兜未枚举到的：记日志留痕继续跑。
// 权衡：崩溃更糟（supervisor 重启也硬掐在途会话）；单进程本地 relay 的状态一致性
// 风险由「异常点本就未触达持久层」的工程事实覆盖。
process.on("uncaughtException", (err) => {
  console.error(`[uncaught] ${err instanceof Error ? err.stack : String(err)}`);
});
process.on("unhandledRejection", (reason) => {
  console.error(`[unhandledRejection] ${reason instanceof Error ? reason.stack : String(reason)}`);
});

// #28（2026-09-10 用户机实测根因）：同数据目录双 relay 进程（CLI 插件 supervisor +
// exe 内嵌共用 ~/.cc-deck/data，同身份连桥）被桥按 dev 顶号互踢——闪断循环、重启
// 才恢复。数据目录级单实例锁：锁内有活进程则本进程退出（先到先得，覆盖所有入口）
{
  const lockPath = join(cfg.dataDir, "relay.lock");
  try {
    const prev = Number(readFileSync(lockPath, "utf8").trim());
    if (Number.isFinite(prev) && prev > 0 && prev !== process.pid) {
      // #37（1101 用户公司机实锤：断电重启后僵尸锁永久堵门）——Windows 下 kill(pid,0)
      // 对已死 pid 常回 EPERM（权限位）而非 ESRCH：EPERM 误判「活着」→ 永久让位死循环。
      // 平台分支真验活：win32 用 tasklist 权威查询；posix 维持信号探测。
      const alive = process.platform === "win32"
        ? (() => { try { const out = execSync(`tasklist /FI "PID eq ${prev}" /FO CSV /NH`, { stdio: ["ignore", "pipe", "ignore"] }).toString(); return new RegExp(`(^|,)"?${prev}"?,`).test(out) || out.includes(String(prev)); } catch { return false; } })()
        : (() => { try { process.kill(prev, 0); return true; } catch { return false; } })();
      if (!alive) {
        console.log(`[relay] 单实例锁 pid=${prev} 已死（${process.platform === "win32" ? "tasklist 验证" : "信号验证"}，陈旧锁——#37 断电场景），接管继续`);
      } else {
        // 旧进程真活着：让位退出（exe 内嵌场景另一进程正服务 8787）。
        // 压 5s 再退：supervisor bat 循环重启，立即退出会热旋（每秒拉起即退烧 CPU）。
        console.log(`[relay] 数据目录已被 pid=${prev} 的 relay 占用（单实例锁），5s 后让位退出`);
        setTimeout(() => process.exit(0), 5_000);
        await new Promise<never>(() => {});
      }
    }
  } catch (e) {
    // ESRCH=旧进程已死（陈旧锁）/ ENOENT=无锁：正常继续，下方接管
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" && (e as NodeJS.ErrnoException).code !== "ESRCH") {
      // 权限等其他错误：不阻断启动（锁是加固不是门槛），仅记日志
      console.log("[relay] 单实例锁检查异常（忽略继续）:", (e as Error).message);
    }
  }
  try {
    writeFileSync(lockPath, String(process.pid));
  } catch {}
  const wipe = () => {
    try {
      if (Number(readFileSync(lockPath, "utf8").trim()) === process.pid) rmSync(lockPath);
    } catch {}
  };
  process.on("exit", wipe);
  // M4 claim barrier（multica T3「未确认是显式状态而非沉默」）：SIGTERM/SIGINT 退出前
  // 打印在跑派单清单——graceful-restart.ts 的等待窗保证正常路径下此刻无活单；若此处
  // 仍见活单=竞速窗漏网（等待判定与 kickstart 间隙新单进入）或人肉强杀，日志留档供
  // 重启后 reloadDispatchQueue 对账。纯诊断打印，不 gate 不等待（launchd SIGTERM→
  // SIGKILL 间隔秒级，长排空无意义——屏障在脚本层，职责见 scripts/graceful-restart.ts）。
  const shutdownDiag = (sig: string) => {
    // W-RELDEATH：告别行无条件打（旧版仅活派单时打印——SIGTERM 静默死排障盲区，
    // 2026-11-24 生产换装 kill 后日志尾部零线索）；行构造抽 graceful-exit.ts 纯函数
    let ledger: ReturnType<typeof readDispatchLog> | null;
    try { ledger = readDispatchLog(); } catch { ledger = null; /* 账不可读降级，告别行照打 */ }
    for (const l of gracefulExitLines(sig, process.pid, ledger)) console.warn(l);
    try { writeCleanExit(cfg.dataDir); } catch { /* F6 证据写失败不阻断退出主链 */ }
    wipe();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdownDiag("SIGINT"));
  process.on("SIGTERM", () => shutdownDiag("SIGTERM"));
  // F6 审查 P2：dev 终端关闭（SIGHUP）同属可捕获退出——落 clean 证据，不误报异常
  process.on("SIGHUP", () => shutdownDiag("SIGHUP"));
}

// #324 选装生命周期：被桌面壳拉起（CCR_PARENT_PID 注入）时随壳退出——壳被强杀
// （任务管理器/崩溃）收不到清理事件，这里轮询父进程存活，死了自行退出，不留孤儿 relay
const parentPid = Number(process.env.CCR_PARENT_PID ?? 0);
if (parentPid > 0) {
  setInterval(() => {
    try {
      process.kill(parentPid, 0);
    } catch {
      console.log("[relay] parent process gone, exiting embedded relay");
      process.exit(0);
    }
  }, 3000);
}

function lanIps(): string[] {
  const out: string[] = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    // 虚拟网卡/VPN 隧道（vEthernet 含 Hyper-V Default Switch、Tailscale/ZeroTier/WireGuard 等）手机不可达，排除
    if (/vmware|virtualbox|wsl|loopback|hyper-v|docker|vethernet|tailscale|zerotier|wireguard|wintun|openvpn|vpn|tap/i.test(name)) continue;
    for (const net of list ?? []) {
      if (net.family !== "IPv4" || net.internal) continue;
      // 私网段白名单（RFC1918）：排除公网网卡、169.254 链路本地等手机扫码也连不上的地址
      if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(net.address)) out.push(net.address);
    }
  }
  return out;
}

const cliArgs = new Set(process.argv.slice(2));

// --pair：向运行中的 relay 领取云桥配对码（异地网页端/设备输码接入，无需 LAN 可达）。
// bridge.json 自带端口+bridgeToken，只打 loopback——能读本机 bridge.json 的进程本就可信
if (cliArgs.has("--pair")) {
  let port = cfg.port;
  let bridgeToken = cfg.bridgeToken;
  try {
    const b = JSON.parse(readFileSync(join(cfg.dataDir, "bridge.json"), "utf-8")) as {
      port?: number;
      token?: string;
    };
    if (b.port) port = b.port;
    if (b.token) bridgeToken = b.token;
  } catch {}
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/pair-issue`, {
      method: "POST",
      headers: { "x-bridge-token": bridgeToken },
    });
    if (r.status === 501) {
      console.log("云桥未启用（未设置 CCR_CLOUD_URL/CCR_CLOUD_TOKEN），无可领配对码");
      process.exit(1);
    }
    if (!r.ok) {
      console.log(`领取失败: HTTP ${r.status}（先运行 /cc-deck 启动 relay）`);
      process.exit(1);
    }
    const d = (await r.json()) as { code: string; expires_in: number };
    console.log("");
    console.log("════════════════════════════");
    // 8 位码居中分两段（旧 6 位同款式样）；分钟数动态读 expires_in
    const half = Math.floor(d.code.length / 2);
    console.log(`  云桥配对码：${d.code.slice(0, half)} ${d.code.slice(half)}`);
    console.log("════════════════════════════");
    console.log(`${Math.round(d.expires_in / 60)} 分钟内有效、一次性。在异地网页端（${cfg.cloudUrls[0] ?? "云桥"}）或`);
    console.log("手机 App「配对码」入口输入即可接入本机 relay。");
    process.exit(0);
  } catch {
    console.log("连不上本机 relay（先运行 /cc-deck 启动）");
    process.exit(1);
  }
}

// --qr：只打印连接二维码（App 直连 + App 下载 + 控制台），不启动服务
if (cliArgs.has("--qr")) {
  const ip = lanIps()[0] ?? "127.0.0.1";
  // App 直连码（#276）：JSON {v,url,token}，CC Deck App 扫码添加服务器——地址+令牌一步到位，
  // 免手输。v 版本号留扩展余地；扫码页按 v 分发解析
  printQr(
    JSON.stringify({ v: 1, url: `ws://${ip}:${cfg.port}/ws`, token: cfg.token }),
    `App 直连（CC Deck App 内扫码添加）: ws://${ip}:${cfg.port}/ws`,
  );
  printQr(`http://${ip}:${cfg.port}/m/cc-deck.apk`, `App 下载（手机摄像头扫描）: http://${ip}:${cfg.port}/m/cc-deck.apk`);
  printQr(
    `http://${ip}:${cfg.port}/?token=${cfg.token}`,
    `网页控制台: http://${ip}:${cfg.port}/?token=${cfg.token}`,
  );
  process.exit(0);
}

// --daemon：spawn detached 自身转后台，日志追加 data/relay.log（插件 /cc-deck 用）。
// pid 文件由子进程 listen 成功后自写（onReady）：端口被占时子进程即崩，不留死 pid 覆盖原实例
if (cliArgs.has("--daemon")) {
  if (!process.env.CC_DECK_PLUGIN) {
    console.log("dev 模式（tsx 前台跑 TS 源码）不支持 --daemon，请直接前台运行");
    process.exit(1);
  }
  const rest = process.argv.slice(2).filter((a) => a !== "--daemon");
  const logFd = openSync(join(cfg.dataDir, "relay.log"), "a");
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...rest], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: { ...process.env, CC_DECK_DAEMON: "1" },
  });
  child.unref();
  console.log(`CC Deck Relay 已转后台运行（日志: ${join(cfg.dataDir, "relay.log")}）`);
  process.exit(0);
}

// pid 复用防护：Windows pid 回收快，残留 pid 文件可能指向无关进程，kill 前先校验是 node
function pidIsNode(pid: number): boolean {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
        encoding: "utf-8",
        timeout: 5000,
        windowsHide: true,
      });
      return /node/i.test(out);
    }
    if (existsSync("/proc")) return readFileSync(`/proc/${pid}/comm`, "utf-8").includes("node");
    // macOS 无 /proc，用 ps 查进程名（拿不到=已退出，走 catch 返回 false）；
    // comm 可能是完整路径，按 basename 精确比对，避免路径含 node 误判
    return "node" === execFileSync("ps", ["-o", "comm=", "-p", String(pid)], {
      encoding: "utf-8",
      timeout: 5000,
    }).trim().split(/[\\/]/).pop();
  } catch {
    return false;
  }
}

// --stop：读 relay.pid 终止后台进程（插件 /cc-deck-stop 用）
if (cliArgs.has("--stop")) {
  const pidFile = join(cfg.dataDir, "relay.pid");
  try {
    const pid = Number(readFileSync(pidFile, "utf-8").trim());
    if (pid > 0 && pidIsNode(pid)) {
      process.kill(pid);
      console.log(`CC Deck Relay 已停止（pid ${pid}）`);
    } else {
      console.log("未发现运行中的 CC Deck Relay（pid 文件失效，已清理）");
    }
  } catch {
    console.log("未发现运行中的 CC Deck Relay");
  }
  try {
    rmSync(pidFile);
  } catch {}
  process.exit(0);
}


// F6 首启自检（DEV-115）：上次退出证据链轮换——cur（上次 boot）→ prev + 写新 cur。
// 位置两道闸：①单实例锁接管之后（让位退出路径不轮换，不污染真 owner 的证据链）；
// ②CLI 辅助分发（--pair/--qr/--daemon/--stop，均已早期 exit）之后——审查 P1-1 实锤：
// launcher 瞬态 boot 若轮换（拿锁→轮换→exit(0) 无 clean），插件每次冷启都制造
// 「clean<prev」假阳性。只有真正走到服务 boot 的进程才轮换。写失败不阻断 boot。
try { rotateBootMarkers(cfg.dataDir); } catch { /* 证据链是体检增强不是门槛 */ }

// #17 第二批：产品层设置合成覆盖——env 显式设置（部署面）> settings.json（用户面，
// 三端设置项读写）> 默认值（新装开/存量关）。loadConfig 只解析 env，此处合成最终值。
// 审查修正 P1：freshInstall 用 loadConfig 预算值（此刻 token/bridge-token 已落盘，
// 现算恒存量）；default 层决定一次性物化进 settings.json——防「首靴判新装开、
// 次靴判存量关」振荡。块放早期 exit（--pair/--qr/--daemon/--stop）之后：那些
// 路径不该混入配置日志（审查修正 P3）
{
  const st = resolveEmployeeHome(cfg.dataDir, cfg.freshInstall);
  cfg.employeeConfigDir = st.value;
  if (st.source === "default") writeSettingsFile(cfg.dataDir, { employeeHome: st.enabled });
  if (st.source !== "env" && st.enabled) {
    console.log(`[config] 雇员独立家已开启（${st.source === "file" ? "设置项" : "新装默认"}）：${st.value}`);
  }
  // W-RULES1 雇员家轻种子（拍板 #7/C 路 §6.3）：独立家开启且无 CLAUDE.md 时种断链
  // 说明（存在即认绝不覆盖；自动同步用户全局文件=越权写，不做）
  ensureEmployeeHomeSeed(cfg.dataDir);
  ensureEmployeeHomeStopHook(cfg.dataDir); // W-DELIVERCB 线二部署面：雇员家 Stop 钩子（收工自报交付）
}

// #158 批1（2026-10-08）：sqlite 原生驱动 boot 探测——0.7.0-test.3 Windows 包实锤
// resources 闭包里的 better_sqlite3.node 是 darwin-arm64，win32 上加载即 dlopen 抛
// ERR_DLOPEN_FAILED，启动序列（rehydrateParkedMembers→listGroups→new Database）被炸断、
// 8787 永不监听。驱动已改可失败动态加载（storage/sqlite.ts）+ 读面降级 json 档
//（read-mode.ts viaReadMode），这里 boot 即探测：降级发生时横幅必出现在启动日志最前
//（不等首个读入口触发）；正常路径零输出、零行为变化（mac sqlite 档照常）。
probeSqliteDriverAtBoot();
bootMark("probe-sqlite");

// DEV-39 清单3（arch R-7 根因面）：ABI 烙印自比对——构建档位 vs 运行时档位错配
// （11-24 恒降级事故形态）boot 即横幅报警 + /health/patrol 暴露；tsx 源码跑=无
// 烙印静默跳过（同 verRelay 缺席降级语义）。清单4：存储灰度态 boot 一行可见
//（降级细节/四键档位恒真面见 /health storage 段——patrol 轻探针持续盯）。
abiSentinelAtBoot();
{
  const st = storageStatus();
  console.log(`[storage-boot] 读=${st.readMode}${st.effectiveReadMode !== st.readMode ? `（实效 ${st.effectiveReadMode}）` : ""} 写=${st.writeMode} 导入=${st.sessionImport} boot=${st.bootFrom}${st.driver === "failed" ? " ⚠️ driver=failed" : ""}${st.envFile.keys.length ? `（env 文件应用 ${st.envFile.keys.length} 键）` : ""}`);
}

// 历史持久化：relay/data/events.ndjson（重启后重放重建会话与时间线）
const persistPath = join(cfg.dataDir, "events.ndjson");

// #54 外部会话发图/#62 发文件的临时目录清扫：<dataDir>/../tmp 下的 img-* / file-*
// 为一次性投递物（CLI 处理过即无价值），7 天过期——启动扫一遍 + 每 6 小时日扫，双保险
function sweepTmpImages(dir: string): void {
  try {
    for (const f of readdirSync(dir)) {
      if (!f.startsWith("img-") && !f.startsWith("file-")) continue;
      const p = join(dir, f);
      try {
        if (Date.now() - statSync(p).mtimeMs > 7 * 86400_000) rmSync(p, { force: true });
      } catch {}
    }
  } catch {}
}
const tmpImageDir = join(cfg.dataDir, "..", "tmp");
sweepTmpImages(tmpImageDir);
setInterval(() => sweepTmpImages(tmpImageDir), 6 * 3600_000).unref?.();
// W-P0-FIX P0-3：boot 单遍流式重放（原三遍串联 loadEvents→compactEvents→
// reduceHistory 的等价合并；41MB 级 events 下消除 prior 全量数组驻留与重复 parse，
// 等价契约由 test-history-stream.ts 锁死）
const boot = await bootReplayFile(persistPath);
bootMark("replay-events");
const kept = boot.kept;
// R-9 审计归档位（DEV-39 清单2）：CCR_EVENTS_ARCHIVE=on 时压缩丢弃段先整段落
// <dataDir>/events-archive/ 再重写活文件（boot 压缩与 6h tick 同口径——审查返修：
// boot 是最大一刀压缩，不能豁免归档；机制与 seq 连续性取舍见 history.ts 头注）。
// 缺省 off——行为与收口前逐字节同款。
const eventsArchiveDir = process.env.CCR_EVENTS_ARCHIVE === "on" ? join(cfg.dataDir, "events-archive") : undefined;
if (boot.compacted) {
  // 归档版重写（流式二遍扫滤丢弃段；off 时=原 rewriteFile 同款）
  if (eventsArchiveDir) rewriteFileArchiving(persistPath, kept, eventsArchiveDir);
  else rewriteFile(persistPath, kept);
}
// #25-P1 events 运行期压缩：boot 压缩只此一次，长跑进程（7x24 不重启）纯追加
// 月增 ~100MB（心跳+流式帧稳定供给）。每 6h 查大小，超阈值（CCR_EVENTS_COMPACT_MB
// 缺省 64，下限 16 防误配 0）压一次——客户端重连走内存 replay 零感知，详见
// history.ts compactEventsFile 注释
const eventsCompactBytes = Math.max(16, Number(process.env.CCR_EVENTS_COMPACT_MB ?? "64") || 64) * 1024 * 1024;
const compactEventsTick = (): void => {
  const r = compactEventsFile(persistPath, eventsCompactBytes, eventsArchiveDir ? { archiveDir: eventsArchiveDir } : undefined);
  if (r) console.log(`[events] 运行期压缩：${(r.before / 1048576).toFixed(1)}MB → ${(r.after / 1048576).toFixed(1)}MB${r.archived ? `（审计归档 ${r.archived} 事件 → ${r.archiveFile}）` : ""}`);
};
setInterval(compactEventsTick, 6 * 3600_000).unref?.();
const replayed = boot.sessions; // 单遍流式产物（= reduceHistory(kept) 等价）

// #292-B4b/B4c boot 对账哨+db 切源（CCR_BOOT_FROM：缺省 events 现行为；auto=对账
// 哨日志零行为切换；db=切源——库行转 ReplayedSession 形状优先喂 adopt，回放兜底
// 库缺失/损坏行（R1：库 open 先行，回放兜底语义；B4c 前提=CCR_SESSION_IMPORT=off
// 使库行为直写权威）
if (process.env.CCR_BOOT_FROM === "auto" || process.env.CCR_BOOT_FROM === "db") {
  try {
    const { ensureStoreQuiet, resolveDirs: rd } = await import("./storage/read-mode.js");
    const { bootReconcile, mergeDbOverReplayed } = await import("./storage/session-write.js");
    const dbPort = ensureStoreQuiet(rd());
    bootReconcile(dbPort, replayed as never);
    if (process.env.CCR_BOOT_FROM === "db") {
      // DEV-125 Fix A：合并逻辑出舱 session-write.ts#mergeDbOverReplayed（隔离单测够不
      // 到启动序内联块=「隔离单测不复现」的结构性原因）；logs 兜底死代码（prev.state.logs
      // ——SessionState 无此字段）随出舱修活为 prev.logs，切源不再清空回放时间线
      const r = mergeDbOverReplayed(dbPort, replayed as never);
      console.log(`[boot-from-db] 切源：库 ${r.dbRows} 行（新收养 ${r.merged}，覆盖 ${r.dbRows - r.merged}，runtime 域回放兜底 ${r.fieldFallback}）`);
    }
  } catch (err) {
    console.warn("[boot-from-db] 切源降级（boot 不受影响，回放兜底全程接管）：", err instanceof Error ? err.message : err);
  }
}

const bus = new EventBus({ preload: kept, persistPath });
bootMark("bus-ctor"); // W-BOOTFAST 细分：EventBus preload 索引 vs SessionManager 构造
const mgr = new SessionManager(bus, cfg);
bootMark("bus+mgr-ctor"); // bootfast2-r1 P2-2：同行双调合并残留已清

// ---------- bootfast2（1104 移交刀①③）：listen 先起 + 中段后台化 ----------
// 原序：中段（adopt/pinned/leader/notify/...共 20+ 步，实测三大头 78%）全跑完才
// startServer——用户 1-2min「relay 未启动」。新序：闭包声明（引用语义后填充）+
// startServer 前移到 mgr 构造后（listen ≤2s），全部数据步进后台段（booting 期
// SNAPSHOT boot.phase=loading 端上可感）。顺序敏感约束（W-RESTARTDESIGN F2
// adopt→pinned→ledger 回灌→reload；ensureLeader 后于 pinned；parked 先于 autoRevive）
// 在后台段内保持原相对序。
// 云桥：CCR_CLOUD_URL 配置了才启用（出站连桥，公司网络友好）。
// 逗号分隔多桥并行：每桥一个 CloudClient，手机/网页各自连任一桥都能互通
let lanAuthNonces: Map<string, number> | null = null;
let cloudIdentity: ReturnType<typeof loadOrCreateIdentity> | null = null;
const cloudClients: CloudClient[] = [];
const pairCodes = createPairingCodes();
// W-SRCLABEL #134：relay 源显示名单点（ws-server LAN 快照 + cloud-client 云快照共用）。
// #100 自定义名（dataDir/relay-name 文件）优先；**缺省回落主机名**——此前文件未设即
// 空名，W-SRC2 的 withRelaySource「空名=零注入」守卫随之清零：两台 relay 的会话全无
// relay_source，web 聚合 srcSet 塌成 1 → CSS 门控隐藏全部源标签（1022 用户截图根因）。
// 主机名恒在场 → relay_name/relay_source 恒下发，源身份不再依赖用户先去设置页命名
// #272：读写收编 settings.ts 单源模块（effectiveRelayName 现算——setRelayName 改名后
// SNAPSHOT/reconcile 免重启带新名）；此处仅保留注入闭包形态
const relayNameOf = (dataDir: string): string => effectiveRelayName(dataDir);

// CONNV4 批D（connv4d）：LAN 邻居 hub——发现（browse _ccdeck._tcp）+发起（HTTP 出站
// 密封请求帧）+受理（外来帧→确认卡→决议副作用）。selfDev/keypair 闭包读 cloudIdentity
//（下方预构造——R1 P1-1 定谳：bootfast2 把云桥块后台化后 listen 回调先于原云桥块的
// 唯一赋值点执行，onReady 里 advertiseRelay 求值 hub.txt() 时恒 null → TXT 恒发
// v:"2" 空帧 → 同版本部署互不可见=LAN 发现腿死路；身份构造是几 ms 级小文件读
//（cloud-keypair/wan-secret/peers/tenant 四文件），提前到 listen 前不伤「listen ≤2s」
// 目标。失败留 null 由云桥块重试（重演既有后台段 catch 兜底——前台不因身份文件损坏
// 崩进程）。无云桥形态（cloudUrls 空）不构造：txt()=null → 仍发 v2 空帧
//（#316 手表广播行为零变化——TXT 无 dev/pk 被发现侧忽略）、受理面 503。
if (cfg.cloudUrls.length) {
  try {
    cloudIdentity = loadOrCreateIdentity(cfg.dataDir);
  } catch (e) {
    console.warn(`[boot] 云身份预构造失败（云桥段重试）: ${e instanceof Error ? e.message : String(e)}`);
  }
}
const lanPeersHub = new LanPeersHub({
  selfDev: () => cloudIdentity?.relayDev ?? "",
  selfName: () => relayNameOf(cfg.dataDir),
  keypair: () => cloudIdentity?.keypair ?? null,
  dataDir: cfg.dataDir,
});
startServer(bus, mgr, cfg, {
  cloudHasPhones: () => cloudClients.some((c) => c.hasActivePhones()),
  pairCodes, // bootfast2：恒传（云桥后台段起——pairCodes.issue 引用语义恒可用）
  // relay_dev 随 SNAPSHOT 下发（云桥启用即有身份，含未设 cloudToken 的仅配对场景）：
  // 客户端据此证明 LAN 直连条目与云桥条目是同一台 relay，自动合并重复条目。
  // wan_dev（F7）：手表 /wan 凭据 dev，手机端拼进手表连接配置（旧客户端自动忽略）
  // bootfast2-r1 P1-4（A 审）：spread 守卫是急切求值——startServer 前移后 cloudIdentity
  // 尚未构造（云桥块在后台段），`cloudIdentity ? {...} : {}` 求值恒空=两 opt 永不注册
  //（relay_dev/wan_dev 停发，#95/#134 合并链断）。改恒展开+闭包内判空（ws-server 侧
  // `?.() ?? ""` 空值守卫既有，空值即不下发——语义与旧序等价）。
  cloudRelayDev: () => cloudIdentity?.relayDev ?? "",
  cloudWanDev: () => cloudIdentity?.wanDev ?? "",
  // CONNV4C1：已配对设备快照（/api/device-admin list 混源台账数据源）——identity
  // peers（设备名/配对时刻/最近活跃）⊕ 各桥 hasActiveDev（在线=持有活跃 hello 连接）
  cloudPeers: () => {
    if (!cloudIdentity) return [];
    return [...cloudIdentity.peers.entries()].map(([dev, e]) => ({
      dev,
      name: e.name || dev,
      paired_at: e.paired_at,
      last_seen: e.last_seen ?? 0,
      online: cloudClients.some((c) => c.hasActiveDev(dev)),
    }));
  },
  // #100 relay 自定义名称：dataDir/relay-name 单行文件（web 设置 relay 页可写）；
  // W-SRCLABEL #134：缺省回落主机名（relayNameOf 单点，云通道同源）
  relayName: () => relayNameOf(cfg.dataDir),
  // CONNV4 批D：LAN 邻居发现+同意流 hub（lan-peers.ts；三端点 trio 详见 ws-server）
  lanPeers: lanPeersHub,
  // #95 云身份 LAN 握手（回箱挑战，详见 ws-server opts 注释）
  lanHint: () => {
    const ip = detectLanIp(networkInterfaces());
    return ip ? `${ip}:${cfg.port}` : "";
  },
  lanAuthHello: () => (cloudIdentity ? { relay_dev: cloudIdentity.relayDev, nonce: randomBytes(16).toString("base64") } : null),
  lanAuthHandle: (dev, box) => {
    if (!cloudIdentity) return { ok: false as const, error: "no identity" };
    // dev 为明文路由键：用该 dev 的配对公钥作发送者公钥解 box（天然验持钥者身份）
    const peer = cloudIdentity.peers.get(dev);
    if (!peer) return { ok: false as const, error: "unknown device" };
    const inner = unseal<{ nonce?: string }>(box, peer.pubkey, cloudIdentity.keypair.secretKey);
    if (!inner || !inner.nonce) return { ok: false as const, error: "bad box" };
    if (!lanAuthNonces) lanAuthNonces = new Map();
    const now = Date.now();
    for (const [n, t] of lanAuthNonces) if (now - t > 60_000) lanAuthNonces.delete(n);
    if (lanAuthNonces.has(inner.nonce)) {
      lanAuthNonces.delete(inner.nonce);
    } else if (inner.nonce.length < 16 || inner.nonce.length > 44) {
      return { ok: false as const, error: "bad nonce" };
    }
    const reply = seal({ token: cfg.token, port: cfg.port }, peer.pubkey, cloudIdentity.keypair.secretKey);
    return { ok: true as const, box: reply };
  },
  // daemon 子进程 listen 成功后自写 pid（父进程不预写，端口被占时不留死 pid）
  onReady: () => {
    // #316 mDNS 广播（_ccdeck._tcp）：手表同 WiFi 零配置发现；失败静默（组播被拦不影响其余）。
    // CCR_NO_MDNS=1 关断（测试/沙盒）：真启动测试 relay ×3 会往局域网发 3 个同名
    // 幽灵实例，同网真实设备短窗内可见（#20 审查实锤）。生产不设，广播行为不变
    if (process.env.CCR_NO_MDNS !== "1") {
      // CCR_MDNS_NAME：广播名覆盖（#36 M2 并行测试版，2026-10-03）——同机双 relay
      // 并存（生产 8787 + M2 8788）时发现列表可分辨；缺省与生产逐字节一致
      // CONNV4 批D：TXT 附 v2 帧（dev/nm/pk——上方预构造就绪即首帧全量，LAN 邻居
      // 可见；无云桥形态 hub.txt()=null 只发 v:"2" 空帧，手表发现零影响）；同门启动
      // browse 发现（组播被拦静默降级→/api/lan-peers mdns:false→web 源列表 LAN 段隐藏）
      advertiseRelay(cfg.port, process.env.CCR_MDNS_NAME ?? `CC Deck Relay (${hostname()})`, lanPeersHub.txt() ?? undefined);
      lanPeersHub.start();
    }
    if (process.env.CC_DECK_DAEMON === "1") {
      writeFileSync(join(cfg.dataDir, "relay.pid"), String(process.pid), "utf-8");
    }
    // hooks 桥接配置：listen 成功后才写（启动失败不覆盖持端口 relay 的配置）。
    // 开发模式额外镜像到 ~/.cc-deck/data（hook 的首选目录）：dev/插件两个 relay
    // 换班持端口时，hook 读到的 token 始终属于实际活着的 relay，杜绝 403 失联（#211）
    const bridgeJson = JSON.stringify({ port: cfg.port, token: cfg.bridgeToken });
    writeFileSync(join(cfg.dataDir, "bridge.json"), bridgeJson, "utf-8");
    const hookHome = join(homedir(), ".cc-deck", "data");
    // 沙箱测试形态不镜像（2026-10-02 实锤）：check-bundle-sync 冒烟（mktemp /tmp +
    // 40000+ 随机端口）与测试套件（CLAUDE_CONFIG_DIR 隔离 ~/.claude）走此分支会把
    // 随机端口/临时 bridgeToken 顶进生产 ~/.cc-deck/data/bridge.json——hooks/deliver
    // 读到死端口全断（当晚 deliver 连 46086 拒连实锤；2026-09-28 事故同型）。
    // 镜像语义只属于真实 dev 形态（repo 内 dataDir、不隔离 CLAUDE 配置），
    // #211 dev/插件换班语义不受影响。CCR_NO_BRIDGE_MIRROR=1 另留显式关断
    //（判断口径 ==="1"，与 CCR_NO_TITLE_GEN/CCR_WATCHDOG_DISABLE 约定对齐：
    // 真值判断会把 "0"/"false" 等显式保留意图也当关断）。
    // macOS os.tmpdir() 是 /var/folders/…，mktemp 惯用的字面 /tmp 须一并覆盖
    const sandboxed =
      !!process.env.CLAUDE_CONFIG_DIR ||
      [tmpdir(), "/tmp", "/private/tmp", "/var/tmp"].some((t) => (cfg.dataDir + sep).startsWith(t + sep));
    if (process.env.CCR_NO_BRIDGE_MIRROR !== "1" && cfg.dataDir !== hookHome && !sandboxed && existsSync(hookHome)) {
      try {
        writeFileSync(join(hookHome, "bridge.json"), bridgeJson, "utf-8");
      } catch {}
    }
    // 任务工具门控的用户级兜底（listen 成功后做，启动失败不碰用户文件）：终端自开的
    // 会话不是 relay spawn 的，进程级注入管不到——幂等补写 settings.json env，让之后
    // 新开的终端会话也有任务工具。只在键缺失时补，用户显式设置一律尊重（见模块头注释）
    try {
      if (ensureTodoToolsEnv() === "written") {
        console.log(`  兜底:   已补 ${TODO_TOOLS_ENV_KEY}=1（用户 settings.json，新开会话生效）`);
      }
    } catch {} // 模块内部已吞写失败，这里只防未预期异常影响启动
  },
});
// 简启动行（listen 即打——不依赖后台段数据；详情行随后台段完成打）
console.log("CC Deck Relay 已启动（HTTP 先行——数据加载中）");
console.log(`  进程:   pid=${process.pid}（${process.env.CCR_PARENT_PID ? "内嵌·壳孵化" : "独立前台"}）｜端口: ${cfg.port}`);

// ---------- bootfast2 刀③：boot 后台段（数据渐进——完成处 data-ready）----------
// bootfast2-r1 P1-2/P2-5（A 审）：yieldLoop=真事件循环让出（setImmediate）——async IIFE
// 无 await=同步跑完，listen 回调被数据步阻塞到全部就绪（实测 HTTP 5.2~6.3s）。每个重步
// 后让一次：listening 回调/HTTP/WS 在数据加载期即服务（A 审 V2 单 yield 实证 listen 即达
// 627~822ms；多 yield=窗口更稳）。尾部 .catch（P2-5）：后台段任一未捕获异常兜底打印
// +data-ready 置位，免 unhandled rejection 全进程崩（listen 后崩比修前「listen 前崩」更险）。
const yieldLoop = () => new Promise<void>((r) => setImmediate(r));
void (async () => {
  await yieldLoop(); // 进段先让一轮——listen 事件最早期可达
  // 刀②：mgr 构造器迁出的确认单对账（adopt 前完成——#018-R1FIX1 P2-5 语义锚）
  try { mgr.reconcileOrphanConfirmsOnBoot(); } catch (e) { console.warn(`[orphan-confirms] boot 对账失败: ${e instanceof Error ? e.message : String(e)}`); }
  await yieldLoop();
  // bootfast2：pending 聚合基线首算（ctor 占位迁出——黑盒 1.4s sqlite 首建随此后移）
  try { mgr.refreshPendingUserActionsBaseline(); } catch { /* 基线按空，帧驱动自愈 */ }

// W-ACTIVATOR 事件驱动自动复活（停摆杜绝第三刀）：liveness 门守投递咽喉，本激活器
// 守「死了没人投递」的死角（SESSION_ERROR/派单失败触发）。CCR_NO_ACTIVATOR=1 逃生阀。
attachAgentActivator(bus, mgr);
const adopted = mgr.adopt(replayed);

// 重放会重写历史状态（非终态→ERROR、清 waiting_request），但重连客户端走
// last_seq 补发拿不到 SNAPSHOT——为每个收养会话广播一次当前状态，补发路径也能收敛。
// #53 手动命名的会话随帧带 title：已连接端本地缓存的可能还是压缩回放前的旧名，
// 不带就只有新载入页面（SNAPSHOT）能拿到恢复后的名字
for (const s of mgr.snapshot()) {
  bus.emit(s.session_id, "SESSION_UPDATED", {
    status: s.status,
    action_summary: s.action_summary,
    stats: { ...s.stats },
    ...(s.usage ? { usage: s.usage } : {}),
    ...(s.title_locked ? { title: s.title, title_locked: true } : {}),
  });
}

// #49 置顶会话休眠登记（2026-09-09 用户拍板：开机不自动 resume）：pinned-sessions.json
// 清单内会话只标 saved（可见不可操作、卡片「已保存」），用户点卡发 COMMAND_RESUME_SESSION
// 才用 transcript resume 按需拉起——不拉 SDK 子进程，启动零成本
const pinned = mgr.applyPinned();
bootMark("adopt+broadcast");
  await yieldLoop(); // P1-2：重步后让出（listen/HTTP 窗保活）

// #26 矩阵式团队 M1：组织 Leader 常驻化（逻辑常驻 = org cwd + org.json 锚；物理按需
// 拉起）。必须在 applyPinned 之后：pinned 清单的双向静默清理可能刚把失联 Leader 的
// 条目摘掉（events 压缩挤掉 CREATED → 内存无此会话 → 文件条目被清），锚才是权威，
// ensureLeader 把休眠卡重建并重新入 pinned。除首建带上岗引导 spawn 一次外零 spawn
//（首建即 spawn，见 org.ts 引导注释）；org 目录不可用时只横幅点名，不阻断 relay
// 其余功能（下次启动重试）
const leader = mgr.ensureLeader();
bootMark("pinned+leader");
  await yieldLoop(); // P1-2：重步后让出（listen/HTTP 窗保活）

const decisionNotify = new DecisionNotificationWatcher({
  dataDir: cfg.dataDir,
  listConfirms,
  snapshotSessions: () => mgr.snapshot(),
  leaderSessionId: () => mgr.getLeaderSessionId(),
  notify: (sessionId, text) => mgr.notifyConfirm(sessionId, text),
  // [W-AWAITUSER]（1104 用户令）：源③验收单入扫描 + 用户推送腿（USER_NOTE 全端弹
  // 系统通知——同 /api/notify mode=confirm 通道，patrol.sh:4 先例；同 key 滞留超
  // 阈值只推一次，限频锚 user_pushed_at 持久在 watcher 台账）
  listAcceptances: () => listAcceptances(),
  userPush: (text) => mgr.emitUserNote(text),
});
decisionNotify.start();
// [W-AWAITUSER] 聚合清单 60s 兜底轮：验收登记是 CLI 直写磁盘的 out-of-band 写面
//（无事件可挂），值变才发=静默零帧（帧驱动挂点见 session-manager 各 refresh 调用）
mgr.startPendingUserActionsTick();

// #26 M3 审查修正：挂起标记重启重建——org_parked 是内存态不进事件流，重启后组仍
// parked（projects.json 持久）但成员标记全丢（熟手池 parked 口径失真 + 下方
// autoReviveManaged 的豁免失效）。必须在 autoReviveManaged（5s 延迟）之前按组状态
// 反推补标；零 spawn，纯标记复原
const parkedRehydrated = mgr.rehydrateParkedMembers();

// #26 M3 挂起自动化：两周无活动的在办组 → Leader 主动建议暂缓（确认卡，用户点头
// 才挂；CCR_ORG_STALE_DAYS 覆盖窗口，0=关）。boot 即扫一轮 + 每小时巡检
mgr.startStaleScan();

// P0 编制膨胀根修（2026-10-15 用户实锤「编制膨胀 65 席」）：①boot 首轮裁剪——
// 保留命名角色/会话存活/24h 内有活动，其余泛 worker 出编制（不删会话，复拉走
// member-add；面板团队数即时收敛）；②裁剪定时（CCR_ORG_TRIM_HOURS 缺省 6h，0=关，
// CCR_NO_HEADCOUNT_TRIM=1 全停）；③派单排队队列重启回灌（触顶全忙排队不扩编，
// 有空闲即接续）。首轮裁剪在收养广播之后跑，报告落 org/headcount-trim-report.json
try {
  const trim = mgr.trimHeadcounts({ auto: true }); // [W-SEAT-SEMANTICS] boot 轮=auto（每 gid 首裁走确认卡闸）
  if (trim.data.totalTrimmed > 0) {
    console.log(`[headcount-trim] boot 首轮：裁减 ${trim.data.totalTrimmed} 席（${trim.data.groups.map((g) => `${g.name} ${g.before}→${g.after}`).join("；")}），清单见 org/headcount-trim-report.json`);
  }
} catch (e) {
  console.warn(`[headcount-trim] boot 首轮失败（下轮定时重试）: ${e instanceof Error ? e.message : String(e)}`);
}
mgr.startHeadcountTrim();
bootMark("notify+parked+trim");
  await yieldLoop(); // P1-2：重步后让出（listen/HTTP 窗保活）
// W-RESTARTDESIGN F2 钉死顺序：adopt(:311)→applyPinned(:330)→ledger 回灌→reload
// ——saved（pin 休眠）会话照灌（flushResumeBacklog 恢复时消费）；失败只 warn 队列按空
try {
  mgr.loadRestartLedgerOnBoot();
} catch (e) {
  console.warn(`[restart-ledger] boot 回灌失败（账面按空，未投递通知面丢失本轮）: ${e instanceof Error ? e.message : String(e)}`);
}
try {
  mgr.reloadDispatchQueue();
} catch (e) {
  console.warn(`[dispatch-queue] 重启回灌失败（队列按空处理）: ${e instanceof Error ? e.message : String(e)}`);
}
// W-DRAINFIX（1111 用户实锤断档死锁治本）：排水周期兜底注册——drain 原六触发点全是
// 事件边，编制全闲+队列挂单=零事件永哑火（fzone-b1 断档→B1R 入队→15 编制全闲实锤）；
// sweep 定时（CCR_DISPATCH_SWEEP_MIN 缺省 5min）补「事件+周期」双触发 + 断档悬账收口
//（详见 session-manager.ts sweepDispatchQueueOnce 注释）
mgr.startDispatchSweep();
try {
  // W-GATEFIX：90s 回执闸的重启兜底——触发窗内重启丢的定时器由此补跑（TTL 10min）
  const n = mgr.recoverPendingReceiptChecks();
  if (n > 0) console.log(`[receipt-gate] boot 补跑 ${n} 个到期回执核对`);
} catch (e) {
  console.warn(`[receipt-gate] boot 补跑失败（pending 账保留，下轮重启再试）: ${e instanceof Error ? e.message : String(e)}`);
}

// W-EXPP1 角色经验回流 P1（2026-10-10）：① 旧 lessons 内容性条目一次性迁移——先迁后
// 切（REL 建-2）：报错只 warn 不阻断启动，旧域数据原样冻结（停灌不删），下次启动按
// source lesson id 幂等重跑；② GC 机械档调度挂载（双轨触发+启动补跑+饱和降频，tick
// 内自检 plugin-config experience 总开关）。CCR_EXP_GC_DISABLE=1 全停（测试/沙盒缝，
// 与 WATCHDOG_DISABLE 约定同型）
try {
  const mig = migrateLessonsToExperience();
  if (mig.migrated > 0 || mig.errors.length > 0) {
    console.log(`[experience] 旧 lessons 迁移：入迁 ${mig.migrated}，跳过 ${mig.skipped_auto + mig.skipped_dup}${mig.errors.length ? `，异常 ${mig.errors.length} 条（见 warn）` : ""}`);
    for (const err of mig.errors) console.warn(`[experience] 迁移异常: ${err}`);
  }
} catch (e) {
  console.warn(`[experience] 旧 lessons 迁移失败（旧域原样保留，下次启动重试）: ${e instanceof Error ? e.message : String(e)}`);
}
if (process.env.CCR_EXP_GC_DISABLE !== "1") startExperienceGc();

// #75 无人值守自动拉起：延迟几秒让收养广播/桥接先落地，再按任务存储待办把有
// 活干的托管会话 resume 起来（语义与约束见 session-manager.autoReviveManaged）
setTimeout(() => {
  try {
    mgr.autoReviveManaged();
  } catch {}
  // #PMRESUME（用户 1102 实锤×3）：值守席位先行——PM 中断续跑/空闲温床，先于 #36 跑
  // （席位通道清 pre_reboot_status 防 #36 双拉；席位豁免 pinned-dormant 闸的实锤见
  // revive.ts resumeLeaderAfterReboot 头注）
  try {
    mgr.resumeLeaderAfterReboot();
  } catch {}
  // #36 重启自愈（用户 1101 实锤）：中断前 WORKING 的托管会话自动续跑（与 autoRevive
  // 待办驱动互补——状态信号选人；CCR_RESUME_ON_REBOOT=0 逃生阀）
  try {
    mgr.resumeInterruptedByReboot();
  } catch {}
  // #102 批 C：重启后为 needs_auth 态会话挂登录兜底重探（pane 早没了——登录就绪
  // 后自动恢复三面；探测≠拉活不受 CCR_NO_AUTOREVIVE 阀控）
  try {
    mgr.scanNeedsAuthSessions();
  } catch {}
  try {
    const n = mgr.drainTurnSpool(); /* #199 C：断电窗外报补账（回放 turn-spool） */
    if (n > 0) console.log(`[chain2] turn-spool drain ${n} 条`);
  } catch {}
}, 5_000).unref?.();

if (cfg.cloudUrls.length) {
  // fix1（P1-1）：预构造失败（null）时重试——重演既有后台段行为（再抛由 IIFE 尾部
  // catch 兜底）；成功则复用同一实例（二次构造会换掉 peers Map 等实例态=写穿态丢失）
  if (!cloudIdentity) cloudIdentity = loadOrCreateIdentity(cfg.dataDir);
  mgr.setCloud(cloudIdentity);
  mgr.setPairIssuer((o) => pairCodes.issue(o));
  mgr.setLoginGranter((dev, pk, name) => {
    for (const c of cloudClients) c.grantLogin(dev, pk, name);
    return true;
  });
  // 0.4.4 跨网回传：两遍扫描——先试目标持活跃连接（hello 在线）的桥（必发必达），
  // 再回落 sighting 桥（近期见过信标，发送后靠桥 ROUTE_MISS 兜底）；防 sighting 桥
  // 排前遮蔽真正连着目标页的桥
  mgr.setImportPusher((dev, pk, payload) => {
    for (const c of cloudClients) if (c.hasActiveDev(dev) && c.pushImportTo(dev, pk, payload)) return true;
    for (const c of cloudClients) if (!c.hasActiveDev(dev) && c.pushImportTo(dev, pk, payload)) return true;
    return false;
  });
  // 议题①踢除执行器：先移除 peers（写穿落盘），再各桥发明文 pair_nack 令其立即
  // 停止重连 + 停发下行——多桥场景设备连着哪座桥都能收到失联通知
  mgr.setPeerKicker((dev) => {
    cloudIdentity?.removePeer(dev);
    for (const c of cloudClients) c.kickPeer(dev);
  });
  if (cfg.cloudToken) {
    for (const url of cfg.cloudUrls) {
      // #117：云通道 SNAPSHOT 同样下发 lan_hint/relay_name（与 ws-server 直连快照同
      // 源）——此前只给了直连路径，云通道手机永远收不到 LAN 提示（角标恒☁️）
      const c = new CloudClient(bus, mgr, cfg, cloudIdentity, pairCodes, url, {
        lanHint: () => {
          const ip = detectLanIp(networkInterfaces());
          return ip ? `${ip}:${cfg.port}` : "";
        },
        relayName: () => relayNameOf(cfg.dataDir),
      });
      cloudClients.push(c);
      c.start();
      // W-ACCOUNT：acctRelays 读口挂 globalThis（ws-server SNAPSHOT acct_relays 数据源——
      // phone 云通道同键；LAN 直连口同读此挂口，三出口同源）
      (globalThis as any).__ccAcctRelays = () => [...c.acctRelays.values()].map((x: { dev: string; name?: string; rk?: string }) => ({ dev: x.dev, name: x.name || x.dev, rk: x.rk || "", online: true }));
      (globalThis as any).__ccAccountChanged = () => { for (const cc of cloudClients) { try { (cc as any).reconnect?.(); } catch {} } }; // account-set 重连口（CloudClient 公开 reconnect——无则重连走看门狗自愈）
    }
  }
  // X1 多机编排：xmsg 传输面装配（跨桥聚合——多桥并行时发送/回执逐桥全发，对端
  // msg_id seen 幂等去重；发现逐桥尝试。策略面在 xmsg 控制器，密钥只在本层）
  mgr.setXmsgTransport({
    myDev: () => cloudIdentity!.relayDev,
    myTenant: () => {
      try { return cloudIdentity!.loadTenantCred()?.tenant ?? null; } catch { return null; }
    },
    send: (dev, inner, theirPubkey) => {
      let any = false;
      for (const c of cloudClients) any = c.xmsgSend(dev, inner as unknown as Record<string, unknown>, theirPubkey) || any;
      return any;
    },
    ack: (dev, theirPubkey, inner) => {
      let any = false;
      for (const c of cloudClients) any = c.xmsgAck(dev, theirPubkey, inner as unknown as Record<string, unknown>) || any;
      return any;
    },
    discover: async (dev) => {
      for (const c of cloudClients) {
        const pk = await c.xmsgDiscover(dev);
        if (pk) return pk;
      }
      return null;
    },
  });
}

// 云通道活跃手机计入"手机在线"：云桥场景下提问/权限照常门控（否则手机在场却直接放行本地）
// pairCodes 仅云桥启用时下发（无云桥时配对码无处消费，领了也白领）
// #175 验收单云通道回流（公司网提交走 CF Worker→KV，relay 每 60s 拉回+通知）
startAcceptanceCloudPoll(cfg, mgr, bus);
bootMark("cloud+backfill");
  await yieldLoop(); // P1-2：重步后让出（listen/HTTP 窗保活）
// W-PATROL 巡检哨兵（内置定时模块）：30min 全巡（worker 帧新鲜度/看板漂移）+ 5min 轻探针
// （磁盘/dataDir 可写/事件循环漂移）。开关=plugin-config 第十键 patrol（默认开）+
// CCR_PATROL=0 应急停；异常经 notifyDone 推用户（/api/notify 绿框同通道）。
// 自愈（kickstart 自拉）由壳负责，本模块只报告不动进程。
if (process.env.CCR_PATROL !== "0" && readPluginConfig().patrol) {
  // W-WATCHAGENT：预载先于 start——用户拍板过的 patrol overrides 注入 env，PatrolModule
  // start() 读周期（CCR_PATROL_LIGHT_MS/FULL_MS 缓存值）时同吃到（✓ 后重启生效的载体）
  preloadPatrolOverrides(cfg.dataDir);
  // P0-3/T1（DEV-43）：云桥直推外发腿——patrol 升级（DL-P1-5）与 wakeup 谓词触发
  //（T1）共用同一条手机推送通道（pushCloudAlertAll → 桥 POST /alert）。云桥禁用
  //（cloudUrls 空）时腿缺席（升级回落本机通知+报告，与旧形态一致）。
  const cloudPushLeg = cfg.cloudUrl
    ? (title: string, body: string) => {
        void pushCloudAlertAll({ cloudUrl: cfg.cloudUrl, cloudToken: cfg.cloudToken, dataDir: cfg.dataDir }, title, body, "critical")
          .then((r) => {
            if (r.results.some((x) => !x.ok)) {
              console.log(`[cloud-push] 外发未全达（${r.targets.length} 目标）：${r.results.map((x) => `${x.status}${x.delivered ? "/dlv" : ""}${x.error ? ":" + x.error : ""}`).join(" ")}`);
            }
          })
          .catch(() => { /* 外发尽力而为 */ });
      }
    : undefined;
  new PatrolModule(mgr, {
    dataDir: cfg.dataDir,
    reportPath: join(cfg.dataDir, "patrol-report.md"),
    enabled: () => process.env.CCR_PATROL !== "0" && readPluginConfig().patrol,
    cloudPush: cloudPushLeg,
  }).start();
  // W-PRBACKFLOW：PR 评论回流（Trigger→Subscription 直达交付 worker，DS 末跳）——独立
  // 5min 档（不占 patrol 周期位），档位挂 patrol 族（autoTierOf 单点：off=零研判/
  // observe=干跑记账/auto=投递，见 pr-comment-trigger.ts）；与 patrol 同实例化闸
  //（巡查关=回流关——同族联动，CCR_PR_COMMENT=0 应急停）。周期消费面在
  // SessionManager.runPrCommentCycleOnce（notifyConfirm/noteSubFanout/PM 回落在手边）。
  if (process.env.CCR_PR_COMMENT !== "0") mgr.startPrCommentWatch();
}
// v8-M3-S3（t-b42f7a20）：PR 真值采集腿——pr_checks 谓词的事实面（调研 §三：轮询
// 路线四条论证已定，webhook 不做）。独立 5min 档（CCR_PR_TRUTH_MS，0=显式关；
// 首拍相位 50s——patrol 0s/pr-comment 20s/quota 35s 之后错峰）；受查集=在途/审查中
// 派单关联 PR（板卡 pr_url 优先→台账行→回执正则）＋单拍上限 CCR_PR_TRUTH_MAX
//（缺省 8）＋陈旧阈 2 拍（fail-open：gh 失败/陈旧→事实面空→谓词恒 false，禁止旧
// 真值触发唤醒）。gh 走 CCR_GH_PROXY 单源 env（ghSpawnEnv——本批四处统一：本腿/
// pr-comment/patrol 刀3/刀1）。与 CCR_WAKEUP 正交：wakeup 总闸关则本腿不装
//（谓词面随总闸消失，腿单独存活无消费面）。CCR_PR_TRUTH=0 应急停。
let prTruth: PrTruthModule | null = null;
if (process.env.CCR_WAKEUP !== "0" && process.env.CCR_PR_TRUTH !== "0") {
  prTruth = new PrTruthModule({
    report: (line) => {
      try {
        appendFileSync(join(cfg.dataDir, "pr-truth-report.md"), `[${new Date().toLocaleString("zh-CN", { hour12: false })}] ${line}\n`);
      } catch { /* 尽力而为 */ }
    },
  });
  prTruth.loadFromDisk(); // 重启不冷启动（条目新鲜度自然裁决可用性）
  prTruth.start();
  console.log(`[pr-truth] PR 真值采集腿已装配（5min 档＋相位 50s，单拍上限 8，陈旧阈 2 拍；CCR_PR_TRUTH=0 关；gh 代理=CCR_GH_PROXY 单源）`);
}
// v8-M3-S2 装配序修正：QuotaWatchModule 实例化前移到 wakeup 块之前（prTruth :845 先例
// 同款）——quota_recovered 谓词的 facts 面（payload().pct5h）需在 wakeup 块内闭包引用，
// 原块在 wakeup 之后＝装配序坑。实例化不建定时器（start 才建），前移零行为变化；开关
// 语义不变（usageQuota 闸拦拍不拦 start、CCR_QUOTA=0 应急停不 start——两判断留原位尾段）。
// const 非 let-null：实例化无条件（prTruth 有腿闸故 let-null，本件无此形态）。
const quotaWatch = new QuotaWatchModule(mgr, {
  dataDir: cfg.dataDir,
  reportPath: join(cfg.dataDir, "quota-report.md"),
  bus,
  enabled: () => process.env.CCR_QUOTA !== "0" && readPluginConfig().usageQuota,
  warnPct: () => readQuotaThresholds().warn,
  stopPct: () => readQuotaThresholds().stop,
  ...(cfg.cloudUrl
    ? {
        cloudPush: (title: string, body: string) => {
          void pushCloudAlertAll({ cloudUrl: cfg.cloudUrl, cloudToken: cfg.cloudToken, dataDir: cfg.dataDir }, title, body, "critical")
            .then((r) => {
              if (r.results.some((x) => !x.ok)) {
                console.log(`[quota] 云推未全达（${r.targets.length} 目标）：${r.results.map((x) => `${x.status}${x.delivered ? "/dlv" : ""}${x.error ? ":" + x.error : ""}`).join(" ")}`);
              }
            })
            .catch(() => { /* 外发尽力而为（报告行已落盘） */ });
        },
      }
    : {}),
});
(globalThis as unknown as { __ccQuotaPayload?: () => unknown }).__ccQuotaPayload = () => quotaWatch.payload();
// T1 条件唤醒基建（DEV-43）：规则表 data/wakeup-rules.json + 谓词器最小集（会话
// 状态/板卡状态/通知账积压），事实成立才外发（云桥直推通道）、expires 兜底必触达。
// DEV-54 装配解耦：本块在 patrol 闸外（wakeup 对 PatrolModule 零运行时依赖——
// CCR_PATROL=0 应急停/巡查键关只停巡查族，不再连带哑掉 wakeup 使已 armed 规则
// 静默死）；CCR_WAKEUP=0 是唯一杀开关。周期 CCR_WAKEUP_CHECK_MS（缺省 30s，
// 0=关）。规则创建口=POST /api/wakeup（ws-server，LAN token 同 /api/notify 族）。
// DEV-52 必达重试：外发腿消费 pushCloudAlertAll 投达真值（任一目标 delivered=
// 投达，patrol 必达位同口径），未达由 WakeupService 每拍重发至投达/必达窗尽
//（CCR_WAKEUP_RETRY_MS，缺省 24h）。云桥禁用时外发腿报通道缺席（permanent——
// 首拍即放弃必达转报告行：规则照评照记账，触达面降级但不静默）。
if (process.env.CCR_WAKEUP !== "0") {
  // v8-M3-S2：报告单口（report 选项与 executor 闭包共用——同文件同格式）
  const wakeupReportAppend = (line: string) => {
    try {
      appendFileSync(join(cfg.dataDir, "wakeup-report.md"), `[${new Date().toLocaleString("zh-CN", { hour12: false })}] ${line}\n`);
    } catch { /* 报告尽力而为 */ }
  };
  const wakeupSvc = new WakeupService({
    dataDir: cfg.dataDir,
    push: async (title, body, level) => {
      if (!cfg.cloudUrl) return { delivered: false, permanent: true, error: "云桥未配置——触达面缺席" };
      const r = await pushCloudAlertAll({ cloudUrl: cfg.cloudUrl, cloudToken: cfg.cloudToken, dataDir: cfg.dataDir }, title, body, level);
      const delivered = r.results.some((x) => x.delivered);
      const error = delivered
        ? undefined
        : r.targets.length === 0
          ? "无配对手机"
          : (r.results.map((x) => `${x.status}${x.error ? ":" + x.error : ""}`).join(" ").slice(0, 120) || "unknown");
      return { delivered, error };
    },
    facts: () => ({
      // v8-M3-S3：pr_checks 事实面（采集腿缺席/腿关/数据陈旧=空集→谓词恒 false，
      // fail-open 不炸——wakeup-api 词表照收 pr_checks 规则，等腿恢复自然可触发）
      ...(prTruth ? prTruth.truthFacts() : { prChecks: [], prDispatchUrl: {} as Record<string, string> }),
      // v8-M3-S2：额度事实面——QuotaWatch payload 数值切片（探针关/未装配/取数失败
      // →pct5h null→quota_recovered 恒 false，fail-open；token 原文不出 quota-watch
      // 内存，此处只消费 pct5h 数值面——quota-watch :5-9 军规同款）。
      quota: (() => { const qp = quotaWatch.payload(); return { pct5h: qp?.pct5h ?? null }; })(),
      sessions: mgr.snapshot().map((s) => ({ sessionId: s.session_id, status: s.status, external: !!s.external })),
      // v8-M2 E2 事实面升格：id 一等字段直传（entry_id 精确键的匹配面）；M1 弱锚
      // 「text｜id」拼接退役（事实文本回纯 text——期望规则已切 entryId 等值锚，不再
      // 依赖文本拼接；存量 textIncludes 规则的题名子串锚不受影响，M1 期 id 锚旧规则
      // 由谓词侧 id 等值兼容兜底承接，见 wakeup.ts predicateHolds 注释）。
      // boardGroups：children_done 组级事实（listBoards 推导不新增存储）——terminal
      // 按 done 终态计数（「done 是终态无复核态」projects.ts 口径，computeReady 依赖
      // 判定同源；submitted/ready_to_install 非终态不计入）。
      boardEntries: (listBoards() ?? []).flatMap((b) => (b.entries ?? []).map((e) => ({ id: String(e.id ?? ""), text: String(e.text ?? ""), status: String(e.status ?? "") }))),
      boardGroups: (listBoards() ?? []).map((b) => { const es = b.entries ?? []; return { id: String(b.gid ?? ""), total: es.length, terminal: es.filter((e) => e.status === "done").length }; }),
      notificationPending: mgr.notificationsList().filter((n) => !n.resolved_at).length,
    }),
    report: (line) => {
      try {
        appendFileSync(join(cfg.dataDir, "wakeup-report.md"), `[${new Date().toLocaleString("zh-CN", { hour12: false })}] ${line}\n`);
      } catch { /* 报告尽力而为 */ }
    },
    // v8-M3-S2（t-ff4962f5）：executor 放行腿——fire 且带 action 的规则执行（tick 内
    // dirty-save 后、E4 注入腿前——P2-1 对齐；E4 三闸不辖本腿）。序：①窗闸（窗外不
    // release——revive 补火/时钟漂移场景防白天放行）②releasePlanQueue（编排单点——与
    // org CLI 同链）③重 arm（cron→nextRunAt 投影下一窗 timer，计划存续=活规则链；quota
    // 一次性→批未空才重 arm 同形、批空退役）。arm 失败（如 S4 冻结组拒收）catch 进报告
    // 「计划暂停」——链断即计划亡（有声不静默），恢复=重新 org queue plan。
    executor: (rule) => {
      const act = rule.action!;
      const now = Date.now();
      // ①窗闸（裁量注记：拒放行不 return——继续走重 arm 腿，否则窗外 fire=计划猝死，
      // 与「计划存续=活规则链」矛盾；cron 的下一窗天然落窗内（cron 本身即窗），quota
      // 同形重 arm 后由谓词窗挡到窗内再 fire——窗外拒放行链不亡，自愈到下一窗）。
      let skippedByWindow = false;
      if (act.window) {
        const h = new Date(now).getHours();
        const inWin = act.window.fromHour <= act.window.toHour
          ? (h >= act.window.fromHour && h < act.window.toHour)
          : (h >= act.window.fromHour || h < act.window.toHour);
        if (!inWin) {
          skippedByWindow = true;
          wakeupReportAppend(`EXECUTOR-SKIPPED [${rule.id}] ${rule.title}: 窗口已过（本地 ${h} 时不在 ${act.window.fromHour}-${act.window.toHour}）——未放行（revive 补火/时钟漂移场景防白天放行；计划链续期到下一窗）`);
        }
      }
      if (!skippedByWindow) {
        const r = mgr.releasePlanQueue(act.batch ? { batch: act.batch } : {});
        const rd = r.ok ? (r.data as { released?: number; failed?: number; skipped?: number } | undefined) : undefined;
        wakeupReportAppend(`EXECUTED [${rule.id}] ${rule.title}: releasePlanQueue ${r.ok ? `released=${rd?.released ?? 0} failed=${rd?.failed ?? 0} skipped=${rd?.skipped ?? 0}${act.batch ? `（batch=${act.batch}）` : ""}` : `失败——${r.error}（下一窗可补——窗闸防白天放行）`}`);
      }
      if (act.cron) {
        try {
          const at = nextRunAt(act.cron, now);
          // 宽限沿用 fired 规则的 (expiresAt − at)（首 arm 由 plan 命令填；钳 1h..24h 防
          // 陈旧规则/手改文件带出离谱窗）
          const graceMs = rule.predicate.kind === "timer" && rule.expiresAt !== undefined
            ? Math.min(Math.max(rule.expiresAt - rule.predicate.at, 3_600_000), 24 * 3_600_000)
            : 2 * 3_600_000;
          wakeupSvc.arm({
            predicate: { kind: "timer", at },
            action: { kind: "queue-release", ...(act.batch ? { batch: act.batch } : {}), cron: act.cron, ...(act.window ? { window: act.window } : {}) },
            expiresAt: at + graceMs,
            ...(rule.gid ? { gid: rule.gid } : {}),
            title: rule.title, body: rule.body, createdBy: rule.createdBy,
          });
          wakeupReportAppend(`REARMED [${rule.id}] → 下一窗 ${new Date(at).toLocaleString("zh-CN", { hour12: false })}（cron ${act.cron}——计划存续=活规则链）`);
        } catch (e) {
          wakeupReportAppend(`EXECUTOR-PAUSED [${rule.id}] 计划暂停：重 arm 失败（${e instanceof Error ? e.message : String(e)}）——规则链断即计划亡（有声不静默）；恢复=重新 org queue plan`);
        }
      } else {
        // quota 一次性：批未空才重 arm 同形（triggerAfterMs 续用防抖）；批空=退役
        const alive = loadPlanQueue().some((x) => x.status === "queued" && (!act.batch || x.batch === act.batch));
        if (alive) {
          try {
            wakeupSvc.arm({
              predicate: rule.predicate,
              action: { kind: "queue-release", ...(act.batch ? { batch: act.batch } : {}), ...(act.window ? { window: act.window } : {}) },
              triggerAfterMs: rule.triggerAfterMs,
              expiresAt: now + 7 * 24 * 3_600_000,
              ...(rule.gid ? { gid: rule.gid } : {}),
              title: rule.title, body: rule.body, createdBy: rule.createdBy,
            });
            wakeupReportAppend(`REARMED [${rule.id}] quota 同形重 arm（批 ${act.batch ?? "*"} 未空——额度计划续期，7d 兜底窗重置）`);
          } catch (e) {
            wakeupReportAppend(`EXECUTOR-PAUSED [${rule.id}] 计划暂停：重 arm 失败（${e instanceof Error ? e.message : String(e)}）`);
          }
        } else {
          wakeupReportAppend(`EXECUTOR-RETIRED [${rule.id}] 额度计划退役（批 ${act.batch ?? "*"} 已空——不再重 arm）`);
        }
      }
    },
    // v8-M1 E1 wake-session 外发腿：wake=pm/both 规则 fire → 唤醒卡注入 Leader
    //（mgr.injectWakeupCard：external→bridge.extInput／托管→resumeAgent 双路径先例
    // 复用；抛错回落手机腿兜底——双投先到先投）。频控同目标 ≥60s
    //（CCR_WAKEUP_WAKE_GAP_MS 可调），同拍多规则聚合一次注入（digest 合并）。
    wake: (batch) => { mgr.injectWakeupCard(batch); },
    // S4（v8-M3）：组状态探针＋存量 gid 推导器——挂起/结项组期望规则冻结的判定源。
    // 冻结键=projects.json 组状态 SSOT（非会话级 org_parked 标——单会话消息复活清
    // 标不触发解冻）；frozenSince 按组当前状态取对应时间戳（r-fix C-1：parked→
    // parked_at、archived→archived_at——原 `??` 链在 park→revive→archive 后取复活边
    // 未清的旧 parked_at，解冻过补偿；与 projects.ts 钩子同式）。deriveGid：
    // children_done 的 boardId 即组 id；board_entry_status 按 entryId（M1 存量
    // textIncludes==卡 id 兼容口径——等值非子串）找卡所在组；题名子串锚/会话通知类
    // 推导不出→不冻（fail-open）。
    groupStatus: (gid) => {
      const g = findGroup(gid);
      return g ? { status: g.status, frozenSince: g.status === "parked" ? g.parked_at : g.archived_at } : undefined;
    },
    deriveGid: (rule) => {
      const p = rule.predicate;
      if (p.kind === "children_done") return p.boardId;
      if (p.kind === "board_entry_status") {
        const key = p.entryId ?? p.textIncludes;
        if (!key) return undefined;
        for (const b of listBoards() ?? []) {
          for (const e of b.entries ?? []) {
            if (String(e.id ?? "") === key) return String(b.gid ?? "") || undefined;
          }
        }
      }
      return undefined;
    },
  });
  wakeupSvc.start();
  setWakeupService(wakeupSvc); // ws-server /api/wakeup 消费（HTTP 创建/列表/取消）＋v8-M1 E3/S1 期望账（session-manager 经 getWakeupService 取用）
  // P2-2 日志真值收口：两键改经 envMs 单源解析（与 wakeup.ts:252/:308 服务腿同式同缺省）——
  // 旧 Number(env)||def 与服务腿分叉：显式 "0"（envMs 按意图返 0=关服务）被 || 回缺省报
  // 30000ms；负数（envMs 落缺省）被 Number 直通报 -5000ms。构造位不传 opts.checkMs/
  // retryMs，服务腿自读 envMs——此处直读同键同缺省即严格同值。
  // E4 三闸运维披露（v8-M2 E4 rev-b P2-1 备案落地，mechbatch——零行为变更纯披露）：注入腿
  //（wake=pm/both 的 PM 唤醒卡）受三闸管辖，缺省与调参键——
  //   · 同目标间隔 gap ≥60s（CCR_WAKEUP_WAKE_GAP_MS，缺省 60000）
  //   · 滑动窗 rate：1h ≤6 发（CCR_WAKEUP_WAKE_RATE_MAX=6 / CCR_WAKEUP_RATE_WINDOW_MS=3600000）
  //   · 连击 runaway：相邻 ≤10min 连击 3 发 → 注入腿暂停（CCR_WAKEUP_RUNAWAY_MAX=3 /
  //     CCR_WAKEUP_RUNAWAY_GAP_MS=600000），恢复＝连击链滑出 rate 窗滴灌放行（缺省至多 ≈1h）
  // 跳闸只挂注入腿（W5 降级）：规则照常 fire＋手机腿必达照推＋PM 主链不死（worker
  // turn-report/board-change 边独立于注入闸喂活 PM）。多 worker 并行批注意：4+ worker
  // 10min 内连续收工（本团队高频形态）即常态触发 runaway 三连 → 注入腿暂停 ≤1h、期间唤醒
  // 全部退化手机腿（用户手机成串推送）；编制并发度高时按需调大 RUNAWAY_MAX 或调小
  // RUNAWAY_GAP_MS。
  console.log(`[wakeup] 条件唤醒已装配（周期 ${envMs("CCR_WAKEUP_CHECK_MS", 30_000)}ms，必达窗 ${Math.round(envMs("CCR_WAKEUP_RETRY_MS", 86_400_000) / 3_600_000)}h，wake 腿=on（v8-M1），/api/wakeup 可用；E4 频控三闸：gap≥60s＋1h≤6＋连击3暂停——只挂注入腿，手机腿/PM 主链不受影响，env 可调）`);
} else {
  console.log("[wakeup] CCR_WAKEUP=0——条件唤醒禁用（/api/wakeup 回 503）");
}
// W-WATCHAGENT 巡查员喂料（与 patrol 同开关域：巡查关=喂料关——无报告即无料，联动
// 语义一致；独立应急停 CCR_WATCH_FEED=0）。零在册巡查员=哑然审计（上岗后首轮全量补投）。
if (process.env.CCR_WATCH_FEED !== "0" && process.env.CCR_PATROL !== "0" && readPluginConfig().patrol) {
  new WatchFeedModule(mgr, {
    dataDir: cfg.dataDir,
    reportPath: join(cfg.dataDir, "patrol-report.md"),
    enabled: () => process.env.CCR_WATCH_FEED !== "0" && process.env.CCR_PATROL !== "0" && readPluginConfig().patrol,
  }).start();
}
// W2-1 用量额度哨兵（DEV-71，borrow-wave2 §W2-1/F7）：订阅额度采集（5min 档）＋
// 阈值告警——80%=waiting 橙通知账、100% 断服=error 红＋云桥直推（DEV-43 通道）。
// 开关=plugin-config 第十二键 usageQuota（缺省开）+ CCR_QUOTA=0 应急停；周期
// CCR_QUOTA_MS（缺省 5min）。云推腿与 patrol 升级腿同通道（pushCloudAlertAll），
// 但不受 patrol 闸连坐（独立能力域——巡查关≠额度哨兵哑）。SNAPSHOT.usage_quota
// 经 __ccQuotaPayload 挂口（ws-server/cloud-client 同源读，#117 教训）。
// DEV-126②：usageQuota 闸语义=拦拍不拦定时器（闸开热启/闸关重开即恢复，均无需
// 重启）；CCR_QUOTA=0 才是「不 start」的应急停。
{
  // v8-M3-S2：实例化已前移到 wakeup 块之前（装配序修正——quota_recovered facts 面）；
  // 本块只留 start＋闸语义（DEV-126② 拦拍不拦 start；CCR_QUOTA=0 应急停不 start）。
  if (process.env.CCR_QUOTA !== "0") {
    quotaWatch.start();
    if (!readPluginConfig().usageQuota) console.log("[quota] usageQuota 闸关——定时器待命（设置页重开即恢复，无需重启 relay）");
  } else console.log("[quota] CCR_QUOTA=0——用量额度哨兵应急停（不建采集定时器）");
}
// DEV-23 暖读配套：spawn 系引擎登录态探针异步预热一次（此后暖读见过期自续探）——
// 冷缓存同步 spawnSync 是 SNAPSHOT 首连 5s 冻结根因（settings-ws 本地红实锤）
try { warmEngineAuthCacheAsync(); } catch { /* 预热尽力而为 */ }
bootMark("patrol+watchfeed");
  await yieldLoop(); // P1-2：重步后让出（listen/HTTP 窗保活）
  console.log("CC Deck Relay 已启动");
// F7（2026-10-19）：启动行带 pid+运行模式——embedded-relay.log 排障对表（ps/launchd 比对）
// 与「这段日志是哪个进程写的」一眼可判；时间戳由内嵌包装器统一加
console.log(`  进程:   pid=${process.pid}（${process.env.CCR_PARENT_PID ? "内嵌·壳孵化" : "独立前台"}）`);
console.log(`  模型:   ${cfg.model}`);
console.log(`  端口:   ${cfg.port}`);
console.log(`  历史:   ${persistPath}（恢复 ${adopted} 个会话）`);
if (pinned.saved > 0) {
  console.log(`  置顶:   ${pinned.saved} 个会话已休眠登记（点卡片按需恢复，不自动拉起）`);
}
console.log(
  leader.ok
    ? `  团队:   Leader ${leader.created ? "首次创建" : leader.rebuilt ? "已从锚重建" : "在线"}（${orgDir()}）`
    : process.env.CCR_NO_LEADER === "1"
      ? "  团队:   Leader 已禁用（CCR_NO_LEADER，测试/沙盒态）"
      : `  团队:   Leader 未就绪：${leader.error}（下次启动重试）`,
);
if (parkedRehydrated > 0) {
  console.log(`  团队:   ${parkedRehydrated} 个挂起组成员已重建退休标记（不自动拉起）`);
}
console.log(`  桥接:   ${join(cfg.dataDir, "bridge.json")}（外部 CLI 会话经 hooks 接入）`);
console.log(
  cloudIdentity
    ? `  云桥:   ${cfg.cloudUrls.join(" + ")}（dev=${cloudIdentity.relayDev}，已配对 ${cloudIdentity.peers.size} 台设备${cfg.cloudToken ? "" : "；未设 CCR_CLOUD_TOKEN，仅可配对不可连桥"}）`
    : `  云桥:   未启用（未设置 CCR_CLOUD_URL）`,
);
if (process.env.CC_DECK_DAEMON === "1") {
  // daemon 模式 stdout 落 relay.log：token/带 token 的 URL 不写日志（防泄露），扫码走 /cc-deck
  console.log("  连接:  运行 /cc-deck 显示二维码（token 不写入日志）");
} else {
  // P2-4（2026-10-10 安全小修批）：token 只截断显示——桌面壳把 stdout 重定向进
  // embedded-relay.log 常驻文件，整份贴日志排查问题时不再带出完整 token；
  // 完整值只经配对场景出现（/cc-deck 扫码、壳内配对页）
  const maskToken = (t: string): string => (t.length > 10 ? `${t.slice(0, 6)}…${t.slice(-4)}` : "…");
  if (cfg.tokenGenerated) {
    console.log(`  token:  ${maskToken(cfg.token)}  (未设置 CCR_TOKEN，本次随机生成；完整值走 /cc-deck 配对，不落日志)`);
  }
  for (const list of Object.values(networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.family === "IPv4" && !net.internal) {
        console.log(`  控制台: http://${net.address}:${cfg.port}/?token=${maskToken(cfg.token)}（截断显示，浏览器打开请用配对页完整 token）`);
      }
    }
  }
}

  mgr.markBootDataReady(); // bootfast2：SNAPSHOT boot.phase→ready（端上启动屏切换）
  bootMark("data-ready"); // bootfast2：后台段完成（完整数据就绪——boot-time 分解终点）
  bootDone(); // bootfast2-r1：数据段全量分解出口——listen 行只含前置段（IIFE 让出后数据段在 listen 后），本行打全链（bridge-* 段序「在 orphan-confirms 后且仅一遍」的断言面）
})().catch((e) => {
  // bootfast2-r1 P2-5：后台段异常兜底——打印+置 ready（banner 不悬死；进程不退）
  console.error(`[boot] 后台段异常（兜底置 data-ready）: ${e instanceof Error ? e.stack || e.message : String(e)}`);
  try { mgr.markBootDataReady(); } catch {}
});
