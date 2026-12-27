/** 从 fetch 响应读取完整 SSE 事件，保留跨网络分块的 UTF-8 字符与事件边界。 */
import type { FieldEvidence, ProgressKind } from "@/domain/b1/history";
export type DiagnosisEvent = (
  | { type: "evidence"; text: string; evidence: FieldEvidence }
  | { type: "session"; sessionId: string; workspaceFileIds?:string[] }
  | { type: "progress"; kind?: ProgressKind; tool?: string; text: string; clearDraft?: boolean }
  | { type: "delta"; text:string }
  | { type: "error"; text:string; code?:string; partialText?:string; retryClarificationId?:string }
  | { type: "answer"; text:string; turnId:string; archiveWarning?:string }
  | { type: "done"; text: string; turnId?: string; archiveWarning?:string }
  | { type: "clarification"; questionId?: string; expiresAt?: string; text: string; questions?: string[]; descriptions?:string[]; choices?: string[][]; multiSelect?: boolean[] }) & {sequence?:number};

export async function* readDiagnosisEvents(response: Response): AsyncGenerator<DiagnosisEvent> {
  if (!response.body) throw new Error("诊断服务没有返回消息流。");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (true) {
      // 服务每十秒发送心跳。代理静默丢包时让订阅读取端从最新序号重连。
      const deadline=setTimeout(()=>{void reader.cancel().catch(()=>{});},45000);
      const chunk=await reader.read().finally(()=>clearTimeout(deadline));
      buffer += chunk.value ?? "";
      if (chunk.done) buffer += "\n\n";
      let boundary = /\r?\n\r?\n/.exec(buffer);
      while (boundary) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const lines = frame.split(/\r?\n/).filter(line => line.startsWith("data:"));
        if (lines.length) {
          const event = JSON.parse(lines.map(line => line.slice(5).trimStart()).join("\n")) as DiagnosisEvent;
          if (event.type === "session" ? typeof event.sessionId !== "string" : typeof event.text !== "string") {
            throw new Error("诊断服务返回的消息格式有误。");
          }
          const id=frame.split(/\r?\n/).find(line=>/^id:\s*\d+\s*$/.test(line));
          if(id){
            const sequence=Number(id.slice(3).trim());
            if(Number.isSafeInteger(sequence)&&sequence>0)event.sequence=sequence;
          }
          yield event;
        }
        boundary = /\r?\n\r?\n/.exec(buffer);
      }
      if (chunk.done) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
