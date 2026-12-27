import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getServerRuntimeConfig } from "@/config/runtime";
import { getSessionInfo } from "@/server/merchant-context";
import { PlazaBrand } from "@/components/merchant-shell/top-navigation";
import { LoginForm } from "@/components/auth/login-form";
import { loginDestination } from "@/components/auth/session";
import styles from "@/components/auth/auth.module.css";

export const metadata = { title: "账号登录 · AI 超市" };

type Query = { next?: string | string[]; expired?: string };

export default async function LoginPage({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  const next = loginDestination(query.next);
  const { user, setup, canSetup } = getSessionInfo(await headers());
  if (user) redirect(next);
  return <div className="b-site">
    <header className="b-topbar">
      <div className="b-topbar-inner">
        <PlazaBrand />
        <Link href="/" className={styles.back}><ArrowLeft size={16} aria-hidden />返回广场</Link>
      </div>
    </header>
    <main className={styles.stage}>
      <LoginForm macDemo={getServerRuntimeConfig().identity.macDemo} setup={setup} canSetup={canSetup} next={next} expired={query.expired === "1"} />
    </main>
  </div>;
}
