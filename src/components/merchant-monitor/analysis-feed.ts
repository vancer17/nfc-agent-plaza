/** 监控墙按可见机位复用一个同源结果订阅。订阅只分发分析状态，不管理媒体和边缘任务。 */
import { useEffect, useMemo } from "react";
import { splitWallKey } from "@/domain/monitor";
import {
  analysisConfigSchema, analysisSnapshotSchema, type AnalysisConfig, type AnalysisItem, type AnalysisRule, type AnalysisSummary,
} from "@/domain/monitor-analytics";

/** 监控墙常驻框、区域和人数。热力切换只影响该浏览器的绘制。 */
export interface Layers {
  boxes: boolean;
  regions: boolean;
  counts: boolean;
  heat: "off" | "dwell" | "passages" | "daily";
}

/** 结果缺失、配置未就绪和有效空场需要分别处理。 */
export interface AnalysisUpdate {
  rule?: AnalysisRule;
  item?: AnalysisItem;
  error?: string;
}

/** 单个播放格的接收端；重连切代由订阅层先清空旧状态。 */
type Listener = (update: AnalysisUpdate) => void;

/** 序号映射仅在当前画面观测内有效。 */
export interface PresentedTraffic {
  rule: AnalysisRule;
  summary: AnalysisSummary;
  recent: boolean;
  numbers?: ReadonlyMap<number, number>;
}

/** 每次可见机位集合变更使用全新的订阅，交换位置不换订阅。 */
export class AnalysisFeed {
  private listeners = new Map<string, Listener>();
  private displayed = new Map<string, PresentedTraffic>();
  private viewers = new Map<string, () => void>();
  private configs = new Map<string, AnalysisConfig>();
  private error = "";

  /** 详情只观察播放器已经呈现的统计，不缓存视频、轨迹和热力，也不另开结果通道。 */
  present(id: string, rule?: AnalysisRule, summary?: AnalysisSummary, recent = false, numbers?: PresentedTraffic["numbers"]): void {
    const previous = this.displayed.get(id);
    if (rule && summary) {
      if (previous?.rule === rule && previous.summary === summary && previous.recent === recent && previous.numbers === numbers) return;
      this.displayed.set(id, { rule, summary, recent, numbers });
    } else if (!this.displayed.delete(id)) return;
    this.viewers.get(id)?.();
  }

  /** 同一墙同时只打开一个详情面板。 */
  watch(id: string, changed: () => void): () => void {
    this.viewers.set(id, changed);
    return () => { if (this.viewers.get(id) === changed) this.viewers.delete(id); };
  }

  presented(id: string) {
    return this.displayed.get(id);
  }

  /** 仅在播放格存活期间接收新观测，新播放器不复用旧播放器的框。 */
  subscribe(id: string, listener: Listener): () => void {
    this.listeners.set(id, listener);
    listener({ rule: this.rule(id), error: this.error });
    return /** 旧清理回调不能移除同机位已重建的接收端。 */ () => {
      if (this.listeners.get(id) === listener) this.listeners.delete(id);
    };
  }

  /** 排除未授权和停用的规则。 */
  private rule(id: string): AnalysisRule | undefined {
    const target = id.includes(":") ? splitWallKey(id) : { shopId: "", id };
    return this.configs.get(target.shopId)?.cameras.find(rule => rule.cameraId === target.id && rule.enabled);
  }

  /** 服务故障和页面隐藏时立即清理。已失效的配置不能再用于下一个连接。 */
  clear(error = "", shop = ""): void {
    if (shop) {
      this.configs.delete(shop);
      for (const [id, listener] of this.listeners) if (id.startsWith(shop + ":")) listener({ error });
      return;
    }
    this.configs.clear();
    this.error = error;
    for (const listener of this.listeners.values()) listener({ error });
  }

  /** 首次握手、远端配置更新、保存成功均以权威版本为边界。 */
  configure(config: AnalysisConfig, shop = ""): void {
    if (config.version < (this.configs.get(shop)?.version ?? -1)) return;
    this.error = "";
    this.configs.set(shop, config);
    for (const [id, listener] of this.listeners) {
      if (!shop || id.startsWith(shop + ":")) listener({ rule: this.rule(id) });
    }
  }

  /** 只接收当前规则版本、来源及码流的完整快照，遗漏的机位立即撤下动态数据。 */
  publish(items: AnalysisItem[], shop = ""): void {
    if (!this.configs.has(shop)) return;
    for (const [id, listener] of this.listeners) {
      if (shop && !id.startsWith(shop + ":")) continue;
      const rule = this.rule(id);
      if (!rule) continue;
      const item = items.find(/** 不同码流与不同修订的结果不能互用。 */ it =>
        it.cameraId === rule.cameraId && it.sourceId === rule.sourceId && it.revision === rule.revision && it.quality === rule.quality);
      listener({ rule, item, error: item ? undefined : "分析暂不可用" });
    }
  }
}

/** 获取当前门店独立的分析地址，沿用经营会话和门店鉴权。 */
export function analyticsPath(shopId?: string): string {
  if (shopId === undefined) return "/api/merchant/monitor/analytics";
  return "/api/merchant/shops/" + encodeURIComponent(shopId) + "/monitor/analytics";
}

/** SSE 由浏览器自动重连。隐藏、锁定、切店和可见机位变化时释放旧连接。 */
export function useAnalysisFeed(shopId: string | undefined, ids: string[], onLocked?: (status: number) => void): AnalysisFeed {
  const selected = [...ids].sort().join(",");
  const path = selected ? analyticsPath(shopId) + "/stream?cameraIds=" + selected + "&states=1&occupancy=1&indicators=1" : "";
  const feed = useMemo(/** 每个订阅拥有独立的接收者列表。 */ () => new AnalysisFeed(), []);
  useEffect(/** 结果异常只撤销叠层，不改变播放连接。 */ () => {
    if (!path) return;
    if (typeof EventSource === "undefined") {
      feed.clear("浏览器无法订阅客流");
      return;
    }
    let source: EventSource | undefined;
    /** 撤权或停止显示时关闭本代结果通道。 */
    function stop(): void {
      source?.close();
      source = undefined;
      feed.clear();
    }
    /** 重新进入前台时只读取服务端最新快照。 */
    function update(): void {
      stop();
      if (document.hidden) return;
      let stream: EventSource;
      try {
        stream = new EventSource(path);
      } catch {
        feed.clear("分析连接不可用");
        return;
      }
      source = stream;
      // 对单店保持原协议。多店严格按门店解包，配置版本或单个坏快照不能影响邻店。
      const stores = new Set(selected.split(",").map(key => splitWallKey(key).shopId));
      function receive(event: MessageEvent<string>, kind: "config" | "snapshot" | "unavailable") {
        if (source !== stream) return;
        let shop = "";
        try {
          let payload = JSON.parse(event.data);
          if (shopId === undefined) {
            if (typeof payload?.shopId !== "string" || !stores.has(payload.shopId)) return;
            shop = payload.shopId;
            payload = payload.payload;
          }
          if (kind === "unavailable") feed.clear("分析暂不可用", shop);
          else if (kind === "config") feed.configure(analysisConfigSchema.parse(payload), shop);
          else feed.publish(analysisSnapshotSchema.parse(payload).items, shop);
        } catch {
          if (kind === "config") feed.clear("分析配置不可用", shop);
          else feed.publish([], shop);
        }
      }
      stream.addEventListener("config", event => receive(event, "config"));
      stream.addEventListener("unavailable", event => receive(event, "unavailable"));
      stream.onmessage = event => receive(event, "snapshot");
      stream.addEventListener("revoked", /** 撤权后停止自动重连。 */ event => {
        if (source !== stream) return;
        document.removeEventListener("visibilitychange", update);
        stop();
        let status: number;
        try { status = JSON.parse(event.data).status; } catch { return; }
        if ([401, 403, 404].includes(status)) onLocked?.(status);
      });
      stream.onerror = /** 暂时断开时立即清理，重连后等待新的配置握手。 */ () => {
        if (source === stream) feed.clear("分析连接中断");
      };
    }
    update();
    document.addEventListener("visibilitychange", update);
    return /** 移除页面事件和本机位集合的所有订阅。 */ () => {
      document.removeEventListener("visibilitychange", update);
      stop();
    };
  }, [feed, path, selected, shopId, onLocked]);
  return feed;
}
