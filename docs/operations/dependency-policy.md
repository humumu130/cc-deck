# 依赖规格与跨域工具链策略

> 来源：2026-12-09 依赖体检（批次 D：17 个裸 `latest` 规格收敛 + 跨域工具链对齐）。
> 本文件是 spec 约定与跨域版本决策的**现行权威**；升级批次切分（A relay 安全刷新 / B expo 补丁 / C desktop 壳 / E major 大件）见体检报告，勿在此重复维护版本号清单——本文只记**不随批次过期的规则与显式决策**。

## 规格约定（全 npm 域强制）

- **禁止裸 `latest`/dist-tag 规格**：安装不可重现，fresh install 静默跳 major，lockfile 是唯一防线且重装/修锁时会重算。一律 `^` 范围（expo-app 沿用 `~`/精确钉的既有口径，跟随 Expo SDK 配对）。
- **`^` 下界 = 当时锁定的实际版本**：收敛/升版时不趁机跳版；锁定版本与规格下界保持一致（`npm ci` 严格要求 package.json 与 lock 根规格逐字同步）。
- **lock 刷新面向 registry.npmjs.org**：resolved URL 保持 npmjs 正源，不因本机镜像配置漂移。

## 跨域工具链版本决策

| 工具 | 统一版本（2026-12-09 批次 D 后） | 决策 |
|---|---|---|
| typescript | relay / cloud-bridge / cloudflare = `^7.0.2`；expo-app = `~6.0.3` | **显式决策：维持双版本**。expo-app 跟随 Expo SDK 官方配对（SDK 57 = TS 6 线），其余域 7 线。排障见「同一工具不同域不同版本」先查本表，勿盲改齐。 |
| tsx | 四域统一 `^4.23.15` | 全域对齐（原 4.23.12×3 + 4.23.15 漂移）。 |
| wrangler | cloudflare / expo-app 统一 `^4.172.1` | 2026-12-10 批次 B 安全刷新 4.128.0→4.172.1（audit 修复线；清 miniflare/sharp/undici 树），连带 workerd 1.20261207.1 / miniflare 5.20261207.1。 |
| @types/node | relay / cloud-bridge `^26.2.0` | 已对齐，跟 node 26 运行时。 |
| ws | 各域 `^8.21.3` | 版本本已一致，批次 D 只收规格；8.23.1 安全升级属批次 A（relay 生产面）。 |
| @cloudflare/workers-types | cloudflare `^5.20261207.1` | wrangler 4.128.0 peer 地板 `^5.20260831.1` 强制抬升（类型包，dev 面）。 |

## 接受风险登记（无前向修复，盯上游）

> 立档：2026-12-10 批次 C（desktop 壳安全线）。登记规则：受影响区间覆盖所有可升级目标（含 latest）、npm audit 给不出前向修复的通报组，按「升级方向 + 接受 + 盯上游」处置；**audit 建议的降级路径一律显式否决**——`fix=electron-builder@25.1.0` 类建议是错误方向（降级丢 26.x 线上的真实修复，且 25.1.0 自身仍在多数通报受影响区间内）。复估时点：每次发版前 `npm audit --package-lock-only` 复查，上游放行修复版即清账。

- **electron-builder 链 6 组 moderate**（@electron/asar / @electron/universal / app-builder-lib / dmg-builder / electron-winstaller / electron-builder 本体）：受影响区间覆盖到 27.0.0-alpha.15，latest 26.18.x 仍在区间内，无前向修复。实跑 audit 另有 5 组同树 moderate（electron-builder-squirrel-windows / glob / minimatch / rimraf / temp）唯一「修复」同为 25.1.0 降级，同口径接受。**暴露面论证**：均为构建宿主上的 DoS/绕过类（打包容错/路径处理），不进分发产物、不在用户机运行。
- **tar 7.5.24 high（node-tar symlink 逃逸/PAX 注入族，2026-03 通报）**：修复线在 8.x，而 app-builder-lib pin `^7.5.7`、node-gyp pin `^7.5.4`——树内不可达，锁刷新只能吃到 7.5.24（部分缓解）。**暴露面论证**：仅构建时解包 electron-builder 工具链/缓存用，非运行时面；上游 builder 放行 tar 8 即随之清账。

## 非 npm 面备忘

- **wear-app Gradle 冻结为有意设计**（compose-bom 2024.09.00 + wear-compose 1.4.0）：源码注释明证升级破坏 ScalingLazyColumn 变换，不入任何升级批次。
- better-sqlite3 三处副本（relay 锁 / desktop-tauri vendored 物理副本 / @types）升级必须**同批联动**，属批次 E（major 大件，先设计审后动）。
