/** 工作台的门店私有经营诊断对话。身份、数据源和上游会话均由服务端解析。 */
import { abandonHostChat, chatWithHost } from "@/server/b1/host-chat";
import { readChatBody } from "@/server/b1/chat-body";
import { guardChatEvents } from "@/server/b1/chat-events-http";
import { sameShopOrigin, shopEndpoint, shopIdentity } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = {params: Promise<{id:string}>};

function handle(request: Request, context: Context) {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const {owner} = shopIdentity(request);
    const shop = requireOwnedShop(owner,(await context.params).id);
    const {body,file}=await readChatBody(request);
    if (request.method === "DELETE") return abandonHostChat(body,owner,shop);
    return guardChatEvents(request, await chatWithHost(body,owner,shop,request.signal,file));
  });
}
export const POST = handle;
export const DELETE = handle;
