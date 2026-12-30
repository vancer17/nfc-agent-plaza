/** B1 回答下方的按需入口。只展示已引用的网页和可回看的现场记录，原件与成果由各自的消息呈现。 */
import { useContext, type ReactElement } from "react";
import { ExternalLink, MapPinned } from "lucide-react";
import type { HistoryExchange } from "@/domain/b1/history";
import { SpaceContext } from "./space-context";
import styles from "./chat.module.css";

/** 已完成轮次的引用。没有单店会话权限时，不提供现场记录入口。 */
interface TurnReferencesProps {
  turn: HistoryExchange;
  shopId?: string;
  sessionId?: string;
}

/** 按服务端确认的引用网址去重，检索命中和浏览过的网页不等于已引用。 */
export function TurnReferences({ turn, shopId, sessionId }: TurnReferencesProps): ReactElement | null {
  const space = useContext(SpaceContext);
  const links = new Map<string, string>();
  for (const source of turn.sources ?? []) {
    if (source.stage !== "cited") continue;
    for (const link of source.publicLinks ?? []) links.set(link.url, link.title);
  }
  const evidence = turn.fieldEvidence;
  const field = shopId && space && sessionId && evidence?.length ? <button type="button" onClick={
    /** 通过已有的资料空间按需回看本轮地图、现场图片或评价样本。 */
    (): void => space.open({ mode: "sources", sessionId, fieldEvidence: evidence })
  }><MapPinned size={14} aria-hidden/>查看现场依据</button> : null;
  if (!field && !links.size) return null;
  return <div className={styles.references}>
    {field}
    {Array.from(links,
      /** 仅在用户点击时访问已确认的网页，不预加载站点图标。 */
      ([url, title]: [string, string]): ReactElement =>
        <a key={url} href={url} target="_blank" rel="noreferrer" title={title}>
          <ExternalLink size={13} aria-hidden/><span>{title}</span>
        </a>,
    )}
  </div>;
}
