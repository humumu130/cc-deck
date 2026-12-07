import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// #71 插件可选能力配置（019 §6.2）：~/.cc-deck/config.json 五键，hooks 侧
// guard-lib.mjs CONFIG_DEFAULTS 与 /api/plugin-config 端点共用。
// 从 ws-server.ts 拆出独立件（P71）：值守判定面（session-manager feedPM 产品门）
// 要读 duty 总闸——session-manager 不许反向依赖 ws-server（HTTP 面拖进底层依赖图），
// 故配置读写落此，ws-server re-export readPluginConfig 保 cloud-client 既有 import。
// 各键缺省值与 hooks 侧 guard-lib.mjs 的 CONFIG_DEFAULTS 一致。
// #71 第四键 deliverables：输出物看板总开关——关=三端隐藏「输出物」tab、
// guard-context 不注入投递约定；开=SNAPSHOT 下发 true + hook 注入约定 + deliver 脚本落位。
// #107 默认改开（#71 决策反转，用户 2026-09-20：默认关用户可能几个月都不知道有这
// 功能）；已显式写 false 的用户不受影响（下方 typeof 守卫：键存在才覆盖）。
// #71 第五键 duty（P71/019 §6.2/§6.5 拍板）：值守总闸（kill-switch 语义）——关=
// 全组停止值守 feed/自动派活；缺省 true（019 §6.4 六项默认生效基调+§6.3「已有显式
// false 的组不被迁移覆盖」同构：显式 false 才关，config 无键=开）。环境门
// CCR_PM_DUTY 仍须显式开（沙盒/既有测试缺省关零波及），两级同开才生效（§6.1）。
// W-CTXFIX 第六键 preCompactSummary（2026-10-10）：压缩前任务摘要看门狗总闸
//（relay/src/context-watchdog.ts 链路）——关=托管会话水位到阈值不发摘要指令、
// 不注回；缺省 true（用户拍板：默认开启、设置域可关）。relay 侧专属键，hooks 侧
// guard-lib CONFIG_DEFAULTS 不含（同 duty 先例）。
// W-EXPP1 第七键 experience（2026-10-10）：团队经验库总闸（relay/src/experience.ts，
// 设计 §7.1 ARCH M3）——关=注入停 + GC 停 + worker 回执「经验：」自动申报捕获停，
// 零残留（deliverables 键同款语义；M12-4 收口自动账本就不经经验库、无需停写）。
// 缺省 true（#107 决策反转先例：默认关用户几个月发现不了）；用户 CLI 直写
//（org exp append）不拦——显式人为意图不受自动面总闸连坐。
// W-RULES1 第八键 rules（2026-10-11）：团队规则库总闸（relay/src/team-rules.ts，拍板
// verdict-rules-20261011）——关=派单规则注入停零残留；用户 CLI 直写（org rule append）
// 不拦（experience 键同款语义）。缺省 true（#107 先例）。relay 侧专属键，hooks 侧
// guard-lib CONFIG_DEFAULTS 不含（duty/preCompactSummary 同款）。
// W-KWP2 第九键 workerPlugins（2026-10-11）：托管雇员会话插件通路总闸（B 路 B1 打通，
// relay/src/agent-adapter.ts query options plugins 通路）——关=雇员会话不注入任何显式
// 插件（维持 KWP 前现状）；开=额外加载 workerPluginsDir() 目录下的插件（目录即清单，
// KWP「目录即声明」同款范式：放目录=授权 worker 用，删=撤权）。**缺省 false**（本键
// 是权限面扩大开关：插件可带 hooks=任意代码执行面，与 #107 默认开先例相反——拍板
// 红线「默认关，配置显式开才生效」优先于 #107 惯例）。仅作用雇员会话（session-manager
// newAgent 按 state.employee 守卫），非 Claude 引擎零波及；用户自己建的会话不受此键
// 影响（其插件面走各自 config 家的常规加载）。relay 侧专属键，hooks 侧 guard-lib
// CONFIG_DEFAULTS 不含。
// DEV-254 第十三/十四键 collectClientSessions/collectCliSessions（收纳来源开关一期，
// 设计＝artifacts/design-session-source-switch.md）：三采集口（hook 桥接/孤儿扫描/
// 引擎档案）建卡前判＋存量第三方会话按源隐藏（SNAPSHOT client_hidden_session_ids
// 现算派生，不清数据——翻开自动恢复）。**collectClientSessions 缺省 false**（1207
// 23:07 用户需求变更：第三方工作台 orca/multica 会话开箱即不收纳＋hook 零接触，
// 语义从「关＝挡」翻为「开＝收」；workerPlugins 键同款「权限面默认关、配置显式开」
// 先例）；collectCliSessions 缺省 true 不动（用户令只点第三方工作台，自家 CLI 会话
// 是产品本体）。分类判定与闸=src/client-source.ts 纯函数单点；软件内会话
//（CCR_RELAY_CHILD 早退）恒开不设闸（设计 §三）。
export const PLUGIN_CFG_KEYS = ["taskGuard", "qNotify", "restorePoint", "deliverables", "duty", "preCompactSummary", "experience", "rules", "workerPlugins", "patrol", "dispatchIdempotency", "usageQuota", "collectClientSessions", "collectCliSessions"] as const;
export type PluginConfig = { taskGuard: boolean; qNotify: boolean; restorePoint: boolean; deliverables: boolean; duty: boolean; preCompactSummary: boolean; experience: boolean; rules: boolean; workerPlugins: boolean; patrol: boolean; dispatchIdempotency: boolean; usageQuota: boolean; collectClientSessions: boolean; collectCliSessions: boolean };
// W2-1 第十二键 usageQuota（DEV-71，borrow-wave2 §W2-1/F7）：用量额度哨兵总闸
//（relay/src/quota-watch.ts）——关=停采集（面板额度微条无数据隐藏）＋停阈值告警
//（通知账/云推全停）。缺省 true（#107 先例：默认关用户几个月发现不了；采集只读
// 厂商 monitor 接口、5min 一拍不打爆）。阈值是数值不走布尔键族，独立读法见
// readQuotaThresholds（同一 config.json 文件，双键 usageQuotaWarnPct/StopPct）。
// domstep1 第十一键 dispatchIdempotency（域图 I2 入口幂等，1104 用户令）：on=同
// trigger_key 在途拒新单（幂等命中回执）；off=完全旧行为（回退口）。缺省 true
// （纯防重保护，关=自担双开风险；见 trigger-key.ts 挂键纪律）。
// 测试缝（P71）：缺省 ~/.cc-deck/config.json；CCR_CONFIG_FILE 注入后读写全落指定
// 文件——值守产品门测试绝不触生产配置（同 CCR_DATA_DIR/CCR_ORG_DIR 隔离范式）
export function pluginConfigPath(): string {
  return process.env.CCR_CONFIG_FILE ?? join(homedir(), ".cc-deck", "config.json");
}
// 导出供 cloud-client 云通道 SNAPSHOT 同源携带（手机走云桥也要拿到开关）+
// session-manager feedPM 产品门（P71）读取
export function readPluginConfig(): PluginConfig {
  const out: PluginConfig = { taskGuard: false, qNotify: true, restorePoint: false, deliverables: true, duty: true, preCompactSummary: true, experience: true, rules: true, workerPlugins: false, patrol: true, dispatchIdempotency: true, usageQuota: true, collectClientSessions: false, collectCliSessions: true };
  try {
    const raw = JSON.parse(readFileSync(pluginConfigPath(), "utf-8")) as Record<string, unknown>;
    for (const k of PLUGIN_CFG_KEYS) if (typeof raw[k] === "boolean") out[k] = raw[k] as boolean;
  } catch {}
  return out;
}

// ---------- W2-1 用量额度阈值（DEV-71）----------
// 数值键与布尔键族同住 ~/.cc-deck/config.json（一文件一事实源），但不进
// PLUGIN_CFG_KEYS 布尔白名单（/api/plugin-config POST 的数值面见 ws-server 数值键段）。
// warn=警告档（80%=waiting 橙），stop=断服档（100%=error 红）；钳位 1..100，
// warn ≥ stop 时 warn 让位 stop-1（阈值倒挂不自洽形态直接矫正，不拒写——运维面
// 拒写比矫正更堵人，矫正后设置页回显自然纠正）。
export const QUOTA_WARN_DEFAULT = 80;
export const QUOTA_STOP_DEFAULT = 100;

export interface QuotaThresholds { warn: number; stop: number }

export function readQuotaThresholds(): QuotaThresholds {
  let warn = QUOTA_WARN_DEFAULT;
  let stop = QUOTA_STOP_DEFAULT;
  try {
    const raw = JSON.parse(readFileSync(pluginConfigPath(), "utf-8")) as Record<string, unknown>;
    const w = Number(raw.usageQuotaWarnPct);
    const s = Number(raw.usageQuotaStopPct);
    if (Number.isFinite(w) && w >= 1 && w <= 100) warn = Math.round(w);
    if (Number.isFinite(s) && s >= 1 && s <= 100) stop = Math.round(s);
  } catch {}
  if (warn >= stop) warn = Math.max(1, stop - 1);
  return { warn, stop };
}

// ---------- W-KWP2 件一：worker 插件清单（B 路 B1）----------
// 目录即清单：workerPluginsDir() 下每个子目录 = 一个插件（标准 Claude Code 插件形态，
// 含 .claude-plugin/plugin.json），以显式 local path 注入雇员会话 query options——
// 与雇员独立家（CLAUDE_CONFIG_DIR）正交：显式路径加载不经 marketplace/config 安装
// 体系，雇员家没装过也生效（B1 断点②的根治点）。总闸（workerPlugins 键）关=恒空。
// 沙盒缝：CCR_WORKER_PLUGINS_DIR 覆盖目录（CCR_CONFIG_FILE 同款隔离范式）。

/** worker 插件清单目录（缺省 ~/.cc-deck/worker-plugins） */
export function workerPluginsDir(): string {
  return process.env.CCR_WORKER_PLUGINS_DIR ?? join(homedir(), ".cc-deck", "worker-plugins");
}

/**
 * 雇员会话应注入的插件绝对路径清单（总闸关/目录不存在/目录空 → []）。
 * 只收目录形态条目（.DS_Store 等散文件忽略——目录即声明的字面义）；不校验插件内
 * 合法性（.claude-plugin/plugin.json 缺失时 CLI 侧自会报无效插件，本层不做二次
 * 猜测——扫描面保持纯形状）。任何 IO 异常吞为 []（插件面绝不阻断会话创建主路径，
 * experience.ts 注入降级同款口径）。
 */
export function listWorkerPluginPaths(): string[] {
  if (!readPluginConfig().workerPlugins) return [];
  try {
    return readdirSync(workerPluginsDir(), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => join(workerPluginsDir(), d.name))
      .sort();
  } catch {
    return [];
  }
}
