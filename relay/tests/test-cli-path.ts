// cli-path 专项（覆盖补强件·coverage 批三）：#7 SDK 会话流 CLI 定位器首次单测——
// 此前全测试面零直接导入（coverage-gap-2026-12-09 §2 真零行；CC_DECK_CLAUDE_PATH 仅被
// test-codex（指 /bin/false 不可用）与 chaos（指 fake-cli 可用）作 env 间接驱动，解析链
// 本体从未被断言）。该文件是 Windows exe 新建会话首报修复（2026-09-16）的载体：
// env 覆盖 → 包内平台包 → PATH → 常见安装位置 四级解析＋.cmd/.bat 换 cli.js（SDK 对
// 非 .js 路径直接 spawn，Windows shell 校验拒 .cmd）＋进程内缓存。回归易碎面＝
// 解析顺序/shim 文本解析（#167 pnpm/自定义 prefix 布局）/缓存语义。
// 覆盖面：
//   §A CC_DECK_CLAUDE_PATH 覆盖最高优：可用文件原样返回（精确路径）。
//   §B env 不可用（不存在路径）：不返回 env 值，落 PATH 命中。
//   §C PATH 命中：win32 .exe（.exe/.cmd/.bat 优先序）／POSIX 可执行 claude。
//   §D .cmd→cli.js 固定相对布局（node_modules 同目录）。
//   §E .cmd shim 文本解析兜底（%~dp0 相对式＋绝对盘符式；#167 pnpm 布局）。
//   §F shim 解析失败回落原 .cmd 路径（spawn 层再兜底——现行为锁）。
//   §G knownLocations：win32 APPDATA npm 布局／POSIX HOME .local/bin（env 钉家可测）。
//   §H 缓存：同实例二次调用无视 env 变化；?q= 新实例重解析（模块级 cached 隔离）。
//   §I 平台包分支源锚（musl 优先序）＋空串 env 等价缺席。
// 沙盒：mkdtemp 目录＋PATH/CC_DECK_CLAUDE_PATH/USERPROFILE/APPDATA/HOME 全量存取还原；
// 零口零网络零 CLI 依赖。包内平台包分支在本仓 node_modules 不可解析（SDK 0.3.241 装
// claude-agent-sdk-* 族，非 claude-code-* 族——本件注释有记），PATH/安装位置分支可达。
// 直跑：cd relay && npx tsx tests/test-cli-path.ts
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const T = mkdtempSync(join(tmpdir(), "ccr-clipath-"));
const IS_WIN = process.platform === "win32";
// 每场景 ?q=N 独立模块实例（模块级 cached 隔离，test-boot-env 同款范式）
let q = 0;
const fresh = () => import("../src/cli-path.js?q=" + ++q);

let pass = 0, fail = 0;
function ok(cond: boolean, name: string, extra = ""): void {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra ? "｜" + extra : ""}`); }
}
function section(s: string): void { console.log(s); }

// env 存取还原（PATH/CC_DECK_CLAUDE_PATH/家目录三键是本件驱动面）
const SAVED = { PATH: process.env.PATH, CDP: process.env.CC_DECK_CLAUDE_PATH, APPDATA: process.env.APPDATA, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
const restoreEnv = () => {
  for (const [k, v] of Object.entries(SAVED)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
};

// 沙盒夹具：win32 造 claude.exe（exists 即 usable）；POSIX 造 claude＋chmod 755（X_OK 真验）
const mkCli = (p: string, executable = true): string => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, "#!/bin/sh\nexit 0\n");
  if (!IS_WIN && executable) chmodSync(p, 0o755);
  if (!IS_WIN && !executable) chmodSync(p, 0o644);
  return p;
};

try {
  const binDir = join(T, "bin");
  mkdirSync(binDir, { recursive: true });
  const claudeExe = mkCli(join(binDir, IS_WIN ? "claude.exe" : "claude"));

  // ---------- §A env 覆盖最高优 ----------
  section("\nA CC_DECK_CLAUDE_PATH 覆盖：可用文件原样返回");
  {
    const envCli = mkCli(join(T, "env-cli" + (IS_WIN ? ".exe" : "")));
    process.env.CC_DECK_CLAUDE_PATH = envCli;
    process.env.PATH = binDir; // PATH 亦有候选——env 必须先行
    const m = await fresh();
    const r = m.resolveClaudeCliPath();
    ok(r === envCli, "A1 env 指定路径精确返回（优先于 PATH）", String(r));
    ok(typeof r === "string" && r.length > 0, "A2 返回形态：非空 string");
  }

  // ---------- §B env 不可用 ----------
  section("\nB env 指向不存在文件：跳过落 PATH");
  {
    process.env.CC_DECK_CLAUDE_PATH = join(T, "no-such-cli");
    process.env.PATH = binDir;
    const m = await fresh();
    const r = m.resolveClaudeCliPath();
    ok(r !== join(T, "no-such-cli"), "B1 不可用 env 不返回", String(r));
    ok(r === claudeExe, "B2 落 PATH 命中（解析链继续）", String(r));
  }

  // ---------- §C PATH 搜索 ----------
  section("\nC PATH 搜索：平台扩展序");
  if (IS_WIN) {
    const d = join(T, "c-ext");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "claude.exe"), "");
    writeFileSync(join(d, "claude.cmd"), "");
    process.env.CC_DECK_CLAUDE_PATH = "";
    process.env.PATH = d;
    const m = await fresh();
    ok(m.resolveClaudeCliPath() === join(d, "claude.exe"), "C1 win32 .exe 先于 .cmd（安装器原生优先）");
  } else {
    process.env.CC_DECK_CLAUDE_PATH = "";
    process.env.PATH = binDir;
    const m = await fresh();
    ok(m.resolveClaudeCliPath() === claudeExe, "C1 POSIX PATH 可执行命中（X_OK 过）");
    // X_OK 拒面：不可执行候选被跳过（win32 exists 即 usable，本断言 POSIX 专属）
    const d = join(T, "c-noexec");
    mkdirSync(d, { recursive: true });
    mkCli(join(d, "claude"), false);
    process.env.PATH = d;
    const m2 = await fresh();
    ok(m2.resolveClaudeCliPath() !== join(d, "claude"), "C2 POSIX 无 X_OK 候选被跳过（不误取）");
  }

  // ---------- §D .cmd→cli.js 固定布局 ----------
  section("\nD .cmd 换 cli.js：node_modules 同目录固定布局");
  if (IS_WIN) {
    const d = join(T, "d-cmd");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "claude.cmd"), "@ECHO off\r\nnode \"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js\" %*\r\n");
    const cliJs = join(d, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
    mkdirSync(dirname(cliJs), { recursive: true });
    writeFileSync(cliJs, "// cli\n");
    process.env.CC_DECK_CLAUDE_PATH = "";
    process.env.PATH = d;
    const m = await fresh();
    ok(m.resolveClaudeCliPath() === cliJs, "D1 .cmd 换同目录 npm 包 cli.js（SDK node 拉起形态）");
  } else {
    ok(true, "D1 POSIX 无 .cmd 面（分支不存在，空过）");
  }

  // ---------- §E .cmd shim 文本解析 ----------
  section("\nE .cmd shim 文本解析兜底（#167 pnpm/自定义 prefix 布局）");
  if (IS_WIN) {
    // E1 %~dp0 相对式：目标在 .cmd 旁的兄弟目录
    const d1 = join(T, "e-rel");
    mkdirSync(d1, { recursive: true });
    writeFileSync(join(d1, "claude.cmd"), "@ECHO off\r\nnode \"%~dp0\\..\\lib\\cli.js\" %*\r\n");
    const rel = join(d1, "..", "lib", "cli.js");
    mkdirSync(dirname(rel), { recursive: true });
    writeFileSync(rel, "// cli\n");
    process.env.CC_DECK_CLAUDE_PATH = "";
    process.env.PATH = d1;
    const m1 = await fresh();
    const r1 = m1.resolveClaudeCliPath();
    ok(r1 !== null && r1.endsWith(join("lib", "cli.js")), "E1 %~dp0 相对式解析命中", String(r1));

    // E2 绝对盘符式（无 %~dp0 前缀）
    const d2 = join(T, "e-abs");
    mkdirSync(d2, { recursive: true });
    const abs = join(T, "e-abs-target", "cli.js");
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, "// cli\n");
    writeFileSync(join(d2, "claude.cmd"), `@ECHO off\r\nnode "${abs}" %*\r\n`);
    process.env.PATH = d2;
    const m2 = await fresh();
    ok(m2.resolveClaudeCliPath() === abs, "E2 绝对路径式解析命中", String(m2.resolveClaudeCliPath()));
  } else {
    ok(true, "E1/E2 POSIX 无 .cmd 面（分支不存在，空过）");
  }

  // ---------- §F shim 解析失败回落 ----------
  section("\nF shim 解析失败：回落原 .cmd（spawn 层兜底）");
  if (IS_WIN) {
    const d = join(T, "f-fallback");
    mkdirSync(d, { recursive: true });
    // shim 文本指向不存在的目标＋无固定布局 → cmdToFallbackJs null → 候选回落 .cmd 本体
    writeFileSync(join(d, "claude.cmd"), "@ECHO off\r\nnode \"%~dp0\\..\\gone\\cli.js\" %*\r\n");
    process.env.CC_DECK_CLAUDE_PATH = "";
    process.env.PATH = d;
    const m = await fresh();
    ok(m.resolveClaudeCliPath() === join(d, "claude.cmd"), "F1 解析失败返回原 .cmd（现行为锁——SDK spawn 层再兜底）", String(m.resolveClaudeCliPath()));
  } else {
    ok(true, "F1 POSIX 无 .cmd 面（分支不存在，空过）");
  }

  // ---------- §G knownLocations ----------
  section("\nG 常见安装位置：家目录/APPDATA env 钉面");
  {
    // 钉家到沙盒（win32: os.homedir 走 USERPROFILE；POSIX: 走 HOME）＋PATH 排空
    const home = join(T, "home");
    mkdirSync(home, { recursive: true });
    process.env.PATH = join(T, "empty-path");
    mkdirSync(process.env.PATH, { recursive: true });
    process.env.CC_DECK_CLAUDE_PATH = "";
    if (IS_WIN) {
      process.env.USERPROFILE = home;
      const appdata = join(T, "appdata");
      process.env.APPDATA = appdata;
      const npmCli = join(appdata, "npm", "node_modules", "@anthropic-ai", "claude-code", "cli.js");
      mkdirSync(dirname(npmCli), { recursive: true });
      writeFileSync(npmCli, "// cli\n");
      const m = await fresh();
      const r = m.resolveClaudeCliPath();
      ok(r === npmCli || r === join(home, ".local", "bin", "claude.exe"), "G1 win32 安装位置命中（npm 布局或 native .local/bin）", String(r));
      ok(r === npmCli, "G2 沙盒家无 .local/bin → APPDATA npm 布局（钉面确定性）", String(r));
    } else {
      process.env.HOME = home;
      const local = mkCli(join(home, ".local", "bin", "claude"));
      const m = await fresh();
      ok(m.resolveClaudeCliPath() === local, "G1 POSIX HOME/.local/bin/claude（native 安装器位置）", String(m.resolveClaudeCliPath()));
    }
    restoreEnv(); // 家目录钉面即段即还（防 §H/§I 兜底链吃沙盒家——段间隔离）
  }

  // ---------- §H 缓存语义 ----------
  section("\nH 进程内缓存：同实例稳定＋新实例重解析");
  {
    process.env.PATH = binDir;
    process.env.CC_DECK_CLAUDE_PATH = "";
    const m = await fresh();
    const first = m.resolveClaudeCliPath();
    ok(first === claudeExe, "H1 首解析 PATH 命中（前提）", String(first));
    // env 改动＋PATH 清空：同实例必须无视（cached——PATH/安装位置运行期不变的设计前提）
    const envCli2 = mkCli(join(T, "env-cli-2" + (IS_WIN ? ".exe" : "")));
    process.env.CC_DECK_CLAUDE_PATH = envCli2;
    process.env.PATH = join(T, "empty-path");
    ok(m.resolveClaudeCliPath() === first, "H2 同实例二次调用返回缓存值（env/PATH 变化无视）");
    // 新模块实例：重新解析，新 env 生效
    const m2 = await fresh();
    ok(m2.resolveClaudeCliPath() === envCli2, "H3 ?q= 新实例重解析（新 env 生效）", String(m2.resolveClaudeCliPath()));
  }

  // ---------- §I 源锚＋空串等价缺席 ----------
  section("\nI 源锚（musl 优先序）＋空串 env 语义");
  {
    // 平台包分支在本仓不可解析（SDK 0.3.241 依赖树装 claude-agent-sdk-* 族而非
    // claude-code-* 族）——linux musl unshift 优先序以源锚锁定（行为面不可达因本仓无该包）
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../src/cli-path.ts", import.meta.url), "utf8");
    ok(src.includes('pkgs.unshift(`@anthropic-ai/claude-code-linux-${process.arch}-musl`)'), "I1 musl 变体优先序源锚在位（SDK kB() 同款顺序）");
    ok(src.indexOf("const env = process.env.CC_DECK_CLAUDE_PATH;") < src.indexOf("candidates.push(fromPlatformPackage())"), "I2 解析序源锚：env 候选先于平台包（函数体内顺序）");
    // 空串 env＝缺席（falsy 不入候选链）——G 段已实证 PATH/安装位置可达，此处锁空串不挡链
    process.env.CC_DECK_CLAUDE_PATH = "";
    process.env.PATH = binDir;
    const m = await fresh();
    ok(m.resolveClaudeCliPath() === claudeExe, "I3 空串 env 等价缺席（PATH 正常接管）");
  }
} finally {
  restoreEnv();
  try { rmSync(T, { recursive: true, force: true }); } catch {}
}

console.log(`\ntest-cli-path: ${pass} pass, ${fail} fail`);
process.exitCode = fail ? 1 : 0;
