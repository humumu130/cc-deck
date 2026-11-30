// DEV-114：doctor.mjs（CLI 运行态文件，不在 tsc 编译面）的导出签名——
// 供 tests/test-doctor.ts import 类型收口（模块本体见同目录 doctor.mjs；先例=lint-derived-colors.d.mts）

export interface DoctorHealth {
  port: number;
  json: {
    ok?: boolean;
    versions?: { relay?: string; console005?: string; consoleLegacy?: string };
    storage?: {
      readMode?: string;
      effectiveReadMode?: string;
      driver?: "ok" | "failed" | "json-mode";
      degraded?: { reason: string; code: string | null; context: string; at: number } | null;
      writeMode?: string;
      sessionImport?: string;
      bootFrom?: string;
      envFile?: { file: string; keys: string[] };
    };
    abi?: {
      stamped?: boolean;
      buildNode?: string;
      buildAbi?: number;
      buildPlatform?: string;
      runtimeNode?: string;
      runtimeAbi?: number;
      runtimePlatform?: string;
      match?: "ok" | "mismatch" | "unstamped";
      mismatchKeys?: string[];
    };
  };
}

export interface DoctorDevice {
  id: string;
  kind: string;
  name?: string;
  last_seen: number;
}

export interface DoctorWakeupRule {
  id?: string;
  title?: string;
  state?: "armed" | "fired" | "expired";
  createdAt?: number;
  checks?: number;
  expiresAt?: number;
  firedAt?: number;
  deliveredAt?: number;
  deliveryAttempts?: number;
  deliveryGaveUpAt?: number;
  lastPushError?: string;
  [k: string]: unknown;
}

export interface DoctorCloudPeer {
  name?: string;
  last_seen?: number;
  pairedAt?: number;
  app?: string;
}

export interface DoctorCloudProbe {
  enabled: boolean;
  url: string;
  ok: boolean;
  status: number | null;
  latencyMs: number | null;
  error: string | null;
}

/** 聚合层数据源（全量可选——各摘要函数对缺席源各自降级呈现）。 */
export interface DoctorSources {
  now?: number;
  dataDir?: string;
  dataDirExists?: boolean;
  errTailLines?: number;
  health?: DoctorHealth | null;
  healthError?: string | null;
  versionFile?: string | null;
  versionCheck?: string | null;
  logText?: string | null;
  logMeta?: { sizeBytes: number; mtimeMs: number; truncated: boolean } | null;
  cloudProbe?: DoctorCloudProbe | null;
  devices?: DoctorDevice[] | null;
  cloudPeers?: Record<string, DoctorCloudPeer> | null;
  procLines?: string[] | null;
  abiLoadOk?: boolean | null;
  abiLoadError?: string | null;
  wakeupRules?: DoctorWakeupRule[] | null;
}

/** 脱敏（密钥纪律）：命名形态 + 凭证前缀家族 + ≥28 长串兜底。 */
export declare function maskSecrets(text: string): string;

/** 错误形态行筛尾（最近 n 条，原顺序）。 */
export declare function tailErrorLines(logText: string, n?: number): string[];

export declare function summarizeVersions(
  s?: Pick<DoctorSources, "versionFile" | "versionCheck" | "health">,
): string;
export declare function summarizeHealth(
  s?: Pick<DoctorSources, "health" | "healthError">,
): string;
export declare function summarizeStorage(
  s?: Pick<DoctorSources, "health">,
): string;
export declare function summarizeLogTail(
  s?: Pick<DoctorSources, "logText" | "logMeta" | "errTailLines">,
): string;
export declare function summarizeLinks(
  s?: Pick<DoctorSources, "health" | "cloudProbe" | "devices" | "cloudPeers" | "procLines" | "abiLoadOk" | "abiLoadError" | "now">,
): string;
export declare function summarizeWakeup(
  s?: Pick<DoctorSources, "wakeupRules" | "now">,
): string;

/** 六段聚合（unfenced 正文；CLI main 加围栏与剪贴板）。 */
export declare function aggregateDoctorReport(s: DoctorSources): string;
