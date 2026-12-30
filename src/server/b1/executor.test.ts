// @vitest-environment node
/**
 * B1 独立执行服务联调。在临时业务库运行真实调度和 MCP 路由，另起 Node 工作进程和
 * 隔离的 Codex。模型服务只在本机生成合成响应，测试不读取任何外部密钥或商户环境。
 */
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { POST as execute } from "@/app/api/internal/b1/execution/route";
import { POST as tools } from "@/app/api/b1/store-tools/route";
import { executionRequest, storeToolHeader } from "@/domain/b1/execution";
import { createShop, withShopDb } from "@/server/shops/store";
import { respond } from "@/test/b1-responses";
import { acceptChatRun, findRun, runEvents, stopChatRun } from "./chat-runs";
import { diagnosisCapabilities } from "./capabilities";
import { registeredReport } from "./run-report";
import { historyDetail } from "./history";
import { saveWorkspaceUpload } from "./workspace-store";
import { runLimits } from "./run-resources";
import { exchange, readRun } from "./chat-store";
import { seedSupplement } from "@/test/b1-supplement";

/** 独立慢测使用真实时钟和心跳，常规回归使用相同文件及协议快速重放。 */
const slow = process.env.B1_LONG_TEST === "1";
const binary = process.env.B1_CODEX_BINARY;
const owner = "worker-fixture";
const asOf = "2025-01-08T03:04:00.000Z";

it.skipIf(!binary).each([
  "工具请求过大", "长文末尾续读", "长文末尾停止", "仅发第二张", "图文查数与报告", "报告后空答复", "工具续答前撤回", "部分图像损坏", "唯一图片损坏",
  "回执丢失", "仅选文件", "接收方不符", "已撤追问", "原生反问", "追问前断流", "主动停止", "停止后迟到", "租约失效", "服务退出",
])("真实工作进程、沙箱和业务路由 · %s",
  /** 对照数据库中的填报、工具授权和持久化事件，验证重传、拒绝交互与运行中停止都能收尾。 */
  async (scenario: string): Promise<void> => {
    if (!binary) throw new Error("需提供隔离进程的程序路径");
    const dir = await mkdtemp(join(tmpdir(), "b1-executor-"));
    const scratch = join(dir, "scratch");
    const token = randomBytes(32).toString("hex"), apiKey = randomBytes(32).toString("hex");
    const requests: string[] = [], reports: string[] = [], failures: unknown[] = [], tasks: Promise<void>[] = [];
    let started: string | undefined, retried = false, access = "", ticket = "", runId = "", shop = "", calls = 0;
    const dispatched = Promise.withResolvers<void>(), disconnected = Promise.withResolvers<void>();
    const available = Promise.withResolvers<void>(), titled = Promise.withResolvers<void>();
    let attempt: number | undefined;
    const interactive = scenario === "已撤追问" || scenario === "原生反问";
    const answer = "本期填报营业额为 1736 元，暂无法确认退款口径。";
    const draftId = randomUUID();
    let orders = "";
    const workspaceFileIds: string[] = [];
    const stopReading = scenario === "长文末尾停止", reading = stopReading || scenario === "长文末尾续读";
    const paced = slow && reading && !stopReading;
    const empty = scenario === "报告后空答复";
    const combined = empty || scenario === "图文查数与报告", withdraw = scenario === "工具续答前撤回";
    const second = scenario === "仅发第二张", partial = scenario === "部分图像损坏", broken = scenario === "唯一图片损坏";
    const pictured = combined || withdraw || second || partial || broken;
    const observation = combined ? "第一张红色，第二张蓝色。本期营业额为 1736 元。可以对照两个位置试摆。" : "第二张是蓝色。";


    /** 本地 HTTP 桥原样传递请求头和请求体给业务路由，仅用合成事件流代替外部模型。 */
    async function dispatch(input: IncomingMessage, response: ServerResponse): Promise<void> {
      const body = await text(input);
      const headers = new Headers();
      for (let i = 0; i < input.rawHeaders.length; i += 2) headers.append(input.rawHeaders[i], input.rawHeaders[i + 1]);
      const path = input.url;
      if (path === "/v1/responses") {
        if (headers.get("authorization") !== "Bearer " + apiKey || headers.has(storeToolHeader) ||
            body.includes(token) || (access && body.includes(access)) || (ticket && body.includes(ticket))) {
          throw new Error("模型凭证或上下文隔离失败");
        }
        // 诊断结束后，文案槽可独立取走首问。此请求不计入原生回合，也不能携带它的工具或图像。
        const packet = JSON.parse(body);
        if (packet.stream === false) {
          expect(packet.tools).toBeUndefined();
          expect(packet.store).toBe(false);
          expect(body).not.toMatch(/data:image|input_image|run_[0-9a-f]{64}/);
          response.end(JSON.stringify({ status: "completed", output: [{
            type: "message", role: "assistant", status: "completed",
            content: [{ type: "output_text", text: JSON.stringify({ kind: "title", title: "营业额核对" }) }],
          }] }));
          return;
        }
        requests.push(body);
        if (scenario === "工具请求过大") {
          if (requests.length === 1) {
            // 参数本身可放入 64 KiB，加入 MCP 信封后超出边界。执行进程不得将其当成回合失败。
            respond(response, true, "cite_sources", { ids: Array(1679).fill(randomUUID()) });
          } else if (requests.length === 2) {
            expect(body).toContain("单次工具请求过大");
            respond(response, true, "get_business_records", {}, undefined, "corrected");
          } else {
            expect(body.includes("可用传输")).toBe(true);
            respond(response, false, undefined, {}, answer);
          }
          return;
        }
        if (reading) {
          const { input } = z.object({ input: z.array(z.object({ output: z.string().optional() })) }).parse(JSON.parse(body));
          const previous = input.at(-1)?.output;
          const offset = requests.length === 1 ? 0 : JSON.parse(previous ?? "{}").data?.nextOffset;
          if (offset !== undefined) {
            if (paced) await delay(10200);
            respond(response, true, "open_workspace_file", { id: workspaceFileIds[0], offset }, undefined, "page-" + requests.length);
          } else {
            expect(JSON.parse(previous ?? "{}").data.text).toContain("核对标记青橙");
            if (stopReading) stopChatRun(owner, shop, runId);
            respond(response, false, undefined, {}, "已读到末尾的核对标记。");
          }
          return;
        }
        if (pictured) {
          if (requests.length === 1 && (combined || withdraw)) {
            respond(response, true, "get_business_records");
          } else if (combined && requests.length === 2) {
            const { input } = z.object({ input: z.array(z.object({ output: z.string().optional() })) }).parse(JSON.parse(body));
            const receipt = JSON.parse(input.at(-1)?.output ?? "null");
            expect(receipt).toMatchObject({ data: { 经营者填报: [{ 指标: "营业额", 数值: 1736 }] } });
            const { resultId } = z.object({ resultId: z.uuid() }).parse(receipt);
            respond(response, true, "generate_report", { title: "营业额核对", sections: [{ resultId }] }, undefined, "make");
          } else if (partial && requests.length === 1) {
            respond(response, true, "open_workspace_file", { id: workspaceFileIds[1] });
          } else if (requests.length === (combined ? 3 : partial ? 2 : 1)) {
            if (partial) {
              const { input } = z.object({ input: z.array(z.object({ output: z.string().optional() })) }).parse(JSON.parse(body));
              expect(JSON.parse(input.at(-1)?.output ?? "null")).toMatchObject({
                data: { 图块: 1, 文件序号: 2 }, sourceRefs: [{ fileId: workspaceFileIds[1], version: 1 }],
              });
            }
            respond(response, true, "cite_sources", { ids: [workspaceFileIds[1]] }, undefined, "cite");
          } else respond(response, false, undefined, {}, empty ? "" : observation);
          return;
        }
        if (scenario === "仅选文件") {
          if (requests.length === 1) respond(response, true, "open_workspace_file", { id: orders });
          else if (requests.length <= 3) {
            const { input } = z.object({ input: z.array(z.object({ call_id: z.string().optional(), output: z.string().optional() })) })
              .parse(JSON.parse(body));
            const catalog = input.find(
              /** 只使用本次真实工具返回的工作表编号。 */
              (entry: typeof input[number]): boolean => entry.call_id === "c" && !!entry.output,
            );
            const { data } = z.object({ data: z.object({ sheets: z.array(z.object({ datasetId: z.uuid() })) }) })
              .parse(JSON.parse(catalog?.output ?? "null"));
            const datasetId = data.sheets[0].datasetId;
            const sample = requests.length === 3;
            respond(response, true, "describe_dataset", sample ? { datasetId, sampleFields: ["c2"] } : { datasetId },
              undefined, sample ? "sample" : "fields");
          } else respond(response, false, undefined, {}, "已核对金额列。");
          return;
        }
        if (scenario === "主动停止" || scenario === "租约失效" || scenario === "服务退出") {
          response.once("close", disconnected.resolve);
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          response.flushHeaders();
          if (scenario === "主动停止") stopChatRun(owner, shop, runId);
          if (scenario === "租约失效") {
            withShopDb(
              /** 已派发的任务失租，后续续约不能恢复原权限。 */
              (db: DatabaseSync): void => {
                db.prepare("UPDATE b1_runs SET until_ms=0 WHERE id=?").run(runId);
              },
            );
          }
          dispatched.resolve();
        } else if (interactive || scenario === "追问前断流") {
          if (requests.length === 1) {
            const name = scenario === "原生反问" ? "request_user_input" : "ask_clarification";
            respond(response, true, name, { questions: [{ question: "填报时扣除了退款吗？" }] }, undefined, "ask",
              interactive ? "complete" : "dropBeforeCall");
          } else if (requests.length === 2) {
            respond(response, true, "get_business_records");
          } else respond(response, false, undefined, {}, answer);
        } else if (scenario === "停止后迟到" && requests.length === 2) {
          // 工具已经返回，第二次模型请求仍在途。先提交停止，再让上游发回完整正文。
          expect(stopChatRun(owner, shop, runId).status).toBe("stopping");
          respond(response, false, "get_business_records", {}, answer);
        } else respond(response, requests.length === 1, "get_business_records", {}, answer);
        return;
      }
      const closed = new AbortController();
      response.on("close",
        /** 执行进程关闭长轮询时一并结束当前路由，避免测试结束后仍访问临时库。 */
        (): void => { if (!response.writableFinished) closed.abort(); },
      );
      const request = new Request("http://127.0.0.1" + path, { method: "POST", headers, body, signal: closed.signal });
      let reply: Response;
      if (path === "/api/internal/b1/execution") {
        if (headers.has(storeToolHeader)) throw new Error("运行调度不应收到工具凭证");
        const command = executionRequest.parse(JSON.parse(body));
        // 再次领取证明执行槽已自行结束上轮，避免测试发出的 SIGTERM 掩盖迟到请求。
        if (command.op === "claim" && attempt !== undefined) available.resolve();
        if (withdraw && command.op === "report" && command.event.kind === "sending" && command.event.sequence === 2) {
          stopChatRun(owner, shop, runId);
        }
        reply = await execute(request);
        if (command.op === "finishCopy" && reply.ok) titled.resolve();
        if (command.op === "report") {
          ticket = command.ticket;
          reports.push(command.event.kind);
          if (command.event.kind === "started" && reply.ok && command.runId === runId) attempt = command.attempt;
          if (scenario === "工具请求过大" && command.event.kind === "started") {
            withShopDb(
              /** 模拟持续执行后仍能正常外发、但已接近传输边界的回合。 */
              (db: DatabaseSync): void => {
                db.prepare("UPDATE b1_run_resources SET transfer_bytes=? WHERE run=?").run(runLimits.transferBytes - 24 * 1024 * 1024, runId);
              },
            );
          }
          if (scenario === "回执丢失" && command.event.kind === "started" && reply.ok) {
            if (!started) {
              started = body;
              // 数据库已经提交，模拟只有调用方丢失回执。
              response.writeHead(503).end();
              return;
            }
            retried = started === body && requests.length === 0;
          }
        }
      } else if (path === "/api/b1/store-tools") {
        access = headers.get(storeToolHeader) ?? "";
        if (!access || headers.has("authorization") || body.includes(token) || (ticket && body.includes(ticket))) {
          throw new Error("经营凭证隔离失败");
        }
        if (body.includes('"tools/call"')) calls++;
        reply = await tools(request);
      } else throw new Error("发现非预期的出站请求");
      response.writeHead(reply.status, Object.fromEntries(reply.headers));
      response.end(Buffer.from(await reply.arrayBuffer()));
    }

    const server = createServer(
      /** 跟踪桥接任务，任何未预期的路由错误均令用例失败。 */
      (request: IncomingMessage, response: ServerResponse): void => {
        tasks.push(dispatch(request, response).catch(
          /** 记录本地错误后结束当前连接。 */
          (error: unknown): void => { failures.push(error); response.destroy(); },
        ));
      },
    );
    try {
      await mkdir(scratch);
      vi.stubEnv("PLAZA_CONFIG_FILE", undefined);
      vi.stubEnv("SHOP_DATA_DIR", join(dir, "data"));
      vi.stubEnv("B1_WORKER_TOKEN", token);
      vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
      shop = createShop(owner, { name: "云杉茶馆", category: "restaurant" }).merchant.id;
      seedSupplement(shop, "week", asOf, {
        scope: "全店", estimated: false, saveToShop: true,
        metrics: [{ label: scenario === "仅选文件" ? "店内私有指标甲" : "营业额", unit: "元", current: 1736 }],
      });
      const requestId = randomUUID();
      await once(server.listen(0, "127.0.0.1"), "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("本地测试端点不可用");
      const origin = "http://127.0.0.1:" + address.port;
      vi.stubEnv("B1_RESPONSES_URL", origin + "/v1/");
      vi.stubEnv("B1_RESPONSES_MODEL", scenario === "接收方不符" ? "other" : "qwen3.5-plus");
      const processorId = diagnosisCapabilities().processor?.id;
      if (pictured) {
        for (const background of broken ? ["red"] : ["red", "blue"]) {
          const bytes = (broken || (partial && background === "red")) ? Buffer.from("89504e470d0a1a0a", "hex")
            : await sharp({ create: { width: 80, height: 60, channels: 3, background } }).png().toBuffer();
          const image = await saveWorkspaceUpload(owner, shop, { draftId },
            new File([new Uint8Array(bytes)], String(workspaceFileIds.length + 1) + ".png"), "session", randomUUID());
          workspaceFileIds.push(image.id);
        }
      }
      if (scenario === "仅选文件") {
        const sheet = await saveWorkspaceUpload(owner, shop, { draftId },
          new File(["日期,金额,联系备注\n2025-01-08,89654,模拟私人字段甲"], "销售.csv"), "session", randomUUID());
        const image = await saveWorkspaceUpload(owner, shop, { draftId },
          new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), "未授权图像内容"], "门店.png"), "session", randomUUID());
        orders = sheet.id;
        workspaceFileIds.push(sheet.id, image.id);
      }
      if (reading) {
        const file = await saveWorkspaceUpload(owner, shop, { draftId },
          new File(["甲".repeat(50000) + "核对标记青橙"], "巡店记录.txt"), "session", randomUUID());
        workspaceFileIds.push(file.id);
      }
      const run = acceptChatRun({ message: reading ? "请检查巡店记录最后一段。" : combined ? "看看两张图片，核对本期营业额并做一份报告。"
        : pictured ? "请分析图片。" : "请核对本期填报的营业额", asOf, processorId,
        ...(scenario === "仅选文件" ? { evidenceScope: "selectedFiles" } : {}),
        ...(pictured ? { imageFileIds: second ? workspaceFileIds.slice(1) : workspaceFileIds,
          evidenceScope: combined || withdraw ? "store" : "selectedFiles", attachmentsOnly: broken } : {}),
        ...(workspaceFileIds.length ? { draftId, workspaceFileIds } : {}) },
        { owner, scope: shop, shopIds: [shop] }, requestId);
      runId = run.runId;
      // 回执丢失场景走生产挂载方式，其他场景继续覆盖独立开发入口。
      const mounted = scenario === "回执丢失";
      const secrets = join(dir, "worker.env"), settings = join(dir, "worker.json");
      if (mounted) {
        await writeFile(secrets, "B1_WORKER_TOKEN=" + token + "\nB1_RESPONSES_API_KEY=" + apiKey + "\n", { mode: 0o600 });
        await writeFile(settings, JSON.stringify({ baseUrl: origin + "/v1", model: "qwen3.5-plus", concurrency: 1 }));
      }
      const worker = spawn(process.execPath, ["scripts/b1-worker/run.mts"], {
        timeout: paced ? 210000 : 20000, killSignal: "SIGKILL",
        env: {
          NODE_ENV: "test", TMPDIR: scratch, HOME: scratch, PATH: "/usr/bin:/bin",
          B1_EXECUTION_URL: origin, B1_CODEX_BINARY: binary, B1_THREAD_DIR: join(dir, "b1-threads"),
          ...(mounted ? { PLAZA_SECRET_ENV_FILE: secrets, B1_WORKER_CONFIG_FILE: settings } : {
            B1_WORKER_TOKEN: token, B1_WORKER_CONCURRENCY: "1", B1_RESPONSES_URL: origin + "/v1",
            B1_RESPONSES_MODEL: "qwen3.5-plus", B1_RESPONSES_API_KEY: apiKey,
          }),
        },
      });
      const exit = once(worker, "close");
      const logs = Promise.all([text(worker.stdout), text(worker.stderr)]);
      let events: string;
      try {
        if (scenario === "服务退出") {
          await Promise.race([dispatched.promise, delay(5000, undefined, { ref: false })]);
          worker.kill("SIGTERM");
        }
        events = await runEvents(owner, shop, runId, 0, AbortSignal.timeout(paced ? 200000 : 12000)).text();
        if (mounted) {
          expect(await Promise.race([titled.promise, delay(5000, "超时", { ref: false })])).not.toBe("超时");
          expect(historyDetail(owner, shop, run.sessionId).title).toBe("营业额核对");
        }
        if (interactive) {
          expect(await Promise.race([available.promise, delay(4000, "超时", { ref: false })])).not.toBe("超时");
        } else if (scenario === "主动停止" || scenario === "租约失效" || scenario === "服务退出") {
          const closed = await Promise.race([disconnected.promise, delay(4000, "超时", { ref: false })]);
          expect(closed).toBeUndefined();
        }
      } finally {
        if (!worker.killed) worker.kill("SIGTERM");
        const [status] = await exit;
        const output = (await logs).join("");
        expect(output).not.toContain("data:image");
        if (output.includes(token) || output.includes(apiKey) || (access && output.includes(access)) ||
            (ticket && output.includes(ticket))) throw new Error("日志出现凭证");
        expect(status, output).toBe(0);
      }
      expect(failures).toEqual([]);
      for (const body of requests) expect(JSON.stringify(JSON.parse(body).tools)).not.toMatch(/ask_clarification|request_user_input/);
      expect(await readdir(scratch)).toEqual(mounted ? ["b1-heartbeat"] : []);
      expect(events).not.toMatch(/处理中|run_[a-f0-9]{64}|client_metadata|tool_hash/);
      const stored = findRun(owner, shop, "request_id", requestId);
      if (scenario === "工具请求过大") {
        expect(stored?.status).toBe("done");
        expect(requests).toHaveLength(3);
        expect(calls).toBe(1);
        expect(historyDetail(owner, shop, run.sessionId).turns[0].answer).toBe(answer);
      } else if (reading) {
        expect(requests).toHaveLength(16);
        expect(calls).toBe(15);
        expect(stored?.status).toBe(stopReading ? "stopped" : "done");
        const turn = historyDetail(owner, shop, run.sessionId).turns[0];
        expect(turn.answer).toBe(stopReading ? "" : "已读到末尾的核对标记。");
        if (paced) expect(turn.elapsedMs).toBeGreaterThan(150000);
        withShopDb(
          /** 分包用量与原生累计分别核对。已发送但被主动停止的最后一包保持待核对。 */
          (db: DatabaseSync): void => {
            const totals = db.prepare(`SELECT count(*) packets,count(settled_ms) settled,
              sum(input_tokens) input,sum(output_tokens) output FROM b1_run_transfers WHERE run=?`).get(runId);
            const settled = stopReading ? 15 : 16;
            expect(totals).toEqual({ packets: 16, settled, input: settled * 10, output: settled * 5 });
            expect(db.prepare("SELECT count(*) n FROM b1_run_computations WHERE run=? AND outcome='completed'").get(runId)?.n).toBe(15);
            expect(db.prepare("SELECT count(*) n FROM b1_active_sources WHERE run=?").get(runId)?.n).toBe(0);
          },
        );
      } else if (pictured) {
        expect(events).not.toContain("data:image");
        expect(requests).toHaveLength(broken ? 0 : withdraw ? 1 : combined ? 4 : partial ? 3 : 2);
        expect(stored?.status, events).toBe(broken || empty ? "failed" : withdraw ? "stopped" : "done");
        const turn = historyDetail(owner, shop, run.sessionId).turns[0];
        if (broken) {
          expect(turn).toMatchObject({ errorCode: "image_unavailable", sources: [{ imageStatus: "failed" }] });
        } else {
          const packets = withShopDb(
            /** 对照实收的每包字节，不能只计首包或按原文件字节估算。 */
            (db: DatabaseSync): unknown[] => db.prepare(`SELECT body_bytes,image_bytes,received FROM b1_run_packets
              WHERE run=? ORDER BY sequence`).all(runId),
          );
          expect(packets).toHaveLength(requests.length);
          for (const [index, body] of requests.entries()) {
            const { input } = z.object({ input: z.array(z.object({ content: z.unknown().optional() })) }).parse(JSON.parse(body));
            const question = input.find(
              /** 原生工作目录会插入环境上下文。只定位带图块的用户输入，不依赖其在历史中的绝对位置。 */
              (entry): boolean => Array.isArray(entry.content) && entry.content.some(
                /** 实际图像块必须和提问正文在同一个消息中。 */
                (block: unknown): boolean => z.object({ type: z.literal("input_image") }).safeParse(block).success,
              ),
            );
            const [prompt, ...blocks] = z.tuple([z.object({ text: z.string() })],
              z.object({ type: z.literal("input_image"), image_url: z.string() })).parse(question?.content);
            const metadata = JSON.parse(prompt.text);
            expect(prompt.text).not.toMatch(/data:image|损坏的合成图片/);
            const single = second || partial;
            if (single) {
              expect(body).not.toMatch(/get_business_records|get_store_overview|lookup_place/);
              expect(metadata.随附图片).toEqual([{ 图块: 1, 文件序号: 2, 版本: 1, id: workspaceFileIds[1] }]);
              if (partial) expect(metadata.处理失败未发送的图片).toMatchObject([{ 文件序号: 1 }]);
              else expect(metadata.未附画面的图片).toEqual({ 文件序号: [1], 说明: expect.stringContaining("无需重新上传") });
            }
            expect(blocks).toHaveLength(single ? 1 : 2);
            let size = 0;
            for (const [position, block] of blocks.entries()) {
              size += Buffer.byteLength(block.image_url);
              const image = sharp(Buffer.from(block.image_url.split(",")[1], "base64"));
              const { data } = await image.raw().toBuffer({ resolveWithObject: true });
              expect(data[single || position === 1 ? 2 : 0]).toBeGreaterThan(245);
            }
            expect(packets[index]).toEqual({ body_bytes: Buffer.byteLength(body), image_bytes: size, received: 1 });
          }
          expect(turn.sources?.slice(0, 2)).toMatchObject([
            { fileId: workspaceFileIds[0], imageStatus: second ? "preview" : partial ? "failed" : "sent" },
            { fileId: workspaceFileIds[1], imageStatus: "sent", stage: withdraw ? "read" : "cited" },
          ]);
          expect(turn.answer).toBe(withdraw || empty ? "" : observation);
          if (empty) {
            expect(turn.errorCode).toBe("answer_missing");
            expect(events).not.toContain('"type":"done"');
          }
          if (combined) {
            expect(turn.report?.summary).toContain("1736");
            expect(turn.report?.summary).not.toContain("试摆");
            const file = registeredReport(owner, shop, run.sessionId, turn.turnId ?? "", "html", AbortSignal.timeout(1000));
            expect(String(file.body)).toContain("1736");
            expect(String(file.body)).not.toMatch(/试摆|data:image/);
          }
        }
      } else if (scenario === "回执丢失") {
        expect(retried).toBe(true);
        expect(requests).toHaveLength(2);
        const { input } = z.object({ input: z.array(z.object({
          type: z.string(), call_id: z.string().optional(), output: z.string().optional(),
        })) }).parse(JSON.parse(requests[1]));
        const receipt = input.find(
          /** 只检查与本次工具调用编号关联的回执，不从提示、回答或任意正文中搜索数字。 */
          (item: typeof input[number]): boolean => item.type === "function_call_output" && item.call_id === "c",
        );
        expect(JSON.parse(receipt?.output ?? "null")).toMatchObject({
          data: { 经营者填报: [{ 门店: "云杉茶馆", 指标: "营业额", 数值: 1736 }] },
        });
        expect(calls).toBe(1);
        expect(stored?.status).toBe("done");
        expect(events).toContain('"type":"source"');
        expect(events).toContain('"type":"delta","text":"' + answer + '"');
        expect(events).toContain('"type":"done","text":"' + answer + '"');
        expect(events).not.toContain('"type":"clarification"');
        const totals = withShopDb(
          /** 读取当前运行的累计用量，排除把逐次累计值再次相加的错误。 */
          (db: DatabaseSync): unknown => db.prepare("SELECT input_tokens,output_tokens FROM b1_runs WHERE id=?").get(runId),
        );
        expect(totals).toEqual({ input_tokens: 20, output_tokens: 10 });
      } else if (scenario === "仅选文件") {
        expect(stored?.status).toBe("done");
        expect(requests).toHaveLength(4);
        expect(calls).toBe(3);
        for (const body of requests) {
          expect(body).toContain("门店.png");
          expect(body).not.toMatch(/input_image|data:image|未授权图像内容|模拟私人字段甲|inspect_field_photo/);
          expect(body).not.toMatch(/店内私有指标甲|get_store_overview|get_business_records/);
        }
        expect(requests[2]).toContain("联系备注");
        expect(requests[2]).not.toContain("89654");
        expect(requests[3]).toContain("89654");
        expect(requests[3]).not.toContain("2025-01-08,89654");
      } else if (scenario === "接收方不符") {
        expect(requests).toHaveLength(0);
        expect(calls).toBe(0);
        expect(stored?.status).toBe("failed");
        expect(reports).toEqual(["failed"]);
        expect(events).toContain("processor_changed");
      } else if (interactive) {
        expect(requests).toHaveLength(3);
        expect(calls).toBe(1);
        expect(JSON.parse(requests[1]).input.at(-1)).toMatchObject({
          type: "function_call_output", call_id: "ask",
          output: scenario === "原生反问" ? "request_user_input is unavailable in Default mode" : "unsupported call: ask_clarification",
        });
        expect(requests[2]).toContain("1736");
        expect(stored?.status).toBe("done");
        expect(events).not.toMatch(/填报时扣除了退款吗|"type":"(error|clarification)"/);
        expect(events).toContain('"type":"done","text":"' + answer + '"');
        expect(reports.at(-1)).toBe("done");
      } else if (scenario === "追问前断流") {
        expect(requests).toHaveLength(1);
        expect(calls).toBe(0);
        expect(stored?.status).toBe("failed");
        expect(reports).toEqual(["started", "sending", "received", "failed"]);
        expect(events).toContain('"code":"upstream_interrupted"');
        expect(events).not.toMatch(/"type":"(clarification|answer|done)"/);
      } else if (scenario === "主动停止") {
        expect(requests).toHaveLength(1);
        expect(calls).toBe(0);
        expect(stored?.status).toBe("stopped");
        expect(reports.at(-1)).toBe("stopped");
        expect(events).toContain("user_stopped");
      } else if (scenario === "停止后迟到") {
        expect(requests).toHaveLength(2);
        expect(calls).toBe(1);
        expect(stored?.status).toBe("stopped");
        expect(events).toContain('"type":"source"');
        expect(events).toContain("user_stopped");
        expect(events).not.toContain(answer);
        expect(events).not.toMatch(/"type":"(delta|answer|done)"/);
        const saved = withShopDb(
          /** 历史恢复也不能取出停止之后才到达的正文。 */
          (db: DatabaseSync): string => exchange(readRun(db, runId)).answer,
        );
        expect(saved).toBe("");
      } else {
        expect(requests).toHaveLength(1);
        expect(calls).toBe(0);
        expect(stored?.status).toBe("failed");
        expect(reports.slice(0, 2)).toEqual(["started", "sending"]);
        if (scenario === "服务退出") expect(reports.at(-1)).toBe("failed");
        else expect(reports).not.toContain("failed");
        expect(events).toContain(scenario === "租约失效" ? "lease_lost" : "shutdown");
      }
      const revoked = await tools(new Request(origin + "/api/b1/store-tools", {
        method: "POST", headers: { [storeToolHeader]: access }, body: "{}",
      }));
      expect(revoked.status).toBe(403);
    } finally {
      const closed = server[Symbol.asyncDispose]();
      server.closeAllConnections();
      await Promise.all([closed, ...tasks]);
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  },
  slow ? 220000 : 25000,
);
