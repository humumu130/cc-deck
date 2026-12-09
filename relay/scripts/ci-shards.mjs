#!/usr/bin/env node
// relay/scripts/ci-shards.mjs — P1① 快车道分片核心（ci-speed-audit 2026-12-09 方案①落地）。
//
// 职责：把 relay/tests/ci.json 的 matrix 键集切成 CI 调度层的两类腿——
//   - 慢道：中位 test step 耗时 >SLOW_THRESHOLD_S（或未入耗时表的键，保守），保持单腿
//     `npm run <key>`，腿名即键名（失败定位粒度不变）；
//   - 快道：≤阈值的键按 ci.json 出现序连续切成 N 条 shard 腿（腿内由
//     relay/scripts/ci-run-shard.mjs 串行逐键跑，逐键 PASS/FAIL 标记——分片不吞红）。
//
// ci.json 三层语义（matrix/quarantine/watch/minMatrix）一字不动：分片纯是 CI 调度层关切，
// 键账本照旧逐键。分片映射 = f(ci.json 键序, ci-durations.json 耗时中位数, 本文件常量) 的
// 纯函数——**可复算、零手写清单**：matrix-guard（check-ci-layers.mjs --emit-matrix）与
// shard 执行腿（ci-run-shard.mjs）跑同一 computeShards()，同一 commit 必得同一映射。
//
// 键新增语义：新键入 ci.json 即被覆盖——未入耗时表的键保守走慢道单腿（新慢键不会炸进
// shard 拖尾），跑过一轮 CI 后 `node relay/scripts/fetch-ci-durations.mjs` 刷新耗时表即
// 归位快道。耗时表缺失/损坏 = 全键慢道单腿（退化为分片前旧形态，不红）。
//
// 直接运行打印分片方案＋覆盖完整性证明（guard 每 run 同口径跑）：
//   node relay/scripts/ci-shards.mjs [--json]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---- 分片常量（调参改这里；映射随常量确定性变化，无手工清单） ----
export const SLOW_THRESHOLD_S = 5; // 快/慢道分界：test step 中位耗时（秒），口径=审计报告 ≤5s 88%
export const SHARD_MIN = 12; // shard 腿数下限（审计建议 12~16：20 并发内摊平排队波次）
export const SHARD_MAX = 16; // shard 腿数上限
export const SHARD_TIME_BUDGET_S = 25; // 每条 shard 腿测试时间预算（快道总时/预算 → 腿数，夹在上下限间）

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CI_JSON_PATH = path.join(REPO_ROOT, "relay", "tests", "ci.json");
export const CI_DURATIONS_PATH = path.join(REPO_ROOT, "relay", "tests", "ci-durations.json");

// 耗时表读取：缺失/坏 JSON/无 durations 节 → null（消费方按全键保守慢道处理）
export function loadDurations() {
  let raw;
  try {
    raw = fs.readFileSync(CI_DURATIONS_PATH, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.durations === "object" && parsed.durations !== null && !Array.isArray(parsed.durations)
      ? parsed.durations
      : null;
  } catch {
    return null;
  }
}

// 分片主函数（纯函数，两边同源复算）：
// 输入 ci.matrix（保持 ci.json 原序）＋ durations（{key: 秒} | null）
export function computeShards(matrix, durations) {
  const table = durations || {};
  const slow = [];
  const fast = [];
  const untabled = [];
  for (const k of matrix) {
    const d = table[k];
    if (typeof d === "number" && Number.isFinite(d) && d >= 0) {
      (d > SLOW_THRESHOLD_S ? slow : fast).push(k);
    } else {
      slow.push(k); // 未入表 → 保守慢道（单腿无风险；刷新表后自动归位）
      untabled.push(k);
    }
  }
  const fastTotalS = fast.reduce((s, k) => s + table[k], 0);
  let n = Math.ceil(fastTotalS / SHARD_TIME_BUDGET_S);
  if (!Number.isFinite(n) || n < SHARD_MIN) n = SHARD_MIN;
  if (n > SHARD_MAX) n = SHARD_MAX;
  if (n > fast.length) n = fast.length; // 键少不造空腿；fast 空 → 0 条 shard

  // ci.json 序连续等量切分（audit：「按 ci.json 序固定切分即可」——尾部追加新键只动最后一条）
  const shards = [];
  const base = Math.floor(fast.length / n);
  const extra = fast.length % n;
  let idx = 0;
  for (let i = 0; i < n; i += 1) {
    const size = base + (i < extra ? 1 : 0);
    shards.push({ id: `shard:${String(i + 1).padStart(2, "0")}`, keys: fast.slice(idx, idx + size) });
    idx += size;
  }
  return { slow, fast, fastTotalS: Math.round(fastTotalS * 10) / 10, untabled, shards, thresholdSeconds: SLOW_THRESHOLD_S };
}

// 覆盖完整性机械证明（check-ci-layers 结构面常开）：慢道 ∪ 全 shard 键 == matrix 全键，
// 零重复、零遗漏、shard 非空且 id 连续——分片不吞键、不重跑键。
export function verifyShards(plan, matrix) {
  const errors = [];
  const matrixSet = new Set(matrix);
  const seen = new Set();
  const touch = (k, where) => {
    if (!matrixSet.has(k)) errors.push(`${where} 键不在 ci.json matrix: ${k}`);
    if (seen.has(k)) errors.push(`键被重复调度: ${k}`);
    seen.add(k);
  };
  for (const k of plan.slow) touch(k, "慢道");
  plan.shards.forEach((s, i) => {
    if (!s.keys.length) errors.push(`${s.id} 为空 shard 腿`);
    const want = `shard:${String(i + 1).padStart(2, "0")}`;
    if (s.id !== want) errors.push(`shard id 序列错位: ${s.id} ≠ ${want}`);
    for (const k of s.keys) touch(k, s.id);
  });
  for (const k of matrix) {
    if (!seen.has(k)) errors.push(`matrix 键未被分片覆盖（吞键）: ${k}`);
  }
  return errors;
}

// matrix → 矩阵项清单（慢道键在前保持 ci.json 序，shard 腿在后）——emit-matrix 输出面
export function matrixEntries(plan) {
  return [...plan.slow, ...plan.shards.map((s) => s.id)];
}

// ---------- CLI：打印分片方案＋覆盖证明 ----------

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const ci = JSON.parse(fs.readFileSync(CI_JSON_PATH, "utf8"));
  const durations = loadDurations();
  const plan = computeShards(ci.matrix, durations);
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ ...plan, coverageErrors: verifyShards(plan, ci.matrix) }, null, 2));
    process.exit(0);
  }
  console.log(`matrix ${ci.matrix.length} 键 → 慢道 ${plan.slow.length} 键单腿 ＋ 快道 ${plan.fast.length} 键 × ${plan.shards.length} shard（快道总中位时 ${plan.fastTotalS}s / 预算 ${SHARD_TIME_BUDGET_S}s，阈值 ${SLOW_THRESHOLD_S}s${durations ? "" : "，⚠️ 耗时表缺失=全键慢道"}）`);
  if (plan.untabled.length) console.log(`未入耗时表（保守慢道）: [${plan.untabled.join(", ")}]`);
  console.log(`\n慢道单腿（ci.json 序）：${plan.slow.join(", ")}`);
  for (const s of plan.shards) {
    console.log(`${s.id}（${s.keys.length} 键）: ${s.keys.join(", ")}`);
  }
  const errors = verifyShards(plan, ci.matrix);
  if (errors.length) {
    for (const e of errors) console.error(`ERR: ${e}`);
    console.error("FAIL: 分片覆盖校验红");
    process.exit(1);
  }
  console.log(`\nOK: 覆盖完整性证明——慢道 ${plan.slow.length} ∪ shard ${plan.shards.length} 腿键集 == matrix ${ci.matrix.length} 键，零重复零遗漏`);
}
