"""只读收件实验的边界测试，所有收发信息均为模拟值，不使用网络或实际邮箱。"""

import threading
import unittest
from unittest.mock import MagicMock, patch

from interconnect import Account, Provider, Receiver

_QQ = Account(Provider.QQ, "a@qq.com", "localtest1")
_NET = Account(Provider.NETEASE, "b@163.com", "localtest2")
_HEADER = b'From: a@qq.com\r\nTo: b@163.com\r\nContent-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary=test\r\n\r\n'
_FIELD = b"BODY[HEADER.FIELDS (FROM TO CC BCC CONTENT-TYPE)]"


class ReceiverTests(unittest.TestCase):
    """校验初始序号、稀疏 UID、投递过滤与停止条件。"""

    @patch("interconnect.receive.IMAPClient")
    def test_sparse_uid_and_filter(self, factory: MagicMock) -> None:
        """历史邮件只读 UID，跳过其他来信和超长消息，仅取目标原文。

        :param factory: 隔离的 IMAP 模拟连接。
        """
        client = factory.return_value.__enter__.return_value
        client.has_capability.side_effect = {"ID"}.__contains__
        client.select_folder.side_effect = [
            {b"UIDVALIDITY": 91, b"EXISTS": 1},
            {b"UIDVALIDITY": 91, b"EXISTS": 5},
        ]
        client.fetch.side_effect = [
            {1: {b"UID": 300}},
            {1: {b"UID": 300}},
            {
                2: {
                    b"UID": 700,
                    b"RFC822.SIZE": 113,
                    _FIELD: _HEADER.replace(b"a@qq", b"x@qq"),
                }
            },
            {3: {b"UID": 900, b"RFC822.SIZE": 132000, _FIELD: _HEADER}},
            {
                4: {
                    b"UID": 1100,
                    b"RFC822.SIZE": 140,
                    _FIELD: b"Cc: x@qq.com\r\n" + _HEADER,
                }
            },
            {5: {b"UID": 3300, b"RFC822.SIZE": len(_HEADER), _FIELD: _HEADER}},
            {3300: {b"SEQ": 5, b"BODY[]": _HEADER}},
        ]
        ready = threading.Event()
        stop = MagicMock(spec=threading.Event)
        stop.is_set.return_value = False
        stop.wait.side_effect = [False, True]
        delivered: list[bytes] = []
        Receiver(_NET, _QQ).read(delivered.append, ready, stop)
        self.assertTrue(ready.is_set())
        self.assertEqual(delivered, [_HEADER])
        self.assertTrue(
            all(call.kwargs["readonly"] for call in client.select_folder.call_args_list)
        )
        self.assertEqual(client.fetch.call_args_list[0].args, ([1], ["UID"]))
        self.assertEqual(
            [
                call.args[0]
                for call in client.fetch.call_args_list
                if "BODY.PEEK[]" in call.args[1]
            ],
            [[3300]],
        )
        client.id_.assert_called_once()
        client.idle.assert_not_called()

    @patch("interconnect.receive.IMAPClient")
    def test_watermark_invalidated(self, factory: MagicMock) -> None:
        """IDLE 返回后必须退出等待，再检查水位是否因并发删除或过量来信失效。

        :param factory: 只允许基线查询的模拟连接。
        """
        for total in (0, 2, 22):
            with self.subTest(total=total):
                client = MagicMock()
                client.has_capability.side_effect = {"ID", "IDLE"}.__contains__
                factory.return_value.__enter__.return_value = client
                client.select_folder.side_effect = [
                    {b"UIDVALIDITY": 91, b"EXISTS": 1},
                    {b"UIDVALIDITY": 91, b"EXISTS": total},
                ]
                client.fetch.side_effect = [{1: {b"UID": 10}}, {1: {b"UID": 25}}]
                client.idle_check.return_value = [(total, b"EXISTS")]
                with self.assertRaises(ValueError):
                    Receiver(_NET, _QQ).read(
                        MagicMock(), threading.Event(), threading.Event()
                    )
                client.idle_done.assert_called_once()
                self.assertLessEqual(client.idle_check.call_args.kwargs["timeout"], 1)
                self.assertTrue(
                    all(call.args[1] == ["UID"] for call in client.fetch.call_args_list)
                )

    @patch("interconnect.receive.IMAPClient")
    def test_raw_mismatch(self, factory: MagicMock) -> None:
        """读取正文后重新验证接收方，拒绝与先前头部不符的原文。

        :param factory: 返回替换原文的模拟连接。
        """
        client = factory.return_value.__enter__.return_value
        client.has_capability.side_effect = {"ID"}.__contains__
        client.select_folder.side_effect = [
            {b"UIDVALIDITY": 91, b"EXISTS": 0},
            {b"UIDVALIDITY": 91, b"EXISTS": 1},
        ]
        client.fetch.side_effect = [
            {1: {b"UID": 11, b"RFC822.SIZE": 110, _FIELD: _HEADER}},
            {11: {b"SEQ": 1, b"BODY[]": _HEADER.replace(b"b@163", b"x@163")}},
        ]
        stop = MagicMock(spec=threading.Event)
        stop.is_set.return_value = False
        stop.wait.return_value = False
        deliver = MagicMock()
        with self.assertRaises(ValueError):
            Receiver(_NET, _QQ).read(deliver, threading.Event(), stop)
        deliver.assert_not_called()

    @patch("interconnect.receive.IMAPClient")
    def test_chatmail_hidden_recipients(self, factory: MagicMock) -> None:
        """仅接受官方空组与 PGP 类型，不能用自定义组混入第三方来信。

        :param factory: QQ 端模拟无 IDLE，与服务商品牌无关。
        """
        raw = _HEADER.replace(b"From: a@qq.com", b"From: b@163.com").replace(
            b"To: b@163.com", b'To: "hidden-recipients": ;'
        )
        bad = (
            raw.replace(b"hidden-recipients", b"unrelated"),
            raw.replace(b": ;", b": a@qq.com;"),
            raw.replace(b": ;", b": ;, a@qq.com"),
            raw.replace(b"application/pgp-encrypted", b"text/plain"),
            raw.replace(b"b@163.com", b"x@163.com"),
            b"To: a@qq.com\r\n" + raw,
            b"Bcc: a@qq.com\r\n" + raw,
        )
        heads = (*bad, raw)
        client = factory.return_value.__enter__.return_value
        client.has_capability.return_value = False
        client.select_folder.side_effect = [
            {b"EXISTS": 0, b"UIDVALIDITY": 9},
            {b"EXISTS": len(heads), b"UIDVALIDITY": 9},
        ]
        client.fetch.side_effect = [
            {seq: {b"UID": seq * 1000, b"RFC822.SIZE": len(value), _FIELD: value}}
            for seq, value in enumerate(heads, 1)
        ] + [{1000 * len(heads): {b"SEQ": len(heads), b"BODY[]": raw}}]
        stop = MagicMock(spec=threading.Event)
        stop.is_set.return_value = False
        stop.wait.side_effect = [False, True]
        rows: list[bytes] = []
        Receiver(_QQ, _NET).read(rows.append, threading.Event(), stop)
        self.assertEqual(rows, [raw])
        self.assertEqual(client.fetch.call_count, len(heads) + 1)
        self.assertEqual(
            client.fetch.call_args.args, ([1000 * len(heads)], ["UID", "BODY.PEEK[]"])
        )
        client.idle.assert_not_called()

    @patch("interconnect.receive.IMAPClient")
    def test_cancel_before_connect(self, factory: MagicMock) -> None:
        """启动前取消不得触发登录，也不得宣告基线就绪。

        :param factory: 用于确认没有发生外部请求。
        """
        ready, stop = threading.Event(), threading.Event()
        stop.set()
        Receiver(_NET, _QQ).read(MagicMock(), ready, stop)
        factory.assert_not_called()
        self.assertFalse(ready.is_set())

    @patch("interconnect.receive.IMAPClient")
    def test_uidvalidity_change(self, factory: MagicMock) -> None:
        """UIDVALIDITY 发生变化立即停止，防止另一收件箱沿用原水位。

        :param factory: 模拟服务器在等待后替换收件箱。
        """
        client = factory.return_value.__enter__.return_value
        client.has_capability.return_value = True
        client.idle_check.return_value = [(1, b"EXISTS")]
        client.select_folder.side_effect = [
            {b"EXISTS": 0, b"UIDVALIDITY": 10},
            {b"EXISTS": 1, b"UIDVALIDITY": 11},
        ]
        with self.assertRaises(ValueError):
            Receiver(_NET, _QQ).read(MagicMock(), threading.Event(), threading.Event())
        client.idle_done.assert_called_once()
        client.fetch.assert_not_called()

    @patch("interconnect.receive.IMAPClient")
    def test_resume_from_committed_sequence(self, factory: MagicMock) -> None:
        """连接重置时从已交付序号恢复，补收漏掉的消息并限制重连次数。

        :param factory: 模拟第一次读取第二封时断线，重连后再次断线。
        """
        client = factory.return_value.__enter__.return_value
        client.has_capability.return_value = False
        client.select_folder.side_effect = [
            {b"EXISTS": count, b"UIDVALIDITY": 20} for count in (0, 2, 2, 2)
        ]
        client.fetch.side_effect = [
            {1: {b"UID": 55, b"RFC822.SIZE": len(_HEADER), _FIELD: _HEADER}},
            {55: {b"SEQ": 1, b"BODY[]": _HEADER}},
            ConnectionResetError(),
            {1: {b"UID": 55}},
            {2: {b"UID": 90, b"RFC822.SIZE": len(_HEADER), _FIELD: _HEADER}},
            {90: {b"SEQ": 2, b"BODY[]": _HEADER + b"new"}},
            ConnectionResetError(),
        ]
        stop = MagicMock(spec=threading.Event)
        stop.is_set.return_value = stop.wait.return_value = False
        receiver = Receiver(_NET, _QQ)
        rows: list[bytes] = []
        with self.assertRaises(ConnectionResetError):
            receiver.read(rows.append, threading.Event(), stop)
        self.assertEqual(rows, [_HEADER, _HEADER + b"new"])
        self.assertEqual(receiver.reconnects, 1)
        self.assertEqual(client.login.call_count, 2)

    @patch("interconnect.receive.IMAPClient")
    def test_no_retry_on_local_write_error(self, factory: MagicMock) -> None:
        """本地 APPEND 缺少确认时停止，避免重复交付。

        :param factory: 模拟收到正确加密信封。
        """
        client = factory.return_value.__enter__.return_value
        client.has_capability.return_value = False
        client.select_folder.side_effect = [
            {b"EXISTS": count, b"UIDVALIDITY": 20} for count in (0, 1)
        ]
        client.fetch.side_effect = [
            {1: {b"UID": 55, b"RFC822.SIZE": len(_HEADER), _FIELD: _HEADER}},
            {55: {b"SEQ": 1, b"BODY[]": _HEADER}},
        ]
        stop = MagicMock(spec=threading.Event)
        stop.is_set.return_value = stop.wait.return_value = False
        deliver = MagicMock(side_effect=TimeoutError())
        with self.assertRaises(TimeoutError):
            Receiver(_NET, _QQ).read(deliver, threading.Event(), stop)
        client.login.assert_called_once()
        deliver.assert_called_once_with(_HEADER)
