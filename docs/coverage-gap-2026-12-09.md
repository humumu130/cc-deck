# 覆盖缺口扫描与补强（coverage 批·2026-12-09）

> 任务面：以 [ARCHITECTURE.md](../ARCHITECTURE.md) 组件地图为面找覆盖最薄弱的核心模块，补两个模块单测。本报告＝扫描口径＋排序结论＋补强清单＋红绿证。落件：`relay/tests/test-proc-tree.ts` / `relay/tests/test-boot-env.ts`（matrix 键 `test:proc-tree` / `test:boot-env`）。

## 1. 口径（如实注明）

- **仓内无 coverage 工具链**：relay/cloud-bridge/cloudflare 的 package.json 均无 vitest/c8/nyc/istanbul（0 处引用）；测试形态＝335 个独立 tsx 脚本件（`relay/tests/test-*.ts`），CI 按键逐件起进程。故本扫描走**静态估**，未跑行覆盖工具。
- 静态估方法：149 个 `relay/src/**` 模块 × 335 个测试件，引号内路径精确匹配（import/from/动态 import 全收）建「模块→直接导入测试件」映射；零直接覆盖的模块再手工深查（字符串锚 grep＋实读测试件）区分「真零行为覆盖」与「集成覆盖（经 ws-server/session-manager 间接驱动）/静态锚覆盖」。
- 交叉验证过的反例（防误报）：`storage/session-write` 表面零直接导入，实读后确认 test-c4（三态模式）/test-c5（墓碑守卫 S4h 主断言）行为覆盖充分；`cloud-bridge` router/tenant 表面零 relay 侧导入，实为 cloud-bridge 自有套件（scripts/test-cloud.ts A/B/C 三段）覆盖；`snapshot-budget` 由 test-snaplogs 经 SessionManager 行为覆盖；`cron` 被 test-org/test-wakeup 直接导入。**这些不列缺口。**

## 2. 排序结论（风险 × 缺口）

核心面（ARCHITECTURE §2.1 运行组件）覆盖分层：

| 层 | 模块（直接导入测试件数） | 结论 |
|---|---|---|
| 深覆盖 | session-manager(137)/org(59)/projects(77)/ws-server(25)/bridge(15)/cloud-client(16)/storage 族(7-17) | 核心链路覆盖异常厚实，非本批对象 |
| 中覆盖 | injector(2，fake-injector 面)/wakeup(1＋大量集成)/watch-feed(2)/quota-watch(1)/xmsg(2) | 有专项件，下一梯队候选 |
| **真零** | **proc-tree(136)/boot-env(92)**/cli-path(124)/build-info(89)/title-gen(69)/boot-time(32)/snapshot-budget 见上/snapshot 例外 | 本批选前两者（下节理由） |
| 零直接但集成覆盖 | commands/* 六件（ws-server 命令派发集成驱动：w1b-commands/m12-commands 等件）/type-guard/engine-guard/engine-auth-watch 等 | 无独立单测但有行为面，优先级后置 |

**选中两模块与理由**：

1. **proc-tree（136 行，#7 SDK 会话流看门狗进程树工具）**——并发/恢复双风险域：`parseCpuTimeMs` 是看门狗僵死判定的数据源（解析错＝误杀活 worker/漏判僵死），`killTree` 是 codex/jsonl 适配器与托管会话的进程树清理口（漏杀＝孤儿进程泄漏）。**真实实现此前在整个测试面零执行**：session-manager.ts:14442 测试缝注入替身，全部既有件跑的是 fake。四格式时间解析（macOS M:SS.cc/H:MM:SS.cc＋Linux HH:MM:SS/DD-HH:MM:SS）×双 OS 命令出口（ps/PowerShell、SIGTERM/taskkill）是典型回归易碎面。
2. **boot-env（92 行，#292 cutover 灰度 env 覆盖文件）**——恢复路径/数据完整性双风险域：存储灰度五键的生产载体＋回退通道（Nova 壳无 env 注入通道，DEV-39 清单1；误应用＝存储档漂移）。**零行为覆盖且被系统性关闭**：gray-keys.ts 免疫件把文件通道在一切套件里指空（CCR_RELAY_ENV_FILE→不存在文件），applyRelayEnvFile 的应用/守卫路径从未被任何测试执行过。三条边界（白名单/进程 env 优先/非串值跳过）＋坏文件不炸 boot＋幂等，全是纯文件逻辑，单测性价比极高。

未选但记录（下批候选）：quota-watch（352 行 1 件 38 断言）、watch-feed（451 行 2 件）、commands/* 独立单测化、cli-path（124 行真零）。

## 3. 补强清单

| 新件 | 键（matrix） | 断言数 | 覆盖面 |
|---|---|---|---|
| tests/test-proc-tree.ts | `test:proc-tree` | 29 | §A parseCpuTimeMs 四形态＋容错矩阵；§B descendantsOf/treeCpuMs（链/旁支/环安全/缺席按 0）；§C snapshotTree 真机冒烟（双 OS 出口）；§D killTree 真进程树击杀（parent→child 死透）＋已死 pid 现行为锁 |
| tests/test-boot-env.ts | `test:boot-env` | 29 | §A 文件缺席零动作；§B 灰度五键全应用＋记账＋日志；§C 进程显式 env 优先；§D 未知键 warn；§E 非串值跳过；§F 坏 JSON 不炸 boot＋file 记账；§G 数组/null 形态；§H 幂等（二次调用零动作）；§I 路径解析（env 覆盖＋家缺省） |

- 两件均自包含（mkdtemp 沙盒＋进程内/本机进程表，零口绑定零 CLI 依赖零网络），单件 ≤8s，符合 matrix 收键语义；`check-ci-layers` 过（矩阵 198 键/地板 160，三层互斥＋反向注册全落位）。
- boot-env 测试技术点：模块体 import 期自执行应用 → `?q=N` 查询串动态 import 取独立模块实例做场景隔离（ESM 标准行为，tsx 兼容）；`CCR_RELAY_ENV_FILE` 首位指空/指沙盒（gray-keys.ts 同款逃生门）。

## 4. 发现真 bug（记档另开单，本批不改产品码）

- **bug1｜proc-tree.ts killTree「gone」分支不可达**：`tree` 恒含 root（descendantsOf 以 root 种子集），`tree.every((p) => p !== root && !alive(p))` 对 root 元素恒 false → 谓词恒 false，`return "gone"` 死码。疑似本意 `!tree.some(alive)`（root 死且无活后代→已没了）。现行为：已死树照走 SIGTERM 循环，150ms 轮询后误报 `"killed"`——调用方无法区分「我杀的」vs「本来就没」，回执/记账语义失真（低危：无数据损失，浪费一次 psExec＋150ms）。已由新测 §D 末断言锁**现行为**（killed）＋注释指本节；修复单落地后该断言改期待 `gone` 并可加「已死树零信号发送」断言。

## 5. 红绿证

- **红（变异四针，改实现→红→还原→绿）**：①parseCpuTimeMs days 因子 86400→8640：§A 1 红（DD-HH:MM:SS 断言）✓；②killTree 弃树只杀 root：Windows 不红（win32 走 taskkill /T，被改行属 POSIX 分支死码——恰证分支隔离），Linux 容器红（child 随树死透断言）✓；③boot-env 删进程 env 优先守卫：§C 2 红 ✓；④（口径）两模块修复前全仓零件执行其真实实现——补测面本身即未测路径。
- **绿**：Windows（PowerShell/taskkill 出口）两件 29+29 全绿×2 连跑；Linux node:22 容器（ps/SIGTERM 出口）同绿（见 PR checks 的 ubuntu matrix 实跑）；`tsc --noEmit`（含 cloud-bridge 依赖同装）零错；`check-ci-layers.mjs` 过。

## 6. 环境备注

- 扫描脚本为一次性件（未入库）；引号路径映射的已知局限：同 basename 异目录模块会互串（本批两模块名唯一，不受影响）。
- 复扫命令口径：`grep -rl "<module-name>" relay/tests/test-*.ts` 粗筛＋引号内路径精确匹配精筛＋边界件实读。
