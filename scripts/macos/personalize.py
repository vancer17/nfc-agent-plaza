"""将两项授权值离线装入未签名的 Apple 安装器。只改预留的 Scripts 文件，应用载荷与签名保持原字节。"""
import argparse
import copy
import gzip
import hashlib
import os
import stat
import struct
import tempfile
import xml.etree.ElementTree as ET
import zlib
from pathlib import Path

HEADER = struct.Struct(">4sHHQQI")
DIGESTS = {1: "sha1", 3: "sha256", 4: "sha512"}
SLOT = b"PLAZA-PRIVATE-CONFIG-V1".ljust(8192, b"\n")
KEYS = (b"ALIBABA_API_KEY", b"B1_BAIDU_MAP_AK")


def credentials(path: Path) -> bytes:
    """严格从属于当前用户的私密文件中选择两项，忽略其余字段，不解释 shell 语法。"""
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_uid != os.getuid() or info.st_size > 65536:
            raise ValueError("凭证须为本人持有、仅本人可读写的普通文件")
        selected: dict[bytes, bytes] = {}
        for line in source.read().splitlines():
            name, _, value = line.partition(b"=")
            if name not in KEYS:
                continue
            if name in selected or not value or not value.isascii() or not all(33 <= c <= 126 for c in value):
                raise ValueError("演示凭证重复、为空或格式错误")
            selected[name] = value
    if selected.keys() != set(KEYS):
        raise ValueError("缺少演示模型或地图凭证")
    raw = b"".join(k + b"=" + selected[k] + b"\n" for k in KEYS)
    if len(raw) >= len(SLOT):
        raise ValueError("演示凭证过长")
    return raw.ljust(len(SLOT), b"\n")


class Package:
    """只接受 pkgbuild 输出的单组件、无安装器签名的标准 XAR，验证目录和各文件的归档摘要。"""

    def __init__(self, blob: bytes):
        """校验来自受信构建的安装器结构。"""
        magic, header, version, length, size, kind = HEADER.unpack_from(blob)
        if (magic, header, version) != (b"xar!", HEADER.size, 1) or kind not in DIGESTS or size > 2**23:
            raise ValueError("安装包格式不支持")
        self.kind = kind
        archive = blob[header:header + length]
        self.heap = blob[header + length:]
        xml = zlib.decompress(archive)
        self.xml = ET.fromstring(xml)
        digest = hashlib.new(DIGESTS[kind], archive).digest()
        if len(xml) != size or not self.heap.startswith(digest) or self.xml.findtext("toc/checksum/offset") != "0":
            raise ValueError("安装包目录摘要错误")
        if self.xml.find("toc/signature") is not None or self.xml.find("toc/x-signature") is not None:
            raise ValueError("请先装配私密配置，再签名")
        self.files = {file.findtext("name"): file.find("data") for file in self.xml.findall("toc/file")}
        if not {"Scripts", "Payload", "Bom", "PackageInfo"}.issubset(self.files):
            raise ValueError("安装器组件不完整")
        for name, data in self.files.items():
            raw = self.read(name)
            for field in data.findall("archived-checksum"):
                if hashlib.new(field.attrib["style"], raw).hexdigest() != field.text.lower():
                    raise ValueError("归档文件内容校验失败")

    def read(self, name: str) -> bytes:
        """读取归档中指定条目，偏移量相对于文件堆起点。"""
        item = self.files[name]
        offset, length = int(item.findtext("offset")), int(item.findtext("length"))
        return self.heap[offset:offset + length]

    def scripts(self) -> bytes:
        """还原 Apple 安装脚本 cpio。"""
        data = self.read("Scripts")
        if self.files["Scripts"].find("encoding").attrib["style"] == "application/x-gzip":
            data = zlib.decompress(data)
        return gzip.decompress(data) if data.startswith(b"\x1f\x8b") else data

    def personalize(self, value: bytes) -> bytes:
        """等长替换 cpio 中的保留文件，重建压缩记录及后续数据的位置。"""
        scripts = self.scripts()
        if scripts.count(SLOT) != 1 or b"demo.config" not in scripts:
            raise ValueError("预留文件缺失或安装包已装配过")
        # 必须保留原始目录的位置与长度，后续校验会独立重读模板和装配结果。
        toc = copy.deepcopy(self.xml)
        script = toc.find("toc/file[name='Scripts']/data")
        old = self.read("Scripts")
        compress = script.find("encoding").attrib["style"] == "application/x-gzip"
        plain = zlib.decompress(old) if compress else old
        fresh = scripts.replace(SLOT, value)
        decoded = gzip.compress(fresh, mtime=0) if plain.startswith(b"\x1f\x8b") else fresh
        encoded = zlib.compress(decoded) if compress else decoded
        start = int(script.findtext("offset"))
        heap = self.heap[:start] + encoded + self.heap[start + len(old):]
        script.find("size").text = str(len(decoded))
        script.find("length").text = str(len(encoded))
        for name, data in [("extracted-checksum", decoded), ("archived-checksum", encoded)]:
            for tag in script.findall(name):
                tag.text = hashlib.new(tag.attrib["style"], data).hexdigest()
        for item in toc.findall(".//data/offset"):
            if int(item.text) > start:
                item.text = str(int(item.text) + len(encoded) - len(old))
        xml = ET.tostring(toc, encoding="UTF-8", xml_declaration=True)
        archive = zlib.compress(xml)
        digest = hashlib.new(DIGESTS[self.kind], archive).digest()
        return HEADER.pack(b"xar!", HEADER.size, 1, len(archive), len(xml), self.kind) + archive + digest + heap[len(digest):]


def main() -> None:
    """创建无凭证模板，或在仓库外生成本人专用、禁止覆盖的私有包。"""
    parser = argparse.ArgumentParser()
    parser.add_argument("--slot", type=Path)
    parser.add_argument("--source", type=Path)
    parser.add_argument("--env", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    if args.slot:
        args.slot.write_bytes(SLOT)
        return
    if not all([args.source, args.env, args.output]):
        parser.error("指定 --source --env --output")
    if args.output.resolve().is_relative_to(Path(__file__).resolve().parents[2]):
        raise ValueError("私有包只能输出到项目目录外")
    source = Package(args.source.read_bytes())
    value = credentials(args.env)
    if os.environ.get("GITHUB_ACTIONS") == "true" and value.rstrip(b"\n") != (
        b"ALIBABA_API_KEY=ci-demo-alibaba\nB1_BAIDU_MAP_AK=ci-demo-baidu"
    ):
        raise ValueError("托管构建机仅接受固定的虚拟测试值")
    result = source.personalize(value)
    check = Package(result)
    if check.scripts() != source.scripts().replace(SLOT, value) or check.read("Payload") != source.read("Payload"):
        raise ValueError("装配后验证失败")
    with tempfile.NamedTemporaryFile(dir=args.output.parent) as tmp:
        tmp.write(result)
        tmp.flush()
        os.fsync(tmp.fileno())
        os.link(tmp.name, args.output)
    print("安装器目录、应用载荷与两项演示凭证已核对")


if __name__ == "__main__":
    main()
