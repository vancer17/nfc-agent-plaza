/** 工作台的门店私有经营诊断对话。身份、数据源和上游会话均由服务端解析。 */
import { authorizedDiagnosisStream } from "@/server/b1/authorized-stream";
import { abandonHostChat, chatWithHost } from "@/server/b1/host-chat";
import { readChatBody } from "@/server/b1/chat-body";
import { sameShopOrigin, shopEndpoint, shopIdentity } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = {params: Promise<{id:string}>};

function handle(request: Request, context: Context) {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const { id } = await context.params;
    const {owner} = shopIdentity(request, "diagnosis.view", id);
    const shop = requireOwnedShop(owner,id);
    const {body,file}=await readChatBody(request);
    if (request.method === "DELETE") return abandonHostChat(body, owner, shop);
    return authorizedDiagnosisStream(request, id, await chatWithHost(body, owner, shop, request.signal, file));
  });
}
export const POST = handle;
export const DELETE = handle;
