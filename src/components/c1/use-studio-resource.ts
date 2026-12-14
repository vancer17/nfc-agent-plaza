"use client";
import { useContentFetch, useContentScope } from "@/components/a2/content-scope";
import { useEffect, useState } from "react";
import { readStudioJson } from "@/components/a2/studio-media";

export function useStudioResource<T>(url: string) {
  const contentFetch = useContentFetch();
  const scope = useContentScope();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{data?: T; error?: string; url: string; attempt: number; scope: string}>();
  useEffect(() => {
    const controller = new AbortController();
    contentFetch(url, { cache: "no-store", signal: controller.signal })
      .then(readStudioJson<T>)
      .then(data => { if (!controller.signal.aborted) setResult({data, url, attempt, scope}); })
      .catch(error => {
        if (!controller.signal.aborted) setResult({url, attempt, scope, error: error instanceof Error ? error.message : "暂时无法打开，请重试。"});
      });
    return () => controller.abort();
  }, [url, attempt, contentFetch, scope]);
  const current = result?.url === url && result.attempt === attempt && result.scope === scope ? result : undefined;
  return {data: current?.data, error: current?.error, retry: () => setAttempt(n => n + 1)};
}
