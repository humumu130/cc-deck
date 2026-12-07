// DEV-254 会话收纳来源开关一期：来源分类＋采集闸判定纯函数（单点，测试直锁——
// shouldAdoptEngineProfile 同款范式）。设计＝~/.cc-deck/artifacts/design-session-source-switch.md。
//
// R1 纪律（宁漏关不误伤）：只认显式 env 签名（hook 侧 bridge-hook.mjs
// clientHintFromEnv 扫 ORCA_*/MULTICA_*，本件 classifyClientHint 是 relay 侧对偶）
// ＋ multica 确定性 cwd 前缀；未知一律归 "cli"——分类假阳性会把用户真正要盯的终端
// 会话藏掉（远程审批/注入失联），宁可漏关。orca cwd 启发不做（无确定性特征，宁可漏，
// 引擎面 orca 盲区二期进程亲代链增强，设计 R5 备案）。

import { homedir } from "node:os";

/** 来源分类结果：orca/multica = 第三方客户端；cli = 终端 CLI（兜底桶）。 */
export type ClientSourceClass = "orca" | "multica" | "cli";

/**
 * hook 路径分类：bridge-hook.mjs 在 CLI 进程 env 里扫到 ORCA_、MULTICA_ 前缀键后
 * 经 POST body client_hint 上来的值（"orca"/"multica"）。只认这两个显式签名值，
 * 其余（undefined/垃圾/旧 hook 缺字段）一律归 "cli"——R1：未知不进第三方桶。
 */
export function classifyClientHint(hint: string | undefined | null): ClientSourceClass {
  return hint === "orca" || hint === "multica" ? hint : "cli";
}

/**
 * cwd 启发分类（孤儿扫描②/引擎档案扫描③两路，hook 失效或非 Claude 引擎时 env 签名
 * 不可得，只剩 cwd）：只认 multica 确定性前缀——`~/multica_workspaces` stem（后继
 * ∈ {"", "/", "_"}：裸根/裸根下/`multica_workspaces_<host>` suffixed 族，设计 §二
 * 原只记裸前缀系漏记，反方审查 F1 修）与 `/tmp|/private/tmp/multica-task-*`；
 * Windows 反斜杠归一。orca 无确定性 cwd 特征，此处恒归 "cli"（R1 备案盲区）。
 * home 参数可注入（测试确定性），缺省 os.homedir()（POSIX 随 $HOME 走）。
 */
export function classifyClientByCwd(cwd: string | undefined | null, home: string = homedir()): ClientSourceClass {
  if (!cwd) return "cli";
  const norm = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  const h = home.replace(/\\/g, "/").replace(/\/+$/, "");
  // stem 化（F1）：`_` 后继腿收纳 suffixed 布局 `~/multica_workspaces_<host>/`（本机
  // 普查 285/595 转录目录＋全部活跃 squad 会话所在），`multica_workspacesx` 等仍拒。
  const stem = h ? `${h}/multica_workspaces` : null;
  const rest = stem !== null && norm.startsWith(stem) ? norm.slice(stem.length) : null;
  if (rest !== null && (rest === "" || rest[0] === "/" || rest[0] === "_")) return "multica";
  if (/^\/(private\/)?tmp\/multica-task-/.test(norm)) return "multica";
  return "cli";
}

/** client_source 是否第三方（orca/multica）——隐藏集派生判据；"cli"/缺省/垃圾值均 false。 */
export function isThirdPartyClientSource(source: string | undefined | null): boolean {
  return source === "orca" || source === "multica";
}

/** 采集开关态（plugin-config collectClientSessions/collectCliSessions 的取值面）。 */
export interface ClientCollectSwitches {
  collectClientSessions: boolean;
  collectCliSessions: boolean;
}

/**
 * 三采集口统一闸：第三方看 collectClientSessions，cli 看 collectCliSessions。
 * 缺省 collectClientSessions=false（1207 23:07 用户需求变更：第三方开箱即不收纳）/
 * collectCliSessions=true（自家 CLI 会话是产品本体）——本函数只看传入开关态，
 * 缺省值归 plugin-config 单点。
 */
export function shouldCollectExternalSession(source: ClientSourceClass, sw: ClientCollectSwitches): boolean {
  return source === "cli" ? sw.collectCliSessions : sw.collectClientSessions;
}
