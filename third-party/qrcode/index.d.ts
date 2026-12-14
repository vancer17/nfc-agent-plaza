/** qrcode-terminal 内置二维码编码器接口。 */
declare class QRCode {
  constructor(version: number, correction: number);
  addData(text: string): void;
  make(): void;
  getModuleCount(): number;
  isDark(row: number, col: number): boolean;
}
export default QRCode;
