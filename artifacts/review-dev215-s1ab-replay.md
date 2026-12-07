# DEV-215 P3-1 审计与实施方案（night-arch 只读席，2026-12-07）

> 基线：本地 dev tip `2d329a0a`（网络故障窗，未 fetch/push/gh）。
> 本席纪律：只读审计，不改代码。本文件为审计证据 + 机械可执行实施方案，供代码席拆单执行。

## 一、结论

1. **P3-1 成立（CONFIRMED）**：S1A/S1B 的「空窗事件补发到达」断言实际只证明「事件到达」——inject 先于故障注入发起，事件在切断前已实时送达，未必经补发路径。
2. **修法裁定：方案②（强化语义）可行且应采纳，但注入位必须是「检出后」而非朴素的「切断后」**。「检出后注入」是唯一零竞态点位，机制链已源码坐实（见三）；朴素「切断后注入」在 S1B 会**确定性必红**（见四）。
3. 本席按用户 2026-11-28 定立的只读禁令不改代码；方案已细化到 diff 级机械粒度（见五），建议转派代码席执行。
4. **附带新发现（超 P3-1 范围，建议另行立项）**：黑洞开启窗事件丢失面——产品级 P2 缺口，见七。

## 二、病灶复核（P3-1 原文口径逐条对码）

- **S1A**：`relay/tests/test-dev198-s3r1-proc.ts:345` `await inject(...)` 先于 `:347` `await proxy!.sever()`；断言在 `:358`。inject 的 HTTP 往返为 ms 级，帧经 relay→代理→桥→手机先于 sever 生效——断言通过时事件多半已在手机 inbox 里，走的是实时链路。
- **S1B**：`:371` inject 先于 `:373` `blackhole()`；断言在 `:385`。同构。
- **对照组（诚实设计，无需动）**：
  - S2 手机腿 `:415-416`：先 `oldWs.close()` 后 inject——手机腿已断，事件**不可能**实时到达，必经缓冲+补发。真强制。
  - S4 `:465-466`：pre 事件**先验证已送达**再 kill（「区分会合与补发」的注释即此意），`:478` 断言换代后 SNAPSHOT/replay。
- 现行 S1A `:358` 还带一个隐性竞态：若 sever 恰落在帧在飞窗（服务端账本已推进、手机未收），该帧永久丢失（见七的机制），断言会 flake——现行代码「碰巧」几乎总是先送达。这正是 P3-1 所指「未必经补发路径」的机理。

## 三、方案②的机制链（为何「检出后注入」确定性走补发）

1. **断联检出后 ws 确定性非 OPEN**：drop 账本行落地 = close 事件已处理（`relay/src/cloud-client.ts` close 处理器写 drop 行），readyState=CLOSED；此后重试期为 CONNECTING。两种态都被 `onEnv` 首行拦截：`cloud-client.ts:1334-1335` `if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;` —— 注入的事件**不推送、`st.lastSeq` 不推进**（推进逻辑在 `:1345`，仅在 OPEN 态执行），事件只入 bus 账本。
2. **close 处理器**（`cloud-client.ts:513-516`）：active 手机入 `resumeOnOpen` 集、置 inactive。
3. **重连 open**（`:443-462`）→ `replayResumeOnOpen()`（`:756-765`）→ `resumePhone(dev, st.lastSeq)`。
4. **`resumePhone`**（`:773`，replay 分支 `:791-809`）：`replay = bus.replayAfter(st.lastSeq)` —— 断联窗事件的 seq > 冻结的 `st.lastSeq`，必在重放集内 → `:797-808` `sendSealed` 逐帧补发 → 手机收帧。**这就是被坐实的补发路径**。
5. 手机侧 relay-online 自动 hello(last_seq)（harness `:255-258`）会再触发一次 `resumePhone`——同一事件可能双收，`dupSeq` 计数 +1/恢复点，远低于收口契约 `dupSeq ≤ 20×恢复窗`（harness `:489-490`）。**141 断言口径不受影响**（见六静态复核）。

## 四、⚠️ 朴素②的翻车点位（「断言 29 教训」的机制化）

- **若注入位放在 `blackhole()` 之后、心跳判死之前**：socket 仍 OPEN（paused），`onEnv` 照走 `:1345`——`sendSealed`（`cloud-client.ts:610-617`）对 paused socket 的 send 是本地缓冲成功、无条件 return true → `st.lastSeq` 被推进 → 帧滞死于内核缓冲，心跳 terminate 后**永久丢失** → 重连 `replayAfter(st.lastSeq)`=∅ → 断言**确定性失败**（必红，不是 flake）。
- **若放在 `sever()` 之后、close 事件处理前的窄窗**：readyState 仍 OPEN，同构竞态 → 真 flake。
- **稳态注入位 = 检出断言通过之后**（drop 账本行已落地，ws 状态无歧义）：
  - S1A：inject 从 `:345` 移到 `:350`（`const dropTs = ...`）之后、`await wait(c.outage)`（`:351`）之前；
  - S1B：inject 从 `:371` 移到 `:377`（`sample("S1B-blackhole 检出", detMs)`）之后、`await wait(3_000)`（`:378`）之前。

## 五、机械执行指令（给代码席）

文件 `relay/tests/test-dev198-s3r1-proc.ts`（基线 `2d329a0a`）：

1. S1A 循环内：删除 `:345` 的 `await inject(\`s1a-hole-${c.tag}-${i}\`);`；在 `:350` `const dropTs = ...` 行后插入同一语句（同缩进）。
2. S1B 循环内：删除 `:371` 的 `await inject(\`s1b-hole-${i}\`);`；在 `:377` `sample(...)` 行后插入同一语句。
3. （可选）`:358`/`:385` 断言名补注「（检出后注入，必经补发）」；若实测回落①，则断言措辞改「到达（实时链路）」并注释不证补发——如实分档。
4. 验收（照任务单）：`cd relay && env -u CCR_ORG_DIR npx tsx tests/test-dev198-s3r1-proc.ts` 连跑 ≥3 次 141/0 无 flake；`npx tsc --noEmit` 0 错；生产 relay pid 对照前后一致。分支 `agent/night-arch/dev-215`（或代码席自己名下），网络窗内本地保留、回执注明分支名。
5. **并发碰撞警告**：本席审计时（12-07 01:26 起）`/private/tmp/cc-deck-w-dev211-base` 工作树有同 harness 实例在跑——两实例共享伪项目位 `~/.cc-deck-dev198-fakeproj`（harness 收尾 `rmSync` 互拆）。复跑前先 `pgrep -f dev198` 确认无并发实例。

## 六、基线证据（本席只读采集）

- **断言数静态复核 = 141** ✓：setup 9 + S1A 7×6 轮 + S1B 5×3 + S2-relay 腿 6×3 + S2-手机腿 4×3 + S3 6×3 + S4 8×3 + 全局收口 3。「口径不降」的基准即此数。
- **tsc 基线**：`relay` 包 `npx tsc --noEmit` 0 错（2026-12-07 实测）。
- **harness 未复跑**：dev211-base 并发实例占用 FAKEPROJ 共享位，本席避免互拆（见五.5）；改后连跑 ≥3 是代码席验收步。
- **生产 relay 零触碰**：本席全程零进程改写动作（仅 ps/git/grep/读文件 + tsc）；审计中观察到的 dev198 桥/relay 进程（pid 13943/13983 等）**属 dev211-base 工作树，非本席所启**。pid 前后对照见 issue 回执。

## 七、附带新发现（建议另立单，不入 DEV-215）：黑洞开启窗事件丢失面

- **现象**：云腿 OPEN-but-stalled（静默黑洞）期间产生的 bus 事件，`onEnv`（`cloud-client.ts:1345`）经 `sendSealed`（`:610-617`，send 即 true）推进 `st.lastSeq`，帧滞死缓冲；心跳判死重连后 `replayResumeOnOpen`（`:762`）用 `st.lastSeq` 起重放、**无回退** → `replayAfter`=∅ → 事件对「桥腿仍健康的手机」**永久丢失**（手机自身连接不断，不会带自己的 last_seq 来补）。
- **对照**：ROUTE_MISS 路径有回退 20 帧护栏（`:1034`，W-CLOUD①-补），liveness-stall 路径也有（`:644-645`）——唯独「重连自动补发」路径没有。
- **修法建议（P2，小改）**：`replayResumeOnOpen`→`resumePhone` 的重放起点同样回退 20 帧（「多发无害、客户端按 last_seq 幂等去重」的既有口径 `:1029-1030` 已承保该语义）。影响面=每恢复点多发 ≤20 密封帧；成本小时级。
- **支撑产品方向**：断联恢复「不丢账」承诺在静默丢包形态（S1B 真实语义）下的诚实性。
- 该缺口也反证了本单方案②为何必须钉「检出后注入」——缺口修复前，「黑洞开启窗注入」必红。

---
*night-arch（架构审视席）· 只读审计 · 2026-12-07 · 基线 2d329a0a*
