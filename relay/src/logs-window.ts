// 会话窗预算（perf-baseline-2026-12-09 §5.1 P1-1/P1-2 修项，DEV-288/#366 收窗判读的
// 高水线跟进——#366 已判「驻留非泄漏」：1.21GB 峰→233MB 同进程回落，本模块降的正是
// 这个「峰」与回落等待期）：
//   · 字节帽 LOGS_WINDOW_BYTES（缺省 4MB/会话，CCR_LOGS_WINDOW_BYTES 可调）：logs 窗
//     此前只有计数帽一维（W-INJECT④ 1500 条），重型条目（tool detail 4KB/full 10KB/
//     diff 行）把单窗推到 ~22MB、20 窗理论顶 ~450MB——DEV-288 的 RSS 上带爬升主体。
//     典型窗（1500×~1KB≈1.5MB）永不触帽=行为零变化；病态重窗从 22MB 压到 4MB 顶。
//   · idle 归档裁留 ARCHIVED_LOGS_KEEP（缺省 50，CCR_ARCHIVED_LOGS_KEEP 可调）：
//     DONE＋12h 无事件的归档卡即释放窗（P1-2——此前全量驻留等容量驱逐，回落周期
//     =驱逐压力/GC；现=12h 定时回收，重启重放回填的窗靠 60s sweep 再裁=自愈）。
// 记账法：per-entry 字节 WeakMap 记忆化＋宿主 logsBytes 增量维护；logsBytes 缺席
// （重放建窗/旧路径）时惰性全量重算一次（O(n) stringify，ms 级，每会话至多一次）——
// boot 重放零新增成本（perf-baseline §4.3：boot wall 的 parse 面不动）。
// 计数帽 1500 与 W-INJECT④ 语义零变化（「数天常规量」覆盖照旧——300→1500 的生产
// 实锤论证见 history.ts 头注），字节帽只从最旧端多裁，方向与计数帽一致。
import type { LogEntry } from "./types.js";

// W-INJECT④ 值随迁单源：原 history.ts MAX_LOGS_PER_SESSION＋session-manager 六处内联
// 字面量收敛到此（「为什么是 1500」的完整论证在 history.ts 头注，不重复）。
export const LOGS_WINDOW_COUNT = 1500;

export const LOGS_WINDOW_BYTES = (() => {
  const n = Number(process.env.CCR_LOGS_WINDOW_BYTES);
  return n > 0 ? n : 4 * 1024 * 1024;
})();

// = SNAPSHOT_LOGS_PER_SESSION（snapshot-budget.ts）同值对齐：归档卡在 WAN 快照面
// （每会话 50 条帽）看到的条数不变；独立常量非 import 耦合——快照帽与驻留帽是两个
// 域的数，值对齐是设计意图不是恒等约束。
export const ARCHIVED_LOGS_KEEP = (() => {
  const n = Number(process.env.CCR_ARCHIVED_LOGS_KEEP);
  return n > 0 ? n : 50;
})();

/** 有 logs 窗的宿主（ManagedSession 的结构子集——测试桩/纯数据宿主同构即可用） */
export interface LogsWindowHost {
  logs: LogEntry[];
  /** 窗字节账（JSON 序列化口径）。undefined=未记账（首次触账时惰性重算） */
  logsBytes?: number;
}

const entryBytesMemo = new WeakMap<object, number>();

/** 单条字节量（与 snapshot-budget 的预算量纲同口径）：一次计算终身记忆（条目入窗
 * 后对象整体换新才换账——同 id 顶替路径语义，见 replaceLogBounded） */
export function entryBytes(e: LogEntry): number {
  let b = entryBytesMemo.get(e);
  if (b === undefined) {
    try {
      b = Buffer.byteLength(JSON.stringify(e));
    } catch {
      b = 1024; // 环引用等异常形态的兜底估值（正常载荷不会走到）
    }
    entryBytesMemo.set(e, b);
  }
  return b;
}

function windowBytes(s: LogsWindowHost): number {
  if (s.logsBytes === undefined) {
    let t = 0;
    for (const e of s.logs) t += entryBytes(e);
    s.logsBytes = t;
  }
  return s.logsBytes;
}

/** 两维裁剪：计数帽（W-INJECT④ 原语义）＋字节帽（P1-1）。字节超帽从最旧条起整条
 * 丢弃（与计数帽同向），保底 1 条（snapshot-budget 物理下限同款纪律）。字节裁先
 * 数一遍该丢几条再一次 splice（逐条 shift 是 O(n²) 的笨办法，帽上稳态每 push 一次
 * 至多裁一两条，批切恒 O(n)） */
export function trimLogsWindow(s: LogsWindowHost): void {
  if (s.logs.length > LOGS_WINDOW_COUNT) {
    const total = windowBytes(s);
    const drop = s.logs.splice(0, s.logs.length - LOGS_WINDOW_COUNT);
    let d = 0;
    for (const e of drop) d += entryBytes(e);
    s.logsBytes = total - d;
  }
  if (windowBytes(s) > LOGS_WINDOW_BYTES) {
    let drop = 0;
    let acc = 0;
    while (s.logs.length - drop > 1 && (s.logsBytes as number) - acc > LOGS_WINDOW_BYTES) {
      acc += entryBytes(s.logs[drop] as LogEntry);
      drop++;
    }
    if (drop > 0) {
      s.logs.splice(0, drop);
      s.logsBytes = (s.logsBytes as number) - acc;
    }
  }
}

/** 追加一条并两维裁剪（session-manager 各 push 口的统一 funnel）：O(1) 记账，超帽
 * 才发生裁剪；正常路径无 stringify 全窗扫（entryBytes 记忆化只算新条） */
export function pushLogBounded(s: LogsWindowHost, entry: LogEntry): void {
  const total = windowBytes(s);
  s.logs.push(entry);
  s.logsBytes = total + entryBytes(entry);
  trimLogsWindow(s);
}

/** 同 id 顶替（#73 流式块原地替换）：对象整体换新，账随差值；顶替可变大（流式增长
 * 快照逐行变长），变大后超字节帽照裁最旧端——计数帽不受顶替影响（原语义：替换不
 * 占 1500 条帽） */
export function replaceLogBounded(s: LogsWindowHost, i: number, entry: LogEntry): void {
  const total = windowBytes(s);
  const old = s.logs[i] as LogEntry;
  s.logs[i] = entry;
  s.logsBytes = total - entryBytes(old) + entryBytes(entry);
  trimLogsWindow(s);
}

/** 删条出账（removeExternalLog 撤流式占位块用）：账随删条递减保持精确 */
export function removeLogAt(s: LogsWindowHost, i: number): LogEntry {
  const total = windowBytes(s);
  const removed = s.logs.splice(i, 1)[0] as LogEntry;
  s.logsBytes = total - entryBytes(removed);
  return removed;
}

/** P1-2 idle 归档即释放：裁留末 keep 条，返回释放条数。深史仍在 events.ndjson（窗只
 * 是内存缓存，落盘在 SESSION_LOG emit 时已发生），重启重放照常回填 ≤1500 条。 */
export function archiveTrimLogs(s: LogsWindowHost, keep: number = ARCHIVED_LOGS_KEEP): number {
  if (s.logs.length <= keep) return 0;
  const total = windowBytes(s);
  const drop = s.logs.splice(0, s.logs.length - keep);
  let d = 0;
  for (const e of drop) d += entryBytes(e);
  s.logsBytes = total - d;
  return drop.length;
}
