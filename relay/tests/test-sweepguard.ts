// DEV-134 sweepStalePending 误清扫守卫单测（纯函数直测，无真 CLI）
//
// 根因（test-273-askuser-e2e 复现帧序实证）：SDK 双 lane 竞态——control_request 在
// SDK 侧不 await，消息泵独立消费，CLI 对同一次工具调用先发 assistant 快照/
// stream_event 再发 can_use_tool；泵消费乱序时被门禁调用自己的尾随消息会落在
// pending 上膛之后，被 sweepStalePending 误读成「CLI 已越过权限门」清成 superseded
// （模型收「请求已失效」错误 → 重问/放弃；远程作答变 no such pending request）。
// askuser-e2e 两形态红（timeout 腿/answer 回写腿）同根：竞态落在哪个 phase 就红哪条腿。
//
// 本件直测 sweepExempts/toolUseIdsInMessage 两个纯函数的判定面；端到端行为由
// test-273-askuser-e2e 双形态（钉/不钉沙盒＋外层源金丝雀压测）覆盖。
import { SWEEP_GRACE_MS, sweepExempts, toolUseIdsInMessage } from "../src/agent-adapter.js";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string): void {
  if (!cond) {
    failed++;
    console.error(`FAIL - ${msg}`);
    return;
  }
  passed++;
  console.log(`ok - ${msg}`);
}

const T0 = 1_000_000;
const p = (toolUseId: string, ageMs: number) => ({ toolUseId, created_at: T0 - ageMs });

const assistantWithToolUse: SDKMessage = {
  type: "assistant",
  parent_tool_use_id: null,
  message: {
    role: "assistant",
    content: [
      { type: "text", text: "我先问一下" },
      { type: "tool_use", id: "call_ask1", name: "AskUserQuestion", input: { questions: [] } },
    ],
  },
  session_id: "s",
} as unknown as SDKMessage;

const streamStartToolUse: SDKMessage = {
  type: "stream_event",
  parent_tool_use_id: null,
  event: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "call_ask1", name: "AskUserQuestion" } },
  session_id: "s",
} as unknown as SDKMessage;

const streamTailNoId: SDKMessage = {
  type: "stream_event",
  parent_tool_use_id: null,
  event: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { input_tokens: 10 } },
  session_id: "s",
} as unknown as SDKMessage;

const assistantOtherTool: SDKMessage = {
  type: "assistant",
  parent_tool_use_id: null,
  message: {
    role: "assistant",
    content: [{ type: "tool_use", id: "call_bash9", name: "Bash", input: { command: "ls" } }],
  },
  session_id: "s",
} as unknown as SDKMessage;

const resultMsg: SDKMessage = { type: "result", subtype: "success", duration_ms: 1, session_id: "s" } as unknown as SDKMessage;

// ---------- ① 身份守卫：消息即被门禁的调用本身 ----------
assert(toolUseIdsInMessage(assistantWithToolUse).has("call_ask1"), "① assistant 完整消息提取 tool_use 块 id");
assert(toolUseIdsInMessage(streamStartToolUse).has("call_ask1"), "① stream_event content_block_start 提取 tool_use 块 id");
assert(toolUseIdsInMessage(streamTailNoId).size === 0 && toolUseIdsInMessage(undefined).size === 0, "① 无身份消息（message_delta/undefined）返回空集");
assert(
  sweepExempts(p("call_ask1", 60_000), assistantWithToolUse, T0),
  "① 身份命中：老 pending 也豁免——携带本 pending tool_use 块的消息永远证明不了越门",
);
assert(
  sweepExempts(p("call_ask1", 60_000), streamStartToolUse, T0),
  "① 身份命中（stream_event 形）：同代 tool_use 起点帧尾随到达同判豁免",
);
assert(
  !sweepExempts(p("call_ask1", 60_000), assistantOtherTool, T0),
  "① 身份不命中且过宽限：别的新调用（真推进）照常清扫——守卫不吞真孤儿",
);

// ---------- ② 上膛宽限：同代尾随无身份消息（µs~ms 级联）不定罪 ----------
assert(sweepExempts(p("call_ask1", 10), streamTailNoId, T0), "② 宽限窗内：刚上膛的 pending 遇无身份尾随消息豁免");
assert(
  !sweepExempts(p("call_ask1", SWEEP_GRACE_MS + 1), streamTailNoId, T0),
  "② 宽限窗外：同款消息晚到（>SWEEP_GRACE_MS）恢复清扫——真孤儿只晚不漏",
);
assert(sweepExempts(p("call_ask1", 10), assistantOtherTool, T0), "② 宽限窗内：别的新调用早到也先放行（等下一枚消息再收口）");

// ---------- ③ result 触发不豁免：回合终点无同代歧义 ----------
assert(!sweepExempts(p("call_ask1", 10), resultMsg, T0), "③ result 触发：宽限/身份均不适用——CLI 不可能在回合终点仍阻塞 canUseTool");

// ---------- ④ 边界 ----------
assert(SWEEP_GRACE_MS >= 1_000, "④ 宽限窗 ≥1s（微任务级联延迟 15x+ 余量锚）");

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
