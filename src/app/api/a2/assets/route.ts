/** A2 私有素材上传接口。 */
import { contentJson, endpoint, identity, sameOrigin } from "@/server/a2/http";
import { upload } from "@/server/a2/media";

export const runtime = "nodejs";

/** 检查和规范化手机素材后将其登记到当前设备的资料库。 */
export function POST(request: Request): Promise<Response> {
  return endpoint(async () => {
    sameOrigin(request);
    const { owner } = identity(request);
    return contentJson(request, { asset: await upload(owner, request) }, { status: 201 });
  });
}
