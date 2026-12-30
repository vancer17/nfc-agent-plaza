"""C1 逐句剪辑的离线验收。通过真实快照、公开样片和本地渲染覆盖删句后的时间映射。"""

from __future__ import annotations

import asyncio
import copy
import json
from pathlib import Path
import sys
from typing import Any
import unittest

sys.dont_write_bytecode = True
from run import save_json, stage_files, workspace
from test_studio import MEDIA, sample_layers

Data = dict[str, Any]


def sample_tracks() -> tuple[Data, list[Data]]:
    """含两个重复原片、两种播放倍速、跨镜头配音和特效的五秒时间线。"""
    from revisions import Shot, revision_shots

    source = {"media_type": "video", "metadata": {"duration": 5000, "width": 180, "height": 320}}
    a = Shot(source="m1.mp4", startMs=1000, endMs=4000, durationMs=1500)
    b = Shot(source="m2.mp4", startMs=700, endMs=1700, durationMs=2000)
    shots = revision_shots([a, b, a], {}, {"m1.mp4": source, "m2.mp4": source})
    ranges = [(0, 250), (250, 650), (650, 1300), (1300, 2100), (2100, 4100), (4100, 4600)]
    lines = [{"id": f"text-{n}", "text": "重复", "startMs": start, "endMs": end}
             for n, (start, end) in enumerate(ranges, 1)]
    tracks = {
        "video": shots, "bgm": [], "sound": {"normalize": True, "volume": 22},
        "subtitles": [{"text": "重复", "timeline_window": {"start": start, "end": end}} for start, end in ranges],
        "voiceover": [{"assetId": "voice1", "timeline_window": {"start": 100, "end": 3000},
                       "source_window": {"start": 400, "end": 3300}}],
        "decorations": [{"assetId": "logo", "timeline_window": {"start": 300, "end": 4600}}],
        "effects": [
            {"kind": "zoom_in", "targetId": "shot-1", "durationMs": 1500},
            {"kind": "dissolve", "targetId": "shot-2", "durationMs": 300},
            {"kind": "fade_out", "targetId": "shot-3", "durationMs": 200},
            {"kind": "text_fade", "targetId": "text-2", "durationMs": 180},
            {"kind": "text_rise", "targetId": "text-5", "durationMs": 300},
        ],
    }
    return tracks, lines


class SpeechTests(unittest.TestCase):
    """字幕改字、真实删段、无声素材和授权边界。"""

    def test_local_cuts(self) -> None:
        """局部删段以成片为准，可跨变速镜头并截断字幕。无字幕时不要求先转写。"""
        with workspace():
            from revisions import ReviseInput, edit_parts

            tracks, _ = sample_tracks()
            original = copy.deepcopy(tracks)
            # 输入故意不按时间排序。后一次删段触及两镜头，保留区间需分别按不同倍速回算。
            edit_parts(tracks, ReviseInput.model_validate({
                "deleteRanges": [{"startMs": 1300, "endMs": 2000}, {"startMs": 200, "endMs": 700}],
                "updateSubtitles": [{"id": "text-5", "text": "修订"}],
            }), {}, {})
            self.assertEqual([v["playback_rate"] for v in tracks["video"]], [2, 2, .5, 2])
            self.assertEqual([(v["source_window"]["start"], v["source_window"]["end"]) for v in tracks["video"]],
                             [(1000, 1400), (2400, 3600), (950, 1700), (1000, 4000)])
            self.assertEqual(tracks["video"][-1]["timeline_window"]["end"], 3800)
            self.assertEqual([v["source_window"] for v in tracks["voiceover"]], [
                {"start": 400, "end": 500}, {"start": 1000, "end": 1600}, {"start": 2300, "end": 3300},
            ])
            self.assertEqual(tracks["subtitles"][0]["timeline_window"], {"start": 0, "end": 200})
            self.assertEqual(tracks["subtitles"][1]["timeline_window"], {"start": 200, "end": 800})
            self.assertEqual(tracks["subtitles"][3], {"text": "修订", "timeline_window": {"start": 900, "end": 2900}})
            self.assertEqual(tracks["decorations"][0]["timeline_window"], {"start": 200, "end": 3400})
            self.assertEqual(tracks["sound"], original["sound"])
            self.assertEqual([(fx["kind"], fx["targetId"]) for fx in tracks["effects"]], [
                ("zoom_in", "shot-1"), ("zoom_in", "shot-2"), ("dissolve", "shot-3"),
                ("fade_out", "shot-4"), ("text_rise", "text-4"),
            ])

            # 无字幕、同一素材整段重复，两段之间只删指定的中间镜头。
            original.update(subtitles=[], effects=[{"kind": "dissolve", "targetId": "shot-2", "durationMs": 300}])
            edit_parts(original, ReviseInput.model_validate({
                "deleteRanges": [{"startMs": 1500, "endMs": 3500}],
            }), {}, {})
            self.assertEqual([v["source"] for v in original["video"]], ["m1.mp4", "m1.mp4"])
            self.assertEqual(original["video"][-1]["timeline_window"]["end"], 3000)
            self.assertEqual(original["subtitles"], [])
            self.assertEqual(original["effects"], [])

    def test_local_targets(self) -> None:
        """重复文字与重复镜头按当前编号定位，拒绝歧义、重叠、无授权、越界或隐式变速。"""
        with workspace():
            from revisions import ReviseInput, edit_parts

            tracks, _ = sample_tracks()
            before = copy.deepcopy(tracks)
            files = {"m2.mp4": {"media_type": "video", "metadata": {"duration": 5000, "width": 180, "height": 320}}}
            edit_parts(tracks, ReviseInput.model_validate({
                "replaceShots": [{"id": "shot-3", "source": "m2.mp4", "startMs": 500}],
                "updateSubtitles": [{"id": "text-2", "text": "只改第二句"}],
            }), {}, files)
            self.assertEqual(tracks["video"][:2], before["video"][:2])
            self.assertEqual(tracks["video"][2]["timeline_window"], before["video"][2]["timeline_window"])
            self.assertEqual(tracks["video"][2]["source_window"], {"start": 500, "end": 2000, "duration": 1500})
            self.assertEqual(tracks["video"][2]["playback_rate"], 1)
            before["subtitles"][1]["text"] = "只改第二句"
            for key in ("voiceover", "decorations", "subtitles", "effects", "sound"):
                self.assertEqual(tracks[key], before[key])
            change = {"id": "text-2", "text": "简短一点"}
            shot = {"id": "shot-1", "source": "m2.mp4"}
            cut = {"startMs": 100, "endMs": 300}
            for action in (
                {"deleteRanges": [cut, {"startMs": 200, "endMs": 320}]},
                {"deleteRanges": [{"startMs": 1000, "endMs": 5001}]},
                {"deleteRanges": [{"startMs": 2000, "endMs": 1000}]},
                {"deleteRanges": [{"startMs": 0, "endMs": 5000}]},
                {"deleteRanges": [cut], "video": [{"source": "m2.mp4"}]},
                {"deleteRanges": [cut], "updateSubtitles": [change]},
                {"replaceShots": [shot, shot]},
                {"replaceShots": [{**shot, "source": "m9.mp4"}]},
                {"replaceShots": [{**shot, "startMs": 4700}]},
                {"replaceShots": [{**shot, "endMs": 1000}]},
                {"updateSubtitles": [change, change]},
                {"updateSubtitles": [{**change, "id": "text-7"}]},
            ):
                with self.subTest(action=action), self.assertRaises(ValueError):
                    edit_parts(copy.deepcopy(before), ReviseInput.model_validate(action), {}, files)

    def test_cut_ranges(self) -> None:
        """精确映射镜头与语音源偏移。效果以原位置绑定，不能按重复文本或文件名猜测。"""
        with workspace():
            from speech import edit_lines

            tracks, lines = sample_tracks()
            original = copy.deepcopy(tracks)
            lines[4]["text"] = "洗护"
            edited = edit_lines(tracks, lines)
            self.assertEqual(edited["subtitles"][4]["text"], "洗护")
            for key in ("video", "voiceover", "decorations", "effects", "sound"):
                self.assertEqual(edited[key], original[key])
            lines[1]["deleted"] = lines[3]["deleted"] = True
            cut = edit_lines(tracks, lines)
            self.assertEqual(original, tracks)
            self.assertEqual(cut["sound"], original["sound"])
            self.assertEqual(cut["video"][-1]["timeline_window"]["end"], 3800)
            self.assertEqual([shot["playback_rate"] for shot in cut["video"]], [2, 2, .5, 2])
            self.assertEqual([tuple(shot["source_window"][k] for k in ("start", "end")) for shot in cut["video"]],
                             [(1000, 1500), (2300, 3600), (1000, 1700), (1000, 4000)])
            self.assertEqual([v["source_window"] for v in cut["voiceover"]], [
                {"start": 400, "end": 550}, {"start": 950, "end": 1600}, {"start": 2400, "end": 3300},
            ])
            self.assertEqual(cut["decorations"][0]["timeline_window"], {"start": 250, "end": 3400})
            self.assertEqual(cut["subtitles"][2], {"text": "洗护", "timeline_window": {"start": 900, "end": 2900}})
            self.assertEqual([(fx["kind"], fx["targetId"]) for fx in cut["effects"]], [
                ("zoom_in", "shot-1"), ("zoom_in", "shot-2"), ("dissolve", "shot-3"),
                ("fade_out", "shot-4"), ("text_rise", "text-3"),
            ])
            lines[3]["startMs"] = 0
            with self.assertRaises(ValueError):
                edit_lines(tracks, lines)

    def test_silent_and_confirmed(self) -> None:
        """无音轨不需要模型或原片。识别时间直接对应成片，全删及只读请求不能写稿。"""
        with workspace() as cfg:
            from speech import edit_lines, speech_request

            request = {"speech": {"action": "transcribe"}, "readOnly": True,
                       "preview": {"version": 2, "durationMs": 5000, "path": str(MEDIA / "window-lunch.mp4")}}
            result, snap, video = asyncio.run(speech_request(cfg, request, {}, Path("/missing")))
            self.assertEqual(result["transcript"], [])
            self.assertIsNone(snap)
            self.assertIsNone(video)
            tracks, lines = sample_tracks()
            tracks.update(subtitles=[], effects=[])
            for n, line in enumerate(lines, 1):
                line["id"] = f"speech-{n}"
            self.assertEqual(edit_lines(tracks, lines)["subtitles"][1]["timeline_window"], {"start": 250, "end": 650})
            with self.assertRaises(ValueError):
                edit_lines(tracks, [{**line, "deleted": True} for line in lines])
            for item in tracks["video"]:
                item["assetId"] = item.pop("source")
            save_json(Path.cwd() / "snapshot.json", {"tracks": tracks, "style": {}})
            sources = {key: {"id": key} for key in ("m1.mp4", "m2.mp4")}
            job = {"baseDir": str(Path.cwd()), "baseVersion": 1, "readOnly": True,
                   "speech": {"action": "edit", "lines": lines}}
            with self.assertRaises(ValueError):
                asyncio.run(speech_request(cfg, job, sources, Path("/missing")))

    def test_actual_render(self) -> None:
        """重开含配音与贴纸的已存快照，剪掉中间一句，检查导出的新稿与未改动的基础版。"""
        with workspace() as cfg:
            import av
            from speech import speech_request

            job = sample_layers(Path.cwd())
            sources = stage_files(job, Path.cwd())
            tracks, lines = sample_tracks()
            tracks["video"] = [tracks["video"][0]]
            tracks["subtitles"] = tracks["subtitles"][:3]
            tracks["effects"] = tracks["effects"][:1]
            tracks["voiceover"] = [{"assetId": "g-voice", "timeline_window": {"start": 150, "end": 550},
                                     "source_window": {"start": 0, "end": 400}}]
            tracks["decorations"] = [{"assetId": "g-art", "position": "top_left", "widthPercent": 25,
                                       "timeline_window": {"start": 100, "end": 1400}}]
            shot = tracks["video"][0]
            shot["assetId"] = "a0"
            shot.pop("source")
            shot["source_window"] = {"start": 0, "end": 1500, "duration": 1500}
            shot["playback_rate"] = 1
            style = {"aspect_ratio": "9:16", "output_max_dimension_px": 360, "margin_bottom": 40}
            original = {"tracks": tracks, "style": style}
            save_json(Path.cwd() / "snapshot.json", original)
            lines[1]["deleted"] = True
            job.update(baseDir=str(Path.cwd()), baseVersion=1, speech={"action": "edit", "lines": lines[:3]})
            result, snapshot, movie = asyncio.run(speech_request(cfg, job, sources, Path("/missing")))
            self.assertEqual(original, json.loads(Path("snapshot.json").read_text()))
            self.assertIsNotNone(snapshot)
            self.assertEqual(len(result["clips"]), 2)
            self.assertEqual(snapshot["tracks"]["sound"], original["tracks"]["sound"])
            self.assertEqual(snapshot["tracks"]["decorations"][0]["timeline_window"], {"start": 100, "end": 1000})
            self.assertEqual(result["subtitles"][1]["startMs"], 250)
            self.assertAlmostEqual(result["durationMs"], 1100, delta=60)
            self.assertNotIn(str(Path.cwd()), json.dumps(snapshot))
            with av.open(str(movie)) as media:
                self.assertTrue(media.streams.audio)
                self.assertTrue(media.streams.video)
                self.assertGreater(next(media.decode(video=0)).width, 0)


if __name__ == "__main__":
    unittest.main()
