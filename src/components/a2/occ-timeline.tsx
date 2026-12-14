"use client";

import { useEffect, useRef, useState, type PointerEvent } from "react";
import { Captions, Film, Minus, Plus, UnfoldHorizontal } from "lucide-react";
import type { OccCaption, OccView } from "@/domain/a2/occ";
import type { SubmitEdit } from "./occ-controls";
import { frameTime } from "./occ-player";
import st from "./c1-editor.module.css";

type Props = {
  project: OccView;
  frame: number;
  clipId?: string;
  cueId: string;
  busy: boolean;
  onSeek: (frame: number) => void;
  onClip: (id: string, transition?: boolean) => void;
  onCue: (id: string) => void;
  submit: SubmitEdit;
};

function captionRows(cues: OccCaption[]) {
  const ends: number[] = [];
  return [...cues]
    .sort((a, b) => a.startFrame - b.startFrame)
    .map((cue) => {
      let row = ends.findIndex((end) => end <= cue.startFrame);
      if (row < 0) row = ends.length;
      ends[row] = cue.startFrame + cue.durationFrames;
      return { cue, row };
    });
}

type Drag = {
  cue: OccCaption;
  fromX: number;
  pixels: number;
  offset: number;
  moved: boolean;
};

export function OccTimeline({
  project,
  frame,
  clipId,
  cueId,
  busy,
  onSeek,
  onClip,
  onCue,
  submit,
}: Props) {
  const [zoom, setZoom] = useState(1);
  const [draft, setDraft] = useState<{ id: string; start: number } | null>(
    null,
  );
  const drag = useRef<Drag | null>(null);
  const skipClick = useRef(false);
  const lanes = useRef<HTMLDivElement>(null);
  const total = Math.max(1, project.totalFrames);
  useEffect(() => {
    const node = lanes.current;
    const container = node?.parentElement;
    if (!container || !node || zoom === 1) return;
    const cursor = (frame * node.clientWidth) / total;
    if (
      cursor < container.scrollLeft ||
      cursor > container.scrollLeft + container.clientWidth - 2
    ) {
      container.scrollLeft = Math.max(0, cursor - container.clientWidth / 3);
    }
  }, [frame, total, zoom]);
  const pct = (n: number) => (100 * n) / total + "%";
  const rows = captionRows(project.captions);
  const rowCount = Math.max(1, ...rows.map((row) => row.row + 1));
  const ticks = Math.min(10, Math.max(3, Math.floor(4 * zoom)), total);
  const tickFrames = Array.from({ length: ticks + 1 }, (_, i) =>
    Math.round((total * i) / ticks),
  );
  function seekAt(e: PointerEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    onSeek(
      Math.max(
        0,
        Math.min(
          total - 1,
          Math.round((total * (e.clientX - rect.left)) / rect.width),
        ),
      ),
    );
  }
  function move(e: PointerEvent<HTMLButtonElement>) {
    const value = drag.current;
    if (!value || value.cue.id !== e.currentTarget.dataset.id) return;
    if (Math.abs(e.clientX - value.fromX) < 5 && !value.moved) return;
    value.moved = true;
    value.offset = Math.max(
      0,
      Math.min(
        total - value.cue.durationFrames,
        value.cue.startFrame +
          Math.round(((e.clientX - value.fromX) * total) / value.pixels),
      ),
    );
    setDraft({ id: value.cue.id, start: value.offset });
    onSeek(value.offset);
  }
  function done(cancelled: boolean) {
    const value = drag.current;
    drag.current = null;
    setDraft(null);
    skipClick.current = !!value?.moved;
    if (!value?.moved) return;
    if (cancelled) {
      onSeek(value.cue.startFrame);
      return;
    }
    if (value.offset !== value.cue.startFrame)
      void submit(
        [
          {
            type: "caption.update",
            id: value.cue.id,
            startFrame: value.offset,
          },
        ],
        "字幕时间已更新。",
      );
  }
  return (
    <section className={st.timeline} aria-label="编辑时间线">
      <div className={st.timelineHead}>
        <div>
          <h3>时间线</h3>
          <small>
            {project.clips.length} 个片段 · {project.captions.length} 条字幕
          </small>
        </div>
        <div className={st.zoom}>
          <button
            aria-label="缩小时间线"
            type="button"
            disabled={zoom === 1}
            onClick={() => setZoom((v) => Math.max(1, v / 2))}
          >
            <Minus size={15} />
          </button>
          <span>{zoom}×</span>
          <button
            aria-label="放大时间线"
            type="button"
            disabled={zoom === 8}
            onClick={() => setZoom((v) => Math.min(8, v * 2))}
          >
            <Plus size={15} />
          </button>
        </div>
      </div>
      <div className={st.tracks}>
        <div className={st.trackNames} aria-hidden="true">
          <div />
          <span>
            <Film size={15} />
            画面
          </span>
          <span>
            <Captions size={15} />
            字幕
          </span>
        </div>
        <div className={st.scroll}>
          <div
            ref={lanes}
            className={st.lanes}
            style={{ width: zoom * 100 + "%" }}
          >
            <div
              className={st.ruler}
              role="slider"
              tabIndex={0}
              aria-label="播放头位置"
              aria-valuemin={0}
              aria-valuemax={total - 1}
              aria-valuenow={frame}
              aria-valuetext={frameTime(frame) + " 秒"}
              onKeyDown={(e) => {
                const delta = e.shiftKey ? project.fps : 1;
                const next = {
                  ArrowLeft: frame - delta,
                  ArrowRight: frame + delta,
                  Home: 0,
                  End: total - 1,
                }[e.key];
                if (next === undefined) return;
                e.preventDefault();
                onSeek(Math.max(0, Math.min(total - 1, next)));
              }}
              onPointerDown={(e) => {
                if (e.button === 0) {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  seekAt(e);
                }
              }}
              onPointerMove={(e) => {
                if (e.currentTarget.hasPointerCapture(e.pointerId)) seekAt(e);
              }}
            >
              {tickFrames.map((n, i) => (
                <span key={n} style={{ left: pct(n) }} data-last={i === ticks}>
                  {Number(frameTime(n))}s
                </span>
              ))}
            </div>
            <div className={st.clipLane} role="group" aria-label="剪辑片段">
              {project.clips.map((clip, i) => (
                <button
                  key={clip.id}
                  type="button"
                  disabled={busy}
                  className={st.clipBlock}
                  aria-label={"片段 " + (i + 1) + " " + clip.name}
                  aria-pressed={clip.id === clipId}
                  title={
                    clip.name + " · " + frameTime(clip.durationFrames) + " 秒"
                  }
                  style={{
                    left: pct(clip.startFrame),
                    width: pct(clip.durationFrames),
                  }}
                  onClick={() => onClip(clip.id)}
                >
                  <b>{String(i + 1).padStart(2, "0")}</b>
                  <span>{clip.name}</span>
                </button>
              ))}
              {project.transitions.map((t) => {
                const clip = project.clips.find((c) => c.id === t.incomingId);
                if (!clip) return null;
                return (
                  <button
                    type="button"
                    key={t.id}
                    className={st.marker}
                    style={{ left: pct(clip.startFrame) }}
                    disabled={busy}
                    aria-label={
                      clip.name +
                      "的" +
                      (t.kind === "wipe" ? "擦除转场" : "淡化转场")
                    }
                    onClick={() => onClip(clip.id, true)}
                  >
                    <UnfoldHorizontal size={13} />
                  </button>
                );
              })}
            </div>
            <div
              className={st.cueLane}
              role="group"
              aria-label="字幕轨"
              style={{ height: rowCount * 33 + 5 }}
            >
              {!rows.length && <span className={st.emptyLane}>暂无字幕</span>}
              {rows.map(({ cue, row }) => (
                <button
                  key={cue.id}
                  type="button"
                  className={st.cueBlock}
                  style={{
                    left: pct(
                      draft?.id === cue.id ? draft.start : cue.startFrame,
                    ),
                    width: pct(cue.durationFrames),
                    top: row * 33 + 3,
                  }}
                  title={
                    cue.text +
                    " · " +
                    frameTime(cue.startFrame) +
                    " 秒 · 拖动调整开始时间"
                  }
                  disabled={busy}
                  aria-pressed={cue.id === cueId}
                  aria-label={
                    cue.text + " " + frameTime(cue.startFrame) + " 秒"
                  }
                  data-id={cue.id}
                  onPointerDown={(e) => {
                    skipClick.current = false;
                    if (!lanes.current || e.button !== 0) return;
                    drag.current = {
                      cue,
                      fromX: e.clientX,
                      pixels: lanes.current.getBoundingClientRect().width,
                      offset: cue.startFrame,
                      moved: false,
                    };
                    e.currentTarget.setPointerCapture(e.pointerId);
                  }}
                  onPointerMove={move}
                  onPointerUp={() => done(false)}
                  onPointerCancel={() => done(true)}
                  onClick={(e) => {
                    if (!skipClick.current || e.detail === 0) onCue(cue.id);
                    skipClick.current = false;
                  }}
                >
                  <Captions size={13} />
                  <span>{cue.text}</span>
                </button>
              ))}
            </div>
            <div
              className={st.caret}
              style={{ left: pct(frame) }}
              aria-hidden="true"
            />
          </div>
        </div>
      </div>
    </section>
  );
}
