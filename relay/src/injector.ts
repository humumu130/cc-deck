// 终端按键注入：Windows 走 bin/inject.cs 产物（SendInput/AttachConsole，不抢焦点）；
// macOS 走 osascript + System Events keystroke（#305，需辅助功能一次性授权）
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import path, { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
// 插件/EXE 形态：bin 目录跟随 CCR_DATA_DIR；inject.cs 源可用 CCR_INJECT_CS 指定（打包时带出）
const dataDir = process.env.CCR_DATA_DIR ?? path.join(here, "..", "data");
const binDir = path.join(dataDir, "bin");
const injectCs = process.env.CCR_INJECT_CS ?? path.join(here, "..", "bin", "inject.cs");
const exe = path.join(binDir, "inject.exe");
const CSC = "C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe";

// 平台判定：CCR_TEST_PLATFORM=darwin 强制走 macOS 分支——Windows 上也能单测 osascript
// 命令串组装（运行时读取，兼容测试先 import 后设 env）
function isDarwin(): boolean {
  return process.env.CCR_TEST_PLATFORM === "darwin" || process.platform === "darwin";
}
// CCR_INJECT_CMD（测试假注入器）显式指定时优先于平台分支（平台无关，CI 用）
function useAppleInjector(): boolean {
  return !process.env.CCR_INJECT_CMD && isDarwin();
}

// 测试用：CCR_INJECT_CMD=node 脚本路径 时改走假注入器（记录参数）；运行时读取以兼容测试先 import 后设 env
let ready = false;

// inject.cs 源是否含 --peek 只读快照（防抢发检测用）。旧版产物收到 --peek 会把它当
// 正文打进 CLI——所以只有"源支持 + 编译成功后落了版本标记"才允许发 --peek。
function peekCapableSource(): boolean {
  try {
    return readFileSync(injectCs, "utf8").includes("--peek");
  } catch {
    return false;
  }
}

// inject.exe 只在 Windows 存在（csc 编译 + AttachConsole）；macOS 用系统自带 osascript 无需准备；
// CCR_INJECT_CMD 假注入器平台无关（CI 在 Linux 跑测试用）
export function ensureInjector(): boolean {
  if (process.env.CCR_INJECT_CMD) return true;
  if (isDarwin()) return true;
  if (process.platform !== "win32") return false;
  if (ready) return true;
  const srcPeek = peekCapableSource();
  try {
    mkdirSync(binDir, { recursive: true });
    // 旧版产物升级：exe 在而版本标记不在 = 升级部署后首跑。删除重编以获得 --peek；
    // 删除/编译失败都不阻断注入（保留/重建 exe 照常可用，仅防抢发快照禁用）
    if (existsSync(exe) && !existsSync(exe + ".v2") && srcPeek) {
      try { rmSync(exe, { force: true }); } catch {}
    }
    let compiled = false;
    if (!existsSync(exe)) {
      // csc 对正斜杠路径参数会静默截断（D:/a/b.cs → d:\a.cs）：统一反斜杠再传
      const src = injectCs.replace(/\//g, "\\");
      execFileSync(CSC, ["-nologo", `-out:${exe}`, src], { timeout: 30_000, windowsHide: true });
      compiled = true;
    }
    if (compiled && srcPeek) {
      try { writeFileSync(exe + ".v2", "1"); } catch {}
    }
  } catch (e) {
    console.warn("[injector] compile failed:", e instanceof Error ? e.message : e);
  }
  ready = existsSync(exe);
  // #180 静默降级显式化：注入可用但快照（--peek）不可用 = 防抢发检测失效——以前完全
  // 无声，公司机打字中途被自动发送排查时无从得知保护是否降级。只在状态落定的这一次
  // 打（ready 缓存后本函数提前返回，不会刷屏）。
  if (ready && !peekSupported()) {
    console.warn("[injector] 防抢发快照不可用（inject.exe 无 --peek 能力：旧版产物保留或编译失败）——滞留补发回车将按 #180 保守跳过");
  }
  return ready;
}

export type InjectResult = { ok: boolean; error?: string };

// PID 复用防护：cli-pids.json / ~/.claude/sessions 残留的 pid 跨重启存活，Windows
// pid 回收快，可能已指向无关进程——AttachConsole 对任何有控制台的进程都会成功，
// 按键会打进无辜终端。注入前校验目标映像仍是 CLI 宿主（claude.exe / node.exe）。
// 假注入器（CCR_INJECT_CMD，测试）用任意 pid，跳过校验。
// 调用方已做平台门控（injectSupported），这里只需 Windows tasklist 路径。
const VALID_TARGET = /^(claude|node)(\.exe)?$/i;
// #390 P2②：启动时间锚比对容差——POSIX ps lstart 秒级精度（记录/复核同截断，抖动≤1s），
// 容差 2s 足够吸收格式抖动；pid 回收再利用的实际间隔（旧主死+新主起）远大于窗
const CLI_HOST_START_TOLERANCE_MS = 2000;

function targetIsCliHost(pid: number): boolean {
  if (process.env.CCR_INJECT_CMD) return true;
  const image = hostImageOf(pid);
  return image !== null && VALID_TARGET.test(image);
}

// 单 pid 映像名探测（null=进程不存在/spawn 不可得）。targetIsCliHost（注入前校验，
// 恒新鲜逐 pid）与 cliHostAlive 的映像事实层共用本命令单源；平台分支：win32=tasklist
// 单 pid 过滤行、posix=ps -p comm（与 macTargetIsCliHost 同形）。
function hostImageOf(pid: number): string | null {
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "tasklist",
        ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
        { encoding: "utf8", timeout: 5000, windowsHide: true },
      );
      return /^"([^"]+?\.exe)"/.exec(out.trim())?.[1] ?? null;
    }
    const out = execFileSync("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8", timeout: 5000 });
    return out.trim().split("/").pop() || null;
  } catch {
    return null;
  }
}

// inject.cs 只用退出码表达结果（它做过控制台切换后不能碰 Console，见 bin/inject.cs 头注）
const ERR_BY_CODE: Record<number, string> = {
  1: "process-gone",
  2: "write-fail",
  3: "bad-args",
  4: "conin-fail",
  5: "internal-error",
  6: "peek-fail",
};

function run(args: string[]): Promise<InjectResult> {
  return new Promise((resolve) => {
    const fake = process.env.CCR_INJECT_CMD;
    // windowsHide：控制台子进程默认弹出新控制台窗口（用户看到终端一闪而过）。
    // inject.exe 自带 FreeConsole+AttachConsole(目标)，初始控制台藏起来不影响注入
    const child = fake
      ? spawn(process.execPath, [fake, ...args], { windowsHide: true })
      : spawn(exe, args, { windowsHide: true });
    let err = "";
    child.stderr?.on("data", (c) => (err += c));
    const timer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, error: "timeout" });
    }, 10_000);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ ok: true });
      else resolve({ ok: false, error: ERR_BY_CODE[code ?? -1] ?? (err.trim() || `exit ${code}`) });
    });
  });
}

const CHUNK = 400;

// ---------- macOS（#305 第七轮）：Terminal `do script ... in tab` ----------
// 前六轮 System Events keystroke 全链路 code=0 但键不落 claude 终端（TUI 拒收合成键盘
// 事件 / key window 命不中双假设未破）。本轮换原生通道：按 pid 反查 tty → 遍历 Terminal
// 窗口命中 tty 的标签页 → `do script "text" in selected tab`。do script 的语义是
// "往该标签页打字并回车"——字节经 tty 行规范进入前台程序（claude 读的是真实输入流，
// 与真人敲键盘同路径），不经合成事件、不需要辅助功能权限、不抢焦点。
// 注意：do script 一定追加 Return（整段文本一次调用正好=提交）；relay 需在 Terminal.app
// 内运行（自己 tell 自己免 TCC；sshd/nohup 上下文会吃 Automation 拒绝）。
// 坑（mac 接管后首测实测）：`ps -o tty=` 的输出右补一个空格（ttys005␠），do shell script
// 只去尾换行不去空格——ends with 比对永远失配、循环静默空转后 exit 0，relay 误判注入
// 成功（ACK ok / 无错误日志），消息永远滞留 pending。定位命令必须管道 tr -d '[:space:]'。

// AppleScript 字符串字面量转义：反斜杠、双引号（do script 的 command 参数是字面量）
function escapeApple(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

// 组装 do-script 脚本（导出供测试断言结构，Windows 上不真跑 osascript）。
// 文本走 buildDoScript（字面量转义）；ESC 等 ctrl 字符走 buildDoScriptExpr（传 AppleScript
// 表达式，如 "ASCII character 27"——字面量里写  会被当五个字符打出来）
export function buildDoScript(pid: number, command: string): string {
  return buildDoScriptExpr(pid, `"${escapeApple(command)}"`);
}

// W-INJECT 静默假成功根治：旧脚本 locate+do 全在 try 里、循环落空自然走完 exit 0——
// CLI 的 tty 不在 Terminal.app（tmux 非默认 socket/iTerm2/VS Code 终端/tty 已换代）时
// relay 拿到 ok:true 而消息从未落地，pending 永挂「排队中」（redbook 同族根因的残留面，
// W-RB-FIX 只治了 tmux 宿主这一分支）。改为先定位后执行：命中才 do script（执行错误
// 不再被 try 吞），未命中 error 非零退出 → 调用方拿到显式失败走 onInjectFail 重投/转失败
export function buildDoScriptExpr(pid: number, expr: string): string {
  return [
    "tell application \"Terminal\"",
    `	set targetTty to do shell script "ps -o tty= -p ${pid} | tr -d '[:space:]'"`,
    "	set hitTab to missing value",
    "	repeat with w in windows",
    "		repeat with t in tabs of w",
    "			try",
    "				if tty of t ends with targetTty then",
    "					set hitTab to t",
    "					exit repeat",
    "				end if",
    "			end try",
    "		end repeat",
    "		if hitTab is not missing value then exit repeat",
    "	end repeat",
    "	if hitTab is missing value then error \"TTY-NOT-FOUND:\" & targetTty",
    `	do script (${expr}) in hitTab`,
    "end tell",
  ].join("\n");
}

// Automation 权限拒绝（-25211/-1743）：relay 跑在 sshd/nohup 上下文时 tell Terminal
// 会被 TCC 拦——翻译成人话（导出供测试）。辅助功能（-1719）已不再需要，保留映射兜底旧错。
// W-INJECT：TTY-NOT-FOUND = do-script 定位落空（CLI 不在 Terminal.app 里），同样翻译成人话
export function mapAppleError(stderr: string): string | undefined {
  return /-25211\b|-1743\b/.test(stderr)
    ? "Mac relay 需在 Terminal 窗口内运行（sshd/nohup 上下文无权自动化 Terminal；或给对应进程授 Terminal 自动化权限）"
    : /-1719\b/.test(stderr)
      ? "需要在 Mac 系统设置→隐私与安全性→辅助功能中授权（旧 keystroke 路径遗留，do script 理论上不再需要）"
      : /TTY-NOT-FOUND/.test(stderr)
        ? "未在 Terminal.app 找到该会话的终端标签（CLI 可能运行在 tmux/iTerm2 等其他终端里，或进程已重启）"
        : undefined;
}

// ---------- tmux 宿主支持（W-RB-FIX）：CLI 跑在 tmux pane 里时 Terminal.app 定位
// 必然落空——CLI 的 tty 属于 tmux 的 pty，不属于任何 Terminal 标签页，osascript
// 循环静默空转后 exit 0，relay 误报注入成功，消息永远进不了 CLI（2026-10-09
// redbook 会话实测根因：终端面板 found=false，手机端注入全军覆没且无错误痕迹）。
// 按 CLI 的 tty 在 tmux 全局 pane 表里匹配，命中即走 tmux send-keys / capture-pane：
// pane 不存在时 tmux 明确报错 exit 1，不再有静默误报；顺带把屏幕快照（防抢发检测、
// 终端转轮摘要）在 tmux 会话上激活。tmux 不在 PATH / CLI 不在 tmux 里 → null 回退
// 原 Terminal 通道，测试假注入器（CCR_OSASCRIPT_CMD / CCR_INJECT_CMD）恒走原路径。

function runTmux(args: string[], timeoutMs = 5000): Promise<{ ok: boolean; text: string; error?: string }> {
  return new Promise((resolve) => {
    const child = spawn("tmux", args);
    let out = "";
    let err = "";
    child.stdout?.on("data", (c) => (out += c));
    child.stderr?.on("data", (c) => (err += c));
    const timer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, text: "", error: "timeout" });
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ ok: false, text: "", error: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, text: out, error: code === 0 ? undefined : (err.trim() || `exit ${code}`) });
    });
  });
}

// = 前缀精确匹配 session 名（防 "work" 吃掉 "work2" 的前缀歧义）是 tmux 3.1 引入；
// 更老版本回退裸名（此时特殊字符 session 名有歧义风险，属可接受边界）
let tmuxEqCache: boolean | null = null;
function tmuxSupportsEqPrefix(): boolean {
  if (tmuxEqCache !== null) return tmuxEqCache;
  try {
    const v = execFileSync("tmux", ["-V"], { encoding: "utf8", timeout: 3000 });
    const m = /(\d+)\.(\d+)/.exec(v);
    tmuxEqCache = !!m && (+m[1] > 3 || (+m[1] === 3 && +m[2] >= 1));
  } catch {
    tmuxEqCache = false;
  }
  return tmuxEqCache;
}

// CLI pid → tmux pane target（"session:win.pane"）；不在 tmux 里/探测失败返回 null
async function resolveTmuxTarget(pid: number): Promise<string | null> {
  if (process.platform !== "darwin" && process.platform !== "linux") return null;
  // 测试假注入器显式走原通道结构断言，不碰 tmux
  if (process.env.CCR_OSASCRIPT_CMD || process.env.CCR_INJECT_CMD) return null;
  let tty = "";
  try {
    tty = execFileSync("ps", ["-o", "tty=", "-p", String(pid)], { encoding: "utf8", timeout: 3000 }).trim();
  } catch {
    return null;
  }
  if (!tty || tty === "?") return null;
  try {
    // ⚠ tmux 会把 -F 格式串里的控制字符（\t/\x01/\x1f…）原样输出成字面 '_'（3.6a
    // 实测，管道 stdout 下亦然）——tab 分列永远解析不出字段，resolveTmuxTarget 恒
    // null，tmux 宿主整机跌落 osascript 静默空转后假报注入成功（2026-10-10 生产
    // 事故根因：面板显示已注入但文字从不落地、防抢发快照恒不可用；launchd/交互
    // shell 通杀，测试假注入器绕过真实 tmux 故从未暴露）。改 | 分隔 + 正则解析：
    // tty 不含 |、序号恒为数字、session 名放行尾（名字含 | 也只污染最后一个字段，
    // 定位三要素不受影响）。
    const r = await runTmux(["list-panes", "-a", "-F", "#{pane_tty}|#{window_index}|#{pane_index}|#{session_name}"]);
    if (!r.ok) return null;
    for (const line of r.text.split(/\r?\n/)) {
      const m = /^(\/dev\/[^\s|]+)\|(\d+)\|(\d+)\|(.*)$/.exec(line);
      if (!m) continue;
      const [, ptty, w, p, s] = m;
      if (ptty.endsWith(tty)) return tmuxSupportsEqPrefix() ? `=${s}:${w}.${p}` : `${s}:${w}.${p}`;
    }
  } catch {}
  return null;
}

async function tmuxSendKeys(target: string, ...keys: string[]): Promise<InjectResult> {
  const r = await runTmux(["send-keys", "-t", target, ...keys]);
  return r.ok ? { ok: true } : { ok: false, error: `tmux send-keys 失败: ${r.error}` };
}

// ---------- 注入验证三件套（2026-10-12 凌晨，用户远程通路命脉）：
// 此前 macOS tmux 路径写入与回车均 fire-and-forget——回车偶发丢失时正文永远躺在
// CLI 输入栏（用户实测「偶尔卡在输入栏」，明早上班远程命脉）。修=写入重试一次 +
// 回车后 capture-pane 验证正文离开输入区（未离开重试回车≤3 次）+ 仍失败显式报错
// （不再静默假成功）。空白归一匹配：正文尾部跨 wrap 行仍可命中（capture 保留视觉
// 换行，连续子串匹配会断）。回车重试安全边界：CLI 对空输入回车是 no-op，不会误发。

function tmuxNorm(s: string): string {
  return s.replace(/\s+/g, "");
}

async function tmuxBottomText(target: string, lines = 8): Promise<string> {
  const r = await runTmux(["capture-pane", "-p", "-t", target]);
  if (!r.ok) return "";
  return tmuxNorm(r.text.split(/\r?\n/).filter((l) => l.trim()).slice(-lines).join(""));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function tmuxVerifySubmitted(target: string, tail: string): Promise<boolean> {
  const bottom = await tmuxBottomText(target);
  return !!bottom && !bottom.includes(tail);
}

function runAppleScript(script: string): Promise<InjectResult> {
  return new Promise((resolve) => {
    // CCR_OSASCRIPT_CMD：测试用假 osascript（node 脚本记录 argv）；生产恒为系统 osascript
    const fake = process.env.CCR_OSASCRIPT_CMD;
    const child = fake
      ? spawn(process.execPath, [fake, "-e", script], { windowsHide: true })
      : spawn("osascript", ["-e", script]);
    let err = "";
    child.stderr?.on("data", (c) => (err += c));
    const timer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, error: "timeout" });
    }, 10_000);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      // 权限/进程类失败重试无益（与 Windows 控制台竞态不同），直接把 osascript 报错带回
      if (code === 0) return resolve({ ok: true });
      // #305 诊断：relay 宿主（Terminal）内 osascript 的真实报错落盘——ssh 上下文无法复现
      try { appendFileSync(join(homedir(), "inject-debug.log"), `[${new Date().toISOString()}] code=${code} err=${err} |n`); } catch {}
      resolve({ ok: false, error: mapAppleError(err) ?? (err.trim() || `exit ${code}`) });
    });
  });
}

// macOS pid 复用防护：ps 确认目标映像仍是 CLI 宿主（claude/node），与 Windows tasklist 路径同理；
// CCR_OSASCRIPT_CMD 假注入器（测试）用任意 pid，跳过校验
function macTargetIsCliHost(pid: number): boolean {
  if (process.env.CCR_OSASCRIPT_CMD) return true;
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8", timeout: 5000 });
    const base = out.trim().split("/").pop() ?? "";
    return VALID_TARGET.test(base);
  } catch {
    return false;
  }
}

// CLI 宿主进程存活探测（bridge 状态收口用）：pid 已退出/映像不再是 claude|node → false。
// 与注入前校验同源的 PID 复用防护语义。注意这里做"真实"探测：不吃 CCR_OSASCRIPT_CMD
// 逃生门（假 osascript 只测注入脚本结构，不代表进程真死活），Windows 假注入器除外（无真实进程语义）。
// #390 P2②：可选 expectStart（启动时间锚，记录边捕获见 setExternalCliPid）——映像校验
// 的残余假阳窗：Windows pid 回收快，回收 pid 落到**另一个 node.exe** 时映像同款仍判活，
// 该会话的 resume 被堵到那个进程退出。锚不符（启动时间变了）= pid 已易主，按死处理；
// 探测不可得/无锚（升级前旧记录）= 回落映像级判定（fail-open：堵死拉起是事故）。
//
// perf-baseline-2026-12-09 §4.2/§6.1（修项一）：win32 探测单次 ~0.4s（tasklist spawn），
// revive 扫描每候选一次=秒级事件循环冻结（30 候选=12s 级）；handleEvent pid 分支
// stalePidReport+孪生两轮共四次同款探测。三层稳态修法（判定语义不变，只省 spawn）：
//   ① 死 pid 零成本短路：process.kill(pid,0) ESRCH=进程不存在，直接 false 免 spawn
//      （bridge.pidAlive 同判据先例；revive 扫描的大多数候选是陈旧死 pid——原来每个
//      都付全价探测）。
//   ② 活 pid 事实短窗记忆化：映像名/启动时间锚都是 **pid 生命期不变量**（活进程映像
//      不变、启动时间恒定），缓存事实而**不缓存判定**——存活每次现查 kill(0)（µs 级，
//      死讯零延迟），只有映像/锚事实走 3s TTL 窗（procSnap 同窗先例 bridge.ts procSnapshot）
//      ＋FIFO 容量帽。回收残余窗：pid 死后窗内被回收且新主恰好又被探测，映像/锚可能
//      陈旧（自愈：窗口过后事实重建；注入安全面不受影响——注入前 targetIsCliHost
//      恒新鲜逐 pid 全价探测，不走本缓存）。
//   ③ CCR_PROBE_TTL_MS 逃生阀：0=关记忆化（每探测全价 spawn——bench 冷读数/测试用），
//      运行时读取（测试先 import 后设 env 兼容，CCR_TWIN_PROBE 同惯例）。
const PROBE_FACT_TTL_MS = 3000;
const PROBE_FACT_CAP = 512;
interface ProbeFacts { image: string; start?: number; at: number }
let probeFactsCache: Map<number, ProbeFacts> | null = null; // 惰性建（首次命中才落 Map）

function probeFactTtlMs(): number {
  const raw = process.env.CCR_PROBE_TTL_MS;
  if (raw === undefined || raw === "") return PROBE_FACT_TTL_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : PROBE_FACT_TTL_MS;
}

function cachedFacts(pid: number): ProbeFacts | undefined {
  if (probeFactTtlMs() <= 0 || !probeFactsCache) return undefined;
  const f = probeFactsCache.get(pid);
  if (!f) return undefined;
  if (Date.now() - f.at > probeFactTtlMs()) { probeFactsCache.delete(pid); return undefined; } // 非滑动窗：自建时刻起算（防持续命中把陈旧事实无限续命）
  return f;
}

function storeFacts(pid: number, facts: ProbeFacts): void {
  if (probeFactTtlMs() <= 0) return;
  if (!probeFactsCache) probeFactsCache = new Map();
  if (probeFactsCache.size >= PROBE_FACT_CAP) {
    for (const k of probeFactsCache.keys()) { // FIFO 淘汰插入序最旧（processedCommands 帽同款简易）
      probeFactsCache.delete(k);
      if (probeFactsCache.size < PROBE_FACT_CAP) break;
    }
  }
  probeFactsCache.set(pid, facts);
}

export function cliHostAlive(pid: number, expectStart?: number): boolean {
  if (process.platform === "win32") {
    if (process.env.CCR_INJECT_CMD) return true; // 假注入器无真实进程语义（原分支保序）
  }
  if (!(pid > 0)) return false; // pid 0/负数无进程语义（posix kill(0)=进程组，防误信号）
  // ① 存活现查（µs 级，永不缓存——死讯零延迟）：ESRCH=必死；EPERM=他人进程=存在
  //   （win32 OpenProcess 权限面，bridge.pidAlive 同判）；其余错误码不拦（映像层兜底）
  try { process.kill(pid, 0); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  // ② 映像事实：短窗命中或全价探测（活进程映像=生命期不变量）
  let facts = cachedFacts(pid);
  if (!facts) {
    const image = hostImageOf(pid);
    if (image === null) return false; // kill(0) 过但表查无此行=竞态死亡/探测失败，与旧路径 catch→false 同判
    facts = { image, at: Date.now() };
    storeFacts(pid, facts);
  }
  if (!VALID_TARGET.test(facts.image)) return false;
  // ③ 启动时间锚（#390 P2② 语义原样）：锚也是生命期不变量，随事实缓存；不可得/无锚
  //   =回落映像级判定（fail-open）
  if (expectStart !== undefined) {
    let nowStart: number | null | undefined = facts.start;
    if (nowStart === undefined) {
      const fresh = procStartTime(pid);
      if (fresh !== null) facts.start = fresh; // 锚同为生命期不变量，随事实缓存
      nowStart = fresh;
    }
    if (nowStart != null && Math.abs(nowStart - expectStart) > CLI_HOST_START_TOLERANCE_MS) return false;
  }
  return true;
}

// #390 P2②：进程启动时间探测（epoch ms；null=不可得——调用方按无锚回退）。Windows 走
// PowerShell CIM CreationDate（亚秒精度），POSIX 走 ps lstart（秒精度——记录/复核同法
// 同抖动，比对容差吸收）。不变量：同一 pid 的启动时间在其生命期内恒定——「记录时 ≠
// 复核时」即 pid 已被回收再利用（现占主是另一进程）。
export function procStartTime(pid: number): number | null {
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-Command", `[DateTimeOffset]::new((Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate).ToUnixTimeMilliseconds()`],
        { encoding: "utf8", timeout: 5000, windowsHide: true },
      );
      const n = Number(out.trim());
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: 5000 });
    const t = Date.parse(out.trim());
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

// 服务端主动恢复（异常断开的会话）：新开终端窗口/标签，cd 回原工作目录后续跑同 id
// 会话，触发消息作为初始 prompt 一并提交。恢复进程起来后 hooks 上报自动把会话翻回
// WORKING 并重定位 pid（同 session_id，无需迁移）。权限模式镜像原始会话启动参数：
// 原来带 skip/权限模式的恢复也带（无人值守恢复若回落默认确认门控，等于恢复了个寂寞）。
// 双端实现：macOS 走 Terminal do script（单引号转义防注入）；Windows 新开 cmd 窗口
// （start /D 指工作目录，双引号包裹防御 & |，内部引号 \" 转义）。⚠ Windows 分支
// 结构对称但无真机验证（Windows 主力机 2026-09-13 损坏）——恢复功能对 Windows 的
// 首次真实验证依赖用户修复机器后回测；逻辑保持最小以降低风险面。
export async function resumeSession(
  cwd: string,
  sessionId: string,
  text: string,
  permMode?: string,
): Promise<InjectResult> {
  if (isDarwin()) {
    const shq = (v: string) => "'" + v.replace(/'/g, "'\\''") + "'";
    const perm = permMode ? ` --permission-mode ${shq(permMode)}` : "";
    const cmd = `cd ${shq(cwd)} && claude --resume ${shq(sessionId)}${perm} ${shq(text)}`;
    const script = ["tell application \"Terminal\"", `	do script "${escapeApple(cmd)}"`, "end tell"].join("\n");
    return runAppleScript(script);
  }
  if (process.platform === "win32" && !process.env.CCR_OSASCRIPT_CMD) {
    // 2026-09-18 公司机真机翻车复盘：旧实现「spawn 参数向量 → cmd /c start 标题 /D
    // 目录 cmd /k 内嵌命令」有两层问题——
    // ①start 的标题必须带引号（start "" 程序 是惯用法），旧代码首参 cc-deck-resume
    //   未加引号，start 把它当「要启动的程序名」→ 找不到程序，恢复窗口根本没开过
    //   （错误输出被 windowsHide 吞掉，relay 侧 spawn 成功误报 ok）；
    // ②内嵌命令要过 node 参数转义 + cmd /c 剥引号 + start 再剥 + cmd /k 再剥四层，
    //   cwd/正文带空格即碎。
    // 改为落临时 .cmd 脚本再 start：文件内容只有一层 cmd 引号规则，写什么执行什么；
    // start 只带无引号歧义的临时路径，参数面最小。末行自删防 tmp 堆积（cmd /k 窗口
    // 常驻，批处理执行完即可删自身）。启动失败由 bridge 侧恢复闭环（45s 上线回查）兜住
    const esc = (v: string) => '"' + v.replace(/"/g, '\\"') + '"';
    const body = [
      "@echo off",
      `cd /d ${esc(cwd)}`,
      `claude --resume ${esc(sessionId)}${permMode ? ` --permission-mode ${esc(permMode)}` : ""} ${esc(text)}`,
      "(del \"%~f0\") 2>nul",
      "",
    ].join("\r\n");
    const tmp = join(tmpdir(), `ccr-resume-${process.pid}-${Date.now().toString(36)}.cmd`);
    writeFileSync(tmp, body, "utf8");
    return new Promise((resolve) => {
      const child = spawn("cmd.exe", ["/c", "start", "cmd", "/k", tmp], {
        windowsHide: true,
        detached: true,
        stdio: "ignore",
      });
      child.on("error", (e) => {
        try { rmSync(tmp, { force: true }); } catch {}
        resolve({ ok: false, error: e.message });
      });
      child.on("spawn", () => resolve({ ok: true }));
      child.unref?.();
    });
  }
  return { ok: false, error: "当前平台不支持会话恢复（仅 Windows/macOS）" };
}

async function injectTextMac(pid: number, rawText: string): Promise<InjectResult> {
  if (!macTargetIsCliHost(pid)) return { ok: false, error: "pid-reuse" };
  const text = rawText.replace(/[\r\n]+/g, " ").trim();
  if (!text) return { ok: false, error: "空消息" };
  // tmux 宿主：send-keys -l 字面量整段写入（-- 分隔防正文以 - 开头被当 flag），
  // 再单独补 Enter（-l 不自带回车，与 do script 语义对齐）
  const target = await resolveTmuxTarget(pid);
  if (target) {
    // 乐观提交（2026-10-12 用户体感 3~5s 排队实锤后重设计）：同步路径只做
    // 写入+立即回车（<200ms 返回），验证转后台——写后立即 Enter 不等任何
    // capture；后台 600ms 首验，未提交则 1.5s 补发一次（3s 盲 Enter 段已裁剪：
    // 无状态感知的迟到回车会误发第二条消息或用户草稿，1.5s 后桥侧守门链/
    // 看门狗已接管，补偿权归它们）。极端情况由既有 stuckWatch 慢看门兜底。
    // UX 口径：用户发送即见「已发送/排队」，不再同步等待验证链。
    // [injector] ms 打点（W-INJECT P0 尾声·延迟量化）：与 bridge.ts [submit] 前缀同风格，
    // write/enter/补偿各段耗时进 stdout——延迟实测量化（<200ms 口径的验证数据源），不进会话流
    const t0 = Date.now();
    let w = await tmuxSendKeys(target, "-l", "--", text);
    let wRetried = false;
    if (!w.ok) {
      await sleep(200);
      wRetried = true;
      w = await tmuxSendKeys(target, "-l", "--", text);
    }
    if (!w.ok) return w;
    const tWrite = Date.now();
    const e = await tmuxSendKeys(target, "Enter");
    if (!e.ok) return e;
    const tail = tmuxNorm(text.slice(-24));
    console.log(`[injector] optimistic-write sid-target=${target} write=${tWrite - t0}ms${wRetried ? "(retry)" : ""} enter=${Date.now() - tWrite}ms sync-total=${Date.now() - t0}ms len=${text.length}`);
    void (async () => {
      let round = 0;
      for (const delay of [600, 1500]) {
        await sleep(delay);
        round++;
        try {
          const tV = Date.now();
          if (await tmuxVerifySubmitted(target, tail)) {
            console.log(`[injector] verify-ok round=${round} at=${Date.now() - t0}ms (verify ${Date.now() - tV}ms)`);
            return;
          }
          const r = await tmuxSendKeys(target, "Enter");
          if (!r.ok) return;
          console.log(`[injector] compensate-enter round=${round} at=${Date.now() - t0}ms (verify ${Date.now() - tV}ms)`);
        } catch {}
      }
      console.warn(`[injector] 提交补偿未生效 target=${target} tail=${tail.slice(0, 12)}（已 3 次回车，交桥侧看门狗）`);
    })();
    return { ok: true };
  }
  // do script 单次整段注入（无 keystroke 的长度可靠性问题，不切分；自带 Return 提交）
  return runAppleScript(buildDoScript(pid, text));
}

// 运行时读 env（测试先 import 后设 CCR_INJECT_CMD）：非 Windows/macOS 明确报不支持，
// 外部会话注入功能降级，managed 会话不受影响。CCR_INJECT_CMD 覆盖逻辑保留（显式 env 优先）
export function injectSupported(): boolean {
  return process.platform === "win32" || isDarwin() || !!process.env.CCR_INJECT_CMD;
}
const ERR_UNSUPPORTED = "当前平台不支持按键注入（仅 Windows/macOS）";

export async function injectText(pid: number, rawText: string): Promise<InjectResult> {
  if (!injectSupported()) return { ok: false, error: ERR_UNSUPPORTED };
  if (!ensureInjector()) return { ok: false, error: "注入器不可用（编译失败，缺 .NET Framework csc？）" };
  if (useAppleInjector()) return injectTextMac(pid, rawText);
  if (!targetIsCliHost(pid)) return { ok: false, error: "pid-reuse" };
  const text = rawText.replace(/[\r\n]+/g, " ").trim();
  if (!text) return { ok: false, error: "空消息" };
  for (let i = 0; i < text.length; i += CHUNK) {
    const last = i + CHUNK >= text.length;
    const args = [String(pid), text.slice(i, i + CHUNK), ...(last ? [] : ["noenter"])];
    let r = await run(args);
    // 瞬时失败（控制台状态竞态等）重试一次；进程已死/参数错不值得重试
    if (!r.ok && r.error !== "process-gone" && r.error !== "bad-args") {
      await new Promise((r2) => setTimeout(r2, 500));
      r = await run(args);
    }
    if (!r.ok) return r;
    if (!last) await new Promise((r2) => setTimeout(r2, 120));
  }
  return { ok: true };
}

export async function injectEsc(pid: number): Promise<InjectResult> {
  if (!injectSupported()) return { ok: false, error: ERR_UNSUPPORTED };
  if (!ensureInjector()) return { ok: false, error: "注入器不可用" };
  if (useAppleInjector()) {
    if (!macTargetIsCliHost(pid)) return { ok: false, error: "pid-reuse" };
    // tmux 宿主：Escape 键名直达 pane
    const target = await resolveTmuxTarget(pid);
    if (target) return tmuxSendKeys(target, "Escape");
    // do script 只能打"文本+Return"：ESC 用 ASCII 27 表达式注入，尾随 Return 对 claude
    // 是"打断后提交空输入"，实测无害
    return runAppleScript(buildDoScriptExpr(pid, "ASCII character 27"));
  }
  if (!targetIsCliHost(pid)) return { ok: false, error: "pid-reuse" };
  return run([String(pid), "--esc"]);
}

// W-PERM：向 claude CLI 注入 Shift+Tab（会话内权限循环 default→acceptEdits→plan→
// bypassPermissions）。tmux 宿主：S-Tab 键名直达 pane（同 injectEsc 通道）。
// Terminal 直开（do script 通道）：do script 只能表达「文本+Return」，Shift+Tab 是
// 修饰键事件非字符，无法经此通道表达——System Events keystroke 又要抢焦点+辅助功能
// 授权，两害相权取如实报不支持（Codex 等引擎同口径在 relay 层拦截）
export async function injectShiftTab(pid: number): Promise<InjectResult> {
  if (!injectSupported()) return { ok: false, error: ERR_UNSUPPORTED };
  if (!ensureInjector()) return { ok: false, error: "注入器不可用" };
  if (useAppleInjector()) {
    if (!macTargetIsCliHost(pid)) return { ok: false, error: "pid-reuse" };
    const target = await resolveTmuxTarget(pid);
    if (target) {
      // ESC[Z 字面量（-l）：真 claude 实测全四档循环可达（bypass→default→acceptEdits→
      // plan，1012 沙盒 tmux pane 实证）；send-keys S-Tab 键名只会发裸 0x09（Shift 丢失，
      // claude 不识别），弃用
      return runTmux(["send-keys", "-t", target, "-l", "\u001b[Z"]).then((r) =>
        r.ok ? { ok: true } : { ok: false, error: `tmux send-keys 失败: ${r.error}` },
      );
    }
    return { ok: false, error: "该会话不在 tmux 里（Terminal 直开暂不支持会话内权限循环，请在终端内按 Shift+Tab）" };
  }
  if (!targetIsCliHost(pid)) return { ok: false, error: "pid-reuse" };
  // Windows inject.cs 无 --stab 键位（SendInput 修饰键序列未实现）——如实报不支持
  return { ok: false, error: "Windows 宿主暂不支持会话内权限循环注入，请在终端内按 Shift+Tab" };
}

// W-APPROVE #232（2026-10-23）：被动权限卡远程可决化——CLI 本地权限弹窗的按键注入应答。
// 场景：外部 CLI（无头 PM/worker）未被门控接战（remote_mode 关/gateTools 外/客户端离线）
// 时权限请求落到 CLI 本地 TUI 弹窗，无人值守即干等到死（当日 5 CLI 级联死亡实锤）。
// 注入面：tmux pane send-keys -l 数字键直达弹窗选项。**键位动态解析（fail-closed）**：
// capture 文本先取 proceed 锚（"Do you want to proceed?"）**之后**的文本再解析「N. Yes
// 行尾 / N. No 行尾」——解析域限定是 W-REV54-B 反方审查 P1 修正：capture 全屏含历史区
// （上轮应答留痕「1. Yes」行在屏），首匹配会解析出历史区键，allow 误触当前弹窗
// 「Yes, and always allow」持久记忆档（攻击构造 node 实证可复现）；解析失败/锚缺失一律
// 返回 null → 不注入、响亮报错（用户口径②：解析不确定就不注入，宁可电脑手动处理，
// 不可盲打进用户终端——原常量回退 {allow:"1",deny:"4"} 已按同拍板删除）。**弹窗特征=
// "Do you want to proceed?"**（真 TUI 屏面文本；"Claude needs your permission" 是
// Notification 消息文本不出现在弹窗屏——首版误用致验证循环对真弹窗假阳性）。注入前
// 确认锚在场（不在=弹窗已被本地处理）；注入后 capture 验证锚离屏才算生效，未离屏重注
// 一次（每次重解析键位），仍不离屏如实报错。capture 失败≠成功（不误判）。Terminal 直开
// （do script 通道）数字键会先落 CLI 输入框而非弹窗选项——不支持（injectShiftTab 同
// 口径）；Windows inject.cs 无对应键位同报；Linux 走同一 tmux 通道（resolveTmuxTarget
// 原生支持）。
// 双域锚（勿混）：_NORM=tmuxNorm+小写化后的归一域字面（无空格，在场检查用）；
// _TEXT=原文域自然字面（permDialogKeyFrom 的 lastIndexOf 锚定位用——解析必须在
// 原文上做，norm 会抹掉选项行的多行结构）。首版单常量写自然语言却在 norm 域比对
// =恒不匹配「弹窗已不在」误报（W-KEYFIX 自测抓出）
const PERM_DIALOG_ANCHOR_NORM = "doyouwanttoproceed?";
const PERM_DIALOG_ANCHOR_TEXT = "do you want to proceed?";

// 纯函数键位解析（可单测）：返回 null=形态未识别（fail-closed 不注入）。解析域限定
// proceed 锚之后（历史区留痕行在锚前天然排除——W-REV54-B P1 修正）；选项锚行尾防前缀
// 误匹配——「1. Yes」✓ /「2. Yes, and always allow…」✗（同为 Yes 前缀却是记忆/切档
// 分支）；No 同理防「No, because…」自由文本
export function permDialogKeyFrom(text: string, decision: "allow" | "deny"): string | null {
  const anchorIdx = text.toLowerCase().lastIndexOf(PERM_DIALOG_ANCHOR_TEXT);
  if (anchorIdx < 0) return null;
  const re = decision === "allow" ? /^\s*(\d+)\.\s*Yes\s*$/m : /^\s*(\d+)\.\s*No\s*$/m;
  const m = re.exec(text.slice(anchorIdx));
  return m ? m[1] : null;
}

export async function injectPermChoice(pid: number, decision: "allow" | "deny"): Promise<InjectResult> {
  if (!injectSupported()) return { ok: false, error: ERR_UNSUPPORTED };
  if (!ensureInjector()) return { ok: false, error: "注入器不可用" };
  if (process.platform === "win32") {
    return { ok: false, error: "Windows 宿主暂不支持权限弹窗远程按键，请在电脑上处理" };
  }
  if (!macTargetIsCliHost(pid)) return { ok: false, error: "pid-reuse" };
  const target = await resolveTmuxTarget(pid);
  if (!target) {
    return { ok: false, error: "该会话不在 tmux 里，无法远程按键（Terminal 直开窗口请在电脑上处理）" };
  }
  // 注入 + capture-pane 验证（防抢发三件套同思想）：每轮先 capture 确认弹窗锚在场
  // （不在=已被本地处理，注入只会把数字打进输入框污染会话），再在锚后域动态解析键位
  // （null=形态未识别，fail-closed 不注——用户口径②）；注入后验证锚离屏，未离屏重注
  // 一次，仍不离屏如实报错。capture 失败不判成功（第一轮抖动重试一轮，第二轮仍失败报错）
  for (let attempt = 0; attempt < 2; attempt++) {
    const cap = await runTmux(["capture-pane", "-p", "-t", target]);
    if (!cap.ok) {
      if (attempt === 0) { await sleep(400); continue; }
      return { ok: false, error: "无法读取会话画面（capture 失败）——请在电脑上核对弹窗状态" };
    }
    if (!tmuxNorm(cap.text).toLowerCase().includes(PERM_DIALOG_ANCHOR_NORM)) {
      if (attempt === 0) return { ok: false, error: "权限弹窗已不在（可能已在电脑上处理）——无需远程注入" };
      return { ok: false, error: "按键已注入但弹窗状态无法确认——请在电脑上核对" };
    }
    const key = permDialogKeyFrom(cap.text, decision);
    if (!key) {
      // fail-closed（W-KEYFIX，用户口径②）：解析不确定就不注入——盲打进用户终端的
      // 最坏后果（误开持久记忆档/误切权限模式）不可接受，宁转人工
      return { ok: false, error: "弹窗形态未识别（选项行缺失或格式变化）——请在电脑上手动处理" };
    }
    const r = await runTmux(["send-keys", "-t", target, "-l", key]);
    if (!r.ok) return { ok: false, error: `tmux send-keys 失败: ${r.error}` };
    await sleep(600);
    const cap2 = await runTmux(["capture-pane", "-p", "-t", target]);
    if (cap2.ok && !tmuxNorm(cap2.text).toLowerCase().includes(PERM_DIALOG_ANCHOR_NORM)) return { ok: true };
    // cap2 失败或锚仍在 → 下一轮重解析重注；两轮耗尽走尾部报错
  }
  return { ok: false, error: "按键已注入但权限弹窗未消失（弹窗键位可能已变化）——请在电脑上处理" };
}

// 只发一个回车（空文本 + 默认带回车；inject.cs 对空文本不拒绝——
// args=["pid",""] 通过长度检查，text="" 不产生字符记录，enter=true 只写 CR）：
// 用于冲出滞留在 CLI 输入框、回车被界面层吞掉的排队消息
export async function injectEnter(pid: number): Promise<InjectResult> {
  if (!injectSupported()) return { ok: false, error: ERR_UNSUPPORTED };
  if (!ensureInjector()) return { ok: false, error: "注入器不可用" };
  if (useAppleInjector()) {
    if (!macTargetIsCliHost(pid)) return { ok: false, error: "pid-reuse" };
    // tmux 宿主：单独补发 Enter
    const target = await resolveTmuxTarget(pid);
    if (target) return tmuxSendKeys(target, "Enter");
    return runAppleScript(buildDoScriptExpr(pid, '""'));
  }
  if (!targetIsCliHost(pid)) return { ok: false, error: "pid-reuse" };
  return run([String(pid), ""]);
}

// ---------- 控制台输入框快照（防抢发 type guard 用，只读不注入） ----------

// 当前注入器是否具备 --peek 能力。Windows 必须是"源支持 + 本次编译成功落过
// exe.v2 标记"的产物（旧版产物会把 --peek 当正文打进 CLI，绝不能发）；
// macOS osascript 每次组装脚本不存在版本问题；假注入器（CCR_INJECT_CMD）跟随代码
export function peekSupported(): boolean {
  if (process.env.CCR_INJECT_CMD) return true;
  if (isDarwin()) return true;
  if (process.platform !== "win32") return false;
  return existsSync(exe) && existsSync(exe + ".v2");
}

// Terminal 标签页文本快照脚本（导出供测试断言结构）：按 tty 定位标签页后取
// contents（整段含滚回，调用方截末尾行）。与 buildDoScriptExpr 同一定位方式。
// ⚠ contents of (contents of t) 双层解引用：repeat with t in tabs 里的 t 是引用，
// 单层 contents of t 只解到 tab 对象——osascript stdout 输出 "tab 1 of window id N"
// 引用描述而非屏幕文本（capture 永远空 → verify verdict unknown → 静默，滞留只能
// 等 90s 看门狗。45 段假 osascript 测不出，真机才暴露——2026-09-13 滞留 10s+ 根因）
export function buildCaptureScript(pid: number): string {
  return [
    "tell application \"Terminal\"",
    `	set targetTty to do shell script "ps -o tty= -p ${pid} | tr -d '[:space:]'"`,
    "	set hitTab to missing value",
    "	repeat with w in windows",
    "		repeat with t in tabs of w",
    "			try",
    "				if tty of t ends with targetTty then",
    "					set hitTab to t",
    "					exit repeat",
    "				end if",
    "			end try",
    "		end repeat",
    "		if hitTab is not missing value then exit repeat",
    "	end repeat",
    "	if hitTab is missing value then error \"TTY-NOT-FOUND:\" & targetTty",
    "	return contents of (contents of hitTab)",
    "end tell",
  ].join("\n");
}

// osascript 变体：收集 stdout（contents of tab 的返回值走 stdout，与 do script 不同）
function runAppleScriptOut(script: string): Promise<{ ok: boolean; text: string; error?: string }> {
  return new Promise((resolve) => {
    const fake = process.env.CCR_OSASCRIPT_CMD;
    const child = fake
      ? spawn(process.execPath, [fake, "-e", script], { windowsHide: true })
      : spawn("osascript", ["-e", script]);
    let out = "";
    let err = "";
    child.stdout?.on("data", (c) => (out += c));
    child.stderr?.on("data", (c) => (err += c));
    const timer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, text: "", error: "timeout" });
    }, 10_000);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ ok: false, text: "", error: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, text: out, error: code === 0 ? undefined : (err.trim() || `exit ${code}`) });
    });
  });
}

// 快照目标控制台可见区末尾 rows 行（默认 20，覆盖 CLI 输入框 + 状态行）。
// Windows: inject.exe --peek 读屏幕缓冲写临时文件；macOS: Terminal contents
// （tmux 宿主走 capture-pane——Terminal 定位在 tmux CLI 上必然落空，原路径
// 恒返回 null 导致防抢发永久降级）。
// 失败返回 null——#180 起调用方按 unknown 保守处理（暂缓重试、连续 3 轮放弃），
// 绝不因快照不可用盲发回车。
export async function captureConsoleBottom(pid: number, rows = 20): Promise<string[] | null> {
  if (!injectSupported()) return null;
  if (useAppleInjector()) {
    if (!macTargetIsCliHost(pid)) return null;
    const target = await resolveTmuxTarget(pid);
    if (target) {
      const tm = await runTmux(["capture-pane", "-t", target, "-p"]);
      if (!tm.ok || !tm.text.trim()) return null;
      return tm.text.split(/\r?\n/).map((l) => l.replace(/\0+$/, "").trimEnd()).slice(-rows);
    }
    const r = await runAppleScriptOut(buildCaptureScript(pid));
    if (!r.ok || !r.text.trim()) return null;
    return r.text.split(/\r?\n/).map((l) => l.replace(/\0+$/, "").trimEnd()).slice(-rows);
  }
  if (!ensureInjector() || !peekSupported()) return null;
  if (!targetIsCliHost(pid)) return null;
  const tmp = join(tmpdir(), `ccr-peek-${pid}-${process.pid}-${Date.now().toString(36)}.txt`);
  const r = await run([String(pid), "--peek", tmp, String(rows)]);
  if (!r.ok) return null;
  try {
    const text = readFileSync(tmp, "utf8");
    const lines = text.split(/\r?\n/).map((l) => l.replace(/\0+$/, "").trimEnd());
    return lines.length ? lines : null;
  } catch {
    return null;
  } finally {
    try { rmSync(tmp, { force: true }); } catch {}
  }
}
