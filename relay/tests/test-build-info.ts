// build-info 专项（覆盖补强件·coverage 批三）：ABI 烙印运行时自比对模块补测——
// test-dev39 §C 已锁 buildRuntimeMatch 四态（unstamped/ok/abi-mismatch/platform-mismatch，
// 2026-11-28 #167 起在档；coverage-gap-2026-12-09 §2 把本模块记「真零」系扫描盲区——
// 动态 import 带 ?q= 查询串未被引号路径精确匹配收编，批三复勘更正）。本件补
// test-dev39 未触面：
//   §A abiSentinelAtBoot mismatch 横幅：三行 ⚠️ 报警（11-24 事故形态当场可见面）。
//   §B 一次性报警闩：mismatch 下二次调用零重复横幅（每进程一次）；reset 后重报。
//   §C ok 态一行确认（健康可见，与 probe-sqlite 同款粒度）；unstamped 静默。
//   §D 部分烙印：仅 platform 键在（node/ABI 缺席）→ stamped=true、缺席面不比对。
//   §E 非数值 ABI：NaN 不入 mismatchKeys、buildAbi 透出 undefined（不虚报 abi 错配）。
//   §F node 主版本甄别：次版本差异不记 node-major（ABI 同档即安全）；主版本差异记。
//   §G 烙印闭包语义：三键 import 期定形，事后改 env 不影响已载实例（bundle define
//      替换形态的行为锁——esbuild define 是编译期常量，非运行期 env 读取）。
//   §H 三键全错配：mismatchKeys 顺序 node-major→abi→platform。
// 沙盒：零文件零口零网络；env 存取还原。直跑：cd relay && npx tsx tests/test-build-info.ts
let pass = 0, fail = 0;
function ok(cond: boolean, name: string, extra = ""): void {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra ? "｜" + extra : ""}`); }
}
function section(s: string): void { console.log(s); }

// console 三面捕获（横幅证据＋防噪，test-boot-env 同款）
function capture<T>(fn: () => T | Promise<T>): { result: T; logs: string[]; errors: string[] } | Promise<{ result: T; logs: string[]; errors: string[] }> {
  const logs: string[] = [], errors: string[] = [];
  const ol = console.log, oe = console.error;
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")); };
  const restore = () => { console.log = ol; console.error = oe; };
  try {
    const out = fn();
    if (out instanceof Promise) return out.then((r) => { restore(); return { result: r, logs, errors }; }, (e) => { restore(); throw e; });
    restore();
    return { result: out, logs, errors };
  } catch (e) { restore(); throw e; }
}

const KEYS = ["CCR_BUILD_NODE_VERSION", "CCR_BUILD_NODE_ABI", "CCR_BUILD_PLATFORM"] as const;
const clean = () => { for (const k of KEYS) delete process.env[k]; };
// 与本机运行时完全一致的烙印（ok 态基底）
const SELF = () => ({
  CCR_BUILD_NODE_VERSION: process.versions.node,
  CCR_BUILD_NODE_ABI: process.versions.modules,
  CCR_BUILD_PLATFORM: `${process.platform}-${process.arch}`,
});

let q = 0;
// ?q= 独立模块实例：模块级 STAMPED_* 三 const 在 import 期对 env 定形
const fresh = () => import("../src/build-info.js?q=" + ++q);
type M = typeof import("../src/build-info.js");
const stamp = (kv: Partial<Record<(typeof KEYS)[number], string>>) => {
  clean();
  for (const [k, v] of Object.entries(kv)) process.env[k] = v;
};

try {
  // ---------- §A mismatch 横幅 ----------
  section("\nA abiSentinelAtBoot：mismatch 三行横幅（11-24 形态）");
  {
    const s = SELF();
    stamp({ ...s, CCR_BUILD_NODE_ABI: String(Number(s.CCR_BUILD_NODE_ABI) === 127 ? 115 : 127) });
    const m = await fresh();
    const c = await capture(() => m.abiSentinelAtBoot());
    ok(c.result.match === "mismatch" && c.result.mismatchKeys.includes("abi"), "A1 返回 mismatch（abi 错配面）");
    ok(c.errors.length >= 3 && c.errors.every((l) => l.includes("[abi-sentinel]")), "A2 ≥3 行 [abi-sentinel] error 横幅", c.errors.length + " 行");
    ok(c.errors.some((l) => l.includes("⚠️⚠️") && l.includes("错配")), "A3 首行醒目双 ⚠️＋「错配」定性", c.errors[0]);
    ok(c.errors.some((l) => l.includes("恒降级")), "A4 后果预判行在位（better-sqlite3 dlopen→json 降级）");
  }

  // ---------- §B 一次性闩 ----------
  section("\nB 一次性报警闩：每进程一次＋reset 重报");
  {
    const s = SELF();
    stamp({ ...s, CCR_BUILD_PLATFORM: "ci-probe-mismatch-platform" });
    const m = await fresh();
    const c1 = await capture(() => m.abiSentinelAtBoot());
    ok(c1.errors.length >= 3, "B1 首报横幅在（前提）");
    const c2 = await capture(() => m.abiSentinelAtBoot());
    ok(c2.errors.length === 0 && c2.result.match === "mismatch", "B2 二次调用零重复横幅（闩生效——返回值仍如实 mismatch）");
    m.resetAbiSentinelForTest();
    const c3 = await capture(() => m.abiSentinelAtBoot());
    ok(c3.errors.length >= 3, "B3 reset 后重报（测试面清闩口有效）");
  }

  // ---------- §C ok/unstamped 输出面 ----------
  section("\nC ok 一行确认＋unstamped 静默");
  {
    stamp(SELF());
    const m1 = await fresh();
    const c1 = await capture(() => m1.abiSentinelAtBoot());
    ok(c1.result.match === "ok" && c1.logs.length === 1 && c1.logs[0].includes("[abi-sentinel]") && c1.logs[0].includes("ok"), "C1 ok 恰一行确认（node/ABI/platform 全带出）", c1.logs.join(" / "));
    ok(c1.errors.length === 0, "C2 ok 态零 error");
    const c1b = await capture(() => m1.abiSentinelAtBoot());
    ok(c1b.logs.length === 1, "C3 ok 态无闩（每次一行——健康面持续可见，闩只属报警）");
    clean();
    const m2 = await fresh();
    const c2 = await capture(() => m2.abiSentinelAtBoot());
    ok(c2.result.match === "unstamped" && c2.logs.length === 0 && c2.errors.length === 0, "C4 unstamped 全静默（源码跑缺席≠错误）");
  }

  // ---------- §D 部分烙印 ----------
  section("\nD 部分烙印：仅 platform 键在");
  {
    stamp({ CCR_BUILD_PLATFORM: `${process.platform}-${process.arch}` });
    const m = await fresh();
    const r = m.buildRuntimeMatch();
    ok(r.stamped === true && r.match === "ok" && r.mismatchKeys.length === 0, "D1 单键在即 stamped（全缺席才 unstamped）", JSON.stringify(r.mismatchKeys));
    ok(r.buildNode === undefined && r.buildAbi === undefined && r.buildPlatform === `${process.platform}-${process.arch}`, "D2 缺席面不比对不透出（buildNode/buildAbi undefined）");
    ok(r.runtimeNode === process.versions.node && r.runtimeAbi === Number(process.versions.modules) && r.runtimePlatform === `${process.platform}-${process.arch}`, "D3 运行时三面恒带出（/health 消费面）");
  }

  // ---------- §E 非数值 ABI ----------
  section("\nE 非数值 ABI：NaN 不虚报");
  {
    const s = SELF();
    stamp({ ...s, CCR_BUILD_NODE_ABI: "not-a-number" });
    const m = await fresh();
    const r = m.buildRuntimeMatch();
    ok(r.match === "ok" && !r.mismatchKeys.includes("abi"), "E1 NaN ABI 不入 mismatchKeys（不虚报错配）", JSON.stringify(r.mismatchKeys));
    ok(r.buildAbi === undefined && r.stamped === true, "E2 buildAbi 透出 undefined（NaN 不外泄）");
  }

  // ---------- §F node 主版本甄别 ----------
  section("\nF node-major：主/次版本甄别");
  {
    // 次版本差异（同主版本）：ABI 同档 → 不记 node-major（注释：ABI 已含主档语义）
    const s = SELF();
    const minor = process.versions.node.split(".");
    stamp({ ...s, CCR_BUILD_NODE_VERSION: `${minor[0]}.${minor[1]}.${Number(minor[2]) + 1}` });
    const m1 = await fresh();
    ok(m1.buildRuntimeMatch().match === "ok" && !m1.buildRuntimeMatch().mismatchKeys.includes("node-major"), "F1 次版本差异不记 node-major");
    // 主版本差异＋ABI 钉同值＋次/补丁版本与运行时全同（合成形态：隔离 node-major 单键，
    // 且把「比较位＝主版本」钉死——split 比较位漂移（[0]→[1]）时此断言红）
    stamp({ ...s, CCR_BUILD_NODE_VERSION: `99.${minor[1]}.${minor[2]}` });
    const m2 = await fresh();
    const r2 = m2.buildRuntimeMatch();
    ok(r2.mismatchKeys.length === 1 && r2.mismatchKeys[0] === "node-major", "F2 主版本差异记 node-major（合成：ABI 钉同值隔离单键）", JSON.stringify(r2.mismatchKeys));
  }

  // ---------- §G 烙印闭包语义 ----------
  section("\nG import 期定形：事后改 env 不影响已载实例");
  {
    stamp(SELF());
    const m = await fresh();
    ok(m.buildRuntimeMatch().match === "ok", "G1 载入时烙印一致（前提）");
    stamp({ CCR_BUILD_PLATFORM: "ci-probe-mismatch-platform" }); // import 后改 env
    ok(m.buildRuntimeMatch().match === "ok", "G2 已载实例无视事后 env 改动（define 编译期常量语义）");
    const m2 = await fresh(); // 新实例读新 env
    ok(m2.buildRuntimeMatch().match === "mismatch", "G3 新实例按新 env 重定形（?q= 隔离面）");
  }

  // ---------- §H 三键全错配 ----------
  section("\nH 三键全错配：键序 node-major→abi→platform");
  {
    stamp({
      CCR_BUILD_NODE_VERSION: "99.0.0",
      CCR_BUILD_NODE_ABI: String(Number(process.versions.modules) === 127 ? 115 : 127),
      CCR_BUILD_PLATFORM: "ci-probe-mismatch-platform",
    });
    const m = await fresh();
    const r = m.buildRuntimeMatch();
    ok(r.match === "mismatch" && JSON.stringify(r.mismatchKeys) === JSON.stringify(["node-major", "abi", "platform"]), "H1 三键全错配全检出且保序", JSON.stringify(r.mismatchKeys));
  }
} finally {
  clean();
}

console.log(`\ntest-build-info: ${pass} pass, ${fail} fail`);
process.exitCode = fail ? 1 : 0;
