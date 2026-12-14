/** 门店级二维码与复制链接共用同一个 URL 解析规则。 */
import { customerQrResponse } from "@/server/customer-qr";
import { GET as share } from "../share/route";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ storeId: string }> }) {
  const response = await share(request, context);
  if (!response.ok) return response;
  const { url } = await response.json() as { url: string };
  return customerQrResponse(url);
}
