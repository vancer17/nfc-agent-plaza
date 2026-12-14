/** A2 原序分镜播放器，按裁切点播放原声视频，并用同一时间轴驱动图片与逐镜字幕。 */
"use client";
import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import { ImagePlus, Pause, Play } from "lucide-react";
import { A2_FPS, type A2Asset, type A2Shot } from "@/domain/a2/model";
import { lengthFrames, locateFrame, seconds } from "./timeline";
import styles from "./studio.module.css";

interface PreviewProps {
  shots: A2Shot[];
  assets: A2Asset[];
  frame: number;
  playing: boolean;
  onFrame: (frame: number) => void;
  onPlaying: (playing: boolean) => void;
}

/** 单独装载当前镜头，在切换镜头、拖动及重播时同步媒体位置。 */
export function StoryPreview({
  shots,
  assets,
  frame,
  playing,
  onFrame,
  onPlaying,
}: PreviewProps) {
  const { index, offset } = locateFrame(shots, frame);
  const shot = shots[index];
  const asset = assets.find((item) => item.id === shot?.assetId);
  const total = lengthFrames(shots);
  const media = useRef<HTMLVideoElement>(null);
  const cursor = useRef(frame);
  const [failure, setFailure] = useState<{ key: string; text: string } | null>(
    null,
  );
  const key = [shot?.id, asset?.id].join("/");
  const lastFrame = Math.max(0, total - 1);
  const local = Math.max(
    0,
    Math.min((shot?.durationFrames ?? 1) - 1, frame - offset),
  );

  useEffect(() => {
    cursor.current = frame;
  }, [frame]);

  useEffect(() => {
    const video = media.current;
    if (!shot || !asset || asset.kind !== "video" || !video || playing) return;
    const target = (shot.startFrame + local) / A2_FPS;
    const seek = () => {
      if (Number.isFinite(target)) video.currentTime = target;
    };
    video.pause();
    if (video.readyState >= 1) seek();
    else video.addEventListener("loadedmetadata", seek, { once: true });
    return () => video.removeEventListener("loadedmetadata", seek);
  }, [shot, asset, local, playing]);

  useEffect(() => {
    if (!playing || !shot) return;
    const video = media.current;
    const startLocal = Math.max(
      0,
      Math.min(shot.durationFrames - 1, cursor.current - offset),
    );
    let raf = 0;
    let cancelled = false;
    const tickStart = performance.now();
    const end = offset + shot.durationFrames;
    const finish = () => {
      if (cancelled) return;
      cancelAnimationFrame(raf);
      if (end >= total) onPlaying(false);
      onFrame(end);
    };
    function tick() {
      if (cancelled || !shot) return;
      const elapsed =
        asset?.kind === "video" && video
          ? Math.max(
              0,
              Math.floor(video.currentTime * A2_FPS + 0.001) - shot.startFrame,
            )
          : startLocal +
            Math.floor(((performance.now() - tickStart) * A2_FPS) / 1000);
      if (elapsed >= shot.durationFrames) {
        finish();
        return;
      }
      onFrame(offset + elapsed);
      raf = requestAnimationFrame(tick);
    }
    function beginVideo() {
      if (!video || cancelled || !shot) return;
      video.currentTime = (shot.startFrame + startLocal) / A2_FPS;
      void video
        .play()
        .then(() => {
          if (!cancelled) raf = requestAnimationFrame(tick);
        })
        .catch(() => {
          if (!cancelled) {
            onPlaying(false);
            setFailure({ key, text: "播放未能开始，请点播放重试。" });
          }
        });
    }
    if (asset?.kind === "video" && video) {
      video.addEventListener("ended", finish);
      if (video.readyState >= 1) beginVideo();
      else video.addEventListener("loadedmetadata", beginVideo, { once: true });
    } else raf = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      if (video) {
        video.removeEventListener("ended", finish);
        video.removeEventListener("loadedmetadata", beginVideo);
        video.pause();
      }
    };
  }, [asset, key, offset, onFrame, onPlaying, playing, shot, total]);

  /** 从终点重播或暂停当前镜头。 */
  function togglePlay() {
    setFailure(null);
    if (!playing && frame >= total) {
      cursor.current = 0;
      onFrame(0);
    }
    onPlaying(!playing);
  }

  return (
    <section className={styles.previewPanel} aria-label="作品预览">
      <div
        className={styles.preview}
        style={{ aspectRatio: "9 / 16", maxWidth: "min(100%, 28vh)" }}
      >
        {asset?.kind === "image" && (
          <Image
            key={asset.id}
            unoptimized
            src={asset.url}
            alt={asset.name}
            width={asset.width}
            height={asset.height}
            style={{
              objectFit: shot.fit,
              objectPosition:
                shot.fit === "cover"
                  ? `${shot.focusX ?? 50}% ${shot.focusY ?? 50}%`
                  : "center",
            }}
            onError={() => {
              onPlaying(false);
              setFailure({ key, text: "图片读取失败，请更换素材。" });
            }}
          />
        )}
        {asset?.kind === "video" && (
          <video
            key={asset.id + shot.id}
            ref={media}
            src={asset.url}
            playsInline
            muted={shot.muted}
            preload="metadata"
            style={{
              objectFit: shot.fit,
              objectPosition:
                shot.fit === "cover"
                  ? `${shot.focusX ?? 50}% ${shot.focusY ?? 50}%`
                  : "center",
            }}
            aria-label={asset.name}
            onError={() => {
              onPlaying(false);
              setFailure({ key, text: "视频读取失败，请更换素材。" });
            }}
          />
        )}
        {!asset && (
          <div className={styles.placeholder}>
            <ImagePlus size={26} />
            {shot ? "此镜头待选素材" : "添加第一个镜头"}
          </div>
        )}
        {shot?.text && (
          <div
            className={
              shot.textStyle === "title" ? styles.titleOverlay : styles.caption
            }
          >
            {shot.text}
          </div>
        )}
      </div>
      <div className={styles.transport}>
        <button
          type="button"
          className={styles.icon}
          disabled={!shots.length}
          onClick={togglePlay}
          aria-label={playing ? "暂停分镜预览" : "连续播放分镜"}
        >
          {playing ? <Pause size={16} /> : <Play size={16} />}
        </button>
        <input
          type="range"
          min={0}
          max={Math.max(lastFrame, 1)}
          value={Math.min(frame, lastFrame)}
          disabled={!shots.length}
          onChange={(e) => {
            onPlaying(false);
            onFrame(Number(e.currentTarget.value));
          }}
          className={styles.slider}
          aria-label="预览播放头"
        />
        <output className={styles.time}>
          {seconds(Math.min(frame, total))} / {seconds(total)} 秒
        </output>
      </div>
      {failure?.key === key && (
        <p className={styles.error} role="alert">
          {failure.text}
        </p>
      )}
    </section>
  );
}
