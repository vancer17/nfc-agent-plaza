/**
 * 全局 404 页面。
 *
 * 当 NFC 短码或路由不存在时提供可恢复入口，不使用技术错误页。
 */
import Link from "next/link";

/** 向顾客展示友好的卡片或路由不存在提示。 */
export default function NotFoundPage() {
  return (
    <main className="app-shell grid place-items-center">
      <section className="surface-card w-full max-w-md p-8 text-center">
        <p className="eyebrow">入口未找到</p>
        <h1 className="mt-3 text-3xl font-black tracking-tight text-stone-950">
          这个入口暂时无法使用
        </h1>
        <p className="mt-3 text-sm leading-6 text-stone-600">
          请核对链接地址。要填写到店评价，可以从门店列表重新选择。
        </p>
        <Link href="/agents/experience-assistant" className="primary-button mt-7 w-full">
          查看可评价的门店
        </Link>
      </section>
    </main>
  );
}
