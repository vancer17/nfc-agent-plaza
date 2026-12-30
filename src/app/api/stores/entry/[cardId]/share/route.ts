/** 实体点位分享地址。仅访问真实开放入口，不创建访问记录。 */
import { customerShareResponse } from "@/server/customer-qr";

export const dynamic = "force-dynamic";

/** 读取最新发布状态和顾客站点，为实体点位返回分享地址。 */
export async function GET(request: Request, { params }: { params: Promise<{ cardId: string }> }): Promise<Response> {
  return customerShareResponse(request, await params, "share");
}
