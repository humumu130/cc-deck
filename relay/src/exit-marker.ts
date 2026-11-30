// F6 首启自检（DEV-115）：上次退出状态证据链。
// boot 序轮换写 prev/cur 两笔，SIGINT/SIGTERM 优雅退出写 clean 一笔；扫描侧
// （firstboot-check.ts）只读三件推导「上次运行是否异常退出」。写面仅限 relay
// 生命周期钩子（boot 接管单实例锁之后 / shutdownDiag 内）——体检扫描本身零写
//（只读铁律），SIGKILL/崩溃/断电无钩子可捕获，恰恰构成「异常退出」的证据形态。
// 推导口径：prev（上次 boot 时刻）存在且 clean 缺席或早于 prev → 上次运行未优雅
// 退出；无 prev = 首启或旧版升级（无证据不判，不臆造）。clean 单调随运行序推进
//（每次优雅退出落一笔），故 clean < prev 即「prev 那一运行未走优雅退出」。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const prevFile = (dataDir: string) => join(dataDir, "relay-boot-prev.json");
const curFile = (dataDir: string) => join(dataDir, "relay-boot-cur.json");
const cleanFile = (dataDir: string) => join(dataDir, "relay-clean-exit.json");

interface BootMark { pid: number; at: number }

function readMark(p: string): BootMark | null {
  try {
    const j = JSON.parse(readFileSync(p, "utf8")) as BootMark;
    if (j && Number.isFinite(j.at) && j.at > 0 && Number.isFinite(j.pid)) return { pid: j.pid, at: j.at };
  } catch { /* 缺失/损坏=无证据（证据文件不承担完整性语义——损坏只是丢一次判定窗） */ }
  return null;
}

function writeMark(p: string, mark: BootMark): void {
  try { writeFileSync(p, JSON.stringify(mark)); } catch { /* 证据写失败不阻断 boot/退出主链 */ }
}

/** boot 序轮换：cur（上一次 boot 记录）→ prev，再写新 cur。调用点在单实例锁接管
 *  之后——「让位退出」路径不轮换（另一进程才是真 owner，动它的证据链=污染）。 */
export function rotateBootMarkers(dataDir: string, now = Date.now()): void {
  const cur = readMark(curFile(dataDir));
  if (cur) writeMark(prevFile(dataDir), cur);
  writeMark(curFile(dataDir), { pid: process.pid, at: now });
}

/** 优雅退出落 clean 记录（SIGINT/SIGTERM 的 shutdownDiag 内调用）。 */
export function writeCleanExit(dataDir: string, now = Date.now()): void {
  writeMark(cleanFile(dataDir), { pid: process.pid, at: now });
}

export interface RunExitEvidence {
  /** 上次运行的 boot 时刻（null=无 prev：首启或旧版升级，无从判定）。 */
  prevBootAt: number | null;
  /** 最近一次优雅退出时刻（null=从未优雅退出过）。 */
  lastCleanExitAt: number | null;
  /** true = 上次运行未优雅退出（prev 在且 clean 缺席/早于 prev）。 */
  abnormal: boolean;
  abnormalBootAt: number | null;
}

/** 只读推导上次退出状态（体检扫描与测试消费；本函数零写）。 */
export function readRunExitEvidence(dataDir: string): RunExitEvidence | null {
  const prev = readMark(prevFile(dataDir));
  if (!prev) return null;
  const clean = readMark(cleanFile(dataDir));
  const abnormal = !clean || clean.at < prev.at;
  return {
    prevBootAt: prev.at,
    lastCleanExitAt: clean ? clean.at : null,
    abnormal,
    abnormalBootAt: abnormal ? prev.at : null,
  };
}
