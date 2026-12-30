/** B2 单条回复的本地编辑和串行写入。服务端版本只随可信回执推进，冲突稿保留原编辑起点。 */
"use client";

import { useCallback, useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import { z } from "zod";
import type { B2Task, B2TaskPatch } from "@/domain/b2/schema";
import { B2ApiError, b2Request } from "./api";

/** 旧标签页的暂存只有 base 和 value，缺少版本时须显式确认后才能提交。 */
const bufferSchema = z.object({
  base: z.string(), value: z.string(), revision: z.number().int().positive().optional(), paused: z.boolean().optional(),
});
/** 保存暂停的原因决定下一步可以读、核对或明确重试，均禁止自动补写。 */
type Pause = "reading" | "offline" | "conflict" | "retry";
/** 保存回执可推进本地基线，外部更新须重新核对，生成结果可撤销。 */
type Origin = "save" | "read" | "parent" | { generatedFrom: B2Task };
/** 本地编辑与正式任务分开保存，保留发生冲突之前的正文与版本。 */
interface DraftState {
  task: B2Task;
  edit: z.infer<typeof bufferSchema> | null;
  pause?: Pause;
  previous?: string;
}
/** 只有写入时才附加最新版本，按钮不能自行指定或更改正文。 */
type PatchAction<T = B2TaskPatch> = T extends { action: "save_draft" } ? never : Omit<T, "revision">;
/** 详情的按钮与防抖队列共享同一个服务端快照和编辑起点。 */
interface DraftSync {
  state: DraftState;
  latest: RefObject<DraftState>;
  live: RefObject<boolean>;
  saving: boolean;
  endpoint: string;
  editDraft: (value: string) => void;
  matchesEdit: (base: B2Task, draft: string) => boolean;
  keepEdit: (base: B2Task, draft: string) => void;
  takeServer: () => void;
  accept: (next: B2Task, origin?: Origin) => void;
  enqueue: <T>(operation: () => Promise<T>) => Promise<T>;
  patch: (action: PatchAction) => Promise<B2Task>;
  saveDraft: (confirmedRevision?: number) => Promise<B2Task | null>;
  readLatest: () => Promise<void>;
}

/** 列表和详情只读取本标签页可识别的手稿，浏览器禁用存储时保留内存中的编辑状态。 */
function storedEdit(task: B2Task): DraftState["edit"] {
  try {
    const value = sessionStorage.getItem("b2:unsaved-draft:" + task.id);
    return value ? bufferSchema.safeParse(JSON.parse(value)).data ?? null : null;
  } catch { return null; }
}

/** 列表也核对未打开任务的暂存。切换时的补存回执可能已经成功，读到同文即可解除暂停。 */
export function localDraftStatus(task: B2Task): "pending" | "saved" | undefined {
  const edit = storedEdit(task);
  if (!edit) return undefined;
  return edit.value.trim() === task.draft ? "saved" : "pending";
}

/** 同一任务刷新后只恢复本标签页的暂存，版本变化或已做决定时必须先核对。 */
function restore(task: B2Task): DraftState {
  const edit = storedEdit(task);
  if (!edit || edit.value.trim() === task.draft) return { task, edit: null };
  const changed = task.decision || task.manuallyRepliedAt || edit.base !== task.draft || edit.revision !== task.revision;
  return { task, edit, pause: changed ? "conflict" : edit.paused ? "retry" : undefined };
}

/** 错误回执或延迟的读取只能提供当前门店、当前原评的有效版本。 */
function matches(task: B2Task, next?: B2Task): next is B2Task {
  return next?.id === task.id && next.shopId === task.shopId && next.review?.id === task.review.id &&
    Number.isInteger(next.revision) && next.revision >= task.revision &&
    Number.isInteger(next.draftVersion) && next.draftVersion >= task.draftVersion &&
    (next.revision > task.revision || next.draft === task.draft) &&
    typeof next.draft === "string" && Array.isArray(next.messages);
}

/** 合并外部任务、保存回执和冲突后的主动读取。同标签页保存成功才能推进仍在输入的编辑起点。 */
function reconcile(state: DraftState, task: B2Task, origin?: Origin): DraftState {
  const { edit, previous } = state;
  if (!edit || edit.value.trim() === task.draft) {
    // 轮询可能先读到交付或另一窗口的编辑。仅本次成功 POST 能将提交前手稿与交付绑定。
    const base = typeof origin === "object" ? origin.generatedFrom : undefined;
    const undo = base && !edit && !task.decision && !task.manuallyRepliedAt && task.revision > base.revision &&
      task.draftVersion > base.draftVersion && task.draft !== base.draft ? base.draft : undefined;
    const sameDraft = state.task.draftVersion === task.draftVersion && state.task.draft === task.draft;
    return { task, edit: null, previous: undo || (sameDraft ? previous : undefined) };
  }
  if (task.decision || task.manuallyRepliedAt) return { task, edit, pause: "conflict" };
  if (origin === "save") return { task, edit: { base: task.draft, revision: task.revision, value: edit.value } };
  if (task.revision !== edit.revision || task.draft !== edit.base) return { task, edit, pause: "conflict" };
  return { ...state, task, pause: origin === "read" ? "retry" : state.pause };
}

/** 维护单个任务的临时稿、串行保存与版本核对。保存返回空值时，调用方必须停止后续业务操作。 */
export function useTaskDraft(task: B2Task, onTask: (next: B2Task) => void, blocked: boolean): DraftSync {
  const key = "b2:unsaved-draft:" + task.id;
  const endpoint = "/api/b2/tasks/" + encodeURIComponent(task.id);
  const [state, setState] = useState(/** 首次打开时与服务器正文核对。 */ (): DraftState => restore(task));
  const [saving, setSaving] = useState(false);
  const latest = useRef(state), live = useRef(true);
  const lastSave = useRef<{ from: number; to: number } | null>(null);
  const rejectedRevision = useRef<number | undefined>(undefined);
  const writes = useRef<Promise<unknown>>(Promise.resolve());

  const update = useCallback(/** 同步刷新队列可见状态并暂存原始基线，旧组件的迟到回执不得改写新暂存。 */
    (next: DraftState): void => {
      latest.current = next;
      if (!live.current) return;
      setState(next);
      try {
        if (next.edit) sessionStorage.setItem(key, JSON.stringify({ ...next.edit, paused: Boolean(next.pause) }));
        else sessionStorage.removeItem(key);
      } catch { /* 存储受限时仍保留当前详情中的编辑。 */ }
    }, [key]);

  const accept = useCallback<DraftSync["accept"]>(/** 过滤迟到回执，向列表同步正式任务。 */
    (next: B2Task, origin?: Origin): void => {
      const current = latest.current;
      if (!matches(current.task, next) || (origin === "parent" && current.task === next)) return;
      update(reconcile(current, next, origin));
      if (live.current && origin !== "parent") onTask(next);
    }, [onTask, update]);

  useEffect(/** 列表或外层传来的新版也走同一冲突判断。 */ (): void => {
    accept(task, "parent");
  }, [accept, task]);

  const enqueue = useCallback(/** 每个写入都等前项结束，错误交由各自调用者处理。 */
    <T,>(operation: () => Promise<T>): Promise<T> => {
      const result = writes.current.then(/** 本次操作不接收前项回执。 */ (): Promise<T> => operation());
      writes.current = result.catch(/** 队列继续接收下一次明确操作。 */ (): void => undefined);
      return result;
    }, []);

  const patch = useCallback(/** 仅在没有待核对的编辑时写入决定以外的任务事件。 */
    async (action: PatchAction): Promise<B2Task> => {
      const current = latest.current;
      if (current.pause) throw new Error("请先核对当前编辑。");
      const body = await b2Request<{ task: B2Task }>(endpoint, {
        method: "PATCH", body: JSON.stringify({ ...action, revision: current.task.revision }),
      });
      accept(body.task);
      return body.task;
    }, [accept, endpoint]);

  const readLatest = useCallback(/** 版本冲突、网络失败和响应丢失都先取一次快照，失败后只允许再次读取。 */
    async (): Promise<void> => {
      update({ ...latest.current, pause: "reading" });
      if (!live.current) return;
      try {
        const body = await b2Request<{ task: B2Task }>(endpoint);
        if (!matches(latest.current.task, body.task) || body.task.revision === rejectedRevision.current) {
          throw new Error("未取得当前评价的新版。");
        }
        accept(body.task, "read");
      } catch {
        if (latest.current.pause === "reading") update({ ...latest.current, pause: "offline" });
      }
    }, [accept, endpoint, update]);

  const saveDraft = useCallback(/** 核对编辑起点或商家刚刚确认的新版，出错后禁止排队中的下一项补写。 */
    async (confirmedRevision?: number): Promise<B2Task | null> => {
      const { task: base, edit, pause } = latest.current;
      if (pause === "reading" || pause === "offline") return null;
      if (confirmedRevision !== (pause ? base.revision : undefined)) return null;
      if (!edit) return base;
      if (base.decision || base.manuallyRepliedAt || (!pause && edit.revision !== base.revision)) return null;
      if (edit.value.trim() === base.draft) {
        update({ task: base, edit: null });
        return base;
      }
      if (live.current) setSaving(true);
      try {
        const body = await b2Request<{ task: B2Task }>(endpoint, {
          method: "PATCH", body: JSON.stringify({ action: "save_draft", revision: base.revision, draft: edit.value }),
        });
        if (!matches(base, body.task) || body.task.draft !== edit.value.trim()) throw new Error("保存回执与提交正文不符。");
        lastSave.current = { from: base.revision, to: body.task.revision };
        accept(body.task, "save");
        return latest.current.pause || latest.current.task.revision !== body.task.revision ? null : body.task;
      } catch (failure) {
        rejectedRevision.current = failure instanceof B2ApiError && failure.status === 409 ? base.revision : undefined;
        const next = failure instanceof B2ApiError ? failure.task : undefined;
        if (matches(latest.current.task, next) && next.revision > base.revision) accept(next, "read");
        else await readLatest();
        return null;
      } finally { if (live.current) setSaving(false); }
    }, [accept, endpoint, readLatest, update]);

  useEffect(/** 仅未暂停的本地修改进入防抖保存，队列执行时再次检查。 */ (): (() => void) | undefined => {
    if (!state.edit || state.pause || blocked || state.edit.value.trim() === state.task.draft) return;
    const timer = setTimeout(/** 保存失败由保存函数核对并展示。 */ (): void => { void enqueue(saveDraft); }, 650);
    return /** 继续输入或冲突时撤销原定时器。 */ (): void => clearTimeout(timer);
  }, [blocked, enqueue, saveDraft, state]);

  const leave = useEffectEvent(/** 正常切换时补存，存在冲突或读取失败时仅留在当前标签页。 */ (): void => {
    if (latest.current.edit && !latest.current.pause) void enqueue(
      /** 严格模式的模拟卸载会立即重新挂载，不必抢在防抖窗口内写入。 */
      async (): Promise<void> => { if (!live.current) await saveDraft(); },
    );
  });
  useEffect(/** 组件仅随任务身份切换，避免父组件回调变更触发补写。 */ (): (() => void) => {
    live.current = true;
    // 上一次卸载后补存可能已成功。重新打开确认同文后清掉旧暂存，避免之后又恢复旧稿。
    if (!latest.current.edit) {
      try { sessionStorage.removeItem(key); } catch { /* 存储受限时没有可清理的暂存。 */ }
    }
    return /** 解绑列表通知后保留已排队的普通保存。 */ (): void => {
      live.current = false;
      leave();
    };
  }, [key]);

  /** 继续编辑冲突稿时不改变最初版本，也不恢复自动写入。 */
  function editDraft(value: string): void {
    const current = latest.current;
    const edit = current.edit ?? { base: current.task.draft, revision: current.task.revision };
    update({ ...current, previous: undefined, edit: { ...edit, value } });
  }

  /** 决定和补记以点击时版本为准，只允许经过本地保存回执证明的版本推进。 */
  function matchesEdit(base: B2Task, draft: string): boolean {
    const current = latest.current, saved = lastSave.current;
    const server = current.task;
    if (!live.current || server.id !== base.id || server.shopId !== base.shopId || server.review.id !== base.review.id ||
      (current.edit?.value ?? server.draft).trim() !== draft.trim()) return false;
    return (server.revision === base.revision && server.draftVersion === base.draftVersion) ||
      (saved?.from === base.revision && saved.to === server.revision);
  }

  /** 复制后发生冲突，即使本地稿刚刚保存过也保留点击时那份文字，供商家核对。 */
  function keepEdit(base: B2Task, draft: string): void {
    const current = latest.current;
    if (!live.current || current.edit || current.task.draft === draft.trim()) return;
    update({ task: current.task, edit: { value: draft, base: base.draft, revision: base.revision }, pause: "conflict" });
  }

  /** 商家明确放弃本地编辑后直接使用已读取的快照，无需写服务器。 */
  function takeServer(): void {
    update({ task: latest.current.task, edit: null });
  }

  return { state, latest, live, saving, endpoint, editDraft, matchesEdit, keepEdit,
    takeServer, accept, enqueue, patch, saveDraft, readLatest };
}
