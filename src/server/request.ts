/** 服务端请求的同源校验、业务错误与流式大小限制。 */
/** 可直接展示给顾客的请求错误。 */
export class RequestError extends Error {
  readonly status: number;

  /** 保留状态码，供路由与离线维护命令共同识别。 */
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** 校验会修改私有数据的浏览器请求来自当前站点。 */
export function sameOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  if (request.headers.get("sec-fetch-site") === "cross-site" || (origin && (() => {
    try { return ![new URL(request.url).host, request.headers.get("host")].includes(new URL(origin).host); }
    catch { return true; }
  })())) throw new RequestError(403, "请在当前站点内完成操作。");
}

/** 同时限制声明长度和实际流量；未提供 Content-Length 的请求也适用。 */
export async function boundedBody(request: Pick<Request, "headers" | "body">, maxBytes: number): Promise<Buffer> {
  if (Number(request.headers.get("content-length")) > maxBytes) throw new RequestError(413, "文件或请求超出大小限制。");
  if (!request.body) throw new RequestError(400, "请求内容为空。");
  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new RequestError(413, "文件或请求超出大小限制。");
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, length);
}
