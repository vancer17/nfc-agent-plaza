/** B1 单店空会话推荐，门店归属由工作台重新核对。 */
import { postStarters } from "@/server/b1/chat-copy";

export const runtime = "nodejs";

/** 按已登录经营者的门店与周期取得一批推荐问题。 */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  return postStarters(request, (await ctx.params).id);
}
