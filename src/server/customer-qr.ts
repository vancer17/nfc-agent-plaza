/** 在应用内生成二维码，顾客链接无需交给第三方。 */
import { qrGeometry } from "@/lib/qr-geometry";

export function customerQrResponse(href: string): Response {
  const { size, path } = qrGeometry(href);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="white"/><path d="${path}"/></svg>`;
  return new Response(svg, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff" } });
}
