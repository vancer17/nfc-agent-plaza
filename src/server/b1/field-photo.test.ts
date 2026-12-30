// @vitest-environment node
/** 既有现场证据仅允许同一经营者在原会话回看，读取过程不能触发识别或创建新记录。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { GET } from "@/app/api/merchant/shops/[id]/diagnosis/chat/photo/route";
import { withShopDb } from "@/server/shops/store";
import { fieldOwner, fieldShop, fieldUpload, finishField, startField } from "@/test/run-field";
import { deleteHistory } from "./history";

vi.mock("@/server/merchant-context",
  /** 隔离登录身份，保留真实门店与会话查询。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);

it("已有照片副本只按原会话历史引用回看，删除会话后失效",
  /** 在真实会话中模拟已归档的旧记录，验证权限不能通过原件编号扩张。 */
  async (): Promise<void> => {
    const { shop, close } = fieldShop();
    try {
      const { job, id } = await fieldUpload(shop, new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), "原件"], "入口.png"), "selectedFiles");
      finishField(job);
      /** 按页面原有链接访问当前门店已归档的图片。 */
      function get(sessionId: string): Promise<Response> {
        const query = new URLSearchParams({ sessionId, photoId: id });
        return GET(new Request("https://store.test/chat/photo?" + query), { params: Promise.resolve({ id: shop }) });
      }
      expect((await get(job.sessionId)).status).toBe(404);
      withShopDb(
        /** 历史证据和旧副本各自关联原来的业务轮次与资料版本。 */
        (db: DatabaseSync): void => {
          db.exec(`CREATE TABLE b1_photo_versions(file TEXT PRIMARY KEY REFERENCES b1_workspace_items(id)
            ON DELETE CASCADE, image BLOB NOT NULL, result TEXT)`);
          db.prepare("INSERT INTO b1_photo_versions VALUES(?,?,NULL)").run(id, Buffer.from("旧副本"));
          db.prepare("INSERT INTO b1_run_evidence(run,id,payload) VALUES(?,?,?)")
            .run(job.runId, randomUUID(), JSON.stringify({ kind: "photo", photoId: id }));
        },
      );
      const own = await get(job.sessionId);
      expect(own.status).toBe(200);
      expect(await own.text()).toBe("旧副本");
      const other = startField(shop, {});
      expect((await get(other.sessionId)).status).toBe(404);
      finishField(other);
      vi.stubEnv("DEMO_MERCHANT_OWNER", "其他经营者");
      expect((await get(job.sessionId)).status).toBe(404);
      vi.stubEnv("DEMO_MERCHANT_OWNER", fieldOwner);
      await deleteHistory(fieldOwner, shop, job.sessionId);
      expect((await get(job.sessionId)).status).toBe(404);
    } finally { close(); }
  },
);
