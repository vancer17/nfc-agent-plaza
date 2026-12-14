/** 无效链接和未发布门店使用相同提示，不公开草稿资料。 */
import { CustomerNotice } from "./customer-shell";
export function CustomerNotFound() {
  return <main className="b-site grid min-h-dvh place-items-center px-5 py-12">
    <CustomerNotice title="暂时无法访问这个门店页面">链接可能已失效，或门店尚未开放。请向门店确认后再试。</CustomerNotice>
  </main>;
}
