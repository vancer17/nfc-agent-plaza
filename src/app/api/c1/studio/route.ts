/** C1 只向已登录经营者提供创作桌，商户身份由服务端解析。 */
import { contentAssetUrls } from "@/domain/a2/content-scope";
import { studioActionSchema, type StudioAction } from "@/domain/c1/studio";
import { A2Error, boundedBody, endpoint, sameOrigin } from "@/server/a2/http";
import { deleteStudioSession, saveStudioBrand, studioState } from "@/server/c1/studio";

export const runtime = "nodejs";

/** 预览 URL 继承本次经营内容归属，不能退回顾客会话。 */
function state(request: Request, action?: Exclude<StudioAction,{action:"saveBrand"}>): Response {
  return Response.json(contentAssetUrls(studioState(request, action), "merchant"));
}

/** 查询指定门店下的会话、原片和版本。 */
export function GET(request: Request): Promise<Response> {
  return endpoint(/** 授权、异常映射和禁止缓存共享现有内容 API 策略。 */ () => state(request));
}

/** 指令入库后立即返回，后台执行不依赖浏览器连接。 */
export function POST(request: Request): Promise<Response> {
  return endpoint(/** 限制请求体并在写库前校验指令。 */ async () => {
    sameOrigin(request);
    const bytes = await boundedBody(request, 1024 * 1024);
    let value: unknown;
    try { value = JSON.parse(bytes.toString("utf8")); }
    catch { throw new A2Error(400, "请提交有效的创作指令。"); }
    const result = studioActionSchema.safeParse(value);
    if (!result.success) throw new A2Error(422, "请检查创作要求、选择的素材和版本。");
    if (result.data.action === "saveBrand") {
      await saveStudioBrand(request,result.data);
      return state(request);
    }
    return state(request, result.data);
  });
}

/** 删除已结束的创作记录，不能由其他账号或跨站请求触发。 */
export function DELETE(request: Request): Promise<Response> {
  return endpoint(/** 删除后不返回历史记录。 */ async () => {
    sameOrigin(request);
    await deleteStudioSession(request);
    return new Response(null, {status:204});
  });
}
