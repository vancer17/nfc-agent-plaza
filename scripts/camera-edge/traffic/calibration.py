"""门店本机标定。仅向本地 Tk 窗口交付遮蔽后的单帧，导出限于标定字段，不修改运行配置。"""

from __future__ import annotations

import json
import os
import re
import tkinter as tk
from collections.abc import Callable
from dataclasses import asdict, replace
from time import time
from tkinter import ttk

from camera_edge.config import slug
from camera_edge.decoder import HEIGHT, WIDTH

from .config import Channel
from .geometry import validate_door, validate_polygon
from .inference import mask
from .types import Door, Point, Polygon, Zone


def _masked_photo(root: tk.Tk, bgr: bytes) -> tk.PhotoImage:
    """将已遮蔽的紧凑 BGR24 转为 Tk 可读的内存 RGB 图像。"""
    rgb = bytearray(len(bgr))
    rgb[0::3], rgb[1::3], rgb[2::3] = bgr[2::3], bgr[1::3], bgr[0::3]
    data = f"P6\n{WIDTH} {HEIGHT}\n255\n".encode() + rgb
    return tk.PhotoImage(master=root, data=data, format="PPM")


class _Editor:
    """维护一个通道的标定草稿，门线及两侧确认区一起通过校验才接受。"""

    def __init__(self, root: tk.Tk, channel: Channel, pixels: bytes) -> None:
        """建立固定比例画布和逐步点选工具，原配置与图像均不写盘。"""
        self.root, self.channel = root, channel
        self.pixels = mask(channel, pixels)
        self.photo = _masked_photo(root, self.pixels)
        self.mode = ""
        self.points: list[Point] = []
        self.line: tuple[Point, Point] | None = None
        self.outside: Polygon = ()
        self.output = ""
        self.hint = tk.StringVar(root)
        self.key = tk.StringVar(root)
        root.title(f"本地标定 · {channel.key}")
        root.resizable(False, False)
        style = ttk.Style(root)
        style.theme_use("clam")
        style.configure(".", background="#f5f7fb", foreground="#233452")
        style.configure("TButton", padding=(6, 6), background="#ffffff", bordercolor="#cdd7e5")
        style.map("TButton", background=[("active", "#e0edff")])
        style.configure("Primary.TButton", foreground="white", background="#1556ca", bordercolor="#1556ca")
        style.map("Primary.TButton", background=[("active", "#14439e")])
        pane = ttk.Frame(root, padding=16)
        pane.pack()
        header = ttk.Frame(pane)
        header.pack(fill="x")
        ttk.Label(header, text="本机画面标定", font=("TkDefaultFont", 13, "bold")).pack(side="left")
        ttk.Label(header, text=f"{channel.key[:24]}   /   版本 {channel.revision}",
                  foreground="#4a6081").pack(side="right")
        legend = ttk.Frame(pane)
        legend.pack(anchor="w", pady=(9, 0))
        for name, color in (("门线", "#1575c9"), ("门外", "#bd5f11"), ("门内", "#087b52"),
                            ("统计区域", "#a77b00"), ("遮蔽", "#161923")):
            ttk.Label(legend, text="● " + name, foreground=color).pack(side="left", padx=(0, 18))
        self.canvas = tk.Canvas(pane, width=WIDTH, height=HEIGHT, highlightthickness=0,
                                borderwidth=0, cursor="crosshair")
        self.canvas.pack(pady=8)
        self.canvas.bind("<Button-1>", self.click)
        actions = ttk.Frame(pane)
        actions.pack(fill="x")
        for label, action in (("画门线", self.door), ("加区域", self.zone), ("加遮蔽", self.exclude),
                              ("撤回末区", self.remove), ("导出并关闭", self.export)):
            button = "Primary.TButton" if action == self.export else "TButton"
            ttk.Button(actions, text=label, command=action, style=button, width=9).pack(
                side="left", padx=2, expand=True, fill="x")
        tools = ttk.Frame(pane)
        tools.pack(fill="x", pady=6)
        ttk.Label(tools, text="标识").pack(side="left")
        ttk.Entry(tools, textvariable=self.key, width=18).pack(side="left", expand=True, fill="x")
        for label, action in (("撤销点", self.undo), ("取消绘制", self.cancel), ("确认本步", self.confirm)):
            ttk.Button(tools, text=label, command=action).pack(side="left")
        ttk.Label(pane, textvariable=self.hint, wraplength=WIDTH, foreground="#135692").pack(anchor="w")
        self.cancel()

    def draw(self) -> None:
        """所有图层原尺寸对齐分析坐标，当前未确认的点以白色显示。"""
        self.canvas.delete("all")
        self.canvas.create_image(0, 0, anchor="nw", image=self.photo)
        if self.channel.door:
            door = self.channel.door
            self.outline(door.outside, "#ff8a26")
            self.outline(door.inside, "#23e393")
            self._caption(door.outside, "门外", "#ffb770")
            self._caption(door.inside, "门内", "#43efa9")
        for zone in self.channel.zones:
            self.outline(zone.polygon, "#ffd02a")
            self._caption(zone.polygon, zone.key[:24], "#ffd02a")
        for polygon in self.channel.exclude:
            self.outline(polygon, "#aaaaaa")
        if self.outside:
            self.outline(self.outside, "#ff8a26")
        line = self.line or (self.channel.door.line if self.channel.door else None)
        if line:
            self.outline(line, "#38afff")
        self.outline(tuple(self.points), "#ffffff")

    def _caption(self, polygon: Polygon, text: str, color: str) -> None:
        """在区域代表点绘制带底色的短标签，避免明亮背景或边界重叠掩盖方向。"""
        x = min(WIDTH - 32, max(32, WIDTH * sum(point[0] for point in polygon) / len(polygon)))
        y = min(HEIGHT - 14, max(14, HEIGHT * sum(point[1] for point in polygon) / len(polygon)))
        label = self.canvas.create_text(x, y, text=text, fill=color)
        bounds = self.canvas.bbox(label)
        if bounds:
            a, b, c, d = bounds
            self.canvas.create_rectangle(a-6, b-3, c+6, d+3, fill="#172333", outline="")
            self.canvas.tag_raise(label)

    def outline(self, points: Polygon, color: str) -> None:
        """渲染点、有限线段或闭合多边形，保留边缘的点击反馈。"""
        coords = [(x * WIDTH, y * HEIGHT) for x, y in points]
        if len(coords) >= 2:
            path = coords + coords[:1] if len(coords) > 2 else coords
            self.canvas.create_line(*path, width=2, fill=color)
        for x, y in coords:
            self.canvas.create_oval(x - 3, y - 3, x + 3, y + 3, fill=color, outline="#202020")

    def click(self, event: tk.Event[tk.Canvas]) -> None:
        """按内容像素归一化，拒绝超出边界的点击和过多顶点。"""
        if not self.mode or not (0 <= event.x < WIDTH and 0 <= event.y < HEIGHT):
            return
        if len(self.points) >= (2 if self.mode == "门线" else 64):
            self.hint.set("已达顶点上限，请确认或撤销。")
            return
        self.points.append((event.x / WIDTH, event.y / HEIGHT))
        self.draw()

    def undo(self) -> None:
        """仅撤销当前步骤的点，已生效的遮蔽不能移除。"""
        if self.points:
            self.points.pop()
            self.draw()

    def cancel(self) -> None:
        """舍弃未完成的整项标定，回到已确认的草稿。"""
        self.mode, self.line, self.outside = "", None, ()
        self.points.clear()
        self.key.set("")
        self.hint.set("选择绘制工具。导出仅在终端打印 JSON，直接关闭会放弃草稿。")
        self.draw()

    def door(self) -> None:
        """重画一扇门，原规则保留至两侧确认区均通过校验。"""
        self.cancel()
        self.mode = "门线"
        self.key.set(self.channel.door.key if self.channel.door else "door-" + self.channel.key[:43])
        self.hint.set("点选门线的两个端点并确认，接着分别画门外、门内确认区。")

    def zone(self) -> None:
        """新增独立的统计区域，提供可改写的未占用标识。"""
        self.cancel()
        self.mode = "区域"
        number = 1
        while (key := f"zone-{number}-{self.channel.key[:39]}") in self.channel.kinds:
            number += 1
        self.key.set(key)
        self.hint.set("按顺序点选至少三个区域顶点，无需重复首点。可修改区域标识。")

    def exclude(self) -> None:
        """新增遮蔽，不向操作者展示原遮蔽区的任何画面。"""
        self.cancel()
        self.mode = "遮蔽"
        self.hint.set("点选遮蔽区的顶点。确认后立即遮蔽，当前预览中不可撤销。")

    def remove(self) -> None:
        """仅允许删除最后一个统计区域，不影响门线和遮蔽。"""
        if not self.mode and self.channel.zones:
            self.channel = replace(self.channel, zones=self.channel.zones[:-1])
            self.cancel()

    def confirm(self) -> None:
        """按步骤验证本次点选，失败保留草稿便于撤销。"""
        points = tuple(self.points)
        if not self.mode:
            return
        try:
            if self.mode == "门线":
                if len(points) != 2 or points[0] == points[1]:
                    raise ValueError("请点选两个不同的门线端点")
                self.line, self.mode = (points[0], points[1]), "门外"
                self.hint.set("点选门外确认区顶点并确认。")
            else:
                validate_polygon(points)
                if self.mode == "门外":
                    self.outside, self.mode = points, "门内"
                    self.hint.set("点选门内确认区顶点并确认。")
                else:
                    self.apply(points)
                    self.cancel()
                    return
        except ValueError as exc:
            self.hint.set(str(exc))
            return
        self.points.clear()
        self.draw()

    def apply(self, polygon: Polygon) -> None:
        """校验数量与键冲突后更新内存草稿，遮蔽提交前先创建新的脱敏图像。"""
        if self.mode == "遮蔽":
            if len(self.channel.exclude) >= 16:
                raise ValueError("每个通道最多 16 个遮蔽区")
            channel = replace(self.channel, exclude=(*self.channel.exclude, polygon))
            self.pixels = mask(channel, self.pixels)
            self.photo = _masked_photo(self.root, self.pixels)
            self.channel = channel
            return
        key = slug(self.key.get())
        if key in self.channel.kinds and not (
                self.mode == "门内" and self.channel.door and key == self.channel.door.key):
            raise ValueError("标识重复，请更换")
        if self.mode == "区域":
            if len(self.channel.zones) >= 16:
                raise ValueError("每个通道最多 16 个统计区域")
            self.channel = replace(self.channel, zones=(*self.channel.zones, Zone(key, polygon)))
        elif self.line:
            door = Door(key, self.line, self.outside, polygon)
            validate_door(door)
            self.channel = replace(self.channel, door=door)

    def export(self) -> None:
        """仅导出几何字段和下一版版本号，禁止复制授权状态或设备来源。"""
        if self.mode:
            self.hint.set("请确认或取消当前绘制，再导出标定。")
            return
        fields: dict[str, object] = {
            "revision": self.channel.revision + 1,
            "zones": [asdict(zone) for zone in self.channel.zones],
            "exclude": self.channel.exclude,
        }
        if self.channel.door:
            fields["door"] = asdict(self.channel.door)
        self.output = json.dumps(fields, indent=2)
        self.root.destroy()


def preview(channel: Channel, pixels: bytes, *, expires_at: int | None = None,
            allowed: Callable[[], bool] | None = None) -> None:
    """仅在本地显示，撤权、过期或无法复核授权时自动关闭，主动导出才打印 JSON。"""
    if not re.fullmatch(r":[0-9]+(?:\.[0-9]+)?", os.environ.get("DISPLAY", "")):
        raise ValueError("标定需要本机图形桌面，远程 X11 不可用")
    if len(pixels) != WIDTH * HEIGHT * 3:
        raise ValueError("预览画幅错误")

    def active() -> bool:
        """现场计划变化、配置丢失或时间到期都使已交付的画面失效。"""
        try:
            return (expires_at is None or time() < expires_at) and (allowed is None or allowed())
        except (OSError, ValueError, TypeError, OverflowError, RecursionError):
            return False

    if not active():
        raise PermissionError("本机标定未获授权")
    try:
        root = tk.Tk()
        editor = _Editor(root, channel, pixels)

        def check() -> None:
            """只在窗口存活时监测文件授权，靠近截止时间时提前调整下一次检查。"""
            if not active():
                root.destroy()
                return
            delay = 250 if expires_at is None else int((expires_at - time()) * 1000)
            root.after(max(1, min(delay, 250)), check)

        check()
        root.mainloop()
        if editor.output and active():
            print(editor.output)
    except tk.TclError:
        raise ValueError("无法在本地桌面启动标定窗口") from None
