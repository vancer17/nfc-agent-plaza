import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionInfo } from "@/server/merchant-context";
import { TopNavigation } from "@/components/merchant-shell/top-navigation";
import { AccountSettings } from "@/components/auth/account-settings";

export const metadata = { title: "账号与安全 · AI 超市" };

export default async function AccountPage() {
  const { user } = getSessionInfo(await headers());
  if (!user) redirect("/login?next=/account");
  return <div className="b-site">
    <TopNavigation user={user} />
    <AccountSettings user={user} />
  </div>;
}
