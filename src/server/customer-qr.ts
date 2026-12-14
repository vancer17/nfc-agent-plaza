/** 在应用内生成二维码，顾客链接无需交给第三方。 */
import QRCode from "../../third-party/qrcode";

export function customerQrResponse(href: string): Response {
  const qr = new QRCode(-1, 0);
  qr.addData(href);
  qr.make();
  const size = qr.getModuleCount();
  const modules: string[] = [];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (qr.isDark(y, x)) modules.push(`M${x + 4} ${y + 4}h1v1h-1z`);
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size + 8} ${size + 8}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="white"/><path d="${modules.join("")}"/></svg>`;
  return new Response(svg, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff" } });
}
