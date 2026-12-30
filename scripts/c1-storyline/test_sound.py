"""C1 声音离线集成检查。只使用仓库内的无声样片和 FFmpeg 随机噪声，不需要外部素材或凭据。"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import subprocess
import sys
from typing import Any, TYPE_CHECKING
import unittest

import av
import numpy as np

sys.dont_write_bytecode = True
from run import save_json, stage_files, workspace
from sound import Sound, edit_sound, prepare_sound, sound_request, trim_music

if TYPE_CHECKING:
    from open_storyline.config import Settings

MUSIC = "music_79137f44-f5ad-4205-a232-151317cb637a"
SAMPLE = Path(__file__).resolve().parents[2] / "public/a2/window-lunch.mp4"


def amplitude(path: Path, start: float, band: str) -> float:
    """测量前景和背景各自频带的有效值，便于验证音量与压低效果。"""
    pcm = subprocess.check_output(["ffmpeg", "-nostdin", "-v", "error", "-ss", str(start), "-i", str(path),
                                   "-t", "0.25", "-vn", "-af", band, "-ac", "1", "-f", "f32le", "-"])
    return float(np.sqrt(np.mean(np.frombuffer(pcm, dtype="<f4") ** 2)))


class SoundTests(unittest.TestCase):
    """核验授权、直接改声、自然语言调整及版本恢复使用同一份参数。"""

    def test_music_access(self) -> None:
        """未经授权的素材与路径不能进入渲染，静音表示移除，局部变更沿用旧参数。"""
        tracks: dict[str, Any] = {}
        request = Sound(musicId=MUSIC, volume=20)
        with self.assertRaises(ValueError):
            edit_sound(tracks, request, {})
        with self.assertRaises(ValueError):
            Sound.model_validate({"musicId": MUSIC, "path": "/private.m4a"})
        with self.assertRaises(ValueError):
            Sound(volume=101)
        assets = {MUSIC: {"kind": "music"}}
        edit_sound(tracks, request, assets)
        edit_sound(tracks, Sound(denoise=True), assets)
        self.assertEqual(tracks["sound"]["musicId"], MUSIC)
        self.assertEqual(tracks["sound"]["volume"], 20)
        with self.assertRaises(ValueError):
            prepare_sound({"plan_timeline": {"tracks": tracks}}, {})
        edit_sound(tracks, Sound(volume=0), {})
        self.assertNotIn("musicId", tracks["sound"])
        edit_sound(tracks, Sound(musicId=MUSIC), assets)
        self.assertEqual(tracks["sound"]["musicId"], MUSIC)
        self.assertEqual(tracks["sound"]["volume"], 25)
        edit_sound(tracks, Sound(volume=45), assets, replace=True)
        self.assertNotIn("musicId", tracks["sound"])

    def test_windows(self) -> None:
        """验证对话继承、跨曲切换、剪辑联动和阻止越界。"""
        tracks: dict[str, Any] = {"video": [{"timeline_window": {"end": 2000}}]}
        other = "music_94ac7e3a-051c-4fdd-bff0-51fe11a74b50"
        assets = {MUSIC: {"kind": "music", "durationMs": 1500}, other: {"kind": "music", "durationMs": 800}}
        edit_sound(tracks, Sound(musicId=MUSIC, offsetMs=900, startMs=200, endMs=1800, fadeOutMs=600,
                                 levels=[{"startMs": 500, "endMs": 1000, "volume": 5}]), assets)
        for patch in (Sound(offsetMs=1500), Sound(endMs=2100), Sound(fadeInMs=1200),
                      Sound(levels=[{"startMs": 1100, "endMs": 1000, "volume": 5}])):
            with self.assertRaises(ValueError):
                edit_sound(tracks, patch, assets)
        edit_sound(tracks, Sound(musicId=other), assets)
        self.assertNotIn("offsetMs", tracks["sound"])
        trim_music(tracks, lambda ms: max(0, ms - 600), 2000)
        self.assertEqual(tracks["sound"]["levels"], [{"startMs": 0, "endMs": 400, "volume": 5}])
        self.assertEqual(tracks["sound"]["endMs"], 1200)
        trim_music(tracks, lambda ms: max(0, ms - 1200), 1400)
        self.assertNotIn("musicId", tracks["sound"])

    def test_audio_render(self) -> None:
        """给无声样片添加噪声轨，使用真实文件测量侧链压低、原声保留和背景循环。"""
        with workspace() as cfg:
            asyncio.run(self.render(cfg))

    async def render(self, cfg: Settings) -> None:
        """模拟界面直接编辑后重新打开作品，通过原生工具局部调整声音。"""
        from langchain.tools import ToolRuntime
        from revisions import StudioStore
        from studio import SESSION, connect, delivery, latest, private_server

        folder = Path.cwd()
        bed, source = folder / "bed.m4a", folder / "source.mp4"
        cmd = ["ffmpeg", "-nostdin", "-n", "-v", "error"]
        # 高频噪声作为配乐替身，0.9 秒开始的低频噪声作为前景信号，避免依赖音乐或模型。
        subprocess.run([*cmd, "-f", "lavfi", "-i", "anoisesrc=a=0.25:d=1.2:s=12,highpass=f=8000",
                        "-c:a", "aac", str(bed)], check=True)
        subprocess.run([*cmd, "-i", str(SAMPLE), "-f", "lavfi", "-i",
                        "anoisesrc=a=0.9:d=2.2:s=17,lowpass=f=1500,lowpass=f=1500,adelay=900",
                        "-c:v", "copy", "-c:a", "aac", "-t", "3", str(source)], check=True)
        original = {"id": "original", "name": "片段", "path": str(source)}
        silent = {"id": "silent", "name": "无声片", "path": str(SAMPLE)}
        job = {"assets": [original, silent], "baseVersion": 1, "baseDir": str(folder),
               "music": [{"id": MUSIC, "path": str(bed), "durationMs": 1200, "name": "噪声"}],
               "sound": {"musicId": MUSIC, "volume": 65, "duck": False, "normalize": False, "denoise": False}}
        sources = stage_files(job, folder)
        shot = {"clip_id": "clip_0001", "assetId": "silent", "kind": "video", "fps": 24, "size": [720, 1280],
                "source_window": {"start": 0, "end": 2200, "duration": 2200}, "playback_rate": 1,
                "timeline_window": {"start": 0, "end": 2200, "duration": 2200}}
        snapshot = {"tracks": {"video": [shot], "subtitles": [], "voiceover": [], "bgm": []},
                    "style": {"output_max_dimension_px": 360, "include_video_audio": True}}
        save_json(folder / "snapshot.json", snapshot)
        info, mixed, path = await sound_request(cfg, job, sources)
        self.assertFalse(info["hasForeground"])
        self.assertEqual(info["sound"], job["sound"])
        self.assertNotIn(str(folder), json.dumps(mixed))
        self.assertGreater(amplitude(path, 1.65, "anull"), 0.003)
        muted = {**job, "sound": {**job["sound"], "volume": 0}}
        info, _, path = await sound_request(cfg, muted, sources)
        with av.open(str(path)) as output:
            self.assertFalse(output.streams.audio)
        self.assertNotIn("musicId", info["sound"])
        # 以有前景声音的原片验证实际侧链。低频保持，高频只在有前景信号时减弱。
        shot["assetId"] = "original"
        save_json(folder / "snapshot.json", snapshot)
        job["sound"]["duck"] = True
        info, mixed, path = await sound_request(cfg, job, sources)
        self.assertTrue(info["hasForeground"])
        high = "highpass=f=8000,highpass=f=8000"
        self.assertGreater(amplitude(path, 0.25, high), amplitude(path, 1.55, high) * 1.8)
        self.assertGreater(amplitude(path, 1.55, "lowpass=f=1500"), 0.04)
        # 独立分轨重建声音。旧稿带原声和连续配乐，静音后区间外必须没有残留。
        old = folder / "video.mp4"
        old.write_bytes(path.read_bytes())
        windowed = {**job, "preview": {"path": str(old)},
                    "sound": {**job["sound"], "startMs": 300, "endMs": 1800, "muteOriginal": True,
                              "offsetMs": 400, "fadeInMs": 400, "fadeOutMs": 400,
                              "levels": [{"startMs": 900, "endMs": 1250, "volume": 5}]}}
        actual, saved, sample = await sound_request(cfg, windowed, sources)
        self.assertFalse(actual["hasForeground"])
        self.assertEqual(saved["tracks"]["sound"], windowed["sound"])
        self.assertGreater(amplitude(sample, 0.68, high), 0.02)
        self.assertGreater(amplitude(sample, 0.68, high), amplitude(sample, 0.31, high) * 2)
        self.assertGreater(amplitude(sample, 0.68, high), amplitude(sample, 1.54, high) * 2)
        self.assertLess(amplitude(sample, 0.95, high), 0.009)
        self.assertLess(amplitude(sample, 0, "anull"), 0.0001)
        self.assertLess(amplitude(sample, 1.9, "anull"), 0.0001)
        # 独立配音用高频测试信号表示。静音原片后仍能听见它，但低频原声不应混入。
        voice = folder / "voice.wav"
        subprocess.run([*cmd, "-i", str(bed), str(voice)], check=True)
        speaker = {"id": "g-voice", "kind": "voice", "name": "独立配音", "durationMs": 1200, "path": str(voice)}
        snapshot["tracks"]["voiceover"] = [{"assetId": speaker["id"], "timeline_window": {"start": 0, "end": 1000},
                                              "source_window": {"start": 0, "end": 1000}}]
        save_json(folder / "snapshot.json", snapshot)
        actual, saved, sample = await sound_request(cfg, {**muted, "generated": [speaker],
                                                   "sound": {**muted["sound"], "muteOriginal": True}}, sources)
        self.assertTrue(actual["hasForeground"])
        self.assertGreater(amplitude(sample, 0.25, high), 0.01)
        self.assertLess(amplitude(sample, 1.65, "anull"), 0.0001)
        save_json(folder / "snapshot.json", mixed)

        for model in (cfg.llm, cfg.vlm):
            model.api_key, model.model, model.base_url = "unused", "offline", "http://127.0.0.1:9"
        store = StudioStore(folder / "revision", SESSION, job, sources)
        async with private_server(cfg, job, sources):
            _, context = await connect(cfg, store)
            for name, args in (("load_media", {}), ("revise_timeline", {"sound": {"denoise": True, "normalize": True}}),
                               ("render_video", {})):
                runtime = ToolRuntime(state={}, context=context, config={}, stream_writer=print,
                                      tool_call_id=name, store=store)
                await context.node_manager.get_tool(name).arun({"runtime": runtime, **args})
        new, reopened, path = delivery(latest(store, "render_video"), "", sources)
        self.assertEqual(new["sound"], {**job["sound"], "denoise": True, "normalize": True})
        self.assertEqual(new["clips"], info["clips"])
        self.assertAlmostEqual(new["durationMs"], info["durationMs"], delta=80)
        self.assertNotIn(str(folder), json.dumps(reopened))
        self.assertGreater(amplitude(path, 1.55, "anull"), 0.01)

        def samples(video: Path) -> np.ndarray:
            """低通后比较合成前景的时间偏移，排除独立背景轨影响。"""
            pcm = subprocess.check_output([*cmd, "-i", str(video), "-vn", "-af", "lowpass=f=1500",
                                           "-ar", "16000", "-ac", "1", "-f", "f32le", "-"])
            return np.frombuffer(pcm, dtype="<f4")

        before, after = samples(source), samples(path)
        delay = int(np.correlate(after[15200:32800], before[16000:32000], "valid").argmax()) - 800
        self.assertLess(abs(delay), 80)


if __name__ == "__main__":
    unittest.main()
