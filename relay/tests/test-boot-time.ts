// boot-time 专项（覆盖补强件·coverage 批三）：#45 W-BOOTFAST boot 计时打点首次单测——
// 此前全测试面零导入（coverage-gap-2026-12-09 §2 真零行；test-dev39 E1 仅静态锚
// index.ts 的 bootMark import 行，模块行为零执行）。该文件是冷启动回归对账的取证
// 基建（1104 用户点名）：mark 累计分段＋bootDone 单行汇总（「不取证不优化」）＋
// CCR_BOOT_TIME=0 关闭。模块级 t0/marks/enabled 均在 import 期定形 → ?q= 查询串
// 取独立模块实例做场景隔离（test-boot-env 同款范式）。
// 覆盖面：
//   §A 缺省开：mark 累计→bootDone 单行汇总（段序＝打点序，tail 段殿后），返回总耗时。
//   §B CCR_BOOT_TIME=0：mark 零动作＋bootDone 零输出（仍返回总耗时——关的是输出/记账）。
//   §C 非零串显式开（="1"）：同缺省开（仅 "0" 关）。
//   §D 零打点：仅 tail 段。
//   §E 同毫秒打点去重（m.at > prev 守卫）：同 ms 的第二 mark 不出段。
//   §F bootElapsed 单调性（模块锚 t0＝import 时刻）。
// 沙盒：零文件零口零网络；env 存取还原。直跑：cd relay && npx tsx tests/test-boot-time.ts
let pass = 0, fail = 0;
function ok(cond: boolean, name: string, extra = ""): void {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra ? "｜" + extra : ""}`); }
}
function section(s: string): void { console.log(s); }

// console 捕获缝（bootDone 的输出既是分支证据也防噪，test-boot-env 同款）
function capture<T>(fn: () => T | Promise<T>): { result: T; logs: string[] } | Promise<{ result: T; logs: string[] }> {
  const logs: string[] = [];
  const ol = console.log;
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };
  const restore = () => { console.log = ol; };
  try {
    const out = fn();
    if (out instanceof Promise) return out.then((r) => { restore(); return { result: r, logs }; }, (e) => { restore(); throw e; });
    restore();
    return { result: out, logs };
  } catch (e) { restore(); throw e; }
}

let q = 0;
const freshEnabled = () => { delete process.env.CCR_BOOT_TIME; return import("../src/boot-time.js?e" + ++q); };
const freshDisabled = () => { process.env.CCR_BOOT_TIME = "0"; return import("../src/boot-time.js?d" + ++q); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NUM = (s: string) => Number(s.replace("ms", ""));

try {
  // ---------- §A 缺省开：mark→bootDone 汇总 ----------
  section("\nA 缺省开：分段汇总单行");
  {
    const m = await freshEnabled();
    await sleep(2); // t0＝import 时刻：隔 2ms 首笔 mark 才稳过 m.at > t0 守卫（同 ms 粒度竞态）
    m.bootMark("scan");
    await sleep(3);
    m.bootMark("ready");
    const { result: total, logs } = await capture(() => m.bootDone());
    ok(logs.length === 1 && logs[0].includes("[boot-time]"), "A1 bootDone 恰一行 [boot-time] 汇总", logs.join(" / "));
    const line = logs[0] ?? "";
    ok(/总 \d+ms｜/.test(line), "A2 「总 Nms｜」头在位", line);
    ok(/scan=\d+ms/.test(line) && /ready=\d+ms/.test(line), "A3 两段标签按打点序在位", line);
    ok(line.indexOf("scan=") < line.indexOf("ready=") && line.indexOf("ready=") < line.indexOf("tail="), "A4 段序＝打点序、tail 殿后", line);
    ok(NUM((line.match(/scan=(\d+)ms/) ?? [])[1] ?? "0") >= 0 && typeof total === "number" && total > 0, "A5 返回总耗时（正数）");
    const segs = [...line.matchAll(/(\w+)=(\d+)ms/g)].map((x) => NUM(x[2]));
    ok(segs.every((n) => n >= 0) && segs.length === 3, "A6 段值全非负（scan/ready/tail 三段）", line);
  }

  // ---------- §B CCR_BOOT_TIME=0 关 ----------
  section("\nB CCR_BOOT_TIME=0：mark 零动作＋零输出");
  {
    const m = await freshDisabled();
    await sleep(2); // 保证 total ≥ 2ms（同 ms 竞态——关闭态计时仍在走）
    m.bootMark("should-not-record");
    const { result: total, logs } = await capture(() => m.bootDone());
    ok(logs.length === 0, "B1 关闭态 bootDone 零输出（静默）", logs.join(" / "));
    ok(typeof total === "number" && total > 0, "B2 仍返回总耗时（计时不停，只关记账/输出）");
    ok(!logs.some((l) => l.includes("should-not-record")), "B3 关闭态 mark 不入段（零记账）");
  }

  // ---------- §C 显式非零串 ----------
  section("\nC CCR_BOOT_TIME=1：显式开（仅 \"0\" 关）");
  {
    process.env.CCR_BOOT_TIME = "1";
    const m = await import("../src/boot-time.js?c" + ++q);
    await sleep(2);
    m.bootMark("c1");
    const { logs } = await capture(() => m.bootDone());
    ok(logs.length === 1 && logs[0].includes("c1="), "C1 非零串＝开（关闭仅认 \"0\"）", logs.join(" / "));
  }

  // ---------- §D 零打点 ----------
  section("\nD 零打点：仅 tail 段");
  {
    const m = await freshEnabled();
    const { logs } = await capture(() => m.bootDone());
    const line = logs[0] ?? "";
    ok(logs.length === 1 && /tail=\d+ms/.test(line) && !/=ms/.test(line.replace(/tail=\d+ms/, "")), "D1 无 mark 时仅 tail 段（无空段/无 NaN）", line);
  }

  // ---------- §E 同毫秒打点去重 ----------
  section("\nE 同毫秒守卫（m.at > prev）：同 ms 第二 mark 不出段");
  {
    let line = "", achieved = false;
    for (let i = 0; i < 300 && !achieved; i++) {
      const m = await freshEnabled();
      await sleep(2); // 先与 t0 错开（x 段必须在）；x/y 同 ms 是本断言的构造目标
      const t = Date.now();
      m.bootMark("x");
      m.bootMark("y");
      if (Date.now() === t) { // 两 mark 确落同一毫秒：y 段必须被 m.at > prev 守卫吞掉
        const { logs } = await capture(() => m.bootDone());
        line = logs[0] ?? "";
        achieved = true;
        ok(line.includes("x=") && !line.includes("y="), "E1 同 ms 打点只出首段（零宽段不进汇总）", line);
        ok(/tail=\d+ms/.test(line), "E2 tail 段仍完整（last mark 后到 done 的真耗时）", line);
      }
    }
    if (!achieved) ok(false, "E1 300 试未取得同 ms 对（本机时钟粒度过细——理论不可达）");
  }

  // ---------- §F bootElapsed ----------
  section("\nF bootElapsed：模块锚 t0＝import 时刻");
  {
    const m = await freshEnabled();
    const t1 = m.bootElapsed();
    ok(t1 >= 0, "F1 import 后 elapsed 非负");
    await sleep(25);
    const t2 = m.bootElapsed();
    ok(t2 - t1 >= 20, "F2 墙钟推进可见（≥20ms 实测差）", `${t1}→${t2}`);
    const t3 = m.bootElapsed();
    ok(t3 <= process.uptime() * 1000, "F3 t0 锚在进程启动后（elapsed ≤ 进程 uptime）", `${t3} vs ${process.uptime() * 1000}`);
  }
} finally {
  delete process.env.CCR_BOOT_TIME;
}

console.log(`\ntest-boot-time: ${pass} pass, ${fail} fail`);
process.exitCode = fail ? 1 : 0;
