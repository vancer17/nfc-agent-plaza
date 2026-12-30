"""C1 商户创作的单次执行入口。任务路径由受信任的服务端提供，原片在隔离进程内只读。"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from typing import Any, Iterator, TYPE_CHECKING

if TYPE_CHECKING:
    from open_storyline.config import Settings

ROOT = Path(os.environ.get("C1_STORYLINE_HOME", Path.home() / ".local/share/c1-storyline"))
UPSTREAM = ROOT / "upstream"
FONT = Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc")


def stage_files(job: dict[str, Any], work: Path) -> dict[str, dict[str, str]]:
    """将已授权的文件放在本任务独有的媒体区，避免原始路径和文件名进入工具调用。"""
    media = work / "media"
    media.mkdir()
    sources = {}
    extensions = {
        "video/mp4": ".mp4",
        "video/quicktime": ".mov",
        "video/webm": ".mkv",
        "image/jpeg": ".jpg",
        "image/png": ".png",
        "image/webp": ".webp",
    }
    for index, asset in enumerate(job["assets"], 1):
        source = Path(asset["path"])
        suffix = extensions.get(asset.get("mimeType"), source.suffix.lower())
        if suffix == ".webm":
            suffix = ".mkv"
        if not source.is_absolute() or not source.is_file() or source.is_symlink():
            raise ValueError("素材路径无效")
        if suffix not in {".mp4", ".mov", ".mkv", ".jpg", ".jpeg", ".png", ".webp", ".avi"}:
            raise ValueError("素材类型无效")
        name = f"m{index}{suffix}"
        shutil.copyfile(source, media / name)
        sources[name] = {"id": asset["id"], "name": asset["name"][:120]}
    if len({source["id"] for source in sources.values()}) != len(sources):
        raise ValueError("重复的素材标识")
    return sources


def save_json(path: Path, data: dict[str, Any] | list[dict[str, str]]) -> None:
    """在同一文件系统内原子提交，result.json 是交付完成的最后一项。"""
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False), encoding="utf-8")
    temp.replace(path)


@contextlib.contextmanager
def workspace() -> Iterator[Settings]:
    """装配一次性的运行环境，进程退出时回收本次剪辑的所有工作文件。"""
    os.umask(0o077)
    os.environ.update({
        "OMP_NUM_THREADS": "2", "MKL_NUM_THREADS": "2", "OPENBLAS_NUM_THREADS": "1",
        "IMAGEIO_FFMPEG_EXE": "ffmpeg", "FFMPEG_BINARY": "ffmpeg",
        "LANGCHAIN_TRACING_V2": "false", "LANGSMITH_TRACING": "false",
    })
    logging.disable()
    sys.dont_write_bytecode = True
    sys.path[:0] = [str(UPSTREAM / "src"), str(UPSTREAM)]
    with tempfile.TemporaryDirectory(prefix="c1-") as directory, contextlib.chdir(directory):
        work = Path(directory)
        (work / "prompts").symlink_to(UPSTREAM / "prompts", target_is_directory=True)
        (work / "skills").mkdir()
        if not FONT.is_file():
            raise FileNotFoundError("缺少中文字体")
        fonts = {"Noto": FONT, "NotoBold": FONT.with_name("NotoSansCJK-Bold.ttc"),
                 "NotoSerif": FONT.with_name("NotoSerifCJK-Regular.ttc")}
        save_json(work / "font.json", [{"font_name": name, "font_path": str(file)}
                                       for name, file in fonts.items() if file.is_file()])
        from open_storyline.config import load_settings

        cfg = load_settings(UPSTREAM / "config.toml")
        cfg.developer.developer_mode = False
        cfg.project.media_dir = work / "media"
        cfg.project.outputs_dir = work / "artifacts"
        cfg.local_mcp_server.server_cache_dir = str(work / "cache")
        cfg.skills.skill_dir = work / "skills"
        cfg.recommend_text.font_info_path = work / "font.json"
        yield cfg


def main() -> None:
    """装配运行配置。上游调试日志可能含工具内容，仅转发节点进度。"""
    # 只限制当前执行进程及其子进程。MoviePy 与 FFmpeg 的自动线程数继承可用 CPU 范围。
    os.sched_setaffinity(0, sorted(os.sched_getaffinity(0))[:2])
    if sys.argv[1] == "--check":
        # 必须在实际的文件系统隔离环境中启动，宿主机可用不代表沙箱里的动态库齐全。
        for tool in ("ffmpeg", "ffprobe"):
            subprocess.run([tool, "-version"], check=True, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=10)
    with workspace() as cfg:
        if sys.argv[1] == "--check":
            from studio import check

            asyncio.run(check(cfg))
            return

        key = os.environ.pop("C1_MODEL_API_KEY", "")
        url = os.environ.get("C1_MODEL_BASE_URL", "https://dashscope.aliyuncs.com/compatible-mode/v1")
        for model in (cfg.llm, cfg.vlm):
            model.api_key = key
            model.base_url = url
            model.timeout = 75
            model.max_retries = 1
        cfg.llm.model = os.environ.get("C1_MODEL", "qwen-plus")
        cfg.vlm.model = os.environ.get("C1_VISION_MODEL", "qwen3-vl-plus")
        job = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
        output = Path(job["outputDir"])
        if not output.is_absolute() or output.is_symlink():
            raise ValueError("交付路径无效")
        output.mkdir(mode=0o700, parents=True, exist_ok=True)
        if any((output / name).exists() for name in ["result.json", "video.mp4", "snapshot.json"]):
            raise FileExistsError("禁止写入已有版本")
        if job.get("generateOnly") is True:
            # 生成任务只交付原始素材。后续编排失败不能影响已交给父进程的文件。
            from generation import generate_approved

            if not job.get("approved") or job.get("readOnly") or job.get("speech") or job.get("sound") or job.get("publish"):
                raise ValueError("生成任务缺少有效授权或混入其他操作")
            print("generate_approved", file=sys.__stdout__, flush=True)
            generated = asyncio.run(generate_approved(job, key, output, cfg))
            if generated is not None:
                save_json(output / "result.json", {"generated": [generated]})
            return
        if job.get("transcribeCloud"):
            import httpx
            from cloud_audio import endpoint, transcribe

            async def recognize() -> dict[str, Any]:
                async with httpx.AsyncClient(timeout=120, follow_redirects=False, trust_env=False) as client:
                    preview = job["preview"]
                    api = endpoint(os.environ["C1_BAILIAN_WORKSPACE_ID"])
                    return await transcribe(client, api, key, Path(preview["path"]), preview["durationMs"], output)

            save_json(output / "result.json", asyncio.run(recognize()))
            return
        if job.get("musicPreview") and not job.get("approved"):
            from generation import quote, MediaRequest

            duration = max(10, min(600, round(job["preview"]["durationMs"]/1000)))
            proposal = quote(MediaRequest(kind="music", prompt=job["prompt"], previewOnly=True, seconds=duration))
            save_json(output / "result.json", {"proposal": proposal, "reply": "待确认配乐。"})
            return
        # 编排阶段只能引用已归档的素材，绝不消费生成授权或向供应商补发请求。
        approved = job.get("approved")
        if approved and not any(item["id"] == approved["assetId"] and item.get("kind", "music") == approved["kind"]
                                for item in (job.get("music") if approved["kind"] == "music" else job.get("generated")) or []):
            raise ValueError("未提供已生成的授权素材")
        sources = stage_files(job, Path.cwd())
        if job.get("variant") and not job["variant"]["creative"]:
            from variants import variant_request
            result, snapshot, video = asyncio.run(variant_request(cfg, job, sources))
        elif job.get("speech"):
            from speech import speech_request
            result, snapshot, video = asyncio.run(speech_request(cfg, job, sources, ROOT / "c1-asr"))
        elif job.get("sound"):
            from sound import sound_request
            result, snapshot, video = asyncio.run(sound_request(cfg, job, sources))
        else:
            from studio import create

            result, snapshot, video = asyncio.run(create(cfg, job, sources))
        if approved and not result.get("failure") and (not snapshot or not video):
            raise RuntimeError("已生成的素材未能加入成片")
        if snapshot and video:
            shutil.copyfile(video, output / "video.mp4")
            save_json(output / "snapshot.json", snapshot)
        save_json(output / "result.json", result)


if __name__ == "__main__":
    try:
        with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            main()
    except Exception as exc:
        # 上游异常文本可能包含文件路径、用户输入及服务端配置，不直接交给客户端。
        kind = type(exc).__name__
        if sys.argv[1] != "--check":
            print("c1_error:" + json.dumps({"stage": "assistant", "errorType": kind, "attempt": 1}),
                  file=sys.__stdout__, flush=True)
        if isinstance(exc, subprocess.CalledProcessError) and sys.argv[1] == "--check":
            kind += f" {exc.cmd[0]} exit={exc.returncode}"
        print(f"C1 Storyline failed ({kind})", file=sys.stderr)
        sys.exit(1)
