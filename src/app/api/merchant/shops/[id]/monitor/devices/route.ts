/** 单店摄像头和录像机接入。负责工作台权限与请求边界，真实网络访问仅在绑定的边缘服务内进行。 */
import { z } from "zod";
import { getServerRuntimeConfig } from "@/config/runtime";
import { boundedBody } from "@/server/request";
import { deviceCommand } from "@/server/monitor/devices";
import { sameShopOrigin, shopIdentity, shopEndpoint, ShopError } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 设备管理只能操作当前路由指定的单店。 */
interface Context { params: Promise<{ id: string }> }
const id = z.string().regex(/^(?:cam|dev)[a-f0-9]{16}$/);
const ticket = z.string().regex(/^[a-f0-9]{48}$/);
const version = z.number().int().nonnegative();
const key = z.string().min(1).max(180);
const field = z.string().max(256).regex(/^[^\p{Cc}]*$/u);
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("discover") }),
  z.strictObject({
    action: z.literal("connect"), kind: z.enum(["onvif", "rtsp"]), username: field, password: field,
    deviceId: id.optional(), host: z.ipv4().optional(), port: z.number().int().min(1).max(65535).optional(),
    path: z.string().max(1024).optional(), https: z.boolean().optional(), uuid: field.optional(),
    main: z.string().max(4096).optional(), sub: z.string().max(4096).optional(),
  }),
  z.strictObject({ action: z.literal("preview"), ticket, key }),
  z.strictObject({ action: z.literal("add"), ticket, version, keys: z.array(key).max(8) }),
  z.strictObject({ action: z.enum(["disable", "enable", "remove"]), id, version }),
  z.strictObject({ action: z.literal("share"), id, version, reader: z.union([z.ipv4(), z.literal("")]) }),
]);

/** 首台设备接入时不依赖已有机位。服务端和管理器分别核对门店归属及站点绑定。 */
async function handle(request: Request, context: Context): Promise<Response> {
  sameShopOrigin(request);
  const { owner, sessionId } = shopIdentity(request);
  const { id: shopId } = await context.params;
  requireOwnedShop(owner, shopId);
  const monitor = getServerRuntimeConfig().monitor;
  if (monitor.siteShopId !== shopId) throw new ShopError(403, "本店尚未绑定这台边缘主机，请联系部署人员确认门店。");
  if (request.method === "GET") {
    return Response.json(await deviceCommand(monitor.privateConfigPath, shopId, sessionId, { action: "list" }, request.signal));
  }
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    throw new ShopError(415, "仅接受 JSON 请求。");
  }
  const body = await boundedBody(request, 16 * 1024);
  let raw: unknown;
  try { raw = JSON.parse(body.toString("utf8")); }
  catch { throw new ShopError(400, "设备配置格式无效。"); }
  const parsed = command.safeParse(raw);
  if (!parsed.success) throw new ShopError(422, "请检查设备地址、通道和操作参数。");
  return Response.json(await deviceCommand(monitor.privateConfigPath, shopId, sessionId, parsed.data, request.signal));
}

/** 返回已脱敏的可管理设备清单。 */
export function GET(request: Request, context: Context): Promise<Response> {
  return shopEndpoint(/** 沿用工作台私有响应策略。 */ () => handle(request, context));
}

/** 发现、授权和变更按明确动作提交，不接受浏览器直接覆盖清单。 */
export function POST(request: Request, context: Context): Promise<Response> {
  return shopEndpoint(/** 统一处理来源、版本冲突和工作台会话失效。 */ () => handle(request, context));
}
