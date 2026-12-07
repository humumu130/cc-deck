// ---------- 读模式三档开关与影子比对引擎（M11-G1） ----------
// 三端读入口从「只有 JSON」走向「JSON/SQLite 可切换+影子验证期」。三档语义（验收锚）：
//   sqlite（默认） 读入口走 SQLite（导入器灌好的表），表直读不经过 JSON——2026-10-06
//                 SQLITE-FLIP 翻转（用户拍板；CUT-1 六闸全绿+读税双清 #136/#139 前置）。
//   json          回滚档：现状原样——走旧 JSON 读路径，SQLite 零参与（不建库、不开端口）。
//                 显式 CCR_STORAGE_READ_MODE=json 即钉回旧档（回退通道，见 §6 回退路径）。
//   shadow        返回值以 JSON 为准（三端行为零改变），旁路读 SQLite 对比，差异只报告不修改。
//
// 环境承载：CCR_STORAGE_READ_MODE（READ_MODE_ENV）。无效值 fail-fast 抛错（resolveReadMode
// 在任何档位下都先解析——静默回退会让配置 typo 长期潜伏，派单明确禁止）；缺省=不设
// env 恒为 sqlite 档（2026-10-06 翻转；env 词表三值与 fail-fast 语义零改动）。
//
// 双读截止计划：闸门判据（shadow 长清零等六条）/冷备份/回退路径唯一权威见
// docs/v2-dual-read-cutover.md（M11-H2）——缺省已于 2026-10-06 翻转为 sqlite（用户拍板
// 执行单 SQLITE-FLIP），本层不内建任何自动切换。
//
// 三条铁律（违反任一=P1）：
//   1. shadow 只报告差异不改旧读：shadow 档返回值与 json 档逐字节一致；差异落
//      <dataDir>/shadow-diff.ndjson（结构化行），整文件重写=最新一轮完整快照（同差异
//      不重复刷屏的幂等口径：文件内容恒等于最近一轮，重跑同态产出逐字节一致）。
//   2. 旧 JSON 永不被影子写覆盖：本层零写旧 JSON store；写路径仍走原写者（本单不碰写面）。
//   3. sqlite 档读面=表直读：数据由七导入器负责灌（importAllForShadow 薄聚合，读前触发
//      lazy ensure——导入器自身 checkpoint 快进保证二次调用近零开销；boot 期挂钩留 G2）。
//
// 影子比对范围（首期口径，防铺开——逐字段全量 diff 是 G2 parity 报告的单）：
//   七域=group/task/dispatch/notification/acceptance/artifact/lesson，三级对账：数量+键集+抽样
//   字段（group.tier/status、dispatch.status、lesson.tags 逐值）。差异类别枚举（定稿）：
//     missing-in-sqlite  JSON 侧有、SQLite 侧无（键级）
//     missing-in-json    SQLite 侧有、JSON 侧无（键级）
//     value-mismatch     两侧同键但抽样字段值不等
//     count-mismatch     两侧数量不等
//     shadow-error       影子侧（读库/对比）本身异常——报告面绝不让异常冒泡进读路径
//   降级备案（合成键/有损映射域不可直接键集对账，留 G2）：
//     · notification：导入 id 是跨源归并合成键（E1 sha12 词根），源侧无法独立重算——首期
//       只做数量口径。M12-8 FIX-1 修正源读法：源=data/notifications.json（{notifications:[…]}
//       包裹形）+ data/decision-notifications.json（裸数组），json 面=两源合法条目（key/kind/
//       created_at 三项过验）distinct key 数（对齐 import-notification 的 byKey 归并=表行数来源；
//       同 key 跨源归并计 1）。此前误读 notifications.ndjson+decision-ledger.ndjson（文件名+
//       格式双错位，两件不存在→json 面恒 0→有通知场景必报 count-mismatch）。
//     · artifact：键是 (source_id, normalized_path) 复合键且归一函数未导出——首期只做
//       数量+按 source_id 分组数量。
//     · task：键集对账做 tasksDir 文件 stem vs 表 external_task_file_id（task_ref 复合串
//       的文件段，D1 词根）。
//     · dispatch：表侧段 id `<id>#r<N>` 剥离段尾后对账（D2 重投段链；知会 J/D2：按行 id
//       对账，不要求段链对齐）。
//     · acceptances：表 id=文件 stem（32hex 词表）∪ 文件内 id 字段，两侧直对。
//   接线域（confirm）：七域外的接线读函数（readConfirms 三档接线），影子档用投影级结构
//   对比（同一 diff 行格式，domain="confirm"）。
//
// 投影级对比（接线 shadow 档）：对比「JSON 侧返回值 vs SQLite 投影返回值」——能抓投影器
// 错误与直接改库（验收 1 的人为差异面）。已知有损映射面（投影不可逐字段还原源，备案）：
//   · ProjectGroup.parked_at/archived_at 无表列——投影缺省 undefined；
//   · ProjectsFile.trust_light 无表列——投影缺省 false（影子档会正确报 value-mismatch
//     暴露缺口；sqlite 档 isLightConfirmTrusted 读面返回 false 是已知限制）；
//   · DispatchEntry.target 经 member 归因映射（值域 session id→member id），源值原串无表
//     列——投影 target=target_member_id（无归因=""）；
//   · DispatchEntry.project_anchor 无表列——投影缺省 undefined；
//   · confirms 投影顺序对齐源写形（pending 段在前 created_at 升序+decided 段在后，表无
//     源写侧 200 条截断语义——超 200 decided 的库投影为全量，源侧被写者截断）。
//
// 目录纪律：port 层不读 CCR_*（port.ts 头注）；本层是「读模式层」，只读两个钦定 env——
// READ_MODE_ENV（本单职责）+缺省目录解析（dataDir=CCR_DATA_DIR ?? <cwd>/data、orgDir=
// CCR_ORG_DIR ?? ~/.cc-deck/org，与 config.ts/org.ts 口径同式，集中在此一处）；接线原点
// 可显式传 dirs 覆盖（测试注入路径）。
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { StoragePort } from "./port.js";
import { assertTestNotTouchingProd } from "../test-data-guard.js"; // DL-P1-9 补位（DEV-127 审查 P2-1）：read-mode 存储入口闸
import { createSqlitePort, loadSqliteDriver, resetSqliteDriverForTest } from "./sqlite.js";
import { runMigrations } from "./migrator.js";
import { readCheckpoint, writeCheckpoint } from "./checkpoint.js";
import { statThenRead } from "./import-util.js";
import { importOrg, ORG_IMPORT_SCHEMA_VERSION } from "./import-org.js";
import { importNotifications } from "./import-notification.js";
import { importSessionTask } from "./import-session-task.js";
import { importAcceptance } from "./import-acceptance.js";
import { importArtifacts } from "./import-artifact.js";
import { importDispatchLesson } from "./import-dispatch-lesson.js";
import { importBoardTask } from "./import-board-task.js";
import { migrations } from "./schema.js";
import type { BoardEntry, OrgConfirm, ProjectGroup } from "../projects.js";
import type { DispatchEntry } from "../org.js";

/** 读模式环境变量名。 */
export const READ_MODE_ENV = "CCR_STORAGE_READ_MODE";

export type StorageReadMode = "json" | "sqlite" | "shadow";
const READ_MODES: readonly StorageReadMode[] = ["json", "sqlite", "shadow"];

/** 影子差异落账文件名（<dataDir>/shadow-diff.ndjson，整文件重写幂等口径）。 */
export const SHADOW_DIFF_FILE = "shadow-diff.ndjson";

/** 影子档对比节流：同域冷却窗内不重复对比（读入口高频触发的性能税对策；备案口径）。 */
const SHADOW_DIFF_COOLDOWN_MS = 2000;

/** 单轮单域差异行上限（超大结构的报告面防爆量；超出记一行 truncated 摘要，备案）。 */
const MAX_DIFF_ROWS_PER_DOMAIN = 200;

/** 解析读模式：undefined/空="sqlite"（2026-10-06 SQLITE-FLIP 翻转，用户拍板；回滚=显式
 * CCR_STORAGE_READ_MODE=json 钉回旧档，回退通道长期健在）；词表严格匹配（trim 后）；
 * 无效值 fail-fast 抛错。 */
export function resolveReadMode(raw: string | undefined | null): StorageReadMode {
  if (raw === undefined || raw === null || raw.trim() === "") return "sqlite";
  const v = raw.trim();
  if ((READ_MODES as readonly string[]).includes(v)) return v as StorageReadMode;
  throw new Error(`[read-mode] 无效 ${READ_MODE_ENV}="${raw}"（有效值：${READ_MODES.join("/")}）——boot fail-fast，不静默回退`);
}

/** 当前读模式（每次读入口调用时解析——无效值在任何档位下都抛）。 */
export function currentReadMode(): StorageReadMode {
  return resolveReadMode(process.env[READ_MODE_ENV]);
}

// ---------- 目录解析（缺省口径集中处，见头注「目录纪律」） ----------

export interface ReadModeDirs {
  /** 数据目录（库文件 cc-deck.sqlite3 / events.ndjson / acceptances / deliverables.json 所在）。 */
  dataDir: string;
  /** 组织目录（projects.json / confirms.json / dispatch-log.ndjson / boards）。 */
  orgDir: string;
  /** 任务目录根（<session-uuid>/<task-id>.json 两层形态；唯一事实源=用户家 ~/.claude/tasks
   *  ——Claude Code 任务店根，与 relay dataDir 无关）。 */
  tasksDir: string;
}

export function resolveDirs(override?: Partial<ReadModeDirs>): ReadModeDirs {
  const dataDir = override?.dataDir ?? process.env.CCR_DATA_DIR ?? join(process.cwd(), "data");
  return {
    dataDir,
    orgDir: override?.orgDir ?? process.env.CCR_ORG_DIR ?? join(homedir(), ".cc-deck", "org"),
    // #292R 根修（task 表 0 行）：原缺省把 tasks 拼在 relay 数据目录下
    //（旧值=data 目录下拼 tasks 子目录——不存在，实测 0 文件），而 task 唯一事实源是用户家
    // ~/.claude/tasks（导入器头注 :2 自述；实测 2097 文件）——缺省值指向空目录，导入器
    // 段 2「清 task 域重灌 0 行」恒产出空表（生产 checkpoint 实勘：data/tasks 键
    // lineCount=0 记账在案）。非设计性停灌（CCR_SESSION_IMPORT 只停 session 域，
    // task 照灌——import-session-task.ts :476 注释）。修=缺省对齐事实源 + 补
    // CCR_TASKS_DIR env 口径（对齐 dataDir/orgDir 双 override 惯例，沙盒/迁移可指它处）。
    tasksDir: override?.tasksDir ?? process.env.CCR_TASKS_DIR ?? join(homedir(), ".claude", "tasks"),
  };
}

// ---------- sqlite 可用性降级（#158 批1 纵深防御） ----------
// 根因背景见 sqlite.ts 头注（Windows 包携 darwin-arm64 二进制 → dlopen 失败炸进程）。
// 降级语义：CCR_STORAGE_READ_MODE 三档语义零改（json 仍钉旧档、无效值仍 fail-fast）——
// 仅当配置要求 sqlite/shadow 而原生驱动加载失败（或建库/迁移失败）时，读面自动落回
// json 档并打一次醒目告警（含原因/错误码/平台），进程不因存储层伤而 boot 失败或
// 僵尸化（8787 必须照常监听）。写面（org/projects 落盘）本就走 JSON，不受影响。

let degradationNotified = false;

/** R-3 降级可见性（DEV-39 清单4）：降级事实的结构化台账——此前降级只打一次 console
 * 横幅（进程内可见），外部面（/health、patrol）无从得知「当前是否降级态、为何降级」
 * ——11-24 生产降级多日才被夜审视出的盲区本体。warning 面与状态面同点写入，永不分离。 */
let lastDegradation: { reason: string; code: string | null; context: string; at: number } | null = null;

/** 降级事实读取口（storageStatus()/patrol 消费；测试面同用）。null=未降级。 */
export function lastSqliteDegradation(): { reason: string; code: string | null; context: string; at: number } | null {
  return lastDegradation;
}

/** 降级告警（每进程一次，防读入口高频触发刷屏）：醒目横幅含原因/错误码/平台/配置档位。 */
function warnSqliteDegradedOnce(reason: string, code: string | null, context: string): void {
  if (degradationNotified) return;
  degradationNotified = true;
  lastDegradation = { reason, code, context, at: Date.now() };
  console.error(`[read-mode] ⚠️  sqlite 不可用，已降级 json 档（${context}；错误码 ${code ?? "无"}；平台 ${process.platform}-${process.arch}）`);
  console.error(`[read-mode] ⚠️  原因: ${reason}`);
  console.error(`[read-mode] 读面行为同 CCR_STORAGE_READ_MODE=json，relay 继续启动（8787 照常监听）——修复原生二进制后自动恢复 sqlite 档`);
}

/**
 * boot 期驱动探测（index.ts 启动序列调用，#158 批1）：sqlite/shadow 档下驱动加载失败
 * 即先打降级横幅（不等首个读入口触发，启动日志必见）；json 档零 SQLite 参与直接跳过；
 * 正常路径零输出（mac sqlite 档行为零变化）。无效模式值在此 fail-fast（与读入口同语义，
 * 只是提前到 boot 最前）。
 */
export function probeSqliteDriverAtBoot(): void {
  const mode = currentReadMode();
  if (mode === "json") return;
  const driver = loadSqliteDriver();
  if (driver.ok) return;
  warnSqliteDegradedOnce(driver.error ?? "unknown", driver.code, `boot 探测：配置档位 ${mode}，驱动加载失败`);
}

/** 测试面：降级告警是否已触发（一次性标志的可观测锚）。 */
export function isSqliteDegradationNotifiedForTest(): boolean {
  return degradationNotified;
}

/** 测试面：重置降级一次性标志（隔离断言「某操作自身不触发降级」用——批2 test-c2 P3e）。 */
export function resetSqliteDegradationFlagForTest(): void {
  degradationNotified = false;
}


// ---------- store 惰性单例：open + migrate + 灌库（铁律 3 读前触发） ----------

const portCache = new Map<string, StoragePort>();

/** DL-P1-9 补位（DEV-127 审查 P2-1，DEV-136 落地）：ensureStore 家族是 config.resolveDataDir
 * 与 org.orgDir 之外的第三个目录解析消费面——此前不经 assertTestNotTouchingProd，未钉
 * CCR_ORG_DIR/CCR_DATA_DIR 的测试进程直触存储时静默消费生产源（DEV-127 同类通道：org 34
 * 文件+tasks 3562 文件全量灌进沙盒库，3.4-8s 事件循环占压打断断言窗）。闸立在 store 入口
 * 而非 resolveDirs 本体：纯字符串解析面（test-sqlite-task §D 缺省锚）不拦，落库/导入面才拦；
 * 生产/子进程面零成本（looksLikeTestRunner 先短路）。tasksDir 缺省=~/.claude/tasks 在生产家
 * （~/.cc-deck）边界外——该值结构性静默，tasks 面防线仍是钉位纪律（pinSandbox/审计表）。 */
function assertDirsNotTouchingProd(dirs: ReadModeDirs): void {
  assertTestNotTouchingProd("dataDir", dirs.dataDir);
  assertTestNotTouchingProd("orgDir", dirs.orgDir);
  assertTestNotTouchingProd("tasksDir", dirs.tasksDir);
}

/** 取（或建）dataDir 对应的 store 端口：open→migrate→importAllForShadow。每次调用都保证账
 * 灌到当前（READMODE-FIX）：缓存命中分支同样跑导入聚合——checkpoint 幂等快进（源
 * mtime/lineCount 未变时仅 observe 成本，近零开销），写侧（org.ts 派单台账/boards 经验回流）
 * 追加后同进程读面即见新账。缘由注：P81-5 审计写面（permission-audit auditStore）引入首个
 * 链路中途消费者后，「冷启动一次性灌账」前提失效——端口缓存若跳过导入，长驻进程
 * sqlite/shadow 档读面将永远停在首建快照（P81-6FIX B1 备案，Leader 裁定修）。 */
export function ensureStore(dirs: ReadModeDirs): StoragePort {
  assertDirsNotTouchingProd(dirs); // DL-P1-9 补位：导入通道入口闸（缓存命中分支同拦）
  const cached = portCache.get(dirs.dataDir);
  if (cached) {
    // sqlitefix（P0·1104 用户实锤「启动 1-2min 未启动+断连难重连」/test.97 撤回根修）：
    // 源签名短路——原「命中缓存仍同步 importAllForShadow（幂等快进近零开销）」实测
    // 为秒级主线程占用（七域 observe 查询+orgRescanPending 十表扫描——PM sample 实锤
    // sqlite3VdbeExec/vdbeCompareMemString 全表排序），test.97 三定时器（patrol/watch-feed/
    // pr-comment-trigger）周期摸读路径→反复触发→事件循环打爆（全 URL 8s/请求+CPU 100%
    // 单核）。修：stat 源文件集拼签名（~30 次 stat<5ms），未变直接回缓存端口（读路径零
    // 同步导入）；变了才快进导入（外部写者 CLI 直写文件 mtime 即变，新鲜度语义保持——
    // P81-6FIX B1「中途消费者见新账」前提不破）。
    const sig = shadowSourcesSig(dirs);
    if (shadowSigCache.get(dirs.dataDir) === sig && !shadowDirty.has(dirs.dataDir)) return cached;
    // sqlitefix 二段（bench 实测补刀）：源变更后的同步导入在 20k 行台账库上实测 ~29s
    // 主线程占用——哪怕只发生在「写后首读」也堵事件循环（writeDispatchToDb 的 setImmediate
    // 链同占主线程）。改后台单飞导入：读路径**恒零同步导入**（dirty 标记+setImmediate 合并
    // 调度，同窗多次失配只跑一轮）；读面滞后 ≤ 导入时长（生产 events 17MB 量级为秒级一次性，
    // 对比修复前每读都堵——主诉「启动慢/断连难重连」根治；导入耗时本身优化入 #45 债）。
    scheduleShadowImport(cached, dirs, sig);
    return cached;
  }
  const port = createSqlitePort({ dataDir: dirs.dataDir });
  port.open();
  runMigrations(port, migrations);
  portCache.set(dirs.dataDir, port);
  // bootfast3（t-e23febf2 刀 B）：首建导入改后台 chunked——原同步 importAllForShadow 在
  // 「checkpoint 失配→org 联动十表全清→全量重灌」形态（30MB events+2375 文件）同步霸占
  // 事件循环 1-2.5min（listen 后 HTTP 000——bootfast2 只保 listen 不保事件循环活性，每次
  // 重启首读都走本冷路径=用户每次重启必撞）。改后台让出跑：窗内读面经 isShadowImportPending
  // 走 json 权威兜底（sqlitefix 既有机制），导入完自动切 sqlite 权威；「返回 port 即已灌」
  // 的旧同步语义退役——依赖该语义的同步断言测试统一补 flushShadowImportForTest 栅栏。
  scheduleShadowImport(port, dirs, shadowSourcesSig(dirs));
  return port;
}

/** sqlitefix 二段：后台导入单飞调度——dirty 标记 + setImmediate 合并（同 dataDir 同窗
 * 只跑一轮）；完成后原子推进签名+清 dirty。首建（ensureStore 冷路径）仍同步（boot 期
 * 可接受——portCache 建立前无并发读）。 */
const shadowDirty = new Set<string>();
const shadowInflight = new Set<string>();
function scheduleShadowImport(port: StoragePort, dirs: ReadModeDirs, sig: string): void {
  if (shadowInflight.has(dirs.dataDir)) { shadowDirty.add(dirs.dataDir); return; }
  shadowInflight.add(dirs.dataDir);
  shadowDirty.add(dirs.dataDir);
  setImmediate(() => {
    void (async () => {
    try {
      const t0 = Date.now();
      // bootfast3（t-e23febf2 刀 B）：chunked 让出跑——「后台 setImmediate」≠异步：
      // better-sqlite3 同步链照样霸占事件循环（实产 HTTP 000 主诉根——修前本回调内
      // 同步 importAllForShadow 全量重灌 1-2.5min 无让出）。yieldFn 每批/每域让出一拍，
      // 导入期 HTTP/WS 回调仍有处理窗（验收场景 2：强制全清重灌窗 /health 全程 200）。
      const failures = await importAllForShadow(port, dirs, { yieldFn: () => new Promise<void>((r) => setImmediate(r)) });
      shadowSigCache.set(dirs.dataDir, sig);
      // sqlitefix R1-P0 双保险③：导入完成即失效 dispatch 域缓存——库已追平，下读重查落
      // 新行（防「导入完成前的查询结果」被守卫②拒缓存后仍残留旧命中——双保险闭环）。
      for (const k of [...dispatchReadCache.keys()]) if (k.startsWith(dirs.dataDir + "\u0000")) dispatchReadCache.delete(k);
      // sqlitefix R1-P2③：域失败退避可见性——失败不静默（原签名照常推进=失败域停留旧
      // 快照无人知）。一次性汇总告警（同 dataDir 去重 60s），签名照推（成功域生效），
      // 失败域由下轮源变更自愈重试。
      if (failures.length) reportImportFailureOnce(dirs.dataDir, failures);
      const ms = Date.now() - t0;
      if (ms > 50) console.warn(`[read-mode] 影子导入快进 ${ms}ms（后台异步——源变更触发，超 50ms 观测闸）`);
    } catch (err) {
      console.warn("[read-mode] 后台影子导入失败（读面停在上一快照，下次读重试）：", err instanceof Error ? err.message : String(err));
    } finally {
      shadowInflight.delete(dirs.dataDir);
      shadowDirty.delete(dirs.dataDir);
      // sqlitefix-R1 P0 保险③：导入收尾失效 dispatch 域缓存——窗内任何直调口已写
      // 的条目（防漏网）随导入完成一并作废，新签名下的下次读重查已追平的库。
      dispatchReadCache.clear();
    }
    })();
  });
}

/** sqlitefix R1-P2③：域导入失败一次性汇总（60s 去重——替代每读一条 warn 刷屏）。 */
const importFailNotedAt = new Map<string, number>();
function reportImportFailureOnce(dataDir: string, failures: { domain: string; error: string }[]): boolean {
  const now = Date.now();
  const last = importFailNotedAt.get(dataDir) ?? 0;
  if (now - last < 60_000) return false;
  if (importFailNotedAt.size > 50) importFailNotedAt.clear();
  importFailNotedAt.set(dataDir, now);
  console.warn(`[read-mode] 影子导入 ${failures.length} 域失败（${failures.map((x) => x.domain).join("/")}；下轮源变更自愈重试）: ${failures[0]?.error ?? ""}`);
  return true;
}

/** sqlitefix：后台导入过渡窗判定（viaReadMode 走 json 权威的依据）。 */
export function isShadowImportPending(dataDir: string): boolean {
  return shadowDirty.has(dataDir);
}

/** sqlitefix 测试面：等后台导入收尾（CI「写→读→直查库」链的同步栅栏——
 * autorevive/sqlite-resilience 类测试写源后立即断言库行/投影态时调用）。 */
export async function flushShadowImportForTest(dataDir?: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (dataDir ? !shadowDirty.has(dataDir) && !shadowInflight.has(dataDir) : shadowDirty.size === 0 && shadowInflight.size === 0) return;
    await new Promise<void>((r) => setTimeout(r, 20));
  }
}

/** sqlitefix：影子导入源文件集（七域 importer 源的全拼——org 三源/events.ndjson/
 * dispatch-log.ndjson/boards-journal.ndjson/deliverables.json 精确 stat + tasks/
 * acceptances/boards 目录内容遍历（文件内改目录 mtime 不变——必须逐文件））。 */
const shadowSigCache = new Map<string, string>();
function statSigOf(p: string): string {
  try {
    const st = statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "-";
  }
}
function shadowSourcesSig(dirs: ReadModeDirs): string {
  const parts: string[] = [];
  const file = (p: string) => parts.push(statSigOf(p));
  for (const f of ["org.json", "projects.json", "confirms.json", "dispatch-log.ndjson", "boards-journal.ndjson"]) file(join(dirs.orgDir, f));
  file(join(dirs.dataDir, "events.ndjson"));
  file(join(dirs.dataDir, "deliverables.json"));
  // sqlitefix R1-P2①（A 审）：notification 域两源入签名（import-notification.ts 两源——
  // 原漏=该两文件变化永不触发重导入；今天无 sqlite 权威读面故曾列 P2，契约补全）
  file(join(dirs.dataDir, "notifications.json"));
  file(join(dirs.dataDir, "decision-notifications.json"));
  const dirFiles = (d: string, ext: string) => {
    try {
      for (const e of readdirSync(d)) if (e.endsWith(ext)) file(join(d, e));
    } catch { /* 目录缺席=空贡献 */ }
  };
  dirFiles(join(dirs.orgDir, "boards"), ".json");
  dirFiles(join(dirs.dataDir, "acceptances"), ".json");
  // sqlitefix R1-P2②（B 审实勘 224dir/2142json）：tasksDir 两层形态——顶层全目录，原
  // 一层 dirFiles 恒零贡献。修=两层廉价信号：每 sid 目录（mtimeMs+内 .json 计数）——
  // ~224 目录 stat+readdir（非 2142 文件逐 stat），命中面成本主张保持（B 修法建议采
  // 纳「廉价信号」路线而非递归全扫）。
  if (dirs.tasksDir) {
    try {
      for (const e of readdirSync(dirs.tasksDir)) {
        const sidDir = join(dirs.tasksDir, e);
        try {
          const st = statSync(sidDir);
          if (!st.isDirectory()) { parts.push(statSigOf(sidDir)); continue; }
          let n = 0;
          for (const t of readdirSync(sidDir)) if (t.endsWith(".json")) n++;
          parts.push(`${e}@${st.mtimeMs}#${n}`);
        } catch { parts.push(`${e}@-`); }
      }
    } catch { /* 根缺席=空贡献 */ }
  }
  return parts.join("|");
}

/** #292-B2 写口事务端口：与 ensureStore 同建（open→migrate→cache）但**不触发导入**——
 * 写事务（withOrgWriteTx）持锁期间不得进入导入面：importAllForShadow 的 org 重扫联动
 * 分支自持 begin（嵌套事务=端口编程错误），且域清重灌不宜进业务锁域。导入追赶由事务
 * commit 之后经 ensureStore 显式执行（批1 write-dispatch 同款导入面语义）。 */
export function ensureStoreQuiet(dirs: ReadModeDirs): StoragePort {
  assertDirsNotTouchingProd(dirs); // DL-P1-9 补位：写口事务端口同闸（dataDir 落生产家=1122 污染面）
  const cached = portCache.get(dirs.dataDir);
  if (cached) return cached;
  const port = createSqlitePort({ dataDir: dirs.dataDir });
  port.open();
  runMigrations(port, migrations);
  portCache.set(dirs.dataDir, port);
  return port;
}

/** orgckpt-P0（DEV-268）：org 源写面重灌待办（orgDir 键）。写口事务内推进 ck 时入列
 * （importOrg 自持事务，嵌套写口事务=编程错误），commit 后由 resyncOrgDomainsAfterCommit
 * 消费（org-write-tx withStorageTx 出口）。 */
const orgWriteResyncPending = new Set<string>();

// ---------- orgckpt-P2（DEV-277）：org 写面重灌持久 intent（org_resync_pending 表） ----------
// 「ck 已随事务 commit 落库、行尚未经重灌落库」的跨重启事实载体（orgDir 键）。与内存
// Set（orgWriteResyncPending）分工：Set 管本进程 commit 后消费（进程死即失），表管
// 硬杀/断电后的 boot 冷路径补刀——窗内两者同生（同事务落标+入列），消费成功同灭
// （清标）。窗本体=commit 落 ck 后到消费口重灌前的毫秒级间隙（同一 JS turn 两条同步
// 语句之间），修前该形态=P0 残留且重启不自愈（ck 持久匹配，快进口恒命中）。

function markOrgResyncPending(port: StoragePort, orgDir: string): void {
  port.exec(
    "INSERT INTO org_resync_pending (org_dir, marked_at) VALUES (?, ?) ON CONFLICT(org_dir) DO UPDATE SET marked_at = excluded.marked_at",
    [orgDir, Date.now()],
  );
}

function orgResyncIntentMarked(port: StoragePort, orgDir: string): boolean {
  // COUNT 按主键过滤恒返一行、n∈{0,1}——用 === 1 精判（空结果不可能形态不误判为有标，
  // 误判一次=无害 forceRescan 补刀，收紧后彻底归零）。
  return port.query<{ n: number }>("SELECT COUNT(*) AS n FROM org_resync_pending WHERE org_dir = ?", [orgDir])[0]?.n === 1;
}

function clearOrgResyncPending(port: StoragePort, orgDir: string): void {
  port.exec("DELETE FROM org_resync_pending WHERE org_dir = ?", [orgDir]);
}

/** orgckpt-P0（DEV-268）：单 orgDir 强制重灌 org 域（写面行落库补齐——五表唯一写者是导入器，
 * 写面只写文件+推 ck，行必须经 importOrg forceRescan 落库）。失败=作废三源 ck＋踢一次后台
 * 全量导入（回落 bootfast3 前「失配→级联重扫」语义=自愈），绝不向上抛（写面已成功，降级安全）。
 * orgckpt-P2（DEV-277）：重灌成功即清持久 intent 标（importOrg 自持事务 commit 后的独立
 * 小事务——清前再崩溃=标幸存，boot 冷路径再补一刀，幂等无害）；失败留标（下轮导入管线
 * 重试+级联自愈兜底）。 */
function resyncOrgDomainNow(dirs: ReadModeDirs, port: StoragePort, srcName: string): void {
  try {
    importOrg(port, dirs.orgDir, { forceRescan: true });
    clearOrgResyncPending(port, dirs.orgDir);
  } catch (err) {
    console.warn(`[read-mode] org 写面重灌失败（${srcName}，作废三源 ck 回落失配重扫自愈）: ${err instanceof Error ? err.message : String(err)}`);
    try {
      const sources = ["org.json", "projects.json", "confirms.json"].map((f) => join(dirs.orgDir, f));
      port.exec("DELETE FROM import_checkpoint WHERE path IN (?, ?, ?)", sources);
      shadowSigCache.delete(dirs.dataDir);
      scheduleShadowImport(port, dirs, shadowSourcesSig(dirs));
    } catch { /* 兜底再失败：ck 已作废，下次读/重启的 ensureStore 走级联重扫（幂等自愈） */ }
  }
}

/** orgckpt-P0（DEV-268）：写口事务 commit 后消费口（org-write-tx 调）。逐 orgDir 强制重灌
 * （Set 天然同 orgDir 去重）；空集零成本（高频通知写口同经此函数，Set 查空即回）。绝不抛。 */
export function resyncOrgDomainsAfterCommit(): void {
  if (orgWriteResyncPending.size === 0) return;
  for (const orgDir of [...orgWriteResyncPending]) {
    try {
      const dirs = resolveDirs({ orgDir });
      const port = ensureStoreQuiet(dirs);
      if (port.inTransaction) continue; // 防御位：他路活事务（正常流程 commit 后必 false）——留列下次 commit 重试
      orgWriteResyncPending.delete(orgDir);
      resyncOrgDomainNow(dirs, port, basename(orgDir));
    } catch (err) {
      orgWriteResyncPending.delete(orgDir);
      console.warn(`[read-mode] org 写面重灌消费失败（${orgDir}）:`, err instanceof Error ? err.message : String(err));
    }
  }
}

/** bootfast3（t-e23febf2，实产反例：源变更后重启 HTTP 阻塞 1-2.5 分钟）：org 三源写面
 * checkpoint 推进口。
 *
 * 根因链（沙盒复现实证：暖启动 2.3s vs touch org.json 后 65.4s——listen 前仅 559ms，
 * 65s 全在 listen 后事件循环内）：org.json/projects.json/confirms.json 写面写文件但
 * **不推进 import_checkpoint** → 下一轮（同进程读或重启后首个 ensureStore）orgRescanPending
 * 严格匹配失配 → 联动十表全清+删全部非 org checkpoint → 七域全量重灌（生产 30MB events/
 * 28k 行+task/dispatch/notification 域连坐）——better-sqlite3 同步调用霸占事件循环，
 * HTTP 端口 LISTEN 但回调无机会（000），导入完自愈。修=写面写文件成功后同步推进该源
 * checkpoint（观测口径与 import-org observe 逐字同款）→ 失配窗收窄到「文件写后到推进前
 * 的崩溃窗」（POSIX 上 rename+checkpoint 为两步，窗内崩溃回退现状重扫语义——幂等无恶化）。
 *
 * orgckpt-P0（DEV-268，bootfast3 刀 A 的越权半边）：org 写路径**从不直写库行**
 * （withOrgWriteTx 的 port 仅作 BEGIN IMMEDIATE 互斥锁；"group"/org_confirm 五表唯一写者
 * 是导入器）→ 写面先推 ck=导入器 fast-path 恒命中跳过 → 写面新行（新组/新确认单/状态迁移）
 * 对 sqlite 投影**永久不可见**（重启不自愈：DB 内 ck 持久匹配；生产实锤 197 条确认单丢投影
 * 含 2 张活待决卡）。补齐=推进 ck 后强制重灌 org 域（resyncOrgDomainNow）：事务内不能
 * importOrg（嵌套 begin=编程错误）→ 入列 orgWriteResyncPending 交 commit 后消费口；
 * 裸写面（无事务，如 writeOrgAnchor）直接同步重灌。
 *
 * orgckpt-P2（DEV-277，night-reviewer 审查 P2）：上述补齐留一崩溃窗——commit 落 ck 后、
 * 消费口重灌前进程硬杀（SIGKILL/断电，同一 JS turn 两条同步语句间的毫秒级窗）→ ck 已
 * 匹配+行未落库=P0 形态残留，重启不自愈（内存 Set 随进程死）。收口=推 ck 同事务内落
 * org_resync_pending 持久 intent 标（markOrgResyncPending，标随 ck 原子提交），boot 冷
 * 路径（importAllForShadow org 步）见标即 forceRescan 补刀——窗收为零。
 *
 * 容错：推进失败只 warn 不抛——checkpoint 停旧=下轮导入按现状重扫（幂等），写面成功
 * 语义不受影响。低频面（org 写=立项/结项/确认卡），ensureStoreQuiet 首建开销可接受。 */
export function advanceOrgSourceCheckpoint(file: string): void {
  try {
    if (currentReadMode() === "json") return; // json 档零 SQLite 参与铁律（不建库不推 ck——此前 json 档写面建口推 ck 是同族越权面，随本修收口）
    if (!existsSync(file)) return; // 写面刚写成功必在——防御位（clearOrgAnchor 删文件形不推进）
    const dirs = resolveDirs({ orgDir: dirname(file) });
    const port = ensureStoreQuiet(dirs);
    // 观测口径逐字对齐 import-org observe/statThenRead（orgRescanPending 同款）——
    // 五元组任一错位=白推（下轮仍失配重灌）。
    const obs = statThenRead(file);
    const lines = obs.text.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    // orgckpt-P2（DEV-277）：先落持久 intent 标再推 ck——in-tx 路径两写同事务原子提交
    // （崩溃窗=commit 后到消费口重灌前，硬杀=标随 ck 幸存 → boot 冷路径补刀）；裸路径
    // （无事务）两写各自 autocommit，标必须**先行**（反序则「ck 落而标未落」的中间崩溃
    // =残留窗本体）。标先 ck 后的中间崩溃=标在场+ck 停旧 → 下轮失配级联重扫（语义同
    // 崩溃前，幂等无恶化）。
    markOrgResyncPending(port, dirs.orgDir);
    writeCheckpoint(port, {
      path: file,
      mtimeMs: obs.mtimeMs,
      mtimeNs: obs.mtimeNs,
      lineCount: lines.length,
      offset: lines.length,
      schemaVersion: ORG_IMPORT_SCHEMA_VERSION,
    });
    // orgckpt-P0（DEV-268）：行落库补齐（见函数头注「越权半边」）——ck 推进只堵级联窗。
    if (port.inTransaction) { orgWriteResyncPending.add(dirs.orgDir); return; }
    resyncOrgDomainNow(dirs, port, basename(file));
  } catch (err) {
    console.warn(`[read-mode] org 源 checkpoint 推进失败（${basename(file)}，下轮导入按重扫幂等处理）: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * 七导入器薄聚合入口（影子/直读前的灌库面；派单授权的新聚合点）。
 * 顺序：org 先行（group/session 锚定归因被后续域依赖）→ session-task → dispatch-lesson
 * → acceptance → notification → artifact（归因查库面靠前表）。
 * 容错：单域失败不阻断他域（影子验证期旁路面，导出器域异常落 console.warn+返回失败清单，
 * 由调用方决定是否落 shadow-error 账）；重复调用幂等（checkpoint 快进近零开销）。
 *
 * **org 重扫联动（G1 聚合面新增，C1 件零触碰）**：C1 全域清只清 org 五表，而 session/task/
 * dispatch/lesson/acceptance 三表/artifact 等下游域行带 group_id 外键引用——org 域重扫的
 * DELETE "group" 会撞下游 FK（聚合库必然发生：写者改 projects.json 而 dispatch-log 未变）。
 * 聚合入口在跑 org 前预判 org 三源 checkpoint（与 import-org observe 五元组同口径）：任一
 * 失效⇒先作废下游域（defer_foreign_keys 事务全清 10 表+清非 org 源 checkpoint）⇒org 重扫
 * 后下游全量重灌（归因锚新 group 在位）。语义=域级快照联动（D2「dispatch 失效⇒lesson 必
 * 重灌」规则的聚合推广）：org 快照变⇒全域重建。代价备案：写者每次动 projects.json 后下一
 * 轮读触发一次全量重灌——org 写频率低（人工立项/结项），可接受。
 */
const DOWNSTREAM_TABLES = [
  "notification_client_state", "notification",
  "acceptance_result", "acceptance_item", "acceptance_sheet",
  "artifact", "lesson", "dispatch", "task", "session",
] as const;

/** org 三源 checkpoint 预判（与 import-org observe 同口径：缺失=mtimeMs 0/lineCount 0）。 */
function orgRescanPending(port: StoragePort, orgDirPath: string): boolean {
  const sources = ["org.json", "projects.json", "confirms.json"].map((f) => join(orgDirPath, f));
  for (const file of sources) {
    let mtimeMs = 0;
    let mtimeNs: string | undefined;
    let lineCount = 0;
    if (existsSync(file)) {
      const obs = statThenRead(file);
      mtimeMs = obs.mtimeMs;
      mtimeNs = obs.mtimeNs; // #292-B2 ns 精化：同毫秒二次写（等长覆盖形态）不再假有效
      const lines = obs.text.split("\n");
      if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      lineCount = lines.length;
    }
    if (readCheckpoint(port, file, { mtimeMs, mtimeNs, lineCount, schemaVersion: ORG_IMPORT_SCHEMA_VERSION }) === null) return true;
  }
  return false;
}

// bootfast3（t-e23febf2 刀 B）：async 化+opts.yieldFn——域间让出+session-task 域内
// 批间让出透传。不传 yieldFn 时各域仍逐个同步执行（await 同步体仅 microtask 一拍，
// 测试直调面行为等价）；生产两调用点（冷路径/scheduleShadowImport）传 setImmediate
// 让出——「后台 setImmediate」不等于异步：better-sqlite3 同步链照样霸占事件循环
// （实产源变更重启 HTTP 000 1-2.5min 主诉根），让出才给排队 IO 处理窗。
export async function importAllForShadow(
  port: StoragePort,
  dirs: ReadModeDirs,
  opts?: { yieldFn?: () => Promise<void> },
): Promise<{ domain: string; error: string }[]> {
  const failures: { domain: string; error: string }[] = [];
  // bootfast3 观测闸：导入总耗时（冷路径/后台路径统一——此前 read-mode 零打点=定位盲区，
  // 实产「源变更后重启 HTTP 阻塞 1-2.5min」全窗无日志可查）。>50ms 出行（与
  // scheduleShadowImport 观测闸同款阈值）。
  const __t0 = Date.now();
  // org 重扫联动：先作废下游域（见上注），再让 org 与下游各自按 checkpoint 重灌
  const orgSources = ["org.json", "projects.json", "confirms.json"].map((f) => join(dirs.orgDir, f));
  if (orgRescanPending(port, dirs.orgDir)) {
    // bootfast3（t-e23febf2）：联动触发可见性——此前全静默（十表全清+七域全量重灌在
    // 生产每次「org 源写后重启」发生且无任何日志）。修后（写面推进 checkpoint）仅剩
    // 外部写者/崩溃窗触发——该行出现即应追查写入来源。
    console.warn(`[read-mode] org 源 checkpoint 失配→联动十表全清+全域重灌（触发者：外部写者或写面推进前窗——bootfast3 观测）`);
    port.begin();
    try {
      port.exec("PRAGMA defer_foreign_keys = ON"); // 自引用表（task/dispatch 段链）全清的拓扑难题一次解除；commit 时全表已空=检查自然通过
      // #292-B4c：CCR_SESSION_IMPORT=off（session 域停灌）时 session 表退出下游全清链
      // ——直写为唯一写者，rescan 清了不重灌=丢行（C1 实锤）；org 归因重建靠直写
      // gid 轻查 NULL 化自愈，无需重灌
      const downstream = process.env.CCR_SESSION_IMPORT === "off"
        ? DOWNSTREAM_TABLES.filter((t) => t !== "session")
        : DOWNSTREAM_TABLES;
      for (const t of downstream) port.exec(`DELETE FROM ${t}`);
      port.exec(
        `DELETE FROM import_checkpoint WHERE path NOT IN (?, ?, ?)`,
        orgSources,
      );
      port.commit();
    } catch (err) {
      port.rollback();
      throw new Error(`[read-mode] org 重扫联动的下游作废失败已回滚——${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const steps: { domain: string; run: () => unknown }[] = [
    {
      domain: "org",
      run: () => {
        // orgckpt-P2（DEV-277）：崩溃窗 intent 消费——boot 冷路径/源变更触发的导入管线
        // 下水位见标即补刀（resyncOrgDomainNow：forceRescan 跳过快进口——ck 匹配形恒
        // 命中即病根；成功清标；失败留标+作废三源 ck 回落失配级联自愈，下轮重试）。
        // 标不在场走原快进口（零行为变化；org_dir 主键 COUNT 点查近零开销）。
        if (orgResyncIntentMarked(port, dirs.orgDir)) {
          resyncOrgDomainNow(dirs, port, "org_resync_pending");
          return;
        }
        return importOrg(port, dirs.orgDir);
      },
    },
    {
      domain: "session-task",
      run: () => importSessionTask(port, {
        eventsFile: join(dirs.dataDir, "events.ndjson"),
        tasksDir: dirs.tasksDir,
        acceptanceDir: join(dirs.dataDir, "acceptances"),
      }),
    },
    {
      domain: "dispatch-lesson",
      run: () => importDispatchLesson(port, {
        dispatchLogFile: join(dirs.orgDir, "dispatch-log.ndjson"),
        boardsDir: join(dirs.orgDir, "boards"),
      }),
    },
    {
      // W-BOARD-FATE-A 板卡域（task 表 origin='board' 分区）：排在 session-task 后
      // （owner_session→session 行归因依赖 session 表先灌）、dispatch-lesson 后
      // （boards 目录 checkpoint 分键 BOARDS_DIR_CP_SUFFIX 下两域共存，bare boardsDir
      // 的 loss 账两域互清——本件殿后落账，板卡 loss 不被 D2 重灌清掉，理由见
      // import-board-task.ts BOARDS_DIR_CP_SUFFIX 头注）。
      domain: "board-task",
      run: () => importBoardTask(port, {
        journalFile: join(dirs.orgDir, "boards-journal.ndjson"),
        boardsDir: join(dirs.orgDir, "boards"),
      }),
    },
    { domain: "acceptance", run: () => importAcceptance(port, join(dirs.dataDir, "acceptances")) },
    // bootfast3：notification 域透传 yieldFn——25k 行重放分批让出（沙盒实锤 60s 拍再重放
    // 6s 块=HTTP 000 第二簇根）
    { domain: "notification", run: () => importNotifications(port, dirs.dataDir, opts ? { yieldFn: opts.yieldFn } : undefined) },
    // artifact 聚合源首期只接 deliverables.json 清单（生产 artifacts 目录无固定清单文件，
    // 扫描源路径 G2 再接——备案见头注降级条目）。
    {
      domain: "artifact",
      run: () => {
        const f = join(dirs.dataDir, "deliverables.json");
        return importArtifacts(port, existsSync(f) ? [{ id: "deliverables", file: f }] : []);
      },
    },
  ];
  for (const { domain, run } of steps) {
    try {
      // bootfast3 刀 B：await 使 session-task 域内批间 yieldFn 生效（大头：events 28k
      // 行 57 批+tasks 2375 文件 parse 批）；域间再让一拍
      await run();
      await opts?.yieldFn?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failures.push({ domain, error: msg });
      console.warn(`[read-mode] 导入器 ${domain} 失败（不阻断他域）: ${msg}`);
    }
  }
  // bootfast3 观测闸收尾：>50ms 出行（全量重灌形态秒级~分钟级必中；快进近零静默）
  const __ms = Date.now() - __t0;
  if (__ms > 50) console.warn(`[read-mode] importAllForShadow 完成 ${__ms}ms（失败域 ${failures.length}——bootfast3 观测）`);
  return failures;
}

// ---------- SQLite → JSON 形状投影器（sqlite 档读面=表直读的形状还原） ----------
// 已知有损映射面（parked_at/archived_at/trust_light/target 原串等）见头注备案。

/** "group"+member 快照 → ProjectsFile.groups 形状（headcount/role_defaults 从 JSON 列直还）。 */
export function projectGroupsFromDb(port: StoragePort): ProjectGroup[] {
  return port.query<{
    id: string; name: string; anchor_dir: string; status: ProjectGroup["status"]; tier: ProjectGroup["tier"];
    single_card: number; headcount_json: string; role_defaults_json: string;
    hold_suggested_at: number | null; archive_note: string | null;
    created_at: number; updated_at: number;
  }>(`SELECT id, name, anchor_dir, status, tier, single_card, headcount_json, role_defaults_json, hold_suggested_at, archive_note, created_at, updated_at FROM "group" ORDER BY created_at, id`)
    .map((g) => ({
      id: g.id,
      name: g.name,
      anchor_dir: g.anchor_dir,
      status: g.status,
      tier: g.tier,
      headcount: safeParseArray(g.headcount_json) as ProjectGroup["headcount"],
      role_defaults: safeParseObject(g.role_defaults_json) as ProjectGroup["role_defaults"],
      single_card: g.single_card === 1,
      created_at: g.created_at,
      updated_at: g.updated_at,
      ...(g.hold_suggested_at !== null ? { hold_suggested_at: g.hold_suggested_at } : {}),
      ...(g.archive_note !== null ? { archive_note: g.archive_note } : {}),
    }));
}

/** org_confirm 全表 → OrgConfirm[]（顺序对齐源写形：pending 段在前+decided 段在后，各段 created_at 升序）。 */
export function orgConfirmsFromDb(port: StoragePort): OrgConfirm[] {
  const rows = port.query<{
    id: string; kind: OrgConfirm["kind"]; title: string; reason: string; payload_json: string;
    status: OrgConfirm["status"]; created_at: number; decided_at: number | null; decided_by: string | null;
  }>("SELECT id, kind, title, reason, payload_json, status, created_at, decided_at, decided_by FROM org_confirm ORDER BY created_at, id");
  const toConfirm = (r: (typeof rows)[number]): OrgConfirm => ({
    id: r.id,
    kind: r.kind,
    title: r.title,
    reason: r.reason,
    payload: safeParseObject(r.payload_json),
    status: r.status,
    created_at: r.created_at,
    ...(r.decided_at !== null ? { decided_at: r.decided_at } : {}),
    ...(r.decided_by !== null ? { decided_by: r.decided_by } : {}),
  });
  return [
    ...rows.filter((r) => r.status === "pending").map(toConfirm),
    ...rows.filter((r) => r.status !== "pending").map(toConfirm),
  ];
}

/** lesson 表按组 → LessonEntry[]（tags_json 直还；ts=created_at 导入口径）。 */
export function lessonsFromDb(port: StoragePort, gid: string): { id: string; text: string; tags: string[]; ts: number; source_dispatch_id?: string }[] {
  return port.query<{ id: string; text: string; tags_json: string; created_at: number; source_dispatch_id: string | null }>(
    "SELECT id, text, tags_json, created_at, source_dispatch_id FROM lesson WHERE group_id = ? ORDER BY created_at, id",
    [gid],
  ).map((l) => ({
    id: l.id,
    text: l.text,
    tags: safeParseArray(l.tags_json).filter((t): t is string => typeof t === "string"),
    ts: l.created_at,
    ...(l.source_dispatch_id !== null ? { source_dispatch_id: l.source_dispatch_id } : {}),
  }));
}

/** 板卡分区（task 表 origin='board'）按组 → BoardEntry[]（W-BOARD-FATE-A 读切库投影）。
 * 还原面=scope_json.board_entry **规范化快照**（导入时点条目全字段：status 已映射五态、
 * updated_at 已兜底，其余原样——transitions/note/owner_session/dispatch_id/gate/priority/
 * parent_id/depends_on 等无列字段的保真载体）；快照缺场（不应发生）退列拼最小形状。
 * 键集=task_ref 前缀 `board/<gid>/`（gid 词表 pg-<hex> 无 LIKE 通配符，免 ESCAPE）。
 * 排序 ORDER BY ts,id：板文件 append 序的稳定近似（同毫秒并列按 id——json 路径以文件
 * 序为准，极端并列态两侧序可能不同；消费面以 find/键定位为主，备案）。 */
export function boardTaskEntriesFromDb(port: StoragePort, gid: string): BoardEntry[] {
  return port.query<{ task_ref: string; title: string; scope_json: string; status: string; ts: number }>(
    "SELECT task_ref, title, scope_json, status, ts FROM task WHERE origin = 'board' AND task_ref LIKE ? ORDER BY ts, id",
    [`board/${gid}/%`],
  ).flatMap((r) => {
    let snap: unknown;
    try {
      snap = (JSON.parse(r.scope_json) as { board_entry?: unknown }).board_entry;
    } catch {
      snap = undefined;
    }
    if (typeof snap === "object" && snap !== null) {
      const o = snap as Record<string, unknown>;
      if (typeof o.id === "string" && o.id && typeof o.text === "string" && o.text
        && typeof o.status === "string" && o.status) {
        const entry = { ...o } as unknown as BoardEntry;
        if (typeof o.updated_at !== "number" || !Number.isFinite(o.updated_at)) entry.updated_at = r.ts;
        return [entry];
      }
    }
    // 快照缺场兜底（防御面）：列拼最小形状（id 取 task_ref 尾段=卡 id）
    const entryId = r.task_ref.slice(`board/${gid}/`.length);
    return [{ id: entryId, text: r.title, status: r.status as BoardEntry["status"], ts: r.ts, updated_at: r.ts }];
  });
}

/** dispatch 段链收敛 → DispatchEntry[]（D2 一行状态机投影：段 id 剥 #rN、同原 id 后写赢、尾 max 条）。
 * 有损映射面（target/project_anchor，备案见头注）：target=target_member_id（member 归因映射后值域，
 * 源串无表列）、project_anchor 无表列不投影。 */
/** sqlitefix（P0）：dispatch 读结果域级缓存——dispatchEntriesFromDb 为全表 SELECT+
 * ORDER BY（20k+ 行全表排序=PM sample 实锤的主线程大头之一）。域签=dispatch-log.ndjson+
 * org 三源（dispatch 表数据源；org 联动重灌连锁）stat 拼串；签名未变直接回上次全量行
 * （调用侧 slice(max)——「返回最后 max 条」语义同源）。缓存上限：dispatch 台账写入走
 * 本进程 writeDispatchToDb（签名文件同步变）或外部直写（mtime 变）——两路都失配重查。 */
const dispatchReadCache = new Map<string, { sig: string; at: number; rows: DispatchEntry[] }>();
export function readDispatchFromDbCached(port: StoragePort, dirs: { dataDir: string; orgDir: string }): DispatchEntry[] {
  const key = dirs.dataDir + "\u0000" + dirs.orgDir;
  const sig = [statSigOf(join(dirs.orgDir, "dispatch-log.ndjson")), statSigOf(join(dirs.orgDir, "org.json")), statSigOf(join(dirs.orgDir, "projects.json")), statSigOf(join(dirs.orgDir, "confirms.json"))].join("|");
  const hit = dispatchReadCache.get(key);
  const now = Date.now();
  // sqlitefix R1-P2④：出口恒拷贝——缓存数组本体曾被调用方原地 sort/splice 改写（org.ts
  // len 路径等），改后签名仍同=恒命中被污染视图。浅拷贝成本 O(n) 引用复制，远低于重查。
  if (hit && hit.sig === sig) return hit.rows.slice();
  const rows = dispatchEntriesFromDb(port, 1_000_000);
  if (dispatchReadCache.size > 20) dispatchReadCache.clear(); // 上限兜底（dataDir/orgDir 组合有限）
  // sqlitefix R1-P0 双保险②（守卫语义修正）：**导入过渡窗（dirty/inflight）不写缓存**——
  // 此刻库可能滞后于文件，把陈旧行缓存进新签名=投毒恒命中（A 审 repro-poison.ts 实证）。
  // 原稿 shadowSigCache===sig 守卫恒 false（全源签名 vs 本域四文件签名不同名空间）=缓存
  // 永不写入、SELECT 每读全跑——P0 修了但命中面性能回退。窗内每次直调重查（代价=一次
  // SELECT，窗长=导入时长）；窗外=导入完成库已追平，写缓存安全。另保险③=导入完成回调
  // clear()（scheduleShadowImport finally，防窗内已写的漏网）。
  if (isShadowImportPending(dirs.dataDir) || shadowInflight.has(dirs.dataDir)) return rows.slice();
  dispatchReadCache.set(key, { sig, at: now, rows });
  return rows.slice();
}

export function dispatchEntriesFromDb(port: StoragePort, max = 500): DispatchEntry[] {
  const rows = port.query<{
    id: string; tier: string; target_member_id: string | null; source_session_id: string | null;
    actor: string; status: string; receipt: string | null; created_at: number; updated_at: number;
    receipt_missing: number | null; failure_reason: string | null; retry_of: string | null; priority: string | null;
    generation: number | null; task_snapshot_json: string | null; run_ref: string | null;
    pr_url: string | null; pr_state: string | null;
  }>("SELECT id, tier, target_member_id, source_session_id, actor, status, receipt, created_at, updated_at, receipt_missing, failure_reason, retry_of, priority, generation, task_snapshot_json, run_ref, pr_url, pr_state FROM dispatch ORDER BY created_at, updated_at, id");
  const byId = new Map<string, DispatchEntry>();
  for (const r of rows) {
    byId.set(r.id.replace(/#r\d+$/, ""), {
      ts: r.updated_at,
      id: r.id.replace(/#r\d+$/, ""),
      tier: r.tier as DispatchEntry["tier"],
      target: r.target_member_id ?? "",
      status: r.status as DispatchEntry["status"],
      ...(r.receipt !== null ? { receipt: r.receipt } : {}),
      session_id: r.source_session_id ?? "",
      ...(r.actor ? { actor: r.actor } : {}),
      // W-SMIMPL ②：回执缺失标记（v4 列；0/null 不带键=旧行宽容，json 源行本就缺省）
      ...(r.receipt_missing === 1 ? { receipt_missing: true } : {}),
      // #G3/#G5：失败分类/重试标记/优先级（v5 列；null 不带键=旧行与 json 缺省对齐）
      ...(r.failure_reason ? { failure_reason: r.failure_reason as DispatchEntry["failure_reason"] } : {}),
      ...(r.retry_of ? { retry_of: r.retry_of } : {}),
      ...(r.priority ? { priority: r.priority } : {}),
      // S3（relfix-s v7 列）：世代戳+板基线（null 不带键=旧行与 json 缺省对齐；快照 JSON 宽容 parse）
      ...(r.generation !== null && r.generation !== undefined ? { generation: r.generation } : {}),
      ...(r.task_snapshot_json ? (() => { try { const sn = JSON.parse(r.task_snapshot_json) as DispatchEntry["task_snapshot"]; return sn && typeof sn === "object" ? { task_snapshot: sn } : {}; } catch { return {}; } })() : {}),
      ...(r.run_ref ? { run_ref: r.run_ref } : {}),
      // prchip（v11 列）：PR 链接+状态快照（null 不带键=旧行与 json 缺省对齐）
      ...(r.pr_url ? { pr_url: r.pr_url } : {}),
      ...(r.pr_state ? { pr_state: r.pr_state } : {}),
    });
  }
  const all = [...byId.values()];
  return all.slice(Math.max(0, all.length - max));
}

function safeParseArray(s: string): unknown[] {
  try {
    const v = JSON.parse(s) as unknown;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function safeParseObject(s: string): Record<string, unknown> {
  try {
    const v = JSON.parse(s) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

// ---------- 影子差异报告面（铁律 1：只报告不修改） ----------

export type ShadowDomain = "group" | "task" | "dispatch" | "notification" | "acceptance" | "artifact" | "lesson" | "confirm";
export type ShadowDiffCategory = "missing-in-sqlite" | "missing-in-json" | "value-mismatch" | "count-mismatch" | "shadow-error";

export interface ShadowDiffRow {
  ts: number;
  domain: ShadowDomain;
  /** 键标识（键级差异=缺失键本身；值级=点路径如 groups[0].tier；数量级="*"）。 */
  key: string;
  category: ShadowDiffCategory;
  json_value?: unknown;
  sqlite_value?: unknown;
}

/** 落账：<dataDir>/shadow-diff.ndjson 整文件重写（最新一轮完整快照=幂等不刷屏口径，见头注）。 */
export function writeShadowDiff(dataDir: string, rows: readonly ShadowDiffRow[]): void {
  mkdirSync(dataDir, { recursive: true });
  const body = rows.map((r) => JSON.stringify(r)).join("\n");
  writeFileSync(join(dataDir, SHADOW_DIFF_FILE), (body ? body + "\n" : ""), "utf-8");
}

/** 读现有差异账（测试/巡检面）。 */
export function readShadowDiff(dataDir: string): ShadowDiffRow[] {
  const p = join(dataDir, SHADOW_DIFF_FILE);
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf-8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as ShadowDiffRow);
}

/** 键集+数量三级对账核：两侧键集合 → 差集/数量差异行（七域对账器共用）。 */
function keySetDiff(domain: ShadowDomain, jsonKeys: readonly string[], sqliteKeys: readonly string[], jsonSample?: (k: string) => unknown, sqliteSample?: (k: string) => unknown): ShadowDiffRow[] {
  const now = Date.now();
  const rows: ShadowDiffRow[] = [];
  const jsonSet = new Set(jsonKeys);
  const sqliteSet = new Set(sqliteKeys);
  for (const k of jsonKeys) if (!sqliteSet.has(k)) rows.push({ ts: now, domain, key: k, category: "missing-in-sqlite", json_value: jsonSample?.(k) });
  for (const k of sqliteKeys) if (!jsonSet.has(k)) rows.push({ ts: now, domain, key: k, category: "missing-in-json", sqlite_value: sqliteSample?.(k) });
  if (jsonKeys.length !== sqliteKeys.length) {
    rows.push({ ts: now, domain, key: "*", category: "count-mismatch", json_value: jsonKeys.length, sqlite_value: sqliteKeys.length });
  }
  return rows;
}

/** 抽样字段逐值对（派单点名 group.tier/status、dispatch.status、lesson.tags）。 */
function sampleFieldDiff(domain: ShadowDomain, jsonVals: readonly { key: string; value: unknown }[], sqliteVals: readonly { key: string; value: unknown }[]): ShadowDiffRow[] {
  const now = Date.now();
  const rows: ShadowDiffRow[] = [];
  const sMap = new Map(sqliteVals.map((v) => [v.key, v.value]));
  for (const { key, value } of jsonVals) {
    const sv = sMap.get(key);
    if (sv !== undefined && JSON.stringify(value) !== JSON.stringify(sv)) {
      rows.push({ ts: now, domain, key, category: "value-mismatch", json_value: value, sqlite_value: sv });
    }
  }
  return rows;
}

/**
 * 七域对账器（首期口径见头注）：JSON 侧源键集/数量/抽样字段 vs SQLite 侧表键集。
 * 纯只读（源文件+表），落账由调用方决定（writeShadowDiff）；异常上抛（聚合面 try/catch）。
 */
export function compareDomain(domain: ShadowDomain, port: StoragePort, dirs: ReadModeDirs): ShadowDiffRow[] {
  switch (domain) {
    case "group": {
      const j = readProjectsJson(dirs.orgDir);
      const jKeys = j.groups.map((g) => g.id);
      const sRows = port.query<{ id: string; tier: string; status: string }>(`SELECT id, tier, status FROM "group"`);
      return [
        ...keySetDiff(domain, jKeys, sRows.map((r) => r.id),
          (k) => j.groups.find((g) => g.id === k)?.status,
          (k) => sRows.find((r) => r.id === k)?.status),
        ...sampleFieldDiff(domain,
          j.groups.map((g) => ({ key: g.id, value: { tier: g.tier, status: g.status } })),
          sRows.map((r) => ({ key: r.id, value: { tier: r.tier, status: r.status } }))),
      ];
    }
    case "task": {
      const jKeys = listDirStems(dirs.tasksDir);
      const sKeys = port.query<{ k: string | null }>("SELECT DISTINCT external_task_file_id AS k FROM task WHERE external_task_file_id IS NOT NULL").map((r) => r.k as string);
      return keySetDiff(domain, jKeys, [...new Set(sKeys)]);
    }
    case "dispatch": {
      const jKeys = [...new Set(readNdjsonIds(join(dirs.orgDir, "dispatch-log.ndjson")))];
      const sKeys = port.query<{ id: string }>("SELECT id FROM dispatch").map((r) => r.id.replace(/#r\d+$/, ""));
      return keySetDiff(domain, jKeys, [...new Set(sKeys)]);
    }
    case "notification": {
      // 合成键域降级：数量口径（两 JSON 源合法条目 distinct key 数 vs 表行数；备案见头注）。
      // 读法对齐 import-notification：proj 源取 .notifications 包裹数组、ledger 源取根数组，
      // 条目三项过验（key 非空串/kind 串/created_at 数）才计入——坏条目与同源重复 key 导入器
      // 不落行，distinct key 数即行数口径。源缺失/坏 JSON → 该面 0（对齐导入器 text===null 路径）。
      const now = Date.now();
      const keys = new Set<string>();
      const addValidKeys = (arr: unknown[]): void => {
        for (const raw of arr) {
          const x = raw as { key?: unknown; kind?: unknown; created_at?: unknown };
          if (typeof x.key === "string" && x.key && typeof x.kind === "string" && typeof x.created_at === "number") keys.add(x.key);
        }
      };
      try {
        const pf = JSON.parse(readFileSync(join(dirs.dataDir, "notifications.json"), "utf-8")) as { notifications?: unknown };
        if (Array.isArray(pf.notifications)) addValidKeys(pf.notifications);
      } catch { /* proj 源缺失/坏 JSON → 投影面 0 */ }
      try {
        const lf = JSON.parse(readFileSync(join(dirs.dataDir, "decision-notifications.json"), "utf-8")) as unknown;
        if (Array.isArray(lf)) addValidKeys(lf);
      } catch { /* ledger 源缺失/坏 JSON → 账本面 0 */ }
      const jCount = keys.size;
      const sCount = port.query<{ n: number }>("SELECT COUNT(*) AS n FROM notification")[0]?.n ?? 0;
      return jCount !== sCount
        ? [{ ts: now, domain, key: "*", category: "count-mismatch", json_value: jCount, sqlite_value: sCount }]
        : [];
    }
    case "acceptance": {
      const jKeys = acceptanceKeys(join(dirs.dataDir, "acceptances"));
      const sKeys = port.query<{ id: string }>("SELECT id FROM acceptance_sheet").map((r) => r.id);
      return keySetDiff(domain, jKeys, sKeys);
    }
    case "artifact": {
      // 复合键归一域降级：数量+按 source_id 分组数量（备案见头注）
      const now = Date.now();
      const rows: ShadowDiffRow[] = [];
      const jCount = countNdjsonLines(join(dirs.dataDir, "deliverables.json"));
      const sCount = port.query<{ n: number }>("SELECT COUNT(*) AS n FROM artifact")[0]?.n ?? 0;
      if (jCount !== sCount) rows.push({ ts: now, domain, key: "*", category: "count-mismatch", json_value: jCount, sqlite_value: sCount });
      return rows;
    }
    case "lesson": {
      // W-EXPP1 读侧退役（2026-10-10，设计 §8 P1 退役清单 + §10「read-mode 兼容评估」落点）：
      // 经验域已被团队经验库接管（experience.ts），lesson 域停灌（import-dispatch-lesson
      // 灌装口 no-op）+读过滤恒空（projects.ts listLessons）——对账面同谓词收敛为空对空，
      // 否则停灌后板文件旧 lessons（冻结不删）会永久产出 missing-in-sqlite 噪声差异。
      // 板文件 lessons 数据保留原样（迁移器幂等重读依据），只是不再参与对账。
      void dirs;
      return [];
    }
    case "confirm": {
      // 接线域投影级对账：confirms.json 键集 vs org_confirm 表键集
      const jKeys = readConfirmsJson(dirs.orgDir).map((c) => c.id);
      const sKeys = port.query<{ id: string }>("SELECT id FROM org_confirm").map((r) => r.id);
      return keySetDiff(domain, jKeys, sKeys);
    }
  }
}

/** 全域影子对账（聚合入口）：七域跑账+落 shadow-diff.ndjson，返回本轮差异行。 */
export function runShadowCompare(port: StoragePort, dirs: ReadModeDirs, domains?: readonly ShadowDomain[]): ShadowDiffRow[] {
  const all: ShadowDomain[] = domains ? [...domains] : ["group", "task", "dispatch", "notification", "acceptance", "artifact", "lesson", "confirm"];
  const rows: ShadowDiffRow[] = [];
  for (const d of all) {
    try {
      rows.push(...compareDomain(d, port, dirs));
    } catch (err) {
      rows.push({ ts: Date.now(), domain: d, key: "*", category: "shadow-error", sqlite_value: err instanceof Error ? err.message : String(err) });
    }
  }
  writeShadowDiff(dirs.dataDir, rows);
  return rows;
}

// ---------- 源侧轻读（对账器 JSON 侧；消费 statThenRead 定点纪律的只读面——此处为
// 存在性宽松的列表面，不存在=空态不炸，故不走 statThenRead 裸调） ----------

function readProjectsJson(orgDirPath: string): { groups: ProjectGroup[] } {
  const p = join(orgDirPath, "projects.json");
  try {
    const v = JSON.parse(readFileSync(p, "utf-8")) as { groups?: unknown };
    return { groups: Array.isArray(v.groups) ? v.groups as ProjectGroup[] : [] };
  } catch {
    return { groups: [] };
  }
}

function readConfirmsJson(orgDirPath: string): OrgConfirm[] {
  const p = join(orgDirPath, "confirms.json");
  try {
    const v = JSON.parse(readFileSync(p, "utf-8")) as { confirms?: unknown };
    return Array.isArray(v.confirms) ? v.confirms as OrgConfirm[] : [];
  } catch {
    return [];
  }
}

function listDirStems(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      if (!e.isFile() || !e.name.endsWith(".json")) return [];
      const stem = basename(e.name, ".json");
      // 目录级嵌套（tasksDir=<sid>/<tid>.json 形态）：递归一层收集任务文件 stem
      return [stem];
    });
  } catch {
    return [];
  }
}

function readNdjsonIds(file: string): string[] {
  if (!existsSync(file)) return [];
  const ids: string[] = [];
  for (const line of readFileSync(file, "utf-8").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const v = JSON.parse(t) as { id?: unknown };
      if (typeof v.id === "string" && v.id) ids.push(v.id);
    } catch { /* 坏行跳过（读侧防御，同 org.ts readDispatchLog 口径） */ }
  }
  return ids;
}

function countNdjsonLines(file: string): number {
  if (!existsSync(file)) return 0;
  return readFileSync(file, "utf-8").split("\n").filter((l) => l.trim()).length;
}

function acceptanceKeys(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const keys: string[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    keys.push(basename(f, ".json"));
    try {
      const v = JSON.parse(readFileSync(join(dir, f), "utf-8")) as { id?: unknown };
      if (typeof v.id === "string" && v.id && v.id !== basename(f, ".json")) keys.push(v.id);
    } catch { /* 坏文件只留 stem */ }
  }
  return keys;
}

// ---------- 接线核心：viaReadMode ----------

export interface ViaReadModeIO<T> {
  /** JSON 侧读（旧路径原体——json/shadow 档的返回值来源）。 */
  json: () => T;
  /** SQLite 侧读（表投影——sqlite 档的返回值来源；shadow 档旁路调用）。 */
  sqlite: (port: StoragePort) => T;
  /** 目录覆盖（接线原点的显式 dir 参数透传；缺省走 env 兜底解析）。 */
  dirs?: Partial<ReadModeDirs>;
}

const shadowCooldown = new Map<ShadowDomain, number>();

/**
 * 读模式三档委托（projects.ts/org.ts 读入口的接线原点消费此函数）：
 *   json   → io.json() 原样（零 SQLite 触碰——不建库不开端口）；
 *   sqlite → ensureStore() 后 io.sqlite(port)（表直读）；
 *   shadow → io.json() 为准 + 旁路 io.sqlite(port) 投影对比，差异落 shadow-diff.ndjson
 *            （节流 SHADOW_DIFF_COOLDOWN_MS/域；对比侧异常落 shadow-error 行，绝不冒泡）。
 * 无效模式值在任何档位下 fail-fast 抛错（currentReadMode 内 resolve）。
 * #158 批1 降级（纵深防御）：sqlite/shadow 档下驱动加载失败或 ensureStore（建库/迁移/
 * 灌库聚合入口的 org 联动作废段）抛错时，返回 io.json() 并打一次降级告警——读入口绝不
 * 因存储层伤把异常冒泡进启动序列（8787 必须照常监听）。正常路径（驱动可载+建库成功）
 * 行为零变化。
 */
export function viaReadMode<T>(domain: ShadowDomain, io: ViaReadModeIO<T>): T {
  const mode = currentReadMode();
  if (mode === "json") return io.json();
  const driver = loadSqliteDriver();
  if (!driver.ok) {
    warnSqliteDegradedOnce(driver.error ?? "unknown", driver.code, `配置档位 ${mode}，读域 ${domain} 触发`);
    return io.json();
  }
  const dirs = resolveDirs(io.dirs);
  // sqlitefix 三段：后台导入过渡窗（源已变、后台单飞未完成）走 json 权威源——
  // 「写→立即读」链（autorevive 组状态判定/测试直查）不读到旧库快照（bench 后台化
  // 引入的语义回归修复：读面新鲜度与修复前同阶，投影/有损映射差过渡窗=json 档语义）
  // sqlitefix-R1 P0·F1（A/B 双审合议）：pending 检查**后移到 ensureStore 之后**——
  // 原序「pending 检查在前」在变更后首读恒 false（调度还没发生）→ 首读穿进 sqlite
  // 分支吃导入前的旧库快照（test-org 3 红/两审复现脚本同 TOCTOU）。ensureStore 的
  // scheduleShadowImport 同步段即置 dirty → 后置检查必中 → 变更后首读也走 json 权威。
  let port: StoragePort;
  try {
    port = ensureStore(dirs);
    // DEV-39 返修（审查 P2）：可恢复成因（建库/迁移/盘满类瞬时失败）的降级台账清账
    // ——lastDegradation 此前 latch 后永不消，恢复后 /health 恒假报 json 档、patrol
    // storage-degraded 告警永不闭。ensureStore 成功=恢复实证，清账+恢复行（驱动加载
    // 失败类是进程级恒久，不会走到这里——driverCache 成败皆缓存，天然只清可恢复类）。
    // deck-reviewer P2-2 返修：告警闩同步清——只清台账不清闩时，「降级→恢复→再降级」
    // 的第二次降级被 warnSqliteDegradedOnce 早退吞掉（横幅/台账/patrol 全静默），
    // 恰撞清单4「复发必须当场可见」口径。恢复=一个降级周期结束，闩随台账一起复位。
    if (lastDegradation !== null) {
      lastDegradation = null;
      degradationNotified = false;
      console.log("[read-mode] sqlite 已恢复（降级台账清账——ensureStore 成功，/health 与 patrol 面回正常）");
    }
  } catch (err) {
    warnSqliteDegradedOnce(err instanceof Error ? err.message : String(err), null, `配置档位 ${mode}，读域 ${domain}，sqlite 建库/迁移失败`);
    return io.json();
  }
  if (isShadowImportPending(dirs.dataDir)) return io.json();
  if (mode === "sqlite") return io.sqlite(port);
  // ---- shadow 档：返回值以 JSON 为准，旁路对比只报告 ----
  const jsonVal = io.json();
  const now = Date.now();
  const last = shadowCooldown.get(domain) ?? 0;
  if (now - last >= SHADOW_DIFF_COOLDOWN_MS) {
    shadowCooldown.set(domain, now);
    try {
      const sqliteVal = io.sqlite(port);
      const rows = diffProjection(domain, jsonVal, sqliteVal);
      // 顺带跑同域源级对账（键集面，投影对比抓不到导入器漏行）
      try { rows.push(...compareDomain(domain, port, dirs)); } catch { /* 源级对账失败不压投影差异 */ }
      writeShadowDiff(dirs.dataDir, rows);
    } catch (err) {
      try {
        writeShadowDiff(dirs.dataDir, [{ ts: Date.now(), domain, key: "*", category: "shadow-error", sqlite_value: err instanceof Error ? err.message : String(err) }]);
      } catch { /* 报告面自身失败静默——影子侧绝不影响读路径 */ }
    }
  }
  return jsonVal;
}

/**
 * 投影级结构对比：JSON 侧返回值 vs SQLite 投影返回值（同型 T）——键集差/数量差/值差，
 * 深递归但限额 MAX_DIFF_ROWS_PER_DOMAIN（超出截断+truncated 摘要行，备案）。
 */
export function diffProjection<T>(domain: ShadowDomain, jsonVal: T, sqliteVal: T): ShadowDiffRow[] {
  const rows: ShadowDiffRow[] = [];
  const collect = (path: string, j: unknown, s: unknown): void => {
    if (rows.length >= MAX_DIFF_ROWS_PER_DOMAIN) {
      if (rows.length === MAX_DIFF_ROWS_PER_DOMAIN) {
        rows.push({ ts: Date.now(), domain, key: "*", category: "count-mismatch", json_value: "truncated", sqlite_value: `差异超 ${MAX_DIFF_ROWS_PER_DOMAIN} 行截断` });
      }
      return;
    }
    if (JSON.stringify(j) === JSON.stringify(s)) return;
    if (Array.isArray(j) && Array.isArray(s)) {
      if (j.length !== s.length) {
        rows.push({ ts: Date.now(), domain, key: path || "*", category: "count-mismatch", json_value: j.length, sqlite_value: s.length });
      }
      const len = Math.max(j.length, s.length);
      for (let i = 0; i < len; i++) collect(`${path}[${i}]`, j[i], s[i]);
      return;
    }
    if (j !== null && s !== null && typeof j === "object" && typeof s === "object") {
      const jo = j as Record<string, unknown>;
      const so = s as Record<string, unknown>;
      for (const k of Object.keys(jo)) {
        if (!(k in so)) rows.push({ ts: Date.now(), domain, key: path ? `${path}.${k}` : k, category: "missing-in-sqlite", json_value: jo[k] });
        else collect(path ? `${path}.${k}` : k, jo[k], so[k]);
      }
      for (const k of Object.keys(so)) {
        if (!(k in jo)) rows.push({ ts: Date.now(), domain, key: path ? `${path}.${k}` : k, category: "missing-in-json", sqlite_value: so[k] });
      }
      return;
    }
    rows.push({ ts: Date.now(), domain, key: path || "*", category: "value-mismatch", json_value: j, sqlite_value: s });
  };
  collect("", jsonVal, sqliteVal);
  return rows;
}

/** 测试隔离：清 port 单例与节流缓存（关开库）+ 降级告警标志与台账 + 驱动加载缓存/注入。生产勿调。 */
export function resetReadModeForTest(): void {
  for (const port of portCache.values()) {
    try { if (port.isOpen) port.close(); } catch { /* 已关则跳过 */ }
  }
  portCache.clear();
  shadowCooldown.clear();
  orgWriteResyncPending.clear(); // orgckpt-P0（DEV-268）：写面重灌待办随隔离清零
  degradationNotified = false;
  lastDegradation = null; // R-3 台账随隔离清零（生产面降级恒久=进程级事实，不清）
  resetSqliteDriverForTest(); // 清测试注入与驱动缓存（下次按真实环境重载）
}
