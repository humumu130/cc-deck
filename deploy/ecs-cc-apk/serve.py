#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# cc-apk 文件服务（ECS :8888，/opt/cc-apk 根层静态文件）——重建版（DEV-73，2026-11-29）。
# 原正本 /opt/cc-apk/serve.py 于 ~2026-11-06 失踪（ECS 全盘无备份、repo 未入库，删除
# 无日志可考——journal 被 crash-loop 自身的 5 行/2s 日志刷爆真空掉了更早历史），此后
# cc-apk.service 以 Restart=always 每 2s 空转重试 102 万余次。本文件按客户端契约重建，
# 并首次入库存档：repo deploy/ecs-cc-apk/serve.py 为唯一正本，ECS 侧为部署副本——
# 再丢时一条 scp 即复活（恢复命令见同目录 README.md）。
#
# 客户端契约（改动前先核这两处）：
#   - expo-app updates.ts：清单 GET + APK 下载 .part 断点续传（认 206 才续）
#   - 发布/巡检脚本探针：curl -r 0-0 / -r 0-1023 期望 206 或 200（publish-test-apk.sh
#     probe()、update-snap-dist.sh、release-publish.sh）
# 环境：ECS Python 3.6.8 stdlib（无 ThreadingHTTPServer 类——3.7 才有，用
# ThreadingMixIn 组合）；本机自测用法：serve.py [port] [root]（缺省 8888 /opt/cc-apk）。
#
# 2026-12-01（DEV-124，备案池解冻 A1）：Range/条件请求/日志面四件套——① end<start
# 区间按 RFC 9110 §14.1.1 属语法非法，改忽略整个 Range 头回 200 全量（原 416 是规范
# 偏差；416 只留给语法正确但不可满足的区间）；② 新增 ETag＋If-Range 条件请求（强形式
# 标签、size+mtime 复合弱验证——scp 覆写换代必变其一，增量续传不拼接新旧文件）；
# ③ 访问日志（每请求一行 stderr）进程内限流 60 行/30s，对齐 unit 的 journald 侧
# LogRateLimit 口径。单测：同目录 test_serve.py。
import os
import socket
import shutil
import sys
import threading
import time
import traceback
from http.server import HTTPServer, BaseHTTPRequestHandler
from socketserver import ThreadingMixIn
from urllib.parse import unquote

ROOT = "/opt/cc-apk"
PORT = 8888
CHUNK = 65536
TYPES = {".json": "application/json"}

# 访问日志 stderr 限流（DEV-124 件4）：cc-apk.service 的 journald 侧已有
# LogRateLimitIntervalSec=30s / LogRateLimitBurst=60；进程内再过同刻度闸——每请求一行
# 的访问日志在压测/异常刷屏时先被这里掐掉，不再吃 journald 预算（11-06 事故教训：
# 刷屏会真空掉取证历史），ERR 行（诊断主线，_guard 直写不走此闸）预算得以保全。
LOG_WINDOW = 30.0
LOG_BURST = 60


class _AccessLogLimiter(object):
    """滑动窗令牌闸：window 秒内至多放行 burst 行；被丢行数记账，窗口恢复放行时
    随下一行补报（journald Suppressed 同款语义）。线程安全（每连接一线程）。"""

    def __init__(self, burst=LOG_BURST, window=LOG_WINDOW, timefn=time.time):
        self.burst = burst
        self.window = window
        self._time = timefn
        self._stamps = []
        self._dropped = 0
        self._lock = threading.Lock()

    def note(self):
        """一行日志要来——返回 (是否放行, 自上次放行以来被丢的行数)。"""
        with self._lock:
            now = self._time()
            self._stamps = [t for t in self._stamps if now - t < self.window]
            if len(self._stamps) >= self.burst:
                self._dropped += 1
                return False, 0
            self._stamps.append(now)
            dropped, self._dropped = self._dropped, 0
            return True, dropped


_access_log = _AccessLogLimiter()


class ThreadedHTTPServer(ThreadingMixIn, HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"   # 恒发准确 Content-Length，keep-alive 交给客户端
    server_version = "ccapk/3"      # DEV-124 起：Range 语义对齐 RFC＋ETag/If-Range＋日志限流
    timeout = 120                   # 空闲 keep-alive 连接 120s 掐断，防线程积压

    # ---- 路径解析：仅根层普通文件（无目录、无列表、无遍历）----
    def _resolve(self):
        path = self.path.split("?", 1)[0].split("#", 1)[0]
        name = unquote(path).lstrip("/")
        if not name or "/" in name or "\\" in name or "\0" in name:
            return None
        fp = os.path.join(ROOT, name)
        rp = os.path.realpath(fp)
        if os.path.dirname(rp) != os.path.realpath(ROOT) or not os.path.isfile(rp):
            return None
        return rp

    # ---- Range 解析：单区间 → (start,end) 闭区间；语法坏 → None（按 RFC 忽略头回
    # 200 全量——含 end<start：RFC 9110 §14.1.1 定性 last<first 为语法非法，416 只留给
    # 语法正确但不可满足的区间）；语法对但不可满足（起点越界/后缀 0）→ "bad"（416）----
    def _range(self, size):
        spec = self.headers.get("Range")
        if not spec or not spec.startswith("bytes="):
            return None
        parts = spec[6:].split(",")
        if len(parts) != 1:          # 多区间不支持，合法降级 200 全量
            return None
        r = parts[0].strip()
        if r.count("-") != 1:
            return None
        first, last = r.split("-", 1)
        try:
            if first == "":          # 后缀式 bytes=-N：末 N 字节
                n = int(last)
                if n <= 0 or size == 0:
                    return "bad"
                return (max(0, size - n), size - 1)
            start = int(first)
            if start < 0 or start >= size:
                return "bad"
            end = size - 1 if last == "" else int(last)
        except ValueError:
            return None              # 非数字=语法坏，忽略头
        if end < start:
            return None              # 语法非法（last<first）→ 忽略头，200 全量（DEV-124）
        return (start, min(end, size - 1))

    def _ctype(self, fp):
        return TYPES.get(os.path.splitext(fp)[1].lower(), "application/octet-stream")

    def _copy(self, fh, start, length):
        fh.seek(start)
        remain = length
        while remain > 0:
            buf = fh.read(min(CHUNK, remain))
            if not buf:
                break
            self.wfile.write(buf)
            remain -= len(buf)

    def _if_range_ok(self, etag):
        """If-Range 验证（RFC 9110 §13.1.5）：无头=放行（Range 正常生效）；实体标签
        按强比较（弱标签 W/"…" 恒不匹配——本服务只发强形式）；HTTP-date 形态不支持
        （未发 Last-Modified，客户端无从取得日期验证子），保守按不匹配 → 200 全量。"""
        ir = self.headers.get("If-Range")
        if ir is None:
            return True
        ir = ir.strip()
        return ir.startswith('"') and ir == etag

    def _serve(self):
        fp = self._resolve()
        if fp is None:
            self._send(404, [("Content-Type", "text/plain"), ("Accept-Ranges", "bytes")], b"not found\n")
            return
        st = os.stat(fp)
        size = st.st_size
        # ETag（DEV-124 件2）：强形式标签、size+mtime 复合弱验证——scp 覆写换代必变
        # 其一，If-Range 换代检测够用；不用内容哈希（MB 级 APK 每请求全量读不划算）。
        etag = '"%d-%d"' % (size, int(st.st_mtime))
        rng = self._range(size)
        # RFC 9110 §13.1.5/§14.2：Range 在 If-Range 之后评估——验证不过则整个 Range
        # 头被忽略（含不可满足区间，不进 416），回 200 全量：增量续传不拼接已换代文件
        if rng is not None and not self._if_range_ok(etag):
            rng = None
        common = [("Content-Type", self._ctype(fp)), ("Accept-Ranges", "bytes"),
                  ("ETag", etag)]
        with open(fp, "rb") as fh:
            if rng == "bad":
                self._send(416, common + [("Content-Range", "bytes */%d" % size)], b"range not satisfiable\n")
            elif rng is None:
                self._send(200, common + [("Content-Length", str(size))])
                if self.command != "HEAD":
                    self._copy(fh, 0, size)
            else:
                s, e = rng
                self._send(206, common + [
                    ("Content-Range", "bytes %d-%d/%d" % (s, e, size)),
                    ("Content-Length", str(e - s + 1))])
                if self.command != "HEAD":
                    self._copy(fh, s, e - s + 1)

    def _send(self, code, headers, body=None):
        self.send_response(code)
        if body is not None:
            headers = list(headers) + [("Content-Length", str(len(body)))]
        for k, v in headers:
            self.send_header(k, v)
        self.end_headers()
        if body is not None and self.command != "HEAD":
            self.wfile.write(body)

    # ---- 访问日志：默认实现每请求一行 stderr；过 _AccessLogLimiter（60 行/30s）防
    # 压测/异常刷屏（ERR 行在 _guard 直写 stderr，不走此闸）----
    def log_message(self, format, *args):
        emit, dropped = _access_log.note()
        if dropped:
            sys.stderr.write("[%s] cc-apk access log: %d lines suppressed (limit %d/%gs)\n"
                             % (self.log_date_time_string(), dropped,
                                _access_log.burst, _access_log.window))
        if emit:
            sys.stderr.write("%s - - [%s] %s\n"
                             % (self.address_string(), self.log_date_time_string(),
                                format % args))

    def do_GET(self):
        self._guard(self._serve)

    def do_HEAD(self):
        self._guard(self._serve)

    def _guard(self, fn):
        # 客户端中途掐断（.part 续传常见）不算错误——静默收线程，不让 traceback 刷 journal
        try:
            fn()
        except (BrokenPipeError, ConnectionResetError, socket.timeout):
            self.close_connection = True
        except Exception:
            # 注意：log_error 不收 exc_info 形参（那是 logging 的接口）——审查 P2 实锤，
            # 传了会在此自抛 TypeError 反产双段 traceback。此处显式打一段即收。
            sys.stderr.write("ERR %s %s\n%s" % (self.address_string(), self.requestline, traceback.format_exc()))
            self.close_connection = True


def main():
    global ROOT, PORT
    if len(sys.argv) > 1:
        PORT = int(sys.argv[1])
    if len(sys.argv) > 2:
        ROOT = sys.argv[2]
    print("cc-apk file server on 0.0.0.0:%d root=%s (pid %d)" % (PORT, ROOT, os.getpid()))
    sys.stdout.flush()
    ThreadedHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
