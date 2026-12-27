/** 每个 Web 进程的并发和门店频率。文字生成与图片解码分别计数，完成、失败、取消均释放。 */
import { RequestError } from "@/server/request";

const attempts = new Map<string, { until: number; count: number }>();
const images = { active: 0, concurrency: 2, perMinute: 12 };
const drafts = { active: 0, concurrency: 12, perMinute: 60 };

export async function withVisionLimit<T>(scope: "store" | "experience" | "draft", shopId: string, run: () => Promise<T>): Promise<T> {
  const now = Date.now();
  for (const [id, entry] of attempts) if (entry.until <= now) attempts.delete(id);
  const key = scope + ":" + shopId;
  const pool = scope === "draft" ? drafts : images;
  const entry = attempts.get(key) ?? { until: now + 60_000, count: 0 };
  if (pool.active >= pool.concurrency || entry.count >= pool.perMinute) {
    throw new RequestError(429, "请求较多，请稍后重试或手动填写。");
  }
  attempts.set(key, { ...entry, count: entry.count + 1 });
  pool.active++;
  try { return await run(); }
  finally { pool.active--; }
}
