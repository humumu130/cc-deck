#!/usr/bin/env node
// 生成/刷新 relay/tests/ci-durations.json——P1① 快车道分片（ci-speed-audit 2026-12-09）
// 的耗时事实源：relay 矩阵每键的 test step 耗时中位数（秒）。
//
// 数据源：GitHub Actions relay workflow 近 N 个成功 run 的 jobs API（与审计报告同口径）：
//   - 单键腿 `relay tests (test:foo)`：取 `Run test:foo` step 的 started_at/completed_at 差；
//   - shard 腿 `relay tests (shard:NN)`（分片上线后）：取 job logs 里 ci-run-shard.mjs 打的
//     `SHARD_KEY <key> ok|FAIL <sec>s` 逐键计时行（logs 端点 302 由 gh api 跟随，失败跳过该腿）。
//   每键跨 run 取中位数，≥1 样本即入表。
//
// 用法：node relay/scripts/fetch-ci-durations.mjs [--runs 6]
// 依赖 gh CLI（凭据/代理由 gh 承接；本地被墙环境先 export https_proxy=http://127.0.0.1:7890
// 与 GODEBUG=tlsmlkem=0，同 deck gh 惯例）。纯读面（jobs/logs/runs 均 GET），无写操作。
//
// 刷新时机：新键入 ci.json 后跑一轮 CI，再跑本脚本即归位快道；慢键变快/快键变慢 likewise。
// 表缺失键的消费语义见 relay/scripts/ci-shards.mjs（保守慢道单腿，不红）。

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "humumu130/cc-deck";
const OUT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "tests", "ci-durations.json");
const SLOW_THRESHOLD_S = 5; // 仅用于输出摘要提示，与 ci-shards.mjs 常量同值（真源在 ci-shards）

const args = process.argv.slice(2);
let runsWanted = 6;
const runsIdx = args.indexOf("--runs");
if (runsIdx !== -1 && args[runsIdx + 1]) runsWanted = Math.max(1, parseInt(args[runsIdx + 1], 10) || 6);
// --run <id>：只采指定 run（定向核对/补样，如新分片首个 run）
const runIdIdx = args.indexOf("--run");
const runIdGiven = runIdIdx !== -1 && args[runIdIdx + 1] ? args[runIdIdx + 1] : null;

// gh api 带重试：GitHub/代理面偶发 502/断连（DNS 污染/网间抖动），指数退避 3 试
function gh(endpoint) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return execFileSync("gh", ["api", endpoint], {
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        env: process.env,
      });
    } catch (e) {
      lastErr = e;
      if (attempt < 3) {
        const waitMs = 2000 * attempt;
        console.log(`gh api ${endpoint} 第 ${attempt} 试失败（${(e.message || "").split("\n")[0]}），${waitMs}ms 后重试`);
        execFileSync(process.platform === "win32" ? "ping" : "sleep", process.platform === "win32" ? ["-n", "2", "127.0.0.1"] : ["2"], { stdio: "ignore" });
      }
    }
  }
  throw lastErr;
}

function ghJson(endpoint) {
  return JSON.parse(gh(endpoint));
}

// logs 端点输出含 ANSI 色码：gh 2.9x 起默认拒绝（exit 非零），必须加
// --allow-escape-sequences（仅用于纯读的 logs GET，2026-12-09 实测）
function ghApiAllowEscape(endpoint) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return execFileSync("gh", ["api", "--allow-escape-sequences", endpoint], {
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        env: process.env,
      });
    } catch (e) {
      lastErr = e;
      if (attempt < 3) console.log(`gh api logs ${endpoint} 第 ${attempt} 试失败（${(e.message || "").split("\n")[0]}），重试`);
    }
  }
  throw lastErr;
}

function jobsOfRun(runId) {
  const all = [];
  for (let page = 1; ; page += 1) {
    const j = ghJson(`repos/${REPO}/actions/runs/${runId}/jobs?per_page=100&page=${page}`);
    all.push(...j.jobs);
    if (j.jobs.length < 100) break;
  }
  return all;
}

function stepSeconds(step) {
  if (!step || !step.started_at || !step.completed_at) return null;
  const ms = Date.parse(step.completed_at) - Date.parse(step.started_at);
  return ms >= 0 ? ms / 1000 : null;
}

// shard 腿日志行：GH Actions logs API 每行带 `2026-12-09T15:39:12.1948750Z ` 时间戳前缀，
// 且日志含 ANSI 色码——正则不锚行首（容忍前缀），拉取需 --allow-escape-sequences（gh 2.9x
// 起默认拒绝含转义序列的输出、退出非零，静默跳过=采样面缩水，实测踩坑 2026-12-09）。
const timingLineRe = /SHARD_KEY (\S+) (ok|FAIL) ([\d.]+)s\s*$/;

function samplesFromJobs(jobs, samples, warn) {
  for (const job of jobs) {
    const m = /^relay tests \((.+)\)$/.exec(job.name || "");
    if (!m) continue; // matrix-guard / typecheck 等非测试腿
    const entry = m[1];
    if (entry.startsWith("test:")) {
      const step = (job.steps || []).find((s) => s.name === `Run ${entry}`);
      const secs = stepSeconds(step);
      if (secs !== null) (samples[entry] ??= []).push(secs);
    } else if (entry.startsWith("shard:")) {
      let logs = null;
      try {
        logs = ghApiAllowEscape(`repos/${REPO}/actions/jobs/${job.id}/logs`);
      } catch (e) {
        warn.push(`${entry}: logs 拉取失败（跳过）——${(e.message || "").split("\n")[0]}`);
        continue;
      }
      for (const line of logs.split(/\r?\n/)) {
        const mm = timingLineRe.exec(line);
        if (mm) (samples[mm[1]] ??= []).push(parseFloat(mm[3]));
      }
    }
  }
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// ---------- main ----------

const runs = runIdGiven
  ? [ghJson(`repos/${REPO}/actions/runs/${runIdGiven}`)]
  : (() => {
      const runsList = ghJson(`repos/${REPO}/actions/workflows/relay.yml/runs?status=success&per_page=${runsWanted}`);
      return (runsList.workflow_runs || []).slice(0, runsWanted);
    })();
if (!runs.length) {
  console.error("ERR: 未取到成功的 relay run——先确认 gh 认证与网络（见文件头用法注释）");
  process.exit(1);
}

const samples = {};
const warn = [];
for (const r of runs) {
  const jobs = jobsOfRun(r.id);
  samplesFromJobs(jobs, samples, warn);
  console.log(`run ${r.id}（${(r.head_sha || "").slice(0, 8)}）：${jobs.length} jobs 采样完毕`);
}
for (const w of warn) console.log(`WARN: ${w}`);

const durations = {};
for (const key of Object.keys(samples).sort()) {
  durations[key] = Math.round(median(samples[key]) * 10) / 10;
}

const slowKeys = Object.entries(durations).filter(([, v]) => v > SLOW_THRESHOLD_S).sort((a, b) => b[1] - a[1]);
console.log(`\n入表 ${Object.keys(durations).length} 键；慢道（>${SLOW_THRESHOLD_S}s）${slowKeys.length} 键：`);
for (const [k, v] of slowKeys) console.log(`  ${k}  ${v}s`);

const out = {
  $comment: [
    "P1① 快车道分片（ci-speed-audit 2026-12-09）耗时事实源：relay 矩阵每键 test step 耗时中位数（秒）。",
    "生成/刷新：node relay/scripts/fetch-ci-durations.mjs（数据=近 N 个成功 relay run 的 jobs/logs API；本文件是产物，勿手改——手改会在下次刷新时被覆盖）。",
    "消费方：relay/scripts/ci-shards.mjs（>5s 入慢道单腿，≤5s 入快道 shard；表缺失键=保守慢道单腿）。",
  ],
  fetchedAt: new Date().toISOString(),
  sampleRuns: runs.map((r) => r.id),
  durations,
};
fs.writeFileSync(OUT_PATH, `${JSON.stringify(out, null, 2)}\n`, "utf8");
console.log(`\nOK: 写入 ${path.relative(process.cwd(), OUT_PATH)}（${runs.length} run 样本）`);
