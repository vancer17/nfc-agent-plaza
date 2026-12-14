/** 顾客版 OpenChatCut 剪辑台。按钮和自然语言均作用于当前私有工程的同一个版本。 */
"use client";
import { useContentFetch } from "./content-scope";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Captions,
  Check,
  Download,
  Film,
  Image as ImageIcon,
  Layers,
  MoreHorizontal,
  Plus,
  Sparkles,
  X,
  LoaderCircle,
  Redo2,
  Send,
  SquareSplitHorizontal,
  Undo2,
} from "lucide-react";
import type { A2Asset, A2Record } from "@/domain/a2/model";
import type { OccOperation, OccView } from "@/domain/a2/occ";
import type { UploadResult } from "./generation-form";
import { apiFailure, frameTime, OccPlayer, renderUrl } from "./occ-player";
import {
  AssetTools,
  CaptionTools,
  ClipTools,
  TransitionTools,
} from "./occ-controls";
import { OccBackground, type CutoutRequest } from "./occ-background";
import { OccTimeline } from "./occ-timeline";
import st from "./c1-editor.module.css";
import s from "./studio.module.css";
import ui from "./occ.module.css";

interface Props {
  record: A2Record;
  cardId: string;
  assets: A2Asset[];
  privateIds: Set<string>;
  onExit: () => void;
  exitLabel?: string;
  onOpen: (r: A2Record) => void;
  onCopied: (r: A2Record) => void;
  onAsset: (a: A2Asset) => void;
  onUpload: (files: File[]) => Promise<UploadResult>;
}
type Tool = "clip" | "caption" | "transition" | "background" | "assets" | "ai";
const panels = [
  { id: "clip", name: "片段", icon: Film },
  { id: "caption", name: "字幕", icon: Captions },
  { id: "transition", name: "转场", icon: SquareSplitHorizontal },
  { id: "background", name: "背景", icon: ImageIcon },
  { id: "assets", name: "素材", icon: Layers },
  { id: "ai", name: "AI 帮我剪", icon: Sparkles },
] as const;
interface Reply {
  project: OccView;
  name?: string;
  message?: string;
  cutout?: CutoutRequest;
}
export function OccEditor({
  record,
  cardId,
  assets,
  privateIds,
  onAsset,
  onExit,
  exitLabel = "返回项目列表",
  onOpen,
  onCopied,
  onUpload,
}: Props) {
  const contentFetch = useContentFetch();
  const [project, setProject] = useState<OccView | null>(null);
  const [name, setName] = useState(record.name);
  const [renaming, setRenaming] = useState(false);
  const [newName, setNewName] = useState(record.name);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [download, setDownload] = useState(false);
  const [tool, setTool] = useState<Tool>("clip");
  const [sheet, setSheet] = useState(false);
  const [layout, setLayout] = useState<"compact" | "medium" | "wide">("compact");
  const compact = layout === "compact";
  const editor = useRef<HTMLElement>(null);
  const [more, setMore] = useState(false);
  const inspector = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [clipId, setClipId] = useState("");
  const [cueId, setCueId] = useState("");
  const [frame, setFrame] = useState(0);
  const [instruction, setInstruction] = useState("");
  const [copy, setCopy] = useState<"work" | "template" | null>(null);
  const [copyName, setCopyName] = useState("");
  const [cutout, setCutout] = useState<CutoutRequest | undefined>();
  const locked = useRef(false);
  const editorPath = "/api/a2/library/" + encodeURIComponent(record.id) + "/editor";
  const api = editorPath + "?cardId=" + encodeURIComponent(cardId);
  const selected =
    project?.clips.find((clip) => clip.id === clipId) ?? project?.clips[0];
  const cue = project?.captions.find((item) => item.id === cueId);
  const index =
    project?.clips.findIndex((clip) => clip.id === selected?.id) ?? -1;
  useEffect(() => {
    const node = editor.current;
    if (!node) return;
    // 工作台侧栏和外层留白都会压缩剪辑区域，CSS 和工具面板使用同一个尺寸状态。
    const measure = (width: number) => {
      const next = width < 768 ? "compact" : width <= 1000 ? "medium" : "wide";
      setLayout(next);
      if (next !== "compact") setSheet(false);
    };
    measure(node.clientWidth);
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect.width));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!more) return;
    const dismiss = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) setMore(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMore(false);
        menu.current?.querySelector("button")?.focus();
      }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [more]);
  useEffect(() => {
    if (!sheet || !compact) return;
    const panel = inspector.current;
    const button = panel?.querySelector<HTMLButtonElement>("button");
    button?.focus();
    const priorOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSheet(false);
        return;
      }
      if (event.key !== "Tab" || !panel) return;
      const nodes = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]',
        ),
      ).filter((node) => node.getClientRects().length);
      const target = event.shiftKey ? nodes.at(-1) : nodes[0];
      if (
        document.activeElement === (event.shiftKey ? nodes[0] : nodes.at(-1))
      ) {
        event.preventDefault();
        target?.focus();
      }
    };
    document.addEventListener("keydown", keyboard);
    return () => {
      document.removeEventListener("keydown", keyboard);
      document.body.style.overflow = priorOverflow;
      opener.current?.focus({ preventScroll: true });
    };
  }, [sheet, compact]);
  function openTool(next: Tool) {
    if (!sheet) opener.current = document.activeElement as HTMLElement | null;
    setTool(next);
    setSheet(compact);
  }
  function pickClip(id: string, transition = false) {
    const clip = project?.clips.find((c) => c.id === id);
    if (!clip) return;
    setClipId(id);
    setCueId("");
    setFrame(clip.startFrame);
    openTool(transition ? "transition" : "clip");
  }
  function pickCue(id: string) {
    const item = project?.captions.find((c) => c.id === id);
    if (!item) return;
    setCueId(id);
    setFrame(item.startFrame);
    const under = project?.clips
      .filter(
        (c) =>
          item.startFrame >= c.startFrame &&
          item.startFrame < c.startFrame + c.durationFrames,
      )
      .at(-1);
    if (under) setClipId(under.id);
    openTool("caption");
  }
  const init = useCallback((data: Reply) => {
    setProject(data.project);
    if (data.name) {
      setName(data.name);
      setNewName(data.name);
    }
    setFrame((value) =>
      Math.min(value, Math.max(0, data.project.totalFrames - 1)),
    );
  }, []);
  useEffect(() => {
    const ctrl = new AbortController();
    void contentFetch(api, { signal: ctrl.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error(await apiFailure(response));
        const data = (await response.json()) as Reply;
        if (!ctrl.signal.aborted) {
          init(data);
          setError("");
        }
      })
      .catch((err) => {
        if (!ctrl.signal.aborted)
          setError(err instanceof Error ? err.message : "剪辑工程未能载入。");
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [api, attempt, init, contentFetch]);
  async function mutate(payload: Record<string, unknown>, done: string) {
    if (!project || locked.current) return false;
    locked.current = true;
    setBusy(true);
    setStatus("");
    setError("");
    try {
      const response = await contentFetch(api, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: project.version, ...payload }),
      });
      if (!response.ok) throw new Error(await apiFailure(response));
      const result = (await response.json()) as Reply;
      init(result);
      if (result.cutout) {
        setTool("background");
        setClipId(result.cutout.clipId);
        setFrame(
          result.project.clips.find((c) => c.id === result.cutout?.clipId)
            ?.startFrame ?? frame,
        );
        setCutout(result.cutout);
      }
      if (result.project.version !== project.version) {
        const added = result.project.captions.find(
          (item) => !project.captions.some((old) => old.id === item.id),
        );
        if (added) {
          setCueId(added.id);
          setFrame(added.startFrame);
          setTool("caption");
        } else if (
          tool === "caption" &&
          cueId &&
          !result.project.captions.some((item) => item.id === cueId)
        )
          setCueId("");
        const addedClip = result.project.clips.find(
          (item) => !project.clips.some((old) => old.id === item.id),
        );
        if (addedClip) {
          setClipId(addedClip.id);
          setFrame(addedClip.startFrame);
        }
      }
      if (
        payload.instruction &&
        !result.cutout &&
        result.project.version !== project.version
      ) {
        const changedCue = result.project.captions.find((c) => {
          const prev = project.captions.find((old) => old.id === c.id);
          return !prev || JSON.stringify(prev) !== JSON.stringify(c);
        });
        const changedTransition = [
          ...result.project.transitions,
          ...project.transitions,
        ].find((t) => {
          const prev = project.transitions.find(
            (old) => old.incomingId === t.incomingId,
          );
          const next = result.project.transitions.find(
            (newer) => newer.incomingId === t.incomingId,
          );
          return (
            prev?.kind !== next?.kind ||
            prev?.durationFrames !== next?.durationFrames
          );
        });
        const changedClip = result.project.clips.find((c) => {
          const prev = project.clips.find((old) => old.id === c.id);
          return !prev || JSON.stringify(prev) !== JSON.stringify(c);
        });
        if (changedCue) {
          setCueId(changedCue.id);
          setFrame(changedCue.startFrame);
          setTool("caption");
          const under = result.project.clips
            .filter(
              (c) =>
                changedCue.startFrame >= c.startFrame &&
                changedCue.startFrame < c.startFrame + c.durationFrames,
            )
            .at(-1);
          if (under) setClipId(under.id);
        } else if (changedTransition || changedClip) {
          const target =
            result.project.clips.find(
              (c) => c.id === changedTransition?.incomingId,
            ) ?? changedClip;
          if (target) {
            setClipId(target.id);
            setFrame(target.startFrame);
          }
          setCueId("");
          setTool(changedTransition ? "transition" : "clip");
        }
        setSheet(false);
      }
      setStatus(result.message || done);
      return true;
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "编辑失败，可重新读取工程。",
      );
      return false;
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  const submit = (operations: OccOperation[], message: string) =>
    mutate({ operations }, message);
  async function saveCopy() {
    if (!copy || !project || !copyName.trim() || locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      const res = await contentFetch(editorPath + "/copy?cardId=" + encodeURIComponent(cardId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: copy,
          cardId,
          version: project.version,
          name: copyName.trim(),
        }),
      });
      if (!res.ok) throw new Error(await apiFailure(res));
      const saved = (await res.json()).record as A2Record;
      onCopied(saved);
      setCopy(null);
      if (copy === "work") {
        onOpen(saved);
      } else {
        setStatus("工程母版已保存，可以在「我的母版」中套用。");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "另存失败。");
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  async function downloadFilm() {
    if (!project || download) return;
    setDownload(true);
    setError("");
    try {
      const res = await contentFetch(renderUrl(record.id, project.version, false, cardId), {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(await apiFailure(res));
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = (name || "到店短片") + ".mp4";
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "导出失败，请再试一次。");
    } finally {
      setDownload(false);
    }
  }
  function beginCopy(kind: "work" | "template") {
    setCopyName(
      (name + (kind === "template" ? " · 母版" : " · 副本")).slice(0, 64),
    );
    setCopy(kind);
  }

  return (
    <section ref={editor} className={st.editor} data-editor-layout={layout} aria-label="剪辑工作区">
      <header className={st.header}>
        <button
          type="button"
          className={st.back}
          title={exitLabel}
          aria-label={exitLabel}
          disabled={busy}
          onClick={onExit}
        >
          <ArrowLeft size={18} />
          <span>{exitLabel}</span>
        </button>
        <div className={st.projectTitle}>
          <span>{record.kind === "template" ? "工程母版" : "视频剪辑"}</span>
          <h2 title={name}>{name}</h2>
        </div>
        <span className={st.saved} role="status">
          {busy ? (
            <LoaderCircle size={14} className={ui.spin} />
          ) : project && !error ? (
            <Check size={14} />
          ) : null}
          <span>
            {busy
              ? "正在处理"
              : error
                ? "操作未完成"
                : project
                  ? "更改已保存"
                  : loading
                    ? "正在载入"
                    : ""}
          </span>
        </span>
        {project && (
          <div className={st.headerActions}>
            <div className={st.history}>
              <button
                type="button"
                disabled={busy || !project.canUndo}
                title="撤销"
                aria-label="撤销"
                onClick={() => void mutate({ undo: true }, "已撤销上一步。")}
              >
                <Undo2 size={17} />
              </button>
              <button
                type="button"
                disabled={busy || !project.canRedo}
                title="重做"
                aria-label="重做"
                onClick={() => void mutate({ redo: true }, "已重做。")}
              >
                <Redo2 size={17} />
              </button>
            </div>
            <div ref={menu} className={st.more}>
              <button
                type="button"
                aria-label="更多项目操作"
                title="更多项目操作"
                aria-expanded={more}
                onClick={() => setMore(!more)}
                disabled={busy}
              >
                <MoreHorizontal size={18} />
              </button>
              {more && (
                <div className={st.menu}>
                  <button
                    type="button"
                    onClick={() => {
                      setNewName(name);
                      setRenaming(true);
                      setCopy(null);
                      setMore(false);
                    }}
                  >
                    改名
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      beginCopy("template");
                      setRenaming(false);
                      setMore(false);
                    }}
                  >
                    另存为我的母版
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      beginCopy("work");
                      setRenaming(false);
                      setMore(false);
                    }}
                  >
                    {record.kind === "template" ? "套用母版" : "另存作品"}
                  </button>
                </div>
              )}
            </div>
            <button
              type="button"
              className={s.primary}
              aria-label={download ? "正在导出 MP4" : "导出 MP4"}
              disabled={busy || download}
              onClick={() => void downloadFilm()}
            >
              {download ? (
                <LoaderCircle size={16} className={ui.spin} />
              ) : (
                <Download size={16} />
              )}
              <span>
                {download ? "导出中" : "导出"}{" "}
                <span className={st.format}>MP4</span>
              </span>
            </button>
          </div>
        )}
      </header>
      {renaming && (
        <form
          className={ui.inlineForm}
          onSubmit={async (e) => {
            e.preventDefault();
            if (
              newName.trim() &&
              (await mutate({ name: newName.trim() }, "名称已保存。"))
            )
              setRenaming(false);
          }}
        >
          <label className={s.fieldSmall}>
            作品名称
            <input
              value={newName}
              maxLength={64}
              onChange={(e) => setNewName(e.target.value)}
            />
          </label>
          <button
            type="submit"
            className={s.button}
            disabled={busy || !newName.trim()}
          >
            保存名称
          </button>
          <button
            type="button"
            className={s.button}
            disabled={busy}
            onClick={() => setRenaming(false)}
          >
            取消
          </button>
        </form>
      )}
      {copy && (
        <form
          className={ui.inlineForm}
          onSubmit={(e) => {
            e.preventDefault();
            void saveCopy();
          }}
        >
          <label className={s.fieldSmall}>
            {copy === "template" ? "保存的母版名称" : "新作品名称"}
            <input
              value={copyName}
              maxLength={64}
              onChange={(e) => setCopyName(e.target.value)}
            />
          </label>
          <button
            type="submit"
            disabled={busy || !copyName.trim()}
            className={s.button}
          >
            {copy === "template" ? "确认保存母版" : "创建作品"}
          </button>
          <button
            type="button"
            disabled={busy}
            className={s.button}
            onClick={() => setCopy(null)}
          >
            取消
          </button>
        </form>
      )}
      {error && !(sheet && compact) && (
        <div className={s.error} role="alert">
          {error}{" "}
          <button
            type="button"
            disabled={busy || loading}
            className={s.button}
            onClick={() => {
              setLoading(true);
              setAttempt((i) => i + 1);
            }}
          >
            重新读取工程
          </button>
        </div>
      )}
      {loading && !project && (
        <p role="status" className={s.notice}>
          正在打开剪辑工程…
        </p>
      )}

      {status && (
        <p className={st.status} role="status">
          {status}
        </p>
      )}
      {project && (
        <div className={st.workspace}>
          <aside className={st.library} aria-label="项目素材">
            <div className={st.panelTitle}>
              <h3>项目素材</h3>
              <button
                type="button"
                aria-label="添加或替换素材"
                title="添加或替换素材"
                disabled={busy}
                onClick={() => openTool("assets")}
              >
                <Plus size={16} />
              </button>
            </div>
            <div className={st.materialList}>
              {project.clips
                .filter(
                  (clip, index, clips) =>
                    clips.findIndex(
                      (other) => other.assetId === clip.assetId,
                    ) === index,
                )
                .map((clip) => {
                  const asset = assets.find((a) => a.id === clip.assetId);
                  const sourceFrames =
                    asset?.durationFrames ?? clip.sourceFrames;
                  const sourceLabel =
                    clip.kind === "image"
                      ? "图片"
                      : sourceFrames
                        ? Number(frameTime(sourceFrames)) + "s"
                        : "视频";
                  const active = selected?.assetId === clip.assetId;
                  return (
                    <button
                      type="button"
                      key={clip.assetId}
                      disabled={busy}
                      aria-pressed={active}
                      onClick={() =>
                        pickClip(active && selected ? selected.id : clip.id)
                      }
                      className={st.material}
                    >
                      <span className={st.thumb}>
                        {asset?.kind === "image" ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={asset.url} alt="" loading="lazy" />
                        ) : asset ? (
                          <video
                            muted
                            playsInline
                            preload="metadata"
                            src={asset.url + "#t=0.001"}
                            aria-hidden="true"
                          />
                        ) : (
                          <Film size={22} />
                        )}
                        <small>{sourceLabel}</small>
                      </span>
                      <strong>{asset?.name ?? clip.name}</strong>
                    </button>
                  );
                })}
            </div>
          </aside>
          <div className={st.stage}>
            <OccPlayer
              id={record.id}
              cardId={cardId}
              project={project}
              frame={frame}
              assets={assets}
              onFrame={setFrame}
            />
          </div>
          <div className={st.tools} role="group" aria-label="剪辑工具">
            {panels.map(({ id, name: label, icon: Icon }) => (
              <button
                type="button"
                key={id}
                data-ai={id === "ai"}
                aria-pressed={tool === id && (!compact || sheet)}
                disabled={busy || loading}
                onClick={() => {
                  if (id === "caption") setCueId("");
                  openTool(id);
                }}
              >
                <Icon size={17} />
                {label}
              </button>
            ))}
          </div>
          {sheet && compact && (
            <div
              className={st.backdrop}
              aria-hidden="true"
              onClick={() => setSheet(false)}
            />
          )}
          <aside
            ref={inspector}
            className={st.inspector}
            data-open={sheet}
            role={sheet && compact ? "dialog" : undefined}
            aria-modal={sheet && compact ? true : undefined}
            aria-label="剪辑属性"
          >
            <div className={st.panelTitle}>
              <div>
                <small>属性</small>
                <h3>{panels.find((p) => p.id === tool)?.name}</h3>
              </div>
              <button
                type="button"
                className={st.close}
                aria-label="关闭工具面板"
                onClick={() => setSheet(false)}
              >
                <X size={19} />
              </button>
            </div>
            {error && sheet && compact && (
              <div role="alert" className={s.error}>
                {error}{" "}
                <button
                  type="button"
                  className={s.button}
                  disabled={busy || loading}
                  onClick={() => {
                    setLoading(true);
                    setAttempt((i) => i + 1);
                  }}
                >
                  重新读取工程
                </button>
              </div>
            )}
            <fieldset className={ui.formArea} disabled={busy || loading}>
              {tool === "ai" && (
                <form
                  className={ui.ai}
                  aria-label="AI 辅助剪辑"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    if (!instruction.trim()) return;
                    const applied = await mutate(
                      {
                        instruction: instruction.trim(),
                        selection: {
                          frame,
                          ...(selected ? { clipId: selected.id } : {}),
                          ...(cue ? { captionId: cue.id } : {}),
                        },
                      },
                      "已处理剪辑指令。",
                    );
                    if (applied) setInstruction("");
                  }}
                >
                  <label className={s.field}>
                    <strong>剪辑指令</strong>
                    <textarea
                      aria-label="AI 帮我剪"
                      value={instruction}
                      disabled={busy}
                      rows={2}
                      maxLength={1200}
                      placeholder="例如：从第 2 秒起加上「今天的牛肉面」，显示 2 秒。"
                      onChange={(e) => setInstruction(e.target.value)}
                    />
                  </label>
                  <div className={ui.commandLine}>
                    <span>可继续手动微调或撤销。</span>
                    <button
                      className={s.primary}
                      type="submit"
                      disabled={busy || !instruction.trim()}
                    >
                      <Send size={15} />
                      执行剪辑
                    </button>
                  </div>
                </form>
              )}
              {tool === "clip" && selected && (
                <ClipTools
                  key={selected.id + ":" + project.version}
                  clip={selected}
                  index={index}
                  count={project.clips.length}
                  frame={frame}
                  submit={submit}
                />
              )}
              {tool === "caption" && (
                <CaptionTools
                  key={(cue?.id ?? "new") + ":" + project.version}
                  cue={cue}
                  frame={frame}
                  total={project.totalFrames}
                  submit={submit}
                  onNew={() => setCueId("")}
                />
              )}
              {tool === "transition" && (
                <TransitionTools
                  key={(selected?.id ?? "") + ":" + project.version}
                  clips={project.clips}
                  transitions={project.transitions}
                  initialId={selected?.id}
                  submit={submit}
                />
              )}
              <div hidden={tool !== "background"}>
                <OccBackground
                  recordId={record.id}
                  cardId={cardId}
                  project={project}
                  clip={selected}
                  assets={assets}
                  privateIds={privateIds}
                  submit={submit}
                  onAsset={onAsset}
                  editing={busy}
                  request={cutout}
                  onHandled={() => setCutout(undefined)}
                />
              </div>
              {tool === "assets" && (
                <AssetTools
                  assets={assets}
                  clip={selected}
                  onUpload={onUpload}
                  submit={submit}
                />
              )}
            </fieldset>
          </aside>
          <OccTimeline
            project={project}
            frame={frame}
            clipId={selected?.id}
            cueId={cueId}
            busy={busy || loading}
            onSeek={setFrame}
            onClip={pickClip}
            onCue={pickCue}
            submit={submit}
          />
        </div>
      )}
    </section>
  );
}
