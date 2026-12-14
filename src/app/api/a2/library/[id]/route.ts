/** 删除当前匿名设备的作品或母版。 */
import { endpoint, identity, sameOrigin } from "@/server/a2/http";
import { deleteRecord } from "@/server/a2/library";

export const runtime = "nodejs";

/** 删除指定记录，不级联删除顾客素材。 */
export function DELETE(request: Request, context: { params: Promise<{id:string}> }): Promise<Response> {
  return endpoint(async () => {
    sameOrigin(request);
    deleteRecord(identity(request).owner, (await context.params).id);
    return new Response(null, { status: 204 });
  });
}
