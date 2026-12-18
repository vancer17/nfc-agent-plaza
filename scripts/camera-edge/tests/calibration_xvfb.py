"""本机标定的可选真实窗口测试。在独立 Xvfb 中运行，不订阅设备或使用真实图片。"""

import io
import json
import tkinter as tk
import unittest
from contextlib import redirect_stdout
from time import time
from unittest.mock import patch

from traffic.calibration import _Editor, preview
from traffic.config import parse_plan


class CalibrationWindowTests(unittest.TestCase):
    """使用 Tk 的实际画布事件核对显示坐标、遮蔽、导出与授权到期。"""

    def setUp(self) -> None:
        """准备带初始遮蔽的合成 BGR 画面和仅用于校验导出的通道。"""
        self.row: dict[str, object] = {
            "id": "c1", "source_id": "s1", "size": [1920, 1080], "revision": 1, "authorized": True,
            "exclude": [[[0., 0.], [0.2, 0.], [0.2, 1.], [0., 1.]]],
        }
        self.plan: dict[str, object] = {
            "shop": "s", "gateway": "g", "start": 0, "end": 1000, "channels": [self.row],
        }
        self.channel = parse_plan(self.plan).channels["c1"]
        self.pixels = bytes((20, 40, 90)) * (320 * 544)

    def test_calibration(self) -> None:
        """从门线与区域点击到私有配置重新解析，确保坐标无缩放，遮蔽不可逆。"""
        root = tk.Tk()
        editor = _Editor(root, self.channel, self.pixels)
        root.update()
        self.assertEqual(editor.photo.get(2, 2), (0, 0, 0))
        self.assertEqual(editor.photo.get(150, 150), (90, 40, 20))

        def draw(points: list[tuple[int, int]]) -> None:
            """通过真实鼠标事件队列逐点绘制并确认当前操作。"""
            for x, y in points:
                editor.canvas.event_generate("<Button-1>", x=x, y=y)
                root.update()
            editor.confirm()
            root.update()

        editor.door()
        draw([(272, 80), (272, 240)])
        draw([(100, 30), (100, 300), (230, 300), (230, 30)])
        draw([(290, 30), (290, 300), (400, 300), (400, 30)])
        editor.zone()
        draw([(150, 40), (350, 40), (350, 120), (150, 120)])
        editor.zone()
        draw([(150, 170), (350, 170), (350, 260), (150, 260)])
        editor.zone()
        draw([(150, 170), (350, 260), (350, 170), (150, 260)])
        self.assertEqual(editor.mode, "区域")
        editor.cancel()
        editor.exclude()
        draw([(450, 10), (510, 10), (510, 80), (450, 80)])
        self.assertEqual(editor.photo.get(2, 2), (0, 0, 0))
        self.assertEqual(editor.photo.get(480, 50), (0, 0, 0))
        self.assertEqual(editor.photo.get(200, 50), (90, 40, 20))
        editor.export()
        fields = json.loads(editor.output)
        self.assertEqual(set(fields), {"revision", "door", "zones", "exclude"})
        self.row.update(fields)
        updated = parse_plan(self.plan).channels["c1"]
        self.assertEqual(updated.revision, 2)
        self.assertEqual((len(updated.zones), len(updated.exclude)), (2, 2))
        self.assertEqual(updated.door and updated.door.line, ((0.5, 0.25), (0.5, 0.75)))

    def test_close_without_export(self) -> None:
        """到期自动关闭，不输出图像或配置。远程显示器在创建窗口之前拒绝。"""
        with redirect_stdout(io.StringIO()) as output:
            preview(self.channel, self.pixels, expires_at=int(time()) + 2)
        self.assertEqual(output.getvalue(), "")
        with patch.dict("os.environ", {"DISPLAY": "localhost:10.0"}), self.assertRaises(ValueError):
            preview(self.channel, self.pixels)

    def test_revoked_after_open(self) -> None:
        """首帧显示后撤销时立即关闭，文件丢失也不能让预览保持可见。"""
        checks = 0

        def allowed() -> bool:
            """模拟已获授权的配置文件在第三次核验时被移除。"""
            nonlocal checks
            checks += 1
            if checks >= 3:
                raise FileNotFoundError
            return True

        with redirect_stdout(io.StringIO()) as output:
            preview(self.channel, self.pixels, expires_at=int(time()) + 3, allowed=allowed)
        self.assertEqual(checks, 3)
        self.assertEqual(output.getvalue(), "")
