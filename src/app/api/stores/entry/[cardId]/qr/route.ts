/** 点位二维码与复制链接使用同一公开地址，保留既有卡片链接。 */
import { customerQrResponse } from "@/server/customer-qr";
import { GET as share } from "../share/route";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ cardId: string }> }) {
  const response = await share(request, context);
  if (!response.ok) return response;
  const { url } = await response.json() as { url: string };
  return customerQrResponse(url);
}
