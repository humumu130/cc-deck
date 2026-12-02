import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { devId, generateKeyPair, type BoxKeyPair } from "./e2e.js";
import { atomicWriteJson } from "./fs-safe.js";
import type { PeerMeta } from "./types.js";

// relay 侧云身份：box 密钥对（data/cloud-keypair.json，首启生成后固定）
// + 已配对手机（data/cloud-peers.json，公钥来自 LAN 信道上的 COMMAND_PAIR_START）。
// peers 内存为主、写穿到磁盘（配对是低频操作）。
// 2026-09-09 议题①：peers 增删配套（removePeer）与 last_seen（touchPeer 60s 节流拍
// 落盘——hello/ping 每次都 touch、逐次写穿无意义，完全不落盘则重启后设备全灰，见
// touchPeer 注释）；F7：/wan 手表凭据（wan-secret → 派生 wt- dev，见文末）。

export interface PeerEntry {
  pubkey: string;
  name?: string;
  meta?: PeerMeta; // #42 设备自报身份元数据（pair_req 校验后入库；存量文件无此字段 = 缺省，读取兼容）
  paired_at: number;
  last_seen?: number; // 最近一次 hello/ping：内存即时更新，落盘随 persistPeers 拍（touchPeer 60s 节流＋增删/改名即拍），重启从盘恢复（陈旧 ≤节流窗）——P3-⑤ 契约注释对齐实际行为（旧注「不落盘/重启清零」与 touchPeer 节流拍矛盾）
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
  // 配对导入（导出备份的逆操作）：按 dev 合并，已存在且公钥相同的跳过；返回实际导入数；
  // 落盘失败返回 -1（P3-② 哨兵：内存已导入但 cloud-peers.json 写失败、重启将回退——
  // 导入数恒 ≥0 故无歧义。保持 number 不改 false：session-manager setCloud 结构类型钉死
  // (entries)=>number 且 index.ts:729 直传本对象，跨文件改面超出本单零扩面）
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
    } catch (err) {
      // 坏档（旧 writeFileSync 时代半写/外损）：按空配对起步。写路径已原子化（fs-safe
      // tmp+rename）后续不再自产半写；此处告警留痕而非静默——P3-④ 保守面：坏档数据本已
      // 不可读，下一笔落盘覆盖属既定语义（PR #219 互审口径），不额外做备份/隔离
      console.error(`[cloud-identity] cloud-peers.json 解析失败（按空配对起步，将被下一次落盘覆盖）: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // DEV-156（S3-R3 审查闸 §二P2-3）：落盘容错对称化——写失败告警不上抛。修前两腿
  // 容错不对称：onFrame 腿异常被 ws message 兜底吞成日志（进程活），route-retry
  // 定时器腿（scheduleRouteRetry 回调）与桥重连腿（replayResumeOnOpen）无兜底，
  // 异常沿 Timeout 栈裸抛出逃。判词订正（互审B P2，PR #219 评论 7344716586）：
  // 「单次写盘失败即打死 relay 进程」仅对 in-proc harness 形态成立（soak1 宿主即此
  // ——无兜底注入即进程死，终崩实录 ENOENT 沿 Timeout 栈裸抛）；产线入口 index.ts:72-77
  // 自 #29 起 uncaughtException 兜底＝记 [uncaught] 栈继续跑，故产线修前真实行为＝
  // resumePhone 中途夭折＋[uncaught] 栈，进程不死。修法不受判词影响：三腿对称包住仍
  // 必要（resume 中断本身即断档事故面）。一处包住即 addPeer/removePeer/touchPeer/
  // importPeers/renamePeer 五腿同防护；内存 peers 不受影响，下次增删/改名（或
  // touchPeer 60s 节流拍）自然重试落盘。
  // P3-④：writeFileSync → fs-safe.atomicWriteJson（tmp+rename，POSIX 同目录 rename
  // 原子，消除半写窗口——devices.ts/org.ts 已用同款）。
  // P3-③：连续失败计数（dispatch-queue saveDispatchQueue dqRetry 先例式）——x3 起
  // 文案升格「磁盘满/权限？」高噪提示（磁盘满时单次告警即沉默是旧事故模式）；
  // 成功即清零并留一行恢复日志（soak 取证对表）。失败面恒走 console.error：
  // test-cloud.ts §25 断言只钩 error 面的「peers 落盘失败」行（勿改 warn）。
  // 不做定时器退避重试（与 dispatch-queue 的差异，记回执）：peers 五腿全部由设备/
  // 用户动作驱动，touchPeer 60s 拍即活舰队天然重试面；dispatch-queue 入队是孤事件
  // 才需要 timer 兜底。失败写静待下一动作重放——persistPeers 是全量快照重写，任一
  // 后续成功落盘即自愈（被删条目随内存快照一并消失，盘态收敛回内存真值）。
  // 真实最坏窗口＝removePeer 落盘失败＋重启先于下一次成功落盘：被踢设备公钥仍在
  // 最后成功快照里，重启加载后复活、可全权重连（cloud-client 入站信任＝
  // identity.peers 在册即过，重启后 peers 即盘态；通道侧 pair_nack 只挡当次连接、
  // 不持久）——吊销回滚。操作员可察渠道仅下方 console.error。触发面窄＝盘写失败
  // ＋无后续成功落盘＋重启三条件叠加。（#223 互审B P3-①：旧注「删 peer 失败后
  // 全舰队永久离线」语义反向——内存态权威，其余设备连接不受任何影响，订正如上。）
  let peerPersistFailures = 0;
  const persistPeers = (): boolean => {
    const obj: Record<string, PeerEntry> = {};
    for (const [k, v] of peers) obj[k] = v;
    // atomicWriteJson 自带 [fs-safe] 错误日志与 tmp 清理，此处按返回值计数升级噪声
    const ok = atomicWriteJson(peersPath, JSON.stringify(obj, null, 2));
    if (ok) {
      if (peerPersistFailures > 0) console.log(`[cloud-identity] peers 落盘恢复（此前连续失败 x${peerPersistFailures}）`);
      peerPersistFailures = 0;
      return true;
    }
    peerPersistFailures++;
    if (peerPersistFailures >= 3) {
      console.error(`[cloud-identity] peers 落盘失败 x${peerPersistFailures}（磁盘满/权限？）——内存态权威但重启将回退到最后一次成功落盘（期间踢除的设备将随回退复活、可重连＝吊销回滚）`);
    } else {
      console.error(`[cloud-identity] peers 落盘失败（第 ${peerPersistFailures} 次，尽力而为，内存态不受影响，下次变更/60s 节流拍重试；重启则回退至最后成功落盘，踢除的设备会复活）`);
    }
    return false;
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
    // 议题①踢除：Map 删 + 写穿落盘；幂等（不存在也成功）。通道侧联动见 CloudClient.kickPeer。
    // 落盘失败＋重启先于下一次成功落盘＝吊销回滚（被踢公钥随旧快照复活可重连，详见
    // persistPeers 注释——#223 互审B P3-①）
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
      if (n && !persistPeers()) return -1; // P3-②：落盘失败哨兵（内存已导入，重启回退；见接口注释）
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
