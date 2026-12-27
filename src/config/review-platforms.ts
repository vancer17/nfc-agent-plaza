/** 评价平台可选项。预设只用于填写建议名称，门店仍可配置任意 HTTPS 页面。 */
import { REVIEW_PLATFORM, type ReviewPlatform } from "@/domain/a1/schema";

/** 单个内置评价平台预设。 */
export interface ReviewPlatformPreset {
  id: ReviewPlatform;
  name: string;
  appUrl?: string;
}

/** 常用平台预设；自定义平台的稳定标识不以这里的集合为限制。 */
export const REVIEW_PLATFORM_PRESETS: readonly ReviewPlatformPreset[] = [
  { id: REVIEW_PLATFORM.DIANPING, name: "大众点评", appUrl: "dianping://" },
  { id: REVIEW_PLATFORM.MEITUAN, name: "美团", appUrl: "imeituan://" },
  { id: "douyin", name: "抖音" },
  { id: "xiaohongshu", name: "小红书" },
  { id: "google", name: "Google" },
];
