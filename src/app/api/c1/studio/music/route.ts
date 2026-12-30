/** C1 授权音乐仅供当前作品试听和混音，不进入碰卡出片的通用媒体库。 */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { A2Error, boundedBody, endpoint, sameOrigin } from "@/server/a2/http";
import { readMediaFile } from "@/server/a2/media";
import { studioMusic } from "@/server/c1/studio";
import { mediaCommand, probe, withMediaSlot } from "@/server/media/processing";

export const runtime = "nodejs";
const limit = 25 * 1024 * 1024;

/** 只接受本地音频容器，固定解复用器，不采用上传的后缀或协议。 */
function container(body:Buffer):string {
  if (body.toString("ascii",4,8)==="ftyp") return "mov";
  if (body.toString("ascii",0,4)==="RIFF" && body.toString("ascii",8,12)==="WAVE") return "wav";
  if (body.toString("ascii",0,3)==="ID3" || (body[0]===255 && (body[1]&224)===224)) return "mp3";
  throw new A2Error(415,"请上传 MP3、M4A 或 WAV 音频。");
}

/** 读取一次授权声明和单个音频文件，原始文件仅在临时目录中存在。 */
async function parseUpload(request:Request):Promise<File> {
  const type = request.headers.get("Content-Type") ?? "";
  if (!type.toLowerCase().startsWith("multipart/form-data;")) throw new A2Error(415,"请选择一份配乐。");
  const body = await boundedBody(request,limit+65536);
  const form = await new Response(new Uint8Array(body),{headers:{"Content-Type":type}}).formData()
    .catch(/** 统一返回可重试的表单错误。 */ () => { throw new A2Error(400,"无法读取配乐。"); });
  if (form.get("authorized") !== "true" || form.getAll("authorized").length !== 1)
    throw new A2Error(422,"请确认你有权使用这份配乐。");
  const file = form.get("file");
  if (!file || typeof file==="string" || form.getAll("file").length!==1 || !file.size || file.size>limit)
    throw new A2Error(422,"请选择一份 25 MiB 以内的配乐。");
  return file;
}

/** 入口、转码与正式入库分别限制媒体形式、时长和归属。任何失败都回收临时目录。 */
export function POST(request:Request):Promise<Response> {
  return endpoint(/** 限制单站点并发解码数。 */ () => withMediaSlot(async () => {
    sameOrigin(request);
    const {root} = studioMusic(request,"prepare");
    const file = await parseUpload(request);
    const data = Buffer.from(await file.arrayBuffer()), format = container(data);
    const id = "music_"+randomUUID(), dest = join(root,id+".m4a");
    await mkdir(root,{recursive:true,mode:0o700});
    const dir = await mkdtemp(join(root,"import-"));
    try {
      const source = join(dir,"source"), out = join(dir,"track.m4a");
      await writeFile(source,data,{mode:0o600});
      const info = await probe(source,format);
      if (!info.streams.some(/** 只取第一条声音。 */ item => item.codec_type==="audio") ||
          Number(info.format?.duration)>600) throw new A2Error(422,"请选择 1 秒至 10 分钟的音频。");
      await mediaCommand("ffmpeg",["-nostdin","-v","error","-protocol_whitelist","file","-f",format,
        "-threads","2","-i",source,"-map","0:a:0","-vn","-map_metadata","-1","-map_chapters","-1","-t","601",
        "-ac","2","-ar","48000","-c:a","aac","-b:a","160k","-movflags","+faststart",out]);
      const durationMs = Math.round(Number((await probe(out,"mov")).format?.duration)*1000);
      if (!(durationMs>=1000 && durationMs<=600000)) throw new A2Error(422,"请选择 1 秒至 10 分钟的音频。");
      const bytes = (await stat(out)).size;
      await rename(out,dest);
      try {
        const result = studioMusic(request,{id,name:file.name.slice(0,120),durationMs,bytes});
        return Response.json(result.music);
      } catch (error) {
        await rm(dest,{force:true});
        throw error;
      }
    } finally { await rm(dir,{recursive:true,force:true}); }
  }));
}

/** 仅向当前门店和作品提供试听，沿用原有私有 Range 响应。 */
export function GET(request:Request):Promise<Response> {
  return endpoint(/** 下载路径在通过授权后由服务端生成。 */ () => {
    const {file} = studioMusic(request,"listen");
    if (!file) throw new A2Error(404,"配乐不可用。");
    return readMediaFile(file,request,new Headers({"Content-Type":"audio/mp4"}));
  });
}
export const HEAD=GET;
