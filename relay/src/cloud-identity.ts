import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { devId, generateKeyPair, type BoxKeyPair } from "./e2e.js";
import type { PeerMeta } from "./types.js";

// relay 侧云身份：box 密钥对（data/cloud-keypair.json，首启生成后固定）
// + 已配对手机（data/cloud-peers.json，公钥来自 LAN 信道上的 COMMAND_PAIR_START）。
// peers 内存为主、写穿到磁盘（配对是低频操作）。
// 2026-09-09 议题①：peers 增删配套（removePeer）与 last_seen（touchPeer 只更新
// 内存，hello/ping 每次都会 touch——写盘仍只在增删时）；F7：/wan 手表凭据
//（wan-secret → 派生 wt- dev，见文末）。

export interface PeerEntry {
  pubkey: string;
  name?: string;
  meta?: PeerMeta; // #42 设备自报身份元数据（pair_req 校验后入库；存量文件无此字段 = 缺省，读取兼容）
  paired_at: number;
  last_seen?: number; // 内存态（不落盘）：最近一次 hello/ping，重启清零
}

export interface CloudIdentity {
  keypair: BoxKeyPair;
  relayDev: string; // "rl-xxxx"，由公钥派生
  // F7 /wan 手表凭据派生 dev（"wt-xxxx"，sha256(wan-secret) 前 16 hex）：手机经
  // SNAPSHOT wan_dev 字段拿到后写进手表连接配置；公共桥严格模式下其他 wt-* 一律拒绝
  wanDev: string;
  peersPath: string;
  peers: Map<string, PeerEntry>;
  addPeer(dev: string, entry: PeerEntry): void;
  removePeer(dev: string): void;
  touchPeer(dev: string): void;
  // 配对导入（导出备份的逆操作）：按 dev 合并，已存在且公钥相同的跳过；返回实际导入数
  importPeers(entries: { dev: string; pubkey: string; name?: string; meta?: PeerMeta; paired_at?: number }[]): number;
  // #42 设备改名（hello 顺带实名化用）：同名不写盘，改名即持久化
  renamePeer(dev: string, name: string): void;
  // T1a 租户登录态（PRD §4.4 设备 token）：data/cloud-tenant.json 持久。
  // loadTenantCred 返回 null=未登录；saveTenantCred 写穿；clearTenantCred 吊销/过期自清
  tenantCredPath: string;
  loadTenantCred(): { tenant: string; token: string; exp: number } | null;
  saveTenantCred(cred: { tenant: string; token: string; exp: number }): void;
  clearTenantCred(): void;
}

export function loadOrCreateIdentity(dataDir: string): CloudIdentity {
  const kpPath = join(dataDir, "cloud-keypair.json");
  let keypair: BoxKeyPair;
  if (existsSync(kpPath)) {
    keypair = JSON.parse(readFileSync(kpPath, "utf-8")) as BoxKeyPair;
    if (!keypair.publicKey || !keypair.secretKey) throw new Error("cloud-keypair.json 损坏，请删除后重启重新生成（已配对手机需重新配对）");
  } else {
    keypair = generateKeyPair();
    writeFileSync(kpPath, JSON.stringify(keypair), "utf-8");
  }

  // F7 /wan 手表凭据：明文透传通道的唯一共享秘密。dev 即凭据（wt-<hash 前 16>）——
  // 手表端零改动（URL 由手机 App 下发），桥原样转发，relay 校验 from 是否等于本机
  // 派生值。secret 只活在 relay 数据目录，公共桥上的陌生人拿不到（威胁模型 A1）；
  // 桥运营者可见（A4，与该通道「桥可信」的原前提一致，本期不收紧）
  const wanSecretPath = join(dataDir, "wan-secret");
  let wanSecret = "";
  if (existsSync(wanSecretPath)) wanSecret = readFileSync(wanSecretPath, "utf-8").trim();
  if (!/^[0-9a-f]{32}$/.test(wanSecret)) {
    wanSecret = randomBytes(16).toString("hex");
    writeFileSync(wanSecretPath, wanSecret, "utf-8");
  }
  const wanDev = "wt-" + createHash("sha256").update(wanSecret).digest("hex").slice(0, 16);

  const peersPath = join(dataDir, "cloud-peers.json");
  const peers = new Map<string, PeerEntry>();
  if (existsSync(peersPath)) {
    try {
      const raw = JSON.parse(readFileSync(peersPath, "utf-8")) as Record<string, PeerEntry>;
      for (const [dev, entry] of Object.entries(raw)) peers.set(dev, entry);
    } catch {
      // 损坏则视为无配对
    }
  }
  // DEV-156（S3-R3 审查闸 §二P2-3）：落盘容错对称化——写失败告警不上抛。修前两腿
  // 容错不对称：onFrame 腿异常被 ws message 兜底吞成日志（进程活），route-retry
  // 定时器腿（scheduleRouteRetry 回调）与桥重连腿（replayResumeOnOpen）无兜底，
  // 单次写盘失败即打死 relay 进程（soak1 终崩实录：ENOENT 沿 Timeout 栈裸抛）。
  // 一处包住即 addPeer/removePeer/touchPeer/importPeers/renamePeer 五腿同防护；
  // 内存 peers 不受影响，下次增删/改名（或 touchPeer 60s 节流拍）自然重试落盘。
  const persistPeers = (): void => {
    try {
      const obj: Record<string, PeerEntry> = {};
      for (const [k, v] of peers) obj[k] = v;
      writeFileSync(peersPath, JSON.stringify(obj, null, 2), "utf-8");
    } catch (err) {
      // 尽力而为＋告警（同 clearTenantCred 范式，补日志面）
      console.error(`[cloud-identity] peers 落盘失败（尽力而为，内存态不受影响，下次变更重试）: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  let lastPeerFlush = 0;

  // T1a 租户登录态（data/cloud-tenant.json）：桥签名设备 token。损坏/过期读作 null
  //（cloud-client 会带邀请码重登）
  const tenantCredPath = join(dataDir, "cloud-tenant.json");
  const loadTenantCred = (): { tenant: string; token: string; exp: number } | null => {
    try {
      if (!existsSync(tenantCredPath)) return null;
      const c = JSON.parse(readFileSync(tenantCredPath, "utf-8")) as { tenant?: unknown; token?: unknown; exp?: unknown };
      if (typeof c.tenant !== "string" || typeof c.token !== "string" || typeof c.exp !== "number") return null;
      if (c.exp < Date.now()) return null;
      return { tenant: c.tenant, token: c.token, exp: c.exp };
    } catch {
      return null;
    }
  };

  return {
    keypair,
    relayDev: devId(keypair.publicKey, "rl"),
    wanDev,
    peersPath,
    peers,
    addPeer(dev, entry) {
      peers.set(dev, entry);
      persistPeers();
    },
    // 议题①踢除：Map 删 + 写穿落盘；幂等（不存在也成功）。通道侧联动见 CloudClient.kickPeer
    removePeer(dev) {
      if (!peers.delete(dev)) return;
      persistPeers();
    },
    // last_seen：hello/ping touch（内存即时），节流落盘（60s 一拍——高频操作写盘没有
    // 意义，但完全不落盘会让 relay 重启后所有设备误灰 90s+，在线状态无从恢复）
    touchPeer(dev) {
      const e = peers.get(dev);
      if (!e) return;
      e.last_seen = Date.now();
      if (Date.now() - (lastPeerFlush ?? 0) > 60_000) {
        lastPeerFlush = Date.now();
        persistPeers();
      }
    },
    importPeers(entries) {
      let n = 0;
      for (const { dev, ...entry } of entries) {
        if (!entry.paired_at) entry.paired_at = Date.now();
        if (!dev || !entry.pubkey || peers.has(dev)) continue;
        peers.set(dev, { pubkey: entry.pubkey, name: entry.name, meta: entry.meta, paired_at: entry.paired_at ?? Date.now() });
        n++;
      }
      if (n) persistPeers();
      return n;
    },
    renamePeer(dev, name) {
      const e = peers.get(dev);
      if (!e || !name || e.name === name) return;
      e.name = name;
      persistPeers();
    },
    tenantCredPath,
    loadTenantCred,
    saveTenantCred(cred) {
      writeFileSync(tenantCredPath, JSON.stringify(cred, null, 2), "utf-8");
    },
    clearTenantCred() {
      try {
        writeFileSync(tenantCredPath, "", "utf-8");
      } catch { /* 尽力而为 */ }
    },
  };
}
