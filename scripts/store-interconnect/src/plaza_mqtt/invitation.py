"""门店互联 M2 的离线邀请载体。仅处理链接与单帧 PNG，签名、时效和信任校验由配对流程执行。"""

import re
from io import BytesIO
from pathlib import Path

import segno
import zxingcpp
from PIL import Image

from .credentials import read_file, write_file

_PREFIX = "plaza://pair/v1#"
_COMPACT = re.compile(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")
# 与单张标准二维码的字节容量保持余量，导入链接和二维码共用边界。
_MAX_TOKEN = 2900
_PNG = b"\x89PNG\r\n\x1a\n"


def invitation_link(token: str) -> str:
    """把签名串置于固定私有链接的片段，不接受可选域名或查询参数。

    :param token: 由邀请端签出的紧凑 JWS 字符串。
    :return: 可经独立可信渠道分享的完整邀请。
    """
    if (
        not isinstance(token, str)
        or len(token) > _MAX_TOKEN
        or not _COMPACT.fullmatch(token)
    ):
        raise ValueError("邀请签名串格式或长度错误")
    return _PREFIX + token


def parse_invitation(link: str) -> str:
    """原样匹配，拒绝外部网址、转义、额外片段和空白变体。

    :param link: 读取或粘贴的完整邀请链接。
    :return: 仍需验签的紧凑 JWS。
    """
    if (
        not isinstance(link, str)
        or not link.startswith(_PREFIX)
        or len(link) > len(_PREFIX) + _MAX_TOKEN
    ):
        raise ValueError("不支持的邀请链接")
    token = link[len(_PREFIX) :]
    invitation_link(token)
    return token


def invitation_png(token: str) -> bytes:
    """在内存中生成单码 PNG，工作台不落地保存一次性邀请。

    :param token: 本机签出的邀请。
    """
    data = invitation_link(token).encode("ascii")
    buffer = BytesIO()
    try:
        code = segno.make_qr(data, mode="byte", error="m")
    except segno.DataOverflowError:
        code = segno.make_qr(data, mode="byte", error="l")
    code.save(buffer, kind="png", scale=6, border=4)
    return buffer.getvalue()


def write_invitation(path: Path, token: str) -> None:
    """仅在本地原子创建私有邀请文件，已有不同内容时拒绝覆盖。

    :param path: 新建的 .link 纯文本文件或 .png 二维码。
    :param token: 已签名的邀请字符串。
    """
    data = invitation_link(token).encode("ascii")
    if path.suffix == ".png":
        data = invitation_png(token)
    elif path.suffix != ".link":
        raise ValueError("邀请文件需使用 .link 或 .png 扩展名")
    write_file(path, data)


def _decode_png(data: bytes) -> bytes:
    """限定解码资源，只接受一张图中的唯一二维码，禁止选择多码中的第一张。

    :param data: 大小受限的 PNG 文件内容。
    :return: 解码器返回的原始字节，避免文本编码推断与自动转义。
    """
    try:
        with Image.open(BytesIO(data), formats=["PNG"]) as image:
            if (
                max(image.size) > 4096
                or image.width * image.height > 4_194_304
                or getattr(image, "n_frames", 1) != 1
            ):
                raise ValueError("需要尺寸受限的单帧 PNG")
            # 在白底上合成透明区域，避免解出不可见的像素内容。
            rgba = image.convert("RGBA")
            page = Image.new("RGB", rgba.size, "white")
            page.paste(rgba, mask=rgba.getchannel("A"))
            codes = zxingcpp.read_barcodes(
                page.convert("L"),
                formats=zxingcpp.BarcodeFormats(zxingcpp.BarcodeFormat.QRCode),
            )
    except (
        OSError,
        SyntaxError,
        ValueError,
        Image.DecompressionBombError,
        RuntimeError,
    ):
        raise ValueError("邀请 PNG 格式或尺寸错误") from None
    if len(codes) != 1:
        raise ValueError("邀请图片必须包含且仅包含一个可识别的二维码")
    return codes[0].bytes


def read_invitation(path: Path) -> str:
    """读取私有文件，按内容识别 PNG 或严格 ASCII 链接，不访问网络。

    :param path: 当前用户持有的邀请文件。
    :return: 交给后续身份和时效校验的原始签名串。
    """
    data = read_file(path, private=True, limit=2 * 1024 * 1024)
    if data.startswith(_PNG):
        data = _decode_png(data)
    if len(data) > len(_PREFIX) + _MAX_TOKEN or not data.isascii():
        raise ValueError("邀请内容格式错误")
    return parse_invitation(data.decode("ascii"))
