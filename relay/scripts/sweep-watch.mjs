#!/usr/bin/env node
// watch 层本地闸 runner（DEV-53，2026-11-28）：跑 relay/tests/ci.json 的 watch 键，
// 任一红（非零退出/超时）exit 1——「CI 红=必有人管」在矩阵外的运行腿。
// DEV-252（2026-12-07）：顺序执行改分片并行（全量墙钟 825s→~250s 档，8 核机 4 片）。
//
// 用法（relay 目录）：
//   npm run sweep:watch                     # 全量，缺省 4 片并行（互斥组自动同片串行）
//   npm run sweep:watch -- --shards 1       # 顺序等价档（新池机制、并发 1——对照/调试）
//   npm run sweep:watch -- --shards 8       # 调并发片数
//   npm run sweep:watch -- --filter board   # 只跑键名含 board 的子集（调试用；顺序路径，零并行）
//   npm run sweep:watch -- --timeout 300    # 调逐键超时（秒）
//
// 新 worktree 起跑前：relay 与 cloud-bridge **双 npm ci**——只装 relay 依赖必红
//（t1a-relay-tenant 前车之鉴：watch 键含进程内 import cloud-bridge 源码的件，
// tsx 从 cloud-bridge 向上解析 ws；CI relay.yml 同款双装，DEV-238 审查 P4-1）。
//
// 并行安全前提（DEV-252 实勘，107 键全量过扫）：
//  - 端口：watch 层 16 键有绑定面＝14 键钉 15 个互异固定口（唯一同口对＝8796：
//    xmsg-e2e 桥腿 ∥ r1c-notify probeCfg startServer）＋2 键 listen(0) OS 派生口
//    ＋xmsg-e2e 另抽 3 个随机带子机口（18000-19999 带内唯一抽口键）——同口对入
//    CONFLICT_GROUPS 同片串行；
//  - tmux：真用者两键（approve-card／inject-revive）会话名互异（ccdeck-appr-* vs
//    winject-cycle），tmux server 自串行化并发命令，无跨键撞名；
//  - LAN 组播：watch 层零真绑定（mdns 只随 spawn 真 relay 的 src/index.ts 启动，
//    watch 键不走该路径；lan-boot 属 matrix 层）；
//  - 文件面：真 HOME/固定临时路径写者互异（详见 CONFLICT_GROUPS 注），
//    其余键各自 mkdtemp 沙盒；env 经 spawn 逐子进程拷贝，无跨进程竞态。
//  未证面（保守串行，不擅自改判）：真 CLI 四键共享机器登录态（~/.claude 凭据/
//  config），CLI 内部并发锁行为未证——同片串行留裁，见 CONFLICT_GROUPS。
//
// 输出：逐键 PASS/FAIL（FAIL 附尾部日志 40 行）＋汇总表；Ctrl-C 语义＝在跑键全组击杀、
// 汇总仍打印（SIGINT handler 真实现——DEV-42 P3 补）；第二次 Ctrl-C 不再拦截。
// --filter 路径保留 DEV-53 原顺序执行语义零变化（单进程逐键，无池）。

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// EPIPE 守卫（审查 P2-1）：输出消费者半途消失（| head/断连）时裸写 stdout 会崩主进程，
// 并行模式下一崩即弃养其余片的在跑子进程组——吞 pipe 错让收尾击杀链路完整走完。
// （顺序版同样会崩，属既有类；并行只是放大半径，此守卫一并关掉。）
process.stdout?.on?.("error", (e) => { if (e.code !== "EPIPE") throw e; });
process.stderr?.on?.("error", (e) => { if (e.code !== "EPIPE") throw e; });

const RELAY_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CI_JSON = path.join(RELAY_DIR, "tests", "ci.json");

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i !== -1 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const FILTER = flag("--filter", null);
const TIMEOUT_SEC = Number(flag("--timeout", 900));
const SHARDS_REQ = Number(flag("--shards", 4));
const TAIL_LINES = 40;

if (!Number.isInteger(SHARDS_REQ) || SHARDS_REQ < 1) {
  console.error(`ERR: --shards 须为正整数（收到 ${flag("--shards", "?")}）`);
  process.exit(1);
}

// 互斥组：组内键钉进同一片（片内顺序执行，永不并行）。入组依据（DEV-252 实勘，
// 证据 file:line 见回执）——组外键资源面互异，跨片并行安全。
const CONFLICT_GROUPS = [
  {
    why: "8796 同口双绑定（xmsg-e2e BRIDGE_PORT startCloudServer ∥ r1c-notify probeCfg startServer，端口台账 8796 行漏载 r1c——回执新发现）",
    keys: ["test:xmsg-e2e", "test:r1c-notify"],
  },
  {
    why: "真 CLI 回合共享机器登录态（ws/sessions/273-askuser-e2e/worker-plugins-e2e 拉真 claude，~/.claude 凭据与 config 并发锁行为未证——保守串行，回执留裁）",
    keys: ["test:ws", "test:sessions", "test:273-askuser-e2e", "test:worker-plugins-e2e"],
  },
];

const ci = JSON.parse(fs.readFileSync(CI_JSON, "utf8"));
const watchKeys = Object.keys(ci.watch || {});
if (watchKeys.length === 0) {
  console.error("ERR: ci.json watch 层为空——无可扫键（若 watch 已清空请同步退役本 runner 调用面）");
  process.exit(1);
}
const keys = FILTER ? watchKeys.filter((k) => k.includes(FILTER)) : watchKeys;
if (keys.length === 0) {
  console.error(`ERR: --filter "${FILTER}" 未命中任何 watch 键`);
  process.exit(1);
}

// runKey：单键子进程（detached+进程组击杀：超时杀 npm 外壳会留 tsx 孙进程成孤儿
// （继续占端口/改沙盒）——负 pid 一锅端整组）。pool 传入 state（live 登记表＋中断旗），
// SIGINT 由池层统一处置；filter 顺序路径不传 state，沿用逐键自装 SIGINT（原语义）。
function runKey(key, state) {
  return new Promise((resolve) => {
    const child = spawn("npm", ["run", "--silent", key], { cwd: RELAY_DIR, env: process.env, detached: true });
    let out = "";
    const t0 = Date.now();
    let timedOut = false;
    let interrupted = false; // 本键被 SIGINT 击杀（自装 handler 或池层父击杀）→ 按「中断」结算
    const killGroup = () => {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* 组已退出 */ }
      try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, TIMEOUT_SEC * 1000);
    const detach = () => {
      clearTimeout(timer);
      if (state) {
        const i = state.live.indexOf(sigintKill);
        if (i !== -1) state.live.splice(i, 1);
      } else {
        process.removeListener("SIGINT", onInt);
      }
    };
    // 池层父击杀包装：登记进 state.live，父 SIGINT handler 逐个调——被打即记中断旗
    const sigintKill = () => { interrupted = true; killGroup(); };
    // Ctrl-C（SIGINT）：池模式下父层 handler 已在位（runKey 不再自装，listenerCount 守卫
    // 兜底），击杀全部在跑组并按「中断」结算（汇总仍打印）；第二次 Ctrl-C = 真退出。
    const onInt = () => {
      if (interrupted) { process.removeListener("SIGINT", onInt); return; }
      sigintKill();
    };
    if (!state && !process.listenerCount("SIGINT")) process.on("SIGINT", onInt);
    if (state) state.live.push(sigintKill);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    child.on("error", (e) => {
      detach();
      resolve({ key, code: -1, ms: Date.now() - t0, out: String(e), timedOut, interrupted, shard: state?.shardOf(key) }); // timedOut 就近取值（审查 P2-6）：error 与超时击杀竞速时不误标 exit=-1
    });
    child.on("close", (code) => {
      detach();
      resolve({ key, code: code ?? -1, ms: Date.now() - t0, out, timedOut, interrupted, shard: state?.shardOf(key) });
    });
  });
}

function printResult(r, shardTag) {
  const secs = (r.ms / 1000).toFixed(1);
  const tag = shardTag === undefined ? "" : `[片${shardTag}] `;
  if (r.code === 0) console.log(`▶ ${tag}${r.key} ... PASS (${secs}s)`);
  else {
    const why = r.interrupted ? "Ctrl-C 中断" : r.timedOut ? `TIMEOUT >${TIMEOUT_SEC}s` : `exit=${r.code}`;
    console.log(`▶ ${tag}${r.key} ... FAIL (${why}, ${secs}s)`);
    const tail = r.out.trimEnd().split("\n").slice(-TAIL_LINES);
    if (tail.length) console.log(tail.map((l) => `    ${l}`).join("\n"));
  }
}

// ---------- --filter 顺序路径（DEV-53 原语义，零变化） ----------
if (FILTER) {
  console.log(`watch sweep：${keys.length}/${watchKeys.length} 键，逐键超时 ${TIMEOUT_SEC}s，顺序执行（--filter）\n`);
  const results = [];
  let interrupted = false;
  for (const key of keys) {
    if (interrupted) { console.log(`▷ ${key} ... 跳过（Ctrl-C 中断）`); continue; } // 中断后不再起键，汇总仍打印
    process.stdout.write(`▶ ${key} ... `);
    const r = await runKey(key, null);
    results.push(r);
    if (r.interrupted) interrupted = true;
    const secs = (r.ms / 1000).toFixed(1);
    if (r.code === 0) console.log(`PASS (${secs}s)`);
    else {
      const why = r.interrupted ? "Ctrl-C 中断" : r.timedOut ? `TIMEOUT >${TIMEOUT_SEC}s` : `exit=${r.code}`;
      console.log(`FAIL (${why}, ${secs}s)`);
      const tail = r.out.trimEnd().split("\n").slice(-TAIL_LINES);
      if (tail.length) console.log(tail.map((l) => `    ${l}`).join("\n"));
    }
  }
  const failed = results.filter((r) => r.code !== 0);
  console.log(`\n==== watch sweep 汇总：${results.length - failed.length}/${results.length} PASS，${failed.length} FAIL${interrupted ? "（Ctrl-C 中断——未跑键已跳过）" : ""} ====\n`);
  if (failed.length || interrupted) {
    for (const f of failed) console.log(`  FAIL ${f.key} (${f.interrupted ? "interrupted" : f.timedOut ? "timeout" : "exit=" + f.code})`);
    process.exit(1);
  }
  process.exit(0);
}

// ---------- 分片并行路径（DEV-252） ----------
// 分片：互斥组原子入片（组内键同片＝片内顺序执行，永不并行），自由键贪心均衡
// （按键数最少片落位，平手取低号——确定性分配，同键集同片型可复现）。
function assignShards(allKeys, shardCount) {
  const shards = Array.from({ length: shardCount }, () => []);
  const least = () => {
    let best = 0;
    for (let i = 1; i < shards.length; i++) if (shards[i].length < shards[best].length) best = i;
    return best;
  };
  const grouped = new Set();
  for (const grp of CONFLICT_GROUPS) {
    const present = grp.keys.filter((k) => allKeys.includes(k) && !grouped.has(k)); // 重复入组键去重（审查 P2-2）：未来组表编辑重叠时防同键双跑
    if (present.length < 2) continue; // 单键不成约束（filter 后常见）
    const s = least();
    shards[s].push(...present);
    for (const k of present) grouped.add(k);
  }
  for (const k of allKeys) {
    if (grouped.has(k)) continue;
    shards[least()].push(k);
  }
  return shards.filter((sh) => sh.length > 0);
}

const shardArrays = assignShards(keys, Math.min(SHARDS_REQ, keys.length));
const shardOf = (key) => shardArrays.findIndex((sh) => sh.includes(key));
const state = { interrupted: false, live: [], shardOf };
const t0All = Date.now();

console.log(
  `watch sweep：${keys.length}/${watchKeys.length} 键，逐键超时 ${TIMEOUT_SEC}s，并行 ${shardArrays.length} 片（${shardArrays.map((s) => s.length).join("/")} 键）`,
);
const activeGroups = CONFLICT_GROUPS.filter((g) => g.keys.filter((k) => keys.includes(k)).length >= 2);
for (const g of activeGroups) console.log(`  互斥组同片串行：${g.keys.filter((k) => keys.includes(k)).join("＋")}（${g.why}）`);
console.log("");

// Ctrl-C（池模式父层唯一 handler）：第一击＝击杀全部在跑键进程组、置中断旗、
// 各片不再起新键、汇总仍打印；第二击＝移除自身（下一信号默认终止，兜底死循环）。
let intSeen = false;
const onIntPool = () => {
  if (intSeen) { process.removeListener("SIGINT", onIntPool); return; }
  intSeen = true;
  state.interrupted = true;
  for (const kill of [...state.live]) kill();
};
process.on("SIGINT", onIntPool);

const results = [];
const skipped = [];
await Promise.all(
  shardArrays.map(async (queue, shardId) => {
    for (const key of queue) {
      if (state.interrupted) { skipped.push(key); continue; } // 中断后不再起键，汇总仍打印
      const r = await runKey(key, state);
      results.push(r);
      printResult(r, shardId);
    }
  }),
);

// 汇总按 ci.json 原键序（并行完成序只影响直播行，汇总行序稳定可比对）
results.sort((a, b) => keys.indexOf(a.key) - keys.indexOf(b.key));
const failed = results.filter((r) => r.code !== 0);
const wall = ((Date.now() - t0All) / 1000).toFixed(1);
console.log(
  `\n==== watch sweep 汇总：${results.length - failed.length}/${results.length} PASS，${failed.length} FAIL（并行 ${shardArrays.length} 片，墙钟 ${wall}s${state.interrupted ? "；Ctrl-C 中断——未跑键已跳过" : ""}）====\n`,
);
if (skipped.length) for (const k of skipped) console.log(`  SKIP ${k}（Ctrl-C 中断）`);
if (failed.length || state.interrupted) {
  for (const f of failed) console.log(`  FAIL ${f.key} (片${f.shard}, ${f.interrupted ? "interrupted" : f.timedOut ? "timeout" : "exit=" + f.code})`);
  process.exit(1);
}
process.exit(0);
