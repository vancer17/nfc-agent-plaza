/**
 * Agent 广场卡片。
 *
 * 从目录元数据展示用途、可用状态和体验入口。
 */
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { workspaceAppHref } from "@/components/merchant-shell/navigation-items";
import { AGENT_ICONS } from "./agent-icons";
import {
  AGENT_CATEGORY_LABEL,
  AGENT_STATUS,
  AGENT_STATUS_LABEL,
  type AgentManifest,
} from "@/domain/agent-catalog";

/** Agent 卡片输入。 */
export interface AgentCardProps {
  /** 当前 Agent 的权威元数据。 */
  agent: AgentManifest;
  guest: boolean;
}

/** 展示单个 Agent 的用途和可用状态。 */
export function AgentCard({ agent, guest }: AgentCardProps) {
  const Icon = AGENT_ICONS[agent.iconKey];
  const available = agent.status === AGENT_STATUS.AVAILABLE;

  return (
    <article className="b-agent-card">
      <div className="flex items-center gap-3">
        <span className="b-agent-icon shrink-0">
          <Icon aria-hidden="true" className="size-4.5" />
        </span>
        <h3 className="min-w-0 flex-1 text-lg font-semibold tracking-tight text-slate-950">
          {agent.name}
        </h3>
        <span className="b-agent-status" data-status={agent.status}>
          {available && <span aria-hidden="true" className="b-status-dot" />}
          {AGENT_STATUS_LABEL[agent.status]}
        </span>
      </div>
      <p className="mt-4 text-sm leading-6 text-slate-600">{agent.summary}</p>
      <div className="mt-auto flex items-center justify-between gap-3 pt-5">
        <span className="text-xs text-slate-500">{AGENT_CATEGORY_LABEL[agent.category]}</span>
        {available && agent.entryHref && (
          <Link href={!guest && agent.id === "a1" ? workspaceAppHref("a1") : agent.entryHref} className="b-agent-card-action">
            {agent.ctaLabel}
            <ArrowRight aria-hidden="true" className="size-4" />
          </Link>
        )}
      </div>
    </article>
  );
}
