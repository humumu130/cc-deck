// [w-local3red-fixes ④·哨兵] 环境指纹头行：bridge/alivereclaim/org-defects 三键 standalone
// 与矩阵跑套件前各打一行四项自证——TMPDIR／PWD／CCR_* 泄漏键名／isSandboxCwd(PWD)。
// 由来：local3red 诊断（~/.cc-deck/artifacts/w-local3red-drift-diag.md §四-4）——本机红的
// 两大环境变量（worktree 路径落沙盒判定族＋会话 TMPDIR 形态）事后不可回溯，无哨兵之痛；
// 有此行，下次本机红输出头部自带环境指纹，免考古。
// 密钥纪律：只打 CCR_* 键名不打值（CCR_TOKEN 等值不落输出）。
// 命名不带 test- 前缀：避免被套件枚举/glob 误拾为测试件（ci.json 矩阵不注册本文件）。
import { isSandboxCwd } from "../src/bridge.js";

// [w-graykeys-immunity] 灰度键键名自证段：五键当前在档即灰度泄漏实况（未接
// gray-keys.ts 免疫的套件＝泄漏直读；已接的套件此处恒 (none)，继承态在
// printGrayKeysImmunity 行）。镜像自 boot-env.ts GRAY_KEYS（三处同步点之一，
// 不 import src/——import boot-env 即触发文件应用，见 gray-keys.ts 头注）。
const GRAY_KEY_NAMES: readonly string[] = [
  "CCR_STORAGE_READ_MODE",
  "CCR_SESSION_WRITE_MODE",
  "CCR_SESSION_IMPORT",
  "CCR_BOOT_FROM",
  "CCR_EVENTS_ARCHIVE",
] as const;

export function printEnvFingerprint(label: string): void {
  const ccrKeys = Object.keys(process.env).filter((k) => /^CCR_/.test(k)).sort();
  const grayKeys = GRAY_KEY_NAMES.filter((k) => process.env[k] !== undefined);
  console.log(
    `[env-fp:${label}] TMPDIR=${process.env.TMPDIR ?? "(unset)"} | PWD=${process.cwd()}` +
      ` | CCR_*=${ccrKeys.join(",") || "(none)"} | 灰度键=${grayKeys.join(",") || "(none)"}` +
      ` | isSandboxCwd(PWD)=${isSandboxCwd(process.cwd())}`,
  );
}
