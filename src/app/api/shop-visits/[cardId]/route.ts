/** 已启用门店的公开访问与反馈接口。访客仅持有自己的随机访问号。 */
import { TASK_SOURCE_LABEL, TASK_STEP_LABEL } from "@/domain/a1/task";
import { ReviewPlatformSchema } from "@/domain/a1/schema";
import {z} from "zod";
import {recordVisit} from "@/server/shops/activity";
import {sameShopOrigin,ShopError,shopEndpoint,readShopJson} from "@/server/shops/http";

const feedback = z.object({contentKind:z.enum(["original","assisted"]).optional(),score:z.number().int().min(1).max(5),text:z.string().trim().min(1).max(32768),
  itemId:z.string().nullable(),tagIds:z.array(z.string()).max(3).refine(ids=>new Set(ids).size===ids.length)}).strict();
const body = z.object({visitId:z.string().uuid(), selectionKey:z.string().max(1200).optional(), feedback:feedback.optional(), progress:z.object({
  sequence:z.number().int().min(1).max(10000), step:z.enum(Object.keys(TASK_STEP_LABEL) as [keyof typeof TASK_STEP_LABEL, ...(keyof typeof TASK_STEP_LABEL)[]]),
  source:z.enum(Object.keys(TASK_SOURCE_LABEL) as [keyof typeof TASK_SOURCE_LABEL, ...(keyof typeof TASK_SOURCE_LABEL)[]]),
}).strict().optional(), platform: ReviewPlatformSchema.optional()}).strict()
  .refine(value => !value.platform || !(value.progress || value.feedback || value.selectionKey));

export async function POST(request:Request, {params}:{params:Promise<{cardId:string}>}) {
  return shopEndpoint(async()=>{
    sameShopOrigin(request);
    const cardId = (await params).cardId.toUpperCase();
    const parsed=body.safeParse(await readShopJson(request));
    if (!parsed.success) throw new ShopError(422,"反馈内容无效。");
    recordVisit(cardId,parsed.data.visitId,parsed.data.feedback,parsed.data.selectionKey,parsed.data.progress,parsed.data.platform);
    return Response.json({ok:true});
  });
}
