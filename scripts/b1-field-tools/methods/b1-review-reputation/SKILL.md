---
name: b1-review-reputation
description: 经营者询问评价、口碑、好差评、投诉或评价主题时，用导入原文做可核对的主题和数量分析。
---

# 核对顾客评价

从对话取得实际上传路径，使用可用的文件与计算工具读 CSV，检查列名、门店、样本来源、日期覆盖和正文数量。若只有星级，只做评分分布。若只有 POI 汇总评分，告知可见字段；需要原文时允许店主从「添加资料 → 导入顾客评价」提交或跳过。店内反馈、草稿、平台评价和商家导入文件分别注明来源。

按问题选主题，阅读相关评价，一条评价内好坏意见分别编码。同一来源、同一主题按不同评价引用计数。使用计算工具验证分母、逐主题去重数、正负或混合样本。日期缺失的样本只纳入适用的统计。支持多标签时说明各主题计数可以重叠。每个主题引用来自文件的逐字短句，并在句后标出原样的评价引用，如 R0001（实际以文件为准）；引用、分母和计数须可从依据面板重查。引文中涉及姓名或联系方式时选择不含这些信息的连续片段。单条样本使用个案措辞。

用中文告诉经营者样本覆盖、最常见的主题、证据与一项能落实的改进。评价文件仅含样本；店内访问及会员卡数无法计算平台口碑或客户流失。只按当前问题输出，跳过其他渠道动作。

## 上游采用的方法节选

## Step 2 — Extract themes with the customer's own words

Group the evidence into three to five recurring themes. Each theme carries a one-line label, a signal count, and two or three verbatim quotes tagged to their source.

Quote verbatim, always. Paraphrase is where this report loses its credibility — the owner needs to see what the customer actually wrote, not a summary of the mood. "Ordered two weeks ago and still nothing" lands. "Customers expressed shipping concerns" does not.

Rank by signal count, not by how loud any single complaint was.
1. **Header** — the date range and the rating picture: current average, direction of travel, review count. Only numbers actually pulled.
2. **Sources pulled** — every source with its signal count, and every source that failed, named.
3. **Themes** — labelled, counted, each with verbatim quotes and their tags.

方法来源：https://github.com/anthropics/knowledge-work-plugins/blob/dd766e19e97d2aec04c83df34fbde08760e13171/small-business/skills/review-reputation/SKILL.md 。本版将取数范围适配为 B1 门店自有数据、地图回执及店主导入文件。
