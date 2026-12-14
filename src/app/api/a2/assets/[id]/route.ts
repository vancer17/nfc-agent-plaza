/** A2 私有媒体访问与删除接口。 */
import { rm } from "node:fs/promises";
import { endpoint, identity, sameOrigin } from "@/server/a2/http";
import { removeAsset } from "@/server/a2/library";
import { readMedia } from "@/server/a2/media";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

/** 检查身份后读取预览媒体，支持字节范围。 */
export function GET(request: Request, context: Context): Promise<Response> {
  return endpoint(async () => readMedia(identity(request).owner, (await context.params).id, request));
}

export const HEAD = GET;

/** 删除未被使用的素材，并回收其文件。 */
export function DELETE(request: Request, context: Context): Promise<Response> {
  return endpoint(async () => {
    sameOrigin(request);
    const path = removeAsset(identity(request).owner, (await context.params).id);
    await rm(path, { force: true });
    return new Response(null, { status: 204 });
  });
}
