"""隔离核查导出：真实录像与候选引擎共用处理路径，结果只写全新的本地目录。"""

import argparse
import base64
import io
import json
import os
import time
from collections.abc import Iterable, Iterator
from contextlib import ExitStack
from dataclasses import replace
from hashlib import file_digest, sha256
from pathlib import Path

import cv2
import numpy as np

from camera_edge import HEIGHT, WIDTH, native_length

from .analysis import LiveAnalysis
from .config import Plan, load_plan
from .engine import Engine
from .frames import Sample, _box, replay
from .inference import Detector, mask, standard_image
from .store import Store
from .types import Track

_LIMIT = 64 * 1024 * 1024
_IMAGE_LIMIT = 16 * 1024 * 1024


class ReviewAnalysis(LiveAnalysis):
    """只替换离线交付的帧龄，不改源 PTS、检测、编号或业务时间。"""

    def publish(self, sample: Sample, image: bytes, tracks: list[Track], *, segment: str | None = None) -> None:
        """通过正式发布器生成状态协议，旧帧龄不参与离线识别质量评估。"""
        super().publish(replace(sample, received=time.monotonic_ns()), image, tracks, segment=segment)


def revision() -> str:
    """标识实际参与本次回放的分析与业务源码，不以工作树分支名代替版本。"""
    digest = sha256()
    for name in ("types.py", "tracking.py", "engine.py", "rules.py", "aggregate.py", "heat.py", "store.py",
                 "config.py", "analysis.py", "inference.py", "review.py"):
        digest.update(name.encode())
        digest.update(Path(__file__).with_name(name).read_bytes())
    return digest.hexdigest()


def frozen_frames(plan: Plan, manifest: Path, frozen: Path) -> Iterator[Sample]:
    """按源帧逐项核验已冻结的标准坐标候选，不允许错视频、删空帧或错位复用。"""
    with manifest.open("rb") as source:
        manifest_hash = file_digest(source, "sha256").hexdigest()
    with frozen.open("rb") as source:
        header = json.loads(source.readline(65537))
        if header != {"schema": "tracking-candidates-v1", "manifest_sha256": manifest_hash,
                      "coordinate_size": [WIDTH, HEIGHT]}:
            raise ValueError("冻结候选未绑定本次录像清单及标准画幅")
        for sample in replay(plan, manifest):
            line = source.readline(65537)
            if not line or len(line) > 65536:
                raise ValueError("冻结候选缺帧或记录过长")
            row = json.loads(line)
            expected = {"channel": sample.channel, "epoch": sample.epoch, "seq": sample.seq,
                        "pts": [sample.pts.numerator, sample.pts.denominator]}
            if not isinstance(row, dict) or row.keys() != {*expected, "boxes"} or any(
                    row[key] != value for key, value in expected.items()):
                raise ValueError("冻结检测与源帧不一致")
            boxes = row["boxes"]
            if not isinstance(boxes, list) or len(boxes) > 200:
                raise ValueError("候选数量无效")
            # 核查保留这张原画幅，只有送入正式引擎的冻结候选才使用标准坐标。
            yield replace(sample, boxes=tuple(_box(value) for value in boxes))
        if source.read(1):
            raise ValueError("冻结候选包含未对应源帧的额外记录")


def export_review(plan: Plan, frames: Iterable[Sample], output: Path, *, detector: Detector | None = None,
                  mode: str = "frozen", input_digest: str = "") -> Path:
    """同一引擎生成逐帧核查包和独立业务账本；不读取或覆盖正式数据库。"""
    plan.scheduled_end()
    if plan.route or mode not in ("frozen", "inference") or (mode == "inference") != (detector is not None):
        raise ValueError("本批核查仅支持明确的单镜回放模式")
    output.mkdir(mode=0o700, parents=False, exist_ok=False)
    audit = io.StringIO()
    live = ReviewAnalysis(plan, home=output)
    rows: list[dict[str, object]] = []
    total = 0
    with Store(output / "review.sqlite", plan.shop, plan.gateway) as store:
        engine = Engine(plan, store, detector, audit=audit, analysis=live)
        for sample in frames:
            channel = plan.channels[sample.channel]
            size = channel.size if sample.native else (WIDTH, HEIGHT)
            if sample.detail or len(sample.pixels) != native_length(*size) * 2:
                # native_length 是 I420 帧的字节数；本核查器与检测器使用 BGR24。
                raise ValueError("核查需要与声明画幅一致的同帧真实图像")
            pixels = mask(channel, sample.pixels, native=sample.native)
            candidate = (replace(sample, pixels=standard_image(channel, pixels), native=False)
                         if detector is None and sample.native else sample)
            # 离线推理可能慢于实时短租约。持有本帧订阅直到取回结果，避免把计算
            # 耗时误报为识别缺测；订阅只持有内存事件，不连接摄像头或本机服务。
            event = live.subscribe(sample.channel, sample.epoch, True)
            try:
                live.cut(sample.channel)
                engine.push(candidate)
                item = live.read(sample.channel, sample.epoch, True)
            finally:
                live.unsubscribe(sample.channel, event)
            width, height = size
            ok, encoded = cv2.imencode(".jpg", np.frombuffer(pixels, np.uint8).reshape(height, width, 3),
                                       [cv2.IMWRITE_JPEG_QUALITY, 80])
            if not ok:
                raise ValueError("核查图像编码失败")
            image = "data:image/jpeg;base64," + base64.b64encode(encoded).decode("ascii")
            if len(image) > _IMAGE_LIMIT:
                raise ValueError("单帧核查图像超过16MB")
            row: dict[str, object] = {
                "channel": sample.channel, "seq": sample.seq, "at": sample.utc,
                "pts": {"num": str(sample.pts.numerator), "den": sample.pts.denominator},
                "status": "observed" if item else "unavailable",
                "image": image, "imageSize": list(size),
                "boxes": list(item.boxes) if item else [],
            }
            if item:
                row["analysisVersion"] = 2
                row["tracking"] = item.tracking
            total += len(json.dumps(row, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8"))
            if total > _LIMIT or len(rows) >= 9000:
                raise ValueError("核查包过大，请分段导出，不截掉后续帧冒充完整回放")
            rows.append(row)
        if not rows:
            raise ValueError("没有可核查帧")
        engine.finish(plan.scheduled_end())
        summary = store.rows(plan.start, plan.scheduled_end())
    document = {
        "schema": "tracking-review-v2", "revision": revision(), "mode": mode, "inputDigest": input_digest,
        "channels": {key: {"label": channel.label or key, "ruleVersion": channel.version,
                           "sourceSize": list(channel.size), "positionVerified": bool(channel.position_regions)}
                     for key, channel in plan.channels.items()},
        "frames": rows, "events": [json.loads(line) for line in audit.getvalue().splitlines()
                                    if json.loads(line)["kind"] != "sample"], "summary": summary,
    }
    serialized = json.dumps(document, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
    if len(serialized) > _LIMIT:
        raise ValueError("含业务账本的完整核查包超过64MB，请分段导出")
    target = output / "review.json"
    with target.open("xb") as handle:
        handle.write(serialized)
    target.chmod(0o600)
    return target


def main() -> None:
    """显式选择重新推理或冻结候选，核查包不会发送到任何服务器。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True, help="尚不存在的独立私有目录")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--model", type=Path, help="与正式检测器相同的固定 XML 工件")
    group.add_argument("--frozen", type=Path, help="绑定录像清单、逐帧 PTS 的标准坐标候选 JSONL")
    args = parser.parse_args()
    os.umask(0o077)
    plan = load_plan(args.config)
    with ExitStack() as stack:
        detector = stack.enter_context(Detector(args.model, sizes={c.size for c in plan.channels.values()})) if args.model else None
        source = args.model if args.model else args.frozen
        with source.open("rb") as handle:
            digest = file_digest(handle, "sha256").hexdigest()
        frames = replay(plan, args.manifest) if detector else frozen_frames(plan, args.manifest, args.frozen)
        target = export_review(plan, frames, args.output, detector=detector,
                               mode="inference" if detector else "frozen", input_digest=digest)
    print(target)


if __name__ == "__main__":
    main()
