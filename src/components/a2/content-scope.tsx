/** 将经营内容入口的范围传给共用编辑器；顾客入口默认保持匿名会话。 */
"use client";
import { createContext, useCallback, useContext, type ReactNode } from "react";
import { contentUrl, type ContentScope } from "@/domain/a2/content-scope";

const Scope = createContext<ContentScope>("customer");

export function ContentScopeProvider({ scope, children }: { scope: ContentScope; children: ReactNode }) {
  return <Scope.Provider value={scope}>{children}</Scope.Provider>;
}

export function useContentScope(): ContentScope { return useContext(Scope); }

export function useContentFetch() {
  const scope = useContentScope();
  return useCallback((url: string, init?: RequestInit) => fetch(contentUrl(url, scope), init), [scope]);
}
