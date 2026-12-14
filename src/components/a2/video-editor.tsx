/** 手机剪辑工作区。通过分镜编排与资产引用保存作品，并用插槽复用个人母版。 */
"use client";
import { useContentScope } from "./content-scope";
import { contentUrl } from "@/domain/a2/content-scope";
import { useEffect, useReducer, useState } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  BookmarkPlus,
  Download,
  Plus,
  Save,
  Scissors,
  Trash2,
  Undo2,
} from "lucide-react";
import {
  A2_FPS,
  type A2Asset,
  type A2Platform,
  type A2Record,
  type A2Shot,
} from "@/domain/a2/model";
import { createAnonymousId } from "@/lib/anonymous-id";
import { AssetPicker } from "./asset-picker";
import { StoryPreview } from "./story-preview";
import {
  assignAsset,
  lengthFrames,
  locateFrame,
  moveShot,
  seconds,
  splitShot,
} from "./timeline";
import styles from "./studio.module.css";

export interface StudioDraft {
  name: string;
  platform: A2Platform;
  shots: A2Shot[];
}
interface History {
  present: StudioDraft;
  past: StudioDraft[];
}
type DraftAction = { type: "edit"; value: StudioDraft } | { type: "undo" };
function historyReducer(state: History, action: DraftAction): History {
  if (action.type === "undo") {
    const present = state.past.at(-1);
    return present ? { present, past: state.past.slice(0, -1) } : state;
  }
  if (JSON.stringify(action.value) === JSON.stringify(state.present))
    return state;
  return {
    past: [...state.past.slice(-59), state.present],
    present: action.value,
  };
}
interface EditorProps {
  initial: StudioDraft;
  existing?: A2Record;
  assets: A2Asset[];
  privateIds: Set<string>;
  ready: boolean;
  merchantName: string;
  entryCardId?: string;
  status: string;
  onExit: () => void;
  exitLabel?: string;
  onSave: (
    kind: A2Record["kind"],
    draft: StudioDraft,
    existing?: A2Record,
  ) => Promise<A2Record>;
  onProject: (record: A2Record) => void;
  onUpload: (files: File[]) => Promise<string | undefined>;
  onDeleteAsset: (id: string) => Promise<void>;
}
const MAX_FRAMES = 60 * A2_FPS;
const MAX_SHOTS = 12;
function emptyShot(frames: number): A2Shot {
  return {
    id: createAnonymousId(),
    assetId: null,
    startFrame: 0,
    durationFrames: frames,
    text: "",
    fit: "cover",
    muted: false,
    replaceable: true,
  };
}
/** 秒数输入在提交时转换到 30 fps 帧；允许用户完整输入小数。 */
function TimeInput({
  label,
  frames,
  max,
  min,
  onValue,
}: {
  label: string;
  frames: number;
  max: number;
  min: number;
  onValue: (frames: number) => void;
}) {
  return (
    <label className={styles.fieldSmall}>
      {label}
      <input
        key={frames}
        type="number"
        inputMode="decimal"
        step="any"
        min={min / A2_FPS}
        max={max / A2_FPS}
        defaultValue={Number((frames / A2_FPS).toFixed(3))}
        onBlur={(event) => {
          const value = event.currentTarget.valueAsNumber;
          const result = Number.isFinite(value)
            ? Math.max(min, Math.min(max, Math.round(value * A2_FPS)))
            : frames;
          event.currentTarget.value = String(
            Number((result / A2_FPS).toFixed(3)),
          );
          if (result !== frames) onValue(result);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
      />
    </label>
  );
}

export function VideoEditor({
  initial,
  existing,
  assets,
  privateIds,
  ready,
  merchantName,
  entryCardId,
  status,
  onExit,
  exitLabel = "返回草稿库",
  onSave,
  onProject,
  onUpload,
  onDeleteAsset,
}: EditorProps) {
  const contentScope = useContentScope();
  const [history, dispatch] = useReducer(historyReducer, {
    present: initial,
    past: [],
  });
  const draft = history.present;
  const [saved, setSaved] = useState(JSON.stringify(initial));
  const [editingRecord, setEditingRecord] = useState(existing);
  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [templateName, setTemplateName] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{
    error: boolean;
    text: string;
  } | null>(null);
  const dirty = saved !== JSON.stringify(draft);
  const total = lengthFrames(draft.shots);
  const { index, offset } = locateFrame(draft.shots, frame);
  const shot = draft.shots[index];
  const media = assets.find((item) => item.id === shot?.assetId);
  const canAppend = total < MAX_FRAMES && draft.shots.length < MAX_SHOTS;
  const isTemplate = editingRecord?.kind === "template";

  useEffect(() => {
    if (!dirty) return;
    /** 站内链接由 Next.js 接管，不触发 beforeunload；取消导航时保留当前草稿。 */
    const guardLink = (event: MouseEvent): void => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>("a[href]");
      if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
      const current = window.location;
      if (link.origin !== current.origin || (link.pathname === current.pathname && link.search === current.search)) return;
      if (!window.confirm("离开前要放弃尚未保存的修改吗？")) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", guard);
    document.addEventListener("click", guardLink, true);
    return () => {
      window.removeEventListener("beforeunload", guard);
      document.removeEventListener("click", guardLink, true);
    };
  }, [dirty]);

  function edit(next: StudioDraft, targetFrame: number = frame) {
    setFeedback(null);
    setPlaying(false);
    setFrame(Math.max(0, Math.min(lengthFrames(next.shots) - 1, targetFrame)));
    dispatch({ type: "edit", value: next });
  }
  function editShots(shots: A2Shot[], targetFrame: number = frame) {
    edit({ ...draft, shots }, targetFrame);
  }
  function patchShot(fields: Partial<A2Shot>) {
    editShots(
      draft.shots.map((item, i) =>
        i === index ? { ...item, ...fields } : item,
      ),
      offset,
    );
  }
  function choose(asset: A2Asset, mode: "append" | "replace") {
    if (mode === "append" && canAppend) {
      editShots(
        [
          ...draft.shots,
          assignAsset(
            emptyShot(Math.min(3 * A2_FPS, MAX_FRAMES - total)),
            asset,
          ),
        ],
        total,
      );
    } else if (mode === "replace" && shot) {
      patchShot(assignAsset(shot, asset));
    }
  }
  function reorder(source: number, target: number) {
    const reordered = moveShot(draft.shots, source, target);
    if (reordered !== draft.shots)
      editShots(reordered, lengthFrames(reordered.slice(0, target)));
  }
  function split() {
    if (!shot || draft.shots.length >= MAX_SHOTS || shot.durationFrames < 2)
      return;
    const position = frame - offset;
    const at =
      position > 0 && position < shot.durationFrames
        ? position
        : Math.floor(shot.durationFrames / 2);
    editShots(
      splitShot(
        draft.shots,
        index,
        at,
        createAnonymousId(),
        media?.kind === "video",
      ),
      offset + at,
    );
  }
  function exit() {
    if (!dirty || window.confirm("离开前要放弃尚未保存的修改吗？")) onExit();
  }
  async function save(kind: A2Record["kind"]) {
    if (saving) return;
    const name = (
      kind === "template" ? (templateName ?? draft.name) : draft.name
    ).trim();
    if (!name || !draft.shots.length) {
      setFeedback({ error: true, text: "请填写名称并至少添加一个镜头。" });
      return;
    }
    if (kind === "work" && draft.shots.some((item) => !item.assetId)) {
      setFeedback({
        error: true,
        text: "作品还有待填镜头，请先选素材并替换空镜头，或保存为母版。",
      });
      return;
    }
    const next = { ...draft, name };
    setPlaying(false);
    setSaving(true);
    try {
      const old = editingRecord?.kind === kind ? editingRecord : undefined;
      const record = await onSave(kind, next, old);
      if (kind === "work" || isTemplate) {
        setEditingRecord(record);
        // 保留当前编辑中的画面，结构母版的可换镜头由服务器另存为空槽。
        if (draft.name !== name) dispatch({ type: "edit", value: next });
        setSaved(JSON.stringify(next));
      }
      setTemplateName(null);
      setFeedback({
        error: false,
        text:
          kind === "work"
            ? "作品已保存，可在「我的作品」继续剪辑。"
            : "母版已保存，可从「我的母版」创建独立作品。",
      });
    } catch (error) {
      setFeedback({
        error: true,
        text: error instanceof Error ? error.message : "保存失败，请重试。",
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-label="手机剪辑工作区">
      <div className={styles.toolbar}>
        <button
          type="button"
          className={styles.button}
          onClick={exit}
          disabled={saving}
        >
          <ArrowLeft size={15} />
          {exitLabel}
        </button>
        <span className={styles.muted}>
          {merchantName} · {isTemplate ? "编辑个人母版" : "剪辑作品"}
        </span>
      </div>
      <div className={styles.editor}>
        <StoryPreview
          shots={draft.shots}
          assets={assets}
          frame={frame}
          playing={playing}
          onFrame={setFrame}
          onPlaying={setPlaying}
        />
        <fieldset className={styles.panel} disabled={saving}>
          <legend className="sr-only">作品与分镜设置</legend>
          <div className={styles.rowEditor}>
            <label className={styles.field}>
              {isTemplate ? "母版名称" : "作品名称"}
              <input
                maxLength={64}
                value={draft.name}
                onChange={(e) => edit({ ...draft, name: e.target.value })}
              />
            </label>
            <div className={styles.line}>
              <label className={styles.fieldSmall}>
                目标平台
                <select
                  value={draft.platform}
                  onChange={(e) =>
                    edit({ ...draft, platform: e.target.value as A2Platform })
                  }
                >
                  <option value="douyin">抖音</option>
                  <option value="xiaohongshu">小红书</option>
                </select>
              </label>
              <span className={styles.muted}>
                9∶16 竖版 · {seconds(total)} 秒
              </span>
            </div>
            <div className={styles.toolbar} style={{ marginBottom: 0 }}>
              <h3 className={styles.sectionTitle}>分镜</h3>
              <button
                className={styles.button}
                type="button"
                disabled={!history.past.length}
                onClick={() => {
                  setPlaying(false);
                  setFrame(0);
                  setFeedback(null);
                  dispatch({ type: "undo" });
                }}
              >
                <Undo2 size={15} />
                撤销
              </button>
            </div>
            {draft.shots.length > 0 && (
              <div className={styles.scenes} role="group" aria-label="分镜列表">
                {draft.shots.map((item, i) => (
                  <button
                    key={item.id}
                    type="button"
                    className={styles.scene}
                    draggable
                    onDragStart={(event) => {
                      event.dataTransfer.setData(
                        "application/x-a2-shot",
                        item.id,
                      );
                      event.dataTransfer.effectAllowed = "move";
                    }}
                    onDragOver={(event) => {
                      if (
                        event.dataTransfer.types.includes(
                          "application/x-a2-shot",
                        )
                      )
                        event.preventDefault();
                    }}
                    onDrop={(event) => {
                      const id = event.dataTransfer.getData(
                        "application/x-a2-shot",
                      );
                      if (id) {
                        event.preventDefault();
                        reorder(
                          draft.shots.findIndex((part) => part.id === id),
                          i,
                        );
                      }
                    }}
                    aria-label={`选择分镜 ${i + 1}`}
                    aria-pressed={index === i}
                    onClick={() => {
                      setPlaying(false);
                      setFrame(lengthFrames(draft.shots.slice(0, i)));
                    }}
                  >
                    <strong>
                      镜头 {i + 1} · {seconds(item.durationFrames)}s
                    </strong>
                    <span>
                      {item.text ||
                        assets.find((a) => a.id === item.assetId)?.name ||
                        "待填镜头"}
                    </span>
                  </button>
                ))}
              </div>
            )}
            {shot ? (
              <>
                <div className={styles.sceneActions}>
                  <button
                    className={styles.icon}
                    aria-label="前移镜头"
                    title="前移镜头"
                    type="button"
                    disabled={index <= 0}
                    onClick={() => reorder(index, index - 1)}
                  >
                    <ArrowUp size={15} />
                  </button>
                  <button
                    className={styles.icon}
                    aria-label="后移镜头"
                    title="后移镜头"
                    type="button"
                    disabled={index >= draft.shots.length - 1}
                    onClick={() => reorder(index, index + 1)}
                  >
                    <ArrowDown size={15} />
                  </button>
                  <button
                    className={styles.button}
                    type="button"
                    disabled={
                      shot.durationFrames < 2 || draft.shots.length >= MAX_SHOTS
                    }
                    title="拖动播放头选择剪切点；停在开头时从中间切开"
                    onClick={split}
                  >
                    <Scissors size={15} />
                    分割
                  </button>
                  <button
                    className={styles.icon}
                    type="button"
                    aria-label="删除当前镜头"
                    title="删除当前镜头"
                    onClick={() =>
                      editShots(
                        draft.shots.filter((_, i) => i !== index),
                        offset,
                      )
                    }
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
                <div className={styles.fields}>
                  {media?.kind === "video" && (
                    <TimeInput
                      label="素材入点（秒）"
                      min={0}
                      max={Math.max(0, (media.durationFrames ?? 1) - 1)}
                      frames={shot.startFrame}
                      onValue={(startFrame) =>
                        patchShot({
                          startFrame,
                          durationFrames: Math.min(
                            shot.durationFrames,
                            (media.durationFrames ?? 1) - startFrame,
                          ),
                        })
                      }
                    />
                  )}
                  <TimeInput
                    label="镜头时长（秒）"
                    min={1}
                    max={Math.min(
                      MAX_FRAMES - total + shot.durationFrames,
                      media?.durationFrames != null
                        ? media.durationFrames - shot.startFrame
                        : MAX_FRAMES,
                    )}
                    frames={shot.durationFrames}
                    onValue={(durationFrames) => patchShot({ durationFrames })}
                  />
                  <label className={styles.fieldSmall}>
                    画面适配
                    <select
                      value={shot.fit}
                      onChange={(e) =>
                        patchShot({ fit: e.target.value as A2Shot["fit"] })
                      }
                    >
                      <option value="cover">铺满画面</option>
                      <option value="contain">完整画面</option>
                    </select>
                  </label>
                </div>
                {shot.fit === "cover" && media && (
                  <div className={styles.fields}>
                    <label className={styles.fieldSmall}>
                      横向取景（{shot.focusX ?? 50}%）
                      <input
                        type="range"
                        min={0}
                        max={100}
                        step={1}
                        className={styles.slider}
                        value={shot.focusX ?? 50}
                        onChange={(e) =>
                          patchShot({ focusX: Number(e.target.value) })
                        }
                      />
                    </label>
                    <label className={styles.fieldSmall}>
                      纵向取景（{shot.focusY ?? 50}%）
                      <input
                        type="range"
                        min={0}
                        max={100}
                        step={1}
                        className={styles.slider}
                        value={shot.focusY ?? 50}
                        onChange={(e) =>
                          patchShot({ focusY: Number(e.target.value) })
                        }
                      />
                    </label>
                  </div>
                )}
                <label className={styles.field}>
                  镜头文字
                  <textarea
                    value={shot.text}
                    maxLength={80}
                    rows={2}
                    placeholder="添加字幕或标题"
                    onChange={(e) => patchShot({ text: e.target.value })}
                  />
                </label>
                <div className={styles.line}>
                  <label className={styles.fieldSmall}>
                    文字样式
                    <select
                      value={shot.textStyle ?? "subtitle"}
                      onChange={(e) =>
                        patchShot({
                          textStyle: e.target.value as "subtitle" | "title",
                        })
                      }
                    >
                      <option value="subtitle">底部字幕</option>
                      <option value="title">居中标题</option>
                    </select>
                  </label>
                  {media?.kind === "video" && (
                    <label className={styles.check}>
                      <input
                        type="checkbox"
                        checked={!shot.muted}
                        onChange={(e) =>
                          patchShot({ muted: !e.target.checked })
                        }
                      />
                      保留视频原声
                    </label>
                  )}
                  <label className={styles.check}>
                    <input
                      type="checkbox"
                      checked={shot.replaceable}
                      disabled={!shot.assetId}
                      onChange={(e) =>
                        patchShot({ replaceable: e.target.checked })
                      }
                    />
                    另存母版时将此镜头留空待填
                  </label>
                </div>
              </>
            ) : (
              <p className={styles.muted}>
                从素材库添加镜头，或先放置空镜头来设计母版。
              </p>
            )}
            <div>
              <button
                type="button"
                className={styles.button}
                disabled={!canAppend}
                onClick={() =>
                  editShots(
                    [
                      ...draft.shots,
                      emptyShot(Math.min(3 * A2_FPS, MAX_FRAMES - total)),
                    ],
                    total,
                  )
                }
              >
                <Plus size={15} />
                添加空镜头
              </button>
            </div>
          </div>
          <AssetPicker
            assets={assets}
            privateIds={privateIds}
            canAppend={canAppend}
            hasShot={!!shot}
            ready={ready}
            onChoose={choose}
            onUpload={onUpload}
            onDelete={async (id) => {
              if (draft.shots.some((item) => item.assetId === id)) {
                setFeedback({
                  error: true,
                  text: "当前编辑还在使用这份素材，请先替换或删除对应镜头。",
                });
                return;
              }
              await onDeleteAsset(id);
            }}
          />
          {status && (
            <p className={styles.notice} role="status">
              {status}
            </p>
          )}
          <div className={styles.library}>
            <div className={styles.actions}>
              <button
                className={styles.primary}
                type="button"
                disabled={!ready || !draft.shots.length}
                onClick={() => void save("work")}
              >
                <Save size={15} />
                {isTemplate ? "保存为新作品" : "保存作品"}
              </button>
              <button className={styles.button} type="button" disabled={!ready || !draft.shots.length || draft.shots.some(item => !item.assetId)}
                onClick={async () => {
                  if (saving) return;
                  setSaving(true);
                  try {
                    const work = editingRecord?.kind === "work" && !dirty ? editingRecord :
                      await onSave("work", draft, editingRecord?.kind === "work" ? editingRecord : undefined);
                    onProject(work);
                  } catch (error) { setFeedback({error: true, text: error instanceof Error ? error.message : "无法打开剪辑工程。"}); }
                  finally { setSaving(false); }
                }}><Scissors size={15}/>进入 AI 剪辑台</button>
              {editingRecord?.kind === "work" && !dirty && (
                <a className={styles.button} href={contentUrl("/api/a2/library/" + encodeURIComponent(editingRecord.id) + "/export" + (entryCardId ? "?cardId=" + encodeURIComponent(entryCardId) : ""), contentScope)}
                  download={editingRecord.name + ".mp4"}><Download size={15}/>导出已保存版本</a>
              )}
              <button
                className={styles.button}
                type="button"
                disabled={!ready || !draft.shots.length}
                onClick={() => setTemplateName(draft.name)}
              >
                <BookmarkPlus size={15} />
                {isTemplate ? "保存母版" : "另存为我的母版"}
              </button>
            </div>
            {templateName !== null && (
              <div className={styles.templateForm}>
                <label className={styles.field}>
                  保存的母版名称
                  <input
                    autoFocus
                    maxLength={64}
                    value={templateName}
                    onChange={(e) => setTemplateName(e.target.value)}
                  />
                </label>
                <p className={styles.muted}>
                  保存镜头顺序、时长、文字和画面适配。勾选留空的镜头可以在下次使用时重新选材。
                </p>
                <div className={styles.actions}>
                  <button
                    className={styles.primary}
                    type="button"
                    onClick={() => void save("template")}
                  >
                    确认保存母版
                  </button>
                  <button
                    className={styles.button}
                    type="button"
                    onClick={() => setTemplateName(null)}
                  >
                    取消
                  </button>
                </div>
              </div>
            )}
            {saving && (
              <p role="status" className={styles.notice}>
                正在保存…
              </p>
            )}
            {feedback && (
              <p
                className={feedback.error ? styles.error : styles.notice}
                role={feedback.error ? "alert" : "status"}
              >
                {feedback.text}
              </p>
            )}
          </div>
        </fieldset>
      </div>
    </section>
  );
}
