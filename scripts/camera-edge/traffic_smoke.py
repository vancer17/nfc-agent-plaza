"""P1 双路功能烟测。合成源与临时计划固定各1fps，服务实际加载 CPU 检测器。

临时 Unix 套接字模拟 P0 长订阅；此测试不承担正式双路各5fps的现场容量验收。
"""

import argparse
import asyncio
import json
import os
import socket
import sys
import tempfile
import time
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path

from traffic import Store

_SIZE = (1280, 720)  # P0 授权原画幅，与订阅响应一致。
_SECONDS = 16  # 完整计划秒，预留两秒供子进程加载模型。
_FPS = 1  # 合成源及测试计划的固定采样率，适用于低核数 CPU CI；不修改生产规格。
_STEP = 1_000_000_000 // _FPS  # 两个合成样本之间的纳秒数。
_OFF, _BACK = 7, 10  # 故障路暂停和切代恢复的相对计划秒。
_COLORS = {
    "steady": bytes((140, 140, 140)),  # 不受影响的灰色对照路。
    "interrupted": bytes((255, 0, 0)),  # 中途断流的蓝色通道。
}


def _require(ok: bool, message: str) -> None:
    """验收失败时即使解释器开启优化也必须令进程退出失败。"""
    if not ok:
        raise RuntimeError(message)


def _frame(key: str, after: str, start: int) -> tuple[dict[str, object], bytes]:
    """构造新鲜可核对的 UTC、PTS 和单调时钟，断流时不提供上一帧或空图像。

    :param key: 正常或故障通道。
    :param after: 已消费游标。
    :param start: 计划开始的 UTC 秒。
    :returns: 订阅响应元数据和原画幅 BGR24 数据。
    """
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
    width, height = _SIZE
    image = _COLORS[key] * (width * height)
    return {
        "ok": True, "channel_id": key, "source_id": f"source-{key}",
        "width": width, "height": height, "source_width": width, "source_height": height,
        "pixel_format": "bgr24", "cursor": cursor, "seq": seq, "epoch": epoch,
        "pts": (seq - 1) * (90_000 // _FPS), "time_base": [1, 90_000],
        "observed_utc": datetime.fromtimestamp(start + index / _FPS, UTC).isoformat(),
        "recv_mono_ns": ready - 1_000_000, "ready_mono_ns": ready,
        "fps": _FPS, "configured_fps": _FPS, "quality": "normal", "length": len(image),
    }, image


async def _run(root: Path, model: Path, start: int) -> None:
    """在唯一私有运行目录服务公开订阅请求，要求子进程在计划结束后自行释放资源。

    :param root: 当前验收的私有临时目录。
    :param model: 经锁定的本机检测模型 XML 路径。
    :param start: 计划开始的 UTC 秒。
    """
    config = root / "plan.json"
    config.write_text(json.dumps({
        "shop": "sample", "gateway": "local", "start": start, "end": start + _SECONDS,
        "channels": [{"id": key, "source_id": f"source-{key}", "fps": _FPS,
                      "size": _SIZE, "revision": 1, "authorized": True} for key in _COLORS],
    }))
    runtime = root / "run"
    runtime.mkdir(mode=0o700)
    command = [sys.executable, "-B", "-m", "traffic", "--config", str(config), "--db", str(root / "data.db"),
               "--model", str(model), "serve", "--runtime", str(runtime)]
    observed: set[tuple[str, str]] = set()
    subscriptions: Counter[str] = Counter()

    async def stream(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        """对每次握手连续发送新帧，故障时关闭该代连接。

        :param reader: 仅消费一次请求。
        :param writer: 按输入时钟发送。
        :returns: 到期或断开时结束。
        """
        try:
            request = json.loads(await reader.readline())
            key, after = request["channel_id"], request["after"]
            _require(key in _COLORS and request["op"] == "subscribe", "订阅参数异常")
            _require(request.get("format") == "native", "正式分析必须订阅原画幅")
            subscriptions[key] += 1
            while time.time() < start + _SECONDS:
                meta, pixels = _frame(key, after, start)
                if meta.get("reason") == "unavailable":
                    break
                if pixels:
                    writer.write(json.dumps(meta).encode() + b"\n" + pixels)
                    await writer.drain()
                    after = meta["cursor"]
                    observed.add((key, str(meta["epoch"])))
                await asyncio.sleep((_STEP - (time.time_ns() - start * 10**9) % _STEP) / 1e9)
            else:
                # 正常源保持连接，由消费者按计划结束主动退出，避免模拟 EOF 与截止点竞态。
                await reader.read()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            writer.close()

    path = runtime / "edge.sock"
    async with await asyncio.start_unix_server(stream, path=path):
        path.chmod(0o600)
        process = await asyncio.create_subprocess_exec(*command, stdin=asyncio.subprocess.DEVNULL, env={
            **os.environ, "HOME": str(root), "MPLBACKEND": "Agg", "OPENBLAS_NUM_THREADS": "1",
            "OMP_NUM_THREADS": "1", "XDG_CACHE_HOME": str(root / "cache"),
        })
        try:
            _require(await asyncio.wait_for(process.wait(), _SECONDS + 10) == 0, "实时客流服务退出失败")
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
    _require(subscriptions["steady"] == 1, "正常通道应只握手一次")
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
            _require(not sum(quality[name] for name in ("failed", "invalid", "clock")),
                     f"分析链发生异常 channel={key} quality={dict(quality)}")
            _require(quality["frames"] >= _FPS * (expected_seconds - 4), "未完成真实帧分析")
            if key == "interrupted":
                _require(quality["unavailable"] > 0, "缺少断流质量记录")
            final = store.resume(key)
            expected = "first." if key == "steady" else "second."
            _require(final is not None and final[0] == start + _SECONDS - 1 and final[1].startswith(expected),
                     "没有提交到计划末尾或使用了过期游标")
            print(json.dumps({"channel": key, "test_fps": _FPS, "valid_seconds": valid[key], "quality": quality}))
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
        asyncio.run(_run(root, args.model.absolute(), start))
        _verify(root / "data.db", start)


if __name__ == "__main__":
    main()
