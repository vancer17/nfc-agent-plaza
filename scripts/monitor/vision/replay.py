"""本地回放验证。只输出分路汇总，临时统计库、匿名轨迹和媒体不写入生产目录。"""

import argparse
import heapq
import json
import os
import tempfile
import time
from collections.abc import Iterator
from contextlib import ExitStack, closing
from pathlib import Path

import av

from .capture import CLOCK, Sampler
from .detector import Detector, ensure_model
from .engine import Engine


def example(index: int, entrance: bool, fps: int) -> dict:
    """示例机位针对实验素材的通道手工标定，用于验证进出及区域规则，不能直接套用到门店。"""
    left, right, gate = (0.18, 0.42, 0.84) if entrance else (0.15, 0.54, 0.75)

    def rect(top: float, bottom: float) -> list:
        """沿通道两侧标出确认区。"""
        return [[left, top], [right, top], [right, bottom], [left, bottom]]

    name = f"test{index}"
    return {
        "cameraId": name,
        "sourceId": name,
        "quality": "main",
        "enabled": True,
        "revision": 1,
        "fps": 5 if entrance else fps,
        "door": {
            "line": [[left, gate], [right, gate]],
            "inside": rect(0.44, gate - 0.02),
            "outside": rect(gate + 0.02, 1),
        },
        "zones": [
            {
                "key": "aisle",
                "label": "通道",
                "polygon": rect(0.54, 0.84)
                if entrance
                else [[0.33, 0.44], [0.54, 0.44], [0.49, 0.75], [0.25, 0.75]],
            }
        ],
    }


def samples(
    path: Path, index: int, stat: dict, fps: int
) -> Iterator[tuple[float, int, av.VideoFrame]]:
    """使用源 PTS 抽帧，保留真实间隔，每个文件各自从零开始。"""
    sampler = Sampler(fps)
    start = None
    with av.open(str(path)) as container:
        video = container.streams.video[0]
        video.codec_context.thread_count = 2
        stat.update(
            codec=video.codec_context.name,
            width=video.codec_context.width,
            height=video.codec_context.height,
            sourceFps=str(video.average_rate),
        )
        for frame in container.decode(video):
            if frame.pts is None or frame.is_corrupt:
                raise ValueError("素材损坏或缺少时间戳")
            stamp = frame.pts * frame.time_base
            if start is None:
                start = stamp
            elapsed = float(stamp - start)
            stat["decoded"] += 1
            stat["spanSeconds"] = elapsed
            if sampler.take(round(elapsed * CLOCK)):
                yield elapsed, index, frame
        if start is None:
            raise ValueError("空素材")


class Continuity:
    """只在离线回放中统计连续性。每路只保留前两次显示集合，不输出轨迹编号。"""

    def __init__(self) -> None:
        """人数变化包含真实进出，单帧中断要求同轨前后都在场。"""
        self._previous: int | None = None
        self._last: set[int] = set()
        self._missing: set[int] = set()
        self.totals = {"changes": 0, "singleFrameGaps": 0, "weak": 0, "held": 0}

    def observe(self, frame: dict) -> None:
        """对齐实时计数的筛选方式，画面超过展示上限时不推算中断。"""
        count = frame["summary"]["current"]
        if self._previous is not None and self._previous != count:
            self.totals["changes"] += 1
        self._previous = count
        ids = set()
        for box in frame["boxes"]:
            if box["counted"]:
                ids.add(box["trackId"])
                if state := box.get("state"):
                    self.totals[state] += 1
        if len(ids) != count:
            self._last.clear()
            self._missing.clear()
            return
        self.totals["singleFrameGaps"] += len(ids & self._missing)
        self._missing, self._last = self._last - ids, ids


def replay(detector: Detector, clips: list[tuple[Path, dict]]) -> dict:
    """交错处理多路素材，测量完整计算成本，不按墙钟等待也不主动丢分析帧。"""
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        streams, engines, stats = [], [], []
        continuity = [Continuity() for _ in clips]
        for i, (path, rule) in enumerate(clips):
            engine = Engine(rule, Path(tmp) / "replay.sqlite", "test", offline=True)
            stack.callback(engine.close)
            engines.append(engine)
            stat = {
                "camera": rule["cameraId"],
                "targetFps": rule["fps"],
                "decoded": 0,
                "analyzed": 0,
                "peak": 0,
            }
            stats.append(stat)
            streams.append(
                stack.enter_context(closing(samples(path, i, stat, rule["fps"])))
            )
        start = time.perf_counter()
        cpu = time.process_time()
        costs = []
        for at, i, frame in heapq.merge(*streams, key=lambda item: item[:2]):
            before = time.perf_counter()
            result = engines[i].observe(at, detector.detect(frame))
            costs.append((time.perf_counter() - before) * 1000)
            continuity[i].observe(result)
            stats[i]["analyzed"] += 1
            stats[i]["peak"] = max(stats[i]["peak"], result["summary"]["current"])
        for stat, engine, metrics in zip(stats, engines, continuity, strict=True):
            engine.close()
            snapshot = engine.snapshot()
            heat = snapshot["heat"]
            stat.update(
                continuity=metrics.totals,
                summary=snapshot["summary"],
                validSeconds=round(heat["validSeconds"], 3),
                heatPersonSeconds=round(sum(heat["dwell"]), 3),
                passages=sum(heat["passages"]),
                events=snapshot["events"],
            )
        return {
            "wallSeconds": round(time.perf_counter() - start, 3),
            "cpuSeconds": round(time.process_time() - cpu, 3),
            "observeP95Ms": round(sorted(costs)[int(len(costs) * 0.95)], 2),
            "channels": stats,
        }


def main() -> None:
    """支持显式传入标定文件，也可按门口和区域文件名前缀运行实验。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    options = parser.add_mutually_exclusive_group(required=True)
    options.add_argument(
        "--plan", type=Path, help="JSON clips 列表，每项包含 file 和 rule"
    )
    options.add_argument(
        "--example-aisle",
        action="store_true",
        help="按 door-*.mkv 和 area-*.mkv 套用实验通道",
    )
    parser.add_argument("--channels", type=int, choices=range(1, 10))
    parser.add_argument("--area-fps", type=int, choices=(3, 5), default=3)
    parser.add_argument("--model", choices=("nano", "tiny"), default="tiny")
    parser.add_argument("--threads", type=int, choices=range(1, 9), default=2)
    parser.add_argument(
        "--models",
        type=Path,
        default=Path(os.getenv("SHOP_DATA_DIR") or ".shop-data") / "monitor/models",
    )
    args = parser.parse_args()
    if args.plan:
        clips = [
            (args.directory / c["file"], c["rule"])
            for c in json.loads(args.plan.read_text(encoding="utf-8"))["clips"]
        ]
    else:
        paths = sorted(args.directory.glob("door-*.mkv")) + sorted(
            args.directory.glob("area-*.mkv")
        )
        clips = [
            (p, example(i, p.name.startswith("door-"), args.area_fps))
            for i, p in enumerate(paths)
        ]
    if args.channels and len(clips) < args.channels:
        parser.error("素材不足，不能重复使用文件凑路数")
    clips = clips[: args.channels]
    if not 1 <= len(clips) <= 9 or len({rule["cameraId"] for _, rule in clips}) != len(
        clips
    ):
        parser.error("需要 1–9 路不同机位的素材")
    detector = Detector(ensure_model(args.model, args.models, False), args.threads)
    print(
        json.dumps(
            {"model": args.model, "threads": args.threads, **replay(detector, clips)},
            ensure_ascii=False,
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
