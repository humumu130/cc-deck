// [w-graykeys-immunity·local3red 0a 诊断转修⑤] 灰度键测试面免疫（共享模块）。
// 由来：宿主环境经两通道把存储灰度五键灌进测试进程 → 存储行为分叉——bridge 套件
// 形态三实测（local3red 诊断 §一/§三）：232s 深处败 45e2、306 ok；unset 四键＋HOME
// 隔离=483 ok 全绿。两通道：
//   1. 文件通道：~/.cc-deck/relay-env.json（boot-env.ts 缺省路径）——测试不走
//      index.ts 也会中：ws-server→storage/status→boot-env 静态 import 链的模块体
//      自执行即应用（test-bridge 经 startServer 直达）；
//   2. env 通道：派生 worker 会话 shell 自带灰度键泄漏（local3red 实测 CCR_* 10 键族）。
// CI 无该文件、无泄漏 env，本模块零动作零影响（幂等防御）。
//
// 用法铁律：套件文件**首位** import（先于一切 ../src/ 静态 import——boot-env 的文件
// 应用发生在 import 求值期，只有更早执行的模块能在应用前改道）：
//   import { printGrayKeysImmunity } from "./gray-keys.js";
// 模块体三动作（首位 import 契约下先于文件应用执行）：
//   A. CCR_RELAY_ENV_FILE 强赋值→受控不存在文件：boot-env.ts:41 的设计逃生门
//      （注释明文「测试/沙盒用」），文件通道整段关闭；进程 env 继承使 spawn 子进程
//      同享免疫（{...process.env} 展开形的子 relay 不再吃宿主文件——test-xmsg-e2e
//      的五键子进程钉扎可后续迁此单口，本单只接 bridge 不动它）。
//   B. delete 灰度五键：env 通道泄漏值清扫（src 各模块无模块顶层 env 读——boot-env.ts
//      头注已核；删除后所有函数内读点即见缺省。迟到 import 场景同样成立：文件已应用
//      的值一并清掉，仅 boot-env applied 记账成既局=可观测面残迹，无功能影响）。
//   C. 继承态捕获（键名，不含值）：env 在档键名＋改道前文件通道实有键名，供自证行。
//
// 口径：**删除而非钉值**——与 CI 基线严格同构（CI 五键全缺省走各键缺省行为）。
// DEV-39 灰度序靠「改缺省+发版」推进（session-write.ts 灰度序注释），若钉死
// json/events/off 会在缺省翻转后造出「本地钉旧值 vs CI 走新缺省」的第二形态分叉；
// test-ws/test-xmsg 的五键钉扎是「冻结旧档行为」的另一口径（彼时本模块尚无），
// 两不互斥。改道值恒不存在：父目录名全仓唯一且永不 mkdir，TMPDIR 形态无关
// （local3red 教训：会话 TMPDIR 可被打到 /tmp 族，勿依赖特定前缀判定）。
//
// 密钥纪律：本模块只处理/输出键名，键值一律不落任何输出。
// 命名不带 test- 前缀：防套件枚举/glob 误拾（env-fingerprint.ts 同款惯例）。
import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** 灰度白名单五键（boot-env.ts GRAY_KEYS 的测试面镜像；此处不 import src/——
 * import boot-env 本身就会触发文件应用，镜像+同步义务两不讨巧。三处同步点：
 * boot-env.ts GRAY_KEYS／本数组／env-fingerprint.ts GRAY_KEY_NAMES）。 */
const GRAY_KEYS: readonly string[] = [
  "CCR_STORAGE_READ_MODE",
  "CCR_SESSION_WRITE_MODE",
  "CCR_SESSION_IMPORT",
  "CCR_BOOT_FROM",
  "CCR_EVENTS_ARCHIVE",
] as const;

/** 免疫改道目标（受控不存在文件；自证行/排障可打印——路径无敏感面）。 */
export function grayImmuneFile(): string {
  return join(tmpdir(), "ccr-graykeys-absent", "relay-env.json");
}

// ---- 模块体（首位 import 契约的执行面，先于使用方一切 src import 求值） ----

// 改道前的文件通道实况捕获（键名）：按 boot-env 同款解析目标（CCR_RELAY_ENV_FILE
// ?? ~/.cc-deck/relay-env.json），存在则读出其中灰度键名（坏 JSON 记 parse-fail 标记
// ——只诊断不改道语义）。改道动作在其后，时序即语义。
const fileBefore = process.env.CCR_RELAY_ENV_FILE ?? join(homedir(), ".cc-deck", "relay-env.json");
let fileGrayKeys: string[] = [];
let fileUnreadable = false;
if (existsSync(fileBefore)) {
  try {
    const raw: unknown = JSON.parse(readFileSync(fileBefore, "utf-8"));
    fileGrayKeys =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? Object.keys(raw as Record<string, unknown>).filter((k) => (GRAY_KEYS as readonly string[]).includes(k))
        : [];
  } catch {
    fileUnreadable = true; // 坏文件=boot-env 本就忽略（warn 不炸），免疫面同语义
  }
}

const inheritedEnv = GRAY_KEYS.filter((k) => process.env[k] !== undefined);
const IMMUNE_FILE = grayImmuneFile();
process.env.CCR_RELAY_ENV_FILE = IMMUNE_FILE; // A：文件通道改道（强赋值，覆盖任何泄漏值）
for (const k of GRAY_KEYS) delete process.env[k]; // B：env 通道清扫

/** 免疫前进程 env 实际在档的灰度键名（env 通道泄漏实况；只打名不打值）。 */
export function inheritedGrayKeys(): string[] {
  return [...inheritedEnv];
}

/** 免疫前文件通道实况（键名或 parse-fail 标记；文件不存在=空数组）。 */
export function inheritedFileGrayKeys(): { file: string; keys: string[]; unreadable: boolean } {
  return { file: fileBefore, keys: [...fileGrayKeys], unreadable: fileUnreadable };
}

/** 灰度键免疫自证行（套件头部与 env-fingerprint 哨兵并排打印，下次本机红免考古）。 */
export function printGrayKeysImmunity(label: string): void {
  const now = GRAY_KEYS.filter((k) => process.env[k] !== undefined);
  const f = inheritedFileGrayKeys();
  const filePart = f.unreadable ? "parse-fail" : f.keys.length ? f.keys.join(",") : "(none)";
  console.log(
    `[gray-immune:${label}] env继承=${inheritedEnv.join(",") || "(none)"} → 已清` +
      ` | 文件通道(${filePart})→已改道 ${IMMUNE_FILE}（不存在=关）` +
      ` | 残留=${now.join(",") || "(none)"}`,
  );
}
