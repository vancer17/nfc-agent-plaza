"""摄像头归档边界与真实封装测试，仅向进程专属临时目录写入合成画面。"""

import json
import os
import subprocess
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import av

from camera_edge import archive


class ArchiveTest(unittest.TestCase):
    """测试保留真实分片、校验和回放操作，仅在临时目录中模拟授权卷身份。"""

    def setUp(self) -> None:
        """创建临时卷路径与显式授权，避免依赖实际外接盘。"""
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.store = self.root / "nfc-agent-plaza" / "camera-edge"
        self.options: dict[str, object] = {
            "authorized": True, "mount": str(self.root), "uuid": "ABCD-1234", "filesystem": "ntfs3",
            "reserve_bytes": 1024,
        }
        self.config = archive.parse_archive(self.options)
        self.statuses: list[str] = []

    def _clip(self) -> Path:
        """生成带音频和 B 帧的两秒源，固定每秒一个关键帧。"""
        clip = self.root / "source.mkv"
        subprocess.run([
            "ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi", "-i", "testsrc2=size=160x96:rate=10",
            "-f", "lavfi", "-i", "sine=frequency=400", "-t", "2", "-c:v", "libx264", "-g", "10",
            "-bf", "2", "-threads:v", "1", "-c:a", "aac", str(clip),
        ], check=True, timeout=20)
        return clip

    def _copy(self, clip: Path) -> None:
        """缩短分段间隔，复用生产的包处理、落盘与同步路径。"""
        with patch.object(archive, "_SEGMENT_SECONDS", 1), av.open(clip) as source:
            archive._copy(self.config, "cam-a", source, self.statuses.append, self._stopping)

    def _stopping(self) -> bool:
        """回放测试读取至文件结束。"""
        return False

    def test_invalid_opt_in_and_limits(self) -> None:
        """授权必须显式为真，禁止根卷、相对路径、路径穿越和隐式数值。"""
        for override in (
            {"authorized": 1}, {"authorized": False}, {"mount": "/"}, {"mount": "tmp"},
            {"mount": "/tmp/../srv"}, {"uuid": "../../etc"}, {"reserve_bytes": 0},
            {"quota_bytes": False}, {"unknown": None},
        ):
            with self.subTest(override=override), self.assertRaises(ValueError):
                archive.parse_archive(self.options | override)

    def test_missing_volume_and_wrong_identity(self) -> None:
        """真实卷检查拒绝未挂载路径和错盘，不能创建父目录。"""
        missing = self.root / "no-mount"
        for target in (missing, self.root):
            with (
                self.assertRaisesRegex(OSError, "archive_mount"),
                archive._directory(replace(self.config, mount=target)),
            ):
                self.fail("目录未通过外接卷身份检查")
        self.assertFalse(missing.exists())
        self.assertFalse(self.store.parent.exists())

    def test_subdirectory_symlink(self) -> None:
        """即使卷身份通过，专用子目录软链接也不能把记录引出卷。"""
        self.store.parent.symlink_to(self.root)
        with patch.object(archive, "_validate_volume"), self.assertRaisesRegex(OSError, "archive_mount"):
            self._copy(self._clip())
        self.assertFalse((self.root / "camera-edge").exists())

    def test_copy_and_check_replay(self) -> None:
        """真实分段要以关键帧开始、去除音轨，损坏后拒绝回放校验。"""
        with patch.object(archive, "_validate_volume"):
            self._copy(self._clip())
        clips = list(self.store.glob("*.mkv"))
        self.assertEqual(len(clips), 2)
        self.assertFalse(list(self.store.glob("*.part")))
        self.assertEqual(self.statuses.count("finalized"), 2)
        for clip in clips:
            self.assertEqual(archive.verify(clip)["frames"], 10)
            with av.open(clip) as input_clip:
                self.assertEqual(len(input_clip.streams), 1)
                self.assertEqual(input_clip.streams.video[0].codec_context.name, "h264")
            metadata = json.loads(clip.with_suffix(".json").read_text())
            self.assertEqual(metadata["name"], "cam-a")
            self.assertEqual(metadata["bytes"], clip.stat().st_size)
            with clip.open("r+b") as damaged:
                damaged.write(b"X")
            with self.assertRaisesRegex(OSError, "archive_verify"):
                archive.verify(clip)

    def test_quota_includes_active_channel_and_reserve(self) -> None:
        """另一通道正在写入及整卷空闲过低时均拒绝分配，既有文件不受影响。"""
        self.store.mkdir(parents=True)
        in_progress = self.store / "other.part"
        in_progress.write_bytes(b"keep")
        clip = self._clip()
        with patch.object(archive, "_validate_volume"):
            self.config = replace(self.config, quota_bytes=1_000_000)
            with self.assertRaisesRegex(OSError, "archive_space"):
                self._copy(clip)
            self.assertEqual(in_progress.read_bytes(), b"keep")
            in_progress.unlink()
            self.config = replace(self.config, reserve_bytes=10**18)
            with self.assertRaisesRegex(OSError, "archive_space"):
                self._copy(clip)
        self.assertFalse(list(self.store.iterdir()))

    def test_write_limit_and_read_only(self) -> None:
        """写入中超限或卷只读时拒绝发布，保留失败状态。"""
        clip = self._clip()
        with patch.object(archive, "_validate_volume"):
            self.config = replace(self.config, quota_bytes=10_000)
            with self.assertRaisesRegex(OSError, "archive_space"):
                self._copy(clip)
            self.assertNotIn("finalized", self.statuses)
            self.assertFalse(list(self.store.glob("*.mkv")))
            with patch.object(os, "fstatvfs") as fs:
                fs.return_value.f_flag = os.ST_RDONLY
                with self.assertRaisesRegex(OSError, "archive_mount"):
                    self._copy(clip)

    def test_lost_volume_between_segments(self) -> None:
        """下一段发现换盘后，前一段可回放，错误卷没有第二段输出。"""
        def check(config: archive.ArchiveConfig, fd: int) -> None:
            """第一段发布后模拟后续卷标识不再匹配。"""
            if "finalized" in self.statuses:
                raise OSError("volume changed")

        with (
            patch.object(archive, "_validate_volume", side_effect=check),
            self.assertRaisesRegex(OSError, "archive_mount"),
        ):
            self._copy(self._clip())
        clips = list(self.store.glob("*.mkv"))
        self.assertEqual(len(clips), 1)
        self.assertEqual(archive.verify(clips[0])["frames"], 10)

    def test_swap_path_during_publication(self) -> None:
        """分片写入中替换目录路径，后续校验清单和改名仍只作用于原目录句柄。"""
        old = self.root / "old"
        replacement = self.root / "replacement"
        replacement.mkdir()

        def change_path(status: str) -> None:
            """目标文件创建后，模拟外部进程把原目录替换为软链接。"""
            if status == "recording":
                self.store.rename(old)
                self.store.symlink_to(replacement)

        with patch.object(archive, "_validate_volume"), av.open(self._clip()) as source:
            archive._copy(self.config, "cam-a", source, change_path, self._stopping)
        self.assertFalse(list(replacement.iterdir()))
        self.assertEqual(archive.verify(next(old.glob("*.mkv")))["frames"], 20)

    def test_drop_during_write(self) -> None:
        """在切片中移除卷，禁止发布不完整录像，也禁止创建系统盘替代文件。"""
        def check(config: archive.ArchiveConfig, fd: int) -> None:
            """开始写入后模拟卷标识失效。"""
            if "recording" in self.statuses:
                raise OSError("volume unavailable")

        with (
            patch.object(archive, "_validate_volume", side_effect=check),
            self.assertRaises(OSError),
        ):
            self._copy(self._clip())
        self.assertNotIn("finalized", self.statuses)
        self.assertFalse(list(self.store.glob("*.mkv")))
