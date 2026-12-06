// DL-P1-9 配套：测试沙盒钉档标准入口（新测试一律从这里开始）。
// 用法（测试文件最顶、任何 src import 之前）：
//   import { pinSandbox } from "./test-lib.js";
//   const ROOT = pinSandbox("my-suite");
// pinSandbox 做四件事：
//   ① CCR_DATA_DIR/CCR_ORG_DIR/CCR_TASKS_DIR 钉到 mkdtemp 沙盒（返回沙盒根，测试自管清理）；
//   ② 无条件覆盖（DEV-130 P2-3）：外层 shell 残留的生产指向值不放行——旧 if (!env) 形态
//     把继承值当「显式优先」供着，read-mode 导入源即回真实家（review-dev127 P2-3）；
//   ③ tasks 钉对齐 DEV-127 `23c6cacf`：read-mode resolveDirs 的 tasksDir 缺省恒指真实
//     ~/.claude/tasks——不钉则新套件全量导入生产任务源（#292R 后缺省即真实家）。
//   ④（DEV-217，DEV-214 F1 转产）CCR_ARTIFACTS_DIR 第四钉：appendDispatch 终态归档/
//      回执根都解析 artifactsDir()，缺省=~/.cc-deck/artifacts（生产）。与 ① 的无条件
//      覆盖不同，本钉是**条件覆盖**：未设或指生产家 → 钉沙盒；已钉非生产绝对路径
//      （套件自建 mkdtemp 夹具先于 pinSandbox 设置，全仓 34 处）→ 尊重不劫持——覆盖
//      会把套件断言根悄悄搬走（假绿/假红都可能出现）。「残留生产指向值强制重钉」
//      口径保留（P2-3 同族风险）。
// 既有已钉档测试零波及；未钉档旧测试由 src/test-data-guard.ts 硬闸兜底
//（开发机有生产安装时未钉即拒跑——1122 事故复发通道封死）。
import { mkdirSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

export function pinSandbox(suite: string): string {
  const root = mkdtempSync(join(tmpdir(), `ccdeck-${suite}-`));
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  process.env.CCR_DATA_DIR = dataDir;
  const orgDir = join(root, "org");
  mkdirSync(orgDir, { recursive: true });
  process.env.CCR_ORG_DIR = orgDir;
  const tasksDir = join(root, "tasks");
  mkdirSync(tasksDir, { recursive: true });
  process.env.CCR_TASKS_DIR = tasksDir;
  // ④（DEV-217）：条件覆盖——见头注。生产家边界判定与 src/test-data-guard.ts 同口径
  //（词法前缀，norm 斜杠/尾斜杠）。
  const prevArt = process.env.CCR_ARTIFACTS_DIR;
  const prodHome = resolve(join(homedir(), ".cc-deck")).replaceAll("\\", "/");
  const insideProdHome = (p: string): boolean => {
    const n = resolve(p).replaceAll("\\", "/").replace(/\/+$/, "");
    return n === prodHome || n.startsWith(prodHome + "/");
  };
  if (!prevArt || insideProdHome(prevArt)) {
    const artDir = join(root, "artifacts");
    mkdirSync(artDir, { recursive: true });
    process.env.CCR_ARTIFACTS_DIR = artDir;
  }
  return root;
}
