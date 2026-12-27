/** 顾客页在同一标签和点位复用匿名访问号，刷新与确认重试均可幂等。 */
import type { A1Progress, TaskSource, TaskStep } from "@/domain/a1/task";
import {createAnonymousId} from "./anonymous-id";
import type {FeedbackInput} from "@/server/shops/activity";

const visits = new Map<string,string>();
function visitId(card:string) {
  const key = "store-visit:"+card;
  let id = visits.get(card);
  if (!id) {
    try { id=sessionStorage.getItem(key) || undefined; } catch {}
    id ??= createAnonymousId();
    try { sessionStorage.setItem(key,id); } catch {}
    visits.set(card,id);
  }
  return id;
}
export function restartVisit(card:string) {
  visits.delete(card);
  try { sessionStorage.removeItem("store-visit:"+card); sessionStorage.removeItem("store-done:"+card); } catch {}
}
export function startRating(card:string) {
  try { if (sessionStorage.getItem("store-done:"+card)===visitId(card)) restartVisit(card); } catch {}
}
/** 操作序号随标签会话保存，同一访问刷新后继续；服务端按序号幂等并拒绝覆盖已提交结果。 */
const taskSequences = new Map<string, number>();
const pendingSteps = new Map<string, Promise<void>>();
const lastStages = new Map<string, TaskStep>();

function taskSource(): TaskSource {
  try {
    const referrer = new URL(document.referrer);
    if (referrer.origin === location.origin && referrer.pathname === "/agents/experience-assistant") return "directory";
  } catch { /* 入站链接通常没有可用的来源。 */ }
  return "point";
}

export function noteTaskScreen(card: string, step: TaskStep, started = false, source?: "directory") {
  const id = visitId(card);
  const key = "a1-step:" + id;
  let last = taskSequences.get(id) ?? 0;
  let lastStage = lastStages.get(id);
  try {
    if (sessionStorage.getItem("store-done:" + card) === id) return;
    last = Math.max(last, Number(sessionStorage.getItem(key)) || 0);
    lastStage ??= sessionStorage.getItem(key + ":last") as TaskStep | undefined;
  } catch { /* 本页仍可记录。 */ }
  if ((!started && last === 0) || last >= 10000 || lastStage === step) return;
  const sequence = last + 1;
  taskSequences.set(id, sequence);
  lastStages.set(id, step);
  try { sessionStorage.setItem(key, String(sequence)); sessionStorage.setItem(key + ":last", step); } catch { /* 本页序号仍可用。 */ }
  const progress: A1Progress = { sequence, step, source: source ?? taskSource() };
  const previous = pendingSteps.get(id) ?? Promise.resolve();
  const pending = previous.then(async () => {
    try {
      await fetch("/api/shop-visits/" + card, { method: "POST", keepalive: true,
        headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(2000),
        body: JSON.stringify({ visitId: id, progress }) });
    } catch { /* 采集失败时保留顾客的评价流程。 */ }
  });
  pendingSteps.set(id, pending);
  void pending.finally(() => { if (pendingSteps.get(id) === pending) pendingSteps.delete(id); });
}

// 同一标签与点位只发送一次打开事件；React 重挂载共享正在请求或已经成功的结果。
const tapRequests = new Map<string, { id: string; request: Promise<void> }>();
export function recordTapOnce(card: string) {
  const id = visitId(card);
  const previous = tapRequests.get(card);
  if (previous?.id === id) return previous.request;
  const request = sendVisit(card).catch(error => {
    if (tapRequests.get(card)?.id === id) tapRequests.delete(card);
    throw error;
  });
  tapRequests.set(card, { id, request });
  return request;
}

/** 仅记录顾客点击了已配置的平台。跳转不等待上报，也不发送评分、反馈或剪贴板。 */
export function noteReviewLaunch(card: string, platform: string): void {
  void fetch("/api/shop-visits/" + card, {
    method: "POST", keepalive: true, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ visitId: visitId(card), platform }),
  }).catch(() => { /* 弱网不影响同步唤起 App。 */ });
}

export async function sendVisit(card:string,feedback?:FeedbackInput,selectionKey?:string) {
  const id=visitId(card);
  if (feedback && pendingSteps.has(id)) {
    // 让开始与步骤通常先入库；网络不畅时反馈正文仍优先保存。
    await Promise.race([pendingSteps.get(id), new Promise<void>(resolve => setTimeout(resolve, 1200))]);
  }
  const res=await fetch("/api/shop-visits/"+card,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({visitId:id,feedback,selectionKey})});
  if (!res.ok) throw new Error((await res.json().catch(()=>({}))).error ?? "暂时无法保存，请重试。");
  if (feedback) {try {sessionStorage.setItem("store-done:"+card,id);} catch {}}
}
