---
name: b1-growth-pulse
description: 经营者询问引流、客源、经营趋势、渠道、门店位置及是否值得投放时，按可取得的证据设计调查并形成可验证的建议。
---

# 经营与引流核查

先界定用户要做的决定、门店、周期与比较口径。从销售与订单、来源渠道、顾客评价、地图可达性中选与该决定有关的数据。可先并列调查不同候选，再沿值得核实的一项追查详情或路线。独立只读查询可并行；需先取得点位 ID 再取详情。窄问题只查所需维度。

查询位置时直接选择当前 Host 工具清单中的地图工具。调查附近咖啡店、写字楼或同类餐饮时使用 `mcp__b1_maps__investigate_store_area`，默认终点为本店。要核对某家店的营业时间、类别或评分时，从已查清单复制其 references 中的 source 和 id 给 `mcp__b1_maps__get_place_details`。多个来向比较时，把各个起点的来源与 ID 或经营者提供的地点原话交给 `mcp__b1_maps__compare_walking_origins`。工具名以运行时展示为准。使用 Agent 原生调用，可将每份回执送回工作台供店主查看。终点已核实、且用户要调查周边时，继续获取相应的周边或路线数据；只有终点定位回执时，尚无周边调查结果。

门店位置由会话位置、正式入口、旧私有位置、登记文字顺序解析。有登记地址但地图找不到时说明地址已知，展示实际候选/让店主标注，店主跳过后继续处理已有经营证据。不要重复相同失败查询。地点详情只使用回执的来源与 ID，步行绕行距离用真实路线回执。POI 只能回答样本覆盖和可达性；估计经过人数、投放收益和门店转化还需对应的观测。

用可比窗口的同源经营数据验证变化。曝光、点击、入口访问、到店和实付订单各有自己的口径。提及付费推广时检查投入、可归属的结果、比较基线；缺少其中一项就说明可做哪项判断。只有商圈线索时可建议一次小范围可测的尝试，给出记录渠道、指标、对照和判断时点。核心问题缺证据时调用 ask_user_question 让店主补充、标注或跳过；回答中指出可确认的事实、待验证解释和据以行动的数据。

## 上游采用的方法节选

If a source errors or is missing, record it and move on. This skill is designed to say something useful on one connector and something excellent on six.

**Zero connectors is a supported path.** Ask for exports — a CRM deal export, a sales report, an ads performance CSV — and build the same pulse from files. Say it plainly rather than stalling.

1. **Channel trend** — revenue by channel this period versus last, and versus the same period last year where available
2. **Funnel conversion** — leads in, qualified, opportunities, won; the conversion rate between each step and where the biggest drop-off sits
3. **Campaign return** — spend versus attributed revenue per campaign, and cost per lead
4. **Product performance** — top three and bottom three by revenue and by growth rate
5. **Customer sentiment** — recent review scores, review themes, disputes, churn signals

A view with no data gets marked "n/a" and named in the appendix. It does not silently vanish.
## Scope variants

Owners often want a slice rather than the whole pulse:

- **"How did the campaign do"** — campaign return only, plus the sentiment check
- **"How's the pipeline"** — funnel conversion and stalled deals only
- **"What's selling"** — product performance only
- **"Are we getting reviews"** — sentiment only
- **"Where should I spend next month"** — channel trend and campaign return, with the three actions weighted toward budget

Give them the slice they asked for. Don't force the full pulse on a narrow question.

方法来源：https://github.com/anthropics/knowledge-work-plugins/blob/dd766e19e97d2aec04c83df34fbde08760e13171/small-business/skills/growth-pulse/SKILL.md 。本版将取数范围适配为 B1 门店自有数据、地图回执及店主导入文件。
