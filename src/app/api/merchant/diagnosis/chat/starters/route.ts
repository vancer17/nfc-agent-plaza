/** B1 所有门店空会话推荐，使用当前授权集合。 */
import { postStarters } from "@/server/b1/chat-copy";

export const runtime = "nodejs";

/** 由共享入口核对集合键、统计周期和模型接收方。 */
export async function POST(request: Request): Promise<Response> {
  return postStarters(request);
}
