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
import os
import socket
import shutil
import sys
import traceback
from http.server import HTTPServer, BaseHTTPRequestHandler
from socketserver import ThreadingMixIn
from urllib.parse import unquote

ROOT = "/opt/cc-apk"
PORT = 8888
CHUNK = 65536
TYPES = {".json": "application/json"}


class ThreadedHTTPServer(ThreadingMixIn, HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"   # 恒发准确 Content-Length，keep-alive 交给客户端
    server_version = "ccapk/2"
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
    # 200 全量）；语法对但不可满足（起点越界/后缀 0/end<start）→ "bad"（416）----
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
            return "bad"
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

    def _serve(self):
        fp = self._resolve()
        if fp is None:
            self._send(404, [("Content-Type", "text/plain"), ("Accept-Ranges", "bytes")], b"not found\n")
            return
        size = os.path.getsize(fp)
        rng = self._range(size)
        common = [("Content-Type", self._ctype(fp)), ("Accept-Ranges", "bytes")]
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
