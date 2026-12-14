/** 剪辑定位和播放。静帧用顾客可访问的素材，播放与下载统一使用同一版本的 OpenChatCut 渲染。 */
"use client";
import { useContentFetch } from "./content-scope";
import { useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
  Pause,
  Play,
} from "lucide-react";
import type { A2Asset } from "@/domain/a2/model";
import type { OccView } from "@/domain/a2/occ";
import ui from "./occ.module.css";

export function frameTime(frame: number): string {
  return (frame / 30).toFixed(2);
}

export function renderUrl(
  id: string,
  version: number,
  preview = false,
  cardId?: string,
): string {
  return (
    "/api/a2/library/" +
    encodeURIComponent(id) +
    "/editor/render?version=" +
    version +
    (preview ? "&preview=1" : "") +
    (cardId ? "&cardId=" + encodeURIComponent(cardId) : "")
  );
}

export async function apiFailure(response: Response): Promise<string> {
  const result = await response.json().catch(() => null);
  return typeof result?.error === "string"
    ? result.error
    : "请求未完成（" + response.status + "），请重试。";
}

function Still({
  asset,
  sourceFrame,
  clip,
}: {
  asset: A2Asset;
  sourceFrame: number;
  clip: OccView["clips"][number];
}) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    function seek() {
      if (node && node.readyState >= 1) {
        node.currentTime = Math.max(
          0,
          Math.min(sourceFrame / 30, node.duration || sourceFrame / 30),
        );
      }
    }
    seek();
    node.addEventListener("loadedmetadata", seek);
    return () => node.removeEventListener("loadedmetadata", seek);
  }, [sourceFrame, asset.url]);
  const style = {
    objectFit: clip.fit,
    objectPosition: clip.focusX + "% " + clip.focusY + "%",
  };
  return asset.kind === "video" ? (
    <video
      ref={ref}
      className={ui.visual}
      style={style}
      src={asset.url}
      muted
      playsInline
      preload="metadata"
      aria-label={asset.name}
    />
  ) : (
    // 用户授权素材包含匿名会话，直接从私有媒体端点取图。
    // eslint-disable-next-line @next/next/no-img-element
    <img className={ui.visual} style={style} src={asset.url} alt={asset.name} />
  );
}

export function OccPlayer({
  id,
  cardId,
  project,
  assets,
  frame,
  onFrame,
}: {
  id: string;
  cardId?: string;
  project: OccView;
  assets: A2Asset[];
  frame: number;
  onFrame: (frame: number) => void;
}) {
  const contentFetch = useContentFetch();
  const [movie, setMovie] = useState<{ version: number; url: string } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const controller = useRef<AbortController | null>(null);
  const player = useRef<HTMLVideoElement>(null);
  const latest = useRef(frame);
  const emitted = useRef<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const current = movie?.version === project.version ? movie.url : null;
  useEffect(() => {
    latest.current = frame;
    const node = player.current;
    if (emitted.current !== frame && node && node.readyState >= 1) {
      node.pause();
      node.currentTime = frame / 30;
    }
    emitted.current = null;
  }, [frame]);
  useEffect(
    () => () => {
      controller.current?.abort();
    },
    [project.version],
  );
  useEffect(
    () => () => {
      if (movie) URL.revokeObjectURL(movie.url);
    },
    [movie],
  );

  async function preview() {
    controller.current?.abort();
    const next = new AbortController();
    controller.current = next;
    setFailure("");
    setBusy(true);
    try {
      const response = await contentFetch(renderUrl(id, project.version, true, cardId), {
        signal: next.signal,
        cache: "no-store",
      });
      if (!response.ok) throw new Error(await apiFailure(response));
      const blob = await response.blob();
      if (!next.signal.aborted)
        setMovie({ version: project.version, url: URL.createObjectURL(blob) });
    } catch (err) {
      if (!next.signal.aborted)
        setFailure(
          err instanceof Error ? err.message : "预览失败，请重新生成。",
        );
    } finally {
      if (controller.current === next) setBusy(false);
    }
  }
  const clip = project.clips
    .filter(
      (item) =>
        frame >= item.startFrame &&
        frame < item.startFrame + item.durationFrames,
    )
    .at(-1);
  const asset = assets.find((item) => item.id === clip?.assetId);
  const captions = project.captions.filter(
    (cue) =>
      frame >= cue.startFrame && frame < cue.startFrame + cue.durationFrames,
  );
  return (
    <section className={ui.preview} aria-label="作品预览">
      <div className={ui.monitor}>
        <span className={ui.aspect}>9:16</span>
        {current ? (
          <video
            ref={player}
            className={ui.movie}
            key={current}
            src={current}
            controls
            playsInline
            aria-label="剪辑成片预览"
            onLoadedMetadata={(e) => {
              e.currentTarget.currentTime = latest.current / 30;
              void e.currentTarget.play().catch(() => {});
            }}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onTimeUpdate={(e) => {
              const next = Math.min(
                Math.max(0, project.totalFrames - 1),
                Math.floor(e.currentTarget.currentTime * 30 + 0.00001),
              );
              emitted.current = next;
              onFrame(next);
            }}
          />
        ) : (
          <div className={ui.still}>
            {clip && asset && (
              <Still
                key={clip.id}
                asset={asset}
                clip={clip}
                sourceFrame={clip.sourceStartFrame + frame - clip.startFrame}
              />
            )}
            {captions.map((cue) => (
              <span
                key={cue.id}
                className={ui.screenCaption}
                data-position={cue.position}
                data-size={cue.size}
                data-color={cue.color}
              >
                {cue.text}
              </span>
            ))}
          </div>
        )}
      </div>
      <div className={ui.playbar}>
        <span className={ui.clock}>
          {frameTime(frame)} / {frameTime(project.totalFrames)} 秒
        </span>
        <div className={ui.transport}>
          <button
            type="button"
            aria-label="上一帧"
            title="上一帧"
            disabled={frame === 0}
            onClick={() => onFrame(frame - 1)}
          >
            <ChevronLeft size={16} />
          </button>
          <button
            type="button"
            className={ui.play}
            disabled={busy || !project.clips.length}
            aria-label={
              busy
                ? "正在渲染预览"
                : current && playing
                  ? "暂停工程预览"
                  : "播放工程预览"
            }
            onClick={() => {
              if (!current) {
                void preview();
                return;
              }
              const node = player.current;
              if (!node) return;
              if (!node.paused) {
                node.pause();
                return;
              }
              if (frame >= project.totalFrames - 1) node.currentTime = 0;
              void node
                .play()
                .catch(() => setFailure("预览暂时无法播放，请重试。"));
            }}
          >
            {busy ? (
              <LoaderCircle size={15} className={ui.spin} />
            ) : current && playing ? (
              <Pause size={15} />
            ) : (
              <Play size={15} />
            )}
            {busy ? "渲染中" : current && playing ? "暂停" : "播放预览"}
          </button>
          <button
            type="button"
            aria-label="下一帧"
            title="下一帧"
            disabled={frame >= project.totalFrames - 1}
            onClick={() => onFrame(frame + 1)}
          >
            <ChevronRight size={16} />
          </button>
        </div>
      </div>
      {failure && (
        <p role="alert" className={ui.error}>
          {failure}
        </p>
      )}
    </section>
  );
}
