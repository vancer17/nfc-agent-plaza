// @vitest-environment node
/** B1 本机客流契约回归。使用私有 Unix 套接字与临时经营库验证同窗对照、错窗拒收和撤权清空。 */
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { diagnosisWindows } from "@/domain/b1/evidence";
import { createShop } from "@/server/shops/store";
import { prepareHostShop } from "./host-datasource";
import { readTraffic } from "./host-traffic";
import { refreshShopSnapshot } from "./host-snapshot";

const asOf = "2026-01-04T16:05:01.300Z";
const windows = diagnosisWindows("week", new Date(asOf));
const start = 1767542400;
const end = start + 301;
const owner = "example-owner";
const door = {
  period: "current", key: "main", kind: "door", version: "p1.1.0123456789abcdef", start, end: start + 300,
  revisions: [301], valid_seconds: 240.5, person_seconds: null, average: null, peak: null, histogram: null,
  estimated_seconds: null, in: 3, out: 1, uncertain: 2, enter: null, left: null, right: null, both: null,
  visible_count: null, visible_seconds: null, dwell_count: null, dwell_seconds: null, p50_upper: null, p90_upper: null,
};

it("按北京时间周一与毫秒截止时点配对，按次读源，撤权后不沿用旧客流",
  /** 提交真实单店事务，核验不同类型数据分表且只读取本轮授权窗口。 */
  async (): Promise<void> => {
    const root = mkdtempSync(join(tmpdir(), "b1-traffic-"));
    const path = join(root, "history.sock");
    const target = join(root, "target.sqlite");
    const source = join(root, "shops.sqlite");
    vi.stubEnv("SHOP_DATA_DIR", root);
    const shop = createShop(owner, { name: "本店", category: "restaurant" });
    const id = shop.merchant.id;
    vi.stubEnv("B1_HOST_DATA_FILE", target);
    vi.stubEnv("B1_HOST_SHOP_ID", id);
    vi.stubEnv("B1_HOST_DATASOURCE_ID", "demo");
    vi.stubEnv("B1_TRAFFIC_SOCKET", path);
    vi.stubEnv("B1_TRAFFIC_DOORS", "main");
    const requests: string[] = [];
    const listener = createServer(
      /** 按序交付固定的协议样本及一次拒绝响应，记录本轮请求。 */
      (peer: Socket): void => {
        peer.once("data",
          /** 只在工作台发起请求后返回一条测试消息。 */
          (request: Buffer): void => {
            requests.push(request.toString("utf8"));
            const reply = requests.length === 1 ? { shop: id, start, end, rows: [door] } : { error: "source_invalid" };
            peer.end(JSON.stringify(reply) + "\n");
          });
      });
    const db = new DatabaseSync(source);
    const result = new DatabaseSync(target);
    try {
      const comparison = [windows.previous.start, windows.previous.end, windows.current.start, windows.current.end].join("/");
      db.exec("CREATE TABLE store_visits(shop TEXT, opened TEXT, point TEXT); CREATE TABLE b1_inputs(shop TEXT,kind TEXT,window TEXT,payload TEXT)");
      const insert = db.prepare("INSERT INTO store_visits VALUES (?,?,'门口')");
      insert.run(id, "2026-01-05T00:00:00+08:00");
      insert.run(id, "2026-01-04T16:05:01.299Z");
      insert.run(id, asOf);
      insert.run("other", "2026-01-04T16:05:01.298Z");
      db.prepare("INSERT INTO b1_inputs VALUES (?,'staffing',?,?)").run(id, comparison,
        JSON.stringify({ scope: "全店", previous: [5, 1], current: [9, 2], estimated: false }));
      listener.listen(path);
      await once(listener, "listening");
      chmodSync(path, 0o600);
      const signal = AbortSignal.timeout(5000);
      await prepareHostShop(shop, owner, "week", asOf, signal);
      expect(requests).toHaveLength(1);
      expect(JSON.parse(requests[0])).toEqual({ op: "diagnosis", shop: id, owner, start, end, doors: ["main"] });
      expect(result.prepare(`SELECT entry_visits,amount,entries,exits,uncertain,valid_seconds,bucket_revisions_json
        FROM traffic_activity JOIN comparison_activity USING (comparison_window,period)
        JOIN merchant_measures USING (comparison_window,period) WHERE measure='已完成订单'`).all()).toEqual([
        { entry_visits: 2, amount: 9, entries: 3, exits: 1, uncertain: 2, valid_seconds: 240.5, bucket_revisions_json: "[301]" },
      ]);
      await prepareHostShop(shop, owner, "week", asOf, signal);
      expect(requests).toHaveLength(2);
      expect(result.prepare("SELECT * FROM traffic_activity").all()).toEqual([]);
      expect(result.prepare("SELECT available FROM coverage WHERE source_name='traffic_activity'").get()?.available).toBe(0);
      const invalid = { owner: "other", shop: id, windows, rows: [] };
      expect(
        /** 模拟查询与写快照之间的归属变化，验证经营库内的二次核查。 */
        (): void => refreshShopSnapshot(source, target, id, invalid)
      ).toThrow("没有对应的门店");
    } finally {
      listener.close();
      result.close();
      db.close();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

it("拒绝错店、重复、半桶、伪造零值及未指定主门线的聚合",
  /** 通过本机字节流喂入异常投影，不得将任意一条写成观测值。 */
  async (): Promise<void> => {
    const root = mkdtempSync(join(tmpdir(), "b1-contract-"));
    const path = join(root, "history.sock");
    const scope = { owner, shop: "shop", windows };
    const packet = { shop: scope.shop, start, end, rows: [door] };
    const replies = [
      { ...packet, shop: "elsewhere" }, { ...packet, rows: [door, door] },
      { ...packet, rows: [{ ...door, end }] }, { ...packet, rows: [{ ...door, valid_seconds: 0, in: 0 }] },
      { ...packet, rows: [{ ...door, key: "secondary" }] }, { ...packet, rows: [{ ...door, revisions: [0] }] },
      { ...packet, rows: [{ ...door, definition: "occupancy.center.v1" }] },
    ];
    const listener = createServer(
      /** 对实际套接字连接按序发送各类越界响应。 */
      (peer: Socket): void => {
        peer.once("data",
          /** 每个请求只交付单条消息。 */
          (): void => { peer.end(JSON.stringify(replies.shift()) + "\n"); });
      });
    try {
      listener.listen(path);
      await once(listener, "listening");
      chmodSync(path, 0o600);
      const remaining = replies.length;
      for (let i = 0; i < remaining; i++) {
        const snapshot = await readTraffic(scope, path, "main", AbortSignal.timeout(1000));
        expect(snapshot.rows).toBeNull();
      }
      expect(replies).toHaveLength(0);
    } finally {
      listener.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

it("只有同期整桶、同一标定且完整观测的门线能参与比较",
  /** 实际套接字逐次交付完整、换版及缺测窗口，避免清理旁路时削弱正式可比性校验。 */
  async (): Promise<void> => {
    const root = mkdtempSync(join(tmpdir(), "b1-comparison-"));
    const path = join(root, "history.sock");
    const scope = { owner, shop: "shop", windows };
    const current = { ...door, valid_seconds: 300 };
    const previous = { ...current, period: "previous", start: start - 7 * 86400, end: start + 300 - 7 * 86400 };
    const replies = [
      [current, previous],
      [current, { ...previous, version: "p1.2.0123456789abcdef" }],
      [current, { ...previous, valid_seconds: 290 }],
      [current],
    ];
    const listener = createServer(
      /** 每次请求返回独立一组候选窗口，不保留上一轮的有效状态。 */
      (peer: Socket): void => {
        peer.once("data", /** 仅响应本轮已授权的读取。 */ (): void => {
          peer.end(JSON.stringify({ shop: scope.shop, start, end, rows: replies.shift() }) + "\n");
        });
      });
    try {
      listener.listen(path);
      await once(listener, "listening");
      chmodSync(path, 0o600);
      for (const expected of [true, false, false, false]) {
        const snapshot = await readTraffic(scope, path, "main", AbortSignal.timeout(1000));
        expect(snapshot.rows?.length).toBeGreaterThan(0);
        expect(snapshot.rows?.every(/** 同一对照组的两期采用一致可比性。 */ (row): boolean => row.comparable === expected)).toBe(true);
      }
      expect(replies).toHaveLength(0);
    } finally {
      listener.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
