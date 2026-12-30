/** 发布准备。文案、选帧和字幕均跟随预览版本，不执行对外发布。 */
import { z } from "zod";
import { publicationSchema } from "@/domain/c1/studio";
import { A2Error, boundedBody, endpoint, sameOrigin } from "@/server/a2/http";
import { studioPublication } from "@/server/c1/studio";

export const runtime = "nodejs";
const edit = z.object({revision:z.number().int().nonnegative(),draft:publicationSchema}).strict();

/** 打开对应版本最近一次保存的草稿。 */
export function GET(request: Request): Promise<Response> {
  return endpoint(/** 读取和写入共用身份校验。 */ () => Response.json(studioPublication(request)));
}

/** 只写入用户当前提交的字段，冲突时保留已保存稿。 */
export function PUT(request: Request): Promise<Response> {
  return endpoint(/** 限制输入长度，禁止跨站请求。 */ async () => {
    sameOrigin(request);
    const bytes = await boundedBody(request, 48 * 1024);
    let body: unknown;
    try { body = JSON.parse(bytes.toString("utf8")); }
    catch { throw new A2Error(400,"发布草稿格式无效。"); }
    const result = edit.safeParse(body);
    if (!result.success) throw new A2Error(422,"请检查标题、文案和封面。");
    return Response.json(studioPublication(request,result.data));
  });
}
