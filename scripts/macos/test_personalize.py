"""仅用虚拟字段验收安装器的私有配置读取边界。"""
import gzip
import hashlib
import tempfile
import xml.etree.ElementTree as ET
import zlib
import unittest
from pathlib import Path

from personalize import HEADER, SLOT, Package, credentials


class PrivateConfigTest(unittest.TestCase):
    """确保用户授权的两个键以原始值装配到脚本槽位。"""

    def setUp(self):
        """每项验证都在独立且仅当前用户可访问的目录下执行。"""
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "sample.env"
        self.sample = b"ALIBABA_API_KEY=dummy-a\nB1_BAIDU_MAP_AK=dummy=b\n"
        self.path.write_bytes(self.sample + b"QWENPAW_DATA_API_TOKEN=exclude-me\n")
        self.path.chmod(0o600)

    def test_whitelist(self):
        """既不带入第三项授权，也不把 key 内的等号或字符解释为 shell 内容。"""
        value = credentials(self.path)
        self.assertEqual(len(value), len(SLOT))
        self.assertEqual(value.rstrip(b"\n"), self.sample.rstrip())

    def test_unsafe_files(self):
        """拒绝跟随符号链接或读取可被他人访问的文件。"""
        link = self.path.with_suffix(".link")
        link.symlink_to(self.path)
        with self.assertRaises(OSError):
            credentials(link)
        self.path.chmod(0o640)
        with self.assertRaises(ValueError):
            credentials(self.path)

    def test_invalid_values(self):
        """缺少、重复、空值、不可见字符或超长字段均应提前失败。"""
        for data in (b"", self.sample * 2, self.sample.replace(b"dummy-a", b""),
                     self.sample + b"ALIBABA_API_KEY=\x00", self.sample.rstrip() + b"x" * len(SLOT)):
            self.path.write_bytes(data)
            with self.assertRaises(ValueError):
                credentials(self.path)


def fixture() -> bytes:
    """把脚本放在载荷之前，令不同长度的配置同时影响其余组件的偏移。"""
    root = ET.Element("xar")
    toc = ET.SubElement(root, "toc")
    ET.SubElement(ET.SubElement(toc, "checksum"), "offset").text = "0"
    heap = bytearray()
    for name, data in [("Scripts", gzip.compress(b"demo.config" + SLOT)), ("Payload", b"app"),
                       ("PackageInfo", b"metadata"), ("Bom", b"manifest")]:
        entry = ET.SubElement(toc, "file")
        ET.SubElement(entry, "name").text = name
        item = ET.SubElement(entry, "data")
        ET.SubElement(item, "encoding", style="application/octet-stream")
        ET.SubElement(item, "size").text = ET.SubElement(item, "length").text = str(len(data))
        ET.SubElement(item, "offset").text = str(32 + len(heap))
        ET.SubElement(item, "archived-checksum", style="sha256").text = hashlib.sha256(data).hexdigest()
        heap.extend(data)
    xml = ET.tostring(root)
    archive = zlib.compress(xml)
    return HEADER.pack(b"xar!", HEADER.size, 1, len(archive), len(xml), 3) + archive + hashlib.sha256(archive).digest() + heap


class InstallerTest(unittest.TestCase):
    """核对安装器目录和脚本替换的非破坏性。"""

    def test_original_is_unchanged(self):
        """重新读取两份归档，对比应用及所有未修改成员。"""
        source = Package(fixture())
        value = b"test".ljust(len(SLOT), b"\n")
        output = Package(source.personalize(value))
        self.assertEqual(source.scripts(), b"demo.config" + SLOT)
        self.assertEqual(output.scripts(), b"demo.config" + value)
        for name in ("Payload", "Bom", "PackageInfo"):
            self.assertEqual(output.read(name), source.read(name))
        with self.assertRaises(ValueError):
            output.personalize(value)

    def test_modified_archive(self):
        """归档体损坏时中止。"""
        with self.assertRaises(ValueError):
            Package(fixture()[:-1] + b"!")


if __name__ == "__main__":
    unittest.main()
