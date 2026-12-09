import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
// 循环 import 安全：settings.ts ← config.ts 只在函数体内互调（parseEmployeeConfigDir
// / isFreshInstall 均运行期取 live binding），无模块初始化期交叉
import { isFreshInstall } from "./settings.js";
import { assertTestNotTouchingProd } from "./test-data-guard.js"; // DL-P1-9：测试隔离硬闸（解析单点拦截）

// #17 三态解析（纯函数，无副作用——告警由调用方负责）：
// "" / null → null（关闭）；"auto" → dataDir 下 claude-home（resolve 绝对化）；
// 绝对路径 → 原样；相对路径 → null（拒绝，防 cwd 漂移）。
// auto 无需 mkdir：CLI 对不存在的 CLAUDE_CONFIG_DIR（含嵌套缺失父目录）自建并
// 正常运行（边界审查实测 2.1.269）；relay 读取路径对缺失目录 catch/null 失败
// 安全——后人勿「补 mkdir」。
export function parseEmployeeConfigDir(v: string | null | undefined, dataDir: string): string | null {
  const t = (v ?? "").trim();
  if (t === "auto") {
    // resolve 绝对化：CCR_DATA_DIR 允许相对，join 产物若仍是相对串会把「家按
    // cwd 漂移」从显式相对分支重新放进来（审查 P2-1——CLI 子进程 cwd 与
    // relay 读取路径 cwd 不同，读写两头错位）
    return resolve(join(dataDir, "claude-home"));
  }
  return t && isAbsolute(t) ? t : null;
}

export interface RelayConfig {
  port: number;
  token: string;
  tokenGenerated: boolean;   // true = 本次运行随机生成，启动时打印
  defaultCwd: string;
  model: string;
  bridgeToken: string;       // hooks 桥接令牌（data/bridge-token，首启生成后固定）
  dataDir: string;
  cloudUrls: string[];       // 云桥地址列表（CCR_CLOUD_URL 逗号分隔），空 = 云桥禁用
  cloudUrl: string;          // 主桥（首地址）：PAIR_ACK 下发给新配对设备
  cloudToken: string;        // 云桥层连接 token（CCR_CLOUD_TOKEN，所有桥共用）
  accountToken: string;      // W-ACCOUNT：账号 token（CCR_ACCOUNT_TOKEN → data/account-token → 空=未登录同账号互联）
  // 雇员独立家目录（#17）：null = 关闭（行为与从前一致）；路径 = 启用，relay
  // spawn 的雇员会话（Leader/worker/随手办）CLI 子进程 CLAUDE_CONFIG_DIR 指到
  // 该目录，transcript/任务清单与用户默认家（~/.claude）物理隔离。
  // CCR_EMPLOYEE_CONFIG_DIR 三态：未设置 = 关闭；"auto" = <dataDir>/claude-home；
  // 绝对路径 = 自定义位置。相对路径视为配置错误按关闭处理并告警（防 cwd 漂移
  // 让家跟着启动目录走）
  employeeConfigDir: string | null;
  // #17 第二批审查修正 P1：新装判定预算值——loadConfig 在写 token/bridge-token
  // 之前捕获（首启那两个文件落盘后再判恒为「存量」，「新装默认开」成死码）。
  // index.ts 启动序把它传给 resolveEmployeeHome；可选=测试字面量不必填
  freshInstall?: boolean;
}

// dataDir 纯解析（无 mkdir/写 token 副作用）：模块级 store（acceptance 等）需要与
// loadConfig 同源判定但不该触发目录创建。插件 bundle（CC_DECK_PLUGIN 由 esbuild
// define 注入）数据固定 ~/.cc-deck/data，与插件升级/卸载解耦；开发模式默认 relay/data
export function resolveDataDir(): string {
  const d =
    process.env.CCR_DATA_DIR ??
    ((process.env.CC_DECK_PLUGIN as string | undefined)
      ? join(homedir(), ".cc-deck", "data")
      : join(process.cwd(), "data"));
  // DL-P1-9：测试隔离硬闸——测试语境解析到生产家（~/.cc-deck）即抛错拒跑
  //（1122 生产 sqlite 重灌事故的复发通道；见 src/test-data-guard.ts 头注）
  assertTestNotTouchingProd("dataDir", d);
  return d;
}

// W-SANDBOXFIX P1 判定（2026-10-16）：CCR_DATA_DIR 显式隔离（沙盒/多实例）且值
// ≠ 生产缺省 ~/.cc-deck/data（resolve 归一比较——生产内嵌 relay 显式 set 了
// CCR_DATA_DIR=/Users/xdd/.cc-deck/data，值等缺省，判「非隔离」防 org 目录被
// 联动搬走炸生产）。消费点：orgDir() 联动 / bridge.ts 孤儿扫描跳过
export function isDataDirIsolated(): boolean {
  const v = process.env.CCR_DATA_DIR;
  if (!v) return false;
  return resolve(v) !== resolve(join(homedir(), ".cc-deck", "data"));
}

export function loadConfig(): RelayConfig {
  const port = Number(process.env.CCR_PORT ?? 8787);
  const dataDir = resolveDataDir();
  mkdirSync(dataDir, { recursive: true });

  // #17 第二批审查修正 P1：新装判定必须先于下方 token/bridge-token 首启落盘——
  // isFreshInstall 把这两个文件当「至少跑过一次」的信号，晚于写盘判恒 false
  const freshInstall = isFreshInstall(dataDir);

  const envToken = process.env.CCR_TOKEN;
  // 插件/daemon 形态没有外部传 token：data/token 持久化（首启生成，重启不变，手机不用重配）
  const tokenFile = join(dataDir, "token");
  let token = "";
  if (envToken && envToken.length >= 8) {
    token = envToken;
  } else {
    const fileExisted = existsSync(tokenFile);
    const persisted = fileExisted ? readFileSync(tokenFile, "utf-8").trim() : "";
    if (persisted) {
      token = persisted;
    } else {
      // #414：token 文件存在但 trim 后为空（盘满截断/半写）＝损坏，不能吃 ""——
      // 空 token 会让所有 (searchParams.get("token") ?? "") 比较面对无凭据请求
      // 空对空相等=fail-open（chaos C1 定罪）。视为首启同款：重生成并回写；写失败
      // 抛错=fail-fast（与首启同语义，不 fail-open）。已配对设备需用新 token 重新配对。
      token = randomUUID().replace(/-/g, "");
      writeFileSync(tokenFile, token, "utf-8");
      if (fileExisted) {
        // fileExisted 仅为区分「首启生成」（安静）与「空值重生成」（高危日志）两种面
        console.error(`[config] data/token 为空（截断/损坏），已重新生成（#414）——旧 token 不可恢复，已配对设备需重新配对`);
      }
    }
  }
  // #293 默认工作目录三级来源：CCR_CWD 显式配置 → sticky（上次创建会话的有效目录，
  // data/last-cwd，session-manager 创建成功时写入）→ 用户主目录。守护/插件形态下
  // process.cwd() 常指向安装目录甚至已删除的启动目录，不适合当会话 cwd；sticky 让
  // 手机端残留的无效目录（Windows 时代的 /C: 等）自动落到真实项目目录而非家目录
  //（2026-09-18 三连"卡住"根因收口）；homedir 跨平台始终可用兜底
  let defaultCwd = process.env.CCR_CWD || "";
  if (!defaultCwd) {
    try { defaultCwd = readFileSync(join(dataDir, "last-cwd"), "utf-8").trim(); } catch {}
  }
  if (!defaultCwd) defaultCwd = homedir();
  // spike 结论：必须显式指定 model，否则 CLI 会给默认模型名拼 [1m] 后缀
  const model =
    process.env.CCR_MODEL ?? process.env.ANTHROPIC_DEFAULT_SONNET_MODEL ?? "glm-5.3";

  let bridgeToken = process.env.CCR_BRIDGE_TOKEN ?? "";
  const bridgeTokenPath = join(dataDir, "bridge-token");
  if (!bridgeToken) {
    // #414 同款守卫：bridge-token 文件截断为空时不能吃 ""——/bridge/hook 与
    // /api/pair-issue 的 (headers["x-bridge-token"] ?? "") 比较同样空对空相等
    //（虽限回环，仍属 fail-open 面）；空值视为损坏重生成，写失败=fail-fast。
    const fileExisted = existsSync(bridgeTokenPath);
    const persisted = fileExisted ? readFileSync(bridgeTokenPath, "utf-8").trim() : "";
    if (persisted) {
      bridgeToken = persisted;
    } else {
      bridgeToken = randomUUID().replace(/-/g, "");
      writeFileSync(bridgeTokenPath, bridgeToken, "utf-8");
      if (fileExisted) {
        console.error(`[config] data/bridge-token 为空（截断/损坏），已重新生成（#414）——hooks 桥接客户端读 data/bridge.json 自动跟新值`);
      }
    }
  }

  // 多桥并行：逗号分隔多个地址（如 CF wss + ECS ws），每桥一个 CloudClient 实例；
  // 首地址为主桥（PAIR_ACK 下发给新配对手机的地址）。
  // 开箱即用：未配置时默认连 CC Deck 公共桥（公开 token + 限流防滥用；桥只见 E2E 密文，
  // 设备间按公钥派生 dev id 路由、互不可见）。自建桥后用 CCR_CLOUD_URL/CCR_CLOUD_TOKEN 覆盖；
  // CCR_CLOUD_URL 设为空串可完全禁用云桥
  const DEFAULT_CLOUD_URL = "wss://cc.humumu.online/cloud";
  const DEFAULT_CLOUD_TOKEN = "ccdeck-public-9f3k2m7v";
  const cloudUrls = (process.env.CCR_CLOUD_URL ?? DEFAULT_CLOUD_URL)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  // L-1029-4 云回流 token 三级回退（修法 A，与 defaultCwd 同款三级形态）：
  // env CCR_CLOUD_TOKEN → 文件 data/cloud-token → 出厂默认值（公共桥公开 token）。
  // 背景：Worker results 读面验 env.CLOUD_TOKEN（CF secret），relay 侧此前只有
  // env/默认两档——私有 token 只存 CF secret 时本地 env 没记，两端不匹配 401
  // 断流且无人知。PM 部署新 token 时两端同设：wrangler secret put + 写本地
  // cloud-token 文件，本档让文件可承载（env 腾给 daemon 场景）。空串/空文件
  // 视为未设置回落下一档——防误写空值把云桥 token 打成空串（空 token 发出去
  // 必 401，且 CloudClient 侧空 token 会拼出 "Bearer " 头）
  let cloudToken = (process.env.CCR_CLOUD_TOKEN ?? "").trim();
  if (!cloudToken) {
    try {
      cloudToken = readFileSync(join(dataDir, "cloud-token"), "utf-8").trim();
    } catch { /* 无文件/读失败 → 落默认档 */ }
  }
  if (!cloudToken) cloudToken = DEFAULT_CLOUD_TOKEN;

  // W-ACCOUNT 件二：账号 token 三级回退（env → data/account-token 文件 → 空=未登录）。
  // 空串视为未设置回落下一档（cloud-token 同款守卫——空 token 发出去必 401）。
  let accountToken = (process.env.CCR_ACCOUNT_TOKEN ?? "").trim();
  if (!accountToken) {
    try {
      accountToken = readFileSync(join(dataDir, "account-token"), "utf-8").trim();
    } catch { /* 无文件/读失败 → 未登录 */ }
  }

  // #17 雇员独立家三态解析（见 RelayConfig.employeeConfigDir 注释；纯函数抽至
  // parseEmployeeConfigDir 供 settings.ts 产品层复用）
  const envRaw = (process.env.CCR_EMPLOYEE_CONFIG_DIR ?? "").trim();
  if (envRaw && !isAbsolute(envRaw) && envRaw !== "auto") {
    // 相对路径不可预测（守护进程 cwd 漂移），拒绝启用而非猜一个位置；
    // "~" 开头不会自动展开，提示用户用 $HOME 展开后的绝对路径
    console.warn(`[config] CCR_EMPLOYEE_CONFIG_DIR 需绝对路径或 "auto"（~ 请展开为 $HOME/...），收到相对路径 "${envRaw}"，雇员独立家保持关闭`);
  }
  const employeeConfigDir = parseEmployeeConfigDir(envRaw, dataDir);

  return {
    port, token, tokenGenerated: !envToken, defaultCwd, model, bridgeToken, dataDir, freshInstall,
    cloudUrls, cloudUrl: cloudUrls[0] ?? "", cloudToken, employeeConfigDir, accountToken,
  };
}
