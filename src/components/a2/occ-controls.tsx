/** 手动操作产生原生工程指令，所有时间值在提交时一次换算成工程帧数。 */
"use client";
import { useState } from "react";
import { ArrowLeft, ArrowRight, Check, Plus, Scissors, Trash2, Upload } from "lucide-react";
import type { A2Asset } from "@/domain/a2/model";
import type { OccOperation, OccView } from "@/domain/a2/occ";
import type { UploadResult } from "./generation-form";
import s from "./studio.module.css";
import ui from "./occ.module.css";

type Clip = OccView["clips"][number];
type Caption = OccView["captions"][number];
export type SubmitEdit = (operations: OccOperation[], message: string) => Promise<boolean>;

function Frames({
  label,
  frames,
  min,
  max,
  onChange,
}: {
  label: string;
  frames: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  return (
    <label className={s.fieldSmall}>
      {label}
      <input
        type="number"
        required
        min={Number((min / 30).toFixed(6))}
        max={Number((max / 30).toFixed(6))}
        step="any"
        inputMode="decimal"
        defaultValue={Number((frames / 30).toFixed(6))}
        onChange={(e) => onChange(Math.round(e.currentTarget.valueAsNumber * 30))}
      />
    </label>
  );
}

export function ClipTools({
  clip,
  index,
  count,
  frame,
  submit,
}: {
  clip: Clip;
  index: number;
  count: number;
  frame: number;
  submit: SubmitEdit;
}) {
  const [source, setSource] = useState(clip.sourceStartFrame);
  const [duration, setDuration] = useState(clip.durationFrames);
  const [volume, setVolume] = useState(Math.round(100 * clip.volume));
  const [fit, setFit] = useState(clip.fit);
  const [x, setX] = useState(clip.focusX);
  const [y, setY] = useState(clip.focusY);
  const [error, setError] = useState("");
  const canSplit = frame > clip.startFrame && frame < clip.startFrame + clip.durationFrames;
  return (
    <div className={ui.toolPane}>
      <div className={ui.formRow}>
        <button
          type="button"
          className={s.button}
          disabled={!canSplit}
          onClick={() =>
            void submit([{ type: "clip.split", id: clip.id, atFrame: frame }], "已在播放头处分割。")
          }
        >
          <Scissors size={15} />
          在播放头分割
        </button>
        <button
          type="button"
          className={s.icon}
          aria-label="前移片段"
          disabled={index === 0}
          onClick={() =>
            void submit([{ type: "clip.move", id: clip.id, toIndex: index - 1 }], "已移动片段。")
          }
        >
          <ArrowLeft size={16} />
        </button>
        <button
          type="button"
          className={s.icon}
          aria-label="后移片段"
          disabled={index === count - 1}
          onClick={() =>
            void submit([{ type: "clip.move", id: clip.id, toIndex: index + 1 }], "已移动片段。")
          }
        >
          <ArrowRight size={16} />
        </button>
        <button
          type="button"
          className={s.icon}
          aria-label="移除当前片段"
          disabled={count <= 1}
          onClick={() => void submit([{ type: "clip.remove", id: clip.id }], "已移除片段。")}
        >
          <Trash2 size={16} />
        </button>
      </div>
      <form
        className={ui.toolForm}
        onSubmit={(e) => {
          e.preventDefault();
          setError("");
          if (
            !Number.isFinite(source) ||
            !Number.isFinite(duration) ||
            source < 0 ||
            duration < 1 ||
            (clip.sourceFrames !== null && source + duration > clip.sourceFrames)
          ) {
            setError("请让入点和片长落在素材的实际时长内。");
            return;
          }
          const ops: OccOperation[] = [];
          if (source !== clip.sourceStartFrame || duration !== clip.durationFrames)
            ops.push({ type: "clip.trim", id: clip.id, sourceStartFrame: source, durationFrames: duration });
          if (volume !== Math.round(100 * clip.volume))
            ops.push({ type: "clip.volume", id: clip.id, volume: volume / 100 });
          if (fit !== clip.fit || x !== clip.focusX || y !== clip.focusY)
            ops.push({ type: "clip.fit", id: clip.id, fit, focusX: x, focusY: y });
          if (ops.length) void submit(ops, "已更新片段设置。");
        }}
      >
        <div className={ui.twoCol}>
          {clip.kind === "video" && (
            <Frames
              label="素材入点（秒）"
              frames={source}
              min={0}
              max={Math.max(0, (clip.sourceFrames ?? 1800) - 1)}
              onChange={setSource}
            />
          )}
          <Frames
            label="片段时长（秒）"
            frames={duration}
            min={1}
            max={clip.sourceFrames ?? 1800}
            onChange={setDuration}
          />
        </div>
        <div className={ui.twoCol}>
          <label className={s.fieldSmall}>
            原声音量（%）
            <input
              type="number"
              min="0"
              max="100"
              value={volume}
              disabled={clip.kind === "image"}
              onChange={(e) => setVolume(Number(e.target.value))}
            />
          </label>
          <label className={s.fieldSmall}>
            画面适配
            <select value={fit} onChange={(e) => setFit(e.target.value as Clip["fit"])}>
              <option value="contain">完整显示</option>
              <option value="cover">裁切铺满</option>
            </select>
          </label>
        </div>
        {fit === "cover" && (
          <div className={ui.twoCol}>
            <label className={s.fieldSmall}>
              横向取景
              <input
                type="range"
                min="0"
                max="100"
                value={x}
                onChange={(e) => setX(Number(e.target.value))}
              />
            </label>
            <label className={s.fieldSmall}>
              纵向取景
              <input
                type="range"
                min="0"
                max="100"
                value={y}
                onChange={(e) => setY(Number(e.target.value))}
              />
            </label>
          </div>
        )}
        {error && (
          <p role="alert" className={s.error}>
            {error}
          </p>
        )}
        <button type="submit" className={s.button}>
          <Check size={15} />
          应用片段设置
        </button>
      </form>
    </div>
  );
}

export function CaptionTools({
  cue,
  frame,
  total,
  submit,
  onNew,
}: {
  cue?: Caption;
  frame: number;
  total: number;
  submit: SubmitEdit;
  onNew: () => void;
}) {
  const [text, setText] = useState(cue?.text ?? "");
  const start = cue?.startFrame ?? Math.max(0, Math.min(total - 1, frame));
  const [from, setFrom] = useState(start);
  const [end, setEnd] = useState(cue ? start + cue.durationFrames : Math.min(total, start + 60));
  const [position, setPosition] = useState<Caption["position"]>(cue?.position ?? "bottom");
  const [size, setSize] = useState<Caption["size"]>(cue?.size ?? "medium");
  const [color, setColor] = useState<Caption["color"]>(cue?.color ?? "white");
  const [error, setError] = useState("");
  return (
    <form
      className={ui.toolForm}
      onSubmit={(e) => {
        e.preventDefault();
        setError("");
        if (
          !text.trim() ||
          !Number.isFinite(from) ||
          !Number.isFinite(end) ||
          from < 0 ||
          end > total ||
          end <= from
        ) {
          setError("请输入文字并选取有效的字幕起止时间。");
          return;
        }
        const fields = {
          text: text.trim(),
          startFrame: from,
          durationFrames: end - from,
          position,
          size,
          color,
        };
        void submit(
          [cue ? { type: "caption.update", id: cue.id, ...fields } : { type: "caption.add", ...fields }],
          cue ? "已更新字幕。" : "已添加定时字幕。",
        );
      }}
    >
      <label className={s.field}>
        {cue ? "修改字幕" : "新字幕"}
        <textarea
          aria-label={cue ? "修改字幕" : "新字幕"}
          required
          maxLength={250}
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="输入要显示的文字"
        />
      </label>
      <div className={ui.twoCol}>
        <Frames
          label="字幕开始（秒）"
          frames={from}
          min={0}
          max={Math.max(0, total - 1)}
          onChange={setFrom}
        />
        <Frames label="字幕结束（秒）" frames={end} min={1} max={total} onChange={setEnd} />
      </div>
      <div className={ui.threeCol}>
        <label className={s.fieldSmall}>
          位置
          <select value={position} onChange={(e) => setPosition(e.target.value as Caption["position"])}>
            <option value="top">顶部</option>
            <option value="center">中央</option>
            <option value="bottom">底部</option>
          </select>
        </label>
        <label className={s.fieldSmall}>
          字号
          <select value={size} onChange={(e) => setSize(e.target.value as Caption["size"])}>
            <option value="small">小</option>
            <option value="medium">中</option>
            <option value="large">大</option>
          </select>
        </label>
        <label className={s.fieldSmall}>
          颜色
          <select value={color} onChange={(e) => setColor(e.target.value as Caption["color"])}>
            <option value="white">白色</option>
            <option value="yellow">黄色</option>
            <option value="black">黑色</option>
          </select>
        </label>
      </div>
      {error && (
        <p role="alert" className={s.error}>
          {error}
        </p>
      )}
      <div className={s.actions}>
        <button type="submit" className={s.primary} disabled={!text.trim()}>
          {cue ? "应用字幕修改" : "添加字幕"}
        </button>
        {cue && (
          <>
            <button type="button" className={s.button} onClick={onNew}>
              <Plus size={15} />
              再加一条
            </button>
            <button
              type="button"
              className={s.icon}
              aria-label="删除这条字幕"
              onClick={() => void submit([{ type: "caption.remove", id: cue.id }], "字幕已删除。")}
            >
              <Trash2 size={15} />
            </button>
          </>
        )}
      </div>
    </form>
  );
}

export function TransitionTools({
  clips,
  initialId,
  transitions,
  submit,
}: {
  clips: Clip[];
  initialId?: string;
  transitions: OccView["transitions"];
  submit: SubmitEdit;
}) {
  const first = clips.slice(1).find((item) => item.id === initialId)?.id ?? clips[1]?.id ?? "";
  const [id, select] = useState(first);
  const active = transitions.find((item) => item.incomingId === id);
  if (clips.length < 2)
    return <p className={ui.note}>需要两个相邻片段才能添加转场。可先在播放头分割视频，或添加另一份素材。</p>;
  return (
    <div className={ui.toolForm}>
      <label className={s.fieldSmall}>
        片段连接处
        <select value={id} onChange={(e) => select(e.target.value)}>
          {clips.slice(1).map((item, i) => (
            <option value={item.id} key={item.id}>
              片段 {i + 1} → {i + 2} · {item.name}
            </option>
          ))}
        </select>
      </label>
      <TransitionForm key={id} incomingId={id} previous={active} submit={submit} />
    </div>
  );
}

function TransitionForm({
  incomingId,
  previous,
  submit,
}: {
  incomingId: string;
  previous?: OccView["transitions"][number];
  submit: SubmitEdit;
}) {
  const [kind, setKind] = useState<"cut" | "dissolve" | "wipe">(previous?.kind ?? "dissolve");
  const [duration, setDuration] = useState(previous?.durationFrames ?? 15);
  return (
    <form
      className={ui.toolForm}
      onSubmit={(e) => {
        e.preventDefault();
        if (kind === "cut" || duration > 0)
          void submit(
            [
              {
                type: "transition.set",
                incomingId,
                kind,
                ...(kind === "cut" ? {} : { durationFrames: duration }),
              },
            ],
            "已更新转场。",
          );
      }}
    >
      <div className={ui.twoCol}>
        <label className={s.fieldSmall}>
          转场效果
          <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
            <option value="cut">直接切换</option>
            <option value="dissolve">叠化</option>
            <option value="wipe">擦除</option>
          </select>
        </label>
        {kind !== "cut" && (
          <Frames label="转场时长（秒）" frames={duration} min={2} max={90} onChange={setDuration} />
        )}
      </div>
      <button type="submit" className={s.button}>
        应用转场
      </button>
    </form>
  );
}

export function AssetTools({
  assets,
  clip,
  onUpload,
  submit,
}: {
  assets: A2Asset[];
  clip?: Clip;
  onUpload: (files: File[]) => Promise<UploadResult>;
  submit: SubmitEdit;
}) {
  const [id, setId] = useState("");
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState("");
  return (
    <fieldset className={ui.formArea} disabled={uploading}>
      <label className={s.field}>
        选择素材
        <select value={id} onChange={(e) => setId(e.target.value)}>
          <option value="">请选择</option>
          {assets.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
      <label className={ui.upload}>
        <Upload size={16} />
        {uploading ? "正在上传" : "上传照片或视频"}
        <input
          type="file"
          multiple
          aria-label="上传剪辑素材"
          accept="image/jpeg,image/png,image/webp,video/mp4,video/webm,video/quicktime"
          onChange={async (e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (!files.length) return;
            setUploading(true);
            setMessage("");
            try {
              const res = await onUpload(files);
              if (res.uploaded.length) setId(res.uploaded[0].id);
              setMessage(res.failures.join(" "));
            } catch (err) {
              setMessage(err instanceof Error ? err.message : "上传失败");
            } finally {
              setUploading(false);
            }
          }}
        />
      </label>
      {message && (
        <p className={s.notice} role="status">
          {message}
        </p>
      )}
      <div className={s.actions}>
        <button
          type="button"
          disabled={!id}
          className={s.button}
          onClick={() => void submit([{ type: "clip.add", assetId: id }], "已添加片段。")}
        >
          <Plus size={15} />
          添加到片尾
        </button>
        {clip && (
          <button
            type="button"
            disabled={!id}
            className={s.button}
            onClick={() =>
              void submit([{ type: "clip.replace", id: clip.id, assetId: id }], "已替换该片段的素材。")
            }
          >
            替换选中片段
          </button>
        )}
      </div>
    </fieldset>
  );
}
