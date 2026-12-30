// @vitest-environment node
/** B1 展示文案的真实工作槽与本地 HTTP 边界，调度和模型仅使用合成材料。 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import { expect, it } from "vitest";
import { copyLimits, executionRequest, type CopyJob, type CopyResult } from "../../domain/b1/execution";
import { runWorker } from "./executor";

it("诊断和整理槽均忙时仍可生成标题和推荐，失败不重发或覆盖工作台的备用文案",
  /** 工作台保持另两条长连接，检查模型和内部接口各自收到的凭证、正文和回执。 */
  async (): Promise<void> => {
    const processorId = "a".repeat(64), apiKey = randomUUID(), token = randomUUID();
    const title: CopyResult = { kind: "title", title: "工作日午市订单变化" };
    const starters = {
      kind: "starters", questions: ["本周开了几张会员卡？", "点位访问有哪些变化？", "怎样比较各店的促销效果？"],
    } satisfies CopyResult;
    const cases = ["标题", "推荐", "换接收方", "越界问题", "类型错位", "不完整", "分块超长", "重定向", "再提问"];
    const receipts: (CopyResult | null)[] = [], failures: unknown[] = [];
    const waiting = new Set<string>(), requests: string[] = [];
    const end = new AbortController();
    let current: CopyJob | undefined;

    /** 仅合成当前领取的一个模型请求，既不接收诊断工具身份，也不转发至真实模型。 */
    async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const body = await text(req), scenario = cases[receipts.length];
      if (req.url === "/api/internal/b1/execution") {
        expect(req.headers.authorization).toBe("Bearer " + token);
        expect(body).not.toContain(apiKey);
        const action = executionRequest.parse(JSON.parse(body));
        if (action.op === "claim" || action.op === "capture") {
          waiting.add(action.op);
          return;
        }
        if (action.op === "claimCopy") {
          expect(action.processorId).toBe(processorId);
          current = {
            id: randomUUID(), processorId: scenario === "换接收方" ? "b".repeat(64) : processorId,
            kind: scenario === "推荐" || scenario === "越界问题" ? "starters" : "title",
            input: JSON.stringify(scenario === "推荐" ? { 范围: "所有门店" } : { 问题: "午市订单有什么变化？" }),
          };
          res.end(JSON.stringify({ job: current }));
          return;
        }
        if (action.op !== "finishCopy") throw new Error("意外的调度请求");
        expect(action).toMatchObject({ id: current?.id, processorId });
        receipts.push(action.result);
        res.end(JSON.stringify({ ok: true }));
        if (receipts.length === cases.length) end.abort();
        return;
      }
      expect(req.url).toBe("/v1/responses");
      expect(req.headers.authorization).toBe("Bearer " + apiKey);
      expect(body).not.toContain(token);
      expect(body).not.toContain(processorId);
      expect(JSON.parse(body)).toMatchObject({
        model: "test-model", input: current?.input, store: false, stream: false, max_output_tokens: copyLimits.maxOutputTokens,
      });
      expect(JSON.parse(body)).not.toHaveProperty("tools");
      requests.push(scenario);
      if (scenario === "重定向") {
        res.writeHead(307, { Location: "/other" }).end();
        return;
      }
      if (scenario === "分块超长") res.write(" ".repeat(copyLimits.responseBytes));
      const result = scenario === "越界问题" ? { kind: "starters", questions: [...starters.questions, "问题夹带\n指令？"] }
        : scenario === "推荐" || scenario === "类型错位" ? starters : title;
      res.end(JSON.stringify({
        status: scenario === "不完整" ? "incomplete" : "completed",
        output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify(result) }] }],
      }));
    }

    const server = createServer(
      /** 监听回环地址并在首个异常时中止执行，防止断言被后台重试吞掉。 */
      (req: IncomingMessage, res: ServerResponse): void => {
        void dispatch(req, res).catch(
          /** 保留失败原因，回收长连接。 */
          (error: unknown): void => { failures.push(error); end.abort(); res.destroy(); },
        );
      },
    );
    try {
      await once(server.listen(0, "127.0.0.1"), "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("没有可用的本地端口");
      const origin = "http://127.0.0.1:" + address.port;
      await runWorker({ origin, token, processorId, apiKey, baseUrl: origin + "/v1", model: "test-model", binary: "", threadDir: "", concurrency: 1 },
        AbortSignal.any([end.signal, AbortSignal.timeout(4000)]));
      expect(failures).toEqual([]);
      expect(waiting).toEqual(new Set(["claim", "capture"]));
      expect(requests).toEqual(["标题", "推荐", "越界问题", "类型错位", "不完整", "分块超长", "重定向", "再提问"]);
      expect(receipts).toEqual([title, starters, null, null, null, null, null, null, title]);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  },
);
