/** 商家监控标定接口。只接收归一化画面规则，机位归属与视频源由服务端确认。 */
import { z } from "zod";
import { monitorRuleSchema } from "@/domain/monitor-rules";
import { publishRules, readRules, requireRuleAccess, saveRuleDraft, type RuleContext } from "@/server/monitor/rules";
import { readShopJson, shopEndpoint, ShopError } from "@/server/shops/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const version = z.number().int().nonnegative();
const draftInput = z.object({ version, rule: monitorRuleSchema.nullable() }).strict();
const publishInput = z.object({ version, rollbackVersion: z.number().int().positive().optional() }).strict();

/** 读取当前机位的标定草稿、发布记录和实际生效状态。 */
export function GET(request: Request, context: RuleContext): Promise<Response> {
  return shopEndpoint(async () => {
    const { owner, shopId, cameraId, sourceId } = await requireRuleAccess(request, context);
    return Response.json(readRules(owner, shopId, cameraId, sourceId));
  });
}

/** 校验标定画幅、门线和区域几何，允许清空草稿。 */
export function PUT(request: Request, context: RuleContext): Promise<Response> {
  return shopEndpoint(async () => {
    const binding = await requireRuleAccess(request, context);
    const input = draftInput.safeParse(await readShopJson(request));
    if (!input.success) throw new ShopError(422, "请检查画面尺寸、门线、区域名称和边界是否有效。");
    return Response.json(saveRuleDraft(binding, input.data.version, input.data.rule));
  });
}

/** 仅发布服务端保存的规则。回滚保留历史，创建一个等待分析进程确认的新版本。 */
export function POST(request: Request, context: RuleContext): Promise<Response> {
  return shopEndpoint(async () => {
    const binding = await requireRuleAccess(request, context);
    const input = publishInput.safeParse(await readShopJson(request));
    if (!input.success) throw new ShopError(422, "请检查发布版本或回滚版本。");
    return Response.json(publishRules(binding, input.data.version, input.data.rollbackVersion));
  });
}
