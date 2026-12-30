/** 顾客端在近端语音结束后提交 16 kHz 单声道 PCM，不保存原始声音。 */
import { listen } from "@/server/a5/audio";
import { callSchema } from "@/server/a5/session";
import { boundedBody, RequestError, sameOrigin } from "@/server/request";
import { shopEndpoint } from "@/server/shops/http";

/** 一次只接收 20 秒以内的完整发言，返回最终转写。 */
export async function POST(request: Request): Promise<Response> {
  return shopEndpoint(async () => {
    sameOrigin(request);
    const { callId } = callSchema.parse({ callId: new URL(request.url).searchParams.get("callId") });
    const pcm = await boundedBody(request, 16000 * 2 * 20);
    if (pcm.length < 3200 || pcm.length % 2 || !request.headers.get("content-type")?.startsWith("application/octet-stream")) {
      throw new RequestError(422, "请重新说一遍。");
    }
    return Response.json({ text: await listen(request, callId, pcm) });
  });
}
