// @ts-check
/** 隔离浏览器环境的 B2 模型替身。只模拟供应商边界，由实际后台执行器完成起草和独立审校。 */
import { createServer } from "node:http";
import { once } from "node:events";

/** 使用回环地址和随机端口，避免请求外部模型或与并行运行相互干扰。 */
export async function startB2Provider() {
  const provider = createServer(/** 按 SDK 当前工具返回结构化结果，无法解析的请求明确失败。 */ async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      if (body.includes("语气再温和一点。")) {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: { type: "provider_error", message: "fixture unavailable" } }));
        return;
      }
      const { tools } = JSON.parse(body);
      const review = tools.some(/** 审校只开放最终提交工具。 */ (/** @type {{function: {name: string}}} */ tool) =>
        tool.function.name === "submitReviewedDraft");
      const draft = "让您久等了，耽误您的时间，实在不好意思。";
      const output = review ? { canDeliver: true, draft, needsHuman: false } : { draft };
      const name = review ? "submitReviewedDraft" : "submitReply";
      res.end(JSON.stringify({
        id: "chatcmpl-fixture", object: "chat.completion", created: Math.floor(Date.now() / 1000), model: "test-b2",
        choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [
          { id: crypto.randomUUID(), type: "function", function: { name, arguments: JSON.stringify(output) } },
        ] }, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 },
      }));
    } catch {
      res.statusCode = 400;
      res.end("{}");
    }
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const address = provider.address();
  if (!address || typeof address === "string") throw new Error("无法启动测试模型。");
  return { provider, baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
}
