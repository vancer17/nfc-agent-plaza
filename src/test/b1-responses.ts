/**
 * B1 测试专用的本地 Responses 事件流。模拟多次模型请求，覆盖过程说明、
 * 一次动态工具请求和最终正文，不访问实际模型。
 */
import type { ServerResponse } from "node:http";

/** 写入一次合成模型事件流。可模拟工具断流，或传入工具前的观察正文以重放无阶段的跨包答复。 */
export function respond(
  response: ServerResponse, first: boolean, toolName: string = "get_records",
  args: Record<string, unknown> = {}, answer: string = "本期预约17笔。", callId: string = "c",
  stream: "complete" | "dropBeforeCall" | "holdAfterCall" = "complete",
  unphasedObservation?: string, inputTokens: number = 10,
): void {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  /** 每个事件都按真实 Responses 的命名事件与 JSON 数据行编码。 */
  function send(type: string, value: object): void {
    response.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...value }) + "\n\n");
  }
  const id = first ? "r-" + callId : "r2", output = [];
  send("response.created", { response: { id, status: "in_progress", output: [] } });
  const text = first ? unphasedObservation ?? "处理中" : answer;
  const phase = unphasedObservation !== undefined ? undefined : first ? "commentary" : "final_answer";
  const item = { type: "message", id: "m" + id, role: "assistant", phase };
  send("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } });
  send("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: text });
  // 无阶段正文重放实际模型的空标注和概率列表，原生进程会把这两项带入工具续答。
  const content = { type: "output_text", text, ...(phase === undefined ? { annotations: [], logprobs: [] } : {}) };
  output.push({ ...item, status: "completed", content: [content] });
  send("response.output_item.done", { output_index: 0, item: output[0] });
  if (first) {
    const tool = { type: "function_call", id: "f-" + callId, name: toolName, call_id: callId, arguments: JSON.stringify(args) };
    send("response.output_item.added", { output_index: 1, item: { ...tool, arguments: "" } });
    if (stream === "dropBeforeCall") {
      response.write(": incomplete\n\n",
        /** 等待已生成的帧写出后断开传输，避免把未提交追问误判为正常暂停。 */
        (): void => { response.destroy(); },
      );
      return;
    }
    send("response.output_item.done", { output_index: 1, item: tool });
    if (stream === "holdAfterCall") return;
    output.push(tool);
  }
  const usage = { input_tokens: inputTokens, output_tokens: 5, total_tokens: inputTokens + 5 };
  send("response.completed", { response: { id, status: "completed", output, usage } });
  response.end();
}
