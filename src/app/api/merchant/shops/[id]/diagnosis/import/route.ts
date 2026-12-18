/** 经营者下载两期对照模板，或解析并预览其上传的填报数据。 */
import { sameShopOrigin, shopEndpoint, shopIdentity, ShopError } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";
import { asComparison, readWorkbook, template, uploadedForm } from "@/server/b1/workbook";

type Context = {params: Promise<{id: string}>};

function formKind(value: unknown) {
  if (value !== "staffing" && value !== "cash") throw new ShopError(422, "请选择班次或收付模板。");
  return value;
}

export function GET(request: Request, context: Context) {
  return shopEndpoint(async () => {
    const { id } = await context.params;
    requireOwnedShop(shopIdentity(request, "diagnosis.view", id).owner, id);
    const kind = formKind(new URL(request.url).searchParams.get("kind"));
    return new Response(template(kind), { headers: { "Content-Type":"text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="b1-' + kind + '-example.csv"' } });
  });
}
export function POST(request: Request, context: Context) {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const { id } = await context.params;
    requireOwnedShop(shopIdentity(request, "diagnosis.view", id).owner, id);
    const form = await uploadedForm(request);
    return Response.json(asComparison(formKind(form.get("kind")), await readWorkbook(form.get("file"))));
  });
}
