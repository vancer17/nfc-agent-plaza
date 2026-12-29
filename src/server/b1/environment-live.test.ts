// @vitest-environment node
/**
 * B1 门店环境建议真机回归。仅 B1_ENVIRONMENT_LIVE=1 时付费调用百炼。
 * 使用临时门店、合成平面图与本地业务路由，沿用实际执行器、沙箱、MCP 和模型链路。
 */
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { text } from "node:stream/consumers";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { POST as tools } from "@/app/api/b1/store-tools/route";
import { POST as execute } from "@/app/api/internal/b1/execution/route";
import { getB1WorkerConfig } from "@/config/runtime";
import { createShop, saveShop, withShopDb } from "@/server/shops/store";
import { claimJob } from "./chat-execution";
import { acceptChatRun, findRun, runEvents } from "./chat-runs";
import { executeJob } from "./executor";
import { historyDetail } from "./history";
import { saveWorkspaceUpload } from "./workspace-store";

/** 两种餐厅布局，入口在下方，桌椅间的红色方块占用不同位置。 */
async function floorPlan(x: number): Promise<File> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="640" height="480">
    <rect width="640" height="480" fill="#fff9ec"/>
    <path d="M240 460H20V20H620V460H400" stroke="#333" stroke-width="12" fill="none"/>
    <rect x="50" y="40" width="530" height="60" fill="#5287aa"/>
    <defs><g id="table" fill="#804b26">
      <circle r="55" fill="#d7a873"/>
      <circle cx="76" r="17"/><circle cx="-76" r="17"/>
      <circle cy="76" r="17"/><circle cy="-76" r="17"/>
    </g></defs>
    <use xlink:href="#table" x="155" y="270"/><use xlink:href="#table" x="485" y="270"/>
    <rect x="${x}" y="360" width="110" height="75" fill="#cf4939"/>
  </svg>`;
  const bytes = await sharp(Buffer.from(svg)).png().toBuffer();
  return new File([new Uint8Array(bytes)], "image.png", { type: "image/png" });
}

/** 将执行器请求转发给本进程的实际业务路由。 */
async function dispatch(input: IncomingMessage, response: ServerResponse): Promise<void> {
  const path = input.url;
  if (path !== "/api/internal/b1/execution" && path !== "/api/b1/store-tools") throw new Error("未知路由");
  const headers = new Headers();
  for (let i = 0; i < input.rawHeaders.length; i += 2) headers.append(input.rawHeaders[i], input.rawHeaders[i + 1]);
  const request = new Request("http://127.0.0.1" + path, { method: "POST", headers, body: await text(input) });
  const reply = await (path === "/api/internal/b1/execution" ? execute : tools)(request);
  response.writeHead(reply.status, Object.fromEntries(reply.headers));
  response.end(Buffer.from(await reply.arrayBuffer()));
}

it.skipIf(process.env.B1_ENVIRONMENT_LIVE !== "1").each([
  "仅选文件未授权图片", "默认本店与整批授权图片", "本店资料与两张授权图片", "默认本店与未授权图片", "仅本店资料", "新店仅注册无详细资料",
])("真实模型门店环境建议 · %s",
  /** 各资料范围均应直接完成，核对事件流、历史状态与图片实际交付记录。 */
  async (scenario: string): Promise<void> => {
    const dir = await mkdtemp(join(tmpdir(), "b1-env-live-"));
    const owner = randomUUID(), draftId = randomUUID(), requestId = randomUUID();
    const preview = scenario === "仅选文件未授权图片", batch = scenario === "默认本店与整批授权图片";
    const authorized = batch || scenario === "本店资料与两张授权图片";
    const sparse = scenario === "新店仅注册无详细资料";
    const failures: unknown[] = [];
    const server = createServer(
      /** 桥接异常应使本次测试失败。 */
      (request: IncomingMessage, response: ServerResponse): void => {
        void dispatch(request, response).catch(
          /** 结束异常请求并保留错误供断言核对。 */
          (error: unknown): void => { failures.push(error); response.destroy(); },
        );
      },
    );
    try {
      await once(server.listen(0, "127.0.0.1"), "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("本地测试端点不可用");
      vi.stubEnv("PLAZA_CONFIG_FILE", undefined);
      vi.stubEnv("PLAZA_SECRET_ENV_FILE", undefined);
      vi.stubEnv("B1_WORKER_CONFIG_FILE", undefined);
      vi.stubEnv("SHOP_DATA_DIR", dir);
      vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
      vi.stubEnv("B1_WORKER_TOKEN", randomBytes(32).toString("hex"));
      vi.stubEnv("B1_EXECUTION_URL", "http://127.0.0.1:" + address.port);
      vi.stubEnv("B1_RESPONSES_URL", "https://dashscope.aliyuncs.com/compatible-mode/v1");
      vi.stubEnv("B1_RESPONSES_MODEL", "qwen3.6-plus");
      const config = getB1WorkerConfig();
      const draft = createShop(owner, sparse ? { name: "云杉新店", category: "other" } : { name: "云杉茶馆", category: "restaurant" });
      const shop = draft.merchant.id;
      const description = "提供现泡茶饮和点心，设堂食座位和外带取餐区。", businessHours = "10:00-21:00";
      if (!sparse) saveShop(owner, shop, { ...draft, merchant: { ...draft.merchant, businessHours, description } });
      const workspaceFileIds: string[] = [];
      if (preview || authorized || scenario === "默认本店与未授权图片") {
        for (const x of [265, 475]) {
          const image = await saveWorkspaceUpload(owner, shop, { draftId }, await floorPlan(x), "session", randomUUID());
          workspaceFileIds.push(image.id);
        }
      }
      const run = acceptChatRun({
        message: "现在我的门店环境是这种的，有没有改善的方法", processorId: config.processorId,
        evidenceScope: preview ? "selectedFiles" : scenario.startsWith("默认") ? undefined : "store",
        ...(workspaceFileIds.length ? { draftId, workspaceFileIds } : {}),
        ...(batch ? { imageConsent: "allSelected" } : authorized ? { imageFileIds: workspaceFileIds } : {}),
      }, { owner, scope: shop, shopIds: [shop] }, requestId);
      expect(run.evidenceScope).toBe(preview ? "selectedFiles" : "store");
      expect(run.imageFileIds).toEqual(authorized ? workspaceFileIds : undefined);
      const job = claimJob();
      if (!job || job.runId !== run.runId) throw new Error("未能领取本轮任务");
      const input: Record<string, unknown> = JSON.parse(job.prompt);
      if (preview) {
        expect(input).not.toHaveProperty("本店概况");
        expect(job.prompt).not.toContain(draft.merchant.name);
      } else {
        expect(input.本店概况).toEqual({
          店名: draft.merchant.name, 经营品类: draft.merchant.categoryLabel,
          ...(!sparse ? { 简介: description, 营业时间: businessHours } : {}),
        });
      }
      await executeJob(config, job, AbortSignal.timeout(180000));
      const events = await runEvents(owner, shop, run.runId, 0, AbortSignal.timeout(5000)).text();
      const history = historyDetail(owner, shop, run.sessionId);
      const turn = history.turns[0];
      const imageBytes = withShopDb(
        /** 核对成功接收的模型请求，预览与纯文本场景不得附带图像。 */
        (db: DatabaseSync): number => {
          expect(db.prepare("SELECT status,pending FROM b1_sessions WHERE id=?").get(run.sessionId))
            .toEqual({ status: "done", pending: null });
          expect(db.prepare("SELECT 1 FROM b1_run_events WHERE run=? AND json_extract(payload,'$.type')='clarification'")
            .get(run.runId)).toBeUndefined();
          return Number(db.prepare(
            "SELECT image_bytes AS bytes FROM b1_run_packets WHERE run=? AND received=1 ORDER BY image_bytes DESC LIMIT 1",
          ).get(run.runId)?.bytes);
        },
      );
      console.info(scenario, config.model, history.status, { imageBytes }, turn.answer);
      expect(failures).toEqual([]);
      expect(findRun(owner, shop, "request_id", requestId)?.status, events).toBe("done");
      expect(history.status).toBe("done");
      expect(turn.clarification).toBeUndefined();
      expect(events).not.toMatch(/"type":"clarification"|"status":"waiting"/);
      expect(events).toContain('"type":"done"');
      if (authorized) expect(imageBytes).toBeGreaterThan(0);
      else expect(imageBytes).toBe(0);
      for (const fileId of workspaceFileIds) {
        expect(turn.sources).toContainEqual(expect.objectContaining({ fileId, imageStatus: authorized ? "sent" : "preview" }));
      }
      expect(turn.answer).toMatch(/动线|灯光|照明|入口|门头|座位|布局|陈列|通道|桌椅|招牌|清洁/);
      expect(turn.answer).not.toMatch(/请(?:您)?(?:先)?(?:补充|回答|告知|提供)|您(?:的门店)?主要经营什么|如您后续能提供|可以补发几张/);
      if (authorized) expect(turn.answer).toMatch(/红色|蓝色|圆桌|圆形|圆台/);
      if (!authorized && workspaceFileIds.length) expect(turn.answer).toMatch(/预览|未授权|未获|未发送|没看到|没(?:有)?收到|无法|看不到|未能|未看到/);
      if (!authorized) expect(turn.answer).toMatch(/没|未|无法|暂|不清楚|不能|有限|缺少|通用|假设|看不到|如果|预览/);
    } finally {
      server.close();
      server.closeAllConnections();
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  }, 220000,
);
