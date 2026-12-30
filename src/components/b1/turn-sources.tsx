/** B1 单轮依据。只展示经业务服务确认的摘要，打开原件时按当前门店、会话和不可变文件编号重新鉴权。 */
import { memo, type ReactElement } from "react";
import { Download, ExternalLink } from "lucide-react";
import type { ChatSource } from "@/domain/b1/chat";
import { mediaEndpoint } from "./turn-media";
import { useTurnPage } from "./turn-page";
import styles from "./chat.module.css";

/** 每个标签只对应已记录的业务动作。 */
const stageLabels = {
  /** 选入本轮，尚未读取。 */
  provided: "仅提供",
  /** 目录检索命中。 */
  searched: "已检索",
  /** 已实际读取。 */
  read: "已读取",
  /** 已确认用于回答。 */
  cited: "已引用",
} satisfies Record<NonNullable<ChatSource["stage"]>, string>;

/** 单店提供原件入口，跨店只展示可见的经营摘要。 */
interface TurnSourcesProps {
  sources: readonly ChatSource[];
  shopId?: string;
  sessionId?: string;
}

/** 在公开分析步骤内展示来源、工作表、统计口径与限制，展开本身不发起文件请求。 */
function SourceList({ sources, shopId, sessionId }: TurnSourcesProps): ReactElement {
  const { rows, pager } = useTurnPage(sources, "本轮依据分页");
  const limited = sources.some(
    /** 提醒经营者检查截断或缺测。 */
    (item: ChatSource): boolean => Boolean(item.truncated || item.limitations?.length ||
      item.imageStatus === "unknown" || item.imageStatus === "failed" || item.imageStatus === "preview"),
  );
  return <section className={styles.sources}>
    <h4>
      <span>资料来源（{sources.length}）</span>
      {limited && <span className={styles.sourceAlert}>部分资料受限</span>}
    </h4>
    {pager}
    <dl>{rows.map(
      /** 每条计算结果单独呈现，文件名和页签相同也不合并结果。 */
      (source: ChatSource): ReactElement => {
        const file = shopId && sessionId && source.fileId
          ? mediaEndpoint(shopId) + "?" + new URLSearchParams({ sessionId, id: source.fileId })
          : undefined;
        const name = source.imageStatus && source.fileName ? source.fileName : source.name;
        const metadata = [
          source.fileName !== name ? source.fileName : undefined,
          source.version && "版本 " + source.version,
          source.sheet && "工作表「" + source.sheet + "」",
        ].filter(Boolean).join(" · ");
        return <div key={source.id}>
          <dt>
            {/* 图片的投递回执单独显示，不能据此断言模型已理解画面。 */}
            {source.stage && (!source.imageStatus || source.stage === "cited" || source.stage === "searched") &&
              <span className={styles.sourceStage} data-stage={source.stage}>
                {stageLabels[source.stage]}
              </span>}
            {name}
          </dt>
          {metadata && <dd className={styles.sourceMeta}>{metadata}</dd>}
          {source.metric && <dd>统计口径 · {source.metric}</dd>}
          {/* 历史预览的摘要可能指向已移除的勾选区，按实际投递状态展示当前可用操作。 */}
          <dd className={styles.sourceSummary} data-image={source.imageStatus}>
            {source.imageStatus === "preview" && source.stage === "provided"
              ? "这张图片仅供预览，未随本问发送。可在原消息点“重新选择图片”，无需重新上传。"
              : source.summary}
          </dd>
          {!!source.details?.length && <dd>
            <ul className={styles.sourceDetails} aria-label="核算明细">{source.details.map(
              /** 逐项保留工具返回的原始计数、分母、单位与分组变化。 */
              (row: string, index: number): ReactElement => <li key={index}>{row}</li>,
            )}</ul>
          </dd>}
          {source.truncated && <dd className={styles.sourceAlert}>内容已截断，仅展示部分数据。</dd>}
          {source.limitations?.map(
            /** 原样显示工具确认的缺口，包括无可用工作表和未能提取正文。 */
            (note: string, index: number): ReactElement =>
              <dd className={styles.sourceAlert} key={index}>{note}</dd>,
          )}
          {source.publicLinks?.map(
            /** 用户主动点击才访问外部站点，不外发广场页面地址。 */
            (item: NonNullable<ChatSource["publicLinks"]>[number]): ReactElement =>
              <dd key={item.index} className={styles.sourceFiles}>
                <a href={item.url} target="_blank" rel="noopener noreferrer">
                  <ExternalLink size={13} aria-hidden/>{item.title} · {new URL(item.url).hostname}
                </a>
              </dd>,
          )}
          {file && <dd className={styles.sourceFiles}>
            <a href={file + "&format=preview"} target="_blank" rel="noreferrer">
              <ExternalLink size={13} aria-hidden/>预览原件
            </a>
            <a href={file + "&format=download"} download>
              <Download size={13} aria-hidden/>下载原件
            </a>
          </dd>}
        </div>;
      },
    )}</dl>
  </section>;
}

/** 仅在来源、当前授权范围或页码改变时更新明细，流式回答不触发整表扫描。 */
export const TurnSources = memo(SourceList);
