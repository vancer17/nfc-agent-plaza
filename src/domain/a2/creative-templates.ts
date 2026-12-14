/** 顾客本次会话可复用的创作设置；不包含上传照片或商家后台身份。 */
export const A2_FILMING_STYLES = ["自由发挥", "生活随拍", "美食特写", "门店推广"] as const;

/** 创作设置母版与剪辑工程母版分别保存，照片始终由当前任务重新选择。 */
export interface CreativeTemplate {
  id: string;
  name: string;
  style: (typeof A2_FILMING_STYLES)[number];
  brief: string;
  shopName: boolean;
}
