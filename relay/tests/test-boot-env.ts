// boot-env 专项（覆盖补强件·coverage 批）：#292 cutover 灰度 env 覆盖文件首次行为
// 测试——此前全仓零行为覆盖（gray-keys.ts 免疫件把文件通道在一切套件里指空关死，
// applyRelayEnvFile 的应用/守卫路径在整个测试面从未执行）。该文件是存储灰度五键
// 的生产载体＋回退通道（DEV-39 清单1；Nova 壳无 env 注入通道，灰度序只能靠它），
// 误应用＝存储档漂移（数据完整性），坏文件炸 boot＝relay 起不来（可用性）。
// 覆盖面（对应模块头注三条边界＋幂等＋可观测）：
//   §A 文件缺席：零动作，applied 空（file:""/keys:[]）。
//   §B 白名单五键全应用（灰度五键逐键：READ_MODE/WRITE_MODE/SESSION_IMPORT/
//      BOOT_FROM/EVENTS_ARCHIVE），applied 记账＋env 落值。
//   §C 进程显式 env 优先：已设键不覆盖（keys 不含、值不动）——CI/CLI 显式语义最高。
//   §D 未知键 warn 不应用（typo 可见不炸）。
//   §E 非字符串值 warn 跳过（防空值/数字喂炸 fail-fast 解析面）。
//   §F 坏 JSON：console.error＋applied.file 记「读了没成」＋boot 不炸。
//   §G 非 JSON 对象（数组/null）同 F 形。
//   §H 幂等：同实例二次调用零动作（后改文件不生效）。
//   §I relayEnvFilePath：CCR_RELAY_ENV_FILE 覆盖＋缺省 ~/.cc-deck/relay-env.json。
// 沙盒：mkdtemp 文件件；**首位**设 CCR_RELAY_ENV_FILE（先于 boot-env import——模块
// 体 import 期自执行应用，测试/沙盒用逃生门即此键，gray-keys.ts 同款）。
// 直跑：npx tsx tests/test-boot-env.ts
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const T = mkdtempSync(join(tmpdir(), "ccr-bootenv-"));
// 每场景一个独立文件路径；?q=N 查询串＝ESM 独立模块实例（模块级 applied 状态隔离）
const envFileOf = (n: number) => join(T, `relay-env-${n}.json`);
process.env.CCR_RELAY_ENV_FILE = envFileOf(0); // 场景 0 不存在
const GRAY_KEYS = ["CCR_STORAGE_READ_MODE", "CCR_SESSION_WRITE_MODE", "CCR_SESSION_IMPORT", "CCR_BOOT_FROM", "CCR_EVENTS_ARCHIVE"] as const;
function freshModule(n: number): Promise<typeof import("../src/boot-env.js")> {
  return import("../src/boot-env.js?q=" + n);
}
function cleanGrayEnv(): void {
  for (const k of GRAY_KEYS) delete process.env[k];
}

let pass = 0, fail = 0;
function ok(cond: boolean, name: string, extra = ""): void {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra ? "｜" + extra : ""}`); }
}
function section(s: string): void { console.log(s); }

// console 捕获缝（log/warn/error 既是分支证据，也防噪）
function withConsole<T>(fn: () => Promise<T> | T): Promise<{ result: T; logs: string[]; warns: string[]; errors: string[] }> | { result: T; logs: string[]; warns: string[]; errors: string[] } {
  const logs: string[] = [], warns: string[] = [], errors: string[] = [];
  const ol = console.log, ow = console.warn, oe = console.error;
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };
  console.warn = (...a: unknown[]) => { warns.push(a.map(String).join(" ")); };
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")); };
  const restore = () => { console.log = ol; console.warn = ow; console.error = oe; };
  try {
    const out = fn();
    if (out instanceof Promise) return out.then((r) => { restore(); return { result: r, logs, warns, errors }; }, (e) => { restore(); throw e; });
    restore();
    return { result: out, logs, warns, errors };
  } catch (e) { restore(); throw e; }
}

try {
  // ---------- §A 文件缺席 ----------
  section("\nA 文件缺席：零动作");
  cleanGrayEnv();
  {
    const m = await withConsole(() => freshModule(0));
    const a = m.result.appliedRelayEnvFile();
    ok(a.file === "" && a.keys.length === 0, "applied 空（file:\"\"/keys:[]）", JSON.stringify(a));
    ok(process.env.CCR_BOOT_FROM === undefined, "env 未被触碰");
  }

  // ---------- §B 白名单五键全应用 ----------
  section("\nB 灰度五键全应用（文件→env 补位）");
  cleanGrayEnv();
  writeFileSync(envFileOf(1), JSON.stringify({
    CCR_STORAGE_READ_MODE: "sqlite",
    CCR_SESSION_WRITE_MODE: "shadow",
    CCR_SESSION_IMPORT: "on",
    CCR_BOOT_FROM: "auto",
    CCR_EVENTS_ARCHIVE: "on",
  }));
  process.env.CCR_RELAY_ENV_FILE = envFileOf(1);
  {
    const m = await withConsole(() => freshModule(1));
    const a = m.result.appliedRelayEnvFile();
    ok(a.file === envFileOf(1), "applied.file 记源文件", a.file);
    ok(a.keys.length === 5, "五键全记账", a.keys.join(","));
    ok(process.env.CCR_STORAGE_READ_MODE === "sqlite" && process.env.CCR_SESSION_WRITE_MODE === "shadow" &&
       process.env.CCR_SESSION_IMPORT === "on" && process.env.CCR_BOOT_FROM === "auto" && process.env.CCR_EVENTS_ARCHIVE === "on",
      "五键 env 全落值");
    ok(m.logs.some((l) => l.includes("已应用") && l.includes("CCR_BOOT_FROM=auto")), "应用日志可见（键值+源文件）", m.logs.join(" / "));
  }
  cleanGrayEnv();

  // ---------- §C 进程显式 env 优先 ----------
  section("\nC 进程显式 env > 文件（已设键不覆盖）");
  cleanGrayEnv();
  writeFileSync(envFileOf(2), JSON.stringify({ CCR_BOOT_FROM: "db", CCR_EVENTS_ARCHIVE: "on" }));
  process.env.CCR_BOOT_FROM = "events"; // 显式在先
  process.env.CCR_RELAY_ENV_FILE = envFileOf(2);
  {
    const m = await withConsole(() => freshModule(2));
    const a = m.result.appliedRelayEnvFile();
    ok(process.env.CCR_BOOT_FROM === "events", "显式 env 值不被文件覆盖");
    ok(!a.keys.includes("CCR_BOOT_FROM"), "被覆盖键不入 applied.keys", a.keys.join(","));
    ok(process.env.CCR_EVENTS_ARCHIVE === "on" && a.keys.includes("CCR_EVENTS_ARCHIVE"), "缺席键仍正常补位");
  }
  cleanGrayEnv();

  // ---------- §D 未知键 ----------
  section("\nD 未知键：warn 不应用");
  cleanGrayEnv();
  writeFileSync(envFileOf(3), JSON.stringify({ CCR_TOTALLY_UNKNOWN: "x", CCR_PORT: "9999", CCR_BOOT_FROM: "auto" }));
  process.env.CCR_RELAY_ENV_FILE = envFileOf(3);
  {
    const m = await withConsole(() => freshModule(3));
    const a = m.result.appliedRelayEnvFile();
    ok(process.env.CCR_PORT === undefined, "CCR_PORT（非白名单）不被注入");
    ok(a.keys.length === 1 && a.keys[0] === "CCR_BOOT_FROM", "仅白名单键入账", a.keys.join(","));
    ok(m.warns.some((w) => w.includes("CCR_TOTALLY_UNKNOWN")), "未知键 warn 可见（typo 不静默）", m.warns.join(" / "));
  }
  cleanGrayEnv();

  // ---------- §E 非字符串值 ----------
  section("\nE 非字符串值：warn 跳过");
  cleanGrayEnv();
  writeFileSync(envFileOf(4), JSON.stringify({ CCR_BOOT_FROM: 3, CCR_EVENTS_ARCHIVE: null }));
  process.env.CCR_RELAY_ENV_FILE = envFileOf(4);
  {
    const m = await withConsole(() => freshModule(4));
    const a = m.result.appliedRelayEnvFile();
    ok(a.keys.length === 0, "非串值零入账", a.keys.join(","));
    ok(process.env.CCR_BOOT_FROM === undefined && process.env.CCR_EVENTS_ARCHIVE === undefined, "env 不被污染");
    ok(m.warns.some((w) => w.includes("CCR_BOOT_FROM")), "非串值 warn 可见", m.warns.join(" / "));
  }
  cleanGrayEnv();

  // ---------- §F 坏 JSON ----------
  section("\nF 坏 JSON：告警不炸 boot");
  cleanGrayEnv();
  writeFileSync(envFileOf(5), "{oops");
  process.env.CCR_RELAY_ENV_FILE = envFileOf(5);
  {
    let m: Awaited<ReturnType<typeof withConsole<{ appliedRelayEnvFile(): { file: string; keys: string[] } }>>> | null = null;
    let threw = false;
    try { m = await withConsole(() => freshModule(5)); } catch { threw = true; }
    ok(!threw, "坏文件不炸（boot 存活语义）");
    if (m) {
      const a = m.result.appliedRelayEnvFile();
      ok(a.file === envFileOf(5), "applied.file 记「读了没成」（/health 可见）", a.file);
      ok(a.keys.length === 0, "零键应用（灰度键全走缺省）");
      ok(m.errors.some((e) => e.includes("解析失败")), "解析失败 console.error 可见", m.errors.join(" / "));
    }
  }
  cleanGrayEnv();

  // ---------- §G 非 JSON 对象 ----------
  section("\nG 非 JSON 对象（数组/null）：同 F 形");
  for (const [name, content] of [["数组", "[1,2]"], ["null", "null"]] as const) {
    cleanGrayEnv();
    const n = name === "数组" ? 6 : 7;
    writeFileSync(envFileOf(n), content);
    process.env.CCR_RELAY_ENV_FILE = envFileOf(n);
    let threw = false;
    let m: Awaited<ReturnType<typeof withConsole<{ appliedRelayEnvFile(): { file: string; keys: string[] } }>>> | null = null;
    try { m = await withConsole(() => freshModule(n)); } catch { threw = true; }
    ok(!threw, `${name}形态不炸`);
    if (m) {
      const a = m.result.appliedRelayEnvFile();
      ok(a.file === envFileOf(n) && a.keys.length === 0, `${name}形态：file 记账零键`, JSON.stringify(a));
    }
  }
  cleanGrayEnv();

  // ---------- §H 幂等 ----------
  section("\nH 幂等：同实例二次调用零动作");
  cleanGrayEnv();
  writeFileSync(envFileOf(8), JSON.stringify({ CCR_BOOT_FROM: "auto" }));
  process.env.CCR_RELAY_ENV_FILE = envFileOf(8);
  {
    const mod = await freshModule(8);
    const before = mod.appliedRelayEnvFile();
    ok(before.keys.length === 1, "首应用入账 1 键", before.keys.join(","));
    // 改文件追加新键后再次调用：幂等护栏应零动作
    writeFileSync(envFileOf(8), JSON.stringify({ CCR_BOOT_FROM: "db", CCR_EVENTS_ARCHIVE: "on" }));
    cleanGrayEnv(); // 场景隔离顺手清（幂等断言不受 env 现值影响）
    process.env.CCR_BOOT_FROM = "auto"; // 还原首应用值（cleanGrayEnv 清掉了）
    const m2 = await withConsole(() => mod.applyRelayEnvFile());
    const after = mod.appliedRelayEnvFile();
    ok(after.keys.length === 1 && !after.keys.includes("CCR_EVENTS_ARCHIVE"), "二次调用零新增（幂等护栏）", after.keys.join(","));
    ok(process.env.CCR_EVENTS_ARCHIVE === undefined, "追加键不被二次应用");
    ok(m2.warns.length === 0 && m2.errors.length === 0, "二次调用零输出（真零动作）");
  }
  cleanGrayEnv();

  // ---------- §I 路径解析 ----------
  section("\nI relayEnvFilePath：env 覆盖＋缺省家路径");
  {
    cleanGrayEnv();
    process.env.CCR_RELAY_ENV_FILE = envFileOf(0); // 指空防新实例重放场景 8 文件
    const mod = await freshModule(9);
    process.env.CCR_RELAY_ENV_FILE = "/tmp/override-relay-env.json";
    ok(mod.relayEnvFilePath() === "/tmp/override-relay-env.json", "CCR_RELAY_ENV_FILE 覆盖生效");
    delete process.env.CCR_RELAY_ENV_FILE;
    ok(mod.relayEnvFilePath() === join(homedir(), ".cc-deck", "relay-env.json"), "缺省＝~/.cc-deck/relay-env.json", mod.relayEnvFilePath());
  }
} finally {
  cleanGrayEnv();
  delete process.env.CCR_RELAY_ENV_FILE;
  try { rmSync(T, { recursive: true, force: true }); } catch {}
}

console.log(`\n${fileURLToPath(import.meta.url).split(/[\\/]/).pop()}: ${pass} pass, ${fail} fail`);
process.exitCode = fail ? 1 : 0;
