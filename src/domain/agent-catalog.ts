/**
 * AI 超市 Agent 目录域。
 *
 * 定义 Agent 广场中可展示、搜索和筛选的权威元数据。状态、数据锚和入口
 * 必须来自真实实现，不能为视觉效果虚构协议或认证信息。
 */
import { z } from "zod";
import { SHOP_APPLICATIONS } from "@/domain/shops";

/** A1 在广场与工作台共用的场景入口。 */
export const A1_EXPERIENCE_HREF = SHOP_APPLICATIONS.a1.workspace;

/** Agent 的业务分类。 */
export const AGENT_CATEGORY = {
  /** 顾客侧体验采集与表达。 */
  EXPERIENCE: "experience",
  /** 商家经营诊断与反馈处理。 */
  DIAGNOSIS: "diagnosis",
  /** 视频、文案与工作台内容生产。 */
  CONTENT: "content",
  /** 会员、任务和增长运营。 */
  GROWTH: "growth",
} as const;

/** Agent 分类对应的中文名称。 */
export const AGENT_CATEGORY_LABEL = {
  /** 顾客体验分类。 */
  [AGENT_CATEGORY.EXPERIENCE]: "到店服务",
  /** 经营诊断分类。 */
  [AGENT_CATEGORY.DIAGNOSIS]: "经营诊断",
  /** 内容生产分类。 */
  [AGENT_CATEGORY.CONTENT]: "内容生产",
  /** 会员增长分类。 */
  [AGENT_CATEGORY.GROWTH]: "会员增长",
} as const;

/** Agent 当前可运行状态。 */
export const AGENT_STATUS = {
  /** 当前 Demo 可以直接进入并运行。 */
  AVAILABLE: "available",
  /** 功能尚在规划中，不能伪造运行入口。 */
  PLANNED: "planned",
} as const;

/** Agent 状态对应的中文名称。 */
export const AGENT_STATUS_LABEL = {
  /** 可直接使用。 */
  [AGENT_STATUS.AVAILABLE]: "可用",
  /** 后续接入。 */
  [AGENT_STATUS.PLANNED]: "规划中",
} as const;

/** Agent 使用的结构化数据锚。 */
export const AGENT_DATA_ANCHOR = {
  /** NFC 卡片及物理点位。 */
  NFC_TAP: "nfc_tap",
  /** 顾客主动选择的评分。 */
  SCORE: "score",
  /** 顾客主动选择的体验标签。 */
  TAG: "tag",
  /** 仅商家可见的反馈。 */
  FEEDBACK: "feedback",
  /** 匿名会员标签。 */
  MEMBER_TAG: "member_tag",
  /** 商户批准的素材与项目目录。 */
  CONTENT_ASSET: "content_asset",
  /** 商户经营指标。 */
  OPERATING_METRIC: "operating_metric",
} as const;

/** 数据锚对应的中文名称。 */
export const AGENT_DATA_ANCHOR_LABEL = {
  /** NFC 触碰。 */
  [AGENT_DATA_ANCHOR.NFC_TAP]: "NFC 点位",
  /** 顾客评分。 */
  [AGENT_DATA_ANCHOR.SCORE]: "顾客评分",
  /** 顾客标签。 */
  [AGENT_DATA_ANCHOR.TAG]: "评价事实",
  /** 内部反馈。 */
  [AGENT_DATA_ANCHOR.FEEDBACK]: "内部反馈",
  /** 会员标签。 */
  [AGENT_DATA_ANCHOR.MEMBER_TAG]: "会员标签",
  /** 商户素材。 */
  [AGENT_DATA_ANCHOR.CONTENT_ASSET]: "商户素材",
  /** 经营指标。 */
  [AGENT_DATA_ANCHOR.OPERATING_METRIC]: "经营指标",
} as const;

/** Agent 卡片可使用的图标标识。 */
export const AGENT_ICON_KEY = {
  /** 对话与体验表达。 */
  MESSAGE: "message",
  /** 视频与内容。 */
  VIDEO: "video",
  /** 会员与入会。 */
  MEMBER: "member",
  /** 任务与选择。 */
  TASK: "task",
  /** 虚拟店长与语音接待。 */
  MANAGER: "manager",
  /** 诊断与分析。 */
  DIAGNOSIS: "diagnosis",
  /** 回复与口碑。 */
  REPLY: "reply",
  /** 批量视频。 */
  BATCH_VIDEO: "batch_video",
  /** 工作台。 */
  WORKSPACE: "workspace",
  /** 门店应用搭建。 */
  FACTORY: "factory",
} as const;

/** Agent Manifest 的运行时 Schema。 */
export const AgentManifestSchema = z.object({
  /** Agent 稳定标识。 */
  id: z.string().min(1),
  /** URL 与 React key 使用的短标识。 */
  slug: z.string().min(1),
  /** Agent 展示名称。 */
  name: z.string().min(1),
  /** 搜索和卡片顶部使用的一句话价值。 */
  summary: z.string().min(1),
  /** Agent 的完整业务说明。 */
  description: z.string().min(1),
  /** Agent 业务分类。 */
  category: z.enum(AGENT_CATEGORY),
  /** 当前运行状态。 */
  status: z.enum(AGENT_STATUS),
  /** 当前产品版本。 */
  version: z.string().min(1),
  /** 真实存在的数据锚。 */
  dataAnchors: z.array(z.enum(AGENT_DATA_ANCHOR)).min(1),
  /** 当前能力标签。 */
  capabilities: z.array(z.string().min(1)).min(1),
  /** 固定的合规或功能边界。 */
  policyNotes: z.array(z.string().min(1)).min(1),
  /** 卡片图标键。 */
  iconKey: z.enum(AGENT_ICON_KEY),
  /** 可用 Agent 的业务入口。 */
  entryHref: z.string().startsWith("/").optional(),
  /** 当前版本实际可体验的场景关键词。 */
  scenarioTerms: z.array(z.string().min(1)).optional(),
  /** 卡片主按钮文字。 */
  ctaLabel: z.string().min(1),
  /** 规划中 Agent 的不可用原因。 */
  disabledReason: z.string().min(1).optional(),
});

/** Agent 元数据类型。 */
export type AgentManifest = z.infer<typeof AgentManifestSchema>;

/** AI 超市当前 Agent 的权威清单。 */
export const AGENT_CATALOG: AgentManifest[] = z
  .array(AgentManifestSchema)
  .parse([
    {
      id: "a1",
      slug: "experience-assistant",
      name: "A1 到店评价",
      summary: "收集到店反馈，连接门店评价平台",
      description:
        "顾客可以整理并确认给门店的反馈，也能直接打开已绑定的评价平台，自主填写评价。",
      category: AGENT_CATEGORY.EXPERIENCE,
      status: AGENT_STATUS.AVAILABLE,
      version: "v0.1",
      dataAnchors: [
        AGENT_DATA_ANCHOR.NFC_TAP,
        AGENT_DATA_ANCHOR.SCORE,
        AGENT_DATA_ANCHOR.TAG,
        AGENT_DATA_ANCHOR.FEEDBACK,
      ],
      capabilities: ["体验标签", "反馈整理", "平台直链"],
      policyNotes: ["不调用平台发布 API", "只使用顾客主动选择"],
      iconKey: AGENT_ICON_KEY.MESSAGE,
      entryHref: A1_EXPERIENCE_HREF,
      ctaLabel: "打开应用",
    },
    {
      id: "a2",
      slug: "tap-video",
      name: "A2 碰卡出片",
      summary: "选个方向、写下想法或让 AI 自由创作到店短片",
      description:
        "无需照片即可出片，也可以添加参考图。支持先编辑分镜或直接生成，成片可下载、继续剪辑和保存个人母版。",
      category: AGENT_CATEGORY.CONTENT,
      status: AGENT_STATUS.AVAILABLE,
      version: "v0.1",
      dataAnchors: [AGENT_DATA_ANCHOR.NFC_TAP, AGENT_DATA_ANCHOR.CONTENT_ASSET],
      capabilities: ["AI 编剧", "文生视频", "参考图出片", "可选剪辑"],
      policyNotes: ["顾客素材归本人管理", "可先确认分镜"],
      iconKey: AGENT_ICON_KEY.VIDEO,
      entryHref: SHOP_APPLICATIONS.a2.workspace,
      ctaLabel: "打开应用",
    },
    {
      id: "a3",
      slug: "tap-member",
      name: "A3 碰入会",
      summary: "回答两道题，保存本店匿名会员卡和到店偏好",
      description:
        "顾客在本店不同点位可查看同一张卡、修改偏好。经营者可核对每张新卡的来源和入会时的答案。",
      category: AGENT_CATEGORY.GROWTH,
      status: AGENT_STATUS.AVAILABLE,
      version: "v0.1",
      dataAnchors: [AGENT_DATA_ANCHOR.NFC_TAP, AGENT_DATA_ANCHOR.MEMBER_TAG],
      capabilities: ["规则状态机", "匿名标签"],
      policyNotes: ["不采集身份信息", "不调用 LLM"],
      iconKey: AGENT_ICON_KEY.MEMBER,
      entryHref: SHOP_APPLICATIONS.a3.workspace,
      ctaLabel: "打开应用",
    },
    {
      id: "a4",
      slug: "tap-task",
      name: "A4 互动任务",
      summary: "用十秒选择任务采集顾客偏好信号",
      description:
        "通过推荐菜、服务偏好等轻量选择形成任务完成率和选择分布数据。",
      category: AGENT_CATEGORY.GROWTH,
      status: AGENT_STATUS.PLANNED,
      version: "v0.1",
      dataAnchors: [AGENT_DATA_ANCHOR.NFC_TAP, AGENT_DATA_ANCHOR.TAG],
      capabilities: ["轻量任务", "选择分布"],
      policyNotes: ["奖励不与指定好评绑定"],
      iconKey: AGENT_ICON_KEY.TASK,
      ctaLabel: "后续接入",
      disabledReason: "任务题库与回传链路尚未接入。",
    },
    {
      id: "a5",
      slug: "tap-manager",
      name: "A5 碰卡 AI 店长",
      summary: "让虚拟店长小禾接待顾客、解答咨询、推荐项目",
      description: "经营者确认门店公开资料后，顾客碰卡即可通过语音或文字咨询小禾，按需整理本次意向。",
      category: AGENT_CATEGORY.EXPERIENCE,
      status: AGENT_STATUS.AVAILABLE,
      version: "v0.1",
      dataAnchors: [AGENT_DATA_ANCHOR.NFC_TAP, AGENT_DATA_ANCHOR.CONTENT_ASSET],
      capabilities: ["语音接待", "门店问答", "项目对比", "意向整理"],
      policyNotes: ["只采用本店公开资料", "不代客下单或预约"],
      iconKey: AGENT_ICON_KEY.MANAGER,
      entryHref: SHOP_APPLICATIONS.a5.workspace,
      ctaLabel: "打开应用",
    },
    {
      id: "b1",
      slug: "operation-diagnosis",
      name: "B1 经营诊断",
      summary: "核对门店经营变化，补充排班和收支数据后深入分析",
      description:
        "从自有门店的点位、反馈与入会记录中选择关注项；结合经营者补充的工时、订单与收付数据，形成可回查的诊断。",
      category: AGENT_CATEGORY.DIAGNOSIS,
      status: AGENT_STATUS.AVAILABLE,
      version: "v0.1",
      dataAnchors: [
        AGENT_DATA_ANCHOR.OPERATING_METRIC,
        AGENT_DATA_ANCHOR.FEEDBACK,
      ],
      capabilities: ["指标对照", "主动追问", "行动建议"],
      policyNotes: ["不得引用输入外数字", "建议必须可追溯"],
      iconKey: AGENT_ICON_KEY.DIAGNOSIS,
      entryHref: "/agents/operation-diagnosis",
      ctaLabel: "打开应用",
    },
    {
      id: "b2",
      slug: "review-reply",
      name: "B2 评价回复",
      summary: "读懂顾客反馈，结合门店资料起草自然回复",
      description:
        "根据顾客反馈和门店资料起草回复。可补充情况、调整措辞，确认后复制回复并查看处理记录。",
      category: AGENT_CATEGORY.DIAGNOSIS,
      status: AGENT_STATUS.AVAILABLE,
      version: "v1.0",
      dataAnchors: [AGENT_DATA_ANCHOR.FEEDBACK],
      capabilities: ["评价理解", "对话修订", "批量确认"],
      policyNotes: ["回复由商家确认", "采用后可复制，需自行发送"],
      iconKey: AGENT_ICON_KEY.REPLY,
      entryHref: "/agents/review-reply",
      ctaLabel: "打开应用",
    },
    {
      id: "b3",
      slug: "auto-video",
      name: "B3 AutoVideo",
      summary: "基于诊断卖点批量生成可追踪的视频草稿",
      description:
        "将卖点映射为场景清单、标题和素材组合，形成可编辑的视频批次。",
      category: AGENT_CATEGORY.CONTENT,
      status: AGENT_STATUS.PLANNED,
      version: "v0.1",
      dataAnchors: [
        AGENT_DATA_ANCHOR.OPERATING_METRIC,
        AGENT_DATA_ANCHOR.CONTENT_ASSET,
      ],
      capabilities: ["批量草稿", "场景清单"],
      policyNotes: ["Demo 不运行渲染", "不生成未授权素材"],
      iconKey: AGENT_ICON_KEY.BATCH_VIDEO,
      ctaLabel: "后续接入",
      disabledReason: "视频流水线尚未接入当前 Demo。",
    },
    {
      id: "c1",
      slug: "content-workspace",
      name: "C1 内容工作台",
      summary: "管理个人项目，用时间线和 AI 提示词剪辑成片",
      description:
        "打开碰卡出片生成的作品，或从门店与个人素材新建剪辑项目。支持时间线、字幕、转场、背景与个人母版。",
      category: AGENT_CATEGORY.CONTENT,
      status: AGENT_STATUS.AVAILABLE,
      version: "v1.0",
      dataAnchors: [AGENT_DATA_ANCHOR.CONTENT_ASSET],
      capabilities: ["项目库", "AI 辅助剪辑", "时间线", "个人母版", "来源追踪"],
      policyNotes: ["仅展示当前设备的个人项目，门店素材随点位开放状态提供。"],
      iconKey: AGENT_ICON_KEY.WORKSPACE,
      entryHref: "/agents/content-workspace",
      ctaLabel: "打开应用",
    },
  ]);

/** 门店应用固定从登录工作台进入，首页与导航共用同一地址。 */
export const factoryPath = "/agents/app-factory";

const factoryManifest = AgentManifestSchema.parse({
  id: "app-factory", slug: "app-factory", name: "AI 应用工厂",
  summary: "拍张单据，生成能登记、查进度的门店应用",
  description: "用收衣单、寄养表格或预约需求搭建试用应用，对话修改字段并检查洗护工单。",
  category: AGENT_CATEGORY.CONTENT, status: AGENT_STATUS.AVAILABLE, version: "v0.1",
  dataAnchors: [AGENT_DATA_ANCHOR.CONTENT_ASSET], capabilities: ["拍照生成", "表格建档", "对话修改"],
  policyNotes: ["仅限本店经营者启用洗护工单。"], iconKey: AGENT_ICON_KEY.FACTORY,
  entryHref: factoryPath, ctaLabel: "开始搭建",
});

/** 按部署是否提供工厂工作区生成可用目录，不影响未接入该服务的站点。 */
export function agentCatalog(factory = false): AgentManifest[] {
  return factory ? [...AGENT_CATALOG, factoryManifest] : AGENT_CATALOG;
}

/** 将 Agent 元数据转换为可搜索文本。 */
function getAgentSearchText(agent: AgentManifest): string {
  return [
    agent.name,
    agent.summary,
    agent.description,
    AGENT_CATEGORY_LABEL[agent.category],
    ...agent.capabilities,
    ...(agent.scenarioTerms ?? []),
    ...agent.dataAnchors.map(
      /** 将数据锚标识转换为搜索使用的中文名称。 */
      (anchor) => AGENT_DATA_ANCHOR_LABEL[anchor],
    ),
  ]
    .join(" ")
    .toLocaleLowerCase("zh-CN");
}

/** 判断 Agent 是否匹配搜索词。 */
export function matchesAgentQuery(
  agent: AgentManifest,
  query: string,
): boolean {
  const normalized = query.trim().toLocaleLowerCase("zh-CN");
  if (!normalized) return true;
  return getAgentSearchText(agent).includes(normalized);
}
