// T1（DEV-43）：wakeup 服务进程内登记口 + HTTP 载荷校验——index.ts 装配、ws-server
// /api/wakeup 消费。WakeupService 实例由 index.ts 在 patrol 同闸内构造（mgr/cfg 在
// 手边），HTTP 面经此单例取用——不把服务塞进 StartServerOptions（装配序：ws-server
// 起在 patrol 之前，opts 传递时服务还不存在）。
import type { ArmWakeupInput, WakeupPredicate, WakeupService, WakeTarget } from "./wakeup.js";

let svc: WakeupService | null = null;

export function setWakeupService(s: WakeupService): void {
  svc = s;
}

export function getWakeupService(): WakeupService | null {
  return svc;
}

// 词表单点（types.ts SessionStatus / projects.ts D18 五态——HTTP 面只收已知值，
// 防拼写幽灵键进规则表后永远不满足）
const SESSION_STATUSES = new Set(["WORKING", "WAITING", "ERROR", "DONE"]);
const BOARD_STATUSES = new Set(["planned", "backlog", "claimed", "submitted", "ready_to_install", "done"]);
// E1（v8-M1）：wake 目标词表（pm/user/both——HTTP 面同词表闸口径，防幽灵档位）
const WAKE_TARGETS = new Set(["pm", "user", "both"]);

/** POST /api/wakeup action=arm 载荷校验。合法返回 {ok:true, rule}，否则 {ok:false, error}。 */
export function armWakeupFromHttp(p: Record<string, unknown>): { ok: boolean; rule?: ArmWakeupInput; error?: string } {
  const title = typeof p.title === "string" ? p.title.trim() : "";
  const body = typeof p.body === "string" ? p.body.trim() : "";
  const createdBy = typeof p.createdBy === "string" && p.createdBy.trim() ? p.createdBy.trim().slice(0, 64) : "http";
  if (!title || !body) return { ok: false, error: "title/body 必填" };
  const pr = p.predicate;
  if (!pr || typeof pr !== "object") return { ok: false, error: "predicate 必填" };
  const o = pr as Record<string, unknown>;
  let predicate: WakeupPredicate;
  if (o.kind === "session_status") {
    const status = typeof o.status === "string" ? o.status : "";
    if (!SESSION_STATUSES.has(status)) return { ok: false, error: `session_status.status 必须是 ${[...SESSION_STATUSES].join("/")}` };
    predicate = {
      kind: "session_status",
      status,
      ...(typeof o.sessionId === "string" && o.sessionId ? { sessionId: o.sessionId.slice(0, 64) } : {}),
      ...(o.external === true ? { external: true } : {}),
    };
  } else if (o.kind === "board_entry_status") {
    const status = typeof o.status === "string" ? o.status : "";
    if (!BOARD_STATUSES.has(status)) return { ok: false, error: `board_entry_status.status 必须是 ${[...BOARD_STATUSES].join("/")}` };
    // E2（v8-M2）：entryId 精确键——非空串校验（空串=显式给键但无值，拒——防「以为
    // 锚了卡」的幽灵规则空等 expires）；长度帽 64 与 textIncludes 同档（卡 id 形态
    // t-8hex 远短于帽，帽防的是异常长载荷）。entryId 与 textIncludes 可同场（谓词 AND）。
    const entryId = typeof o.entryId === "string" ? o.entryId.trim() : "";
    if (o.entryId !== undefined && !entryId) return { ok: false, error: "board_entry_status.entryId 须为非空串（卡 id 精确键）" };
    predicate = {
      kind: "board_entry_status",
      status,
      ...(entryId ? { entryId: entryId.slice(0, 64) } : {}),
      ...(typeof o.textIncludes === "string" && o.textIncludes ? { textIncludes: o.textIncludes.slice(0, 64) } : {}),
    };
  } else if (o.kind === "children_done") {
    // E2（v8-M2）：children_done——boardId 必填（组 id 精确键；空/缺=无组可判的幽灵规则）
    const boardId = typeof o.boardId === "string" ? o.boardId.trim() : "";
    if (!boardId) return { ok: false, error: "children_done.boardId 必填（组 id）" };
    predicate = { kind: "children_done", boardId: boardId.slice(0, 64) };
  } else if (o.kind === "notification_pending") {
    const n = Number(o.minCount);
    if (!Number.isInteger(n) || n < 1 || n > 1000) return { ok: false, error: "notification_pending.minCount 须为 1..1000 整数" };
    predicate = { kind: "notification_pending", minCount: n };
  } else {
    return { ok: false, error: "predicate.kind 必须是 session_status|board_entry_status|children_done|notification_pending" };
  }
  const numField = (v: unknown): number | undefined => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const triggerAfterMs = numField(p.triggerAfterMs);
  const expiresInMs = numField(p.expiresInMs);
  const expiresAt = numField(p.expiresAt);
  if (p.wake !== undefined && !WAKE_TARGETS.has(String(p.wake))) {
    return { ok: false, error: `wake 必须是 ${[...WAKE_TARGETS].join("/")}` };
  }
  const wake = p.wake === undefined ? undefined : String(p.wake) as WakeTarget;
  return {
    ok: true,
    rule: {
      predicate,
      title: title.slice(0, 120),
      body: body.slice(0, 500),
      createdBy,
      ...(typeof p.level === "string" && p.level ? { level: p.level.slice(0, 16) } : {}),
      ...(triggerAfterMs !== undefined ? { triggerAfterMs } : {}),
      ...(expiresInMs !== undefined ? { expiresInMs } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(wake ? { wake } : {}),
    },
  };
}
