/** 线上门店二维码。仅访问真实开放入口，不创建访问记录。 */
import { customerShareResponse } from "@/server/customer-qr";

export const dynamic = "force-dynamic";

/** 读取最新发布状态和顾客站点，为线上门店返回二维码。 */
export async function GET(request: Request, { params }: { params: Promise<{ storeId: string }> }): Promise<Response> {
  return customerShareResponse(request, await params, "qr");
}
