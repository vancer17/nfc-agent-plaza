import { uploadedForm } from "./workbook";
import { boundedBody } from "@/server/request";
import { ShopError } from "@/server/shops/http";

export async function readChatBody(request:Request) {
  let file: File | undefined;
  let json: string;
  if (request.method === "POST" && request.headers.get("content-type")?.startsWith("multipart/form-data;")) {
    const form = await uploadedForm(request, 16 * 1024 * 1024 + 98304);
    const payload = form.get("payload");
    const attachment = form.get("file");
    if (typeof payload !== "string" || payload.length>65536 || !(attachment instanceof File)) {
      throw new ShopError(422,"请同时提交经营问题和资料文件。");
    }
    json = payload;
    file = attachment;
  } else {
    json = (await boundedBody(request,65536)).toString("utf8");
  }
  let body: unknown;
  try { body = JSON.parse(json); }
  catch { throw new ShopError(400,"对话请求格式有误。"); }
  return {body,file};
}
