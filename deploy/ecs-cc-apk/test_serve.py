#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# serve.py 单测（DEV-124 四件套）：件1 Range RFC 语义（end<start 语法非法→忽略头 200
# 全量，对照 416 只留不可满足态）；件2 ETag＋If-Range 三态（命中 206/不命中 200 全量/
# 无头照常）；件3 206 契约（探针 -r 0-0、④闸 -r 0-4095 的 >4095B 截断态）；件4 stderr
# 访问日志限流（60 行/30s 滑动窗＋补报行）。
# 口径：本地探针（同 scripts/test-release-supply.sh 惯例，无 CI 引用）；stdlib-only，
# Python 3.6+ 兼容（ECS 3.6.8——不用 3.7+ 语法）。
# 跑法：python3 deploy/ecs-cc-apk/test_serve.py
import http.client
import importlib.util
import io
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))


def _load_serve():
    spec = importlib.util.spec_from_file_location("ccapk_serve", os.path.join(HERE, "serve.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


serve = _load_serve()

SMALL = b"0123456789" * 10        # 100B
SMALL2 = b"abcdefghij" * 10      # 100B（同尺寸异内容——ETag 的 mtime 腿用）
BIG = bytes(range(256)) * 32     # 8192B（>4095B 截断态）


class FakeClock(object):
    def __init__(self):
        self.t = 1000.0

    def now(self):
        return self.t

    def advance(self, dt):
        self.t += dt


class ServeCase(unittest.TestCase):
    """起真 serve.py（进程内 ThreadedHTTPServer，随机端口）打真 HTTP。"""

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="ccapk-test-")
        self.addCleanup(shutil.rmtree, self.root, True)
        for name, blob in (("small.txt", SMALL), ("small2.bin", None),
                           ("big.bin", BIG), ("latest-test.json", b'{"version":"0.7.0-test.70"}')):
            with open(os.path.join(self.root, name), "wb") as f:
                f.write(blob if blob is not None else SMALL2)
        serve.ROOT = self.root
        # 件4 改造前置隔离：每测换新限流器（近无限），免跨测吃预算/刷输出；
        # 修前源码没有限流器时跳过（访问日志直写 stderr，行为不受影响）
        lim = getattr(serve, "_AccessLogLimiter", None)
        if lim is not None:
            serve._access_log = lim(10 ** 9, 30.0)
        self._real_stderr = sys.stderr
        sys.stderr = io.StringIO()
        self.addCleanup(self._restore_stderr)
        self.httpd = serve.ThreadedHTTPServer(("127.0.0.1", 0), serve.Handler)
        self.addCleanup(self.httpd.server_close)
        t = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        t.start()

    def _restore_stderr(self):
        sys.stderr = self._real_stderr

    def _install_limit(self, burst, window, timefn=time.time):
        lim = serve._AccessLogLimiter(burst, window, timefn)
        serve._access_log = lim
        return lim

    def _err_lines(self):
        sys.stderr.seek(0)
        return [l for l in sys.stderr.read().splitlines() if l.strip()]

    def _req(self, path, method="GET", headers=None):
        h = {"Connection": "close"}
        h.update(headers or {})
        c = http.client.HTTPConnection("127.0.0.1", self.httpd.server_address[1], timeout=10)
        try:
            c.request(method, path, headers=h)
            r = c.getresponse()
            body = r.read()
            hdrs = dict((k.lower(), v) for k, v in r.getheaders())
            return r.status, hdrs, body
        finally:
            c.close()


# ---------- 件1：Range RFC 语义（end<start 语法非法 → 忽略头 200 全量）----------

class TestRangeSemantics(ServeCase):
    def test_end_lt_start_ignored_200_full(self):
        st, h, b = self._req("/small.txt", headers={"Range": "bytes=50-10"})
        self.assertEqual(st, 200)
        self.assertEqual(b, SMALL)
        self.assertNotIn("content-range", h)
        self.assertEqual(h["content-length"], str(len(SMALL)))

    def test_end_lt_start_negative_last_200_full(self):
        st, h, b = self._req("/small.txt", headers={"Range": "bytes=0--5"})
        self.assertEqual(st, 200)
        self.assertEqual(b, SMALL)

    def test_start_out_of_bounds_416(self):
        st, h, b = self._req("/small.txt", headers={"Range": "bytes=999999-"})
        self.assertEqual(st, 416)
        self.assertEqual(h["content-range"], "bytes */%d" % len(SMALL))

    def test_suffix_zero_416(self):
        st, h, b = self._req("/small.txt", headers={"Range": "bytes=-0"})
        self.assertEqual(st, 416)

    def test_suffix_ok_206(self):
        st, h, b = self._req("/small.txt", headers={"Range": "bytes=-30"})
        self.assertEqual(st, 206)
        self.assertEqual(b, SMALL[-30:])
        self.assertEqual(h["content-range"], "bytes 70-99/%d" % len(SMALL))

    def test_basic_range_206(self):
        st, h, b = self._req("/small.txt", headers={"Range": "bytes=0-9"})
        self.assertEqual(st, 206)
        self.assertEqual(b, SMALL[:10])
        self.assertEqual(h["content-range"], "bytes 0-9/%d" % len(SMALL))

    def test_multi_range_ignored_200(self):
        st, h, b = self._req("/small.txt", headers={"Range": "bytes=0-9,20-29"})
        self.assertEqual(st, 200)
        self.assertEqual(b, SMALL)

    def test_broken_syntax_ignored_200(self):
        st, h, b = self._req("/small.txt", headers={"Range": "bytes=abc"})
        self.assertEqual(st, 200)
        self.assertEqual(b, SMALL)

    def test_no_range_200(self):
        st, h, b = self._req("/small.txt")
        self.assertEqual(st, 200)
        self.assertEqual(h["accept-ranges"], "bytes")


# ---------- 件2：ETag＋If-Range 三态 ----------

class TestEtagIfRange(ServeCase):
    def test_etag_emitted_strong_form(self):
        st, h, b = self._req("/small.txt")
        self.assertEqual(st, 200)
        self.assertIn("etag", h)
        self.assertTrue(h["etag"].startswith('"') and h["etag"].endswith('"'),
                        "强形式应带双引号：%r" % h["etag"])
        self.assertFalse(h["etag"].startswith("W/"))

    def test_etag_stable_across_requests(self):
        _, h1, _ = self._req("/small.txt")
        _, h2, _ = self._req("/small.txt")
        self.assertEqual(h1["etag"], h2["etag"])

    def test_etag_changes_on_rewrite(self):
        _, h1, _ = self._req("/small.txt")
        p = os.path.join(self.root, "small.txt")
        st0 = os.stat(p)
        with open(p, "wb") as f:            # 同尺寸异内容：逼 ETag 的 mtime 腿起作用
            f.write(SMALL2)
        os.utime(p, (st0.st_atime + 20, st0.st_mtime + 20))
        _, h2, _ = self._req("/small.txt")
        self.assertNotEqual(h1["etag"], h2["etag"])

    def test_if_range_hit_206(self):
        _, h0, _ = self._req("/small.txt")
        st, h, b = self._req("/small.txt", headers={
            "Range": "bytes=10-19", "If-Range": h0["etag"]})
        self.assertEqual(st, 206)
        self.assertEqual(b, SMALL[10:20])
        self.assertEqual(h["content-range"], "bytes 10-19/%d" % len(SMALL))

    def test_if_range_miss_200_full(self):
        st, h, b = self._req("/small.txt", headers={
            "Range": "bytes=10-19", "If-Range": '"stale-1"'})
        self.assertEqual(st, 200)
        self.assertEqual(b, SMALL)
        self.assertNotIn("content-range", h)
        self.assertEqual(h["content-length"], str(len(SMALL)))

    def test_if_range_absent_206(self):
        st, h, b = self._req("/small.txt", headers={"Range": "bytes=10-19"})
        self.assertEqual(st, 206)
        self.assertEqual(b, SMALL[10:20])

    def test_if_range_weak_tag_never_matches(self):
        _, h0, _ = self._req("/small.txt")
        weak = "W/" + h0["etag"]            # 客户端违规发弱标签：强比较恒不匹配
        st, h, b = self._req("/small.txt", headers={
            "Range": "bytes=10-19", "If-Range": weak})
        self.assertEqual(st, 200)
        self.assertEqual(b, SMALL)

    def test_if_range_http_date_no_match_200(self):
        st, h, b = self._req("/small.txt", headers={
            "Range": "bytes=10-19",
            "If-Range": "Wed, 21 Oct 2015 07:28:00 GMT"})
        self.assertEqual(st, 200)
        self.assertEqual(b, SMALL)

    def test_if_range_miss_shadows_unsatisfiable_range(self):
        # RFC 9110 §13.1.5/§14.2：Range 在 If-Range 之后评估——验证不过则整个 Range
        # 头被忽略（含不可满足区间），不进 416
        st, h, b = self._req("/small.txt", headers={
            "Range": "bytes=999999-", "If-Range": '"stale-1"'})
        self.assertEqual(st, 200)
        self.assertEqual(b, SMALL)

    def test_head_if_range_miss_full_length(self):
        st, h, b = self._req("/small.txt", method="HEAD", headers={
            "Range": "bytes=0-9", "If-Range": '"stale-1"'})
        self.assertEqual(st, 200)
        self.assertEqual(b, b"")
        self.assertEqual(h["content-length"], str(len(SMALL)))


# ---------- 件3：206 契约（探针/④闸）＋ >4095B 截断态 ----------

class TestProbeContract(ServeCase):
    def test_range_0_4095_truncates_big_file(self):
        # ④闸契约（check-release-supply.sh -r 0-4095）：>4095B 文件只带回前 4096B——
        # 大清单在此截断 → JSON 解析红面（fail-closed），探针据此红/绿
        st, h, b = self._req("/big.bin", headers={"Range": "bytes=0-4095"})
        self.assertEqual(st, 206)
        self.assertEqual(len(b), 4096)
        self.assertEqual(b, BIG[:4096])
        self.assertEqual(h["content-range"], "bytes 0-4095/%d" % len(BIG))
        self.assertEqual(h["content-length"], "4096")

    def test_probe_0_0_206(self):
        # 发布/巡检探针契约：curl -r 0-0 期望 206
        st, h, b = self._req("/big.bin", headers={"Range": "bytes=0-0"})
        self.assertEqual(st, 206)
        self.assertEqual(b, BIG[:1])
        self.assertEqual(h["content-range"], "bytes 0-0/%d" % len(BIG))

    def test_open_ended_206(self):
        st, h, b = self._req("/big.bin", headers={"Range": "bytes=8100-"})
        self.assertEqual(st, 206)
        self.assertEqual(b, BIG[8100:])
        self.assertEqual(h["content-range"], "bytes 8100-8191/%d" % len(BIG))

    def test_head_range_headers_only(self):
        st, h, b = self._req("/big.bin", method="HEAD", headers={"Range": "bytes=0-4095"})
        self.assertEqual(st, 206)
        self.assertEqual(b, b"")
        self.assertEqual(h["content-length"], "4096")


# ---------- 件4：stderr 访问日志限流 ----------

class TestAccessLogLimiter(ServeCase):
    def test_burst_boundary_fake_clock(self):
        clk = FakeClock()
        lim = self._install_limit(3, 10, clk.now)
        emits = [lim.note()[0] for _ in range(5)]
        self.assertEqual(emits, [True, True, True, False, False])

    def test_window_recovery_reports_suppressed_fake_clock(self):
        clk = FakeClock()
        lim = self._install_limit(3, 10, clk.now)
        for _ in range(3):
            self.assertEqual(lim.note(), (True, 0))
        self.assertEqual(lim.note(), (False, 0))   # 丢 1
        self.assertEqual(lim.note(), (False, 0))   # 丢 2
        clk.advance(10)                            # 窗口滑出：恢复放行并补报
        self.assertEqual(lim.note(), (True, 2))
        self.assertEqual(lim.note(), (True, 0))

    def test_window_edge_strict_expiry_fake_clock(self):
        clk = FakeClock()
        lim = self._install_limit(1, 10, clk.now)
        self.assertEqual(lim.note()[0], True)
        self.assertEqual(lim.note()[0], False)
        clk.advance(10)                            # 恰好 window：首个时间戳过期
        self.assertEqual(lim.note(), (True, 1))

    def test_threaded_hammer_never_exceeds_burst(self):
        lim = self._install_limit(60, 30)
        emitted = []
        dropped = []

        def hammer():
            for _ in range(50):
                e, d = lim.note()
                (emitted if e else dropped).append(d)

        ts = [threading.Thread(target=hammer) for _ in range(8)]  # 8×50=400 行
        for t in ts:
            t.start()
        for t in ts:
            t.join()
        self.assertEqual(len(emitted) + len(dropped), 400)
        self.assertLessEqual(len(emitted), 60)

    def test_access_log_capped_inprocess(self):
        self._install_limit(10, 30)
        for _ in range(25):
            st, _, _ = self._req("/small.txt")
            self.assertEqual(st, 200)
        lines = self._err_lines()
        self.assertEqual(len(lines), 10)          # 25 请求 → 闸后恰 10 行

    def test_access_log_suppression_note_realtime(self):
        self._install_limit(5, 0.3)
        for _ in range(10):
            self._req("/small.txt")
        self.assertEqual(len(self._err_lines()), 5)   # 窗口内：5 行、无补报
        time.sleep(0.45)                              # 窗口滑出：下一行放行并补报
        self._req("/small.txt")
        lines = self._err_lines()
        self.assertEqual(len(lines), 7)               # 5 + 补报 1 + 新访问行 1
        self.assertTrue(any("suppressed" in l and " 5 " in l for l in lines),
                        "补报行应含被丢行数：%r" % lines)


# ---------- 真链路：子进程跑真 serve.py（main/argv/默认 60/30s 限流全链）----------

class TestSubprocessRealServer(ServeCase):
    def _spawn(self):
        last_err = ""
        for _ in range(3):
            port = 18000 + (os.getpid() + int(time.time() * 1000)) % 2000
            errf = tempfile.NamedTemporaryFile(prefix="ccapk-err-", suffix=".log", delete=False)
            self.addCleanup(os.unlink, errf.name)
            proc = subprocess.Popen(
                [sys.executable, "-u", os.path.join(HERE, "serve.py"), str(port), self.root],
                stdout=subprocess.DEVNULL, stderr=errf)
            for _ in range(50):
                try:
                    c = http.client.HTTPConnection("127.0.0.1", port, timeout=1)
                    c.request("GET", "/small.txt", headers={"Connection": "close"})
                    r = c.getresponse()
                    r.read()
                    c.close()
                    if r.status == 200:
                        return proc, port, errf.name
                except OSError:
                    pass
                if proc.poll() is not None:
                    last_err = open(errf.name).read()
                    break
                time.sleep(0.1)
            else:
                proc.terminate()
                proc.wait(5)
                continue
            proc.terminate()   # 端口被占等起不来：换口重试
            proc.wait(5)
        self.fail("serve.py 子进程三次起不来：%s" % last_err)

    def test_end_to_end_contract_and_log_cap(self):
        proc, port, errpath = self._spawn()
        self.addCleanup(proc.terminate)
        self.addCleanup(proc.wait, 5)

        def req(path, headers=None):
            h = {"Connection": "close"}
            h.update(headers or {})
            c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
            try:
                c.request("GET", path, headers=h)
                r = c.getresponse()
                b = r.read()
                return r.status, dict((k.lower(), v) for k, v in r.getheaders()), b
            finally:
                c.close()

        # 件3：④闸契约（>4095B 截断 206）
        st, h, b = req("/big.bin", {"Range": "bytes=0-4095"})
        self.assertEqual((st, len(b), b == BIG[:4096]), (206, 4096, True))
        # 件1：end<start → 200 全量（真链路）
        st, h, b = req("/small.txt", {"Range": "bytes=50-10"})
        self.assertEqual((st, b), (200, SMALL))
        # 件2：ETag＋If-Range 命中/不命中
        st, h0, _ = req("/small.txt")
        self.assertEqual(st, 200)
        self.assertIn("etag", h0)
        st, h, b = req("/small.txt", {"Range": "bytes=0-9", "If-Range": h0["etag"]})
        self.assertEqual((st, b), (206, SMALL[:10]))
        st, h, b = req("/small.txt", {"Range": "bytes=0-9", "If-Range": '"stale"'})
        self.assertEqual((st, b), (200, SMALL))
        # 件4：默认口径 60 行/30s——150 连发后 stderr 恰 60 行访问日志（窗口未滑出不补报）
        for _ in range(150):
            st, _, _ = req("/small.txt")
            self.assertEqual(st, 200)
        proc.terminate()
        proc.wait(5)
        lines = [l for l in open(errpath).read().splitlines() if l.strip()]
        self.assertTrue(60 <= len(lines) <= 61,
                        "150 请求应恰 60 行访问日志，实得 %d：%r" % (len(lines), lines[:3]))


# ---------- 回归底线：解析面/基础契约（保护重构不动既有行为）----------

class TestRegressions(ServeCase):
    def test_404_unknown(self):
        st, h, b = self._req("/nope.txt")
        self.assertEqual(st, 404)
        self.assertEqual(h["accept-ranges"], "bytes")

    def test_traversal_rejected(self):
        st, _, _ = self._req("/../etc/passwd")
        self.assertEqual(st, 404)
        st, _, _ = self._req("/%2e%2e%2fserve.py")
        self.assertEqual(st, 404)

    def test_root_404(self):
        st, _, _ = self._req("/")
        self.assertEqual(st, 404)

    def test_head_full(self):
        st, h, b = self._req("/small.txt", method="HEAD")
        self.assertEqual((st, b, h["content-length"]), (200, b"", str(len(SMALL))))

    def test_json_ctype(self):
        _, h, _ = self._req("/latest-test.json")
        self.assertEqual(h["content-type"], "application/json")
        _, h, _ = self._req("/small.txt")
        self.assertEqual(h["content-type"], "application/octet-stream")


if __name__ == "__main__":
    unittest.main(verbosity=2)
