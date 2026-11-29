#!/usr/bin/env node
// W2-5 /cc-deck-doctor 自诊入口（borrow-wave2 §2 W2-5，F8：t3 `npx t3 triage` 同构）。
// 只读聚合四路证据 → 拼成一段 prompt（贴给本机 Claude 会话即出诊断）——不启停任何
// 进程、不写任何生产文件（铁律：不动 ~/.cc-deck/data，只读）。
//
//   ① embedded-relay.log 尾（默认 60 行；token 类敏感串已在 relay 侧脱敏，此处再兜一道）
//   ② VERSION＋四落点一致性（scripts/version.mjs --check 既有单口）
//   ③ 健康三查：relay 活（/health 探测 8787 及常见端口）／sidecar 起（日志启动行 pid
//      与进程表比对）／依赖 ABI 对（better-sqlite3 编译 ABI vs 运行 node ABI）
//   ④ 本机环境：node 版本/平台、数据目录存在性（只列不读内容）
//
// 用法：node relay/scripts/doctor.mjs [--clip]   # --clip = 顺手 pbcopy（macOS）
// 输出：终端打印拼好的 prompt（``` 包裹，直接复制喂会话）。
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const clip = process.argv.includes("--clip");
const sections = [];
const add = (title, body) => sections.push(`### ${title}\n${body}`);

// ① 日志尾（脱敏兜底：token=xxx 形态再压一道）
{
  const logPath = join(homedir(), ".cc-deck", "data", "embedded-relay.log");
  if (existsSync(logPath)) {
    const tail = readFileSync(logPath, "utf-8").trimEnd().split("\n").slice(-60).join("\n");
    add("embedded-relay.log 尾 60 行", "```\n" + tail.replace(/token=[A-Za-z0-9._-]+/g, "token=***") + "\n```");
  } else add("embedded-relay.log", `未找到 ${logPath}（桌面壳未跑过或路径变化——本身即线索）`);
}

// ② 版本四落点一致性（复用单一事实源校验口；非零退出=有不一致，原文带出）
{
  let out = "";
  try {
    out = execFileSync(process.execPath, [join(repoRoot, "scripts", "version.mjs"), "--check"], { cwd: repoRoot, encoding: "utf-8" });
  } catch (e) {
    out = `${(e.stdout || "").trim()}\n[exit=${e.status}] 四落点存在不一致或校验器报错——上面是 version.mjs --check 原文`;
  }
  const ver = existsSync(join(repoRoot, "VERSION")) ? readFileSync(join(repoRoot, "VERSION"), "utf-8").trim() : "(缺 VERSION 文件)";
  add(`版本一致性（VERSION=${ver}）`, "```\n" + out.trim() + "\n```");
}

// ③ 健康三查
{
  const bits = [];
  // 查一：relay 活——常见端口 /health 探测（8787=生产缺省）
  let alive = false;
  for (const port of [8787, 8788, 8800]) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1200) });
      if (r.ok) {
        alive = true;
        const j = await r.json().catch(() => ({}));
        bits.push(`✓ relay 活：127.0.0.1:${port}/health ok（bootFrom=${j.storage?.bootFrom ?? "?"} write=${j.storage?.writeMode ?? "?"} abi=${j.abi?.runtimeAbi ?? "?"}/${j.abi?.match ?? "?"}）`);
        break;
      }
    } catch {}
  }
  if (!alive) bits.push("✗ relay 不活：8787/8788/8800 均无 /health 应答（换装杀 relay 家族的第一信号——DL-P0-1）");
  // 查二：sidecar 起——进程表里找 relay（tsx/cli 形态或打包形态），绝不杀只数数
  let psOut = "";
  try { psOut = execFileSync("ps", ["-axo", "pid,etime,command"], { encoding: "utf-8" }); } catch {}
  const relayProcs = psOut.split("\n").filter((l) => /relay|cc-deck/i.test(l) && !/doctor|grep/i.test(l)).slice(0, 5);
  bits.push(relayProcs.length ? `✓ relay 相关进程 ${relayProcs.length} 条（PID/时长/命令）：\n${relayProcs.join("\n")}` : "✗ 进程表无 relay 相关进程");
  // 查三：依赖 ABI——本仓 better-sqlite3 能否在当前 node 下真加载（DEV-25 换装杀 relay
  // 家族根因位；better-sqlite3 v11 无 abi_version.json，实测加载比读元数据硬——
  // NODE_MODULE_VERSION 报错信息自带两侧 ABI 号）
  try {
    const { createRequire } = await import("node:module");
    const req = createRequire(join(repoRoot, "relay", "package.json"));
    req("better-sqlite3");
    bits.push(`✓ 依赖 ABI 对：better-sqlite3 在 node ${process.version}（ABI ${process.versions.modules}）下加载成功`);
  } catch (e) {
    bits.push(`✗ 依赖 ABI 不对（或安装残缺）：better-sqlite3 加载失败——${String(e.message).split("\n")[0]}（重装 relay 依赖或对齐 node 版本）`);
  }
  add("健康三查", bits.join("\n"));
}

// ④ 本机环境速览（只列不读内容）
{
  const dataDir = join(homedir(), ".cc-deck", "data");
  add("本机环境", [
    `node ${process.version}（ABI ${process.versions.modules}）/ ${process.platform}-${process.arch}`,
    `数据目录 ${dataDir}：${existsSync(dataDir) ? "存在" : "不存在"}`,
  ].join("\n"));
}

const prompt = `你是 cc-deck 的排障医生。下面是 /cc-deck-doctor 聚合的本机证据（日志尾/版本一致性/健康三查/环境）。请按「最可能根因 → 验证步骤 → 修复动作」三段式给诊断，重点排查换装后 relay 被杀/未起、版本落点不一致、依赖 ABI 错配三类已知家族。\n\n${sections.join("\n\n")}`;
const fenced = "```\n" + prompt + "\n```";
console.log(fenced);
if (clip) {
  try { spawnSync("pbcopy", { input: prompt }); console.error("已复制到剪贴板（可直接粘给本机会话）"); }
  catch { console.error("--clip 失败：pbcopy 不可用（非 macOS？）——请手动复制上方内容"); }
}
