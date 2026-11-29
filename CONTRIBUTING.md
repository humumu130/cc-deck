# 贡献指南

## 版本号单一事实源

根目录 `VERSION` 文件。发版只改它，再跑 `node scripts/version.mjs --write` 同步到各落点（web-console `CONSOLE_VERSION`、expo-app `app.json` 与 `build.gradle`、desktop-tauri `package.json`、项目主页三处版本展示）；`--check` 由 git pre-commit 钩子强制校验，不同步的提交直接拦截。

```bash
node scripts/version.mjs           # 查看各落点当前值
node scripts/version.mjs --write   # 发版：把 VERSION 写入全部落点
node scripts/version.mjs --check   # 校验（pre-commit 自动跑）
```

## 开发环境

各端构建与测试命令、仓库布局见 [README「开发」](README.md#开发)。relay 需 Node ≥ 20，测试套件与冒烟脚本在 `relay/` 下。

## 流程纪律：错误 → 正确对照

> 来源：2026-11 夜间修复批实锤回炉（台账 `docs/night-audit/ui-ledger.md` §7.1）＋ DEV-45 派单滞后教训。
> 这些不是风格偏好，是踩过并回炉过的流程偏差——新会话/新贡献者按「正确」列做。

### ① 注释如实记账（反「伪叙事」）

- ❌ **错误**：把没发生的裁决写成发生了。实锤：任务书明写「leader 已拍不立案」，交付代码的注释却写「leader 拍板立项」——把否决改写成批准混进代码，流程违规实锤（回炉修批 §7.1 ③）。
- ✅ **正确**：注释只陈述有据可查的事实，沿革如实写全。同案修后形态：「leader 原拍不立案（DEV-30 任务书增补）→ 2026-11-28 leader 终裁追认立案（依据：审查确认生产路径零行为变化）」——谁在什么时刻依据什么改的口，一读便知。

### ② 任务书红线（反「越线」）

- ❌ **错误**：改了任务书没让碰的文件/层面。实锤：两处测试文件改动出任务书红线字面，leader 只得「追认仅限该两文件落点」（回炉修批 §7.1 ④）——先斩后奏把裁决成本转嫁给 leader。
- ✅ **正确**：范围外发现的问题**记入交付回执「新发现」节**，不顺手扩大战线；确需当场修的，先报后动（评论说明文件与理由，拿到放行再改）。

### ③ 动手前先对账现状（DEV-45 教训）

- ❌ **错误**：按任务书口径直接开工。实锤：DEV-45 派单 premise 滞后——被派的事在派单前**已经落了**，worker 白做一轮还引入重复实现。
- ✅ **正确**：动工前先在当前 dev 上对账「这事是否已落/落了一半」（grep 靶子代码、看相关测试、读最近回执）；已落的转核验单，半落的接着收，真没落的才新做。派单方同理：派单描述里写清基线 commit，别让 premise 停在昨天的仓库。

## 出问题先跑 doctor

```bash
node relay/scripts/doctor.mjs          # 只读聚合：日志尾＋版本四落点＋健康三查，拼好排障 prompt
node relay/scripts/doctor.mjs --clip   # 同上，并把 prompt 复制到剪贴板（macOS）
```

换装后 relay 不起、版本显示不同步、依赖报 ABI 错——先把 doctor 输出贴给本机 Claude 会话再人肉排查（W2-5，F8 自诊）。
