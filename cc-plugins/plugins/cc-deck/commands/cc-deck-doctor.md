---
description: 本机自诊聚合——六段证据（版本三指纹/relay /health/存储形态/错误日志尾/关键链路/wakeup 值守）拼成可粘贴诊断块
---

本机 cc-deck 出问题（连不上/降级/值守不动/莫名重启）时跑一次自诊，把聚合块直接喂给会话诊断。全程只读：不启停进程、不写任何文件、输出已强制脱敏（token/密钥长串打码）。

1. 跑自诊：

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/doctor.mjs"
```

插件分发形态没有该脚本时，回落仓库路径：

```bash
node ~/dev/cc-deck/relay/scripts/doctor.mjs
```

可选参数：`--clip` 输出同时进剪贴板（macOS）；`--err N` 调错误日志尾条数（默认 30）。

2. 读输出块（``` 围栏内），按六段过一遍：

- ① 版本三指纹：relay / console005 / consoleLegacy 是否同批（拼盘不一致=热换单件带病上线，高危）
- ② relay /health：活不活（不活=换装杀 relay 家族第一信号 DL-P0-1）＋ ABI 烙印自比对
- ③ 存储形态：sqlite 是否降级（实效落 json=ABI 错配家族，对照②的 ABI 面）
- ④ 错误日志尾：错误形态行筛尾，判读交给你
- ⑤ 关键链路：relay 端口 / 云桥连通 / 设备配对态 / relay 进程行 / better-sqlite3 装载
- ⑥ wakeup 值守规则健康：armed/fired/expired 分布、投达卡单（fired 未投达=重试中）、checks=0 僵尸规则（值守 tick 可能没跑）

3. 按「最可能根因 → 验证步骤 → 修复动作」三段式给诊断。已知家族：换装杀 relay/未起（DL-P0-1）、版本落点拼盘不一致、依赖 ABI 错配 → sqlite 恒降级、云桥断连（公司网络/代理窗口期）、wakeup 投达卡单。

4. 用户要把诊断块转给其他会话时：原样引用 ``` 围栏整块（已脱敏，可安全粘贴）。
