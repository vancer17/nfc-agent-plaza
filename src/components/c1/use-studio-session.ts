/** C1 任务提交和状态同步。一次只同步一个会话，切换页面取消旧的读取与通知。 */
import { useEffect, useRef, useState } from "react";
import type { StudioAction, StudioMusic, StudioState, StudioTurn } from "@/domain/c1/studio";
import { readStudioJson } from "@/components/a2/studio-media";
import { createAnonymousId } from "@/lib/anonymous-id";
import { studioHref, studioUrl } from "./studio-view";

/** 相同内容的失败重发复用去重标识，避免首次创建时因回执丢失生成两个会话。 */
export type StudioSubmission = Omit<Extract<StudioAction,{action:"create"}>,"requestId">
  | Omit<Extract<StudioAction,{action:"variants"}>,"requestId">
  | Exclude<StudioAction,{action:"create"|"variants"}>;

/** 一个已加载的工作台在会话切换后整体重建。 */
export function useStudioSession(card: string, initial: StudioState): {
  state: StudioState; pending?: StudioTurn; sending: boolean; issue: string;
  addMusic: (music: StudioMusic) => void;
  submit: (input: StudioSubmission) => Promise<boolean>;
} {
  const [state, setState] = useState(initial);
  const [issue, setIssue] = useState("");
  const [sending, setSending] = useState(false);
  const [verifyStop, setVerifyStop] = useState(false);
  const active = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const previous = useRef<{ input: string; requestId: string } | null>(null);
  const pending = state.session?.turns.find(/** 已归档的消息无需继续请求。 */ turn =>
    turn.status === "queued" || turn.status === "running" || turn.status === "confirming");
  const url = studioUrl(card, state.session?.id);
  const task = pending?.requestId;
  const waiting = pending?.status === "confirming";
  const ready = state.ready;

  useEffect(/** 切换到其他门店、作品或离开时销毁旧请求。 */ () => {
    return /** 仅取消前端等待，任务由服务端管理。 */ (): void => { active.current?.abort(); };
  }, []);

  useEffect(/** 生成期间串行轮询，离线时低频重连。写操作期间暂停，避免旧回执覆盖新状态。 */ () => {
    if ((!task && ready && !verifyStop) || sending) return;
    // 停止响应可能早于工作进程收尾。等过一次停止检测后再读一次，接收在途的任务号或素材。
    const finalCheck = !task && ready;
    const controller = new AbortController();
    active.current = controller;
    let timer: ReturnType<typeof setTimeout>;
    /** 正常每两秒同步，网络故障时降低频率。 */
    async function update(): Promise<void> {
      let delay = task && !waiting ? 2000 : 15000;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
        const next = await readStudioJson<StudioState>(await fetch(url, { signal, cache: "no-store" }));
        if (controller.signal.aborted) return;
        setState(next);
        setIssue("");
      } catch {
        if (controller.signal.aborted) return;
        delay = task && !waiting ? 5000 : 15000;
        if (!finalCheck) setIssue("暂时无法获取进度，正在重新连接…");
      }
      if (finalCheck) { setVerifyStop(false); return; }
      timer = setTimeout(update, delay);
    }
    timer = setTimeout(update, finalCheck ? 2000 : task && !waiting ? 1200 : 15000);
    return /** 离开任务后不再读取它的回执。 */ (): void => { clearTimeout(timer); controller.abort(); };
  }, [url, task, sending, ready, waiting, verifyStop]);

  /** 回执成功后才清空输入框并更新可恢复地址。 */
  async function submit(input: StudioSubmission): Promise<boolean> {
    if (writing.current) return false;
    // 报价确认必须对应当前挂起的一轮。放弃和同意也不能并发提交。
    if (input.action === "approve" || input.action === "decline") {
      if (!waiting || input.requestId !== task || input.quoteId !== pending.quote?.id) return false;
    } else if (waiting) return false;
    writing.current = true;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setSending(true);
    setIssue("");
    try {
      const payload = JSON.stringify(input);
      const enqueue = input.action === "create" || input.action === "variants";
      if (enqueue && previous.current?.input !== payload) {
        previous.current = {input: payload, requestId: createAnonymousId()};
      }
      const body = enqueue ? JSON.stringify({...input, requestId: previous.current?.requestId}) : payload;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
      const response = await fetch(url, { method: "POST", signal, body, headers: {"Content-Type":"application/json"} });
      const next = await readStudioJson<StudioState>(response);
      if (controller.signal.aborted) return false;
      if (!state.session && next.session) window.history.replaceState(null, "", studioHref(card, next.session.id));
      previous.current = null;
      setVerifyStop(input.action === "stop");
      setState(next);
      return true;
    } catch (error) {
      if (!controller.signal.aborted) setIssue(error instanceof Error ? error.message : "操作没有完成，请稍后重试。");
      return false;
    } finally {
      writing.current = false;
      if (!controller.signal.aborted) setSending(false);
    }
  }
  /** 配乐上传的服务器回执也属于当前作品，返回对话再打开时仍可使用。 */
  function addMusic(music: StudioMusic): void {
    setState(/** 已归档的配乐不重复加入列表。 */ current => {
      const session = current.session;
      if (!session || session.music?.some(/** 以归档标识去重。 */ item => item.id === music.id)) return current;
      return {...current, session:{...session,music:[music,...(session.music ?? [])]}};
    });
  }
  return {state, pending, sending, issue, submit, addMusic};
}
