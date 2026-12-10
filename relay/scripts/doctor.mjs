#!/usr/bin/env node
// DEV-114 /cc-deck-doctor 自诊入口（F8 六段聚合版；W2-5 四段雏形的升级，borrow-wave2 §2 W2-5）
// 来源：orca/t3 类产品的自诊命令实践——出问题时一条命令聚合全部关键状态，省去手工翻日志。
// 只读聚合六路证据 → 拼成一段纯文本诊断块（贴给本机 Claude 会话即出诊断）——不启停任何
// 进程、不写任何生产文件（铁律：不动 ~/.cc-deck/data，只读；token/密钥类文件根本不读）。
//
//   ① 版本三指纹：relay / console005 / consoleLegacy（/health versions，tauritrust 拼盘守卫）
//      ＋repo 在场时 VERSION 值与四落点一致性（scripts/version.mjs --check 既有单口）
//   ② relay /health：端口探测 + ok + abi 烙印自比对（buildRuntimeMatch）
//   ③ 存储形态：sqlite 是否降级（/health storage 段——read-mode 降级台账唯一事实源，只聚合）
//   ④ 错误日志尾：embedded-relay.log 错误形态行筛尾（默认 30 条，--err N 可调），脱敏兜底
//   ⑤ 关键链路探测：relay 端口 / 云桥连通（CCR_CLOUD_URL https 同 origin 探测）/ 设备配对态
//      （relay-devices 本机触达 + cloud-peers 云桥配对）/ relay 进程行 / better-sqlite3 ABI 装载
//   ⑥ wakeup 值守规则健康：armed/fired/expired 分布 + 投达异常（fired 未投达=重试中 /
//      lastPushError / deliveryGaveUpAt）/ checks=0 僵尸规则提示（值守 tick 可能没跑）
//
// 密钥纪律（DEV-114 验收硬条）：聚合出口统一过 maskSecrets——token= 形态、sk-/ghp_ 等前缀、
// 任何 ≥28 字符的形似 token 长串一律打码；本脚本不读 token/bridge-token/cloud-keypair。
//
// 用法：node relay/scripts/doctor.mjs [--clip] [--err N]
//   --clip   顺手 pbcopy（macOS）
//   --err N  错误日志尾条数（默认 30）
// 输出：``` 包裹的纯文本诊断块（直接复制喂会话）。
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// ---------- 脱敏（密钥纪律；聚合出口 + 日志尾双道） ----------

/** 形似 token 的长串兜底闸：≥28 个 token 字符集连续段 → 前 6 位 + ***。字符类不含 / . ：
 *  按 / 切段，任一段 ≥28 才打码——路径段天然 <28 得以保全（⑤进程行/④堆栈路径证据不碎），
 *  hex/base64 凭证段 ≥28 仍中；base64 含 / 的断裂面由命名形态闸兜住（审查 P1）。
 *  阈值 28 高于 epoch-ms(13)/ISO 时间戳(24)/semver/常见路径段，低于一切真实凭证
 *  （JWT/云密钥/配对 pubkey 均远超）。 */
export function maskSecrets(text) {
  return String(text)
    // 命名形态（含 JSON 引号键 "token":"…" 与空格分隔 bridge-token 9f8e…）。= / : 赋值形态值段
    // ≥8 即打码；纯空白分隔形态散文误伤率高（401 authorization required），值段阈值提到 ≥16——
    // authorization(13)/required(8) 等英文词幸存，真实凭证（relay 48/bridge-token 32）仍打码（审查 P2）
    .replace(
      /([\w-]*(?:token|secret|password|passwd|api[_-]?key|authorization|bearer|credential)[\w-]*"?\s*(?:[=:]\s*|\s+))"?([A-Za-z0-9._~+/=-]{8,})"?/gi,
      (m, key, val) => (val.length >= (/[=:]\s*$/.test(key) ? 8 : 16) ? `${key}***` : m),
    )
    // 凭证前缀家族（无键名裸出现）
    .replace(/\b(sk-[A-Za-z0-9._-]{8,}|ghp_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[bap]-[A-Za-z0-9-]{8,})\b/g, "***")
    // 长串兜底（密钥纪律：任何形似 token 的长串打码；类不含 = / . ——等号不并入长串键名可读，/ 切段保路径）
    .replace(/[A-Za-z0-9+_-]{28,}/g, (m) => `${m.slice(0, 6)}***`);
}

/** 短标识打码（设备/云桥 peer id 等 16~24 位 hex 短串——不过 28 闸，这里显式截）。 */
function maskId(id) {
  const s = String(id ?? "");
  return s.length <= 6 ? s : `${s.slice(0, 6)}…`;
}

// ---------- 错误日志尾（段④） ----------

const ERROR_LINE_RE =
  /✗|❌|⛔|⚠️|\berr(?:or)?s?\b|\bfail(?:ed|ure|ing)?s?\b|\bfatal\b|exception|crash|panic|dlopen|降级|ERR_[A-Z_]+|EACCES|EPERM|ECONNREFUSED|EPIPE|ENOSPC|\brefused\b|\btimed?[- ]?out\b/i;

/** 错误形态行筛尾（只筛不判——判读交给喂进去的会话）。返回最近 n 条（原顺序）。 */
export function tailErrorLines(logText, n = 30) {
  const lines = String(logText ?? "").split("\n").filter((l) => l.trim() && ERROR_LINE_RE.test(l));
  return lines.slice(-n);
}

// ---------- 段摘要（纯函数——tests/test-doctor.ts mock 各数据源驱动） ----------

/** ① 版本三指纹 + repo 版本一致性。 */
export function summarizeVersions({ versionFile = null, versionCheck = null, health = null } = {}) {
  const bits = [];
  if (health?.json?.versions) {
    const v = health.json.versions;
    const trio = [
      ["relay", v.relay],
      ["console005", v.console005],
      ["consoleLegacy", v.consoleLegacy],
    ];
    for (const [k, val] of trio) bits.push(`  ${k}: ${val || "(缺席——源码跑/未布，缺席≠错误)"}`);
    const present = trio.filter(([, val]) => val);
    const uniq = new Set(present.map(([, val]) => val));
    if (present.length === 3) {
      bits.push(uniq.size === 1 ? `  ✓ 拼盘核对 ok：三指纹同批（${[...uniq][0]}）` : `  ⚠️ 版本拼盘：三指纹非同批（${[...uniq].join(" / ")}）——热换单件带病上线高危形态，请整批重布`);
    } else if (present.length > 1 && uniq.size > 1) {
      bits.push(`  ⚠️ 版本拼盘：在场指纹非同批（${[...uniq].join(" / ")}）`);
    }
  } else {
    bits.push("  relay 三指纹缺席（/health 不活——见段②/⑤）");
  }
  if (versionFile !== null) bits.push(`  repo VERSION: ${versionFile || "(空)"}`);
  if (versionCheck !== null) bits.push(`  四落点一致性：\n${versionCheck.trim()}`);
  return bits.join("\n");
}

/** ② relay /health + abi 烙印自比对。 */
export function summarizeHealth({ health = null, healthError = null } = {}) {
  if (!health) {
    return `  ✗ relay /health 不活${healthError ? `（${healthError}）` : ""}——8787/8788/8800 均无应答（换装杀 relay 家族的第一信号——DL-P0-1）`;
  }
  const bits = [`  ✓ relay 活：127.0.0.1:${health.port}/health ok`];
  const abi = health.json?.abi;
  if (abi) {
    if (abi.match === "mismatch") {
      bits.push(`  ⚠️ ABI 烙印错配（11-24 恒降级事故形态）：构建 node ${abi.buildNode}/ABI ${abi.buildAbi}/${abi.buildPlatform} vs 运行 node ${abi.runtimeNode}/ABI ${abi.runtimeAbi}/${abi.runtimePlatform}（错配面 ${abi.mismatchKeys?.join("/") ?? "?"}）`);
    } else if (abi.match === "ok") {
      bits.push(`  ✓ ABI 烙印核对 ok（node ${abi.buildNode} ABI ${abi.buildAbi} ${abi.buildPlatform}）`);
    } else {
      bits.push(`  · ABI 烙印缺席（tsx 源码跑，不比对）；运行 node ${abi.runtimeNode} ABI ${abi.runtimeAbi} ${abi.runtimePlatform}`);
    }
  }
  return bits.join("\n");
}

/** ③ 存储形态（sqlite 是否降级——/health storage 段原样透传，只聚合不另判）。 */
export function summarizeStorage({ health = null } = {}) {
  const st = health?.json?.storage;
  if (!st) return "  ✗ 存储态缺席（/health 不活或旧包无 storage 段）";
  const bits = [
    `  配置读档 ${st.readMode} → 实效 ${st.effectiveReadMode}｜驱动 ${st.driver}｜写档 ${st.writeMode}｜导入闸 ${st.sessionImport}｜boot 读源 ${st.bootFrom}`,
  ];
  if (st.degraded) {
    bits.push(`  ⚠️ sqlite 已降级（实效被迫落 json）：${st.degraded.reason}（code=${st.degraded.code ?? "-"}，at=${new Date(st.degraded.at).toISOString()}，context=${st.degraded.context}）`);
    bits.push(`  修复口径：对齐构建档位 node 或按对应档位重出包（段①/② ABI 面对照）`);
  } else if (st.driver === "ok") {
    bits.push(`  ✓ 未降级（sqlite 驱动正常装载）`);
  } else if (st.driver === "failed") {
    bits.push(`  ⚠️ sqlite 驱动装载 failed 且降级台账为空——异常形态，查进程日志 [probe-sqlite]/[abi-sentinel] 行`);
  } else {
    bits.push(`  · json 档（配置即 json 读档，非降级语义）`);
  }
  if (st.envFile?.file) bits.push(`  灰度 env 文件：${st.envFile.file}（键：${st.envFile.keys.join(" ") || "无"}）`);
  return bits.join("\n");
}

/** ⑤ 关键链路探测。 */
export function summarizeLinks({
  health = null,
  cloudProbe = null,
  devices = null,
  cloudPeers = null,
  procLines = null,
  abiLoadOk = null,
  abiLoadError = null,
  now = Date.now(),
} = {}) {
  const bits = [];
  bits.push(health ? `  ✓ relay 端口：127.0.0.1:${health.port}（/health 200）` : `  ✗ relay 端口：8787/8788/8800 均探测失败`);
  // 云桥连通
  if (!cloudProbe || !cloudProbe.enabled) {
    bits.push(`  · 云桥：未启用（未设置 CCR_CLOUD_URL）——输码配对用不上，LAN 扫码不受影响`);
  } else if (cloudProbe.ok) {
    bits.push(`  ✓ 云桥连通：${String(cloudProbe.url).split("?")[0]}（HTTP ${cloudProbe.status}，${cloudProbe.latencyMs}ms）`);
  } else {
    bits.push(`  ✗ 云桥不通：${String(cloudProbe.url).split("?")[0]}——${cloudProbe.error ?? "探测失败"}（公司网络/代理窗口期属常见，重启 relay 复探）`);
  }
  // 设备配对态：本机 relay 触达 + 云桥配对
  if (devices === null) {
    bits.push(`  · 设备配对态：relay-devices.json 缺席（尚无设备触达过本机 relay）`);
  } else {
    const day = 24 * 3600_000;
    const act24 = devices.filter((d) => now - d.last_seen < day).length;
    const act7 = devices.filter((d) => now - d.last_seen < 7 * day).length;
    const kinds = {};
    for (const d of devices) kinds[d.kind] = (kinds[d.kind] ?? 0) + 1;
    const recent = devices.slice().sort((a, b) => b.last_seen - a.last_seen)[0];
    bits.push(`  ✓ 本机触达设备 ${devices.length} 台（${Object.entries(kinds).map(([k, n]) => `${k}×${n}`).join(" ")}｜24h 内 ${act24}｜7d 内 ${act7}）`);
    if (recent) bits.push(`    最近触达：${recent.name || "(未名)"}（${recent.kind}，${fmtAge(now - recent.last_seen)}前，id=${maskId(recent.id)}）`);
    if (devices.length && !act7) bits.push(`  ⚠️ 7 天内无任何设备触达——手机/桌面端长期未连（链路断或设备退役）`);
  }
  if (cloudPeers === null) {
    bits.push(`  · 云桥配对：cloud-peers.json 缺席（从未云桥配对）`);
  } else {
    const n = Object.keys(cloudPeers).length;
    const act7 = Object.values(cloudPeers).filter((p) => now - (p.last_seen ?? p.pairedAt ?? 0) < 7 * 24 * 3600_000).length;
    bits.push(`  ✓ 云桥配对 peer ${n} 个（7d 内活跃 ${act7}）`);
    for (const [id, p] of Object.entries(cloudPeers).slice(0, 5)) {
      bits.push(`    - ${p.name || "(未名)"}（id=${maskId(id)}，${p.last_seen ? `${fmtAge(now - p.last_seen)}前活跃` : "未见活跃"}${p.app ? `，${p.app}` : ""}）`);
    }
  }
  // 进程 + ABI 装载（W2-5 健康三查的后两查，收进链路段）
  bits.push(procLines?.length ? `  ✓ relay 相关进程 ${procLines.length} 条：\n${procLines.map((l) => `    ${l}`).join("\n")}` : `  ✗ 进程表无 relay 相关进程`);
  if (abiLoadOk === true) bits.push(`  ✓ 依赖装载对：better-sqlite3 在 node ${process.version}（ABI ${process.versions.modules}）下 dlopen+读写往返通过（E1 v13 N-API）`);
  else if (abiLoadOk === false) bits.push(`  ✗ 依赖装载不对（prebuild 缺失/平台错配/安装残缺）：better-sqlite3 探针失败——${abiLoadError}（重装 relay 依赖或核对平台）`);
  else bits.push(`  · 依赖 ABI 装载探针：repo 缺席，跳过`);
  return bits.join("\n");
}

/** ⑥ wakeup 值守规则健康（读态呈现 + 两类启发式提示：投达卡单 / 值守 tick 可能没跑）。 */
export function summarizeWakeup({ wakeupRules = null, now = Date.now() } = {}) {
  if (wakeupRules === null) return "  · wakeup 值守：wakeup-rules.json 缺席（从未布过值守规则）";
  if (!wakeupRules.length) return "  · wakeup 值守：当前无规则（空闲态，非故障）";
  const byState = { armed: 0, fired: 0, expired: 0 };
  for (const r of wakeupRules) byState[r.state] = (byState[r.state] ?? 0) + 1;
  const bits = [`  规则 ${wakeupRules.length} 条：armed ${byState.armed} / fired ${byState.fired} / expired ${byState.expired}`];
  const retrying = wakeupRules.filter((r) => r.state === "fired" && r.deliveredAt === undefined && r.deliveryGaveUpAt === undefined);
  const pushErr = wakeupRules.filter((r) => r.lastPushError);
  const gaveUp = wakeupRules.filter((r) => r.deliveryGaveUpAt);
  const zombies = wakeupRules.filter((r) => r.state === "armed" && !r.checks);
  if (retrying.length) {
    bits.push(`  ⚠️ 投达重试中 ${retrying.length} 条（fired 未投达——每拍重发至投达/窗尽，DEV-52 必达重试）:`);
    for (const r of retrying) bits.push(`    - 「${r.title}」（attempts=${r.deliveryAttempts ?? 0}）`);
  }
  if (pushErr.length) {
    bits.push(`  ⚠️ 末次外发失败 ${pushErr.length} 条:`);
    for (const r of pushErr.slice(0, 3)) bits.push(`    - 「${r.title}」：${String(r.lastPushError).slice(0, 120)}`);
  }
  if (gaveUp.length) bits.push(`  · 必达终局放弃 ${gaveUp.length} 条（窗耗尽/通道缺席——规则留档不静默）`);
  if (zombies.length) {
    bits.push(`  ⚠️ armed 但 checks=0 的规则 ${zombies.length} 条——值守 tick 可能没在跑（评估计数恒零=谓词器未评估过）`);
    for (const r of zombies.slice(0, 3)) bits.push(`    - 「${r.title}」（${fmtAge(now - r.createdAt)}前创建）`);
  }
  const armedExp = wakeupRules.filter((r) => r.state === "armed" && r.expiresAt);
  if (armedExp.length) {
    const next = Math.min(...armedExp.map((r) => r.expiresAt));
    bits.push(`  最近兜底过期：${fmtAge(next - now)}后（${new Date(next).toISOString()}）`);
  }
  return bits.join("\n");
}

/** 段④ 渲染（错误行 + 文件元信息）。 */
export function summarizeLogTail({ logText = null, logMeta = null, errTailLines = 30 } = {}) {
  if (logText === null) return "  · embedded-relay.log 缺席（桌面壳未跑过或路径变化——本身即线索）";
  const lines = tailErrorLines(logText, errTailLines);
  const meta = logMeta
    ? `（全文 ${(logMeta.sizeBytes / 1024).toFixed(0)}KB，末写 ${logMeta.mtimeMs ? fmtAge(Date.now() - logMeta.mtimeMs) : "?"}前${logMeta.truncated ? "，本次只读了尾段" : ""}）`
    : "";
  if (!lines.length) return `  ✓ 近期无错误形态行${meta}`;
  // 密钥纪律双道之一：段内逐行脱敏（聚合出口另有全块兜底）
  return `  错误形态行 ${lines.length} 条（筛自日志尾${meta}，判读交给会话）:\n${lines.map((l) => `    ${maskSecrets(l)}`).join("\n")}`;
}

function fmtAge(ms) {
  if (!Number.isFinite(ms)) return "?";
  const a = Math.abs(ms);
  if (a < 60_000) return `${Math.round(a / 1000)}s`;
  if (a < 3600_000) return `${Math.round(a / 60_000)}min`;
  if (a < 24 * 3600_000) return `${Math.round(a / 3600_000)}h`;
  return `${Math.round(a / (24 * 3600_000))}d`;
}

// ---------- 聚合（纯函数：输入全部数据源 → 输出纯文本诊断块；IO 只在 main） ----------

/** 聚合诊断块（unfenced 正文；CLI main 再加 ``` 围栏与剪贴板）。
 *  六段顺序=DEV-114 任务书：三指纹 / health / 存储形态 / 错误日志尾 / 关键链路 / wakeup。 */
export function aggregateDoctorReport(s) {
  const sections = [
    ["① 版本三指纹", summarizeVersions(s)],
    ["② relay /health", summarizeHealth(s)],
    ["③ 存储形态（sqlite 是否降级）", summarizeStorage(s)],
    ["④ 错误日志尾", summarizeLogTail(s)],
    ["⑤ 关键链路探测（relay 端口 / 云桥连通 / 设备配对态 / 进程 / ABI 装载）", summarizeLinks(s)],
    ["⑥ wakeup 值守规则健康", summarizeWakeup(s)],
    ["⑦ 本机环境（只列不读内容）", [
      `node ${process.version}（ABI ${process.versions.modules}）/ ${process.platform}-${process.arch}`,
      `数据目录 ${s.dataDir}：${s.dataDirExists ? "存在" : "不存在"}`,
    ].join("\n")],
  ];
  return maskSecrets([
    "你是 cc-deck 的排障医生。下面是 /cc-deck-doctor 聚合的本机证据（版本三指纹/relay 健康/存储形态/错误日志尾/关键链路/wakeup 值守）。"
    + "请按「最可能根因 → 验证步骤 → 修复动作」三段式给诊断，重点排查已知家族：换装杀 relay/未起（DL-P0-1）、版本落点拼盘不一致、依赖 ABI 错配 → sqlite 恒降级、云桥断连、wakeup 投达卡单。",
    ...sections.map(([t, b]) => `## ${t}\n${b}`),
  ].join("\n\n")); // 密钥纪律：聚合出口即脱敏（段内日志尾已各兜一道，此处对全块再过一遍——含未来经 API 透出的消费面）
}

// ---------- main（IO 收口；tests import 本模块不触发） ----------

const READ_BYTES = 256 * 1024; // 日志只读尾段（够筛错误行；全量太大——open+position 读尾，不全量入内存）

async function gatherSources(repoRoot, errTailLines, fetchImpl = fetch) {
  const dataDir = join(homedir(), ".cc-deck", "data");
  const now = Date.now();
  const s = { now, dataDir, dataDirExists: existsSync(dataDir), errTailLines };

  // ②/③/①：/health 探测（8787=生产缺省，8788/8800=并行实例常见位；bridge.json 的 port
  // 本身非密钥但探测面已覆盖，不读文件少一个面）
  s.health = null;
  s.healthError = null;
  for (const port of [8787, 8788, 8800]) {
    try {
      const r = await fetchImpl(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1200) });
      if (r.ok) {
        s.health = { port, json: await r.json().catch(() => ({})) };
        break;
      }
    } catch (e) {
      s.healthError = String(e?.message ?? e).slice(0, 80);
    }
  }

  // ① repo 面（插件分发形态无 repo——降级为「缺席」提示，不报错）
  s.versionFile = null;
  s.versionCheck = null;
  if (repoRoot && existsSync(join(repoRoot, "VERSION"))) {
    try { s.versionFile = readFileSync(join(repoRoot, "VERSION"), "utf-8").trim(); } catch {}
    try {
      s.versionCheck = execFileSync(process.execPath, [join(repoRoot, "scripts", "version.mjs"), "--check"], { cwd: repoRoot, encoding: "utf-8" });
    } catch (e) {
      s.versionCheck = `${(e.stdout || "").trim()}\n[exit=${e.status}] 四落点存在不一致或校验器报错——上面是 version.mjs --check 原文`;
    }
  }

  // ④ 错误日志尾
  const logPath = join(dataDir, "embedded-relay.log");
  if (existsSync(logPath)) {
    try {
      const st = statSync(logPath);
      let text = "";
      let truncated = false;
      try {
        if (st.size > READ_BYTES) {
          // 只读尾部 READ_BYTES（open+position——失控增长的日志不全量入内存，审查 P3-3）
          const fd = openSync(logPath, "r");
          try {
            const buf = Buffer.alloc(READ_BYTES);
            readSync(fd, buf, 0, READ_BYTES, st.size - READ_BYTES);
            text = buf.toString("utf-8");
          } finally { closeSync(fd); }
          // 起读点可能切在多字节字符/行中间——丢弃残缺首行
          const nl = text.indexOf("\n");
          if (nl >= 0) text = text.slice(nl + 1);
          truncated = true;
        } else {
          text = readFileSync(logPath, "utf-8");
        }
      } catch {
        text = "";
        truncated = true;
      }
      s.logText = text;
      s.logMeta = { sizeBytes: st.size, mtimeMs: st.mtimeMs, truncated };
    } catch {
      s.logText = null;
    }
  } else s.logText = null;

  // ⑤ 云桥连通：CCR_CLOUD_URL env → relay-env.json（只取 URL 单键，该文件可能含 token，绝不整读透出）→ 默认云；显式空串=禁用（config.ts 同语义）
  let cloudUrl = process.env.CCR_CLOUD_URL;
  if (cloudUrl === undefined) {
    try {
      const envFile = JSON.parse(readFileSync(join(homedir(), ".cc-deck", "relay-env.json"), "utf-8"));
      if (typeof envFile.CCR_CLOUD_URL === "string") cloudUrl = envFile.CCR_CLOUD_URL;
    } catch {}
  }
  if (cloudUrl === undefined) cloudUrl = "wss://cc.humumu.online/cloud";
  if (cloudUrl === "") {
    s.cloudProbe = { enabled: false, url: "", ok: false, status: null, latencyMs: null, error: null };
  } else {
    const probeUrl = cloudUrl.replace(/^ws/, "http");
    const t0 = Date.now();
    try {
      const r = await fetchImpl(probeUrl, { signal: AbortSignal.timeout(2500) });
      // 桥端点对 HTTP GET 任意响应（426/404/200）都证明域名可达 + TLS 通——ws 升级语义另行判读
      s.cloudProbe = { enabled: true, url: cloudUrl, ok: true, status: r.status, latencyMs: Date.now() - t0, error: null };
    } catch (e) {
      s.cloudProbe = { enabled: true, url: cloudUrl, ok: false, status: null, latencyMs: Date.now() - t0, error: String(e?.message ?? e).slice(0, 80) };
    }
  }

  // ⑤ 设备配对态（只读两份台账；pubkey 类字段不取，id 在摘要层截短）
  const devicesPath = join(dataDir, "relay-devices.json");
  if (existsSync(devicesPath)) {
    try {
      const j = JSON.parse(readFileSync(devicesPath, "utf-8"));
      s.devices = (Array.isArray(j.devices) ? j.devices : []).map((d) => ({ id: d.id, kind: d.kind, name: d.name, last_seen: d.last_seen }));
    } catch { s.devices = null; }
  } else s.devices = null;
  const peersPath = join(dataDir, "cloud-peers.json");
  if (existsSync(peersPath)) {
    try {
      const j = JSON.parse(readFileSync(peersPath, "utf-8"));
      s.cloudPeers = {};
      for (const [id, p] of Object.entries(j)) {
        s.cloudPeers[id] = { name: p?.name, last_seen: p?.last_seen, pairedAt: p?.paired_at, app: p?.meta?.app ?? (p?.meta?.platform ? `${p.meta.platform}` : undefined) };
      }
    } catch { s.cloudPeers = null; }
  } else s.cloudPeers = null;

  // ⑤ 进程行（绝不杀只数数——W2-5 同款）+ ⑤ ABI 装载探针（repo 在场才有意义）
  let psOut = "";
  try { psOut = execFileSync("ps", ["-axo", "pid,etime,command"], { encoding: "utf-8" }); } catch {}
  s.procLines = psOut.split("\n").filter((l) => /relay|cc-deck/i.test(l) && !/doctor|grep/i.test(l)).slice(0, 5);
  if (repoRoot && existsSync(join(repoRoot, "relay", "node_modules", "better-sqlite3"))) {
    try {
      const { createRequire } = await import("node:module");
      const req = createRequire(join(repoRoot, "relay", "package.json"));
      // E1（v13 N-API）：require 成功不再证明二进制可载（addon 解算在构造器内），
      // 探针升级为 :memory: 开合+建表读写往返——与 build-plugin abi-gate ② 同法
      const D = req("better-sqlite3");
      const probe = new D(":memory:");
      probe.exec("create table doctor_probe(x)");
      probe.prepare("insert into doctor_probe values (?)").run("ok");
      probe.close();
      s.abiLoadOk = true;
      s.abiLoadError = null;
    } catch (e) {
      s.abiLoadOk = false;
      s.abiLoadError = String(e?.message ?? e).split("\n")[0].slice(0, 120);
    }
  } else {
    s.abiLoadOk = null;
    s.abiLoadError = null;
  }

  // ⑥ wakeup 规则台账
  const wakeupPath = join(dataDir, "wakeup-rules.json");
  if (existsSync(wakeupPath)) {
    try {
      const j = JSON.parse(readFileSync(wakeupPath, "utf-8"));
      s.wakeupRules = (Array.isArray(j) ? j : []).filter((x) => x && typeof x === "object");
    } catch { s.wakeupRules = null; }
  } else s.wakeupRules = null;

  return s;
}

async function main() {
  const clip = process.argv.includes("--clip");
  const errIdx = process.argv.indexOf("--err");
  const errTailLines = errIdx >= 0 ? Math.max(1, Number(process.argv[errIdx + 1]) || 30) : 30;
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const hasRepo = existsSync(join(repoRoot, "VERSION"));
  const s = await gatherSources(hasRepo ? repoRoot : null, errTailLines);
  const report = aggregateDoctorReport(s); // 密钥纪律：脱敏闸收口在聚合出口单道（段④日志行另有行级一道）
  console.log("```\n" + report + "\n```");
  if (clip) {
    try { spawnSync("pbcopy", { input: report }); console.error("已复制到剪贴板（可直接粘给本机会话）"); }
    catch { console.error("--clip 失败：pbcopy 不可用（非 macOS？）——请手动复制上方内容"); }
  }
}

// 入口守卫：直接执行才跑 main；import（tests mock 驱动聚合层）不触发 IO
const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) await main();
