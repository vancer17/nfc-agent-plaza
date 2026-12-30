/** 广场卡片与工作台共用的 Agent 图标。 */
import {
  BarChart3,
  Blocks,
  Clapperboard,
  FileVideo2,
  Gift,
  Headset,
  LayoutPanelTop,
  MessageCircleMore,
  MessageSquareText,
  Target,
  type LucideIcon,
} from "lucide-react";
import { AGENT_ICON_KEY, type AgentManifest } from "@/domain/agent-catalog";

/** Agent 图标键到可视图标的映射。 */
export const AGENT_ICONS: Record<AgentManifest["iconKey"], LucideIcon> = {
  /** 体验表达 Agent。 */
  [AGENT_ICON_KEY.MESSAGE]: MessageSquareText,
  /** 视频内容 Agent。 */
  [AGENT_ICON_KEY.VIDEO]: Clapperboard,
  /** 会员增长 Agent。 */
  [AGENT_ICON_KEY.MEMBER]: Gift,
  /** 互动任务 Agent。 */
  [AGENT_ICON_KEY.TASK]: Target,
  /** 碰卡 AI 店长。 */
  [AGENT_ICON_KEY.MANAGER]: Headset,
  /** 经营诊断 Agent。 */
  [AGENT_ICON_KEY.DIAGNOSIS]: BarChart3,
  /** 评价回复 Agent。 */
  [AGENT_ICON_KEY.REPLY]: MessageCircleMore,
  /** 批量视频 Agent。 */
  [AGENT_ICON_KEY.BATCH_VIDEO]: FileVideo2,
  /** 内容工作台 Agent。 */
  [AGENT_ICON_KEY.WORKSPACE]: LayoutPanelTop,
  /** 门店应用搭建。 */
  [AGENT_ICON_KEY.FACTORY]: Blocks,
};
