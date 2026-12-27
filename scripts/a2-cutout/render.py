"""用 cuttingfloor 上游的 MODNet/BiRefNet 本地程序处理一个剪辑区间，保留声音。"""
import argparse
import ctypes
import json
import os
import re
import subprocess
import signal
import sys
from pathlib import Path


def terminate_with_parent(expected_pid):
    if sys.platform == "darwin":
        # macOS 由站点作业的独立进程组统一回收，不提供 Linux 的 prctl。
        if os.getppid() != expected_pid:
            os.kill(os.getpid(), signal.SIGKILL)
        return
    # Debian 子进程随父进程终止。即使站点工作进程被 SIGKILL，旧模型也不会继续占用内存。
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(1, signal.SIGKILL, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "无法设置父进程退出信号")
    if os.getppid() != expected_pid:
        os.kill(os.getpid(), signal.SIGKILL)


def media_info(path):
    cmd = ["ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe", "-select_streams", "v:0",
           "-show_entries", "stream=width,height", "-of", "json", path]
    stream = json.loads(subprocess.check_output(cmd))["streams"][0]
    return int(stream["width"]), int(stream["height"])


def mask_pipeline(root, subject, width, height):
    if subject == "people":
        ratio = width / height
        name, w, h = ("portrait", 288, 512) if ratio < 0.77 else ("landscape", 512, 288) if ratio > 1.3 else ("square", 512, 512)
        model = ["cf-vision", "matte", str(root / "models" / f"modnet-{name}.onnx"), str(w), str(h), "0.15"]
    else:
        factor = min(1, 1024 / max(width, height))
        w, h = (max(2, round(x * factor / 2) * 2) for x in (width, height))
        model = ["cf-segment", str(root / "models/birefnet-lite.onnx"), str(w), str(h), "0.15", "4"]
    model[0] = str(root / "bin" / model[0])
    return w, h, model


class NoForeground(Exception):
    pass


def transfer_masks(source, dest, size, expected):
    # 线性流式检查，内存只保留一个遮罩。量化清晰区域，不将置信度极低的噪点算作主体。
    threshold = bytes([0] * 96 + [1] * 160)
    count = present = 0
    try:
        while mask := source.read(size):
            if len(mask) != size:
                raise RuntimeError("遮罩截断")
            count += 1
            present += mask.translate(threshold).count(1) >= max(1, size // 200)
            dest.write(mask)
    finally:
        dest.close()
        source.close()
    if count != expected:
        raise RuntimeError("模型生成的遮罩数量不完整")
    if present < max(1, (count + 9) // 10):
        raise NoForeground("当前片段未识别到足够清晰的主体")


def render(args):
    # 原文件和背景图均由服务端根据授权 ID 解析。模型程序从 stdin 接收像素，不会接触用户路径。
    terminate_with_parent(os.getppid())
    os.umask(0o077)
    os.nice(8)
    if hasattr(os, "sched_setaffinity"):
        cpus = sorted(os.sched_getaffinity(0))
        os.sched_setaffinity(0, cpus[:min(4, len(cpus))])
    width, height = media_info(args.source)
    width, height = width // 2 * 2, height // 2 * 2
    w, h, runner = mask_pipeline(Path(args.runtime), args.subject, width, height)
    base = ["ffmpeg", "-hide_banner", "-nostdin", "-v", "error", "-filter_threads", "2", "-filter_complex_threads", "2"]
    file_input = ["-protocol_whitelist", "file,pipe", "-threads", "2"]
    # 由音轨结束时间取整的已发布作品可能比视频多一帧。向前预读保证最后一帧也可独立截取。
    read_from = max(args.start - 30, 0)
    skip = args.start - read_from
    start = f"{read_from / 30:.8f}"
    clip = (f"fps=30,tpad=stop_mode=clone:stop_duration=0.1,"
            f"trim=start_frame={skip}:end_frame={skip + args.frames},setpts=PTS-STARTPTS")
    duration = f"{args.frames / 30:.8f}"
    source = [*file_input, "-ss", start, "-i", args.source]
    # 商品模型固定以 1024² 推理。每五帧取一张遮罩并按时间线性插值，输出画面始终保留所有原始运动帧。
    stride = 5 if args.subject == "product" else 1
    samples = (args.frames + stride - 1) // stride
    selection = f",select='not(mod(n,{stride}))'" if stride > 1 else ""
    alpha = ("tpad=stop_mode=clone:stop_duration=0.4,"
             "framerate=fps=30:interp_start=0:interp_end=255:flags=0,") if stride > 1 else ""
    decode = [*base, *source, "-an", "-vf", f"{clip}{selection},scale={w}:{h}:flags=area,format=bgr24",
              "-fps_mode", "passthrough", "-frames:v", str(samples), "-f", "rawvideo", "-threads", "1", "pipe:1"]
    if args.color:
        if not re.fullmatch(r"#[0-9a-fA-F]{6}", args.color):
            raise ValueError("背景颜色格式错误")
        background = ["-f", "lavfi", "-i", f"color=c=0x{args.color[1:]}:s={width}x{height}:r=30"]
    else:
        background = [*file_input, "-loop", "1", "-framerate", "30", "-i", args.background]
    filters = (f"[0:v]{clip},scale={width}:{height},setsar=1[v];"
               f"[1:v]{alpha}trim=end_frame={args.frames},scale={width}:{height}:flags=bicubic,format=gray,setpts=PTS-STARTPTS[a];"
               "[v][a]alphamerge=shortest=1[fg];"
               f"[2:v]scale={width}:{height}:force_original_aspect_ratio=increase,crop={width}:{height},setsar=1,format=yuv420p[bg];"
               "[bg][fg]overlay=shortest=1,format=yuv420p[out]")
    encode = [*base, "-y", *source, "-f", "rawvideo", "-pix_fmt", "gray", "-video_size", f"{w}x{h}",
              "-framerate", str(30 // stride), "-i", "pipe:0", *background, "-filter_complex", filters,
              "-map", "[out]", "-map", "0:a:0?", "-af", f"atrim=start={skip / 30:.8f},asetpts=PTS-STARTPTS", "-t", duration, "-map_metadata", "-1", "-map_chapters", "-1",
              "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-threads", "2", "-c:a", "aac",
              "-movflags", "+faststart", args.output]
    workers = []
    parent = os.getpid()
    def attach_to_renderer():
        terminate_with_parent(parent)
    try:
        workers.append(subprocess.Popen(decode, stdout=subprocess.PIPE, preexec_fn=attach_to_renderer))
        workers.append(subprocess.Popen(runner, stdin=workers[0].stdout, stdout=subprocess.PIPE, preexec_fn=attach_to_renderer))
        workers[0].stdout.close()
        workers.append(subprocess.Popen(encode, stdin=subprocess.PIPE, preexec_fn=attach_to_renderer))
        transfer_masks(workers[1].stdout, workers[2].stdin, w * h, samples)
        # 如编码失败，及时终止解码器及模型，避免管道互相等待。
        if workers[2].wait() != 0:
            raise RuntimeError("视频合成失败")
        if workers[1].wait() != 0 or workers[0].wait() != 0:
            raise RuntimeError("前景遮罩处理失败")
    finally:
        for worker in workers:
            if worker.poll() is None:
                worker.kill()
            worker.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--runtime", required=True)
    parser.add_argument("--subject", choices=["people", "product"], required=True)
    parser.add_argument("--start", type=int, required=True)
    parser.add_argument("--frames", type=int, required=True)
    bg = parser.add_mutually_exclusive_group(required=True)
    bg.add_argument("--background")
    bg.add_argument("--color")
    config = parser.parse_args()
    if config.start < 0 or not 1 <= config.frames <= 1800:
        parser.error("剪辑区间无效")
    try:
        render(config)
    except NoForeground as error:
        parser.exit(3, str(error) + "\n")
