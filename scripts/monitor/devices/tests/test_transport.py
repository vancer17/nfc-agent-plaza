"""只在本机回环验证标准取流不跟随设备重定向，交错视频不按控制文本误判。"""

import io
import socket
import unittest
from concurrent.futures import ThreadPoolExecutor

import av

from scripts.monitor.devices import media, transport


class TransportTests(unittest.TestCase):
    """模拟不应被访问的第二个 RTSP 端口，不依赖真实局域网。"""

    def test_reject_location(self) -> None:
        """向真实解复用器提供设备重定向，确认没有连接第二个端口。"""
        with socket.socket() as server, socket.socket() as other, ThreadPoolExecutor(1) as pool:
            for listener in (server, other):
                listener.bind(("127.0.0.1", 0))
                listener.listen(1)
                listener.settimeout(2)

            def redirect() -> None:
                """只对第一个请求返回跨端口地址。"""
                conn, _ = server.accept()
                with conn:
                    conn.settimeout(2)
                    self.assertTrue(conn.recv(4096).startswith(b"OPTIONS "))
                    conn.sendall((
                        "RTSP/1.0 302 Found\r\nCSeq: 1\r\n"
                        f"Location: rtsp://127.0.0.1:{other.getsockname()[1]}/other\r\n\r\n"
                    ).encode())

            response = pool.submit(redirect)
            with self.assertRaises(av.FFmpegError):
                with media._open(f"rtsp://127.0.0.1:{server.getsockname()[1]}/main"):
                    self.fail("意外接受重定向")
            response.result()
            other.settimeout(0.2)
            with self.assertRaises(TimeoutError):
                other.accept()

    def test_interleaved(self) -> None:
        """二进制媒体内容原样保留，异常控制包直接终止。"""
        data = b"RTSP/1.0 302 Found\r\n"
        body = b"$\x01" + len(data).to_bytes(2, "big") + data
        stream = io.BytesIO(body + b"RTSP/1.0 200 OK\r\nContent-Length: 3\r\n\r\nabc")
        self.assertEqual(transport._unit(stream), (b"", body))
        self.assertEqual(transport._unit(stream)[1], b"abc")
        with self.assertRaises(ValueError):
            transport._unit(io.BytesIO(b"RTSP/1.0 200 OK\r\nContent-Length: 10000000\r\n\r\n"))
