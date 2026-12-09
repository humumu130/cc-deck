// 定位 Claude CLI 可执行文件（SDK query 的 pathToClaudeCodeExecutable）。
// SDK 默认在其包目录内 require.resolve 平台原生二进制（@anthropic-ai/claude-agent-sdk-<plat>-<arch>，
// SDK 0.3.241 optionalDependencies 实装族名；旧代码写 claude-code-* 族＝诞生即失配，
// dev 机器一直静默落 PATH——#426 修正，lock 自 M1 起即 agent-sdk-* 全家）。
// relay 打成单文件 bundle 后目标机器上没有 node_modules，必然抛
// "Native CLI binary for <plat>-<arch> not found"（Windows exe 新建会话首报，2026-09-16）。
// 解析顺序：CC_DECK_CLAUDE_PATH → 包内平台包（dev 模式下等价 SDK 默认行为）→ PATH → 常见安装位置。
// 命中 .cmd/.bat 时换同目录 npm 包的 cli.js——SDK 对非 .js 路径直接 spawn，Windows 上
// Node 的 shell 校验会拒 .cmd；.js 结尾路径 SDK 自动用 node 拉起（sdk.mjs MIe()）。
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { homedir } from "node:os";

let cached: string | null | undefined;

// 测试缝（house *ForTests 纪律）：模拟 bundle 部署形态的平台包缺席。开发机 node_modules
// 实装 SDK 平台包后本分支在链中先于 PATH 命中，test-cli-path 的 PATH/knownLocations
// 段须先经此缝禁用本分支才可达。仅测试消费，生产零调用方。
let platformPackageProbeDisabled = false;
export function setPlatformPackageProbeDisabledForTests(disabled: boolean): void {
  platformPackageProbeDisabled = disabled;
}

function usable(p: string): boolean {
  if (!p || !existsSync(p)) return false;
  if (process.platform === "win32") return true; // Windows 下 X_OK 恒过，exists 即可
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// linux musl 运行时判定（SDK $Ie() 同款）：process.report 无 glibc 运行时版本＝musl（Alpine/容器）
function muslRuntime(): boolean {
  if (process.platform !== "linux") return false;
  try {
    // getReport() 类型面是 object（@types/node 不展开报告体），此处按 SDK 同款取 header 键
    const rep = typeof process.report?.getReport === "function"
      ? (process.report.getReport() as { header?: { glibcVersionRuntime?: string } } | null)
      : null;
    return rep != null && rep.header?.glibcVersionRuntime === undefined;
  } catch {
    return false;
  }
}

// SDK 同款平台包解析：dev（tsx 直跑/包内 bundle 落在 node_modules 旁）命中即返回；
// 单文件 bundle 部署到用户机器上时 resolve 抛错 → 静默走后续兜底。
// 族名单选实装族（与安装版 SDK kB() 逐字对齐，不兼容旧族名——SDK 再改族名时
// test-cli-path §P 同源推导先红逼同步，见 #426 PR 论证）；linux 变体序随 libc 实况
// （musl 机 musl 先试，glibc 机 glibc 先试——SDK kB() preferMusl 同款，android 变体
// 不落：relay 不跑 android 面）
function fromPlatformPackage(): string | null {
  if (platformPackageProbeDisabled) return null;
  const exe = process.platform === "win32" ? "claude.exe" : "claude";
  const variants =
    process.platform === "linux"
      ? muslRuntime()
        ? [`linux-${process.arch}-musl`, `linux-${process.arch}`]
        : [`linux-${process.arch}`, `linux-${process.arch}-musl`]
      : [`${process.platform}-${process.arch}`];
  for (const v of variants) {
    try {
      const p = createRequire(import.meta.url).resolve(`@anthropic-ai/claude-agent-sdk-${v}/${exe}`);
      if (usable(p)) return p;
    } catch {
      // 包不存在：bundle 部署形态，继续
    }
  }
  return null;
}

function fromPath(name: string): string | null {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  if (process.platform === "win32") {
    // .exe 优先（原生安装器），.cmd/.bat 殿后（需换 cli.js）
    for (const dir of dirs) {
      for (const ext of [".exe", ".cmd", ".bat"]) {
        const p = join(dir, name + ext);
        if (usable(p)) return p;
      }
    }
  } else {
    for (const dir of dirs) {
      const p = join(dir, name);
      if (usable(p)) return p;
    }
  }
  return null;
}

// %APPDATA%\npm\claude.cmd → %APPDATA%\npm\node_modules\@anthropic-ai\claude-code\cli.js
// #167：固定相对布局找不到时，解析 npm shim 文本提取真实目标（pnpm/自定义 prefix/
// 新版包布局下 node_modules 不在 .cmd 旁）：shim 里是 node "%~dp0\…\cli.js" %* 形态，
// %~dp0 = .cmd 所在目录。解析失败返回 null（由调用方落回原路径，spawn 层再兜底）。
function cmdToFallbackJs(p: string): string | null {
  const direct = join(dirname(p), "node_modules", "@anthropic-ai", "claude-code", "cli.js");
  if (existsSync(direct)) return direct;
  try {
    const txt = readFileSync(p, "utf8");
    // 提取 "%~dp0\<相对路径>.js"（含无 %~dp0 前缀的绝对/相对写法，取 .js 结尾目标）
    const m = txt.match(/(?:%~dp0\\?"|")(%~dp0\\)?([^"\r\n]+\.js)"/i);
    if (m) {
      const rel = m[2].replace(/\\+/g, "\\");
      const cand = rel.match(/^[a-zA-Z]:[\\/]/) ? rel : join(dirname(p), rel);
      if (existsSync(cand)) return cand;
    }
  } catch {
    // 读不出（编码/权限）：交由 spawn 层兜底
  }
  return null;
}

function knownLocations(): string[] {
  const home = homedir();
  if (process.platform === "win32") {
    const appdata = process.env.APPDATA ?? join(home, "AppData", "Roaming");
    return [
      join(home, ".local", "bin", "claude.exe"), // native 安装器默认位置
      join(appdata, "npm", "node_modules", "@anthropic-ai", "claude-code", "cli.js"),
    ];
  }
  return [
    join(home, ".local", "bin", "claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
    "/usr/bin/claude",
  ];
}

// 结果进程内缓存：PATH/安装位置在运行期不变，且每次新建会话都调（构造器同步路径）
export function resolveClaudeCliPath(): string | null {
  if (cached !== undefined) return cached;
  const candidates: (string | null)[] = [];
  const env = process.env.CC_DECK_CLAUDE_PATH;
  if (env) candidates.push(env);
  candidates.push(fromPlatformPackage());
  const onPath = fromPath("claude");
  if (onPath && /\.(cmd|bat)$/i.test(onPath)) candidates.push(cmdToFallbackJs(onPath) ?? onPath);
  else candidates.push(onPath);
  candidates.push(...knownLocations());
  for (const c of candidates) {
    if (c && usable(c)) {
      cached = c;
      return c;
    }
  }
  cached = null;
  return null;
}
