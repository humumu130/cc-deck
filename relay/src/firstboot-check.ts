// F6 首启自检＋存量会话只读扫描（DEV-115，竞品借鉴选型卡尾件）。
// 来源：成熟产品的首启体检实践——新装/升级后主动扫一遍存量数据，坏状态提前暴露
// 而不是用户撞上。消费面：GET /api/firstboot-check（ws-server，token 闸）→ 桌面
// web-console 设置→通用「体检报告」卡自动拉取；异常退出项另出会话列表顶部可关横幅。
//
// 只读铁律（验收锚，本文件最高约束）：扫描对存量数据零写——只 statSync/readdirSync/
// readFileSync；绝不 open sqlite（WAL 活库只读打开仍有 -shm/-wal 触碰面）、绝不调
// 导入器（导入=写库）、绝不 cache 落盘（报告现算现回，/health 同款口径）。发现坏
// 状态只报告，修复留给用户或后续单。负例证明由 test-firstboot-check 的「目录树
// 快照前后逐字节一致」断言承担。
// 密钥纪律：报告项只引文件基名，不落绝对路径/token 内容——报告可能被用户整块复制。
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { storageStatus, type StorageStatus } from "./storage/status.js";
import { isFreshInstall } from "./settings.js";
import { readRunExitEvidence } from "./exit-marker.js";

export type CheckLevel = "ok" | "warn" | "red";

export interface FirstbootCheckItem {
  /** 机器可读锚（web 端按 id 定制展示/横幅消费）。 */
  id: string;
  level: CheckLevel;
  title: string;
  detail: string;
  /** 红项必配：可执行建议（验收锚——「红项给可执行建议」）。 */
  advice?: string;
}

export interface FirstbootReport {
  generatedAt: number;
  /** 新装环境（settings.isFreshInstall 同口径）——全绿即基线，存量面逐项标「新装无存量」。 */
  freshInstall: boolean;
  checks: FirstbootCheckItem[];
  summary: { ok: number; warn: number; red: number };
  /** 上次退出证据（null=无 prev boot 记录：首启/旧版升级）。 */
  lastExit: { abnormal: boolean; prevBootAt: number | null; lastCleanExitAt: number | null } | null;
}

export interface FirstbootScanInput {
  dataDir: string;
  orgDir: string;
  /** 注入存储画像（测试面）；缺省现算 storageStatus()。 */
  storage?: StorageStatus;
  /** 单文件解析预算字节（缺省 256MB——防异常巨档拖死；超帽降 warn 如实「未验」）。 */
  maxScanBytes?: number;
  now?: number;
}

// ---------- 只读解析工具 ----------

type ParseVerdict =
  | { state: "ok" }
  | { state: "missing" }
  | { state: "skipped"; size: number }
  | { state: "bad"; size: number; error: string };

function verdictOf(path: string, maxBytes: number): ParseVerdict {
  let size = 0;
  try { size = statSync(path).size; } catch { return { state: "missing" }; }
  if (size > maxBytes) return { state: "skipped", size };
  try { JSON.parse(readFileSync(path, "utf8")); return { state: "ok" }; } catch { return { state: "bad", size, error: "解析失败或不可读" }; }
}

/** 定位读文件头 N 字节（O_RDONLY fd 位置读——不整读、不开写、WAL 活库零触碰）。 */
function readHeader(path: string, bytes: number): Buffer | null {
  let fd: number | null = null;
  try {
    if (statSync(path).size < bytes) return null;
    fd = openSync(path, "r");
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return n === bytes ? buf : null;
  } catch { return null; } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* 关闭失败无证据面影响 */ } }
  }
}

type NdjsonVerdict =
  | { state: "ok"; size: number }
  | { state: "missing" }
  | { state: "skipped"; size: number }
  | { state: "bad"; size: number; error: string };

/** ndjson 逐行完整性（0 空行容忍——尾部换行合法）。超帽=skipped（如实「未验」，不谎报 ok）。 */
function scanNdjson(path: string, maxBytes: number): NdjsonVerdict {
  let size = 0;
  try { size = statSync(path).size; } catch { return { state: "missing" }; }
  if (size > maxBytes) return { state: "skipped", size };
  let badLines = 0, firstBadLine = 0, lineNo = 0;
  try {
    const text = readFileSync(path, "utf8");
    for (const line of text.split("\n")) {
      lineNo++;
      const t = line.trim();
      if (!t) continue;
      try { JSON.parse(t); } catch { badLines++; if (!firstBadLine) firstBadLine = lineNo; }
    }
  } catch {
    // 读取面失败（EACCES/EISDIR 等）：只报基名+定性，不落原始错误串——审查 P2：
    // e.message 可能携带绝对路径/内容摘录，违反「报告只引基名」密钥纪律
    return { state: "bad", size, error: "读取失败（损坏或不可读）" };
  }
  return badLines > 0 ? { state: "bad", size, error: `${badLines} 行损坏（首个：第 ${firstBadLine} 行）` } : { state: "ok", size };
}

function mb(n: number): string { return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${n}B`; }

function fmtAt(at: number | null): string {
  if (!at) return "—";
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 批量判一个文件组的可读性：全 ok→null；有坏→红项；有超帽→并入 detail（黄）。
 *  missing 不计——各文件并非每台装机都有（按需落盘）。 */
function groupVerdict(base: string, files: string[], maxBytes: number): { bad: string[]; skipped: string[] } {
  const bad: string[] = [], skipped: string[] = [];
  for (const f of files) {
    const v = f.endsWith(".ndjson") ? scanNdjson(join(base, f), maxBytes) : verdictOf(join(base, f), maxBytes);
    if (v.state === "bad") bad.push(`${f}（${"error" in v ? v.error : "?"}）`);
    else if (v.state === "skipped") skipped.push(`${f}（${mb(v.size)} 超帽）`);
  }
  return { bad, skipped };
}

// ---------- 主扫描 ----------

export function runFirstbootCheck(input: FirstbootScanInput): FirstbootReport {
  const now = input.now ?? Date.now();
  const maxBytes = input.maxScanBytes ?? 256 * 1024 * 1024;
  const { dataDir, orgDir } = input;
  const storage = input.storage ?? storageStatus();
  const checks: FirstbootCheckItem[] = [];
  const fresh = isFreshInstall(dataDir);

  // ① 存储读档与降级（DEV-39 storageStatus 单源聚合——本层只判级不定性）
  {
    const kv = `读档 ${storage.readMode} · 实效 ${storage.effectiveReadMode} · 驱动 ${storage.driver} · 写档 ${storage.writeMode} · 导入 ${storage.sessionImport} · boot 读源 ${storage.bootFrom}` +
      (storage.envFile.file ? ` · env 文件 ${storage.envFile.file}（${storage.envFile.keys.length} 键）` : " · 无 env 文件");
    if (storage.effectiveReadMode === "json" && storage.readMode !== "json") {
      // 审查 P2（密钥纪律）：降级原因串可能带绝对路径——嵌套路径形一律塌缩为 <path>
      const reason = storage.degraded ? storage.degraded.reason.replace(/\/(?:[\w.\-]+\/)+[\w.\-]*/g, "<path>") : "";
      checks.push({
        id: "storage-mode", level: "red",
        title: "存储已降级：SQLite 不可用，读写实效落 json 档",
        detail: kv + (reason ? ` · 降级原因：${reason}` : ""),
        advice: storage.readMode === "shadow"
          ? "shadow 档读值本就以 json 为准（行为不受降级影响）；SQLite 恢复需查驱动/ABI 错配，重启不必然修复"
          : "建议重启 relay 尝试恢复 SQLite；反复出现查 embedded-relay.log 的 [read-mode]/[storage-boot] 行（常见：sqlite 驱动与 node 档位错配）",
      });
    } else if (storage.readMode === "json") {
      checks.push({
        id: "storage-mode", level: "warn",
        title: "读档显式钉在 json（回退档）",
        detail: kv,
        advice: "如非刻意回退，移除 CCR_STORAGE_READ_MODE=json 后重启 relay 即回 sqlite 主档",
      });
    } else {
      checks.push({ id: "storage-mode", level: "ok", title: storage.readMode === "shadow" ? "存储影子比对期（返回值以 json 为准，差异只报告）" : "存储主档 sqlite 正常", detail: kv });
    }
  }

  // ② SQLite 库文件完整性（只读文件头 16 字节魔数——不开库，WAL 活库零触碰）
  if (storage.readMode !== "json") {
    const dbPath = join(dataDir, "cc-deck.sqlite3");
    const header = readHeader(dbPath, 16);
    const magicOk = header !== null && header.toString("latin1").startsWith("SQLite format 3\0");
    let walBytes = 0;
    try { walBytes = statSync(dbPath + "-wal").size; } catch { /* 无 wal=正常（checkpoint 后缺席） */ }
    if (header === null) {
      if (fresh) {
        // 新装基线：库由存储层 boot 后按需建库灌数据（读前触发 lazy ensure）——纯目录体检不判红。
        checks.push({ id: "sqlite-file", level: "ok", title: "新装环境库未创建", detail: "首启 boot 后由存储层自动建库" });
      } else {
        checks.push({
          id: "sqlite-file", level: "red",
          title: "SQLite 库文件缺失或过小",
          detail: `cc-deck.sqlite3 无法读到 16 字节文件头（sqlite 主档下应存在）`,
          advice: "重启 relay 让存储层按缺库路径自愈；若已有数据且目录存在手工备份，先备份再处置",
        });
      }
    } else if (!magicOk) {
      checks.push({
        id: "sqlite-file", level: "red",
        title: "SQLite 库文件头损坏（疑似截断/覆写）",
        detail: `cc-deck.sqlite3 文件头魔数不匹配（预期 "SQLite format 3"）`,
        advice: "不要再打开该库——先整目录备份，再从 data/ 下 pre-cutover 备份或外部备份恢复",
      });
    } else if (walBytes > 512 * 1024 * 1024) {
      checks.push({ id: "sqlite-file", level: "warn", title: `SQLite WAL 偏大（${mb(walBytes)}）`, detail: "WAL 长期不收缩会拖慢读并占磁盘", advice: "重启 relay 触发 checkpoint 收缩；持续增长再排查长事务" });
    } else {
      checks.push({ id: "sqlite-file", level: "ok", title: "SQLite 库文件头正常", detail: walBytes ? `wal ${mb(walBytes)}` : "无 wal（checkpoint 后常态）" });
    }
  }

  // ③ 存量会话数据可读性（events.ndjson=会话卡回放唯一事实源）
  {
    const v = scanNdjson(join(dataDir, "events.ndjson"), maxBytes);
    if (v.state === "missing") {
      checks.push(fresh
        ? { id: "events-ndjson", level: "ok", title: "事件流未产生（新装环境常态）", detail: "首启自检对新装只验基线，不判缺" }
        : { id: "events-ndjson", level: "warn", title: "events.ndjson 缺失", detail: "非新装环境事件流缺席——会话卡回放将无数据", advice: "确认 data 目录是否被挪动/换源；不要手工补造该文件" });
    } else if (v.state === "ok") {
      checks.push({ id: "events-ndjson", level: "ok", title: "存量事件流逐行可读", detail: fresh ? "新装环境（当前为空或少量）" : `已逐行 JSON 校验通过（${mb(v.size)}）` });
    } else if (v.state === "skipped") {
      checks.push({ id: "events-ndjson", level: "warn", title: `事件流超出扫描预算（${mb(v.size)}），跳过逐行校验`, detail: "完整性未验，不谎报通过", advice: "如怀疑损坏，用本地脚本分段校验后再判" });
    } else {
      checks.push({
        id: "events-ndjson", level: "red",
        title: "存量事件流存在损坏行",
        detail: `events.ndjson ${v.error}（${mb(v.size)}）`,
        advice: "先整目录备份；损坏行会影响重启回放——把本报告连同时间发给维护会话排查，不要手工编辑该文件",
      });
    }
  }

  // ④ 会话/通知域 JSON 存储（dataDir 面）
  {
    const { bad, skipped } = groupVerdict(dataDir, [
      "child-sessions.json", "pinned-sessions.json", "notifications.json", "decision-notifications.json",
      "deliverables.json", "title-overrides.json", "settings.json", "engine-profiles.json", "allow-rules.json", "relay-devices.json",
    ], maxBytes);
    if (bad.length) {
      checks.push({
        id: "session-stores", level: "red",
        title: "会话/通知域存储存在损坏或不可读文件",
        detail: bad.join("；"),
        advice: "先整目录备份；单文件损坏可把该文件改名挪走（报告哪坏挪哪），让 relay 按缺文件路径重建——数据不可恢复部分以备份为准",
      });
    } else if (skipped.length) {
      checks.push({ id: "session-stores", level: "warn", title: "部分存储文件超出扫描预算未验", detail: skipped.join("；") });
    } else {
      checks.push({ id: "session-stores", level: "ok", title: "会话/通知域 JSON 存储全部可读", detail: "在盘文件逐个 JSON 解析通过（缺项=按需落盘未产生，不判缺）" });
    }
  }

  // ⑤ 组织账（orgDir 面：派单台账/看板/确认）
  {
    const { bad, skipped } = groupVerdict(orgDir, [
      "org.json", "projects.json", "confirms.json", "dispatch-queue.json",
      "dispatch-log.ndjson", "boards-journal.ndjson", "rules.json",
    ], maxBytes);
    let boards = 0;
    try { boards = readdirSync(join(orgDir, "boards")).length; } catch { /* 无 boards 目录=新装常态 */ }
    if (bad.length) {
      checks.push({
        id: "org-store", level: "red",
        title: "组织账存储存在损坏或不可读文件",
        detail: bad.join("；"),
        advice: "先整目录备份；boards-journal/dispatch-log 损坏影响派单恢复——连同本报告交维护会话处置，不要手工修剪",
      });
    } else if (skipped.length) {
      checks.push({ id: "org-store", level: "warn", title: "部分组织账文件超出扫描预算未验", detail: skipped.join("；") });
    } else {
      checks.push({ id: "org-store", level: "ok", title: "组织账存储全部可读", detail: boards ? `在盘文件解析通过（boards 目录 ${boards} 项）` : "在盘文件解析通过" });
    }
  }

  // ⑥ 配置键缺失检测（token/bridge-token=配对与 hooks 桥的两根支柱）
  {
    const missing: string[] = [];
    const empty = (p: string) => { try { return readFileSync(p, "utf8").trim().length === 0; } catch { return true; } };
    if (empty(join(dataDir, "token"))) missing.push("token（设备配对令牌）");
    if (empty(join(dataDir, "bridge-token"))) missing.push("bridge-token（hooks 桥接令牌）");
    if (missing.length && fresh) {
      // 新装基线：令牌在首启 boot 时由 loadConfig 自动补生成——体检经由运行中的 relay
      // 调用时通常已在位；真缺=纯目录体检（测试/工具路径），不判红污化全绿基线。
      checks.push({ id: "config-keys", level: "ok", title: "新装环境令牌未生成", detail: `${missing.join("；")}——首启 boot 时自动补生成` });
    } else if (missing.length) {
      checks.push({
        id: "config-keys", level: "red",
        title: "关键配置键缺失",
        detail: missing.join("；"),
        advice: "重启 relay 会按缺文件路径自动补生成；token 补生后已配对设备需重新配对",
      });
    } else {
      checks.push({ id: "config-keys", level: "ok", title: "关键配置键在位", detail: "token / bridge-token 均存在且非空" });
    }
  }

  // ⑦ 上次退出状态（exit-marker 证据链；异常=黄档+会话列表横幅，红只给当前坏态）
  const evidence = readRunExitEvidence(dataDir);
  const lastExit = evidence ? { abnormal: evidence.abnormal, prevBootAt: evidence.prevBootAt, lastCleanExitAt: evidence.lastCleanExitAt } : null;
  if (!evidence) {
    checks.push({ id: "last-exit", level: "ok", title: "上次退出状态无记录", detail: "首启或旧版升级（本单新增证据链后才有首笔）——不判异常" });
  } else if (evidence.abnormal) {
    checks.push({
      id: "last-exit", level: "warn",
      title: "上次 relay 退出异常（未正常关闭）",
      detail: `上次启动 ${fmtAt(evidence.prevBootAt)} · 最近一次正常关闭 ${fmtAt(evidence.lastCleanExitAt)}——崩溃/被强杀/断电/启动失败形态`,
      advice: "已随本次重启恢复；如反复出现，查 embedded-relay.log 尾部定位退出原因（会话列表横幅可关闭）",
    });
  } else {
    checks.push({ id: "last-exit", level: "ok", title: "上次退出正常", detail: `最近一次正常关闭 ${fmtAt(evidence.lastCleanExitAt)}` });
  }

  const summary = { ok: 0, warn: 0, red: 0 };
  for (const c of checks) summary[c.level === "ok" ? "ok" : c.level === "warn" ? "warn" : "red"]++;

  return { generatedAt: now, freshInstall: fresh, checks, summary, lastExit };
}
