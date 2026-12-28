/** B1 经营回答保留 Markdown 排版。文件与报告统一由授权的资料和报告卡打开。 */
"use client";

import type { ReactElement, ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import styles from "./chat.module.css";

/** 只开放工作台锚点、商户页面和普通网页，不从模型正文加载图片或查找附件。 */
const elements: Components = {
  /** 保留图片说明，不请求正文指定的外部资源。 */
  img({ alt }: { alt?: string }): ReactElement {
    return <span>{alt}</span>;
  },
  /** 经营依据留在当前页，未知协议或内部文件路径只呈现文本。 */
  a({ href, children }: { href?: string; children?: ReactNode }): ReactElement {
    if (href === "#b1-data" || href === "#b1-traffic") return <a href={href}>{children}</a>;
    if (href && (/^https?:\/\//i.test(href) || /^\/merchant(?:[/?#]|$)/.test(href))) {
      return <a href={href} target="_blank" rel="noreferrer">{children}</a>;
    }
    return <span>{children}</span>;
  },
};

/** 明确双波浪线才是删除线，避免改变日期、时段及数值区间。 */
export function Answer({ text }: { text: string }): ReactElement {
  return <div className={styles.markdown}>
    <Markdown remarkPlugins={[[remarkGfm, { singleTilde: false }]]} components={elements}>{text}</Markdown>
  </div>;
}
