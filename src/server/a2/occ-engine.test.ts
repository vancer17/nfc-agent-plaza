import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { cloneOccProject, editOccProject, openOccProject, readOccProject, redoOccProject, renderOccProject, undoOccProject } from "./occ-engine";

const isEnabled = process.env.A2_OCC_INTEGRATION === "1";

it.skipIf(!isEnabled)("原生工程以单批次保存、校验版本和可恢复媒体；跨转场中文在准确的帧可见", async () => {
  const base = await mkdtemp(join(tmpdir(), "a2-occ-integration-"));
  try {
    // Exercise the deep work paths used by real device IDs and card IDs.
    const dir = join(base, "a".repeat(64), "b".repeat(64), "work");
    const copy = join(base, "clone");
    const input = join(base, "inputs");
    await mkdir(input);
    const assets = ["red", "blue"].map(color => {
      const path = join(input, color + ".mp4");
      execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "color=" + color + ":s=90x160:r=30:d=2",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-threads", "1", "-c:v", "libx264", "-c:a", "aac", path]);
      return { id: color, name: color, path, kind: "video" as const };
    });
    const opened = await openOccProject(dir, { name: "原生回归", clips: assets.map(asset => ({ asset, startFrame: 0, durationFrames: 61 })) });
    expect(opened.totalFrames).toBe(120);
    const [first, second] = opened.clips;
    const version2 = await editOccProject(dir, opened.version, [
      { type: "transition.set", kind: "dissolve", incomingId: second.id, durationFrames: 12 },
      { type: "caption.add", text: "今天的牛肉面", startFrame: 60, durationFrames: 30, position: "center" },
      { type: "clip.volume", id: second.id, volume: 0.3 },
    ]);
    expect(version2).toMatchObject({ version: 2, canUndo: true, totalFrames: 120 });
    await expect(editOccProject(dir, 2, [
      { type: "clip.volume", id: first.id, volume: 0.5 },
      { type: "clip.trim", id: second.id, sourceStartFrame: 40, durationFrames: 30 },
    ])).rejects.toMatchObject({ status: 422 });
    expect(await readOccProject(dir)).toEqual(version2);
    const concurrent = await Promise.allSettled([0.4, 0.7].map(volume => editOccProject(dir, 2, [{ type: "clip.volume", id: first.id, volume }])));
    expect(concurrent.filter(out => out.status === "fulfilled")).toHaveLength(1);
    await expect(undoOccProject(dir, 3, { allowedAssetIds: ["red"] })).rejects.toMatchObject({ status: 403 });
    const reverted = await undoOccProject(dir, 3, { allowedAssetIds: assets.map(a => a.id) });
    expect(reverted).toMatchObject({ version: 4, canRedo: true, captions: version2.captions });
    expect((await redoOccProject(dir, 4)).version).toBe(5);
    const split = await editOccProject(dir, 5, [{ type: "clip.split", id: first.id, atFrame: 30 }]);
    expect(split.clips.map(s => [s.assetId, s.sourceStartFrame, s.durationFrames])).toEqual([["red", 0, 30], ["red", 30, 30], ["blue", 0, 60]]);
    const replaced = await editOccProject(dir, 6, [
      { type: "clip.replace", id: split.clips[1].id, assetId: "red", resetSource: true },
      { type: "clip.background", id: second.id, background: "blur" },
    ]);
    expect(replaced.clips[1].sourceStartFrame).toBe(0);
    expect(replaced.clips[2].background).toBe("blur");
    const cloned = await cloneOccProject(dir, copy, 7);
    expect(cloned).toMatchObject({ version: 1, canUndo: false, canRedo: false, clips: replaced.clips });
    await Promise.all([rm(dir, { recursive: true }), rm(input, { recursive: true })]);
    const file = join(base, "result.mp4");
    await writeFile(file, await renderOccProject(copy, 1, { preview: true }));
    const streams = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,width,height,nb_frames", "-of", "json", file], { encoding: "utf8" })).streams;
    expect(streams[0]).toMatchObject({ codec_name: "h264", nb_frames: "120" });
    expect(streams[1].codec_name).toBe("aac");
    const pixels = execFileSync("ffmpeg", ["-loglevel", "error", "-threads", "1", "-i", file, "-vf", "select='eq(n,59)+eq(n,60)+eq(n,89)+eq(n,90)'",
      "-vsync", "0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { maxBuffer: 8 * 1024 * 1024 });
    const bytesPerFrame = streams[0].width * streams[0].height * 3;
    const counts = [0, 1, 2, 3].map(frame => {
      let white = 0;
      for (let i = frame * bytesPerFrame; i < (frame + 1) * bytesPerFrame; i += 3) {
        if (Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) > 190) white++;
      }
      return white;
    });
    expect(counts[0]).toBe(0);
    expect(counts[1]).toBeGreaterThan(100);
    expect(counts[2]).toBeGreaterThan(100);
    expect(counts[3]).toBe(0);
    expect(pixels[0]).toBeGreaterThan(70);
    expect(pixels[2]).toBeGreaterThan(70);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}, 240_000);
