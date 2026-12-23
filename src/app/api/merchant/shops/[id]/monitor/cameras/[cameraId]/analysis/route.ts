/** 监控参考帧、草稿试算及已发布规则调试。只按服务端绑定的主码流分析，帧和临时试算不落库。 */
import { analysisInputSchema } from "@/domain/monitor-analysis";
import { requestAnalysis } from "@/server/monitor/analysis";
import { mediaPath } from "@/server/monitor/config";
import { acknowledgeRules, readRules, requireRuleAccess, type RuleContext } from "@/server/monitor/rules";
import { readShopJson, shopEndpoint, ShopError } from "@/server/shops/http";

export const runtime = "nodejs";

/** 取帧前后核实机位及版本。只有分析进程确认处理过对应画幅的正式版本，才更新生效记录。 */
export function POST(request: Request, context: RuleContext): Promise<Response> {
  return shopEndpoint(async () => {
    const { owner, shopId, cameraId, sourceId, source } = await requireRuleAccess(request, context);
    const input = analysisInputSchema.safeParse(await readShopJson(request));
    if (!input.success) throw new ShopError(422, "请检查试算规则。");
    const keys = [owner, shopId, cameraId, sourceId] as const;
    const { published } = readRules(...keys);
    if (input.data.mode === "published" && input.data.version !== published?.version) {
      throw new ShopError(409, "已发布规则有更新，请重新载入。");
    }
    const frame = await requestAnalysis({
      ...input.data, cameraId, path: mediaPath(shopId, sourceId, "main"), published,
    }, request.signal);
    const latest = await requireRuleAccess(request, context);
    if (latest.sourceId !== sourceId || latest.source.main !== source.main) {
      throw new ShopError(404, "机位来源已变更，请重新打开标定。");
    }
    const current = readRules(...keys);
    if (current.published?.version !== published?.version ||
        (frame.applied && frame.applied.version !== published?.version)) {
      throw new ShopError(409, "分析版本已变化，请重新载入。");
    }
    if (frame.applied && published && current.active?.version !== frame.applied.version) {
      if (published.rule.width !== frame.width || published.rule.height !== frame.height) {
        throw new ShopError(422, "画幅与发布版本不匹配，请重新标定。");
      }
      acknowledgeRules(...keys, frame.applied.version, frame.applied.at);
    }
    if (input.data.mode === "published" && !frame.applied) {
      throw new ShopError(503, "已发布规则等待分析进程确认。");
    }
    return Response.json(frame);
  });
}
