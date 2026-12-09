#!/usr/bin/env node
// relay/scripts/ci-run-shard.mjs — P1① shard 腿执行器（ci-speed-audit 2026-12-09 方案①）。
//
// 用法：node relay/scripts/ci-run-shard.mjs shard:03
//
// 行为：从 ci.json + ci-durations.json 经 ci-shards.mjs 复算分片映射（与 matrix-guard
// 生成矩阵同一纯函数，同一 commit 必同映射），取出该 shard 的键集，**串行**逐键
// `npm run <key>`（测试可能绑端口/共享资源，腿内不并行）。
//
// 分片不吞红：
//   - 每键前后打人类可读横幅＋机器可读计时行 `SHARD_KEY <key> ok|FAIL <sec>s`
//    （fetch-ci-durations.mjs 靠该行刷新耗时表）；
//   - 单键失败**不中断**本腿（继续跑完，一次看全红键，省 fix-retry 循环）；
//   - 腿尾聚合：有红键 → `::error` 注解（PR checks 注解面直接点名红键）＋
//     GITHUB_STEP_SUMMARY 逐键表 ＋ exit 1（腿红）。

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CI_JSON_PATH, computeShards, loadDurations } from "./ci-shards.mjs";

const RELAY_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const shardId = process.argv[2];
if (!shardId || !/^shard:\d{2,}$/.test(shardId)) {
  console.error("用法: node relay/scripts/ci-run-shard.mjs shard:NN（如 shard:03）");
  process.exit(2);
}

const ci = JSON.parse(fs.readFileSync(CI_JSON_PATH, "utf8"));
const plan = computeShards(ci.matrix, loadDurations());
const shard = plan.shards.find((s) => s.id === shardId);
if (!shard) {
  console.error(`ERR: ${shardId} 不在当前分片方案（快道 ${plan.shards.length} 条：${plan.shards.map((s) => s.id).join(" ")}）`);
  console.error("     分片映射由 relay/scripts/ci-shards.mjs 从 ci.json+ci-durations.json 复算——改键集/耗时表后 shard 编号会重排");
  process.exit(2);
}

// 键名进 shell 的硬化白名单（npm script 名本就限此字符域；防 ci.json 被塞元字符注入）
const KEY_RE = /^[A-Za-z0-9_:.@-]+$/;

const results = [];
for (const key of shard.keys) {
  if (!KEY_RE.test(key)) {
    console.error(`ERR: 键名含白名单外字符，拒绝执行: ${key}`);
    process.exit(2);
  }
  console.log(`\n=== [${shardId}] ${key} ===`);
  const t0 = Date.now();
  const r = spawnSync("npm", ["run", key], { cwd: RELAY_DIR, stdio: "inherit", shell: true });
  const secs = (Date.now() - t0) / 1000;
  const ok = r.status === 0;
  console.log(`SHARD_KEY ${key} ${ok ? "ok" : "FAIL"} ${secs.toFixed(2)}s`);
  results.push({ key, ok, secs, status: r.status });
}

// ---------- 腿尾聚合：summary 表 ＋ 失败注解 ＋ 退出码 ----------

const totalS = results.reduce((s, r) => s + r.secs, 0);
const fails = results.filter((r) => !r.ok);

if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = results.map((r) => `| ${r.ok ? "✅" : "❌"} | \`${r.key}\` | ${r.secs.toFixed(2)}s${r.ok ? "" : ` (exit ${r.status})`} |`).join("\n");
  fs.appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `\n### ${shardId} — ${results.length} 键，${totalS.toFixed(1)}s\n\n| 结果 | 键 | 耗时 |\n|---|---|---|\n${rows}\n`,
    "utf8",
  );
}

if (fails.length) {
  console.error(`::error title=${shardId}-failed-keys::失败 ${fails.length}/${results.length} 键: ${fails.map((f) => f.key).join(", ")}`);
  console.error(`\n[${shardId}] FAIL ${fails.length}/${results.length}: ${fails.map((f) => `${f.key} (exit ${f.status})`).join(", ")}`);
  process.exit(1);
}
console.log(`\n[${shardId}] 全部 ${results.length} 键 PASS（测试合计 ${totalS.toFixed(1)}s）`);
