// ---------- #292-B4 终批：session 热态直写（影子模式起步，三步灰度） ----------
// 口径（总图 P7/R1/R4/R5 + 任务书）：
//   · session 表从「导入器 events 快照投影」升格为「帧处理口增量直写」——挂点=
//     SessionManager.emitUpdated（全会话状态变更唯一收口，每帧一小事务：R4 单帧一
//     事务禁跨帧长事务）。events.ndjson append-only 审计流一字不动（R5：审计≠实体）。
//   · 与导入器并存语义（批1 v2 教训的对偶）：直写与投影同 id 同表，双方都
//     INSERT OR REPLACE 全列覆盖（同构语句 SESSION_INSERT 列序）——影子期投影
//     重灌覆盖直写=安全（events 终态=更权威快照）；翻转后（B4c）导入器 session
//     域停灌，直写为唯一写者。无段链/冻结行（session 无重投语义），REPLACE 幂等。
//   · 灰度开关（每步可独立回退，env 三态）：
//       CCR_SESSION_WRITE_MODE = shadow（缺省，B4a：写库+影子比对，不影响任何读）
//                             | db   （B4c：正式态，与 shadow 同行为，语义位）
//                             | off  （回退：完全旁路直写，回到纯投影）
//     boot 读源独立开关（B4b）：CCR_BOOT_FROM = events（缺省）| db | auto（库在则库）。
//   · 性能（R4 预算）：quiet 端口直取（不 ensureStore——追赶的全量重灌会覆盖直写且
//     27MB events observe 不可入热路径）；begin/commit 微秒级三拍；单帧 P95<5ms 断言。
//   · 降级：SQLite 不可用/json 档=off 同款旁路（warn 一次，帧链零影响）。

import type { SessionState } from "../types.js";
import { ensureStoreQuiet, currentReadMode } from "./read-mode.js";
import type { StoragePort } from "./port.js";
import { resolveDirs } from "./read-mode.js";

export type SessionWriteMode = "shadow" | "db" | "off";

export function sessionWriteMode(): SessionWriteMode {
  const raw = process.env.CCR_SESSION_WRITE_MODE;
  if (raw === "db") return "db";
  if (raw === "off") return "off";
  // 缺省 shadow（B4a 影子态）。终态翻 db 的灰度序（四步 env 显式、验收后随发版
  // 改缺省）：auto 对账零差异段 → CCR_SESSION_IMPORT=off（库行权威成立）→
  // CCR_SESSION_WRITE_MODE=db → CCR_BOOT_FROM=db（最后翻）
  return "shadow";
}

/** 与导入器 SESSION_INSERT 同构（import-session-task.ts:249 列序）——直写复用
 *  同语句=列序单源漂移面最小；REPLACE 全列覆盖，投影/直写互覆盖皆幂等。
 *  墓碑守卫（DEV-39 审查 P3②→DEV-61）：WHERE NOT EXISTS 挡「迟到 flush 抹墓碑」——
 *  删卡后迟到的终态回凋（REPLACE 恒写 deleted_at=null）不再复活已删行（BOOT_FROM=db
 *  下=删卡复活）。墓碑在=整笔跳过；导入器无此竞态（已见行走列级 UPDATE 不碰
 *  deleted_at），守卫只属直写面。单语句原子，无「先查后写」窗口。 */
const SESSION_UPSERT = `INSERT OR REPLACE INTO session
  (id, relay_session_id, group_id, member_id, external_sid, engine, provider, model, cwd, status, runtime_state_json, started_at, updated_at, deleted_at)
  SELECT ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?
  WHERE NOT EXISTS (SELECT 1 FROM session WHERE id = ? AND deleted_at IS NOT NULL)`;

function rowOf(s: SessionState, gidSafe: string | null): unknown[] {
  // 列序对齐 SESSION_UPSERT（=导入器 SESSION_INSERT）：id/relay_session_id/group_id
  // +[member_id/external_sid/engine/provider=SQL 字面 NULL]+model/cwd/status/
  // runtime_state_json/started_at/updated_at/deleted_at——10 个占位；末位再绑一次
  // id=墓碑守卫 NOT EXISTS 的参数（共 11）
  return [
    s.session_id,
    s.relay_session_id ?? null,
    gidSafe,
    s.model ?? null,
    s.cwd ?? "",
    s.status,
    JSON.stringify({
      title: s.title ?? "",
      action_summary: s.action_summary ?? "",
      last_error: s.last_error ?? null,
      done_reason: s.done_reason ?? null,
      duration_ms: s.duration_ms ?? null,
      historical: s.historical === true,
      external: s.external === true,
      cli_pid: s.cli_pid ?? null,
      pinned: s.pinned === true,
      saved: s.saved === true,
    }),
    s.started_at ?? s.updated_at ?? Date.now(),
    s.updated_at ?? Date.now(),
    null,
    s.session_id,
  ];
}

let warned = false;
let tombstoneWarned = false;

/** #292-cutover-P1（A-1/B-F1 双路互证）：deleteSession 的库侧墓碑——直写面此前
 *  恒写 deleted_at=null（REPLACE 语义=复活），翻 CCR_BOOT_FROM=db 后已删会话被
 *  dbRowsToReplayed 无条件收养=删卡复活。shadow 期即开始写：幂等（导入器同值
 *  覆盖）、零风险，翻 db 前库内已积累正确墓碑。off/json 档=旁路（文件账已有
 *  events.ndjson SESSION_DELETED 语义兜底）。失败只 warn 不炸删卡主链。
 *  dataDir 显式传（与 shadowWriteSession 的 resolveDirs 口径并存：删卡点持有
 *  cfg.dataDir，直接传避免 env 口径分叉——B 路 F5 同族面）。 */
export function tombstoneSession(dataDir: string, sessionId: string): void {
  if (sessionWriteMode() === "off" || currentReadMode() === "json") return;
  let port: StoragePort;
  try {
    port = ensureStoreQuiet(resolveDirs({ dataDir }));
  } catch (err) {
    if (!tombstoneWarned) {
      tombstoneWarned = true;
      console.warn("[session-write] 墓碑降级（删卡主链不受影响，文件账 SESSION_DELETED 兜底）：", err instanceof Error ? err.message : err);
    }
    return;
  }
  try {
    port.exec("UPDATE session SET deleted_at = ?, status = 'DONE' WHERE id = ? AND deleted_at IS NULL", [Date.now(), sessionId]);
  } catch (err) {
    if (!tombstoneWarned) {
      tombstoneWarned = true;
      console.warn("[session-write] 墓碑写入失败（不重试不炸删卡；翻 db 前需收敛）：", err instanceof Error ? err.message : err);
    }
  }
}

/** 帧处理口直写（emitUpdated 挂点调用）。同步小事务；off/json 档/库不可用=旁路。 */
export function shadowWriteSession(state: SessionState): void {
  const mode = sessionWriteMode();
  if (mode === "off" || currentReadMode() === "json") return;
  if (!state || typeof state.session_id !== "string" || !state.session_id) return;
  let port: StoragePort;
  try {
    port = ensureStoreQuiet(resolveDirs());
  } catch (err) {
    if (!warned) {
      warned = true;
      console.warn("[session-write] ⚠️  SQLite 不可用，session 直写旁路（#158 语义，帧链不受影响）：", err instanceof Error ? err.message : err);
    }
    return;
  }
  try {
    // #292-B4 PM 审查 FK 陷阱处置：session.group_id REFERENCES "group"(id)——quiet
    // 端口建库不导入（冷启新库无 group 行），直写带 project_gid 必撞 FK 且被 warned
    // 一次性标志锁成全灭（B4c 翻转后 boot-from-db 必踩）。处置=写前 gid 轻查（indexed
    // 主键查微秒级），组不在库=写 NULL（对齐导入器语义「会话不在组内是常态非数据
    // 损失」，投影重灌/后续组在位后 REPLACE 自愈归因）
    const gid = state.project_gid ?? null;
    const gidSafe = gid && port.query<{ n: number }>('SELECT COUNT(*) AS n FROM "group" WHERE id = ?', [gid])[0]?.n ? gid : null;
    port.begin();
    try {
      port.exec(SESSION_UPSERT, rowOf(state, gidSafe));
      port.commit();
    } catch (err) {
      try { port.rollback(); } catch { /* 连接死 */ }
      throw err;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // FK 先序类错误不锁 warned 标志（数据先序问题非库故障——组行落库后下一帧自愈；
    // 锁死会把可自愈的瞬态放大成永久旁路，PM 审查指出的实雷）
    const isFk = /FOREIGN KEY/i.test(msg);
    if (!warned || isFk) {
      if (!isFk) warned = true;
      console.warn(`[session-write] 直写降级${isFk ? "（FK 先序，组行落库后自愈不锁标志）" : ""}（帧链不受影响，投影兜底）：`, msg);
    }
  }
}

/** 影子比对（test-c4 用）：直写行 vs 库现行（投影重灌或直写后）在「可比列」上的差异。
 *  可比列口径：投影（事件流终态）与直写（内存态）语义一致的列——status/updated_at/
 *  cwd/engine/model/relay_session_id。不比 member_id/external_sid（投影恒 NULL=已知
 *  限制）、不比 runtime_state_json（投影是事件增量收编、直写是内存全量，形状天然异构
 *  ——B4c 撤旧后直写为唯一形状，届时可比）。返回差异描述数组（空=零差异）。 */
export function shadowSessionDiff(
  port: StoragePort,
  state: SessionState,
): string[] {
  const row = port.query<{ status: string; updated_at: number; cwd: string; relay_session_id: string | null }>(
    "SELECT status, updated_at, cwd, relay_session_id FROM session WHERE id = ?",
    [state.session_id],
  )[0];
  if (!row) return [`会话 ${state.session_id} 无行（直写未落或被域清）`];
  const out: string[] = [];
  if (row.status !== state.status) out.push(`status: 库=${row.status} 内存=${state.status}`);
  if (row.updated_at !== state.updated_at) out.push(`updated_at: 库=${row.updated_at} 内存=${state.updated_at}`);
  if ((row.cwd ?? "") !== (state.cwd ?? "")) out.push(`cwd: 库=${row.cwd} 内存=${state.cwd}`);
  if ((row.relay_session_id ?? null) !== (state.relay_session_id ?? null)) out.push(`relay_session_id: 库=${row.relay_session_id} 内存=${state.relay_session_id}`);
  return out;
}

/** 测试面：重置一次性降级标志。 */
export function resetSessionWriteWarnForTest(): void {
  warned = false;
}

// ---------- #292-B4b：boot 对账哨（auto 态骨架，零行为切换的安全步） ----------
// CCR_BOOT_FROM = events（缺省，现行为）| auto（对账哨：boot 后库行 vs 回放卡差异
// 日志——为切源（db 优先 adopt）提供生产对账数据，不改任何 adopt 行为）| db（切源
// 态，接任实现：库行转 ReplayedSession 形状优先喂 adopt，回放兜底缺行——依赖 B4c
// 导入器停灌后库行才具备权威性，灰度序=db 开关最后翻）。
export type BootFromMode = "events" | "auto" | "db";

export function bootFromMode(): BootFromMode {
  const raw = process.env.CCR_BOOT_FROM;
  if (raw === "auto" || raw === "db") return raw;
  return "events";
}

/** boot 对账：session 表行 vs 回放卡（adopt 前调用）。差异分三类日志（库多行=直写
 *  落了但 events 已压缩掉对应卡；回放多卡=库 lag（帧节流/降级窗）；status 不一致=
 *  切源风险面清单）。auto 态只记日志不动作——生产跑一段零差异后再翻 db。 */
export function bootReconcile(
  port: StoragePort,
  replayed: Map<string, { state: { status?: unknown } }>,
): { dbOnly: string[]; replayOnly: string[]; statusMismatch: string[] } {
  // #292-cutover-P1（A-2）：①查询滤 deleted_at（回放侧 .filter !deleted 同口径——
  // 历史墓碑行此前永久计入 dbOnly，对账零差异门永不成立）；②statusMismatch 实装
  // （行 status vs 回放卡 status 逐 id 比对——头注承诺的第三类差异此前从未计算）
  const rows = port.query<{ id: string; status: string }>("SELECT id, status FROM session WHERE deleted_at IS NULL");
  const replayedIds = new Set(replayed.keys());
  const dbIds = new Set(rows.map((r) => r.id));
  const dbOnly = [...dbIds].filter((id) => !replayedIds.has(id));
  const replayOnly = [...replayedIds].filter((id) => !dbIds.has(id));
  const statusMismatch: string[] = [];
  for (const r of rows) {
    const card = replayed.get(r.id);
    if (!card) continue;
    const st = card.state?.status;
    if (typeof st === "string" && st !== r.status) statusMismatch.push(`${r.id}(db=${r.status},events=${st})`);
  }
  const rec = { dbOnly, replayOnly, statusMismatch };
  if (dbOnly.length === 0 && replayOnly.length === 0 && statusMismatch.length === 0) {
    console.log(`[boot-reconcile] 库↔回放零差异（${rows.length} 会话）——切源（CCR_BOOT_FROM=db）风险面清零`);
  } else {
    console.warn(`[boot-reconcile] 库多 ${dbOnly.length} 行（events 已压缩或直写先行）/回放多 ${replayOnly.length} 卡（库 lag：帧节流/降级窗）/status 不一致 ${statusMismatch.length}（切源风险面）——切源前需收敛；样本：dbOnly=${dbOnly.slice(0, 3).join(",")} replayOnly=${replayOnly.slice(0, 3).join(",")} mismatch=${statusMismatch.slice(0, 3).join(",")}`);
  }
  return rec;
}

// ---------- #292-B4c：db 态切源（库行优先喂 adopt，回放兜底缺行） ----------
/** 库行 → ReplayedSession 形状（history.ts reduceHistory 产物对齐）。external 卡
 *  字段从 runtime_state_json 还原（直写侧 rowOf 的对称逆）；managed 卡 agent 侧
 *  （转录路径/汇报链）不在库行——沿用既有 lazy 链，adopt 后由 ensureLeader/拉活
 *  机制按需接管。logs 恒空：timeline 留 events.ndjson（R1 拍板），客户端重连走
 *  内存 replay 补 timeline。 */
export function dbRowsToReplayed(port: StoragePort): Map<string, { state: Record<string, unknown>; logs: unknown[] }> {
  const rows = port.query<{
    id: string; relay_session_id: string | null; group_id: string | null; model: string | null;
    cwd: string; status: string; runtime_state_json: string; started_at: number; updated_at: number; deleted_at: number | null;
  }>("SELECT id, relay_session_id, group_id, model, cwd, status, runtime_state_json, started_at, updated_at, deleted_at FROM session WHERE deleted_at IS NULL");
  const out = new Map<string, { state: Record<string, unknown>; logs: unknown[] }>();
  for (const r of rows) {
    let rs: Record<string, unknown> = {};
    try { rs = JSON.parse(r.runtime_state_json) as Record<string, unknown>; } catch { /* 空对象缺省 */ }
    out.set(r.id, {
      state: {
        session_id: r.id,
        relay_session_id: r.relay_session_id ?? "",
        project_gid: r.group_id ?? undefined,
        cwd: r.cwd,
        model: r.model ?? undefined,
        status: r.status,
        title: typeof rs.title === "string" ? rs.title : r.id.slice(0, 8),
        action_summary: typeof rs.action_summary === "string" ? rs.action_summary : "（库恢复）",
        last_error: rs.last_error ?? null,
        done_reason: rs.done_reason ?? null,
        duration_ms: rs.duration_ms ?? null,
        historical: rs.historical === true,
        external: rs.external === true,
        cli_pid: rs.cli_pid ?? null,
        pinned: rs.pinned === true,
        saved: rs.saved === true,
        started_at: r.started_at,
        updated_at: r.updated_at,
        stats: { files_changed: 0, lines_added: 0, lines_deleted: 0 },
      },
      logs: [],
    });
  }
  return out;
}

/** #292-B4c 切源合并（DEV-125 施工图 Fix A 出舱，原内联于 index.ts 启动序）：
 *  dbRowsToReplayed 的库行卡合并进回放卡 Map——库行结构列（status/时间戳/gid）权威，
 *  runtime 域字段（title/summary/stats/logs）库缺失/占位时回落回放值。出舱动机：
 *  合并逻辑内联在启动序里隔离单测够不着（DEV-125「隔离单测不复现」的结构性原因），
 *  出舱后合并组合面可测（tests/test-boot-from-db-logs.ts）。
 *  DEV-125 根修：logs 兜底此前读 prev.state.logs——SessionState 无 logs 字段（types.ts），
 *  条件恒 false 死代码（生产 boot 日志「runtime 域回放兜底 0」签名，2026-12-01
 *  10:26 实录 100/100 会话时间线被清）。本函数修为 prev.logs（ReplayedSession 顶层
 *  字段，history.ts reduceHistory 产物，逐条 ts=events.ndjson 原值）——切源不再清空
 *  回放时间线，web-console 历史「全部显示现在」塌陷根除。
 *  返回计数供 boot 日志（index.ts 单行调用）：dbRows/merged/fieldFallback（title＋logs
 *  两类 runtime 域回放兜底合计）。 */
export function mergeDbOverReplayed(
  port: StoragePort,
  replayed: Map<string, { state?: Record<string, unknown>; logs?: unknown[] }>,
): { dbRows: number; merged: number; fieldFallback: number } {
  const fromDb = dbRowsToReplayed(port);
  let merged = 0;
  let fieldFallback = 0;
  for (const [id, rs] of fromDb) {
    if (!replayed.has(id)) { replayed.set(id, rs); merged++; }
    else {
      // #292-cutover-P1（B-F2）：字段级合并——pre-flip 库行 runtime_state_json 是
      // importer 形状（无 title/action_summary），无条件覆盖=历史标题回退 UUID 前
      // 缀/摘要变占位文案。规则：DB 行结构列（status/时间戳/gid）权威，runtime 域
      // 字段 DB 缺失/占位时回落回放值（title 空/8 位前缀、summary=「（库恢复）」、
      // stats 全零视为缺失信号）
      const prev = replayed.get(id);
      if (prev?.state) {
        const ns = rs.state as Record<string, unknown>;
        const dbTitle = typeof ns.title === "string" ? ns.title : "";
        const dbSummary = typeof ns.action_summary === "string" ? ns.action_summary : "";
        const dbTitleMissing = !dbTitle || dbTitle === id.slice(0, 8);
        const dbSummaryMissing = !dbSummary || dbSummary === "（库恢复）";
        const statsZero = (ns.stats as { files_changed?: number } | undefined)?.files_changed === 0
          && (ns.stats as { lines_added?: number } | undefined)?.lines_added === 0;
        if (dbTitleMissing && typeof prev.state.title === "string" && prev.state.title) { ns.title = prev.state.title; fieldFallback++; }
        if (dbSummaryMissing && typeof prev.state.action_summary === "string" && prev.state.action_summary) ns.action_summary = prev.state.action_summary;
        if (statsZero && prev.state.stats && typeof prev.state.stats === "object") ns.stats = prev.state.stats;
        // DEV-125 Fix A：logs 兜底修活——prev.logs（ReplayedSession 顶层字段），
        // 非 prev.state.logs（SessionState 无此字段=恒 false 死代码）。回放 logs 逐条
        // ts=events.ndjson 原值，切源合并保它=时间线不塌「现在」；计入 fieldFallback
        // （runtime 域回放兜底合计口径，boot 日志「兜底 >0」即本修生效签名）
        if (Array.isArray(prev.logs) && prev.logs.length > 0) { rs.logs = prev.logs; fieldFallback++; }
      }
      replayed.set(id, rs); // 结构列仍库行权威（直写终态>压缩回放态）
    }
  }
  return { dbRows: fromDb.size, merged, fieldFallback };
}
