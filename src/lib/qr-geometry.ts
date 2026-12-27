import QRCode from "../../third-party/qrcode";

/** 在本地生成二维码路径，避免将门店链接发送给第三方。 */
export function qrGeometry(href: string): { size: number; path: string } {
  const qr = new QRCode(-1, 0);
  qr.addData(href);
  qr.make();
  const size = qr.getModuleCount();
  const modules: string[] = [];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (qr.isDark(y, x)) modules.push(`M${x + 4} ${y + 4}h1v1h-1z`);
  }
  return { size: size + 8, path: modules.join("") };
}
