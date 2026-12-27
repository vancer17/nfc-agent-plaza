/** 门店平台按固定顺序展示，旧版其他链接可继续维护。 */
import { REVIEW_PLATFORM, type ReviewPlatform } from "@/domain/a1/schema";

/** 单个内置评价平台预设。 */
export interface ReviewPlatformPreset {
  id: ReviewPlatform;
  name: string;
}

/** 常用平台预设；自定义平台的稳定标识不以这里的集合为限制。 */
export const REVIEW_PLATFORM_PRESETS: readonly ReviewPlatformPreset[] = [
  { id: REVIEW_PLATFORM.DIANPING, name: "大众点评" },
  { id: REVIEW_PLATFORM.MEITUAN, name: "美团" },
  { id: REVIEW_PLATFORM.DOUYIN, name: "抖音" },
  { id: REVIEW_PLATFORM.XIAOHONGSHU, name: "小红书" },
  { id: "google", name: "Google" },
];
