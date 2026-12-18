"""P1 离线双路黑盒验收。临时 Unix 套接字模拟 P0 的最新帧协议，服务实际加载 CPU 检测器。"""

import argparse
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path

from camera_edge.decoder import HEIGHT, WIDTH
from traffic.store import Store

_SECONDS = 16  # 完整计划秒，预留两秒供子进程加载模型。
_FPS = 5  # 每路目标帧率。
_STEP = 1_000_000_000 // _FPS  # 两个合成样本之间的纳秒数。
_OFF, _BACK = 7, 10  # 故障路暂停和切代恢复的相对计划秒。
_COLORS = {
    "steady": bytes((140, 140, 140)) * (WIDTH * HEIGHT),  # 不受影响的灰色对照路。
    "interrupted": bytes((255, 0, 0)) * (WIDTH * HEIGHT),  # 中途断流的蓝色通道。
}


def _require(ok: bool, message: str) -> None:
    """验收失败时即使解释器开启优化也必须令进程退出失败。"""
    if not ok:
        raise RuntimeError(message)


def _frame(key: str, after: str, start: int) -> tuple[dict[str, object], bytes]:
    """构造新鲜可核对的 UTC、PTS 和单调时钟，断流时不提供上一帧或空图像。"""
    elapsed = time.time_ns() - start * 1_000_000_000
    index, age = divmod(elapsed, _STEP)
    if key == "interrupted" and _OFF * _FPS <= index < _BACK * _FPS:
        return {"ok": False, "reason": "unavailable"}, b""
    restarted = key == "interrupted" and index >= _BACK * _FPS
    epoch = "second" if restarted else "first"
    seq = index + 1 - (_BACK * _FPS if restarted else 0)
    cursor = f"{epoch}.{seq}"
    if cursor == after:
        return {"ok": False, "reason": "unchanged"}, b""
    ready = time.monotonic_ns() - age
    image = _COLORS[key]
    return {
        "ok": True, "channel_id": key, "source_id": f"source-{key}",
        "width": WIDTH, "height": HEIGHT, "source_width": 1280, "source_height": 720,
        "pixel_format": "bgr24", "cursor": cursor, "seq": seq, "epoch": epoch,
        "pts": (seq - 1) * (90_000 // _FPS), "time_base": [1, 90_000],
        "observed_utc": datetime.fromtimestamp(start + index / _FPS, UTC).isoformat(),
        "recv_mono_ns": ready - 1_000_000, "ready_mono_ns": ready,
        "fps": _FPS, "configured_fps": _FPS, "quality": "normal", "length": len(image),
    }, image


def _run(root: Path, model: Path, start: int) -> None:
    """在唯一私有运行目录服务公开订阅请求，要求子进程在计划结束后自行释放资源。"""
    config = root / "plan.json"
    config.write_text(json.dumps({
        "shop": "sample", "gateway": "local", "start": start, "end": start + _SECONDS,
        "channels": [{"id": key, "source_id": f"source-{key}", "fps": _FPS,
                      "size": [1280, 720], "revision": 1, "authorized": True} for key in _COLORS],
    }))
    runtime = root / "run"
    runtime.mkdir(mode=0o700)
    command = [sys.executable, "-B", "-m", "traffic", "--config", str(config), "--db", str(root / "data.db"),
               "--model", str(model), "serve", "--runtime", str(runtime)]
    observed: set[tuple[str, str]] = set()
    with socket.socket(socket.AF_UNIX) as listener:
        path = runtime / "edge.sock"
        listener.bind(str(path))
        path.chmod(0o600)
        listener.listen(8)
        listener.settimeout(0.2)
        deadline = time.monotonic() + _SECONDS + 10
        with subprocess.Popen(command, stdin=subprocess.DEVNULL, env={
            **os.environ, "HOME": str(root), "MPLBACKEND": "Agg", "OPENBLAS_NUM_THREADS": "1",
            "OMP_NUM_THREADS": "1", "XDG_CACHE_HOME": str(root / "cache"),
        }) as process:
            try:
                while process.poll() is None:
                    _require(time.monotonic() < deadline, "计划到期后服务未退出")
                    try:
                        client, _ = listener.accept()
                    except TimeoutError:
                        continue
                    with client, client.makefile("rb") as reader:
                        client.settimeout(1)
                        request = json.loads(reader.readline(1024))
                        key, after = request["channel"], request["after"]
                        _require(key in _COLORS and isinstance(after, str), "订阅参数异常")
                        if after:
                            observed.add((key, after.partition(".")[0]))
                        meta, pixels = _frame(key, after, start)
                        try:
                            client.sendall(json.dumps(meta).encode() + b"\n" + pixels)
                        except (BrokenPipeError, ConnectionResetError):
                            _require(time.time() >= start + _SECONDS, "服务提前停止消费")
                _require(process.returncode == 0, "实时客流服务退出失败")
            finally:
                if process.poll() is None:
                    process.kill()
    _require(observed == {("steady", "first"), ("interrupted", "first"), ("interrupted", "second")},
             "缺少故障前、恢复后或对照通道的消费游标")


def _verify(path: Path, start: int) -> None:
    """通过正式仓储核对计划分母、真实零值、断流缺测、恢复游标和待发修订。"""
    with Store(path, "sample", "local") as store:
        batches = store.batch(8)
        _require(len(batches) == store.pending() > 0, "待发修订缺失")
        valid: dict[str, float] = {}
        for key in _COLORS:
            records = [bucket for bucket in batches if bucket.channel == key]
            _require(sum(b.planned_seconds for b in records) == _SECONDS, "启动或断流导致计划分母缩水")
            valid[key] = sum(b.valid_seconds for b in records)
            expected_seconds = _SECONDS - (_BACK - _OFF if key == "interrupted" else 0)
            _require(valid[key] >= expected_seconds - 4, "没有足够的有效推理秒")
            quality: Counter[str] = Counter()
            for bucket in records:
                quality.update(bucket.quality)
                row = bucket.report(store.shop, store.gateway)
                _require(row["average"] == (0. if bucket.valid_seconds else None), "缺测和零人数混淆")
                _require(row["in"] is None and row["dwell_count"] is None, "默认视野产生未标定事件")
            _require(not sum(quality[name] for name in ("failed", "invalid", "clock")), "分析链发生异常")
            _require(quality["frames"] >= _FPS * (expected_seconds - 4), "未完成真实帧分析")
            if key == "interrupted":
                _require(quality["unavailable"] > 0, "缺少断流质量记录")
            final = store.resume(key)
            expected = "first." if key == "steady" else "second."
            _require(final is not None and final[0] == start + _SECONDS - 1 and final[1].startswith(expected),
                     "没有提交到计划末尾或使用了过期游标")
            print(json.dumps({"channel": key, "valid_seconds": valid[key], "quality": quality}))
        _require(valid["interrupted"] <= _SECONDS - (_BACK - _OFF)
                 and valid["steady"] >= valid["interrupted"] + 1, "故障被补零或影响了正常通道")


def main() -> None:
    """仅允许独立回环命名空间，所有临时配置、测试数据库和套接字随测试结束清理。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", type=Path)
    args = parser.parse_args()
    _require({name for _, name in socket.if_nameindex()} == {"lo"}, "请在独立回环网络命名空间运行")
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="traffic-") as directory:
        root = Path(directory)
        start = int(time.time()) + 2
        _run(root, args.model.absolute(), start)
        _verify(root / "data.db", start)


if __name__ == "__main__":
    main()
