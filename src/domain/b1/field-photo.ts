/** 当前经营会话内的实拍证据。标注使用原图方向，坐标范围为 0 到 1000。 */
export { workspaceFileLimit as FIELD_PHOTO_LIMIT } from "./workspace";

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
