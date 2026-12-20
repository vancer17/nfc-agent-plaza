"""仅供签发端在完成同主体核实后执行。输入设备导出的公开证书摘要及归属摘要。"""

import json
import os
import re
import tempfile
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from plaza_mqtt import enroll

from .config import DOMAIN, digest, now


def issue(key: Path, a: str, b: str, output: Path) -> None:
    """签名绑定精确的一对节点，私钥始终留在发放端。

    :param key: 受控发证机上的 M1 issuer.key。
    :param a: 核准的第一个节点导出值。
    :param b: 核准的第二个节点导出值。
    :param output: 分发给两端的同一份签名清单。
    """
    if (
        not all(re.fullmatch("[a-f0-9]{64}/[a-f0-9]{64}", value) for value in (a, b))
        or a[:64] == b[:64]
    ):
        raise ValueError("请核对两个安装实例")
    if (
        key.is_symlink()
        or key.stat().st_mode & 0o077
        or key.stat().st_uid != os.getuid()
    ):
        raise PermissionError("需要私有发证密钥")
    signer = Ed25519PrivateKey.from_private_bytes(key.read_bytes()[:32])
    payload = json.dumps(
        {"serial": now(), "members": {digest(a): b[:64], digest(b): a[:64]}},
        sort_keys=True,
    ).encode()
    with tempfile.NamedTemporaryFile(dir=output.parent, delete=False) as file:
        file.write(signer.sign(DOMAIN + payload) + payload)
    os.replace(file.name, output)


def publish(issuer: Path, output: Path) -> None:
    """定时生成并原子发布一份 M1 状态快照。发放失败保留上一份有效文件。

    :param issuer: 受控运维主机的签发目录。
    :param output: 运维分发通道监视的独立输出文件，必须在发证目录之外。
    """
    if output.resolve().is_relative_to(issuer.resolve()) or output.is_symlink():
        raise ValueError("分发文件需独立于签发目录")
    with tempfile.TemporaryDirectory(dir=output.parent) as folder:
        target = Path(folder) / "status.bin"
        if enroll(["status", str(issuer), str(target)]) != 0:
            raise ValueError("生成身份快照失败")
        os.replace(target, output)
        directory = os.open(output.parent, os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
