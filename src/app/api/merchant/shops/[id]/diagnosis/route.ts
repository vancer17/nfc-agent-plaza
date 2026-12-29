/** 经营者私有 B1 接口。顾客、其他门店及客户端自造的指标一律不能作为分析数据源。 */
import { z } from "zod";
import { removeB1Location } from "@/server/b1/private-inputs";
import { boundedBody } from "@/server/request";
import { sameShopOrigin, shopEndpoint, shopIdentity, ShopError } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";
import { readShopEvidence } from "@/server/b1/diagnosis";
import { validAsOf, validB1Request, validPeriod } from "@/server/b1/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{id:string}> };

/** 在当前经营者授权下读取指定统计窗口和已存经营资料。 */
export function GET(request: Request, ctx: Context): Promise<Response> {
  return shopEndpoint(
    /** 先核验门店归属，再读取当期证据。 */
    async (): Promise<Response> => {
      const shop = requireOwnedShop(shopIdentity(request).owner, (await ctx.params).id);
      const query = new URL(request.url).searchParams;
      return Response.json(await readShopEvidence(shop, validPeriod(query.get("period")), validAsOf(query.get("asOf"))));
    },
  );
}

/** 独立维护收付、排班或位置，经营对话统一由运行接口受理。 */
export function PATCH(request: Request, ctx: Context): Promise<Response> {
  return shopEndpoint(
    /** 仅接受已授权门店的结构化资料，已保存的版本随当前证据返回。 */
    async (): Promise<Response> => {
      sameShopOrigin(request);
      const shop = requireOwnedShop(shopIdentity(request).owner, (await ctx.params).id);
      const buffer = await boundedBody(request, 8192);
      let body: unknown;
      try { body = JSON.parse(buffer.toString("utf8")); }
      catch { throw new ShopError(400, "经营资料格式有误。"); }
      const { period, asOf, input } = validB1Request(body);
      return Response.json(await readShopEvidence(shop, period, asOf, input));
    },
  );
}

export function DELETE(request: Request, ctx: Context): Promise<Response> {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const shop = requireOwnedShop(shopIdentity(request).owner, (await ctx.params).id);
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
