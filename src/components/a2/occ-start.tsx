/** 从顾客私人素材或门店授权的样片素材建立新版可编辑作品。 */
"use client";
import { useEffect, useState } from "react";
import Image from "next/image";
import { ArrowLeft, Film, Layers, Plus, Upload } from "lucide-react";
import { A2_FPS, type A2Asset, type A2Record } from "@/domain/a2/model";
import { createAnonymousId } from "@/lib/anonymous-id";
import type { StudioDraft } from "./video-editor";
import type { UploadResult } from "./generation-form";
import s from "./studio.module.css";
import ui from "./occ.module.css";

interface Props {
  draft: StudioDraft;
  assets: A2Asset[];
  ready: boolean;
  onCreate: (draft: StudioDraft) => Promise<A2Record>;
  onOpen: (record: A2Record) => void;
  onClassic: (draft: StudioDraft) => void;
  onUpload: (files: File[]) => Promise<UploadResult>;
  onExit: () => void;
}
export function OccStart({ draft, assets, ready, onCreate, onOpen, onClassic, onUpload, onExit }: Props) {
  const [name, setName] = useState(draft.name);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dirty = name !== draft.name || selected.length > 0;
  useEffect(() => {
    if (!dirty) return;
    const unload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    function guard(e: MouseEvent) {
      const a = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (
        !a ||
        a.hasAttribute("download") ||
        e.button !== 0 ||
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey ||
        a.origin !== window.location.origin ||
        a.href === window.location.href
      )
        return;
      if (!window.confirm("离开前要放弃尚未保存的修改吗？")) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
    window.addEventListener("beforeunload", unload);
    document.addEventListener("click", guard, true);
    return () => {
      window.removeEventListener("beforeunload", unload);
      document.removeEventListener("click", guard, true);
    };
  }, [dirty, draft.name]);
  function materialize(): StudioDraft {
    return {
      ...draft,
      name: name.trim(),
      shots: selected.map((id) => {
        const asset = assets.find((a) => a.id === id)!;
        return {
          id: createAnonymousId(),
          assetId: id,
          startFrame: 0,
          durationFrames: Math.min(60 * A2_FPS, asset.durationFrames ?? 3 * A2_FPS),
          text: "",
          fit: "contain",
          muted: false,
          replaceable: true,
        };
      }),
    };
  }
  async function create() {
    if (!name.trim() || !selected.length || busy) return;
    const next = materialize();
    if (next.shots.reduce((sum, shot) => sum + shot.durationFrames, 0) > 60 * A2_FPS) {
      setError("已选片段超过 60 秒，可先选一段进入剪辑台裁剪，再添加其他素材。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      onOpen(await onCreate(next));
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建作品失败，请重试。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className={s.panel} aria-label="创建剪辑作品">
      <div className={s.toolbar}>
        <button
          type="button"
          className={s.button}
          disabled={busy}
          onClick={() => {
            if (!dirty || window.confirm("离开前要放弃尚未保存的修改吗？")) onExit();
          }}
        >
          <ArrowLeft size={15} />
          返回草稿库
        </button>
      </div>
      <h2 className={s.sectionTitle}>新建剪辑作品</h2>
      <label className={s.field}>
        作品名称
        <input value={name} maxLength={64} disabled={busy} onChange={(e) => setName(e.target.value)} />
      </label>
      <h3 className={ui.groupTitle}>选择素材</h3>
      <p className={ui.note}>按选择顺序加入时间线，可在剪辑台继续添加或裁剪。</p>
      <fieldset disabled={!ready || busy} className={ui.formArea}>
        <label className={ui.upload}>
          <Upload size={16} />
          上传照片或视频
          <input
            type="file"
            multiple
            aria-label="选择上传文件"
            accept="image/jpeg,image/png,image/webp,video/mp4,video/webm,video/quicktime"
            onChange={async (e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = "";
              if (!files.length) return;
              setBusy(true);
              setError("");
              try {
                const result = await onUpload(files);
                setSelected((old) => [...old, ...result.uploaded.map((item) => item.id)].slice(0, 12));
                setError(result.failures.join(" "));
              } catch (err) {
                setError(err instanceof Error ? err.message : "上传失败");
              } finally {
                setBusy(false);
              }
            }}
          />
        </label>
        <div className={ui.assets}>
          {assets.map((asset) => {
            const position = selected.indexOf(asset.id);
            return (
              <button
                type="button"
                key={asset.id}
                aria-pressed={position >= 0}
                className={ui.asset}
                disabled={position === -1 && selected.length >= 12}
                onClick={() =>
                  setSelected((list) =>
                    list.includes(asset.id) ? list.filter((id) => id !== asset.id) : [...list, asset.id],
                  )
                }
              >
                {asset.kind === "image" ? (
                  <Image src={asset.url} alt="" unoptimized width={92} height={52} />
                ) : (
                  <Film size={23} />
                )}
                <span>{asset.name}</span>
                {position >= 0 && <b>{position + 1}</b>}
              </button>
            );
          })}
        </div>
        <div className={s.actions}>
          <button
            type="button"
            className={s.primary}
            disabled={!selected.length || !name.trim()}
            onClick={() => void create()}
          >
            <Plus size={15} />
            开始剪辑
          </button>
          <button type="button" className={s.button} onClick={() => onClassic(materialize())}>
            <Layers size={15} />
            分镜与母版编排
          </button>
        </div>
      </fieldset>
      {error && (
        <p role="alert" className={s.error}>
          {error}
        </p>
      )}
    </section>
  );
}
