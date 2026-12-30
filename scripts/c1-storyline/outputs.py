"""C1 通用计算素材交接。仅接受有界的原始像素和采样，不信任沙箱给出的路径、文件格式或素材编号。"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import struct
import subprocess
from typing import Any
from uuid import uuid4
import wave

from PIL import Image

# 两个零尺寸区分正式素材和原有的 RGB 回看帧。尺寸、速率、载荷长度、名称长度均须由宿主重新核验。
HEADER = struct.Struct(">cHHIIH")
MAX_ITEMS = 4
MAX_BODY = 24 * 1024 * 1024
MAX_DIMENSION = 2048
MAX_SECONDS = 15
MAX_VIDEO_SECONDS = 5

OUTPUT_BOOT = r'''
def deliver(name, value, *, rate=None, fps=None, shot=False):
    """导出一项明确要交付或入片的素材。仅发送像素或 PCM，不交出文件名。"""
    title = name.strip().encode("utf-8")
    if rate is not None:
        tag, w, h, speed = b'A', 0, 0, rate
        data = bytes(value)
    elif fps is not None:
        tag, speed = b'V', fps
        frames = list(value)
        w, h = frames[0].size
        if not all(frame.size == (w, h) for frame in frames):
            raise ValueError("画面尺寸不一致")
        data = b''.join(frame.convert('RGB').tobytes() for frame in frames)
    else:
        tag, speed = (b'I' if shot else b'D'), 0
        w, h = value.size
        data = value.convert('RGBA').tobytes()
    sys.stdout.buffer.write(b'\0\0\0\0\0' + struct.pack('>cHHIIH', tag, w, h, speed, len(data), len(title)) + title + data)
    sys.stdout.buffer.flush()
'''


@dataclass(frozen=True)
class RawMedia:
    """完整读取并校验后才允许进入可信编码器的原始信号。"""

    kind: str
    name: str
    width: int
    height: int
    rate: int
    body: bytes

    def write(self, directory: Path) -> dict[str, Any]:
        """以系统签发的 ID 命名，统一编码为透明 PNG、单声道 WAV 或无声 H.264 短片。"""
        key = "c-" + str(uuid4())
        directory.mkdir(mode=0o700, exist_ok=True)
        item: dict[str, Any] = {"id": key, "kind": self.kind, "name": self.name}
        if self.kind == "effect":
            with wave.open(str(directory / (key + ".wav")), "wb") as wav:
                wav.setparams((1, 2, self.rate, 0, "NONE", ""))
                wav.writeframes(self.body)
            item["durationMs"] = len(self.body) * 500 // self.rate
            return item
        item.update(width=self.width, height=self.height)
        if self.kind == "transition":
            file = directory / (key + ".mp4")
            try:
                subprocess.run([
                    "ffmpeg", "-nostdin", "-n", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
                    "-video_size", f"{self.width}x{self.height}", "-framerate", str(self.rate), "-i", "pipe:0",
                    "-an", "-c:v", "libx264", "-threads", "2", "-preset", "veryfast", "-pix_fmt", "yuv420p",
                    "-movflags", "+faststart", str(file),
                ], input=self.body, timeout=15, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
                file.unlink(missing_ok=True)
                raise ValueError("短片编码失败，请减小尺寸或帧数") from error
            item["durationMs"] = len(self.body) * 1000 // (self.width * self.height * 3 * self.rate)
        else:
            image = Image.frombytes("RGBA", (self.width, self.height), self.body)
            image.save(directory / (key + ".png"), format="PNG")
        return item


def parse_media(data: bytes, offset: int) -> tuple[RawMedia, int]:
    """尺寸、帧数、采样频率、总字节数交叉校验，截断或混入任意容器均不能作为媒体解码。"""
    if offset + HEADER.size > len(data):
        raise ValueError("素材头不完整")
    tag, width, height, speed, size, length = HEADER.unpack_from(data, offset)
    offset += HEADER.size
    start = offset + length
    end = start + size
    if not (0 < length <= 180 and 0 < size <= MAX_BODY and end <= len(data)):
        raise ValueError("素材过大、名称过长或数据不完整")
    try:
        name = data[offset:start].decode("utf-8").strip()
    except UnicodeDecodeError as error:
        raise ValueError("请使用有效的素材名称") from error
    if not name or not name.isprintable() or "/" in name or "\\" in name:
        raise ValueError("请为素材提供简单的名称")
    if tag == b"A":
        if (width or height or speed not in (8000, 16000, 22050, 24000, 32000, 44100, 48000)
                or size % 2 or not speed // 25 <= size <= speed * 2 * MAX_SECONDS):
            raise ValueError("需要 20 毫秒至 15 秒单声道 PCM16LE，建议采样率 24000")
        kind = "effect"
    elif tag == b"V":
        stride = width * height * 3
        if (not 16 <= width <= 1280 or not 16 <= height <= 1280 or width % 2 or height % 2 or
                not 4 <= speed <= 30 or size % stride or not 2 <= size // stride <= MAX_VIDEO_SECONDS * speed):
            raise ValueError("短片需偶数边长 16 至 1280、4 至 30 fps、时长至多 5 秒")
        kind = "transition"
    elif tag in (b"I", b"D"):
        if speed or not (1 <= width <= MAX_DIMENSION and 1 <= height <= MAX_DIMENSION and size == width * height * 4):
            raise ValueError("图片须为完整像素，宽高最多 2048")
        kind = "illustration" if tag == b"I" else "decoration"
    else:
        raise ValueError("未知的素材类型")
    return RawMedia(kind, name, width, height, speed, data[start:end]), end
