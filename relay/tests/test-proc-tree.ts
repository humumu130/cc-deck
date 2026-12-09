// proc-tree 专项（覆盖补强件·coverage 批）：#7 SDK 会话流看门狗的进程树工具
// 首次行为测试——此前全仓零覆盖（session-manager.ts:14442 测试缝注入替身，真实
// 实现在整个测试面从未执行；agent-codex/agent-jsonl 的 killTree 同源未测）。
// 覆盖面：
//   §A parseCpuTimeMs 四形态矩阵（macOS M:SS.cc / H:MM:SS.cc、Linux HH:MM:SS /
//      DD-HH:MM:SS）＋空串/垃圾容错——看门狗僵死判定的数据源，解析错＝误杀/漏判。
//   §B descendantsOf/treeCpuMs 合成快照（链/旁支/环安全/pid 缺席按 0）。
//   §C snapshotTree 真机冒烟（ps/PowerShell 两路解析出口，自 pid 必在表）。
//   §D killTree 真进程树（parent→child 双进程，SIGTERM→死透；win32 走 taskkill /T /F）
//      ＋已死树 gone 语义（#418 修后锁正确行为：posix 区分 gone/killed＋零信号发送；
//      win32 分支无回探恒 killed＝平台契约不翻）。
// 沙盒：mkdtemp 临时脚本件，无口绑定、无 CLI 依赖；直跑 npx tsx tests/test-proc-tree.ts
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCpuTimeMs, descendantsOf, treeCpuMs, snapshotTree, killTree, type ProcSnapshot } from "../src/proc-tree.js";

let pass = 0, fail = 0;
function ok(cond: boolean, name: string, extra = ""): void {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra ? "｜" + extra : ""}`); }
}
function section(s: string): void { console.log(s); }
const WIN = process.platform === "win32";

// ---------- §A parseCpuTimeMs 纯函数矩阵 ----------
section("\nA parseCpuTimeMs：ps time 四形态＋容错");
{
  ok(parseCpuTimeMs("") === 0, "空串 → 0");
  ok(parseCpuTimeMs("   ") === 0, "空白 → 0");
  ok(parseCpuTimeMs("9:13.63") === 553_630, "macOS M:SS.cc「9:13.63」→ 553630ms", `实际 ${parseCpuTimeMs("9:13.63")}`);
  ok(parseCpuTimeMs("1:02:03.44") === 3_723_440, "macOS H:MM:SS.cc「1:02:03.44」→ 3723440ms", `实际 ${parseCpuTimeMs("1:02:03.44")}`);
  ok(parseCpuTimeMs("00:00:01") === 1_000, "Linux HH:MM:SS「00:00:01」→ 1000ms");
  ok(parseCpuTimeMs("1-02:03:04") === 93_784_000, "Linux DD-HH:MM:SS「1-02:03:04」→ 93784000ms", `实际 ${parseCpuTimeMs("1-02:03:04")}`);
  ok(parseCpuTimeMs("0:00.10") === 100, "厘秒「0:00.10」→ 100ms");
  ok(parseCpuTimeMs("12") === 12_000, "无冒号裸秒「12」→ 12000ms（段不足高位缺省 0）");
  ok(parseCpuTimeMs("abc") === 0, "垃圾「abc」→ 0（非数字段归零不 NaN）");
  ok(parseCpuTimeMs("1:x2:03") === 3_723_000, "混合脏段「1:x2:03」→ 脏段按 0（1h0m3s）", `实际 ${parseCpuTimeMs("1:x2:03")}`);
}

// ---------- §B descendantsOf / treeCpuMs 合成快照 ----------
section("\nB descendantsOf/treeCpuMs：链/旁支/环安全/缺席按 0");
{
  // 1→2→3 链＋2→4 旁支＋9 无关；cpuMs 各 100/200/300/400/900
  const snap = new Map<number, ProcSnapshot>([
    [1, { ppid: 0, cpuMs: 100 }],
    [2, { ppid: 1, cpuMs: 200 }],
    [3, { ppid: 2, cpuMs: 300 }],
    [4, { ppid: 2, cpuMs: 400 }],
    [9, { ppid: 0, cpuMs: 900 }],
  ]);
  const d = descendantsOf(snap, 1);
  ok(d.size === 4 && d.has(1) && d.has(2) && d.has(3) && d.has(4), "descendantsOf(1)＝{1,2,3,4}（链＋旁支）", [...d].join(","));
  ok(!d.has(9), "无关 9 不入树");
  ok(treeCpuMs(snap, 1) === 1_000, "treeCpuMs(1)＝100+200+300+400＝1000", `实际 ${treeCpuMs(snap, 1)}`);
  ok(treeCpuMs(snap, 9) === 900, "treeCpuMs(9)＝单点 900");
  // root 不在快照（进程已消失）：集合含 root 但求和按 0，只计可见后代
  const snapOrphan = new Map<number, ProcSnapshot>([[5, { ppid: 99, cpuMs: 250 }]]);
  ok(treeCpuMs(snapOrphan, 99) === 250, "root 缺席快照：后代可见仍计（250），root 自身按 0", `实际 ${treeCpuMs(snapOrphan, 99)}`);
  ok(treeCpuMs(new Map(), 42) === 0, "空快照 → 0");
  // 环安全：5↔6 互为 ppid 的脏数据（真实 ps 不出，防回归 O(n) 守卫）
  const cyclic = new Map<number, ProcSnapshot>([
    [5, { ppid: 6, cpuMs: 1 }],
    [6, { ppid: 5, cpuMs: 1 }],
    [7, { ppid: 0, cpuMs: 1 }],
  ]);
  ok(descendantsOf(cyclic, 5).size === 2, "环 5↔6 有界遍历（不挂死）");
  ok(descendantsOf(cyclic, 7).size === 1, "环外 root 不受牵连");
}

// ---------- §C snapshotTree 真机冒烟 ----------
section("\nC snapshotTree：真机进程表（ps / PowerShell）");
{
  const snap = await snapshotTree();
  ok(snap.size > 0, `快照非空（${snap.size} 进程）`);
  const self = snap.get(process.pid);
  ok(!!self, "自身 pid 在快照（ps/PowerShell 解析出口活）");
  if (self) {
    ok(typeof self.ppid === "number" && self.ppid >= 0, `ppid 数值合法（${self.ppid}）`);
    ok(typeof self.cpuMs === "number" && self.cpuMs >= 0 && Number.isFinite(self.cpuMs), `cpuMs 非负有限（${self.cpuMs}ms）`);
  }
  ok(descendantsOf(snap, process.pid).has(process.pid), "真机表上 descendantsOf 自包含");
}

// ---------- §D killTree 真进程树 ----------
section("\nD killTree：真树击杀（SIGTERM/taskkill）＋gone 语义");
const T = mkdtempSync(join(tmpdir(), "ccr-proctree-"));
try {
  // 双层树：parent.mjs 起 child.mjs；两进程 setInterval 保活，parent 上报双 pid
  writeFileSync(join(T, "child.mjs"), "setInterval(() => {}, 1 << 30);\n");
  writeFileSync(
    join(T, "parent.mjs"),
    [
      'import { spawn } from "node:child_process";',
      'import { fileURLToPath } from "node:url";',
      'import { join, dirname } from "node:path";',
      'const dir = dirname(fileURLToPath(import.meta.url));',
      'const c = spawn(process.execPath, [join(dir, "child.mjs")], { stdio: ["ignore", "inherit", "inherit"] });',
      'console.log(JSON.stringify({ parent: process.pid, child: c.pid }));',
      "setInterval(() => {}, 1 << 30);",
    ].join("\n"),
  );
  const parent = spawn(process.execPath, [join(T, "parent.mjs")], { stdio: ["ignore", "pipe", "inherit"] });
  const pids = await new Promise<{ parent: number; child: number } | null>((resolve) => {
    let buf = "";
    const timer = setTimeout(() => resolve(null), 15_000);
    parent.stdout!.on("data", (d: Buffer) => {
      buf += d.toString();
      const m = /\{[^}]*\}/.exec(buf);
      if (m) {
        clearTimeout(timer);
        try { resolve(JSON.parse(m[0])); } catch { resolve(null); }
      }
    });
    parent.on("exit", () => { clearTimeout(timer); resolve(null); });
  });
  ok(!!pids, "树起活：parent 上报双 pid", pids ? "" : "15s 未收到 pid 行");
  if (pids) {
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    ok(alive(pids.parent) && alive(pids.child), "击杀前双进程在活");
    const ret = await killTree(pids.parent);
    ok(ret === "killed", `killTree 返回 killed（实际 ${ret}）`);
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && (alive(pids.parent) || alive(pids.child))) {
      await new Promise((r) => setTimeout(r, 150));
    }
    ok(!alive(pids.parent), "parent 死透");
    ok(!alive(pids.child), "child 随树死透（树杀不漏孤儿）");
    // 防漏兜底：断言红（树杀回归）时也不让测试自身泄漏进程——孤儿会占住 stdout
    // 管道写端，套件管道面（| grep/tail）将永等 EOF 挂死；此处best-effort 收尸。
    for (const p of [pids.parent, pids.child]) {
      if (alive(p)) { try { process.kill(p, "SIGKILL"); } catch {} }
    }
  }
  // 已死 pid（真死进程收尸后的空号——不用 -1：posix kill(-1,·) 是进程组广播语义，
  // root 下＝自爆，非合法 pid 入参域）。#418 修后锁正确行为：posix 已死树（root 死
  // 且无活后代）报 gone 且零真实信号发送（探活 sig 0 不算；修前红＝误报 killed 且
  // 对空号盲发 SIGTERM——coverage-gap-2026-12-09 §4 bug1 原记档形态）；win32 分支
  // 无回探（taskkill 盲发恒 killed，平台契约不翻）。
  {
    const dead = spawn(process.execPath, ["-e", "process.exit(0)"]);
    const deadPid = dead.pid!;
    await new Promise<void>((r) => dead.once("exit", () => r()));
    // 零信号计数：临时包 process.kill 计真实信号面（sig 0 探活除外），finally 必还原
    const origKill = process.kill;
    let realSignals = 0;
    process.kill = ((pid: number, sig?: string | number) => {
      if (sig !== 0) realSignals++;
      return origKill(pid, sig as string | number);
    }) as typeof process.kill;
    let ghost: "killed" | "gone";
    try {
      ghost = await killTree(deadPid);
    } finally {
      process.kill = origKill;
    }
    if (WIN) {
      ok(ghost === "killed", `已死 pid win32 平台契约 killed（taskkill 盲发无回探）（实际 ${ghost}）`);
    } else {
      ok(ghost === "gone", `已死树报 gone（#418：本来就没≠被我杀）（实际 ${ghost}）`);
      ok(realSignals === 0, `gone 判定零真实信号发送（SIGTERM/SIGKILL 未发）（实际 ${realSignals}）`);
    }
  }
} finally {
  try { rmSync(T, { recursive: true, force: true }); } catch {}
}

console.log(`\n${fileURLToPath(import.meta.url).split(/[\\/]/).pop()}: ${pass} pass, ${fail} fail`);
process.exitCode = fail ? 1 : 0;
