// DEV-114 /cc-deck-doctor 六段聚合版——测试锚。分组：
//   M 组  脱敏（密钥纪律）：命名形态 / 凭证前缀家族 / ≥28 长串兜底 / 正常内容不误伤
//   T 组  错误行筛尾：只筛不判 / 保序 / 截尾 N
//   V 组  ①版本三指纹：同批 ok / 拼盘告警 / 部分缺席
//   H 组  ②relay /health：abi ok / mismatch / unstamped / 不活
//   S 组  ③存储形态：降级 / 未降级 / driver failed 异常形态 / json 档
//   G 组  ④日志尾渲染：错误行计数 / 空筛 / 缺席
//   K 组  ⑤关键链路：健康全景 / 云桥禁用 / 云桥不通 / 设备陈旧提示 / id 打码
//   W 组  ⑥wakeup 值守：分布 / 投达重试 / lastPushError / 放弃 / 僵尸规则 / 空闲
//   A 组  六段聚合：标题齐全 + 出口脱敏（喂会话块无泄漏）
// 直跑：npx tsx tests/test-doctor.ts
import {
  maskSecrets, tailErrorLines, summarizeVersions, summarizeHealth, summarizeStorage,
  summarizeLogTail, summarizeLinks, summarizeWakeup, aggregateDoctorReport,
  type DoctorSources,
} from "../scripts/doctor.mjs";

let pass = 0, fail = 0;
function ok(cond: boolean, name: string) {
  if (cond) { pass++; console.log("  ok " + name); }
  else { fail++; console.log("  FAIL " + name); }
}

// ---------- M 组 脱敏 ----------
{
  console.log("M 组 脱敏（密钥纪律）");
  ok(maskSecrets("token=abc123def456ghi7") === "token=***", "token= 命名形态打码");
  ok(maskSecrets('"token":"eyJhbGciOiJIUzI1NiJ9.payload.sig"') === '"token":***', "JSON 引号形态打码");
  ok(maskSecrets("Authorization: Bearer sk-ant-api-987654321") === "Authorization: Bearer ***", "Bearer+sk- 前缀打码");
  ok(maskSecrets("ghp_AbCdEfGh1234567890") === "***", "ghp_ 前缀打码");
  ok(maskSecrets("key=cafe1234deadbeefcafe1234deadbeef99") === "key=cafe12***", "32 hex 经长串兜底打码（保留前 6 位）");
  const long = maskSecrets("fnv: QmXoypizjW3WknFiJnKLwHCnL72vedxjQkDDP1mXWo6uco");
  ok(long === "fnv: QmXoyp***", "≥28 长串兜底（保留前 6 位）");
  ok(!maskSecrets("v0.7.1-test.38 at 2026-11-30T15:16:14.123Z").includes("***"), "semver/ISO 时间戳不误伤");
  ok(!maskSecrets("/Users/xdd/.cc-deck/data/cc-deck.sqlite3").includes("***"), "常规路径不误伤");
  ok(maskSecrets("bridge-token 9f8e7d6c5a4b3c2d1e0f") === "bridge-token ***", "bridge-token 空白分隔形态打码");
  ok(maskSecrets("token=a1b2c3d4e5, next") === "token=***, next", "边界不吞后续文本");
  // P1 回归锚：长串兜底按 / 切段（任一段 ≥28 才打码）——长路径/进程行/堆栈不打码
  ok(!maskSecrets("/Applications/CC Deck Nova.app/Contents/MacOS/relay.mjs").includes("***"), "app bundle 长路径不打码（审查 P1 例）");
  ok(!maskSecrets("at /Users/xdd/dev/cc-deck/relay/src/session-manager.ts:1234").includes("***"), "堆栈路径行不打码（审查 P1 复现例）");
  ok(!maskSecrets("node /Applications/CC Deck Nova.app/Contents/Resources/app/relay.mjs --embedded").includes("***"), "⑤段进程命令行不打码");
  ok(maskSecrets("etc/a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0").includes("***"), "含 / 串中 ≥28 段仍打码（路径不可夹带凭证）");
  // P2 回归锚：空白分隔形态值段阈值 ≥16——英文错误散文不改写，真凭证仍打码
  ok(maskSecrets("401 authorization required") === "401 authorization required", "英文错误散文不误伤（审查 P2 例）");
  ok(maskSecrets("invalid token provided") === "invalid token provided", "token 后短英文词不误伤（审查 P2 例）");
  ok(maskSecrets("bridge-token 9f8e7d6c5a4b3c2d1e0f1122334455") === "bridge-token ***", "空白分隔 ≥16 真凭证仍打码");
}

// ---------- T 组 错误行筛尾 ----------
{
  console.log("T 组 错误行筛尾");
  const lines = [
    "2026-11-30 10:00:00 [read-mode] 正常行",
    "2026-11-30 10:00:01 [abi-sentinel] ⚠️ ABI 错配",
    "2026-11-30 10:00:02 ERROR listen EADDRINUSE",
    "2026-11-30 10:00:03 完成 ok",
    "2026-11-30 10:00:04 [probe-sqlite] dlopen failed",
    "2026-11-30 10:00:05 [read-mode] sqlite 已降级（json 档）",
  ];
  const got = tailErrorLines(lines.join("\n"), 30);
  ok(got.length === 4, `只筛错误形态行（got ${got.length}，期望 4——正常行/完成行不混入）`);
  ok(got[0].includes("ABI 错配") && got[3].includes("已降级"), "保序");
  const capped = tailErrorLines(lines.join("\n"), 2);
  ok(capped.length === 2 && capped[0].includes("dlopen"), "截尾 N 取最近");
  ok(tailErrorLines("", 30).length === 0 && tailErrorLines(null as unknown as string).length === 0, "空/缺席输入空表");
}

// ---------- 公共 mock 数据源 ----------
const OK_HEALTH: DoctorSources["health"] = {
  port: 8787,
  json: {
    ok: true,
    versions: { relay: "0.7.1-test.38", console005: "0.7.1-test.38", consoleLegacy: "0.7.1-test.38" },
    storage: {
      readMode: "db", effectiveReadMode: "db", driver: "ok",
      degraded: null, writeMode: "db", sessionImport: "off", bootFrom: "db",
      envFile: { file: "relay-env.json", keys: ["CCR_BOOT_FROM", "CCR_SESSION_WRITE_MODE"] },
    },
    abi: { stamped: true, buildNode: "22.23.4", buildAbi: 127, buildPlatform: "darwin-arm64", runtimeNode: "22.23.4", runtimeAbi: 127, runtimePlatform: "darwin-arm64", match: "ok", mismatchKeys: [] },
  },
};

// ---------- V 组 ①版本三指纹 ----------
{
  console.log("V 组 ①版本三指纹");
  const v1 = summarizeVersions({ health: OK_HEALTH, versionFile: "0.7.1-test.38", versionCheck: "四落点一致 ok" });
  ok(v1.includes("relay: 0.7.1-test.38") && v1.includes("console005") && v1.includes("consoleLegacy"), "三指纹逐件透出");
  ok(v1.includes("✓ 拼盘核对 ok"), "同批判 ok");
  const v2 = summarizeVersions({ health: { port: 8787, json: { versions: { relay: "0.7.1", console005: "0.7.0", consoleLegacy: "0.7.0" } } } });
  ok(v2.includes("⚠️ 版本拼盘"), "非同批告警");
  const v3 = summarizeVersions({ health: { port: 8787, json: { versions: { relay: "", console005: "0.7.1", consoleLegacy: "" } } } });
  ok(v3.includes("缺席"), "缺席件如实标注（缺席≠错误）");
  ok(summarizeVersions({}).includes("缺席"), "health 缺席降级");
  ok(summarizeVersions({ health: OK_HEALTH, versionCheck: "[exit=1] 落点不一致" }).includes("exit=1"), "四落点校验原文带出");
}

// ---------- H 组 ②relay /health ----------
{
  console.log("H 组 ②relay /health");
  const h1 = summarizeHealth({ health: OK_HEALTH });
  ok(h1.includes("127.0.0.1:8787") && h1.includes("✓ ABI 烙印核对 ok"), "活 + abi ok");
  const mismatch: DoctorSources["health"] = {
    port: 8788,
    json: { abi: { stamped: true, buildNode: "20.0.0", buildAbi: 115, buildPlatform: "linux-x64", runtimeNode: "22.23.4", runtimeAbi: 127, runtimePlatform: "darwin-arm64", match: "mismatch", mismatchKeys: ["abi", "platform"] } },
  };
  const h2 = summarizeHealth({ health: mismatch });
  ok(h2.includes("⚠️ ABI 烙印错配") && h2.includes("abi/platform"), "mismatch 报警 + 错配面");
  const h3 = summarizeHealth({ health: { port: 8787, json: { abi: { stamped: false, runtimeNode: "22.23.4", runtimeAbi: 127, runtimePlatform: "darwin-arm64", match: "unstamped", mismatchKeys: [] } } } });
  ok(h3.includes("烙印缺席"), "unstamped 源码跑语义");
  ok(summarizeHealth({}).includes("✗") && summarizeHealth({}).includes("DL-P0-1"), "不活给出第一信号口径");
}

// ---------- S 组 ③存储形态 ----------
{
  console.log("S 组 ③存储形态");
  const degradedHealth: DoctorSources["health"] = {
    port: 8787,
    json: {
      storage: {
        readMode: "db", effectiveReadMode: "json", driver: "failed",
        degraded: { reason: "ERR_DLOPEN_FAILED: better_sqlite3.node", code: "ERR_DLOPEN_FAILED", context: "boot", at: 1732976000000 },
        writeMode: "shadow", sessionImport: "on", bootFrom: "events",
      },
    },
  };
  const s1 = summarizeStorage({ health: degradedHealth });
  ok(s1.includes("⚠️ sqlite 已降级") && s1.includes("ERR_DLOPEN_FAILED"), "降级事实 + 原因");
  ok(s1.includes("实效 json"), "实效读档透出");
  ok(summarizeStorage({ health: OK_HEALTH }).includes("✓ 未降级"), "健康判未降级");
  const failedClean: DoctorSources["health"] = { port: 8787, json: { storage: { readMode: "db", effectiveReadMode: "db", driver: "failed", degraded: null } } };
  ok(summarizeStorage({ health: failedClean }).includes("异常形态"), "driver failed 无台账=异常形态提示");
  const jsonMode: DoctorSources["health"] = { port: 8787, json: { storage: { readMode: "json", effectiveReadMode: "json", driver: "json-mode", degraded: null } } };
  ok(summarizeStorage({ health: jsonMode }).includes("非降级语义"), "json 配置档不冒充降级");
  ok(summarizeStorage({ health: OK_HEALTH }).includes("CCR_SESSION_WRITE_MODE"), "灰度 env 应用记录透出");
  ok(summarizeStorage({}).includes("缺席"), "health 缺席降级");
}

// ---------- G 组 ④日志尾渲染 ----------
{
  console.log("G 组 ④日志尾渲染");
  const g1 = summarizeLogTail({ logText: "ERROR a\nok\nFAIL b", errTailLines: 30 });
  ok(g1.includes("错误形态行 2 条") && g1.includes("ERROR a") && g1.includes("FAIL b"), "错误行计数 + 原文");
  ok(summarizeLogTail({ logText: "all fine\nnothing here" }).includes("✓ 近期无错误形态行"), "空筛正呈现");
  ok(summarizeLogTail({}).includes("缺席"), "日志文件缺席呈现");
  const planted = "2026-11-30 auth token=supersecretvalue123456 failed";
  const g3 = summarizeLogTail({ logText: planted });
  ok(!g3.includes("supersecretvalue123456") && g3.includes("token=***"), "段内已脱敏");
}

// ---------- K 组 ⑤关键链路 ----------
{
  console.log("K 组 ⑤关键链路");
  const NOW = 1_800_000_000_000;
  const devices: NonNullable<DoctorSources["devices"]> = [
    { id: "wb-6b87748b5843ee6b", kind: "browser", name: "工作机 Chrome", last_seen: NOW - 3 * 3600_000 },
    { id: "ph-6b87748b5843ee6b", kind: "phone", name: "手机-6b8774", last_seen: NOW - 8 * 24 * 3600_000 },
  ];
  const peers: NonNullable<DoctorSources["cloudPeers"]> = {
    "wb-bb81f121360e2523": { name: "web-bb81f121", last_seen: NOW - 2 * 3600_000, app: "CC Deck 0.6.3" },
  };
  const k1 = summarizeLinks({
    health: OK_HEALTH,
    cloudProbe: { enabled: true, url: "wss://cc.humumu.online/cloud", ok: true, status: 426, latencyMs: 89, error: null },
    devices, cloudPeers: peers,
    procLines: ["  12345 3-02:11:07 /usr/local/bin/node relay.mjs"],
    abiLoadOk: true, abiLoadError: null,
    now: NOW,
  });
  ok(k1.includes("✓ relay 端口：127.0.0.1:8787"), "端口探测 ok");
  ok(k1.includes("✓ 云桥连通") && k1.includes("HTTP 426") && k1.includes("89ms"), "云桥连通呈现（任意 HTTP 响应=可达）");
  ok(k1.includes("本机触达设备 2 台") && k1.includes("browser×1") && k1.includes("phone×1"), "设备计数分型");
  ok(k1.includes("24h 内 1") && k1.includes("7d 内 1"), "活跃窗口口径");
  ok(k1.includes("id=wb-6b8…") && !k1.includes("wb-6b87748b5843ee6b"), "设备 id 截短打码");
  ok(k1.includes("云桥配对 peer 1 个"), "云桥配对态");
  ok(k1.includes("✓ 依赖装载对"), "装载探针 ok（E1 v13：dlopen+读写往返）");
  const k2 = summarizeLinks({ health: OK_HEALTH, cloudProbe: { enabled: false, url: "", ok: false, status: null, latencyMs: null, error: null }, now: NOW });
  ok(k2.includes("云桥：未启用"), "显式禁用语义");
  const k3 = summarizeLinks({
    health: null,
    cloudProbe: { enabled: true, url: "wss://cc.humumu.online/cloud", ok: false, status: null, latencyMs: 2500, error: "The operation was timed out" },
    devices: [{ id: "ph-old", kind: "phone", name: "旧手机", last_seen: NOW - 20 * 24 * 3600_000 }],
    cloudPeers: null, procLines: [], abiLoadOk: false, abiLoadError: "ERR_DLOPEN_FAILED", now: NOW,
  });
  ok(k3.includes("✗ relay 端口"), "端口全败");
  ok(k3.includes("✗ 云桥不通") && k3.includes("timed out"), "云桥不通 + 错误摘要");
  ok(k3.includes("⚠️ 7 天内无任何设备触达"), "设备陈旧提示");
  ok(k3.includes("✗ 依赖装载不对"), "装载失败呈现（prebuild 缺失/平台错配）");
  ok(k3.includes("云桥配对：cloud-peers.json 缺席"), "peers 缺席呈现");
  const k4 = summarizeLinks({ abiLoadOk: null, now: NOW });
  ok(k4.includes("repo 缺席，跳过"), "ABI 探针缺席降级（插件分发形态）");
}

// ---------- W 组 ⑥wakeup 值守 ----------
{
  console.log("W 组 ⑥wakeup 值守");
  const NOW = 1_800_000_000_000;
  type WRule = NonNullable<DoctorSources["wakeupRules"]>[number];
  const mk = (o: Partial<WRule>): WRule => ({
    id: "r1", title: "标题", state: "armed", createdAt: NOW - 3600_000, checks: 5, ...o,
  });
  const rules: NonNullable<DoctorSources["wakeupRules"]> = [
    mk({ id: "r-ok", title: "健康规则", state: "armed", checks: 42 }),
    mk({ id: "r-retry", title: "卡投达", state: "fired", firedAt: NOW - 600_000, deliveryAttempts: 3, deliveredAt: undefined }),
    mk({ id: "r-err", title: "外发失败", state: "fired", lastPushError: "cloud-push 502 at attempt 2（超过 120 字部分会被截断截断截断截断截断截断截断截断截断截断截断截断）", deliveredAt: undefined }),
    mk({ id: "r-gave", title: "已放弃", state: "fired", deliveryGaveUpAt: NOW - 700_000 }),
    mk({ id: "r-exp", title: "已过期", state: "expired" }),
    mk({ id: "r-zomb", title: "僵尸规则", state: "armed", checks: 0 }),
  ];
  const w1 = summarizeWakeup({ wakeupRules: rules, now: NOW });
  ok(w1.includes("规则 6 条") && w1.includes("armed 2 / fired 3 / expired 1"), "状态分布计数");
  ok(w1.includes("投达重试中 2 条") && w1.includes("卡投达") && w1.includes("attempts=3"), "fired 未投达=重试中（含 lastPushError 未投达——DEV-52 口径）");
  ok(w1.includes("末次外发失败 1 条") && w1.includes("cloud-push 502"), "lastPushError 呈现");
  ok(w1.includes("必达终局放弃 1 条"), "放弃语义");
  ok(w1.includes("checks=0 的规则 1 条") && w1.includes("值守 tick 可能没在跑"), "僵尸规则启发式");
  ok(summarizeWakeup({ wakeupRules: [], now: NOW }).includes("空闲态"), "空规则=空闲非故障");
  ok(summarizeWakeup({}).includes("缺席"), "台账缺席呈现");
}

// ---------- A 组 六段聚合 ----------
{
  console.log("A 组 六段聚合");
  const SECRET = "supersecrettokenvalue_0123456789abcdef";
  const src: DoctorSources = {
    now: 1_800_000_000_000,
    dataDir: "/Users/x/.cc-deck/data",
    dataDirExists: true,
    health: OK_HEALTH,
    versionFile: "0.7.1-test.38",
    versionCheck: "四落点一致 ok",
    logText: `2026-11-30 ok line\n2026-11-30 ERROR boot: token=${SECRET}\n2026-11-30 [read-mode] sqlite 已降级`,
    cloudProbe: { enabled: true, url: "wss://cc.humumu.online/cloud", ok: true, status: 426, latencyMs: 89, error: null },
    devices: [{ id: "wb-6b87748b5843ee6b", kind: "browser", name: "工作机", last_seen: 1_800_000_000_000 - 3600_000 }],
    cloudPeers: { "wb-bb81f121360e2523": { name: "web-bb81f121", last_seen: 1_800_000_000_000 - 7200_000 } },
    procLines: ["  12345 /usr/local/bin/node relay.mjs"],
    abiLoadOk: true,
    wakeupRules: [{ id: "r1", title: "值守 A", state: "armed", createdAt: 1_800_000_000_000 - 3600_000, checks: 7 }],
  };
  const raw = aggregateDoctorReport(src);
  for (const t of ["① 版本三指纹", "② relay /health", "③ 存储形态", "④ 错误日志尾", "⑤ 关键链路探测", "⑥ wakeup 值守规则健康"]) {
    ok(raw.includes(t), `六段标题在位：${t}`);
  }
  ok(raw.includes("三段式"), "医生 prompt 口径（根因→验证→修复）");
  ok(raw.includes("⑦ 本机环境"), "环境速览附段（W2-5 ④ 延续）");
  ok(!raw.includes(SECRET), "泄漏闸：planted token 不出现在聚合块");
  ok(raw.includes("token=***"), "泄漏闸：脱敏形态在位");
  const minimal = aggregateDoctorReport({});
  ok(minimal.includes("① 版本三指纹") && minimal.includes("⑥ wakeup"), "全源缺席仍产出完整六段（各源降级呈现）");
}

console.log(`\n${fail === 0 ? "ALL PASS" : "FAILED"}: ${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
