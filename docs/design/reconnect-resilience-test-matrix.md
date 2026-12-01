# 断联专项测试矩阵（S3-R1 模拟层 harness＋B1-B3 用例预置）（DEV-113）

> 矩阵归属：断联专项（DEV-75，总控 DEV-112 夜班 v8.2.2）。与施工图 `docs/design/reconnect-resilience.md` 同域配套。
> harness 实现：`relay/tests/test-s3-r1-netfail.ts`（DEV-113 建，分支 `agent/night-arch/s3-r1-harness`）。
> 基线报告：`~/.cc-deck/artifacts/s3-r1-baseline-2026-11-30.md`（对 dev tip `59ae6b98` 全量跑）。
> 矩阵口径：**场景 × 行为 × 断言**三轴。断言形态三档——【行为】真桥/真进程/纯函数实跑、【锚】源码 readFileSync 锚（RN/Rust/native 域 node 不可及，防回归地基）、【复跑】既有单测 spawn 复跑。

## 0. 依赖面与登记

| 面 | 落点 | 说明 |
|---|---|---|
| harness 文件 | `relay/tests/test-s3-r1-netfail.ts` | 直跑 `cd relay && env -u CCR_ORG_DIR npx tsx tests/test-s3-r1-netfail.ts` |
| npm 注册 | `relay/package.json` → `test:s3-r1-netfail` | matrix-guard 反向注册闸覆盖 |
| CI 矩阵 | `relay/tests/ci.json` matrix 尾追 `test:s3-r1-netfail` | minMatrix 160 不动（166/160） |
| E 段依赖 | `expo-app/node_modules` | **CI 不装 expo 依赖**（relay.yml 只 `npm ci` relay+cloud-bridge）——E1/E2 缺依赖时 SKIP 计数不红；本地全量跑 |
| 沙盒 | `test-lib.ts pinSandbox` | data/org 双目录 mkdtemp 隔离，零生产数据触面 |

## 1. S2-A1/A2/A3 已落地行为——四场景用例（harness 已实现，全绿）

四场景 = DEV-75 测试轮定义 R1（断网恢复／WiFi↔蜂窝切换／云桥重启／relay 重启）。A1/A2/A3 三件合入锚：cc0644b6（A1）、59ae6b98（A2）、0ec49a52（A3）。

| 用例 | 断言 | 形态 | 场景 | 状态 |
|---|---|---|---|---|
| P1-1 | store ctor 订阅 `subscribeNetEvents→onNetEvent`（唯一触点 net-watch） | 锚 | WiFi↔蜂窝 | ✅ |
| P1-2 | 翻真判定 `isConnected===true && was!==true`（首事件基线未立也算） | 锚 | 断网恢复 | ✅ |
| P1-3 | NONE/UNKNOWN 不算有效换型 | 锚 | WiFi↔蜂窝 | ✅ |
| P1-4 | 翻假/无变化不动作（`if (!became && !switched) return`——退避接管） | 锚 | 断网恢复 | ✅ |
| P1-5 | online→connResumeProbe（800ms 判死＋零延迟重连链） | 锚 | WiFi↔蜂窝 | ✅ |
| P1-6 | reconnecting/offline/idle/connecting→connConnect（清退避 timer） | 锚 | WiFi↔蜂窝 | ✅ |
| P1-7 | awaitWake 不抢（等 relay-online 广播秒级快路） | 锚 | relay 重启 | ✅ |
| P1-8 | net-watch 动态 require＋try/catch 降级、无事件源返 null（55s 看门狗回落） | 锚 | 全场景 | ✅ |
| P2-1 | `fn relay_variant_env` 在＋内嵌 spawn/plist 渲染两处同源（双变体三隔离不漂移） | 锚 | relay 重启 | ✅ |
| P2-2 | `fn relay_service_label`＋status 暴露 label 字段 | 锚 | relay 重启 | ✅ |
| P2-3 | `fn exit_retention_decision`＋`fn show_exit_retention_dialog`（C-b 退出挽留） | 锚 | relay 重启 | ✅ |
| P2-4 | `fn lsof_output_has_remote_peers`（退壳挽留条件=活跃 ws 客户端） | 锚 | relay 重启 | ✅ |
| P2-5 | deploy/mac-relay-launchd enable/disable/graceful-restart 三件在位 | 锚 | relay 重启 | ✅ |
| P3-1 | `onExternalWake` 分诊入口＋原生 wake 桥接（三入口互不挤占） | 锚 | relay 重启/断网恢复 | ✅ |
| P3-2 | Kotlin `Events("onFgsRestart","onHeartbeatWake")`＋fgsInfo/scheduleHeartbeat/cancelHeartbeat 三 Function | 锚 | relay 重启 | ✅ |
| P3-3 | WorkManager `PeriodicWorkRequest`（15min 最小周期）＋fgs_ever_started 门＋reportLinkState 报位门 | 锚 | relay 重启 | ✅ |
| P3-4 | 电池豁限引导文案（「每 15 分钟自动探测」＋adb `dumpsys deviceidle whitelist` 指引） | 锚 | 全场景 | ✅ |
| P3-5 | notify.ts FGS start/stop 挂收心跳（保活在自愈随行、stop 对称收） | 锚 | relay 重启 | ✅ |
| E1 | A1 mock 网络事件状态机全绿（DEV-79 `test-s2a1-netevent.ts`：翻真分诊/跨网互切/fastRetry/awaitWake 不抢/单源过滤/降级安全） | 复跑 | WiFi↔蜂窝 | ✅ |
| E2 | A3 selfheal 决策矩阵全绿（DEV-78 `test-selfheal.mts`：心跳门/分诊矩阵/报位拍） | 复跑 | relay 重启 | ✅ |
| B-1 | hello→加密 SNAPSHOT、relay 侧设备 active（云链路就绪基线） | 行为 | 全场景 | ✅ |
| S1-1 | 在线窗事件实时下发（对照组——下发链健康） | 行为 | 断网恢复 | ✅ |
| S1-2 | 手机腿断→last_seq 立起→黑洞窗事件→重连补 hello→**replay/SNAPSHOT 双路径补发到达** | 行为 | 断网恢复 | ✅ |
| S1-3 | 手机 seq 推进到断网窗之后（不丢账） | 行为 | 断网恢复 | ✅ |
| S1-4 | 手机腿断联在 link-quality 账本**无迹**（R5 遥测盲区现状）——**TODO(B3)：B3 合入后翻转为断言 `src=rn` 行存在** | 行为 | 断网恢复 | ✅(现状锚) |
| S3-1 | relay 换代重启（同 identity 新实例）→ 桥 rl- 重登记 → 手机收 relay-online 广播（实测 ~50ms，承诺线 ≤10s） | 行为 | relay 重启 | ✅ |
| S3-2 | hello 后新实例 resume 产物到达（replay/SESSIONS_RECONCILE/SNAPSHOT 三形态任一——换代不丢账） | 行为 | relay 重启 | ✅ |
| S3-3 | 新 relay 侧设备重新 active | 行为 | relay 重启 | ✅ |
| S4-1 | 桥关停→手机/relay 双腿齐断→黑洞窗事件 | 行为 | 云桥重启 | ✅ |
| S4-2 | 桥复拉→relay 腿自动重连（退避 1s 起 15s 封顶）＋relay-online 再广播（基线实测总断窗 ~1s） | 行为 | 云桥重启 | ✅ |
| S4-3 | 桥重启窗事件经补发链到达（双腿恢复后不丢账） | 行为 | 云桥重启 | ✅ |
| S4-4 | 桥腿断连/恢复在账本**有迹**（src=bridge kind=drop/reconnect 带 downtimeMs——与 S1-4 手机腿盲区对照） | 行为 | 云桥重启 | ✅ |

**模拟层等效性说明（非真机的边界，如实记账）**：S1 手机腿「断网→重连」以假手机 ws 断连＋补 hello 等效——A1 真正的「事件驱动」（NetInfo 翻真触发）在 node 模拟层不可及（RN 原生域），其状态机语义由 E1 复跑全量覆盖；S3 relay 重启以 CloudClient 换代等效（同 identity 新实例），launchd 服务化真形态在 P2 锚＋装机验收（A2 验收单）覆盖。真机腿归 R2 真机轮。

## 2. B1-B3 用例骨架（DEV-107 在途——行为断言 TODO 占位，B 合入后填实即跑）

> 填实纪律：DEV-107 卡面验收锚为准；若 DEV-107 随件已落配套测试（如 `test-s2b-devwatchdog.ts` WIP 已在途），**以该件为准、本矩阵不重复建面**，只把对应行标「由 DEV-107 件覆盖」；剩余项按 §2.x 填入 harness 新段（S-B*），沿用 pinSandbox＋真桥假手机范式。B1/B2 触 `relay/src/cloud-client.ts`——harness 只读该文件做锚，不改生产代码。

### B1｜relay 侧设备活性看门狗（R5 根修，cloud-client.ts）

| 用例 | 断言（按 DEV-107 卡面验收锚） | 形态 | 状态 |
|---|---|---|---|
| B1-P1 | `deviceStaleMs()` 纯函数：缺省 90s／env `CCR_DEV_STALE_MS` 覆盖／非法值回落／0 负值不收 | 行为 | TODO |
| B1-W1 | fake timers：90s 无上行（收紧窗测试）→ 设备置 inactive，**lastSeq 冻结**（停止向黑洞推进——与 S1-2 现状「照推」翻转对照） | 行为 | TODO |
| B1-W2 | 看门狗主动补发一发 silent 探测 resume（收得到帧但不置 active——防推送回灌黑洞） | 行为 | TODO |
| B1-W3 | 风暴窗形态不新增 park（parks 计数/miss 计数/退避史零增长） | 行为 | TODO |
| B1-W4 | hello/ping 即复位活性锚＋补发不丢账（黑洞窗事件回放到达） | 行为 | TODO |
| B1-W5 | 命令帧同样刷新活性锚（任何上行帧三形统一） | 行为 | TODO |
| B1-P2 | 看门狗挂 5s tick 接线源码锚 | 锚 | TODO |
| B1-真机 | 真机杀 App 后 relay ≤2min 停推（R2 真机轮，不在模拟层） | 真机 | R2 |

### B2｜resume 序列化让路＋滞胀收敛（R4 缓解面，cloud-client.ts）

| 用例 | 断言 | 形态 | 状态 |
|---|---|---|---|
| B2-P1 | replay 循环每 25 帧 `setImmediate` 让路接线锚（resumePhone/resumeWan 双处） | 锚 | TODO |
| B2-行1 | 大欠账 replay（>460 帧冷启 SNAPSHOT 重建路径已存在）——让路后补发期间 ping 心跳**不停摆**（滞胀窗内看门狗仍按拍走） | 行为 | TODO |
| B2-P2 | SNAPSHOT payload 探测复用单次序列化锚（probe 与实发不重复 serialize） | 锚 | TODO |
| B2-P3 | `monitorEventLoopDelay` 直方图行进 embedded-relay.log（60s 一拍，>100ms 段计数）接线锚 | 锚 | TODO |
| B2-压测 | 重连风暴×同机满载 loop-lag P95 −30%、downtime p95 不劣化（R3 soak/压测轮，不在 R1 模拟层） | 压测 | R3 |

### B3｜手机遥测盲区收口（取证基建，expo-app＋relay）

| 用例 | 断言 | 形态 | 状态 |
|---|---|---|---|
| B3-行1 | 假手机上行 `COMMAND_TELEMETRY_LINK` 遥测帧 → relay 写 `link-quality.ndjson` 出 `src=rn` 行（模拟层可真跑） | 行为 | TODO |
| B3-行2 | **翻转 S1-4**：手机腿断联事件在账本有迹（断网/切网可从账本回放——DEV-107 卡面验收锚原文） | 行为 | TODO（改 harness S1-4 断言方向） |
| B3-P1 | `/api/telemetry/link` 调试口 7 天窗手机腿摘要字段锚（现 summary 面向 bridge/web） | 锚/行为 | TODO |
| B3-P2 | store.ts 遥测上报链接线锚（COMMAND_TELEMETRY_LINK 构造+发送——版本对齐后装机包核） | 锚 | TODO |
| B3-真机 | 真机连一次后 ndjson 有 rn 行（R2 真机轮） | 真机 | R2 |

## 3. 填实流程（B 合入时照此走，免再考古）

1. DEV-107 过闸合入 → `git pull` 对齐 dev tip。
2. 核对 DEV-107 随件测试面：`test-s2b-devwatchdog.ts`（或其最终名）已覆盖的 B1 行打「由 DEV-107 件覆盖」注记，不重复建面。
3. 未覆盖行按 §2 落 harness 新段（S-B1/S-B2/S-B3），B 合入前的 TODO 行逐条替换为真断言；S1-4 按注记翻转断言方向。
4. `cd relay && npm run test:s3-r1-netfail` 全绿 → `npm run check:ci-layers`（键账不动即过）→ 基线报告补一轮「B 后」对照。
5. 矩阵状态列 TODO → ✅，回执到 DEV-113 线程（night-reviewer 审查闸照走）。

## 4. 边界与不覆盖面（如实披露）

- **R2 真机轮**：WiFi↔蜂窝真机互切 ×N、跨网访问、长挂机唤醒、杀 App 腿（B1/B3 真机行）——模拟层不可等效，R2 开跑时以本矩阵为索引逐条对照。
- **R3 soak/压测**：B2 压测锚（loop-lag P95 对比）——晚间重载窗执行。
- **A2 真机面**：launchd 真服务化（退壳不断线 ≥1h、开机 5min 端口就绪、双变体三隔离）——走 `/acceptance` 装机验收单，不在本 harness。
- **CI 形态差异**：CI runner 无 expo-app 依赖，E1/E2 SKIP（47 过＋2 SKIP 不红）；本地全量 49 过。E 段晋「本地 sweep 盯守」语义如需加强，待 B 合入后一并评估是否把 expo 装机引进 CI（另议，不动本批）。
