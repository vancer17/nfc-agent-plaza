import { contentUrl, type ContentScope } from "@/domain/a2/content-scope";
import type { A2Asset } from "@/domain/a2/model";

export interface UploadResult {
  uploaded: A2Asset[];
  failures: string[];
}

export async function readStudioJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(typeof error?.error === "string" ? error.error : "请求未完成，请稍后重试。");
  }
  return response.json() as Promise<T>;
}

export async function uploadStudioFiles(files: File[], onAsset: (asset: A2Asset) => void, scope: ContentScope = "customer"): Promise<UploadResult> {
  const uploaded: A2Asset[] = [];
  const failures: string[] = [];
  for (const file of files) {
    try {
      if (!file.size || file.size > 25 * 1024 * 1024) throw new Error("请选择非空且不超过 25 MiB 的文件。");
      const body = new FormData();
      body.append("file", file);
      const response = await fetch(contentUrl("/api/a2/assets", scope), { method: "POST", body });
      const { asset } = await readStudioJson<{ asset: A2Asset }>(response);
      onAsset(asset);
      uploaded.push(asset);
    } catch (error) {
      failures.push(file.name + "：" + (error instanceof Error ? error.message : "上传失败，请重试。"));
    }
  }
  return { uploaded, failures };
}
