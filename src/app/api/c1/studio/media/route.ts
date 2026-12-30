/** C1 成片播放与下载。复用 A2 媒体流的 Range、HEAD 和私有缓存规则。 */
import { A2Error, endpoint } from "@/server/a2/http";
import { readMediaFile } from "@/server/a2/media";
import { studioCaptions, studioVideo } from "@/server/c1/studio";

export const runtime = "nodejs";

/** 在打开任何成片文件前核验当前账号、门店和会话。 */
export function GET(request: Request): Promise<Response> {
  return endpoint(/** 历史文件缺失时给出可处理的错误。 */ async () => {
    if (new URL(request.url).searchParams.get("format") === "srt") return studioCaptions(request);
    const { file, headers } = studioVideo(request);
    try { return await readMediaFile(file, request, headers); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        throw new A2Error(404, "这份成片文件已不可用。");
      throw error;
    }
  });
}

export const HEAD = GET;
