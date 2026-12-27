/** 门店监控的 WHEP 协商入口。仅向固定的同机媒体网关发送本店启用通道的 SDP。 */
import { z } from "zod";
import { getServerRuntimeConfig } from "@/config/runtime";
import { monitorIdSchema } from "@/domain/monitor";
import { resolveMerchantContext } from "@/server/merchant-context";
import { registerMonitorPlayback, revokeMonitorPlayback } from "@/server/monitor/playback";
import { requireMonitorAccess } from "@/server/monitor/access";
import { gatewayAccess, mediaPath } from "@/server/monitor/config";
import { requireOwnedShop } from "@/server/shops/store";
import { ShopError, readShopJson, sameShopOrigin, shopEndpoint } from "@/server/shops/http";

export const runtime = "nodejs";

const offerSchema = z.object({
  cameraId: monitorIdSchema,
  quality: z.enum(["main", "sub"]),
  sdp: z.string().startsWith("v=0").max(65536),
}).strict();

/** 先验证经营会话、门店归属和边缘清单。浏览器无法指定 URL 或读取上游响应详情。 */
export function POST(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const { owner, sessionId, auth: config } = await requireMonitorAccess(request);
    const { id: shopId } = await context.params;
    const input = offerSchema.safeParse(await readShopJson(request));
    if (!input.success) throw new ShopError(422, "请检查播放请求。");
    const { cameraId, quality, sdp } = input.data;
    requireOwnedShop(owner, shopId);
    const source = config.sources.find(/** 绕过布局存储，直接从本店清单解析启用的机位。 */ s =>
      s.shopId === shopId && s.cameraId === cameraId && s.enabled);
    if (!source || !source[quality]) throw new ShopError(404, "机位已停用或没有可用码流。");
    const monitor = getServerRuntimeConfig().monitor;
    const { address, user, password } = gatewayAccess(
      config.accessKey,
      `${monitor.gatewayHost}:${monitor.gatewaySignalingPort}`,
    );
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
      const sdpAnswer = await answer.text();
      const playbackId = await registerMonitorPlayback(sessionId, owner, shopId, path, answer.headers.get("location"));
      return Response.json({ sdp: sdpAnswer, playbackId });
    } catch (error) {
      if (error instanceof ShopError) throw error;
      throw new ShopError(503, "无法连接监控网关。");
    }
  });
}

/** 画格卸载和切换清晰度时释放当前连接，不能由浏览器指定内部网关路径。 */
export function DELETE(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const { sessionId } = resolveMerchantContext(request);
    const { id: shop } = await context.params;
    const { playbackId } = z.strictObject({ playbackId: z.uuid() }).parse(await readShopJson(request));
    await revokeMonitorPlayback(sessionId, { id: playbackId, shop });
    return new Response(null, { status: 204 });
  });
}
