/** 门店监控的 WHEP 协商入口。仅向固定的同机媒体网关发送本店启用通道的 SDP。 */
import { z } from "zod";
import { monitorIdSchema } from "@/domain/monitor";
import { requireMonitorAccess } from "@/server/monitor/access";
import { gatewayAccess, mediaPath } from "@/server/monitor/config";
import { readMonitorConfig } from "@/server/monitor/repository";
import { ShopError, readShopJson, sameShopOrigin, shopEndpoint, shopIdentity } from "@/server/shops/http";

export const runtime = "nodejs";

const offerSchema = z.object({
  cameraId: monitorIdSchema,
  quality: z.enum(["main", "sub"]),
  sdp: z.string().startsWith("v=0").max(65536),
}).strict();

/** 先验证监控会话、门店归属、机位绑定与启用状态。浏览器无法指定 URL 或读取上游响应详情。 */
export function POST(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const config = await requireMonitorAccess(request);
    const { id: shopId } = await context.params;
    const input = offerSchema.safeParse(await readShopJson(request));
    if (!input.success) throw new ShopError(422, "请检查播放请求。");
    const { cameraId, quality, sdp } = input.data;
    const camera = readMonitorConfig(shopIdentity(request).owner, shopId).cameras
      .find(item => item.id === cameraId && item.enabled);
    const source = camera && config.sources.find(s => s.shopId === shopId && s.id === camera.sourceId);
    if (!source || !source[quality]) throw new ShopError(404, "机位已停用或没有可用码流。");
    const { address, user, password } = gatewayAccess(config.accessKey);
    const path = mediaPath(shopId, source.id, quality);
    try {
      const answer = await fetch("http://" + address + "/" + path + "/whep", {
        method: "POST", cache: "no-store", redirect: "error",
        headers: {
          "Content-Type": "application/sdp",
          Authorization: "Basic " + Buffer.from(user + ":" + password).toString("base64"),
        },
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(14000)]),
        body: sdp,
      });
      if (!answer.ok || !answer.headers.get("content-type")?.startsWith("application/sdp")) {
        await answer.body?.cancel();
        throw new ShopError(502, "机位暂不可用，请检查视频源。");
      }
      return Response.json({ sdp: await answer.text() });
    } catch (error) {
      if (error instanceof ShopError) throw error;
      throw new ShopError(503, "无法连接监控网关。");
    }
  });
}
