/** 监控墙按可见机位复用一个同源结果订阅。订阅只分发分析状态，不管理媒体和边缘任务。 */
import { useEffect, useMemo } from "react";
import {
  analysisConfigSchema, analysisSnapshotSchema, type AnalysisConfig, type AnalysisItem, type AnalysisRule,
} from "@/domain/monitor-analytics";

/** 画面叠层与数字统计可分别开关，均不改变持久规则。 */
export interface Layers {
  boxes: boolean;
  regions: boolean;
  counts: boolean;
  heat: "off" | "dwell" | "passages";
}

/** 结果缺失、配置未就绪和有效空场需要分别处理。 */
export interface AnalysisUpdate {
  rule?: AnalysisRule;
  item?: AnalysisItem;
  error?: string;
}

/** 单个播放格的接收端；重连切代由订阅层先清空旧状态。 */
type Listener = (update: AnalysisUpdate) => void;

/** 每次可见机位集合变更使用全新的订阅，交换位置不换订阅。 */
export class AnalysisFeed {
  private listeners = new Map<string, Listener>();
  private config?: AnalysisConfig;
  private error = "";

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
    return this.config?.cameras.find(/** 同一门店内机位唯一。 */ rule => rule.cameraId === id && rule.enabled);
  }

  /** 服务故障和页面隐藏时立即清理。已失效的配置不能再用于下一个连接。 */
  clear(error = ""): void {
    this.config = undefined;
    this.error = error;
    for (const listener of this.listeners.values()) listener({ error });
  }

  /** 首次握手、远端配置更新、保存成功均以权威版本为边界。 */
  configure(config: AnalysisConfig): void {
    if (this.config && config.version < this.config.version) return;
    this.error = "";
    this.config = config;
    for (const [id, listener] of this.listeners) listener({ rule: this.rule(id) });
  }

  /** 只接收当前规则版本、来源及码流的完整快照，遗漏的机位立即撤下动态数据。 */
  publish(items: AnalysisItem[]): void {
    if (!this.config) return;
    for (const [id, listener] of this.listeners) {
      const rule = this.rule(id);
      if (!rule) continue;
      const item = items.find(/** 不同码流与不同修订的结果不能互用。 */ it =>
        it.cameraId === id && it.sourceId === rule.sourceId && it.revision === rule.revision && it.quality === rule.quality);
      listener({ rule, item, error: item ? undefined : "分析暂不可用" });
    }
  }
}

/** 获取当前门店独立的分析地址，沿用监控会话和门店鉴权。 */
export function analyticsPath(shopId: string): string {
  return "/api/merchant/shops/" + encodeURIComponent(shopId) + "/monitor/analytics";
}

/** SSE 由浏览器自动重连。隐藏、锁定、切店、分页和关闭全部图层时释放旧连接。 */
export function useAnalysisFeed(shopId: string, ids: string[]): AnalysisFeed {
  const selected = [...ids].sort().join(",");
  const path = selected ? analyticsPath(shopId) + "/stream?cameraIds=" + selected : "";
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
      stream.addEventListener("config", /** 只接受已校验的本次配置握手。 */ (event: MessageEvent<string>) => {
        if (source !== stream) return;
        try {
          feed.configure(analysisConfigSchema.parse(JSON.parse(event.data)));
        } catch {
          feed.clear("分析配置不可用");
        }
      });
      stream.onmessage = /** 单个坏快照清空本次观测，下一次完整快照可恢复。 */ event => {
        if (source !== stream) return;
        try {
          feed.publish(analysisSnapshotSchema.parse(JSON.parse(event.data)).items);
        } catch {
          feed.publish([]);
        }
      };
      stream.addEventListener("revoked", /** 撤权后停止自动重连。 */ () => {
        if (source !== stream) return;
        document.removeEventListener("visibilitychange", update);
        stop();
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
  }, [feed, path]);
  return feed;
}
