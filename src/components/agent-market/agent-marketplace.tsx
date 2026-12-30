/**
 * AI 超市首页。展示 Agent 目录并按名称、能力或经营场景搜索。
 */
"use client";

import { useSearchParams } from "next/navigation";
import { Search } from "lucide-react";
import { useState, type FormEvent } from "react";
import { agentCatalog, AGENT_STATUS, matchesAgentQuery } from "@/domain/agent-catalog";
import { AgentCard } from "./agent-card";
import { HeroScene } from "./hero-scene";

/** 广场可分享的搜索条件。 */
export interface AgentMarketplaceFilters {
  /** 搜索关键词。 */
  query: string;
}

/** 首页从 URL 读取的初始搜索条件。 */
export interface AgentMarketplaceProps {
  /** 服务端初次渲染时的条件。 */
  initialFilters: AgentMarketplaceFilters;
  scenarioTerms: Record<string, string[]>;
  guest: boolean;
  /** 已接入独立工厂服务的经营者站点。 */
  factory?: boolean;
}

/** 可用 Agent 优先，状态相同时保持目录顺序。 */
function orderedCatalog(factory: boolean) {
  return [...agentCatalog(factory)].sort(
    /** 仅按可用性排序，同组内沿用目录顺序。 */
    (left, right): number => Number(right.status === AGENT_STATUS.AVAILABLE) -
      Number(left.status === AGENT_STATUS.AVAILABLE),
  );
}

/** 同步当前地址的搜索条件，保留其他参数与浏览历史的位置。 */
function replaceQuery(value: string): void {
  const url = new URL(window.location.href);
  if (value) url.searchParams.set("q", value);
  else url.searchParams.delete("q");
  if (url.href !== window.location.href) {
    window.history.replaceState(null, "", url);
  }
}

/** 展示广场 Hero、搜索结果及 Agent 的可用状态。 */
export function AgentMarketplace({ initialFilters, scenarioTerms, guest, factory = false }: AgentMarketplaceProps) {
  const catalog = orderedCatalog(factory);
  const availableCount = catalog.filter(/** 按实际可用入口计数。 */ agent => agent.status === AGENT_STATUS.AVAILABLE).length;
  const params = useSearchParams();
  const urlQuery = params ? (params.get("q") ?? "") : initialFilters.query;
  const [query, setQuery] = useState(urlQuery);
  const [seenUrl, setSeenUrl] = useState(urlQuery);
  const [submitted, setSubmitted] = useState<string | null>(null);

  // 自己提交后，地址的异步更新应保留刚输入的新词。外部导航则恢复目标地址的词。
  if (urlQuery !== seenUrl) {
    setSeenUrl(urlQuery);
    if (urlQuery !== submitted) setQuery(urlQuery);
    setSubmitted(null);
  }
  const filteredAgents = catalog.filter((agent) => matchesAgentQuery({ ...agent, scenarioTerms: scenarioTerms[agent.id] }, query));

  /** 同步本次提交的关键词，输入框持续挂载并保留焦点。 */
  function commitQuery(value: string): void {
    setQuery(value);
    setSubmitted(value);
    replaceQuery(value);
  }

  /** 提交后将匹配结果滚动到导航栏下方。 */
  function handleSearchSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    commitQuery(query.trim());
    document.getElementById("agent-grid")?.scrollIntoView({ block: "start" });
  }

  return (
    <>
      <section className="b-market-hero" aria-labelledby="market-heading">
        <div className="b-page-width b-hero-layout">
          <div className="min-w-0">
            <h1 id="market-heading" className="b-hero-title">
              让每一次线下触碰，
              <span>成为可执行的经营信号</span>
            </h1>
            <p className="b-hero-description">
              搜索门店应用，从 NFC 碰卡、到店评价到经营反馈。
            </p>
            <form className="b-hero-search" role="search" action="/" onSubmit={handleSearchSubmit}>
              <Search aria-hidden="true" className="size-5 shrink-0 text-slate-400" />
              <input
                name="q"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                aria-label="搜索 Agent"
                placeholder="搜索 Agent 或经营场景"
              />
              <button type="submit">搜索 Agent</button>
            </form>
          </div>
          <HeroScene />
        </div>
      </section>

      <section className="b-market-catalog" aria-labelledby="catalog-heading">
        <div id="agent-grid" className="b-page-width scroll-mt-20">
          <div className="b-catalog-toolbar">
            <h2 id="catalog-heading" className="text-2xl font-semibold tracking-tight text-slate-950">
              Agent 目录
            </h2>
            <p className="text-sm text-slate-600" role="status">
              {query.trim()
                ? `找到 ${filteredAgents.length} 个 Agent`
                : `${availableCount} 个可用 · ${catalog.length - availableCount} 个规划中`}
            </p>
          </div>
          {filteredAgents.length > 0 ? (
            <div className="b-catalog-grid">
              {filteredAgents.map((agent) => <AgentCard key={agent.id} agent={agent} guest={guest} />)}
            </div>
          ) : (
            <div className="b-empty-state">
              <Search aria-hidden="true" className="size-7 text-slate-400" />
              <h3 className="mt-4 text-lg font-bold text-slate-900">没有找到匹配的 Agent</h3>
              <button type="button" className="b-button-secondary mt-5" onClick={() => {
                  commitQuery("");
                }}>
                清空搜索
              </button>
            </div>
          )}
        </div>
      </section>
    </>
  );
}
