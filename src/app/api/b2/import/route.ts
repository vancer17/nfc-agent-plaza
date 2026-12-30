/** B2 单条评价与表格导入。选店、解析、预览和写入均须核验当前经营者。 */
import { z } from "zod";
import { b2ImportRowSchema } from "@/domain/b2/schema";
import { uploadedForm } from "@/server/b1/workbook";
import { b2Endpoint, b2Json, readB2Json } from "@/server/b2/http";
import { checkedReview, resolveOriginal, reviewWorkbook } from "@/server/b2/import";
import { importB2Reviews } from "@/server/b2/repository";
import { sameShopOrigin, ShopError, shopIdentity } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";

export const runtime = "nodejs";
const command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("resolve"), share: z.string().trim().min(1).max(8192) }).strict(),
  z.object({ action: z.literal("add"), row: b2ImportRowSchema.omit({ rowKey: true }).strict() }).strict(),
]);

export function POST(request: Request): Promise<Response> {
  return b2Endpoint(async () => {
    sameShopOrigin(request);
    const { owner } = shopIdentity(request);
    const id = new URL(request.url).searchParams.get("shop") ?? "";
    const shop = requireOwnedShop(owner, id);
    if (request.headers.get("content-type")?.startsWith("multipart/form-data;")) {
      const form = await uploadedForm(request);
      const { reviews, summary } = await reviewWorkbook(owner, shop, form.get("file"));
      if (!form.has("digest")) return b2Json(summary);
      if (form.get("digest") !== summary.digest || !reviews.length) throw new ShopError(409, "门店、表格或重复情况已更改，请重新预览。");
      return b2Json(importB2Reviews(owner, id, reviews, shop.version), 201);
    }
    const input = command.parse(await readB2Json(request));
    if (input.action === "resolve") return b2Json(await resolveOriginal(input.share, request.signal));
    return b2Json(importB2Reviews(owner, id, [checkedReview(input.row)]), 201);
  });
}
