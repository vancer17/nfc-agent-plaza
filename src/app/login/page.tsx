/** 本地经营账户入口，只允许从同一工作台内部地址恢复业务页面。 */
import { notFound } from "next/navigation";
import type { JSX } from "react";
import { Login } from "@/components/account/login";
import { federationReturn } from "@/domain/workspace-access";
import { localAccounts } from "@/server/account/database";

// 登录入口由当前运行实例的授权配置决定，禁止在构建阶段缓存演示模式的 404。
export const dynamic = "force-dynamic";
export const metadata = { title: "登录工作台 · AI 超市", robots: { index: false, follow: false } };

/** 提取待验证的站内落点，演示环境不提供本地账户入口。 */
export default async function Page({
  searchParams,
}: { searchParams: Promise<{ next?: string | string[] }> }): Promise<JSX.Element> {
  if (!localAccounts()) notFound();
  const { next } = await searchParams;
  return <Login next={typeof next === "string" ? federationReturn(next) ?? next : undefined} />;
}
