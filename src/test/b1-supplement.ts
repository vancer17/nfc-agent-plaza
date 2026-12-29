/** 经营资料测试夹具，使用与正式受理相同的事务边界预置已保存的历史填报。 */
import type { DatabaseSync } from "node:sqlite";
import type { B1Period } from "@/domain/b1/evidence";
import type { Supplement } from "@/domain/b1/supplement";
import { merchantSupplement } from "@/server/b1/chat-supplement";
import { writeChat } from "@/server/b1/chat-store";

/** 预置单一时间窗口的经营者填报。 */
export function seedSupplement(shop: string, period: B1Period, asOf: string, detail: Supplement): void {
  writeChat(
    /** 任一指标无效时撤销整次填报。 */
    (db: DatabaseSync): void => { merchantSupplement(db, shop, period, asOf, detail); },
  );
}
