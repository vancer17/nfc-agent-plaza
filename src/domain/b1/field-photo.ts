/** 经营会话归档的旧照片证据。标注使用原图方向，坐标范围为 0 到 1000。 */

/** 仅供已发布的照片证据回看，不能授权新的图像处理。 */
export interface FieldPhotoEvidence {
  kind: "photo";
  photoId: string;
  url: string;
  uploadedAt: string;
  status: "analyzed" | "unavailable";
  observations: { text: string; box: [number, number, number, number] | null }[];
  visibleText: string[];
  limitations: string[];
}
