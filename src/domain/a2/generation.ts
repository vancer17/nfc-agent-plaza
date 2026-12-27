/** 碰卡生成任务的顾客端视图；上游账户、素材地址和任务凭据只保存在服务端。 */
import type { A2Asset } from "./model";

export type GenerationStatus = "queued" | "planning" | "review" | "rendering" | "finalizing" | "succeeded" | "failed";
/** 创作设置。只有不带参考照片、方向或想法的「AI 自由发挥」才提交 autoCreative。 */
export interface GenerationInput {
  intent: string;
  autoCreative?: boolean;
  customerAssetIds: string[];
  customerRoles?: Record<string, A2GenerationPhoto["role"]>;
  merchantPhotoIds: string[];
  mode: "auto" | "review";
  overlay: { shopName: boolean; logoPhotoId?: string };
}

export interface A2GenerationJob {
  id: string;
  cardId: string;
  intent: string;
  autoCreative?: boolean;
  /** 旧任务可能未记录素材数量，不能按零张处理。 */
  referenceCount?: number;
  mode: GenerationInput["mode"];
  status: GenerationStatus;
  plan: string | null;
  error: string | null;
  asset: A2Asset | null;
  workId: string | null;
  /** 云端已产出视频，允许仅重试下载和本地合成。 */
  canRecoverOutput?: boolean;
  /** 临时依赖中断且自动重试已暂停，可继续核对或推进本任务。 */
  canResume?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface A2GenerationPhoto {
  id: string;
  name: string;
  url: string;
  role: "subject" | "environment" | "storefront";
}

/** 来源相册与顾客选图共用的素材用途名称。 */
export const A2_PHOTO_ROLE_LABELS: Record<A2GenerationPhoto["role"], string> = {
  subject: "商品主体", environment: "门店环境", storefront: "门店门头",
};
