// @vitest-environment node
/** 门店定位覆盖真实工作台请求，只有非门店地址才应发起独立的地图查询。 */
import { expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { requireOwnedShop, saveShop, withShopDb } from "@/server/shops/store";
import { fieldShop, fieldOwner } from "@/test/run-field";
import { mapForShop, mapLocation } from "./field-investigation";
import { investigateMap } from "./map-investigation";

it("门店地址和店名复用经营者标注的位置，其他地标按自己的地址查找",
  /** 使用独立店铺和本地模拟的地址查询，核实服务实际收到的查询数量。 */
  async (): Promise<void> => {
    const { shop, close } = fieldShop();
    try {
      const config = requireOwnedShop(fieldOwner, shop);
      config.merchant.address = "示例区某路门面";
      saveShop(fieldOwner, shop, config);
      vi.stubEnv("B1_AMAP_WEB_KEY", "fixture");
      const geocode = vi.fn(
        /** 仅返回其他地标的独立坐标，不接触外部服务。 */
        async (): Promise<Response> => Response.json({ status: "1", geocodes: [{ level: "兴趣点", location: "120.3,30.3" }] }),
      );
      vi.stubGlobal("fetch", geocode);
      const location = withShopDb(
        /** 本次经营者指定的入口优先于注册地。 */
        (db: DatabaseSync): ReturnType<typeof mapLocation> =>
          mapLocation(db, fieldOwner, shop, { label: "测试入口", latitude: 30.1, longitude: 120.1 }),
      );
      for (const address of [undefined, config.merchant.address, config.merchant.name, "测试入口"]) {
        expect((await investigateMap(mapForShop({ address }, location))).center?.name).toBe("测试入口");
      }
      expect(geocode).not.toHaveBeenCalled();
      expect((await investigateMap(mapForShop({ address: "其他地标" }, location))).center?.lng).toBe(120.3);
      expect(geocode).toHaveBeenCalledTimes(1);
    } finally { close(); }
  },
);
