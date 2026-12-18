"""M2 邀请链接与二维码的边界回归。仅使用合成封装，真实身份验签由配对测试覆盖。"""

import secrets
import tempfile
import unittest
from pathlib import Path

import segno
from PIL import Image

from plaza_mqtt import (
    invitation_link,
    parse_invitation,
    read_invitation,
    write_invitation,
)


class InvitationTests(unittest.TestCase):
    """验证两种离线载体的往返、保密和不可信输入处理。"""

    def setUp(self) -> None:
        """为每个用例创建私有临时目录和与实际邀请长度相近的签名串。"""
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        self.token = ".".join(secrets.token_urlsafe(n) for n in (32, 1000, 64))

    def test_round_trip(self) -> None:
        """两种格式应原样返回同一个 JWS，且导出文件不可被其他用户读取。"""
        self.assertEqual(parse_invitation(invitation_link(self.token)), self.token)
        for suffix in (".link", ".png"):
            path = self.root / ("invite" + suffix)
            write_invitation(path, self.token)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(read_invitation(path), self.token)
            with self.assertRaises(FileExistsError):
                write_invitation(path, "e30.e30.YQ")
            path.chmod(0o644)
            with self.assertRaises(PermissionError):
                read_invitation(path)

    def test_capacity(self) -> None:
        """最大长度的链接可由独立解码器回读，超限时拒绝创建文件。"""
        token = "e30." + "x" * 2892 + ".YWI"
        path = self.root / "long.png"
        write_invitation(path, token)
        self.assertEqual(read_invitation(path), token)
        with self.assertRaises(ValueError):
            write_invitation(self.root / "oversize.png", token + "a")
        self.assertFalse((self.root / "oversize.png").exists())

    def test_strict_fragment(self) -> None:
        """错主机、查询串、外部链接、转义、空段和多余字符均不能成为邀请。"""
        link = invitation_link(self.token)
        for invalid in (
            "https://example.org/#" + self.token,
            link.replace("pair", "pair@other"),
            link.replace("v1", "v2", 1),
            link.replace("#", "?key="),
            link.replace("#", "?query#"),
            link.replace(".", "%2e", 1),
            link.replace(".", "..", 1),
            link + "#extra",
            link + "\r\n",
            link + "=",
            link + "你",
        ):
            with self.assertRaises(ValueError) as error:
                parse_invitation(invalid)
            self.assertNotIn(self.token, str(error.exception))

    def test_invalid_image(self) -> None:
        """拒绝错误格式、截断图、无二维码、超尺寸帧和超大文件。"""
        path = self.root / "invalid.png"
        path.touch(mode=0o600)
        for data in (b"\x89PNG\r\n\x1a\n", b"\xff", b"x" * (2 * 1024 * 1024 + 1)):
            path.write_bytes(data)
            with self.assertRaises(ValueError):
                read_invitation(path)
        for size in ((128, 128), (4097, 8), (2049, 2049)):
            Image.new("1", size).save(path)
            with self.assertRaises(ValueError):
                read_invitation(path)

    def test_ambiguous_and_external_codes(self) -> None:
        """拒绝两张不同二维码同图、含多帧的 PNG 和外部网址二维码。"""
        path = self.root / "codes.png"
        path.touch(mode=0o600)
        one = self.root / "one.png"
        two = self.root / "two.png"
        write_invitation(one, "e30.e30.YQ")
        write_invitation(two, "e30.e30.Yg")
        with Image.open(one) as left, Image.open(two) as right:
            combined = Image.new("L", (left.width + right.width, left.height), "white")
            combined.paste(left, (0, 0))
            combined.paste(right, (left.width, 0))
            combined.save(path)
            with self.assertRaises(ValueError):
                read_invitation(path)
            left.convert("L").save(
                path, save_all=True, append_images=[right.convert("L")]
            )
            with self.assertRaises(ValueError):
                read_invitation(path)
        segno.make_qr("https://example.org/#" + self.token).save(str(path), scale=4)
        with self.assertRaises(ValueError):
            read_invitation(path)
