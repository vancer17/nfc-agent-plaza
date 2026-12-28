// @ts-check
/**
 * B2 浏览器回归与服务集成共用的回环供应商，只模拟 Chat Completions 边界。
 * 每个服务独立选择工具回执，起草、工具执行、审校和入库仍走正式路径。
 */
import { createServer } from "node:http";
import { once } from "node:events";

/**
 * 单次工具调用。供应商返回 null 时模拟暂时不可用。
 * @typedef {{name: string, input: Record<string, unknown>}} ToolCall
 */

/**
 * 浏览器用例按提交工具区分候选与审校，沿用改写故障场景。
 * @param {string} body SDK 发出的请求正文
 * @returns {ToolCall | null} 交付对应阶段的工具参数或服务故障
 */
function browserReply(body) {
  if (body.includes("语气再温和一点。")) return null;
  const { tools } = JSON.parse(body);
  const review = tools.some(
    /**
     * 从已开放的工具中识别审校请求。
     * @param {{function: {name: string}}} tool 请求中的一项工具声明
     * @returns {boolean} 是否为审校交付工具
     */
    (tool) => tool.function.name === "submitReviewedDraft",
  );
  const draft = "让您久等了，耽误您的时间，实在不好意思。";
  return review
    ? { name: "submitReviewedDraft", input: { canDeliver: true, draft, needsHuman: false } }
    : { name: "submitReply", input: { draft } };
}

/**
 * 在随机回环端口提供独立服务，调用方负责关闭。
 * @param {(body: string) => ToolCall | null} reply 按当前用例生成回执
 * @returns {Promise<{provider: import("node:http").Server, baseUrl: string}>} 服务与模型基址
 */
export async function startB2Provider(reply = browserReply) {
  const provider = createServer(
    /**
     * 把工具参数编码为 SDK 可消费的单次回执。
     * @param {import("node:http").IncomingMessage} req SDK 请求
     * @param {import("node:http").ServerResponse} res 回环连接的响应
     * @returns {Promise<void>} 写完回执或错误响应后结束
     */
    async (req, res) => {
      res.setHeader("Content-Type", "application/json");
      try {
        req.setEncoding("utf8");
        let body = "";
        for await (const chunk of req) body += chunk;
        const call = reply(body);
        if (!call) {
          res.statusCode = 503;
          res.end(JSON.stringify({ error: { type: "provider_error", message: "fixture unavailable" } }));
          return;
        }
        res.end(JSON.stringify({
          id: "chatcmpl-fixture", object: "chat.completion", created: Math.floor(Date.now() / 1000), model: "test-b2",
          choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [
            { id: crypto.randomUUID(), type: "function", function: { name: call.name, arguments: JSON.stringify(call.input) } },
          ] }, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 },
        }));
      } catch {
        res.statusCode = 400;
        res.end("{}");
      }
    },
  );
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const address = provider.address();
  if (!address || typeof address === "string") throw new Error("无法启动测试模型。");
  return { provider, baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
}
