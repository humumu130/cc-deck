# ECS :8888 文件服务（cc-apk.service）

`http://8.133.211.170:8888/<file>` —— `/opt/cc-apk` 根层静态文件面：手机/桌面 test
通道的 ECS 侧清单（latest-test.json / tauri-latest-test.json / tauri-latest-nova-test.json）
与版本化产物（APK / setup.exe / app.tar.gz）。KV（cc.humumu.online）是 CF 主面，本面是
直连兜底（旧客户端 ≤test.15 唯一下载面；公司网外用户满速面）。

## 正本与副本

- **正本：本目录 `serve.py`**（repo 内，随代码走评审与版本史）
- 副本：ECS `/opt/cc-apk/serve.py`（服务实际运行的那份）

2026-11-29（DEV-73）：ECS 侧副本曾于 ~11-06 失踪且无处可寻，服务空转 102 万次重试、
:8888 断供三周无人知——根因之一就是正本从未入库。此后改副本必须先改正本再部署，
两边漂移以 ECS `md5sum` 对账为准。

## systemd unit（ECS /etc/systemd/system/cc-apk.service）

```ini
[Unit]
Description=cc-watch APK download server (:8888, threaded)
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/cc-apk
ExecStart=/usr/bin/python3 /opt/cc-apk/serve.py
Restart=always
RestartSec=2
# 日志限流（DEV-73）：11-06 事故的次生灾害是 crash-loop 自身 5 行/2s 刷爆 journal、
# 真空掉了全部更早历史（连 serve.py 何时消失都无从考证）。60 行/30s 上限远高于正常
# 下载流量（MB 级文件间隔），只掐异常刷屏——journal 得以留存取证窗口。
LogRateLimitIntervalSec=30s
LogRateLimitBurst=60

[Install]
WantedBy=multi-user.target
```

守护即 `Restart=always`（已在位——11-06 事故里它每 2s 重试从没放弃，缺的是文件不是
守护）；**掉线可见性**由哨兵面承担：`scripts/check-release-supply.sh` ④ ECS 文件面
存活闸（Range 探针 206/200，红即推手机告警）。

## 部署 / 复活命令（Mac 侧，repo 根目录）

```bash
scp -i ~/.ssh/id_ed25519 -o StrictHostKeyChecking=yes \
    -o UserKnownHostsFile=scripts/known_hosts.ecs \
    deploy/ecs-cc-apk/serve.py root@8.133.211.170:/opt/cc-apk/serve.py
ssh -i ~/.ssh/id_ed25519 -o StrictHostKeyChecking=yes \
    -o UserKnownHostsFile=scripts/known_hosts.ecs root@8.133.211.170 \
    'systemctl reset-failed cc-apk && systemctl restart cc-apk && systemctl is-active cc-apk'
# 验证（206 + 清单 version 与 KV 面一致）：
curl -s --noproxy '*' -r 0-1023 -o /dev/null -w '%{http_code}\n' \
    http://8.133.211.170:8888/latest-test.json
```

## 实现契约（改动 serve.py 前必读）

- **Range/206 必须**：expo-app updates.ts 的 `.part` 断点续传认 206 才续；
  `publish-test-apk.sh` / `update-snap-dist.sh` / `release-publish.sh` 的探针都是
  `-r 0-0` / `-r 0-1023`。416 需带 `Content-Range: bytes */<size>`。
- **Range 语义（DEV-124，RFC 9110）**：`last<first`（如 `bytes=50-10`）属语法非法
  ——忽略整个 Range 头回 200 全量；416 只留给语法正确但不可满足的区间（起点越界/
  后缀 0）。多区间/语法坏同样降级 200 全量。
- **ETag/If-Range（DEV-124）**：每响应带强形式 ETag（size+mtime 复合，覆写换代必变
  ——弱验证口径，不发 Last-Modified）；If-Range 按强比较：不匹配（含弱标签/日期
  形态）则忽略 Range 回 200 全量，增量续传不拼接已换代的文件。
- **访问日志限流（DEV-124）**：每请求一行 stderr 在进程内过 60 行/30s 滑动窗
  （与 unit 的 journald 侧 LogRateLimit 同刻度），窗口恢复放行时补报被丢行数；
  ERR 行（`_guard` 直写）不走闸、预算独立。
- 仅根层普通文件：无目录列表、无子目录、无遍历（realpath 限制在 ROOT 内）。
- 线程模型：`ThreadingMixIn`（ECS 是 Python 3.6.8，没有 3.7+ 的
  `ThreadingHTTPServer` 类——升级 Python 前别改 import）。
- 本机自测：`python3 deploy/ecs-cc-apk/serve.py <port> <root>`（root 指向夹具目录）；
  单测 `python3 deploy/ecs-cc-apk/test_serve.py`（本地探针，无 CI 引用——同
  scripts/test-release-supply.sh 惯例）。
