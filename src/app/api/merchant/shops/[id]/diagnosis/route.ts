/** 经营者私有 B1 接口。顾客、其他门店及客户端自造的指标一律不能作为分析数据源。 */
import { z } from "zod";
import { removeB1Location } from "@/server/b1/private-inputs";
import { boundedBody } from "@/server/request";
import { sameShopOrigin, shopEndpoint, shopIdentity, ShopError } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";
import { diagnoseShop } from "@/server/b1/diagnosis";
import { validAsOf, validB1Request, validPeriod } from "@/server/b1/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{id:string}> };

export function GET(request: Request, ctx: Context): Promise<Response> {
  return shopEndpoint(async () => {
    const { id } = await ctx.params;
    const shop = requireOwnedShop(shopIdentity(request, "diagnosis.view", id).owner, id);
    const query = new URL(request.url).searchParams;
    return Response.json(await diagnoseShop(shop, validPeriod(query.get("period")), validAsOf(query.get("asOf"))));
  });
}

export function POST(request: Request, ctx: Context): Promise<Response> {
  return submit(request,ctx,"diagnose");
}

/** 独立保存补录数据，使经营对话可以在同一原生会话中继续。 */
export function PATCH(request: Request, ctx: Context): Promise<Response> {
  return submit(request,ctx,"save");
}

function submit(request: Request, ctx: Context, mode: "diagnose" | "save"): Promise<Response> {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const { id } = await ctx.params;
    const shop = requireOwnedShop(shopIdentity(request, "diagnosis.view", id).owner, id);
    const buffer = await boundedBody(request, 8192);
    let body: unknown;
    try { body = JSON.parse(buffer.toString("utf8")) as unknown; }
    catch { throw new ShopError(400,"诊断请求格式有误。"); }
    const req = validB1Request(body);
    if (mode === "save" && (!req.input || req.question || req.skip || req.callId)) throw new ShopError(422,"请提供需要保存的经营资料。");
    return Response.json(await diagnoseShop(shop, req.period, validAsOf(req.asOf), req, mode));
  });
}

export function DELETE(request: Request, ctx: Context): Promise<Response> {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const { id } = await ctx.params;
    const shop = requireOwnedShop(shopIdentity(request, "diagnosis.view", id).owner, id);
    const data = await boundedBody(request, 512);
    let body: unknown;
    try { body = JSON.parse(data.toString("utf8")) as unknown; }
    catch { throw new ShopError(400,"移除位置请求格式有误。"); }
    const parsed = z.object({ kind:z.literal("location"),revision:z.number().int().positive() }).strict().safeParse(body);
    if (!parsed.success) throw new ShopError(422,"请使用当前保存的门店位置版本。");
    removeB1Location(shop.merchant.id, parsed.data.revision);
    return Response.json({deleted:true});
  });
}
