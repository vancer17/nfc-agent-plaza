/** 小禾播报接口，不接受浏览器自由传入的朗读文案。 */
import { speak } from "@/server/a5/audio";
import { interruptSchema } from "@/server/a5/session";
import { sameOrigin } from "@/server/request";
import { readShopJson, shopEndpoint } from "@/server/shops/http";

/** 仅为当前有效的通话轮次发回音频帧。 */
export async function POST(request: Request): Promise<Response> {
  return shopEndpoint(async () => {
    sameOrigin(request);
    const { callId, turn } = interruptSchema.parse(await readShopJson(request));
    return speak(request, callId, turn);
  });
}
