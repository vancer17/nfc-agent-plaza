/** B1 浏览器运行客户端。只在用户发起时提交，受理对账和事件续读均使用原业务编号。 */
import { z } from "zod";
import { clientRunSchema, type ChatEvent, type ClientRun } from "@/domain/b1/chat";
import { chatRequest } from "./diagnosis-scope";
import { InvalidFrame, readDiagnosisEvents } from "./chat-stream";

/** 只保存用于恢复的编号，断网或换页时不会自动重发问题。 */
const submissionSchema = z.strictObject({
  requestId: z.string().min(1),
  runId: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  clarificationId: z.string().min(1).optional(),
  draftId: z.uuid().optional(),
});
/** 运行回执尚未确定时也可通过原请求编号查询。 */
export type Submission = z.infer<typeof submissionSchema>;
/** 同一次断线和初次提交各自的重试预算，重收片段不会重置次数。 */
const retries = 3;
/** 对账和事件订阅共用首包等待上限。 */
const requestTimeoutMs = 20_000;
const lookupSchema = z.strictObject({ run: clientRunSchema.nullable() });

/** 旧实验仅在本标签页留下可重发请求体。按当前门店范围撤销续传键，完全不解析载荷。 */
export function retireExperimentalRuns(storage: string): void {
  try {
    const prefix = "b1:run:v1:" + storage + ":";
    for (let index = sessionStorage.length - 1; index >= 0; index--) {
      const key = sessionStorage.key(index);
      if (key?.startsWith(prefix)) sessionStorage.removeItem(key);
    }
  } catch { /* 当前协议始终只读业务编号，禁用标签页存储时不会重发。 */ }
}

/** 区分单店和跨店的会话或草稿，不续读旧版可重发的消息体。 */
export function submissionKey(storage: string, scope: string): string {
  return "b1:run:v2:" + storage + ":" + scope;
}

/** 只接受保存过的业务标识，损坏的本地记录交给服务端历史恢复。 */
export function getSubmission(key: string): Submission | undefined {
  try {
    return submissionSchema.safeParse(JSON.parse(sessionStorage.getItem(key) ?? "null")).data;
  } catch { return undefined; }
}

/** 随受理和终态更新续读键，禁用存储时页面内的订阅仍然可用。 */
export function putSubmission(key: string, value: Submission | null): void {
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
  } catch { /* 服务端历史仍可按会话找回。 */ }
}

/** 保留服务端状态码，区分权限拒绝和临时中断。 */
class RequestError extends Error {
  /** 将 HTTP 状态和可公开的失败原因交给上层。 */
  constructor(public status: number, message: string) { super(message); }
}

/** 受理回执与查询都不可用时，需保留原提交编号继续核对。 */
export class PendingReceipt extends Error {
  /** 不将未确定的受理状态呈现为业务失败。 */
  constructor() { super("连接暂时中断，尚未确认问题是否已受理。"); }
}

/** 校验请求状态，不向界面暴露代理错误页。 */
async function verify(response: Response): Promise<Response> {
  if (response.ok) return response;
  let message = "暂时无法读取这次诊断。";
  try {
    const result = z.object({ error: z.string().min(1) }).safeParse(await response.json());
    if (result.success) message = result.data.error;
  } catch { /* 非 JSON 响应使用统一的诊断提示。 */ }
  throw new RequestError(response.status, message);
}

/** 鉴权失败、参数被拒绝或帧损坏时停止自动续读。 */
function permanent(error: unknown): boolean {
  return error instanceof InvalidFrame || (error instanceof RequestError &&
    error.status < 500 && error.status !== 408 && error.status !== 429);
}

/** 按失败次数退避，切换会话时立即结束等待并移除监听。 */
function pause(signal: AbortSignal, attempt: number): Promise<void> {
  signal.throwIfAborted();
  return new Promise<void>(
    /** 定时器与上层取消信号只允许一个完成本次等待。 */
    (resolve: () => void, reject: (reason: unknown) => void): void => {
      /** 到期后解除监听，再发起下一次读取。 */
      function finish(): void { signal.removeEventListener("abort", abort); resolve(); }
      /** 取消时释放尚未到期的退避计时器。 */
      function abort(): void { clearTimeout(timer); reject(signal.reason); }
      const timer = setTimeout(finish, 400 * 2 ** attempt);
      signal.addEventListener("abort", abort, { once: true });
    },
  );
}

/** 按当前授权范围读取运行，同时核对查询键，拒绝将另一轮切入当前页面。 */
export async function findRun(
  base: string, key: "sessionId" | "requestId", id: string, signal: AbortSignal,
): Promise<ClientRun | null> {
  const response = await fetch(chatRequest(base, { [key]: id }), {
    cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
  });
  if (response.status === 404) return null;
  const result = lookupSchema.safeParse(await (await verify(response)).json());
  if (!result.success || (result.data.run && result.data.run[key] !== id)) throw new InvalidFrame();
  return result.data.run;
}

/** 仅首次显式发送携带消息体。丢失回执、换页或手动恢复时只核对同一请求。 */
export async function acceptRun(
  base: string, pending: Submission, payload: string | undefined, signal: AbortSignal,
  notice: (text: string) => void,
): Promise<ClientRun> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    signal.throwIfAborted();
    try {
      let run: ClientRun | null;
      if (attempt === 0 && payload !== undefined) {
        const response = await fetch(base, {
          method: "POST", body: payload, cache: "no-store",
          headers: { "X-B1-Request-Id": pending.requestId, "Content-Type": "application/json" },
          signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
        });
        run = clientRunSchema.parse(await (await verify(response)).json());
      } else {
        run = await findRun(base, "requestId", pending.requestId, signal);
      }
      if (!run) {
        throw new RequestError(404, pending.runId ? "这轮诊断已不可用，请打开会话记录核对。" :
          "诊断服务暂时不可用，请稍后重试。");
      }
      if (run.requestId !== pending.requestId || (pending.runId && run.runId !== pending.runId) ||
          (pending.sessionId && run.sessionId !== pending.sessionId)) throw new InvalidFrame();
      return run;
    } catch (error) {
      if (signal.aborted || permanent(error)) throw error;
      if (attempt === retries) break;
      notice("连接暂时中断，正在确认问题是否已受理…");
      await pause(signal, attempt);
    }
  }
  throw new PendingReceipt();
}

/** 同一运行按连续序号续读，连接稳定且有新进展后重新计算连续故障次数。 */
export async function watchRun(
  base: string, run: ClientRun, signal: AbortSignal,
  apply: (event: ChatEvent, sequence: number) => void, notice: (text: string) => void, after: number = 0,
): Promise<void> {
  let cursor = after;
  for (let attempt = 0; attempt <= retries; attempt++) {
    signal.throwIfAborted();
    try {
      const deadline = new AbortController();
      const timer = setTimeout(
        /** 只限制响应头等待时间，正文另按 SSE 心跳计时。 */
        (): void => deadline.abort(),
        requestTimeoutMs,
      );
      const url = chatRequest(base, { after: String(cursor) }, "/" + encodeURIComponent(run.runId) + "/events");
      const response = await fetch(url, { cache: "no-store", signal: AbortSignal.any([signal, deadline.signal]) }).finally(
        /** 请求得到响应或失败后立即取消首包定时器。 */
        (): void => clearTimeout(timer),
      );
      await verify(response);
      notice("");
      const connectedAt = performance.now();
      for await (const { sequence, event } of readDiagnosisEvents(response)) {
        signal.throwIfAborted();
        if (sequence <= cursor) continue;
        if (sequence !== cursor + 1) break;
        if (event.type === "session" && event.sessionId !== run.sessionId) throw new InvalidFrame();
        apply(event, sequence);
        cursor = sequence;
        // 至少维持一个完整的请求等待窗口，避免每次接回一帧就断开时无限重试。
        if (attempt && performance.now() - connectedAt >= requestTimeoutMs) attempt = 0;
        if (event.type === "done" || event.type === "error" || event.type === "clarification") return;
      }
    } catch (error) {
      if (signal.aborted || permanent(error)) throw error;
    }
    if (attempt === retries) break;
    notice("连接暂时中断，正在接回原诊断…");
    await pause(signal, attempt);
  }
  throw new Error("连接多次中断，请重新连接查看原诊断。");
}

/** 显式请求停止原运行，是否真正停止由终态事件确认。 */
export async function requestRunStop(base: string, id: string): Promise<void> {
  await verify(await fetch(chatRequest(base, {}, "/" + encodeURIComponent(id)), {
    method: "DELETE", cache: "no-store", signal: AbortSignal.timeout(15_000),
  }));
}
