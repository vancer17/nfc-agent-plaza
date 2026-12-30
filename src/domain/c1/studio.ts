/** C1 商户创作桌协议。时间区间均为左闭右开的毫秒数，素材和版本按当前门店授权。 */
import type { A2Asset } from "@/domain/a2/model";

/** 工作台可直接预览的同店原片。 */
export interface StudioSource { asset: A2Asset; jobId: string; workId: string; createdAt: string }
