/** 独立分析一张工作表。工作台可把已交付的结果记入本店会话历史。 */
import { z } from "zod";
import { sameShopOrigin, shopEndpoint, shopIdentity, ShopError } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";
import { readWorkbook, uploadedForm } from "@/server/b1/workbook";
import { analyzeUploadedRows } from "@/server/b1/ava";
import { lookupWorkbookSubmission, saveWorkbookHistory } from "@/server/b1/history";
import { validAsOf, validPeriod } from "@/server/b1/validation";

export function POST(request: Request, context: {params: Promise<{id: string}>}) {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const { id: shop } = await context.params;
    const { owner } = shopIdentity(request, "diagnosis.view", shop);
    requireOwnedShop(owner, shop);
    const form = await uploadedForm(request);
    const question = form.get("question");
    if (typeof question !== "string" || !question.trim() || question.length > 500) {
      throw new ShopError(422, "请填写 500 字以内的报表问题。");
    }
    // 旧版请求仅返回查询结果。新版记录文件名和展示结果，原始文件仍只在请求内使用。
    const archive = form.get("history") === "1";
    const requestId = archive ? z.uuid().safeParse(form.get("requestId")).data : undefined;
    if (archive && !requestId) throw new ShopError(422, "请重新提交这次报表查询。");
    const period = validPeriod(archive ? String(form.get("period") ?? "week") : null);
    const cutoff = form.get("asOf");
    const asOf = validAsOf(archive && cutoff !== null ? String(cutoff) : null).toISOString();
    if (requestId) {
      const existing = lookupWorkbookSubmission(owner, shop, requestId);
      if (existing) return Response.json({ session: existing });
    }
    const file = form.get("file");
    if (!(file instanceof File)) throw new ShopError(422, "请选择一张经营工作表。");
    const rows = await readWorkbook(file);
    const report = await analyzeUploadedRows(rows, question.trim(), request.signal);
    if (!archive) return Response.json(report);
    const fileName = file.name.split(/[\\/]/).pop()?.trim().slice(0, 180) || "经营工作表";
    const session = saveWorkbookHistory({ owner, shop, period, asOf, requestId, fileName, question: question.trim(), report });
    return Response.json({ session });
  });
}
